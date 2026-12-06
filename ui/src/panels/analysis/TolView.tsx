import { uiText, tr } from '@/locales/language';
// Result of a tolerance analysis: all runs overlaid with the nominal run on top, the spread of one measurement as a histogram
// with its yield against limits typed here, which parts matter, and the statistics of every measurement.
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { eng, parseEng } from '@/shell/format';
import { saveCsv, prettyName } from './AnalysisView';
import { traceProbes } from '@/shell/adapters';
import { probeOfTrace, probeColour, leadingName } from '@/engine/probeName';
import { binsFor, histogram, toleranceCsv, yieldOf, overallWith, type TolResult } from './tolerance';
import { decade, pow10 } from './decimate';
import './tolerance.css';

const unitFor = (u: string) => (u === 'deg' ? '°' : u);
const fmt = (v: number | null | undefined, u: string, d = 4) => (v === null || v === undefined || !isFinite(v) ? '–' : eng(v, unitFor(u), d));

/** "Nice" tick values covering [lo, hi]. */
function ticks(lo: number, hi: number, n = 5): number[] {
  const span = hi - lo || Math.abs(lo) || 1, raw = span / n, mag = pow10(decade(raw));
  const step = [1, 2, 5, 10].map(k => k * mag).find(s => s >= raw) ?? raw;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(+v.toPrecision(12));
  return out;
}

function css(name: string, fallback: string) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback; }

function drawCloud(cv: HTMLCanvasElement, res: TolResult, ci: number) {
  const c = res.curves[ci], x = res.x;
  if (!c || !x || !x.length) return;
  const dpr = window.devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight;
  cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
  const g = cv.getContext('2d')!;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.fillStyle = css('--scope-bg', '#0D0D0D'); g.fillRect(0, 0, w, h);
  const L = 58, R = 10, T = 8, B = 22, pw = w - L - R, ph = h - T - B;
  let lo = Infinity, hi = -Infinity;
  const scan = (a: Float32Array) => { for (let i = 0; i < a.length; i++) { const v = a[i]; if (isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; } } };
  scan(c.nominal); c.runs.forEach(scan);
  if (!isFinite(lo)) return;
  if (hi - lo < 1e-12 * Math.max(1, Math.abs(hi))) { const p = Math.abs(hi) * 0.01 || 1; lo -= p; hi += p; }
  const pad = (hi - lo) * 0.05; lo -= pad; hi += pad;
  const x0 = x[0], x1 = x[x.length - 1], lg = res.xLog && x0 > 0;
  const px = (v: number) => L + (lg ? (Math.log(v) - Math.log(x0)) / (Math.log(x1) - Math.log(x0)) : (v - x0) / ((x1 - x0) || 1)) * pw;
  const py = (v: number) => T + (1 - (v - lo) / (hi - lo)) * ph;
  const muted = css('--muted', '#888'), rule = css('--rule', '#2A2A2A');
  g.font = '10px Barlow, sans-serif'; g.textBaseline = 'middle'; g.lineWidth = 1;
  g.textAlign = 'right';
  for (const v of ticks(lo, hi)) { const y = py(v); g.strokeStyle = rule; g.beginPath(); g.moveTo(L, y); g.lineTo(L + pw, y); g.stroke(); g.fillStyle = muted; g.fillText(eng(v, unitFor(c.unit), 3), L - 4, y); }
  g.textAlign = 'center'; g.textBaseline = 'top';
  const xt = lg ? Array.from({ length: Math.floor(Math.log10(x1 / x0)) + 1 }, (_, k) => x0 * pow10(k)) : ticks(x0, x1);
  for (const v of xt) { const xx = px(v); g.strokeStyle = rule; g.beginPath(); g.moveTo(xx, T); g.lineTo(xx, T + ph); g.stroke(); g.fillStyle = muted; g.fillText(eng(v, res.xUnit, 3), xx, T + ph + 4); }
  const line = (a: Float32Array) => { g.beginPath(); let pen = false; for (let i = 0; i < a.length && i < x.length; i++) { if (!isFinite(a[i])) { pen = false; continue; } const X = px(x[i]), Y = py(a[i]); if (pen) g.lineTo(X, Y); else { g.moveTo(X, Y); pen = true; } } g.stroke(); };
  const n = c.runs.length, alpha = Math.max(0.07, Math.min(0.55, 8 / Math.sqrt(Math.max(1, n))));
  g.lineWidth = 1; g.strokeStyle = css('--accent', '#FF6B00'); g.globalAlpha = alpha;
  c.runs.forEach(line);
  // the nominal run in the colour of the probe it reads (engine/probeName.ts), as on its tag and in the scope
  g.globalAlpha = 1; g.lineWidth = 2; g.strokeStyle = css(nominalVar(c.name), '#FFE14D');
  line(c.nominal);
}

/** The CSS variable of the colour a curve's probe has (its own when it is a trace colour), else the first trace colour. */
function nominalVar(name: string): string {
  const pr = traceProbes.peek(), p = probeOfTrace(name, pr);
  const m = p ? /^var\((--[\w-]+)\)$/.exec(probeColour(p, pr.indexOf(p))) : null;
  return m ? m[1] : '--tr1';
}

function Hist({ res, mi, min, max }: { res: TolResult; mi: number; min: number | undefined; max: number | undefined }) {
  const s = res.stats[mi];
  const vals = useMemo(() => res.runs.map(r => r.measures[mi]?.value).filter((v): v is number => v !== null && v !== undefined && isFinite(v)), [res, mi]);
  const hs = useMemo(() => histogram(vals, binsFor(vals.length)), [vals]);
  const W = 400, H = 190, L = 34, R = 8, T = 10, B = 28, pw = W - L - R, ph = H - T - B;
  const top = Math.max(1, ...hs.counts);
  const xOf = (v: number) => L + Math.min(1, Math.max(0, (v - hs.lo) / (hs.hi - hs.lo))) * pw;
  const bw = pw / hs.counts.length;
  const ok = (lo: number, hi: number) => { const mid = (lo + hi) / 2; return (min === undefined || mid >= min) && (max === undefined || mid <= max); };
  const limited = min !== undefined || max !== undefined;
  const u = s.unit;
  return (
    <svg class="tol-hist" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={uiText("Histogram of {1}", s.name)}>
      {ticks(0, top, 3).map(v => <g key={v}><line x1={L} x2={L + pw} y1={T + ph - (v / top) * ph} y2={T + ph - (v / top) * ph} stroke="var(--rule)" /><text x={L - 4} y={T + ph - (v / top) * ph + 3} text-anchor="end">{v}</text></g>)}
      {hs.counts.map((c, k) => {
        const lo = hs.lo + k * hs.width, hh = (c / top) * ph;
        return <rect key={k} x={L + k * bw + 0.5} y={T + ph - hh} width={Math.max(1, bw - 1)} height={hh} fill={!limited || ok(lo, lo + hs.width) ? 'var(--accent)' : 'var(--danger)'} opacity="0.85"><title>{uiText("{1} to {2}: {3} runs", fmt(lo, u, 3), fmt(lo + hs.width, u, 3), c)}</title></rect>;
      })}
      {s.nominal !== null && <line x1={xOf(s.nominal)} x2={xOf(s.nominal)} y1={T} y2={T + ph} stroke="var(--tr1)" stroke-width="2"><title>{tr("Nominal")}</title></line>}
      {isFinite(s.mean) && <line x1={xOf(s.mean)} x2={xOf(s.mean)} y1={T} y2={T + ph} stroke="var(--text)" stroke-dasharray="3 3"><title>{tr("Mean")}</title></line>}
      {min !== undefined && min >= hs.lo && min <= hs.hi && <line x1={xOf(min)} x2={xOf(min)} y1={T} y2={T + ph} stroke="var(--danger)" stroke-width="2"><title>{tr("Lowest allowed")}</title></line>}
      {max !== undefined && max >= hs.lo && max <= hs.hi && <line x1={xOf(max)} x2={xOf(max)} y1={T} y2={T + ph} stroke="var(--danger)" stroke-width="2"><title>{tr("Highest allowed")}</title></line>}
      <line x1={L} x2={L + pw} y1={T + ph} y2={T + ph} stroke="var(--muted)" />
      <text x={L} y={H - 12} text-anchor="start">{fmt(hs.lo, u, 3)}</text>
      <text x={L + pw / 2} y={H - 12} text-anchor="middle">{fmt((hs.lo + hs.hi) / 2, u, 3)}</text>
      <text x={L + pw} y={H - 12} text-anchor="end">{fmt(hs.hi, u, 3)}</text>
      <text transform={`translate(8 ${T + ph / 2}) rotate(-90)`} text-anchor="middle">{tr("runs per bin")}</text>
    </svg>
  );
}

function Sens({ res, mi }: { res: TolResult; mi: number }) {
  const rows = [...res.sens[mi]].sort((a, b) => b.share - a.share).slice(0, 12);
  const W = 400, row = 20, H = rows.length * row + 6, L = 120, R = 40;
  const part = (id: string) => res.parts.find(p => p.id === id);
  if (!rows.length) return <p class="tol-note">{tr("No toleranced parts.")}</p>;
  return (
    <svg class="tol-sens" viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', height: `${H}px` }} role="img" aria-label={tr("Which parts matter")}>
      {rows.map((s, k) => {
        const p = part(s.id), sign = (s.corr ?? s.effect ?? 0) >= 0;
        const wdt = (W - L - R) * (s.share / 100);
        return <g key={s.id}>
          <text x={L - 6} y={k * row + 14} text-anchor="end">{s.id}.{s.key}{p ? ` (${+(p.tol * 100).toPrecision(3)} %)` : ''}</text>
          <rect x={L} y={k * row + 4} width={Math.max(1, wdt)} height={12} fill={sign ? 'var(--tr4)' : 'var(--tr3)'}><title>{uiText("{1}.{2}: {3} % of the spread, {4} the value when it grows", s.id, s.key, s.share.toFixed(1), sign ? 'raises' : 'lowers')}</title></rect>
          <text x={L + Math.max(1, wdt) + 4} y={k * row + 14}>{s.share.toFixed(0)} %</text>
        </g>;
      })}
    </svg>
  );
}

export function TolView({ r }: { r: Extract<import('./types').AnalysisResult, { kind: 'tol' }> }) {
  const res = r.tol;
  const [mi, setMi] = useState(0);
  // the signal the first measurement reads, else the last one (an output is listed after its input)
  const [pickC, setCi] = useState<number | null>(null);
  const first = (res.defs[0]?.signal ?? '').trim().toLowerCase();
  const dflt = Math.max(0, res.curves.findIndex(c => c.name.toLowerCase() === first || `v(${first})` === c.name.toLowerCase()));
  const ci = Math.min(pickC ?? (first && res.curves.some(c => c.name.toLowerCase() === first) ? dflt : res.curves.length - 1), res.curves.length - 1);
  const m = Math.min(mi, res.stats.length - 1);
  const s = res.stats[m];
  // limits typed here (after the run) start from the measurement's own
  const [lims, setLims] = useState<{ min: string; max: string }>({ min: '', max: '' });
  useEffect(() => { const d = res.defs[m]; setLims({ min: d?.min !== undefined ? String(d.min) : '', max: d?.max !== undefined ? String(d.max) : '' }); }, [res, m]);
  const parse = (t: string) => { const v = parseEng(t.trim()); return t.trim() && isFinite(v) ? v : undefined; };
  const lo = parse(lims.min), hi = parse(lims.max);
  const bad = (t: string) => !!t.trim() && !isFinite(parseEng(t.trim()));
  const yld = yieldOf(res, m, lo, hi);
  const cv = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const el = cv.current; if (!el) return;
    const draw = () => drawCloud(el, res, Math.min(ci, res.curves.length - 1));
    draw();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(draw) : null;
    ro?.observe(el);
    return () => ro?.disconnect();
  }, [res, ci]);
  const baseWord = res.base === 'tran' ? 'transient' : res.base === 'ac' ? 'AC sweep' : res.base === 'dc' ? 'DC sweep' : 'operating point';
  const worst = res.mode === 'worst';
  const firstErr = res.runs.find(x => x.error)?.error;
  // limits typed under the histogram apply everywhere on this page: the summary, the table row and the bars
  const d0 = res.defs[m];
  const edited = (lo ?? null) !== (d0?.min ?? null) || (hi ?? null) !== (d0?.max ?? null);
  const overall = edited ? overallWith(res, m, lo, hi) : res.yieldPct;
  return (
    <div class="tol" aria-label={tr("Tolerance analysis result")}>
      <div class="tol-sum">
        <span><b>{worst ? uiText("Worst case") : 'Monte Carlo'}</b> {tr("of the")} {baseWord}</span>
        <span><b>{res.runs.length}</b> {tr("runs")}{!worst ? <>{" " + uiText("· seed") + " "}<b>{res.seed}</b></> : res.corners === 'ordered' ? " " + uiText("· corners ordered by sensitivity") : " " + uiText("· every corner")}</span>
        <span><b>{res.parts.length}</b> {tr("toleranced part")}{res.parts.length === 1 ? '' : 's'}: {res.parts.slice(0, 6).map(p => `${p.id} ${+(p.tol * 100).toPrecision(3)} %${p.dist === 'uniform' ? ' flat' : ''}`).join(', ')}{res.parts.length > 6 ? uiText(", and {1} more", res.parts.length - 6) : ''}</span>
        {overall !== null && <span class={'tol-yield' + (overall < 50 ? ' bad' : overall < 95 ? ' low' : '')} role="status">{worst ? (overall === 100 ? uiText("Every corner passes") : uiText("{1} % of corners fail", (100 - overall).toFixed(0))) : uiText("Yield {1} %", overall.toFixed(1))}</span>}
        <span class="grow" style={{ flex: 1 }} />
        <button class="btn2 sm" onClick={() => saveCsv('tolerance.csv', toleranceCsv(res))}>{tr("Export CSV")}</button>
      </div>
      {res.failed > 0 && <p class="tol-note" role="alert">{res.failed} {tr("of")} {res.runs.length} {tr("runs failed in the engine and count as failures")}{firstErr ? `: ${firstErr}` : ''}.</p>}
      {!res.saved && <p class="tol-note">{tr("No saved measurement fits this analysis, so these automatic ones are used. Add measurements below the plot of a normal run to judge the circuit by its own limits.")}</p>}
      {worst && <p class="tol-note">{tr("Worst case runs corners, not a random sample, so the mean, sigma and yield below describe the corners only. The minimum and maximum are the worst values.")}</p>}
      <div class="tol-grid">
        {res.curves.length > 0 && res.x && (
          <div class="tol-card">
            <h3>{uiText("All runs")}<select class="input" aria-label={tr("Signal")} value={Math.min(ci, res.curves.length - 1)} onChange={e => setCi(Number((e.currentTarget as HTMLSelectElement).value))}>{res.curves.map((c, k) => <option key={c.name} value={k}>{prettyName(c.name)}{res.base === 'ac' ? " " + uiText("(gain)") : ''}</option>)}</select>
            </h3>
            <canvas ref={cv} class="tol-cloud" role="img" aria-label={tr("All runs overlaid")} />
            <div class="tol-leg"><span><i style={{ background: 'var(--accent)' }} />{res.runs.length} {tr("runs")}</span><span><i style={{ background: `var(${nominalVar(res.curves[Math.min(ci, res.curves.length - 1)]?.name ?? '')})`, height: '4px' }} />{tr("Nominal")}</span></div>
          </div>
        )}
        {s && (
          <div class="tol-card">
            <h3>{uiText("Spread of")}<select class="input" aria-label={tr("Measurement")} value={m} onChange={e => setMi(Number((e.currentTarget as HTMLSelectElement).value))}>{res.stats.map((x, k) => <option key={x.name} value={k}>{leadingName(x.name, traceProbes.value)}</option>)}</select>
            </h3>
            <Hist res={res} mi={m} min={lo} max={hi} />
            <div class="tol-stats">
              <div><span>{tr("Nominal")}</span><b>{fmt(s.nominal, s.unit)}</b></div>
              <div><span>{tr("Mean")}</span><b>{fmt(s.mean, s.unit)}</b></div>
              <div><span>Sigma</span><b>{fmt(s.sigma, s.unit)}</b></div>
              <div><span>{tr("Minimum")}</span><b>{fmt(s.min, s.unit)}</b></div>
              <div><span>{tr("Maximum")}</span><b>{fmt(s.max, s.unit)}</b></div>
              <div><span>{tr("Runs with a value")}</span><b>{s.count}</b></div>
            </div>
            <div class="tol-lim">
              <label>{tr("Lowest allowed")}<input class={'input' + (bad(lims.min) ? ' bad' : '')} value={lims.min} placeholder={tr("no limit")} spellcheck={false} aria-label={tr("Lowest allowed value")} onInput={e => setLims({ ...lims, min: (e.currentTarget as HTMLInputElement).value })} /></label>
              <label>{tr("Highest allowed")}<input class={'input' + (bad(lims.max) ? ' bad' : '')} value={lims.max} placeholder={tr("no limit")} spellcheck={false} aria-label={tr("Highest allowed value")} onInput={e => setLims({ ...lims, max: (e.currentTarget as HTMLInputElement).value })} /></label>
              <span class="res" role="status" aria-label={tr("Yield")}>{yld === null ? uiText("Type a limit to see the yield") : `Yield ${yld.toFixed(1)} % (${Math.round(yld * res.runs.length / 100)} of ${res.runs.length} runs)`}</span>
            </div>
          </div>
        )}
      </div>
      {s && res.parts.length > 0 && (
        <div class="tol-card">
          <h3>{tr("Which parts matter for")} {leadingName(s.name, traceProbes.value)}</h3>
          <Sens res={res} mi={m} />
          <div class="tol-leg"><span><i style={{ background: 'var(--tr4)' }} />{tr("Raises the value when the part grows")}</span><span><i style={{ background: 'var(--tr3)' }} />{tr("Lowers it")}</span><span>{worst ? uiText("Share of the one-at-a-time effect") : uiText("Share of the spread (squared correlation)")}</span></div>
        </div>
      )}
      <div class="tol-card">
        <h3>{tr("Measurements over")} {res.runs.length} {tr("runs")}</h3>
        <table class="tol-tab" aria-label={tr("Statistics of every measurement")}>
          <thead><tr><th>{tr("Measurement")}</th><th>{tr("Nominal")}</th><th>{tr("Mean")}</th><th>Sigma</th><th>{tr("Minimum")}</th><th>{tr("Maximum")}</th><th>{tr("Limits")}</th><th>{tr("Yield")}</th></tr></thead>
          <tbody>{res.stats.map((x, k) => {
            const typed = k === m && edited;
            const lmin = typed ? lo : x.limitMin, lmax = typed ? hi : x.limitMax;
            const y = typed ? yld : x.yieldPct;
            return (
            <tr key={x.name} class={k === m ? 'on' : ''} onClick={() => setMi(k)}>
              <td>{leadingName(x.name, traceProbes.value)}</td><td>{fmt(x.nominal, x.unit)}</td><td>{fmt(x.mean, x.unit)}</td><td>{fmt(x.sigma, x.unit)}</td><td>{fmt(x.min, x.unit)}</td><td>{fmt(x.max, x.unit)}</td>
              <td>{[lmin !== undefined ? `min ${fmt(lmin, x.unit, 3)}` : '', lmax !== undefined ? `max ${fmt(lmax, x.unit, 3)}` : ''].filter(Boolean).join(', ') || '–'}{typed ? <span class="tol-typed" title={tr("Limits typed above, not saved with the measurement")}>{" " + uiText("(typed)")}</span> : null}</td>
              <td>{y === null ? '–' : `${y.toFixed(1)} %`}</td>
            </tr>);
          })}</tbody>
        </table>
      </div>
    </div>
  );
}
