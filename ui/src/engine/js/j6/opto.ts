// opto (transistor, transistor_b, darlington, triac, triac_zc, logic, slot, reflective): the optocouplers and
// opto-interrupters of crates/bs-engine/src/devices/ext/opto.rs Opto, line for line. The input is an LED (n 2, vf at if_test)
// with 30 pF across; its current is low-pass filtered (tau = tr / 2.2) on an internal node holding the current in mA
// (1 V = 1 mA). The transistor outputs are a common.rs Npn (is 1e-14, bf, br 1, 1 nS base-emitter leak) whose collector-base
// photodiode delivers (ctr(if) if k + iceo) / bf (k = 1, 1 - blocked or reflect, the darlington's two transistors 1 / (bf
// (bf + 1))). triac / triac_zc: the ssr.rs triac fired while the LED current is at least ift (zc: only while |v| < vinh),
// held until |i| < ih. logic (6N137): an open-collector output on while the filtered current is at least if_th and EN is
// high (10 k pull-up to VCC), after tp; VCC draws 7 mA. W_RATING once over bvceo.
import type { BscPart } from '../../types';
import { Dev, nv, at, stG, stI, JCapState, type Ctx, type LteRec, type ParamSpec } from '../devices';
import type { DevCtor } from './index';
import { num, Cap2, type CLed } from '../j1/common';
import { Npn, rating, type Wd } from '../j4/bcommon';
import { Triac, LedCmd, led, variantErr, solCtx } from './common-b';

const VARIANTS = ['transistor', 'transistor_b', 'darlington', 'triac', 'triac_zc', 'logic', 'slot', 'reflective'];
const pinCount = (v: string | undefined) => (v === 'transistor_b' ? 5 : v === 'logic' ? 6 : 4);

/** opto.rs iph: the photocurrent into the base and its derivative in the filter node (per V) */
function iph(ctr: number, ctrExp: number, ifTest: number, iceo: number, vf: number, k: number, scale: number): [number, number] {
  // linear through zero (no kink at the dark operating point)
  const i = vf * 1e-3;
  let g = ctr, dg = 0;
  if (ctrExp !== 0) {
    const a = Math.max(Math.abs(i), 1e-9 * ifTest), r = Math.pow(a / ifTest, ctrExp);
    g = ctr * r; dg = ctr * ctrExp * r / a * Math.sign(i);
  }
  return [(g * i * k + iceo) * scale, (g + dg * i) * k * scale * 1e-3];
}

interface Bjt { kind: 'bjt'; q1: Npn; q2: Npn | null; k: number; scale: number; c: number; b: number; bOwn: boolean }
interface Tri { kind: 'triac'; tr: Triac; cmd: LedCmd }
interface Logic { kind: 'logic'; sw: Triac; vcc: number; gnd: number; en: number; on: boolean; pend: [number, boolean] | null; tp: number; ifTh: number }

class Opto extends Dev {
  spec: ParamSpec = {};
  nl = true; iter = true; rust = true;
  ok = true; built = false; variant: string | undefined;
  led!: CLed; cj = new Cap2(0, 0); filt = new JCapState(); tau = 1e-6;
  ctr = 1; ctrExp = 0; ifTest = 10e-3; iceo = 1e-8; bvceo = 70;
  out!: Bjt | Tri | Logic; warned = false;
  diags: Wd[] = [];
  setup() {
    const p = this.part, v = p.variant, n = this.n;
    this.loadDiags = [];
    if (v !== undefined && !VARIANTS.includes(v)) { this.loadDiags = [variantErr(this.id, 'opto', v, VARIANTS)]; this.ok = false; this.open = true; return; }
    if (n.length !== pinCount(v)) { this.loadDiags = [{ code: 'E_MODEL', message: `The JS live engine has no model for opto variant ${v ?? 'transistor'} with ${n.length} pins (${this.id}), so it is left open.`, fix: 'Use the WASM engine or Simulate for this part type.', severity: 'warning' }]; this.ok = false; this.open = true; return; }
    // Opto::update: a slot's blocked or a reflective sensor's reflect changes in place
    if (this.built && this.ok && this.variant === v && this.out.kind === 'bjt' && (v === 'slot' || v === 'reflective')) {
      this.out.k = v === 'slot' ? 1 - num(p, 'blocked', 0) : num(p, 'reflect', 1);
      return;
    }
    const prev = this.built && this.ok ? this.save() : null;
    this.ok = true; this.variant = v;
    this.ifTest = num(p, 'if_test', 10e-3);
    const vf = num(p, 'vf', 1.2);
    this.led = led(n[0], n[1], vf, this.ifTest, 2);
    // a rebuilt part keeps the charge of its LED capacitance and filter (the integration goes on from them)
    const cjs = this.built ? this.cj.s : null;
    this.cj = new Cap2(n[0], n[1]);
    if (cjs) this.cj.s = cjs;
    const darl = v === 'darlington';
    const ctrDef = darl ? 5 : v === 'slot' ? 0.2 : v === 'reflective' ? 0.05 : 1;
    const tr = num(p, 'tr', darl ? 60e-6 : 4e-6), bf = num(p, 'bf', 300);
    this.tau = tr / 2.2;
    this.ctr = num(p, 'ctr', ctrDef); this.ctrExp = num(p, 'ctr_exp', 0); this.iceo = num(p, 'iceo', 1e-8); this.bvceo = num(p, 'bvceo', 70);
    this.nInternal = 1;
    if (v === 'triac' || v === 'triac_zc') {
      const vtm = num(p, 'vtm', 1.8), zc = v === 'triac_zc' ? num(p, 'vinh', 20) : null, ift = num(p, 'ift', 10e-3);
      const cmd = new LedCmd(led(n[0], n[1], vf, this.ifTest, 2), ift, 0.5 * ift, 0, 0);
      // on-state: 0.85 vtm knee + resistance so that v(100 mA) = vtm
      this.out = { kind: 'triac', tr: new Triac(n[3], n[2], 0.15 * vtm / 0.1, 1e9, 0.85 * vtm, num(p, 'ih', 1e-4), zc), cmd };
    } else if (v === 'logic') {
      const sw = new Triac(n[3], n[4], 10, 1e9, 0.4, Infinity, null);
      sw.unidirectional = true;
      this.out = { kind: 'logic', sw, vcc: n[2], gnd: n[4], en: n[5], on: false, pend: null, tp: num(p, 'tp', 50e-9), ifTh: num(p, 'if_th', 5e-3) };
    } else {
      const c = n[2], e = n[3], bOwn = v === 'transistor_b';
      const k = v === 'slot' ? 1 - num(p, 'blocked', 0) : v === 'reflective' ? num(p, 'reflect', 1) : 1;
      const q1 = new Npn(c, bOwn ? n[4] : 0, e, 1e-14, bf, 1); q1.gbe = 1e-9;
      let q2: Npn | null = null;
      if (darl) { q2 = new Npn(c, 0, e, 1e-14, bf, 1); q2.gbe = 1e-9; }
      // the internal nodes in opto.rs setup order: the filter node, the base (unless it is a pin), the darlington emitter
      this.nInternal = 1 + (bOwn ? 0 : 1) + (darl ? 1 : 0);
      this.out = { kind: 'bjt', q1, q2, k, scale: darl ? 1 / (bf * (bf + 1)) : 1 / bf, c, b: bOwn ? n[4] : 0, bOwn };
    }
    // the LED capacitance's and the filter's charges, the discrete decisions and the pin currents are the solution's
    // (engine.rs load_states_at_solution; xs is the stamp context's x)
    this.warned = false;
    this.pinI = this.n.map(() => 0);
    this.wired = false;
    if (prev) this.restore(prev);
    this.built = true;
  }
  /** the internal nodes are numbered after setup: put them into the transistors once */
  wired = false;
  get f() { return this.internal[0]; }
  wire() {
    if (this.wired || !this.internal.length) return;
    const o = this.out;
    if (o.kind === 'bjt') {
      let k = 1;
      if (!o.bOwn) { o.b = this.internal[k++]; }
      o.q1.b = o.b;
      if (o.q2) { const e1 = this.internal[k++]; o.q1.e = e1; o.q2.b = e1; }
    }
    this.wired = true;
  }
  stampA(c: Ctx) {
    if (!this.ok) return;
    this.wire();
    this.cj.stampA(c, 30e-12);
    const f = this.f;
    // row f: v + tau dv/dt - 1000 (id + gd (vak - vd)) = 0, the integration part here
    at(c, f - 1, f - 1, 1 + this.filt.k(c) * this.tau);
    if (this.out.kind === 'logic') stG(c, this.out.en, this.out.vcc, 1e-4);
  }
  stampZ(c: Ctx) {
    if (!this.ok) return;
    this.cj.stampZ(c, 30e-12);
    c.z[this.f - 1] -= this.filt.hist(c, this.tau * this.filt.v);
  }
  stampNL(c: Ctx) {
    if (!this.ok) return;
    this.wire();
    this.xs = c.x;
    const d = this.led, f = this.f;
    d.stamp(c);
    const vd = d.vd, id = d.id, gd = d.gd;
    at(c, f - 1, d.a - 1, -1000 * gd);
    at(c, f - 1, d.k - 1, 1000 * gd);
    c.z[f - 1] += 1000 * (id - gd * vd);
    const vf = c.x[f - 1], o = this.out;
    if (o.kind === 'bjt') {
      o.q1.stamp(c);
      o.q2?.stamp(c);
      // photocurrent c -> b inside the part
      const [ip, dip] = iph(this.ctr, this.ctrExp, this.ifTest, this.iceo, vf, o.k, o.scale);
      at(c, o.c - 1, f - 1, dip);
      at(c, o.b - 1, f - 1, -dip);
      if (o.c > 0) c.z[o.c - 1] -= ip - dip * vf;
      if (o.b > 0) c.z[o.b - 1] += ip - dip * vf;
    } else if (o.kind === 'triac') o.tr.stamp(c);
    else {
      o.sw.stamp(c);
      // 7 mA supply current, smooth at low voltage
      const v = nv(c, o.vcc) - nv(c, o.gnd), th = Math.tanh(v / 0.5), i = 7e-3 * th, g = 7e-3 * (1 - th * th) / 0.5;
      stG(c, o.vcc, o.gnd, g); stI(c, o.vcc, o.gnd, i - g * v);
    }
  }
  limitLoad(c: Ctx, _pred: boolean) {
    if (!this.ok) return false;
    this.wire();
    let l = this.led.limit(c);
    const o = this.out;
    if (o.kind === 'bjt') { if (o.q1.limit(c)) l = true; if (o.q2 && o.q2.limit(c)) l = true; }
    return l;
  }
  converged(c: Ctx) {
    if (!this.ok) return true;
    const o = this.out;
    return this.led.converged(c) && (o.kind !== 'bjt' || (o.q1.converged(c) && (!o.q2 || o.q2.converged(c))));
  }
  /** the filtered LED current (A) */
  iF(c: Ctx) { return c.x[this.f - 1] * 1e-3; }
  event(c: Ctx) {
    if (!this.ok || c.dc) return false;
    const o = this.out;
    if (o.kind === 'triac') return o.cmd.event(c) || o.tr.event(c, c.t, o.cmd.cmd);
    if (o.kind === 'logic') {
      const want = this.iF(c) >= o.ifTh && nv(c, o.en) - nv(c, o.gnd) > 2;
      return o.pend ? want !== o.pend[1] : want !== o.on;
    }
    return false;
  }
  accept(cl: Ctx) {
    if (!this.ok) return;
    const c = solCtx(cl, this.xs), t = c.t, dc = !!c.dc, o = this.out;
    let ch = false;
    if (o.kind === 'bjt') {
      const eNode = o.q2 ? o.q2.e : o.q1.e, vce = nv(c, o.c) - nv(c, eNode);
      if (!this.warned && vce > this.bvceo) { this.warned = true; this.diags.push(rating(this.id, 'collector-emitter voltage', vce, 'V', 'bvceo', this.bvceo, t)); }
    } else if (o.kind === 'triac') {
      if (o.cmd.accept(c, t, dc)) ch = true;
      if (o.tr.accept(c, t, o.cmd.cmd, dc)) ch = true;
    } else {
      const want = this.iF(c) >= o.ifTh && nv(c, o.en) - nv(c, o.gnd) > 2;
      if (dc) { if (want !== o.on) { o.on = want; ch = true; } o.pend = null; }
      else if (o.pend ? want !== o.pend[1] : want !== o.on) { o.pend = want === o.on ? null : [t + o.tp, want]; ch = true; }
      if (o.pend) { const [tp, v] = o.pend; if (t >= tp - 1e-15 - tp * 1e-13) { o.on = v; o.pend = null; ch = true; } }
      if (o.sw.accept(c, t, o.on, dc)) ch = true;
    }
    this.cj.accept(cl, 30e-12);
    const vf = cl.x[this.f - 1];
    if (dc) { this.filt.v = vf; this.filt.i = 0; } else this.filt.accept(cl, this.tau * vf, this.tau * this.filt.v, vf);
    if (ch) this.changed = true;
    this.pins(c);
  }
  lte(c: Ctx, o: LteRec) {
    if (!this.ok) return;
    this.cj.rec(c, o, 30e-12);
    const vf = c.x[this.f - 1];
    this.filt.rec(c, o, this.tau * vf, this.tau * this.filt.v);
  }
  nextBreakpoint(t: number) {
    if (!this.ok) return Infinity;
    const o = this.out;
    if (o.kind === 'triac') return Math.min(o.tr.nextBreakpoint(t), o.cmd.nextBreakpoint(t));
    if (o.kind === 'logic') return Math.min(o.pend && o.pend[0] > t ? o.pend[0] : Infinity, o.sw.nextBreakpoint(t));
    return Infinity;
  }
  ic = 0; xs: Float64Array | null = null;
  pins(c: Ctx) {
    const out = this.n.map(() => 0), o = this.out;
    const il = this.led.current(c) + this.cj.current();
    out[0] = il; out[1] = -il;
    if (o.kind === 'bjt') {
      const [ip] = iph(this.ctr, this.ctrExp, this.ifTest, this.iceo, c.x[this.f - 1], o.k, o.scale);
      const [ic1, ib1] = o.q1.currents(c);
      let ic: number, ie: number;
      if (o.q2) { const [ic2, ib2] = o.q2.currents(c); ic = ic1 + ic2 + ip; ie = -(ic2 + ib2); }
      else { ic = ic1 + ip; ie = -(ic1 + ib1); }
      out[2] = ic; out[3] = ie;
      // base pin: the external base current ib1 - ip
      if (out.length > 4) { out[4] = ib1 - ip; out[3] = -(ic1 + ib1); }
      this.ic = ic1 + (o.q2 ? o.q2.currents(c)[0] : 0) + ip;
    } else if (o.kind === 'triac') { const i = o.tr.current(c); out[3] = i; out[2] = -i; }
    else {
      const i = o.sw.current(c), ipu = (nv(c, o.en) - nv(c, o.vcc)) * 1e-4, is = 7e-3 * Math.tanh((nv(c, o.vcc) - nv(c, o.gnd)) / 0.5);
      out[3] = i; out[4] = -i - is; out[5] = ipu; out[2] = is - ipu;
    }
    this.pinI = out;
    this.ifNow = this.iF(c);
  }
  ifNow = 0;
  /** a turned-down step goes back to the junctions' load points before it */
  snap() {
    if (!this.ok) return null;
    const o = this.out;
    return o.kind === 'bjt' ? [this.led.vd, o.q1.vbe, o.q1.vbc, o.q2?.vbe ?? 0, o.q2?.vbc ?? 0] : [this.led.vd];
  }
  unsnap(s: any) {
    if (!this.ok || !s) return;
    this.led.vd = s[0];
    const o = this.out;
    if (o.kind === 'bjt') { o.q1.vbe = s[1]; o.q1.vbc = s[2]; if (o.q2) { o.q2.vbe = s[3]; o.q2.vbc = s[4]; } }
  }
  /** triac / logic outputs latch: they are kept across a topology edit */
  save() {
    if (!this.ok) return null;
    const v = [this.warned ? 1 : 0], o = this.out;
    if (o.kind === 'triac') { o.tr.saveInto(v); o.cmd.saveInto(v); }
    else if (o.kind === 'logic') { o.sw.saveInto(v); v.push(o.on ? 1 : 0, o.pend ? o.pend[0] : -1, o.pend && o.pend[1] ? 1 : 0); }
    return v;
  }
  restore(s: any) {
    if (!this.ok || !Array.isArray(s) || !s.length) return;
    this.warned = s[0] !== 0;
    const o = this.out;
    if (o.kind === 'triac' && s.length >= 8) { o.tr.restoreFrom(s, 1); o.cmd.restoreFrom(s, 4); }
    else if (o.kind === 'logic' && s.length >= 7) { o.sw.restoreFrom(s, 1); o.on = s[4] !== 0; o.pend = s[5] >= 0 ? [s[5], s[6] !== 0] : null; }
  }
  takeDiags() { const d = this.diags; this.diags = []; return d; }
  extra(): Record<string, number> | null {
    if (!this.ok) return null;
    const o = this.out;
    if (o.kind === 'bjt') return { if: this.ifNow, ic: this.ic };
    return { if: this.ifNow, state: (o.kind === 'triac' ? o.tr.on() : o.on) ? 1 : 0 };
  }
}

export const DEVICES: Record<string, DevCtor> = { opto: Opto };
export const DISCRETE: string[] = ['opto'];
/** opto.rs dc_info: the LED pair, and the output pins together */
export function dcGroups(part: BscPart): number[][] | null {
  if (part.type !== 'opto') return null;
  const n = part.pins.length;
  return [[0, 1], Array.from({ length: n - 2 }, (_, i) => i + 2)];
}
