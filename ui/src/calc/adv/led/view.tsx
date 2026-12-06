import { uiText, tr } from '@/locales/language';
// LED driver, Advanced view (0.8.1). Layout of the design mockup (LED driver).
import { useMemo, useState } from 'preact/hooks';
import type { AdvViewProps } from '../../types';
import { AdvShell, Card, Group, F2, F3, Sub, Num, Tiles, Checks, Spec, Warn, Note, Table, Legend, Plot, Btn, Acts, HeadPills, StateWord, Pills, type Tile, type CheckRow, findInLibrary } from '../kit';
import { eng, pct } from '../plot';
import { VerifyTable } from '../pcbui';
import { ledSolve, ledEg, colourPatch, LCOL, RPKO, RPKG, rangeA, degC, sharingL, nearest, ledMcPlaced, LED_MAX_STRING, type LedResult } from './model';
import { ledOps, cornerOps, ledVerify } from './place';
import '../parts.css';

const LCORC = ['#3B82F6', '#FF6B00', '#FFE14D'];
const driverName = (k: string) => ({ res: 'Resistor', sink: 'Current sink', ccr: 'CC regulator' } as Record<string, string>)[k];
const x3 = (v: number) => String(+v.toPrecision(3));

function tiles(r: LedResult): Tile[] {
  const L = r.L, res = L.driver === 'res';
  return [
    res ? { k: 'Resistor', v: eng(r.d.R, 'Ω'), s: `${L.series} ±${L.rtol} % · exact ${eng(r.d.rEx, 'Ω')}`, accent: true } : L.driver === 'sink' ? { k: 'Sense resistor', v: eng(r.d.rs, 'Ω'), s: `E96 · Vref ${eng(L.vref, 'V')}`, accent: true } : { k: 'CC regulator', v: eng(L.iT, 'A'), s: `±${L.ccrTol} %, ${eng(L.ccrVdo, 'V')} headroom`, accent: true },
    { k: 'Current', v: eng(r.typ.I, 'A'), s: `typical, target ${eng(L.iT, 'A')}` },
    { k: 'Range', v: rangeA(r.mn.I, r.mx.I), s: `spread ${pct(r.spread, 0)} of typical`, state: r.spread > 0.5 ? 'bad' : r.spread > 0.3 ? 'warn' : undefined },
    res ? { k: 'R power', v: eng(r.pRavg, 'W'), s: `worst corner${r.D < 1 ? `, ${L.duty} % PWM` : ''}` } : { k: 'Driver loss', v: eng(r.mx.pD * r.D, 'W'), s: 'worst corner, in the transistor' },
    res ? { k: 'R package', v: r.pkgNeed, s: `≥ ${eng(r.needRating, 'W')} at 70 °C rating`, accent: true } : { k: 'Headroom', v: eng(r.mn.vq, 'V'), s: r.mn.drop ? 'drops out' : 'enough to regulate', state: r.mn.drop ? 'bad' : undefined },
    { k: 'LED Tj', v: degC(r.mx.T), s: `hot corner, Ta ${L.taMax} °C` },
    { k: 'Efficiency', v: pct(r.eff, 0), s: 'LED power / supply power' },
    { k: 'Light', v: r.typ.flux > 0 ? `${(r.mn.flux / r.typ.flux * 100).toFixed(0)}–${(r.mx.flux / r.typ.flux * 100).toFixed(0)} %` : '–', s: 'of typical, flux with Tj' },
  ];
}
function CornerTable({ r }: { r: LedResult }) {
  const L = r.L, C = r.C, res = L.driver === 'res';
  const rows: [string, (c: any) => string][] = [
    ['Supply', c => eng(c.vs, 'V')], ['LED Vf bin', c => (c.dev === 0 ? 'typical' : c.dev < 0 ? `min ${eng(L.vfMin, 'V')}` : `max ${eng(L.vfMax, 'V')}`)], ['Ambient', c => degC(c.ta)],
    ...(res ? [['Resistor', (c: any) => eng(c.R, 'Ω', 4)] as [string, (c: any) => string]] : []),
    ['Vf each, at I and Tj', c => eng(c.vf, 'V')], ['LED current', c => eng(c.I, 'A')], ['LED Tj', c => degC(c.T)],
    res ? ['Resistor power', c => eng(c.pR * r.D, 'W')] : ['Driver power', c => eng(c.pD * r.D, 'W')],
    ['Brightness', c => (r.typ.flux > 0 ? pct(c.flux / r.typ.flux, 0) : '–')]];
  const w: Record<string, number[]> = { 'LED current': [0, 2], 'Resistor power': [2], 'Driver power': [2], 'LED Tj': [2] };
  return (
    <>
      <table class="adv-t"><thead><tr><th class="l">{tr("Corner")}</th>{C.map((c: any, i: number) => <th key={i} style={{ color: LCORC[i] }}>{c.name}</th>)}</tr></thead>
        <tbody>{rows.map(([n, f]) => <tr key={n}><td class="l">{n}</td>{C.map((c: any, i: number) => <td key={i} class={(w[n] ?? []).includes(i) && i !== 1 ? 'w' : ''}>{f(c)}</td>)}</tr>)}</tbody></table>
      <Note>{tr("Each corner combines supply, Vf bin, ambient (Vf")} {eng(L.tc, 'V').replace('-', '−')}/°C) and resistor tolerance in the same direction. Orange: values that set the parts.</Note>
    </>
  );
}
function ivPlot(r: LedResult, fill: boolean) {
  const L = r.L, K = r.K, C = r.C, Imax = Math.max(L.ifMax * 1.2, ...C.map((c: any) => c.I)) * 1.05;
  const ser = C.map((c: any, i: number) => { const pts: [number, number][] = []; for (let k = 1; k <= 60; k++) { const I = Imax * k / 60, T = K.tjAt(I, c.dev, c.ta); pts.push([L.n * K.vfL(I, c.dev, T), I]); } return { pts, c: LCORC[i], w: i === 1 ? 2.2 : 1.6, dash: undefined as string | undefined }; });
  const xs = ser.flatMap((s: any) => s.pts.map((p: any) => p[0])), x0 = Math.min(...xs) * 0.97, x1 = Math.max(...xs, ...C.map((c: any) => c.vs)) * 1.0;
  if (L.driver === 'res') C.forEach((c: any, i: number) => ser.push({ pts: [[x0, (c.vs - x0) / c.R], [x1, (c.vs - x1) / c.R]], c: LCORC[i], dash: '5 4', w: 1.2 }));
  else C.forEach((c: any, i: number) => ser.push({ pts: [[x0, c.I], [Math.min(x1, c.vs - c.I * r.d.rs - (L.driver === 'sink' ? L.vsat : L.ccrVdo)), c.I]], c: LCORC[i], dash: '5 4', w: 1.2 }));
  return <><Legend items={[[LCORC[0], 'lowest I: Vf max, cold'], [LCORC[1], 'typical'], [LCORC[2], 'highest I: Vf min, hot'], ['#888', L.driver === 'res' ? 'resistor lines' : 'driver current', true]]} />
    <Plot fill={fill} o={{ series: ser, xr: [x0, x1], yr: [0, Imax], xl: `string voltage, ${L.n} LEDs (V)`, yl: 'I (A)', fx: x3, fy: v => eng(v, 'A', 2), pts: C.map((c: any, i: number) => ({ x: L.n * c.vf, y: c.I, c: LCORC[i], t: eng(c.I, 'A', 2), left: i < 2 })), hl: [{ y: L.ifMax, c: '#EF4444', t: `abs. max ${eng(L.ifMax, 'A')}` }] }} /></>;
}
function vsPlot(r: LedResult, fill: boolean) {
  const L = r.L, K = r.K, v0 = Math.max(0, L.n * L.vfMin * 0.9), v1 = L.vsMax * 1.15, ser: any[] = [];
  r.cor.forEach((c: any, i: number) => { const pts: [number, number][] = []; for (let k = 0; k <= 46; k++) { const vs = v0 + (v1 - v0) * k / 46; pts.push([vs, K.drv(L.driver, vs, c.dev, c.ta, K.tfOf(c.s), r.d).I]); } ser.push({ pts, c: LCORC[i], w: i === 1 ? 2.2 : 1.6 }); });
  const alt = L.driver === 'res' ? 'sink' : 'res', pa: [number, number][] = [];
  for (let k = 0; k <= 46; k++) { const vs = v0 + (v1 - v0) * k / 46; pa.push([vs, K.drv(alt, vs, 0, L.taNom, K.tfOf(0), r.d).I]); }
  ser.push({ pts: pa, c: '#A783E3', dash: '5 4', w: 1.4 });
  return <><Legend items={[[LCORC[0], 'lowest-I corner'], [LCORC[1], 'typical'], [LCORC[2], 'highest-I corner'], ['#A783E3', alt === 'sink' ? 'with a current sink (typ.)' : 'with a resistor (typ.)', true]]} />
    <Plot fill={fill} o={{ series: ser, xl: 'supply (V)', yl: 'LED current', fx: x3, fy: v => eng(v, 'A', 2), y0fix: 0, bands: [{ x0: L.vsMin, x1: L.vsMax, c: '#22C55E' }], hl: [{ y: L.ifMax, c: '#EF4444', t: `abs. max ${eng(L.ifMax, 'A')}` }, { y: L.iT, c: '#888', t: `target ${eng(L.iT, 'A')}` }], vl: [{ x: L.vsMin, c: '#22C55E', t: 'Vs range' }] }} /></>;
}
function mcPlot(r: LedResult, fill: boolean) {
  const s = r.mc.s, a = Math.min(s[0], r.mn.I), b = Math.max(s[s.length - 1], r.mx.I), nb = 28, cnt = new Array(nb).fill(0);
  for (const x of s) cnt[Math.min(nb - 1, Math.floor((x - a) / ((b - a) || 1) * nb))]++;
  const bars = cnt.map((c, i) => ({ x0: a + (b - a) * i / nb, x1: a + (b - a) * (i + 1) / nb, y: c / s.length * 100, c: '#FF6B00', op: 0.75 }));
  return <><Legend items={[['#FF6B00', `${s.length} random builds`], ['#3B82F6', 'worst-case corners', true], ['#22C55E', '99.7 % of builds', true]]} />
    <Plot fill={fill} o={{ series: [], bars, xl: 'LED current', yl: 'share (%)', fx: v => eng(v, 'A', (b - a) / b < 0.1 ? 3 : 2), fy: v => String(+v.toPrecision(2)), y0fix: 0, xr: [a, b],
      vl: [{ x: r.mn.I, c: '#3B82F6', t: `min ${eng(r.mn.I, 'A', 3)}` }, { x: r.mx.I, c: '#3B82F6', t: `max ${eng(r.mx.I, 'A', 3)}` }, { x: r.mc.lo, c: '#22C55E', t: eng(r.mc.lo, 'A', 3), dy: 28 }, { x: r.mc.hi, c: '#22C55E', t: eng(r.mc.hi, 'A', 3), dy: 28 }] }} />
    {!fill && <Note>{uiText("Supply and ambient uniform over their ranges, Vf normal inside the bin (bin = ±3σ), tolerances ±3σ. The corners combine all limits at once.")}</Note>}</>;
}
function Strings({ r, full }: { r: LedResult; full: boolean }) {
  const L = r.L, s = r.str;
  if (s.m < 2) return <Note>{tr("One string. Sharing applies from two strings in parallel.")}</Note>;
  const bars: any[] = [], marks: any[] = [];
  for (let k = 0; k < s.m; k++) {
    bars.push({ x0: k + 0.08, x1: k + 0.46, y: s.each[k], c: '#3B82F6' }, { x0: k + 0.54, x1: k + 0.92, y: s.shared[k], c: '#FF6B00' });
    marks.push({ x: k + 0.27, y: s.eachHot[k], c: '#9EC5FF' }, { x: k + 0.73, y: s.sharedHot[k], c: '#FFD0A8' });
  }
  const ymax = Math.max(...s.each, ...s.shared, ...s.eachHot, ...s.sharedHot, L.ifMax) * 1.1;
  return (
    <>
      <Legend items={[['#3B82F6', 'resistor per string'], ['#FF6B00', 'one shared resistor'], ['#ddd', 'dot: highest-I corner']]} />
      <Plot o={{ series: [], bars, xr: [0, s.m], yr: [0, ymax], xl: `strings by Vf bin, ${L.vfMin} to ${L.vfMax} V`, yl: 'string current', fx: v => (Number.isInteger(v) && v < s.m ? `Vf ${eng(L.vfTyp + s.devs[v], 'V')}` : ''), fy: v => eng(v, 'A', 2),
        hl: [{ y: L.ifMax, c: '#EF4444', t: 'abs. max' }], pts: marks.map(m => ({ x: m.x, y: m.y, c: m.c })) }} />
      <Table head={['Sharing', 'Per string', 'Shared']} left={[0]} rows={[['Worst bins (all min vs all max)', pct(s.imbEach, 0), pct(s.imbShared, 0)], [`Random bins, 3σ of ${L.n} LEDs`, pct(s.imbStat, 0), pct(s.imbStatSh, 0)], ['Highest string current, hot', eng(Math.max(...s.eachHot), 'A'), eng(Math.max(...s.sharedHot), 'A')]]} />
      {L.driver !== 'res' && <Note>{tr("With a")} {L.driver === 'sink' ? uiText("current sink") : uiText("regulator")}{" " + uiText("per string, the strings share within its tolerance (±")}{L.driver === 'sink' ? L.vtol + L.stol : L.ccrTol}{" " + uiText("%). A shared driver leaves the sharing to Vf alone, worse than the shared resistor below.")}</Note>}
      <Note>{tr("A shared resistor (")}{eng(s.rsh, 'Ω')}{uiText(") sets only the total. The lowest-Vf string takes more current, heats, its Vf drops and its current rises further. Use one resistor or sink per string.")}</Note>
    </>
  );
}
function deratePlot(r: LedResult, fill: boolean) {
  const L = r.L, [pr] = RPKG[L.pkg], nk = r.pkgNeed in RPKG ? r.pkgNeed : '2512', [pn] = RPKG[nk];
  const curve = (p: number, m = 1): [number, number][] => [[-40, p * m], [70, p * m], [155, 0], [160, 0]];
  const ser: any[] = [{ pts: curve(pr), c: '#888', w: 1.6 }, { pts: curve(pr, L.marg / 100), c: '#888', dash: '4 3', w: 1.2 }];
  if (nk !== L.pkg) ser.push({ pts: curve(pn), c: '#22C55E', w: 1.6 }, { pts: curve(pn, L.marg / 100), c: '#22C55E', dash: '4 3', w: 1.2 });
  return <><Legend items={[['#888', `${L.pkg} rating`], ['#888', `${L.marg} % design limit`, true], ...(nk !== L.pkg ? [['#22C55E', `${nk} (suggested)`] as [string, string]] : [])]} />
    <Plot fill={fill} o={{ series: ser, xl: 'ambient (°C)', yl: 'power (W)', fx: v => v.toFixed(0), fy: v => eng(v, 'W', 2), y0fix: 0, xr: [-40, 160], yr: [0, Math.max(pr, pn, r.pRavg) * 1.15], pts: [{ x: L.taMax, y: r.pRavg, c: r.pRavg <= r.allowed ? '#22C55E' : '#EF4444', t: `${eng(r.pRavg, 'W')} at ${L.taMax} °C` }], vl: [{ x: 70, c: '#555', t: '70 °C knee' }] }} /></>;
}
function drvPlot(r: LedResult, fill: boolean) {
  const L = r.L, K = r.K, th = L.driver === 'sink' ? L.qth : L.ccrTh, pmax = (125 - L.taMax) / th, v0 = L.vsMin * 0.9, v1 = L.vsMax * 1.15;
  const ser = r.cor.map((c: any, i: number) => { const pts: [number, number][] = []; for (let k = 0; k <= 40; k++) { const vs = v0 + (v1 - v0) * k / 40; pts.push([vs, K.drv(L.driver, vs, c.dev, c.ta, K.tfOf(c.s), r.d).pD * r.D]); } return { pts, c: LCORC[i], w: i === 1 ? 2.2 : 1.6 }; });
  return <><Legend items={[[LCORC[0], 'lowest-I corner'], [LCORC[1], 'typical'], [LCORC[2], 'highest-I corner']]} />
    <Plot fill={fill} o={{ series: ser, xl: 'supply (V)', yl: 'driver loss (W)', fx: x3, fy: v => eng(v, 'W', 2), y0fix: 0, yr: [0, Math.max(pmax, ...ser.flatMap((q: any) => q.pts.map((p: any) => p[1]))) * 1.1], bands: [{ x0: L.vsMin, x1: L.vsMax, c: '#22C55E' }], hl: [{ y: pmax, c: '#EF4444', t: `driver Tj 125 °C at ${L.taMax} °C: ${eng(pmax, 'W')}` }] }} /></>;
}
function Dim({ r, fill, wave }: { r: LedResult; fill: boolean; wave: boolean }) {
  const L = r.L, K = r.K, Ipk = r.typ.I, D = r.D, I0 = Math.max(L.ifMax, r.mx.I) * 1.05, p25: [number, number][] = [], pHot: [number, number][] = [], lin: [number, number][] = [];
  const f0 = K.fluxL(L.iT, 25);
  for (let k = 1; k <= 50; k++) { const I = I0 * k / 50; p25.push([I, K.fluxL(I, 25) / f0 * 100]); pHot.push([I, K.fluxL(I, K.tjAt(I, 0, L.taMax)) / f0 * 100]); lin.push([I, I / L.iT * 100]); }
  const f = L.fpwm, risk: [string, string] = f >= 3000 ? ['ok', 'no observable effect'] : f >= 1250 ? ['ok', 'low risk'] : ['warn', '100 % modulation, low risk from 1.25 kHz'];
  const t: Tile[] = [{ k: 'Average current', v: eng(Ipk * D, 'A'), s: `${L.pwm === 'on' ? L.duty : 100} % of ${eng(Ipk, 'A')} peak` }, { k: 'Light, average', v: pct(D * r.typ.flux / K.fluxL(L.iT, K.tjAt(L.iT, 0, L.taNom)), 0), s: 'of target' }, { k: 'PWM frequency', v: eng(f, 'Hz'), s: risk[1], state: risk[0] === 'ok' ? undefined : 'warn' }];
  const T = 1 / f, wp: [number, number][] = [];
  for (let k = 0; k < 3; k++) wp.push([k * T, 0], [k * T, Ipk], [(k + D) * T, Ipk], [(k + D) * T, 0], [(k + 1) * T, 0]);
  return (
    <>
      <Tiles items={t} cols={3} />
      <Legend items={[['#FFE14D', 'flux at 25 °C'], ['#FF6B00', `flux with Ta ${L.taMax} °C`, true], ['#555', 'proportional', true]]} />
      <Plot fill={fill} o={{ series: [{ pts: lin, c: '#555', dash: '3 3', w: 1 }, { pts: p25, c: '#FFE14D' }, { pts: pHot, c: '#FF6B00', dash: '5 4', w: 1.6 }], xl: 'LED current', yl: 'light (% of target)', fx: v => eng(v, 'A', 2), fy: v => v.toFixed(0), y0fix: 0, pts: r.C.map((c: any, i: number) => ({ x: c.I, y: c.flux / f0 * 100, c: LCORC[i] })) }} />
      {wave && <><Legend items={[['#FFE14D', 'LED current'], ['#888', 'average', true]]} /><Plot o={{ series: [{ pts: wp.map(p => [p[0] * 1e3, p[1]] as [number, number]), c: '#FFE14D', w: 1.6 }], xl: 'time (ms)', yl: 'I', fx: x3, fy: v => eng(v, 'A', 2), yr: [0, Ipk * 1.25], hl: [{ y: Ipk * D, c: '#888', t: `average ${eng(Ipk * D, 'A')}` }] }} /></>}
    </>
  );
}
function Parts({ r, copy }: { r: LedResult; copy: () => void }) {
  const L = r.L, res = L.driver === 'res', mx = r.mx;
  const rows: any[] = res ? [
    { k: 'Resistor', v: <><b>{eng(r.d.R, 'Ω')}</b> {L.series} ±{L.rtol} %, ≤ {L.rtc} ppm/°C</> },
    { k: 'Power rating (at 70 °C)', v: <>≥ <b>{eng(r.needRating, 'W')}</b>: <b>{r.pkgNeed}</b> {tr("or larger")}</>, sub: true },
    { k: 'Working voltage', v: <>≥ <b>{eng(mx.vR * 1.5, 'V')}</b></>, sub: true },
    ...(r.str.m > 1 ? [{ k: 'Count', v: <><b>{r.str.m}</b>{uiText(", one per string")}</>, sub: true }] : []),
    { k: 'LED', v: <>{uiText("If max ≥") + " "}<b>{eng(mx.I * 1.1, 'A')}</b>{uiText(", Tj ≥") + " "}{degC(mx.T + 10)}</> },
    { k: 'Vf bin for ≥ 70 % light', v: isFinite(r.devNeed) ? <>{uiText("Vf max ≤") + " "}<b>{eng(L.vfTyp + r.devNeed, 'V')}</b> {tr("at")} {eng(L.ift, 'A')}</> : '–', sub: true },
  ] : [
    { k: 'Sense resistor', v: L.driver === 'sink' ? <><b>{eng(r.d.rs, 'Ω')}</b> E96 ±{L.stol} %, {eng(L.iT * L.iT * r.d.rs, 'W')}</> : 'none' },
    { k: L.driver === 'sink' ? 'Pass transistor' : 'CC regulator', v: <>≥ <b>{eng(L.vsMax, 'V')}</b>, ≥ <b>{eng(mx.pD * r.D * 2, 'W')}</b>{" " + uiText("(2× margin)")}</> },
    { k: 'Headroom', v: <>≤ <b>{eng(r.mn.vq, 'V')}</b> {tr("at the lowest corner")}</>, sub: true },
    { k: 'LED', v: <>{uiText("If max ≥") + " "}<b>{eng(mx.I * 1.1, 'A')}</b></> }];
  const dr = ['res', 'sink', 'ccr'].map(k => { const a = r.all[k], sp = (a[2].I - a[0].I) / a[1].I; return [driverName(k) + (k === L.driver ? ' ●' : ''), rangeA(a[0].I, a[2].I), pct(sp, 0), eng(a[2].pD * r.D, 'W'), k === 'res' ? '–' : a[0].drop ? <span class="bad">{tr("drops out")}</span> : <span class="ok">OK</span>]; });
  return (
    <>
      <Spec rows={rows} />
      <Sub>{tr("Driver options")}</Sub>
      <Table head={['Driver', 'Current', 'Spread', 'Loss', 'Regulates']} left={[0]} hl={['res', 'sink', 'ccr'].indexOf(L.driver)} rows={dr} />
      <Acts><Btn onClick={copy}>{tr("Copy")}</Btn>{L.driver === 'res' && <Btn title={tr("Resistor value, tolerance, package and rating as one line for a bill of materials")} onClick={() => navigator.clipboard?.writeText(`${eng(r.d.R, 'Ω', 3)} ±${L.rtol} % ${L.rtc} ppm/°C thick film ${r.pkgNeed} or larger, ≥ ${eng(r.needRating, 'W')} at 70 °C, ≥ ${eng(mx.vR * 1.5, 'V')}, ${L.series}${r.str.m > 1 ? `, ${r.str.m} pcs` : ''}`)}>{tr("Copy BOM line")}</Btn>}{L.driver === 'res' && <Btn title={tr("Show the library with a resistor of this value to place")} onClick={() => void findInLibrary(eng(r.d.R, 'Ω', 3).replace(/⁠/g, ''))}>{tr("Find resistors")}</Btn>}</Acts>
    </>
  );
}

export default function View({ a, set, full, Head, ctx, place }: AdvViewProps) {
  const key = JSON.stringify({ ...a, tab: 0, corner: 0 });
  const r = useMemo(() => ledSolve(a), [key]);
  const L = r.L, res = L.driver === 'res';
  const [busy, setBusy] = useState(false);
  const tab: string = a.tab ?? 'design';
  const ci = Math.min(2, Math.max(0, a.corner ?? 1));
  const num = (label: string, k: string, unit: string, scale = 1, extra: object = {}) => <Num label={label} value={a[k]} unit={unit} scale={scale} onChange={x => set({ [k]: x })} {...extra} />;
  const rng = (label: string, k: string) => <Num label={label} value={L[k]} unit="V" onChange={x => set({ vsAuto: false, vsMin: L.vsMin, vsMax: L.vsMax, [k]: x })} />;
  const cnt = (label: string, k: string, max: number) => <Num label={label} value={a[k]} unit="" max={max} title={uiText("1 to {1}", max)} onChange={x => set({ [k]: Math.max(1, Math.round(x)) })} />;
  const pills = (k: string, opts: [string, string][], small = true) => <Pills small={small} value={a[k]} options={opts} onChange={v => set({ [k]: v })} />;

  const gSup = <Group key="sup" title={tr("Supply and target")}>
    <Sub>{tr("Supply")}</Sub><F3>{rng('Min', 'vsMin')}{num('Nominal', 'vsNom', 'V')}{rng('Max', 'vsMax')}</F3>
    <Sub>{uiText("Ambient")}</Sub><F3>{num('Min', 'taMin', '°C')}{num('Nominal', 'taNom', '°C')}{num('Max', 'taMax', '°C')}</F3>
    <F2>{num('Target current', 'iT', 'mA', 1e-3)}{res ? <Num label={tr("Resistor")} value={r.d.R} unit="Ω" solved /> : L.driver === 'sink' ? <Num label={tr("Sense resistor")} value={r.d.rs} unit="Ω" solved /> : null}</F2>
    {res && <><Sub>{tr("Resistor sizing")}</Sub>{pills('sizeFor', [['typ', 'Typ = target'], ['max', 'Max ≤ target']])}</>}
  </Group>;
  const gLed = <Group key="led" title="LED (datasheet)">
    <Pills small value={a.color} options={Object.keys(LCOL).map(k => [k, k.length <= 2 ? k.toUpperCase() : k[0].toUpperCase() + k.slice(1)] as [string, string])} onChange={v => set(colourPatch(v))} />
    <F3>{num('Vf min', 'vfMin', 'V')}{num('Vf typ', 'vfTyp', 'V')}{num('Vf max', 'vfMax', 'V')}</F3>
    <F2>{num('At test current', 'ift', 'mA', 1e-3)}{num('Vf tempco', 'tc', 'mV/°C', 1e-3)}{num('If abs. max', 'ifMax', 'mA', 1e-3)}{num('Tj max', 'tjMax', '°C')}{num('Rth j-a (board)', 'rth', '°C/W')}</F2>
  </Group>;
  const gArr = <Group key="arr" title={tr("Strings")} badge={`${r.str.m} × ${L.n}`} badgeState={r.str.m > 1 && sharingL(r) > 0.1 ? 'warn' : 'ok'}>
    <F2>{cnt('LEDs per string', 'n', LED_MAX_STRING)}{cnt('Strings in parallel', 'm', 8)}</F2>
    <Sub>Ballast</Sub>{pills('ballast', [['each', res ? 'Resistor per string' : 'Driver per string'], ['shared', res ? 'Shared resistor' : 'Shared driver']])}
  </Group>;
  const gRes = <Group key="res" title={tr("Resistor")} badge={r.pRavg > r.allowed ? 'too small' : 'OK'} badgeState={r.pRavg > r.allowed ? 'bad' : 'ok'}>
    <Sub>{uiText("Series")}</Sub>{pills('series', [['E12', 'E12'], ['E24', 'E24'], ['E96', 'E96']])}
    <F3>{num('Tolerance', 'rtol', '±%')}{num('Tempco', 'rtc', 'ppm')}{num('Use at most', 'marg', '%')}</F3>
    <Sub>{tr("Package (thick film, rating at 70 °C)")}</Sub>{pills('pkg', RPKO.map(k => [k, k] as [string, string]))}
  </Group>;
  const gDrv = <Group key="drv" title={L.driver === 'sink' ? uiText("Current sink") : L.driver === 'ccr' ? uiText("CC regulator") : uiText("Current sink (to compare)")}>
    {L.driver === 'ccr' ? <F3>{num('Accuracy', 'ccrTol', '±%')}{num('Headroom', 'ccrVdo', 'V')}{num('θJA', 'ccrTh', '°C/W')}</F3>
      : <><F2>{num('Reference', 'vref', 'V')}{num('Reference tol.', 'vtol', '±%')}{num('Sense R tol.', 'stol', '±%')}{num('Min Vds', 'vsat', 'V')}{num('FET θJA', 'qth', '°C/W')}</F2><Note>{tr("I = Vref / Rs. The op-amp holds the MOSFET source at Vref.")}</Note></>}
  </Group>;
  const gDim = <Group key="dim" title={tr("PWM and light")}>{pills('pwm', [['off', 'DC'], ['on', 'PWM']])}<F2>{num('Duty', 'duty', '%')}{num('Frequency', 'fpwm', 'Hz')}{num('Flux at test I', 'flux', 'lm')}{num('Flux exponent', 'gamma', '')}{num('Flux tempco', 'ftc', '%/°C')}</F2></Group>;
  const order: Record<string, any[]> = { design: [gSup, gLed, gRes], corners: [gSup, gLed, gRes], strings: [gArr, gLed, gSup], driver: [gDrv, gRes, gSup], dim: [gDim, gLed], verify: [gSup, gLed, gArr] };
  const inputs = full ? [gSup, gLed, gArr, gRes, gDrv, gDim] : order[tab] ?? [gSup];

  const rows: CheckRow[] = r.checks.map((c: any) => ({ label: c.label, value: c.value, limit: c.limit, st: c.st, margin: c.margin }));
  const warns = r.warns.map((w: any) => w.t);
  const sh = sharingL(r);
  const dots: Record<string, any> = { design: r.lv, corners: r.spread > 0.5 ? 'bad' : r.spread > 0.3 ? 'warn' : 'ok', strings: r.str.m < 2 ? '' : sh > 0.2 ? 'bad' : sh > 0.1 ? 'warn' : 'ok', driver: res ? (r.pRavg > r.allowed ? 'bad' : 'ok') : (r.mn.drop ? 'bad' : 'ok'), dim: L.pwm === 'on' && L.fpwm < 1250 ? 'warn' : 'ok' };
  const tabs = [['design', 'Design'], ['corners', 'Corners and spread'], ['strings', 'Strings'], ['driver', 'Driver and parts'], ['dim', 'PWM and light'], ['verify', 'Verify in simulation']].map(([id, label]) => ({ id, label, status: dots[id] })) as any;
  const copy = () => navigator.clipboard?.writeText(res ? `LED string ${L.n} × ${L.color}, resistor ${eng(r.d.R, 'Ω')} ${L.series} ±${L.rtol} %, ≥ ${eng(r.needRating, 'W')} at 70 °C (${r.pkgNeed}), current ${rangeA(r.mn.I, r.mx.I)} over ${eng(L.vsMin, 'V')} to ${eng(L.vsMax, 'V')}.` : `LED string ${L.n} × ${L.color}, ${driverName(L.driver)} for ${eng(L.iT, 'A')}.`);

  const run = async (label: string, ops: Parameters<AdvViewProps['place']>[1], open: Parameters<AdvViewProps['place']>[2]) => { if (busy) return; setBusy(true); try { await place(label, ops, open); } finally { setBusy(false); } };
  const sel = ctx.selection.find(p => p.type === 'res');
  const mc = useMemo(() => ledMcPlaced(r), [r]);
  const acts = <Acts>
        <Btn pri disabled={busy} onClick={() => run('Place', c => ledOps(r, r.C[ci], c.placeAt), { view: 'split', live: true, note: `Placed the ${driverName(L.driver).toLowerCase()} circuit at the ${r.C[ci].name.toLowerCase()} corner with a probe on the LED current.` })}>{tr("Place and run")}</Btn>
        <Btn disabled={busy} title={tr("Three circuits, one per corner, operating point, each current checked against the calculator")} onClick={() => run('Run corners', c => cornerOps(r, c.placeAt), { view: 'split', analysis: { kind: 'op', args: {} }, measurements: ['_MIN', '_TYP', '_MAX'].map((sfx, i) => ({ name: `LED current, ${r.C[i].name.toLowerCase()}`, kind: 'value', signal: `I(D_LED1${sfx})`, min: +(r.C[i].I * 0.97).toPrecision(4), max: +(r.C[i].I * 1.03).toPrecision(4) })) })}>{tr("Run corners")}</Btn>
        <Btn disabled={busy} onClick={() => run('Sweep supply', c => ledOps(r, r.C[1], c.placeAt), { view: 'split', analysis: { kind: 'dc', args: { source: 'V_LED', start: +(L.vsMin * 0.9).toPrecision(4), stop: +(L.vsMax * 1.15).toPrecision(4), step: +((L.vsMax * 1.15 - L.vsMin * 0.9) / 46).toPrecision(3) } } })}>{tr("Sweep supply")}</Btn>
        <Btn disabled={busy} title={tr("Tolerance analysis, 200 runs: tol on the supply, the driver parts and the LED bin, the ambient at its nominal")} onClick={() => run('Monte Carlo', c => ledOps(r, r.C[1], c.placeAt, { mc: true }), { view: 'split', analysis: { kind: 'tol', args: { mode: 'mc', runs: 200, seed: 1, base: 'op' } }, measurements: [{ name: 'LED current', kind: 'value', signal: 'I(D_LED1)', min: +mc.lo.toPrecision(4), max: +mc.hi.toPrecision(4) }] })}>{uiText("Monte Carlo (200 runs)")}</Btn>
        <Btn disabled={!sel || !res} title={sel ? undefined : uiText("Select a resistor")} onClick={() => run('Apply to R', c => c.selection.filter(p => p.type === 'res').map(p => ({ op: 'set', id: p.id, key: 'r', value: r.d.R }) as any), undefined)}>{tr("Apply to R")}</Btn>
      </Acts>;
  const verify = (
    <>
      <div class="adv-parts-corner"><Sub>{tr("Corner")}</Sub><Pills small value={String(ci)} options={r.C.map((c: any, i: number) => [String(i), c.name] as [string, string])} onChange={v => set({ corner: +v })} /></div>
      <VerifyTable rows={ledVerify(r, ci)} full={full} extra={<Note>{tr("Placed circuit: LED part with vf")} {eng(L.vfTyp, 'V')} {tr("at if_test")} {eng(L.ift, 'A')}{uiText(", vf_tol") + " "}{eng((L.vfMax - L.vfMin) / 2, 'V')} {tr("for the bin, rth_ja")} {L.rth} K/W and tamb per corner. The LED model takes its temperature law from EG and XTI. With the silicon default of 1.11 eV its Vf rises with temperature, so the calculator writes eg = {ledEg(r).toFixed(2)} {tr("eV for the datasheet")} {eng(L.tc, 'V')}/°C. Engine 0.8.1 sets this band gap by itself, an older engine needs the written eg. Simulation column: the engine's temperature law solved for the placed circuit.</Note>} />
      {acts}
    </>
  );
  const cResult = <Card title={tr("Result")} scroll={full} span={full ? undefined : 2}><Tiles items={tiles(r)} />{full && <CornerTable r={r} />}<Warn items={warns} /></Card>;
  const cIV = <Card title={tr("Operating points")} fit>{ivPlot(r, full)}</Card>;
  const cParts = <Card title={tr("Parts")} scroll={full}><Parts r={r} copy={copy} />{full && acts}</Card>;
  const cChk = <Card title={tr("Checks")} scroll={full} span={full ? undefined : 2} right={<StateWord rows={rows} />}><Checks rows={rows} /></Card>;
  const cVs = <Card title={tr("I(LED) vs supply")} fit>{vsPlot(r, full)}</Card>;
  const cMc = <Card title={tr("Monte Carlo spread")} fit>{mcPlot(r, full)}</Card>;
  const cStr = <Card title={tr("Parallel strings")} scroll={full} span={full ? undefined : 2} right={r.str.m > 1 ? `${r.str.m} strings` : ''}><Strings r={r} full={full} /></Card>;
  const cDer = res ? <Card title={tr("Resistor derating")} fit>{deratePlot(r, full)}</Card> : <Card title={uiText("Driver loss vs supply")} fit>{drvPlot(r, full)}</Card>;
  const cDim = <Card title={tr("PWM and light")} scroll={full} span={full ? undefined : 2}><Dim r={r} fill={false} wave={!full} /></Card>;
  const panels = full ? <>{cResult}{cIV}{cParts}{cChk}{cVs}{cMc}{cStr}{cDer}{cDim}</> : (
    tab === 'design' ? <>{cResult}{cIV}{cParts}{cChk}</> :
    tab === 'corners' ? <><Card title={tr("Corners")}><CornerTable r={r} /></Card><Card title={tr("Checks")} right={<StateWord rows={rows} />}><Checks rows={rows} /></Card>{cVs}{cMc}</> :
    tab === 'strings' ? cStr :
    tab === 'driver' ? <>{cParts}{cDer}{cChk}</> :
    tab === 'dim' ? cDim :
    <Card title={tr("Calculator vs simulation")} span={2}>{verify}</Card>
  );
  void nearest;
  return (
    <>
      <Head right={<HeadPills groups={[{ label: 'Driver', value: a.driver, options: [['res', 'Resistor'], ['sink', 'Current sink'], ['ccr', 'CC regulator']], onChange: v => set({ driver: v }) }]} />} />
      <AdvShell full={full} tabs={tabs} tab={tab} setTab={t => set({ tab: t })} inputs={inputs} panels={panels} />
    </>
  );
}
