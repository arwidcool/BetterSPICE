import { uiText, tr } from '@/locales/language';
// Voltage divider, Advanced view (the design mockup, section 3): best pairs, worst case over tolerance
// and temperature, the ADC input (leakage, sampling), ratings and a Monte Carlo. Window: tabs Design, Accuracy, ADC input,
// Verify in simulation. Full screen: nine panels in a 3 x 3 grid.
import { useEffect, useMemo } from 'preact/hooks';
import type { AdvViewProps } from '../../types';
import { AdvShell, HeadPills, Card, Group, F3, Num, Choice, Sub, Tiles, Warn, Note, Table, Legend, Plot, Spec, Btn, Acts, StateWord, type Tile } from '../kit';
import { RowChecks, Bars } from '../analog-ui';
import { eng, pct, sgn, worstOf, logspace, histPts, par } from '../analog-lib';
import { dvSolve, dvChecks, dvWarnings, sampErr, pkgNeed, vOutPlaced, errFromTarget, PKG_ORDER, type DividerResult, type DividerState } from './model';
import { placeOps, placeOpen, worstOpen, sampleOpen, hotCorners, sampledValue } from './place';
import './view.css';

const DIST: [string, string][] = [['gauss', 'Normal'], ['uniform', 'Uniform']];

function tiles(r: DividerResult): Tile[] {
  const o = r.o;
  return [
    { k: 'R1', v: eng(r.r1, 'Ω', 3), s: `${o.series} ±${o.tol} %`, accent: true },
    { k: 'R2', v: eng(r.r2, 'Ω', 3), s: o.trk === 'discrete' ? `${o.tcr} ppm/°C` : `tracking ${o.trkppm} ppm/°C`, accent: true },
    { k: 'Output', v: eng(r.vNom, 'V', 4), s: `${errFromTarget(r)} from target` },
    { k: 'Worst error', v: pct(r.errWorst / r.vNom, 2), s: `${(r.errWorst / r.lsb).toFixed(1)} LSB`, state: r.errWorst / r.vNom > o.errMax / 100 ? 'warn' : undefined },
    { k: 'Rth', v: eng(r.rth, 'Ω'), s: 'Thevenin' },
    { k: 'Current', v: eng(r.iq, 'A'), s: `${eng(r.iq * o.vinNom, 'W')} total`, state: r.iq > o.iqMax ? 'warn' : undefined },
    o.load === 'adc' ? (o.cf > 0 ? { k: 'Step to ½ LSB', v: eng(r.tStep, 's'), s: `τ = Rth·Cf ${eng(r.tauIn, 's')}` } : { k: 'Sample settles', v: eng((r.rth + o.rsw) * o.cs * (o.bits + 1) * Math.LN2, 's'), s: `to ½ LSB, tacq ${eng(o.tacq, 's')}` }) : { k: 'R1 power', v: eng(r.pR1, 'W'), s: `rated ${eng(r.pAllow, 'W')}` },
    { k: `Surge ${eng(o.vabs, 'V')}`, v: r.clampI > 0 ? eng(r.clampI, 'A') : eng(r.vthAbs, 'V'), s: r.clampI > 0 ? `clamp, limit ${eng(o.iinj, 'A')}` : 'at the pin', state: r.clampI > o.iinj ? 'bad' : undefined },
  ];
}

export default function View(p: AdvViewProps) {
  const o = p.a as DividerState, full = p.full, tab = o.tab ?? 'design';
  const key = JSON.stringify({ ...o, tab: 0, r1: o.mode === 'pick' ? 0 : o.r1, r2: o.mode === 'pick' ? 0 : o.r2 });
  const r = useMemo(() => dvSolve(o), [key]);
  const set = (patch: Partial<DividerState>) => p.set(patch);
  // a pair picked from the series becomes R1 and R2 of the state (shared with the Simple view)
  useEffect(() => { if (o.mode === 'pick' && r.pairs.length && (o.r1 !== r.r1 || o.r2 !== r.r2)) set({ r1: r.r1, r2: r.r2 }); }, [r.r1, r.r2, o.mode]);
  const pickRow = Math.min(Math.max(0, o.pick), Math.max(0, r.pairs.length - 1));
  const ch = dvChecks(r), cw = worstOf(ch), W = dvWarnings(r), sol = o.mode === 'pick';

  const head = <p.Head right={<HeadPills groups={[
    { label: 'Resistors', value: o.mode, options: [['pick', 'Series search'], ['typed', 'Typed values']], onChange: v => set({ mode: v as any }) },
    { label: 'Load', value: o.load, options: [['none', 'None'], ['res', 'Resistor'], ['adc', 'ADC input']], onChange: v => set({ load: v as any }) },
    { label: 'Tempco', value: o.trk, options: [['discrete', 'Two discrete'], ['network', 'Network']], onChange: v => set({ trk: v as any }) },
  ]} />} />;
  const grpSpec = <Group key="spec" title={tr("Input and target")}>
    <Sub>{tr("Input voltage")}</Sub>
    <F3><Num label={tr("Min")} unit="V" value={o.vinMin} onChange={x => set({ vinMin: x })} /><Num label={tr("Nominal")} unit="V" value={o.vinNom} onChange={x => set({ vinNom: x })} /><Num label={tr("Max")} unit="V" value={o.vinMax} onChange={x => set({ vinMax: x })} /></F3>
    <div class="adv-dv-gap"><F3><Num label={tr("Vout at nominal")} unit="V" value={o.voutT} onChange={x => set({ voutT: x })} /><Num label={tr("Total about")} unit="kΩ" scale={1e3} value={o.rtot} onChange={x => set({ rtot: x })} /><Num label={uiText("Surge")} unit="V" value={o.vabs} onChange={x => set({ vabs: x })} /></F3></div>
    <div class="adv-dv-gap"><F3><Num label="R1" unit="kΩ" scale={1e3} value={r.r1} solved={sol} onChange={x => set({ r1: x, mode: 'typed' })} /><Num label="R2" unit="kΩ" scale={1e3} value={r.r2} solved={sol} onChange={x => set({ r2: x, mode: 'typed' })} /><Num label={tr("Error allowed")} unit="±%" value={o.errMax} onChange={x => set({ errMax: x })} /></F3></div>
  </Group>;
  const grpRes = <Group key="res" title={tr("Resistors")}>
    <Choice label={uiText("Series")} value={o.series} options={[['E24', 'E24'], ['E96', 'E96']]} onChange={v => set({ series: v })} />
    <div class="adv-dv-gap"><F3>
      <Num label={o.trk === 'network' ? uiText("Ratio tol") : uiText("Tolerance")} unit="±%" value={o.tol} onChange={x => set({ tol: x })} />
      {o.trk === 'network' ? <Num label={tr("Tracking")} unit="ppm/°C" value={o.trkppm} onChange={x => set({ trkppm: x })} /> : <Num label="TCR" unit="ppm/°C" value={o.tcr} onChange={x => set({ tcr: x })} />}
      <Num label={tr("Current max")} unit="µA" scale={1e-6} value={o.iqMax} onChange={x => set({ iqMax: x })} />
      <Num label="T min" unit="°C" value={o.tmin} onChange={x => set({ tmin: x })} /><Num label={tr("T max")} unit="°C" value={o.tmax} onChange={x => set({ tmax: x })} />
    </F3></div>
    <Choice label={tr("Package")} value={o.pkg} options={PKG_ORDER.map(k => [k, k] as [string, string])} onChange={v => set({ pkg: v })} />
    <Choice label={tr("Monte Carlo distribution")} value={o.dist} options={DIST} onChange={v => set({ dist: v })} />
  </Group>;
  const grpAdc = <Group key="adc" title={o.load === 'res' ? uiText("Load resistor") : uiText("ADC input")} badge={o.load === 'adc' ? `${(r.se / r.lsb).toFixed(2)} LSB` : undefined} badgeState={r.se <= r.lsb / 2 ? 'ok' : 'warn'}>
    {o.load === 'res' ? <F3><Num label={tr("Load")} unit="kΩ" scale={1e3} value={o.rl} onChange={x => set({ rl: x })} /></F3>
      : o.load === 'none' ? <Note>{tr("No load. The output drives an ideal voltmeter.")}</Note>
        : <>
          <F3>
            <Num label={uiText("Bits")} value={o.bits} onChange={x => set({ bits: Math.round(x) })} /><Num label={uiText("Full scale")} unit="V" value={o.vfs} onChange={x => set({ vfs: x })} /><Num label={uiText("Pin leakage")} unit="µA" scale={1e-6} value={o.ileak} onChange={x => set({ ileak: x })} />
            <Num label={tr("Sample C")} unit="pF" scale={1e-12} value={o.cs} onChange={x => set({ cs: x })} /><Num label={tr("Switch R")} unit="kΩ" scale={1e3} value={o.rsw} onChange={x => set({ rsw: x })} /><Num label={tr("Sample time")} unit="µs" scale={1e-6} value={o.tacq} onChange={x => set({ tacq: x })} />
            <Num label={tr("Sample rate")} unit="kHz" scale={1e3} value={o.fsamp} onChange={x => set({ fsamp: x })} /><Num label={tr("Cf at pin")} unit="nF" scale={1e-9} value={o.cf} onChange={x => set({ cf: x })} /><Num label={tr("Clamp at")} unit="V" value={o.vclamp} onChange={x => set({ vclamp: x })} />
            <Num label={tr("Clamp max")} unit="mA" scale={1e-3} value={o.iinj} onChange={x => set({ iinj: x })} />
          </F3>
          <Choice label={tr("Cs initial state")} value={o.cstart} options={[['zero', '0 V (muxed or reset)'], ['keep', 'Last sample']]} onChange={v => set({ cstart: v as any })} />
        </>}
  </Group>;
  const order: Record<string, string[]> = { design: ['spec', 'res'], acc: ['res', 'spec'], adc: ['adc', 'spec'], verify: ['spec', 'adc'] };
  const all: Record<string, any> = { spec: grpSpec, res: grpRes, adc: grpAdc };
  const inputs = (full ? ['spec', 'res', 'adc'] : order[tab] ?? order.design).map(k => all[k]);

  const pairsTable = r.pairs.length ? <>
    <Table head={['R1', 'R2', 'Output', 'Error', 'Current', 'Rth']} hl={o.mode === 'pick' ? pickRow : undefined} onRow={i => set({ pick: i, mode: 'pick' })}
      rows={r.pairs.map(q => [eng(q.r1, 'Ω'), eng(q.r2, 'Ω'), eng(q.v, 'V', 5), sgn(q.err * 100, 3, ' %'), eng(q.i, 'A'), eng(par(q.r1, q.r2), 'Ω')])} />
    <Note>{tr("Click a row to use the pair. Errors include the load. Equal errors rank by how close R1 + R2 is to")} {eng(o.rtot, 'Ω')}.</Note>
  </> : <Note>{tr("No pair. The output must be below the input.")}</Note>;
  const cornersCard = <>
    <Table head={['Vin', 'Output min', 'typ', 'max', 'Codes']} hl={1} rows={[o.vinMin, o.vinNom, o.vinMax].map((v, i) => [eng(v, 'V'), eng(r.corners[i].lo, 'V', 4), eng(r.corners[i].typ, 'V', 4), eng(r.corners[i].hi, 'V', 4), `${Math.floor(r.corners[i].lo / r.lsb)} … ${Math.ceil(r.corners[i].hi / r.lsb)}`])} />
    <div class="adv-dv-gap"><Bars items={r.budget.map(([k, v], i) => ({ k, v: Math.abs(v), c: ['#FF6B00', '#F59E0B', '#3B82F6', '#A783E3'][i], t: `${eng(Math.abs(v), 'V')} · ${(Math.abs(v) / r.lsb).toFixed(1)} LSB` }))} /></div>
    <Note>{tr("Worst case: each resistor at its tolerance limit and its TCR in the worst direction at")} {o.tmin} {tr("and")} {o.tmax} °C ({o.trk === 'discrete' ? uiText("2⁴ corners") : uiText("ratio tolerance and tracking")}){o.load === 'adc' ? uiText(", plus ADC pin leakage and sampling charge") : ''}.</Note>
  </>;
  const plotTemp = (w?: number, h = 190) => {
    const T = Array.from({ length: 41 }, (_, i) => o.tmin + (o.tmax - o.tmin) * i / 40);
    const lo = T.map(x => [x, (r.corner(x)[0] / r.k - 1) * 100] as [number, number]), hi = T.map(x => [x, (r.corner(x)[1] / r.k - 1) * 100] as [number, number]);
    return <><Legend items={[['#FF6B00', 'worst high'], ['#3B82F6', 'worst low'], ['#888', 'tolerance alone (25 °C)', true]]} />
      <Plot fill={full} o={{ w, h, series: [{ pts: hi, c: '#FF6B00' }, { pts: lo, c: '#3B82F6' }], fills: [{ lo, hi, c: '#FF6B00', op: 0.1 }], xl: 'temperature (°C)', yl: 'ratio error (%)', fx: v => v.toFixed(0), fy: v => v.toFixed(2),
        hl: [{ y: (r.c25[1] / r.k - 1) * 100, c: '#888', t: '' }, { y: (r.c25[0] / r.k - 1) * 100, c: '#888', t: '' }, { y: o.errMax, c: '#EF4444', t: `allowed ±${o.errMax} %` }, { y: -o.errMax, c: '#EF4444', t: '' }] }} /></>;
  };
  const plotHist = (w?: number, h = 190) => {
    const m = Math.max(...r.mc25.concat(r.mcHot).map(Math.abs)) * 1.1 || 1, wc = (r.errTol + r.errTc) * r.vNom / r.lsb;
    return <><Legend items={[['#FF6B00', '25 °C, tolerance'], ['#3B82F6', `${o.tmax} °C, tolerance + TCR`], ['#EF4444', 'worst case', true]]} />
      <Plot fill={full} o={{ w, h, series: [{ pts: histPts(r.mcHot, -m, m, 40), c: '#3B82F6', area: true, w: 1.2 }, { pts: histPts(r.mc25, -m, m, 40), c: '#FF6B00', area: true, w: 1.4 }], xl: 'output error (LSB)', yl: 'count', fx: v => v.toFixed(1), fy: v => v.toFixed(0), y0fix: 0, vl: [{ x: -wc, c: '#EF4444', t: '' }, { x: wc, c: '#EF4444', t: `±${wc.toFixed(1)} LSB` }] }} /></>;
  };
  const plotSampling = (w?: number, h = 190) => {
    const V = r.vNom, Lb = r.lsb;
    if (o.load !== 'adc') return <Note>{uiText("No sampling: the load is not an ADC input.")}</Note>;
    if (o.cstart === 'keep') return <Note>{tr("Cs keeps the last sample of the same channel and takes almost no charge. Set Cs initial state to 0 V for a multiplexed or reset input.")}</Note>;
    if (!(o.cf > 0)) {
      const tau = (r.rth + o.rsw) * o.cs, ts = logspace(tau / 20, Math.max(o.tacq * 1.5, tau * 20), 120).map(t => [t * 1e6, V * Math.exp(-t / tau) / Lb] as [number, number]).filter(q => q[1] >= 0.05);
      return <><Legend items={[['#FF6B00', 'Cs charge error'], ['#22C55E', '½ LSB', true]]} />
        <Plot fill={full} o={{ w, h, logy: true, series: [{ pts: ts, c: '#FF6B00' }], xl: 'time from sample start (µs)', yl: 'error (LSB)', fx: v => String(+v.toPrecision(2)), fy: v => eng(v, '', 1), yr: [0.05, V / Lb * 1.5], hl: [{ y: 0.5, c: '#22C55E', t: '½ LSB' }], vl: [{ x: o.tacq * 1e6, c: '#888', t: `tacq ${eng(o.tacq, 's')}` }] }} /></>;
    }
    const a = o.cs / (o.cs + o.cf), Tp = 1 / o.fsamp, tau = r.rth * o.cf, e = Math.exp(-Tp / tau), vb = V * (1 - e) / (1 - (1 - a) * e), pts: [number, number][] = [];
    for (let k = 0; k < 3; k++) for (let i = 0; i <= 60; i++) { const tt = i / 60 * Tp; pts.push([(k * Tp + tt) * 1e6, (V - (V - vb * (1 - a)) * Math.exp(-tt / tau) - V) / Lb]); if (i === 60) pts.push([((k + 1) * Tp) * 1e6, (vb * (1 - a) - V) / Lb]); }
    return <><Legend items={[['#FF6B00', 'pin voltage − ideal (LSB)'], ['#22C55E', '−½ LSB', true]]} />
      <Plot fill={full} o={{ w, h, series: [{ pts, c: '#FF6B00' }], xl: 'time (µs)', yl: 'LSB', fx: v => String(+v.toPrecision(3)), fy: v => v.toFixed(2), hl: [{ y: -0.5, c: '#22C55E', t: '−½ LSB' }, { y: 0, c: '#555', t: '' }] }} /></>;
  };
  const plotTrade = (w?: number, h = 190) => {
    const k = r.k, V = r.vNom, Lb = r.lsb, X = logspace(1e3, 1e7, 90), rthOf = (rt: number) => par(rt * (1 - k), rt * k);
    const tol = (Math.abs(r.errTol) + Math.abs(r.errTc)) * V / Lb;
    const lk = X.map(x => [x, o.load === 'adc' ? o.ileak * rthOf(x) / Lb : NaN] as [number, number]), sp = X.map(x => [x, sampErr(o, rthOf(x), V) / Lb] as [number, number]), tt = X.map((x, i) => [x, tol + (lk[i][1] || 0) + (sp[i][1] || 0)] as [number, number]);
    const rMin = o.vinNom / o.iqMax, top = Math.max(...tt.map(q => q[1]).filter(isFinite)) * 1.5;
    return <><Legend items={[['#fff', 'total'], ['#888', 'tolerance + TCR', true], ['#3B82F6', 'leakage'], ['#A783E3', 'sampling'], ['#EF4444', 'over the current budget']]} />
      <Plot fill={full} o={{ w, h, logx: true, logy: true, series: [{ pts: X.map(x => [x, tol]), c: '#888', dash: '4 3', w: 1.3 }, { pts: lk, c: '#3B82F6', w: 1.5 }, { pts: sp, c: '#A783E3', w: 1.5 }, { pts: tt, c: '#fff' }],
        xl: 'R1 + R2 (same ratio)', yl: 'error (LSB)', fx: v => eng(v, 'Ω', 2), fy: v => eng(v, '', 1), yr: [0.01, Math.max(top, 0.1)], bands: [{ x0: 1e3, x1: Math.min(rMin, 1e7), c: '#EF4444', op: 0.12 }], vl: [{ x: r.r1 + r.r2, c: '#FF6B00', t: `now ${eng(r.r1 + r.r2, 'Ω')}` }], hl: [{ y: 0.5, c: '#22C55E', t: '½ LSB' }] }} /></>;
  };
  const copy = () => { try { void navigator.clipboard?.writeText([`Divider ${eng(o.vinNom, 'V')} to ${eng(r.vNom, 'V', 5)}`, `R1 ${eng(r.r1, 'Ω', 4)} ${o.series} ±${o.tol} %`, `R2 ${eng(r.r2, 'Ω', 4)} ${o.series} ±${o.tol} %`, `R1 package ${pkgNeed(r)}`, `Worst error ${pct(r.errWorst / r.vNom, 2)}`].join('\n')); } catch { /* no clipboard */ } };
  const spec = <>
    <Spec rows={[
      { k: 'R1 (top)', v: <><b>{eng(r.r1, 'Ω', 3)}</b> {o.series} ±{o.tol} %, ≤ {o.tcr} ppm/°C</> },
      { k: 'R2 (bottom)', v: <><b>{eng(r.r2, 'Ω', 3)}</b> {o.series} ±{o.tol} %</> },
      { k: 'R1 package', sub: true, v: <><b>{pkgNeed(r)}</b> {tr("min. (")}{eng(Math.max(r.pR1abs, r.pR1), 'W')}, {eng(o.vabs, 'V')})</> },
      ...(o.load === 'adc' ? [{ k: 'Cf at the pin', v: o.cf > 0 ? <><b>{eng(o.cf, 'F')}</b> C0G / X7R, ≥ {eng(Math.ceil(o.vfs * 2), 'V')}</> : 'none' as any },
        { k: 'sampling time', sub: true, v: <>≥ <b>{eng(o.cf > 0 ? r.tSettleCs * 1.2 : (r.rth + o.rsw) * o.cs * (o.bits + 1) * Math.LN2, 's')}</b></> }] : []),
      { k: 'Network ratio', v: <>R2/(R1+R2) = <b>{r.k.toFixed(5)}</b></> },
      { k: 'Worst error', v: <><b>{pct(r.errWorst / r.vNom, 2)}</b>, {(r.errWorst / r.lsb).toFixed(1)} LSB</> },
      ...(r.clampI > 0 ? [{ k: 'Pin clamp current', v: <><b>{eng(r.clampI, 'A')}</b> {tr("at")} {eng(o.vabs, 'V')}</> }] : []),
    ]} />
    <Acts><Btn onClick={copy}>{tr("Copy")}</Btn></Acts>
  </>;
  const place = (k: 'op' | 'worst' | 'sample' | 'plain') => p.place({ op: 'Place and run operating point', worst: 'Place and run worst case', sample: 'Place and run sampling', plain: 'Place circuit' }[k], ctx => placeOps(r, ctx.placeAt, k === 'worst' ? 'worst' : k === 'sample' ? 'sample' : 'op'),
    k === 'op' ? placeOpen(r) : k === 'worst' ? worstOpen(r) : k === 'sample' ? sampleOpen(r) : { view: 'schematic', note: 'Placed the divider with its source and load, and OUT probed.' });
  const apply = () => p.place('Apply to selection', ctx => { const rs = ctx.selection.filter(x => x.type === 'res'); return rs.length >= 2 ? [{ op: 'set', id: rs[0].id, key: 'r', value: r.r1 }, { op: 'set', id: rs[1].id, key: 'r', value: r.r2 }] as any : []; });
  const nRes = p.ctx.selection.filter(x => x.type === 'res').length;
  const verify = <>
    <Table left={[2]} head={['Check', 'Calculator', 'Analysis, measurement', 'Limit']} rows={[
      ['Output at Vin nominal', eng(vOutPlaced(r), 'V', 5), `Operating point, value of V(OUT)${o.load === 'adc' ? ', pin leakage placed' : ''}`, '± 0.1 %'],
      [`Worst high at ${o.tmax} °C`, eng(hotCorners(r).max, 'V', 5), `Worst case: operating point, tol on R1, R2, tc1 raising the output, temp ${o.tmax} °C`, 'every corner inside'],
      ...(o.load === 'adc' ? [['Sampled value', `${eng(sampledValue(r), 'V', 5)} (${(r.se / r.lsb).toFixed(2)} LSB low)`, `Sampling run: transient, switch (Rsw) and Cs at ${eng(o.fsamp, 'Hz')}, V(CS) at the end of the last sample`, '± 10 % of the dip']] : []),
      ['Output over Vin', `${eng(o.vinMin * r.k, 'V')} … ${eng(o.vinMax * r.k, 'V')}`, 'calculator only: a linear ratio, the operating point checks it', '–'],
    ]} />
    <Acts><Btn pri onClick={() => place('op')}>{tr("Place and run operating point")}</Btn><Btn onClick={() => place('worst')}>{tr("Place and run worst case")}</Btn>{o.load === 'adc' && <Btn onClick={() => place('sample')}>{tr("Place and run sampling")}</Btn>}<Btn onClick={() => place('plain')}>{tr("Place circuit")}</Btn><Btn disabled={nRes < 2} onClick={apply} title={tr("R1 to the first selected resistor, R2 to the second")}>{tr("Apply to selection")}</Btn></Acts>
    <Note>{tr("The ADC pin is placed as Cf and a current source for the pin leakage. The operating point shows the leakage drop through Rth. The worst case puts the tempco in the direction that raises the output, so its highest run is the worst high at T max. The sampling run adds the ADC's switch and Cs (emptied between samples) and runs to the steady state. The Monte Carlo histograms stay calculator-only (the worst case bounds them).")}</Note>
  </>;
  let panels: any;
  if (full) panels = <>
    <Card title={tr("Result")}><Tiles items={tiles(r)} /><div class="adv-scroll">{W.length ? <Warn items={W} /> : <Note>{tr("No warnings.")}</Note>}</div></Card>
    <Card title={uiText("Best {1} pairs", o.series)} scroll>{pairsTable}</Card>
    <Card title={tr("Parts")} scroll>{spec}<Acts><Btn pri onClick={() => place('op')}>{tr("Place and run operating point")}</Btn><Btn onClick={() => place('worst')}>{tr("Place and run worst case")}</Btn></Acts></Card>
    <Card title={tr("Worst case")} scroll>{cornersCard}</Card>
    <Card title={tr("Ratio error vs temperature")} fit>{plotTemp()}</Card>
    <Card title={tr("Tolerance spread (Monte Carlo)")} fit>{plotHist()}</Card>
    <Card title={tr("ADC sampling")} fit right={o.load === 'adc' ? `${(r.se / r.lsb).toFixed(2)} LSB` : undefined}>{plotSampling()}</Card>
    <Card title={tr("Error vs divider resistance")} fit>{plotTrade()}</Card>
    <Card title={tr("Checks")} scroll right={<StateWord rows={ch} />}><RowChecks rows={ch} /></Card>
  </>;
  else if (tab === 'design') panels = <>
    <Card title={tr("Result")} span={2}><Tiles items={tiles(r)} /><Warn items={W} /></Card>
    <Card title={uiText("Best {1} pairs", o.series)}>{pairsTable}</Card>
    <Card title={tr("Parts")}>{spec}</Card>
    <Card title={uiText("Checks")} span={2} right={<StateWord rows={ch} />}><RowChecks rows={ch} /></Card>
  </>;
  else if (tab === 'acc') panels = <>
    <Card title={tr("Worst case")}>{cornersCard}</Card>
    <Card title={tr("Ratio error vs temperature")}>{plotTemp(520, 230)}</Card>
    <Card title={tr("Tolerance spread (Monte Carlo)")} span={2}>{plotHist(1000, 260)}</Card>
  </>;
  else if (tab === 'adc') panels = <>
    <Card title={tr("ADC sampling")}>{plotSampling(520, 250)}</Card>
    <Card title={tr("Error vs divider resistance")}>{plotTrade(520, 250)}</Card>
    <Card title={uiText("Checks")} span={2} right={<StateWord rows={ch} />}><RowChecks rows={ch} /></Card>
  </>;
  else panels = <Card title={tr("Calculator vs simulation")} span={2}>{verify}</Card>;
  const dots: Record<string, any> = { design: cw, acc: r.errWorst / r.vNom <= o.errMax / 100 ? 'ok' : 'warn', adc: o.load !== 'adc' ? '' : r.se <= r.lsb / 2 && r.leak <= r.lsb / 2 ? 'ok' : 'warn', verify: '' };
  const tabs = [{ id: 'design', label: 'Design' }, { id: 'acc', label: 'Accuracy' }, { id: 'adc', label: 'ADC input' }, { id: 'verify', label: 'Verify in simulation' }];
  return <>{head}<AdvShell full={full} tabs={tabs.map(t => ({ ...t, status: dots[t.id] }))} tab={tab} setTab={t => set({ tab: t })} inputs={inputs} panels={panels} /></>;
}
