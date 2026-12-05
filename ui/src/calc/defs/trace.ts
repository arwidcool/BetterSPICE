// PCB trace current and width: IPC-2221 and IPC-2152, resistance, drop, loss, heat. Pure math plus drawings, no DOM.
import { register } from '../types';
import type { CalcDef, CalcState, Solved, Output, CalcContext, Visual } from '../types';
import { crossedAt, type Op as EditOp } from '../../editor/docops';
import { trMods, trDefaults } from '../adv/trace/model';

const MIL = 2.54e-5;            // m
const OZ_MIL = 1.378;           // 1 oz copper, mil
const RHO20 = 1.724e-8;         // ohm m, annealed copper (ASTM B193 / IACS 100 %)
const TC = 0.00393;             // copper temperature coefficient per kelvin at 20 C

const PFX: [number, string][] = [[1e9, 'G'], [1e6, 'M'], [1e3, 'k'], [1, ''], [1e-3, 'm'], [1e-6, 'µ'], [1e-9, 'n'], [1e-12, 'p']];
function eng(v: number, u: string, d = 3): string {
  if (!isFinite(v)) return '-';
  if (v === 0) return '0 ' + u;
  const a = Math.abs(v);
  const [m, p] = PFX.find(([m]) => a >= m * 0.9995) || PFX[PFX.length - 1];
  return `${+(v / m).toPrecision(d)} ${p}${u}`;
}
const num = (v: number, d = 3) => String(+v.toPrecision(d));

/* ------------------------------------------------------------ physics */

/** IPC-2221 (the old generic charts): I = k dT^0.44 A^0.725, A in mil^2, k 0.048 outer, 0.024 inner. */
export function width2221(I: number, dT: number, thMil: number, inner: boolean): number {
  const k = inner ? 0.024 : 0.048;
  const area = Math.pow(I / (k * Math.pow(dT, 0.44)), 1 / 0.725);
  return area / thMil; // mil
}
export function current2221(wMil: number, dT: number, thMil: number, inner: boolean): number {
  const k = inner ? 0.024 : 0.048;
  return k * Math.pow(dT, 0.44) * Math.pow(wMil * thMil, 0.725);
}

/** IPC-2152 baseline (free board, no plane): dT = K I^a W^b Th^c (Brooks and Adam fit of the IPC-2152 charts).
 *  External: one fit for all weights. Internal: the fit of the nearest copper weight. W, Th in mil. */
const FIT_EXT: [number, number, number, number] = [215.3, 2, -1.15, -1.0];
/** Internal layers, Brooks and Adam, "Trace Currents and Temperatures Revisited" (2015), Appendix 6: [K by width (mil), a, b, c].
 *  K between the listed widths is interpolated linearly in the width, outside them it stays at the end value. */
const FIT_INT: Record<string, { k: [number, number][]; a: number; b: number; c: number }> = {
  '0.5': { k: [[20, 130], [50, 125], [100, 110]], a: 2, b: -1.10, c: -1.52 },
  '1': { k: [[1, 200]], a: 1.9, b: -1.10, c: -1.52 },
  '2': { k: [[1, 300.3]], a: 2, b: -1.15, c: -1.52 },
  '3': { k: [[5, 200], [10, 225], [15, 240], [20, 235], [50, 300]], a: 1.9, b: -1.15, c: -1.52 },
};
function kOf(k: [number, number][], wMil: number): number {
  if (wMil <= k[0][0]) return k[0][1];
  for (let i = 1; i < k.length; i++) if (wMil <= k[i][0]) { const t = (wMil - k[i - 1][0]) / (k[i][0] - k[i - 1][0]); return k[i - 1][1] + t * (k[i][1] - k[i - 1][1]); }
  return k[k.length - 1][1];
}
const ozNear = (oz: number) => [0.5, 1, 2, 3].reduce((b, k) => Math.abs(k - oz) < Math.abs(b - oz) ? k : b, 0.5);
function fit2152(inner: boolean, oz: number, wMil: number): [number, number, number, number] {
  if (!inner) return FIT_EXT;
  const keys = [0.5, 1, 2, 3];
  const near = keys.reduce((b, k) => Math.abs(k - oz) < Math.abs(b - oz) ? k : b, keys[0]);
  const f = FIT_INT[String(near)];
  return [kOf(f.k, wMil), f.a, f.b, f.c];
}
/** IPC-2152 section 5 effects on the temperature rise, as a multiplier on the baseline rise at a fixed width: the board
 *  thickness, the distance to a copper plane and the laminate conductivity, from the IPC-2152 modifier charts as fitted
 *  by NinjaCalc (area multipliers: board 24.93 t^-0.755, plane 0.00313 d + 0.4045, t and d in mil). An area multiplier m
 *  becomes a rise multiplier m^(-b) at a fixed width, b the exponent of the width in the baseline fit. Clamped to the chart
 *  ranges (board 0.72 to 2.36 mm, plane 0.14 to 2.4 mm). A plane 0.2 mm under a 1 oz outer trace gives about x0.38. */
export function mod2152(plane: boolean, boardM: number, pdM = 0.2e-3, b = -1.15): number {
  const m = trMods({ ...trDefaults(), tb: boardM, pd: pdM, plane: plane ? 'yes' : 'no' }).m;
  return Math.pow(m, -b);
}
export function rise2152(I: number, wMil: number, thMil: number, inner: boolean, oz: number, f = 1): number {
  const [K, a, b, c] = fit2152(inner, oz, wMil);
  return f * K * Math.pow(I, a) * Math.pow(wMil, b) * Math.pow(thMil, c);
}
export function width2152(I: number, dT: number, thMil: number, inner: boolean, oz: number, f = 1): number {
  // K depends on the width for internal 0.5 and 3 oz copper, so the width is found on the (falling) rise by bisection
  const ext = fit2152(inner, oz, 100)[0] === fit2152(inner, oz, 1)[0] && fit2152(inner, oz, 1e4)[0] === fit2152(inner, oz, 1)[0];
  if (ext) { const [K, a, b, c] = fit2152(inner, oz, 100); return Math.pow(dT / (f * K * Math.pow(I, a) * Math.pow(thMil, c)), 1 / b); }
  let lo = 1e-3, hi = 1e6;
  if (!(dT > 0) || !(I > 0)) return NaN;
  for (let i = 0; i < 200; i++) { const m = Math.sqrt(lo * hi); if (rise2152(I, m, thMil, inner, oz, f) > dT) lo = m; else hi = m; }
  return Math.sqrt(lo * hi);
}
export function current2152(wMil: number, dT: number, thMil: number, inner: boolean, oz: number, f = 1): number {
  const [K, a, b, c] = fit2152(inner, oz, wMil);
  return Math.pow(dT / (f * K * Math.pow(wMil, b) * Math.pow(thMil, c)), 1 / a);
}

/** copper resistance of a strip at temperature T (C): rho(T) L / (w t). SI. */
export function stripR(wM: number, tM: number, LM: number, T: number): number {
  return RHO20 * (1 + TC * (T - 20)) * LM / (wM * tM);
}

/* ------------------------------------------------------------ state */

const ozOf = (s: CalcState) => parseFloat(s.c.oz || '1');
const isInner = (s: CalcState) => s.c.layer === 'int';
const is2152 = (s: CalcState) => s.c.method === 'ipc2152';

/** the rise multiplier of the board and the plane for this state and copper */
function fmod(s: CalcState, inner: boolean, oz: number): number { return mod2152(s.c.plane === 'adj', s.v.tb ?? 1.6e-3, s.v.pd ?? 0.2e-3, fit2152(inner, oz, 50)[2]); }

function widthFor(s: CalcState, I: number, dT: number): number {
  const oz = ozOf(s), th = oz * OZ_MIL, inner = isInner(s);
  if (is2152(s)) return width2152(I, dT, th, inner, oz, fmod(s, inner, oz));
  return width2221(I, dT, th, inner);
}
function currentFor(s: CalcState, wMil: number, dT: number): number {
  const oz = ozOf(s), th = oz * OZ_MIL, inner = isInner(s);
  if (is2152(s)) return current2152(wMil, dT, th, inner, oz, fmod(s, inner, oz));
  return current2221(wMil, dT, th, inner);
}

function solve(s: CalcState): Solved {
  const v = { ...s.v };
  const oz = ozOf(s), thMil = oz * OZ_MIL, tM = thMil * MIL;
  const mode = s.solve === 'I' ? 'I' : 'w';
  const dT = v.dT;
  if (mode === 'w') v.w = widthFor(s, v.I, dT) * MIL;
  else v.I = currentFor(s, v.w / MIL, dT);
  const wMil = v.w / MIL, wMm = v.w * 1e3;
  const Ttr = v.Ta + dT;
  const R = stripR(v.w, tM, v.L, Ttr);
  const drop = v.I * R, loss = v.I * v.I * R;
  const area = wMil * thMil;
  const warnings: string[] = [];
  const notes: string[] = [];
  if (is2152(s) && (s.c.plane === 'adj' || Math.abs((s.v.tb ?? 1.6e-3) - 1.6e-3) > 1e-9)) notes.push('Estimate: the board thickness and the plane distance change the rise by factors fitted to the IPC-2152 modifier charts by a third party. They agree with the Brooks and Adam plane simulation within about 10 %. Check a tight design with a thermal model.');
  if (!is2152(s)) {
    if (v.I > 35) warnings.push('IPC-2221 charts stop at 35 A. Above that the formula is an extrapolation, check with a thermal model.');
    if (wMil > 400) warnings.push('IPC-2221 charts stop at 400 mil (10.2 mm) wide. Use a polygon or several traces in parallel.');
    if (dT < 10 || dT > 100) warnings.push('IPC-2221 charts cover 10 to 100 °C of rise. The result outside is an extrapolation.');
    if (area < 1 || area > 250) warnings.push('IPC-2221 charts cover a cross section of 1 to 250 mil². The result is outside it.');
  } else {
    if (dT > 100 || dT < 1) warnings.push('The IPC-2152 data covers 1 to about 100 °C of rise.');
    if (wMil < 5 || wMil > 400) warnings.push('The IPC-2152 fit is documented for traces of about 5 to 400 mil wide.');
    if (v.I > 25) warnings.push('The IPC-2152 data was measured up to about 25 A.');
  }
  if (Ttr > 105) warnings.push(`The trace runs at ${num(Ttr, 3)} °C. FR-4 glass transition is about 130 to 170 °C, keep margin and mind nearby parts.`);
  if (v.w < 0.075e-3) warnings.push('A trace under 3 mil is limited by the fabricator, not by the current.');
  const outputs: Output[] = [
    { label: 'Width', value: wMm, unit: 'mm', accent: mode === 'w', digits: 3, text: `${num(wMm, 3)} mm` },
    { label: 'Width', value: wMil, unit: 'mil', digits: 3, text: `${num(wMil, 3)} mil` },
    { label: 'Max current', value: v.I, unit: 'A', accent: mode === 'I', digits: 3, text: eng(v.I, 'A') },
    { label: 'Cross section', value: area, unit: 'mil²', digits: 3, text: `${num(area, 3)} mil²` },
    { label: 'Resistance', value: R, unit: 'Ω', digits: 3, text: eng(R, 'Ω') },
    { label: 'Voltage drop', value: drop, unit: 'V', digits: 3, text: eng(drop, 'V') },
    { label: 'Power loss', value: loss, unit: 'W', digits: 3, text: eng(loss, 'W') },
    { label: 'Trace temp', value: Ttr, unit: '°C', digits: 3, text: `${num(Ttr, 3)} °C` },
  ];
  return { v, outputs, warnings, notes, extra: { wMil, wMm, R, drop, loss, Ttr, area, thMil, tM, oz } };
}

/* ------------------------------------------------------------ pictures */

function heat(dT: number) {
  const hot = Math.min(1, dT / 40);
  return { hot, col: `rgb(${Math.round(213 + 42 * hot)},${Math.round(138 - 70 * hot)},${Math.round(58 - 40 * hot)})` };
}

function pcbSvg(wMm: number, LMm: number, dT: number, I: number, R: number, inner: boolean): string {
  const W = 560, H = 300, pad = 34, x0 = 80, x1 = W - 80, cy = H / 2;
  const px = Math.max(3, Math.min(H * 0.45, wMm * 16));
  const { hot, col } = heat(dT);
  let s = `<defs><pattern id="tmask" width="8" height="8" patternUnits="userSpaceOnUse"><rect width="8" height="8" fill="#0f1712"/><circle cx="4" cy="4" r=".7" fill="#1b2a1f"/></pattern>` +
    `<linearGradient id="theat" x1="0" x2="1"><stop offset="0" stop-color="#D58A3A"/><stop offset=".5" stop-color="${col}"/><stop offset="1" stop-color="#D58A3A"/></linearGradient></defs>`;
  s += `<rect x="6" y="6" width="${W - 12}" height="${H - 12}" fill="url(#tmask)" stroke="#2A2A2A"/>`;
  if (hot > 0.05) s += `<rect x="${x0}" y="${cy - px / 2 - 10 * hot - 4}" width="${x1 - x0}" height="${px + 20 * hot + 8}" fill="${col}" opacity="${0.10 + 0.12 * hot}" rx="6"/>`;
  s += `<rect x="${x0}" y="${cy - px / 2}" width="${x1 - x0}" height="${px}" fill="url(#theat)"${inner ? ' opacity=".55" stroke="#D58A3A" stroke-dasharray="4 3"' : ''}/>`;
  for (const [x, n] of [[x0, 'A'], [x1, 'B']] as [number, string][]) {
    s += `<rect x="${x - pad / 2}" y="${cy - pad / 2}" width="${pad}" height="${pad}" fill="#C9A15A" rx="2"/><circle cx="${x}" cy="${cy}" r="6" fill="#0f1712"/>` +
      `<text x="${x}" y="${cy + pad / 2 + 16}" fill="#CCCCCC" font-size="16" text-anchor="middle">${n}</text>`;
  }
  s += `<path d="M${x0} ${cy - px / 2 - 22}H${x1}M${x0} ${cy - px / 2 - 27}v10M${x1} ${cy - px / 2 - 27}v10" stroke="#FF6B00" stroke-width="1.4"/>` +
    `<text x="${(x0 + x1) / 2}" y="${cy - px / 2 - 30}" fill="#FF6B00" font-size="16" text-anchor="middle">${num(LMm, 3)} mm</text>`;
  s += `<path d="M${(x0 + x1) / 2 + 40} ${cy - px / 2}v${px}" stroke="#FFFFFF" stroke-width="1" stroke-dasharray="2 2"/>` +
    `<text x="${(x0 + x1) / 2 + 46}" y="${cy + 4}" fill="#FFFFFF" font-size="16" font-weight="600">${num(wMm, 3)} mm</text>`;
  s += `<text x="16" y="${H - 16}" fill="#888888" font-size="15">${num(I, 3)} A · +${num(dT, 3)} °C · ${eng(R, 'Ω')} · drop ${eng(I * R, 'V')}</text>`;
  return s;
}

function xsSvg(wMm: number, oz: number, inner: boolean, plane: boolean): string {
  const W = 360, H = 190, cx = 180;
  const scale = Math.min(60, 240 / Math.max(0.1, wMm)), w = Math.max(6, wMm * scale);
  const h = Math.max(4, oz * 0.035 * scale * 3);
  const top = 70, yb = inner ? 100 : top;
  let s = `<rect x="20" y="${top}" width="320" height="62" fill="#1F2A1A" stroke="#2A2A2A"/><text x="30" y="${top + 52}" fill="#6E6E6E" font-size="15">FR-4</text>`;
  if (inner) s += `<rect x="20" y="${top}" width="320" height="30" fill="#24301E"/>`;
  if (plane || inner) s += `<rect x="20" y="${top + 62}" width="320" height="6" fill="#B87333" opacity=".5"/><text x="340" y="${top + 84}" fill="#6E6E6E" font-size="15" text-anchor="end">plane</text>`;
  s += `<rect x="${cx - w / 2}" y="${yb - h}" width="${w}" height="${h}" fill="#D58A3A"/>`;
  s += `<path d="M${cx - w / 2} ${yb - h - 14}h${w}M${cx - w / 2} ${yb - h - 19}v10M${cx + w / 2} ${yb - h - 19}v10" stroke="#FF6B00" stroke-width="1.5"/>`;
  s += `<text x="${cx}" y="${yb - h - 24}" fill="#FF6B00" font-size="17" font-weight="600" text-anchor="middle">${num(wMm, 3)} mm</text>`;
  s += `<text x="${cx + w / 2 + 8}" y="${yb - h / 2 + 4}" fill="#888888" font-size="15">${num(oz * 35, 3)} µm</text>`;
  s += `<text x="20" y="${H - 10}" fill="#888888" font-size="15">${inner ? 'inner layer, inside the board' : 'outer layer, in air'} (thickness drawn 3 times larger)</text>`;
  return s;
}

/* ------------------------------------------------------------ circuit actions */

/** the first selected wire with its two ends on the grid */
export function pickWire(ctx: CalcContext): [number, number, number, number] | null {
  for (const e of ctx.selection) {
    const m = /^w:(-?[\d.]+),(-?[\d.]+),(-?[\d.]+),(-?[\d.]+)$/.exec(e.id);
    if (m) return [+m[1], +m[2], +m[3], +m[4]];
  }
  return null;
}
/** Parts in series along a straight wire: each is 4 grid units long, centred on the wire, or as near the centre as keeps
 *  every pin off the `wires` that cross it (a pin on a crossing wire joins its net). Null: the wire is too short or
 *  slanted, or no such spot. */
export function seriesOps(wire: [number, number, number, number], parts: { type: string; id: string; p: Record<string, any> }[], wires: readonly (readonly number[])[] = []): EditOp[] | null {
  const [x1, y1, x2, y2] = wire;
  const horiz = y1 === y2, vert = x1 === x2;
  if (!horiz && !vert) return null;
  const lo = Math.min(horiz ? x1 : y1, horiz ? x2 : y2), hi = Math.max(horiz ? x1 : y1, horiz ? x2 : y2);
  const need = 4 * parts.length;
  if (hi - lo < need) return null;
  const mid = Math.round((lo + hi) / 2) - need / 2;
  const at = (k: number): [number, number] => horiz ? [k, y1] : [x1, k];
  const free = (a: number) => a >= lo && a + need <= hi && parts.every((_, i) => !crossedAt(wires, wire, at(a + 4 * i)) && !crossedAt(wires, wire, at(a + 4 * i + 4)));
  let start: number | null = null;
  for (let d = 0; start === null && d <= hi - lo; d++) start = free(mid - d) ? mid - d : free(mid + d) ? mid + d : null;
  if (start === null) return null;
  return parts.map((q, i) => {
    const a = start + 4 * i, b = a + 4;
    const pins = horiz ? [[a, y1], [b, y1]] : [[x1, a], [x1, b]];
    return { op: 'add', part: { type: q.type, id: q.id, pins: pins as any, p: q.p } } as EditOp;
  });
}

const def: CalcDef = {
  id: 'trace',
  title: 'Trace current and width',
  group: 'PCB',
  icon: '<path d="M3 24h24"/><rect x="9" y="17" width="12" height="4"/><path d="M9 12h12M9 10v4M21 10v4"/>',
  blurb: 'Width of a copper trace for a current and a temperature rise (IPC-2221 or IPC-2152), with its resistance, voltage drop and heat over the length.',
  keywords: ['trace', 'track', 'width', 'current', 'ipc-2221', 'ipc-2152', 'copper', 'pcb', 'temperature rise', 'ampacity', 'resistance', 'drop'],
  choices: [
    { key: 'method', label: 'Method', options: [{ value: 'ipc2221', label: 'IPC-2221' }, { value: 'ipc2152', label: 'IPC-2152' }], value: 'ipc2221' },
    { key: 'layer', label: 'Layer', options: [{ value: 'ext', label: 'Outer' }, { value: 'int', label: 'Inner' }], value: 'ext' },
    { key: 'oz', label: 'Copper', options: [{ value: '0.5', label: '0.5 oz' }, { value: '1', label: '1 oz' }, { value: '2', label: '2 oz' }, { value: '3', label: '3 oz' }, { value: '4', label: '4 oz' }], value: '1' },
    { key: 'plane', label: 'Copper plane next to the trace', options: [{ value: 'none', label: 'No plane' }, { value: 'adj', label: 'Plane under it' }], value: 'none', when: s => s.c.method === 'ipc2152' },
  ],
  fields: [
    { key: 'I', label: 'Current', unit: 'A', units: [['A', 1], ['mA', 1e-3]], value: 3, solvable: true, min: 0.001, max: 200, from: 'signal:I' },
    { key: 'w', label: 'Trace width', unit: 'm', units: [['mm', 1e-3], ['mil', MIL], ['µm', 1e-6]], value: 1.5e-3, solvable: true, min: 5e-5, max: 0.05 },
    { key: 'dT', label: 'Temperature rise', unit: '°C', value: 10, min: 1, max: 150 },
    { key: 'L', label: 'Trace length', unit: 'm', units: [['mm', 1e-3], ['in', 0.0254], ['mil', MIL], ['cm', 1e-2]], value: 0.05, min: 1e-4, max: 5 },
    { key: 'Ta', label: 'Ambient', unit: '°C', value: 25, min: -55, max: 125 },
    { key: 'tb', label: 'Board thickness', unit: 'm', units: [['mm', 1e-3], ['mil', MIL]], value: 1.6e-3, min: 2e-4, max: 6e-3, when: s => s.c.method === 'ipc2152', note: 'Thin boards run hotter. Chart range 0.72 to 2.36 mm.' },
    { key: 'pd', label: 'Distance to the plane', unit: 'm', units: [['mm', 1e-3], ['mil', MIL]], value: 0.2e-3, min: 5e-5, max: 5e-3, when: s => s.c.method === 'ipc2152' && s.c.plane === 'adj', note: 'Chart range 0.14 to 2.4 mm.' },
  ],
  solve,
  formulas: s => is2152(s)
    ? { title: 'IPC-2152 fit (Brooks and Adam)', items: [
      { lhs: 'ΔT', num: 'K · I^a · W^b · Th^c' },
      { text: `a, b, c = ${fit2152(isInner(s), ozOf(s), 50).slice(1).join(', ')}, K = ${isInner(s) ? FIT_INT[String(ozNear(ozOf(s)))].k.map(q => q[1]).filter((x, i, a) => a.indexOf(x) === i).join(' to ') : '215.3'} (W and Th in mil, K by width for internal 0.5 and 3 oz, Appendix 6)` },
      { text: 'board and plane: area × 24.93 t^−0.755 (board, mil) × (0.00313 d + 0.4045) (plane distance d, mil), ΔT × area^(−b)' },
      { lhs: 'R', num: 'ρ(T) · L', den: 'W · t' },
      { text: 'ρ(T) = 1.724e-8 Ω m · (1 + 0.00393 (T − 20))' },
    ] }
    : { title: 'IPC-2221 formulas', items: [
      { lhs: 'I', num: `k · ΔT^0.44 · A^0.725 (k = ${isInner(s) ? '0.024 inner' : '0.048 outer'}, A in mil²)` },
      { lhs: 'W', num: 'A', den: 't · 1.378 mil/oz' },
      { lhs: 'R', num: 'ρ(T) · L', den: 'W · t' },
      { text: 'ρ(T) = 1.724e-8 Ω m · (1 + 0.00393 (T − 20))' },
    ] },
  visuals: (s, r) => {
    const x = r.extra, oz = x.oz, th = oz * OZ_MIL;
    const inner = isInner(s), method2152 = is2152(s);
    const tbl = [0.5, 1, 2, 3, 4].map(o => {
      const t2 = o * OZ_MIL, fp = s.c.plane === 'adj', tb = s.v.tb ?? 1.6e-3, pd = s.v.pd ?? 0.2e-3;
      const wo = method2152 ? width2152(r.v.I, r.v.dT, t2, false, o, mod2152(fp, tb, pd, fit2152(false, o, 50)[2])) : width2221(r.v.I, r.v.dT, t2, false);
      const wi = method2152 ? width2152(r.v.I, r.v.dT, t2, true, o, mod2152(fp, tb, pd, fit2152(true, o, 50)[2])) : width2221(r.v.I, r.v.dT, t2, true);
      return [`${o} oz (${num(o * 35, 3)} µm)`, `${num(wo * MIL * 1e3, 3)} mm / ${num(wo, 3)} mil`, `${num(wi * MIL * 1e3, 3)} mm / ${num(wi, 3)} mil`];
    });
    void th;
    const out: Visual[] = [
      { kind: 'pcb', title: 'Top view', svg: pcbSvg(x.wMm, r.v.L * 1e3, r.v.dT, r.v.I, x.R, inner), w: 560, h: 300 },
      { kind: 'svg', title: 'Cross section', svg: xsSvg(x.wMm, oz, inner, s.c.plane === 'adj'), w: 360, h: 190 },
      { kind: 'table', title: `Width for ${eng(r.v.I, 'A')} and +${num(r.v.dT, 3)} °C, by copper`, head: ['Copper', 'Outer layer', 'Inner layer'], rows: tbl, highlight: [0.5, 1, 2, 3, 4].indexOf(oz) },
    ];
    return out;
  },
  actions: [
    {
      id: 'add-trace', label: 'Add the trace to the circuit and run', primary: true,
      when: (s, ctx) => !!pickWire(ctx) && !!seriesOps(pickWire(ctx)!, [{ type: 'res', id: 'R_TRACE', p: {} }], ctx.wires),
      ops: (s, r, ctx) => seriesOps(pickWire(ctx)!, [{ type: 'res', id: 'R_TRACE', p: { r: r.extra.R } }], ctx.wires) || [],
      open: { view: 'split', live: true, note: 'The trace is in the circuit as R_TRACE, its drop shows in the live view.' },
    },
    {
      id: 'note-trace', label: "Note on the trace's wire",
      when: (s, ctx) => !!pickWire(ctx),
      ops: (s, r, ctx) => {
        const w = pickWire(ctx)!;
        const text = `PCB trace ${num(r.extra.wMm, 3)} mm (${num(r.extra.wMil, 3)} mil) x ${num(r.v.L * 1e3, 3)} mm, ${r.extra.oz} oz ${isInner(s) ? 'inner' : 'outer'}, ${eng(r.extra.R, 'Ω')}, ${eng(r.v.I, 'A')} for +${num(r.v.dT, 3)} °C`;
        return [{ op: 'graphic', g: { kind: 'text', at: [Math.min(w[0], w[2]), Math.min(w[1], w[3]) - 3], text } as any }];
      },
    },
  ],
  solveDefault: 'w',
  advanced: {
    load: () => import('../adv/trace/view'),
    defaults: trDefaults,
    links: ['I', 'w', 'dT', 'L', 'Ta', 'tb'].map(k => ({ simple: k, adv: k })),
    choiceLinks: [{ simple: 'layer', adv: 'layer' }, { simple: 'oz', adv: 'oz', map: { '0.5': '0.5', '1': '1', '2': '2', '3': '3', '4': '3' } }, { simple: 'plane', adv: 'plane', map: { none: 'no', adj: 'yes' } }],
  },
  related: ['via', 'impedance', 'wire', 'thermal'],
  source: 'IPC-2221 (generic standard on printed board design, section 6.2 and chart 6-4, the I = k dT^0.44 A^0.725 fit). IPC-2152 (Standard for determining current-carrying capacity in printed board design, 2009): the baseline curves are charts, this uses the Brooks and Adam closed-form fit of them ("Trace Currents and Temperatures Revisited", 2015). The board thickness and plane distance factors are the IPC-2152 section 5 modifier charts as fitted by NinjaCalc. Copper: 1 oz = 1.378 mil, ρ = 1.724e-8 Ω m, 0.393 % per K.',
};
register(def);
export default def;
