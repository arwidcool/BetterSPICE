import { uiText, tr } from '@/locales/language';
// Via current, heat and signal, Advanced view (0.8.1). Layout of the design mockup (via).
import { useMemo, useState } from 'preact/hooks';
import type { AdvViewProps } from '../../types';
import { AdvShell, Card, Group, F3, Num, Tiles, Checks, Spec, Warn, Note, Table, Legend, Plot, Btn, Acts, HeadPills, StateWord, Choice, type Tile } from '../kit';
import { eng } from '../plot';
import { C0, n3, mm, um, degC } from '../pcbphys';
import { Pic, VerifyTable, toCheck, stOf } from '../pcbui';
import { viSolve, viChecks, viWarn, s21Stub, FILL, VTYPE, LVL, type ViResult } from './model';
import { viPad, viXs } from './pic';
import { viaSeriesOps, stubTestOps, viaVerify, viaSeriesOpen, stubOpen } from './place';
import { seriesParts, copperRes } from '../pcbplace';

function risePlot(r: ViResult, fill: boolean) {
  const V = r.V;
  const ser = ([[1, '#888'], [r.n, '#FF6B00']] as [number, string][]).map(([n, c]) => ({ pts: Array.from({ length: 50 }, (_, i): [number, number] => { const I = 2.2 * V.I * (i + 1) / 50; return [I, r.o.rise(I / n)]; }), c, w: n === r.n ? 2.2 : 1.5 }));
  const tr = Array.from({ length: 50 }, (_, i): [number, number] => { const I = 2.2 * V.I * (i + 1) / 50; return [I, 215.3 * I * I * Math.pow(V.tw / 25.4e-6, -1.15) / (V.tt / 25.4e-6)]; });
  return <><Legend items={[['#888', '1 via'], ['#FF6B00', `${r.n} vias`], ['#3B82F6', `the ${mm(V.tw)} trace`, true]]} />
    <Plot fill={fill} o={{ series: [...ser, { pts: tr, c: '#3B82F6', dash: '5 4', w: 1.5 }], xl: 'current (A)', yl: 'rise (°C)', fx: v => n3(v), fy: v => n3(v), yr: [0, V.dT * 3.5], xr: [0, 2.2 * V.I], hl: [{ y: V.dT, c: '#22C55E', t: `+${V.dT} °C` }], vl: [{ x: V.I, c: '#FFE14D', t: eng(V.I, 'A') }] }} /></>;
}
function pitchPlot(r: ViResult, fill: boolean) {
  const V = r.V, cols: Record<string, string> = { open: '#888', epoxy: '#3B82F6', cond: '#A783E3', cu: '#FF6B00' };
  const pmin = Math.max(r.drill + 0.15e-3, 0.3e-3);
  const ser = Object.keys(FILL).map(f => ({ pts: Array.from({ length: 51 }, (_, i): [number, number] => { const p = pmin + (2.0e-3 - pmin) * i / 50; return [p * 1e3, r.arr(p, f).th]; }), c: cols[f], w: f === V.fill ? 2.4 : 1.4 }));
  const cuR = r.arr(V.pitch, 'open').th / r.arr(V.pitch, 'cu').th;
  return <><Legend items={Object.keys(FILL).map(f => [cols[f], FILL[f].name] as [string, string])} />
    <Plot fill={fill} o={{ logy: true, series: ser, xl: 'via pitch (mm)', yl: 'K/W through the board', fx: v => n3(v), fy: v => n3(v, 2), vl: [{ x: V.pitch * 1e3, c: '#FFE14D', t: `${mm(V.pitch)}: ${n3(r.A0.th, 3)} K/W` }] }} />
    {!fill && <Note>{tr("Each step is one more row of vias. Epoxy and paste fills track the open-via curve because the barrel carries the heat. Copper fill is")} {cuR.toFixed(1)}{uiText("× lower.")}</Note>}</>;
}
function s21Plot(r: ViResult, fill: boolean) {
  const V = r.V, pts: [number, number][] = [], ptsB: [number, number][] = [];
  for (let i = 0; i <= 200; i++) { const f = 0.1e9 * Math.pow(500, i / 200); pts.push([f, s21Stub(r, f, r.stub)]); ptsB.push([f, s21Stub(r, f, V.resid)]); }
  return <><Legend items={[['#FF6B00', `stub ${mm(r.stub)}`], ['#22C55E', `back-drilled to ${mm(V.resid)}`, true]]} />
    <Plot fill={fill} o={{ logx: true, series: [{ pts, c: '#FF6B00' }, { pts: ptsB, c: '#22C55E', dash: '5 4', w: 1.5 }], xl: 'frequency', yl: '|S21| (dB)', fx: v => eng(v, 'Hz', 2), fy: v => v.toFixed(0), yr: [-30, 2], xr: [0.1e9, 50e9], vl: [{ x: r.fNyq, c: '#FFE14D', t: `Nyquist ${eng(r.fNyq, 'Hz')}` }, { x: r.fStub, c: '#EF4444', t: `stub ${eng(r.fStub, 'Hz')}`, dy: 14 }], bands: [{ x0: 0.1e9, x1: r.fNyq, c: '#FFE14D' }] }} /></>;
}

export default function View({ a, set, full, Head, ctx, place }: AdvViewProps) {
  const key = JSON.stringify({ ...a, tab: 0 });
  const r = useMemo(() => viSolve(a), [key]);
  const chk = useMemo(() => viChecks(r), [r]);
  const warns = useMemo(() => viWarn(r), [r]);
  const V = r.V, tab: string = a.tab ?? 'current';
  const [busy, setBusy] = useState(false);
  const num = (label: string, k: string, unit: string, scale = 1) => <Num label={label} value={a[k]} unit={unit} scale={scale} onChange={x => set({ [k]: x })} />;
  const gGeo = <Group key="geo" title="Via"><F3>{num('Hole (finished)', 'd', 'mm', 1e-3)}{num('Plating', 'tp', 'µm', 1e-6)}{num('Length', 'h', 'mm', 1e-3)}{num('Pad', 'pad', 'mm', 1e-3)}{num('Antipad', 'anti', 'mm', 1e-3)}{num('εr', 'er', '')}</F3></Group>;
  const gCur = <Group key="cur" title={tr("Current")} badge={`${r.need} needed`} badgeState={r.n * r.I1 >= V.I ? 'ok' : 'bad'}><F3>{num('Current', 'I', 'A')}{num('Rise allowed', 'dT', '°C')}{num('Ambient', 'Ta', '°C')}{num('Trace width', 'tw', 'mm', 1e-3)}{num('Trace copper', 'tt', 'µm', 1e-6)}</F3></Group>;
  const gTh = <Group key="th" title={tr("Thermal pad")}><F3>{num('Pad length', 'padL', 'mm', 1e-3)}{num('Pad width', 'padW', 'mm', 1e-3)}<Num label={tr("Pitch")} value={a.pitch} unit="mm" scale={1e-3} min={r.dd} title={tr("Centre to centre. Below the plated diameter the vias would merge.")} onChange={x => set({ pitch: x })} />{num('Power', 'P', 'W')}{num('Laminate k', 'kfr4', 'W/mK')}</F3></Group>;
  const gFab = <Group key="fab" title={tr("Fabrication")}><F3>{num('Drill over hole', 'drillAdd', 'mm', 1e-3)}{num('Hole tol. ±', 'htol', 'mm', 1e-3)}{num('Ring min', 'ring', 'mm', 1e-3)}</F3>
    <Choice label={tr("IPC-6012 class")} value={a.cls} options={[['2', 'Class 2'], ['3', 'Class 3']]} onChange={v => set({ cls: v })} />
    <Choice label={tr("IPC-2221 fabrication allowance")} value={a.lvl} options={[['A', 'A 0.4 mm'], ['B', 'B 0.25 mm'], ['C', 'C 0.2 mm']]} onChange={v => set({ lvl: v })} /></Group>;
  const gSig = <Group key="sig" title={tr("Signal")}><F3>{num('Data rate', 'rate', 'Gb/s', 1e9)}{num('Layer depth', 'depth', 'mm', 1e-3)}{num('tan δ', 'tand', '')}</F3>
    <Choice label={tr("Back-drill")} value={a.back} options={[['no', 'No'], ['yes', 'Yes']]} onChange={v => set({ back: v })} />
    <F3>{num('Stub left', 'resid', 'mm', 1e-3)}{num('Line Z0', 'z0', 'Ω')}</F3></Group>;
  const order: Record<string, any[]> = { current: [gCur, gGeo], thermal: [gTh, gGeo], fab: [gFab, gGeo], signal: [gSig, gGeo], verify: [gCur, gGeo] };
  const inputs = full ? [gGeo, gCur, gTh, gFab, gSig] : order[tab] ?? [gCur];

  const tiles: Tile[] = [
    { k: 'Vias needed', v: String(r.need), s: `${eng(r.I1, 'A')} each, +${V.dT} °C`, accent: true },
    { k: 'Resistance', v: eng(r.R, 'Ω'), s: `${r.n} in parallel, ${degC(r.Tv)}` },
    { k: 'Drop', v: eng(V.I * r.R, 'V'), s: `at ${eng(V.I, 'A')}` },
    { k: 'IPC-2221 current', v: eng(r.I2221, 'A'), s: 'per via, older chart' },
    { k: 'Inductance', v: eng(r.L, 'H'), s: `${eng(r.L / r.n, 'H')} for ${r.n}` },
    { k: 'Pad C', v: eng(r.Cp, 'F'), s: 'Johnson and Graham' },
    { k: 'Barrel Z', v: eng(r.Zbar, 'Ω'), s: 'coax in the antipad' },
    { k: 'Stub notch', v: isFinite(r.fStub) ? eng(r.fStub, 'Hz') : 'none', s: isFinite(r.fStub) ? `${mm(r.stub)} stub` : 'no stub', state: r.fStub < 3 * r.fNyq ? 'warn' : undefined },
  ];
  const thermTiles: Tile[] = [{ k: 'Vias in pad', v: String(r.A0.n), s: `${r.A0.nx} × ${r.A0.ny}`, accent: true }, { k: 'Board θ', v: `${n3(r.A0.th, 3)} K/W`, s: `barrel ${n3(r.o.thB, 3)} K/W each`, accent: true }, { k: 'Rise', v: `${r.dTpad.toFixed(1)} °C`, s: `at ${eng(V.P, 'W')}` }];
  const fmt = (n: string) => n.toLowerCase();
  const spec = (
    <>
      <Spec rows={[
        { k: 'Via', v: <><b>{mm(V.d)}</b> {tr("finished hole (drill")} {mm(r.drill)}{uiText("), pad") + " "}<b>{mm(V.type === 'micro' ? V.pad : Math.max(V.pad, r.padMin))}</b></> },
        { k: 'plating', v: <>≥ <b>{um(r.platReq)}</b> {tr("average (IPC-6012 class")} {V.cls})</>, sub: true },
        { k: 'count at ' + eng(V.I, 'A'), v: <><b>{Math.max(r.need, r.trMatch)}</b> ({r.need} {tr("for the current,")} {r.trMatch} {tr("for the trace)")}</>, sub: true },
        { k: 'antipad', v: <>≥ <b>{mm(Math.max(V.anti, V.pad + 0.3e-3))}</b></>, sub: true },
        { k: 'Thermal pad', v: <>{r.A0.n} {tr("vias at")} {mm(V.pitch)}, <b>{fmt(FILL[V.fill].name)}</b></> },
        { k: 'fill', v: V.fill === 'open' ? 'tent or plug (IPC-4761), or copper fill and cap' : FILL[V.fill].name, sub: true },
        { k: 'Back-drill', v: r.fStub < 3 * r.fNyq ? <>{uiText("to ≤") + " "}<b>{mm(V.resid)}</b> {tr("stub")}</> : 'not needed' },
      ]} />
      <Acts><Btn onClick={() => navigator.clipboard?.writeText(`Via ${mm(V.d)} finished, pad ${mm(Math.max(V.pad, r.padMin))}, plating at least ${um(r.platReq)} (IPC-6012 class ${V.cls}), ${Math.max(r.need, r.trMatch)} vias for ${eng(V.I, 'A')}.`)}>{tr("Copy")}</Btn></Acts>
    </>
  );
  const run = async (label: string, ops: Parameters<AdvViewProps['place']>[1], open: Parameters<AdvViewProps['place']>[2]) => { if (busy) return; setBusy(true); try { await place(label, ops, open); } finally { setBusy(false); } };
  const canSeries = !!viaSeriesOps(r, ctx);
  const sel = ctx.selection.filter(e => e.type !== 'wire' && !e.id.startsWith('w:'));
  const verify = (
    <>
      <VerifyTable rows={viaVerify(r)} full={full} />
      <Acts>
        <Btn pri disabled={!canSeries || busy} title={canSeries ? undefined : uiText("Select a straight wire at least 8 grid units long")} onClick={() => run('Insert in wire', c => viaSeriesOps(r, c) ?? [], { ...viaSeriesOpen(r), live: true })}>{uiText("Insert in wire and run")}</Btn>
        <Btn disabled={busy || !(r.stub > 0)} title={r.stub > 0 ? undefined : uiText("This via has no stub")} onClick={() => run('Place stub test', c => stubTestOps(r, c.placeAt), stubOpen(r))}>{tr("Place stub test and run AC")}</Btn>
        <Btn disabled={busy || sel.length === 0} title={sel.length ? undefined : uiText("Select a part")} onClick={() => run('Apply θ to part', () => sel.map(e => ({ op: 'set', id: e.id, key: 'rth_ja', value: +r.A0.th.toPrecision(4) }) as any), { view: 'split', live: true })}>{uiText("Apply θ to part")}</Btn>
      </Acts>
      <Note>{uiText("Simulation column: the run results worked out the same way. Stub test: 50 Ω source and load with an open ideal line at the via.")}</Note>
    </>
  );
  const rows = chk.map(toCheck);
  const pick = (ix: number[]) => ix.map(i => rows[i]);
  const tabs = [
    { id: 'current', label: 'Current', status: stOf(chk.slice(0, 2)) },
    { id: 'thermal', label: 'Thermal pad', status: stOf([chk[7], chk[8], chk[9]]) },
    { id: 'fab', label: 'Fabrication', status: stOf(chk.slice(2, 6)) },
    { id: 'signal', label: 'Stub', status: chk[6].st },
    { id: 'verify', label: 'Verify in simulation' },
  ] as any;
  const cRes = full ? <Card title={tr("Result")} scroll><Tiles items={tiles} /><Warn items={warns} /></Card> : <Card title={tr("Result")} span={2}><Tiles items={tiles} /><Warn items={warns} /></Card>;
  const cRise = <Card title={tr("Temperature rise vs current")} fit>{risePlot(r, full)}</Card>;
  const cSpec = <Card title={tr("Fab spec")} scroll={full}>{spec}</Card>;
  const cChecks = <Card title={tr("Checks")} scroll={full} right={<StateWord rows={chk} />}><Checks rows={rows} /></Card>;
  const cTh = <Card title={tr("Thermal pad")}><Tiles cols={3} items={thermTiles} /><Pic svg={viPad(r)} /></Card>;
  const cPitch = <Card title={uiText("θ vs pitch")} fit>{pitchPlot(r, full)}</Card>;
  const cXs = <Card title={tr("Cross section")}><Pic svg={viXs(r)} /></Card>;
  const cS21 = <Card title={uiText("|S21| with stub")} fit right={<span class={chk[6].st}>{isFinite(r.fStub) ? eng(r.fStub, 'Hz') : 'no stub'}</span>}>{s21Plot(r, full)}</Card>;
  const cVer = <Card title={tr("Verify in simulation")} scroll={full} span={full ? undefined : 2}>{verify}</Card>;
  const land = (
    <>
      <Table head={['Term', 'Value', '']} left={[0, 2]} rows={[
        ['a: largest finished hole', mm(V.d + V.htol), 'hole + tolerance'], ['b: minimum annular ring', mm(V.ring), 'IPC-2221 0.05 mm all levels'], ['c: fabrication allowance', mm(LVL[V.lvl]), `level ${V.lvl}`],
        ['Minimum land a + 2b + c', mm(r.padMin), V.pad >= r.padMin ? 'pad above minimum' : 'pad below minimum'], ['Ring at worst wander', mm(r.ringReal), r.ringReal >= V.ring ? 'OK' : 'breaks out']]} />
      <Note>{uiText("Level A: general. B: moderate. C: high producibility. Heavy copper and boards over eight layers add to the allowance. Confirm with the fab.")}</Note>
    </>
  );
  const sig = (
    <Table head={['Item', 'Value', 'Rule']} left={[0, 2]} rows={[
      ['Via inductance (Johnson)', eng(r.L, 'H'), '5.08 h (ln(4h/d) + 1) nH, h and d in inch'], ['Pad capacitance (Johnson)', eng(r.Cp, 'F'), '1.41 εr h D1 / (D2 − D1) pF'], ['Barrel impedance', eng(r.Zbar, 'Ω'), '60 / √εr · ln(antipad / barrel)'],
      ['Stub length', r.stub > 0 ? mm(r.stub) : 'none', V.back === 'yes' ? 'left after back-drill' : 'length − layer depth'], ['Stub resonance', isFinite(r.fStub) ? eng(r.fStub, 'Hz') : '–', 'c / (4 l √εr)'], ['Nyquist of ' + eng(V.rate, 'b/s'), eng(r.fNyq, 'Hz'), 'stub ≥ 3× Nyquist']]} />
  );
  const panels = full ? <>{cRes}{cRise}{cSpec}{cChecks}{cTh}{cPitch}{cXs}{cS21}{cVer}</> : (
    tab === 'current' ? <>{cRes}{cRise}{cSpec}</> :
    tab === 'thermal' ? <>{cTh}{cPitch}<Card title={tr("Checks")} span={2}><Checks rows={pick([7, 8, 9])} /></Card></> :
    tab === 'fab' ? <>{cXs}<Card title={tr("Fabrication checks")} right={<StateWord rows={chk.slice(2, 6)} />}><Checks rows={rows.slice(2, 6)} /></Card><Card title={tr("Land size (IPC-2221)")} span={2}>{land}</Card></> :
    tab === 'signal' ? <><Card title={uiText("|S21| with stub")} span={2}>{s21Plot(r, false)}</Card><Card title={tr("Signal")} span={2}>{sig}</Card></> :
    <Card title={tr("Calculator vs simulation")} span={2}>{verify}</Card>
  );
  const typeSet = (v: string) => set({ type: v, ...VTYPE[v] });
  return (
    <>
      <Head right={<HeadPills groups={[
        { label: 'Via', value: a.type, options: [['through', 'Through'], ['blind', 'Blind'], ['micro', 'Microvia']], onChange: typeSet },
        { label: 'Fill', value: a.fill, options: [['open', 'Open'], ['epoxy', 'Epoxy'], ['cond', 'Paste'], ['cu', 'Copper']], onChange: v => set({ fill: v }) }]} />} />
      <AdvShell full={full} tabs={tabs} tab={tab} setTab={t => set({ tab: t })} inputs={inputs} panels={panels} />
    </>
  );
}
void C0; void copperRes; void seriesParts;
