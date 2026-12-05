// lamp (lamp / neon): crates/bs-engine/src/devices/ext/leds.rs Lamp, line for line. lamp: an incandescent filament whose
// resistance follows its temperature, r0 (T / 300 K)^1.215 with r_hot = v_rated^2 / p_rated at 2700 K, and whose temperature
// (an internal unknown, the rise over 300 K) follows the heat balance cth dT/dt + k (T^4 - Ta^4) = v^2 / r(T), k from
// p_rated at 2700 K, cth from tau; Newton moves the temperature at most 300 K per iteration. neon: the ssr.rs triac core
// fired above v_strike (both polarities), held at v_maint behind 0.1 v_maint / i_rated until the current drops below 10 uA.
import type { BscPart } from '../../types';
import { Dev, nv, at, stG, stI, JCapState, type Ctx, type LteRec, type ParamSpec } from '../devices';
import type { DevCtor } from './index';
import { num, clampf } from '../j1/common';
import { Triac, variantErr, solCtx } from './common-b';

const VARIANTS = ['lamp', 'neon'];
const T_AMB = 300, T_HOT = 2700;
const LAMP_ERR = (d: Dev) => {
  const v = d.part.variant ?? 'lamp';
  if (!VARIANTS.includes(v)) { d.loadDiags = [variantErr(d.id, 'lamp', d.part.variant, VARIANTS)]; d.open = true; return false; }
  if (d.n.length !== 2) { d.loadDiags = [{ code: 'E_MODEL', message: `The JS live engine has no model for lamp with ${d.n.length} pins (${d.id}), so it is left open.`, fix: 'Use the WASM engine or Simulate for this part type.', severity: 'warning' }]; d.open = true; return false; }
  return true;
};

/** the incandescent lamp */
class Lamp extends Dev {
  spec: ParamSpec = {};
  nl = true; iter = true; rust = true;
  nInternal = 1;
  ok = true; r0 = 1; kRad = 1; cth = 1; tLast = T_AMB; st = new JCapState();
  setup() {
    this.ok = LAMP_ERR(this);
    if (!this.ok) { this.nInternal = 0; return; }
    const p = this.part, vr = num(p, 'v_rated', 12), pr = num(p, 'p_rated', 5), rHot = vr * vr / pr;
    this.kRad = pr / (T_HOT ** 4 - T_AMB ** 4);
    const tau = num(p, 'tau', 0.05);
    this.r0 = rHot / Math.pow(T_HOT / T_AMB, 1.215);
    this.cth = tau * 4 * this.kRad * T_HOT ** 3;
  }
  get th() { return this.internal[0]; }
  r(t: number): [number, number] {
    const tt = clampf(t, T_AMB * 0.5, 4000), r = this.r0 * Math.pow(tt / T_AMB, 1.215);
    return [r, r * 1.215 / tt];
  }
  /** the filament temperature of the iterate, moved at most 300 K from the last load */
  limitLoad(c: Ctx, _pred: boolean) {
    if (!this.ok) return false;
    let t = T_AMB + c.x[this.th - 1], lim = false;
    const dt = t - this.tLast;
    if (Math.abs(dt) > 300) { t = this.tLast + 300 * Math.sign(dt); lim = true; }
    this.tLast = clampf(t, T_AMB * 0.5, 4000);
    return lim;
  }
  stampA(c: Ctx) { if (this.ok) at(c, this.th - 1, this.th - 1, this.st.k(c) * this.cth); }
  stampZ(c: Ctx) { if (this.ok) c.z[this.th - 1] -= this.st.hist(c, this.cth * this.st.v); }
  stampNL(c: Ctx) {
    if (!this.ok) return;
    this.xs = c.x;
    const a = this.n[0], b = this.n[1], th = this.th, t = this.tLast;
    const [r, dr] = this.r(t), g = 1 / r, dg = -dr / (r * r), v = nv(c, a) - nv(c, b);
    stG(c, a, b, g);
    at(c, a - 1, th - 1, v * dg);
    at(c, b - 1, th - 1, -v * dg);
    const u = t - T_AMB;
    stI(c, a, b, -v * dg * u);
    // heat balance: cth dT/dt + k (T^4 - Ta^4) = v^2 g(T)
    const loss = this.kRad * (t ** 4 - T_AMB ** 4), dloss = 4 * this.kRad * t ** 3;
    const pw = v * v * g, dpv = 2 * v * g, dpt = v * v * dg;
    at(c, th - 1, th - 1, dloss - dpt);
    at(c, th - 1, a - 1, -dpv);
    at(c, th - 1, b - 1, dpv);
    c.z[th - 1] += pw - dpv * v - dpt * u - (loss - dloss * u);
  }
  converged(c: Ctx) { return !this.ok || Math.abs(T_AMB + c.x[this.th - 1] - this.tLast) < 0.1; }
  T = T_AMB; P = 0; xs: Float64Array | null = null;
  accept(c0: Ctx) {
    if (!this.ok) return;
    // the charge of the load at the solution (JsEngine loads the part once more there): cth times the rise it used
    const u = this.tLast - T_AMB;
    if (c0.dc) { this.st.v = u; this.st.i = 0; } else this.st.accept(c0, this.cth * u, this.cth * this.st.v, u);
    // the pin current and the readouts at the solution
    const c = solCtx(c0, this.xs), tx = T_AMB + c.x[this.th - 1], v = nv(c, this.n[0]) - nv(c, this.n[1]), r = this.r(tx)[0], i = v / r;
    this.pinI = [i, -i];
    this.T = tx; this.P = v * v / r;
  }
  lte(c: Ctx, o: LteRec) { if (this.ok) this.st.rec(c, o, this.cth * (this.tLast - T_AMB), this.cth * this.st.v); }
  snap() { return this.tLast; }
  unsnap(s: any) { this.tLast = s; }
  extra() { return this.ok ? { T: this.T, p: this.P } : null; }
}

/** the neon glow lamp */
class Neon extends Dev {
  spec: ParamSpec = {};
  nl = true; iter = true; rust = true;
  ok = true; tr!: Triac; vStrike = 90; built = false;
  setup() {
    this.ok = LAMP_ERR(this);
    if (!this.ok) return;
    const p = this.part, vm = num(p, 'v_maint', 60), ir = num(p, 'i_rated', 1e-3);
    const prev = this.built ? this.tr : null;
    // maintaining voltage plus a dynamic resistance giving i_rated at 10 % above it
    this.tr = new Triac(this.n[0], this.n[1], 0.1 * vm / ir, 1e10, vm, 10e-6, null);
    if (prev) { this.tr.edge = prev.edge.clone(); this.tr.tAcc = prev.tAcc; }
    this.vStrike = num(p, 'v_strike', 90);
    this.built = true;
  }
  cmd(c: Ctx) { return Math.abs(nv(c, this.n[0]) - nv(c, this.n[1])) > this.vStrike; }
  stampNL(c: Ctx) { if (this.ok) this.tr.stamp(c); }
  event(c: Ctx) { return this.ok && !c.dc && this.tr.event(c, c.t, this.cmd(c)); }
  accept(c: Ctx) {
    if (!this.ok) return;
    if (this.tr.accept(c, c.t, this.cmd(c), !!c.dc)) this.changed = true;
    const i = this.tr.current(c);
    this.pinI = [i, -i];
  }
  nextBreakpoint(t: number) { return this.ok ? this.tr.nextBreakpoint(t) : Infinity; }
  snap() { return null; }
  unsnap(_s: any) {}
  extra() { return this.ok ? { glow: this.tr.on() ? 1 : 0 } : null; }
}

const LampOrNeon = function (part: BscPart, n: number[]) { return part.variant === 'neon' ? new Neon(part, n) : new Lamp(part, n); } as unknown as DevCtor;
export const DEVICES: Record<string, DevCtor> = { lamp: LampOrNeon };
export const DISCRETE: string[] = [];
/** leds.rs dc_info: both pins in one group */
export function dcGroups(part: BscPart): number[][] | null {
  return part.type === 'lamp' ? [[0, 1]] : null;
}
