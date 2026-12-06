import { uiText, tr } from '@/locales/language';
// Wire gauge, heat and faults, Advanced view (0.8.1). Layout of the design mockup (wire).
import { useMemo, useState } from 'preact/hooks';
import type { AdvViewProps } from '../../types';
import { AdvShell, Card, Group, F3, F2, Num, Tiles, Checks, Spec, Warn, Note, Table, Legend, Plot, Btn, Acts, HeadPills, StateWord, Choice, Icon, type Tile } from '../kit';
import { eng, pct } from '../plot';
import { RHO, skinDepth, n3, mm, um, degC } from '../pcbphys';
import { VerifyTable, toCheck, stOf } from '../pcbui';
import { wSolve, wChecks, wWarn, wGeom, wTemp, wRp, awgD, awgName, awgOfA, skinRatio, INS, type WResult } from './model';
import { wireSeriesOps, faultTestOps, wireVerify, wireSeriesOpen, faultOpen } from './place';

function tempPlot(r: WResult, fill: boolean) {
  const W = r.W, a: [number, number][] = [], b: [number, number][] = [];
  for (let i = 1; i <= 50; i++) { const I = 2 * W.I * i / 50; a.push([I, wTemp(r.g, I, W)]); b.push([I, wTemp(r.g, I / r.fb, W)]); }
  return <><Legend items={[['#FF6B00', `bundle of ${W.nb}`], ['#888', 'single wire', true]]} />
    <Plot fill={fill} o={{ series: [{ pts: b, c: '#FF6B00' }, { pts: a, c: '#888', dash: '5 4', w: 1.5 }], xl: 'current (A)', yl: 'conductor (°C)', fx: v => n3(v), fy: v => n3(v), yr: [W.Ta - 5, Math.max(r.ins.T * 1.4, r.Tc * 1.1)], xr: [0, 2 * W.I], hl: [{ y: r.ins.T, c: '#EF4444', t: `${r.ins.name} rating` }], vl: [{ x: W.I, c: '#FFE14D', t: eng(W.I, 'A') }, { x: r.amp, c: '#22C55E', t: `ampacity ${eng(r.amp, 'A')}`, dy: 14 }], pts: [{ x: W.I, y: r.Tc, c: '#FFE14D' }] }} /></>;
}
function dropPlot(r: WResult, fill: boolean) {
  const W = r.W, n0 = Math.round(r.awgEq), cols = ['#3B82F6', '#FF6B00', '#22C55E'];
  const ser = [n0 + 2, n0, n0 - 2].map((n, i) => { const gg = i === 1 ? r.g : wGeom(W, n), T2 = wTemp(gg, r.Ieq, W); return { pts: Array.from({ length: 41 }, (_, j): [number, number] => { const L = 2 * W.L * j / 40; return [L, W.I * wRp(gg, T2) * L * (W.run === 'rt' ? 2 : 1) / W.Vs * 100]; }), c: cols[i], w: i === 1 ? 2.4 : 1.4 }; });
  return <><Legend items={[n0 + 2, n0, n0 - 2].map((n, i) => [cols[i], i === 1 ? 'entered' : `${awgName(n)} AWG`] as [string, string])} />
    <Plot fill={fill} o={{ series: ser, xl: `cable length, ${W.run === 'rt' ? 'one way' : 'total'} (m)`, yl: 'drop (%)', fx: v => n3(v), fy: v => n3(v), y0fix: 0, xr: [0, 2 * W.L], hl: [{ y: W.dropMax, c: '#EF4444', t: `max ${W.dropMax} %` }], vl: [{ x: W.L, c: '#FFE14D', t: eng(W.L, 'm') }] }} /></>;
}
function acPlot(r: WResult, fill: boolean) {
  const W = r.W, s: [number, number][] = [], so: [number, number][] = [], a0 = Math.sqrt(r.g.A / Math.PI);
  for (let i = 0; i <= 80; i++) { const f = 10 * Math.pow(1e6, i / 80), d = skinDepth(f); s.push([f, skinRatio(r.g.ds / 2 / d)]); so.push([f, skinRatio(a0 / d)]); }
  const ser = r.g.solid ? [{ pts: s, c: '#FF6B00' }] : [{ pts: s, c: '#FF6B00' }, { pts: so, c: '#888', dash: '5 4', w: 1.4 }];
  return <><Legend items={r.g.solid ? [['#FF6B00', 'solid wire (exact, Bessel)']] : [['#FF6B00', `per strand ${n3(r.g.ds * 1e3, 2)} mm`], ['#888', 'solid, same area', true]]} />
    <Plot fill={fill} o={{ logx: true, logy: true, series: ser, xl: 'frequency', yl: 'Rac / Rdc', fx: v => eng(v, 'Hz', 2), fy: v => n3(v, 2), xr: [10, 1e7], yr: [0.95, Math.max(3, ...so.map(q => q[1])) * 1.1], vl: [{ x: W.f, c: '#FFE14D', t: `${eng(W.f, 'Hz')}: ${r.rac.toFixed(2)}×` }] }} /></>;
}
function faultPlot(r: WResult, fill: boolean) {
  const W = r.W, a: [number, number][] = [], b: [number, number][] = [];
  for (let i = 0; i <= 60; i++) { const t = 1e-4 * Math.pow(1e5, i / 60); a.push([r.kIns * r.S / Math.sqrt(t), t]); b.push([r.kMelt * r.S / Math.sqrt(t), t]); }
  const ok = r.tIns >= W.tclear;
  const fp: [number, number][] = [[r.fuse * 1.6, 0.7 * r.fuse * r.fuse / (r.fuse * 1.6) ** 2], ...Array.from({ length: 30 }, (_, i): [number, number] => { const I = r.fuse * 1.6 * Math.pow(500, (i + 1) / 30); return [I, 0.7 * r.fuse * r.fuse / (I * I)]; })];
  return <><Legend items={[['#F59E0B', `insulation ${r.ins.sc} °C`], ['#EF4444', 'copper melts'], ['#22C55E', `${r.fuse} A fast fuse (engine I²t)`, true]]} />
    <Plot fill={fill} o={{ logx: true, logy: true, series: [{ pts: a, c: '#F59E0B' }, { pts: b, c: '#EF4444' }, { pts: fp, c: '#22C55E', dash: '5 4', w: 1.5 }], xl: 'fault current', yl: 'time', fx: v => eng(v, 'A', 2), fy: v => eng(v, 's', 1), yr: [1e-4, 10], xr: [Math.max(1, W.I), Math.max(...b.map(q => q[0])) * 1.1], pts: [{ x: W.If, y: W.tclear, c: ok ? '#22C55E' : '#EF4444', t: `${eng(W.If, 'A')}, clears ${eng(W.tclear, 's')}`, left: true }] }} /></>;
}
function SizeTable({ r }: { r: WResult }) {
  const n0 = Math.min(40, Math.max(-3, Math.round(r.awgEq))), rows: any[][] = [];
  let hl = -1;
  for (let n = Math.min(40, n0 + 3); n >= Math.max(-3, n0 - 3); n--) {
    const s = r.okSize(n), a = Math.PI * awgD(n) ** 2 / 4;
    if (n === n0) hl = rows.length;
    rows.push([awgName(n), n3(a * 1e6, 3), n3(RHO / a * 1e3, 4), <span class={s.okA ? 'ok' : 'bad'}>{eng(s.a, 'A')}</span>, degC(s.T2), <span class={s.okD ? 'ok' : 'bad'}>{pct(s.d, 2)}</span>, <Icon st={s.ok ? 'ok' : 'bad'} />]);
  }
  return <><Table head={['AWG', 'mm²', 'Ω/km 20 °C', 'Ampacity', 'Runs at', 'Drop', '']} rows={rows} hl={hl} />
    <Note>{tr("Solid sizes with the selected insulation, wall, ambient and bundle. Ampacity from the heat balance.")}</Note></>;
}

export default function View({ a, set, full, Head, ctx, place }: AdvViewProps) {
  const key = JSON.stringify({ ...a, tab: 0 });
  const r = useMemo(() => wSolve(a), [key]);
  const chk = useMemo(() => wChecks(r), [r]);
  const warns = useMemo(() => wWarn(r), [r]);
  const W = r.W, g = r.g, tab: string = a.tab ?? 'design';
  const [busy, setBusy] = useState(false);
  const num = (label: string, k: string, unit: string, scale = 1) => <Num label={label} value={a[k]} unit={unit} scale={scale} onChange={x => set({ [k]: x })} />;
  const sizeRow = W.cond === 'str' ? <F3>{num('Strands', 'ns', '×')}{num('Strand AWG', 'sawg', '')}{num('Insulation', 'wall', 'mm', 1e-3)}</F3> : <F3>{W.size === 'awg' ? num('AWG', 'awg', '') : num('Section', 'mm2', 'mm²')}{num('Insulation', 'wall', 'mm', 1e-3)}{num('Emissivity', 'emis', '')}</F3>;
  const gWire = <Group key="wire" title={uiText("Wire")}>{sizeRow}<Choice label={tr("Insulation")} value={W.ins} options={Object.keys(INS).map(k => [k, INS[k].name] as [string, string])} onChange={v => set({ ins: v })} /></Group>;
  const gOp = <Group key="op" title={tr("Load")} badge={degC(r.Tc)} badgeState={r.Tc <= r.ins.T ? 'ok' : 'bad'}><F3>{num('Current', 'I', 'A')}{num('Ambient', 'Ta', '°C')}{num('In bundle', 'nb', '×')}</F3></Group>;
  const gRun = <Group key="run" title={tr("Run")}><F3>{num('Length', 'L', 'm')}{num('Supply', 'Vs', 'V')}{num('Drop max', 'dropMax', '%')}</F3></Group>;
  const gAc = <Group key="ac" title="AC"><F2>{num('Frequency', 'f', 'kHz', 1e3)}</F2></Group>;
  const gFault = <Group key="fault" title={tr("Fault")}><F2>{num('Fault current', 'If', 'A')}{num('Clearing time', 'tclear', 'ms', 1e-3)}</F2></Group>;
  const order: Record<string, any[]> = { design: [gWire, gOp, gRun], heat: [gWire, gOp], drop: [gRun, gWire, gOp], ac: [gAc, gWire], fault: [gFault, gWire, gOp], verify: [gOp, gRun] };
  const inputs = full ? [gWire, gOp, gRun, gAc, gFault] : order[tab] ?? [gWire];

  const tiles: Tile[] = [
    { k: 'Size', v: `${n3(g.A * 1e6, 3)} mm²`, s: `≈ ${awgName(Math.round(r.awgEq))} AWG${g.solid ? '' : `, ${W.ns}/${W.sawg}`}` },
    { k: 'Ampacity', v: eng(r.amp, 'A'), s: `${r.ins.name}, Ta ${W.Ta} °C${r.fb < 1 ? `, ×${r.fb}` : ''}`, accent: true },
    { k: 'Conductor', v: degC(r.Tc), s: `at ${eng(W.I, 'A')}`, state: r.Tc > r.ins.T ? 'bad' : undefined },
    { k: 'Drop', v: eng(r.drop, 'V'), s: `${pct(r.drop / W.Vs, 2)} of ${eng(W.Vs, 'V')}`, state: r.drop / W.Vs > W.dropMax / 100 ? 'bad' : undefined },
    { k: 'Resistance', v: eng(r.R, 'Ω'), s: `${eng(r.Lw, 'm')} at ${degC(r.Tc)}` },
    { k: 'Loss', v: eng(W.I * W.I * r.R, 'W'), s: `${eng(W.I * W.I * r.R / r.Lw, 'W')}/m` },
    { k: 'Minimum size', v: r.best !== null ? `${awgName(r.best)} AWG` : '–', s: r.need ? `metric ${r.need} mm²` : 'none in the table', accent: true },
    { k: 'Fault ' + eng(W.If, 'A'), v: eng(r.tIns, 's'), s: `to ${r.ins.sc} °C, melts at ${eng(r.tMelt, 's')}` },
  ];
  const okSize = r.Tc <= r.ins.T && r.drop / W.Vs <= W.dropMax / 100;
  const spec = (
    <>
      <Spec rows={[
        { k: 'Wire', v: r.best !== null ? <><b>{awgName(r.best)} AWG</b> ({n3(r.bestA, 3)}{" " + uiText("mm²) or larger")}</> : 'larger than 0000 AWG' },
        { k: 'metric', v: r.need ? <><b>{r.need} mm²</b> (IEC 60228)</> : '–', sub: true },
        { k: 'insulation', v: `${r.ins.name} or higher class, ${mm(W.wall)} wall`, sub: true },
        { k: 'entered size', v: <>{n3(g.A * 1e6, 3)}{" " + uiText("mm²:") + " "}{okSize ? <b>OK</b> : <b class="bad">{tr("too small")}</b>}</>, sub: true },
        { k: 'Protection', v: <>≤ <b>{r.fuse} A</b>{" " + uiText("fuse (load ≤ 75 % of rating)")}</> },
        { k: 'clearing at ' + eng(W.If, 'A'), v: <>&lt; <b>{eng(r.tIns, 's')}</b>{" " + uiText("(insulation)")}</>, sub: true },
        { k: 'Litz', v: r.rac > 1.2 ? <>{uiText("strands ≤") + " "}<b>{um(2 * skinDepth(W.f))}</b></> : 'not needed' },
      ]} />
      <Acts><Btn onClick={() => navigator.clipboard?.writeText(`Wire ${r.best !== null ? awgName(r.best) + ' AWG' : 'larger than 0000 AWG'}${r.need ? ` or ${r.need} mm2` : ''}, ${r.ins.name} insulation or better, for ${eng(W.I, 'A')} over ${eng(W.L, 'm')}, fuse ${r.fuse} A.`)}>{tr("Copy")}</Btn></Acts>
    </>
  );
  const run = async (label: string, ops: Parameters<AdvViewProps['place']>[1], open: Parameters<AdvViewProps['place']>[2]) => { if (busy) return; setBusy(true); try { await place(label, ops, open); } finally { setBusy(false); } };
  const canSeries = !!wireSeriesOps(r, ctx);
  const verify = (
    <>
      <VerifyTable rows={wireVerify(r)} full={full} />
      <Acts>
        <Btn pri disabled={!canSeries || busy} title={canSeries ? undefined : uiText("Select a straight wire at least 8 grid units long")} onClick={() => run('Insert in wire', c => wireSeriesOps(r, c) ?? [], { ...wireSeriesOpen(r), live: true })}>{uiText("Insert in wire and run")}</Btn>
        <Btn disabled={busy} onClick={() => run('Place fault test', c => faultTestOps(r, c.placeAt), faultOpen(r))}>{tr("Place fault test")}</Btn>
      </Acts>
      <Note>{tr("Simulation column: the run results worked out the same way.")}</Note>
    </>
  );
  const rows = chk.map(toCheck);
  const tabs = [
    { id: 'design', label: 'Design', status: stOf(chk.slice(0, 3)) },
    { id: 'heat', label: 'Ampacity', status: stOf([chk[0], chk[1], chk[6]]) },
    { id: 'drop', label: 'Voltage drop', status: chk[2].st },
    { id: 'ac', label: 'Skin effect', status: chk[5].st },
    { id: 'fault', label: 'Faults', status: stOf([chk[3], chk[4]]) },
    { id: 'verify', label: 'Verify in simulation' },
  ] as any;
  const cRes = (span?: 2) => <Card title={tr("Result")} span={span} scroll={full}><Tiles items={tiles} /><Warn items={warns} /></Card>;
  const cTemp = <Card title={tr("Conductor temperature vs current")} fit right={<span class={chk[0].st}>{degC(r.Tc)}</span>}>{tempPlot(r, full)}</Card>;
  const cParts = <Card title={tr("Parts")} scroll={full}>{spec}</Card>;
  const cChk = <Card title={tr("Checks")} scroll={full} right={<StateWord rows={chk} />}><Checks rows={rows} /></Card>;
  const cSizes = <Card title={tr("Sizes")} scroll={full}><SizeTable r={r} /></Card>;
  const cDrop = <Card title={tr("Voltage drop vs length")} fit right={<span class={chk[2].st}>{pct(r.drop / W.Vs, 2)}</span>}>{dropPlot(r, full)}</Card>;
  const cAc = <Card title={tr("Skin effect")} fit>{acPlot(r, full)}</Card>;
  const cFault = <Card title={tr("Fault time vs current")} fit right={<span class={chk[3].st}>{eng(r.tIns, 's')}</span>}>{faultPlot(r, full)}</Card>;
  const cVer = <Card title={tr("Verify in simulation")} scroll={full} span={full ? undefined : 2}>{verify}</Card>;
  const panels = full ? <>{cRes()}{cTemp}{cParts}{cChk}{cSizes}{cDrop}{cAc}{cFault}{cVer}</> : (
    tab === 'design' ? <>{cRes(2)}{cParts}<Card title={tr("Checks")} right={<StateWord rows={chk} />}><Checks rows={rows} /></Card></> :
    tab === 'heat' ? <><Card title={tr("Conductor temperature vs current")}>{tempPlot(r, false)}</Card><Card title={tr("Sizes")}><SizeTable r={r} /></Card></> :
    tab === 'drop' ? <><Card title={tr("Voltage drop vs length")}>{dropPlot(r, false)}</Card><Card title={tr("Sizes")}><SizeTable r={r} /></Card></> :
    tab === 'ac' ? <><Card title={tr("Skin effect")} span={2}>{acPlot(r, false)}</Card><Card title={tr("Skin depth")} span={2}><Table head={['Item', 'Value']} left={[0]} rows={[['Skin depth at ' + eng(W.f, 'Hz'), um(skinDepth(W.f))], ['Radius / skin depth', n3(r.x, 3)], ['Rac / Rdc', `${r.rac.toFixed(3)}×`], ['Strand for litz (≤ 2δ)', `≤ ${um(2 * skinDepth(W.f))}, ≈ ${awgName(Math.ceil(awgOfA(Math.PI * skinDepth(W.f) ** 2)))} AWG`]]} /></Card></> :
    tab === 'fault' ? <><Card title={tr("Fault time vs current")} span={2}>{faultPlot(r, false)}</Card><Card title={tr("Fault checks")} span={2}><Checks rows={[rows[3], rows[4]]} /><Note>{uiText("Insulation: I² t = k² S², k =") + " "}{n3(r.kIns, 3)} {tr("from")} {degC(r.Tc)} {tr("to")} {r.ins.sc} °C (IEC 60949). Melting: same equation with 1083 °C (Onderdonk). Preece: a bare wire in free air melts at {eng(r.preece, 'A')} {tr("in steady state.")}</Note></Card></> :
    <Card title={tr("Calculator vs simulation")} span={2}>{verify}</Card>
  );
  return (
    <>
      <Head right={<HeadPills groups={[
        { label: 'Conductor', value: a.cond, options: [['solid', 'Solid'], ['str', 'Stranded']], onChange: v => set({ cond: v }) },
        ...(a.cond !== 'str' ? [{ label: 'Size in', value: a.size, options: [['awg', 'AWG'], ['mm2', 'mm²']] as [string, string][], onChange: (v: string) => set({ size: v }) }] : []),
        { label: 'Return wire', value: a.run, options: [['rt', 'Same length'], ['ow', 'None']], onChange: v => set({ run: v }) }]} />} />
      <AdvShell full={full} tabs={tabs} tab={tab} setTab={t => set({ tab: t })} inputs={inputs} panels={panels} />
    </>
  );
}
