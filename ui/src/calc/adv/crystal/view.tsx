import { uiText, tr } from '@/locales/language';
// Crystal load capacitors, Advanced view: load capacitors with their uncertainty, the oscillator margin (gm_crit and the
// negative resistance of the Pierce circuit), drive level, the frequency budget against what the interface needs, and
// the placed load check. Look and layout of the design mockup
import { useMemo } from 'preact/hooks';
import type { AdvViewProps } from '../../types';
import type { Op } from '../../../editor/docops';
import { AdvShell, Card, Group, F3, Sub, Pills, Tiles, Checks, StateWord, Spec, Warn, Note, Table, Legend, Plot, Acts, Btn, HeadPills, type Tile } from '../kit';
import { Budget, VerifyTable, binder, rows } from '../timing/parts';
import { eng, ppm, range, nearest, neighbours, E, fin } from '../timing/common';
import { themed } from '../../Visuals';
import { XP, NEED } from './data';
import { xtSolve, xtTemp } from './model';
import { placeXtal, openXtal } from './place';

function LoadPlot({ r, full }: { r: any; full: boolean }) {
  const s = r.s, x = s.x, b = s.b;
  const d = useMemo(() => {
    const a = Math.max(2e-12, r.exact * 0.35), z = r.exact * 2.2, cs = range(a, z, 80);
    const mid = cs.map(c => [c * 1e12, r.load(c / 2 + b.cs)] as [number, number]), lo = cs.map(c => [c * 1e12, r.load(c / 2 + b.cs + b.csu)] as [number, number]), hi = cs.map(c => [c * 1e12, r.load(c / 2 + b.cs - b.csu)] as [number, number]);
    const pts = E[b.ser].flatMap(m => [m * 1e-12, m * 1e-11, m * 1e-10]).filter(c => c >= a && c <= z).map(c => ({ x: c * 1e12, y: r.load(c / 2 + b.cs), c: c === r.c1 ? '#FF6B00' : '#888' }));
    const ys = mid.map(p => p[1]).concat(lo.map(p => p[1]), hi.map(p => p[1]));
    return { mid, lo, hi, pts, ys };
  }, [r]);
  const allow = Math.max(s.o.req - x.tol - r.bud[1][1] - r.bud[2][1], 0);
  return <><Legend items={[['#FF6B00', 'frequency error, C1 = C2'], ['#888', `stray ${eng(b.cs, 'F')} ±${eng(b.csu, 'F')}`], ['#22C55E', `budget left ±${allow.toFixed(0)} ppm`]]} />
    <Plot fill={full} o={{ h: full ? 200 : 240, series: [{ pts: d.mid, c: '#FF6B00' }], fills: [{ lo: d.lo, hi: d.hi, c: '#888', op: 0.13 }], yr: [Math.max(Math.min(...d.ys), -80), Math.min(Math.max(...d.ys), 80)], xl: 'C1 = C2 (pF)', yl: 'ppm', fx: v => v.toFixed(0), fy: v => v.toFixed(0),
      hbands: [{ y0: -allow, y1: allow, c: '#22C55E' }], pts: d.pts, vl: [{ x: r.exact * 1e12, c: '#22C55E', t: `exact ${eng(r.exact, 'F')}` }, { x: r.c1 * 1e12, c: '#FF6B00', t: `${b.ser} ${eng(r.c1, 'F')}: ${ppm(r.err0)}`, dy: 14 }] }} /></>;
}
function RnPlot({ r, full }: { r: any; full: boolean }) {
  const o = r.s.o, g0 = r.gmc / 10, g1 = Math.max(o.gm * 20, r.gmOpt * 5);
  const pts = useMemo(() => range(g0, g1, 160, true).map(g => [g, Math.abs(r.Rn(g))] as [number, number]), [r]);
  return <><Legend items={[['#FF6B00', '|Rn| the amplifier gives'], ['#EF4444', 'ESR', true], ['#22C55E', '5 × ESR', true]]} />
    <Plot fill={full} o={{ h: full ? 190 : 240, logx: true, logy: true, series: [{ pts, c: '#FF6B00' }], xr: [g0, g1], yr: [r.R / 3, Math.max(r.RnMax, r.R * 5) * 4], xl: 'amplifier gm (A/V)', yl: '|Rn| (Ω)', fx: v => eng(v, '', 2), fy: v => eng(v, '', 2),
      hl: [{ y: r.R, c: '#EF4444', t: `ESR ${eng(r.R, 'Ω')}` }, { y: 5 * r.R, c: '#22C55E', t: '5 × ESR' }], vl: [{ x: o.gm, c: '#FF6B00', t: `gm ${eng(o.gm, 'A/V')}` }, { x: r.gmc, c: '#888', t: `gm crit ${eng(r.gmc, '')}`, dy: 14 }], pts: [{ x: o.gm, y: r.rn, c: '#FF6B00' }] }} /></>;
}
function TempPlot({ r, full }: { r: any; full: boolean }) {
  const s = r.s, o = s.o, ts = range(-40, r.khz ? 105 : 85, 70);
  const mid = ts.map(T => [T, xtTemp(s, T)] as [number, number]), lo = ts.map(T => [T, xtTemp(s, T, -1)] as [number, number]), hi = ts.map(T => [T, xtTemp(s, T, 1)] as [number, number]);
  const req = o.req, ext = r.khz ? Math.max(...lo.map(p => Math.abs(p[1]))) * 1.1 : Math.max(s.x.stab * 1.6, 5);
  return <><Legend items={[['#FF6B00', r.khz ? 'tuning fork, −0.034 ppm/°C² at 25 °C' : 'AT-cut, typical shape'], ['#888', r.khz ? 'k 0.028 to 0.040, turnover 20 to 30 °C' : `stability ±${s.x.stab} ppm`], ['#22C55E', req < ext * 2 ? `target ±${req} ppm` : `target ±${req} ppm, off scale`]]} />
    <Plot fill={full} o={{ h: full ? 190 : 240, series: [{ pts: mid, c: '#FF6B00' }], fills: [{ lo, hi, c: '#888', op: 0.13 }], yr: [-ext, r.khz ? ext * 0.2 : ext], xl: 'temperature (°C)', yl: 'ppm', fx: v => v.toFixed(0), fy: v => v.toFixed(0), hbands: req < ext * 2 ? [{ y0: -req, y1: req, c: '#22C55E' }] : [], bands: [{ x0: o.tmin, x1: o.tmax, c: '#FF6B00', op: 0.06 }] }} /></>;
}
function Pierce({ r }: { r: any }) {
  const s = r.s, ext = s.o.rext > 0 || r.DL > s.x.dl;
  const t = (x: number, y: number, txt: string, c = '#888', a = 'middle') => `<text x="${x}" y="${y}" fill="${c}" font-size="12" text-anchor="${a}">${txt}</text>`;
  let g = '<g fill="none" stroke="#888" stroke-width="1.6">';
  g += '<rect x="150" y="22" width="220" height="74" stroke-dasharray="4 3" stroke="#555"/><path d="M248 40v28l26-14z" stroke="#FF8800"/><path d="M190 54h58M274 54h56"/>';
  g += '<path d="M210 54v-22h28M282 32h28v22"/><rect x="238" y="27" width="44" height="10" fill="#1A1A1A"/><path d="M190 54v56M330 54v56"/>';
  g += ext ? '<path d="M330 110v6M330 140v6"/><rect x="322" y="116" width="16" height="24" stroke="#3B82F6"/><path d="M190 110v36M330 146v0"/>' : '<path d="M190 110v36M330 110v36"/>';
  g += '<path d="M190 128h44M286 128h44"/><path d="M234 116v24M240 119v18M280 119v18M286 116v24" stroke="#FF6B00"/><rect x="246" y="118" width="28" height="20" stroke="#FF6B00"/>';
  g += '<path d="M178 146h24M178 153h24M318 146h24M318 153h24M190 153v12M330 153v12M180 165h20M184 170h12M320 165h20M324 170h12"/>';
  g += '<path d="M190 100h-40v8M142 108h16M142 114h16M150 114v8M330 100h40v8M362 108h16M362 114h16M370 114v8" stroke="#555" stroke-dasharray="3 2"/></g>';
  g += t(156, 16, 'MCU oscillator pins', '#6E6E6E', 'start') + t(260, 86, `gm ${eng(s.o.gm, 'A/V')}`, '#FF8800') + t(316, 36, `Rf ${r.khz ? '≥ 10 MΩ' : '1 MΩ'}`, '#888', 'start');
  g += t(184, 70, 'XIN', '#888', 'end') + t(336, 70, 'XOUT', '#888', 'start');
  g += t(260, 186, `${eng(s.x.f, 'Hz', 5)}, CL ${eng(s.x.cl, 'F')}`, '#FF6B00') + t(260, 200, `ESR ${eng(s.x.esr, 'Ω')}, C0 ${eng(s.x.c0, 'F')}`, '#888');
  if (ext) g += t(344, 132, `Rext ${eng(s.o.rext || nearest(r.rextSug, 'E24'), 'Ω')}`, '#3B82F6', 'start');
  g += t(176, 152, `C1 ${eng(r.c1, 'F')}`, '#3B82F6', 'end') + t(346, 152, `C2 ${eng(r.c2, 'F')}`, '#3B82F6', 'start') + t(150, 136, 'pin + trace', '#555') + t(370, 136, 'pin + trace', '#555');
  g += t(260, 218, `CL = C1·C2 / (C1 + C2) + Cs = ${eng(r.cl, 'F')}`, '#888');
  return <div class="adv-plotwrap" dangerouslySetInnerHTML={{ __html: themed(`<svg class="adv-tm-svg" viewBox="90 0 340 226" preserveAspectRatio="xMidYMid meet" style="aspect-ratio:340/226;max-height:100%">${g}</svg>`) }} />;
}

export default function View(p: AdvViewProps) {
  const { a, set, full, ctx, place, Head } = p;
  const r = useMemo(() => xtSolve(a), [JSON.stringify(a)]);
  const F = binder(a, set), khz = a.head.kind === 'khz', sug = a.head.caps === 'sug';
  const pick = (path: string) => (v: string) => set({ [path]: v });
  const headRight = <HeadPills groups={[
    { label: 'Crystal', value: a.head.kind, options: [['mhz', 'MHz (AT-cut)'], ['khz', '32.768 kHz']], onChange: v => set({ 'head.kind': v, x: { ...XP[v].x }, b: { ...XP[v].b }, o: { ...XP[v].o } }) },
    { label: 'Load caps', value: a.head.caps, options: [['sug', 'Suggested'], ['mine', 'Typed']], onChange: pick('head.caps') },
  ]} />;
  const g = {
    x: <Group key="x" title={uiText("Crystal (datasheet)")}><F3>{F('x.f', 'Frequency', khz ? 'kHz' : 'MHz', khz ? 1e3 : 1e6)}{F('x.cl', 'CL', 'pF', 1e-12)}{F('x.esr', 'ESR max', khz ? 'kΩ' : 'Ω', khz ? 1e3 : 1)}{F('x.c0', 'C0', 'pF', 1e-12)}{F('x.cm', 'C1 motional', 'fF', 1e-15)}{F('x.dl', 'Drive max', 'µW', 1e-6)}</F3>
      <div class="adv-tm-pad" /><F3>{F('x.tol', 'Tolerance', '±ppm')}{khz ? null : F('x.stab', 'Stability', '±ppm')}{F('x.age', 'Aging 1st yr', '±ppm')}{F('x.years', 'Life', 'years')}</F3></Group>,
    b: <Group key="b" title={tr("Board and load capacitors")}><F3>{F('b.cs', 'Stray', 'pF', 1e-12)}{F('b.csu', 'Stray unsure', '±pF', 1e-12)}{F('b.ctol', 'Cap tol.', '±%')}{F('b.c1', 'C1', 'pF', 1e-12, sug ? { solved: true, show: r.c1 } : {})}{F('b.c2', 'C2', 'pF', 1e-12, sug ? { solved: true, show: r.c2 } : {})}</F3>
      <Sub>{uiText("Series")}</Sub><Pills small value={a.b.ser} options={[['E12', 'E12'], ['E24', 'E24']]} onChange={pick('b.ser')} /></Group>,
    o: <Group key="o" title={uiText("Oscillator")}><F3>{F('o.gm', 'Amplifier gm', khz ? 'µA/V' : 'mA/V', khz ? 1e-6 : 1e-3)}{F('o.rext', 'Rext', 'Ω')}{F('o.vpp', 'Vpp at XIN', 'V')}</F3>
      <Note>{uiText("gm from the MCU datasheet (oscillator transconductance, or 5 × its Gm_crit_max). Vpp measured at XIN with a low-capacitance probe.")}</Note></Group>,
    need: <Group key="need" title={tr("Accuracy target")}><Pills small value={a.o.need} options={[['uart', 'UART 2 %'], ['usbfs', 'USB FS'], ['eth', 'Ethernet'], ['ble', 'BLE'], ['rtc', 'RTC 20 ppm']]} onChange={v => set({ 'o.need': v, 'o.req': NEED[v] })} />
      <div class="adv-tm-pad" /><F3>{F('o.req', 'Target', '±ppm')}{F('o.tmin', 'T min', '°C')}{F('o.tmax', 'T max', '°C')}</F3></Group>,
  };
  const order: Record<string, (keyof typeof g)[]> = { caps: ['x', 'b'], osc: ['o', 'x'], budget: ['need', 'x'], verify: ['x', 'b'] };
  const tab = ['caps', 'osc', 'budget', 'verify'].includes(a.tab) ? a.tab : 'caps';
  const inputs = full ? <>{g.x}{g.b}{g.o}{g.need}</> : <>{order[tab].map(k => g[k])}</>;
  const tiles: Tile[] = [
    { k: 'C1 = C2', v: eng(r.c1, 'F'), s: sug ? `${a.b.ser}, exact ${eng(r.exact, 'F')}` : 'typed', accent: true }, { k: 'CL with them', v: eng(r.cl, 'F'), s: `crystal wants ${eng(a.x.cl, 'F')}` }, { k: 'Load error', v: ppm(r.err0), s: `${ppm(r.lo, 0)} / ${ppm(r.hi, 0)} with tol.` }, { k: 'Pulling', v: `${r.S.toFixed(2)} ppm/pF`, s: 'at this CL' },
    { k: 'Gain margin', v: `${r.margin.toFixed(1)}×`, s: `gm crit ${eng(r.gmc, 'A/V')}`, accent: r.margin >= 5, state: r.margin >= 5 ? undefined : 'warn' }, { k: 'Neg. resistance', v: eng(-r.rn, 'Ω'), s: `${(r.rn / r.R).toFixed(1)} × ESR` }, { k: 'Drive level', v: eng(r.DL, 'W'), s: `max ${eng(a.x.dl, 'W')}`, state: r.DL > a.x.dl ? 'bad' : undefined }, { k: 'Start-up', v: isFinite(r.tStart) ? eng(r.tStart, 's') : 'never', s: 'noise to full, estimate' },
  ];
  const Table2 = () => {
    const vals = [...new Set(['E12', 'E24'].flatMap(ser => neighbours(r.exact, ser, 2)))].sort((x, y) => x - y);
    return <><Table head={['C1 = C2', 'CL', 'Error', 'Margin']} left={[0]} hl={vals.indexOf(r.c1)}
      rows={vals.map(c => { const cl = r.CLof(c, c, a.b.cs); const e12 = E.E12.some(m => Math.abs(m - c / 10 ** Math.floor(Math.log10(c)) * 1e0) < 1e-6); return [<>{eng(c, 'F')}{e12 ? '' : <span class="adv-tm-mut">E24</span>}</>, eng(cl, 'F'), ppm(r.load(cl)), `${(a.o.gm / (4 * r.R * r.w ** 2 * (a.x.c0 + cl) ** 2)).toFixed(1)}×`]; })} />
      <Note>{tr("Exact is")} {eng(r.exact, 'F')} = 2 (CL − Cs). A smaller CL raises the margin and the pulling. A larger CL lowers both.</Note></>;
  };
  const Parts = () => {
    const esrMax = a.o.gm / (5 * 4 * r.w * r.w * (a.x.c0 + r.cl) ** 2) - a.o.rext, left = a.o.req - r.bud[2][1] - r.bud[3][1] - (r.khz ? r.bud[1][1] : 0);
    return <Spec rows={[
      { k: 'Crystal', v: <><b>{eng(a.x.f, 'Hz', 5)}</b>{uiText(", CL") + " "}<b>{eng(a.x.cl, 'F')}</b></> }, { k: 'ESR', sub: true, v: <>≤ <b>{eng(esrMax, 'Ω')}</b>{" " + uiText("(margin 5)")}</> },
      { k: r.khz ? 'Tolerance at 25 °C' : 'Tolerance + stability', sub: true, v: left > 0 ? <>≤ <b>±{left.toFixed(0)} ppm</b> {tr("together")}</> : <span class="bad">{tr("no crystal fits: TCXO")}</span> },
      { k: 'Drive level rating', sub: true, v: <>≥ <b>{eng(r.DL * 2, 'W')}</b></> },
      { k: 'C1, C2', v: <><b>{eng(r.c1, 'F')}</b>{r.c2 !== r.c1 ? <> / <b>{eng(r.c2, 'F')}</b></> : null} <b>C0G</b> ±{a.b.ctol}{" " + uiText("% (or ±0.25 pF), 50 V")}</> },
      ...(r.DL > a.x.dl ? [{ k: 'Rext', v: <><b>{eng(nearest(r.rextSug, 'E24'), 'Ω')}</b> {tr("at XOUT")}</> }] : []),
      { k: 'Layout', v: 'short traces, ground guard, no signals under the crystal' },
    ]} />;
  };
  const Bud = () => {
    const rs: [string, number, string, boolean?][] = [...r.bud.map(([n, v]: [string, number]) => [n, v, `±${v.toFixed(1)} ppm`] as [string, number, string]), ['Worst case (sum)', r.total, `±${r.total.toFixed(1)} ppm`, true], ['Root sum of squares', r.rss, `±${r.rss.toFixed(1)} ppm`, true], ['Target', a.o.req, `±${a.o.req} ppm`, true]];
    return <><Budget rows={rs} scale={Math.max(r.total, a.o.req)} /><Note>{r.khz ? `A ppm is 0.0864 s/day, so ±${r.total.toFixed(0)} ppm is ±${(r.total * 0.0864).toFixed(1)} s/day or ±${(r.total * 2.592).toFixed(0)} s/month. ` : ''}{uiText("Aging grows with the log of time: first-year value × (1 + log10 years), an approximation. A 10-year figure from the datasheet replaces it.")}</Note></>;
  };
  const applyOps = (): Op[] => { const o: Op[] = []; for (const q of ctx.selection) { if (q.type === 'cap') o.push({ op: 'set', id: q.id, key: 'c', value: r.c1 }); else if (q.type === 'xtal') o.push({ op: 'set', id: q.id, key: 'cl', value: a.x.cl }); } return o; };
  const hasSel = ctx.selection.some(x => x.type === 'cap' || x.type === 'xtal');
  const fosc = a.x.f * (1 + r.err0 * 1e-6);
  const acts = <Acts><Btn pri onClick={() => place('Place load circuit and run AC', c => placeXtal(r, c), openXtal(r))}>{tr("Place load circuit and run AC")}</Btn><Btn disabled={!hasSel} onClick={() => place('Apply to crystal and caps', () => applyOps())}>{tr("Apply to crystal and caps")}</Btn></Acts>;
  const Verify = () => <>
    <VerifyTable rows={[{ name: 'Load error (loop resonance)', calc: `${ppm(r.err0)}, ${eng(fosc, 'Hz', 7)}`, range: 'loop phase within ±6° at the calculated frequency' }, { name: 'Negative resistance at f', calc: eng(-r.rn, 'Ω'), range: 'Vittoz curve, not simulated' }, { name: 'Start-up (noise to full amplitude)', calc: eng(r.tStart, 's'), range: 'estimate, not simulated' }, { name: 'Frequency spread', calc: `${ppm(r.lo, 0)} / ${ppm(r.hi, 0)}`, range: 'calculator only, no frequency-of-zero-phase measurement' }]} />
    {acts}
    <Note>The placed circuit has the xtal (freq, cl, esr, c0, cm), C1 and C2 with each pin stray added (2 Cs), and the AC source in the loop through the ground. At the frequency of the crystal with its load the loop current is in phase with the drive, which is the load error the calculator gives. Equal C1 and C2 match the CL formula exactly. The amplifier, the start-up and the drive level are not simulated here.</Note></>;
  const checks = rows(r.checks);
  const pickSt = (re: RegExp) => { const c = r.checks.filter((x: any) => re.test(x[0])); return c.some((x: any) => x[3] === 'bad') ? 'bad' : c.some((x: any) => x[3] === 'warn') ? 'warn' : 'ok'; };
  const tabs = [{ id: 'caps', label: 'Load capacitors', status: pickSt(/Load|stray/) }, { id: 'osc', label: 'Oscillator margin and drive', status: pickSt(/margin|Negative|Best|Drive/) }, { id: 'budget', label: 'Frequency budget', status: pickSt(/budget/) }, { id: 'verify', label: 'Verify in simulation' }] as any;
  const chk = <Card key="chk" title={tr("Checks")} span={!full ? 2 : undefined} right={<StateWord rows={checks} />} scroll><Checks rows={checks} /></Card>;
  const warns = r.W.length ? <Warn items={r.W} /> : full ? <Note>{tr("No warnings.")}</Note> : null;
  const budBadge = <span class={r.total <= a.o.req ? 'adv-tm-state ok' : 'adv-tm-state bad'}>±{r.total.toFixed(0)} ppm</span>;
  let panels: any;
  if (full) panels = <>
    <Card title={tr("Result")} scroll><Tiles items={tiles} /><div class="adv-tm-pad">{warns}</div></Card><Card title={tr("Frequency error vs load capacitors")} fit><LoadPlot r={r} full /></Card><Card title={tr("Parts")} scroll><Parts />{acts}</Card>
    {chk}<Card title={tr("Negative resistance vs amplifier gm")} fit><RnPlot r={r} full /></Card><Card title={tr("Frequency vs temperature")} fit><TempPlot r={r} full /></Card>
    <Card title={tr("Frequency budget")} right={budBadge} scroll><Bud /></Card><Card title={tr("Pierce oscillator")} fit><Pierce r={r} /></Card><Card title={tr("Standard values")} scroll><Table2 /></Card>
  </>;
  else if (tab === 'caps') panels = <><Card title={tr("Result")} span={2}><Tiles items={tiles} />{warns}</Card><Card title={tr("Frequency error vs load capacitors")}><LoadPlot r={r} full={false} /></Card><Card title={tr("Standard values")}><Table2 /></Card></>;
  else if (tab === 'osc') panels = <><Card title={tr("Negative resistance vs amplifier gm")}><RnPlot r={r} full={false} /></Card><Card title={tr("Pierce oscillator")}><Pierce r={r} /></Card>{chk}</>;
  else if (tab === 'budget') panels = <><Card title={tr("Frequency budget")} right={budBadge}><Bud /></Card><Card title={tr("Frequency vs temperature")}><TempPlot r={r} full={false} /></Card><Card title={tr("Parts")} span={2}><Parts /></Card></>;
  else panels = <Card title={tr("Calculator vs simulation")} span={2}><Verify /></Card>;
  return <><Head right={headRight} /><AdvShell full={full} tabs={tabs} tab={tab} setTab={t => set({ tab: t })} inputs={inputs} panels={panels} /></>;
}
