// inamp, mult, audioamp, pot_dual, bridge_sensor, timer556 and digipot: the analog blocks of
// crates/bs-engine/src/devices/ext/analog.rs (Amp with amp_target / out_stage / out_stage_d / buf_i, Resistors, Timer556,
// Digipot) and models_a.rs I2cTarget, line for line. Pin names from ext/tables.rs.
// The amplifier blocks share one structure: a target function of the pin voltages (clamped to the rails) drives an internal
// node Y through a single pole (tau farad to ground, tau dY/dt + Y = target, slew limited as tau slew), and an output stage
// follows Y through r, sourcing from the positive supply pin and sinking to the negative one (exact KCL); each is a
// forward-difference block (device.rs FdBlock).
import type { BscPart } from '../../types';
import { Dev, DEVICES as CORE, nv, stG, stI, stGm, fdStamp, fdMoved, smin2, smax2, type Ctx, type LteRec, type FdOut } from '../devices';
import type { DevCtor } from './index';
import { num, clampf, Cap2, Contact } from '../j1/common';
import { gt0, ge0, any, range, specOf, rround } from './common-c';

/** ext/tables.rs names: the variant's pins, else the "*" default */
const TABLE: Record<string, Record<string, string[]>> = {
  timer556: { '*': ['DIS1', 'THR1', 'CTRL1', 'RST1', 'OUT1', 'TRIG1', 'GND', 'TRIG2', 'OUT2', 'RST2', 'CTRL2', 'THR2', 'DIS2', 'VCC'] },
  digipot: {
    '*': ['nINC', 'U_nD', 'VH', 'VSS', 'VW', 'VL', 'nCS', 'VCC'], updown: ['nINC', 'U_nD', 'VH', 'VSS', 'VW', 'VL', 'nCS', 'VCC'],
    spi: ['nCS', 'SCK', 'SDI_SDO', 'VSS', 'P0A', 'P0W', 'P0B', 'VDD'], i2c: ['VDD', 'VSS', 'SCL', 'SDA', 'W', 'B'],
  },
  bridge_sensor: { '*': ['exc+', 'exc-', 'out+', 'out-'], loadcell: ['exc+', 'exc-', 'out+', 'out-'], pressure: ['exc+', 'exc-', 'out+', 'out-'] },
  inamp: { '*': ['in+', 'in-', 'rg1', 'rg2', 'ref', 'out', 'v+', 'v-'], rg: ['in+', 'in-', 'rg1', 'rg2', 'ref', 'out', 'v+', 'v-'], fixed: ['in+', 'in-', 'ref', 'out', 'v+', 'v-'], diff: ['in+', 'in-', 'ref', 'out', 'v+', 'v-'] },
  mult: { '*': ['x1', 'x2', 'y1', 'y2', 'z', 'w', 'v+', 'v-'] },
  audioamp: { '*': ['IN+', 'IN-', 'OUT+', 'OUT-', 'VDD', 'GND', 'SD'], btl: ['IN+', 'IN-', 'OUT+', 'OUT-', 'VDD', 'GND', 'SD'], se: ['IN', 'OUT', 'VDD', 'GND', 'SD'], lm386: ['GAIN1', 'IN-', 'IN+', 'GND', 'OUT', 'VS', 'BYP', 'GAIN8'] },
  pot_dual: { '*': ['a1', 'b1', 'w1', 'a2', 'b2', 'w2'] },
};
const names = (p: BscPart) => { const t = TABLE[p.type]; return t ? (t[p.variant ?? '*'] ?? t['*']) : []; };
/** analog.rs specs */
const SPECS: Record<string, ReturnType<typeof specOf>> = {
  timer556: specOf({}),
  pot_dual: specOf({ r: gt0, pos: range(0, 1), r_end: ge0 }),
  bridge_sensor: specOf({ r_bridge: gt0, sens: any, x: any, zero: any }),
  inamp: specOf({ rf: gt0, gain: any, gbw: gt0, slew: gt0, vos: any, cmrr_db: any, rail: ge0, iq: ge0 }),
  mult: specOf({ scale: gt0, bw: gt0 }),
  audioamp: specOf({ gain: any, pout: gt0, iq: ge0, eff: range(0.05, 1), rail: ge0, fsw: ge0 }),
  digipot: specOf({ r: gt0, steps: range(2, 1024), code: ge0, r_w: ge0, addr: range(0, 127) }),
};
/** a part whose pins do not match its table is left open (the Rust structure check refuses it before building) */
function badPins(d: Dev): boolean {
  const want = names(d.part).length;
  if (d.n.length === want) return false;
  d.loadDiags = [{ code: 'E_MODEL', message: `The JS live engine has no model for ${d.part.type}${d.part.variant ? ' variant ' + d.part.variant : ''} with ${d.n.length} pins (${d.id}), so it is left open.`, fix: 'Use the WASM engine or Simulate for this part type.', severity: 'warning' }];
  d.open = true;
  return true;
}
/** num.rs sclamp: smooth clamp of x into [lo, hi] with corner width w */
const sclamp = (x: number, lo: number, hi: number, w: number) => { if (hi <= lo) return 0.5 * (lo + hi); const ww = Math.min(w, 0.25 * (hi - lo)); return smin2(smax2(x, lo, ww), hi, ww); };

// ------------------------------------------------------- amplifier blocks

type Kind =
  | { k: 'rg'; rf: number; rbuf: number } | { k: 'diff'; gain: number } | { k: 'mult'; scale: number }
  | { k: 'audio'; gain: number; sign: number } | { k: 'lm386' };
interface AmpP { kind: Kind; rail: number; vos: number; sv: number; cm: number }
const NONE = -1;

/** analog.rs amp_target: the row of Y, Y - tc (slew limited as sv tanh(e / sv)); v = [Y, n1 .. n7] (kind's node list) */
function ampTarget(p: AmpP, sv: number, v: ArrayLike<number>, i: FdOut) {
  for (let k = 0; k < i.length; k++) i[k] = 0;
  let t: number, lo: number, hi: number;
  const K = p.kind;
  switch (K.k) {
    case 'rg': {
      const ip = v[1], im = v[2], r1 = v[3], r2 = v[4], rf_ = v[5], vp = v[6], vn = v[7];
      // buffer currents through rbuf, their targets carrying the input-referred error (buf_i)
      const d = 0.5 * (p.vos + p.cm * (0.5 * (ip + im) - 0.5 * (vp + vn)));
      const i1 = (ip + d - r1) / K.rbuf, i2 = (im - d - r2) / K.rbuf;
      t = rf_ + (r1 - r2) + K.rf * (i1 - i2); lo = vn; hi = vp;
      break;
    }
    case 'diff': {
      const vcm = 0.5 * (v[1] + v[2]) - 0.5 * (v[4] + v[5]);
      t = v[3] + K.gain * (v[1] - v[2] + p.vos + p.cm * vcm); lo = v[5]; hi = v[4];
      break;
    }
    case 'mult': t = (v[1] - v[2]) * (v[3] - v[4]) / K.scale + v[5]; lo = v[7]; hi = v[6]; break;
    case 'audio': { const vdd = v[3] - v[4]; t = v[4] + 0.5 * vdd + K.sign * K.gain * (v[1] - v[2]); lo = v[4]; hi = v[3]; break; }
    default: {
      // current through the internal 150 ohm emitter resistor of the gain network
      const ig = ((v[5] - v[6]) - (v[1] - v[2])) / 150, vs = v[3] - v[4];
      t = v[4] + 0.5 * vs + 30e3 * ig; lo = v[4]; hi = v[3];
    }
  }
  const rail = Math.min(p.rail, 0.25 * Math.max(Math.abs(hi - lo), 1e-3));
  const tc = sclamp(t, lo + rail, hi - rail, 0.02);
  const e = v[0] - tc;
  i[0] = Number.isFinite(sv) ? sv * Math.tanh(e / sv) : e;
}
/** analog.rs out_stage: nodes OUT, VP, VN, Y; OUT follows Y through r, the current from the rail that sources it */
function outStage(r: number, v: ArrayLike<number>, i: FdOut) {
  const io = (v[0] - v[3]) / r, w = 1e-7;
  i[0] = io; i[1] = smax2(-io, 0, w); i[2] = -smax2(io, 0, w); i[3] = 0;
}
/** analog.rs out_stage_d: a class D half bridge, its current returned to VN, the supply VP -> VN carrying power / eff */
function outStageD(r: number, eff: number, v: ArrayLike<number>, i: FdOut) {
  const io = (v[0] - v[3]) / r, p = -io * (v[0] - v[2]), isup = p / (eff * smax2(v[1] - v[2], 0.5, 0.05));
  i[0] = io; i[1] = isup; i[2] = -io - isup; i[3] = 0;
}
/** analog.rs buf_i: the input buffer of the rg inamp, nodes [rg, v+, v-, in, other in], rg follows in + sign (vos + vcm / CMRR) / 2 */
function bufI(r: number, sg: number, vos: number, cm: number, v: ArrayLike<number>, i: FdOut) {
  const vcm = 0.5 * (v[3] + v[4]) - 0.5 * (v[1] + v[2]);
  outStage(r, [v[0], v[1], v[2], v[3] + sg * 0.5 * (vos + cm * vcm)], i);
  i[4] = 0;
}

/** analog.rs INAMP_SV_MIN: the smallest linear range (V) of the inamp's slew tanh (a real input stage stays linear to
 *  at least 52 mV; at 1.9 nV the trapezoidal rule made the output chatter around its target) */
const INAMP_SV_MIN = 1e-3;

interface OutDef { pin: number; vp: number; vn: number; r: number; p: AmpP; tn: number[]; eff: number | null }

/** analog.rs Amp for inamp (rg, fixed / diff), mult (AD633: (x1 - x2)(y1 - y2) / scale + z) and audioamp (btl class D,
 *  se, lm386). The supply draws i0 tanh(v / 0.3) (1e-3 of it in shutdown); an audio amp's SD pin (VIL 0.7 V, VIH 1.1 V, a
 *  300 kOhm pull-up) puts the outputs at 1 GOhm, located as an event. */
class Amp extends Dev {
  spec = specOf({});
  nl = true; iter = true;
  outs: OutDef[] = []; taus: number[] = [];
  lin: [number, number, number][] = []; isrc: [number, number, number][] = [];
  bufs: [number, number, number][] = []; bufOff: ([number, number, number, number] | null)[] = [];
  sd: [number, number] | null = null; on = true; vccs: number[] | null = null;
  caps: Cap2[] = [];
  lv: number[][] = [];
  constructor(part: BscPart, n: number[]) { super(part, n); this.spec = SPECS[part.type]; }
  setup() {
    this.blocks = [];
    if (badPins(this)) return;
    const p = this.part, nm = names(p), i = (s: string) => nm.indexOf(s);
    const prevOn = this.on;
    this.outs = []; this.taus = []; this.lin = []; this.isrc = []; this.bufs = []; this.bufOff = []; this.sd = null; this.vccs = null;
    const mk = (pin: number, vp: number, vn: number, r: number, kind: Kind, tn: number[], rail: number, vos: number): OutDef =>
      ({ pin, vp, vn, r, eff: null, p: { kind, rail, vos, sv: Infinity, cm: 0 }, tn });
    if (p.type === 'inamp') {
      const v = p.variant ?? 'rg', vp = i('v+'), vn = i('v-');
      const vos = num(p, 'vos', 50e-6), cm = Math.pow(10, -num(p, 'cmrr_db', 100) / 20);
      if (v === 'rg') {
        const rf = num(p, 'rf', 24.7e3), rbuf = 0.01;
        const o = mk(i('out'), vp, vn, 1, { k: 'rg', rf, rbuf }, [i('in+'), i('in-'), i('rg1'), i('rg2'), i('ref'), vp, vn], num(p, 'rail', 1.2), vos);
        o.p.cm = cm; this.outs.push(o);
        this.bufs.push([i('rg1'), i('in+'), rbuf], [i('rg2'), i('in-'), rbuf]);
        this.bufOff.push([i('in-'), 1, vos, cm], [i('in+'), -1, vos, cm]);
      } else {
        const o = mk(i('out'), vp, vn, 1, { k: 'diff', gain: num(p, 'gain', 1) }, [i('in+'), i('in-'), i('ref'), vp, vn, NONE, NONE], num(p, 'rail', 1.2), vos);
        o.p.cm = cm; this.outs.push(o);
      }
      // pole at gbw / gain (closed loop), slew-limited at `slew`
      const g = v === 'rg' ? 10 : Math.max(Math.abs(num(p, 'gain', 1)), 1);
      const tau = g / (2 * Math.PI * num(p, 'gbw', 1e6));
      this.taus.push(tau);
      // analog.rs inamp_sv: the slew tanh's range at least INAMP_SV_MIN (1 mV)
      this.outs[0].p.sv = Math.max(tau * num(p, 'slew', 1.2e6), INAMP_SV_MIN);
      this.isrc.push([num(p, 'iq', 1.3e-3), vp, vn]);
    } else if (p.type === 'mult') {
      const vp = i('v+'), vn = i('v-');
      this.outs.push(mk(i('w'), vp, vn, 1, { k: 'mult', scale: num(p, 'scale', 10) }, [i('x1'), i('x2'), i('y1'), i('y2'), i('z'), vp, vn], 1, 0));
      this.taus.push(1 / (2 * Math.PI * num(p, 'bw', 1e6)));
      this.isrc.push([4e-3, vp, vn]);
    } else {
      const v = p.variant ?? 'btl', gain = num(p, 'gain', 20);
      if (v === 'lm386') {
        const vs = i('VS'), gnd = i('GND');
        this.outs.push(mk(i('OUT'), vs, gnd, 0.5, { k: 'lm386' }, [i('GAIN1'), i('GAIN8'), vs, gnd, i('IN+'), i('IN-'), NONE], num(p, 'rail', 0.3), 0));
        this.lin.push([1 / 1.35e3, i('GAIN1'), i('GAIN8')], [1 / 150, i('GAIN1'), i('GAIN8')], [1 / 50e3, i('IN+'), gnd], [1 / 50e3, i('IN-'), gnd]);
        this.vccs = [i('GAIN1'), i('GAIN8'), i('IN+'), i('IN-')];
        // BYP: bias divider tap, 15 k to ground (open BYP is defined); the gain pins biased weakly
        this.lin.push([1 / 15e3, i('BYP'), gnd], [1e-6, i('GAIN1'), gnd], [1e-6, i('GAIN8'), gnd]);
        this.isrc.push([num(p, 'iq', 4e-3), vs, gnd]);
      } else if (v === 'se') {
        const vdd = i('VDD'), gnd = i('GND');
        this.outs.push(mk(i('OUT'), vdd, gnd, 0.2, { k: 'audio', gain, sign: 1 }, [i('IN'), gnd, vdd, gnd, NONE, NONE, NONE], num(p, 'rail', 0.3), 0));
        this.lin.push([1 / 20e3, i('IN'), gnd], [1 / 300e3, i('SD'), vdd]);
        this.sd = [i('SD'), gnd];
        this.isrc.push([num(p, 'iq', 4e-3), vdd, gnd]);
      } else {
        const vdd = i('VDD'), gnd = i('GND'), eff = num(p, 'eff', 0.85);
        // class D (PAM8302 / TPA2005): the supply draws the load power / eff
        for (const [pin, sign] of [['OUT+', 1], ['OUT-', -1]] as [string, number][]) {
          const o = mk(i(pin), vdd, gnd, 0.2, { k: 'audio', gain: 0.5 * gain, sign }, [i('IN+'), i('IN-'), vdd, gnd, NONE, NONE, NONE], num(p, 'rail', 0.3), 0);
          o.eff = eff; this.outs.push(o);
        }
        this.lin.push([1 / 20e3, i('IN+'), gnd], [1 / 20e3, i('IN-'), gnd], [1 / 300e3, i('SD'), vdd]);
        this.sd = [i('SD'), gnd];
        this.isrc.push([num(p, 'iq', 4e-3), vdd, gnd]);
      }
      const tau = 1 / (2 * Math.PI * 100e3);
      while (this.taus.length < this.outs.length) this.taus.push(tau);
    }
    while (this.taus.length < this.outs.length) this.taus.push(this.taus[0]);
    this.nInternal = this.outs.length;
    // Amp::save / restore: the shutdown state survives a rebuild
    this.on = this.sd ? prevOn : true;
  }
  node(pin: number) { return pin === NONE ? 0 : this.n[pin]; }
  y(k: number) { return this.internal[k]; }
  cap(k: number): Cap2 {
    const y = this.y(k);
    let c = this.caps[k];
    if (!c || c.a !== y) { const s0 = c?.s; c = this.caps[k] = new Cap2(y, 0); if (s0) c.s = s0; }
    return c;
  }
  /** the nodes of each FD block in load order: per output the target row and the output stage, then the buffers */
  private blocks: { nd: number[]; f: (v: number[], i: FdOut) => void }[] = [];
  private bKey: unknown = null;
  private svNow: number[] = [];
  blockList() {
    if (this.bKey === this.internal && this.blocks.length) return this.blocks;
    const b: { nd: number[]; f: (v: number[], i: FdOut) => void }[] = [];
    this.outs.forEach((o, k) => {
      const y = this.y(k);
      b.push({ nd: [y, ...o.tn.map(q => this.node(q))], f: (v, i) => ampTarget(o.p, this.svNow[k], v, i) });
      b.push({ nd: [this.node(o.pin), this.node(o.vp), this.node(o.vn), y], f: o.eff !== null ? (v, i) => outStageD(this.on ? o.r : 1e9, o.eff!, v, i) : (v, i) => outStage(this.on ? o.r : 1e9, v, i) });
    });
    this.bufs.forEach(([rg, inp, r], k) => {
      const vp = this.outs[0].vp, vn = this.outs[0].vn, off = this.bufOff[k];
      if (off) { const [other, sg, vos, cm] = off; b.push({ nd: [this.node(rg), this.node(vp), this.node(vn), this.node(inp), this.node(other)], f: (v, i) => bufI(r, sg, vos, cm, v, i) }); }
      else b.push({ nd: [this.node(rg), this.node(vp), this.node(vn), this.node(inp)], f: (v, i) => outStage(r, v, i) });
    });
    this.blocks = b; this.bKey = this.internal;
    return b;
  }
  stampA(c: Ctx) {
    if (this.open) return;
    this.outs.forEach((_, k) => this.cap(k).stampA(c, this.taus[k]));
    for (const [g, a, b] of this.lin) stG(c, this.n[a], this.n[b], g);
    // LM386: in+ / in- drive a Norton into the gain pins, (v(in+) - v(in-)) / 150 out of GAIN1, into GAIN8
    if (this.vccs) stGm(c, this.n[this.vccs[0]], this.n[this.vccs[1]], this.n[this.vccs[2]], this.n[this.vccs[3]], -1 / 150);
  }
  stampZ(c: Ctx) { if (!this.open) this.outs.forEach((_, k) => this.cap(k).stampZ(c, this.taus[k])); }
  stampNL(c: Ctx) {
    if (this.open) return;
    // the slew limit is a rate: none in a DC solve
    this.svNow = this.outs.map(o => (c.dc ? Infinity : o.p.sv));
    const bl = this.blockList();
    bl.forEach((bk, k) => { const v = bk.nd.map(q => nv(c, q)); this.lv[k] = v.slice(); fdStamp(c, bk.nd, v, bk.f); });
    const kq = this.on ? 1 : 1e-3, vs: number[] = [];
    for (const [i00, a, b] of this.isrc) {
      const i0 = i00 * kq, na = this.n[a], nb = this.n[b], v = nv(c, na) - nv(c, nb);
      const th = Math.tanh(v / 0.3), gg = i0 * (1 - th * th) / 0.3;
      stG(c, na, nb, gg); stI(c, na, nb, i0 * th - gg * v);
      vs.push(v);
    }
    this.lv[bl.length] = vs;
  }
  update(c: Ctx) {
    if (this.open) return 0;
    const bl = this.blockList();
    let d = 0;
    bl.forEach((bk, k) => { if (this.lv[k]) d = Math.max(d, fdMoved(c, bk.nd, this.lv[k])); });
    const vs = this.lv[bl.length] ?? [];
    this.isrc.forEach(([, a, b], k) => { const v = nv(c, this.n[a]) - nv(c, this.n[b]), dv = Math.abs(v - (vs[k] ?? v)); if (dv > 1e-6 + 1e-3 * Math.abs(v)) d = Math.max(d, dv); });
    return d;
  }
  /** SD level with hysteresis (VIL 0.7 V / VIH 1.1 V above GND): enabled, or null for an amp without SD */
  sdLevel(c: Ctx): boolean | null {
    if (!this.sd) return null;
    const v = nv(c, this.n[this.sd[0]]) - nv(c, this.n[this.sd[1]]);
    return this.on ? v > 0.7 : v > 1.1;
  }
  event(c: Ctx) { if (this.open || c.dc) return false; const s = this.sdLevel(c); return s !== null && s !== this.on; }
  accept(c: Ctx) {
    if (this.open) return;
    const s = this.sdLevel(c);
    if (s !== null && s !== this.on) { this.on = s; this.changed = true; }
    this.outs.forEach((_, k) => this.cap(k).accept(c, this.taus[k]));
    this.pins(c);
    this.yOut = this.outs.length ? nv(c, this.y(0)) : 0;
  }
  yOut = 0;
  pins(c: Ctx) {
    const out = this.n.map(() => 0), i4 = [0, 0, 0, 0, 0], X = (q: number) => nv(c, this.node(q));
    const kq = this.on ? 1 : 1e-3;
    this.outs.forEach((o, k) => {
      const r = this.on ? o.r : 1e9, w = [X(o.pin), X(o.vp), X(o.vn), nv(c, this.y(k))];
      if (o.eff !== null) outStageD(r, o.eff, w, i4); else outStage(r, w, i4);
      out[o.pin] += i4[0]; out[o.vp] += i4[1]; out[o.vn] += i4[2];
    });
    for (const [g, a, b] of this.lin) { const i = (nv(c, this.n[a]) - nv(c, this.n[b])) * g; out[a] += i; out[b] -= i; }
    for (const [i0, a, b] of this.isrc) { const i = kq * i0 * Math.tanh((nv(c, this.n[a]) - nv(c, this.n[b])) / 0.3); out[a] += i; out[b] -= i; }
    this.bufs.forEach(([rg, inp, r], k) => {
      const vp = this.outs[0].vp, vn = this.outs[0].vn, off = this.bufOff[k];
      if (off) bufI(r, off[1], off[2], off[3], [X(rg), X(vp), X(vn), X(inp), X(off[0])], i4);
      else outStage(r, [X(rg), X(vp), X(vn), X(inp)], i4);
      out[rg] += i4[0]; out[vp] += i4[1]; out[vn] += i4[2];
    });
    if (this.vccs) { const i = (X(this.vccs[2]) - X(this.vccs[3])) / 150; out[this.vccs[0]] -= i; out[this.vccs[1]] += i; }
    this.pinI = out;
  }
  lte(c: Ctx, o: LteRec) { if (!this.open) this.outs.forEach((_, k) => this.cap(k).rec(c, o, this.taus[k])); }
  extra(): Record<string, number> | null {
    if (this.open || !this.outs.length) return null;
    return this.sd ? { out: this.yOut, on: this.on ? 1 : 0 } : { out: this.yOut };
  }
  save() { return this.sd ? [this.on ? 1 : 0] : []; }
  restore(s: any) { if (this.sd && Array.isArray(s) && s.length >= 1) this.on = s[0] !== 0; }
  // the FD blocks keep no iteration state: a turned-down step changes nothing here
  snap() { return 0; }
  unsnap(_s: any) {}
}

// ------------------------------------------------------- pot_dual, bridge

/** analog.rs Resistors: pot_dual (two ganged pots, linear or log taper, r_end at each end) and bridge_sensor (a full
 *  Wheatstone bridge of r_bridge, unbalanced by (sens x + zero) mV/V) */
class Resistors extends Dev {
  spec = specOf({});
  r: [number, number, number][] = [];
  constructor(part: BscPart, n: number[]) { super(part, n); this.spec = SPECS[part.type]; }
  setup() {
    if (badPins(this)) return;
    const p = this.part;
    if (p.type === 'pot_dual') {
      const rr = num(p, 'r', 10e3), rEnd = num(p, 'r_end', 0.005 * rr), log = p.variant === 'log';
      const pos = clampf(num(p, 'pos', 0.5), 0, 1), f = log ? (Math.pow(10, 2 * pos) - 1) / 99 : pos;
      this.r = [];
      for (let g = 0; g < 2; g++) { this.r.push([rr * f + rEnd, 3 * g, 3 * g + 2], [rr * (1 - f) + rEnd, 3 * g + 2, 3 * g + 1]); }
    } else {
      // bridge_sensor: exc+, exc-, out+, out-
      const r = num(p, 'r_bridge', 350), delta = (num(p, 'sens', 2) * num(p, 'x', 0) + num(p, 'zero', 0)) * 1e-3;
      this.r = [[r * (1 - delta), 0, 2], [r * (1 + delta), 2, 1], [r * (1 + delta), 0, 3], [r * (1 - delta), 3, 1]];
    }
  }
  stampA(c: Ctx) { if (!this.open) for (const [r, a, b] of this.r) stG(c, this.n[a], this.n[b], 1 / r); }
  accept(c: Ctx) {
    if (this.open) return;
    const out = this.n.map(() => 0);
    for (const [r, a, b] of this.r) { const i = (nv(c, this.n[a]) - nv(c, this.n[b])) / r; out[a] += i; out[b] -= i; }
    this.pinI = out;
  }
}

// ---------------------------------------------------------------- timer556

/** analog.rs Timer556: two core 555 timers (the engine's timer555, pins gnd, trig, out, reset, ctrl, thr, dis, vcc) on the
 *  556's pins, sharing GND and VCC */
class Timer556 extends Dev {
  spec = specOf({});
  nl = true; iter = true;
  a: Dev | null = null; b: Dev | null = null; map: number[][] = [];
  init(): string[] {
    this.loadDiags = [];
    if (badPins(this)) return [];
    const p = this.part, nm = names(p), i = (s: string) => nm.indexOf(s);
    const side = (k: string) => [i('GND'), i(`TRIG${k}`), i(`OUT${k}`), i(`RST${k}`), i(`CTRL${k}`), i(`THR${k}`), i(`DIS${k}`), i('VCC')];
    this.map = [side('1'), side('2')];
    const prev = this.a && this.b ? [this.a.save(), this.b.save()] : null;
    const mk = (m: number[]) => new CORE.timer555({ ...p, type: 'timer555', variant: undefined, pins: m.map(k => p.pins[k]), p: { ...(p.p ?? {}) } } as BscPart, m.map(k => this.n[k]));
    this.a = mk(this.map[0]); this.b = mk(this.map[1]);
    const errs = [...this.a.init(), ...this.b.init()].map(e => e.replace(/^[^:]*:/, `${this.id}:`));
    if (prev) { this.a.restore(prev[0]); this.b.restore(prev[1]); }
    return [...new Set(errs)];
  }
  each(f: (d: Dev) => void) { if (this.a && this.b) { f(this.a); f(this.b); } }
  stampA(c: Ctx) { this.each(d => d.stampA(c)); }
  stampZ(c: Ctx) { this.each(d => d.stampZ(c)); }
  stampNL(c: Ctx) { this.each(d => d.stampNL(c)); }
  update(c: Ctx) { let m = 0; this.each(d => { m = Math.max(m, d.update(c)); }); return m; }
  event(c: Ctx) { return !!this.a && !!this.b && (this.a.event(c) || this.b.event(c)); }
  run(c: Ctx, dc: boolean) {
    if (!this.a || !this.b) return;
    let ch = false;
    this.each(d => { d.changed = false; if (dc) d.dcAccept(c); else d.accept(c); if (d.changed) ch = true; d.changed = false; if (d.matrixChanged) { d.matrixChanged = false; this.matrixChanged = true; } });
    if (ch) this.changed = true;
    const out = this.n.map(() => 0);
    [this.a, this.b].forEach((d, s) => d.pinI.forEach((v, k) => { out[this.map[s][k]] += v; }));
    this.pinI = out;
  }
  accept(c: Ctx) { this.run(c, false); }
  dcAccept(c: Ctx) { this.dcRounds++; this.run(c, true); }
  /** the rounds of the DC point this part took part in (see save) */
  dcRounds = 0;
  nextBreakpoint(t: number) { return this.a && this.b ? Math.min(this.a.nextBreakpoint(t), this.b.nextBreakpoint(t)) : Infinity; }
  maxStep() { return this.a && this.b ? Math.min(this.a.maxStep(), this.b.maxStep()) : Infinity; }
  digital(out: [string, number, number][]) { this.each(d => out.push(['q', 1, (d as unknown as { q: boolean }).q ? 1 : 0])); }
  // analog.rs Timer556 has no save / restore: an edit rebuilds both timers in their start state, and the DC point's rounds
  // (engine.rs op_from) never see its state, so a lone 556 astable takes all 20 rounds there; the round count stands in for
  // the state in the JS engine's round check, which would otherwise stop at the first repeat
  save() { return [this.dcRounds]; }
  restore(_s: any) {}
  snap() { return this.a && this.b ? [this.a.snap(), this.b.snap()] : null; }
  unsnap(s: any) { if (this.a && this.b && Array.isArray(s)) { this.a.unsnap(s[0]); this.b.unsnap(s[1]); } }
}

// ----------------------------------------------------------------- digipot

type Phase = 0 | 1 | 2 | 3 | 4; // Idle, Addr, Write, Read, Ignore
/** models_a.rs I2cTarget: a bit-level I2C target at 7-bit address addr (START / STOP, address ACK, written bytes ACKed,
 *  reads driven on the falling clock edges, the master's ACK / NACK) */
class I2cTarget {
  phase: Phase = 0; bit = 0; shift = 0; low = false; mack = false; scl = true; sda = true;
  constructor(public addr: number) { this.addr &= 0x7f; }
  setLevels(scl: boolean, sda: boolean) { this.scl = scl; this.sda = sda; }
  step(scl: boolean, sda: boolean, data: number): number | null {
    const scl0 = this.scl, sda0 = this.sda;
    this.scl = scl; this.sda = sda;
    let wrote: number | null = null;
    if (scl && scl0 && sda !== sda0) {
      // SDA moves while SCL is high: START (falling) or STOP (rising)
      this.low = false; this.bit = 0; this.shift = 0;
      this.phase = sda ? 0 : 1;
      return null;
    }
    if (scl && !scl0) {
      if ((this.phase === 1 || this.phase === 2) && this.bit < 8) this.shift = ((this.shift << 1) | (sda ? 1 : 0)) & 0xff;
      else if (this.phase === 3 && this.bit === 8) this.mack = !sda;
      if (this.phase !== 0 && this.phase !== 4) this.bit = Math.min(this.bit + 1, 9);
    } else if (!scl && scl0) {
      if (this.phase === 1 && this.bit === 8) { if (this.shift >> 1 === this.addr) this.low = true; else this.phase = 4; }
      else if (this.phase === 2 && this.bit === 8) { this.low = true; wrote = this.shift; }
      else if ((this.phase === 1 || this.phase === 2) && this.bit === 9) {
        this.low = false;
        if (this.phase === 1) this.phase = (this.shift & 1) === 1 ? 3 : 2;
        this.bit = 0; this.shift = 0;
        if (this.phase === 3) this.low = ((data >> 7) & 1) === 0;
      } else if (this.phase === 3 && this.bit < 8) this.low = ((data >> (7 - this.bit)) & 1) === 0;
      else if (this.phase === 3 && this.bit === 8) this.low = false;
      else if (this.phase === 3) {
        // after the master's ACK clock: next byte, or stop sending on NACK
        this.bit = 0;
        if (this.mack) this.low = ((data >> 7) & 1) === 0; else { this.low = false; this.phase = 4; }
      }
    }
    return wrote;
  }
  save() { return [this.phase, this.bit, this.shift, this.low ? 1 : 0, this.mack ? 1 : 0, (this.scl ? 1 : 0) + 2 * (this.sda ? 1 : 0)]; }
  restore(s: number[]) {
    if (s.length < 6) return;
    const ph = Math.trunc(s[0]) & 0xff;
    this.phase = (ph >= 1 && ph <= 4 ? ph : 0) as Phase;
    this.bit = Math.trunc(s[1]) & 0xff; this.shift = Math.trunc(s[2]) & 0xff; this.low = s[3] !== 0; this.mack = s[4] !== 0;
    const lv = Math.trunc(s[5]) & 0xff;
    this.scl = (lv & 1) === 1; this.sda = (lv & 2) === 2;
  }
  clone() { const t = new I2cTarget(this.addr); t.restore(this.save()); return t; }
}

/** analog.rs Digipot: X9C up / down (nINC falling while nCS low moves the wiper, U/nD high = up), MCP41x1 SPI (a 16-bit
 *  command on SCK rising while nCS low, 0000 00 + 10 data bits writes wiper 0) and MCP4017 I2C (7 bits, a read returns the
 *  wiper, SDA pulled low through 100 ohm); the wiper resistance r_w in series with W; the inputs read at half the supply. */
class Digipot extends Dev {
  spec = specOf({});
  pins: number[] = [0, 0, 0]; ctl: number[] = []; vss = 0; vdd = 0;
  r = 10e3; rw = 75; steps = 100; code = 50; codeParam = 50; rest = ''; mode = 0; lv = 0; shift = 0; nbits = 0;
  i2c: [I2cTarget, Contact] | null = null; built = false;
  constructor(part: BscPart, n: number[]) { super(part, n); this.spec = SPECS.digipot; }
  setup() {
    if (badPins(this)) return;
    const p = this.part, v = p.variant ?? 'updown', nm = names(p), i = (s: string) => nm.indexOf(s);
    // Digipot::update: the code slider moves the wiper; another key rebuilds with the wiper kept
    const rest = JSON.stringify([p.variant ?? null, Object.entries(p.p ?? {}).filter(([k]) => k !== 'code').sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))]);
    const code = num(p, 'code', 50);
    if (this.built && rest === this.rest) {
      if (code !== this.codeParam) { this.codeParam = code; this.code = clampf(code, 0, this.steps - 1); }
      this.matrixChanged = true;
      return;
    }
    const prev = this.built ? this.save() : null;
    this.rest = rest;
    if (v === 'spi') { this.pins = [i('P0A'), i('P0W'), i('P0B')]; this.ctl = [i('nCS'), i('SCK'), i('SDI_SDO')]; this.vss = i('VSS'); this.vdd = i('VDD'); this.mode = 1; }
    else if (v === 'i2c') { this.pins = [i('W'), i('W'), i('B')]; this.ctl = [i('SCL'), i('SDA')]; this.vss = i('VSS'); this.vdd = i('VDD'); this.mode = 2; }
    else { this.pins = [i('VH'), i('VW'), i('VL')]; this.ctl = [i('nINC'), i('U_nD'), i('nCS')]; this.vss = i('VSS'); this.vdd = i('VCC'); this.mode = 0; }
    this.steps = num(p, 'steps', v === 'spi' ? 129 : v === 'i2c' ? 128 : 100);
    // MCP4017: fixed address 0101111; SDA pulls low through about 100 ohm (VOL 0.4 V at 3 mA)
    this.i2c = v === 'i2c' ? [new I2cTarget(clampf(rround(num(p, 'addr', 47)), 0, 127)), new Contact(this.n[i('SDA')], this.n[i('VSS')], 100, 1e9, 20e-9, false)] : null;
    this.perStep = this.i2c !== null;
    this.r = num(p, 'r', 10e3); this.rw = num(p, 'r_w', 75);
    this.code = clampf(code, 0, this.steps - 1); this.codeParam = code;
    this.lv = 0; this.shift = 0; this.nbits = 0;
    if (prev) this.restore(prev);
    this.built = true;
  }
  f() { return this.code / (this.steps - 1); }
  read(c: Ctx) {
    const g = nv(c, this.n[this.vss]), th = 0.5 * (nv(c, this.n[this.vdd]) - g);
    let b = 0;
    this.ctl.forEach((pin, k) => { if (nv(c, this.n[pin]) - g > th) b |= 1 << k; });
    return b;
  }
  /** (H - W, W - L); the wiper resistance is in series with W */
  rs(): [number, number] { const f = this.f(); return [this.r * (1 - f) + this.rw, this.r * f + this.rw]; }
  stampA(c: Ctx) {
    if (this.open) return;
    const [rh, rl] = this.rs();
    if (this.mode !== 2) stG(c, this.n[this.pins[0]], this.n[this.pins[1]], 1 / rh);
    stG(c, this.n[this.pins[1]], this.n[this.pins[2]], 1 / rl);
    if (this.i2c) this.i2c[1].stamp(c);
  }
  nextBreakpoint(t: number) { return this.i2c ? this.i2c[1].nextBreakpoint(t) : Infinity; }
  event(c: Ctx) { return !this.open && !c.dc && this.ctl.length > 0 && this.read(c) !== this.lv; }
  accept(c: Ctx) {
    if (this.open) return;
    const ch = this.step(c);
    if (ch) { this.changed = true; this.matrixChanged = true; }
    this.pinsAt(c);
  }
  step(c: Ctx): boolean {
    if (!this.ctl.length) return false;
    const b = this.read(c), prev = this.lv;
    this.lv = b;
    if (this.i2c) {
      // I2C: SCL bit 0, SDA bit 1; a write sets the wiper (7 bits, MCP4017), a read returns it
      const [tg, sw] = this.i2c, scl = (b & 1) === 1, sda = ((b >> 1) & 1) === 1;
      if (c.dc) { tg.setLevels(scl, sda); return sw.accept(c.t); }
      const old = this.code, mask = this.steps > 128 ? 0xff : 0x7f;
      const w = tg.step(scl, sda, (rround(this.code) & 0xff) & mask);
      if (w !== null) this.code = clampf(w & mask, 0, this.steps - 1);
      let ch = this.code !== old;
      if (tg.low !== sw.closed()) { sw.go(c.t, tg.low, 0); ch = true; }
      return sw.accept(c.t) || ch;
    }
    if (c.dc || b === prev) return false;
    const fell = (k: number) => ((prev >> k) & 1) === 1 && ((b >> k) & 1) === 0;
    const rose = (k: number) => ((prev >> k) & 1) === 0 && ((b >> k) & 1) === 1;
    const old = this.code;
    if (this.mode === 0) {
      // X9C: nINC falling while nCS low moves the wiper (U/nD high = up)
      if (fell(0) && ((b >> 2) & 1) === 0) { const up = ((b >> 1) & 1) === 1; this.code = clampf(this.code + (up ? 1 : -1), 0, this.steps - 1); }
    } else {
      // MCP41x1: 16-bit command on SCK rising while nCS low; 0000 00 dddddddddd = write wiper 0
      if (rose(0)) { this.shift = 0; this.nbits = 0; }
      if (fell(0)) { this.shift = 0; this.nbits = 0; }
      if ((b & 1) === 0 && rose(1)) {
        this.shift = ((this.shift << 1) | ((b >> 2) & 1)) >>> 0;
        this.nbits += 1;
        if (this.nbits === 16) {
          if (this.shift >>> 10 === 0) this.code = clampf(this.shift & 0x3ff, 0, this.steps - 1);
          this.nbits = 0; this.shift = 0;
        }
      }
    }
    return this.code !== old;
  }
  pinsAt(c: Ctx) {
    const out = this.n.map(() => 0), [rh, rl] = this.rs(), X = (k: number) => nv(c, this.n[k]);
    const ih = this.mode !== 2 ? (X(this.pins[0]) - X(this.pins[1])) / rh : 0, il = (X(this.pins[1]) - X(this.pins[2])) / rl;
    out[this.pins[0]] += ih; out[this.pins[1]] += il - ih; out[this.pins[2]] -= il;
    if (this.i2c) { const i = this.i2c[1].current(c); out[this.ctl[1]] += i; out[this.vss] -= i; }
    this.pinI = out;
  }
  extra() { return this.open ? null : { code: this.code }; }
  save() {
    const v = [this.code, this.lv, this.shift, this.nbits];
    if (this.i2c) v.push(...this.i2c[0].save(), this.i2c[1].closed() ? 1 : 0);
    return v;
  }
  restore(s: any) {
    if (this.open || !Array.isArray(s)) return;
    if (s.length >= 4) { this.code = clampf(s[0], 0, this.steps - 1); this.lv = Math.trunc(s[1]) & 0xff; this.shift = Math.max(Math.trunc(s[2]), 0) >>> 0; this.nbits = Math.max(Math.trunc(s[3]), 0); }
    if (this.i2c && s.length >= 11) { this.i2c[0].restore(s.slice(4, 11)); this.i2c[1].setNow(s[10] !== 0); }
  }
}

export const DEVICES: Record<string, DevCtor> = { inamp: Amp, mult: Amp, audioamp: Amp, pot_dual: Resistors, bridge_sensor: Resistors, timer556: Timer556, digipot: Digipot };
export const DISCRETE: string[] = ['timer556', 'digipot'];
/** analog.rs dc_info: every pin in one group (an lm386's BYP is optional, it still joins the group) */
export function dcGroups(part: BscPart): number[][] | null {
  return part.type in DEVICES ? [Array.from({ length: part.pins.length }, (_, i) => i)] : null;
}
