// The sensor modules, RF parts and the rest of crates/bs-engine/src/devices/ext/modules.rs and models_b.rs, line for line:
// mic (electret: the JFET's drain current i_d + v_sound / 2.2 k behind tanh(V / 0.3); mems_analog: vbias + v_sound behind
// 200 ohm from its own supply, 150 uA; mems_pdm: a first-order sigma-delta modulator clocked by CLK, LR picking the half
// it drives DATA in), gas (heater r_h, sensing Rs = r0 (ppm / ppm0)^-k, ten times high while cold, warming over tau_heat
// with the heater power), the RF passives antenna, attenuator, saw and balun (modules.rs Rlc), peltier (v = r i + S dT,
// cth d(dT)/dt + dT / rth = S T i - i^2 r / 2), ota (Iout = Iabc tanh(vd / 2 Vt), its output compliance and Early
// resistance, one forward-difference block), irrx (models_b.rs Irrx: OUT open collector with 30 k to VS, low n_min carrier
// cycles after a carrier near f0 starts, released t_gap after it stops; the live carrier switch and the NEC frame of
// code) and rfamp (models_b.rs RfAmp: a Thevenin 2 G vin behind z_out compressed by vsat tanh, a pole at f3db, gated by
// the supply).
// irrx's optical link to an IR LED needs the LED's nets appended (engine.rs with_link), which this engine does not do: a
// link reads as no link here.
import type { BscPart } from '../../types';
import { Dev, Edge, nv, stG, stI, at, row, ag0, smax2, softplus, fdStamp, fdIter, VT, type Ctx, type LteRec, type ParamSpec } from '../devices';
import type { DevCtor } from './index';
import { num, has, Cap2 } from '../j1/common';
import { driveI } from '../j4/bcommon';
import { Coil, State, supStamp, supI, OptLink, variantErr } from './common-f';

/** tables.rs names */
const NAMES: Record<string, Record<string, string[]>> = {
  mic: { '*': ['out', 'gnd'], electret: ['out', 'gnd'], mems_analog: ['VDD', 'GND', 'OUT'], mems_pdm: ['VDD', 'GND', 'CLK', 'DATA', 'LR'] },
  irrx: { '*': ['OUT', 'GND', 'VS'] },
  antenna: { '*': ['feed'], mono: ['feed'], dipole: ['feed+', 'feed-'], chip: ['feed', 'gnd'], pcb: ['feed', 'gnd'] },
  saw: { '*': ['IN', 'OUT', 'GND'] },
  balun: { '*': ['UNBAL', 'GND', 'BAL+', 'BAL-'], '1:1': ['UNBAL', 'GND', 'BAL+', 'BAL-'], '1:2': ['UNBAL', 'GND', 'BAL+', 'BAL-'], '1:4': ['UNBAL', 'GND', 'BAL+', 'BAL-'] },
  rfamp: { '*': ['IN', 'OUT', 'VCC', 'GND'] },
  attenuator: { '*': ['IN', 'OUT', 'GND'] },
  peltier: { '*': ['+', '-'] },
  gas: { '*': ['h1', 'h2', 'a', 'b'], mq2: ['h1', 'h2', 'a', 'b'], mq135: ['h1', 'h2', 'a', 'b'], mq7: ['h1', 'h2', 'a', 'b'] },
  ota: { '*': ['in+', 'in-', 'iabc', 'out', 'v+', 'v-'] },
};
const names = (p: BscPart) => { const t = NAMES[p.type]; return (p.variant !== undefined && t[p.variant]) || t['*']; };
const variants = (kind: string) => Object.keys(NAMES[kind]).filter(v => v !== '*');
/** models_b.rs check_part: a variant the table does not have */
function badVariant(p: BscPart) { const vs = variants(p.type); return p.variant !== undefined && vs.length > 0 && !vs.includes(p.variant) ? variantErr(p, vs) : null; }
/** the Drive's matrix part (common.rs Drive::load with c = 0) and its rhs part for a level c */
function driveA(c: Ctx, o: number, h: number, l: number, g: number, w: number) {
  const nd = [o, h, l], jrow = [g, -g * w, -g * (1 - w)], wr = [1, -w, -(1 - w)];
  for (let r = 0; r < 3; r++) for (let q = 0; q < 3; q++) at(c, nd[r] - 1, nd[q] - 1, wr[r] * jrow[q]);
}
function driveZ(c: Ctx, o: number, h: number, l: number, g: number, w: number, k: number) {
  const i0 = -g * k;
  if (i0 === 0) return;
  if (o > 0) c.z[o - 1] -= i0;
  if (h > 0) c.z[h - 1] += w * i0;
  if (l > 0) c.z[l - 1] += (1 - w) * i0;
}

// --------------------------------------------------------------------- mic

/** modules.rs Mic (electret, mems_analog) */
class Mic extends Dev {
  spec: ParamSpec = {};
  nl = true; iter = true; rust = true;
  mems = false; out = 0; gnd = 1; vdd = -1; amp = 0; f = 1e3; iD = 0.5e-3; vbias = 0.9; ok = true;
  setup() {
    const p = this.part, bad = badVariant(p);
    if (bad) { this.ok = false; this.loadDiags = [bad]; return; }
    const nm = names(p), i = (s: string) => nm.indexOf(s);
    this.mems = (p.variant ?? 'electret') === 'mems_analog';
    if (this.mems) { this.out = i('OUT'); this.gnd = i('GND'); this.vdd = i('VDD'); } else { this.out = i('out'); this.gnd = i('gnd'); this.vdd = -1; }
    const v1pa = Math.pow(10, num(p, 'sens', -42) / 20);
    this.amp = v1pa * Math.pow(10, (num(p, 'spl', 94) - 94) / 20) * Math.sqrt(2);
    this.f = num(p, 'tone_f', 1e3); this.iD = num(p, 'i_d', 0.5e-3); this.vbias = num(p, 'vbias', 0.9);
  }
  vs(t: number) { return this.amp * Math.sin(2 * Math.PI * this.f * t); }
  ie(v: number, t: number): [number, number] {
    const th = Math.tanh(v / 0.3), i0 = Math.max(this.iD + this.vs(t) / 2.2e3, 0);
    return [i0 * th, i0 * (1 - th * th) / 0.3];
  }
  hi() { return this.vdd >= 0 ? this.n[this.vdd] : this.n[this.gnd]; }
  stampA(c: Ctx) { if (this.ok && this.mems) driveA(c, this.n[this.out], this.hi(), this.n[this.gnd], 1 / 200, 0); }
  stampZ(c: Ctx) { if (this.ok && this.mems) driveZ(c, this.n[this.out], this.hi(), this.n[this.gnd], 1 / 200, 0, this.vbias + this.vs(c.t)); }
  stampNL(c: Ctx) {
    if (!this.ok) return;
    const o = this.n[this.out], g = this.n[this.gnd];
    if (this.mems) { supStamp(c, this.n[this.vdd], g, 150e-6); return; }
    const v = nv(c, o) - nv(c, g), [i, gg] = this.ie(v, c.t);
    stG(c, o, g, gg + 1e-9); stI(c, o, g, i - gg * v);
  }
  maxStep() { return this.ok ? 1 / (20 * this.f) : Infinity; }
  accept(c: Ctx) {
    if (!this.ok) return;
    // pin currents at the last solution: the tone phase is not stored, the DC part is used (modules.rs pin_currents)
    const out = this.n.map(() => 0), o = this.n[this.out], g = this.n[this.gnd];
    if (this.mems) {
      const [i, ih, il] = driveI(c, o, this.hi(), g, 1 / 200, 0, this.vbias), is = supI(c, this.n[this.vdd], g, 150e-6);
      out[this.out] += i; out[this.vdd] += ih + is; out[this.gnd] += il - is;
    } else {
      const i = this.ie(nv(c, o) - nv(c, g), 0)[0];
      out[this.out] += i; out[this.gnd] -= i;
    }
    this.pinI = out;
  }
}

const PDM_VDD = 0, PDM_GND = 1, PDM_CLK = 2, PDM_DATA = 3, PDM_LR = 4;
/** modules.rs PdmMic (mic mems_pdm) */
class PdmMic extends Dev {
  spec: ParamSpec = {};
  nl = true; iter = true; rust = true; perStep = true;
  amp = 0; f = 1e3; acc = 0; bit = false; clk = false; lr = false; drive = new Edge(0, 2e-9); en = new Edge(0, 2e-9); ones = 0; bits = 0; tAcc = 0;
  setup() {
    const p = this.part;
    this.amp = Math.min(Math.pow(10, (num(p, 'spl', 94) - 94 + num(p, 'sens_dbfs', -26)) / 20), 1);
    this.f = num(p, 'tone_f', 1e3);
  }
  levels(c: Ctx): [boolean, boolean] {
    const n = this.n, g = nv(c, n[PDM_GND]), vdd = Math.max(nv(c, n[PDM_VDD]) - g, 0.5), ck = nv(c, n[PDM_CLK]) - g;
    return [this.clk ? ck > 0.4 * vdd : ck > 0.6 * vdd, nv(c, n[PDM_LR]) - g > 0.5 * vdd];
  }
  g(t: number) { return this.en.value(t) / 100 + 1e-9; }
  stampA(c: Ctx) {
    const n = this.n;
    driveA(c, n[PDM_DATA], n[PDM_VDD], n[PDM_GND], this.g(c.t), this.drive.value(c.t));
    stG(c, n[PDM_CLK], n[PDM_GND], 1e-6); stG(c, n[PDM_LR], n[PDM_GND], 1e-6);
  }
  stampNL(c: Ctx) { supStamp(c, this.n[PDM_VDD], this.n[PDM_GND], 0.6e-3); }
  event(c: Ctx) { if (c.dc) return false; const [k, l] = this.levels(c); return k !== this.clk || l !== this.lr; }
  accept(c: Ctx) {
    this.tAcc = c.t;
    const [clk, lr] = this.levels(c), edge = clk !== this.clk;
    this.clk = clk; this.lr = lr;
    if (!c.dc && edge) {
      // our half: CLK high for LR low, CLK low for LR high
      if (clk !== lr) {
        const xin = this.amp * Math.sin(2 * Math.PI * this.f * c.t), y = this.bit ? 1 : -1;
        this.acc += xin - y;
        this.bit = this.acc >= 0;
        this.bits++; this.ones += this.bit ? 1 : 0;
        this.drive.goDelayed(c.t, 15e-9, this.bit ? 1 : 0);
        this.en.goDelayed(c.t, 15e-9, 1);
      } else this.en.goDelayed(c.t, 5e-9, 0);
      this.changed = true;
    }
    const n = this.n, out = n.map(() => 0);
    const [i, ih, il] = driveI(c, n[PDM_DATA], n[PDM_VDD], n[PDM_GND], this.g(this.tAcc), this.drive.value(this.tAcc), 0);
    out[PDM_DATA] += i; out[PDM_VDD] += ih; out[PDM_GND] += il;
    const iq = supI(c, n[PDM_VDD], n[PDM_GND], 0.6e-3);
    out[PDM_VDD] += iq; out[PDM_GND] -= iq;
    for (const k of [PDM_CLK, PDM_LR]) { const ip = (nv(c, n[k]) - nv(c, n[PDM_GND])) * 1e-6; out[k] += ip; out[PDM_GND] -= ip; }
    this.pinI = out;
  }
  nextBreakpoint(t: number) { return Math.min(this.drive.nextBreakpoint(t), this.en.nextBreakpoint(t)); }
  extra() { return { density: this.bits > 0 ? this.ones / this.bits : 0.5 }; }
  snap() { return [this.acc, this.bit, this.clk, this.lr, this.drive.clone(), this.en.clone(), this.ones, this.bits, this.tAcc]; }
  unsnap(s: any) { [this.acc, this.bit, this.clk, this.lr] = s; this.drive = s[4].clone(); this.en = s[5].clone(); this.ones = s[6]; this.bits = s[7]; this.tAcc = s[8]; }
}
const MicAny = function (part: BscPart, n: number[]) { return part.variant === 'mems_pdm' ? new PdmMic(part, n) : new Mic(part, n); } as unknown as DevCtor;

// ------------------------------------------------------------- rf passives

/** modules.rs Rlc: elements (kind, a, b, value): 0 R, 1 L (a branch), 2 C; node k >= pins = internal node, -1 = ground */
class Rlc extends Dev {
  spec: ParamSpec = {};
  atLoad = true;
  el: [number, number, number, number][] = []; coils: Coil[] = []; caps: Cap2[] = []; mutual: number | null = null; f1 = new State(); f2 = new State(); ok = true;
  setup() {
    const p = this.part, n = this.n.length, bad = badVariant(p);
    if (bad) { this.ok = false; this.loadDiags = [bad]; return; }
    const el: [number, number, number, number][] = [];
    let internal = 0;
    this.mutual = null;
    if (p.type === 'antenna') {
      const r = num(p, 'r_rad', 50), x = num(p, 'x', 0), f0 = num(p, 'f0', 2.45e9);
      const [a, b] = n === 1 ? [0, -1] : [0, 1];
      if (x === 0) el.push([0, a, b, r]);
      else {
        internal = 1;
        el.push([0, a, n, r]);
        if (x > 0) el.push([1, n, b, x / (2 * Math.PI * f0)]); else el.push([2, n, b, 1 / (2 * Math.PI * f0 * -x)]);
      }
    } else if (p.type === 'attenuator') {
      const k = Math.pow(10, num(p, 'atten_db', 10) / 20), z0 = num(p, 'z0', 50);
      const rsh = z0 * (k + 1) / (k - 1), rse = z0 * (k * k - 1) / (2 * k);
      el.push([0, 0, 2, rsh], [0, 0, 1, rse], [0, 1, 2, rsh]);
    } else if (p.type === 'saw') {
      const f0 = num(p, 'f0', 433.92e6), bw = num(p, 'bw', 1e6), il = num(p, 'il_db', 2.5), z0 = num(p, 'z0', 50);
      const r = 2 * z0 * (Math.pow(10, il / 20) - 1), l = (f0 / bw) * (2 * z0 + r) / (2 * Math.PI * f0), c = 1 / (Math.pow(2 * Math.PI * f0, 2) * l);
      internal = 2;
      el.push([0, 0, n, Math.max(r, 1e-3)], [2, n, n + 1, c], [1, n + 1, 1, l]);
    } else {
      const ratio = p.variant === '1:2' ? Math.SQRT2 : p.variant === '1:4' ? 2 : num(p, 'ratio', 1);
      const lp = num(p, 'lp', 200e-9), k = num(p, 'k', 0.9999);
      el.push([1, 0, 1, lp], [1, 2, 3, lp * ratio * ratio]);
      this.mutual = k * Math.sqrt(lp * lp * ratio * ratio);
    }
    this.el = el; this.nInternal = internal; this.nBranch = el.filter(e => e[0] === 1).length;
    this.coils = []; this.caps = [];
  }
  node(k: number) { return k < 0 ? 0 : k < this.n.length ? this.n[k] : this.internal[k - this.n.length]; }
  prep() {
    if (this.coils.length || this.caps.length || !this.el.length) return;
    let br = this.br;
    for (const [kind, a, b, v] of this.el) {
      if (kind === 1) { const c = new Coil(this.node(a), this.node(b), 0, this.mutual === null ? v : 0); c.br = br++; this.coils.push(c); }
      else if (kind === 2) this.caps.push(new Cap2(this.node(a), this.node(b)));
    }
  }
  vals(kind: number) { return this.el.filter(e => e[0] === kind).map(e => e[3]); }
  stampA(c: Ctx) {
    if (!this.ok) return;
    this.prep();
    const cv = this.vals(2);
    for (const [kind, a, b, v] of this.el) if (kind === 0) stG(c, this.node(a), this.node(b), 1 / v);
    this.coils.forEach(k => k.stampA(c));
    this.caps.forEach((k, j) => k.stampA(c, cv[j]));
    if (this.mutual !== null) {
      const [l1, l2] = this.vals(1), g = ag0(c), [b1, b2] = [this.coils[0].br, this.coils[1].br];
      at(c, b1, b1, -g * l1); at(c, b2, b2, -g * l2); at(c, b1, b2, -g * this.mutual); at(c, b2, b1, -g * this.mutual);
    }
  }
  stampZ(c: Ctx) {
    if (!this.ok) return;
    this.prep();
    const cv = this.vals(2);
    this.coils.forEach(k => k.stampZ(c));
    this.caps.forEach((k, j) => k.stampZ(c, cv[j]));
    if (this.mutual !== null) { c.z[this.coils[0].br] += this.f1.hist(c); c.z[this.coils[1].br] += this.f2.hist(c); }
  }
  fl(c: Ctx): [number, number] { const [l1, l2] = this.vals(1), i1 = c.x[this.coils[0].br], i2 = c.x[this.coils[1].br], m = this.mutual!; return [l1 * i1 + m * i2, m * i1 + l2 * i2]; }
  accept(c: Ctx) {
    if (!this.ok) return;
    this.prep();
    const cv = this.vals(2);
    this.coils.forEach(k => k.accept(c));
    this.caps.forEach((k, j) => k.accept(c, cv[j]));
    if (this.mutual !== null) { const [f1, f2] = this.fl(c); this.f1.accept(c, f1); this.f2.accept(c, f2); }
    const n = this.n.length, out = this.n.map(() => 0);
    let li = 0, ci = 0;
    for (const [kind, a, b, v] of this.el) {
      const i = kind === 0 ? (nv(c, this.node(a)) - nv(c, this.node(b))) / v : kind === 1 ? this.coils[li++].i(c) : this.caps[ci++].current();
      if (a >= 0 && a < n) out[a] += i;
      if (b >= 0 && b < n) out[b] -= i;
    }
    this.pinI = out;
  }
  lte(c: Ctx, o: LteRec) {
    if (!this.ok) return;
    this.prep();
    const cv = this.vals(2);
    // the Rust order of the states: each element's in turn (a Coil's flux, a Cap2's charge), the coupled fluxes last
    let li = 0, ci = 0;
    for (const [kind] of this.el) { if (kind === 1) this.coils[li++].rec(c, o); else if (kind === 2) { this.caps[ci].rec(c, o, cv[ci]); ci++; } }
    if (this.mutual !== null) { const [f1, f2] = this.fl(c); this.f1.rec(c, o, f1); this.f2.rec(c, o, f2); }
  }
}

// ----------------------------------------------------------------- peltier

/** modules.rs Peltier: the module a branch (r, no L), dT an internal node with cth 5 J/K */
class Peltier extends Dev {
  spec: ParamSpec = {};
  nl = true; iter = true; rust = true;
  nBranch = 1; nInternal = 1;
  coil = new Coil(0, 0, 2, 0); r = 2; s = 0.05; rth = 1; cth = 5; st = new State(false);
  setup() { const p = this.part; this.r = num(p, 'r', 2); this.coil.r = this.r; this.s = num(p, 'seebeck', 0.05); this.rth = num(p, 'rth', 1); }
  th() { return this.internal[0]; }
  prep() { this.coil.a = this.n[0]; this.coil.b = this.n[1]; this.coil.br = this.br; }
  stampA(c: Ctx) {
    this.prep();
    this.coil.stampA(c);
    const th = row(this.th()), br = this.br;
    at(c, br, th, -this.s);
    at(c, th, th, 1 / this.rth + ag0(c) * this.cth);
  }
  stampZ(c: Ctx) { this.prep(); this.coil.stampZ(c); c.z[row(this.th())] -= this.st.hist(c); }
  stampNL(c: Ctx) {
    const br = this.br, th = row(this.th()), i = c.x[br];
    const q = this.s * 300 * i - 0.5 * i * i * this.r, dq = this.s * 300 - i * this.r;
    at(c, th, br, -dq);
    c.z[th] += q - dq * i;
  }
  accept(c: Ctx) {
    this.prep();
    this.coil.accept(c);
    this.st.accept(c, this.cth * nv(c, this.th()));
    const i = this.coil.i(c);
    this.pinI = [i, -i];
    this.dT = nv(c, this.th());
  }
  dT = 0;
  lte(c: Ctx, o: LteRec) { this.prep(); this.coil.rec(c, o); this.st.rec(c, o, this.cth * nv(c, this.th())); }
  extra() { return { dT: this.dT }; }
}

// --------------------------------------------------------------------- gas

/** modules.rs gas_curve: (r0, ppm0, k) per variant */
export function gasCurve(v: string | undefined): [number, number, number] {
  return v === 'mq135' ? [76.6e3, 116.6, 1 / 2.769] : v === 'mq7' ? [10e3, 99.04, 1 / 1.518] : [10e3, 574.25, 1 / 2.222];
}
/** common.rs fmt: plain below 1e6 (rounded to 1e-9), else exponent form (inf as Rust prints it) */
const fmtNum = (x: number) => (!isFinite(x) ? (isNaN(x) ? 'NaN' : x > 0 ? 'inf' : '-inf') : x === 0 || (Math.abs(x) >= 1e-3 && Math.abs(x) < 1e6) ? String(Math.round(x * 1e9) / 1e9) : x.toExponential().replace('e+', 'e'));
/** modules.rs gas_rs: Rs = r0 (ppm / ppm0)^-k, the variant's curve for the keys the part does not set */
export function gasRs(p: BscPart): number {
  const [r0, ppm0, k] = gasCurve(p.variant);
  return num(p, 'r0', r0) * Math.pow(num(p, 'ppm', 100) / num(p, 'ppm0', ppm0), -num(p, 'k', k));
}
/** modules.rs gas_rs_check: E_PARAM when the curve gives no finite resistance above 0 */
function gasRsErr(p: BscPart, rs: number) {
  const [, ppm0, k] = gasCurve(p.variant);
  return {
    code: 'E_PARAM',
    message: `${p.id} (gas) sensor curve r0 (ppm / ppm0)^-k gives Rs = ${fmtNum(rs)} with k = ${fmtNum(num(p, 'k', k))}, ppm = ${fmtNum(num(p, 'ppm', 100))} and ppm0 = ${fmtNum(num(p, 'ppm0', ppm0))}: no finite resistance above 0.`,
    fix: `Set ${p.id} k to the slope of its data sheet curve (about 0.3 to 0.7 for the MQ sensors), or bring ppm closer to ppm0.`,
    severity: 'error' as const,
  };
}
/** modules.rs Gas */
class Gas extends Dev {
  spec: ParamSpec = {};
  perStep = true;
  rh = 33; rsClean = 10e3; tau = 30; warm = 0; pRef = 25 / 33; built = false; ok = true;
  setup() {
    const p = this.part;
    if (this.built) {
      // Gas::update: the same curve as the build. A value that gives no finite Rs is refused and the old Rs stays
      if (!this.ok) return;
      const rs = gasRs(p);
      if (isFinite(rs) && rs > 0) { this.rsClean = rs; this.loadDiags = []; } else this.loadDiags = [gasRsErr(p, rs)];
      return;
    }
    this.built = true;
    const bad = badVariant(p);
    if (bad) { this.ok = false; this.loadDiags = [bad]; return; }
    const rs = gasRs(p);
    if (!(isFinite(rs) && rs > 0)) { this.ok = false; this.loadDiags = [gasRsErr(p, rs)]; return; }
    this.rh = num(p, 'r_h', 33);
    this.rsClean = rs;
    this.tau = num(p, 'tau_heat', 30); this.pRef = 25 / this.rh;
  }
  rs() { return this.rsClean * (1 + 9 * (1 - Math.min(Math.max(this.warm, 0), 1))); }
  stampA(c: Ctx) { if (!this.ok) return; stG(c, this.n[0], this.n[1], 1 / this.rh); stG(c, this.n[2], this.n[3], 1 / this.rs()); }
  accept(c: Ctx) {
    if (!this.ok) return;
    const v = nv(c, this.n[0]) - nv(c, this.n[1]), pw = v * v / this.rh, target = Math.min(pw / this.pRef, 1.5);
    const h = Math.max(c.t - (c.tp ?? c.t), 0), old = this.warm;
    this.warm = c.dc ? target : target + (this.warm - target) * Math.exp(-h / this.tau);
    if (Math.abs(this.warm - old) > 1e-3) this.changed = true;
    const ih = v / this.rh, is = (nv(c, this.n[2]) - nv(c, this.n[3])) / this.rs();
    this.pinI = [ih, -ih, is, -is];
  }
  extra() { return this.ok ? { rs: this.rs(), warm: this.warm } : null; }
  save() { return [this.warm]; }
  restore(s: any) { if (Array.isArray(s) && s.length >= 1) this.warm = s[0]; }
}

// --------------------------------------------------------------------- ota

/** modules.rs OTA_ROUT_IABC: rout is given at Iabc = 500 uA (the CA3080 data sheet condition) */
const OTA_ROUT_IABC = 500e-6;
function otaI(rout: number, v: ArrayLike<number>, i: { [k: number]: number; length: number }) {
  const vd = v[0] - v[1];
  const iabc = 0.05 * softplus((v[2] - v[5] - 1.2) / 0.05) / 100;
  let io = iabc * Math.tanh(vd / (2 * VT));
  const room = (h: number) => 0.5 * (1 + Math.tanh((h - 0.8) / 0.05));
  const src = smax2(io, 0, 1e-12), srcC = src * room(v[4] - v[3]);
  io = srcC + (io - src) * room(v[3] - v[5]);
  i[0] = 0; i[1] = 0;
  const ir = (v[3] - 0.5 * (v[4] + v[5])) * iabc / (OTA_ROUT_IABC * rout);
  i[2] = iabc; i[3] = -io + ir; i[4] = srcC - 0.5 * ir; i[5] = -(i[2] + i[3] + i[4]);
}
/** modules.rs Ota: one forward-difference block over its six pins */
class Ota extends Dev {
  spec: ParamSpec = {};
  nl = true; iter = true; rust = true;
  rout = 1e7; lv: number[] = []; lw: number[] = []; ex = { i_out: 0, i_abc: 0 };
  private f = (v: ArrayLike<number>, o: { [k: number]: number; length: number }) => otaI(this.rout, v, o);
  setup() { this.rout = num(this.part, 'rout', 1e7); }
  stampNL(c: Ctx) { [this.lv, this.lw] = fdIter(c, this.n, this.lv, this.lw); fdStamp(c, this.n, this.lw, this.f as any); }
  accept(c: Ctx) {
    const v = this.n.map(n => nv(c, n)), out = new Array<number>(Math.max(this.n.length, 6)).fill(0);
    otaI(this.rout, v, out);
    this.pinI = out.slice(0, this.n.length);
    this.ex = { i_out: -out[3], i_abc: out[2] };
  }
  extra() { return this.ex; }
}

// ---------------------------------------------------------------- irrx

const IR_OUT = 0, IR_GND = 1, IR_VS = 2;
/** models_b.rs nec: the NEC frame of a 32-bit code from t0, (start, end) of each carrier burst */
function nec(code: number, t0: number): [number, number][] {
  const v: [number, number][] = [[t0, t0 + 9e-3]];
  let t = t0 + 9e-3 + 4.5e-3;
  for (let k = 0; k < 32; k++) {
    const bit = ((code >>> k) & 1) === 1;
    v.push([t, t + 562.5e-6]);
    t += 562.5e-6 + (bit ? 1687.5e-6 : 562.5e-6);
  }
  v.push([t, t + 562.5e-6]);
  return v;
}
/** models_b.rs Irrx (TSOP38238 / VS1838B) */
class Irrx extends Dev {
  spec: ParamSpec = {};
  nl = true; iter = true; rust = true; perStep = true;
  lvl = new Edge(1, 1e-6); f0 = 38e3; dOn = 10 / 38e3; tGap = 300e-6; iTh = 1e-3; bursts: [number, number][] = [];
  ir = false; irOn = Infinity; irOff = -1; em: OptLink | null = null; light = false; runOn = Infinity; last = -1; cycles = 0; fOn = Infinity; fOff = -1; tAcc = 0; built = false;
  setup() {
    const p = this.part;
    if (this.built) {
      const ir = num(p, 'carrier', 0) >= 0.5;
      if (ir !== this.ir) { this.ir = ir; if (ir) { this.irOn = this.tAcc; this.irOff = Infinity; } else this.irOff = this.tAcc; }
      return;
    }
    this.built = true;
    this.f0 = num(p, 'f0', 38e3);
    // `code as u32`: a saturating cast of the number
    const code = num(p, 'code', 0), u = Number.isNaN(code) ? 0 : Math.min(Math.max(Math.trunc(code), 0), 4294967295);
    this.bursts = has(p, 'code') ? nec(u, 10e-3) : [];
    this.ir = num(p, 'carrier', 0) >= 0.5;
    this.irOn = this.ir ? -1 : Infinity; this.irOff = this.ir ? Infinity : -1;
    this.dOn = num(p, 'n_min', 10) / this.f0; this.tGap = num(p, 't_gap', 300e-6); this.iTh = num(p, 'i_th', 1e-3);
    this.em = OptLink.from(p, this.n);
  }
  win(on: number, off: number, t: number) { return off - on >= this.dOn && t >= on + this.dOn && t < off + this.tGap; }
  detected(t: number) {
    const live = this.win(this.irOn, this.irOff, t) || (this.ir && t >= this.irOn + this.dOn);
    const link = this.win(this.fOn, this.fOff, t) || (this.cycles > 0 && t >= this.runOn + this.dOn);
    return live || link || this.bursts.some(([a, b]) => this.win(a, b, t));
  }
  drive(t: number) { return Math.max((1 - this.lvl.value(t)) / 50, 1e-9); }
  emI(c: Ctx) { return this.em ? this.em.iv(this.em.v(c))[0] : 0; }
  stampA(c: Ctx) {
    const n = this.n;
    driveA(c, n[IR_OUT], n[IR_VS], n[IR_GND], this.drive(c.t), 0);
    stG(c, n[IR_OUT], n[IR_VS], 1 / 30e3);
  }
  stampNL(c: Ctx) { supStamp(c, this.n[IR_VS], this.n[IR_GND], 0.4e-3, 0.3, 1e-12); }
  event(c: Ctx) { return !c.dc && this.em !== null && (this.emI(c) > this.iTh) !== this.light; }
  accept(c: Ctx) {
    const t = c.t;
    this.tAcc = t;
    if (this.em) {
      const lit = this.emI(c) > this.iTh;
      if (lit !== this.light) {
        this.light = lit;
        if (lit && !c.dc) {
          const ok = Math.abs((t - this.last) * this.f0 - 1) <= 0.1;
          if (this.cycles > 0 && ok) this.cycles++;
          else {
            if (this.cycles > 0) { this.fOn = this.runOn; this.fOff = this.last + 0.5 / this.f0; }
            this.runOn = t; this.cycles = 1;
          }
          this.last = t;
        }
      }
      if (this.cycles > 0 && t >= this.last + 1.5 / this.f0 - 1e-12) { this.fOn = this.runOn; this.fOff = this.last + 0.5 / this.f0; this.cycles = 0; }
    }
    const want = this.detected(t + 1e-12) ? 0 : 1;
    if (want !== this.lvl.target) {
      if (c.dc) this.lvl = new Edge(want, this.lvl.tr); else this.lvl.go(t, want);
      this.changed = true;
    }
    const n = this.n, out = n.map(() => 0);
    const [i, ih, il] = driveI(c, n[IR_OUT], n[IR_VS], n[IR_GND], this.drive(this.tAcc), 0, 0);
    out[IR_OUT] += i; out[IR_VS] += ih; out[IR_GND] += il;
    const is = supI(c, n[IR_VS], n[IR_GND], 0.4e-3, 0.3, 1e-12);
    out[IR_VS] += is; out[IR_GND] -= is;
    const ip = (nv(c, n[IR_OUT]) - nv(c, n[IR_VS])) / 30e3;
    out[IR_OUT] += ip; out[IR_VS] -= ip;
    this.pinI = out;
  }
  nextBreakpoint(t: number) {
    let b = this.lvl.nextBreakpoint(t);
    const cand = (v: number) => { if (v > t && v < b) b = v; };
    for (const [s, e] of this.bursts) { cand(s + this.dOn); cand(e + this.tGap); }
    cand(this.irOn + this.dOn); cand(this.irOff + this.tGap); cand(this.fOff + this.tGap);
    if (this.cycles > 0) { cand(this.runOn + this.dOn); cand(this.last + 1.5 / this.f0); }
    return b;
  }
  extra() { return { out: this.lvl.target, carrier: this.ir || this.cycles > 0 || this.bursts.some(([a, b]) => this.tAcc >= a && this.tAcc < b) ? 1 : 0 }; }
  save() { return [this.ir ? 1 : 0, this.irOn, this.irOff]; }
  restore(s: any) { if (Array.isArray(s) && s.length === 3) { this.ir = s[0] > 0.5; this.irOn = s[1]; this.irOff = s[2]; } }
  snap() { return [this.lvl.clone(), this.light, this.runOn, this.last, this.cycles, this.fOn, this.fOff, this.tAcc, this.ir, this.irOn, this.irOff]; }
  unsnap(s: any) { this.lvl = s[0].clone(); [, this.light, this.runOn, this.last, this.cycles, this.fOn, this.fOff, this.tAcc, this.ir, this.irOn, this.irOff] = s; }
}

// ---------------------------------------------------------------- rfamp

/** models_b.rs tanh_fund: the fundamental amplitude of tanh(a sin th) */
function tanhFund(a: number) {
  const n = 400;
  let s = 0;
  for (let k = 0; k < n; k++) { const th = Math.PI * (k + 0.5) / n; s += Math.tanh(a * Math.sin(th)) * Math.sin(th); }
  return 2 / Math.PI * s * Math.PI / n;
}
/** models_b.rs a_1db: the drive level at which tanh compresses its fundamental by 1 dB */
function a1db() {
  const target = Math.pow(10, -1 / 20);
  let lo = 0.01, hi = 3;
  for (let k = 0; k < 60; k++) { const m = 0.5 * (lo + hi); if (tanhFund(m) / m > target) lo = m; else hi = m; }
  return 0.5 * (lo + hi);
}
let A1DB: number | null = null;
/** models_b.rs RfAmp (IN, OUT, VCC, GND; Y internal) */
class RfAmp extends Dev {
  spec: ParamSpec = {};
  nl = true; iter = true; rust = true;
  nInternal = 1;
  av = 1; vsat = 1; vccOn = 2.7; tau = 1; icc = 30e-3; zIn = 50; zOut = 50; cy!: Cap2;
  lvT: number[] = []; lwT: number[] = []; lvO: number[] = []; lwO: number[] = [];
  setup() {
    const p = this.part, p1 = num(p, 'p1db', 15);
    this.zOut = num(p, 'z_out', 50);
    if (A1DB === null) A1DB = a1db();
    const vl = Math.sqrt(2 * 50 * Math.pow(10, (p1 - 30) / 10));
    this.vsat = vl * (50 + this.zOut) / 50 / tanhFund(A1DB);
    const g = Math.pow(10, num(p, 'gain_db', 15) / 20);
    this.av = g * (50 + this.zOut) / 50; this.vccOn = num(p, 'vcc_min', 2.7);
    this.tau = 1 / (2 * Math.PI * num(p, 'f3db', 3e9));
    this.icc = num(p, 'icc', 30e-3); this.zIn = num(p, 'z_in', 50);
  }
  y() { return this.internal[0]; }
  tgtN() { return [this.y(), this.n[0], this.n[3], this.n[2]]; }
  outN() { return [this.n[1], this.n[2], this.n[3], this.y()]; }
  private ft = (v: ArrayLike<number>, i: { [k: number]: number }) => {
    const vin = v[1] - v[2], pw = 0.5 * (1 + Math.tanh((v[3] - v[2] - 0.8 * this.vccOn) / (0.1 * this.vccOn)));
    const t = pw * this.vsat * Math.tanh(this.av * vin / this.vsat);
    i[0] = v[0] - (v[2] + t); i[1] = 0; i[2] = 0; i[3] = 0;
  };
  private fo = (v: ArrayLike<number>, i: { [k: number]: number }) => {
    const io = (v[0] - v[3]) / this.zOut;
    i[0] = io; i[1] = smax2(-io, 0, 1e-7); i[2] = -smax2(io, 0, 1e-7); i[3] = 0;
  };
  prep() { if (!this.cy) this.cy = new Cap2(this.y(), 0); }
  stampA(c: Ctx) { this.prep(); this.cy.stampA(c, this.tau); stG(c, this.n[0], this.n[3], 1 / this.zIn); }
  stampZ(c: Ctx) { this.prep(); this.cy.stampZ(c, this.tau); }
  stampNL(c: Ctx) {
    const tn = this.tgtN(), on = this.outN();
    [this.lvT, this.lwT] = fdIter(c, tn, this.lvT, this.lwT); fdStamp(c, tn, this.lwT, this.ft as any);
    [this.lvO, this.lwO] = fdIter(c, on, this.lvO, this.lwO); fdStamp(c, on, this.lwO, this.fo as any);
    supStamp(c, this.n[2], this.n[3], this.icc, 0.3, 1e-12);
  }
  accept(c: Ctx) {
    this.prep();
    this.cy.accept(c, this.tau);
    const i = [0, 0, 0, 0];
    this.fo(this.outN().map(n => nv(c, n)), i);
    const ir = (nv(c, this.n[0]) - nv(c, this.n[3])) / this.zIn, is = supI(c, this.n[2], this.n[3], this.icc, 0.3, 1e-12);
    this.pinI = [ir, i[0], i[1] + is, i[2] - ir - is];
    this.iccNow = is;
  }
  iccNow = 0;
  lte(c: Ctx, o: LteRec) { this.prep(); this.cy.rec(c, o, this.tau); }
  extra() { return { icc: this.iccNow }; }
}

export const DEVICES: Record<string, DevCtor> = {
  mic: MicAny, antenna: Rlc, attenuator: Rlc, saw: Rlc, balun: Rlc, peltier: Peltier, gas: Gas, ota: Ota, irrx: Irrx, rfamp: RfAmp,
};
export const DISCRETE: string[] = ['gas', 'irrx'];
/** modules.rs / models_b.rs dc_info */
export function dcGroups(part: BscPart): number[][] | null {
  if (!(part.type in DEVICES)) return null;
  const n = part.pins.length;
  switch (part.type) {
    case 'gas': case 'balun': return [[0, 1], [2, 3]];
    case 'saw': return [[0, 2], [1, 2]];
    case 'antenna': if (n === 1) return [[0, -1]]; break;
    case 'irrx': case 'rfamp': { const k = Math.min(n, NAMES[part.type]['*'].length); return [Array.from({ length: k }, (_, i) => i)]; }
  }
  return [Array.from({ length: n }, (_, i) => i)];
}
void row;
