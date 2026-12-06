import { uiText, tr } from '@/locales/language';
// Trace current and width, Advanced view (0.8.1). Layout of the design mockup (trace).
import { useMemo, useState } from 'preact/hooks';
import type { AdvViewProps } from '../../types';
import { AdvShell, Card, Group, F3, F2, Num, Tiles, Checks, Spec, Warn, Note, Table, Legend, Plot, Btn, Acts, HeadPills, StateWord, Choice, type Tile } from '../kit';
import { eng, pct, clamp } from '../plot';
import { MIL, RHO, MU0, skinDepth, kAdi, bisect, n3, mm, um, degC, mil } from '../pcbphys';
import { Pic, VerifyTable, toCheck, stOf, type VRow } from '../pcbui';
import { trSolve, trChecks, trWarn, trRise, trThk, trMods, racRatio, widthFor2, type TrResult } from './model';
import { trXs } from './pic';
import { traceLineOps, traceVerify, traceSeriesOps, traceSeriesOpen, traceLineOpen } from './place';

const OZ: [string, string][] = [['0.5', '0.5 oz'], ['1', '1 oz'], ['2', '2 oz'], ['3', '3 oz']];

function risePlot(r: TrResult, fill: boolean) {
  const T = r.T, W = r.W, M = r.M;
  const mk = (method: '2152m' | '2152' | '2221') => Array.from({ length: 60 }, (_, i): [number, number] => { const I = 2 * T.I * (i + 1) / 60 / r.n; return [I * r.n, trRise(T, M, method, I, W.w, W.t)]; });
  const nom = Array.from({ length: 60 }, (_, i): [number, number] => { const I = 2 * T.I * (i + 1) / 60 / r.n; return [I * r.n, trRise(T, M, '2152m', I, r.cs[0].w, r.cs[0].t)]; });
  const ymax = Math.max(T.dT * 3, W.rise * 1.6, T.Tmax - T.Ta + 10);
  return <><Legend items={[['#FF6B00', 'IPC-2152 with modifiers, worst'], ['#FF6B00', 'nominal', true], ['#3B82F6', 'IPC-2152 bare board'], ['#888', 'IPC-2221']]} />
    <Plot fill={fill} o={{ series: [{ pts: mk('2152m'), c: '#FF6B00' }, { pts: nom, c: '#FF6B00', dash: '5 4', w: 1.5 }, { pts: mk('2152'), c: '#3B82F6', w: 1.6 }, { pts: mk('2221'), c: '#888', w: 1.6 }], xl: 'DC current (A)', yl: 'rise (°C)', fx: v => n3(v), fy: v => n3(v), yr: [0, ymax], xr: [0, 2 * T.I], hl: [{ y: T.dT, c: '#22C55E', t: `limit +${T.dT} °C` }, { y: T.Tmax - T.Ta, c: '#EF4444', t: `${T.Tmax} °C trace` }], vl: [{ x: T.I, c: '#FFE14D', t: eng(T.I, 'A') }] }} /></>;
}
function widthPlot(r: TrResult, fill: boolean) {
  const T = r.T, cols: Record<string, string> = { '0.5': '#3B82F6', '1': '#FF6B00', '2': '#22C55E', '3': '#A783E3' };
  const ser = ['0.5', '1', '2', '3'].map(oz => {
    const t2 = { ...T, oz }, th = trThk(t2).used, M = trMods(t2);
    const pts = Array.from({ length: 40 }, (_, i): [number, number] => { const I = 3 * T.I * (i + 1) / 40; return [I, (bisect(x => trRise(t2, M, '2152m', I / r.n, x, th) - T.dT, 1e-6, 0.5, 70, true) + T.etch) * 1e3]; });
    return { pts, c: cols[oz], w: String(oz) === String(T.oz) ? 2.4 : 1.4, op: String(oz) === String(T.oz) ? 1 : 0.8 };
  });
  return <><Legend items={OZ.map(([oz, t]) => [cols[oz], `${t}${T.layer === 'ext' ? ' + plating' : ''}`] as [string, string])} />
    <Plot fill={fill} o={{ series: ser, xl: 'current (A)', yl: 'width (mm)', fx: v => n3(v), fy: v => n3(v), y0fix: 0, xr: [0, 3 * T.I], pts: [{ x: T.I, y: T.w * 1e3, c: '#FFE14D', t: `drawn ${mm(T.w)}` }], hl: [{ y: T.wmin * 1e3, c: '#888', t: 'fab minimum' }] }} /></>;
}
function acPlot(r: TrResult, fill: boolean) {
  const T = r.T, W = r.W;
  const pts: [number, number][] = [], dl: [number, number][] = [];
  for (let i = 0; i <= 80; i++) { const f = 100 * Math.pow(1e6, i / 80); pts.push([f, racRatio(W.w, W.t, f, r.plane)]); dl.push([f, racRatio(W.w, W.t, f, !r.plane)]); }
  const fT = RHO / (Math.PI * MU0 * W.t * W.t);
  return <><Legend items={[['#FF6B00', r.plane ? 'over a plane' : 'no plane'], ['#888', r.plane ? 'no plane' : 'over a plane', true]]} />
    <Plot fill={fill} o={{ logx: true, logy: true, series: [{ pts, c: '#FF6B00' }, { pts: dl, c: '#888', dash: '4 3', w: 1.4 }], xl: 'frequency', yl: 'R(f) / Rdc', fx: v => eng(v, 'Hz', 2), fy: v => n3(v, 2), xr: [100, 1e8], vl: [{ x: T.fac, c: '#FFE14D', t: `${eng(T.fac, 'Hz')}: ${W.rac.toFixed(2)}×` }, { x: fT, c: '#888', t: `δ = t at ${eng(fT, 'Hz')}`, dy: 14 }] }} /></>;
}
function pulsePlot(r: TrResult, fill: boolean) {
  const T = r.T, a: [number, number][] = [], m: [number, number][] = [];
  for (let i = 0; i <= 60; i++) { const tp = 1e-5 * Math.pow(1e7, i / 60); a.push([tp, r.pulseI(tp)]); if (tp <= r.tau) m.push([tp, r.n * kAdi(r.W.Tt, 1083) * r.S / Math.sqrt(tp)]); }
  const ok = T.Ta + r.riseP <= T.Tlim, top = m.length ? Math.max(...m.map(q => q[1])) * 1.2 : r.Icont * 20;
  return <><Legend items={[['#FF6B00', `${T.Tlim} °C limit`], ['#EF4444', 'melting (Onderdonk, to τ)'], ['#888', 'continuous rating', true]]} />
    <Plot fill={fill} o={{ logx: true, logy: true, series: [{ pts: a, c: '#FF6B00' }, { pts: m, c: '#EF4444', w: 1.6 }], xl: 'pulse length', yl: 'pulse current', fx: v => eng(v, 's', 1), fy: v => eng(v, 'A', 2), xr: [1e-5, 100], yr: [Math.max(0.5, r.Icont * 0.5), top], hl: [{ y: r.Icont, c: '#888', t: `${eng(r.Icont, 'A')} continuous` }], vl: [{ x: r.tau, c: '#3B82F6', t: `τ ≥ ${eng(r.tau, 's')}`, dy: 14 }], pts: [{ x: T.tp, y: T.Ip, c: ok ? '#22C55E' : '#EF4444', t: `${eng(T.Ip, 'A')}, ${eng(T.tp, 's')}`, left: true }] }} /></>;
}
function dropPlot(r: TrResult, fill: boolean) {
  const T = r.T, a: [number, number][] = [], b: [number, number][] = [];
  for (let i = 0; i <= 40; i++) { const I = 2 * T.I * i / 40; a.push([I, I * r.cs[0].R / T.Vs * 100]); b.push([I, I * r.W.R / T.Vs * 100]); }
  return <><Legend items={[['#FF6B00', 'worst (thin, narrow, hot)'], ['#888', 'nominal', true]]} />
    <Plot fill={fill} o={{ series: [{ pts: b, c: '#FF6B00' }, { pts: a, c: '#888', dash: '5 4', w: 1.5 }], xl: 'current (A)', yl: `drop, % of ${eng(T.Vs, 'V')}`, fx: v => n3(v), fy: v => n3(v), yr: [0, Math.max(T.dropMax * 1.15, b[b.length - 1][1] * 1.1)], xr: [0, 2 * T.I], hl: [{ y: T.dropMax, c: '#EF4444', t: `max ${T.dropMax} %` }], vl: [{ x: T.I, c: '#FFE14D', t: eng(T.I, 'A') }] }} />
    {!fill && <Note>{tr("R at the worst-corner temperature over the whole range. Above")} {eng(T.I, 'A')} {tr("the rise grows, so the drop is slightly higher than drawn.")}</Note>}</>;
}
function Corners({ r }: { r: TrResult }) {
  const T = r.T, wi = r.cs.indexOf(r.W);
  const rows: [string, (c: TrResult['cs'][number]) => string][] = [['Copper', c => um(c.t)], ['Width', c => mm(c.w)], ['Rise', c => `${c.rise.toFixed(1)} °C`], ['Trace temp', c => degC(c.Tt)], ['Resistance', c => eng(c.R, 'Ω')], ['Drop', c => eng(c.drop, 'V')], ['Loss', c => eng(c.P, 'W')]];
  return (
    <>
      <table class="adv-t"><thead><tr><th class="l">{uiText("At") + " "}{eng(T.I, 'A')}</th>{r.cs.map(c => <th key={c.name}>{c.name}</th>)}</tr></thead>
        <tbody>{rows.map(([n, f]) => <tr key={n}><td class="l">{n}</td>{r.cs.map((c, i) => <td key={i} class={i === wi && n !== 'Copper' && n !== 'Width' ? 'w' : ''}>{f(c)}</td>)}</tr>)}</tbody></table>
      <Note>{tr("Thin copper: IPC-6012 minimum after processing for")} {T.oz} oz {T.layer === 'ext' ? uiText("foil plus plating") : uiText("inner foil")}{uiText(". Narrow: drawn width minus etch. Orange: the corner that sets the width.")}</Note>
    </>
  );
}
function Methods({ r }: { r: TrResult }) {
  const T = r.T, W = r.W;
  return (
    <>
      <Table head={['Method', 'Rise at worst', `Width for +${T.dT} °C`]} left={[0]} hl={0} rows={[
        ['IPC-2152 with modifiers', `${r.meth['2152m'].toFixed(1)} °C`, mm(r.need['2152m'])],
        ['IPC-2152, bare test board', `${r.meth['2152'].toFixed(1)} °C`, mm(r.need['2152'])],
        ['IPC-2221 (old charts)', `${r.meth['2221'].toFixed(1)} °C`, mm(r.need['2221'])]]} />
      <Note>{uiText("IPC-2152 bare board: a 0.070 in board in still air, no copper planes. A plane") + " "}{mm(T.pd)} {tr("away takes the area to ×")}{r.M.mp.toFixed(2)}{uiText(". Brooks and Adam simulation, 1 oz, 200 mil, 15 A: rise 95 °C alone, 48 °C with a plane on the far side, 34 °C with a plane 10 mil under it. Worst corner:") + " "}{W.name.toLowerCase()}.</Note>
    </>
  );
}
function DropTable({ r }: { r: TrResult }) {
  const T = r.T;
  return (
    <>
      <Table head={['', 'Nominal', 'Worst']} left={[0]} rows={[
        ['Resistance', eng(r.cs[0].R, 'Ω'), eng(r.W.R, 'Ω')],
        ['DC drop', eng(r.cs[0].drop, 'V'), eng(r.W.drop, 'V')],
        ['Drop, % of supply', pct(r.cs[0].drop / T.Vs, 2), pct(r.W.drop / T.Vs, 2)],
        ['AC resistance factor', `${r.cs[0].rac.toFixed(2)}×`, `${r.W.rac.toFixed(2)}×`],
        ['Loss (DC + AC)', eng(r.cs[0].P, 'W'), eng(r.W.P, 'W')],
        ['Skin depth at ' + eng(T.fac, 'Hz'), um(skinDepth(T.fac)), `copper ${um(r.W.t)}`]]} />
      <Note>The AC part (ripple) heats with R(f). It enters the IPC-2152 rise as the equivalent current √(Idc² + Iac² · R(f)/Rdc).</Note>
    </>
  );
}

export default function View({ a, set, full, Head, ctx, place }: AdvViewProps) {
  const key = JSON.stringify({ ...a, tab: 0 });
  const r = useMemo(() => trSolve(a), [key]);
  const chk = useMemo(() => trChecks(r), [r]);
  const warns = useMemo(() => trWarn(r), [r]);
  const T = r.T, size = a.mode === 'size', ext = a.layer === 'ext';
  const [busy, setBusy] = useState(false);
  const fab = useMemo(() => widthFor2(r), [r]);
  const tab: string = a.tab ?? 'design';
  const num = (label: string, k: string, unit: string, scale = 1, extra: object = {}) => <Num label={label} value={a[k]} unit={unit} scale={scale} onChange={x => set({ [k]: x })} {...extra} />;

  const gOp = <Group key="op" title={tr("Current and limits")}><F3>{num('DC current', 'I', 'A')}{num('In parallel', 'n', '×')}{num('Rise allowed', 'dT', '°C')}{num('Ambient', 'Ta', '°C')}{num('Trace max', 'Tmax', '°C')}{num('Length', 'L', 'mm', 1e-3)}</F3></Group>;
  const gCu = <Group key="cu" title={tr("Copper and width")} badge={`${um(r.th.min)} min`} badgeState="ok">
    <Choice label={tr("Base foil")} value={String(a.oz)} options={OZ} onChange={v => set({ oz: v })} />
    <F2><Num label={tr("Width")} value={size ? T.w : a.w} unit="mm" scale={1e-3} solved={size} onChange={x => set({ w: x })} />{num('Etch loss', 'etch', 'mm', 1e-3)}{num('Fab min', 'wmin', 'mm', 1e-3)}{ext && num('Plating', 'plating', 'µm', 1e-6)}</F2>
    <Choice label={tr("Worst-case copper")} value={a.thk} options={[['min', 'IPC-6012 minimum'], ['nom', 'Nominal']]} onChange={v => set({ thk: v })} />
  </Group>;
  const gBoard = <Group key="board" title={tr("Board (IPC-2152 modifiers)")} badge={r.M.out.length ? 'clamped' : undefined} badgeState="warn">
    <F3>{num('Board', 'tb', 'mm', 1e-3)}{a.plane === 'yes' && num('To plane', 'pd', 'mm', 1e-3)}{num('Laminate k', 'kd', 'W/mK')}</F3>
    <Note>{tr("Area ×")} {r.M.mb.toFixed(2)}{" " + uiText("board · ×") + " "}{r.M.mp.toFixed(2)}{" " + uiText("plane · ×") + " "}{r.M.mk.toFixed(2)} {tr("laminate = ×")} {r.M.m.toFixed(2)}</Note>
  </Group>;
  const gDrop = <Group key="drop" title={tr("Drop and AC")}><F2>{num('Supply', 'Vs', 'V')}{num('Drop max', 'dropMax', '%')}{num('AC (rms)', 'Iac', 'A')}{num('AC frequency', 'fac', 'kHz', 1e3)}</F2></Group>;
  const gPulse = <Group key="pulse" title={tr("Pulses and faults")}><F3>{num('Pulse', 'Ip', 'A')}{num('Length', 'tp', 'ms', 1e-3)}{num('Short-time max', 'Tlim', '°C')}</F3></Group>;
  const order: Record<string, any[]> = { design: [gOp, gCu], heat: [gOp, gBoard, gCu], drop: [gDrop, gOp], pulse: [gPulse, gOp], verify: [gOp, gDrop] };
  const inputs = full ? [gOp, gCu, gBoard, gDrop, gPulse] : order[tab] ?? [gOp];

  const W = r.W;
  const tiles: Tile[] = [
    size ? { k: 'Width to draw', v: mm(T.w), s: `minimum ${mm(r.need['2152m'])}, IPC-2152`, accent: true } : { k: 'Width needed', v: mm(r.need['2152m']), s: `drawn ${mm(T.w)}`, accent: !(r.need['2152m'] > T.w), state: r.need['2152m'] > T.w ? 'bad' : undefined },
    { k: 'IPC-2221 width', v: mm(r.need['2221']), s: 'older chart, outer 2× inner' },
    { k: 'Rise, worst', v: `${W.rise.toFixed(1)} °C`, s: `${W.name.toLowerCase()}, at ${eng(T.I, 'A')}`, state: W.rise > T.dT ? 'bad' : undefined },
    { k: 'Trace temp', v: degC(W.Tt), s: `ambient ${T.Ta} °C` },
    { k: 'Resistance', v: eng(W.R, 'Ω'), s: `at ${degC(W.Tt)}, ${mm(T.L)} long` },
    { k: 'Drop', v: eng(W.drop, 'V'), s: `${pct(W.drop / T.Vs, 2)} of ${eng(T.Vs, 'V')}` },
    { k: 'Loss', v: eng(W.P, 'W'), s: `DC + ${eng(T.Iac, 'A')} AC` },
    { k: 'Rated current', v: eng(r.Icont, 'A'), s: `+${T.dT} °C, as drawn`, accent: true },
  ];
  const drawn = Math.max(T.w, r.need['2152m']);
  const spec = (
    <>
      <Spec rows={[
        { k: 'Trace, ' + (ext ? 'outer layer' : 'inner layer'), v: <><b>{mm(drawn)}</b> {tr("drawn (")}{mil(drawn)})</> },
        { k: 'two layers in parallel', v: <><b>{mm(fab)}</b> {tr("each, stitched with vias")}</>, sub: true },
        { k: 'copper', v: <>{T.oz} {tr("oz foil")}{ext ? ` + ${um(T.plating)} plating` : ''}, ≥ <b>{um(r.th.min)}</b> {tr("finished")}</>, sub: true },
        { k: 'plane', v: T.plane === 'yes' ? <>≤ <b>{mm(T.pd)}</b> {tr("below, solid under the run")}</> : 'none', sub: true },
        { k: 'Fab tolerance', v: `width −0/+${mm(T.etch)}, IPC-6012 class 2 copper` },
        { k: 'Resistance', v: <><b>{eng(r.cs[0].R, 'Ω')}</b> {tr("nominal,")} {eng(W.R, 'Ω')} {tr("worst, hot")}</> },
        { k: 'Fault rating', v: `${eng(r.pulseI(T.tp), 'A')} for ${eng(T.tp, 's')} (to ${T.Tlim} °C)` },
        { k: 'Fusing time', v: <><b>{eng(r.tMelt, 's')}</b> {tr("at")} {eng(T.Ip, 'A')}{" " + uiText("(adiabatic)")}</> },
      ]} />
      <Acts><Btn onClick={() => navigator.clipboard?.writeText(`Trace ${mm(drawn)} (${mil(drawn)}) ${ext ? 'outer' : 'inner'}, ${T.oz} oz${ext ? ` + ${um(T.plating)} plating` : ''}, copper at least ${um(r.th.min)}, plane ${T.plane === 'yes' ? `within ${mm(T.pd)}` : 'none'}, for ${eng(T.I, 'A')} at +${T.dT} °C.`)}>{tr("Copy")}</Btn></Acts>
    </>
  );
  const run = async (label: string, ops: Parameters<AdvViewProps['place']>[1], open: Parameters<AdvViewProps['place']>[2]) => { if (busy) return; setBusy(true); try { await place(label, ops, open); } finally { setBusy(false); } };
  const canSeries = !!traceSeriesOps(r, ctx);
  const vrows: VRow[] = traceVerify(r);
  const verify = (
    <>
      <VerifyTable rows={vrows} full={full} />
      <Acts>
        <Btn pri disabled={!canSeries || busy} title={canSeries ? undefined : uiText("Select a straight wire at least 8 grid units long")} onClick={() => run('Insert in wire', c => traceSeriesOps(r, c) ?? [], { ...traceSeriesOpen(r), live: true })}>{uiText("Insert in wire and run")}</Btn>
        <Btn disabled={busy} onClick={() => run('Place line', c => traceLineOps(r, c.placeAt), traceLineOpen(r))}>{tr("Place line and run AC")}</Btn>
      </Acts>
      <Note>{uiText("Simulation column: the run results worked out the same way. R_TRACE is a resistor with the copper tempco at the trace temperature. The AC line is the tline microstrip variant with the same width, copper and length.")}</Note>
    </>
  );
  const rows = chk.map(toCheck);
  const tabs = [
    { id: 'design', label: 'Design', status: stOf(chk.slice(0, 3)) },
    { id: 'heat', label: 'Heat', status: stOf(chk.slice(0, 2)) },
    { id: 'drop', label: 'Drop and AC', status: stOf(chk.slice(3, 5)) },
    { id: 'pulse', label: 'Pulses', status: stOf(chk.slice(5, 7)) },
    { id: 'verify', label: 'Verify in simulation' },
  ] as any;
  const result = (span?: 2) => <Card title={tr("Result")} span={span} scroll={full}><Tiles items={tiles} /><Warn items={warns} /></Card>;
  const cResult = full ? <Card title={tr("Result")} scroll><Tiles items={tiles} /><Corners r={r} /><Warn items={warns} /></Card> : result(2);
  const cRise = <Card title={tr("Temperature rise vs current")} fit right={<span class={chk[0].st}>+{W.rise.toFixed(0)} °C</span>}>{risePlot(r, full)}</Card>;
  const cSpec = <Card title={tr("Fab spec")} scroll={full}>{spec}</Card>;
  const cChecks = <Card title={tr("Checks")} scroll={full} right={<StateWord rows={chk} />}><Checks rows={rows} /></Card>;
  const cWidth = <Card title={tr("Width vs current")} fit>{widthPlot(r, full)}</Card>;
  const cXs = <Card title={tr("Cross section")}><Pic svg={trXs(r)} /></Card>;
  const cAc = <Card title={tr("Skin effect")} fit>{acPlot(r, full)}</Card>;
  const cPulse = <Card title={tr("Pulses and fusing")} fit right={<span class={chk[5].st}>{degC(T.Ta + r.riseP)} {tr("peak")}</span>}>{pulsePlot(r, full)}</Card>;
  const cVerify = <Card title={tr("Verify in simulation")} scroll={full} span={full ? undefined : 2}>{verify}</Card>;
  const panels = full ? <>{cResult}{cRise}{cSpec}{cChecks}{cWidth}{cXs}{cAc}{cPulse}{cVerify}</> : (
    tab === 'design' ? <>{result(2)}{cSpec}{cXs}<Card title={tr("Corners")} span={2}><Corners r={r} /></Card></> :
    tab === 'heat' ? <>{cRise}<Card title={tr("Checks")} right={<StateWord rows={chk} />}><Checks rows={rows} /></Card>{cWidth}<Card title={tr("Methods, worst corner")}><Methods r={r} /></Card></> :
    tab === 'drop' ? <>{cAc}<Card title={tr("Drop and loss")}><DropTable r={r} /></Card><Card title={tr("Drop vs current")} span={2}>{dropPlot(r, false)}</Card></> :
    tab === 'pulse' ? <><Card title={tr("Pulse current vs length")} span={2}>{pulsePlot(r, false)}</Card><Card title={tr("Pulse checks")} span={2}><Checks rows={rows.slice(5, 7)} /></Card></> :
    <Card title={tr("Calculator vs simulation")} span={2}>{verify}</Card>
  );
  return (
    <>
      <Head right={<HeadPills groups={[
        { label: 'Solve', value: a.mode, options: [['size', 'Width'], ['check', 'Check']], onChange: v => set(v === 'check' ? { mode: v, w: T.w } : { mode: v }) },
        { label: 'Layer', value: a.layer, options: [['ext', 'Outer'], ['int', 'Inner']], onChange: v => set({ layer: v }) },
        { label: 'Plane', value: a.plane, options: [['yes', 'Yes'], ['no', 'No']], onChange: v => set({ plane: v }) }]} />} />
      <AdvShell full={full} tabs={tabs} tab={tab} setTab={t => set({ tab: t })} inputs={inputs} panels={panels} />
    </>
  );
}
