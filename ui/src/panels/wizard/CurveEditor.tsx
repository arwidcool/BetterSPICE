import { uiText, tr } from '@/locales/language';
// Datasheet curves in the Part Wizard: an x / y grid per curve (units per axis, SI prefixes, linear or log), a table
// pasted from the clipboard, a live plot, a digitizer for a screenshot of the datasheet graph, and a fit of the model
// to the points. The maths is in curves.ts; the file format is docs/BSPART.md section 8.
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { showToast } from '@/state/ui';
import { eng } from '@/shell/format';
import type { Template, TCurve } from './templates';
import { wiz, patch, setCurve } from './state';
import { defaultXScale, liveDefs, numText, readNum, condUnit, dispUnit, type Resolved } from './build';
import {
  checkCurve, parseTable, pointsToRows, readAxis, emptyCurve, cleanTrace, resample, interp, pixelToValue, valueToPixel, axisIssue, traceByColour,
  fitterFor, runFit, sampleModel, type CurveDoc, type Scale, type AxisCal, type ParsedTable, type FitResult, type PointIssue,
} from './curves';

const COND_KEYS = ['ta', 'tj', 'vin', 'vout', 'vcc', 'vs', 'vce', 'vds', 'vgs', 'vr', 'vz', 'if', 'ir', 'ic', 'ib', 'id', 'iz', 'iout', 'il', 'f', 'rl', 'cl', 'bw', 't', 'duty'];

/* ------------------------------------------------------------ plot */
const W = 520, H = 250, PL = 60, PR = 14, PT = 12, PB = 32;
function niceTicks(lo: number, hi: number, n = 5): number[] {
  if (!(hi > lo)) return [lo];
  const raw = (hi - lo) / n, mag = Math.pow(10, Math.floor(Math.log10(raw))), f = raw / mag;
  const step = (f < 1.5 ? 1 : f < 3.5 ? 2 : f < 7.5 ? 5 : 10) * mag;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step - 1e-9) * step; v <= hi + step * 1e-9; v += step) out.push(Number(v.toPrecision(12)));
  return out;
}
function logTicks(lo: number, hi: number): number[] {
  const out: number[] = [];
  for (let e = Math.floor(Math.log10(lo)); e <= Math.ceil(Math.log10(hi)); e++) out.push(Math.pow(10, e));
  return out;
}
interface Axis { lo: number; hi: number; scale: Scale }
function axisOf(vals: number[], scale: Scale): Axis {
  let lo = Math.min(...vals), hi = Math.max(...vals);
  if (!isFinite(lo)) { lo = scale === 'log' ? 1 : 0; hi = scale === 'log' ? 10 : 1; }
  if (scale === 'log') {
    lo = Math.pow(10, Math.floor(Math.log10(Math.max(lo, 1e-300)))); hi = Math.pow(10, Math.ceil(Math.log10(Math.max(hi, lo * 10))));
    if (hi <= lo) hi = lo * 10;
    return { lo, hi, scale };
  }
  if (hi === lo) { const d = Math.abs(lo) * 0.1 || 1; lo -= d; hi += d; }
  const pad = (hi - lo) * 0.06;
  return { lo: lo - pad, hi: hi + pad, scale };
}
const pos = (a: Axis, v: number) => (a.scale === 'log' ? (Math.log10(v) - Math.log10(a.lo)) / (Math.log10(a.hi) - Math.log10(a.lo)) : (v - a.lo) / (a.hi - a.lo));

export function CurvePlot({ pts, c, xs, ys, model, label }: { pts: [number, number][]; c: TCurve; xs: Scale; ys: Scale; model?: [number, number][]; label: string }) {
  const all = [...pts, ...(model ?? [])].filter(p => (xs !== 'log' || p[0] > 0) && (ys !== 'log' || p[1] > 0));
  const ax = axisOf(all.map(p => p[0]), xs), ay = axisOf(all.map(p => p[1]), ys);
  const X = (v: number) => PL + pos(ax, v) * (W - PL - PR), Y = (v: number) => H - PB - pos(ay, v) * (H - PT - PB);
  const xt = xs === 'log' ? logTicks(ax.lo, ax.hi) : niceTicks(ax.lo, ax.hi), yt = ys === 'log' ? logTicks(ay.lo, ay.hi) : niceTicks(ay.lo, ay.hi);
  const line = (p: [number, number][]) => p.filter(q => isFinite(X(q[0])) && isFinite(Y(q[1]))).map((q, i) => `${i ? 'L' : 'M'}${X(q[0]).toFixed(1)} ${Y(q[1]).toFixed(1)}`).join(' ');
  return (
    <svg class="cv-plot" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Preview of ${label}: ${pts.length} points, x ${xs === 'log' ? 'logarithmic' : 'linear'}, y ${ys === 'log' ? 'logarithmic' : 'linear'}`}>
      {xt.filter(v => v >= ax.lo * 0.9999 && v <= ax.hi * 1.0001).map(v => <g key={'x' + v}><path d={`M${X(v)} ${PT} L${X(v)} ${H - PB}`} stroke="var(--rule)" fill="none" /><text x={X(v)} y={H - PB + 14} text-anchor="middle" class="ax">{eng(v, dispUnit(c.x_unit, { x: c.x }))}</text></g>)}
      {yt.filter(v => v >= ay.lo * 0.9999 && v <= ay.hi * 1.0001).map(v => <g key={'y' + v}><path d={`M${PL} ${Y(v)} L${W - PR} ${Y(v)}`} stroke="var(--rule)" fill="none" /><text x={PL - 5} y={Y(v) + 3} text-anchor="end" class="ax">{eng(v, dispUnit(c.y_unit))}</text></g>)}
      <path d={`M${PL} ${PT} L${PL} ${H - PB} L${W - PR} ${H - PB}`} stroke="var(--muted)" fill="none" />
      {model && model.length > 1 && <path d={line(model)} fill="none" stroke="var(--accent)" stroke-width="2" stroke-dasharray="5 3" />}
      {pts.length > 1 && <path d={line(pts)} fill="none" stroke="var(--text)" stroke-width="1" opacity=".45" />}
      {pts.map((p, i) => <circle key={i} cx={X(p[0])} cy={Y(p[1])} r="3.5" fill="var(--text)" />)}
      {!pts.length && <text x={W / 2} y={H / 2} text-anchor="middle" class="ax">{tr("No points yet: paste a table, type rows or digitize an image")}</text>}
    </svg>
  );
}

/* ------------------------------------------------------------ digitizer */
interface DigSession {
  url: string; w: number; h: number; name: string;
  stage: 'x' | 'y' | 'trace' | 'colour';
  xp: [number?, number?]; yp: [number?, number?];
  xv: [string, string]; yv: [string, string];
  xlog: boolean; ylog: boolean;
  pts: [number, number][];
  colour?: [number, number, number]; tol: number; zoom: number; max: string;
}
/** Digitizer work stays when the step changes: it is not entered data yet, but nobody wants to calibrate twice. */
const sessions = new Map<string, DigSession>();

function calOf(p: [number?, number?], v: [string, string], unit: string, log: boolean): { cal?: AxisCal; issue?: string } {
  const a = readAxis(v[0], unit), b = readAxis(v[1], unit);
  const cal: Partial<AxisCal> = { p1: p[0], p2: p[1], v1: a.v, v2: b.v, scale: log ? 'log' : 'lin' };
  const issue = a.err ?? b.err ?? axisIssue(cal);
  return issue ? { issue } : { cal: cal as AxisCal };
}

function Digitizer({ c, tpl, onClose }: { c: TCurve; tpl: Template; onClose: () => void }) {
  const key = tpl.kind + '/' + c.key;
  const doc = wiz.value.curves[c.key] ?? emptyCurve();
  const defX = defaultXScale(c);
  const [s, setS] = useState<DigSession | null>(sessions.get(key) ?? null);
  const [msg, setMsg] = useState('');
  const box = useRef<HTMLDivElement>(null);
  const upd = (p: Partial<DigSession>) => setS(prev => { if (!prev) return prev; const n = { ...prev, ...p }; sessions.set(key, n); return n; });

  const load = (blob: Blob, name: string) => {
    if (!/^image\//.test(blob.type)) { setMsg(`${name || 'That file'} is not an image. Use a PNG, JPEG or WebP screenshot of the graph`); return; }
    const url = URL.createObjectURL(blob);
    const im = new Image();
    im.onload = () => {
      const n: DigSession = { url, w: im.naturalWidth, h: im.naturalHeight, name, stage: 'x', xp: [], yp: [], xv: ['', ''], yv: ['', ''], xlog: (doc.xScale || defX) === 'log', ylog: doc.yScale === 'log', pts: [], tol: 90, zoom: Math.min(1, 860 / im.naturalWidth), max: '15' };
      sessions.set(key, n); setS(n); setMsg('');
    };
    im.onerror = () => setMsg(`${name || 'The image'} could not be read. Try saving the screenshot as PNG`);
    im.src = url;
  };
  const fromClipboardItems = (items: DataTransferItemList | undefined | null) => {
    for (const it of Array.from(items ?? [])) if (it.kind === 'file' && it.type.startsWith('image/')) { const f = it.getAsFile(); if (f) { load(f, 'pasted image'); return true; } }
    return false;
  };
  const readClipboard = async () => {
    try {
      const list = await navigator.clipboard.read();
      for (const it of list) { const t = it.types.find(x => x.startsWith('image/')); if (t) { load(await it.getType(t), 'pasted image'); return; } }
      setMsg('The clipboard holds no image. Take a screenshot of the graph (Win+Shift+S), then press Ctrl+V here');
    } catch { setMsg('The browser did not allow reading the clipboard. Click the grey area below and press Ctrl+V instead'); }
  };

  const xc = s ? calOf(s.xp, s.xv, c.x_unit, s.xlog) : {}, yc = s ? calOf(s.yp, s.yv, c.y_unit, s.ylog) : {};
  const ready = !!xc.cal && !!yc.cal;
  const toPx = (e: MouseEvent): [number, number] => {
    const r = (e.currentTarget as SVGSVGElement).getBoundingClientRect();
    return [(e.clientX - r.left) * (s!.w / r.width), (e.clientY - r.top) * (s!.h / r.height)];
  };
  const click = (e: MouseEvent) => {
    if (!s) return;
    const [px, py] = toPx(e);
    if (s.stage === 'x' || s.stage === 'y') {
      const arr = (s.stage === 'x' ? s.xp : s.yp).slice() as [number?, number?];
      const v = s.stage === 'x' ? px : py;
      const i = arr[0] === undefined ? 0 : arr[1] === undefined ? 1 : Math.abs(arr[0] - v) <= Math.abs(arr[1] - v) ? 0 : 1;
      arr[i] = v;
      upd(s.stage === 'x' ? { xp: arr } : { yp: arr });
    } else if (s.stage === 'trace') {
      if (!ready) { setMsg('Calibrate both axes first'); return; }
      upd({ pts: [...s.pts, [px, py]] });
    } else if (s.stage === 'colour') {
      const im = new Image();
      im.onload = () => {
        if (!im.naturalWidth || !im.naturalHeight) { setMsg('This image has no size to read colours from'); return; }
        const cv = document.createElement('canvas'); cv.width = im.naturalWidth; cv.height = im.naturalHeight;
        const g = cv.getContext('2d', { willReadFrequently: true })!; g.drawImage(im, 0, 0);
        const d = g.getImageData(Math.max(0, Math.min(cv.width - 1, Math.round(px))), Math.max(0, Math.min(cv.height - 1, Math.round(py))), 1, 1).data;
        upd({ colour: [d[0], d[1], d[2]], stage: 'trace' }); setMsg('');
      };
      im.src = s.url;
    }
  };
  const autoTrace = () => {
    if (!s?.colour) return;
    if (!ready) { setMsg('Calibrate both axes first'); return; }
    const im = new Image();
    im.onload = () => {
      if (!im.naturalWidth || !im.naturalHeight) { setMsg('This image has no size to trace'); return; }
      const cv = document.createElement('canvas'); cv.width = im.naturalWidth; cv.height = im.naturalHeight;
      const g = cv.getContext('2d', { willReadFrequently: true })!; g.drawImage(im, 0, 0);
      const data = g.getImageData(0, 0, cv.width, cv.height);
      const xp = s.xp as [number, number];
      const pts = traceByColour(data, s.colour!, s.tol, { x0: xp[0], x1: xp[1], y0: 0, y1: cv.height - 1 }, Math.max(1, Math.round(cv.width / 400)));
      if (pts.length < 3) setMsg('Found fewer than 3 pixels of that colour between the two x marks. Raise the colour tolerance, or pick the colour again on the thickest part of the line');
      else { upd({ pts }); setMsg(`Traced ${pts.length} points along the colour. Remove strays with Undo last, or click to add points`); }
    };
    im.src = s.url;
  };
  const values = useMemo(() => (s && ready ? s.pts.map(([px, py]) => [pixelToValue(xc.cal!, px), pixelToValue(yc.cal!, py)] as [number, number]) : []), [s?.pts, s?.xp, s?.yp, s?.xv, s?.yv, s?.xlog, s?.ylog]);
  const use = () => {
    if (!s || !ready) return;
    const xs: Scale = s.xlog ? 'log' : 'lin', ys: Scale = s.ylog ? 'log' : 'lin';
    const clean = cleanTrace(values, xs);
    if (clean.length < 2) { setMsg('Trace at least 2 points along the curve'); return; }
    const n = Math.max(2, Math.min(200, Math.round(Number(s.max)) || 15));
    const out = resample(clean, n, xs, ys);
    setCurve(c.key, d => ({ ...d, rows: pointsToRows(out, 4), xScale: xs === defX ? '' : xs, yScale: ys === 'lin' ? '' : ys, digitized: true, unverified: true }));
    showToast(uiText("{1} points from the image are in the grid. They are marked as read by eye. Check them against the graph", out.length));
    onClose();
  };

  const stageHelp = { x: 'Click a known tick on the x axis, then another one far from it. Type the value printed at each. Use the first and the last tick so the trace covers the plot.',
    y: 'Click a known tick on the y axis, then another one far from it, and type their values.',
    trace: 'Click along the curve, left to right, or pick its colour and trace it automatically. Right-click removes the last point.',
    colour: 'Click on the curve line to pick its colour.' };

  return (
    <div class="dig" onPaste={e => { if (fromClipboardItems(e.clipboardData?.items)) e.preventDefault(); }} tabIndex={-1}>
      <div class="dig-bar">
        <b>{tr("Digitize")} {c.label}</b>
        <button class="btn2 sm" onClick={readClipboard}>{tr("Paste image")}</button>
        <label class="btn2 sm">{tr("Open image…")}<input type="file" accept="image/*" hidden aria-label={tr("Open a graph image")} onChange={e => { const f = (e.currentTarget as HTMLInputElement).files?.[0]; if (f) load(f, f.name); (e.currentTarget as HTMLInputElement).value = ''; }} /></label>
        <span class="grow" />
        <button class="btn2 sm" onClick={onClose}>{uiText("Close")}</button>
      </div>
      {msg && <p class="fmsg" role="status">{msg}</p>}
      {!s && (
        <div class="dig-drop" tabIndex={0} aria-label={tr("Drop or paste a graph image here")}
          onDragOver={e => { e.preventDefault(); }} onDrop={e => { e.preventDefault(); const f = e.dataTransfer?.files?.[0]; if (f) load(f, f.name); }}>
          Paste a screenshot of the datasheet graph here (Ctrl+V), drop an image file on this area, or press Open image. The graph can be a screenshot of the PDF page, cropped close to the axes.
        </div>
      )}
      {s && <>
        <div class="dig-stages" role="tablist" aria-label={tr("Digitizer steps")}>
          {([['x', '1 X axis', !!xc.cal], ['y', '2 Y axis', !!yc.cal], ['colour', 'Pick colour', !!s.colour], ['trace', '3 Trace', s.pts.length > 0]] as const).map(([k, l, done]) => (
            <button key={k} role="tab" aria-selected={s.stage === k} class={'btn2 sm' + (s.stage === k ? ' pri' : '')} onClick={() => upd({ stage: k })}>{l}{done ? ' ✓' : ''}</button>
          ))}
          <span class="grow" />
          <button class="btn2 sm" onClick={() => upd({ zoom: Math.max(0.1, s.zoom / 1.25) })} aria-label={tr("Zoom out")}>−</button>
          <span class="muted">{Math.round(s.zoom * 100)} %</span>
          <button class="btn2 sm" onClick={() => upd({ zoom: Math.min(8, s.zoom * 1.25) })} aria-label={tr("Zoom in")}>+</button>
          <button class="btn2 sm" onClick={() => upd({ zoom: Math.min(1, 860 / s.w) })}>{tr("Fit")}</button>
          <button class="btn2 sm" onClick={() => { sessions.delete(key); setS(null); }}>{tr("New image")}</button>
        </div>
        <p class="wiz-p">{stageHelp[s.stage]}</p>
        {(s.stage === 'x' || s.stage === 'y') && (() => {
          const isx = s.stage === 'x', v = isx ? s.xv : s.yv, p = isx ? s.xp : s.yp, unit = isx ? c.x_unit : c.y_unit, iss = isx ? xc.issue : yc.issue, log = isx ? s.xlog : s.ylog;
          const set = (i: 0 | 1, val: string) => { const n = [...v] as [string, string]; n[i] = val; upd(isx ? { xv: n } : { yv: n }); };
          return <div class="dig-cal">
            {[0, 1].map(i => <label key={i} class="cond"><span>{tr("Point")} {i + 1} {isx ? 'x' : 'y'}</span>
              <input class={'fin sm' + (p[i] === undefined ? '' : '')} style="width:90px" value={v[i]} placeholder={dispUnit(unit, isx ? { x: c.x } : undefined) || uiText("value")} aria-label={`${isx ? 'x' : 'y'} axis point ${i + 1} value`} onInput={e => set(i as 0 | 1, (e.currentTarget as HTMLInputElement).value)} />
              <em>{p[i] === undefined ? uiText("click the image") : uiText("at pixel {1}", Math.round(p[i]!))}</em></label>)}
            <label class="cond"><span>{tr("Scale")}</span>
              <select class="input sm" aria-label={uiText("{1} axis scale of the image", isx ? 'x' : 'y')} value={log ? 'log' : 'lin'} onChange={e => upd(isx ? { xlog: (e.currentTarget as HTMLSelectElement).value === 'log' } : { ylog: (e.currentTarget as HTMLSelectElement).value === 'log' })}>
                <option value="lin">{tr("Linear")}</option><option value="log">{tr("Logarithmic")}</option></select></label>
            {iss ? <span class="fmsg">{iss}</span> : <span class="fmsg ok">{tr("Axis calibrated")}</span>}
          </div>;
        })()}
        {s.stage === 'trace' && (
          <div class="dig-cal">
            <span class="cond"><span>{tr("Curve colour")}</span>{s.colour ? <i class="swatch" style={`background: rgb(${s.colour.join(',')})`} /> : <em>{tr("not picked")}</em>}</span>
            <label class="cond"><span>{tr("Tolerance")}</span><input class="fin sm" type="number" min="10" max="400" value={s.tol} aria-label={tr("Colour tolerance")} onInput={e => upd({ tol: Number((e.currentTarget as HTMLInputElement).value) || 90 })} /></label>
            <button class="btn2 sm" disabled={!s.colour || !ready} onClick={autoTrace}>{tr("Trace the colour")}</button>
            <button class="btn2 sm" disabled={!s.pts.length} onClick={() => upd({ pts: s.pts.slice(0, -1) })}>{tr("Undo last")}</button>
            <button class="btn2 sm" disabled={!s.pts.length} onClick={() => upd({ pts: [] })}>{tr("Clear points")}</button>
            <label class="cond"><span>{tr("Rows to keep")}</span><input class="fin sm" value={s.max} aria-label={tr("Number of rows to keep")} onInput={e => upd({ max: (e.currentTarget as HTMLInputElement).value })} /></label>
            <button class="btn2 pri sm" disabled={!ready || s.pts.length < 2} onClick={use}>{tr("Use")} {s.pts.length} {tr("points")}</button>
            <span class="muted">{ready ? `${s.pts.length} traced` : uiText("Calibrate the axes (steps 1 and 2) first")}</span>
          </div>
        )}
        <div class="dig-img" ref={box} aria-label={tr("Graph image")} onContextMenu={e => { e.preventDefault(); if (s.stage === 'trace') upd({ pts: s.pts.slice(0, -1) }); }}>
          <div style={`position:relative;width:${s.w * s.zoom}px;height:${s.h * s.zoom}px`}>
            <img src={s.url} alt={s.name || uiText("graph")} draggable={false} style={`width:${s.w * s.zoom}px;height:${s.h * s.zoom}px;display:block`} />
            <svg class="dig-ov" viewBox={`0 0 ${s.w} ${s.h}`} width={s.w * s.zoom} height={s.h * s.zoom} onClick={click as any} style="cursor:crosshair" aria-label={tr("Click on the image to place a point")}>
              {s.xp.map((p, i) => p !== undefined && <g key={'xa' + i}><path d={`M${p} 0 L${p} ${s.h}`} stroke="#0a84ff" stroke-width="1.5" vector-effect="non-scaling-stroke" /><text x={p + 3} y={12 / Math.max(s.zoom, .3)} font-size={12 / Math.max(s.zoom, .3)} fill="#0a84ff">x{i + 1} {s.xv[i]}</text></g>)}
              {s.yp.map((p, i) => p !== undefined && <g key={'ya' + i}><path d={`M0 ${p} L${s.w} ${p}`} stroke="#30a46c" stroke-width="1.5" vector-effect="non-scaling-stroke" /><text x={3} y={p - 3} font-size={12 / Math.max(s.zoom, .3)} fill="#30a46c">y{i + 1} {s.yv[i]}</text></g>)}
              {s.pts.map((p, i) => <circle key={i} cx={p[0]} cy={p[1]} r={(s.pts.length > 60 ? 2.2 : 4) / Math.max(s.zoom, .3)} fill="rgba(255,60,60,.35)" stroke="#ff3c3c" stroke-width="1" vector-effect="non-scaling-stroke" />)}
            </svg>
          </div>
        </div>
        {values.length > 0 && <p class="wiz-p">{tr("Last point read: x")} {eng(values[values.length - 1][0], dispUnit(c.x_unit, { x: c.x }))}, y {eng(values[values.length - 1][1], dispUnit(c.y_unit))}</p>}
      </>}
    </div>
  );
}

/* ------------------------------------------------------------ paste box */
function PasteBox({ c, onUse, onClose }: { c: TCurve; onUse: (t: ParsedTable, append: boolean) => void; onClose: () => void }) {
  const [text, setText] = useState('');
  const [cols, setCols] = useState<{ x?: number; y?: number }>({});
  const t = useMemo(() => (text.trim() ? parseTable(text, c.x_unit, c.y_unit, { xCol: cols.x, yCol: cols.y }) : null), [text, c.x_unit, c.y_unit, cols.x, cols.y]);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { ref.current?.focus(); }, []);
  return (
    <div class="cv-paste">
      <label class="nm" for={'paste-' + c.key}>{tr("Paste a table (x in the first column, y in the second)")}</label>
      <textarea id={'paste-' + c.key} ref={ref} class="input" rows={6} spellcheck={false} value={text} aria-label={uiText("Table for {1}", c.label)}
        placeholder={uiText("Vgs (V)\tRds(on) (mΩ)\n2.5\t45\n4.5\t30\n10\t22")} onInput={e => setText((e.currentTarget as HTMLTextAreaElement).value)} />
      {t && (t.error ? <p class="fmsg err" role="alert">{t.error}</p> : <div class="cv-info" role="status">
        <b>{t.rows.length} {tr("points")}</b>{t.transposed ? uiText(", read across (x in the first row)") : ''}{t.decimalComma ? uiText(", decimal commas") : ''}.
        {t.columns > 2 && <span> {tr("The table has")} {t.columns} {tr("number columns. Use")} <select class="input sm" aria-label={tr("x column")} value={t.xCol} onChange={e => setCols({ ...cols, x: Number((e.currentTarget as HTMLSelectElement).value) })}>{Array.from({ length: Math.max(t.xCol, t.yCol, t.columns) + 1 }, (_, i) => <option key={i} value={i}>{t.header[i] || uiText("column {1}", i + 1)}</option>)}</select> {tr("as x and")} <select class="input sm" aria-label={tr("y column")} value={t.yCol} onChange={e => setCols({ ...cols, y: Number((e.currentTarget as HTMLSelectElement).value) })}>{Array.from({ length: Math.max(t.xCol, t.yCol, t.columns) + 1 }, (_, i) => <option key={i} value={i}>{t.header[i] || uiText("column {1}", i + 1)}</option>)}</select>{" " + uiText("as y.")}</span>}
        {t.notes.map((n, i) => <div key={i} class="fmsg">{n}</div>)}
        {t.skipped.length > 0 && <div class="muted">{tr("Left out")} {t.skipped.length} {tr("line")}{t.skipped.length > 1 ? 's' : ''}: {t.skipped.slice(0, 3).join(' / ')}{t.skipped.length > 3 ? ' …' : ''}</div>}
        <div>{t.rows.slice(0, 4).map(r => `${eng(r[0], dispUnit(c.x_unit, { x: c.x }))}, ${eng(r[1], dispUnit(c.y_unit))}`).join('  ·  ')}{t.rows.length > 4 ? '  …' : ''}</div>
      </div>)}
      <div class="cv-btns">
        <button class="btn2 pri sm" disabled={!t || !!t.error || !t.rows.length} onClick={() => t && onUse(t, false)}>{tr("Replace the grid")}</button>
        <button class="btn2 sm" disabled={!t || !!t.error || !t.rows.length} onClick={() => t && onUse(t, true)}>{tr("Add to the grid")}</button>
        <button class="btn2 sm" onClick={onClose}>{uiText("Cancel")}</button>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------ fit */
function FitCard({ c, t, r, pts, xs }: { c: TCurve; t: Template; r: Resolved; pts: [number, number][]; xs: Scale }) {
  const st = wiz.value;
  const f = fitterFor(t.kind, c.key);
  const ctx = useMemo(() => {
    const num = (key: string, cond: string) => { const raw = st.values[key]?.cond?.[cond]; const x = raw ? readNum(raw, condUnit(cond)).v : undefined; return x !== undefined && isFinite(x) ? x : undefined; };
    const imax = st.values.iout_max?.max ? readNum(st.values.iout_max.max, 'A').v : undefined;
    const vth = st.values.vgs_th?.typ ? readNum(st.values.vgs_th.typ, 'V').v : undefined;
    return { pch: t.kind.endsWith('pmos'), iTest: num('vdo', 'iout') ?? imax, izTest: num('vz', 'iz'), vth: vth !== undefined && isFinite(vth) && vth !== 0 ? Math.abs(vth) : undefined };
  }, [st.values, t.kind]);
  const res = useMemo(() => (f && pts.length >= 2 ? runFit(f, pts, ctx) : null), [f, JSON.stringify(pts), ctx.pch, ctx.iTest, ctx.izTest, ctx.vth]);
  if (!f) return null;
  const ok = res && !('fail' in res) ? (res as FitResult) : null;
  const defs = liveDefs(r);
  const usable = (k: string) => defs.some(d => d.key === k || d.canon === k);
  /** the model's own name for a fitted parameter (or undefined when it has none) */
  const keyOf = (k: string) => (usable(k) ? k : f.alt?.[k] && usable(f.alt[k]) ? f.alt[k] : undefined);
  const applied = (k: string, v: number) => st.live[k] !== undefined && Math.abs((Number(readNum(st.live[k], '').v ?? NaN) - v)) <= 1e-6 * Math.abs(v);
  const apply = () => {
    if (!ok) return;
    const live = { ...wiz.value.live };
    const skipped: string[] = [];
    for (const [k, v] of Object.entries(ok.params)) { const to = keyOf(k); if (to) live[to] = numText(v); else skipped.push(k); }
    patch({ live });
    showToast(skipped.length ? `Applied to the model. ${skipped.join(', ')} ${skipped.length > 1 ? 'are' : 'is'} not a parameter of the ${r.type ?? 'device'} model and was left out` : uiText("Applied to the model parameters (step 7 shows them)"));
  };
  return (
    <div class="cv-fit">
      <h5>{tr("Fit to the model")}</h5>
      <p class="wiz-p">{f.label}.</p>
      {!res && <p class="muted">{tr("Enter at least 2 points to fit.")}</p>}
      {res && 'fail' in res && <p class="fmsg" role="status">{res.fail}</p>}
      {ok && <>
        <div class="lrow hd"><span>{tr("Parameter")}</span><span>{tr("Fitted")}</span><span>{tr("In the model")}</span><span /></div>
        {Object.entries(ok.params).map(([k, v]) => {
          const to = keyOf(k), d = defs.find(x => x.key === (to ?? k) || x.canon === (to ?? k));
          return <div class="lrow" key={k}><span class="nm">{d?.label ?? k}<small>{to ?? k}</small></span><span class="usednow">{eng(v, d?.unit ?? '')}</span>
            <span class="muted">{!to ? uiText("not in this model") : applied(to, v) ? uiText("applied") : st.live[to] ? uiText("your value {1}", st.live[to]) : r.fromFields?.has(to) ? uiText("datasheet fields") : uiText("model default")}</span><span /></div>;
        })}
        <p class="wiz-p"><b>{tr("Error")} {ok.error}</b> {tr("over your points (dashed line in the plot).")} {ok.note}</p>
        {ok.warning && <p class="fmsg" role="status">{ok.warning}</p>}
        <button class="btn2 pri sm" onClick={apply} disabled={!Object.keys(ok.params).some(k => keyOf(k))}>{tr("Apply to the model")}</button>
      </>}
    </div>
  );
}

/* ------------------------------------------------------------ one curve */
function Row({ i, row, issues, c, set, del }: { i: number; row: { x: string; y: string }; issues: PointIssue[]; c: TCurve; set: (k: 'x' | 'y', v: string) => void; del: () => void }) {
  const bx = issues.some(q => q.row === i && q.col === 'x' && q.level === 'error'), by = issues.some(q => q.row === i && q.col === 'y' && q.level === 'error');
  return (
    <div class="cv-row">
      <span class="muted">{i + 1}</span>
      <input class={'fin' + (bx ? ' bad' : '')} value={row.x} spellcheck={false} aria-label={`${c.label} row ${i + 1} ${c.x}`} aria-invalid={bx ? 'true' : undefined} placeholder="x" onInput={e => set('x', (e.currentTarget as HTMLInputElement).value)} />
      <span class="unit">{dispUnit(c.x_unit, { x: c.x }) || '–'}</span>
      <input class={'fin' + (by ? ' bad' : '')} value={row.y} spellcheck={false} aria-label={`${c.label} row ${i + 1} y`} aria-invalid={by ? 'true' : undefined} placeholder="y" onInput={e => set('y', (e.currentTarget as HTMLInputElement).value)} />
      <span class="unit">{dispUnit(c.y_unit) || '–'}</span>
      <button class="btn2 sm" aria-label={`Remove row ${i + 1} of ${c.label}`} onClick={del}>×</button>
    </div>
  );
}

export function CurveEditor({ c, t, r }: { c: TCurve; t: Template; r: Resolved }) {
  const doc = wiz.value.curves[c.key] ?? emptyCurve();
  const defX = defaultXScale(c);
  const xs: Scale = doc.xScale || defX, ys: Scale = doc.yScale || 'lin';
  const chk = useMemo(() => checkCurve(doc, c.x_unit, c.y_unit, defX), [doc, c.x_unit, c.y_unit]);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [dig, setDig] = useState(false);
  const [armClear, setArmClear] = useState(false);
  const [note, setNote] = useState('');
  const set = (f: (d: CurveDoc) => CurveDoc) => setCurve(c.key, f);
  const fitter = fitterFor(t.kind, c.key);
  const fitRes = useMemo(() => {
    if (!fitter || chk.points.length < 2) return null;
    const num = (k: string) => { const raw = wiz.value.values[k]?.typ; const v = raw ? readNum(raw, 'V').v : undefined; return v !== undefined && isFinite(v) && v !== 0 ? Math.abs(v) : undefined; };
    const r2 = runFit(fitter, chk.points, { pch: t.kind.endsWith('pmos'), vth: num('vgs_th') });
    return 'fail' in r2 ? null : r2;
  }, [fitter, JSON.stringify(chk.points)]);
  const model = useMemo(() => (fitRes && chk.points.length ? sampleModel(fitRes.model, chk.points[0][0], chk.points[chk.points.length - 1][0], xs) : undefined), [fitRes, xs]);
  const errs = chk.issues.filter(i => i.level === 'error');

  const use = (tb: ParsedTable, append: boolean) => {
    const add = pointsToRows(tb.rows);
    set(d => ({ ...d, rows: append ? [...d.rows.filter(rw => rw.x.trim() || rw.y.trim()), ...add] : add }));
    setNote(`${tb.rows.length} points ${append ? 'added' : 'read'}${tb.skipped.length ? `, ${tb.skipped.length} line${tb.skipped.length > 1 ? 's' : ''} left out` : ''}. Undo (Ctrl+Z outside a text box) takes it back.`);
    setPasteOpen(false);
  };
  const onPaste = (e: ClipboardEvent) => {
    const txt = e.clipboardData?.getData('text/plain') ?? '';
    if (!/[\n\t]/.test(txt.trim())) return;       // a single value pastes into the cell as usual
    e.preventDefault();
    const tb = parseTable(txt, c.x_unit, c.y_unit);
    if (tb.error) { setNote(tb.error); return; }
    use(tb, false);
  };
  const clipRead = async () => {
    try { const txt = await navigator.clipboard.readText(); const tb = parseTable(txt, c.x_unit, c.y_unit); if (tb.error) { setNote(tb.error); setPasteOpen(true); } else use(tb, false); }
    catch { setPasteOpen(true); setNote('The browser did not allow reading the clipboard. Paste into the box below'); }
  };
  const pageBad = doc.page.trim() && !/^[1-9]\d*$/.test(doc.page.trim());
  const condKeys = Object.keys(doc.cond);
  return (
    <div class="fgrp cv" role="group" aria-label={c.label}>
      <h4>{c.label} <span class="muted">{uiText("x in") + " "}{dispUnit(c.x_unit, { x: c.x }) || uiText("plain numbers")}{uiText(", y in") + " "}{dispUnit(c.y_unit) || uiText("plain numbers")} · {chk.points.length} {tr("point")}{chk.points.length === 1 ? '' : 's'}</span></h4>
      <p class="wiz-p">{c.datasheet_hint ?? uiText("Read points from the \"{1}\" graph.", c.label)}</p>
      <div class="cv-tools">
        <label class="cond"><span>{tr("x axis")}</span><select class="input sm" value={xs} aria-label={uiText("{1} x axis scale", c.label)} onChange={e => { const v = (e.currentTarget as HTMLSelectElement).value as Scale; set(d => ({ ...d, xScale: v === defX ? '' : v })); }}><option value="lin">{tr("Linear")}</option><option value="log">{tr("Logarithmic")}</option></select></label>
        <label class="cond"><span>{tr("y axis")}</span><select class="input sm" value={ys} aria-label={uiText("{1} y axis scale", c.label)} onChange={e => { const v = (e.currentTarget as HTMLSelectElement).value as Scale; set(d => ({ ...d, yScale: v === 'lin' ? '' : v })); }}><option value="lin">{tr("Linear")}</option><option value="log">{tr("Logarithmic")}</option></select></label>
        <button class="btn2 sm" onClick={clipRead}>{tr("Paste table from clipboard")}</button>
        <button class="btn2 sm" aria-expanded={pasteOpen} onClick={() => setPasteOpen(!pasteOpen)}>{tr("Paste table…")}</button>
        <button class="btn2 sm" aria-expanded={dig} onClick={() => setDig(!dig)}>{tr("Digitize an image…")}</button>
        <button class="btn2 sm" onClick={() => set(d => ({ ...d, rows: [...d.rows, { x: '', y: '' }] }))}>{uiText("+ Add row")}</button>
        <button class={'btn2 sm' + (armClear ? ' danger' : '')} disabled={!doc.rows.length} onClick={() => { if (!armClear) { setArmClear(true); setTimeout(() => setArmClear(false), 4000); return; } setArmClear(false); set(d => ({ ...d, rows: [], digitized: false })); }}>{armClear ? uiText("Press again to clear") : uiText("Clear")}</button>
      </div>
      {note && <p class="fmsg" role="status">{note}</p>}
      {pasteOpen && <PasteBox c={c} onUse={use} onClose={() => setPasteOpen(false)} />}
      {dig && <Digitizer c={c} tpl={t} onClose={() => setDig(false)} />}
      <div class="cv-body">
        <div class="cv-grid" onPaste={onPaste as any}>
          <div class="cv-row hd"><span>#</span><span>x</span><span>{tr("Unit")}</span><span>y</span><span>{tr("Unit")}</span><span /></div>
          {doc.rows.map((row, i) => <Row key={i} i={i} row={row} issues={chk.issues} c={c} set={(k, v) => set(d => ({ ...d, rows: d.rows.map((q, j) => (j === i ? { ...q, [k]: v } : q)), digitized: d.digitized }))} del={() => set(d => ({ ...d, rows: d.rows.filter((_, j) => j !== i) }))} />)}
          {!doc.rows.length && <div class="empty">No points. Paste a table here (Ctrl+V), press Add row, or digitize an image. Type values with prefixes: 250m, 4.7k, 10u.</div>}
        </div>
        <CurvePlot pts={chk.points} c={c} xs={xs} ys={ys} model={model} label={c.label} />
      </div>
      {errs.length > 0 && <div class="cv-errs">{errs.slice(0, 5).map((q, i) => <p key={i} class="fmsg err" role="alert">{q.text}</p>)}{errs.length > 5 && <p class="fmsg err">{tr("and")} {errs.length - 5}{" " + uiText("more")}</p>}</div>}
      {chk.issues.filter(q => q.level === 'warn').map((q, i) => <p key={i} class="fmsg">{q.text}</p>)}
      {chk.reordered && !errs.length && <p class="fmsg">{tr("The rows are not in order of x. The file stores them sorted, and so does the plot.")}</p>}
      <div class="fsub">
        <label class={'pgw' + (pageBad ? ' bad' : '')} title={tr("Datasheet page")}><span>p.</span><input class="pg" value={doc.page} placeholder="?" aria-label={`${c.label} datasheet page`} onInput={e => set(d => ({ ...d, page: (e.currentTarget as HTMLInputElement).value }))} /></label>
        <label class="cond"><input type="checkbox" checked={doc.unverified} aria-label={uiText("{1} read by eye", c.label)} onChange={e => set(d => ({ ...d, unverified: (e.currentTarget as HTMLInputElement).checked }))} /> <span>{tr("read by eye (unverified)")}</span></label>
        <label class="cond"><span>{tr("Note")}</span><input class="input sm" style="width:200px" value={doc.note} placeholder={tr("Figure 7, Tj = 25 °C")} aria-label={uiText("{1} note", c.label)} onInput={e => set(d => ({ ...d, note: (e.currentTarget as HTMLInputElement).value }))} /></label>
        {doc.digitized && <span class="muted">{tr("from an image")}</span>}
      </div>
      <div class="fsub">
        <span class="muted">{tr("Test conditions of the graph:")}</span>
        {condKeys.map(k => <label key={k} class="cond"><span>{k}</span>
          <input class={'fin sm' + (readNum(doc.cond[k], condUnit(k)).err ? ' bad' : '')} value={doc.cond[k]} placeholder={dispUnit(condUnit(k)) || '–'} aria-label={`${c.label} condition ${k}`} onInput={e => set(d => ({ ...d, cond: { ...d.cond, [k]: (e.currentTarget as HTMLInputElement).value } }))} /><em>{dispUnit(condUnit(k))}</em>
          <button class="btn2 sm" aria-label={uiText("Remove condition {1}", k)} onClick={() => set(d => { const n = { ...d.cond }; delete n[k]; return { ...d, cond: n }; })}>×</button></label>)}
        <select class="input sm" value="" aria-label={uiText("Add a test condition to {1}", c.label)} onChange={e => { const k = (e.currentTarget as HTMLSelectElement).value; if (k) set(d => ({ ...d, cond: { ...d.cond, [k]: '' } })); }}>
          <option value="">+ condition…</option>{COND_KEYS.filter(k => !(k in doc.cond)).map(k => <option key={k} value={k}>{k}{condUnit(k) ? ` (${dispUnit(condUnit(k))})` : ''}</option>)}
        </select>
      </div>
      {fitter && <FitCard c={c} t={t} r={r} pts={chk.points} xs={xs} />}
      {!fitter && chk.points.length > 0 && <p class="muted">{tr("Stored in the file with the part. The live model does not read this curve yet.")}</p>}
    </div>
  );
}
