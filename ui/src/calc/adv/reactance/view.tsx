import { uiText, tr } from '@/locales/language';
// Reactance, Advanced view: the real part's impedance against frequency (ESR, ESL and mounting inductance, DC bias,
// the inductor's winding capacitance), the apparent value and Q, and two capacitors in parallel against a target impedance.
// Look and layout of the design mockup
import { useMemo } from 'preact/hooks';
import type { AdvViewProps } from '../../types';
import type { Op } from '../../../editor/docops';
import { AdvShell, Card, Group, F3, Sub, Pills, Tiles, Checks, StateWord, Spec, Warn, Note, Table, Legend, Plot, Acts, Btn, HeadPills, type Tile } from '../kit';
import { VerifyTable, binder, rows } from '../timing/parts';
import { eng, sp, range, cx, TWO_PI, stdVolt, DIEL } from '../timing/common';
import { ESLPKG, PKG_ORDER } from './data';
import { rxSolve, targetBand } from './model';
import { placeReact, openReact } from './place';

function ZPlot({ r, full, wide }: { r: any; full: boolean; wide?: boolean }) {
  const s = r.s, v = r.v;
  const d = useMemo(() => {
    const f0 = Math.min(v.f, r.srf) / 100, f1 = Math.max(v.f, r.srf) * 100, fs = range(f0, f1, 300, true), real = fs.map(f => cx.abs(r.Z(f)));
    return { f0, f1, ideal: fs.map(f => [f, r.isC ? 1 / (TWO_PI * f * r.Ceff) : TWO_PI * f * v.l] as [number, number]), real: fs.map((f, i) => [f, real[i]] as [number, number]), ph: fs.map(f => [f, cx.arg(r.Z(f))] as [number, number]), lo: Math.min(...real), hi: Math.max(...real) };
  }, [r]);
  return <><Legend items={[['#FF6B00', '|Z| real part'], ['#888', r.isC ? '1 / ωC' : 'ωL', true], ['#3B82F6', 'phase', true]]} />
    <Plot fill={full} o={{ h: full ? 200 : 240, logx: true, logy: true, right: true, y2r: [-90, 90], series: [{ pts: d.ideal, c: '#888', dash: '4 3', w: 1.3 }, { pts: d.real, c: '#FF6B00' }, { pts: d.ph, c: '#3B82F6', dash: '4 3', w: 1.3, y2: true }],
      xr: [d.f0, d.f1], yr: [d.lo / 3, d.hi * 3], xl: 'frequency', yl: '|Z| (Ω)', fx: x => eng(x, 'Hz', 2), fy: y => eng(y, '', 2),
      hl: [r.isC ? { y: r.ESR, c: '#22C55E', t: `ESR ${eng(r.ESR, 'Ω')}` } : { y: s.ind.rp, c: '#22C55E', t: `Rp ${eng(s.ind.rp, 'Ω')}` }],
      vl: [{ x: r.srf, c: '#EF4444', t: `SRF ${eng(r.srf, 'Hz')}` }, { x: v.f, c: '#FF6B00', t: `f ${eng(v.f, 'Hz')}`, dy: 14 }], pts: [{ x: v.f, y: r.mag, c: '#FF6B00' }] }} /></>;
}
function AppPlot({ r, full }: { r: any; full: boolean }) {
  const v = r.v, f0 = r.srf / 1e4, f1 = r.srf * 0.98;
  const pts = useMemo(() => range(f0, f1, 200, true).map(f => [f, r.app(f) / r.nominal * 100] as [number, number]), [r]);
  return <><Legend items={[['#FF6B00', `apparent ${r.isC ? 'C' : 'L'}, % of the marked value`], ['#22C55E', 'within ±10 %']]} />
    <Plot fill={full} o={{ h: full ? 190 : 230, logx: true, series: [{ pts, c: '#FF6B00' }], xr: [f0, r.srf], yr: [0, 300], xl: 'frequency', yl: '% of marked', fx: x => eng(x, 'Hz', 2), fy: y => y.toFixed(0),
      hbands: [{ y0: 90, y1: 110, c: '#22C55E' }], vl: [{ x: r.f10, c: '#22C55E', t: `±10 % up to ${eng(r.f10, 'Hz')}` }, { x: r.srf, c: '#EF4444', t: 'SRF', dy: 14 }, ...(v.f < r.srf ? [{ x: v.f, c: '#FF6B00', t: 'f', dy: 28 }] : [])] }} /></>;
}
function QPlot({ r, full }: { r: any; full: boolean }) {
  const f0 = r.srf / 1e4, f1 = r.srf * 10;
  const pts = useMemo(() => range(f0, f1, 200, true).map(f => { const z = r.Z(f); return [f, Math.max(Math.abs(z[1]) / Math.max(z[0], 1e-12), 0.02)] as [number, number]; }), [r]);
  return <><Legend items={[['#FF6B00', 'Q = |X| / R']]} />
    <Plot fill={full} o={{ h: full ? 190 : 230, logx: true, logy: true, series: [{ pts, c: '#FF6B00' }], xr: [f0, f1], yr: [0.1, Math.max(...pts.map(p => p[1])) * 2], xl: 'frequency', yl: 'Q', fx: x => eng(x, 'Hz', 2), fy: y => eng(y, '', 2), vl: [{ x: r.srf, c: '#EF4444', t: 'SRF' }, { x: r.v.f, c: '#888', t: 'f', dy: 14 }] }} /></>;
}
function PairPlot({ r, full, wide }: { r: any; full: boolean; wide?: boolean }) {
  const s = r.s;
  const d = useMemo(() => {
    if (!r.isC) return null;
    const f0 = Math.min(r.srf, r.srf2) / 300, f1 = Math.max(r.srf, r.srf2) * 30, fs = range(f0, f1, 300, true);
    const a = fs.map(f => [f, cx.abs(r.Z(f))] as [number, number]), b = fs.map(f => [f, cx.abs(r.Z2(f))] as [number, number]), t = fs.map(f => [f, cx.abs(r.Zt(f))] as [number, number]);
    const ys = (r.two ? t : a).map(p => p[1]), top = Math.max(...ys) * 2, cut = (q: [number, number][]) => q.map(p => [p[0], p[1] > top ? NaN : p[1]] as [number, number]);
    return { f0, f1, a: cut(a), b: cut(b), t: cut(t), ys, top };
  }, [r]);
  if (!d) return <Note>{tr("Parallel parts and the target impedance apply to capacitors. Select Capacitor.")}</Note>;
  return <><Legend items={[['#3B82F6', `${r.n > 1 ? r.n + ' × ' : ''}${eng(r.v.c, 'F')}`, true], ...(r.two ? [['#A783E3', eng(s.two.c, 'F'), true] as [string, string, boolean], ['#FF6B00', 'together'] as [string, string]] : []), ['#22C55E', `target ${eng(s.two.zt, 'Ω')}`]]} />
    <Plot fill={full} o={{ w: wide ? 1000 : 520, h: full ? 190 : wide ? 300 : 230, logx: true, logy: true, series: [{ pts: d.a, c: '#3B82F6', dash: '4 3', w: 1.3 }, ...(r.two ? [{ pts: d.b, c: '#A783E3', dash: '4 3', w: 1.3 }, { pts: d.t, c: '#FF6B00' }] : [])], xr: [d.f0, d.f1], yr: [Math.min(...d.ys, s.two.zt) / 3, d.top],
      xl: 'frequency', yl: '|Z| (Ω)', fx: x => eng(x, 'Hz', 2), fy: y => eng(y, '', 2), hl: [{ y: s.two.zt, c: '#22C55E', t: `target ${eng(s.two.zt, 'Ω')}` }], pts: r.ar ? [{ x: r.ar.f, y: r.ar.z, c: '#EF4444', t: `${eng(r.ar.z, 'Ω')} at ${eng(r.ar.f, 'Hz')}` }] : [] }} /></>;
}
function Decades({ r }: { r: any }) {
  const v = r.v, fs: number[] = []; for (let e = Math.floor(Math.log10(r.srf)) - 3; e <= Math.floor(Math.log10(r.srf)) + 1; e++) fs.push(10 ** e);
  return <><Table head={['f', r.isC ? 'Ideal 1/ωC' : 'Ideal ωL', 'Real |Z|', 'Phase', 'Acts as']} left={[4]}
    rows={fs.map(f => { const z = r.Z(f), x = r.isC ? 1 / (TWO_PI * f * r.Ceff) : TWO_PI * f * v.l, p = cx.arg(z); return [eng(f, 'Hz'), eng(x, 'Ω'), eng(cx.abs(z), 'Ω'), `${p.toFixed(0)}°`, Math.abs(p) < 45 ? 'resistor' : p < 0 ? 'capacitor' : 'inductor']; })} />
    <Note>{uiText("Acts as is set by the phase. Within ±45° the resistance dominates.")}</Note></>;
}
function Ref({ r }: { r: any }) {
  if (!r.isC) return <><Table head={['Inductor model', 'Value']} left={[0]} rows={[['L', eng(r.v.l, 'H')], ['DCR', eng(r.s.ind.dcr, 'Ω')], ['Winding capacitance Cp', `${eng(r.Cp, 'F')} (from SRF)`], ['Rp (peak at SRF)', eng(r.s.ind.rp, 'Ω')], ['Q at f', r.Q.toFixed(1)]]} />
    <Note>{uiText("Datasheets give the SRF and a Q or |Z| curve. Rp sets the peak at the SRF to match the |Z| curve.")}</Note></>;
  return <><Table head={['Case', 'ESL typ', 'SRF of 100 nF']} left={[0]} hl={PKG_ORDER.indexOf(r.s.cap.pkg)}
    rows={PKG_ORDER.map(k => [k === 'Radial' ? 'Radial / through-hole' : k, eng(ESLPKG[k], 'H'), eng(1 / (TWO_PI * Math.sqrt((ESLPKG[k] + r.s.cap.mnt) * 100e-9)), 'Hz')])} />
    <Note>{tr("Typical part ESL from vendor impedance data. Mounting (pads, vias, trace) adds")} {eng(r.s.cap.mnt, 'H')} {tr("here and is often larger than the part ESL. Reverse-geometry (0306) and 3-terminal parts go lower.")}</Note></>;
}

export default function View(p: AdvViewProps) {
  const { a, set, full, ctx, place, Head } = p;
  const r = useMemo(() => rxSolve(a), [JSON.stringify(a)]);
  const F = binder(a, set), isC = r.isC, fd = a.head.find;
  const pick = (path: string) => (v: string) => set({ [path]: v });
  const headRight = <HeadPills groups={[
    { label: 'Part', value: a.head.part, options: [['C', 'Capacitor'], ['L', 'Inductor']], onChange: v => set({ 'head.part': v, ...(v === 'L' ? { 'v.f': 1e6 } : {}) }) },
    { label: 'Find', value: fd, options: [['x', 'Reactance at f'], ['v', `${isC ? 'C' : 'L'} for a reactance`], ['f', 'f for a reactance']], onChange: pick('head.find') },
  ]} />;
  const g: Record<string, any> = {
    part: <Group key="part" title={tr("Part and frequency")}><F3>{F('v.f', 'Frequency', 'MHz', 1e6, fd === 'f' ? { solved: true, show: r.v.f } : {})}{isC ? F('v.c', 'C', 'nF', 1e-9, fd === 'v' ? { solved: true, show: r.v.c } : {}) : F('v.l', 'L', 'µH', 1e-6, fd === 'v' ? { solved: true, show: r.v.l } : {})}{F('v.x', 'Reactance', 'Ω', 1, fd === 'x' ? { solved: true, show: Math.abs(r.Xi) } : {})}</F3></Group>,
    real: isC ? <Group key="real" title={tr("Real capacitor")}><Sub>{uiText("Case (sets the ESL)")}</Sub><Pills small value={a.cap.pkg} options={PKG_ORDER.map(k => [k, k] as [string, string])} onChange={v => set({ 'cap.pkg': v, 'cap.esl': ESLPKG[v] })} />
      <div class="adv-tm-pad" /><F3>{F('cap.esr', 'ESR', 'mΩ', 1e-3)}{F('cap.esl', 'ESL', 'nH', 1e-9)}{F('cap.mnt', 'Mounting L', 'nH', 1e-9)}{F('cap.n', 'In parallel', '×')}{F('cap.vr', 'Rated', 'V')}{F('cap.vdc', 'DC bias', 'V')}</F3>
      <Sub>{uiText("Dielectric")}</Sub><Pills small value={a.cap.diel} options={[['c0g', 'C0G'], ['x7r', 'X7R']]} onChange={pick('cap.diel')} /></Group>
      : <Group key="real" title={tr("Real inductor")}><F3>{F('ind.dcr', 'DCR', 'Ω')}{F('ind.srf', 'SRF', 'MHz', 1e6)}{F('ind.rp', 'Rp at SRF', 'kΩ', 1e3)}</F3></Group>,
    two: isC ? <Group key="two" title={tr("Second capacitor and target")}><Pills small value={a.two.on} options={[['none', 'None'], ['c2', 'Add a second value']]} onChange={pick('two.on')} /><div class="adv-tm-pad" /><F3>{F('two.c', 'C2', 'nF', 1e-9)}{F('two.esr', 'ESR', 'mΩ', 1e-3)}{F('two.esl', 'ESL', 'nH', 1e-9)}{F('two.zt', 'Target |Z|', 'Ω')}</F3></Group> : null,
  };
  const order: Record<string, string[]> = { z: ['part', 'real'], real: ['real', 'part'], pdn: ['two', 'real'], verify: ['part', 'real'] };
  const tab = ['z', 'real', 'pdn', 'verify'].includes(a.tab) ? a.tab : 'z';
  const inputs = full ? <>{g.part}{g.real}{g.two}</> : <>{order[tab].map(k => g[k])}</>;
  const u = isC ? 'F' : 'H';
  const tiles: Tile[] = [
    { k: isC ? 'Ideal XC' : 'Ideal XL', v: eng(Math.abs(r.Xi), 'Ω'), s: `at ${eng(r.v.f, 'Hz')}`, accent: true }, { k: 'Real |Z|', v: eng(r.mag, 'Ω'), s: `phase ${r.ph.toFixed(0)}°`, accent: true }, { k: 'Self-resonance', v: eng(r.srf, 'Hz'), s: isC ? `ESL ${eng(r.ESL, 'H')} incl. mounting` : `Cp ${eng(r.Cp, 'F')}` }, { k: `Apparent ${isC ? 'C' : 'L'}`, v: isFinite(r.appF) ? eng(r.appF, u) : 'turned', s: isFinite(r.appF) ? `${sp(r.appF / r.nominal - 1, 0)} of marked` : 'past the SRF' },
    { k: isC ? 'C' : 'L', v: eng(isC ? r.v.c : r.v.l, u), s: fd === 'v' ? 'solved for the reactance' : isC && r.bias < 1 ? `${eng(r.Ceff, 'F')} after DC bias` : 'marked value', accent: fd === 'v' }, { k: 'Frequency', v: eng(r.v.f, 'Hz'), s: fd === 'f' ? 'solved for the reactance' : 'entered', accent: fd === 'f' }, { k: 'Usable to', v: eng(r.f10, 'Hz'), s: 'value within ±10 %' }, { k: 'Q at f', v: r.Q.toFixed(1), s: isC ? `ESR ${eng(r.ESR, 'Ω')}` : `DCR ${eng(a.ind.dcr, 'Ω')}` },
  ];
  const Spec2 = () => {
    const tb = isC ? targetBand(r) : null, zt = a.two.zt;
    const tgt = !tb ? null : tb.kind === 'never' ? <span class="bad">{tr("never: ESR")} {eng(r.ESR, 'Ω')}{" " + uiText("≥ target")}</span> : tb.kind === 'band' ? <>|Z| ≤ {eng(zt, 'Ω')} {tr("from")} <b>{eng(tb.lo, 'Hz')}</b> {tr("to")} <b>{eng(tb.hi, 'Hz')}</b></> : <><span class="warn">{tr("not reached")}</span>{uiText(": about") + " "}<b>{tb.n}</b> {tr("in parallel reach")} {eng(zt, 'Ω')} {tr("at the SRF")}</>;
    return <Spec rows={isC ? [
      { k: 'As a capacitor', v: <>{tr("up to")} <b>{eng(r.f10, 'Hz')}</b> (±10 %)</> }, { k: 'Lowest |Z| (at SRF)', v: <><b>{eng(r.ESR, 'Ω')}</b> {tr("at")} <b>{eng(r.srf, 'Hz')}</b></> }, { k: 'Above the SRF', v: <>{tr("an inductor of")} <b>{eng(r.ESL, 'H')}</b></> }, { k: 'One part under target', v: tgt }, { k: 'Voltage rating', v: <>≥ <b>{stdVolt(a.cap.vdc * 2)} V</b>, {a.cap.diel === 'x7r' ? 'X7R loses C with bias' : 'C0G keeps its C'}</> },
    ] : [
      { k: 'As an inductor', v: <>{tr("up to")} <b>{eng(r.f10, 'Hz')}</b> (±10 %)</> }, { k: 'Highest |Z| (at SRF)', v: <>≈ <b>{eng(cx.abs(r.Z(r.srf)), 'Ω')}</b> {tr("at")} <b>{eng(r.srf, 'Hz')}</b></> }, { k: 'Above the SRF', v: <>{tr("a capacitor of")} <b>{eng(r.Cp, 'F')}</b></> }, { k: 'For filtering', v: <>{tr("below")} <b>{eng(r.srf / 3, 'Hz')}</b>{uiText(", a ferrite bead above")}</> },
    ]} />;
  };
  const applyOps = (): Op[] => { const q = ctx.selection.find(x => x.type === (isC ? 'cap' : 'ind')); return q ? [{ op: 'set', id: q.id, key: isC ? 'c' : 'l', value: isC ? r.v.c : r.v.l }] : []; };
  const hasSel = ctx.selection.some(x => x.type === (isC ? 'cap' : 'ind'));
  const gdb = 20 * Math.log10(r.mag);
  const acts = <Acts><Btn pri onClick={() => place('Place circuit and run AC', c => placeReact(r, c), openReact(r))}>{tr("Place circuit and run AC")}</Btn><Btn disabled={!hasSel} onClick={() => place('Apply to selected part', () => applyOps())}>{tr("Apply to selected part")}</Btn></Acts>;
  const Verify = () => <>
    <VerifyTable rows={[{ name: '|Z| at f (dB re 1 Ω)', calc: `${eng(r.mag, 'Ω')}, ${gdb.toFixed(2)} dBΩ`, range: `${(20 * Math.log10(cx.abs(r.Zt(r.v.f))) - 0.3).toFixed(2)} to ${(20 * Math.log10(cx.abs(r.Zt(r.v.f))) + 0.3).toFixed(2)} dBΩ` }, { name: 'Phase of Z at f', calc: `${r.ph.toFixed(1)}°`, range: '±3°' }, { name: 'Self-resonance', calc: eng(r.srf, 'Hz'), range: 'read from the AC plot' }, ...(r.two ? [{ name: 'Anti-resonance peak', calc: `${eng(r.ar.z, 'Ω')} at ${eng(r.ar.f, 'Hz')}`, range: 'read from the AC plot' }] : [])]} />
    {acts}
    <Note>{tr("The placed circuit is the part with its parasitics (")}{isC ? `cap with esr and esl, C_eff after the DC bias, the mounting as a series ind` : uiText("ind with dcr, srf (the engine sets cp) and rp")}), driven by an isin AC current of 1 A, so V across it is Z. The AC gain in dB is 20 log |Z| and the phase is the phase of Z. The SRF needs a frequency-of-minimum measurement, which the measurement list lacks, so it is read from the plot.</Note></>;
  const checks = rows(r.checks);
  const pickSt = (re: RegExp) => { const c = r.checks.filter((x: any) => re.test(x[0])); return c.some((x: any) => x[3] === 'bad') ? 'bad' : c.some((x: any) => x[3] === 'warn') ? 'warn' : 'ok'; };
  const tabs = [{ id: 'z', label: 'Impedance', status: pickSt(/SRF|real vs/) }, { id: 'real', label: 'Real part: value and Q', status: pickSt(/Apparent|DC bias|Q at/) }, { id: 'pdn', label: 'Parallel parts', status: pickSt(/target|Anti/) }, { id: 'verify', label: 'Verify in simulation' }] as any;
  const chk = <Card key="chk" title={tr("Checks")} right={<StateWord rows={checks} />} scroll><Checks rows={checks} /></Card>;
  const warns = r.W.length ? <Warn items={r.W} /> : full ? <Note>{tr("No warnings.")}</Note> : null;
  let panels: any;
  if (full) panels = <>
    <Card title={tr("Result")} scroll><Tiles items={tiles} /><div class="adv-tm-pad">{warns}</div></Card><Card title={tr("Impedance vs frequency")} fit><ZPlot r={r} full /></Card><Card title={tr("Part behaviour")} scroll><Spec2 />{acts}</Card>
    {chk}<Card title={tr("Apparent value vs frequency")} fit><AppPlot r={r} full /></Card>
    {isC ? <Card title={tr("Parallel capacitors and the target")} fit><PairPlot r={r} full /></Card> : <Card title={tr("Q vs frequency")} fit><QPlot r={r} full /></Card>}
    <Card title={tr("At each decade")} scroll><Decades r={r} /></Card>
    {isC ? <Card title={tr("Q vs frequency")} fit><QPlot r={r} full /></Card> : <Card title={tr("Inductor model")} scroll><Ref r={r} /></Card>}
    {isC ? <Card title={tr("ESL by case")} scroll><Ref r={r} /></Card> : <Card title={tr("Formulas")} scroll><Table head={['', 'Rule']} left={[0, 1]} rows={[['Z', '(DCR + jωL) ∥ 1/(jωCp) ∥ Rp'], ['Cp', '1 / (L (2π SRF)²)'], ['L apparent', 'Im Z / ω'], ['Q', '|Im Z| / Re Z']]} /></Card>}
  </>;
  else if (tab === 'z') panels = <><Card title={tr("Result")} span={2}><Tiles items={tiles} />{warns}</Card><Card title={tr("Impedance vs frequency")}><ZPlot r={r} full={false} /></Card><Card title={tr("Part behaviour")}><Spec2 /></Card></>;
  else if (tab === 'real') panels = <><Card title={tr("Apparent value vs frequency")}><AppPlot r={r} full={false} /></Card><Card title={tr("Q vs frequency")}><QPlot r={r} full={false} /></Card>{chk}<Card title={tr("At each decade")}><Decades r={r} /></Card></>;
  else if (tab === 'pdn') panels = <><Card title={isC ? uiText("Parallel capacitors and the target") : uiText("Parallel parts")} span={2}><PairPlot r={r} full={false} wide /></Card><Card title={isC ? uiText("ESL by case") : uiText("Inductor model")}><Ref r={r} /></Card></>;
  else panels = <Card title={tr("Calculator vs simulation")} span={2}><Verify /></Card>;
  return <><Head right={headRight} /><AdvShell full={full} tabs={tabs} tab={tab} setTab={t => set({ tab: t })} inputs={inputs} panels={panels} /></>;
}
