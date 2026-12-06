import { uiText, tr } from '@/locales/language';
// 555 timer, Advanced view: design from a target with the exact model, tolerance and drift, chip limits and output, and
// the placed check. Look and layout of the design mockup
import { useEffect, useMemo } from 'preact/hooks';
import type { AdvViewProps } from '../../types';
import type { Op } from '../../../editor/docops';
import { AdvShell, Card, Group, F2, F3, Sub, Pills, Tiles, Checks, StateWord, Spec, Warn, Note, Table, Legend, Plot, Acts, Btn, HeadPills, type Tile } from '../kit';
import { Budget, VerifyTable, binder, rows } from '../timing/parts';
import { eng, pct, sp, clamp, range, DIEL, stdVolt, fin } from '../timing/common';
import { histogram } from '../plot';
import { chipLoad, CHIPS, at555, m555, env555, simple555, solve555, wave555, type Solved555 } from './model';
import { place555, open555, tolOps555, tolOpen555 } from './place';

const hex = (c: string) => c;

function Waves({ r, full }: { r: Solved555; full: boolean }) {
  const w = useMemo(() => wave555(r), [r]);
  const vcc = r.s.sup.vnom, N = r.N;
  if (r.mono) {
    const sc = w.span > 2 ? 1 : w.span > 2e-3 ? 1e3 : 1e6, su = sc === 1 ? 's' : sc === 1e3 ? 'ms' : 'µs';
    const m = (a: [number, number][]) => a.map(q => [q[0] * sc, q[1]] as [number, number]);
    return <><Legend items={[['#FF6B00', 'Output'], ['#3B82F6', 'Capacitor'], ['#888', 'Trigger', true]]} />
      <Plot fill={full} o={{ h: full ? 200 : 230, series: [{ pts: m(w.trg), c: '#888', dash: '4 3', w: 1.3 }, { pts: m(w.out), c: '#FF6B00' }, { pts: m(w.cap), c: '#3B82F6' }], xl: `time (${su})`, yl: 'V', fx: v => String(+v.toPrecision(3)), fy: v => v.toFixed(1), yr: [-0.2, vcc * 1.12],
        hl: [{ y: N.Vth, c: '#888', t: `2/3 Vcc ${eng(N.Vth, 'V')}` }], vl: [{ x: w.marks.pulse * sc, c: '#22C55E', t: `pulse ${eng(N.tw, 's')}` }] }} /></>;
  }
  const T = N.T, sc = T > 2 ? 1 : T > 2e-3 ? 1e3 : T > 2e-6 ? 1e6 : 1e9, su = ({ 1: 's', 1e3: 'ms', 1e6: 'µs', 1e9: 'ns' } as Record<number, string>)[sc];
  const m = (a: [number, number][]) => a.map(q => [q[0] * sc, q[1]] as [number, number]);
  return <><Legend items={[['#FF6B00', 'Output'], ['#3B82F6', 'Capacitor'], ['#888', 'thresholds', true]]} />
    <Plot fill={full} o={{ h: full ? 200 : 230, series: [{ pts: m(w.out), c: '#FF6B00' }, { pts: m(w.cap), c: '#3B82F6' }], xl: `time (${su})`, yl: 'V', fx: v => String(+v.toPrecision(3)), fy: v => v.toFixed(1), yr: [-0.2, vcc * 1.12],
      hl: [{ y: N.Vth, c: '#888', t: eng(N.Vth, 'V') }, { y: N.Vtl, c: '#888', t: eng(N.Vtl, 'V') }],
      vl: [{ x: N.tH * sc, c: '#22C55E', t: `high ${eng(N.tH, 's')}` }, { x: T * sc, c: '#22C55E', t: `low ${eng(N.tL, 's')}`, dy: 14 }] }} /></>;
}
function Hist({ r, full }: { r: Solved555; full: boolean }) {
  const mc = r.mc as number[], lo = Math.min(mc[0], r.qmin / r.N.q - 1), hi = Math.max(mc[mc.length - 1], r.qmax / r.N.q - 1), acc = r.s.t.acc;
  const bins = useMemo(() => histogram(mc, 31, lo, hi), [mc, lo, hi]);
  const bars = bins.map(b => ({ x0: b.x0 * 100, x1: b.x1 * 100, y: b.y / mc.length * 100, c: '#3B82F6' }));
  return <><Legend items={[['#3B82F6', `Monte Carlo, ${mc.length} boards (nominal T, Vcc)`], ['#EF4444', 'worst case, all corners', true], ['#22C55E', `accuracy ±${acc} %`]]} />
    <Plot fill={full} o={{ h: full ? 190 : 230, series: [{ pts: [[lo * 100, 0], [hi * 100, 0]], c: 'transparent' }], bars, yr: [0, Math.max(...bars.map(b => b.y), 1e-9) * 1.15], xr: [Math.min(lo * 100, -acc) * 1.08, Math.max(hi * 100, acc) * 1.08], y0fix: 0,
      xl: `${r.mono ? 'pulse width' : 'frequency'} error (%)`, yl: '% of boards', fx: v => v.toFixed(1), fy: v => v.toFixed(1), bands: [{ x0: -acc, x1: acc, c: '#22C55E', op: 0.07 }],
      vl: [{ x: (r.qmin / r.N.q - 1) * 100, c: '#EF4444', t: sp(r.qmin / r.N.q - 1, 1) }, { x: (r.qmax / r.N.q - 1) * 100, c: '#EF4444', t: sp(r.qmax / r.N.q - 1, 1), dy: 14 }] }} /></>;
}
function VsSupply({ r, full }: { r: Solved555; full: boolean }) {
  const s = r.s, ch = r.ch, q0 = r.N.q;
  const d = useMemo(() => {
    const vs = range(ch.vmin, ch.vmax, 60), A: [number, number][] = [], B: [number, number][] = [], bl: [number, number][] = [], bh: [number, number][] = [];
    for (const v of vs) {
      const m = at555(s, r.P, { vcc: v }); A.push([v, m.stuck ? NaN : (m.q / q0 - 1) * 100]);
      if (!r.mono) { const P2 = { ...r.P, diode: !r.diode }, m2 = m555(P2, env555(s, { vcc: v })), m20 = m555(P2, env555(s)); B.push([v, m2.stuck || m20.stuck ? NaN : (m2.f / m20.f - 1) * 100]); }
      const e = s.chip.sv * Math.abs(v - s.sup.vnom); bl.push([v, -e]); bh.push([v, e]);
    }
    return { A, B, bl, bh };
  }, [r]);
  return <><Legend items={[['#FF6B00', r.mono ? 'selected' : r.diode ? 'diode across RB (selected)' : 'RA + RB (selected)'], ...(r.mono ? [] : [['#3B82F6', r.diode ? 'RA + RB' : 'diode across RB', true] as [string, string, boolean]]), ['#888', `chip spec ±${s.chip.sv} %/V`]]} />
    <Plot fill={full} o={{ h: full ? 190 : 230, series: [{ pts: d.A, c: '#FF6B00' }, ...(r.mono ? [] : [{ pts: d.B, c: '#3B82F6', dash: '5 4', w: 1.5 }])], fills: [{ lo: d.bl, hi: d.bh, c: '#888', op: 0.13 }], xl: 'supply (V)', yl: `${r.mono ? 'width' : 'f'} change (%)`, fx: v => String(+v.toPrecision(3)), fy: v => v.toFixed(1), bands: [{ x0: s.sup.vmin, x1: s.sup.vmax, c: '#22C55E' }] }} /></>;
}
function VsTemp({ r, full }: { r: Solved555; full: boolean }) {
  const s = r.s, q0 = r.N.q;
  const d = useMemo(() => {
    const parts: [number, number][] = [], lo: [number, number][] = [], hi: [number, number][] = [];
    for (const T of range(-40, 125, 66)) { const m = at555(s, r.P, { T }), e = (m.q / q0 - 1) * 100; parts.push([T, e]); const c = s.chip.tc * 1e-4 * Math.abs(T - 25); lo.push([T, e - c]); hi.push([T, e + c]); }
    return { parts, lo, hi };
  }, [r]);
  return <><Legend items={[['#FF6B00', `parts (${DIEL[s.p.diel].name}, R ${s.p.rtc} ppm/°C${r.diode ? ', diode' : ''})`], ['#888', `plus chip ±${s.chip.tc} ppm/°C`]]} />
    <Plot fill={full} o={{ h: full ? 190 : 230, series: [{ pts: d.parts, c: '#FF6B00' }], fills: [{ lo: d.lo, hi: d.hi, c: '#888', op: 0.13 }], xl: 'temperature (°C)', yl: `${r.mono ? 'width' : 'f'} change (%)`, fx: v => v.toFixed(0), fy: v => v.toFixed(1), bands: [{ x0: s.sup.tmin, x1: s.sup.tmax, c: '#22C55E' }] }} /></>;
}
function FormulaErr({ r, full, wide }: { r: Solved555; full: boolean; wide?: boolean }) {
  const s = r.s;
  const pts = useMemo(() => {
    const out: [number, number][] = [];
    for (const c of range(10e-12, 100e-6, 70, true)) { const P = { ...r.P, c }, m = m555(P, env555(s)); if (m.stuck) continue; const q = simple555(P, s.sup.vnom, s.p.vd); out.push([r.mono ? m.tw : m.f, (q.q / m.q - 1) * 100]); }
    return out;
  }, [r]);
  if (!pts.length) return <Note>{tr("Nothing to plot for these values.")}</Note>;
  const xs = pts.map(p => p[0]);
  return <><Legend items={[['#FF6B00', `${r.mono ? '1.1 R C' : '0.693 R C'} against the model, RA and RB fixed, C swept`]]} />
    <Plot fill={full} o={{ w: wide ? 1000 : 520, h: full ? 190 : wide ? 260 : 230, logx: true, series: [{ pts, c: '#FF6B00' }], xr: [Math.min(...xs), Math.max(...xs)], yr: [Math.max(-30, Math.min(-2, ...pts.map(p => p[1])) * 1.1), Math.min(30, Math.max(2, ...pts.map(p => p[1])) * 1.1)],
      xl: r.mono ? 'pulse width' : 'frequency', yl: 'formula error (%)', fx: v => eng(v, r.mono ? 's' : 'Hz', 2), fy: v => v.toFixed(0), hbands: [{ y0: -1, y1: 1, c: '#22C55E' }],
      vl: [{ x: r.N.q, c: '#22C55E', t: 'selected' }, ...(r.mono ? [] : [{ x: s.chip.fmax, c: '#EF4444', t: `${r.ch.name} limit`, dy: 14 }])] }} /></>;
}

export default function View(p: AdvViewProps) {
  const { a, set, full, ctx, place, Head } = p;
  const r = useMemo(() => solve555(a), [JSON.stringify(a)]);
  const F = binder(a, set);
  const mono = a.head.mode === 'mono', tgt = a.head.how === 'target', st = CHIPS[a.head.chip].star;
  const star = (k: string) => (st.includes(k) ? ' *' : '');
  // the capacitor the design picked is the shared C
  useEffect(() => { if (!r.dead || true) { const c = r.cUsed; if (tgt && a.t.cm === 'auto' && isFinite(c) && Math.abs(c / a.p.c - 1) > 1e-9) set({ 'p.c': c }); } }, [r.cUsed, tgt, a.t.cm]);
  const chipPatch = (patch: any) => { const s2 = { ...a, head: { ...a.head, ...patch.head }, chip: { ...a.chip }, p: { ...a.p, ...patch.p } }; chipLoad(s2); return { ...patch, chip: s2.chip, p: s2.p }; };
  const pick = (path: string) => (v: string) => set({ [path]: v });

  const headRight = <HeadPills groups={[
    { label: 'Mode', value: a.head.mode, options: [['astable', 'Astable'], ['mono', 'Monostable']], onChange: v => set(chipPatch({ head: { mode: v }, ...(v === 'mono' ? { p: { c: 100e-9 } } : {}) })) },
    { label: 'Chip', value: a.head.chip, options: [['ne555', 'NE555'], ['tlc555', 'TLC555'], ['lmc555', 'LMC555'], ['icm7555', 'ICM7555']], onChange: v => set(chipPatch({ head: { chip: v } })) },
    ...(mono ? [] : [{ label: 'Duty network', value: a.head.net, options: [['plain', 'RA + RB'], ['diode', 'Diode across RB']] as [string, string][], onChange: pick('head.net') }]),
  ]} />;

  const g = {
    tgt: <Group key="tgt" title={tr("Target")}>
      <Pills value={a.head.how} options={[['target', 'Design'], ['check', 'Check parts']]} onChange={pick('head.how')} />
      <div class="adv-tm-pad" />
      {mono ? <F2>{F('t.width', 'Pulse width', 'ms', 1e-3)}{F('t.acc', 'Accuracy', '±%')}</F2> : <F3>{F('t.f', 'Frequency', 'Hz')}{F('t.duty', 'Duty', '%')}{F('t.acc', 'Accuracy', '±%')}</F3>}
      {tgt && <><Sub>{tr("Timing capacitor")}</Sub><Pills small value={a.t.cm} options={[['auto', 'Auto (E6)'], ['fixed', 'Manual']]} onChange={pick('t.cm')} /></>}
      {tgt && r.des.ok !== false && <Note>{tr("Exact values:")} {mono ? `R ${eng(r.des.r, 'Ω')}` : `RA ${eng(r.des.ra, 'Ω')}, RB ${eng(r.des.rb, 'Ω')}`}{uiText(". Rounded to") + " "}{a.p.ser}.</Note>}
    </Group>,
    parts: <Group key="parts" title={tr("Timing parts")}>
      <F3>
        {mono ? F('p.r', 'R', 'kΩ', 1e3, tgt ? { solved: true, show: fin(r.P.r) } : {}) : <>{F('p.ra', 'RA', 'kΩ', 1e3, tgt ? { solved: true, show: fin(r.P.ra) } : {})}{F('p.rb', 'RB', 'kΩ', 1e3, tgt ? { solved: true, show: fin(r.P.rb) } : {})}</>}
        {F('p.c', 'C', 'nF', 1e-9, tgt && a.t.cm === 'auto' ? { solved: true, show: fin(r.P.c) } : {})}
      </F3>
      <div class="adv-tm-pad" /><F3>{F('p.rtol', 'R tol.', '±%')}{F('p.rtc', 'R tempco', 'ppm')}{F('p.ctol', 'C tol.', '±%')}</F3>
      <Sub>{tr("Resistor series")}</Sub><Pills small value={a.p.ser} options={[['E24', 'E24'], ['E96', 'E96']]} onChange={pick('p.ser')} />
      <Sub>{tr("Capacitor")}</Sub>
      <Pills small value={a.p.diel} options={[['c0g', 'C0G'], ['film', 'Film'], ['x7r', 'X7R'], ['elec', 'Electrolytic']]} onChange={v => set(chipPatch({ p: { diel: v, ctol: v === 'elec' ? 20 : v === 'x7r' ? 10 : 5 } }))} />
      {a.p.diel === 'elec' && <><div class="adv-tm-pad" /><F2>{F('p.leak', 'Leakage (spec max)', 'µA')}</F2></>}
      {r.diode && <><div class="adv-tm-pad" /><F2>{F('p.vd', 'Diode drop', 'V')}{F('p.vdtc', 'Drop tempco', 'mV/°C', 1e-3)}</F2></>}
    </Group>,
    sup: <Group key="sup" title={tr("Supply and temperature")}><F3>{F('sup.vmin', 'Vcc min', 'V')}{F('sup.vnom', 'Nominal', 'V')}{F('sup.vmax', 'Max', 'V')}{F('sup.tmin', 'T min', '°C')}{F('sup.tnom', 'Nominal', '°C')}{F('sup.tmax', 'T max', '°C')}</F3></Group>,
    chip: <Group key="chip" title={`Chip: ${r.ch.name} (${r.ch.tech})`}>
      <F2>{F('chip.ith', 'Threshold current max', 'nA', 1e-9)}{F('chip.ron', 'Discharge Ron' + star('ron'), 'Ω')}{F('chip.td', 'Propagation delay' + star('td'), 'ns', 1e-9)}{F('chip.err', `Timing error ${r.ch.errKind}` + star('err'), '±%')}{F('chip.tc', 'Drift' + star('tc'), 'ppm/°C')}{F('chip.sv', 'Supply sens.' + star('sv'), '%/V')}{F('chip.fmax', 'Max frequency', 'kHz', 1e3)}{F('chip.theta', 'θJA', '°C/W')}</F2>
      <Note>{tr("Values from the")} {r.ch.name} {tr("datasheet, editable. * Not in the datasheet: assumed value.")}</Note>
    </Group>,
    out: <Group key="out" title={tr("Output and load")}><F2>{F('out.iload', 'Load current (high)', 'mA', 1e-3)}{F('out.vohMin', 'VOH min', 'V')}{mono && <>{F('out.trigW', 'Trigger pulse', 'µs', 1e-6)}{F('out.trigP', 'Trigger period', 'ms', 1e-3)}</>}{r.ch.tech !== 'bipolar' && F('chip.roh', 'Output R (high)' + star('roh'), 'Ω')}</F2></Group>,
  };
  const order: Record<string, (keyof typeof g)[]> = { design: ['tgt', 'parts'], accuracy: ['parts', 'sup'], chip: ['chip', 'out', 'sup'], verify: ['tgt', 'parts'] };
  const tab = (['design', 'accuracy', 'chip', 'verify'].includes(a.tab) ? a.tab : 'design') as string;
  const inputs = full ? <>{g.tgt}{g.parts}{g.sup}{g.chip}{g.out}</> : <>{order[tab].map(k => g[k])}</>;

  const dead = r.dead;
  const N = r.N;
  const tiles = (): Tile[] => dead ? [] : r.mono ? [
    { k: 'Pulse width', v: eng(N.tw, 's'), s: 'exact, with the delay', accent: true }, { k: '1.1 R C', v: eng(r.qS, 's'), s: `${sp(r.simpleErr, 2)} from exact` },
    { k: 'Worst case', v: `${sp(r.qmin / N.q - 1, 1).replace(' %', '')} / ${sp(r.qmax / N.q - 1, 1)}`, s: `${eng(r.qmin, 's')} to ${eng(r.qmax, 's')}` }, { k: 'Spread, 99.7 %', v: `±${(r.mcSig * 300).toFixed(1)} %`, s: 'Monte Carlo, nominal T' },
    { k: 'Recovery', v: eng(r.recovery, 's'), s: 'C discharged by the switch' }, { k: 'Max trigger rate', v: eng(1 / (N.tw + r.recovery), 'Hz'), s: 'one pulse each' },
    { k: 'Supply I', v: eng(r.isup, 'A'), s: `${r.ch.name} + load` }, { k: 'R max', v: eng(r.rmax, 'Ω'), s: 'threshold current' },
  ] : [
    { k: 'Frequency', v: eng(N.f, 'Hz'), s: 'exact: delays, Ron' + (r.diode ? ', Vd' : ''), accent: true }, { k: 'Duty', v: pct(N.duty), s: `high ${eng(N.tH, 's')}, low ${eng(N.tL, 's')}` },
    { k: '0.693 R C', v: eng(r.qS, 'Hz'), s: `${sp(r.simpleErr, 2)} from exact` }, { k: 'Worst case', v: `${sp(r.qmin / N.q - 1, 1).replace(' %', '')} / ${sp(r.qmax / N.q - 1, 1)}`, s: `${eng(r.qmin, 'Hz')} to ${eng(r.qmax, 'Hz')}` },
    { k: 'Spread, 99.7 %', v: `±${(r.mcSig * 300).toFixed(1)} %`, s: 'Monte Carlo, nominal T, Vcc' }, { k: 'Duty range', v: `${(r.dmin * 100).toFixed(1)}–${pct(r.dmax)}`, s: 'all corners' },
    { k: 'Supply I', v: eng(r.isup, 'A'), s: `${r.ch.name}, RA, load` }, { k: 'RA + RB max', v: eng(r.rmax, 'Ω'), s: `threshold current ${eng(a.chip.ith, 'A')}` },
  ];
  const Corners = () => {
    const Ts = [a.sup.tmin, a.sup.tnom, a.sup.tmax], Vs = [a.sup.vmin, a.sup.vnom, a.sup.vmax];
    return <><Table head={[r.mono ? 'Width, nominal parts' : 'f and duty, nominal parts', ...Vs.map(v => `Vcc ${eng(v, 'V')}`)]} left={[0]} hl={1}
      rows={Ts.map(T => [`${T} °C`, ...Vs.map(v => { const m = at555(r.s, r.P, { T, vcc: v }); return m.stuck ? '–' : r.mono ? eng(m.q, 's') : <>{eng(m.q, 'Hz')}<span class="adv-tm-mut">{(m.duty * 100).toFixed(1)} %</span></>; })])} />
      <Note>{tr("Nominal part values, typical chip timing. The part spread is in the error budget.")}</Note></>;
  };
  const Parts = () => {
    const P = r.P, ser = a.p.ser, cmos = r.ch.tech !== 'bipolar', vcap = stdVolt(2 * a.sup.vmax);
    const why = !cmos && (N.f > 100e3 || r.rsum > r.rmax || a.sup.vmin < 4.5) ? <span class="warn adv-tm-gap">{uiText("use a CMOS part")}</span> : <span class="adv-tm-gap">{cmos ? uiText("(pA pin currents, µA supply)") : uiText("(strong output, 4.5 V up)")}</span>;
    const t = r.mono ? [['Pulse width', eng(a.t.width, 's'), eng(N.tw, 's'), sp(N.tw / a.t.width - 1, 2)]] : [['Frequency', eng(a.t.f, 'Hz'), eng(N.f, 'Hz'), sp(N.f / a.t.f - 1, 2)], ['Duty', `${a.t.duty} %`, pct(N.duty), `${(N.duty * 100 - a.t.duty).toFixed(2)} pt`]];
    return <>
      <Spec rows={[
        { k: 'Timer', v: <><b>{r.ch.name}</b>{why}</> },
        ...(r.mono ? [{ k: 'R', v: <><b>{eng(P.r, 'Ω')}</b> {ser} ±{a.p.rtol} %, {a.p.rtc} ppm/°C</> }] : [
          { k: 'RA', v: <><b>{eng(P.ra, 'Ω')}</b> {ser} ±{a.p.rtol} %, {a.p.rtc} ppm/°C</> },
          { k: 'Power while discharging', v: `${eng(a.sup.vmax ** 2 / P.ra * (1 - N.duty), 'W')} average`, sub: true },
          { k: 'RB', v: <><b>{eng(P.rb, 'Ω')}</b> {ser} ±{a.p.rtol} %</> }]),
        { k: 'Timing C', v: <><b>{eng(P.c, 'F')}</b> {a.p.diel === 'x7r' || a.p.diel === 'elec' ? <span class="warn">{DIEL[a.p.diel].name}</span> : P.c <= 10e-9 ? 'C0G' : DIEL[a.p.diel].name} ±{a.p.ctol} %, ≥ <b>{vcap} V</b></> },
        ...(r.diode ? [{ k: 'Diode across RB', v: <><b>1N4148</b>{uiText("-class, or a Schottky (smaller drop, less drift)")}</> }] : []),
        { k: 'CONT pin', v: <><b>10 nF</b> {tr("to ground")}</> },
        { k: 'Supply decoupling', v: <><b>100 nF</b> {tr("at the pins")}{cmos ? '' : <> + <b>10 µF</b>{" " + uiText("(output edge current spikes)")}</>}</> },
      ]} />
      {a.head.how === 'target' && <div class="adv-tm-pad"><Table head={[`${ser} values`, 'Target', 'Result', 'Error']} left={[0]} rows={t} /></div>}
    </>;
  };
  const copy = () => navigator.clipboard?.writeText(r.mono ? `${r.ch.name} monostable: R ${eng(r.P.r, 'Ω')}, C ${eng(r.P.c, 'F')}, width ${eng(N.tw, 's')}` : `${r.ch.name} astable: RA ${eng(r.P.ra, 'Ω')}, RB ${eng(r.P.rb, 'Ω')}, C ${eng(r.P.c, 'F')}, f ${eng(N.f, 'Hz')}, duty ${pct(N.duty)}`);
  const apply = (): Op[] => {
    const res = ctx.selection.filter(x => x.type === 'res').sort((x, y) => x.id.localeCompare(y.id)), cap = ctx.selection.filter(x => x.type === 'cap').sort((x, y) => x.id.localeCompare(y.id)), o: Op[] = [];
    if (r.mono) { if (res[0]) o.push({ op: 'set', id: res[0].id, key: 'r', value: r.P.r }); } else { if (res[0]) o.push({ op: 'set', id: res[0].id, key: 'r', value: r.P.ra }); if (res[1]) o.push({ op: 'set', id: res[1].id, key: 'r', value: r.P.rb }); }
    if (cap[0]) o.push({ op: 'set', id: cap[0].id, key: 'c', value: r.P.c });
    return o;
  };
  const hasSel = ctx.selection.some(x => x.type === 'res' || x.type === 'cap');
  const acts = <Acts>
      <Btn pri onClick={() => place('Place circuit and run transient', c => place555(r, c, false), open555(r))}>{tr("Place circuit and run transient")}</Btn>
      <Btn onClick={() => place('Place circuit and run tolerance analysis', c => tolOps555(r, c), tolOpen555(r))}>{tr("Run tolerance analysis")}</Btn>
      <Btn disabled={!hasSel} onClick={() => place('Apply to selected R and C', () => apply())}>{tr("Apply to selected R and C")}</Btn>
    </Acts>;
  const Verify = () => dead ? <Note>{tr("No timing to check: the circuit does not oscillate with these values.")}</Note> : <>
    <VerifyTable rows={[...(r.mono
      ? [{ name: 'Output frequency', calc: eng(1 / (N.tw * 5), 'Hz'), range: '±1 %' }, { name: 'Pulse width (duty of the 5 widths period)', calc: `${eng(N.tw, 's')}, duty 20 %`, range: '19.7 to 20.3 %', st: 'info' as const }]
      : [{ name: 'Frequency', calc: eng(N.f, 'Hz'), range: `${eng(N.f * 0.985, 'Hz')} to ${eng(N.f * 1.015, 'Hz')}` }, { name: 'Duty', calc: pct(N.duty), range: `${(N.duty * 100 - 1).toFixed(1)} to ${(N.duty * 100 + 1).toFixed(1)} %` }, { name: 'Capacitor peak (overshoot)', calc: eng(N.vH, 'V'), range: 'not measured' }, { name: 'Capacitor valley', calc: eng(N.vL, 'V'), range: 'not measured' }]), { name: 'Spread, Monte Carlo 99.7 %', calc: `±${(r.mcSig * 300).toFixed(1)} %`, range: `yield within ±${a.t.acc} %` }]} />
    {acts}
    <Note>{tr("The placed")} {r.ch.name} {tr("carries ithr")} {eng(a.chip.ith * r.ch.ithT / r.ch.ith, 'A')}{uiText(", rdis") + " "}{eng(a.chip.ron, 'Ω')}{uiText(", the output level and iq. The tolerance button places it with tol on R and C and runs 100 Monte Carlo boards of the output (the chip's own error is not a part and stays in the budget). The engine key tdelay carries the propagation delay (0.8.1 engine and newer), and the frequency limits are those of the model.")}</Note>
  </>;

  const WarnBox = () => <><Warn items={r.W} /></>;
  const checks = rows(r.checks);
  const checksCard = <Card key="chk" title={tr("Checks")} right={dead ? undefined : <StateWord rows={checks} />} scroll><Checks rows={checks} /></Card>;
  const budgetRows = (): [string, number, string, boolean?][] => [...r.bud.map(([x, v]: [string, number]) => [x, v, sp(v, 2)] as [string, number, string]), ['Sum (worst case, one at a time)', r.sum, `±${(r.sum * 100).toFixed(2)} %`, true], ['Root sum of squares', r.rss, `±${(r.rss * 100).toFixed(2)} %`, true]];
  const BudgetBody = () => <><Budget rows={budgetRows()} /><Note>{tr("Each line moves one item to its limit with the rest nominal. All corners at once:")} {sp(r.qmin / N.q - 1, 1)} / {sp(r.qmax / N.q - 1, 1)}.{r.ch.star.includes('err') && <> <span class="adv-tm-star">*</span> {tr("Chip error not in the current datasheet: assumed value.")}</>}</Note></>;
  const Output = () => <>
    <Tiles cols={3} items={[{ k: 'Output high', v: eng(r.voh, 'V'), s: `at ${eng(a.out.iload, 'A')} out` }, { k: 'Chip power', v: eng(r.pchip, 'W'), s: `θJA ${a.chip.theta} °C/W` }, { k: 'Junction', v: `${r.tj.toFixed(0)} °C`, s: `at ${a.sup.tmax} °C ambient` }]} />
    <Note>{r.ch.tech === 'bipolar' ? 'NE555 output high is about 1.7 V below the supply at 100 mA (TI SLFS022K). It sources and sinks up to 200 mA. Each output edge draws a supply current spike, so decouple at the pins.' : `CMOS 555 outputs are weak sources (${r.ch.name}: about ${eng(a.chip.roh, 'Ω')} high side, from VOH at IOH in the datasheet). Enough for logic and a MOSFET gate. A relay or LED string needs a transistor.`}</Note>
  </>;

  const dots = (): Record<string, '' | 'ok' | 'warn' | 'bad'> => {
    if (dead) return { design: 'bad', accuracy: 'bad', chip: 'bad', verify: '' };
    const acc = r.checks.find(c => c[0].startsWith('Worst')), chipRows = r.checks.filter(c => !c[0].startsWith('Worst') && !c[0].startsWith('Timing'));
    return { design: r.W.length ? 'warn' : 'ok', accuracy: acc ? acc[3] : 'ok', chip: chipRows.some(c => c[3] === 'bad') ? 'bad' : chipRows.some(c => c[3] === 'warn') ? 'warn' : 'ok', verify: '' };
  };
  const d = dots();
  const tabs = [{ id: 'design', label: 'Design', status: d.design }, { id: 'accuracy', label: 'Tolerance and drift', status: d.accuracy }, { id: 'chip', label: 'Chip limits and output', status: d.chip }, { id: 'verify', label: 'Verify in simulation' }] as const;
  const spanOf = (n: 2 | 3) => (full ? undefined : n);
  const deadCard = <Card key="dead" title={tr("Result")} span={full ? undefined : 2}><Warn items={r.W} /></Card>;

  let panels: any;
  if (dead) panels = deadCard;
  else if (full) panels = <>
    <Card title={tr("Result")} scroll><Tiles items={tiles()} /><div class="adv-tm-pad"><Warn items={r.W} /><Corners /></div></Card>
    <Card title={r.mono ? uiText("Trigger, V(C) and output") : uiText("V(C) and output, 2 periods")} fit><Waves r={r} full /></Card>
    <Card title={tr("Parts")} scroll><Parts />{acts}</Card>
    {checksCard}
    <Card title={r.mono ? uiText("Pulse width spread") : uiText("Frequency spread")} fit><Hist r={r} full /></Card>
    <Card title={uiText("{1} vs supply", r.mono ? 'Width' : 'Frequency')} fit><VsSupply r={r} full /></Card>
    <Card title={tr("Error budget")} scroll><BudgetBody /></Card>
    <Card title={uiText("{1} vs temperature", r.mono ? 'Width' : 'Frequency')} fit><VsTemp r={r} full /></Card>
    <Card title={tr("Formula error")} fit><FormulaErr r={r} full /></Card>
  </>;
  else if (tab === 'design') panels = <>
    <Card title={tr("Result")} span={spanOf(2)}><Tiles items={tiles()} /><Warn items={r.W} /><div class="adv-tm-pad"><Corners /></div></Card>
    <Card title={r.mono ? uiText("Trigger, V(C) and output") : uiText("V(C) and output, 2 periods")}><Waves r={r} full={false} /></Card>
    <Card title={tr("Parts")}><Parts /></Card>
  </>;
  else if (tab === 'accuracy') panels = <>
    <Card title={tr("Error budget")}><BudgetBody /></Card>
    <Card title={r.mono ? uiText("Pulse width spread") : uiText("Frequency spread")}><Hist r={r} full={false} /></Card>
    <Card title={uiText("{1} vs temperature", r.mono ? 'Width' : 'Frequency')}><VsTemp r={r} full={false} /></Card>
    <Card title={uiText("{1} vs supply", r.mono ? 'Width' : 'Frequency')}><VsSupply r={r} full={false} /></Card>
  </>;
  else if (tab === 'chip') panels = <>
    {checksCard}
    <Card title={tr("Output and chip power")}><Output /></Card>
    <Card title={tr("Formula error")} span={spanOf(2)}><FormulaErr r={r} full={false} wide /></Card>
  </>;
  else panels = <Card title={tr("Calculator vs simulation")} span={spanOf(2)}><Verify /></Card>;

  return <>
    <Head right={headRight} />
    <AdvShell full={full} tabs={tabs as any} tab={tab} setTab={t => set({ tab: t })} inputs={inputs} panels={panels} />
  </>;
}
