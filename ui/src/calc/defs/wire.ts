// Wire gauge and fusing: AWG or mm² (solid or stranded), resistance, drop, ampacity tables, fusing current and time (Onderdonk, Preece).
import { register } from '../types';
import type { CalcDef, CalcState, Solved, Output, Visual } from '../types';
import { pickWire, seriesOps } from './trace';
import { wGeom, wAmp, wTemp, INS, wDefaults } from '../adv/wire/model';

const RHO20 = 1.7241e-8;       // ohm m, annealed copper 100 % IACS (ASTM B258)
const TC = 0.00393;
const T_MELT = 1083;           // C, copper
const CMIL_PER_MM2 = 1973.525; // circular mil in 1 mm²
const FT = 0.3048;

const PFX: [number, string][] = [[1e9, 'G'], [1e6, 'M'], [1e3, 'k'], [1, ''], [1e-3, 'm'], [1e-6, 'µ'], [1e-9, 'n'], [1e-12, 'p']];
function eng(v: number, u: string, d = 3): string {
  if (!isFinite(v)) return '-';
  if (v === 0) return '0 ' + u;
  const a = Math.abs(v);
  const [m, p] = PFX.find(([m]) => a >= m * 0.9995) || PFX[PFX.length - 1];
  return `${+(v / m).toPrecision(d)} ${p}${u}`;
}
const num = (v: number, d = 3) => String(+v.toPrecision(d));

/** AWG diameter in mm (ASTM B258): 0.127 mm · 92^((36 − n) / 39). 0000 is n = −3, 000 is −2, 00 is −1. */
export const awgDiaMm = (n: number) => 0.127 * Math.pow(92, (36 - n) / 39);
export const awgAreaMm2 = (n: number) => Math.PI / 4 * awgDiaMm(n) ** 2;
export const awgOfArea = (a: number) => 36 - 39 * Math.log(Math.sqrt(4 * a / Math.PI) / 0.127) / Math.log(92);

/** Ampacity from a heat balance of the insulated wire in still air (Churchill and Chu convection plus radiation, the wall as a
 *  thermal resistance): the current at which the conductor reaches the rating of the insulation. It follows the ambient, the
 *  insulation class and its wall. Checked against NEC Table 310.17 (single conductor in free air) within 8 %. */
export function ampacity(awg: number, insKey: string, wall: number, Ta: number): number {
  const g = wGeom({ cond: 'solid', size: 'awg', awg }), W = { ins: insKey, wall, Ta, emis: 0.9 };
  return wAmp(g, W, INS[insKey].T);
}
/** Onderdonk: I = A √( log10(1 + (Tm − Ta) / (234 + Ta)) / (33 t) ), A in circular mil, t in s (adiabatic heating of copper). */
const onderK = (Ta: number) => Math.log10(1 + (T_MELT - Ta) / (234 + Ta)) / 33;
export function onderdonkI(areaMm2: number, t: number, Ta: number): number { return areaMm2 * CMIL_PER_MM2 * Math.sqrt(onderK(Ta) / t); }
export function onderdonkT(areaMm2: number, I: number, Ta: number): number { return Math.pow(areaMm2 * CMIL_PER_MM2 / I, 2) * onderK(Ta); }
/** Preece: I = 10244 d^1.5 (d in inch), the current at which a copper wire eventually melts. */
export function preeceI(areaMm2: number): number { const d = Math.sqrt(4 * areaMm2 / Math.PI) / 25.4; return 10244 * Math.pow(d, 1.5); }

const sizeIsAwg = (s: CalcState) => s.c.size !== 'mm2';
const stranded = (s: CalcState) => s.c.cond === 'str';

function areaOf(s: CalcState): number {
  if (stranded(s)) return Math.max(1, Math.round(s.v.ns)) * awgAreaMm2(s.v.sawg);
  return sizeIsAwg(s) ? awgAreaMm2(s.v.awg) : s.v.area * 1e6;
}

function solve(s: CalcState): Solved {
  const v = { ...s.v };
  const A = areaOf(s);                                    // mm²
  const lay = stranded(s) ? 1.02 : 1;                     // lay of the strands lengthens each one by about 2 %
  const rho = RHO20 * (1 + TC * (v.T - 20));
  const Rm = rho * lay / (A * 1e-6);                      // ohm per metre
  const R = Rm * v.L, drop = v.I * R, loss = v.I * v.I * R;
  const awgEq = awgOfArea(A);
  const insKey = s.c.ins ?? 'pvc105', ins = INS[insKey] ?? INS.pvc105;
  const Wm = { size: sizeIsAwg(s) ? 'awg' : 'mm2', cond: s.c.cond ?? 'solid', awg: v.awg, mm2: A, ns: v.ns, sawg: v.sawg, ins: insKey, wall: v.wall, Ta: v.Ta, emis: 0.9 };
  const gm = wGeom(Wm), amp = wAmp(gm, Wm, ins.T), Tc = wTemp(gm, v.I, Wm);
  const prc = preeceI(A);
  const mode = s.solve === 'If' ? 'If' : 'tf';
  if (mode === 'If') v.If = onderdonkI(A, v.tf, v.Ta); else v.tf = onderdonkT(A, v.If, v.Ta);
  const warnings: string[] = [];
  if (v.I > amp) warnings.push(`${num(v.I, 3)} A is above the ampacity of ${num(amp, 3)} A for ${ins.name} at ${num(v.Ta, 3)} °C. Use a larger size or a higher insulation class.`);
  if (v.tf < 0.005) warnings.push('Under 5 ms the heating is not adiabatic for thick wire and Onderdonk is optimistic at the short end. Check the fuse maker curves.');
  if (v.tf > 10) warnings.push('Onderdonk assumes no heat leaves the wire, which fails for long times. Beyond about 10 s use Preece, the steady melting current.');
  if (awgEq < -3 || awgEq > 40) warnings.push('The size is outside the AWG 0000 to 40 range.');
  if (v.T > 105) warnings.push('Above 105 °C most insulation is past its rating.');
  if (v.If < v.I) warnings.push('The fault current is below the operating current.');
  const outputs: Output[] = [
    { label: 'R per length', value: Rm, unit: 'Ω/m', accent: true, digits: 3, text: `${num(Rm * 1000, 4)} Ω/km` },
    { label: 'Total resistance', value: R, unit: 'Ω', digits: 3, text: eng(R, 'Ω') },
    { label: 'Voltage drop', value: drop, unit: 'V', digits: 3, text: eng(drop, 'V') },
    { label: 'Power loss', value: loss, unit: 'W', digits: 3, text: eng(loss, 'W') },
    { label: 'Cross section', value: A, unit: 'mm²', digits: 3, text: `${num(A, 4)} mm²` },
    { label: 'Ampacity', value: amp, unit: 'A', digits: 3, text: eng(amp, 'A') },
    { label: 'Conductor temp', value: Tc, unit: '°C', digits: 3, text: `${num(Tc, 3)} °C` },
    { label: 'Fusing current', value: v.If, unit: 'A', accent: mode === 'If', digits: 3, text: eng(v.If, 'A') },
    { label: 'Fusing time', value: v.tf, unit: 's', accent: mode === 'tf', digits: 3, text: eng(v.tf, 's') },
    { label: 'Melting current (Preece)', value: prc, unit: 'A', digits: 3, text: eng(prc, 'A') },
  ];
  return { v, outputs, warnings, extra: { A, Rm, R, drop, loss, awgEq, amp, Tc, prc } };
}

function fuseSeries(A: number, Ta: number): [number, number][] {
  const pts: [number, number][] = [];
  for (let k = 0; k <= 40; k++) { const t = Math.pow(10, 1 - 4 * k / 40); pts.push([t, onderdonkI(A, t, Ta)]); } // 10 s ... 1 ms
  return pts;
}

const def: CalcDef = {
  id: 'wire',
  title: 'Wire gauge and fusing',
  group: 'PCB',
  icon: '<path d="M3 15c6-8 18 8 24 0"/><path d="M3 21c6-8 18 8 24 0"/>',
  blurb: 'Resistance, voltage drop and ampacity of a copper wire by AWG or mm², solid or stranded, with the current and time that fuse it.',
  keywords: ['wire', 'awg', 'gauge', 'mm2', 'resistance', 'ampacity', 'fusing', 'fuse', 'onderdonk', 'preece', 'cable', 'drop', 'stranded'],
  choices: [
    { key: 'size', label: 'Size in', value: 'awg', options: [{ value: 'awg', label: 'AWG' }, { value: 'mm2', label: 'mm²' }], when: s => s.c.cond !== 'str' },
    { key: 'ins', label: 'Insulation', value: 'pvc105', options: Object.entries(INS).map(([value, x]) => ({ value, label: x.name })) },
    { key: 'cond', label: 'Conductor', value: 'solid', options: [{ value: 'solid', label: 'Solid' }, { value: 'str', label: 'Stranded' }] },
  ],
  fields: [
    { key: 'awg', label: 'AWG (0000 = −3, 000 = −2, 00 = −1)', unit: '', value: 22, min: -3, max: 40, when: s => !stranded(s) && sizeIsAwg(s) },
    { key: 'area', label: 'Cross section', unit: 'm²', units: [['mm²', 1e-6]], value: 0.5e-6, min: 1e-9, max: 1e-3, when: s => !stranded(s) && !sizeIsAwg(s) },
    { key: 'ns', label: 'Strands', unit: '', value: 7, min: 2, max: 2000, when: s => stranded(s) },
    { key: 'sawg', label: 'AWG of one strand', unit: '', value: 30, min: 10, max: 44, when: s => stranded(s) },
    { key: 'L', label: 'Length', unit: 'm', units: [['m', 1], ['ft', FT], ['cm', 1e-2], ['mm', 1e-3]], value: 1, min: 1e-3, max: 1e5 },
    { key: 'T', label: 'Wire temperature', unit: '°C', value: 20, min: -55, max: 200 },
    { key: 'I', label: 'Operating current', unit: 'A', units: [['A', 1], ['mA', 1e-3]], value: 0.5, min: 0, max: 1000, from: 'signal:I' },
    { key: 'If', label: 'Fault current', unit: 'A', value: 100, solvable: true, min: 0.01, max: 1e5 },
    { key: 'tf', label: 'Time to fuse', unit: 's', units: [['s', 1], ['ms', 1e-3]], value: 0.1, solvable: true, min: 1e-4, max: 100 },
    { key: 'Ta', label: 'Ambient', unit: '°C', value: 25, min: -55, max: 125 },
    { key: 'wall', label: 'Insulation wall', unit: 'm', units: [['mm', 1e-3], ['mil', 2.54e-5]], value: 0.4e-3, min: 0, max: 5e-3 },
  ],
  solve,
  formulas: () => ({
    title: 'Wire formulas',
    items: [
      { lhs: 'd (mm)', num: '0.127 · 92^((36 − AWG) / 39)' },
      { lhs: 'R', num: 'ρ(T) · L', den: 'A' },
      { text: 'ρ(T) = 1.7241e-8 Ω m · (1 + 0.00393 (T − 20))' },
      { lhs: 'I fuse', num: 'A · √( log10(1 + (1083 − Ta) / (234 + Ta)) / (33 t) )' },
      { lhs: 'I melt', num: '10244 · d^1.5 (d in inch)' },
    ],
  }),
  visuals: (s, r): Visual[] => {
    const x = r.extra;
    const n0 = Math.round(x.awgEq);
    const rows: (string | number)[][] = [];
    // n0 can be huge or not finite for a wild input: n++ would then never move (a hang), so only the sizes of the table are walked
    for (let n = Math.max(-3, n0 - 3); n <= Math.min(40, n0 + 3); n++) {
      const a = awgAreaMm2(n), am = ampacity(n, s.c.ins ?? 'pvc105', r.v.wall, r.v.Ta);
      rows.push([n < 1 ? ['0', '00', '000', '0000'][-n] : String(n), num(a, 3), num(RHO20 * (1 + TC * (r.v.T - 20)) / (a * 1e-6) * 1e3, 4), num(am, 3)]);
    }
    return [
      {
        kind: 'xy', title: 'Fusing current against time (Onderdonk)', xLabel: 'time to fuse (s)', yLabel: 'fusing current (A)', logX: true,
        series: [{ name: `${num(x.A, 3)} mm²`, pts: fuseSeries(x.A, r.v.Ta), color: '#FF6B00' }],
        markers: [{ x: r.v.tf, y: r.v.If, label: `${eng(r.v.If, 'A')} fuses in ${eng(r.v.tf, 's')}` }],
      },
      { kind: 'table', title: 'Neighbouring sizes', head: ['AWG', 'mm²', 'Ω/km', 'Ampacity A'], rows, highlight: rows.findIndex(q => q[0] === String(n0)) },
    ];
  },
  actions: [
    {
      id: 'add-wire', label: 'Add the wire as a resistor in series and run', primary: true,
      when: (s, ctx) => !!pickWire(ctx) && !!seriesOps(pickWire(ctx)!, [{ type: 'res', id: 'R_WIRE', p: {} }], ctx.wires),
      ops: (s, r, ctx) => seriesOps(pickWire(ctx)!, [{ type: 'res', id: 'R_WIRE', p: { r: r.extra.R } }], ctx.wires) || [],
      open: { view: 'split', live: true, note: 'The wire is in the circuit as R_WIRE, its drop shows in the live view.' },
    },
  ],
  solveDefault: 'tf',
  advanced: {
    load: () => import('../adv/wire/view'),
    defaults: wDefaults,
    links: [
      ...['L', 'I', 'Ta', 'If', 'awg', 'ns', 'sawg', 'wall'].map(k => ({ simple: k, adv: k })),
      { simple: 'area', adv: 'mm2', toAdv: (x: number) => x * 1e6, toSimple: (x: number) => x * 1e-6 },
    ],
    choiceLinks: [{ simple: 'cond', adv: 'cond' }, { simple: 'size', adv: 'size' }, { simple: 'ins', adv: 'ins' }],
  },
  related: ['trace', 'via', 'db'],
  source: 'AWG diameters and copper resistance: ASTM B258 (100 % IACS, 1.7241e-8 Ω m, 0.393 % per K). Ampacity: a heat balance of the insulated wire in still air (Churchill and Chu natural convection, radiation, the wall as a thermal resistance) at the rating of the insulation, within 8 % of NEC Table 310.17 for a single conductor in free air. Fusing: W. M. Onderdonk (adiabatic, I = A √(log10(1 + (Tm − Ta) / (234 + Ta)) / 33 t), A in circular mil) and Preece (I = K d^1.5, K = 10244 for copper, d in inch). Stranded wire: strand area times count, 2 % longer for the lay.',
};
register(def);
export default def;
