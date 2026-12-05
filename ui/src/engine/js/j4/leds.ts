// led_rgb, led_bar, seg7, seg7x4, ledmatrix: the LED assemblies of crates/bs-engine/src/devices/ext/leds.rs LedArray line for
// line, a fixed set of common.rs Led junctions between the pins, i = is (exp(v / (2 Vt)) - 1) with 1 pS across, `is` fitted
// so the forward voltage is vf at if_test (10 mA, led_rgb 20 mA), pnjlim against the last load, converged as Led::converged.
// seg7: segments a .. dp to com (ca: com to each segment), seg7x4: the eight segments to each of the four digit pins,
// led_bar: a1 -> k1 .. an -> kn, ledmatrix: row k to column j (row_cathode: column to row), led_rgb: r, g, b to com (vf_r,
// vf_g, vf_b). The readouts glow0 .. glow7 are the first eight LEDs' current over if_test, clamped to 0 .. 1.
import type { BscPart } from '../../types';
import { Dev, VT, type Ctx, type ParamSpec } from '../devices';
import type { DevCtor } from './index';
import { num, clampf, CLed } from '../j1/common';

const RGB_VARIANTS = ['cc', 'ca'], BAR_VARIANTS = ['4', '8', '10'], MATRIX_VARIANTS = ['row_anode', 'row_cathode'];
const TYPES = ['led_rgb', 'led_bar', 'seg7', 'seg7x4', 'ledmatrix'];

/** leds.rs pin_names: the pin count (led_bar: 2 n, n from the variant, 10 when it is not a number) */
function pinCount(kind: string, v: string | undefined): number {
  switch (kind) {
    case 'led_rgb': return 4;
    case 'seg7': return 9;
    case 'seg7x4': return 12;
    case 'led_bar': {
      // variant.parse::<usize>(): digits only (a leading + allowed), else 10
      const n = v !== undefined && /^\+?[0-9]+$/.test(v) ? Number(v) : 10;
      return 2 * Math.min(Math.max(n, 1), 10);
    }
    default: return 16;
  }
}

/** common.rs Led::new: is fitted to vf at iref */
function led(a: number, k: number, vf: number, iref: number, n: number) {
  const vte = n * VT, is = iref / Math.exp(vf / vte);
  return new CLed(a, k, is, n);
}

class LedArray extends Dev {
  spec: ParamSpec = {};
  nl = true; iter = true; rust = true;
  ok = true; leds: [CLed, number, number][] = []; ifRef = 10e-3;
  setup() {
    const p = this.part, v = p.variant, n = this.n;
    this.loadDiags = [];
    const allowed = p.type === 'led_bar' ? BAR_VARIANTS : p.type === 'ledmatrix' ? MATRIX_VARIANTS : RGB_VARIANTS;
    if (v !== undefined && !allowed.includes(v)) {
      this.loadDiags = [{ code: 'E_PARAM', message: `${this.id} (${p.type}) variant ${v} is unknown. Allowed values: ${allowed.join(', ')}.`, fix: `Set ${this.id} variant to one of ${allowed.join(', ')}.` }];
      this.ok = false; this.open = true; return;
    }
    if (n.length !== pinCount(p.type, v)) {
      this.loadDiags = [{ code: 'E_MODEL', message: `The JS live engine has no model for ${p.type} with ${n.length} pins (${this.id}), so it is left open.`, fix: 'Use the WASM engine or Simulate for this part type.', severity: 'warning' }];
      this.ok = false; this.open = true; return;
    }
    this.ok = true;
    const ift = num(p, 'if_test', p.type === 'led_rgb' ? 20e-3 : 10e-3), vf = num(p, 'vf', 2);
    const leds: [CLed, number, number][] = [];
    const add = (a: number, k: number, f: number) => leds.push([led(n[a], n[k], f, ift, 2), a, k]);
    const ca = v === 'ca';
    switch (p.type) {
      case 'led_rgb':
        for (const [k, key, d] of [[0, 'vf_r', 2], [1, 'vf_g', 3.1], [2, 'vf_b', 3.1]] as [number, string, number][]) {
          const f = num(p, key, d);
          if (ca) add(3, k, f); else add(k, 3, f);
        }
        break;
      case 'seg7':
        for (let s = 0; s < 8; s++) { if (ca) add(8, s, vf); else add(s, 8, vf); }
        break;
      case 'seg7x4':
        for (let d = 8; d < 12; d++) for (let s = 0; s < 8; s++) { if (ca) add(d, s, vf); else add(s, d, vf); }
        break;
      case 'led_bar':
        for (let k = 0; k < Math.floor(n.length / 2); k++) add(2 * k, 2 * k + 1, vf);
        break;
      default:
        // ledmatrix: LED (row r, column c)
        for (let r = 0; r < 8; r++) for (let c = 8; c < 16; c++) { if (v === 'row_cathode') add(c, r, vf); else add(r, c, vf); }
    }
    // a value set while running rebuilds the junctions (LedArray has no update): keep the load points of the same LEDs
    const old = this.leds;
    if (old.length === leds.length) leds.forEach(([l], k) => { l.vd = old[k][0].vd; l.id = old[k][0].id; l.gd = old[k][0].gd; });
    this.leds = leds; this.ifRef = ift;
  }
  /** the engine's solution array: accept() and the pin currents are the solution's (Device::pin_currents) */
  xs: Float64Array | null = null;
  stampNL(c: Ctx) { this.xs = c.x; if (this.ok) for (const [l] of this.leds) l.stamp(c); }
  limitLoad(c: Ctx, _pred: boolean) {
    let lim = false;
    if (this.ok) for (const [l] of this.leds) if (l.limit(c)) lim = true;
    return lim;
  }
  converged(c: Ctx) { return !this.ok || this.leds.every(([l]) => l.converged(c)); }
  accept(c0: Ctx) {
    if (!this.ok) return;
    const c = this.xs ? { ...c0, x: this.xs } : c0;
    const out = this.n.map(() => 0);
    for (const [l, a, k] of this.leds) { const i = l.current(c); out[a] += i; out[k] -= i; }
    this.pinI = out;
    this.glow = this.leds.slice(0, 8).map(([l]) => clampf(l.current(c) / this.ifRef, 0, 1));
  }
  glow: number[] = [];
  /** the junctions' load points (a turned-down step goes back to them) */
  snap() { return this.leds.map(([l]) => [l.vd, l.id, l.gd]); }
  unsnap(s: any) { if (Array.isArray(s) && s.length === this.leds.length) this.leds.forEach(([l], k) => { [l.vd, l.id, l.gd] = s[k]; }); }
  extra() { const o: Record<string, number> = {}; this.glow.forEach((g, k) => { o[`glow${k}`] = g; }); return o; }
}

export const DEVICES: Record<string, DevCtor> = Object.fromEntries(TYPES.map(t => [t, LedArray]));
export const DISCRETE: string[] = [];
/** leds.rs dc_info: every pin in one group */
export function dcGroups(part: BscPart): number[][] | null {
  return TYPES.includes(part.type) ? [Array.from({ length: part.pins.length }, (_, i) => i)] : null;
}
