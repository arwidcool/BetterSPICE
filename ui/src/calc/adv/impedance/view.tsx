import { uiText, tr } from '@/locales/language';
// Trace impedance, Advanced view (0.8.1). Layout of the design mockup (impedance).
import { useMemo, useState } from 'preact/hooks';
import type { AdvViewProps } from '../../types';
import { AdvShell, Card, Group, F3, F2, Num, Tiles, Checks, Spec, Warn, Note, Table, Legend, Plot, Btn, Acts, HeadPills, StateWord, Choice, type Tile } from '../kit';
import { eng, pct } from '../plot';
import { n3, mm, um, mil } from '../pcbphys';
import { Pic, VerifyTable, toCheck, stOf } from '../pcbui';
import { zSolve, zChecks, zWarn, zLine, zAtF, dsModel, isDiff, isMs, ZTYPE, FOIL, type ZResult } from './model';
import { zXs } from './pic';
import { tdrOps, lineAcOps, applyOps, zVerify, tdrOpen, lineAcOpen } from './place';

function wPlot(r: ZResult, fill: boolean) {
  const p = r.p, cols = ['#FF6B00', '#3B82F6', '#A783E3'];
  const ser = [1, 1 - p.thp / 100, 1 + p.thp / 100].map((k, i) => ({ pts: Array.from({ length: 51 }, (_, j): [number, number] => { const w = p.w * (0.4 + 1.6 * j / 50); return [w * 1e3, zLine({ ...p, w, h: p.h * k }).z]; }), c: cols[i], w: i ? 1.4 : 2.2, dash: i ? '5 4' : undefined }));
  return <><Legend items={[['#FF6B00', 'nominal'], ['#3B82F6', `h −${p.thp} %`, true], ['#A783E3', `h +${p.thp} %`, true]]} />
    <Plot fill={fill} o={{ series: ser, xl: 'width (mm)', yl: (r.d ? 'Zdiff' : 'Z0') + ' (Ω)', fx: v => n3(v), fy: v => n3(v), hbands: [{ y0: r.lo, y1: r.hi, c: '#22C55E' }], hl: [{ y: p.zt, c: '#22C55E', t: `${p.zt} Ω ±${p.ztol} %` }], pts: [{ x: p.w * 1e3, y: r.z0.z, c: '#FFE14D', t: `${mm(p.w)}: ${n3(r.z0.z, 3)} Ω` }] }} /></>;
}
function lossPlot(r: ZResult, fill: boolean) {
  const p = r.p, c: [number, number][] = [], cr: [number, number][] = [], d: [number, number][] = [], tot: [number, number][] = [];
  for (let i = 0; i <= 60; i++) { const f = 1e8 * Math.pow(400, i / 60), q = zAtF(p, f), L = p.len * 8.686; c.push([f, q.ac * L]); cr.push([f, q.acr * L]); d.push([f, q.ad * L]); tot.push([f, (q.acr + q.ad) * L]); }
  return <><Legend items={[['#FF6B00', 'total'], ['#3B82F6', 'copper, rough'], ['#3B82F6', 'copper, smooth', true], ['#A783E3', 'dielectric']]} />
    <Plot fill={fill} o={{ logx: true, series: [{ pts: tot, c: '#FF6B00', w: 2.4 }, { pts: cr, c: '#3B82F6', w: 1.6 }, { pts: c, c: '#3B82F6', dash: '4 3', w: 1.2 }, { pts: d, c: '#A783E3', w: 1.6 }], xl: 'frequency', yl: `loss over ${mm(p.len)} (dB)`, fx: v => eng(v, 'Hz', 2), fy: v => n3(v, 2), y0fix: 0, xr: [1e8, 4e10], vl: [{ x: p.f, c: '#FFE14D', t: `${eng(p.f, 'Hz')}: ${(r.zf.db * p.len).toFixed(2)} dB` }], hl: [{ y: p.lossMax, c: '#EF4444', t: `budget ${p.lossMax} dB` }] }} /></>;
}
function erPlot(r: ZResult, fill: boolean) {
  const p = r.p, e: [number, number][] = [], ee: [number, number][] = [], td: [number, number][] = [];
  for (let i = 0; i <= 60; i++) { const f = 1e7 * Math.pow(5000, i / 60), m = dsModel(p.er, p.tand, p.fref, f), q = zAtF(p, f); e.push([f, m.er]); ee.push([f, q.eeF]); td.push([f, m.tand * 1000]); }
  const lo = Math.min(...ee.map(q => q[1])) - 0.15, hi = Math.max(...e.map(q => q[1])) + 0.15, t0 = Math.floor(Math.min(...td.map(q => q[1])) * 0.8), t1 = Math.ceil(Math.max(...td.map(q => q[1])) * 1.2);
  return <><Legend items={[['#FF6B00', 'εr laminate'], ['#3B82F6', 'εeff line'], ['#A783E3', 'tan δ × 1000 (right)', true]]} />
    <Plot fill={fill} o={{ logx: true, right: true, y2r: [t0, t1], fy2: v => n3(v, 2), series: [{ pts: e, c: '#FF6B00' }, { pts: ee, c: '#3B82F6' }, { pts: td, c: '#A783E3', dash: '5 4', w: 1.5, y2: true }], xl: 'frequency', yl: 'permittivity', fx: v => eng(v, 'Hz', 2), fy: v => n3(v, 3), yr: [lo, hi], xr: [1e7, 5e10], vl: [{ x: p.fref, c: '#888', t: `given at ${eng(p.fref, 'Hz')}` }, { x: p.f, c: '#FFE14D', t: eng(p.f, 'Hz'), dy: 14 }] }} /></>;
}
function histPlot(r: ZResult, fill: boolean) {
  const p = r.p, zs = r.zs, a = Math.min(zs[0], r.lo) * 0.99, b = Math.max(zs[zs.length - 1], r.hi) * 1.01, nb = 34, bw = (b - a) / nb, cnt = new Array(nb).fill(0);
  for (const z of zs) cnt[Math.min(nb - 1, Math.floor((z - a) / bw))]++;
  const bars = cnt.map((c, i) => { const x0 = a + i * bw, x1 = x0 + bw, inn = x0 >= r.lo && x1 <= r.hi; return { x0, x1, y: c / zs.length * 100, c: inn ? '#3B82F6' : '#EF4444' }; });
  return <><Legend items={[['#3B82F6', `inside ±${p.ztol} %`], ['#EF4444', 'outside'], ['#22C55E', 'limits', true]]} />
    <Plot fill={fill} o={{ series: [{ pts: [[a, 0], [b, 0]], c: 'transparent' }], bars, xl: (r.d ? 'Zdiff' : 'Z0') + ' (Ω)', yl: '% of boards', fx: v => n3(v, 3), fy: v => n3(v, 2), xr: [a, b], yr: [0, Math.max(...bars.map(q => q.y)) * 1.15], vl: [{ x: r.lo, c: '#22C55E', t: n3(r.lo, 3) }, { x: r.hi, c: '#22C55E', t: n3(r.hi, 3) }, { x: r.mean, c: '#FFE14D', t: `mean ${n3(r.mean, 3)}`, dy: 14 }] }} /></>;
}
function SensTable({ r }: { r: ZResult }) {
  const hl = r.sens.reduce((bi, s, i, arr) => (Math.abs(s[2]) > Math.abs(arr[bi][2]) ? i : bi), 0);
  return <><Table head={['Spread at 3 sigma', 'ΔZ', 'Share']} left={[0]} hl={hl} rows={r.sens.map(s => [`${s[0]} ${s[1]}`, `${s[2] >= 0 ? '+' : ''}${n3(s[2], 2)} Ω`, pct(s[2] ** 2 / r.v2, 0)])} />
    <Note>{uiText("Each row moves one spread to its 3σ limit. The histogram combines all of them (")}{r.zs.length}{" " + uiText("boards, Gaussian). Worst case, all adverse: ±")}{n3(r.sens.reduce((a, s) => a + Math.abs(s[2]), 0), 2)} Ω.</Note></>;
}
function LossTable({ r }: { r: ZResult }) {
  const p = r.p, q = r.zf, L = p.len * 8.686, tot = q.acr + q.ad;
  return <><Table head={['Part', 'dB over ' + mm(p.len), 'dB/in', 'Share']} left={[0]} hl={3} rows={[
    ['Copper, smooth', (q.ac * L).toFixed(2), (q.ac * 8.686 * 0.0254).toFixed(3), pct(q.ac / tot, 0)],
    [`Roughness (${q.K.toFixed(2)}×, ${p.rmodel === 'gr' ? 'Groiss' : 'Hammerstad'})`, ((q.acr - q.ac) * L).toFixed(2), ((q.acr - q.ac) * 8.686 * 0.0254).toFixed(3), pct((q.acr - q.ac) / tot, 0)],
    ['Dielectric', (q.ad * L).toFixed(2), (q.ad * 8.686 * 0.0254).toFixed(3), pct(q.ad / tot, 0)],
    ['Total', <b>{(tot * L).toFixed(2)}</b>, (tot * 8.686 * 0.0254).toFixed(3), '100 %']]} />
    <Note>{uiText("Copper: R(f) = √(Rdc² + (K Rs / w_eff)²), αc = R / 2Z. Dielectric: αd = π f √εeff tan δeff / c. Roughness K saturates at 2 in both models. At mm-wave the Huray snowball model predicts more.")}</Note></>;
}

const NAMES: Record<string, string> = { micro: 'microstrip', emb: 'buried microstrip', strip: 'stripline', cpwg: 'coplanar with ground', dmicro: 'edge-coupled microstrip pair', dstrip: 'edge-coupled stripline pair' };

export default function View({ a, set, full, Head, ctx, place }: AdvViewProps) {
  const key = JSON.stringify({ ...a, tab: 0 });
  const r = useMemo(() => zSolve(a), [key]);
  const chk = useMemo(() => zChecks(r), [r]);
  const warns = useMemo(() => zWarn(r), [r]);
  const p = r.p, d = r.d, size = a.mode === 'size', ms = isMs(p.type) && p.type !== 'emb';
  const tab: string = a.tab ?? 'design';
  const [busy, setBusy] = useState(false);
  const num = (label: string, k: string, unit: string, scale = 1) => <Num label={label} value={a[k]} unit={unit} scale={scale} onChange={x => set({ [k]: x })} />;
  const stripish = p.type === 'strip' || p.type === 'dstrip';
  const gTgt = <Group key="tgt" title={tr("Target")}><F3>{num(d ? 'Zdiff' : 'Z0', 'zt', 'Ω')}{num('Tolerance ±', 'ztol', '%')}{num('Fab min', 'wmin', 'mm', 1e-3)}</F3></Group>;
  const gGeo = <Group key="geo" title={tr("Geometry")}><F2>
    <Num label={tr("Width")} value={p.w} unit="mm" scale={1e-3} solved={size} onChange={x => set({ w: x })} />
    {(d || p.type === 'cpwg') && num('Gap', 's', 'mm', 1e-3)}
    {num(stripish ? 'To each plane' : 'Height', 'h', 'mm', 1e-3)}{num('Copper', 't', 'µm', 1e-6)}{num('Etch (top)', 'etch', 'mm', 1e-3)}
    {p.type === 'emb' && num('Cover', 'h2', 'mm', 1e-3)}
    {ms && num('Mask', 'mask', 'µm', 1e-6)}{ms && num('Mask εr', 'emask', '')}</F2></Group>;
  const gMat = <Group key="mat" title={tr("Laminate")}><F3>{num('εr', 'er', '')}{num('tan δ', 'tand', '')}{num('Ref. freq.', 'fref', 'GHz', 1e9)}</F3>
    <Choice label={tr("Copper foil")} value={a.foil} options={[['std', 'Standard'], ['rtf', 'RTF'], ['vlp', 'VLP'], ['hvlp', 'HVLP']]} onChange={v => set({ foil: v, rq: FOIL[v] })} />
    <F2>{num('Roughness Rq', 'rq', 'µm', 1e-6)}</F2>
    <Choice label={tr("Roughness model")} value={a.rmodel} options={[['hj', 'Hammerstad'], ['gr', 'Groiss']]} onChange={v => set({ rmodel: v })} /></Group>;
  const gLine = <Group key="line" title={tr("Line")}><F3>{num('Length', 'len', 'mm', 1e-3)}{num('Frequency', 'f', 'GHz', 1e9)}{num('Loss budget', 'lossMax', 'dB')}{d && num('Skew budget', 'skew', 'ps', 1e-12)}</F3></Group>;
  const gTol = <Group key="tol" title={tr("Fab spread, 3 sigma")} badge={pct(r.yieldP, 1)} badgeState={r.yieldP >= 0.997 ? 'ok' : r.yieldP >= 0.95 ? 'warn' : 'bad'}><F3>{num('Width ±', 'tw', 'mm', 1e-3)}{num('Height ±', 'thp', '%')}{num('εr ±', 'ter', '')}{num('Copper ±', 'ttp', '%')}{ms && num('Mask ±', 'tmask', 'µm', 1e-6)}</F3></Group>;
  const order: Record<string, any[]> = { design: [gTgt, gGeo], loss: [gLine, gMat, gGeo], material: [gMat, gLine], tol: [gTol, gTgt], verify: [gGeo, gLine] };
  const inputs = full ? [gTgt, gGeo, gMat, gLine, gTol] : order[tab] ?? [gTgt];

  const z = r.z0, zn = d ? 'Zdiff' : 'Z0';
  const tiles: Tile[] = [
    { k: zn, v: `${n3(z.z, 4)} Ω`, s: d ? `Zodd ${n3(z.zo ?? 0, 3)}, Zcm ${n3((z.ze ?? 0) / 2, 3)} Ω` : `target ${p.zt} Ω`, accent: true },
    { k: 'Width', v: mm(p.w), s: `${mil(p.w)}${d ? `, gap ${mm(p.s)}` : ''}`, accent: size },
    { k: 'εeff', v: n3(z.ee, 3), s: `${n3(r.zf.eeF, 3)} at ${eng(p.f, 'Hz')}` },
    { k: 'Delay', v: `${n3(r.tpd * 1e9, 3)} ps/mm`, s: `${eng(r.tpd * p.len, 's')} over ${mm(p.len)}` },
    { k: 'Loss', v: `${(r.zf.db * p.len).toFixed(2)} dB`, s: `${n3(r.zf.db / 1e3 * 25.4, 2)} dB/in at ${eng(p.f, 'Hz')}` },
    { k: 'Spread', v: `±${n3(3 * r.sd, 2)} Ω`, s: `3 sigma, ${pct(r.yieldP)} in`, state: r.yieldP < 0.997 ? 'warn' : undefined },
    p.type === 'emb' ? { k: 'Cover effect', v: `−${n3(r.zNoMask.z - z.z, 2)} Ω`, s: `vs bare, ${mm(p.h2)} cover` } : { k: 'Mask effect', v: p.mask > 0 && isMs(p.type) ? `−${n3(r.zNoMask.z - z.z, 2)} Ω` : 'none', s: p.mask > 0 && isMs(p.type) ? `${um(p.mask)}, εr ${p.emask}` : 'no mask on this type' },
    { k: 'εr at ' + eng(p.f, 'Hz'), v: n3(r.zf.er, 3), s: `tan δ ${n3(r.zf.tand, 2)}` },
  ];
  const spec = (
    <>
      <Spec rows={[
        { k: 'Controlled impedance', v: <><b>{p.zt} Ω ±{p.ztol} %</b> {d ? 'differential' : 'single-ended'}</> },
        { k: 'structure', v: NAMES[p.type], sub: true },
        { k: 'start width', v: <><b>{mm(p.w)}</b> ({mil(p.w)}){d || p.type === 'cpwg' ? <>{uiText(", gap") + " "}<b>{mm(p.s)}</b></> : null}</>, sub: true },
        { k: 'dielectric', v: `${mm(p.h)}${stripish ? ' to each plane' : ' to the plane'}, εr ${p.er} at ${eng(p.fref, 'Hz')}, tan δ ${p.tand}`, sub: true },
        { k: 'copper', v: `${um(p.t)} finished, ${String(p.foil).toUpperCase()} foil`, sub: true },
        ...(ms ? [{ k: 'solder mask', v: `${um(p.mask)} over the trace, εr ${p.emask}`, sub: true }] : []),
        { k: 'Width adjust', v: `±${mm(p.tw)} to hit ${p.zt} Ω on the fab stackup` },
        { k: 'Test', v: 'IPC-2141 coupon, TDR report' },
      ]} />
      <Acts><Btn onClick={() => navigator.clipboard?.writeText(`${p.zt} ohm +/-${p.ztol} % ${d ? 'differential' : 'single-ended'} ${NAMES[p.type]}, start width ${mm(p.w)}${d || p.type === 'cpwg' ? `, gap ${mm(p.s)}` : ''}, dielectric ${mm(p.h)}, er ${p.er}, copper ${um(p.t)}. Fab to adjust width within +/-${mm(p.tw)}. IPC-2141 coupon and TDR report.`)}>{tr("Copy fab note")}</Btn></Acts>
    </>
  );
  const run = async (label: string, ops: Parameters<AdvViewProps['place']>[1], open: Parameters<AdvViewProps['place']>[2]) => { if (busy) return; setBusy(true); try { await place(label, ops, open); } finally { setBusy(false); } };
  const selTl = ctx.selection.filter(e => e.type === 'tline');
  const verify = (
    <>
      <VerifyTable rows={zVerify(r)} full={full} how="Difference" />
      <Acts>
        <Btn pri disabled={busy} onClick={() => run('Place TDR test', c => tdrOps(r, c.placeAt), tdrOpen(r))}>{tr("Place TDR test and run")}</Btn>
        <Btn disabled={busy} onClick={() => run('Place line', c => lineAcOps(r, c.placeAt), lineAcOpen(r))}>{tr("Place line and run AC")}</Btn>
        <Btn disabled={busy || selTl.length === 0} title={selTl.length ? undefined : uiText("Select a tline part")} onClick={() => run('Apply to tline', () => applyOps(r, selTl), { view: 'split', live: true })}>{tr("Apply to tline")}</Btn>
      </Acts>
      <Note>{tr("Simulation column: the engine tline model for this geometry, worked out the same way (")}{d ? uiText("a pair is placed as its odd mode") : 'tline'}{uiText("). The difference is the mask, roughness and εr(f), which the tline part does not model.")}</Note>
    </>
  );
  const rows = chk.map(toCheck);
  const tabs = [
    { id: 'design', label: 'Design', status: stOf([chk[0], chk[3], chk[4]]) },
    { id: 'loss', label: 'Loss', status: stOf([chk[2], chk[5]]) },
    { id: 'material', label: 'Material' },
    { id: 'tol', label: 'Tolerance', status: chk[1].st },
    { id: 'verify', label: 'Verify in simulation' },
  ] as any;
  const cRes = (span?: 2) => <Card title={tr("Result")} span={span} scroll={full}><Tiles items={tiles} /><Warn items={warns} /></Card>;
  const cXs = <Card title={tr("Cross section")}><Pic svg={zXs(r)} /></Card>;
  const cNote = <Card title={uiText("Fab note")} scroll={full}>{spec}</Card>;
  const cChk = (n?: number[]) => <Card title={tr("Checks")} scroll={full} right={<StateWord rows={chk} />}><Checks rows={n ? n.map(i => rows[i]) : rows} /></Card>;
  const cW = <Card title={zn + " " + uiText("vs width")} fit>{wPlot(r, full)}</Card>;
  const cLoss = <Card title={tr("Loss vs frequency")} fit right={<span class={chk[2].st}>{(r.zf.db * p.len).toFixed(2)} dB</span>}>{lossPlot(r, full)}</Card>;
  const cEr = <Card title={uiText("εr and tan δ vs f")} fit>{erPlot(r, full)}</Card>;
  const cMc = <Card title="Monte Carlo" fit right={<span class={chk[1].st}>{pct(r.yieldP, 1)} in</span>}>{histPlot(r, full)}</Card>;
  const cVer = <Card title={tr("Verify in simulation")} scroll={full} span={full ? undefined : 2}>{verify}</Card>;
  const panels = full ? <>{cRes()}{cXs}{cNote}{cChk()}{cW}{cLoss}{cEr}{cMc}{cVer}</> : (
    tab === 'design' ? <>{cRes(2)}{cXs}{cW}{cNote}{cChk()}</> :
    tab === 'loss' ? <><Card title={tr("Loss vs frequency")} span={2}>{lossPlot(r, false)}</Card><Card title={uiText("Loss at") + " " + eng(p.f, 'Hz')} span={2}><LossTable r={r} /></Card></> :
    tab === 'material' ? <><Card title={uiText("εr and tan δ vs f")} span={2}>{erPlot(r, false)}</Card><Card title={tr("Dispersion")} span={2}><Note>{uiText("Laminate εr is specified at one frequency, often 1 GHz or 10 GHz. εr falls with frequency and tan δ changes with it. The Djordjevic-Sarkar model gives a causal εr(f) and tan δ(f) from the entered pair. Microstrip εeff rises with frequency as the field moves into the substrate (Kirschning-Jansen dispersion). Delay and loss use the values at the signal frequency.")}</Note></Card></> :
    tab === 'tol' ? <><Card title="Monte Carlo">{histPlot(r, false)}</Card><Card title={tr("Sensitivity")}><SensTable r={r} /></Card><Card title={tr("Checks")} span={2}><Checks rows={[rows[0], rows[1]]} /></Card></> :
    <Card title={tr("Calculator vs simulation")} span={2}>{verify}</Card>
  );
  const typeSet = (v: string) => set({ type: v, ...ZTYPE[v] });
  return (
    <>
      <Head right={<HeadPills groups={[
        { label: 'Structure', value: a.type, options: [['micro', 'Microstrip'], ['emb', 'Buried'], ['strip', 'Stripline'], ['cpwg', 'CPW + ground'], ['dmicro', 'Diff micro'], ['dstrip', 'Diff strip']], onChange: typeSet },
        { label: 'Solve', value: a.mode, options: [['size', 'Width'], ['check', 'Check']], onChange: v => set(v === 'check' ? { mode: v, w: p.w } : { mode: v }) }]} />} />
      <AdvShell full={full} tabs={tabs} tab={tab} setTab={t => set({ tab: t })} inputs={inputs} panels={panels} />
    </>
  );
}
