// Via current and parasitics: barrel resistance, inductance (Howard Johnson), pad capacitance, current capacity, thermal resistance.
import { register } from '../types';
import type { CalcDef, CalcState, Solved, Output, Visual } from '../types';
import { pickWire, seriesOps } from './trace';
import { viDefaults, platingReq } from '../adv/via/model';

const MIL = 2.54e-5, IN = 0.0254;
const RHO20 = 1.724e-8, TC = 0.00393, K_CU = 385; // W/(m K)

const PFX: [number, string][] = [[1e9, 'G'], [1e6, 'M'], [1e3, 'k'], [1, ''], [1e-3, 'm'], [1e-6, 'µ'], [1e-9, 'n'], [1e-12, 'p']];
function eng(v: number, u: string, d = 3): string {
  if (!isFinite(v)) return '-';
  if (v === 0) return '0 ' + u;
  const a = Math.abs(v);
  const [m, p] = PFX.find(([m]) => a >= m * 0.9995) || PFX[PFX.length - 1];
  return `${+(v / m).toPrecision(d)} ${p}${u}`;
}
const num = (v: number, d = 3) => String(+v.toPrecision(d));

/** Pure via model. All lengths in metres. */
export function viaModel(p: { d: number; tp: number; h: number; D1: number; D2: number; er: number; T: number; dT: number }) {
  const A = Math.PI * p.tp * (p.d + p.tp);                       // barrel copper cross section, m^2
  const R = RHO20 * (1 + TC * (p.T - 20)) * p.h / A;              // ohm
  const hin = p.h / IN, din = p.d / IN;
  const L = 5.08 * hin * (Math.log(4 * hin / din) + 1) * 1e-9;    // H, Johnson: h and d in inches gives nH
  const C = 1.41 * p.er * hin * (p.D1 / IN) / ((p.D2 - p.D1) / IN) * 1e-12; // F
  const Rth = p.h / (K_CU * A);                                   // K/W
  const Imax = 0.048 * Math.pow(p.dT, 0.44) * Math.pow(A / (MIL * MIL), 0.725); // IPC-2221 on the barrel section
  return { A, R, L, C, Rth, Imax, Z: Math.sqrt(L / C) };
}

function solve(s: CalcState): Solved {
  const v = { ...s.v };
  const m = viaModel({ d: v.d, tp: v.tp, h: v.h, D1: v.D1, D2: v.D2, er: v.er, T: v.Ta + v.dT, dT: v.dT });
  const need = Math.max(1, Math.ceil(v.I / m.Imax - 1e-9));
  if (s.solve === 'n') v.n = need;
  const n = Math.max(1, Math.round(v.n));
  const Rn = m.R / n, Ln = m.L / n, Cn = m.C * n;
  const warnings: string[] = [];
  if (v.D2 <= v.D1) warnings.push('The antipad must be larger than the pad, or the capacitance has no meaning.');
  if (v.D1 < v.d + 2 * v.tp) warnings.push('The pad is smaller than the plated hole.');
  if (v.h / v.d > 10) warnings.push('Aspect ratio over 10 to 1. Plating in a hole this deep is hard to make, so ask the fabricator or use a larger hole.');
  if (v.h < v.d) warnings.push('The inductance formula assumes a via longer than it is wide.');
  if (v.I / n > m.Imax) warnings.push(`${num(v.I / n, 3)} A per via is more than one via carries for +${num(v.dT, 3)} °C. Use ${need} or more.`);
  const need6012 = platingReq('through', s.c.cls ?? '2');
  if (v.tp < need6012) warnings.push(`Plating ${num(v.tp * 1e6, 3)} µm is under the IPC-6012 class ${s.c.cls ?? '2'} average of ${need6012 * 1e6} µm. Specify at least ${need6012 * 1e6} µm in the hole.`);
  const outputs: Output[] = [
    { label: 'Resistance', value: Rn, unit: 'Ω', accent: true, digits: 3, text: eng(Rn, 'Ω') + (n > 1 ? ` (${n} in parallel)` : '') },
    { label: 'Inductance', value: Ln, unit: 'H', digits: 3, text: eng(Ln, 'H') },
    { label: 'Capacitance', value: Cn, unit: 'F', digits: 3, text: eng(Cn, 'F') },
    { label: 'Current per via', value: m.Imax, unit: 'A', digits: 3, text: eng(m.Imax, 'A') },
    { label: 'Vias needed', value: need, unit: '', digits: 0, text: String(need) },
    { label: 'Voltage drop', value: v.I * Rn, unit: 'V', digits: 3, text: eng(v.I * Rn, 'V') },
    { label: 'Thermal resistance', value: m.Rth / n, unit: 'K/W', digits: 3, text: `${num(m.Rth / n, 3)} K/W` },
    { label: 'Via Z', value: m.Z, unit: 'Ω', digits: 3, text: eng(m.Z, 'Ω') },
  ];
  return { v, outputs, warnings, extra: { ...m, n, Rn, Ln, Cn, need } };
}

function topSvg(d: number, tp: number, D1: number, D2: number): string {
  const W = 360, H = 260, cx = 180, cy = 125;
  const sc = 105 / (D2 / 2);
  const r = (x: number) => Math.max(2, x * sc);
  let s = `<rect x="6" y="6" width="${W - 12}" height="${H - 12}" fill="#1B2A1F" stroke="#2A2A2A"/>`;
  s += `<circle cx="${cx}" cy="${cy}" r="${r(D2 / 2)}" fill="#0F1712" stroke="#6E6E6E" stroke-dasharray="4 3"/>`;
  s += `<circle cx="${cx}" cy="${cy}" r="${r(D1 / 2)}" fill="#C9A15A"/>`;
  s += `<circle cx="${cx}" cy="${cy}" r="${r((d + 2 * tp) / 2)}" fill="#D58A3A"/>`;
  s += `<circle cx="${cx}" cy="${cy}" r="${r(d / 2)}" fill="#0D0D0D"/>`;
  const dim = (rad: number, y: number, label: string, col: string) =>
    `<path d="M${cx - rad} ${y}H${cx + rad}M${cx - rad} ${y - 5}v10M${cx + rad} ${y - 5}v10" stroke="${col}" stroke-width="1.4"/><text x="${cx}" y="${y - 7}" fill="${col}" font-size="15" text-anchor="middle">${label}</text>`;
  s += dim(r(D2 / 2), 24, `antipad ${num(D2 * 1e3, 3)} mm`, '#888888');
  s += dim(r(D1 / 2), 244, `pad ${num(D1 * 1e3, 3)} mm`, '#FF6B00');
  s += `<text x="${cx + 8}" y="${cy + 4}" fill="#FFFFFF" font-size="15">${num(d * 1e3, 3)}</text>`;
  return s;
}

function crossSvg(d: number, tp: number, h: number, D1: number): string {
  const W = 360, H = 230, bx = 80, bw = 250, by = 55, bh = 120;
  const cx = bx + bw / 2, sc = 70 / Math.max(D1, 1e-4);
  const hr = Math.max(4, d * sc / 2), t = Math.max(2.5, tp * sc * 2), pw = Math.max(hr + t + 6, D1 * sc / 2);
  let s = `<rect x="${bx}" y="${by}" width="${bw}" height="${bh}" fill="#1F2A1A" stroke="#2A2A2A"/><text x="${bx + 6}" y="${by + bh / 2}" fill="#6E6E6E" font-size="15">FR-4</text>`;
  s += `<rect x="${bx}" y="${by - 4}" width="${bw}" height="4" fill="#B87333" opacity=".6"/><rect x="${bx}" y="${by + bh}" width="${bw}" height="4" fill="#B87333" opacity=".6"/>`;
  s += `<rect x="${cx - hr}" y="${by}" width="${2 * hr}" height="${bh}" fill="#0D0D0D"/>`;
  s += `<rect x="${cx - hr - t}" y="${by - 4}" width="${t}" height="${bh + 8}" fill="#D58A3A"/><rect x="${cx + hr}" y="${by - 4}" width="${t}" height="${bh + 8}" fill="#D58A3A"/>`;
  s += `<rect x="${cx - pw}" y="${by - 8}" width="${pw - hr - t}" height="5" fill="#C9A15A"/><rect x="${cx + hr + t}" y="${by - 8}" width="${pw - hr - t}" height="5" fill="#C9A15A"/>`;
  s += `<rect x="${cx - pw}" y="${by + bh + 3}" width="${pw - hr - t}" height="5" fill="#C9A15A"/><rect x="${cx + hr + t}" y="${by + bh + 3}" width="${pw - hr - t}" height="5" fill="#C9A15A"/>`;
  s += `<path d="M${bx - 14} ${by}V${by + bh}M${bx - 19} ${by}h10M${bx - 19} ${by + bh}h10" stroke="#FF6B00" stroke-width="1.4"/><text x="${bx - 20}" y="${by + bh / 2}" fill="#FF6B00" font-size="15" text-anchor="end">${num(h * 1e3, 3)} mm</text>`;
  s += `<path d="M${cx - hr} ${by + bh + 24}H${cx + hr}M${cx - hr} ${by + bh + 19}v10M${cx + hr} ${by + bh + 19}v10" stroke="#FFFFFF" stroke-width="1.2"/><text x="${cx}" y="${by + bh + 40}" fill="#FFFFFF" font-size="15" text-anchor="middle">hole ${num(d * 1e3, 3)} mm, plating ${num(tp * 1e6, 3)} µm</text>`;
  void W; void H;
  return s;
}

const def: CalcDef = {
  id: 'via',
  title: 'Via current and parasitics',
  group: 'PCB',
  icon: '<circle cx="15" cy="15" r="9"/><circle cx="15" cy="15" r="4"/><path d="M3 15h3M24 15h3"/>',
  blurb: 'Resistance, inductance, capacitance, current capacity and thermal resistance of a plated through via, and how many vias a current needs.',
  keywords: ['via', 'plated', 'hole', 'barrel', 'parasitic', 'inductance', 'capacitance', 'current', 'thermal', 'pcb'],
  choices: [{ key: 'cls', label: 'IPC-6012 class', options: [{ value: '2', label: 'Class 2' }, { value: '3', label: 'Class 3' }], value: '2' }],
  fields: [
    { key: 'd', label: 'Hole diameter (finished)', unit: 'm', units: [['mm', 1e-3], ['mil', MIL]], value: 0.3e-3, min: 5e-5, max: 5e-3 },
    { key: 'tp', label: 'Plating thickness', unit: 'm', units: [['µm', 1e-6], ['mil', MIL]], value: 25e-6, min: 1e-6, max: 1e-4 },
    { key: 'h', label: 'Via length (board thickness)', unit: 'm', units: [['mm', 1e-3], ['mil', MIL]], value: 1.6e-3, min: 1e-4, max: 1e-2 },
    { key: 'D1', label: 'Pad diameter', unit: 'm', units: [['mm', 1e-3], ['mil', MIL]], value: 0.6e-3, min: 1e-4, max: 5e-3 },
    { key: 'D2', label: 'Antipad diameter', unit: 'm', units: [['mm', 1e-3], ['mil', MIL]], value: 1.0e-3, min: 1e-4, max: 8e-3 },
    { key: 'er', label: 'Board εr', unit: '', value: 4.5, min: 1, max: 20 },
    { key: 'I', label: 'Current', unit: 'A', units: [['A', 1], ['mA', 1e-3]], value: 2, min: 0, max: 200, from: 'signal:I' },
    { key: 'dT', label: 'Temperature rise', unit: '°C', value: 10, min: 1, max: 100 },
    { key: 'Ta', label: 'Ambient', unit: '°C', value: 25, min: -55, max: 125 },
    { key: 'n', label: 'Vias in parallel', unit: '', value: 1, solvable: true, min: 1, max: 1000, note: 'Solve gives the number a current needs' },
  ],
  solve,
  formulas: () => ({
    title: 'Via formulas',
    items: [
      { lhs: 'A', num: 'π · t · (d + t)' },
      { lhs: 'R', num: 'ρ(T) · h', den: 'A' },
      { lhs: 'L', num: '5.08 · h · [ln(4 h / d) + 1] nH (h and d in inch)' },
      { lhs: 'C', num: '1.41 · εr · T · D1', den: 'D2 − D1' + ' pF (inch)' },
      { lhs: 'Rθ', num: 'h', den: 'k · A' },
      { text: 'Current: IPC-2221 on the barrel section A, k = 0.048' },
    ],
  }),
  visuals: (s, r): Visual[] => [
    { kind: 'pcb', title: 'Top view', svg: topSvg(r.v.d, r.v.tp, r.v.D1, r.v.D2), w: 360, h: 260 },
    { kind: 'svg', title: 'Cross section of the barrel', svg: crossSvg(r.v.d, r.v.tp, r.v.h, r.v.D1), w: 360, h: 230 },
  ],
  actions: [
    {
      id: 'add-via', label: 'Add the via R and L in series and run', primary: true,
      when: (s, ctx) => !!pickWire(ctx) && !!seriesOps(pickWire(ctx)!, [{ type: 'res', id: 'R_VIA', p: {} }, { type: 'ind', id: 'L_VIA', p: {} }], ctx.wires),
      ops: (s, r, ctx) => seriesOps(pickWire(ctx)!, [{ type: 'res', id: 'R_VIA', p: { r: r.extra.Rn } }, { type: 'ind', id: 'L_VIA', p: { l: r.extra.Ln } }], ctx.wires) || [],
      open: { view: 'split', live: true, note: 'The via is in the circuit as R_VIA and L_VIA.' },
    },
  ],
  solveDefault: 'n',
  advanced: {
    load: () => import('../adv/via/view'),
    defaults: viDefaults,
    links: [['d', 'd'], ['tp', 'tp'], ['h', 'h'], ['D1', 'pad'], ['D2', 'anti'], ['er', 'er'], ['I', 'I'], ['dT', 'dT'], ['Ta', 'Ta']].map(([simple, adv]) => ({ simple, adv })),
    choiceLinks: [{ simple: 'cls', adv: 'cls' }],
  },
  related: ['trace', 'impedance', 'wire'],
  source: 'Barrel resistance and thermal resistance from the copper cross section of the plated wall (ρ = 1.724e-8 Ω m, k = 385 W/(m K)). Inductance and capacitance: Howard Johnson and Martin Graham, High-Speed Digital Design, chapter on vias (L = 5.08 h [ln(4h/d) + 1] nH, C = 1.41 εr T D1 / (D2 − D1) pF, lengths in inch). Current capacity: IPC-2221 chart fit I = 0.048 ΔT^0.44 A^0.725 on the barrel section. Plating: IPC-6012 class 2 average 20 µm, class 3 25 µm. Several vias in parallel divide R and L and add their capacitance.',
};
register(def);
export default def;
