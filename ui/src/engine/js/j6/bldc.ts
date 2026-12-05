// bldc: the brushless DC motor, crates/bs-engine/src/devices/ext/motors.rs Bldc line for line (sensorless: u v w, hall: and
// ha hb hc hvcc hgnd). Three windings r_phase, l_phase in star (an internal star point), each with the back-EMF ke w f(pp th
// - k 2 pi / 3), f a smooth trapezoid (tanh(3 sin x) / tanh 3) or a sine; the rotor's speed w and angle th are two internal
// unknowns: J dw/dt + b w + t_load tanh(w / 0.5) = sum ke f i (b 1e-6), dth/dt = w, held at rest at the DC point. ke =
// 60 / (2 pi kv), pp = poles / 2. hall: three open-drain sensors (50 ohm, common.rs Contact over T_EDGE) low while sin(pp th
// - k 2 pi / 3) <= 0, each change an event, the sensors' supply 5 mA tanh(V / 0.2). t_load is set in place while running.
import type { BscPart } from '../../types';
import { Dev, nv, at, row, stG, stI, ag0, qhist, recState, type Ctx, type LteRec, type ParamSpec } from '../devices';
import type { DevCtor } from './index';
import { num, str, Contact } from '../j1/common';

const VARIANTS = ['sensorless', 'hall'];
const T_EDGE = 1e-6;
const PI = Math.PI;
/** motors.rs shape: the back-EMF shape and its derivative */
function shape(trap: boolean, x: number): [number, number] {
  if (trap) {
    const k = 3, s = Math.sin(x), t = Math.tanh(k * s), n = Math.tanh(k);
    return [t / n, k * (1 - t * t) * Math.cos(x) / n];
  }
  return [Math.sin(x), Math.cos(x)];
}
/** one integration state's history: the last two accepted values and the derivative at the last */
class Hist {
  q1 = 0; q2 = 0; c1 = 0;
  /** the derivative the integration rule gives for q at this step */
  cq(c: Ctx, q: number) { return ag0(c) * q + qhist(c, this.q1, this.q2, this.c1); }
  accept(c: Ctx, q: number) { if (c.dc) { this.q1 = q; this.q2 = q; this.c1 = 0; } else { this.c1 = this.cq(c, q); this.q2 = this.q1; this.q1 = q; } }
  rec(c: Ctx, o: LteRec, q: number, flux: boolean) { recState(c, o, c.dc ? this.q1 : q, this.cq(c, q), flux); }
}

class Bldc extends Dev {
  spec: ParamSpec = {};
  nl = true; iter = true; rust = true;
  ok = true; built = false;
  r = 0.1; l = 20e-6; j = 2e-6; b = 1e-6; ke = 1; pp = 7; trap = true; tLoad = 0;
  halls: [Contact, number][] = []; hallBits = 0; hall = false;
  hw = new Hist(); hth = new Hist(); hl = [new Hist(), new Hist(), new Hist()];
  setup() {
    const p = this.part, v = p.variant, n = this.n;
    if (v !== undefined && !VARIANTS.includes(v)) {
      this.ok = false; this.open = true; this.nInternal = 0; this.nBranch = 0;
      this.loadDiags = [{ code: 'E_PARAM', message: `${this.id} (bldc) variant ${v} is unknown. Allowed values: ${VARIANTS.join(', ')}.`, fix: `Set ${this.id} variant to one of ${VARIANTS.join(', ')}.`, severity: 'error' }];
      return;
    }
    const hall = v === 'hall';
    this.ok = n.length === (hall ? 8 : 3);
    if (!this.ok) {
      this.open = true; this.nInternal = 0; this.nBranch = 0;
      this.loadDiags = [{ code: 'E_MODEL', message: `The JS live engine has no model for bldc variant ${v} with ${n.length} pins (${this.id}), so it is left open.`, fix: 'Use the WASM engine or Simulate for this part type.', severity: 'warning' }];
      return;
    }
    // Bldc::update: a value set while running changes only the load torque
    if (this.built) { this.tLoad = num(p, 't_load', 0); return; }
    // internal unknowns: speed, angle, star point; a branch per winding
    this.nInternal = 3; this.nBranch = 3;
    this.r = num(p, 'r_phase', 0.1); this.l = num(p, 'l_phase', 20e-6); this.j = num(p, 'j', 2e-6); this.b = 1e-6;
    // kv per volt of line-to-line back-EMF (motors.rs bldc_ke): the phase constant is the line-to-line one over the
    // line-to-line peak of the shape (sqrt 3 for a sine, 2 tanh(3 sqrt 3 / 2) / tanh 3 for the trapezoid)
    this.trap = (str(p, 'emf') ?? 'trap') === 'trap'; this.tLoad = num(p, 't_load', 0);
    this.ke = 60 / (2 * PI * num(p, 'kv', 1000)) / (this.trap ? 1.9878008365912798 : Math.sqrt(3)); this.pp = num(p, 'poles', 14) / 2;
    this.hall = hall;
    this.halls = hall ? [0, 1, 2].map(k => [new Contact(n[3 + k], n[7], 50, 1e9, T_EDGE, false), 3 + k] as [Contact, number]) : [];
    this.hallBits = 0;
    this.built = true;
  }
  get wn() { return this.internal[0]; }
  get thn() { return this.internal[1]; }
  get star() { return this.internal[2]; }
  bits(c: Ctx) {
    const te = this.pp * nv(c, this.thn);
    let b = 0;
    for (let k = 0; k < 3; k++) if (Math.sin(te - k * 2 * PI / 3) > 0) b |= 1 << k;
    return b;
  }
  stampNL(c: Ctx) {
    if (!this.ok) return;
    const rw = row(this.wn), rt = row(this.thn), om = nv(c, this.wn), th = nv(c, this.thn), locked = !!c.dc;
    // the rotor: J dw/dt + b w (held at rest at the DC point), dth/dt = w
    if (locked) at(c, rw, rw, 1);
    else {
      const q = this.j * om, a0 = ag0(c);
      at(c, rw, rw, this.b + a0 * this.j);
      c.z[rw] -= this.hw.cq(c, q) - a0 * q;
    }
    if (c.dc) at(c, rt, rt, 1);
    else {
      const a0 = ag0(c);
      at(c, rt, rt, a0); at(c, rt, rw, -1);
      c.z[rt] -= this.hth.cq(c, th) - a0 * th;
    }
    let tTh = 0, t0 = 0;
    for (let k = 0; k < 3; k++) {
      const br = this.br + k, ra = row(this.n[k]), rs = row(this.star);
      // the winding (common.rs Coil): V(a) - V(star) - r i - L di/dt
      at(c, ra, br, 1); at(c, rs, br, -1); at(c, br, ra, 1); at(c, br, rs, -1);
      const i = c.x[br], f0 = this.l * i, a0 = c.dc ? 0 : ag0(c);
      at(c, br, br, -(Math.max(this.r, 1e-6) + a0 * this.l));
      if (!c.dc) c.z[br] += this.hl[k].cq(c, f0) - a0 * f0;
      if (locked) continue;
      const x = this.pp * th - k * 2 * PI / 3, [f, df] = shape(this.trap, x);
      // e = ke w f(x)
      const e0 = this.ke * om * f, dew = this.ke * f, det = this.ke * om * df * this.pp;
      at(c, br, rw, -dew); at(c, br, rt, -det);
      c.z[br] += e0 - dew * om - det * th;
      // the torque ke f i
      at(c, rw, br, -this.ke * f);
      t0 += this.ke * f * i;
      tTh += this.ke * df * this.pp * i;
    }
    if (!locked) {
      // the angle's part of the torque (the current's is in the matrix)
      at(c, rw, rt, -tTh);
      c.z[rw] += t0 - tTh * th - t0;
      if (this.tLoad !== 0) {
        const tt = Math.tanh(om / 0.5), tl = this.tLoad * tt, dtl = this.tLoad * (1 - tt * tt) / 0.5;
        at(c, rw, rw, dtl);
        c.z[rw] -= tl - dtl * om;
      }
    }
    // motors.rs Bldc::load: the Hall sensors and their supply load the DC point too (only the rotor is held there)
    for (const [k] of this.halls) k.stamp(c);
    if (this.hall) {
      const a = this.n[6], g = this.n[7], v = nv(c, a) - nv(c, g), tt = Math.tanh(v / 0.2), gg = 5e-3 * (1 - tt * tt) / 0.2;
      stG(c, a, g, gg); stI(c, a, g, 5e-3 * tt - gg * v);
    }
  }
  event(c: Ctx) { return this.ok && !c.dc && this.hall && this.bits(c) !== this.hallBits; }
  accept(c: Ctx) {
    if (!this.ok) return;
    this.hw.accept(c, this.j * nv(c, this.wn));
    this.hth.accept(c, nv(c, this.thn));
    for (let k = 0; k < 3; k++) this.hl[k].accept(c, this.l * c.x[this.br + k]);
    let ch = false;
    if (this.hall) {
      const b = this.bits(c);
      if (b !== this.hallBits || c.dc) {
        // Rust reports a change on every accept at the DC point (its op_from then solves the same point again up to 20
        // times, its cycle check skipped when no part has a saved state); here only a real one, so the rounds end at the
        // same point without the JS engine's cycle warning
        ch = b !== this.hallBits || this.halls.some(([k], q) => k.closed() !== (((b >> q) & 1) === 0));
        this.hallBits = b;
        this.halls.forEach(([k], q) => {
          // open drain: low (closed) when the sensor reads 0
          const closed = ((b >> q) & 1) === 0;
          if (c.dc) k.setNow(closed); else if (k.closed() !== closed) k.go(c.t, closed, 0);
        });
      }
      for (const [k] of this.halls) if (k.accept(c.t)) ch = true;
    }
    if (ch) this.changed = true;
    const out = this.n.map(() => 0);
    for (let k = 0; k < 3; k++) out[k] = c.x[this.br + k];
    for (const [k, pin] of this.halls) { const i = k.current(c); out[pin] += i; out[7] -= i; }
    if (this.hall) { const i = 5e-3 * Math.tanh((nv(c, this.n[6]) - nv(c, this.n[7])) / 0.2); out[6] += i; out[7] -= i; }
    this.pinI = out;
    const th = nv(c, this.thn);
    let t = 0;
    for (let k = 0; k < 3; k++) t += this.ke * shape(this.trap, this.pp * th - k * 2 * PI / 3)[0] * c.x[this.br + k];
    this.ex = { rpm: nv(c, this.wn) * 60 / (2 * PI), torque: t, angle: th * 180 / PI };
  }
  lte(c: Ctx, o: LteRec) {
    if (!this.ok) return;
    // motors.rs Rotor::setup then the windings: the speed's and the angle's states, then each winding's flux
    this.hw.rec(c, o, this.j * nv(c, this.wn), false);
    this.hth.rec(c, o, nv(c, this.thn), false);
    for (let k = 0; k < 3; k++) this.hl[k].rec(c, o, this.l * c.x[this.br + k], true);
  }
  nextBreakpoint(t: number) { return this.hall ? Math.min(...this.halls.map(([k]) => k.nextBreakpoint(t))) : Infinity; }
  ex: Record<string, number> = { rpm: 0, torque: 0 };
  extra() { return this.ok ? this.ex : null; }
  /** the hall state as the part's signature in the operating point's rounds (JsEngine compares the saved states to find
   *  a cycle, so a part whose discrete state changed must show it); an edit rebuilds the motor at rest as Rust (no restore) */
  save(): any { return this.hall ? [this.hallBits] : null; }
  restore(_s: any) {}
  snap(): any { return undefined; }
  unsnap(_s: any) {}
}

export const DEVICES: Record<string, DevCtor> = { bldc: Bldc };
export const DISCRETE = ['bldc'];
/** motors.rs dc_info: the windings joined, the hall sensors' pins apart */
export function dcGroups(part: BscPart): number[][] | null {
  if (part.type !== 'bldc') return null;
  return part.pins.length === 8 ? [[0, 1, 2], [3, 4, 5, 6, 7]] : [[0, 1, 2]];
}
