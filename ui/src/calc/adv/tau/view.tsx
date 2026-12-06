import { uiText, tr } from '@/locales/language';
// Time constant, Advanced view: the real step response (DC-bias C(v), leakage, source resistance) with its tolerance band,
// settling to N bits, threshold delay with its spread, current and energy in R, and the coil (L / R) with its turn-off
// clamps. Look and layout of the design mockup
import { useMemo } from 'preact/hooks';
import type { AdvViewProps } from '../../types';
import type { Op } from '../../../editor/docops';
import { AdvShell, Card, Group, F2, F3, Sub, Pills, Tiles, Checks, StateWord, Spec, Warn, Note, Table, Legend, Plot, Acts, Btn, HeadPills, type Tile } from '../kit';
import { VerifyTable, binder, rows } from '../timing/parts';
import { eng, pct, sp, range, DIEL, stdVolt, nearest, fin } from '../timing/common';
import { solveTau, cross, vFor90 } from './model';
import { placeRC, placeRL, openRC, openRL, tolOpsRC, tolOpenRC } from './place';
import { biasLeft } from '../timing/common';

const sc = (end: number) => (end > 20 ? 1 : end > 20e-3 ? 1e3 : 1e6);
const su = (k: number) => ({ 1: 's', 1e3: 'ms', 1e6: 'µs' } as Record<number, string>)[k];
const COL: Record<string, string> = { diode: '#3B82F6', zener: '#FF6B00', res: '#A783E3' };

function Wave({ r, full }: { r: any; full: boolean }) {
  const h = full ? 200 : 240;
  if (!r.rc) {
    const L = r.s.l, on = range(0, 5 * r.tau, 120).map(t => [t, r.I0 * (1 - Math.exp(-t / r.tau))] as [number, number]), t1 = 5.5 * r.tau;
    const all = on.concat([[t1, r.I0]], r.sel.pts.map(([t, i]: [number, number]) => [t + t1, i] as [number, number])), k = all[all.length - 1][0] > 2 ? 1 : 1e3;
    const band = (kk: number) => range(0, 5 * r.tau, 120).map(t => [t * k, r.I0 * (1 - Math.exp(-t / (r.tau * kk)))] as [number, number]);
    return <><Legend items={[['#FF6B00', 'coil current'], ['#888', `±${L.ltol} % L`]]} />
      <Plot fill={full} o={{ h, series: [{ pts: all.map(([t, i]) => [t * k, i] as [number, number]), c: '#FF6B00' }], fills: [{ lo: band(1 - L.ltol / 100), hi: band(1 + L.ltol / 100), c: '#888', op: 0.13 }], xl: `time (${k === 1 ? 's' : 'ms'})`, yl: 'I(L)', fx: v => String(+v.toPrecision(3)), fy: v => eng(v, 'A', 2), y0fix: 0,
        hl: [{ y: r.I0 * L.ipick / 100, c: '#22C55E', t: `pick-up ${L.ipick} %` }, { y: r.I0 * L.irel / 100, c: '#F59E0B', t: `release ${L.irel} %` }],
        vl: [{ x: r.tau * k, c: '#888', t: `τ ${eng(r.tau, 's')}` }, { x: t1 * k, c: '#EF4444', t: 'switch off', dy: 14 }] }} /></>;
  }
  const d = r.s.d, end = r.real.pts[r.real.pts.length - 1][0], k = sc(end), cut = 7 * r.tau, pick = (c: any) => c.pts.filter((p: number[]) => p[0] <= cut).map(([t, v]: number[]) => [t * k, v] as [number, number]);
  return <><Legend items={[['#FF6B00', 'real capacitor'], ['#888', 'ideal R C', true], ['#3B82F6', 'τ min to max (tolerance, temperature)']]} />
    <Plot fill={full} o={{ h, series: [{ pts: pick(r.ideal), c: '#888', dash: '4 3', w: 1.4 }, { pts: pick(r.real), c: '#FF6B00' }], fills: [{ lo: pick(r.lo), hi: pick(r.hi), c: '#3B82F6', op: 0.15 }], xl: `time (${su(k)})`, yl: 'V(C)', fx: v => String(+v.toPrecision(3)), fy: v => v.toFixed(1),
      hbands: [{ y0: d.vthMin, y1: d.vthMax, c: '#22C55E' }], hl: [{ y: d.vthTyp, c: '#22C55E', t: `threshold ${eng(d.vthTyp, 'V')}` }],
      vl: [{ x: r.tau * k, c: '#888', t: `τ ${eng(r.tau, 's')}` }, { x: r.tP[1] * k, c: '#FF6B00', t: `${d.pct} % at ${eng(r.tP[1], 's')}`, dy: 14 }] }} /></>;
}
function Settle({ r, full }: { r: any; full: boolean }) {
  const h = full ? 190 : 240;
  if (!r.rc) {
    const names: Record<string, string> = { diode: 'diode', zener: `zener ${r.s.l.vz} V`, res: `resistor ${eng(r.s.l.roff, 'Ω')}` };
    const ser = Object.entries(r.offs).map(([k, o]: [string, any]) => ({ pts: o.pts.map(([t, i]: number[]) => [t * 1e3, i] as [number, number]), c: COL[k], w: k === r.s.l.clamp ? 2.4 : 1.4 }));
    const xmax = Math.max(...Object.values(r.offs).map((o: any) => Math.min(o.tRel * 1.6, o.pts[o.pts.length - 1][0]))) * 1e3;
    return <><Legend items={Object.keys(r.offs).map(k => [COL[k], `${names[k]}: ${eng(r.offs[k].tRel, 's')}`] as [string, string])} />
      <Plot fill={full} o={{ h, series: ser, xl: 'time after switch-off (ms)', yl: 'I(L)', fx: v => String(+v.toPrecision(3)), fy: v => eng(v, 'A', 2), y0fix: 0, xr: [0, xmax], hl: [{ y: r.I0 * r.s.l.irel / 100, c: '#F59E0B', t: 'release' }] }} /></>;
  }
  const d = r.s.d, pts: [number, number][] = [], ipts: [number, number][] = [];
  for (const [t, v] of r.real.pts) if (t > 0 && t <= 16 * r.tau) pts.push([t / r.tau, Math.max(Math.abs(v - r.real.vT) / Math.abs(r.A), 1e-9)]);
  for (const x of range(0.01, 16, 200)) ipts.push([x, Math.exp(-x)]);
  const hl = [8, 10, 12, 16].map(n => ({ y: 2 ** -(n + 1), c: n === d.bits ? '#22C55E' : '#555', t: `${n} bits` }));
  return <><Legend items={[['#FF6B00', 'real error'], ['#888', 'ideal e^(−t/τ)', true], ['#22C55E', `${d.bits} bits (½ LSB)`]]} />
    <Plot fill={full} o={{ h, logy: true, series: [{ pts: ipts, c: '#888', dash: '4 3', w: 1.3 }, { pts, c: '#FF6B00' }], xl: 'time (τ)', yl: 'error / step', xr: [0, 16], yr: [1e-6, 1], fx: v => v.toFixed(0), fy: v => (v >= 0.01 ? `${+(v * 100).toPrecision(2)} %` : eng(v, '', 1)), hl, vl: [{ x: d.tav / r.tau, c: '#3B82F6', t: `available ${eng(d.tav, 's')}` }] }} /></>;
}
function Power({ r, full }: { r: any; full: boolean }) {
  const h = full ? 190 : 230;
  if (!r.rc) {
    const L = r.s.l;
    const ser = Object.entries(r.offs).map(([k, o]: [string, any]) => ({ pts: ([[0, L.vs], [0, o.vpk]] as [number, number][]).concat(o.pts.map(([t, i]: number[]) => [t * 1e3, k === 'res' ? L.vs + i * L.roff : i > 1e-9 ? o.vpk : L.vs] as [number, number])), c: COL[k], w: k === L.clamp ? 2.4 : 1.4 }));
    const xmax = Math.max(...Object.values(r.offs).map((o: any) => Math.min(o.tRel * 1.6, o.pts[o.pts.length - 1][0]))) * 1e3;
    return <><Legend items={[['#3B82F6', 'diode'], ['#FF6B00', 'zener'], ['#A783E3', 'resistor']]} />
      <Plot fill={full} o={{ h, series: ser, xl: 'time after switch-off (ms)', yl: 'V(switch)', fx: v => String(+v.toPrecision(3)), fy: v => v.toFixed(0), y0fix: 0, xr: [0, xmax], hl: [{ y: L.vsw, c: '#EF4444', t: `switch rating ${eng(L.vsw, 'V')}` }] }} /></>;
  }
  const p = r.s.p, pts: [number, number][] = [], ept: [number, number][] = [], cut = 6 * r.tau;
  let e = 0, prev: [number, number] | null = null;
  for (const [t, v] of r.real.pts) { if (t > cut) break; const i = Math.abs(r.real.vT - v) / r.real.Rt, pw = i * i * p.r; if (prev) e += (pw + prev[1]) / 2 * (t - prev[0]); prev = [t, pw]; pts.push([t * 1e3, i]); ept.push([t * 1e3, e]); }
  const emax = Math.max(...ept.map(q => q[1]), 1e-15), imax = Math.max(...pts.map(q => Math.abs(q[1])));
  return <><Legend items={[['#FF6B00', 'current'], ['#3B82F6', `energy in R (right axis, max ${eng(emax, 'J')})`, true]]} />
    <Plot fill={full} o={{ h, right: true, y2r: [0, emax * 1.1], fy2: v => eng(v, 'J', 2), series: [{ pts, c: '#FF6B00' }, { pts: ept, c: '#3B82F6', dash: '4 3', w: 1.4, y2: true }], xl: 'time (ms)', yl: 'I(R)', fx: v => String(+v.toPrecision(3)), fy: v => eng(v, 'A', 2), yr: [Math.min(0, -imax * 0.05), imax * 1.1] }} /></>;
}
function Thresh({ r, full }: { r: any; full: boolean }) {
  const h = full ? 190 : 240;
  if (!r.rc) {
    const L = r.s.l, pts = range(-40, 125, 60).map(T => [T, L.vs / (L.dcr * (1 + 0.00393 * (T - 25)) + L.rext)] as [number, number]);
    return <><Legend items={[['#FF6B00', 'coil current (copper +0.393 %/°C)']]} />
      <Plot fill={full} o={{ h, series: [{ pts, c: '#FF6B00' }], xl: 'coil temperature (°C)', yl: 'I(L)', fx: v => v.toFixed(0), fy: v => eng(v, 'A', 2), bands: [{ x0: L.tmin, x1: L.tmax, c: '#22C55E' }], hl: [{ y: r.I0 * L.ipick / 100, c: '#EF4444', t: `pick-up ${L.ipick} %` }] }} /></>;
  }
  const d = r.s.d, typ: [number, number][] = [], lo: [number, number][] = [], hi: [number, number][] = [], vmin = Math.min(r.real.v0, r.real.vT), vmax = Math.max(r.real.v0, r.real.vT);
  for (const v of range(vmin + Math.abs(r.A) * 0.02, vmax - Math.abs(r.A) * 0.02, 60)) { typ.push([v, cross(r.real.pts, v, r.up) * 1e3]); lo.push([v, cross(r.lo.pts, v, r.up) * 1e3]); hi.push([v, cross(r.hi.pts, v, r.up) * 1e3]); }
  return <><Legend items={[['#FF6B00', 'delay, nominal parts'], ['#3B82F6', 'τ min to max'], ['#22C55E', 'threshold spread']]} />
    <Plot fill={full} o={{ h, series: [{ pts: typ, c: '#FF6B00' }], fills: [{ lo, hi, c: '#3B82F6', op: 0.15 }], xl: 'threshold (V)', yl: 'delay (ms)', fx: v => v.toFixed(1), fy: v => String(+v.toPrecision(3)), y0fix: 0,
      bands: [{ x0: d.vthMin, x1: d.vthMax, c: '#22C55E' }], hl: [{ y: r.th[0] * 1e3, c: '#22C55E', t: `min ${eng(r.th[0], 's')}` }, { y: r.th[2] * 1e3, c: '#22C55E', t: `max ${eng(r.th[2], 's')}` }] }} /></>;
}
function Bias({ r, full }: { r: any; full: boolean }) {
  const p = r.s.p;
  if (!DIEL[p.diel].bias) return <Note>{DIEL[p.diel].name} {tr("keeps its capacitance with voltage (")}{DIEL[p.diel].tc} with temperature), so τ = R C holds along the whole curve. Select X7R for the DC-bias effect.</Note>;
  const pts = range(0, p.vr, 60).map(v => [v, biasLeft(v, p.vr, p.pkg) * 100] as [number, number]);
  return <><Legend items={[['#3B82F6', `${p.pkg} X7R ${p.vr} V, C left vs voltage`]]} />
    <Plot fill={full} o={{ h: full ? 190 : 200, series: [{ pts, c: '#3B82F6' }], xl: 'voltage on C (V)', yl: 'C left (%)', fx: v => String(+v.toPrecision(3)), fy: v => v.toFixed(0), yr: [0, 105], bands: [{ x0: Math.min(r.s.d.v0, r.s.d.v1), x1: Math.max(r.s.d.v0, r.s.d.v1), c: '#FF6B00' }], vl: [{ x: r.s.d.v1, c: '#FF6B00', t: `${pct(r.cEnd, 0)} at ${eng(r.s.d.v1, 'V')}` }] }} /></>;
}
function Clamps({ r }: { r: any }) {
  const L = r.s.l;
  return <><Table head={['Clamp', 'Release', 'Current to 0', 'Switch peak', 'Into clamp']} left={[0]} hl={['diode', 'zener', 'res'].indexOf(L.clamp)}
    rows={Object.entries(r.offs).map(([k, o]: [string, any]) => [k === 'diode' ? 'Diode' : k === 'zener' ? `Diode + ${L.vz} V zener` : `Resistor ${eng(L.roff, 'Ω')}`, eng(o.tRel, 's'), isFinite(o.tZero) ? eng(o.tZero, 's') : 'exponential', eng(o.vpk, 'V'), eng(r.eClamp(k), 'J')])} />
    <Note>{uiText("Release is the time for the coil current to fall to the release level. A higher clamp voltage puts more of the coil energy into the clamp, so the current stops sooner and the switch voltage is higher.")}</Note></>;
}
function Times({ r }: { r: any }) {
  if (!r.rc) { const L = r.s.l; return <Table head={['', 'Value']} left={[0]} rows={[['τ = L / (R + DCR)', eng(r.tau, 's')], ['Final current', eng(r.I0, 'A')], [`To pick-up (${L.ipick} %)`, eng(r.tOn[1], 's')], ['Stored energy ½ L I²', eng(r.E, 'J')], ['Coil current cold / hot', `${eng(r.Icold, 'A')} / ${eng(r.Ihot, 'A')}`]]} />; }
  const d = r.s.d, rs: [string, number, number][] = [['τ (63.2 %)', r.t63[0], r.t63[1]], [`${d.pct} %`, r.tP[0], r.tP[1]], ['Rise 10 to 90 %', r.tr[0], r.tr[1]], [`Settle ${d.bits} bits (½ LSB)`, r.tN[0], r.tN[1]], ['Threshold typ', NaN, r.th[1]]];
  return <><Table head={['Time to', 'Ideal R C', 'Real part', 'Diff.']} left={[0]} rows={rs.map(([a, b, c]) => [a, eng(b, 's'), eng(c, 's'), isFinite(b) && isFinite(c) ? sp(c / b - 1, 1) : '–'])} />
    <Note>{uiText("Ideal is τ = (R + Rsource) C. Real is the curve integrated with the capacitor's C(v), the leakage and the source resistance.")}</Note></>;
}

export default function View(p: AdvViewProps) {
  const { a, set, full, ctx, place, Head } = p;
  const r = useMemo(() => solveTau(a), [JSON.stringify(a)]);
  const F = binder(a, set);
  const rc = r.rc, d = a.d, P = a.p, L = a.l;
  const pick = (path: string) => (v: string) => set({ [path]: v });
  const headRight = <HeadPills groups={[
    { label: 'Circuit', value: a.head.ckt, options: [['RC', 'R C'], ['RL', 'L / R (coil)']], onChange: pick('head.ckt') },
    rc ? { label: 'Event', value: a.head.ev, options: [['charge', 'Charge'], ['discharge', 'Discharge']], onChange: pick('head.ev') } : { label: 'Turn-off clamp', value: L.clamp, options: [['diode', 'Diode'], ['zener', 'Diode + zener'], ['res', 'Resistor']], onChange: pick('l.clamp') },
  ]} />;
  const g: Record<string, any> = rc ? {
    parts: <Group key="parts" title={tr("Parts")}><F3>{F('p.r', 'R', 'kΩ', 1e3)}{F('p.c', 'C', 'µF', 1e-6)}{F('p.rs', 'Source R', 'Ω')}{F('p.rtol', 'R tol.', '±%')}{F('p.ctol', 'C tol.', '±%')}{F('p.rtc', 'R tempco', 'ppm')}</F3>
      <Sub>{tr("Capacitor")}</Sub><Pills small value={P.diel} options={[['c0g', 'C0G'], ['film', 'Film'], ['x7r', 'X7R'], ['elec', 'Electrolytic']]} onChange={pick('p.diel')} />
      {DIEL[P.diel].bias && <><Sub>{tr("Case")}</Sub><Pills small value={P.pkg} options={[['0402', '0402'], ['0603', '0603'], ['0805', '0805'], ['1206', '1206']]} onChange={pick('p.pkg')} /></>}
      <div class="adv-tm-pad" /><F2>{F('p.vr', 'C rated', 'V')}{F('p.rleak', 'Leakage R', 'MΩ', 1e6)}</F2></Group>,
    step: <Group key="step" title={uiText("Step")}><F3>{F('d.v0', 'From', 'V')}{F('d.v1', 'To', 'V')}{F('d.pct', 'Time to', '%')}{F('d.imax', 'Driver max', 'mA', 1e-3)}{F('d.prat', 'R rating', 'W')}</F3></Group>,
    thr: <Group key="thr" title={tr("Threshold and settling")}><Sub>{tr("Input threshold (Schmitt or comparator)")}</Sub><F3>{F('d.vthMin', 'Min', 'V')}{F('d.vthTyp', 'Typ', 'V')}{F('d.vthMax', 'Max', 'V')}</F3>
      <div class="adv-tm-pad" /><F3>{F('d.bits', 'Settle to', 'bits')}{F('d.tav', 'Time available', 'ms', 1e-3)}</F3><div class="adv-tm-pad" /><F3>{F('d.tmin', 'T min', '°C')}{F('d.tmax', 'T max', '°C')}</F3></Group>,
  } : {
    parts: <Group key="parts" title="Coil"><F2>{F('l.l', 'Inductance', 'mH', 1e-3)}{F('l.ltol', 'L tolerance', '±%')}{F('l.dcr', 'Coil resistance', 'Ω')}{F('l.rext', 'Series R', 'Ω')}</F2></Group>,
    drive: <Group key="drive" title={tr("Drive and clamp")}><F2>{F('l.vs', 'Supply', 'V')}{F('l.vd', 'Diode drop', 'V')}{F('l.vz', 'Zener', 'V')}{F('l.roff', 'Clamp resistor', 'Ω')}</F2></Group>,
    need: <Group key="need" title={tr("Target")}><F2>{F('l.ipick', 'Pick-up current', '%')}{F('l.irel', 'Release current', '%')}{F('l.trel', 'Release time max', 'ms', 1e-3)}{F('l.vsw', 'Switch rating', 'V')}{F('l.tmin', 'T min', '°C')}{F('l.tmax', 'T max', '°C')}</F2></Group>,
  };
  const order: Record<string, string[]> = rc ? { curve: ['parts', 'step'], settle: ['thr', 'parts'], parts: ['parts', 'step'], verify: ['parts', 'step'] } : { curve: ['parts', 'drive'], settle: ['need', 'drive'], parts: ['drive', 'need'], verify: ['parts', 'drive'] };
  const tab = ['curve', 'settle', 'parts', 'verify'].includes(a.tab) ? a.tab : 'curve';
  const inputs = full ? <>{(rc ? ['parts', 'step', 'thr'] : ['parts', 'drive', 'need']).map(k => g[k])}</> : <>{order[tab].map(k => g[k])}</>;

  const tiles = (): Tile[] => rc ? [
    { k: 'τ = R C', v: eng(r.tau, 's'), s: '(R + Rs) × C', accent: true }, { k: '63.2 % real', v: eng(r.t63[1], 's'), s: `${sp(r.t63[1] / r.tau - 1, 1)} from R C` }, { k: `${d.pct} %`, v: eng(r.tP[1], 's'), s: `ideal ${eng(r.tP[0], 's')}` }, { k: 'Threshold delay', v: eng(r.th[1], 's'), s: `${eng(r.th[0], 's')} to ${eng(r.th[2], 's')}`, accent: true },
    { k: `Settle ${d.bits} bits`, v: eng(r.tN[1], 's'), s: `${(r.tN[1] / r.tau).toFixed(1)} τ` }, { k: 'Peak current', v: eng(r.ipk, 'A'), s: `R peak ${eng(r.ppk, 'W')}` }, { k: 'Energy', v: eng(r.eR, 'J'), s: `lost in R, ${eng(r.eStored, 'J')} stored` }, { k: 'τ range', v: `${sp(r.kmin - 1, 0)} / ${sp(r.kmax - 1, 0)}`, s: 'tolerance and temperature' },
  ] : [
    { k: 'τ', v: eng(r.tau, 's'), s: `L / (DCR${L.rext ? ' + R' : ''})`, accent: true }, { k: 'Final current', v: eng(r.I0, 'A'), s: `${eng(L.vs, 'V')} / ${eng(r.R, 'Ω')}` }, { k: 'Release time', v: eng(r.sel.tRel, 's'), s: `${L.clamp} clamp, to ${L.irel} %`, accent: true }, { k: 'Switch peak', v: eng(r.sel.vpk, 'V'), s: 'supply + clamp' },
    { k: 'Stored energy', v: eng(r.E, 'J'), s: '½ L I²' }, { k: 'Pick-up time', v: eng(r.tOn[1], 's'), s: `to ${L.ipick} %` }, { k: 'Coil hot', v: eng(r.Ihot, 'A'), s: `at ${L.tmax} °C` }, { k: 'τ range', v: `±${L.ltol} %`, s: 'L tolerance' },
  ];
  const Parts = () => {
    if (!rc) {
      const o = r.sel;
      return <><Spec rows={[
        { k: 'Switch', v: <>V<sub>DS</sub> / V<sub>CE</sub> ≥ <b>{eng(stdVolt(o.vpk * 1.25), 'V')}</b>, I ≥ <b>{eng(r.I0 * 1.5, 'A')}</b></> },
        { k: 'Clamp diode', v: <>≥ <b>{eng(stdVolt(L.vs * 1.5), 'V')}</b>, ≥ <b>{eng(r.I0, 'A')}</b> {tr("pulse (1N4148 up to 200 mA, 1N4007 above)")}</> },
        ...(L.clamp === 'zener' ? [{ k: 'Zener', v: <><b>{L.vz} V</b>, ≥ <b>{eng(r.eClamp('zener') / Math.max(o.tZero, 1e-9), 'W')}</b> {tr("average during release, pulse")} {eng(r.eClamp('zener'), 'J')}</> }] : []),
        ...(L.clamp === 'res' ? [{ k: 'Clamp resistor', v: <><b>{eng(L.roff, 'Ω')}</b>{uiText(", pulse") + " "}{eng(r.eClamp('res'), 'J')}</> }] : []),
        { k: 'Supply', v: <>≥ <b>{eng(r.Icold, 'A')}</b>{" " + uiText("(coil cold)")}</> },
      ]} /></>;
    }
    return <Spec rows={[
      { k: 'R', v: <><b>{eng(nearest(P.r, 'E96'), 'Ω')}</b> E96 ±{P.rtol}{" " + uiText("%, peak") + " "}<b>{eng(r.ppk, 'W')}</b>{" " + uiText("(pulse") + " "}{eng(r.eR, 'J')})</> },
      { k: 'C', v: <><b>{eng(P.c, 'F')}</b> {DIEL[P.diel].bias ? <span class="warn">X7R</span> : DIEL[P.diel].name} ±{P.ctol} %</> },
      { k: 'Voltage rating', sub: true, v: DIEL[P.diel].bias ? <>≥ <b>{vFor90(P, Math.max(d.v0, d.v1))} V</b> ({P.pkg} {tr("X7R keeps 90 % of C)")}</> : <>≥ <b>{stdVolt(Math.max(d.v0, d.v1) * 1.5)} V</b></> },
      { k: 'Leakage', sub: true, v: <>{uiText("R leak ≥") + " "}<b>{eng(1000 * r.real.Rt, 'Ω')}</b>{" " + uiText("(0.1 % error)")}</> },
      { k: 'Driver', v: <>≥ <b>{eng(r.ipk, 'A')}</b> {tr("peak")}</> }, { k: 'For timing', v: 'C0G up to 100 nF, PP film above' },
    ]} />;
  };
  const copy = () => navigator.clipboard?.writeText(rc ? `τ ${eng(r.tau, 's')}, ${d.pct} % at ${eng(r.tP[1], 's')}, threshold delay ${eng(r.th[1], 's')}` : `L/R: τ ${eng(r.tau, 's')}, release ${eng(r.sel.tRel, 's')}, switch peak ${eng(r.sel.vpk, 'V')}`);
  const applyOps = (): Op[] => {
    const R = ctx.selection.find(x => x.type === 'res'), X = ctx.selection.find(x => x.type === (rc ? 'cap' : 'ind')), o: Op[] = [];
    if (R) o.push({ op: 'set', id: R.id, key: 'r', value: rc ? P.r : L.dcr + L.rext });
    if (X) o.push({ op: 'set', id: X.id, key: rc ? 'c' : 'l', value: rc ? P.c : L.l });
    return o;
  };
  const hasSel = ctx.selection.some(x => x.type === (rc ? 'cap' : 'ind'));
  const acts = <Acts>
      <Btn pri onClick={() => place('Place circuit and run transient', c => (rc ? placeRC(r, c) : placeRL(r, c)), rc ? openRC(r) : openRL(r))}>{tr("Place circuit and run transient")}</Btn>
      {rc && <Btn onClick={() => place('Place circuit and run tolerance analysis', c => tolOpsRC(r, c), tolOpenRC(r))}>{tr("Run tolerance analysis")}</Btn>}
      <Btn disabled={!hasSel} onClick={() => place('Apply to selected parts', () => applyOps())}>{tr("Apply to selected R and")} {rc ? 'C' : 'L'}</Btn>
    </Acts>;
  const Verify = () => <>
    <VerifyTable rows={rc
      ? [{ name: 'Rise 10 to 90 %', calc: eng(r.tr[1], 's'), range: `${eng(r.tr[1] * 0.97, 's')} to ${eng(r.tr[1] * 1.03, 's')}` }, { name: `Settling to ${d.bits} bits`, calc: eng(r.tN[1], 's'), range: 'not measured' }, { name: 'Threshold crossing', calc: eng(r.th[1], 's'), range: 'calculator only' }, { name: 'Final value (leakage)', calc: eng(r.real.vF, 'V'), range: 'not measured' }, { name: 'Spread over tolerance', calc: `${sp(r.kmin - 1, 0)} / ${sp(r.kmax - 1, 0)}`, range: 'Tolerance analysis of the rise time' }]
      : [{ name: 'Switch peak at turn-off', calc: eng(r.sel.vpk, 'V'), range: `${eng(r.sel.vpk * 0.97, 'V')} to ${eng(r.sel.vpk * 1.03, 'V')}` }, { name: 'Final current', calc: eng(r.I0, 'A'), range: 'not measured' }, { name: 'Release time', calc: eng(r.sel.tRel, 's'), range: 'not measured' }]} />
    {acts}
    <Note>{rc ? `The placed circuit is a step source with ${eng(P.rs, 'Ω')} source resistance, R, and C with rleak ${eng(P.rleak, 'Ω')}${DIEL[P.diel].bias ? ` and a cbias curve for the ${P.pkg} X7R` : ''}, both with tol. The transient measures the 10 to 90 % rise. The tolerance button runs 100 Monte Carlo boards of the rise time. The input threshold spread is a part of the receiving chip, so the delay window stays a calculator figure.` : `The placed circuit is a ${eng(L.vs, 'V')} supply, a pulse-driven switch, the coil (ind with dcr ${eng(L.dcr, 'Ω')} and dcr_tc 0.0039) and the ${L.clamp} clamp across it. The transient measures the maximum of V(SW), the switch voltage at turn-off.`}</Note>
  </>;

  const checks = rows(r.checks);
  const pickSt = (re: RegExp) => { const c = r.checks.filter((x: any) => re.test(x[0])); return c.some((x: any) => x[3] === 'bad') ? 'bad' : c.some((x: any) => x[3] === 'warn') ? 'warn' : 'ok'; };
  const dots = rc ? { curve: r.W.length ? 'warn' : 'ok', settle: pickSt(/Settled|Threshold/), parts: pickSt(/Peak|power|rating|DC bias|leakage|Source/) } : { curve: 'ok', settle: pickSt(/Release|pick-up/), parts: pickSt(/Switch|clamp/) };
  const tabs = [{ id: 'curve', label: 'Step response', status: dots.curve }, { id: 'settle', label: 'Settling and thresholds', status: dots.settle }, { id: 'parts', label: 'Parts and stress', status: dots.parts }, { id: 'verify', label: 'Verify in simulation' }] as any;
  const chk = <Card key="chk" title={tr("Checks")} span={!full && tab === 'settle' ? 2 : undefined} right={<StateWord rows={checks} />} scroll><Checks rows={checks} /></Card>;
  const resultCard = <Card title={tr("Result")} span={full ? undefined : 2} scroll={full}><Tiles items={tiles()} />{r.W.length ? <Warn items={r.W} /> : full ? <Note>{tr("No warnings.")}</Note> : null}</Card>;
  const waveT = rc ? (r.up ? 'Charge curve' : 'Discharge curve') : 'Coil current, on and off';
  let panels: any;
  if (full) panels = <>
    {resultCard}<Card title={waveT} fit><Wave r={r} full /></Card><Card title={tr("Parts")} scroll><Parts />{acts}</Card>
    {chk}<Card title={rc ? uiText("Settling error") : uiText("Current after switch-off, each clamp")} fit><Settle r={r} full /></Card><Card title={rc ? uiText("Current and energy in R") : uiText("Switch voltage at turn-off")} fit><Power r={r} full /></Card>
    <Card title={rc ? uiText("Times") : uiText("Clamps compared")} scroll>{rc ? <Times r={r} /> : <Clamps r={r} />}</Card>
    <Card title={rc ? uiText("Delay to the threshold") : uiText("Coil current vs temperature")} fit><Thresh r={r} full /></Card>
    {rc ? <Card title={tr("Capacitance vs voltage")} fit={DIEL[P.diel].bias}><Bias r={r} full /></Card> : <Card title={tr("Times")} scroll><Times r={r} /></Card>}
  </>;
  else if (tab === 'curve') panels = <>{resultCard}<Card title={waveT}><Wave r={r} full={false} /></Card><Card title={rc ? uiText("Times") : uiText("Clamps compared")}>{rc ? <Times r={r} /> : <Clamps r={r} />}</Card></>;
  else if (tab === 'settle') panels = <><Card title={rc ? uiText("Settling error") : uiText("Current after switch-off, each clamp")}><Settle r={r} full={false} /></Card><Card title={rc ? uiText("Delay to the threshold") : uiText("Coil current vs temperature")}><Thresh r={r} full={false} /></Card>{chk}</>;
  else if (tab === 'parts') panels = <><Card title={tr("Parts")}><Parts /></Card><Card title={rc ? uiText("Current and energy in R") : uiText("Switch voltage at turn-off")}><Power r={r} full={false} /></Card>{rc && <Card title={tr("Capacitance vs voltage")}><Bias r={r} full={false} /></Card>}</>;
  else panels = <Card title={tr("Calculator vs simulation")} span={2}><Verify /></Card>;
  return <><Head right={headRight} /><AdvShell full={full} tabs={tabs} tab={tab} setTab={t => set({ tab: t })} inputs={inputs} panels={panels} /></>;
}
