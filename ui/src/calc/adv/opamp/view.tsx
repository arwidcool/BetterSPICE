import { uiText, tr } from '@/locales/language';
// Op-amp gain stage, Advanced view (the design mockup, section 1, and its op-amp picker): the stage
// checked as a whole circuit (swing, input range, slew, flatness, phase margin with the load, DC error budget, noise,
// step, gain spread), with an op-amp from the library ranked by worst-case DC error. Window: tabs Design, Bandwidth and
// stability, DC accuracy, Noise, Verify in simulation. Full screen: nine panels in a 3 x 3 grid. The full analysis
// (steps, the Riso search, the Monte Carlo, about 0.2 s) runs after the light one has drawn the view.
import { useEffect, useMemo, useState } from 'preact/hooks';
import type { AdvViewProps } from '../../types';
import { AdvShell, HeadPills, Card, Group, F2, F3, Num, Choice, Sub, Pills, Check, Tiles, Warn, Note, Table, Legend, Plot, Spec, Btn, Acts, StateWord, PickerShell, Tag, Icon, type Tile, type SrcTag } from '../kit';
import { RowChecks, Bars, Svg, Sq } from '../analog-ui';
import { cx, db, eng, pct, sgn, clamp, logspace, histPts, nearestS, worstOf, TWO_PI } from '../analog-lib';
import { oaSolve, oaChecks, oaWarnings, oaNet, noiseNames, gbwFor1pct, oaWorstDC, riseTime, NOISE_KEYS, NOISE_COL, type OpampResult, type OpampState } from './model';
import { loadParts, partFields, rankQuick, rankLight, vendorOf, simText, PARTKEYS, VENDORS, LABEL, type OpPart, type Ranked, type PartSource, type Tag as PTag } from './data';
import { placeOps, placeOpen, stepOpen, worstOpen, modelOpen, fLow, type ModelRef } from './place';
import './view.css';

const MODE_NAME = { inv: 'Inverting', noninv: 'Non-inverting', diff: 'Difference' };
const DIST: [string, string][] = [['gauss', 'Normal'], ['uniform', 'Uniform']];
const tagOf = (t: PTag | undefined): SrcTag | undefined => (t === 'n' ? { c: 'a', t: 'not in catalog' } : t);

/* ---------------------------------------------------------------- panels */
function tiles(r: OpampResult, full: boolean): Tile[] {
  const o = r.o;
  return [
    { k: 'Gain', v: r.g.toPrecision(4), s: `${sgn(r.gerr * 100, 2, ' %')} from ${o.gain}`, accent: true },
    { k: 'Bandwidth', v: eng(r.f3, 'Hz'), s: `GBW/NG ${eng(o.gbw / r.ng, 'Hz')}` },
    { k: 'Power BW', v: eng(r.fpbw, 'Hz'), s: `slew at ${eng(r.voPk, 'V')} pk`, state: r.fpbw < o.fmax ? 'bad' : undefined },
    { k: 'Phase margin', v: isFinite(r.lp.pm) ? r.lp.pm.toFixed(0) + '°' : '–', s: `${eng(o.cl, 'F')} load`, state: r.lp.pm < 30 ? 'bad' : r.lp.pm < 45 ? 'warn' : undefined },
    { k: 'DC error', v: eng(r.errWorst, 'V'), s: `worst, RSS ${eng(r.errRss, 'V')}`, state: r.errWorst > o.errMax ? 'warn' : undefined },
    { k: 'Noise out', v: eng(r.vn, 'V'), s: `rms to ${eng(r.fH, 'Hz')}` },
    { k: 'Swing used', v: `±${eng(r.voPk, 'V')}`, s: `${eng(Math.min(r.headHi, r.headLo), 'V')} to the limit`, state: Math.min(r.headHi, r.headLo) < 0 ? 'bad' : undefined },
    { k: 'Overshoot', v: !full ? '…' : r.lp.pm < 0 ? 'oscillates' : pct(r.stS.os, 0), s: r.lp.pm < 0 ? 'the loop is unstable' : full ? `1 % in ${eng(r.stS.ts, 's')}` : 'working out', state: r.lp.pm < 0 ? 'bad' : r.stS.os > 0.25 ? 'warn' : undefined },
  ];
}
function stageDrawing(r: OpampResult) {
  const o = r.o, m = r.m, f = (x: number) => eng(x, 'Ω', 3);
  const RH = (x: number, y: number, lab: string, val: string) => `<rect x="${x - 18}" y="${y - 6}" width="36" height="12" fill="#1A1A1A" stroke="#3B82F6" stroke-width="1.5"/><text x="${x}" y="${y - 10}" fill="#3B82F6" font-size="10.5" text-anchor="middle">${lab}</text><text x="${x}" y="${y + 19}" fill="#888" font-size="10" text-anchor="middle">${val}</text>`;
  const RV = (x: number, y: number, lab: string, val: string, c = '#3B82F6') => `<rect x="${x - 6}" y="${y - 16}" width="12" height="32" fill="#1A1A1A" stroke="${c}" stroke-width="1.5"/><text x="${x + 10}" y="${y - 3}" fill="${c}" font-size="10.5">${lab}</text><text x="${x + 10}" y="${y + 10}" fill="#888" font-size="10">${val}</text>`;
  const CV = (x: number, y: number, lab: string, val: string) => `<path d="M${x} ${y - 16}v13M${x - 9} ${y - 3}h18M${x - 9} ${y + 3}h18M${x} ${y + 3}v13" stroke="#FFE14D" stroke-width="1.5" fill="none"/><text x="${x + 12}" y="${y - 3}" fill="#FFE14D" font-size="10.5">${lab}</text><text x="${x + 12}" y="${y + 10}" fill="#888" font-size="10">${val}</text>`;
  const GND = (x: number, y: number) => `<path d="M${x} ${y}v5M${x - 7} ${y + 5}h14M${x - 4} ${y + 8}h8M${x - 1.5} ${y + 11}h3" stroke="#888" stroke-width="1.4" fill="none"/>`;
  const Wr = (d: string) => `<path d="${d}" stroke="#888" stroke-width="1.4" fill="none"/>`;
  const SRC = (x: number, y: number) => Wr(`M${x} ${y}v6`) + `<circle cx="${x}" cy="${y + 16}" r="10" stroke="#22C55E" stroke-width="1.5" fill="none"/><path d="M${x - 5} ${y + 16}q2.5 -5 5 0t5 0" stroke="#22C55E" stroke-width="1.3" fill="none"/>` + Wr(`M${x} ${y + 26}v4`) + GND(x, y + 30) + `<text x="${x - 14}" y="${y + 20}" fill="#22C55E" font-size="10" text-anchor="end">${eng(o.vinPk, 'V')}</text>`;
  let g = `<path d="M260 35v80l70-40z" stroke="#FF6B00" stroke-width="1.6" fill="none"/><text x="265" y="60" fill="#888" font-size="13">−</text><text x="265" y="100" fill="#888" font-size="13">+</text>`;
  g += Wr('M330 75h30M360 75V18H210V55H260') + RH(285, 18, 'Rf', f(r.rf) + (o.cf > 0 ? ` ∥ ${eng(o.cf, 'F')}` : ''));
  if (m === 'noninv') g += Wr('M210 55H183M147 55H130') + RH(165, 55, 'R1', f(r.r1)) + GND(130, 55) + SRC(40, 95) + Wr('M40 95H87M123 95H260') + RH(105, 95, 'Rs', f(o.rs));
  else if (m === 'inv') g += Wr('M210 55H183M147 55H123M87 55H40') + RH(165, 55, 'R1', f(r.r1)) + RH(105, 55, 'Rs', f(o.rs)) + SRC(40, 55) + (o.rcomp > 0 ? Wr('M260 95H225V99') + RV(225, 115, 'Rp', f(o.rcomp)) + GND(225, 131) : Wr('M260 95H225') + GND(225, 95));
  else g += Wr('M210 55H183M147 55H130') + RH(165, 55, 'R1', f(r.r1e)) + GND(130, 55) + SRC(40, 95) + Wr('M40 95H137M173 95H260M220 95V103') + RH(155, 95, 'R3', f(r.r1e)) + RV(220, 119, 'R4', f(r.rf)) + GND(220, 135);
  g += o.riso > 0 ? Wr('M360 75H372M408 75H470') + RH(390, 75, 'Riso', eng(o.riso, 'Ω')) : Wr('M360 75H470');
  g += Wr('M425 75V89') + RV(425, 105, 'RL', f(o.rl), '#888') + GND(425, 121) + (o.cl > 0 ? Wr('M462 75V89') + CV(462, 105, 'CL', eng(o.cl, 'F')) + GND(462, 121) : '');
  g += `<text x="474" y="72" fill="#fff" font-size="11">OUT</text><text x="340" y="150" fill="#888" font-size="10.5" text-anchor="middle">G = ${m === 'noninv' ? '1 + Rf / R1' : m === 'inv' ? '−Rf / (R1 + Rs)' : 'Rf / R1 (R3 = R1, R4 = Rf)'} = ${r.g.toPrecision(4)}, noise gain ${r.ng.toPrecision(4)}</text>`;
  return <Svg w={520} h={156} svg={g} max={640} />;
}
const plotBode = (r: OpampResult, full: boolean, w?: number, h = 200) => {
  if (!r.T.length) return <Note>{tr("Working out.")}</Note>;
  const g = r.FB.map((f, i) => [f, db(cx.abs(r.H[i]))] as [number, number]), tg = r.FB.map((f, i) => [f, db(cx.abs(r.T[i]))] as [number, number]);
  let last: number | null = null;
  const tph = r.FB.map((f, i) => { let a = cx.arg(r.T[i]) * 180 / Math.PI; if (last !== null) { while (a - last > 180) a -= 360; while (a - last < -180) a += 360; } last = a; return [f, clamp(a, -270, 0)] as [number, number]; });
  const top = Math.max(db(r.ga), db(r.A0)) + 6;
  return <><Legend items={[['#FF6B00', 'closed-loop gain'], ['#3B82F6', 'loop gain'], ['#3B82F6', 'loop phase (right)', true]]} />
    <Plot fill={full} o={{ w, h, logx: true, right: true, y2r: [-270, 0], series: [{ pts: tg, c: '#3B82F6', w: 1.6 }, { pts: g, c: '#FF6B00' }, { pts: tph, c: '#3B82F6', dash: '4 3', w: 1.3, y2: true }],
      xl: 'frequency', yl: 'dB', fx: v => eng(v, 'Hz', 2), fy: v => v.toFixed(0), yr: [-40, Math.min(top, 130)], hl: [{ y: 0, c: '#555', t: '' }],
      vl: [{ x: r.f3, c: '#FF6B00', t: `−3 dB ${eng(r.f3, 'Hz')}` }, ...(isFinite(r.lp.fc) ? [{ x: r.lp.fc, c: r.lp.pm < 45 ? '#EF4444' : '#22C55E', t: `crossover, PM ${r.lp.pm.toFixed(0)}°`, dy: 14 }] : []), { x: r.o.fmax, c: '#888', t: 'fmax', dy: 28 }] }} /></>;
};
const plotSwing = (r: OpampResult, full: boolean, w?: number, h = 190) => {
  const o = r.o, F0 = logspace(Math.max(o.fmax / 1000, 10), Math.max(o.gbw, o.fmax * 100), 120), lim = Math.min(r.vhi - r.vodc, r.vodc - r.vlo);
  const cap = F0.map(f => [f, Math.min(lim, o.sr / (TWO_PI * f))] as [number, number]);
  const bw = F0.map(f => [f, Math.min(lim, o.sr / (TWO_PI * f)) * Math.min(1, cx.abs(oaNet(o, r.R, f, 'cl', r.A0)) / r.h0)] as [number, number]);
  return <><Legend items={[['#FF6B00', 'max. output (rails, slew)'], ['#3B82F6', 'with gain roll-off', true], ['#22C55E', 'required']]} />
    <Plot fill={full} o={{ w, h, logx: true, logy: true, series: [{ pts: cap, c: '#FF6B00' }, { pts: bw, c: '#3B82F6', dash: '5 4', w: 1.5 }, { pts: [[F0[0], r.voPk], [o.fmax, r.voPk]], c: '#22C55E', w: 3 }],
      xl: 'frequency', yl: 'peak output (V)', fx: v => eng(v, 'Hz', 2), fy: v => eng(v, 'V', 2), yr: [Math.max(lim / 1e3, 1e-3), Math.max(lim * 2, 2e-3)],
      vl: [{ x: r.fpbw, c: '#FF6B00', t: `FPBW ${eng(r.fpbw, 'Hz')}` }, { x: o.fmax, c: '#22C55E', t: `fmax ${eng(o.fmax, 'Hz')}`, dy: 14 }], pts: [{ x: o.fmax, y: r.voPk, c: '#22C55E' }] }} /></>;
};
function budget(r: OpampResult, mpn: string | null) {
  const cols = ['#FF6B00', '#FF8800', '#F59E0B', '#FFE14D', '#A783E3', '#A783E3', '#3B82F6', '#3B82F6', '#22C55E', '#888'], o = r.o;
  return <>
    <Bars items={r.budget.map(([k, v, kind], i) => ({ k: k + (kind === 'gain' ? ' (at full scale)' : ''), v, c: kind === 'gain' ? '#3B82F6' : cols[i], t: eng(v, 'V') }))} />
    <Bars max={Math.max(o.errMax, r.errWorst)} items={[{ k: <b>{tr("Worst-case sum")}</b>, v: r.errWorst, c: r.errWorst > o.errMax ? '#EF4444' : '#22C55E', t: <b>{eng(r.errWorst, 'V')}</b> }, { k: 'Root-sum-square', v: 0, c: '#888', t: eng(r.errRss, 'V') }]} />
    <Note>{tr("Output-referred at")} {o.tmin} {tr("to")} {o.tmax}{" " + uiText("°C, full-scale output") + " "}{eng(r.voPk, 'V')}{uiText(". Orange: offset terms. Blue: gain terms, proportional to the signal.")}{mpn ? uiText(" Op-amp terms from {1}, {2}.", mpn, o.basis === 'max' ? 'estimated maximum' : 'model typical') : ''} {o.intype === 'cmos' ? `CMOS / JFET Ib doubles every 10 °C: ${eng(r.ibT, 'A')} at ${o.tmax} °C.` : ''}</Note>
  </>;
}
const plotNoise = (r: OpampResult, full: boolean, w?: number, h = 190) => {
  if (!r.FP.length) return <Note>{uiText("Working out.")}</Note>;
  const names = noiseNames(r), ks = NOISE_KEYS.filter(k => r.tot[k] > r.vn * 0.02);
  const tot = r.FP.map((f, i) => [f, Math.sqrt(NOISE_KEYS.reduce((a, k) => a + r.NP[i][k], 0))] as [number, number]), ys = tot.map(p => p[1]);
  return <><Legend items={[['#fff', 'total'], ...ks.map(k => [NOISE_COL[k], names[k], k !== 'en'] as [string, string, boolean])]} />
    <Plot fill={full} o={{ w, h, logx: true, logy: true, series: [...ks.map(k => ({ pts: r.FP.map((f, i) => [f, Math.sqrt(r.NP[i][k])] as [number, number]), c: NOISE_COL[k], w: 1.3, dash: k === 'en' ? undefined : '4 3' })), { pts: tot, c: '#fff', w: 2 }],
      xl: 'frequency', yl: 'V/√Hz at the output', fx: v => eng(v, 'Hz', 2), fy: v => eng(v, '', 2), yr: [Math.min(...ys) / 20, Math.max(...ys) * 2], bands: [{ x0: Math.max(r.o.fL, r.FP[0]), x1: r.fH, c: '#FF6B00', op: 0.1 }], vl: [{ x: r.f3, c: '#888', t: `−3 dB ${eng(r.f3, 'Hz')}` }] }} /></>;
};
function noiseTable(r: OpampResult) {
  if (!r.FP.length) return <Note>{uiText("Working out.")}</Note>;
  const names = noiseNames(r), i1 = Math.max(0, r.FP.findIndex(f => f >= 1e3)), d1k = r.NP[i1];
  return <>
    <Table head={['Source', 'at 1 kHz', 'rms in band', 'share']} rows={[...NOISE_KEYS.map(k => [<><Sq c={NOISE_COL[k]} /> {names[k]}</>, eng(Math.sqrt(d1k[k]), 'V/√Hz'), eng(r.tot[k], 'V'), pct(r.tot[k] ** 2 / r.vn ** 2, 0)]),
      [<b>{tr("Total at the output")}</b>, '', <b>{eng(r.vn, 'V')}</b>, ''], ['At the input (÷ gain)', '', eng(r.vn / r.ga, 'V'), ''], ['Peak-to-peak (≈ 6.6 × rms)', '', eng(r.vn * 6.6, 'V'), '']]} />
    <Note>{tr("Band")} {eng(r.o.fL, 'Hz')} {tr("to")} {eng(r.fH, 'Hz')}{" " + uiText("(shaded). Each source passes through its own transfer of the network, including Cf, Cin and the roll-off. No 1.57 noise-bandwidth factor is applied.")}</Note>
  </>;
}
const plotStep = (r: OpampResult, full: boolean, w?: number, h = 190) => {
  if (!r.stepL.length) return <Note>{tr("Working out.")}</Note>;
  const dL = r.stL.vf - r.stL.v0, dS = r.stS.vf - r.stS.v0, norm = r.stepS.map(p => [p[0], r.stL.v0 + (p[1] - r.stS.v0) * dL / dS] as [number, number]);
  const span = Math.abs(dL) * 0.6, lo = Math.min(r.stL.v0, r.stL.vf), hi = Math.max(r.stL.v0, r.stL.vf);
  return <><Legend items={[['#FF6B00', `full swing, ${eng(2 * r.o.vinPk, 'V')} in`], ['#3B82F6', 'small step, scaled', true]]} />
    <Plot fill={full} o={{ w, h, series: [{ pts: r.stepL.map(p => [p[0] * 1e6, p[1]] as [number, number]), c: '#FF6B00' }, { pts: norm.map(p => [p[0] * 1e6, p[1]] as [number, number]), c: '#3B82F6', dash: '4 3', w: 1.5 }],
      xl: 'time (µs)', yl: 'V(out)', fx: v => String(+v.toPrecision(3)), fy: v => eng(v, 'V', 3), hl: [{ y: r.vhi, c: '#EF4444', t: 'swing limit' }, { y: r.vlo, c: '#EF4444', t: '' }].filter(x => x.y < hi + span && x.y > lo - span) }} /></>;
};
const plotHist = (r: OpampResult, full: boolean, w?: number, h = 190) => {
  if (!r.gains.length) return <Note>{tr("Working out.")}</Note>;
  return <><Legend items={[['#FF6B00', `gain error, ${r.gains.length} draws (${r.o.dist === 'gauss' ? 'normal, tol = 3σ' : 'uniform'})`], ['#EF4444', `worst case ±${r.gw.toFixed(2)} %`, true]]} />
    <Plot fill={full} o={{ w, h, series: [{ pts: histPts(r.gains, -r.gw * 1.15, r.gw * 1.15, 36), c: '#FF6B00', area: true, w: 1.4 }], xl: 'gain error (%)', yl: 'count', fx: v => v.toFixed(2), fy: v => v.toFixed(0), y0fix: 0, vl: [{ x: -r.gw, c: '#EF4444', t: '' }, { x: r.gw, c: '#EF4444', t: '' }] }} /></>;
};
function stabTable(r: OpampResult) {
  const o = r.o;
  return <Table left={[2]} head={['Item', 'Value', 'Method']} rows={[
    ['Crossover', eng(r.lp.fc, 'Hz'), 'loop gain = 1'], ['Phase margin, with CL', isFinite(r.lp.pm) ? r.lp.pm.toFixed(1) + '°' : '–', 'loop gain of the netlist'],
    ['Phase margin, no CL', isFinite(r.lp0.pm) ? r.lp0.pm.toFixed(1) + '°' : '–', 'op-amp PM and the feedback network'],
    ['Output pole Ro·CL', eng(1 / (TWO_PI * (o.ro + o.riso) * Math.max(o.cl, 1e-30)), 'Hz'), `Ro ${eng(o.ro, 'Ω')} open-loop`],
    ['Input pole (R1 ∥ Rf)·Cin', eng(1 / (TWO_PI * r.rn * Math.max(o.cin, 1e-30)), 'Hz'), 'pole inside the loop'],
    ['Riso, TI SBOA418 start', eng(r.riso0, 'Ω'), 'unity-gain formula'], [`Riso for ${r.pmTarget.toFixed(0)}°`, r.lp.pm >= r.pmTarget ? 'none' : eng(r.risoNeed, 'Ω'), 'bisection on this circuit'],
    ['Small-step overshoot', pct(r.stS.os, 1), 'transient, same model'],
  ]} />;
}

/* ---------------------------------------------------------------- the view */
export default function View(p: AdvViewProps) {
  const o = p.a as OpampState, full = p.full, tab = o.tab ?? 'design', pk = o.pick;
  const set = (patch: Record<string, any>) => p.set(patch);
  const key = JSON.stringify({ ...o, tab: 0, pick: 0 });
  // the light analysis draws at once; the full one (steps, the Riso search, the Monte Carlo) follows
  const light = useMemo(() => oaSolve(o, 'light'), [key]);
  const [heavy, setHeavy] = useState<{ key: string; r: OpampResult } | null>(null);
  useEffect(() => { if (heavy?.key === key) return; const id = setTimeout(() => setHeavy({ key, r: oaSolve(o, 'full') }), 20); return () => clearTimeout(id); }, [key]);
  const done = heavy?.key === key, r = done ? heavy!.r : light;
  // the library
  const [lib, setLib] = useState<{ rows: OpPart[]; src: PartSource } | null>(null);
  useEffect(() => { if ((pk.open || o.part) && !lib) void loadParts().then(setLib); }, [pk.open, o.part]);
  const part = o.part && lib ? lib.rows.find(q => q.id === o.part) ?? null : null;
  const pf = part ? partFields(part, o.basis) : null;
  const fromPart = (k: string) => !!pf && (PARTKEYS as readonly string[]).includes(k) && pf.tags[k] !== 'n';
  const use = (q: OpPart, basis = o.basis) => { const f = partFields(q, basis); set({ ...f.v, part: q.id, partMpn: q.mpn, basis, 'pick.open': false }); };
  const detach = () => set({ part: null, partMpn: null, vmax: 0, ibHot: 0 });
  // the design's needs fill the picker's filters while it follows the design
  useEffect(() => {
    if (!pk.open || !pk.auto) return;
    const gbwMin = +gbwFor1pct(light).toPrecision(2), srMin = +(light.srNeed * 1.25).toPrecision(2), swMax = +Math.max(0.05, Math.min(o.vp - light.vodc - light.voPk, light.vodc - light.voPk - o.vn)).toPrecision(2);
    if (gbwMin !== pk.gbwMin || srMin !== pk.srMin || swMax !== pk.swMax) set({ 'pick.gbwMin': gbwMin, 'pick.srMin': srMin, 'pick.swMax': swMax });
  }, [pk.open, pk.auto, key]);

  const ch = oaChecks(r), cw = worstOf(ch), W = oaWarnings(r, pf?.notes ?? []), sol = o.rsrc === 'target';
  const head = <p.Head right={<HeadPills groups={[
    { label: 'Stage', value: o.mode, options: [['inv', 'Inverting'], ['noninv', 'Non-inverting'], ['diff', 'Difference']], onChange: v => set({ mode: v }) },
    { label: 'Input', value: o.intype, options: [['bipolar', 'Bipolar'], ['cmos', 'CMOS / JFET']], onChange: v => set({ intype: v }) },
    { label: 'Resistors', value: o.rsrc, options: [['target', 'From target gain'], ['typed', 'Typed values']], onChange: v => set(v === 'typed' ? { rsrc: v, r1: r.r1, rf: r.rf } : { rsrc: v }) },
  ]} />} />;

  /* inputs */
  const N = (k: keyof OpampState, label: string, unit: string, scale = 1, extra: { solved?: boolean; value?: number; onChange?: (x: number) => void; signed?: boolean } = {}) =>
    <Num key={k} label={label} unit={unit} scale={scale} value={extra.value ?? (o[k] as number)} solved={extra.solved} part={!extra.solved && fromPart(k)} signed={extra.signed} onChange={extra.onChange ?? (x => set({ [k]: x }))} />;
  const chip = part && pf
    ? <div class="adv-partchip">
      <div class="pn">{part.mpn} <span class="pm">{vendorOf(part)} · {(pf.v.intype ?? o.intype) === 'cmos' ? uiText("CMOS/JFET input") : uiText("bipolar input")}{part.rating?.vsmax ? uiText(" · rated {1} V", part.rating.vsmax) : ''}</span></div>
      <div class="pm">{tr("Vendor model")} {part.sub ?? part.mpn}, {simText(part)}{uiText(". Worst case from") + " "}{o.basis === 'max' ? uiText("estimated max (typical × 4 for Vos, × 3 for drift and Ib)") : uiText("model typical")}.</div>
      <Acts><Btn small onClick={() => set({ 'pick.open': true, 'pick.auto': true, 'pick.place': false, 'pick.sel': o.part })}>{tr("Change")}</Btn><Btn small onClick={detach}>{tr("Typed values")}</Btn><Pills small value={o.basis} options={[['max', 'Est. max'], ['typ', 'Typical']]} onChange={v => use(part, v)} /></Acts>
    </div>
    : <Acts><Btn pri onClick={() => set({ 'pick.open': true, 'pick.auto': true, 'pick.place': false })}>{uiText("Op-amp from library")}</Btn></Acts>;
  const grp: Record<string, any> = {
    stage: <Group key="stage" title={tr("Stage and resistors")} badge={sgn(r.gerr * 100, 2, ' %')} badgeState={Math.abs(r.gerr) <= o.rtol / 100 ? 'ok' : 'warn'}>
      <F3>{N('gain', 'Target gain', 'V/V')}{N('rfAbout', 'Rf about', 'kΩ', 1e3)}{N('rtol', 'Tolerance', '±%')}</F3>
      <Choice label={uiText("Series")} value={o.series} options={[['E12', 'E12'], ['E24', 'E24'], ['E96', 'E96']]} onChange={v => set({ series: v })} />
      <div class="adv-oa-gap"><F3>{N('r1', 'R1', 'kΩ', 1e3, { solved: sol, value: r.r1, onChange: x => set({ r1: x, rf: r.rf, rsrc: 'typed' }) })}{N('rf', 'Rf', 'kΩ', 1e3, { solved: sol, value: r.rf, onChange: x => set({ rf: x, r1: r.r1, rsrc: 'typed' }) })}{N('tcr', 'TCR each', 'ppm/°C')}</F3></div>
      <Choice label={uiText("Pair tempco")} value={o.trk} options={[['discrete', 'Two discrete (2 × TCR)'], ['network', 'Network']]} onChange={v => set({ trk: v })} />
      {o.trk === 'network' && <div class="adv-oa-gap"><F2>{N('trkppm', 'Tracking', 'ppm/°C')}</F2></div>}
      {o.mode === 'inv' && <div class="adv-oa-gap"><F2>{N('rcomp', 'R, + input', 'kΩ', 1e3)}</F2></div>}
    </Group>,
    sig: <Group key="sig" title={tr("Signal and load")}><F3>{N('vinPk', 'Input peak', 'V')}{N('vdc', o.mode === 'diff' ? 'Input CM' : 'Input DC', 'V')}{N('fmax', 'Highest f', 'kHz', 1e3)}{N('rs', 'Source R', 'kΩ', 1e3)}{N('rl', 'Load R', 'kΩ', 1e3)}{N('cl', 'Load C', 'pF', 1e-12)}{N('riso', 'Riso', 'Ω')}{N('cf', 'Cf across Rf', 'pF', 1e-12)}</F3></Group>,
    sup: <Group key="sup" title={tr("Supply, temperature, budget")}><F3>{N('vp', 'V+', 'V')}{N('vn', 'V−', 'V')}{N('vref', 'Reference', 'V')}{N('dvs', 'Supply change', 'V')}{N('tmin', 'T min', '°C')}{N('tmax', 'T max', '°C')}</F3><div class="adv-oa-gap"><F2>{N('errMax', 'DC error limit (out)', 'mV', 1e-3)}</F2></div></Group>,
    partc: <Group key="partc" title="Op-amp" badge={part ? 'from library' : undefined} badgeState="ok">{chip}</Group>,
    part: <Group key="part" title={part ? uiText("Op-amp, fields from the part") : uiText("Op-amp (datasheet)")} badge={o.intype === 'cmos' ? 'CMOS input' : 'Bipolar input'} badgeState={cw === 'bad' ? 'bad' : 'ok'}>
      {chip}
      <F3>{N('gbw', 'GBW', 'MHz', 1e6)}{N('a0db', 'Aol', 'dB')}{N('pm', 'Phase margin', '°')}{N('sr', 'Slew rate', 'V/µs', 1e6)}{N('vos', 'Vos max', 'µV', 1e-6)}{N('tcvos', 'Vos drift', 'µV/°C', 1e-6)}{N('ib', 'Ib max', 'pA', 1e-12)}{N('ios', 'Ios max', 'pA', 1e-12)}{N('cmrr', 'CMRR', 'dB')}{N('psrr', 'PSRR', 'dB')}{N('swHi', 'Swing to V+', 'V')}{N('swLo', 'Swing to V−', 'V')}{N('icmHi', 'Input to V+', 'V', 1, { signed: true })}{N('icmLo', 'Input to V−', 'V', 1, { signed: true })}{N('ro', 'Ro open loop', 'Ω')}{N('isc', 'Isc', 'mA', 1e-3)}{N('cin', 'Cin', 'pF', 1e-12)}</F3>
      <Sub>{uiText("Noise")}</Sub><F3>{N('en', 'en', 'nV/√Hz', 1e-9)}{N('fce', '1/f corner', 'Hz')}{N('inn', 'in', 'fA/√Hz', 1e-15)}</F3>
      {pf?.missing.length ? <Note>{tr("Not in the catalog:")} {pf.missing.map(k => LABEL[k] ?? k).join(', ')}{uiText(". The typed values are used.")}</Note> : null}
    </Group>,
    noise: <Group key="noise" title={tr("Noise band")}><Choice label={uiText("Integrate")} value={o.band} options={[['signal', 'Signal band (to fmax)'], ['full', 'Full bandwidth']]} onChange={v => set({ band: v })} /><div class="adv-oa-gap"><F2>{N('fL', 'From', 'Hz')}</F2></div><Choice label={tr("Monte Carlo distribution")} value={o.dist} options={DIST} onChange={v => set({ dist: v })} /></Group>,
  };
  const order: Record<string, string[]> = { design: ['partc', 'stage', 'sig', 'sup'], bw: ['part', 'sig', 'stage'], dc: ['part', 'sup', 'stage'], noise: ['noise', 'part', 'sig'], verify: ['partc', 'stage', 'sig'] };
  const inputs = (full ? ['part', 'stage', 'sig', 'sup', 'noise'] : order[tab] ?? order.design).map(k => grp[k]);

  /* spec, verify */
  const findOpamps = () => set({ 'pick.open': true, 'pick.auto': true, 'pick.place': false });
  const swingFromRail = Math.min(o.vp - r.vodc - r.voPk, r.vodc - r.voPk - o.vn), vosRoom = o.errMax - (r.errWorst - r.budget[0][1]);
  const copySpec = () => { try { void navigator.clipboard?.writeText([`${MODE_NAME[o.mode]} stage, gain ${r.g.toPrecision(4)}`, `R1 ${eng(r.r1, 'Ω', 4)} ${o.series} ±${o.rtol} %`, `Rf ${eng(r.rf, 'Ω', 4)} ${o.series} ±${o.rtol} %`, `GBW ≥ ${eng(gbwFor1pct(r), 'Hz')}`, `Slew ≥ ${eng(r.srNeed * 1.5, 'V/s')}`, `Isc ≥ ${eng(r.ipk * 1.5, 'A')}`].join('\n')); } catch { /* no clipboard */ } };
  const spec = <>
    <Spec rows={[
      { k: 'R1', v: <><b>{eng(r.r1, 'Ω', 4)}</b> {o.series}, ±{o.rtol} %, {o.tcr} ppm/°C</> },
      { k: 'Rf', v: <><b>{eng(r.rf, 'Ω', 4)}</b> {o.series}, ±{o.rtol} %</> },
      ...(o.intype === 'bipolar' || o.mode === 'diff' ? [{ k: o.mode === 'diff' ? 'R3 = R1, R4 = Rf' : 'R at + input (bias)', v: o.mode === 'diff' ? `matched to ${o.rtol} % or a network` : <><b>{eng(nearestS(r.rn, 'E96'), 'Ω')}</b>{" " + uiText("(R1 ∥ Rf)")}</> }] : []),
      { k: 'Op-amp GBW', v: <>≥ <b>{eng(gbwFor1pct(r), 'Hz')}</b>{" " + uiText("(1 % flat to fmax)")}</> },
      { k: 'slew rate', sub: true, v: <>≥ <b>{eng(r.srNeed * 1.5, 'V/s')}</b>{" " + uiText("(needs") + " "}{eng(r.srNeed, 'V/s')})</> },
      { k: 'output swing', sub: true, v: <>≤ <b>{eng(swingFromRail, 'V')}</b> {tr("from the rails at")} {eng(o.rl, 'Ω')}</> },
      { k: 'input range', sub: true, v: <>{tr("includes")} <b>{eng(r.cm0, 'V')}</b> {tr("to")} <b>{eng(r.cm1, 'V')}</b></> },
      { k: 'offset, max', sub: true, v: vosRoom > 0 ? <>≤ <b>{eng(vosRoom / r.ng, 'V')}</b> {tr("for the budget")}</> : <span class="warn">{tr("budget used by other terms")}</span> },
      { k: 'output current', sub: true, v: <>≥ <b>{eng(r.ipk * 1.5, 'A')}</b></> },
      ...(o.cl > 0 ? [{ k: 'Isolation resistor', v: r.lp.pm >= 45 ? 'none' as any : !done ? '…' : isFinite(r.risoNeed) ? <><b>{eng(nearestS(r.risoNeed, 'E24'), 'Ω')}</b> {tr("for")} {r.pmTarget.toFixed(0)}°</> : 'no value reaches 45°' }] : []),
    ]} />
    <Acts><Btn onClick={copySpec}>{tr("Copy")}</Btn><Btn onClick={findOpamps}>{tr("Find op-amps")}</Btn></Acts>
  </>;
  type Kind = 'ac' | 'step' | 'worst' | 'plain';
  const LABEL_OF: Record<Kind, string> = { ac: 'Place and run AC', step: 'Place and run step', worst: 'Place and run worst case', plain: 'Place circuit' };
  const place = (k: Kind) => p.place(LABEL_OF[k], ctx => placeOps(r, ctx.placeAt, null, k === 'step' ? 'step' : k === 'worst' ? 'worst' : 'sin'),
    k === 'ac' ? placeOpen(r) : k === 'step' ? stepOpen(r) : k === 'worst' ? worstOpen(r) : { view: 'schematic', note: 'Placed the stage with the op-amp datasheet values, its load, and probes on IN and OUT.' });
  // a library part as its vendor model: the pin map from its fit, else from its pin names (as the library places it)
  const [modelErr, setModelErr] = useState('');
  const placeModel = async (q: OpPart) => {
    setModelErr('');
    const [{ modelById, fitById }, { rolePinmap }] = await Promise.all([import('@/panels/library/catalog'), import('@/panels/library/pinroles')]);
    const [m, f] = await Promise.all([modelById('opamp', q.id), fitById('opamp', q.id)]);
    const pinmap = (f && Array.isArray((f as any).pinmap) ? (f as any).pinmap : null) ?? (m?.pins?.length ? rolePinmap('opamp', '5pin', m.pins) : null);
    if (!pinmap && m?.pins?.length) { setModelErr(`The pins of ${q.mpn} (${m.pins.join(' ')}) do not name the inputs, the supplies and the output. Place it from the library and wire it by hand.`); return; }
    const ref: ModelRef = { id: q.id, pinmap, fit: (f as any)?.params ?? null };
    await p.place(`Place with ${q.mpn}`, ctx => placeOps(r, ctx.placeAt, ref), modelOpen(r, q.mpn));
  };
  const applySel = () => p.place('Apply to selection', ctx => { const rs = ctx.selection.filter(x => x.type === 'res').sort((a, b) => a.id.localeCompare(b.id)); return rs.slice(0, 2).map((x, i) => ({ op: 'set', id: x.id, key: 'r', value: [r.r1, r.rf][i] })) as any; });
  const nRes = p.ctx.selection.filter(x => x.type === 'res').length;
  const w = oaWorstDC(r), rise = riseTime(r.stepL);
  const verify = <>
    <Table left={[2]} head={['Check', 'Calculator', 'Analysis, measurement', 'Limit']} rows={[
      [`Gain at ${eng(fLow(r), 'Hz')}`, `${db(r.h0).toFixed(2)} dB`, 'AC, gain of V(OUT)', '± 0.1 dB'],
      ['−3 dB bandwidth', eng(r.f3, 'Hz'), 'AC, bw3db of V(OUT)', '± 3 %'],
      ['Phase margin', isFinite(r.lp.pm) ? r.lp.pm.toFixed(1) + '°' : '–', 'Loop gain, break at the output pin', '± 1°'],
      ['Output noise', eng(r.vn, 'V'), `Noise, ${eng(o.fL, 'Hz')} to ${eng(r.fH, 'Hz')}`, '± 5 %'],
      ['Overshoot, small step', done ? pct(r.stS.os, 1) : '…', 'Step run: transient, overshoot of V(OUT)', '± 5 points'],
      [r.g < 0 ? 'Fall time, full swing' : 'Rise time, full swing', done ? eng(rise, 's') : '…', `Step run: transient, ${r.g < 0 ? 'fall' : 'rise'} 10-90 % of V(OUT)`, '± 15 %'],
      ['Output, worst case', `${eng(w.min, 'V', 5)} … ${eng(w.max, 'V', 5)}`, `Worst case: operating point, ${eng(w.vin, 'V')} DC in, tol on R1, Rf${o.mode === 'diff' ? ', R3, R4' : ''}, vos_max on the op-amp`, 'every corner inside'],
    ]} />
    <Acts><Btn pri onClick={() => place('ac')}>{tr("Place and run AC")}</Btn><Btn onClick={() => place('step')}>{tr("Place and run step")}</Btn><Btn onClick={() => place('worst')}>{tr("Place and run worst case")}</Btn><Btn onClick={() => place('plain')}>{tr("Place circuit")}</Btn>{part && <Btn onClick={() => void placeModel(part)}>{tr("Place with")} {part.mpn}</Btn>}<Btn disabled={nRes < 2} onClick={applySel} title={tr("R1 to the first selected resistor, Rf to the second")}>{tr("Apply to selection")}</Btn></Acts>
    {modelErr ? <Warn items={[modelErr]} /> : null}
    {part && <Note>{tr("Place with")} {part.mpn} {tr("places the vendor model")} {part.sub ?? part.mpn} {tr("instead of the datasheet values. Its gain and offset follow the calculator. Its bandwidth and phase margin come from the vendor model's own poles and output stage, which the two-pole model of the calculator only approximates.")}</Note>}
    <Note>The placed op-amp carries the datasheet values above (gbw, gain, pm, slew, vos, vos_tc, ib, ios, rail_hi / rail_lo, icmr_hi / icmr_lo, rout, isc, cmrr_db, psrr_db, cin, en, en_fc, inoise). R1 and Rf carry tol and tc1. The load is RL and CL behind Riso. The step run steps the input by 2 % of the swing, then by the full swing. The worst case sets the bias currents off and the other parts exact. Each run marks its measurements pass or fail. The DC error budget terms other than Vos and the resistors (drift, bias current, PSRR, CMRR) stay calculator-only.</Note>
  </>;
  const pmRight = <span class={r.lp.pm < 45 ? 'warn' : 'ok'}>PM {isFinite(r.lp.pm) ? r.lp.pm.toFixed(0) : '–'}°</span>;
  const errRight = <span class={r.errWorst > o.errMax ? 'warn' : 'ok'}>{eng(r.errWorst, 'V')} {tr("worst")}</span>;
  let panels: any;
  if (full) panels = <>
    <Card title={tr("Result")}><Tiles items={tiles(r, done)} /><div class="adv-scroll">{stageDrawing(r)}<Warn items={W} /></div></Card>
    <Card title={tr("Closed loop and loop gain")} fit right={pmRight}>{plotBode(r, true)}</Card>
    <Card title={tr("Parts")} scroll>{spec}<Acts><Btn pri onClick={() => place('ac')}>{tr("Place and run AC")}</Btn><Btn onClick={() => place('step')}>{tr("Place and run step")}</Btn><Btn onClick={() => place('worst')}>{tr("Place and run worst case")}</Btn></Acts></Card>
    <Card title={tr("Checks")} scroll right={<StateWord rows={ch} />}><RowChecks rows={ch} /></Card>
    <Card title={tr("Output swing vs frequency")} fit>{plotSwing(r, true)}</Card>
    <Card title={tr("DC error budget")} scroll right={errRight}>{budget(r, part?.mpn ?? null)}</Card>
    <Card title={tr("Output noise density")} fit right={`${eng(r.vn, 'V')} rms`}>{plotNoise(r, true)}</Card>
    <Card title={tr("Step response")} fit right={done ? `overshoot ${pct(r.stS.os, 0)}` : ''}>{plotStep(r, true)}</Card>
    <Card title={tr("Gain spread, R tolerance")} fit>{plotHist(r, true)}</Card>
  </>;
  else if (tab === 'design') panels = <>
    <Card title={tr("Result")} span={2}><Tiles items={tiles(r, done)} /><Warn items={W} /></Card>
    <Card title={tr("Stage")} span={2}>{stageDrawing(r)}</Card>
    <Card title={tr("Checks")} right={<StateWord rows={ch} />}><RowChecks rows={ch} /></Card>
    <Card title={tr("Parts")}>{spec}</Card>
    <Card title={tr("Output swing vs frequency")} span={2}>{plotSwing(r, false, 1000, 210)}</Card>
  </>;
  else if (tab === 'bw') panels = <><Card title={tr("Closed loop and loop gain")} span={2} right={pmRight}>{plotBode(r, false, 1000, 300)}</Card><Card title={tr("Step response")}>{plotStep(r, false, 520, 230)}</Card><Card title={tr("Stability")}>{stabTable(r)}</Card></>;
  else if (tab === 'dc') panels = <><Card title={tr("DC error budget")} right={errRight}>{budget(r, part?.mpn ?? null)}</Card><Card title={tr("Gain spread, R tolerance")}>{plotHist(r, false, 520, 230)}</Card></>;
  else if (tab === 'noise') panels = <><Card title={tr("Output noise density")} span={2} right={`${eng(r.vn, 'V')} rms`}>{plotNoise(r, false, 1000, 280)}</Card><Card title={tr("Noise by source")} span={2}>{noiseTable(r)}</Card></>;
  else panels = <Card title={tr("Calculator vs simulation")} span={2}>{verify}</Card>;
  const dots: Record<string, any> = { design: cw, bw: r.lp.pm >= 45 ? 'ok' : r.lp.pm >= 30 ? 'warn' : 'bad', dc: r.errWorst <= o.errMax ? 'ok' : 'warn', noise: r.snr >= 90 ? 'ok' : 'warn', verify: '' };
  const tabs = [{ id: 'design', label: 'Design' }, { id: 'bw', label: 'Bandwidth and stability' }, { id: 'dc', label: 'DC accuracy' }, { id: 'noise', label: 'Noise' }, { id: 'verify', label: 'Verify in simulation' }];
  const overlay = pk.open ? <Picker o={o} r={light} lib={lib} set={set} use={use} place={(q: OpPart) => void placeModel(q)} full={full} /> : undefined;
  return <>{head}<AdvShell full={full} tabs={tabs.map(t => ({ ...t, status: dots[t.id] }))} tab={tab} setTab={t => set({ tab: t })} inputs={inputs} panels={panels} overlay={overlay} /></>;
}

/* ---------------------------------------------------------------- the picker */
function Picker({ o, r, lib, set, use, place, full }: { o: OpampState; r: OpampResult; lib: { rows: OpPart[]; src: PartSource } | null; set: (p: Record<string, any>) => void; use: (q: OpPart) => void; place: (q: OpPart) => void; full: boolean }) {
  const k = o.pick;
  const design = JSON.stringify({ ...o, tab: 0, pick: 0, part: 0, partMpn: 0, ...Object.fromEntries(PARTKEYS.map(x => [x, 0])) });
  const filt = JSON.stringify({ gbwMin: k.gbwMin, srMin: k.srMin, swMax: k.swMax, iqMax: k.iqMax, intype: k.intype, vend: k.vend, hideOver: k.hideOver, hideFail: k.hideFail });
  const quick = useMemo(() => (lib ? rankQuick(o, lib.rows, k) : []), [lib, design, filt]);
  // the leading rows through the nodal analysis, out of render
  const [rows, setRows] = useState<{ key: string; rows: Ranked[] } | null>(null);
  const rkey = design + filt + quick.length + (k.sel ?? '');
  useEffect(() => { const id = setTimeout(() => setRows({ key: rkey, rows: rankLight(o, quick, 30, k.sel, lib?.rows) }), 10); return () => clearTimeout(id); }, [rkey]);
  const ranked = rows?.key === rkey ? rows.rows : quick.slice(0, 30);
  const selId = k.sel && ranked.some(x => x.q.id === k.sel) ? k.sel : (ranked.find(x => !x.fail) ?? ranked[0])?.q.id ?? null;
  const sel = ranked.find(x => x.q.id === selId) ?? null, nPass = quick.filter(x => !x.fail).length;
  const compact = !full, need = <>{MODE_NAME[o.mode]} {r.g.toPrecision(4)}, {eng(o.vp, 'V')} / {eng(o.vn, 'V')}, {eng(o.fmax, 'Hz')}, {eng(o.rl, 'Ω')} ∥ {eng(o.cl, 'F')}{" " + uiText("· GBW ≥") + " "}<b>{eng(gbwFor1pct(r), 'Hz')}</b>{" " + uiText("· slew ≥") + " "}<b>{eng(r.srNeed, 'V/s')}</b>{" " + uiText("· swing") + " "}<b>±{eng(r.voPk, 'V')}</b>{" " + uiText("· DC error ≤") + " "}<b>{eng(o.errMax, 'V')}</b></>;
  const fnum = (key: keyof typeof k, label: string, unit: string, scale: number) => <Num label={label} unit={unit} scale={scale} value={k[key] as number} onChange={x => set({ [`pick.${key}`]: x, 'pick.auto': false })} />;
  const src = lib?.src === 'picker' ? 'the catalog picker data (figures, bench, rating)' : lib?.src === 'figures' ? 'the catalog bench figures. Ib, CMRR, PSRR, drift, noise, input range, Isc and the rating are not in the catalog yet' : 'a sample of 40 catalog parts, all benched';
  const filters = <>
    <Group title={tr("Filters from the design")} badge={`${nPass} pass`} badgeState="ok">
      <F2>{fnum('gbwMin', 'GBW ≥', 'MHz', 1e6)}{fnum('srMin', 'Slew ≥', 'V/µs', 1e6)}{fnum('swMax', 'Swing to rail ≤', 'V', 1)}{fnum('iqMax', 'Iq ≤', 'mA', 1e-3)}</F2>
      <Choice label={tr("Input")} value={k.intype} options={[['any', 'Any'], ['cmos', 'CMOS / JFET'], ['bipolar', 'Bipolar']]} onChange={v => set({ 'pick.intype': v })} />
      <Sub>{tr("Vendor")}</Sub>
      <span class="adv-pills">{VENDORS.map(v => <button key={v} class={'adv-pill sm' + (k.vend[v] !== false ? ' on' : '')} onClick={() => set({ [`pick.vend.${v}`]: k.vend[v] === false })}>{v}</button>)}</span>
      <div class="adv-oa-gap"><Check label={uiText("Hide parts rated below {1}", eng(o.vp - o.vn, 'V'))} on={k.hideOver} onChange={x => set({ 'pick.hideOver': x })} /><Check label={tr("Hide parts that fail")} on={k.hideFail} onChange={x => set({ 'pick.hideFail': x })} /></div>
    </Group>
    <Group title={uiText("Library")}>
      <div class="adv-stat"><span>{uiText("Op-amps in the data")}</span><span>{lib ? lib.rows.length.toLocaleString('en') : '…'}</span></div>
      <div class="adv-stat"><span>{tr("In the filters")}</span><span>{quick.length.toLocaleString('en')}</span></div>
      <div class="adv-stat"><span>{tr("Nodal analysis on")}</span><span>{ranked.length} {tr("leading rows")}</span></div>
      <Note>{tr("Data:")} {src}.</Note>
    </Group>
    <Group title={uiText("Sources")}>
      <div class="adv-oa-src"><Tag src="m" /> {tr("measured on the vendor model")}<br /><Tag src="h" /> {tr("the vendor header lists it as modelled")}<br /><Tag src="d" /> {tr("datasheet value")}<br /><Tag src="a" /> {tr("estimate: typical scaled to a maximum, or a placeholder")}<br /><Tag src={{ c: 'a', t: 'not in catalog' }} /> {tr("the typed value is used")}</div>
      <Note>{uiText("Ranked by worst-case DC error at the output, then by the number of warnings. A part that fails a check is listed last. A part with a figure not in the catalog is ranked with the library's 90th percentile for it (or the typed value if that is worse) and after the parts with every figure.")}</Note>
    </Group>
  </>;
  let n = 0;
  const head = compact ? ['#', 'Part', 'Supply', 'GBW', 'Vos', 'Ib', 'DC error', ''] : ['#', 'Part', 'Supply', 'GBW', 'Slew', 'Vos', 'Ib', 'en 1 kHz', 'PM, CL', 'DC error', 'Noise out', 'Simulate', ''];
  const span = o.vp - o.vn;
  const trow = (x: Ranked) => {
    const q = x.q, v = x.pf.v, over = !!q.rating?.vsmax && q.rating.vsmax < span, st = x.fail ? 'bad' : x.nWarn ? 'warn' : 'ok';
    if (!x.fail) n++;
    const vosT = x.pf.tags.vos;
    return [x.fail ? '–' : n, <>{q.mpn}<span class="adv-oa-sub">{vendorOf(q)} · {(v.intype ?? '') === 'cmos' ? uiText("CMOS/JFET") : v.intype === 'bipolar' ? uiText("bipolar") : uiText("input not in catalog")} · {eng(q.fig.iq, 'A')}</span></>,
      q.rating?.vsmax ? <span class={over ? 'bad' : ''}>{q.rating.vsmax} V</span> : <span class="warn">–</span>, eng(q.fig.gbw, 'Hz', 2), ...(compact ? [] : [eng(q.fig.slew, 'V/s', 2)]),
      <>{eng(v.vos ?? o.vos, 'V', 2)}{vosT ? <Tag src={tagOf(vosT === 'a' ? 'a' : vosT)!} /> : null}</>, x.pf.tags.ib === 'n' ? <span class="warn">n/a</span> : eng(v.ibHot || v.ib || 0, 'A', 2),
      ...(compact ? [] : [x.pf.noiseOk ? eng(v.en!, 'V', 2) : <span class="warn">n/a</span>, x.full ? <span class={x.r.lp.pm < 45 ? 'warn' : ''}>{x.r.lp.pm.toFixed(0)}°</span> : '…']),
      x.gaps.length ? <span title={uiText("Not in the catalog: {1}", x.gaps.map(g => LABEL[g] ?? g).join(', '))}><b class="warn">{eng(x.r.errWorst, 'V')}</b><Tag src={{ c: 'a', t: 'gaps' }} /></span> : <b>{eng(x.r.errWorst, 'V')}</b>, ...(compact ? [] : [x.full ? eng(x.r.vn, 'V') : '…', <Tag src={{ c: q.sim === 'runs' || q.sim === 'converted' ? 'm' : 'a', t: simText(q) }} />]), <Icon st={st} />];
  };
  const table = <section class="adv-card">
    <div class="adv-ct">{tr("Ranked parts")}<span class="r"><span class="ok">{nPass} {tr("of")} {quick.length}{" " + uiText("pass")}</span></span></div>
    <div class="adv-scroll">{!lib ? <Note>{tr("Loading the library.")}</Note> : ranked.length ? <Table cls="adv-oa-rank" left={[1]} head={head} rows={ranked.map(trow)} onRow={i => set({ 'pick.sel': ranked[i].q.id, 'pick.place': false })} rowCls={i => (ranked[i].fail ? 'fail' : '') + (ranked[i].q.id === selId ? ' sel' : '')} title={i => ranked[i].why.join(', ')} /> : <Note>{tr("No part passes the filters.")}</Note>}</div>
  </section>;
  const detail = <section class="adv-card">
    <div class="adv-ct">{sel ? <span class="adv-oa-pn">{sel.q.mpn} <span>{vendorOf(sel.q)}</span></span> : uiText("Part")}{sel && <span class="r"><span class={sel.fail ? 'bad' : sel.nWarn ? 'warn' : 'ok'}>{sel.fail ? uiText("Fails") : sel.nWarn ? uiText("Marginal") : uiText("Passes")}</span></span>}</div>
    <div class="adv-scroll">{sel ? <Detail x={sel} o={o} use={use} place={place} setPlace={(on: boolean) => set({ 'pick.place': on })} /> : <Note>{tr("Pick a row.")}</Note>}</div>
  </section>;
  const budgetTop = <section class="adv-card"><div class="adv-ct">{tr("DC error budget, top parts")}</div><div class="adv-scroll"><BudgetTop rows={ranked} o={o} sel={selId} onSel={id => set({ 'pick.sel': id })} /></div></section>;
  const how = <section class="adv-card"><div class="adv-ct">{tr("Bench per figure")}</div><div class="adv-scroll">{sel ? <How x={sel} o={o} /> : null}</div></section>;
  return <PickerShell title={uiText("Op-amp from library")} need={need} onBack={() => set({ 'pick.open': false })}
    right={<span class="adv-hp"><span class="l">{tr("Worst case from")}</span><Pills value={o.basis} options={[['max', 'Estimated max'], ['typ', 'Model typical']]} onChange={v => set({ basis: v })} /></span>}
    filters={filters} table={table} detail={detail} bottomLeft={budgetTop} bottomRight={how} />;
}
function Detail({ x, o, use, place, setPlace }: { x: Ranked; o: OpampState; use: (q: OpPart) => void; place: (q: OpPart) => void; setPlace: (on: boolean) => void }) {
  const q = x.q, b = q.bench, f = q.fig, v = x.pf.v, t = x.pf.tags, mx = o.basis === 'max', span = o.vp - o.vn, over = !!q.rating?.vsmax && q.rating.vsmax < span, r = x.r;
  const T = (s: SrcTag) => <Tag src={s} />, NIC = <Tag src={{ c: 'a', t: 'not in catalog' }} />;
  const rows: { k: string; v: any }[] = [
    { k: 'Supply rating', v: q.rating?.vsmax ? <>{q.rating.vsmax} {tr("V total")}{T(q.rating.src === 'h' ? 'h' : 'd')}{over ? <span class="bad"> {tr("below")} {eng(span, 'V')}</span> : null}</> : NIC },
    { k: 'GBW, slew', v: <>{eng(f.gbw, 'Hz')}, {eng(f.slew, 'V/s')}{T('m')}</> },
    { k: 'Aol, PM, Zout', v: <>{f.a0_db.toFixed(0)} dB, {f.pm.toFixed(0)}°, {eng(f.zout, 'Ω')}{T('m')}</> },
    { k: `Swing at 10 kΩ, ±${f.vs ?? 5} V`, v: <>{eng(f.vout_min, 'V')} … {eng(f.vout_max, 'V')}{T('m')}</> },
    { k: 'Vos', v: x.pf.vosMod ? <>{eng(Math.abs(b?.vos ?? f.vos), 'V')} {tr("model typ")}{mx ? <> · {eng(v.vos!, 'V')} {tr("max")}{T('a')}</> : T('m')}</> : <>{uiText("not in the model ·") + " "}{eng(v.vos!, 'V')} {tr("used")}{T('a')}</> },
    { k: 'Vos drift', v: !b || b.drift === null ? NIC : x.pf.driftMod ? <>{eng(b.drift, 'V/°C')} typ{mx ? <> · {eng(v.tcvos!, 'V/°C')} {tr("max")}{T('a')}</> : T('m')}</> : <>{uiText("not in the model ·") + " "}{eng(v.tcvos!, 'V/°C')} {tr("used")}{T('a')}</> },
    { k: 'Ib, Ios at 25 °C', v: !b || b.ib === null ? NIC : <>{eng(Math.abs(b.ib), 'A')}, {eng(Math.abs(b.ios ?? 0), 'A')}{T('m')}</> },
    { k: 'Ib at 125 °C', v: !b || !(b.ibHot ?? b.ib125) ? NIC : <>{eng(Math.abs((b.ibHot ?? b.ib125)!), 'A')}{T('m')}{x.pf.ibTemp ? '' : x.pf.cmos ? " " + uiText("· flat in the model, doubled per 10 °C in the budget") : ''}</> },
    { k: 'CMRR, PSRR', v: !b || b.cmrr === null ? NIC : <>{b.cmrr.toFixed(0)} dB, {b.psrr !== null && b.psrr > 40 ? b.psrr.toFixed(0) + ' dB' : 'n/a'}{T('m')}</> },
    { k: 'en at 10 Hz, 1 kHz', v: !b || b.en1k === null ? NIC : x.pf.noiseOk ? <>{eng(b.en10 ?? NaN, 'V/√Hz')}, {eng(b.en1k, 'V/√Hz')}{T('m')}</> : <span class="warn">{tr("model noise not physical")}</span> },
    { k: 'in', v: !b ? NIC : b.in1k ? <>{eng(b.in1k, 'A/√Hz')}{T('m')}</> : <>{tr("below the bench resolution")}{T('a')}</> },
    { k: 'Input range to the rails', v: !b || b.vcmLo === null ? NIC : <>{eng(b.vcmLo, 'V')} / {eng(b.vcmHi ?? NaN, 'V')}{T('m')}</> },
    { k: 'Isc, Iq', v: <>{!b || b.isc === null ? uiText("Isc not in catalog") : eng(b.isc, 'A')}, {eng(f.iq, 'A')}{T('m')}</> },
    { k: 'Header lists', v: q.hdr?.length ? <>{q.hdr.map(h => ({ vos: 'Vos', drift: 'drift', ib: 'Ib', ios: 'Ios', cmrr: 'CMRR', psrr: 'PSRR', en: 'en', in: 'in', icm: 'Vcm range', isc: 'Isc' } as Record<string, string>)[h] ?? h).join(', ')}{T('h')}</> : 'no list in the file' },
    { k: 'Simulate', v: `vendor subcircuit ${q.sub ?? q.mpn}, ${simText(q)}` },
    { k: 'Live view', v: q.live ? `${q.live === 'approx' ? 'approximate' : q.live === 'exact' ? 'exact' : 'Simulate only'}${q.fitErr !== null && q.fitErr !== undefined ? `, fit error ${(100 * q.fitErr).toFixed(2)} %` : ''}` : NIC },
  ];
  const pl = o.pick.place;
  return <>
    <div class="adv-spec">{rows.map((rw, i) => <div key={i} class="row"><span>{rw.k}</span><span>{rw.v}</span></div>)}</div>
    <div class="adv-oa-gap"><Tiles items={[
      { k: 'DC error', v: eng(r.errWorst, 'V'), s: `worst, ${mx ? 'est. max' : 'typical'}`, state: r.errWorst > o.errMax ? 'warn' : undefined },
      { k: 'Noise out', v: x.full ? eng(r.vn, 'V') : '…', s: `rms to ${eng(r.fH, 'Hz')}` },
      { k: 'Phase margin', v: x.full ? `${r.lp.pm.toFixed(0)}°` : '…', s: `${eng(o.cl, 'F')} load`, state: r.lp.pm < 45 ? 'warn' : undefined },
      { k: 'Swing spare', v: eng(Math.min(r.headHi, r.headLo), 'V'), s: 'at the rails', state: Math.min(r.headHi, r.headLo) < 0 ? 'bad' : undefined },
    ]} /></div>
    {x.why.length || x.pf.notes.length ? <Warn items={[[...x.why.map(w => `${w}: see Checks.`), ...x.pf.notes].join(' ')]} /> : null}
    <Acts><Btn pri onClick={() => use(q)}>{tr("Use this part")}</Btn><Btn onClick={() => setPlace(!pl)}>{tr("Show what is placed")}</Btn><Btn onClick={() => place(q)}>{tr("Place with this model")}</Btn></Acts>
    {pl && <pre class="adv-pre">{`U_OA ${q.sub ?? q.mpn}   vendor subcircuit${q.file ? `, ${q.file}` : ''}
pins IN+ IN− V+ V− OUT, rails ${eng(o.vp, 'V')} / ${eng(o.vn, 'V')}
Simulate: the vendor model, ${simText(q)}.
Live view: ${q.live === 'approx' ? `approximate, the behavioural op-amp fitted to the model's bench${q.fitErr != null ? `, largest fit error ${(100 * q.fitErr).toFixed(2)} %` : ''}.` : q.live ? q.live : 'not in catalog.'}
Load ${eng(o.rl, 'Ω')} ∥ ${eng(o.cl, 'F')}${o.riso > 0 ? ` behind Riso ${eng(o.riso, 'Ω')}` : ''}, R1 ${eng(r.r1, 'Ω')}, Rf ${eng(r.rf, 'Ω')}.`}</pre>}
  </>;
}
function BudgetTop({ rows, o, sel, onSel }: { rows: Ranked[]; o: OpampState; sel: string | null; onSel: (id: string) => void }) {
  const top = rows.filter(x => !x.fail).slice(0, 7), s = rows.find(x => x.q.id === sel);
  if (s && !top.includes(s)) top.push(s);
  if (!top.length) return <Note>{tr("No part passes the filters.")}</Note>;
  const m = Math.max(...top.map(x => x.r.errWorst), o.errMax);
  const seg: [string, string, number[] | null][] = [['Offset', '#FF6B00', [0]], ['Drift', '#FF8800', [1]], ['Bias current', '#F59E0B', [2]], ['PSRR, CMRR', '#A783E3', [3, 4]], ['Gain terms', '#3B82F6', null]];
  const share = (x: Ranked) => x.r.budget.filter(b => b[2] === 'off' || b[0] === 'Open-loop gain').reduce((a, b) => a + b[1], 0);
  const resShare = top[0].r.budget.filter(b => b[2] === 'gain' && b[0] !== 'Open-loop gain').reduce((a, b) => a + b[1], 0);
  return <>
    <Legend items={[...seg.map(([t, c]) => [c, t] as [string, string]), ['#EF4444', `limit ${eng(o.errMax, 'V')}`, true]]} />
    <div class="adv-oa-eb">{top.map(x => {
      const bd = x.r.budget, val = (sg: [string, string, number[] | null]) => (sg[2] ? sg[2].reduce((a, i) => a + bd[i][1], 0) : bd.filter(b => b[2] === 'gain').reduce((a, b) => a + b[1], 0));
      return <div key={x.q.id} class={'row' + (x.q.id === sel ? ' sel' : '')} onClick={() => onSel(x.q.id)}><span class="n">{x.q.mpn}</span><span class="bar">{seg.map(sg => <i key={sg[0]} style={{ width: `${(val(sg) / m) * 100}%`, background: ({ '#FF6B00': 'var(--accent)', '#FF8800': 'var(--accent-hi)', '#F59E0B': 'var(--warn)', '#A783E3': 'var(--ai)', '#3B82F6': 'var(--info)' } as Record<string, string>)[sg[1]] }} />)}<b style={{ left: `${(o.errMax / m) * 100}%` }} /></span><span class="v">{eng(x.r.errWorst, 'V')}</span></div>;
    })}</div>
    <Note>{tr("Worst case at")} {o.tmin} {tr("to")} {o.tmax} °C, {o.basis === 'max' ? uiText("estimated maximum values") : uiText("model typical values")}{uiText(". The resistors give") + " "}{eng(resShare, 'V')} {tr("of every total. The op-amp adds")} {eng(Math.min(...top.map(share)), 'V')} {tr("to")} {eng(Math.max(...top.map(share)), 'V')} {tr("here.")}</Note>
  </>;
}
function How({ x, o }: { x: Ranked; o: OpampState }) {
  const rows: [string, string, SrcTag][] = [['GBW, slew, Aol, PM, Zout, swing, Iq, Vos', 'catalog bench (model-figures), ±5 V, 10 kΩ', 'm'], ['Ib, Ios, CMRR, input range', 'follower, DC sweep of Vcm from rail to rail', 'm'], ['PSRR', 'V+ changed by ±10 %', 'm'], ['Drift, Ib at temperature', 'DC sweep of TEMP, −40 to 125 °C', 'm'], ['en', '.noise at 10 Hz and 1 kHz, source 0 Ω', 'm'], ['in', '.noise with 1 MΩ at the + input, minus en and 4kTR', 'm'], ['Isc', 'output shorted, input 1 V', 'm'], ['Vos, drift, Ib maxima', o.basis === 'max' ? 'typical × 4 (Vos), × 3 (drift, Ib, Ios), CMRR and PSRR − 10 dB' : 'not used: typical values', 'a'], ['Supply rating, rail-to-rail class', 'datasheet', 'd']];
  return <>
    <Table cls="adv-oa-how" left={[0, 1]} head={['Figure', 'Method', 'Source']} rows={rows.map(([a, b, c]) => [a, b, <Tag src={c} />])} />
    <Note>{x.q.mpn}: {x.q.bench ? uiText("about 3 s of ngspice runs on the vendor model") : uiText("the catalog bench figures only, the bench on the vendor model is not in the catalog yet")}{uiText(". The vendor model gives typical values (TI's own models match the typical column of the datasheet). The worst case needs the maximum column, a catalog field to add.")}</Note>
  </>;
}
