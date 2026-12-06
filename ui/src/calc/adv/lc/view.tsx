import { uiText, tr } from '@/locales/language';
// LC resonance and Q, Advanced view: the real tank (inductor Q and SRF, capacitor DF and ESL, board stray), loaded and
// unloaded Q with the insertion loss, tolerance and temperature against the bandwidth, and the stress at resonance.
// Look and layout of the design mockup
import { useEffect, useMemo } from 'preact/hooks';
import type { AdvViewProps } from '../../types';
import type { Op } from '../../../editor/docops';
import { AdvShell, Card, Group, F3, Sub, Pills, Tiles, Checks, StateWord, Spec, Warn, Note, Table, Legend, Plot, Acts, Btn, HeadPills, type Tile } from '../kit';
import { Budget, VerifyTable, binder, rows } from '../timing/parts';
import { eng, sp, range, clamp, cx, DIEL, stdVolt, neighbours, fin } from '../timing/common';
import { lcSolve, lcModel, lcIdealZ } from './model';
import { placeLC, openLC, tolOpsLC, tolOpenLC } from './place';

const db = (M: any, f: number) => 20 * Math.log10(cx.abs(M.H(f)));
function Resp({ r, full }: { r: any; full: boolean }) {
  const s = r.s;
  const d = useMemo(() => {
    const k = clamp(1 + 6 / Math.max(r.QL, 0.3), 1.03, 20), fs = range(r.f0 / k, r.f0 * k, 220, true);
    const lo = lcModel(s, r.L * (1 + s.ind.tol / 100), r.C * (1 + s.cap.tol / 100)), hi = lcModel(s, r.L * (1 - s.ind.tol / 100), r.C * (1 - s.cap.tol / 100));
    return { fs, a: fs.map(f => [f, db(hi, f)] as [number, number]), b: fs.map(f => [f, db(lo, f)] as [number, number]), m: fs.map(f => [f, db(r.M, f)] as [number, number]) };
  }, [r]);
  const pk = 20 * Math.log10(r.peak);
  return <><Legend items={[['#FF6B00', 'nominal'], ['#3B82F6', `L, C at −${s.ind.tol} / −${s.cap.tol} %`, true], ['#A783E3', 'at +', true]]} />
    <Plot fill={full} o={{ h: full ? 200 : 240, logx: true, series: [{ pts: d.a, c: '#3B82F6', dash: '4 3', w: 1.4 }, { pts: d.b, c: '#A783E3', dash: '4 3', w: 1.4 }, { pts: d.m, c: '#FF6B00' }],
      xr: [d.fs[0], d.fs[d.fs.length - 1]], yr: [pk - 30, pk + 3], xl: 'frequency', yl: 'gain (dB)', fx: v => eng(v, 'Hz', 3), fy: v => v.toFixed(0), bands: [{ x0: r.fl, x1: r.fh, c: '#22C55E' }],
      hl: [{ y: pk - 3.01, c: '#22C55E', t: `−3 dB: ${eng(r.bw, 'Hz')}` }], vl: [{ x: r.f0, c: '#FF6B00', t: `f0 ${eng(r.f0, 'Hz')}` }] }} /></>;
}
function Imp({ r, full }: { r: any; full: boolean }) {
  const s = r.s;
  const d = useMemo(() => { const fs = range(r.f0 / 20, Math.max(r.f0 * 30, s.ind.srf * 1.6), 260, true), iz = lcIdealZ(r), zs = fs.map(f => cx.abs(r.M.Zt(f))); return { fs, iz: fs.map(f => [f, iz(f)] as [number, number]), z: fs.map((f, i) => [f, zs[i]] as [number, number]), ph: fs.map(f => [f, cx.arg(r.M.Zt(f))] as [number, number]), zmin: Math.min(...zs), zmax: Math.max(...zs) }; }, [r]);
  return <><Legend items={[['#FF6B00', '|Z| real parts'], ['#888', 'ideal L and C', true], ['#3B82F6', 'phase', true]]} />
    <Plot fill={full} o={{ h: full ? 190 : 240, logx: true, logy: true, right: true, y2r: [-90, 90], series: [{ pts: d.iz, c: '#888', dash: '4 3', w: 1.3 }, { pts: d.z, c: '#FF6B00' }, { pts: d.ph, c: '#3B82F6', dash: '4 3', w: 1.3, y2: true }],
      xr: [d.fs[0], d.fs[d.fs.length - 1]], yr: [Math.max(1e-3, d.zmin / 2), d.zmax * 3], xl: 'frequency', yl: '|Z| (Ω)', fx: v => eng(v, 'Hz', 2), fy: v => eng(v, '', 2),
      vl: [{ x: r.f0, c: '#FF6B00', t: 'f0' }, { x: s.ind.srf, c: '#EF4444', t: `L self-res. ${eng(s.ind.srf, 'Hz')}`, dy: 14 }] }} /></>;
}
function Drift({ r, full }: { r: any; full: boolean }) {
  const s = r.s, f0 = r.f0, L = r.L, C = r.C, par = r.par, base = 1 / Math.sqrt(L * (C + (par ? r.Cp + s.v.cs : s.v.cs)));
  const at = (T: number, side: number) => (1 / Math.sqrt(L * (1 + s.ind.tc * 1e-6 * (T - 25)) * (C * (1 + (DIEL[s.cap.diel].drift(T) + side * DIEL[s.cap.diel].spread * Math.abs(T - 25))) + (par ? r.Cp + s.v.cs : s.v.cs))) / base - 1) * 1e6;
  const ts = range(-40, 125, 60), mid = ts.map(T => [T, at(T, 0)] as [number, number]), lo = ts.map(T => [T, at(T, -1)] as [number, number]), hi = ts.map(T => [T, at(T, 1)] as [number, number]);
  const bwp = r.bw / 2 / f0 * 1e6, ext = Math.max(...lo.map(p => Math.abs(p[1])), ...hi.map(p => Math.abs(p[1])), 50) * 1.25, inBand = bwp < ext;
  return <><Legend items={[['#FF6B00', `L ${s.ind.tc} ppm/°C, ${DIEL[s.cap.diel].name}`], ['#888', 'C class spread'], ['#22C55E', inBand ? '± half the bandwidth' : `half the bandwidth is ±${bwp.toFixed(0)} ppm, off this scale`]]} />
    <Plot fill={full} o={{ h: full ? 190 : 230, series: [{ pts: mid, c: '#FF6B00' }], fills: [{ lo, hi, c: '#888', op: 0.13 }], xl: 'temperature (°C)', yl: 'f0 shift (ppm)', fx: v => v.toFixed(0), fy: v => v.toFixed(0), yr: [-ext, ext], hbands: inBand ? [{ y0: -bwp, y1: bwp, c: '#22C55E' }] : [], bands: [{ x0: s.ckt.tmin, x1: s.ckt.tmax, c: '#FF6B00', op: 0.06 }] }} /></>;
}

export default function View(p: AdvViewProps) {
  const { a, set, full, ctx, place, Head } = p;
  const r = useMemo(() => lcSolve(a), [JSON.stringify(a)]);
  const F = binder(a, set), sv = a.head.solve, par = a.head.topo === 'parallel';
  const pick = (path: string) => (v: string) => set({ [path]: v });
  const topoCkt = (v: string) => (v === 'parallel' ? { mode: v, rs: 10e3, rl: 10e3, bw: 300e3 } : { mode: v, rs: 50, rl: 50, bw: 1.5e6 });
  // a circuit change made in the Simple view brings the source, load and band of that circuit
  useEffect(() => { if (a.ckt.mode !== a.head.topo) set({ ckt: topoCkt(a.head.topo) }); }, [a.head.topo, a.ckt.mode]);
  const headRight = <HeadPills groups={[
    { label: 'Circuit', value: a.head.topo, options: [['parallel', 'Parallel tank'], ['series', 'Series']], onChange: v => set({ 'head.topo': v, ckt: topoCkt(v) }) },
    { label: 'Solve', value: sv, options: [['f', 'f0 from L, C'], ['c', 'C for f0'], ['l', 'L for f0']], onChange: pick('head.solve') },
  ]} />;
  const g = {
    res: <Group key="res" title={tr("Resonator")}><F3>{F('v.l', 'L', 'µH', 1e-6, sv === 'l' ? { solved: true, show: r.L } : {})}{F('v.c', 'C', 'pF', 1e-12, sv === 'c' ? { solved: true, show: r.C } : {})}{F('v.f', sv === 'f' ? 'f0' : 'f0 target', 'MHz', 1e6, sv === 'f' ? { solved: true, show: r.f0 } : {})}</F3>
      <div class="adv-tm-pad" /><F3>{F('v.cs', 'Board stray', 'pF', 1e-12)}</F3>
      {r.which && <Note>{tr("Exact")} {r.which === 'c' ? 'C' : 'L'} {eng(r.exact, r.which === 'c' ? 'F' : 'H')}{" " + uiText("(strays subtracted), rounded to") + " "}{r.which === 'c' ? 'E24' : 'E12'}.</Note>}</Group>,
    ind: <Group key="ind" title={tr("Inductor (datasheet)")}><F3>{F('ind.tol', 'Tolerance', '±%')}{F('ind.q', 'Q at f0', 'Q')}{F('ind.dcr', 'DCR', 'Ω')}{F('ind.srf', 'SRF', 'MHz', 1e6)}{F('ind.tc', 'Tempco', 'ppm')}{F('ind.irat', 'I rating', 'A')}</F3></Group>,
    cap: <Group key="cap" title={tr("Capacitor")}><F3>{F('cap.tol', 'Tolerance', '±%')}{F('cap.df', 'DF (tan δ)', '%')}{F('cap.esl', 'ESL', 'nH', 1e-9)}{F('cap.vr', 'Rated', 'V')}</F3>
      <Sub>{uiText("Dielectric")}</Sub><Pills small value={a.cap.diel} options={[['c0g', 'C0G'], ['film', 'Film'], ['x7r', 'X7R']]} onChange={v => set({ 'cap.diel': v, 'cap.df': DIEL[v].df * 100 })} /></Group>,
    ckt: <Group key="ckt" title={tr("Source, load and range")}><F3>{par ? <>{F('ckt.rs', 'Source R', 'kΩ', 1e3)}{F('ckt.rl', 'Load R', 'kΩ', 1e3)}</> : <>{F('ckt.rs', 'Source R', 'Ω')}{F('ckt.rl', 'Load R', 'Ω')}</>}{F('ckt.vs', 'Drive', 'V pk')}{F('ckt.bw', 'BW target', 'kHz', 1e3)}{F('ckt.tmin', 'T min', '°C')}{F('ckt.tmax', 'T max', '°C')}</F3></Group>,
  };
  const order: Record<string, (keyof typeof g)[]> = { tank: ['res', 'ckt'], q: ['ckt', 'ind'], parts: ['ind', 'cap'], verify: ['res', 'ckt'] };
  const tab = ['tank', 'q', 'parts', 'verify'].includes(a.tab) ? a.tab : 'tank';
  const inputs = full ? <>{g.res}{g.ind}{g.cap}{g.ckt}</> : <>{order[tab].map(k => g[k])}</>;
  const tiles: Tile[] = [
    { k: 'Resonance', v: eng(r.f0, 'Hz'), s: `ideal 1/2π√LC ${eng(r.f0ideal, 'Hz')}`, accent: true }, { k: 'Bandwidth', v: eng(r.bw, 'Hz'), s: `${eng(r.fl, 'Hz')} to ${eng(r.fh, 'Hz')}` }, { k: 'Loaded Q', v: r.QL.toFixed(1), s: `unloaded ${r.Qu.toFixed(0)}` }, { k: 'Insertion loss', v: `${r.IL.toFixed(2)} dB`, s: '−20 log(1 − Q_L/Q_u)' },
    { k: 'Z0 = √(L/C)', v: eng(Math.sqrt(r.L / r.C), 'Ω'), s: `X at f0 ${eng(r.X0, 'Ω')}` }, { k: r.par ? 'Rp at f0' : 'R at f0', v: eng(r.par ? r.Rp : r.RL + r.RC, 'Ω'), s: 'parts only' }, { k: 'f0 range', v: `±${eng(r.spread, 'Hz')}`, s: 'tolerance and temperature', state: r.spread > r.bw / 4 ? 'warn' : undefined }, { k: 'Peak stress', v: eng(r.vC, 'V'), s: `${eng(r.iL / Math.SQRT2, 'A')} rms in L` },
  ];
  const Q = () => {
    const tot = r.share.reduce((x: number, y: [string, number]) => x + y[1], 0);
    return <><Tiles cols={3} items={[{ k: 'Unloaded Q', v: r.Qu.toFixed(0), s: `parts only, ${r.par ? `Rp ${eng(r.Rp, 'Ω')}` : `R ${eng(r.RL + r.RC, 'Ω')}`}`, accent: true }, { k: 'Loaded Q', v: r.QL.toFixed(1), s: `BW ${eng(r.bw, 'Hz')}`, accent: true }, { k: 'Q needed', v: (r.f0 / a.ckt.bw).toFixed(1), s: `for ${eng(a.ckt.bw, 'Hz')}` }]} />
      <Sub>{tr("Share of 1/Q")}</Sub><Budget scale={1} rows={r.share.map(([n, x]: [string, number]) => [n, x / tot, `${(x / tot * 100).toFixed(0)} %`])} />
      <Note>{r.par ? uiText("Parallel: each loss is a conductance across the tank. Series losses of L and C count as R / X0².") : uiText("Series: the resistances add in the loop.")}</Note></>;
  };
  const Parts = () => {
    const ql1 = r.QL / (1 - 10 ** (-1 / 20)), ser = r.which === 'c' ? 'E24' : 'E12', vals = r.which ? neighbours(r.exact, ser, 2) : [];
    return <><Spec rows={[
      { k: 'Inductor', v: <><b>{eng(r.L, 'H')}</b> ±{a.ind.tol} %</> }, { k: 'Q at f0', sub: true, v: <>≥ <b>{Math.max(ql1, r.QL * 3).toFixed(0)}</b>{" " + uiText("(≤ 1 dB loss)")}</> }, { k: 'SRF', sub: true, v: <>≥ <b>{eng(10 * r.f0, 'Hz')}</b></> }, { k: 'Current rating', sub: true, v: <>≥ <b>{eng(r.iL / Math.SQRT2 * 1.5, 'A')}</b> rms</> },
      { k: 'Capacitor', v: <><b>{eng(r.C, 'F')}</b> <b>C0G</b> ±{Math.min(a.cap.tol, 2)} %</> }, { k: 'Voltage', sub: true, v: <>≥ <b>{stdVolt(r.vC * 2)} V</b>{" " + uiText("(sees") + " "}{eng(r.vC, 'V')} pk)</> },
      ...(r.spread > r.bw / 4 ? [{ k: 'Trimmer', v: <><b>±{eng(r.C * r.spread / r.f0 * 2, 'F')}</b> {tr("range")}</> }] : []),
    ]} />
      {r.which && <div class="adv-tm-pad"><Table head={[r.which === 'c' ? `C (${ser}), exact ${eng(r.exact, 'F')}` : `L (${ser}), exact ${eng(r.exact, 'H')}`, 'f0', 'Error']} left={[0]} hl={vals.indexOf(r.which === 'c' ? r.C : r.L)}
        rows={vals.map(v => { const M = lcModel(a, r.which === 'l' ? v : r.L, r.which === 'c' ? v : r.C); return [eng(v, r.which === 'c' ? 'F' : 'H'), eng(M.f0, 'Hz'), sp(M.f0 / a.v.f - 1, 2)]; })} /></div>}</>;
  };
  const Stress = () => <><Tiles cols={3} items={[{ k: r.par ? 'Tank voltage' : 'Capacitor voltage', v: `${eng(r.vC, 'V')} pk`, s: r.par ? `drive ${eng(a.ckt.vs, 'V')} through Rs` : `Q × ${eng(a.ckt.vs, 'V')}`, accent: true }, { k: 'Inductor current', v: `${eng(r.iL / Math.SQRT2, 'A')} rms`, s: r.par ? 'circulating, Q × line' : 'loop current' }, { k: 'Stored energy', v: eng(0.5 * r.C * r.vC ** 2, 'J'), s: '½ C V²' }]} />
    <Note>{r.par ? uiText("The current circulating between L and C is Q times the source current. Size the inductor for the circulating current.") : uiText("At resonance the voltage across L and C is Q times the drive. A 1 V drive can put tens of volts on the capacitor.")}</Note></>;
  const Forms = () => <Table head={['', 'Value', 'Rule']} left={[0, 2]} rows={[['f0 ideal', eng(r.f0ideal, 'Hz'), '1 / 2π√(LC)'], ['C of L (from SRF)', eng(r.Cp, 'F'), '1 / (L (2π SRF)²)'], ['R_L at f0', eng(r.RL, 'Ω'), 'X0 / Q, ≥ DCR'], ['R_C at f0', eng(r.RC, 'Ω'), 'DF / (ω C)'], ['Q_u', r.Qu.toFixed(0), 'X0 / (R_L + R_C)'], ['Q_L', r.QL.toFixed(1), r.par ? '(Rp ∥ Rs ∥ RL) / X0' : 'X0 / ΣR'], ['IL', `${r.IL.toFixed(2)} dB`, '−20 log(1 − Q_L / Q_u)']]} />;
  const applyOps = (): Op[] => { const l = ctx.selection.find(x => x.type === 'ind'), c = ctx.selection.find(x => x.type === 'cap'), o: Op[] = []; if (l) o.push({ op: 'set', id: l.id, key: 'l', value: r.L }); if (c) o.push({ op: 'set', id: c.id, key: 'c', value: r.C }); return o; };
  const hasSel = ctx.selection.some(x => x.type === 'ind' || x.type === 'cap');
  const g0 = 20 * Math.log10(r.peak);
  const acts = <Acts><Btn pri onClick={() => place('Place circuit and run AC', c => placeLC(r, c), openLC(r))}>{tr("Place circuit and run AC")}</Btn><Btn onClick={() => place('Place circuit and run tolerance analysis', c => tolOpsLC(r, c), tolOpenLC(r))}>{tr("Run tolerance analysis")}</Btn><Btn disabled={!hasSel} onClick={() => place('Apply to selected L and C', () => applyOps())}>{tr("Apply to selected L and C")}</Btn></Acts>;
  const Verify = () => <>
    <VerifyTable rows={[{ name: 'Gain at f0', calc: `${g0.toFixed(2)} dB`, range: `${(g0 - 0.3).toFixed(2)} to ${(g0 + 0.3).toFixed(2)} dB` }, { name: 'Resonance (gain peak)', calc: eng(r.f0, 'Hz'), range: 'AC sweep around f0' }, { name: '−3 dB bandwidth', calc: eng(r.bw, 'Hz'), range: 'read from the AC plot' }, { name: 'f0 spread', calc: `±${eng(r.spread, 'Hz')}`, range: 'yield inside the −3 dB band' }]} />
    {acts}
    <Note>{tr("The placed circuit has the source with")} {eng(a.ckt.rs, 'Ω')}{uiText(", the") + " "}{r.par ? uiText("tank") : uiText("series L C")} {tr("and the")} {eng(a.ckt.rl, 'Ω')}{" " + uiText("load. The inductor carries dcr set to R_ac at f0 and srf (the engine derives cp). The capacitor carries esr from DF and esl.") + " "}{r.par ? uiText("The stray is a separate capacitor.") : uiText("The stray is added to C.")} {tr("The engine inductor has a fixed series R, so the skirts far from f0 differ slightly.")}</Note></>;
  const checks = rows(r.checks);
  const pickSt = (re: RegExp) => { const c = r.checks.filter((x: any) => re.test(x[0])); return c.some((x: any) => x[3] === 'bad') ? 'bad' : c.some((x: any) => x[3] === 'warn') ? 'warn' : 'ok'; };
  const tabs = [{ id: 'tank', label: 'Design', status: r.W.length ? 'warn' : 'ok' }, { id: 'q', label: 'Q and bandwidth', status: pickSt(/Insertion|Bandwidth|spread/) }, { id: 'parts', label: 'Parts and stress', status: pickSt(/SRF|voltage|current|dielectric/) }, { id: 'verify', label: 'Verify in simulation' }] as any;
  const chk = <Card key="chk" title={tr("Checks")} span={!full ? 2 : undefined} right={<StateWord rows={checks} />} scroll><Checks rows={checks} /></Card>;
  const zT = `Impedance of the ${r.par ? 'tank' : 'series circuit'}`;
  const warns = r.W.length ? <Warn items={r.W} /> : full ? <Note>{tr("No warnings.")}</Note> : null;
  let panels: any;
  if (full) panels = <>
    <Card title={tr("Result")} scroll><Tiles items={tiles} /><div class="adv-tm-pad">{warns}</div></Card><Card title={tr("Response, part tolerances")} fit><Resp r={r} full /></Card><Card title={tr("Parts")} scroll><Parts />{acts}</Card>
    {chk}<Card title={zT} fit><Imp r={r} full /></Card><Card title={tr("Q budget")} scroll><Q /></Card>
    <Card title={tr("Stress at resonance")} scroll><Stress /></Card><Card title={tr("f0 vs temperature")} fit><Drift r={r} full /></Card><Card title={tr("Formulas")} scroll><Forms /></Card>
  </>;
  else if (tab === 'tank') panels = <><Card title={tr("Result")} span={2}><Tiles items={tiles} />{warns}</Card><Card title={tr("Response, part tolerances")}><Resp r={r} full={false} /></Card><Card title={tr("Parts")}><Parts /></Card></>;
  else if (tab === 'q') panels = <><Card title={tr("Q budget")}><Q /></Card><Card title={tr("f0 vs temperature")}><Drift r={r} full={false} /></Card>{chk}</>;
  else if (tab === 'parts') panels = <><Card title={zT}><Imp r={r} full={false} /></Card><Card title={tr("Stress at resonance")}><Stress /></Card><Card title={tr("Formulas")} span={2}><Forms /></Card></>;
  else panels = <Card title={tr("Calculator vs simulation")} span={2}><Verify /></Card>;
  return <><Head right={headRight} /><AdvShell full={full} tabs={tabs} tab={tab} setTab={t => set({ tab: t })} inputs={inputs} panels={panels} /></>;
}
