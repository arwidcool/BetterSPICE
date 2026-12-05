// stepper: crates/bs-engine/src/devices/ext/motors.rs Stepper (with Rotor, Coil and coulomb) line for line. Each winding is
// r_phase in series with l_phase as a branch current (common.rs Coil, the flux l i its state): bipolar a+ a- and b+ b-,
// unipolar6 the halves a1-acom, acom-a2, b1-bcom, bcom-b2, unipolar5 a1-com, com-a2, b1-com, com-b2. The rotor is two
// internal unknowns, the speed w and the angle theta: J dw/dt + b w + T_load tanh(w / 0.05) = T, dtheta/dt = w, with
// T = kt (-iA sin te + iB cos te) - t_detent sin(4 te), te = nr theta (nr = steps / 4, kt = t_hold / (sqrt 2 i_rated)); the
// windings see the back-EMF eA = -kt w sin te and eB = kt w cos te. At the DC operating point the rotor is held at w = 0,
// theta = 0 (steppers start at rest).
import type { BscPart } from '../../types';
import { Dev, nv, at, row, ag0, qhist, recState, type Ctx, type LteRec, type ParamSpec } from '../devices';
import type { DevCtor } from './index';
import { num } from './common-d';

const VARIANTS = ['bipolar', 'unipolar6', 'unipolar5'];

/** an integration state (engine.rs LoadCtx::integrate and States::rotate): the charge or flux of the last two accepted points
 *  and the derivative at the last one */
export class QState {
  q1 = 0; q2 = 0; c1 = 0;
  hist(c: Ctx) { return qhist(c, this.q1, this.q2, this.c1); }
  accept(c: Ctx, q: number) {
    if (c.dc) { this.q1 = q; this.q2 = q; this.c1 = 0; return; }
    this.c1 = ag0(c) * q + qhist(c, this.q1, this.q2, this.c1); this.q2 = this.q1; this.q1 = q;
  }
  rec(c: Ctx, o: LteRec, q: number, flux: boolean) { recState(c, o, c.dc ? this.q1 : q, ag0(c) * q + this.hist(c), flux); }
  save(): [number, number, number] { return [this.q1, this.q2, this.c1]; }
  load(s: [number, number, number]) { [this.q1, this.q2, this.c1] = s; }
}

interface Winding { a: number; b: number; pa: number; pb: number; phase: number; sign: number; k: number; st: QState }

class Stepper extends Dev {
  spec: ParamSpec = {};
  nl = true; iter = true; rust = true; nInternal = 2;
  ok = true; wd: Winding[] = [];
  r = 2.8; l = 3e-3; kt = 0; nr = 50; tDetent = 0.02; tLoad = 0; gear = 1; J = 5.4e-6; b = 1e-4;
  stW = new QState(); stTh = new QState();
  built = false;
  setup() {
    const p = this.part, v = p.variant;
    this.ok = v === undefined || v === null || VARIANTS.includes(v);
    if (!this.ok) {
      this.open = true; this.nBranch = 0; this.nInternal = 0;
      this.loadDiags = [{ code: 'E_MODEL', message: `The JS live engine has no model for stepper variant ${v} (${this.id}), so it is left open.`, fix: 'Use the WASM engine or Simulate for this part type.', severity: 'warning' }];
      return;
    }
    const n = this.n;
    this.r = num(p, 'r_phase', 2.8); this.l = num(p, 'l_phase', 3e-3);
    this.kt = num(p, 't_hold', 0.4) / (Math.SQRT2 * num(p, 'i_rated', 1));
    // (pin a, pin b, phase, sign)
    const defs: [number, number, number, number][] = v === 'unipolar6' ? [[0, 1, 0, 1], [1, 2, 0, 1], [3, 4, 1, 1], [4, 5, 1, 1]]
      // com, a1, b1, a2, b2: halves a1 -> com and com -> a2
      : v === 'unipolar5' ? [[1, 0, 0, 1], [0, 3, 0, 1], [2, 0, 1, 1], [0, 4, 1, 1]]
      : [[0, 1, 0, 1], [2, 3, 1, 1]];
    // a value set on a built stepper keeps its integration states (the rotor speed and angle and the winding currents are
    // unknowns of the solution, kept by the engine)
    const old = this.built ? this.wd.map(w => w.st) : [];
    this.wd = defs.map(([a, b, phase, sign], k) => ({ a: n[a], b: n[b], pa: a, pb: b, phase, sign, k, st: old[k] ?? new QState() }));
    this.nBranch = this.wd.length;
    this.gear = num(p, 'gear', 1);
    this.J = num(p, 'j', 5.4e-6); this.b = num(p, 'b', 1e-4);
    this.nr = num(p, 'steps', 200) / 4; this.tDetent = num(p, 't_detent', 0.02); this.tLoad = num(p, 't_load', 0) / this.gear;
    this.built = true;
  }
  get w() { return this.internal[0]; }
  get th() { return this.internal[1]; }
  ib(k: number) { return this.br + k; }
  stampA(c: Ctx) {
    if (!this.ok) return;
    const w = row(this.w), th = row(this.th);
    // Rotor::load: locked at the DC point, else J dw/dt + b w, dtheta / dt = w
    if (c.dc) { at(c, w, w, 1); at(c, th, th, 1); }
    else { at(c, w, w, this.b + ag0(c) * this.J); at(c, th, th, ag0(c)); at(c, th, w, -1); }
    // Coil::load: V(a) - V(b) - (r + ag0 l) i = hist of the flux l i (a tiny r keeps an ideal coil well posed at DC)
    for (const d of this.wd) {
      const br = this.ib(d.k);
      at(c, row(d.a), br, 1); at(c, row(d.b), br, -1); at(c, br, row(d.a), 1); at(c, br, row(d.b), -1);
      at(c, br, br, -(Math.max(this.r, 1e-6) + ag0(c) * this.l));
    }
  }
  stampZ(c: Ctx) {
    if (!this.ok) return;
    if (!c.dc) { c.z[row(this.w)] -= this.stW.hist(c); c.z[row(this.th)] -= this.stTh.hist(c); }
    for (const d of this.wd) c.z[this.ib(d.k)] += d.st.hist(c);
  }
  /** the engine's solution array (the x every Newton load reads): accept() and the pin currents are the solution's
   *  (engine.rs load_states_at_solution, Device::pin_currents) */
  xs: Float64Array | null = null;
  stampNL(c: Ctx) {
    this.xs = c.x;
    if (!this.ok || c.dc) return;
    const wr = row(this.w), tr = row(this.th), om = nv(c, this.w), th = nv(c, this.th), te = this.nr * th;
    const sn = Math.sin(te), cs = Math.cos(te), kt = this.kt;
    const ip = [0, 0];
    for (const d of this.wd) ip[d.phase] += d.sign * c.x[this.ib(d.k)];
    for (const d of this.wd) {
      const br = this.ib(d.k);
      // e = sign * phase EMF: eA = -kt w sin(te), eB = kt w cos(te)
      let e0: number, dew: number, det: number;
      if (d.phase === 0) { e0 = -kt * om * sn; dew = -kt * sn; det = -kt * om * cs * this.nr; }
      else { e0 = kt * om * cs; dew = kt * cs; det = -kt * om * sn * this.nr; }
      e0 *= d.sign; dew *= d.sign; det *= d.sign;
      at(c, br, wr, -dew); at(c, br, tr, -det);
      c.z[br] += e0 - dew * om - det * th;
      // torque per winding current
      const dti = d.sign * (d.phase === 0 ? -kt * sn : kt * cs);
      at(c, wr, br, -dti);
    }
    // T = kt (-iA sin + iB cos) - td sin(4 te): the current part is in the matrix, the theta part linearised here
    const dtt = this.nr * (kt * (-ip[0] * cs - ip[1] * sn) - 4 * this.tDetent * Math.cos(4 * te));
    at(c, wr, tr, -dtt);
    c.z[wr] += -this.tDetent * Math.sin(4 * te) - dtt * th;
    // coulomb(t_load, w, 0.05)
    if (this.tLoad !== 0) {
      const h = Math.tanh(om / 0.05), tl = this.tLoad * h, dtl = this.tLoad * (1 - h * h) / 0.05;
      at(c, wr, wr, dtl);
      c.z[wr] -= tl - dtl * om;
    }
  }
  accept(c: Ctx) {
    if (!this.ok) { this.pinI = this.n.map(() => 0); return; }
    this.stW.accept(c, this.J * nv(c, this.w));
    this.stTh.accept(c, nv(c, this.th));
    for (const d of this.wd) d.st.accept(c, this.l * c.x[this.ib(d.k)]);
    const x = this.xs ?? c.x, out = this.n.map(() => 0);
    for (const d of this.wd) { const i = x[this.ib(d.k)]; out[d.pa] += i; out[d.pb] -= i; }
    this.pinI = out;
    this.om = x[this.w - 1]; this.ang = x[this.th - 1];
    // the torque readout (motors.rs Stepper): kt (-iA sin te + iB cos te) - t_detent sin 4 te at the output shaft
    const ip = [0, 0];
    for (const d of this.wd) ip[d.phase] += d.sign * x[this.ib(d.k)];
    const te = this.nr * this.ang;
    this.tq = (this.kt * (-ip[0] * Math.sin(te) + ip[1] * Math.cos(te)) - this.tDetent * Math.sin(4 * te)) * this.gear;
  }
  om = 0; ang = 0; tq = 0;
  lte(c: Ctx, o: LteRec) {
    if (!this.ok) return;
    this.stW.rec(c, o, this.J * nv(c, this.w), false);
    this.stTh.rec(c, o, nv(c, this.th), false);
    for (const d of this.wd) d.st.rec(c, o, this.l * c.x[this.ib(d.k)], true);
  }
  extra() {
    if (!this.ok) return null;
    return { angle: this.ang * 180 / Math.PI / this.gear, rpm: this.om * 60 / (2 * Math.PI) / this.gear, step: Math.round(this.ang * this.nr / (Math.PI / 2)), torque: this.tq };
  }
}

export const DEVICES: Record<string, DevCtor> = { stepper: Stepper };
export const DISCRETE: string[] = [];
/** motors.rs dc_info */
export function dcGroups(part: BscPart): number[][] | null {
  if (part.type !== 'stepper') return null;
  return part.variant === 'unipolar6' ? [[0, 1, 2], [3, 4, 5]] : part.variant === 'unipolar5' ? [[0, 1, 2, 3, 4]] : [[0, 1], [2, 3]];
}
