import { uiText, tr } from '@/locales/language';
// dB, levels and RF budget, Advanced view (0.8.1). Layout of the design mockup (dB, levels and RF budget).
import { useMemo, useState } from 'preact/hooks';
import type { AdvViewProps } from '../../types';
import { AdvShell, Card, Group, F2, F3, Sub, Num, Text, Check, Tiles, Warn, Note, Table, Legend, Plot, Btn, Acts, HeadPills, Pills, type Tile } from '../kit';
import { eng, pct } from '../plot';
import { Pic, VerifyTable } from '../pcbui';
import { dbSolveAll, UNITS, fmtLv, fdb, KB, C0 } from './model';
import { levelOps, chainOps, noiseChainOps, mismatchOps, dbVerify, levelOpen, chainOpen, mismatchOpen } from './place';
import '../parts.css';

const log10 = Math.log10, dbp = (x: number) => 10 * log10(x);

function Levels({ r, wide }: { r: any; wide: boolean }) {
  const a = r.a, u = a.lv.unit, half = Math.ceil(UNITS.length / 2);
  const rows = Array.from({ length: half }, (_, i) => { const A = UNITS[i], B = UNITS[i + half]; return [A[1], <span class={A[0] === u ? 'w' : ''}>{fmtLv(A[0], r.lvl[A[0]])}</span>, B ? B[1] : '', B ? <span class={B[0] === u ? 'w' : ''}>{fmtLv(B[0], r.lvl[B[0]])}</span> : '']; });
  const hl = Math.max(0, UNITS.findIndex(x => x[0] === u)) % half;
  return (
    <>
      <Table head={['Unit', 'Value', 'Unit', 'Value']} left={[0, 2]} hl={hl} rows={rows} />
      <Ruler r={r} wide={wide} />
      <Note>{tr("Into")} {eng(a.lv.z, 'Ω')}, {a.lv.wave === 'custom' ? uiText("crest factor") + " " + r.cf.toFixed(2) : a.lv.wave}{" " + uiText("(crest factor") + " "}{r.cf.toFixed(2)}{uiText("). dBV, dBu, dBµV and V are independent of the impedance. dBm, W and A depend on it.")}{a.lv.z === 50 ? " " + uiText("In 50 Ω: dBµV = dBm + 107.0.") : a.lv.z === 75 ? " " + uiText("In 75 Ω: dBmV = dBm + 48.75.") : ''}</Note>
    </>
  );
}
function Ruler({ r, wide }: { r: any; wide: boolean }) {
  if (![r.lvl.dBV, r.lvl.dBm, r.lvl.dBu].every(isFinite)) return <Note>{tr("The level is outside the range the ruler can draw.")}</Note>;   // an infinite level made the tick loop run until the string overflowed
  const W = wide ? 1000 : 520, H = 118, l = 50, rr = 10, span = wide ? 90 : 60, x0 = r.lvl.dBV - span, x1 = r.lvl.dBV + span, X = (v: number) => l + (v - x0) / (x1 - x0) * (W - l - rr);
  const sc: [string, number][] = [['dBm', r.lvl.dBm - r.lvl.dBV], ['dBV', 0], ['dBu', r.lvl.dBu - r.lvl.dBV], ['dBµV', 120]];
  let g = '';
  sc.forEach(([n, off], i) => {
    const y = 24 + i * 27; g += `<text x="4" y="${y + 4}" font-size="11" fill="#888">${n}</text><line x1="${l}" x2="${W - rr}" y1="${y}" y2="${y}" stroke="#2A2A2A"/>`;
    for (let v = Math.ceil((x0 + off) / 10) * 10; v <= x1 + off; v += 10) { const x = X(v - off); g += `<line x1="${x}" x2="${x}" y1="${y - 4}" y2="${y + 4}" stroke="#555"/>`; if (Math.round(v) % 20 === 0) g += `<text x="${x}" y="${y - 6}" font-size="9" fill="#888" text-anchor="middle">${Math.round(v)}</text>`; }
  });
  g += `<line x1="${X(r.lvl.dBV)}" x2="${X(r.lvl.dBV)}" y1="6" y2="${H - 8}" stroke="#FF6B00" stroke-width="1.6"/>`;
  return <Pic svg={`<svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;display:block">${g}</svg>`} />;
}
function Chain({ r }: { r: any }) {
  const c = r.ch, nm = (s: any, i: number) => s.n || `Stage ${i + 1}`;
  const rows: any[][] = c.rows.map((x: any, i: number) => [nm(x.s, i), fdb(x.s.g, ''), fdb(x.s.nf, ''), x.s.oip3 === Infinity ? '∞' : fdb(x.s.oip3 - x.s.g, ''), fdb(x.Gd, ''), fdb(x.NF, '', 2), fdb(x.IIP3, ''), pct(c.share[i], 0), pct(c.ipShare[i], 0)]);
  rows.push([<b>{tr("Whole chain")}</b>, '', '', '', <b>{fdb(c.Gd, '')}</b>, <b>{fdb(c.NF, '', 2)}</b>, <b>{fdb(c.IIP3, '')}</b>, '', '']);
  return (
    <>
      <Table head={['Stage', 'G', 'NF', 'IIP3', 'ΣG', 'ΣNF', 'ΣIIP3', 'Noise', 'IM3']} left={[0]} rows={rows} />
      <Note>{tr("Noise floor in")} {eng(r.a.nz.bw, 'Hz')}: {fdb(c.N0 + c.NF, 'dBm')}{" " + uiText("at the input. SFDR") + " "}{fdb(c.sfdr, 'dB')}{uiText(". SNR at") + " "}{fdb(r.a.pin, 'dBm', 0)}: {fdb(r.snrOut, 'dB')}. IIP3 in dBm. Noise and IM3 columns: each stage's share of the added noise and of the third-order products. NF by Friis, intercepts by 1/IIP3 = Σ G<sub>{tr("before")}</sub>/IIP3<sub>k</sub>{" " + uiText("(coherent, worst case).")}</Note>
    </>
  );
}
function diagram(r: any, fill: boolean) {
  const a = r.a, c = r.ch, n = c.rows.length, sig: [number, number][] = [[0, a.pin]], noi: [number, number][] = [[0, c.N0]], im: [number, number][] = [], oip: [number, number][] = [];
  c.rows.forEach((x: any, i: number) => { sig.push([i + 1, x.pout]); noi.push([i + 1, x.nout]); if (isFinite(x.im3)) im.push([i + 1, x.im3]); if (isFinite(x.OIP3)) oip.push([i + 1, x.OIP3]); });
  const names = ['in', ...c.rows.map((x: any, i: number) => (x.s.n || 'S' + (i + 1)).split(' ')[0])];
  const ys = [...sig, ...noi, ...im].map(p => p[1]).filter(isFinite);
  return <><Legend items={[['#FF6B00', 'signal'], ['#3B82F6', `noise in ${eng(a.nz.bw, 'Hz')}`], ['#EF4444', 'IM3 products', true], ['#888', 'output IP3', true]]} />
    <Plot fill={fill} o={{ series: [{ pts: sig, c: '#FF6B00' }, { pts: noi, c: '#3B82F6' }, { pts: im, c: '#EF4444', dash: '5 4', w: 1.5 }, { pts: oip, c: '#888', dash: '3 3', w: 1.2 }], xr: [0, n], yr: [Math.min(...ys) - 8, Math.max(...ys, ...oip.map(p => p[1])) + 6], xl: 'along the chain', yl: 'dBm', fx: v => names[Math.round(v)] || '', fy: v => v.toFixed(0) }} /></>;
}
function Noise({ r, fill, compact }: { r: any; fill: boolean; compact: boolean }) {
  const a = r.a, t: Tile[] = [{ k: 'Noise floor', v: fdb(r.NB, 'dBm'), s: `kT ${fdb(r.kT, 'dBm/Hz', 2)} + 10 log B` }, { k: 'Noise figure', v: fdb(r.nf, 'dB', 2), s: a.nz.src === 'chain' ? 'from the gain chain' : 'typed', accent: true }, { k: 'Sensitivity', v: fdb(r.sens, 'dBm'), s: `for ${fdb(a.nz.snr, 'dB', 0)} SNR`, accent: true },
    { k: 'Noise temperature', v: `${r.Te.toFixed(0)} K`, s: 'Te = 290 (F − 1)' }, { k: 'Resistor noise', v: `${eng(r.vnd * 1e9, '', 3)} nV/√Hz`, s: `${eng(a.nz.r, 'Ω')} at ${a.nz.tK} K` }, { k: 'Noise in B', v: eng(r.vn, 'V'), s: 'rms, √(4kTRB)' }].slice(0, compact ? 3 : 6);
  const ser = [1, 3, 6, 10].map((nf, i) => { const pts: [number, number][] = []; for (let k = 0; k <= 30; k++) { const b = 1e3 * Math.pow(1e5, k / 30); pts.push([b, r.kT + dbp(b) + nf + a.nz.snr]); } return { pts, c: ['#22C55E', '#3B82F6', '#FFE14D', '#EF4444'][i], w: 1.4 }; });
  return <><Tiles items={t} cols={3} /><Legend items={[['#22C55E', 'NF 1'], ['#3B82F6', 'NF 3'], ['#FFE14D', 'NF 6'], ['#EF4444', 'NF 10 dB']]} />
    <Plot fill={fill} o={{ logx: true, series: ser, xl: 'bandwidth', yl: 'sensitivity (dBm)', fx: v => eng(v, 'Hz', 1), fy: v => v.toFixed(0), pts: [{ x: a.nz.bw, y: r.sens, c: '#FF6B00', t: fdb(r.sens, 'dBm') }] }} /></>;
}
function Link({ r, fill, compact }: { r: any; fill: boolean; compact: boolean }) {
  const k = r.a.lk, pts: [number, number][] = []; for (let q = 0; q <= 40; q++) { const d = 10 * Math.pow(1e4, q / 40); pts.push([d, r.eirp - 20 * log10(4 * Math.PI * d * k.f / C0) + k.grx - k.lrx]); }
  const s: any = r.margin >= k.fade ? undefined : r.margin >= 0 ? 'warn' : 'bad';
  const t: Tile[] = [{ k: 'Received', v: fdb(r.pr, 'dBm'), s: `path loss ${fdb(r.fspl, 'dB')}` }, { k: 'Margin', v: fdb(r.margin, 'dB'), s: `need ≥ ${fdb(k.fade, 'dB', 0)} fade margin`, state: s as any, accent: !s }, { k: 'Range', v: eng(r.dmax, 'm'), s: 'free space, with the fade margin' },
    { k: 'EIRP', v: fdb(r.eirp, 'dBm'), s: `limit ${fdb(k.eirp, 'dBm', 2)}`, state: (r.eirp > k.eirp ? 'bad' : undefined) as any }, { k: 'Fresnel zone', v: `${r.fres.toFixed(1)} m`, s: 'mid-path radius, keep 60 % clear' }, { k: 'Path loss slope', v: '20 dB/dec', s: 'free space, 30 to 40 near ground' }].slice(0, compact ? 3 : 6);
  return <><Tiles items={t} cols={3} /><Legend items={[['#FF6B00', 'received power'], ['#3B82F6', 'sensitivity', true], ['#22C55E', 'with fade margin', true]]} />
    <Plot fill={fill} o={{ logx: true, series: [{ pts, c: '#FF6B00' }], xl: 'distance (m)', yl: 'dBm', fx: v => eng(v, 'm', 1), fy: v => v.toFixed(0), hl: [{ y: r.sens, c: '#3B82F6', t: 'sensitivity' }, { y: r.sens + k.fade, c: '#22C55E', t: 'sensitivity + fade margin' }], vl: [{ x: k.d, c: '#888', t: eng(k.d, 'm') }, ...(r.dmax > 10 && r.dmax < 1e5 ? [{ x: r.dmax, c: '#22C55E', t: `max ${eng(r.dmax, 'm')}`, dy: 14 }] : [])] }} /></>;
}
function Adc({ r, fill, compact }: { r: any; fill: boolean; compact: boolean }) {
  const a = r.a.adc, js = [0.1e-12, 0.5e-12, 1e-12, 5e-12], cols = ['#22C55E', '#3B82F6', '#FFE14D', '#EF4444'];
  const ser = js.map((j, i) => { const pts: [number, number][] = []; for (let q = 0; q <= 40; q++) { const f = 1e5 * Math.pow(1e4, q / 40); pts.push([f, -dbp(10 ** (2 * log10(2 * Math.PI * f * j)) + 10 ** (-Math.min(a.snrDs, r.snrQ) / 10))]); } return { pts, c: cols[i], w: 1.4 }; });
  const s = r.nfDeg <= 0.5 ? undefined : r.nfDeg <= 2 ? 'warn' : 'bad';
  const all: Tile[] = [{ k: 'SNR, Nyquist', v: fdb(r.snrN, 'dB'), s: `ideal ${fdb(r.snrQ, 'dB')}, jitter ${fdb(r.snrJ, 'dB')}` }, { k: 'ENOB', v: `${r.enob.toFixed(1)} bits`, s: '(SNR − 1.76) / 6.02' }, { k: 'SNR in band', v: fdb(r.snrB, 'dB'), s: `process gain ${fdb(r.pg, 'dB')}`, accent: true },
    { k: 'Noise density', v: fdb(r.nsdFs, 'dBFS/Hz'), s: `${fdb(r.nsd, 'dBm/Hz')}, FS ${fdb(r.pfs, 'dBm')}` }, { k: 'ADC noise figure', v: fdb(r.nfAdc, 'dB'), s: `in ${eng(a.zin, 'Ω')}` }, { k: 'Chain + ADC NF', v: fdb(r.nfTot, 'dB', 2), s: `ADC adds ${fdb(r.nfDeg, 'dB', 2)}`, state: s as any }];
  return <><Tiles items={all.filter((_, i) => !compact || [0, 2, 5].includes(i))} cols={3} /><Legend items={js.map((j, i) => [cols[i], `${eng(j, 's', 2)} jitter`] as [string, string])} />
    <Plot fill={fill} o={{ logx: true, series: ser, xl: 'input frequency', yl: 'SNR (dB)', fx: v => eng(v, 'Hz', 1), fy: v => v.toFixed(0), yr: [Math.min(...ser.flatMap(q => q.pts.map(p => p[1]))) - 3, r.snrQ + 6], hl: [{ y: r.snrQ, c: '#888', t: `${a.bits}-bit ideal` }], pts: [{ x: a.fin, y: r.snrN, c: '#FF6B00', t: fdb(r.snrN, 'dB'), left: true }] }} /></>;
}
function smith(r: any) {
  const m = r.mm, W = 230, H = 230, cx = 115, cy = 115, R = 105, X = (g: number) => cx + g * R, Y = (g: number) => cy - g * R;
  let g = `<defs><clipPath id="uc"><circle cx="${cx}" cy="${cy}" r="${R}"/></clipPath></defs><circle cx="${cx}" cy="${cy}" r="${R}" fill="none" stroke="#555"/><line x1="${cx - R}" x2="${cx + R}" y1="${cy}" y2="${cy}" stroke="#2A2A2A"/>`;
  for (const rr of [0.2, 0.5, 1, 2, 5]) g += `<circle cx="${X(rr / (1 + rr))}" cy="${cy}" r="${R / (1 + rr)}" fill="none" stroke="#2A2A2A"/><text x="${X((rr - 1) / (rr + 1)) + 2}" y="${cy - 3}" font-size="9" fill="#888">${rr}</text>`;
  g += `<g clip-path="url(#uc)">${[0.2, 0.5, 1, 2, 5].flatMap(x => [x, -x]).map(x => `<circle cx="${X(1)}" cy="${Y(1 / x)}" r="${R / Math.abs(x)}" fill="none" stroke="#2A2A2A"/>`).join('')}</g>`;
  g += `<circle cx="${cx}" cy="${cy}" r="${m.g * R}" fill="none" stroke="#3B82F6" stroke-dasharray="4 3"/><circle cx="${X(m.gr)}" cy="${Y(m.gi)}" r="4.5" fill="#FF6B00"/><text x="${Math.min(X(m.gr) + 7, 150)}" y="${Y(m.gi) - 6}" font-size="11" fill="#FF6B00">${eng(r.a.mm.r, '')}${r.a.mm.x >= 0 ? '+' : '−'}j${eng(Math.abs(r.a.mm.x), '')} Ω</text>`;
  return `<svg viewBox="0 0 ${W} ${H}" style="width:100%;max-width:${W}px;display:block;margin:auto">${g}</svg>`;
}
function Mismatch({ r }: { r: any }) {
  const m = r.mm, a = r.a, s = m.rl >= 15 ? undefined : m.rl >= 10 ? 'warn' : 'bad', sw = [1.1, 1.2, 1.5, 2, 3];
  const t: Tile[] = [{ k: '|Γ|', v: `${m.g.toFixed(3)} ∠${m.ang.toFixed(0)}°`, s: `Z0 ${eng(a.z0, 'Ω')}` }, { k: 'Return loss', v: fdb(m.rl, 'dB'), s: 'aim ≥ 15 dB', state: s as any, accent: !s }, { k: 'VSWR', v: m.vswr < 100 ? m.vswr.toFixed(2) : '–' }, { k: 'Mismatch loss', v: fdb(m.ml, 'dB', 2), s: `${pct(m.pt, 1)} delivered` }, { k: 'Uncertainty', v: `${fdb(m.mu[0], '', 2)} / +${m.mu[1].toFixed(2)} dB`, s: `with source |Γ| ${a.mm.gs}` }];
  return <><div class="adv-parts-two"><Pic svg={smith(r)} /><Tiles items={t} cols={2} /></div>
    <Table head={['VSWR', 'Return loss', '|Γ|', 'Mismatch loss']} hl={sw.findIndex(s => m.vswr <= s)} rows={sw.map(s => { const g = (s - 1) / (s + 1); return [s.toFixed(1), fdb(-20 * log10(g), 'dB'), g.toFixed(3), fdb(-dbp(1 - g * g), 'dB', 2)]; })} /></>;
}
function Ratios({ r }: { r: any }) {
  const rt = r.a.rt, refs = [-20, -10, -6, -3, 0, 3, 6, 10, 20], pfx: [string, number][] = [['T', 1e12], ['G', 1e9], ['M', 1e6], ['k', 1e3], ['', 1], ['m', 1e-3], ['µ', 1e-6], ['n', 1e-9], ['p', 1e-12]];
  const t: Tile[] = [{ k: `${fdb(rt.db, 'dB', 2)} as ${r.pw ? 'power' : 'voltage'}`, v: `× ${+r.ratio.toPrecision(5)}`, s: `as ${r.pw ? 'voltage' : 'power'}: × ${+(r.pw ? Math.sqrt(r.ratio) : r.ratio * r.ratio).toPrecision(4)}`, accent: true },
    { k: `${fdb(rt.a, 'dBm', 1)} + ${fdb(rt.b, 'dBm', 1)}`, v: fdb(r.sumInc, 'dBm', 2), s: 'two signals, power sum (uncorrelated)' }, { k: 'In phase / opposed', v: `${fdb(r.sumCoh, '', 2)} / ${fdb(r.diffCoh, '', 2)}`, s: 'same frequency, coherent' }, { k: 'Engineering form', v: eng(rt.pv, '', 4), s: 'SI prefix' }];
  return <><Tiles items={t} cols={2} /><div class="adv-parts-two">
    <Table head={['dB', 'Voltage', 'Power']} hl={refs.indexOf(Math.round(rt.db))} rows={refs.map(d => [fdb(d, ''), String(+(10 ** (d / 20)).toPrecision(3)), String(+(10 ** (d / 10)).toPrecision(3))])} />
    <Table head={['Prefix', 'Value']} rows={pfx.map(([p, m]) => { const v = rt.pv / m, q = Math.abs(v); return [p || '(none)', q !== 0 && (q < 1e-3 || q >= 1e6) ? v.toExponential(3).replace('e', ' × 10^') : String(+v.toPrecision(5))]; })} /></div></>;
}

export default function View({ a, set, full, Head, place }: AdvViewProps) {
  const key = JSON.stringify({ ...a, tab: 0 });
  const r = useMemo(() => dbSolveAll(a), [key]);
  const [busy, setBusy] = useState(false);
  const tab: string = a.tab ?? 'levels';
  const nm = (path: string, k: string) => ({ value: (a as any)[path][k], onChange: (x: number) => set({ [`${path}.${k}`]: x }) });
  const num = (label: string, path: string, k: string, unit: string, scale = 1, extra: object = {}) => <Num label={label} unit={unit} scale={scale} {...nm(path, k)} {...extra} />;
  const pills = (path: string, k: string, opts: [string, string][]) => <Pills small value={String((a as any)[path][k])} options={opts} onChange={v => set({ [`${path}.${k}`]: isNaN(+v) ? v : +v })} />;
  const uName = UNITS.find(u => u[0] === a.lv.unit)?.[1] ?? '';
  const setSt = (i: number, patch: any) => set({ chain: a.chain.map((s: any, j: number) => (j === i ? { ...s, ...patch } : s)) });

  const gLvl = <Group key="lvl" title={tr("Level")}>
    <F2><Num label={tr("Value")} value={a.lv.x} unit={uName} onChange={x => set({ 'lv.x': x })} />{num('Into', 'lv', 'z', 'Ω')}</F2>
    <Sub>{tr("Unit")}</Sub>{pills('lv', 'unit', UNITS as any)}
    <Sub>{uiText("Waveform (crest factor)")}</Sub>{pills('lv', 'wave', [['sine', 'Sine'], ['square', 'Square'], ['triangle', 'Triangle'], ['noise', 'Noise 0.1 %'], ['custom', 'Custom']])}
    {a.lv.wave === 'custom' && <F2>{num('Crest factor', 'lv', 'cf', 'pk/rms')}</F2>}
  </Group>;
  const gRat = <Group key="rat" title={tr("Ratios and prefixes")}>
    <F2>{num('Decibels', 'rt', 'db', 'dB')}<Num label={tr("Ratio")} value={r.ratio} unit="×" solved /></F2>{pills('rt', 'kind', [['v', 'Voltage (20 log)'], ['p', 'Power (10 log)']])}
    <Sub>{tr("Level sum")}</Sub><F2>{num('Level A', 'rt', 'a', 'dBm')}{num('Level B', 'rt', 'b', 'dBm')}</F2><Sub>{tr("SI prefix")}</Sub><F2>{num('Value', 'rt', 'pv', '')}</F2>
  </Group>;
  const gNz = <Group key="nz" title={tr("Noise and sensitivity")}>
    <F2>{num('Bandwidth', 'nz', 'bw', 'kHz', 1e3)}{num('SNR needed', 'nz', 'snr', 'dB')}{num('Temperature', 'nz', 'tK', 'K')}{num('Resistor', 'nz', 'r', 'Ω')}</F2>
    <Sub>{tr("Noise figure")}</Sub>{pills('nz', 'src', [['chain', 'Gain chain'], ['typed', 'Manual']])}{a.nz.src === 'typed' && <F2>{num('NF', 'nz', 'nf', 'dB')}</F2>}
  </Group>;
  const gCh = <Group key="ch" title={tr("Gain chain")} badge={`${fdb(r.ch.NF, 'dB', 1)} NF`}>
    <F2><Num label={tr("Input signal")} value={a.pin} unit="dBm" onChange={x => set({ pin: x })} /></F2>
    {a.chain.map((s: any, i: number) => <div key={i} class="adv-parts-oth"><Check label={s.n || uiText("Stage {1}", i + 1)} on={!!s.on} onChange={on => setSt(i, { on: on ? 1 : 0 })} /><Text label={tr("Stage")} value={s.n} placeholder={tr("add a stage")} onChange={n => setSt(i, { n })} />
      <F3><Num label="G dB" value={s.g} onChange={x => setSt(i, { g: x })} /><Num label="NF dB" value={s.nf} onChange={x => setSt(i, { nf: x })} /><Num label="OIP3 dBm" value={s.oip3 ?? NaN} onChange={x => setSt(i, { oip3: x })} title={tr("Empty: no limit (passive parts)")} /></F3>
      {s.oip3 != null && <Btn small onClick={() => setSt(i, { oip3: null })}>{tr("OIP3 no limit")}</Btn>}</div>)}
    <Note>{tr("Passive parts: NF = loss, OIP3 no limit.")}</Note>
  </Group>;
  const gLk = <Group key="lk" title={tr("Link budget")} badge={fdb(r.margin, 'dB', 0)} badgeState={r.margin >= a.lk.fade ? 'ok' : r.margin >= 0 ? 'warn' : 'bad'}>
    <F2>{num('Transmit power', 'lk', 'ptx', 'dBm')}{num('EIRP limit', 'lk', 'eirp', 'dBm')}{num('TX antenna', 'lk', 'gtx', 'dBi')}{num('TX cable loss', 'lk', 'ltx', 'dB')}{num('RX antenna', 'lk', 'grx', 'dBi')}{num('RX cable loss', 'lk', 'lrx', 'dB')}{num('Frequency', 'lk', 'f', 'MHz', 1e6)}{num('Distance', 'lk', 'd', 'km', 1e3)}{num('Fade margin', 'lk', 'fade', 'dB')}</F2>
  </Group>;
  const gAdc = <Group key="adc" title="ADC"><F2>{num('Resolution', 'adc', 'bits', 'bits')}{num('Sample rate', 'adc', 'fs', 'MHz', 1e6)}{num('Signal bandwidth', 'adc', 'bw', 'MHz', 1e6)}{num('Input frequency', 'adc', 'fin', 'MHz', 1e6)}{num('Clock jitter', 'adc', 'jit', 'ps', 1e-12)}{num('Datasheet SNR', 'adc', 'snrDs', 'dBFS')}{num('Full scale', 'adc', 'vpp', 'Vpp')}{num('Input impedance', 'adc', 'zin', 'Ω')}</F2></Group>;
  const gMm = <Group key="mm" title={tr("Mismatch")}><F2>{num('Load R', 'mm', 'r', 'Ω')}{num('Load X', 'mm', 'x', 'Ω')}{num('Source |Γ|', 'mm', 'gs', '')}</F2><Note>Z0 {eng(a.z0, 'Ω')}{uiText(", set in the header.")}</Note></Group>;
  const order: Record<string, any[]> = { levels: [gLvl], ratios: [gRat], noise: [gNz, gCh], chain: [gCh, gNz], link: [gLk, gNz], adc: [gAdc, gCh], mismatch: [gMm], verify: [gLvl, gCh, gMm] };
  const inputs = full ? [gLvl, gCh, gNz, gLk, gAdc, gMm, gRat] : order[tab] ?? [gLvl];
  const tabs = [['levels', 'Levels'], ['ratios', 'Ratios and prefixes'], ['noise', 'Noise and sensitivity'], ['chain', 'Gain chain'], ['link', 'Link budget'], ['adc', 'ADC'], ['mismatch', 'Mismatch'], ['verify', 'Verify in simulation']].map(([id, label]) => ({ id, label, status: (r.dots as any)[id] ?? '' })) as any;
  const W = (k: string) => <Warn items={r.by[k].map((w: any) => w.t)} />;
  const run = async (label: string, ops: Parameters<AdvViewProps['place']>[1], open: Parameters<AdvViewProps['place']>[2]) => { if (busy) return; setBusy(true); try { await place(label, ops, open); } finally { setBusy(false); } };
  const verify = <>
    <VerifyTable rows={dbVerify(r)} full={full} extra={<Note>{tr("Placed chain: one")} {eng(a.z0, 'Ω')} {tr("gain block per stage, a controlled source of twice its voltage gain with")} {eng(a.z0, 'Ω')} in and out, so the transducer gain of the chain is the sum of the stage gains. The Noise chain puts a matched resistive pad of loss F in front of a noiseless gain block per stage (a pad alone has NF = F), and the noise figure is the noise of the source and pad resistors over the share of the source. The block resistors and the termination are left out of that sum (noiseless termination). The simulator runs at 27 °C (300.15 K), 0.15 dB above the 290 K of the NF definition in absolute floor, which cancels in the ratio.</Note>} />
    <Acts>
      <Btn pri disabled={busy} onClick={() => run('Place noise chain', c => noiseChainOps(r, c.placeAt), { view: 'split', analysis: { kind: 'noise', args: { out: 'OUT', source: 'V1', fStart: 1e5, fStop: 1e7, ppd: 10 } } })}>{uiText("Place chain, run Noise")}</Btn>
      <Btn disabled={busy} onClick={() => run('Place chain', c => chainOps(r, c.placeAt), chainOpen(r))}>{tr("Place chain, run AC")}</Btn>
      <Btn disabled={busy} onClick={() => run('Place source and load', c => levelOps(r, c.placeAt), levelOpen(r))}>{tr("Place source and load")}</Btn>
      <Btn disabled={busy} onClick={() => run('Place mismatch', c => mismatchOps(r, c.placeAt), mismatchOpen(r))}>{tr("Place mismatch, run AC")}</Btn>
    </Acts>
  </>;
  const rl = r.mm.rl;
  const cLvl = <Card title={tr("Levels")} scroll={full} span={full ? undefined : 2} right={<span class="adv-parts-acc">{fmtLv(a.lv.unit, a.lv.x)}</span>}><Levels r={r} wide={!full} />{W('lvl')}</Card>;
  const cCh = <Card title={tr("Gain chain")} scroll={full} span={full ? undefined : 2} right={`NF ${fdb(r.ch.NF, 'dB', 2)} · G ${fdb(r.ch.Gd, 'dB')}`}><Chain r={r} />{W('chain')}{full && W('adc')}</Card>;
  const cDia = <Card title={tr("Level diagram")} fit span={full ? undefined : 2}>{diagram(r, full)}</Card>;
  const cNz = <Card title={tr("Noise and sensitivity")} scroll={full} span={full ? undefined : 2}><Noise r={r} fill={false} compact={full} /></Card>;
  const cLk = <Card title={tr("Link budget")} scroll={full} span={full ? undefined : 2} right={<span class={r.margin >= a.lk.fade ? 'ok' : r.margin >= 0 ? 'warn' : 'bad'}>{fdb(r.margin, 'dB')} {tr("margin")}</span>}><Link r={r} fill={false} compact={full} />{W('link')}</Card>;
  const cAdc = <Card title="ADC" scroll={full} span={full ? undefined : 2}><Adc r={r} fill={false} compact={full} />{!full && W('adc')}</Card>;
  const cMm = <Card title={tr("Mismatch")} scroll={full} span={full ? undefined : 2} right={<span class={rl >= 15 ? 'ok' : rl >= 10 ? 'warn' : 'bad'}>RL {fdb(rl, 'dB')}</span>}><Mismatch r={r} /></Card>;
  const cRat = <Card title={tr("Ratios and prefixes")} scroll={full} span={full ? undefined : 2}><Ratios r={r} /></Card>;
  const cVer = <Card title={full ? uiText("Verify in simulation") : uiText("Calculator vs simulation")} scroll={full} span={full ? undefined : 2}>{verify}</Card>;
  const panels = full ? <>{cLvl}{cCh}{cDia}{cNz}{cLk}{cAdc}{cMm}{cRat}{cVer}</> : (
    tab === 'levels' ? cLvl : tab === 'ratios' ? cRat : tab === 'noise' ? cNz : tab === 'chain' ? <>{cCh}{cDia}</> : tab === 'link' ? cLk : tab === 'adc' ? cAdc : tab === 'mismatch' ? cMm : cVer
  );
  void KB;
  return (
    <>
      <Head right={<HeadPills groups={[{ label: 'System impedance', value: String(a.z0), options: [['50', '50 Ω'], ['75', '75 Ω'], ['600', '600 Ω']], onChange: v => set({ z0: +v, 'lv.z': +v }) }]} />} />
      <AdvShell full={full} rows="minmax(0, 1.15fr) minmax(0, 1.3fr) minmax(0, 1fr)" tabs={tabs} tab={tab} setTab={t => set({ tab: t })} inputs={inputs} panels={panels} />
    </>
  );
}
