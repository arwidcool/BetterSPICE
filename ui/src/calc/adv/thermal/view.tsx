import { uiText, tr } from '@/locales/language';
// Heatsink and junction, Advanced view (0.8.1). Layout of the design mockup (Heatsink and junction).
import { useMemo, useState } from 'preact/hooks';
import type { AdvViewProps } from '../../types';
import { AdvShell, Card, Group, F2, F3, Sub, Num, Text, Check, Tiles, Checks, Spec, Warn, Note, Table, Legend, Plot, Btn, Acts, HeadPills, StateWord, Pills, StackBar, Icon, type Tile, type CheckRow } from '../kit';
import { eng, pct, clamp } from '../plot';
import { VerifyTable } from '../pcbui';
import { thSolveAll, PKGT, TIMS, KCU, degC, pkgPatch, mountPatch, timPatch, thetaKeys, SELFHEAT_TYPE, type Row } from './model';
import { thOps, thVerify, thOpen } from './place';
import '../parts.css';

const n1 = (v: number, d = 1) => (isFinite(v) ? v.toFixed(d) : '–');
const st3 = (st: string) => (st === 'ok' ? 'ok' : st === 'warn' ? 'warn' : 'bad') as 'ok' | 'warn' | 'bad';

function tiles(r: any): Tile[] {
  const T = r.T, s = r.s, m = T.mount;
  return [
    { k: r.pulsed ? 'Tj peak' : 'Tj', v: degC(r.tj), s: `limit ${T.tjDes} °C (max ${T.tjMax})`, accent: r.tj <= T.tjDes, state: r.tj > T.tjMax ? 'bad' : r.tj > T.tjDes ? 'warn' : undefined },
    { k: 'Case Tc', v: isFinite(r.tc) ? degC(r.tc) : '–', s: r.pulsed ? 'average power' : `θJC ${r.rjc.toFixed(2)} °C/W` },
    { k: m === 'sink' ? 'Heatsink' : m === 'pcb' ? 'Board under part' : 'Inside ambient', v: degC(m === 'air' ? r.tain : s.ts), s: m === 'sink' ? `${eng(r.pAvg + r.pOth, 'W')} into θSA ${s.th.toFixed(2)}` : m === 'pcb' ? `θ board ${s.th.toFixed(1)} °C/W` : `${T.ta} °C + ${T.rise} °C enclosure` },
    { k: 'P limit', v: eng(r.pLim, 'W'), s: `continuous, Tj ${T.tjDes} °C at ${T.ta} °C` },
    m === 'sink' ? { k: 'θSA needed', v: `${r.need.rsa > 0 ? r.need.rsa.toFixed(2) : '–'} °C/W`, s: r.need.rsa > 0 ? (T.cool === 'forced' ? `in ${T.v} m/s air` : `= ${r.need.r75.toFixed(2)} °C/W in the catalogue (ΔT 75)`) : 'not possible: lower θJC + θCS', accent: r.need.rsa > 0, state: r.need.rsa > 0 ? undefined : 'bad' }
      : m === 'pcb' ? { k: 'Copper needed', v: isFinite(r.need.a2) ? `${(r.need.a2 * 1e4).toFixed(1)} cm²` : '> 100 cm²', s: `2 oz, ${T.layers} layers · 1 oz: ${isFinite(r.need.a1) ? (r.need.a1 * 1e4).toFixed(1) + ' cm²' : 'not enough'}`, accent: isFinite(r.need.a2), state: isFinite(r.need.a2) ? undefined : 'bad' }
      : { k: 'θJA used', v: `${T.rja} °C/W`, s: 'datasheet, free air' },
    { k: 'Total θ', v: `${((r.tj - r.tain) / Math.max(r.pAvg, 1e-9)).toFixed(2)} °C/W`, s: r.pulsed ? 'peak rise / average power' : 'junction to inside ambient' },
    r.pulsed ? { k: 'Swing', v: `${(r.tjPk - r.tjLo).toFixed(1)} °C`, s: `${eng(T.ppk, 'W')}, ${eng(T.tp, 's')} every ${eng(T.per, 's')}` } : { k: 'Warm-up', v: eng(r.tauMount, 's'), s: `${m === 'sink' ? 'heatsink' : m === 'pcb' ? 'board' : 'package'} time constant` },
    m === 'pcb' ? { k: 'Vias', v: `${T.vias} × ${eng(T.drill, 'm')}`, s: `${(r.K.viaR() / Math.max(T.vias, 1)).toFixed(0)} °C/W together` } : { k: 'θCS', v: m === 'sink' ? `${r.rcs.toFixed(2)} °C/W` : '–', s: m === 'sink' ? `${r.K.TIMN(T.tim).n}, ${(T.timA * 1e4).toFixed(2)} cm²` : 'no interface' },
  ];
}
function Ladder({ r }: { r: any }) {
  const T = r.T, s = r.s, parts: { v: number; c: string; t: string; s?: string }[] = [{ v: r.tain - T.ta, c: '#555', t: 'enclosure', s: `+${(r.tain - T.ta).toFixed(1)}` }];
  if (T.mount === 'sink') parts.push({ v: r.pOth * s.th, c: '#2c4a7a', t: 'other parts', s: `+${(r.pOth * s.th).toFixed(1)}` }, { v: s.ts - r.tain - r.pOth * s.th, c: '#3B82F6', t: 'heatsink', s: `+${(s.ts - r.tain - r.pOth * s.th).toFixed(1)}` }, { v: r.tc - s.ts, c: '#FFE14D', t: 'interface', s: `+${(r.tc - s.ts).toFixed(1)}` }, { v: s.tj - r.tc, c: '#FF6B00', t: 'junction-case', s: `+${(s.tj - r.tc).toFixed(1)}` });
  else if (T.mount === 'pcb') parts.push({ v: s.ts - r.tain, c: '#3B82F6', t: 'board', s: `+${(s.ts - r.tain).toFixed(1)}` }, { v: s.tj - s.ts, c: '#FF6B00', t: 'junction-case', s: `+${(s.tj - s.ts).toFixed(1)}` });
  else parts.push({ v: s.tj - r.tain, c: '#FF6B00', t: 'junction-ambient', s: `+${(s.tj - r.tain).toFixed(1)}` });
  if (r.pulsed) parts.push({ v: r.tjPk - s.tj, c: '#EF4444', t: 'pulse peak', s: `+${(r.tjPk - s.tj).toFixed(1)}` });
  return <><StackBar parts={parts.filter(p => p.v > 0.05)} list /><Note>{uiText("Rise above") + " "}{T.ta}{" " + uiText("°C outside, in °C. Tj") + " "}{r.tj.toFixed(0)}{" " + uiText("°C against design") + " "}{T.tjDes}{" " + uiText("°C and maximum") + " "}{T.tjMax} °C.</Note></>;
}
function zthPlot(r: any, fill: boolean) {
  const T = r.T, K = r.K, st = T.fos, Ds = [0.5, 0.2, 0.1, 0.05, 0.02, 0.01, 0], cols = ['#EF4444', '#FF6B00', '#F59E0B', '#FFE14D', '#22C55E', '#3B82F6', '#A783E3'];
  const ser = Ds.map((D, i) => { const pts: [number, number][] = []; for (let k = 0; k <= 70; k++) { const tp = 1e-6 * Math.pow(1e7, k / 70); pts.push([tp, D ? K.zPer(st, tp, tp / D) : K.zSum(st, tp)]); } return { pts, c: cols[i], w: D === 0 ? 2 : 1.3 }; });
  const D = r.D, zop = D < 1 ? K.zPer(st, T.tp, T.per) : r.rjc;
  return <><Legend items={Ds.map((d, i) => [cols[i], d ? `D ${d}` : 'single'] as [string, string])} />
    <Plot fill={fill} o={{ series: ser, logx: true, logy: true, xr: [1e-6, 10], yr: [Math.max(1e-3, K.zSum(st, 1e-6) * 0.8), r.rjc * 1.6], xl: 'pulse width tp (s)', yl: 'Zth j-c (°C/W)', fx: v => eng(v, 's', 1), fy: v => String(+v.toPrecision(2)), pts: [{ x: T.tp, y: zop, c: '#fff', t: `tp ${eng(T.tp, 's')}, D ${D.toFixed(2)}: ${zop.toFixed(3)} °C/W`, left: T.tp > 1e-2 }], hl: [{ y: r.rjc, c: '#888', t: `θJC ${r.rjc.toFixed(2)}` }] }} /></>;
}
function heatPlot(r: any, fill: boolean) {
  const T = r.T;
  if (r.pulsed) {
    const st = r.stages, P = T.ppk, per = T.per, tp = T.tp, mins = st.map((s: any) => s.r * P * (1 - Math.exp(-tp / s.t)) * Math.exp(-(per - tp) / s.t) / (1 - Math.exp(-per / s.t))), pts: [number, number][] = [];
    for (let k = 0; k <= 360; k++) { const t = 3 * per * k / 360, tt = t % per; let v = r.base; st.forEach((s: any, i: number) => { const pk = s.r * P * (1 - Math.exp(-tp / s.t)) + mins[i] * Math.exp(-tp / s.t); v += tt < tp ? s.r * P * (1 - Math.exp(-tt / s.t)) + mins[i] * Math.exp(-tt / s.t) : pk * Math.exp(-(tt - tp) / s.t); }); pts.push([t * 1e3, v]); }
    const ys = pts.map(p => p[1]);
    return <><Legend items={[['#FF6B00', 'junction, periodic steady state'], ['#888', 'average', true]]} />
      <Plot fill={fill} o={{ series: [{ pts, c: '#FF6B00' }], xl: 'time (ms)', yl: 'Tj (°C)', fx: v => String(+v.toPrecision(3)), fy: v => v.toFixed(0), yr: [Math.min(...ys) - 4, Math.max(...ys, T.tjDes) + 5], hl: [{ y: r.s.tj, c: '#888', t: `average ${r.s.tj.toFixed(0)} °C` }, { y: T.tjDes, c: '#F59E0B', t: `limit ${T.tjDes} °C` }] }} /></>;
  }
  const st = r.stages, P = r.pAvg, nF = T.fos.length, tj: [number, number][] = [], tc: [number, number][] = [], ts: [number, number][] = [];
  for (let k = 0; k <= 90; k++) { const t = 1e-5 * Math.pow(10, 9 * k / 90); let a = r.tain, b = r.tain, c = r.tain; st.forEach((s: any, i: number) => { const pp = (T.mount === 'sink' && i === st.length - 1) ? P + r.pOth : P; const dv = pp * s.r * (1 - Math.exp(-t / s.t)); a += dv; if (i >= nF) b += dv; if (i === st.length - 1 && T.mount !== 'air') c += dv; }); tj.push([t, a]); tc.push([t, b]); ts.push([t, c]); }
  return <><Legend items={[['#FF6B00', 'junction'], ['#FFE14D', 'case'], ['#3B82F6', T.mount === 'pcb' ? 'board' : 'heatsink']]} />
    <Plot fill={fill} o={{ series: [{ pts: tj, c: '#FF6B00' }, { pts: tc, c: '#FFE14D', w: 1.5 }, ...(T.mount !== 'air' ? [{ pts: ts, c: '#3B82F6', w: 1.5 }] : [])], logx: true, xl: 'time after switch-on (s)', yl: 'T (°C)', fx: v => eng(v, 's', 1), fy: v => v.toFixed(0), hl: [{ y: T.tjDes, c: '#F59E0B', t: `limit ${T.tjDes} °C` }], vl: [{ x: r.tauMount, c: '#3B82F6', t: `τ ${eng(r.tauMount, 's')}` }] }} /></>;
}
function mountPlot(r: any, fill: boolean) {
  const T = r.T, K = r.K;
  if (T.mount === 'sink') {
    if (T.cool === 'forced') {
      const pts: [number, number][] = []; for (let k = 0; k <= 40; k++) { const v = 0.5 + 5.5 * k / 40; pts.push([v, T.rv * Math.pow(T.vref / v, 0.5)]); }
      const nat = K.sinkTheta(r.pAvg + r.pOth, 'nat');
      return <><Legend items={[['#3B82F6', 'θSA vs air speed, scaled from the datasheet point']]} />
        <Plot fill={fill} o={{ series: [{ pts, c: '#3B82F6' }], xl: 'air speed (m/s)', yl: 'θSA (°C/W)', fx: v => v.toFixed(1), fy: v => v.toFixed(1), yr: [0, Math.max(pts[0][1], r.need.rsa > 0 ? r.need.rsa : 0, nat) * 1.15], hl: [{ y: r.need.rsa, c: '#22C55E', t: `needed ≤ ${r.need.rsa.toFixed(2)}` }, { y: nat, c: '#888', t: 'natural air' }], vl: [{ x: T.v, c: '#FF6B00', t: `${T.v} m/s` }, ...(isFinite(r.need.vFor) && r.need.vFor >= 0.5 && r.need.vFor < 6 ? [{ x: r.need.vFor, c: '#22C55E', t: `≥ ${r.need.vFor.toFixed(1)} m/s`, dy: 14 }] : [])] }} /></>;
    }
    const pts: [number, number][] = []; for (let k = 0; k <= 40; k++) { const dT = 10 + 90 * k / 40; pts.push([dT, T.r75 * Math.pow(75 / dT, 0.25)]); }
    const dT = (r.pAvg + r.pOth) * r.s.th;
    return <><Legend items={[['#3B82F6', `θSA, natural convection (${T.r75} °C/W at ΔT 75)`]]} />
      <Plot fill={fill} o={{ series: [{ pts, c: '#3B82F6' }], xl: 'heatsink rise ΔT (°C)', yl: 'θSA (°C/W)', fx: v => v.toFixed(0), fy: v => v.toFixed(1), pts: [{ x: dT, y: r.s.th, c: '#FF6B00', t: `${r.s.th.toFixed(2)} °C/W at ΔT ${dT.toFixed(0)} °C` }], hl: [{ y: r.need.rsa, c: '#22C55E', t: `needed ≤ ${r.need.rsa.toFixed(2)}` }], vl: [{ x: 75, c: '#555', t: 'catalogue' }] }} /></>;
  }
  if (T.mount === 'pcb') {
    const mk = (oz: number, vias: number) => { const pts: [number, number][] = []; for (let k = 0; k <= 30; k++) { const A = 0.5e-4 * Math.pow(100, k / 30); pts.push([A * 1e4, r.rjc + K.boardTheta(r.pAvg, r.tain, A, oz, T.layers, vias).th]); } return pts; };
    return <><Legend items={[['#FF6B00', '2 oz'], ['#3B82F6', '1 oz'], ['#888', '2 oz, no vias', true]]} />
      <Plot fill={fill} o={{ logx: true, series: [{ pts: mk(2, T.vias), c: '#FF6B00' }, { pts: mk(1, T.vias), c: '#3B82F6' }, ...(T.layers > 1 ? [{ pts: mk(2, 0), c: '#888', dash: '4 3', w: 1.3 }] : [])], xl: `copper area per layer, ${T.layers} layer${T.layers > 1 ? 's' : ''} (cm²)`, yl: 'θJA (°C/W)', fx: v => String(+v.toPrecision(2)), fy: v => v.toFixed(0), y0fix: 0, pts: [{ x: T.pcbA * 1e4, y: r.rjc + r.s.th, c: '#fff', t: `${(r.rjc + r.s.th).toFixed(0)} °C/W` }], hl: [{ y: r.need.thb + r.rjc, c: '#22C55E', t: `needed ≤ ${(r.need.thb + r.rjc).toFixed(0)}` }] }} /></>;
  }
  return <><Table head={['Package', 'θJA free air / min pad', 'Power at Tj ' + T.tjDes]} left={[0]} hl={Object.keys(PKGT).indexOf(T.pkg)} rows={Object.entries(PKGT).map(([k, p]) => [k, `${p.rja} °C/W`, eng((T.tjDes - r.tain) / p.rja, 'W')])} /><Note>Typical datasheet values. Enter the part's own θJA.</Note></>;
}
function deratePlot(r: any, fill: boolean) {
  const T = r.T, K = r.K, pd: [number, number][] = [], pm: [number, number][] = [];
  for (let k = 0; k <= 40; k++) { const ta = -40 + (T.tjMax + 10) * k / 40, f = (lim: number) => { let lo = 0, hi = 2000; for (let q = 0; q < 34; q++) { const m = (lo + hi) / 2; if (K.tjOf(m, ta + T.rise).tj > lim) hi = m; else lo = m; } return lo; }; pd.push([ta, f(T.tjDes)]); pm.push([ta, f(T.tjMax)]); }
  return <><Legend items={[['#FF6B00', `Tj ${T.tjDes} °C (design)`], ['#EF4444', `Tj ${T.tjMax} °C (max)`, true]]} />
    <Plot fill={fill} o={{ series: [{ pts: pd, c: '#FF6B00' }, { pts: pm, c: '#EF4444', dash: '5 4', w: 1.5 }], xl: 'outside ambient (°C)', yl: 'power (W)', fx: v => v.toFixed(0), fy: v => eng(v, 'W', 2), yr: [0, Math.max(r.pAvg, ...pm.map(p => p[1])) * 1.12], pts: [{ x: T.ta, y: r.pAvg, c: r.pAvg <= r.pLim ? '#22C55E' : '#EF4444', t: `${eng(r.pAvg, 'W')} at ${T.ta} °C` }] }} /></>;
}
function Tim({ r }: { r: any }) {
  const T = r.T, K = r.K;
  if (T.mount === 'air') return <><Table head={['Interface', 'Thick', 'θCS', 'Insulates']} left={[0]} rows={Object.entries(TIMS).map(([, m]: any) => [m.n, `${(m.t * 1e6).toFixed(0)} µm`, `${K.rcsOf('grease', m.t, m.k).toFixed(2)} °C/W`, m.ins ? 'yes' : 'no'])} /><Note>{uiText("No interface in free air. θCS of each material for a") + " "}{T.pkg} {tr("on a heatsink,")} {(T.timA * 1e4).toFixed(2)}{" " + uiText("cm² contact.")}</Note></>;
  if (T.mount !== 'sink') return <Note>{tr("Tab soldered to the copper, no interface.")} {T.vias}{" " + uiText("thermal vias of") + " "}{eng(T.drill, 'm')}, {K.viaR().toFixed(0)}{" " + uiText("°C/W each, connect the pad to the lower layers.")}</Note>;
  const rows = Object.entries(TIMS).map(([k, m]: any) => { const rc = K.rcsOf(k, m.t, m.k), tj = T.ta + T.rise + (r.pAvg + r.pOth) * r.s.th + r.pAvg * (rc + r.rjc + (r.s.rsp || 0)); return [m.n + (k === T.tim ? ' ●' : ''), `${(m.t * 1e6).toFixed(0)} µm`, `${rc.toFixed(2)} °C/W`, degC(tj), m.ins ? 'yes' : 'no']; });
  const sp = K.spreadR(T.timA, T.bw * T.bl, T.bt, 200, r.s.th);
  return <><Table head={['Interface', 'Thick', 'θCS', 'Tj', 'Insulates']} left={[0]} hl={Object.keys(TIMS).indexOf(T.tim)} rows={rows} /><Note>{uiText("θCS = t / (k A) + contact resistance, A =") + " "}{(T.timA * 1e4).toFixed(2)}{" " + uiText("cm². Spreading into a") + " "}{(T.bw * 1e3).toFixed(0)} × {(T.bl * 1e3).toFixed(0)} × {(T.bt * 1e3).toFixed(0)} {tr("mm base:")} {sp.avg.toFixed(2)}{" " + uiText("°C/W average,") + " "}{sp.max.toFixed(2)} {tr("at the centre (")}{T.spread === 'on' ? uiText("added") : uiText("not added: catalogue θSA measured with this package")}).</Note></>;
}
function Options({ r }: { r: any }) {
  const T = r.T, K = r.K, P = r.pAvg, ta = r.tain, base = r.rjc + r.s.th, bt = (A: number, oz = T.oz, ly = T.layers, v = T.vias) => K.boardTheta(P, ta, A, oz, ly, v).th;
  const mk = (n: string, th: number) => [n, `${th.toFixed(1)} °C/W`, degC(ta + P * th), `${th - base >= 0 ? '+' : '−'}${Math.abs(th - base).toFixed(1)}`];
  const rows = [mk('As entered', base), mk('Copper ×2', r.rjc + bt(T.pcbA * 2)), mk(T.oz === 2 ? '1 oz' : '2 oz', r.rjc + bt(T.pcbA, T.oz === 2 ? 1 : 2)), mk(T.layers === 4 ? '2 layers' : '4 layers (inner planes)', r.rjc + bt(T.pcbA, T.oz, T.layers === 4 ? 2 : 4)), mk('No thermal vias', r.rjc + bt(T.pcbA, T.oz, T.layers, 0)), mk('25 vias', r.rjc + bt(T.pcbA, T.oz, T.layers, 25))];
  return <><Table head={['Change', 'θJA', 'Tj', 'Δθ']} left={[0]} hl={0} rows={rows} /><Note>{tr("Each row changes one input. Area helps up to a few fin lengths across (1/m =")} {(Math.sqrt(KCU * T.oz * 35e-6 / 30) * 1e3).toFixed(0)}{" " + uiText("mm for") + " "}{T.oz} {tr("oz in still air). Beyond that, thicker copper or more layers help more.")}</Note></>;
}
function Vias({ r }: { r: any }) {
  const T = r.T, K = r.K, P = r.pAvg, ta = r.tain, list = [0, 4, 9, 16, 25];
  const rows = list.map(n => { const th = r.rjc + K.boardTheta(P, ta, T.pcbA, T.oz, T.layers, n).th; return [`${n}`, n ? `${(K.viaR() / n).toFixed(1)} °C/W` : '–', `${th.toFixed(1)} °C/W`, degC(ta + P * th)]; });
  return <><Table head={['Vias', 'Vias together', 'θJA', 'Tj']} hl={list.indexOf(T.vias)} rows={rows} /><Note>{tr("One via,")} {eng(T.drill, 'm')}{" " + uiText("drill,") + " "}{(T.plate * 1e6).toFixed(0)}{" " + uiText("µm plating,") + " "}{(T.thick * 1e3).toFixed(1)} {tr("mm long:")} {K.viaR().toFixed(0)} °C/W. {T.layers === 1 ? uiText("A single-layer board has nothing for vias to reach.") : uiText("The FR-4 under and around the pad also carries heat to the next layer. Vias matter most on small pads and thick boards.")}</Note></>;
}
function AirSink({ r }: { r: any }) {
  const T = r.T, need = (T.tjDes - r.tain) / r.pAvg - r.rjc - 0.42;
  return <><Spec rows={[{ k: 'Free-air limit', v: <><b>{eng((T.tjDes - r.tain) / T.rja, 'W')}</b>{" " + uiText("at θJA") + " "}{T.rja} °C/W</> }, { k: 'θSA with grease', v: <>{uiText("θSA ≤") + " "}<b>{need > 0 ? need.toFixed(1) + ' °C/W' : 'not possible'}</b></> }, { k: 'Volume', v: need > 0 ? `${(500 / need).toFixed(0)}–${(800 / need).toFixed(0)} cm³ natural air` : '–' }]} /><Note>{uiText("θJA in free air is measured on the vendor's board or socket in still air. In an enclosure, use the inside air temperature.")}</Note></>;
}
function Multi({ r }: { r: any }) {
  const T = r.T;
  if (T.mount !== 'sink') return <Note>{tr("Shared heatsink applies to the heatsink mount.")}</Note>;
  const ic = (ok: boolean, w: boolean) => <Icon st={ok ? 'ok' : w ? 'warn' : 'bad'} />;
  const rows = [['This part', eng(r.pAvg, 'W'), r.rjc.toFixed(2), (r.rcs + (r.s.rsp || 0)).toFixed(2), degC(r.s.tj, 1), `${T.tjDes}`, ic(r.s.tj <= T.tjDes, r.s.tj <= T.tjMax)],
    ...r.othT.map((o: any) => [o.n || 'Other', eng(o.p, 'W'), o.rjc.toFixed(2), o.rcs.toFixed(2), degC(o.tjv, 1), `${o.tj}`, ic(o.tjv <= o.tj - 25, o.tjv <= o.tj)])];
  const w = [r.s.tj - T.tjDes, ...r.othT.map((o: any) => o.tjv - (o.tj - 25))].reduce((a: number, b: number, i: number, arr: number[]) => (b > arr[a] ? i : a), 0);
  return <><Table head={['Part', 'P', 'θJC', 'θCS', 'Tj', 'Limit', '']} left={[0]} hl={w} rows={rows} />
    <Note>{tr("Heatsink")} {degC(r.s.ts, 1)}{" " + uiText("carrying") + " "}{eng(r.pAvg + r.pOth, 'W')}{" " + uiText("at θSA") + " "}{r.s.th.toFixed(2)}{" " + uiText("°C/W. Ts = Ta + ΣP · θSA, each Tj = Ts + P (θJC + θCS). Highlighted: least margin. A part far from the fins runs hotter than this model.")}</Note></>;
}
function Parts({ r, copy, copyLabel }: { r: any; copy: () => void; copyLabel: string }) {
  const T = r.T, K = r.K;
  let rows: any[] = [];
  if (T.mount === 'sink') {
    const n = r.need, ok = n.rsa > 0, nat = K.sinkTheta(r.pAvg + r.pOth, 'nat');
    const vol = (v: number) => { const tb = [[1, 150, 250], [2.5, 80, 150], [5, 50, 80]], x = clamp(Math.log(v), Math.log(1), Math.log(5)), i = x <= Math.log(2.5) ? 0 : 1, f = (x - Math.log(tb[i][0])) / (Math.log(tb[i + 1][0]) - Math.log(tb[i][0])); return [tb[i][1] + f * (tb[i + 1][1] - tb[i][1]), tb[i][2] + f * (tb[i + 1][2] - tb[i][2])]; };
    if (T.cool === 'forced') rows = [{ k: `Heatsink in ${T.v} m/s air`, v: ok ? <>{uiText("θSA ≤") + " "}<b>{n.rsa.toFixed(2)} °C/W</b></> : <b class="bad">{tr("not possible")}</b> },
      { k: 'this heatsink at v', v: `${r.s.th.toFixed(2)} °C/W (${T.rv} at ${T.vref} m/s, ∝ 1/√v)`, sub: true },
      { k: 'air speed needed', v: ok && isFinite(n.vFor) ? <>≥ <b>{Math.max(n.vFor, 0.5).toFixed(1)} m/s</b></> : '–', sub: true },
      { k: 'volume', v: ok ? `${(vol(T.v)[0] / n.rsa).toFixed(0)}–${(vol(T.v)[1] / n.rsa).toFixed(0)} cm³ at ${T.v} m/s` : '–', sub: true },
      { k: 'fan stopped', v: `natural air gives ${nat.toFixed(2)} °C/W: Tj ${degC(r.tain + (r.pAvg + r.pOth) * nat + r.pAvg * (r.rjc + r.rcs + (r.s.rsp || 0)), 0)}`, sub: true }];
    else rows = [{ k: 'Heatsink, natural air', v: ok ? <>{uiText("θSA ≤") + " "}<b>{n.rsa.toFixed(2)} °C/W</b>{" " + uiText("at ΔT") + " "}{n.dT.toFixed(0)} °C</> : <b class="bad">{tr("not possible")}</b> },
      { k: 'catalogue rating', v: ok ? <>≤ <b>{n.r75.toFixed(2)} °C/W</b>{" " + uiText("at ΔT 75 °C")}</> : '–', sub: true },
      { k: 'volume', v: ok ? `${(500 / n.rsa).toFixed(0)}–${(800 / n.rsa).toFixed(0)} cm³ natural, ${(80 / n.rsa).toFixed(0)}–${(150 / n.rsa).toFixed(0)} cm³ at 2.5 m/s` : '–', sub: true },
      { k: 'forced air needed', v: !(n.rsa > 0) ? '–' : nat <= n.rsa ? 'not needed' : n.vFor <= 6 ? <>≥ <b>{Math.max(n.vFor, 0.5).toFixed(1)} m/s</b> (θ {T.rv} {tr("at")} {T.vref} m/s)</> : '> 6 m/s, use a larger heatsink', sub: true }];
    rows.push({ k: 'Interface', v: <>{uiText("θCS ≤") + " "}<b>{Math.max(r.rcs, 0.1).toFixed(2)} °C/W</b>: {K.TIMN(T.tim).n}</> },
      { k: 'insulation', v: K.TIMN(T.tim).ins ? 'insulating, for a live tab on a grounded sink' : 'none, live tab: pad or mica on a grounded heatsink', sub: true },
      { k: 'Fixing', v: 'screw or clip at the datasheet force, flat clean base' },
      { k: 'Power limit', v: <><b>{eng(r.pLim, 'W')}</b> {tr("at")} {T.ta}{" " + uiText("°C for Tj") + " "}{T.tjDes} °C</> });
  } else if (T.mount === 'pcb') {
    const n = r.need;
    rows = [{ k: 'Copper under the tab', v: isFinite(n.a2) ? <>≥ <b>{(n.a2 * 1e4).toFixed(1)} cm²</b> {tr("2 oz per layer")}</> : <b class="bad">{tr("copper alone is not enough")}</b> },
      { k: 'with 1 oz', v: isFinite(n.a1) ? <>≥ <b>{(n.a1 * 1e4).toFixed(1)} cm²</b></> : 'not enough', sub: true },
      { k: 'Thermal vias', v: <><b>{Math.max(T.vias, 6)}</b> {tr("or more ×")} {eng(T.drill, 'm')} {tr("in the pad, plugged or tented")}</> },
      { k: 'Layers', v: `${T.layers} (inner planes tied to the tab help most)` },
      { k: 'Power limit', v: <><b>{eng(r.pLim, 'W')}</b> {tr("at")} {T.ta}{" " + uiText("°C for Tj") + " "}{T.tjDes} °C</> }];
  } else rows = [{ k: 'Package', v: <>{uiText("θJA ≤") + " "}<b>{((T.tjDes - r.tain) / r.pAvg).toFixed(0)} °C/W</b> {tr("for")} {eng(r.pAvg, 'W')}</> }, { k: 'Power limit', v: <b>{eng(r.pLim, 'W')}</b> }];
  return <><Spec rows={rows} /><Acts><Btn onClick={copy}>{copyLabel}</Btn></Acts></>;
}

export default function View({ a, set, full, Head, ctx, place }: AdvViewProps) {
  const key = JSON.stringify({ ...a, tab: 0 });
  const r = useMemo(() => thSolveAll(a), [key]);
  const T = r.T, m = T.mount;
  const [busy, setBusy] = useState(false);
  const tab: string = a.tab ?? 'design';
  const num = (label: string, k: string, unit: string, scale = 1, extra: object = {}) => <Num label={label} value={a[k]} unit={unit} scale={scale} onChange={x => set({ [k]: x })} {...extra} />;
  const pills = (k: string, opts: [string, string][], f?: (v: string) => any) => <Pills small value={String(a[k])} options={opts} onChange={v => set(f ? f(v) : { [k]: v })} />;
  const mnt = m === 'sink' ? 'hs' : m === 'pcb' ? 'pcb' : 'air';

  const gPow = <Group key="pow" title={tr("Power and limits")}>
    {a.load === 'pulse' ? <><F3>{num('Pulse power', 'ppk', 'W')}{num('Pulse width', 'tp', 'ms', 1e-3)}{num('Period', 'per', 'ms', 1e-3)}</F3><Note>{tr("Average")} {eng(r.pAvg, 'W')}{" " + uiText("(duty") + " "}{pct(r.D, 1)}).</Note></> : <F2>{num('Power', 'p', 'W')}</F2>}
    <F2>{num('Ambient outside', 'ta', '°C')}{num('Enclosure rise', 'rise', '°C')}{num('Tj design limit', 'tjDes', '°C')}{num('Tj absolute max', 'tjMax', '°C')}</F2>
  </Group>;
  const setFos = (i: number, k: 'r' | 't', x: number) => { const fos = r.T.fos.map((f: any, j: number) => (j === i ? { ...f, [k]: x } : f)); set({ fos, rjc: fos.reduce((s: number, f: any) => s + f.r, 0) }); };
  const gPart = <Group key="part" title={tr("Part")}>
    {pills('pkg', Object.keys(PKGT).map(k => [k, k] as [string, string]), v => pkgPatch(a, v))}
    <Sub>{tr("Zth j-c, Foster fit")}</Sub>
    {a.fos.map((f: any, i: number) => <F2 key={i}><Num label={uiText("Stage {1} R", i + 1)} value={r.T.fos[i].r} unit="°C/W" onChange={x => setFos(i, 'r', x)} /><Num label={uiText("Stage {1} τ", i + 1)} value={f.t} unit="s" onChange={x => setFos(i, 't', x)} /></F2>)}
    <F2><Num label={uiText("θJC")} value={r.rjc} unit="°C/W" onChange={x => set({ rjc: x })} /></F2>
  </Group>;
  const gTim = <Group key="tim" title={tr("Interface (TIM)")}>
    {pills('tim', [...Object.keys(TIMS).map(k => [k, (TIMS as any)[k].n.replace(' (insulating)', '')] as [string, string]), ['typed', 'Typed']], v => timPatch(a, v))}
    {a.tim === 'typed' ? <F2>{num('θCS', 'rcsT', '°C/W')}</F2> : <><F3>{num('Thickness', 'timT', 'µm', 1e-6)}{num('k', 'timK', 'W/mK')}{num('Contact area', 'timA', 'cm²', 1e-4)}</F3><F2><Num label={uiText("θCS")} value={r.rcs} unit="°C/W" solved /></F2></>}
  </Group>;
  const gHs = <Group key="hs" title={tr("Heatsink")}>
    <F2>{num('θSA natural, ΔT 75', 'r75', '°C/W')}{num('Mass (aluminium)', 'mass', 'g', 1e-3)}{num('θSA forced, datasheet', 'rv', '°C/W')}{num('at air speed', 'vref', 'm/s')}{a.cool === 'forced' && num('Your air speed', 'v', 'm/s')}</F2>
    <Sub>{tr("Base (spreading)")}</Sub><F3>{num('Width', 'bw', 'mm', 1e-3)}{num('Length', 'bl', 'mm', 1e-3)}{num('Thickness', 'bt', 'mm', 1e-3)}</F3>
    {pills('spread', [['off', 'In θSA'], ['on', 'Add spreading']])}
  </Group>;
  const gPcb = <Group key="pcb" title={tr("PCB copper")}>
    <F2>{num('Copper area, top', 'pcbA', 'cm²', 1e-4)}{num('Lower layers', 'pcbA2', 'cm²', 1e-4)}{num('Thermal vias', 'vias', '', 1)}{num('Via drill', 'drill', 'mm', 1e-3)}{num('Plating', 'plate', 'µm', 1e-6)}{num('Board thickness', 'thick', 'mm', 1e-3)}{num('Board area', 'board', 'cm²', 1e-4)}</F2>
    <Sub>{tr("Copper and layers")}</Sub>{pills('oz', [['1', '1 oz'], ['2', '2 oz']], v => ({ oz: +v }))}{pills('layers', [['1', '1 layer'], ['2', '2 layers'], ['4', '4 layers']], v => ({ layers: +v }))}
    <Sub>{tr("Board")}</Sub>{pills('orient', [['vert', 'Vertical'], ['horiz', 'Horizontal']])}
    <Sub>{tr("Bare board around copper")}</Sub>{pills('around', [['off', 'Ignore'], ['on', 'Include']])}
  </Group>;
  const gAir = <Group key="air" title={tr("Free air")}><F2>{num('θJA (datasheet)', 'rja', '°C/W')}</F2></Group>;
  const setOth = (i: number, patch: any) => set({ others: a.others.map((o: any, j: number) => (j === i ? { ...o, ...patch } : o)) });
  const gOth = <Group key="oth" title={tr("Other parts, same heatsink")} badge={eng(r.pOth, 'W')}>
    {a.others.map((o: any, i: number) => <div key={i} class="adv-parts-oth"><Check label={o.n || uiText("Part {1}", i + 1)} on={!!o.on} onChange={on => setOth(i, { on: on ? 1 : 0 })} /><Text label={uiText("Name")} value={o.n} onChange={n => setOth(i, { n })} />
      <F2><Num label="P" value={o.p} unit="W" onChange={x => setOth(i, { p: x })} /><Num label={uiText("Tj max")} value={o.tj} unit="°C" onChange={x => setOth(i, { tj: x })} /><Num label={uiText("θJC")} value={o.rjc} unit="°C/W" onChange={x => setOth(i, { rjc: x })} /><Num label={uiText("θCS")} value={o.rcs} unit="°C/W" onChange={x => setOth(i, { rcs: x })} /></F2></div>)}
  </Group>;
  const inSink = m === 'sink';
  const gm: Record<string, any> = { hs: gHs, pcb: gPcb, air: gAir };
  const order: Record<string, any[]> = { design: [gPow, gPart, ...(inSink ? [gTim] : []), gm[mnt]], pulses: [gPow, gPart], mount: [gm[mnt], ...(inSink ? [gTim] : [])], derate: [gPow, gm[mnt]], multi: [gOth, gHs], verify: [gPow, gPart] };
  const inputs = full ? [gPow, gPart, ...(inSink ? [gTim] : []), gm[mnt], ...(inSink ? [gOth] : [])] : order[tab] ?? [gPow];

  const rows: CheckRow[] = r.checks.map((c: Row) => ({ label: c.label, value: c.value, limit: c.limit, st: c.st, margin: c.margin }));
  const warns = r.warns.map((w: any) => w.t);
  const dots: Record<string, any> = { design: r.lv, pulses: r.pulsed ? (r.tjPk > T.tjMax ? 'bad' : r.tjPk > T.tjDes || r.tjPk - r.tjLo > 40 ? 'warn' : 'ok') : '', mount: r.tj > T.tjMax ? 'bad' : r.tj > T.tjDes ? 'warn' : 'ok', derate: r.pAvg <= r.pLim ? 'ok' : 'bad', multi: m !== 'sink' || !r.othT.length ? '' : r.othT.some((o: any) => o.tjv > o.tj) ? 'bad' : r.othT.some((o: any) => o.tjv > o.tj - 25) ? 'warn' : 'ok' };
  const tabs = [['design', 'Design'], ['pulses', 'Pulses'], ['mount', 'Heatsink and board'], ['derate', 'Derating'], ['multi', 'Shared heatsink'], ['verify', 'Verify in simulation']].map(([id, label]) => ({ id, label, status: dots[id] })) as any;
  const n = r.need, nat = r.K.sinkTheta(r.pAvg + r.pOth, 'nat');
  const copyLabel = m === 'sink' ? 'Copy heatsink spec' : m === 'pcb' ? 'Copy copper spec' : 'Copy';
  const specText = m === 'sink'
    ? `Heatsink for ${eng(r.pAvg, 'W')}${r.pOth > 0 ? ` (${eng(r.pAvg + r.pOth, 'W')} with the other parts)` : ''} at ${T.ta} °C outside, Tj ≤ ${T.tjDes} °C: θSA ≤ ${n.rsa > 0 ? n.rsa.toFixed(2) + ' °C/W' : 'not possible'}${T.cool === 'forced' ? ` in ${T.v} m/s air` : n.rsa > 0 ? ` at ΔT ${n.dT.toFixed(0)} °C, catalogue ≤ ${n.r75.toFixed(2)} °C/W at ΔT 75 °C${nat <= n.rsa ? '' : n.vFor <= 6 ? `, or forced air ≥ ${Math.max(n.vFor, 0.5).toFixed(1)} m/s` : ''}` : ''}. Interface ${r.K.TIMN(T.tim).n}, θCS ${r.rcs.toFixed(2)} °C/W${r.K.TIMN(T.tim).ins ? ', insulating' : ''}. θJC ${r.rjc.toFixed(2)} °C/W. Power limit ${eng(r.pLim, 'W')}.`
    : m === 'pcb' ? `Copper for ${eng(r.pAvg, 'W')} at ${T.ta} °C outside, Tj ≤ ${T.tjDes} °C: ${isFinite(n.a2) ? `≥ ${(n.a2 * 1e4).toFixed(1)} cm² of 2 oz per layer` : 'copper alone is not enough'}, ${Math.max(T.vias, 6)} or more vias of ${eng(T.drill, 'm')}, ${T.layers} layers. Power limit ${eng(r.pLim, 'W')}.`
    : `Thermal: ${eng(r.pAvg, 'W')} at ${T.ta} °C outside, Tj ${degC(r.tj)} (limit ${T.tjDes} °C), θJA ${T.rja} °C/W.`;
  const copy = () => navigator.clipboard?.writeText(specText);
  const theta = thetaKeys(r), targets = ctx.selection.filter((p: any) => SELFHEAT_TYPE.test(p.type));
  const run = async (label: string, ops: Parameters<AdvViewProps['place']>[1], open: Parameters<AdvViewProps['place']>[2]) => { if (busy) return; setBusy(true); try { await place(label, ops, open); } finally { setBusy(false); } };
  const verify = <>
    <VerifyTable rows={thVerify(r)} full={full} extra={<Note>{tr("Thermal network: current source of the average power (")}{eng(r.pAvg, 'A')}{uiText(", 1 A = 1 W), the junction-case stages, the interface and the") + " "}{m === 'sink' ? 'heatsink' : m === 'pcb' ? 'board' : 'package'}{" " + uiText("stage as R in parallel with C = τ / R, and a") + " "}{eng(r.tain, 'V')} source for the ambient (1 Ω = 1 °C/W, 1 F = 1 J/K, 1 V = 1 °C). A transient gives Tj(t) as V(TJ). Self-heating on a placed part: rth_jc, rth_ca, cth and tamb give the steady Tj in the operating point. cth is a single time constant, so pulses need the network.</Note>} />
    <Acts><Btn disabled={!targets.length} title={targets.length ? `Writes rth_jc ${theta.rth_jc}, rth_ca ${theta.rth_ca}, tamb ${theta.tamb} and cth ${theta.cth} on the selected part` : uiText("Select a diode, LED, transistor, regulator or op-amp")} onClick={() => run('Apply θ', c => c.selection.filter((p: any) => SELFHEAT_TYPE.test(p.type)).flatMap((p: any) => (['rth_jc', 'rth_ca', 'tamb', 'cth'] as const).map(k => ({ op: 'set', id: p.id, key: k, value: (theta as any)[k] }) as any)), undefined)}>{uiText("Apply θ")}</Btn><Btn pri disabled={busy} onClick={() => run('Place thermal network', c => thOps(r, c.placeAt), { ...thOpen(r), live: true })}>{tr("Place thermal network")}</Btn></Acts>
  </>;
  const mountTitle = m === 'sink' ? (T.cool === 'forced' ? 'Heatsink, forced air' : 'Heatsink, natural air') : m === 'pcb' ? 'PCB copper area' : 'Free air by package';
  const cRes = <Card title={tr("Result")} scroll={full} span={full ? undefined : 2}><Tiles items={tiles(r)} /><Ladder r={r} /><Warn items={warns} /></Card>;
  const cHeat = <Card title={r.pulsed ? uiText("Tj, pulse train") : uiText("Warm-up")} fit>{heatPlot(r, full)}</Card>;
  const cParts = <Card title={tr("Parts")} scroll={full}><Parts r={r} copy={copy} copyLabel={copyLabel} /></Card>;
  const cChk = <Card title={tr("Checks")} scroll={full} right={<StateWord rows={rows} />}><Checks rows={rows} /></Card>;
  const cZth = <Card title={tr("Transient thermal impedance")} fit>{zthPlot(r, full)}</Card>;
  const cMount = m === 'air' ? <Card title={mountTitle} scroll={full}>{mountPlot(r, false)}</Card> : <Card title={mountTitle} fit>{mountPlot(r, full)}</Card>;
  const cThird = m === 'sink' ? <Card title={tr("Shared heatsink")} scroll={full}><Multi r={r} /></Card> : m === 'pcb' ? <Card title={tr("Board changes")} scroll={full}><Options r={r} /></Card> : <Card title={tr("Heatsink option")} scroll={full}><AirSink r={r} /></Card>;
  const cDer = <Card title={tr("Power derating")} fit>{deratePlot(r, full)}</Card>;
  const cTim = <Card title={m === 'pcb' ? uiText("Thermal vias") : uiText("Interface materials")} scroll={full}>{m === 'pcb' ? <Vias r={r} /> : <Tim r={r} />}</Card>;
  const pulseCard = r.pulsed ? <Card title={tr("Pulse train")} span={2}><Tiles items={[
    { k: 'Tj peak', v: degC(r.tjPk, 1), s: `limit ${T.tjDes} °C`, state: r.tjPk > T.tjDes ? 'warn' : undefined, accent: r.tjPk <= T.tjDes }, { k: 'Tj min', v: degC(r.tjLo, 1), s: 'periodic steady state' }, { k: 'ΔTj per pulse', v: `${(r.tjPk - r.tjLo).toFixed(1)} °C`, s: 'power cycling' }, { k: 'Tj, single pulse', v: degC(r.tjSingle, 1), s: `Zth(tp) ${r.K.zSum(r.stages, T.tp).toFixed(3)} °C/W, whole stack` },
    { k: 'Zth j-c at tp, D', v: `${r.K.zPer(T.fos, T.tp, T.per).toFixed(3)} °C/W`, s: `tp ${eng(T.tp, 's')}, D ${r.D.toFixed(2)}` }, { k: 'Average power', v: eng(r.pAvg, 'W'), s: 'sets the heatsink' }, { k: 'Peak power', v: eng(T.ppk, 'W'), s: 'sets the swing' }, { k: 'Datasheet form', v: `${(r.D * r.rjc + (1 - r.D) * r.K.zSum(T.fos, T.tp)).toFixed(3)} °C/W`, s: 'D·Rth + (1 − D)·Zth(tp)' }]} /><Checks rows={rows} /></Card>
    : <Card title={tr("Pulse train")} span={2}><Note>{tr("Pulse-train results need Load: Pulsed.")}</Note></Card>;
  const panels = full ? <>{cRes}{cHeat}{cParts}{cChk}{cZth}{cMount}{cThird}{cDer}{cTim}</> : (
    tab === 'design' ? <>{cRes}{cParts}{cChk}</> :
    tab === 'pulses' ? <>{cZth}{cHeat}{pulseCard}</> :
    tab === 'mount' ? <>{cMount}{m === 'sink' ? <Card title={tr("Interface materials")}><Tim r={r} /></Card> : m === 'pcb' ? <><Card title={tr("Board changes")}><Options r={r} /></Card><Card title={tr("Thermal vias")}><Vias r={r} /></Card></> : <Card title={tr("Heatsink option")}><AirSink r={r} /></Card>}<Card title={tr("Parts")} span={m === 'pcb' ? undefined : 2}><Parts r={r} copy={copy} copyLabel={copyLabel} /></Card></> :
    tab === 'derate' ? <>{cDer}{cChk}</> :
    tab === 'multi' ? <Card title={tr("Shared heatsink")} span={2}><Multi r={r} />{m === 'sink' && <Ladder r={r} />}</Card> :
    <Card title={tr("Calculator vs simulation")} span={2}>{verify}</Card>
  );
  const sel = ctx.selection.find((p: any) => p.type === 'mosfet' || p.type === 'nmos' || p.type === 'pmos');
  void sel;
  return (
    <>
      <Head right={<HeadPills groups={[
        { label: 'Mount', value: a.mount, options: [['sink', 'Heatsink'], ['pcb', 'PCB copper'], ['air', 'Free air']], onChange: v => set(mountPatch(a, v)) },
        { label: 'Air', value: a.cool, options: [['nat', 'Natural'], ['forced', 'Forced']], onChange: v => set({ cool: v }) },
        { label: 'Load', value: a.load, options: [['cont', 'Continuous'], ['pulse', 'Pulsed']], onChange: v => set({ load: v }) }]} />} />
      <AdvShell full={full} tabs={tabs} tab={tab} setTab={t => set({ tab: t })} inputs={inputs} panels={panels} />
    </>
  );
}
void n1; void st3;
