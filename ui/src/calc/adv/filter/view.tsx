import { uiText, tr } from '@/locales/language';
// Active filter, Advanced view (the design mockup, section 2): Sallen-Key and MFB sections, the
// response with standard parts, with the op-amp and the tolerance band, the sections, delay and step, tolerance per
// section and the order the stopband needs. Window: tabs Design, Sections, Delay and step, Tolerance, Verify in
// simulation. Full screen: nine panels in a 3 x 3 grid. The passive RC, RL and LC filters stay in the Simple view.
import { useMemo } from 'preact/hooks';
import type { AdvViewProps } from '../../types';
import { AdvShell, HeadPills, Card, Group, F3, Num, Choice, Sub, Pills, Tiles, Warn, Note, Table, Legend, Plot, Spec, Btn, Acts, StateWord, type Tile } from '../kit';
import { RowChecks, Svg } from '../analog-ui';
import { eng, pct, sgn, worstOf, db } from '../analog-lib';
import { flSolve, flChecks, flWarnings, flVerifyPoints, f3spread, stK, STAGE_NAME, COMP_ORDER, type FilterResult, type FilterState } from './model';
import { placeOps, placeOpen, stepOpen, tolOpen } from './place';
import './view.css';

const DIST: [string, string][] = [['gauss', 'Normal'], ['uniform', 'Uniform']];

function tiles(r: FilterResult): Tile[] {
  const o = r.o, gmax = Math.max(...r.gbwNeed), f3sp = f3spread(r);
  return [
    { k: 'Op-amps', v: `${r.st.length}`, s: `order ${r.n}, ${o.topo === 'sk' ? 'Sallen-Key' : 'MFB'}` },
    { k: '−3 dB, parts', v: eng(r.f3c, 'Hz'), s: `${r.low ? 'from DC gain' : 'from passband gain'} · ${sgn((r.f3c / r.f3d - 1) * 100, 2, ' %')}`, accent: true },
    { k: `At ${eng(o.fstop, 'Hz')}`, v: sgn(-r.aStop, 1, " dB"), s: `need −${o.astop} dB`, state: r.aStop < o.astop ? 'bad' : undefined },
    { k: 'GBW needed', v: eng(gmax, 'Hz'), s: `part has ${eng(o.gbw, 'Hz')}`, state: o.gbw < gmax ? 'warn' : undefined },
    r.low ? { k: 'Delay, DC', v: eng(r.gdel[0][1], 's'), s: 'group delay' } : { k: 'Ripple', v: `${Math.max(r.passMax, 0).toFixed(2)} dB`, s: 'above unity' },
    { k: 'Overshoot', v: pct(r.os, 1), s: r.low ? `1 % in ${eng(r.ts, 's')}` : 'HP step undershoot' },
    { k: '−3 dB spread', v: `±${(f3sp * 100).toFixed(1)} %`, s: `R ${o.rtol} %, C ${o.ctol} %`, state: f3sp > 0.08 ? 'warn' : undefined },
    { k: 'Passband gain', v: `${r.Kt.toPrecision(3)}`, s: r.mfb ? 'inverting sections' : 'unity sections' },
  ];
}
function blocks(r: FilterResult) {
  const n = r.st.length, W = 520, bw = Math.min(140, (W - 40) / n - 14), x0 = (W - n * (bw + 14)) / 2 + 7;
  let g = `<path d="M${x0 - 16} 35h16" stroke="#888" stroke-width="1.5"/><text x="${x0 - 18}" y="31" fill="#888" font-size="10" text-anchor="end">IN</text>`;
  r.st.forEach((s, i) => {
    const x = x0 + i * (bw + 14);
    g += `<rect x="${x}" y="8" width="${bw}" height="54" fill="none" stroke="${r.o.gbw < r.gbwNeed[i] ? '#F59E0B' : '#FF6B00'}" stroke-width="1.5"/><text x="${x + bw / 2}" y="24" fill="#fff" font-size="11" text-anchor="middle">${i + 1}. ${s.ord === 2 ? '2nd' : '1st'} order</text><text x="${x + bw / 2}" y="39" fill="#888" font-size="10.5" text-anchor="middle">f0 ${eng(s.act.f0, 'Hz')}</text><text x="${x + bw / 2}" y="53" fill="#888" font-size="10.5" text-anchor="middle">${s.ord === 2 ? 'Q ' + s.act.q.toFixed(2) : 'real pole'}</text><path d="M${x + bw} 35h${i < n - 1 ? 14 : 12}" stroke="#888" stroke-width="1.5"/>`;
  });
  return <Svg w={W} h={70} svg={g} max={560} />;
}

export default function View(p: AdvViewProps) {
  const o = p.a as FilterState, full = p.full, tab = o.tab ?? 'design';
  const key = JSON.stringify({ ...o, tab: 0 });
  const r = useMemo(() => flSolve(o), [key]);
  const set = (patch: Partial<FilterState>) => p.set(patch);
  const ch = flChecks(r), cw = worstOf(ch), W = flWarnings(r), gmax = Math.max(...r.gbwNeed);

  const head = <p.Head right={<HeadPills groups={[
    { label: 'Pass', value: o.pass, options: [['low', 'Low pass'], ['high', 'High pass']], onChange: v => set({ pass: v as any, fstop: v === 'high' ? Math.min(o.fstop, o.fc / 3) : Math.max(o.fstop, o.fc * 3) }) },
    { label: 'Build', value: o.topo, options: [['sk', 'Sallen-Key'], ['mfb', 'MFB']], onChange: v => set({ topo: v as any }) },
    { label: 'Response', value: o.apx, options: [['butter', 'Butterworth'], ['bessel', 'Bessel'], ['cheb', 'Chebyshev']], onChange: v => set({ apx: v as any }) },
  ]} />} />;
  const grpSpec = <Group key="spec" title={tr("Specification")} badge={r.aStop >= o.astop ? 'Met' : 'Not met'} badgeState={r.aStop >= o.astop ? 'ok' : 'bad'}>
    <Sub>{tr("Order")}</Sub>
    <Pills small label={tr("Order")} value={String(o.n)} options={[1, 2, 3, 4, 5, 6, 7, 8].map(k => [String(k), String(k)] as [string, string])} onChange={v => set({ n: +v })} />
    <div class="adv-fl-gap"><F3>
      <Num label={tr("Cutoff")} unit="kHz" scale={1e3} value={o.fc} onChange={x => set({ fc: x })} />
      <Num label={tr("Stop at")} unit="kHz" scale={1e3} value={o.fstop} onChange={x => set({ fstop: x })} />
      <Num label={tr("Attenuation")} unit="dB" value={o.astop} onChange={x => set({ astop: x })} />
      {o.apx === 'cheb' && <Num label="Ripple" unit="dB" value={o.ripple} onChange={x => set({ ripple: x })} />}
      {o.topo === 'mfb' && <Num label={tr("Gain")} unit="V/V" value={o.gain} onChange={x => set({ gain: x })} />}
      <Num label={tr("Input peak")} unit="V" value={o.vpk} onChange={x => set({ vpk: x })} />
    </F3></div>
    {o.apx === 'cheb' && <Choice label={tr("Cutoff at")} value={o.cnorm} options={[['edge', 'Ripple edge'], ['3db', o.pass === 'low' ? '−3 dB from DC gain' : '−3 dB from passband gain']]} onChange={v => set({ cnorm: v as any })} />}
  </Group>;
  const grpParts = <Group key="parts" title={tr("Parts")}>
    <F3><Num label={tr("R about")} unit="kΩ" scale={1e3} value={o.rlevel} onChange={x => set({ rlevel: x })} /><Num label={uiText("R tol")} unit="±%" value={o.rtol} onChange={x => set({ rtol: x })} /><Num label={tr("C tol")} unit="±%" value={o.ctol} onChange={x => set({ ctol: x })} /></F3>
    <Choice label={tr("Resistor series")} value={o.rser} options={[['E24', 'E24'], ['E96', 'E96']]} onChange={v => set({ rser: v })} />
    <Choice label={tr("Capacitor series")} value={o.cser} options={[['E6', 'E6'], ['E12', 'E12'], ['E24', 'E24']]} onChange={v => set({ cser: v })} />
    <Choice label={tr("Monte Carlo distribution")} value={o.dist} options={DIST} onChange={v => set({ dist: v })} />
  </Group>;
  const grpAmp = <Group key="amp" title="Op-amp" badge={`needs ${eng(gmax, 'Hz')}`} badgeState={o.gbw >= gmax ? 'ok' : 'warn'}>
    <F3><Num label="GBW" unit="MHz" scale={1e6} value={o.gbw} onChange={x => set({ gbw: x })} /><Num label="Aol" unit="dB" value={o.a0db} onChange={x => set({ a0db: x })} /><Num label={tr("Slew rate")} unit="V/µs" scale={1e6} value={o.sr} onChange={x => set({ sr: x })} /><Num label={tr("Ro open loop")} unit="Ω" value={o.ro} onChange={x => set({ ro: x })} /></F3>
  </Group>;
  const order: Record<string, string[]> = { design: ['spec', 'parts', 'amp'], stages: ['spec', 'amp', 'parts'], time: ['spec'], tol: ['parts', 'spec'], verify: ['spec', 'parts'] };
  const all: Record<string, any> = { spec: grpSpec, parts: grpParts, amp: grpAmp };
  const inputs = (full ? ['spec', 'parts', 'amp'] : order[tab] ?? order.design).map(k => all[k]);

  const bode = (w?: number, h = 200) => {
    const lo = Math.max(-110, Math.min(...r.gc, ...r.gr) - 3), inR = (q: [number, number]) => q[1] >= lo;
    return <><Legend items={[['#FF6B00', 'standard parts'], ['#3B82F6', `with the op-amp (${eng(o.gbw, 'Hz')}, Ro ${eng(o.ro, 'Ω')})`, true], ['#FF6B00', 'tolerance spread (band)']]} />
      <Plot fill={full} o={{ w, h, logx: true, series: [{ pts: r.FG.map((f, i) => [f, r.gr[i]] as [number, number]).filter(inR), c: '#3B82F6', w: 1.5, dash: '5 4' }, { pts: r.FG.map((f, i) => [f, r.gc[i]] as [number, number]).filter(inR), c: '#FF6B00' }],
        fills: [{ lo: r.FM.map((f, j) => [f, Math.max(r.env[j][0], lo)] as [number, number]), hi: r.FM.map((f, j) => [f, Math.max(r.env[j][1], lo)] as [number, number]), c: '#FF6B00', op: 0.22 }],
        xl: 'frequency', yl: 'dB', fx: v => eng(v, 'Hz', 2), fy: v => v.toFixed(0), yr: [lo, Math.max(3, Math.max(...r.gr, ...r.gc) + 2)],
        hl: [{ y: -3, c: '#888', t: '−3 dB' }, { y: -o.astop, c: '#EF4444', t: `−${o.astop} dB` }],
        vl: [{ x: r.f3c, c: '#22C55E', t: `−3 dB ${eng(r.f3c, 'Hz')}` }, { x: o.fstop, c: '#EF4444', t: `stop ${eng(o.fstop, 'Hz')}`, dy: 14 }] }} /></>;
  };
  const zoom = (w?: number, h = 190) => {
    const a = o.fc / 3, z = o.fc * 3, idx = r.FM.map((_, j) => j).filter(j => r.FM[j] >= a && r.FM[j] <= z);
    const pts = r.FG.map((f, i) => [f, r.gc[i]] as [number, number]).filter(q => q[0] >= a && q[0] <= z);
    const lo = idx.map(j => [r.FM[j], r.env[j][0]] as [number, number]), hi = idx.map(j => [r.FM[j], r.env[j][1]] as [number, number]);
    return <><Legend items={[['#FF6B00', 'parts as listed'], ['#FF6B00', `${r.f3s.length} tolerance runs, min to max (band)`]]} />
      <Plot fill={full} o={{ w, h, logx: true, series: [{ pts, c: '#FF6B00' }], fills: [{ lo, hi, c: '#FF6B00', op: 0.28 }], xl: 'frequency', yl: 'dB', fx: v => eng(v, 'Hz', 2), fy: v => v.toFixed(0), yr: [-15, Math.max(3, ...hi.map(q => q[1])) + 1],
        hl: [{ y: -3, c: '#888', t: '−3 dB' }], vl: [{ x: r.f3c, c: '#22C55E', t: `−3 dB ${eng(r.f3c, 'Hz')}, spread ±${(f3spread(r) * 100).toFixed(1)} %` }] }} /></>;
  };
  const delay = (w?: number, h = 190) => {
    const ys = r.gdel.map(q => q[1]), u: [number, string] = Math.max(...ys.map(Math.abs)) < 1e-3 ? [1e6, 'µs'] : [1e3, 'ms'];
    return <><Legend items={[['#FF6B00', 'group delay'], ['#888', 'fc', true]]} />
      <Plot fill={full} o={{ w, h, logx: true, series: [{ pts: r.gdel.map(q => [q[0], q[1] * u[0]] as [number, number]), c: '#FF6B00' }], xl: 'frequency', yl: `delay (${u[1]})`, fx: v => eng(v, 'Hz', 2), fy: v => String(+v.toPrecision(3)), y0fix: 0, vl: [{ x: o.fc, c: '#888', t: `fc ${eng(o.fc, 'Hz')}` }] }} /></>;
  };
  const step = (w?: number, h = 190) => {
    if (!r.step.length) return <Note>{tr("No step response for these values.")}</Note>;   // a 0 Hz cutoff left the response empty
    const u: [number, string] = r.step[r.step.length - 1][0] < 1e-3 ? [1e6, 'µs'] : [1e3, 'ms'];
    return <><Legend items={[['#FF6B00', 'step, rounded parts'], ['#888', r.low ? '±1 % band' : 'zero', true]]} />
      <Plot fill={full} o={{ w, h, series: [{ pts: r.step.map(q => [q[0] * u[0], q[1]] as [number, number]), c: '#FF6B00' }], xl: `time (${u[1]})`, yl: 'V(out) / V(in)', fx: v => String(+v.toPrecision(3)), fy: v => String(+v.toPrecision(3)),
        hbands: r.low ? [{ y0: r.final - 0.01 * Math.abs(r.final), y1: r.final + 0.01 * Math.abs(r.final), c: '#22C55E', op: 0.15 }] : [], hl: [{ y: r.final, c: '#888', t: '' }], vl: r.low && r.ts > 0 ? [{ x: r.ts * u[0], c: '#22C55E', t: `1 % at ${eng(r.ts, 's')}` }] : [] }} /></>;
  };
  const stageTable = <>
    <Table head={['#', 'Section', 'f0', 'Q', 'K', 'Parts: f0 / Q', 'GBW need', 'Peak']} rows={r.st.map((s, i) => [i + 1, STAGE_NAME[s.type], eng(s.f0, 'Hz'), s.ord === 2 ? s.q.toFixed(3) : '–', s.k.toPrecision(3), `${eng(s.act.f0, 'Hz')} / ${s.ord === 2 ? s.act.q.toFixed(3) : '–'}`,
      <span class={o.gbw < r.gbwNeed[i] ? 'warn' : ''}>{eng(r.gbwNeed[i], 'Hz', 2)}</span>, `${Math.max(0, db(r.cumPeak[i] / Math.max(Math.abs(stK(r, i)), 1e-9))).toFixed(1)} dB`])} />
    <Note>Sections run in rising Q, so a high-Q peak sees a signal already filtered. GBW need: lowest GBW that keeps the section within 0.2 dB of its ideal response from f0/10 to 2·f0, from the nodal model.</Note>
  </>;
  const sensTable = <>
    <Table head={['#', 'f0 spread', 'Q spread', 'Largest |S(Q)|', 'S(f0)']} rows={r.st.map((s, i) => {
      const big = r.sens[i].reduce((a, b) => (Math.abs(b.sq) > Math.abs(a.sq) ? b : a), { sq: 0, key: '–', sf: 0 });
      return [i + 1, `${sgn(r.spread[i].f0[0] * 100, 1)} / ${sgn(r.spread[i].f0[1] * 100, 1, ' %')}`, s.ord === 2 ? `${sgn(r.spread[i].q[0] * 100, 1)} / ${sgn(r.spread[i].q[1] * 100, 1, ' %')}` : '–', s.ord === 2 ? `${big.sq.toFixed(2)} (${big.key})` : '–', (-0.5).toFixed(2)];
    })} />
    <Note>S(Q, x) = (ΔQ/Q) / (Δx/x). Unity-gain Sallen-Key and MFB keep |S| ≤ 1. A Q spread well above the part tolerance calls for 1 % capacitors.</Note>
  </>;
  const ordersTable = <>
    <Table head={['Response', `Order for ${o.astop} dB`, `At order ${r.n}`]} hl={r.orders.findIndex(x => x.k === o.apx)} rows={r.orders.map(x => [x.t, x.n, `${x.aNow.toFixed(1)} dB`])} />
    <Note>{tr("Attenuation at")} {eng(o.fstop, 'Hz')} ({(o.pass === 'low' ? o.fstop / o.fc : o.fc / o.fstop).toFixed(2)}{" " + uiText("× fc) from the prototype poles. Bessel gives a flat delay and under 1 % overshoot at the cost of attenuation.")}</Note>
  </>;
  const copyBom = () => { try { void navigator.clipboard?.writeText([...r.st.map((s, i) => `${i + 1}. ${STAGE_NAME[s.type]}: ${COMP_ORDER.filter(k => k in s.comps).map(k => `${k} ${eng(s.comps[k]!, k[0] === 'R' ? 'Ω' : 'F', 3)}`).join(', ')}`), `Op-amps × ${r.st.length}: GBW ≥ ${eng(gmax, 'Hz')}, SR ≥ ${eng(r.srNeed * 1.5, 'V/s')}`].join('\n')); } catch { /* no clipboard */ } };
  const bom = <>
    <Spec rows={[...r.st.map((s, i) => ({ k: `${i + 1}. ${STAGE_NAME[s.type]}`, v: <>{COMP_ORDER.filter(k => k in s.comps).map((k, j) => <>{j ? ' · ' : ''}{k} <b>{eng(s.comps[k]!, k[0] === 'R' ? 'Ω' : 'F', k[0] === 'R' ? 3 : 2)}</b></>)}</> })),
      { k: 'Resistors', v: `${o.rser}, ±${o.rtol} %, thin film` }, { k: 'Capacitors', v: `${o.cser}, ±${o.ctol} %, C0G / NP0 (or film)` },
      { k: `Op-amps × ${r.st.length}`, v: <>{uiText("GBW ≥") + " "}<b>{eng(gmax, 'Hz')}</b>{uiText(", SR ≥") + " "}<b>{eng(r.srNeed * 1.5, 'V/s')}</b></> }]} />
    <Acts><Btn onClick={copyBom}>{tr("Copy BOM")}</Btn></Acts>
  </>;
  const v = flVerifyPoints(r);
  const place = (k: 'ac' | 'step' | 'tol' | 'plain') => p.place({ ac: 'Place and run AC', step: 'Place and run step', tol: 'Place and run Monte Carlo', plain: 'Place circuit' }[k], ctx => placeOps(r, ctx.placeAt, k === 'step' ? 'step' : k === 'tol' ? 'tol' : 'sin'),
    k === 'ac' ? placeOpen(r) : k === 'step' ? stepOpen(r) : k === 'tol' ? tolOpen(r) : { view: 'schematic', note: `Placed ${r.st.length} op-amp sections with V_FL, IN and OUT probed.` });
  const verify = <>
    <Table left={[2]} head={['Check', 'Calculator', 'Analysis, measurement', 'Limit']} rows={[
      ['−3 dB point', eng(r.f3r, 'Hz'), r.low ? 'AC, bw3db of V(OUT)' : `AC, gain of V(OUT) at ${eng(r.f3r, 'Hz')}: ${v.g3.toFixed(2)} dB`, r.low ? '± 1 %' : '± 0.15 dB'],
      ['Passband gain', `${v.gRef.toFixed(2)} dB`, `AC, gain at ${eng(v.fRef, 'Hz')}`, '± 0.1 dB'],
      ['Stopband', `${v.gStop.toFixed(1)} dB`, `AC, gain at ${eng(o.fstop, 'Hz')}`, '± 0.5 dB'],
      ...(r.low ? [['Step overshoot', pct(r.os, 1), 'Step run: transient, overshoot of V(OUT), 1 V step', '± 1 point'], ['Settling to 1 %', eng(r.ts, 's'), 'Step run: transient, settling of V(OUT), band 1 %', '± 5 %']]
        : [[stepOpen(r).measurements![0].name, `${(((stepOpen(r).measurements![0].min ?? 0) + (stepOpen(r).measurements![0].max ?? 0)) / 2).toFixed(3)} V`, 'Step run: transient, extreme of V(OUT) after the edge', '± 3 % of the gain']]),
      [r.low ? '−3 dB spread' : 'Gain at −3 dB, spread', `±${(f3spread(r) * 100).toFixed(1)} %`, `Monte Carlo: 200 AC runs, tol ${o.rtol} % on every R, ${o.ctol} % on every C`, 'inside the calculator band'],
    ]} />
    <Acts><Btn pri onClick={() => place('ac')}>{tr("Place and run AC")}</Btn><Btn onClick={() => place('step')}>{tr("Place and run step")}</Btn><Btn onClick={() => place('tol')}>{tr("Place and run Monte Carlo")}</Btn><Btn onClick={() => place('plain')}>{tr("Place circuit")}</Btn></Acts>
    <Note>The placed chain uses an op-amp with this GBW, Aol and Ro. The calculator's values with the op-amp come from one nodal analysis of the whole chain, so each section loads the one before it. The AC run gives the blue dashed curve. The step run uses a 1 V step through the same chain. The Monte Carlo repeats the AC run with the setup it stores in the AC tab. The group delay and the sensitivities stay calculator-only.</Note>
  </>;

  let panels: any;
  if (full) panels = <>
    <Card title={tr("Result")}><Tiles items={tiles(r)} /><div class="adv-scroll">{blocks(r)}<Warn items={W} /></div></Card>
    <Card title={tr("Response")} fit>{bode()}</Card>
    <Card title={tr("Bill of materials")} scroll>{bom}<Acts><Btn pri onClick={() => place('ac')}>{tr("Place and run AC")}</Btn><Btn onClick={() => place('step')}>{tr("Place and run step")}</Btn></Acts></Card>
    <Card title={tr("Sections")} scroll>{stageTable}{sensTable}</Card>
    <Card title={tr("Group delay")} fit>{delay()}</Card>
    <Card title={tr("Checks")} scroll right={<StateWord rows={ch} />}><RowChecks rows={ch} /></Card>
    <Card title={tr("Step response")} fit right={`overshoot ${pct(r.os, 1)}`}>{step()}</Card>
    <Card title={tr("Tolerance, passband edge")} fit>{zoom()}</Card>
    <Card title={tr("Order vs stopband")} scroll>{ordersTable}</Card>
  </>;
  else if (tab === 'design') panels = <>
    <Card title={tr("Result")} span={2}><Tiles items={tiles(r)} />{blocks(r)}<Warn items={W} /></Card>
    <Card title={tr("Response")} span={2}>{bode(1000, 260)}</Card>
    <Card title={tr("Bill of materials")}>{bom}</Card>
    <Card title={tr("Checks")} right={<StateWord rows={ch} />}><RowChecks rows={ch} /></Card>
  </>;
  else if (tab === 'stages') panels = <><Card title={tr("Sections")} span={2}>{stageTable}</Card><Card title={tr("Tolerance per section")}>{sensTable}</Card><Card title={tr("Order vs stopband")}>{ordersTable}</Card></>;
  else if (tab === 'time') panels = <><Card title={tr("Group delay")} span={2}>{delay(1000, 250)}</Card><Card title={tr("Step response")} span={2} right={`overshoot ${pct(r.os, 1)}`}>{step(1000, 250)}</Card></>;
  else if (tab === 'tol') panels = <><Card title={tr("Tolerance, passband edge")} span={2}>{zoom(1000, 300)}</Card><Card title={tr("Tolerance per section")} span={2}>{sensTable}</Card></>;
  else panels = <Card title={tr("Calculator vs simulation")} span={2}>{verify}</Card>;
  const dots: Record<string, any> = { design: cw, stages: o.gbw >= gmax ? 'ok' : 'warn', time: '', tol: f3spread(r) < 0.03 ? 'ok' : 'warn', verify: '' };
  const tabs = [{ id: 'design', label: 'Design' }, { id: 'stages', label: 'Sections' }, { id: 'time', label: 'Delay and step' }, { id: 'tol', label: 'Tolerance' }, { id: 'verify', label: 'Verify in simulation' }];
  return <>{head}<AdvShell full={full} tabs={tabs.map(t => ({ ...t, status: dots[t.id] }))} tab={tab} setTab={t => set({ tab: t })} inputs={inputs} panels={panels} /></>;
}
