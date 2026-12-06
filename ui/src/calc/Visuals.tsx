import { uiText, tr } from '@/locales/language';
// Renderers for every Visual kind of a calculator: Bode plot (gain and unwrapped phase on a log axis, the -3 dB line,
// markers, a hover readout), x-y plot (lin or log axes, markers, hover readout), the SVG kinds (schematic, pcb, svg:
// inner markup, mockup colours mapped to the theme tokens) and tables. Tokens only, Barlow, no shadows.
import { useMemo, useRef, useState } from 'preact/hooks';
import { eng } from '@/shell/format';
import type { Visual } from './types';

type V<K extends Visual['kind']> = Extract<Visual, { kind: K }>;
const H = 280, X0 = 50, Y0 = 16, Y1 = 236;
/** plot width in viewBox units: a plot that has the whole row is drawn wider, so its text keeps its size */
const dims = (wide?: boolean) => (wide ? { W: 900, X1: 856 } : { W: 520, X1: 476 });

/* ---------------------------------------------------------------- colours of drawings */
const MAP: Record<string, string> = {
  '#ff6b00': 'var(--accent)', '#ff8800': 'var(--accent-hi)', '#888': 'var(--muted)', '#888888': 'var(--muted)', '#6e6e6e': 'var(--faint)', '#aaa': 'var(--muted)',
  '#d0d0d0': 'var(--sch-body)', '#ccc': 'var(--sch-body)', '#cfcfcf': 'var(--sch-body)', '#ddd': 'var(--text)', '#eee': 'var(--text)', '#fff': 'var(--text)', '#ffffff': 'var(--text)', '#ffe14d': 'var(--tr1)', '#22c55e': 'var(--ok)',
  '#3b82f6': 'var(--info)', '#ef4444': 'var(--danger)', '#f59e0b': 'var(--warn)', '#8b5cf6': 'var(--ai)', '#2a2a2a': 'var(--rule)', '#242424': 'var(--sch-grid)', '#1a1a1a': 'var(--surface)',
  '#222': 'var(--raised)', '#222222': 'var(--raised)', '#0d0d0d': 'var(--ground)', '#7a7a7a': 'var(--v-zero)',
  '#a783e3': 'var(--ai)', '#555': 'var(--faint)', '#555555': 'var(--faint)', '#444': 'var(--rule)',
};
/** one colour as its theme token (unknown ones stay) */
export const tok = (c: string) => MAP[c.toLowerCase()] ?? c;
/** the mockup's dark-theme colours as theme tokens, so a drawing follows the light theme */
export function themed(svg: string): string {
  return svg.replace(/((?:fill|stroke|stop-color|color)\s*[=:]\s*["']?)(#[0-9a-fA-F]{3,8})\b/g, (m, a: string, c: string) => { const t = MAP[c.toLowerCase()]; return t ? a + t : m; });
}

/* ---------------------------------------------------------------- axes */
function niceStep(span: number, n: number) {
  const raw = span / Math.max(1, n), p = 10 ** Math.floor(Math.log10(raw)), f = raw / p;
  return (f < 1.5 ? 1 : f < 3.5 ? 2 : f < 7.5 ? 5 : 10) * p;
}
function linTicks(a: number, b: number, n = 5) { const st = niceStep(b - a, n), out: number[] = []; if (!(st > 0) || !isFinite(st) || !isFinite(a) || !isFinite(b)) return out; for (let v = Math.ceil(a / st - 1e-9) * st; v <= b + st * 1e-9 && out.length < 200; v += st) out.push(Math.abs(v) < st * 1e-9 ? 0 : v); return out; }
function logTicks(a: number, b: number) { const out: number[] = []; if (!(a > 0) || !isFinite(b) || Math.log10(b / a) > 60) return out; for (let d = Math.ceil(Math.log10(a) - 1e-9); d <= Math.log10(b) + 1e-9; d++) out.push(10 ** d); return out; }
const fmtAx = (v: number, unit: string) => (unit === '%' || unit === 'dB' || unit === '°' ? `${+v.toPrecision(3)}` : eng(v, unit, 3).replace(/⁠/g, ''));

function Tip({ at, children }: { at: { x: number; y: number } | null; children: any }) {
  if (!at) return null;
  return <div class="calc-tip" style={{ left: at.x + 'px', top: at.y + 'px' }}>{children}</div>;
}
/** pointer x in viewBox units */
const svgX = (e: MouseEvent, el: SVGSVGElement, W: number) => { const r = el.getBoundingClientRect(); return { sx: (e.clientX - r.left) / r.width * W, px: e.clientX - r.left, py: e.clientY - r.top }; };

/* ---------------------------------------------------------------- Bode */
export function Bode({ v, wide }: { v: V<'bode'>; wide?: boolean }) {
  const { W, X1 } = dims(wide);
  const ref = useRef<SVGSVGElement>(null);
  const [hov, setHov] = useState<{ sx: number; px: number; py: number } | null>(null);
  const data = useMemo(() => {
    const fl = v.fStart, fh = v.fStop, n = 320, pts: { f: number; db: number; ph: number }[] = [];
    let prev: number | null = null, off = 0;
    for (let i = 0; i <= n; i++) {
      const f = fl * (fh / fl) ** (i / n), h = v.h(f), db = 20 * Math.log10(Math.hypot(h[0], h[1]));
      const raw = Math.atan2(h[1], h[0]) * 180 / Math.PI;
      if (prev !== null) { if (raw - prev > 180) off -= 360; else if (raw - prev < -180) off += 360; }
      prev = raw;
      pts.push({ f, db, ph: raw + off });
    }
    // the phase starts within +-180 (a whole turn off the first point is no information)
    const k = Math.round(pts[0].ph / 360) * 360;
    for (const p of pts) p.ph -= k;
    const finite = pts.filter(p => isFinite(p.db));
    const maxDb = Math.max(5, Math.ceil(Math.max(...finite.map(p => p.db)) / 5) * 5);
    const minDb = Math.min(v.minDb ?? -60, maxDb - 20);
    const phs = pts.map(p => p.ph).filter(isFinite);
    let pLo = Math.floor(Math.min(...phs) / 90) * 90, pHi = Math.ceil(Math.max(...phs) / 90) * 90;
    if (pHi - pLo < 180) { const m = (pHi + pLo) / 2; pLo = Math.floor((m - 90) / 90) * 90; pHi = pLo + 180; }
    return { pts, maxDb, minDb, pLo, pHi };
  }, [v]);
  const { pts, maxDb, minDb, pLo, pHi } = data;
  const X = (f: number) => X0 + Math.log10(f / v.fStart) / Math.log10(v.fStop / v.fStart) * (X1 - X0);
  const Y = (d: number) => Y0 + (maxDb - Math.max(minDb, Math.min(maxDb, d))) / (maxDb - minDb) * (Y1 - Y0);
  const YP = (p: number) => Y0 + (pHi - p) / (pHi - pLo) * (Y1 - Y0);
  const dbStep = maxDb - minDb > 60 ? 20 : 10;
  const path = (xy: (p: typeof pts[number]) => [number, number]) => pts.map(xy).filter(q => isFinite(q[0]) && isFinite(q[1])).map((q, i) => `${i ? 'L' : 'M'}${q[0].toFixed(1)} ${q[1].toFixed(1)}`).join('');
  const gain = path(p => [X(p.f), Y(p.db)]);
  const phase = path(p => [X(p.f), YP(Math.max(pLo, Math.min(pHi, p.ph)))]);
  const phStep = pHi - pLo > 360 ? 180 : 90;
  let hp: typeof pts[number] | null = null;
  if (hov) { const f = v.fStart * (v.fStop / v.fStart) ** ((hov.sx - X0) / (X1 - X0)); const h = v.h(f); hp = { f, db: 20 * Math.log10(Math.hypot(h[0], h[1])), ph: pts.reduce((b, p) => (Math.abs(p.f / f - 1) < Math.abs(b.f / f - 1) ? p : b), pts[0]).ph }; }
  if (![maxDb, minDb, pLo, pHi, X(v.fStart), X(v.fStop)].every(isFinite)) return <p class="calc-none">{tr("No response to draw for these values.")}</p>;   // a NaN gain or a 0 Hz start left NaN in every path
  return (
    <div class="calc-plot">
      <div class="calc-legend"><span>{tr("gain")} <i class="lg-gain" /></span><span>{tr("phase")} <i class="lg-phase" /></span></div>
      <svg ref={ref} viewBox={`0 0 ${W} ${H}`} width="100%" role="img" aria-label={uiText("{1}: gain and phase from {2} to {3}", v.title ?? 'Bode plot', eng(v.fStart, 'Hz'), eng(v.fStop, 'Hz'))}
        onMouseMove={e => { const q = svgX(e as any, ref.current!, W); setHov(q.sx >= X0 && q.sx <= X1 ? q : null); }} onMouseLeave={() => setHov(null)}>
        {logTicks(v.fStart, v.fStop).map(f => <g key={f}><path d={`M${X(f)} ${Y0}V${Y1}`} class="grid" /><text x={X(f)} y={Y1 + 16} class="ax" text-anchor="middle">{fmtAx(f, 'Hz')}</text></g>)}
        {linTicks(minDb, maxDb, 6).filter(d => d % dbStep === 0).map(d => <g key={d}><path d={`M${X0} ${Y(d)}H${X1}`} class="grid" /><text x={X0 - 6} y={Y(d) + 4} class="ax" text-anchor="end">{d}</text></g>)}
        {Array.from({ length: Math.round((pHi - pLo) / phStep) + 1 }, (_, i) => pLo + i * phStep).map(p => <text key={'p' + p} x={X1 + 6} y={YP(p) + 4} class="ax ph">{p}°</text>)}
        <text x={X0 - 6} y={Y0 - 4} class="ax" text-anchor="end">dB</text>
        <path d={`M${X0} ${Y(-3)}H${X1}`} class="mark" /><text x={X1 - 2} y={Y(-3) - 5} class="mk" text-anchor="end">{uiText("−3 dB")}</text>
        {(v.markers ?? []).filter(m => m.f >= v.fStart && m.f <= v.fStop).map((m, i) => <g key={i}><path d={`M${X(m.f)} ${Y0}V${Y1}`} class="mark" />{m.label && <text x={X(m.f) + 5} y={Y0 + 12 + 14 * i} class="mk">{m.label}</text>}</g>)}
        <path d={phase} class="phase" />
        <path d={gain} class="gain" />
        {hp && <g><path d={`M${X(hp.f)} ${Y0}V${Y1}`} class="cross" /><circle cx={X(hp.f)} cy={Y(hp.db)} r="4" class="dot" /></g>}
      </svg>
      <Tip at={hov && hp ? { x: hov.px + 16, y: hov.py + 8 } : null}>{hp && <>{eng(hp.f, 'Hz')} <b class="tg">{hp.db.toFixed(1)} dB</b> <span class="tp">{hp.ph.toFixed(0)}°</span></>}</Tip>
    </div>
  );
}

/* ---------------------------------------------------------------- x-y */
const unitIn = (label: string) => /\(([^)]+)\)\s*$/.exec(label)?.[1] ?? (label === '%' ? '%' : '');
export function XY({ v, wide }: { v: V<'xy'>; wide?: boolean }) {
  const { W, X1 } = dims(wide);
  const ref = useRef<SVGSVGElement>(null);
  const [hov, setHov] = useState<{ sx: number; px: number; py: number } | null>(null);
  const logY = !!(v as any).logY;
  const all = v.series.flatMap(s => s.pts).filter(p => isFinite(p[0]) && isFinite(p[1]) && (!v.logX || p[0] > 0) && (!logY || p[1] > 0));
  if (!all.length) return <p class="calc-none">{tr("Nothing to plot for these values.")}</p>;
  let xa = Math.min(...all.map(p => p[0])), xb = Math.max(...all.map(p => p[0])), ya = Math.min(...all.map(p => p[1])), yb = Math.max(...all.map(p => p[1]));
  if (xa === xb) { xa -= 1; xb += 1; }
  if (!logY) { if (ya > 0 && ya < (yb - ya) * 0.6) ya = 0; const pad = (yb - ya) * 0.06 || 1; yb += pad; if (ya !== 0) ya -= pad; }
  else { ya = 10 ** Math.floor(Math.log10(ya)); yb = 10 ** Math.ceil(Math.log10(yb)); }
  const X = (x: number) => X0 + (v.logX ? Math.log10(x / xa) / Math.log10(xb / xa) : (x - xa) / (xb - xa)) * (X1 - X0);
  const Y = (y: number) => Y1 - (logY ? Math.log10(y / ya) / Math.log10(yb / ya) : (y - ya) / (yb - ya)) * (Y1 - Y0);
  const xu = unitIn(v.xLabel), yu = unitIn(v.yLabel) || (v.yLabel === '%' ? '%' : '');
  const xt = v.logX ? logTicks(xa, xb) : linTicks(xa, xb, 6), yt = logY ? logTicks(ya, yb) : linTicks(ya, yb, 5);
  const COLS = ['var(--accent)', 'var(--info)', 'var(--tr1)', 'var(--ok)', 'var(--ai)'];
  // hover: the first series at the pointer
  let hp: { x: number; ys: (number | null)[] } | null = null;
  if (hov) {
    const t = (hov.sx - X0) / (X1 - X0), x = v.logX ? xa * (xb / xa) ** t : xa + t * (xb - xa);
    hp = { x, ys: v.series.map(s => { const p = s.pts; for (let i = 1; i < p.length; i++) if ((p[i - 1][0] - x) * (p[i][0] - x) <= 0) { const k = (x - p[i - 1][0]) / ((p[i][0] - p[i - 1][0]) || 1); return p[i - 1][1] + k * (p[i][1] - p[i - 1][1]); } return null; }) };
  }
  return (
    <div class="calc-plot">
      {v.series.length > 1 && <div class="calc-legend">{v.series.map((s, i) => <span key={i}>{s.name} <i style={{ background: tok(s.color ?? COLS[i % COLS.length]) }} /></span>)}</div>}
      <svg ref={ref} viewBox={`0 0 ${W} ${H}`} width="100%" role="img" aria-label={v.title ?? uiText("{1} against {2}", v.yLabel, v.xLabel)}
        onMouseMove={e => { const q = svgX(e as any, ref.current!, W); setHov(q.sx >= X0 && q.sx <= X1 ? q : null); }} onMouseLeave={() => setHov(null)}>
        {xt.map(x => <g key={'x' + x}><path d={`M${X(x)} ${Y0}V${Y1}`} class="grid" /><text x={X(x)} y={Y1 + 16} class="ax" text-anchor="middle">{fmtAx(x, xu)}</text></g>)}
        {yt.map(y => <g key={'y' + y}><path d={`M${X0} ${Y(y)}H${X1}`} class="grid" /><text x={X0 - 6} y={Y(y) + 4} class="ax" text-anchor="end">{fmtAx(y, yu)}</text></g>)}
        <text x={X1} y={Y1 + 32} class="ax" text-anchor="end">{v.xLabel}</text>
        {(!yu || yu === '%' || yu === 'dB' || yu === '°') && <text x={X0 - 6} y={Y0 - 6} class="ax" text-anchor="end">{yu || v.yLabel}</text>}
        {(v.markers ?? []).map((m, i) => (m.x >= xa && m.x <= xb && (m.y === undefined || isFinite(Y(m.y)))) && <g key={'m' + i}><path d={`M${X(m.x)} ${Y0}V${Y1}`} class="mark" />{m.y !== undefined && <circle cx={X(m.x)} cy={Y(m.y)} r="4" class="dot" />}<text x={X(m.x) + 6} y={(m.y !== undefined ? Y(m.y) : Y0 + 12) - 7 + (i % 2) * 0} class="mk" text-anchor={X(m.x) > (X0 + X1) / 2 + 80 ? 'end' : 'start'}>{m.label}</text></g>)}
        {v.series.map((s, i) => <path key={i} d={s.pts.filter(p => isFinite(p[1]) && (!logY || p[1] > 0)).map((p, k) => `${k ? 'L' : 'M'}${X(p[0]).toFixed(1)} ${Y(p[1]).toFixed(1)}`).join('')} class="line" style={{ stroke: tok(s.color ?? COLS[i % COLS.length]) }} />)}
        {hp && <path d={`M${X(hp.x)} ${Y0}V${Y1}`} class="cross" />}
      </svg>
      <Tip at={hov && hp ? { x: hov.px + 16, y: hov.py + 8 } : null}>{hp && <>{fmtAx(hp.x, xu)}{xu ? '' : ` ${v.xLabel}`} {hp.ys.map((y, i) => y !== null && <b key={i} class="tg">{v.series.length > 1 ? `${v.series[i].name} ` : ''}{fmtAx(y, yu)}{yu === '%' ? ' %' : ''} </b>)}</>}</Tip>
    </div>
  );
}

/* ---------------------------------------------------------------- drawings and tables */
/** a drawing built from NaN or infinite numbers: attribute values get 0 (the browser refuses the whole attribute and logs an error), text gets a dash */
export const noNaN = (svg: string) => svg.replace(/="([^"]*)"/g, (m, v: string) => (/NaN|Infinity/.test(v) ? `="${v.replace(/-?Infinity|NaN/g, '0')}"` : m)).replace(/-?Infinity|NaN/g, '–');
/** Numbers in an attribute that no screen can show (1e301 from a huge input) are held at +-1e6, and a negative width, height or
 *  radius (an error in the browser, the shape is dropped) becomes 0. Runs after noNaN, so a drawing is always valid SVG. */
const BIG = 1e6;
export const tame = (svg: string) => svg.replace(/(\s)(width|height|r|rx|ry)="\s*-[^"]*"/g, '$1$2="0"').replace(/="([^"]*)"/g, (m, v: string) => (/\d{8}|\d[eE][+-]?\d{2,}/.test(v) ? `="${v.replace(/-?\d+\.?\d*(?:[eE][+-]?\d+)?/g, n => { const x = Number(n); return Math.abs(x) > BIG ? String(Math.sign(x) * BIG) : n; })}"` : m));
export function Drawing({ v }: { v: V<'schematic'> | V<'pcb'> | V<'svg'> }) {
  // an <svg> wrapper sent by mistake is taken apart: its inside is drawn in our own viewBox
  const inner = v.svg.trim().startsWith('<svg') ? v.svg.replace(/^<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '') : v.svg;
  return <svg class={`calc-draw calc-${v.kind}`} viewBox={`0 0 ${v.w} ${v.h}`} width="100%" role="img" aria-label={v.title ?? v.kind} dangerouslySetInnerHTML={{ __html: tame(noNaN(themed(inner))) }} />;
}
export function Table({ v }: { v: V<'table'> }) {
  const num = (c: string | number) => typeof c === 'number' || /^[-+−]?[\d.]/.test(String(c));
  return (
    <table class="calc-table">
      <thead><tr>{v.head.map((h, i) => <th key={i} class={i && v.rows.every(r => num(r[i])) ? 'n' : ''}>{h}</th>)}</tr></thead>
      <tbody>{v.rows.map((r, i) => <tr key={i} class={i === v.highlight ? 'hi' : ''}>{r.map((c, k) => <td key={k} class={k && num(c) ? 'n' : ''}>{typeof c === 'number' ? +c.toPrecision(4) : c}</td>)}</tr>)}</tbody>
    </table>
  );
}
export function VisualView({ v, wide }: { v: Visual; wide?: boolean }) {
  if (v.kind === 'bode') return <Bode v={v} wide={wide} />;
  if (v.kind === 'xy') return <XY v={v} wide={wide} />;
  if (v.kind === 'table') return <Table v={v} />;
  return <Drawing v={v} />;
}
