import { uiText, tr } from '@/locales/language';
// Waveform viewer: Canvas2D, min/max decimation for millions of points, box zoom, wheel zoom, pan,
// two cursors with Δ readouts, multiple panes, log x for Bode / FFT.
import { Resizer } from '@/shell/Resizer';
import { fitTip } from './tipFit';
import { Icon } from '@/shell/icons';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { eng } from '@/shell/format';
import { parseEng } from '@/engine/format';

import { digitsFor, tickDigits, tickLabels, type AxisLabels } from './axisLabels';
import { readout as readVal } from '@/shell/readDigits';
import { theme, themeId, voltageColours } from '@/state/ui';
import { effect } from '@preact/signals';
import { fitRange } from './fit';
import { lowerBound, interpAt, niceTicks, logTicks, columnRange, timeColumns } from './decimate';
import { edgeIndex, bands } from './waveDraw';
import { listHover, plotHoverX, plotHot } from './waveLink';
import type { Series } from './types';
import { REF_PREFIX } from './reference';
import { ScrubTrack } from './ScrubTrack';
import { drawTraces, noteCpu, plotDrawing, plotGlStatus, plotMode, releaseSoon, type GlPane } from './plotGl';
import { viewOf, keepView, clipToSpan, type PlotView } from './viewMemory';

/** `series2`: traces on a second axis at the right (the live scope's currents over its voltages), own range `y2Range`. */
export interface Pane { series: Series[]; yLabel?: string; yRange?: [number, number]; series2?: Series[]; y2Range?: [number, number];
  /** an empty pane that says what to do with it (drawn instead of its axis labels) */
  hint?: string }
export interface WaveViewProps {
  x: ArrayLike<number>; xUnit: string; xLog?: boolean; panes: Pane[];
  /** live scope: x axis labels are the time since the run started, and the right end shows the latest sample's time */
  live?: boolean;
  cursors?: boolean;
  onCursorsChange?: (on: boolean) => void;
  readout?: boolean;
  /** the x range when nothing is zoomed, instead of the first to the last point. The live scope's first point sits on the
   *  recording's bin grid, so taking the axis from it stretched and snapped back the trace as the run went on. */
  fullRange?: [number, number];
  /** the trace moves under the axis (the live scope, unless a trigger holds it still): zoomed-out columns follow the
   *  signal's time (timeColumns), not the screen */
  scrolling?: boolean;
  /** the run is still shorter than the window: the axis stretches every frame */
  filling?: boolean;
  /** bump to reset zoom */
  resetKey?: number;
  zoomCmd?: { n: number; dir: 1 | -1 };
  /** show a legend strip above the plot */
  legend?: boolean;
  /** the visible x range changed (null = full range / following) */
  onRangeChange?: (r: [number, number] | null) => void;
  /** tell onRangeChange only once the range has rested this many ms (a wheel zoom or a pan is many steps) */
  rangeLag?: number;
  /** a legend entry is hovered (null when the pointer leaves) */
  onSeriesHover?: (name: string | null) => void;
  /** force the visible x range (e.g. a scope trigger); overrides zoom while set */
  xRange?: [number, number] | null;
  /** right-click on the plot (the browser menu is suppressed) */
  onContextMenu?: (e: MouseEvent, hot?: string | null) => void;
  /** shown x = x + xOffset (the live scope keeps its newest sample at 0 and passes the run time here) */
  xOffset?: number;
  /** time scrub bar: type a time or drag the slider; a playhead marks it, with every trace's value there */
  scrub?: boolean;
  /** playhead owned by the parent (the scope dock's master scrub): x, or null for none; dragging it calls onPlayhead */
  playhead?: number | null;
  onPlayhead?: (x: number | null) => void;
  /** the name shown for a series (legend, readouts); the series keeps its own name for hover and lookups */
  nameOf?: (name: string) => string;
  /** shown at the end of the legend strip (notes about the result), clear of the plot and its axis labels */
  legendExtra?: preact.ComponentChildren;
  /** the legend's entries instead of the plain ones (trace chips: hide, menu, remove); the strip then shows also when every trace is hidden */
  legendItems?: preact.ComponentChildren;
  /** something dragged over the plot (a data type `dropType`) lands in a pane: the pane is outlined while it is over it, and
   *  dropping calls `onDrop` with the pane's index and the dragged data (the Analysis plot's chips, moved between panes) */
  dropType?: string;
  onDrop?: (pane: number, data: string) => void;
  /** an x at the right of a pane's top that removes it (the live scope's chart x): the title for pane `i`, or null for none */
  paneClose?: (i: number) => string | null;
  onPaneClose?: (i: number) => void;
  /** labelled markers on the first pane (the FFT's peaks and harmonics): x, y in that pane's units, a label */
  marks?: { x: number; y: number; label: string; kind?: 'peak' | 'harm' }[];
  /** the Analysis plot: its data never changes in place, so the drawn traces are kept between frames (a pointer move then only
   *  draws the crosshair), the pointer's x goes to the signal list (waveLink.ts) and the list's hovered trace is drawn thick */
  linked?: boolean;
  /** Fit Y (the Analysis plot): a change of the x window drops the vertical zoom of a box, so the axis fits the new view */
  fitY?: boolean;
  /** bump to drop the vertical zoom now (the Fit Y button) */
  yResetKey?: number;
  /** the zoom (x window, each pane's y range) is kept under this key (viewMemory.ts): the plot mounted again, or back at a
   *  key it showed before, shows the view it had there */
  viewKey?: string;
}

/** Most rows the hover readout lists: all traces up to this many, else the ones nearest the pointer (the cursor table and the
 *  signal list show every trace). */
const TIP_ROWS = 16;
/** How many of the nearest traces the readout shows when there are more than TIP_ROWS. */
const NEAR_ROWS = 10;
/** A trace nearer than this many pixels to the pointer is drawn thick. */
const NEAR_PX = 28;
let idSeq = 0;
const PAD_L = 56, PAD_R = 14, PAD_T = 10, PAD_B = 24, GAP = 18;
type Range = [number, number];

// Theme colours are read once per theme (not per frame): cleared when the theme or voltage colours change.
const colourCache = new Map<string, string>();
effect(() => { themeId.value; voltageColours.value; colourCache.clear(); });
function css(_el: Element, name: string) {
  let c = colourCache.get(name);
  if (c === undefined) { c = getComputedStyle(document.documentElement).getPropertyValue(name).trim() || '#888'; colourCache.set(name, c); }
  return c;
}
const TRVARS = ['--tr1', '--tr2', '--tr3', '--tr4', '--tr5', '--tr6'];
export const seriesColor = (el: Element, s: Series, i: number) => {
  const c = s.color ?? `var(${TRVARS[i % TRVARS.length]})`;
  const base = c.startsWith('var(') ? css(el, c.slice(4, -1)) : c;
  return s.shade ? mixColour(base, css(el, '--scope-bg'), s.shade) : base;
};
/** A colour for CSS (legend swatches): the series' own, a parameter step's shade of it, else the order colour. */
export const cssColour = (s: Series, i: number) => {
  const c = s.color ?? `var(${TRVARS[i % TRVARS.length]})`;
  return s.shade ? `color-mix(in srgb, ${c} ${Math.round((1 - s.shade) * 100)}%, var(--scope-bg))` : c;
};
/** `a` mixed the fraction `f` toward `b` (#rgb, #rrggbb or rgb()), as rgb(); a colour it cannot read comes back as it is. */
export function mixColour(a: string, b: string, f: number): string {
  const rgb = (c: string): number[] | null => {
    const h = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(c.trim());
    if (h) { const x = h[1].length === 3 ? h[1].split('').map(d => d + d).join('') : h[1]; return [0, 2, 4].map(k => parseInt(x.slice(k, k + 2), 16)); }
    const m = /^rgba?\(([^)]+)\)$/i.exec(c.trim());
    if (m) { const v = m[1].split(/[ ,/]+/).filter(Boolean).slice(0, 3).map(Number); return v.length === 3 && v.every(isFinite) ? v : null; }
    return null;
  };
  const p = rgb(a), q = rgb(b);
  if (!p || !q) return a;
  return `rgb(${p.map((v, k) => Math.round(v + (q[k] - v) * f)).join(', ')})`;
}

export function WaveView(props: WaveViewProps) {
  themeId.value; voltageColours.value; // redraw on theme change
  const drawing = plotDrawing.value; // View > Plot drawing
  const { x, xUnit, xLog = false, panes, live = false, cursors = false, readout = true } = props;
  /** A scrolling plot's finished columns, per trace: the lowest and highest value of each column, by its absolute index
   *  (time / step). A column whose samples are all in never changes, so each frame computes only the new ones: scanning
   *  every sample of every trace each frame cost 20 ms a frame at 270 000 samples a trace (a 2 ns live step at 89 us/s). */
  const colCache = useRef(new Map<string, { step: number; end: number; start: number; cols: Map<number, [number, number]> }>());
  const off = xLog ? 0 : props.xOffset ?? 0;
  const host = useRef<HTMLDivElement>(null);
  const cv = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ w: 600, h: 300 });
  /** the kept view of `viewKey` when the plot mounts */
  const kept = useRef<PlotView | null | undefined>(undefined);
  if (kept.current === undefined) kept.current = props.viewKey ? viewOf(props.viewKey) : null;
  const [xr, setXrState] = useState<Range | null>(() => kept.current?.x ?? null);
  /** zoom / pan to r (null = full range) and tell the owner (linked scopes follow it) */
  const setXr = (r: Range | null) => { setXrState(r); tellRange(r); if (props.fitY) { setYr([]); setYr2([]); } };
  /** the owner hears of a zoom or pan at once, or (rangeLag) once it rests for that long: the Analysis view redraws its
   *  whole panel for a new range, which at every wheel step cost more than drawing the plot */
  const rangeTimer = useRef<{ t: ReturnType<typeof setTimeout> | null; r: Range | null }>({ t: null, r: null });
  const tellRange = (r: Range | null) => {
    const lag = props.rangeLag ?? 0, q = rangeTimer.current;
    if (q.t) { clearTimeout(q.t); q.t = null; }
    if (!lag) { props.onRangeChange?.(r); return; }
    q.r = r;
    q.t = setTimeout(() => { q.t = null; props.onRangeChange?.(q.r); }, lag);
  };
  useEffect(() => () => { const q = rangeTimer.current; if (q.t) { clearTimeout(q.t); q.t = null; } }, []);
  const [yr, setYr] = useState<(Range | null)[]>(() => kept.current?.y ?? []);
  /** the same for the right-hand axis (series2): a box zoom zooms both axes of its pane */
  const [yr2, setYr2] = useState<(Range | null)[]>(() => kept.current?.y2 ?? []);
  const [cur, setCur] = useState<[number, number] | null>(null);
  const [box, setBox] = useState<{ x0: number; y0: number; x1: number; y1: number; pane: number } | null>(null);
  /** pointer position over the plot (px) for the hover readout; null when outside or dragging */
  const [hov, setHov] = useState<[number, number] | null>(null);
  /** the pane a dragged trace name is over */
  const [dropPane, setDropPane] = useState<number | null>(null);
  /** scrub playhead (x) and the time box text while it is being typed */
  const [phOwn, setPhOwn] = useState<number | null>(null);
  const ph = props.playhead !== undefined ? props.playhead : phOwn;
  const setPh = (t: number | null) => (props.onPlayhead ? props.onPlayhead(t) : setPhOwn(t));
  const [phText, setPhText] = useState<string | null>(null);
  const drag = useRef<{ kind: 'box' | 'pan' | 'cur' | 'ph'; which?: 0 | 1; sx: number; sy: number; xr: Range; pane: number } | null>(null);
  const barsOn = useRef(false);
  // the fonts of a pop-out window load after its first frame: the kept picture is drawn again then
  const [fontTick, setFontTick] = useState(0);
  useEffect(() => { void cv.current?.ownerDocument.fonts?.ready.then(() => setFontTick(t => t + 1)); }, []);
  const baseCv = useRef<HTMLCanvasElement | null>(null);
  const baseKey = useRef('');
  const ids = useRef(new WeakMap<object, number>());
  const objId = (o: object | undefined) => { if (!o) return 0; let k = ids.current.get(o); if (!k) { k = ++idSeq; ids.current.set(o, k); } return k; };
  const autoMemo = useRef(new WeakMap<object, { x: object; a: number; b: number; r: Range }>());

  const n = x.length;
  // (a sweep of one point gets an axis around that point: start = stop, or a step larger than the range)
  const fullX: Range = props.fullRange ?? (n > 1 ? [Number(x[0]), Number(x[n - 1])] : n === 1 ? (xLog ? [Number(x[0]) / 2, Number(x[0]) * 2] : [Number(x[0]) - (Math.abs(Number(x[0])) * 0.1 || 1), Number(x[0]) + (Math.abs(Number(x[0])) * 0.1 || 1)]) : [0, 1]);
  const vx: Range = props.xRange ?? xr ?? fullX;
  // readout digits: resolve a thousandth of the visible span (65.50123 ms when zoomed in, not 65.5 ms)
  const rd = xLog ? 4 : Math.max(4, digitsFor(vx[0] + off, vx[1] + off, (vx[1] - vx[0]) / 1000));
  // the hover readout: one digit finer than the axis ticks (7.70 ms against 2 ms ticks, not 7.6962 ms); cursors and the
  // playhead keep the finer readout above
  // a pane with a right-hand axis needs room for its labels
  const padR = panes.some(p => p.series2?.length) ? PAD_L : PAD_R;
  const tk = xLog ? [] : niceTicks(vx[0] + off, vx[1] + off, Math.max(2, Math.floor(Math.max(10, size.w - PAD_L - padR) / 110)));
  const hd = xLog || tk.length < 2 ? rd : Math.max(3, digitsFor(vx[0] + off, vx[1] + off, tk[1] - tk[0]));
  const fx = (v: number) => (xLog ? Math.log10(Math.max(v, 1e-30)) : v);
  const ifx = (v: number) => (xLog ? Math.pow(10, v) : v);
  const plotW = Math.max(10, size.w - PAD_L - padR);
  const paneH = Math.max(20, (size.h - PAD_T - PAD_B - GAP * (panes.length - 1)) / Math.max(1, panes.length));
  const toPx = (v: number) => PAD_L + ((fx(v) - fx(vx[0])) / (fx(vx[1]) - fx(vx[0]) || 1)) * plotW;
  const toX = (px: number) => ifx(fx(vx[0]) + ((px - PAD_L) / plotW) * (fx(vx[1]) - fx(vx[0])));
  const paneTop = (i: number) => PAD_T + i * (paneH + GAP);
  const paneAt = (py: number) => Math.max(0, Math.min(panes.length - 1, Math.floor((py - PAD_T) / (paneH + GAP))));

  useLayoutEffect(() => {
    const el = host.current!;
    const RO = ((el.ownerDocument.defaultView as any)?.ResizeObserver ?? ResizeObserver) as typeof ResizeObserver;
    const ro = new RO(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el); setSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);
  // (a bump resets; mounting does not, so a kept view stays)
  const lastReset = useRef(props.resetKey), lastYReset = useRef(props.yResetKey);
  useEffect(() => { if (props.resetKey === lastReset.current) return; lastReset.current = props.resetKey; setXrState(null); setYr([]); setYr2([]); setPhOwn(null); }, [props.resetKey]);
  useEffect(() => { if (!props.scrub) setPhOwn(null); }, [props.scrub]);
  useEffect(() => { if (props.yResetKey === lastYReset.current) return; lastYReset.current = props.yResetKey; setYr([]); setYr2([]); }, [props.yResetKey]);
  useEffect(() => { if (cursors && !cur) { const a = fx(vx[0]), b = fx(vx[1]); setCur([ifx(a + (b - a) * 0.3), ifx(a + (b - a) * 0.7)]); } if (!cursors) setCur(null); }, [cursors]);
  // a new run over another range: a zoom window past its end would show an empty plot, and cursors or a playhead there
  // could not be reached (the live scope's x moves all the time and has its own window)
  useEffect(() => {
    if (live || !n) return;
    const [a, b] = fullX;
    if (xr) {
      const lo = Math.max(a, xr[0]), hi = Math.min(b, xr[1]);
      if (!(hi > lo)) { setXr(null); setYr([]); setYr2([]); }
      else if (lo !== xr[0] || hi !== xr[1]) setXr([lo, hi]);
    }
    if (cur && (cur[0] < a || cur[0] > b || cur[1] < a || cur[1] > b)) { const fa = fx(a), fb = fx(b); setCur([ifx(fa + (fb - fa) * 0.3), ifx(fa + (fb - fa) * 0.7)]); }
    if (phOwn !== null && (phOwn < a || phOwn > b)) setPhOwn(null);
  }, [fullX[0], fullX[1]]);
  // the kept view (viewMemory.ts): back at another key, its own view, the window cut to what this run covers; the owner
  // hears of the window when the plot mounts or the key changes
  const shownKey = useRef(props.viewKey);
  useEffect(() => {
    const k = props.viewKey;
    if (!k) return;
    if (k === shownKey.current) { tellRange(xr); return; }
    shownKey.current = k;
    const v = viewOf(k), w = live || !n ? v.x : clipToSpan(v.x, fullX);
    setXrState(w); setYr(v.y); setYr2(v.y2); tellRange(w);
  }, [props.viewKey]);
  // (on the zoom's changes only: at a new key this frame still holds the last key's zoom, the effect above swaps it)
  useEffect(() => { if (props.viewKey && props.viewKey === shownKey.current) keepView(props.viewKey, { x: xr, y: yr, y2: yr2 }); }, [xr, yr, yr2]);
  const lastZoom = useRef(props.zoomCmd?.n ?? 0);
  useEffect(() => {
    const z = props.zoomCmd;
    if (z && z.n !== lastZoom.current) { lastZoom.current = z.n; zoomBy(z.dir > 0 ? 0.5 : 2, PAD_L + plotW / 2); }
  }, [props.zoomCmd?.n]);

  function visibleIdx(): [number, number] {
    return [Math.max(0, lowerBound(x, vx[0]) - 1), Math.min(n, lowerBound(x, vx[1]) + 1)];
  }
  function yRangeFor(i: number): Range {
    if (yr[i]) return yr[i]!;
    const p = panes[i];
    if (p.yRange) return p.yRange;
    return autoRange(p.series);
  }
  function y2RangeFor(i: number): Range { if (yr2[i]) return yr2[i]!; const p = panes[i]; return p.y2Range ?? autoRange(p.series2 ?? []); }
  function autoRange(list: Series[]): Range {
    if (!props.linked) return fitRange(list, x, vx);
    const m = autoMemo.current.get(list);
    if (m && m.x === x && m.a === vx[0] && m.b === vx[1]) return m.r;
    const r = fitRange(list, x, vx);
    autoMemo.current.set(list, { x: x as object, a: vx[0], b: vx[1], r });
    return r;
  }
  /** the pointer over the plot (px) or off it; a linked plot also tells the signal list the x under it */
  const hover = (p: [number, number] | null) => { setHov(p); if (props.linked) plotHoverX.value = p ? toX(p[0]) : null; };
  useEffect(() => () => { if (props.linked) { plotHoverX.value = null; releaseSoon(); } }, []);

  // ---------- draw ----------
  // The grid, axes and traces (the costly part) are drawn once into an off-screen canvas and kept while nothing they depend
  // on changes (`linked` plots only: their data never changes in place). A pointer move then only copies that picture and
  // draws the crosshair, the dots and the cursors over it.
  useEffect(() => {
    const c = cv.current; if (!c) return;
    const dpr = (c.ownerDocument.defaultView ?? window).devicePixelRatio || 1;
    // Resizing the canvas reallocates its backing store: only do it when the size actually changed.
    const cw = Math.round(size.w * dpr), ch = Math.round(size.h * dpr);
    // a plot squeezed to no height (notices above it in a short Analysis pane) has nothing to draw: drawImage of its
    // 0-high picture threw here, and the error, thrown again in every later render, stopped all of the window's updates
    if (cw < 1 || ch < 1) return;
    if (c.width !== cw || c.height !== ch) { c.width = cw; c.height = ch; }
    const g = c.getContext('2d')!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    const el = host.current!;
    const cRule = css(el, '--rule'), cMuted = css(el, '--muted'), cText = css(el, '--text'), cBg = css(el, '--scope-bg');
    // the geometry of every pane in this frame
    const geo = panes.map((p, pi) => {
      const top = paneTop(pi), [y0, y1] = yRangeFor(pi);
      const s2 = p.series2 ?? [];
      const [z0, z1] = s2.length ? y2RangeFor(pi) : [0, 1];
      const toPy = (v: number) => top + paneH - ((v - y0) / (y1 - y0)) * paneH;
      const toPy2 = (v: number) => top + paneH - ((v - z0) / (z1 - z0)) * paneH;
      const onAxis: [Series, number, (v: number) => number][] = [...p.series.map((s, si) => [s, si + pi * 3, toPy] as [Series, number, (v: number) => number]), ...s2.map((s, si) => [s, p.series.length + si + pi * 3, toPy2] as [Series, number, (v: number) => number])];
      return { p, top, y0, y1, z0, z1, s2, toPy, toPy2, onAxis };
    });
    // the axis ranges as drawn, for the headless checks
    c.dataset.vx = `${vx[0]},${vx[1]}`; c.dataset.yr = geo.map(q => `${q.y0},${q.y1}`).join(';');
    // x ticks
    const xt = xLog ? logTicks(vx[0], vx[1]) : niceTicks(vx[0] + off, vx[1] + off, Math.max(2, Math.floor(plotW / 110))).map(t => t - off);

    // ----- one trace
    const [i0, i1] = visibleIdx();
    // a log axis has no place for x <= 0 (a spectrum's DC bin): the line starts at the first positive x, else it
    // was drawn in from minus infinity as a curve down the left edge
    const k0 = props.xLog ? Math.max(i0, lowerBound(x, Number.MIN_VALUE)) : i0;
    const xFloor = props.xLog && k0 < n ? Number(x[k0]) : -Infinity;
    const count = i1 - k0;
    // (a margin both ways: a read's size changes by a few points per frame, and a trace near the limit swapped between
    // line and bars all the time)
    // A scrolling scope goes to bars as soon as there is about a point per pixel: a line zig-zagging through thousands of
    // points looks the same and rasterises many times slower (a buck's traces on a 2560 px window: 12 frames a second).
    // Many traces do the same: 100 zig-zagging lines cost more than 100 sets of bars.
    const limit = props.scrolling && !xLog ? 1.2 : allSeries.length > TIP_ROWS ? 0.9 : 2.2;
    barsOn.current = count > plotW * (barsOn.current ? limit - 0.4 : limit);
    const bars = barsOn.current;
    let cols: { xe: Float64Array; idx: Int32Array; lo: Float64Array; hi: Float64Array; edge: Float64Array } | null = null;
    const getCols = () => {
      if (cols) return cols;
      const W = Math.max(1, Math.round(plotW)), xe = new Float64Array(W + 1);
      for (let e = 0; e <= W; e++) xe[e] = Math.max(xFloor, toX(PAD_L + e));
      return cols = { xe, idx: edgeIndex(x, xe), lo: new Float64Array(W), hi: new Float64Array(W), edge: new Float64Array(W + 1) };
    };
    const paintOne = (g: CanvasRenderingContext2D, s: Series, ci: number, toPy: (v: number) => number, thick: boolean) => {
      g.strokeStyle = seriesColor(el, s, ci); g.lineWidth = thick ? 3 : 1.5; g.setLineDash(s.ref ? [6, 4] : []);
      // (a kept reference trace is always a dashed line: bars cannot be dashed)
      if (!bars || s.ref) {
        g.beginPath();
        for (let k = k0; k < i1; k++) { const px = toPx(Number(x[k])), py = toPy(s.values[k]); k === k0 ? g.moveTo(px, py) : g.lineTo(px, py); }
        g.stroke(); g.setLineDash([]);
        // a single point has no line to draw
        if (n === 1) { g.beginPath(); g.arc(toPx(Number(x[0])), toPy(s.values[0]), 3.5, 0, 6.2832); g.fillStyle = g.strokeStyle; g.fill(); }
        return;
      }
      // one filled bar per pixel column, covering exactly what the line through the samples covers in that column
      // (its value at both edges and every sample inside), so neighbouring bars meet and no column
      // shows a value the line never reaches. A single stroke zig-zagging over thousands of columns (a fast signal
      // zoomed out) took the GPU tens of ms per frame; bars cost about as much as a plain line.
      g.fillStyle = g.strokeStyle; g.beginPath();
      const minH = thick ? 3 : 1.5;
      if (props.scrolling && !xLog && vx[1] > vx[0]) {
        const tc = timeColumns(vx[0], vx[1], off, plotW, !!props.filling && !props.xRange && !xr);
        const { count, origin, width } = tc;
        const xs = Number(x[0]), xe = Number(x[n - 1]);
        // the same step as last frame within rounding: keep it exactly, so the column indices (and the cache) stay
        const key = `${s.name}|${ci}`;
        let cc = colCache.current.get(key);
        const step = cc && Math.abs(cc.step - tc.step) <= tc.step * 1e-9 ? cc.step : tc.step;
        const first = Math.floor((vx[0] + off) / step);
        // a new run, a cleared history or another column width: start again
        if (!cc || cc.step !== step || xe + off < cc.end || xs + off < cc.start) {
          cc = { step, end: xe + off, start: xs + off, cols: new Map() };
          colCache.current.set(key, cc);
        }
        cc.end = xe + off; cc.start = xs + off;
        // the top and bottom edge of each column in pixels (NaN: no samples there)
        const top = new Float64Array(count), bot = new Float64Array(count);
        for (let c = 0; c < count; c++) {
          const col = first + c, xa = col * step - off;
          let r = cc.cols.get(col);
          if (!r) {
            r = columnRange(x, s.values, xa, xa + step);
            // complete only when the samples cover it from end to end (the newest column is still filling)
            if (xa >= xs && xa + step <= xe) cc.cols.set(col, r);
          }
          const [lo, hi] = r;
          if (!(lo <= hi)) { top[c] = NaN; continue; }
          const y0 = toPy(hi), y1 = toPy(lo), mid = (y0 + y1) / 2, hh = Math.max(minH, y1 - y0) / 2;
          top[c] = mid - hh; bot[c] = mid + hh;
        }
        // one outline per run of columns, as the plot below does: thousands of separate rectangles a frame cost the
        // rasteriser several times more than one polygon each
        const xl = (c: number) => PAD_L + origin + c * width;
        for (let c = 0; c < count; c++) {
          if (!(top[c] === top[c])) continue;
          let end = c;
          while (end + 1 < count && top[end + 1] === top[end + 1]) end++;
          for (let k = c; k <= end; k++) { k === c ? g.moveTo(xl(k), top[k]) : g.lineTo(xl(k), top[k]); g.lineTo(xl(k + 1), top[k]); }
          for (let k = end; k >= c; k--) { g.lineTo(xl(k + 1), bot[k]); g.lineTo(xl(k), bot[k]); }
          g.closePath();
          c = end;
        }
        if (cc.cols.size > count * 3) for (const k of cc.cols.keys()) if (k < first) cc.cols.delete(k);
      } else {
        const q = getCols();
        bands(x, s.values, q.xe, q.idx, q.lo, q.hi, q.edge);
        // one outline per run of columns (the top edge left to right, the bottom edge back): a thousand separate
        // 1 px rectangles cost the rasteriser several times more than this one polygon
        const W = q.lo.length;
        for (let col = 0; col < W; col++) {
          if (!(q.lo[col] <= q.hi[col])) continue;
          let end = col;
          while (end + 1 < W && q.lo[end + 1] <= q.hi[end + 1]) end++;
          for (let k = col; k <= end; k++) {
            const y0 = toPy(q.hi[k]), y1 = toPy(q.lo[k]), mid = (y0 + y1) / 2, hh = Math.max(minH, y1 - y0) / 2;
            k === col ? g.moveTo(PAD_L + k, mid - hh) : g.lineTo(PAD_L + k, mid - hh);
            g.lineTo(PAD_L + k + 1, mid - hh);
          }
          for (let k = end; k >= col; k--) {
            const y0 = toPy(q.hi[k]), y1 = toPy(q.lo[k]), mid = (y0 + y1) / 2, hh = Math.max(minH, y1 - y0) / 2;
            g.lineTo(PAD_L + k + 1, mid + hh); g.lineTo(PAD_L + k, mid + hh);
          }
          g.closePath();
          col = end;
        }
      }
      g.fill();
    };

    // the live tolerance band: per pixel column, the lowest and highest value any corner takes there, shaded
    const paintBand = (g: CanvasRenderingContext2D, s: Series, ci: number, toPy: (v: number) => number) => {
      const b = s.band!, W = Math.max(1, Math.round(plotW));
      const lo = new Float64Array(W).fill(Infinity), hi = new Float64Array(W).fill(-Infinity);
      for (const c of b.corners) {
        if (c.x.length < 2) continue;
        for (let e = 0; e < W; e++) {
          const [l, h] = columnRange(c.x, c.v, toX(PAD_L + e) + b.off, toX(PAD_L + e + 1) + b.off);
          if (l < lo[e]) lo[e] = l;
          if (h > hi[e]) hi[e] = h;
        }
      }
      // per column the top and bottom edge in pixels: never closer than BAND_MIN_PX where the corners really differ (a 1 % part's band is a fraction of a pixel and would
      // not show), so the band reads as a band at default tolerances; the trace is drawn over it
      const BAND_MIN_PX = 5;
      const top = new Float64Array(W), bot = new Float64Array(W);
      for (let k = 0; k < W; k++) {
        if (!(lo[k] <= hi[k])) { top[k] = bot[k] = NaN; continue; }
        const a = toPy(hi[k]), z = toPy(lo[k]), t = Math.min(a, z), u = Math.max(a, z), pad = hi[k] - lo[k] > 1e-6 * Math.max(Math.abs(hi[k]), Math.abs(lo[k])) + 1e-12 ? Math.max(0, (BAND_MIN_PX - (u - t)) / 2) : 0;
        top[k] = t - pad; bot[k] = u + pad;
      }
      const colour = seriesColor(el, s, ci);
      g.save(); g.fillStyle = colour; g.strokeStyle = colour; g.lineWidth = 1; g.lineJoin = 'round';
      for (let col = 0; col < W; col++) {
        if (top[col] !== top[col]) continue;
        let end = col;
        while (end + 1 < W && top[end + 1] === top[end + 1]) end++;
        // the shaded fill
        g.globalAlpha = 0.4; g.beginPath();
        for (let k = col; k <= end; k++) { k === col ? g.moveTo(PAD_L + k, top[k]) : g.lineTo(PAD_L + k, top[k]); g.lineTo(PAD_L + k + 1, top[k]); }
        for (let k = end; k >= col; k--) { g.lineTo(PAD_L + k + 1, bot[k]); g.lineTo(PAD_L + k, bot[k]); }
        g.closePath(); g.fill();
        // the min / max envelope outline, in the trace colour
        g.globalAlpha = 0.9;
        g.beginPath();
        for (let k = col; k <= end; k++) { k === col ? g.moveTo(PAD_L + k, top[k]) : g.lineTo(PAD_L + k, top[k]); g.lineTo(PAD_L + k + 1, top[k]); }
        g.stroke(); g.beginPath();
        for (let k = col; k <= end; k++) { k === col ? g.moveTo(PAD_L + k, bot[k]) : g.lineTo(PAD_L + k, bot[k]); g.lineTo(PAD_L + k + 1, bot[k]); }
        g.stroke();
        col = end;
      }
      g.restore();
    };

    // ----- the part that stays while nothing changes
    // The Analysis plot's traces on the graphics card (plotGl.ts): drawn into its own canvas and copied in over the grid,
    // or null when this frame is drawn by paintOne (no WebGL2, a reference trace, a zoom float32 cannot resolve ...)
    const glTraces = (): HTMLCanvasElement | null => {
      if (!props.linked || props.scrolling || n < 2) return null;
      if (plotMode() === 'cpu') { noteCpu('the processor is chosen (View > Plot drawing)'); return null; }
      if (geo.some(q => q.onAxis.some(([s]) => s.ref))) return null;
      const glPanes: GlPane[] = geo.map(q => ({
        clip: [PAD_L, q.top, plotW, paneH],
        traces: q.onAxis.map(([s, ci], k) => {
          const sec = k >= q.p.series.length;
          return { values: s.values, color: seriesColor(el, s, ci), y0: sec ? q.z0 : q.y0, y1: sec ? q.z1 : q.y1, top: q.top, h: paneH };
        }),
      }));
      const base = { x, n, cw, ch, dpr, panes: glPanes, lw: 1.5, minH: 1.5 };
      if (bars) { const q = getCols(); return drawTraces({ ...base, bars: { xe: q.xe, idx: q.idx, left: PAD_L } }); }
      const px = new Float64Array(i1 - k0);
      for (let k = k0; k < i1; k++) px[k - k0] = toPx(Number(x[k]));
      return drawTraces({ ...base, line: { k0, i1, px } });
    };
    const paintBase = (g: CanvasRenderingContext2D) => {
      g.fillStyle = cBg; g.fillRect(0, 0, size.w, size.h);
      const glc = glTraces();
      // (how the traces were drawn and why, for the checks: plotGl.ts)
      c.dataset.gl = glc ? '1' : '0'; c.dataset.glInfo = glc || props.linked ? plotGlStatus.peek() : '';
      g.font = '500 10px Barlow, sans-serif'; g.textBaseline = 'middle';
      // tick labels that fit beside the plot, else an offset written once in the pane's corner (axisLabels.ts)
      const room = (w: number) => (t: string) => g.measureText(t).width <= w;
      const bases: { text: string; x: number; y: number; align: CanvasTextAlign }[] = [];
      const yInfo: (AxisLabels & { right?: AxisLabels })[] = [];
      geo.forEach(({ p, top, y0, y1, z0, z1, s2, toPy, toPy2, onAxis }, pi) => {
        g.strokeStyle = cRule; g.lineWidth = 1;
        g.beginPath();
        for (const t of xt) { const px = Math.round(toPx(t)) + 0.5; g.moveTo(px, top); g.lineTo(px, top + paneH); }
        // at least 3 labelled ticks, also in a small pane (a split scope pane is often 40-60 px): finer steps until 3 fit
        const inPane = (t: number) => { const py = toPy(t); return py > top + 4 && py < top + paneH - 4; };
        let yt = niceTicks(y0, y1, Math.max(2, Math.floor(paneH / 36)));
        for (let m = 3; yt.filter(inPane).length < 3 && m <= 12; m++) yt = niceTicks(y0, y1, m);
        for (const t of yt) { const py = Math.round(toPy(t)) + 0.5; g.moveTo(PAD_L, py); g.lineTo(PAD_L + plotW, py); }
        g.stroke();
        g.strokeRect(PAD_L + 0.5, top + 0.5, plotW - 1, paneH - 1);
        g.fillStyle = cMuted; g.textAlign = 'right';
        // (voltages and currents on one axis: its numbers are in neither, the legend and readouts say which trace is which)
        const unit = p.yLabel ?? (p.series.every(s => s.unit === p.series[0].unit) ? p.series[0]?.unit : '') ?? '';
        const shownT = yt.filter(inPane);
        const blank = !!p.hint && !p.series.length && !p.series2?.length;
        let yl: AxisLabels | null = null;
        if (blank) {
          g.fillStyle = cMuted; g.textAlign = 'center'; g.fillText(p.hint!, PAD_L + plotW / 2, top + paneH / 2); g.textAlign = 'right';
        } else if (shownT.length >= 3 || paneH < 30) {
          yl = tickLabels(yt, unit, { fits: room(PAD_L - 8) });
          const lab = new Map(yt.map((t, k) => [t, yl!.labels[k]]));
          // (labels closer than a text line are left out: in a pane 20 px high they printed over each other)
          let last = -Infinity; for (const t of [...shownT].sort((a, b) => toPy(a) - toPy(b))) { const ty = toPy(t); if (ty - last < 12) continue; last = ty; g.fillText(lab.get(t)!, PAD_L - 6, ty); }
        } else {
          // too short for 3 round ticks: label the top, middle and bottom of the range
          yl = tickLabels([y0, (y0 + y1) / 2, y1], unit, { fits: room(PAD_L - 8) });
          g.textBaseline = 'top'; g.fillText(yl.labels[2], PAD_L - 6, top + 1);
          g.textBaseline = 'middle'; g.fillText(yl.labels[1], PAD_L - 6, top + paneH / 2);
          g.textBaseline = 'bottom'; g.fillText(yl.labels[0], PAD_L - 6, top + paneH - 1);
          g.textBaseline = 'middle';
        }
        if (yl?.base) bases.push({ text: yl.base + ' +', x: PAD_L + 5, y: top + 9, align: 'left' });
        yInfo.push(yl ?? { labels: [], base: null, baseValue: 0 });
        // right-hand axis (series2): its own range, labels at the right edge in its unit
        if (s2.length) {
          const u2 = s2[0].unit ?? '';
          let zt = niceTicks(z0, z1, Math.max(2, Math.floor(paneH / 36)));
          const in2 = (t: number) => { const py = toPy2(t); return py > top + 4 && py < top + paneH - 4; };
          for (let m = 3; zt.filter(in2).length < 3 && m <= 12; m++) zt = niceTicks(z0, z1, m);
          const zl = tickLabels(zt, u2, { fits: room(PAD_L - 8) }), zlab = new Map(zt.map((t, k) => [t, zl.labels[k]]));
          g.textAlign = 'left'; g.fillStyle = seriesColor(el, s2[0], p.series.length + pi * 3);
          { let last = -Infinity; for (const t of zt.filter(in2).sort((a, b) => toPy2(a) - toPy2(b))) { const ty = toPy2(t); if (ty - last < 12) continue; last = ty; g.fillText(zlab.get(t)!, PAD_L + plotW + 6, ty); } }
          if (zl.base) bases.push({ text: zl.base + ' +', x: PAD_L + plotW - 5, y: top + 9, align: 'right' });
          yInfo[yInfo.length - 1].right = zl;
        }
        // series
        if (glc) return;
        g.save(); g.beginPath(); g.rect(PAD_L, top, plotW, paneH); g.clip();
        for (const [s, ci, tp] of onAxis) if (s.band) paintBand(g, s, ci, tp);
        for (const [s, ci, tp] of onAxis) paintOne(g, s, ci, tp, false);
        g.restore();
      });
      // (the panes do not overlap: their traces go in over every pane's grid at once)
      if (glc) { g.save(); g.setTransform(1, 0, 0, 1, 0, 0); g.drawImage(glc, 0, 0); g.restore(); }
      // an axis offset ("15.0579 V +"): in the pane's top corner over the traces, on the plot's background
      g.font = '600 10px Barlow, sans-serif';
      for (const b of bases) {
        const w = g.measureText(b.text).width, x0 = b.align === 'left' ? b.x : b.x - w;
        g.fillStyle = cBg; g.globalAlpha = 0.85; g.fillRect(x0 - 3, b.y - 7, w + 6, 14); g.globalAlpha = 1;
        g.fillStyle = cText; g.textAlign = b.align; g.fillText(b.text, b.x, b.y);
      }
      g.font = '500 10px Barlow, sans-serif';
      // x labels
      g.fillStyle = cMuted; g.textAlign = 'center'; g.textBaseline = 'middle';
      const by = size.h - PAD_B / 2;
      let lastRight = -Infinity;
      // live scope following the run: the right end shows how long the run has been going (the latest sample's time)
      const xd = xLog ? 3 : tickDigits(xt.map(t => t + off));
      const nowLabel = live && n > 0 && Math.abs(vx[1] - fullX[1]) <= (vx[1] - vx[0]) * 1e-3 ? eng(fullX[1] + off, xUnit, Math.max(4, xd + 1)) : '';
      const nowLeft = nowLabel ? PAD_L + plotW - g.measureText(nowLabel).width : Infinity;
      // (a log axis has decades, always distinct; a linear one may need an offset, written at the left under the y labels)
      const xl: AxisLabels = xLog ? { labels: xt.map(t => eng(t + off, xUnit, 3)), base: null, baseValue: 0 } : tickLabels(xt.map(t => t + off), xUnit, { fits: room(100) });
      if (xl.base) { const bt = xl.base + ' +'; g.fillStyle = cText; g.textAlign = 'left'; g.fillText(bt, 4, by); lastRight = 4 + g.measureText(bt).width; g.textAlign = 'center'; g.fillStyle = cMuted; }
      // (the labels as drawn, for the checks: tools/qa/axis-digits-exe.mjs)
      c.dataset.yticks = JSON.stringify(yInfo.map(q => ({ base: q.base, labels: q.labels, ...(q.right ? { right: { base: q.right.base, labels: q.right.labels } } : {}) })));
      c.dataset.xticks = JSON.stringify({ base: xl.base, labels: xl.labels });
      for (const [xi, t] of xt.entries()) {
        const px = toPx(t);
        const label = xl.labels[xi];
        const w = g.measureText(label).width;
        const lx = Math.min(Math.max(px, PAD_L + w / 2), PAD_L + plotW - w / 2);
        if (lx - w / 2 < lastRight + 8 || lx + w / 2 > nowLeft - 8) continue;
        g.fillText(label, lx, by); lastRight = lx + w / 2;
      }
      if (nowLabel) { g.fillStyle = cText; g.textAlign = 'right'; g.fillText(nowLabel, PAD_L + plotW, by); g.textAlign = 'center'; g.fillStyle = cMuted; }
      if (props.marks?.length && panes.length) {
        const [m0, m1] = [geo[0].y0, geo[0].y1], top = paneTop(0);
        const accent = css(el, '--accent');
        g.font = '600 10px Barlow, sans-serif'; g.textBaseline = 'middle';
        const placed: { x0: number; x1: number; y0: number; y1: number }[] = [];
        for (const mk of props.marks) {
          if (!(mk.x >= vx[0] && mk.x <= vx[1]) || !isFinite(mk.y)) continue;
          const px = toPx(mk.x), py = Math.max(top + 14, Math.min(top + paneH - 4, top + paneH - ((mk.y - m0) / (m1 - m0)) * paneH));
          const harm = mk.kind === 'harm';
          g.fillStyle = harm ? cMuted : accent; g.strokeStyle = g.fillStyle;
          g.beginPath(); g.moveTo(px - 4, py - 9); g.lineTo(px + 4, py - 9); g.lineTo(px, py - 3); g.closePath(); g.fill();
          const w = g.measureText(mk.label).width;
          // labels sit above their marker, each on the first row up that no label placed before it covers
          const lx = Math.min(Math.max(px, PAD_L + w / 2 + 2), PAD_L + plotW - w / 2 - 2);
          const box0 = { x0: lx - w / 2 - 2, x1: lx + w / 2 + 2, y0: 0, y1: 0 };
          let ly = Math.max(top + 8, py - 16);
          for (let k = 0; k < 12; k++) {
            const y = Math.max(top + 8, py - 16 - k * 12);
            ly = y;
            if (!placed.some(r => box0.x0 < r.x1 && box0.x1 > r.x0 && y - 6 < r.y1 && y + 6 > r.y0)) break;
            if (y <= top + 8) break;
          }
          placed.push({ x0: box0.x0, x1: box0.x1, y0: ly - 6, y1: ly + 6 });
          g.fillStyle = cBg; g.globalAlpha = 0.75; g.fillRect(lx - w / 2 - 2, ly - 6, w + 4, 12); g.globalAlpha = 1;
          g.fillStyle = harm ? cMuted : cText; g.textAlign = 'center'; g.fillText(mk.label, lx, ly);
        }
        g.textAlign = 'left';
        // (test hook: where the labels stand, tools/qa/hunt2-regressions.mjs)
        g.canvas.dataset.marks = JSON.stringify(placed.map(r => [r.x0, r.y0, r.x1, r.y1]));
      }
    };

    // ----- what moves with the pointer
    const paintOverlay = (g: CanvasRenderingContext2D) => {
      const hot = listHover.value ?? near?.hot ?? null;
      geo.forEach((q, pi) => {
        const dots = near ? near.rows.filter(r => r.pi === pi && isFinite(r.v)) : [];
        const thick = hot ? q.onAxis.find(([s]) => s.name === hot) : undefined;
        if (!dots.length && !thick) return;
        g.save(); g.beginPath(); g.rect(PAD_L, q.top, plotW, paneH); g.clip();
        if (thick) paintOne(g, thick[0], thick[1], thick[2], true);
        for (const r of dots) {
          g.beginPath(); g.arc(hov![0], r.py, 3.5, 0, 6.2832);
          g.fillStyle = seriesColor(el, r.s, r.ci); g.fill();
          g.lineWidth = 1.5; g.setLineDash([]); g.strokeStyle = cBg; g.stroke();
        }
        g.restore();
      });
      g.lineWidth = 1; g.setLineDash([]);
      if (hov) {
        const px = Math.round(hov[0]) + 0.5;
        g.strokeStyle = cMuted; g.setLineDash([3, 3]);
        g.beginPath(); g.moveTo(px, PAD_T); g.lineTo(px, size.h - PAD_B); g.stroke(); g.setLineDash([]);
      }
      // cursors
      if (cur) {
        g.font = '500 10px Barlow, sans-serif'; g.textBaseline = 'middle';
        cur.forEach((cx, k) => {
          const px = Math.round(toPx(cx)) + 0.5;
          g.strokeStyle = cText; g.setLineDash(k ? [4, 3] : []); g.beginPath(); g.moveTo(px, PAD_T); g.lineTo(px, size.h - PAD_B); g.stroke(); g.setLineDash([]);
          g.fillStyle = cText; g.textAlign = 'left'; g.fillText(k ? 'B' : 'A', px + 4, PAD_T + 8);
        });
      }
      if (ph !== null && ph >= vx[0] && ph <= vx[1]) {
        const px = Math.round(toPx(ph)) + 0.5;
        g.strokeStyle = css(el, '--accent'); g.lineWidth = 1.5; g.beginPath(); g.moveTo(px, PAD_T); g.lineTo(px, size.h - PAD_B); g.stroke(); g.lineWidth = 1;
      }
      if (box) {
        g.strokeStyle = css(el, '--accent'); g.setLineDash([3, 3]);
        g.strokeRect(Math.min(box.x0, box.x1) + 0.5, Math.min(box.y0, box.y1) + 0.5, Math.abs(box.x1 - box.x0), Math.abs(box.y1 - box.y0));
        g.setLineDash([]);
      }
    };

    if (props.linked) {
      const key = [objId(x), objId(panes), objId(props.marks), size.w, size.h, dpr, vx[0], vx[1], geo.map(q => `${q.y0},${q.y1},${q.z0},${q.z1}`).join(';'), themeId.value, voltageColours.value, xLog ? 1 : 0, off, n, padR, fontTick, drawing].join('|');
      const bc = baseCv.current ?? (baseCv.current = c.ownerDocument.createElement('canvas'));
      if (key !== baseKey.current || bc.width !== cw || bc.height !== ch) {
        bc.width = cw; bc.height = ch;
        const bg = bc.getContext('2d')!;
        bg.setTransform(dpr, 0, 0, dpr, 0, 0);
        paintBase(bg);
        baseKey.current = key;
      }
      g.setTransform(1, 0, 0, 1, 0, 0); g.drawImage(bc, 0, 0); g.setTransform(dpr, 0, 0, dpr, 0, 0);
    } else paintBase(g);
    paintOverlay(g);
  });

  // ---------- interaction ----------
  /** put the playhead at x (clamped to the run); when zoomed in, centre the view on it keeping the zoom */
  function goTo(t: number) {
    if (!n || !isFinite(t)) return;
    const c = Math.max(fullX[0], Math.min(fullX[1], t));
    setPh(c);
    const zoomed = props.xRange ?? xr;
    if (zoomed) {
      const span = zoomed[1] - zoomed[0];
      let a = c - span / 2, b = c + span / 2;
      if (a < fullX[0]) { b += fullX[0] - a; a = fullX[0]; } if (b > fullX[1]) { a -= b - fullX[1]; b = fullX[1]; }
      setXr([a, b]);
    }
  }
  function zoomBy(f: number, px: number) {
    const c = fx(toX(px)), a = fx(vx[0]), b = fx(vx[1]);
    let na = c - (c - a) * f, nb = c + (b - c) * f;
    const fa = fx(fullX[0]), fb = fx(fullX[1]);
    if (nb - na >= fb - fa) { setXr(null); return; }
    if (na < fa) { nb += fa - na; na = fa; } if (nb > fb) { na -= nb - fb; nb = fb; }
    setXr([ifx(na), ifx(nb)]);
  }
  // Wheel steps that arrive within one frame are applied together: a fast wheel on a plot of 100 traces would redraw it per step.
  const zoomNow = useRef(zoomBy); zoomNow.current = zoomBy;
  const wheel = useRef<{ f: number; px: number; raf: number } | null>(null);
  const wheelZoom = (f: number, px: number) => {
    if (wheel.current) { wheel.current.f *= f; wheel.current.px = px; return; }
    const win = host.current?.ownerDocument.defaultView ?? window;
    const w = wheel.current = { f, px, raf: 0 };
    w.raf = win.requestAnimationFrame(() => { wheel.current = null; zoomNow.current(w.f, w.px); });
  };
  const local = (e: MouseEvent) => { const r = host.current!.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  const onDown = (e: MouseEvent) => {
    hover(null);
    const [mx, my] = local(e);
    if (mx < PAD_L || mx > PAD_L + plotW) return;
    const pane = paneAt(my);
    if (cur) {
      for (const k of [0, 1] as const) if (Math.abs(toPx(cur[k]) - mx) < 6) { drag.current = { kind: 'cur', which: k, sx: mx, sy: my, xr: vx, pane }; return; }
    }
    if (ph !== null && Math.abs(toPx(ph) - mx) < 6) { drag.current = { kind: 'ph', sx: mx, sy: my, xr: vx, pane }; e.preventDefault(); return; }
    const pan = e.button === 1 || e.button === 2 || e.ctrlKey || e.shiftKey;
    drag.current = { kind: pan ? 'pan' : 'box', sx: mx, sy: my, xr: vx, pane };
    e.preventDefault();
  };
  const onMove = (e: MouseEvent) => {
    const d = drag.current; if (!d) return;
    const [mx, my] = local(e);
    if (d.kind === 'ph') setPh(Math.max(vx[0], Math.min(vx[1], toX(mx))));
    else if (d.kind === 'cur' && cur) { const nc: [number, number] = [...cur]; nc[d.which!] = Math.max(vx[0], Math.min(vx[1], toX(mx))); setCur(nc); }
    else if (d.kind === 'pan') {
      const span = fx(d.xr[1]) - fx(d.xr[0]), dx = ((mx - d.sx) / plotW) * span;
      setXr([ifx(fx(d.xr[0]) - dx), ifx(fx(d.xr[1]) - dx)]);
    } else setBox({ x0: d.sx, y0: d.sy, x1: mx, y1: my, pane: d.pane });
  };
  const onUp = () => {
    const d = drag.current; drag.current = null;
    if (d?.kind === 'box' && box) {
      const w = Math.abs(box.x1 - box.x0), h = Math.abs(box.y1 - box.y0);
      if (w > 6) {
        setXr([toX(Math.min(box.x0, box.x1)), toX(Math.max(box.x0, box.x1))]);
        if (h > 12) {
          const top = paneTop(box.pane), [y0, y1] = yRangeFor(box.pane);
          const toV = (py: number) => y0 + ((top + paneH - py) / paneH) * (y1 - y0);
          const ny = [...yr]; ny[box.pane] = [toV(Math.max(box.y0, box.y1)), toV(Math.min(box.y0, box.y1))]; setYr(ny);
          if (panes[box.pane]?.series2?.length) {
            const [z0, z1] = y2RangeFor(box.pane), toV2 = (py: number) => z0 + ((top + paneH - py) / paneH) * (z1 - z0);
            const n2 = [...yr2]; n2[box.pane] = [toV2(Math.max(box.y0, box.y1)), toV2(Math.min(box.y0, box.y1))]; setYr2(n2);
          }
        }
      }
    }
    setBox(null);
  };
  useEffect(() => {
    const win = host.current?.ownerDocument.defaultView ?? window; // a pop-out window when the scope is detached
    win.addEventListener('mousemove', onMove); win.addEventListener('mouseup', onUp);
    return () => { win.removeEventListener('mousemove', onMove); win.removeEventListener('mouseup', onUp); };
  });

  const allSeries = panes.flatMap((p, pi) => [...p.series, ...(p.series2 ?? [])].map((s, si) => ({ s, ci: si + pi * 3, pi, sec: si >= p.series.length })));
  // The traces the hover readout lists with their value under the pointer: all of them when there are few, else the
  // NEAR_ROWS nearest the pointer (in pixels, within the pane it is over). One binary search per trace and pointer move.
  listHover.value; // (the draw reads it: a hovered list row redraws the plot)
  type Near = { rows: { s: Series; ci: number; pi: number; v: number; py: number; d: number }[]; of: number; hot: string | null };
  const nearestAt = (at: [number, number]): Near | null => {
    if (!(n > 0 && allSeries.length > 0)) return null;
    const tx = toX(at[0]), few = allSeries.length <= TIP_ROWS, pIn = paneAt(at[1]);
    const cand = few ? allSeries : allSeries.filter(e => e.pi === pIn);
    let rows = cand.map(e => {
      const v = interpAt(x, e.s.values, tx);
      const [a0, a1] = e.sec ? y2RangeFor(e.pi) : yRangeFor(e.pi);
      const py = paneTop(e.pi) + paneH - ((v - a0) / (a1 - a0)) * paneH;
      return { s: e.s, ci: e.ci, pi: e.pi, v, py, d: isFinite(v) ? Math.abs(py - at[1]) : Infinity };
    });
    // (the nearest trace of a linked plot is the one a click, Delete or the right-click menu means; few traces in a plain
    // plot are not singled out)
    let hot: string | null = null;
    if (!few || props.linked) { let m: typeof rows[number] | undefined; for (const r of rows) if (!m || r.d < m.d) m = r; if (m && m.d < NEAR_PX) hot = m.s.name; }
    if (!few) rows = rows.sort((a, b) => a.d - b.d).slice(0, NEAR_ROWS);
    return { rows, of: cand.length, hot };
  };
  const near: Near | null = hov ? nearestAt(hov) : null;
  useEffect(() => { if (props.linked) plotHot.value = near?.hot ?? null; }, [near?.hot]);
  useEffect(() => () => { if (props.linked) plotHot.value = null; }, []);
  const shown = (s: Series) => (props.nameOf ? props.nameOf(s.name) : s.name);
  // a kept reference trace's row also says how far the live trace is from it ("Δ +12.3 mV"): live minus reference
  const refDelta = (s: Series, v: number, at: number) => {
    if (!s.ref || !isFinite(v)) return '';
    const target = s.refOf ?? s.name.replace(REF_PREFIX, ''), base = allSeries.find(o => !o.s.ref && target === o.s.name);
    const b = base ? interpAt(x, base.s.values, at) : NaN;
    return isFinite(b) ? `  Δ ${b - v >= 0 ? '+' : '−'}${readVal(Math.abs(b - v), s.unit, 3)}` : '';
  };
  const showRead = readout && cur;
  return (
    <div class={'wave' + (showRead ? ' with-read' : '')}>
      <div class="wave-main">
      {props.legend && (allSeries.length > 0 || props.legendItems) && (
        <div class="wave-legend">
          {props.legendItems ?? allSeries.map(({ s, ci }) => <span key={s.name + ci} class="lg" onMouseEnter={() => props.onSeriesHover?.(s.name)} onMouseLeave={() => props.onSeriesHover?.(null)}><i style={{ background: cssColour(s, ci) }} />{shown(s)}</span>)}
          {props.legendExtra}
        </div>
      )}
      <div class="wave-plot" ref={host}
        onMouseDown={onDown} onContextMenu={e => { e.preventDefault(); props.onContextMenu?.(e as unknown as MouseEvent, props.linked ? nearestAt(local(e as unknown as MouseEvent) as [number, number])?.hot ?? null : undefined); }}
        onWheel={e => { e.preventDefault(); const [mx] = local(e); wheelZoom(e.deltaY > 0 ? 1.25 : 0.8, mx); }}
        onDblClick={() => { setXr(null); setYr([]); setYr2([]); }}
        onMouseMove={e => { if (drag.current) return; const [mx, my] = local(e); hover(n && mx >= PAD_L && mx <= PAD_L + plotW && my >= PAD_T && my <= size.h - PAD_B ? [mx, my] : null); }}
        onMouseLeave={() => hover(null)}
        onDragOver={props.dropType ? (e => { if (!e.dataTransfer?.types.includes(props.dropType!)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'move'; setDropPane(paneAt(local(e as unknown as MouseEvent)[1])); }) : undefined}
        onDragLeave={props.dropType ? (e => { if (!(e.currentTarget as Node).contains(e.relatedTarget as Node | null)) setDropPane(null); }) : undefined}
        onDrop={props.dropType ? (e => { const d = e.dataTransfer?.getData(props.dropType!); if (!d) return; e.preventDefault(); const k = paneAt(local(e as unknown as MouseEvent)[1]); setDropPane(null); props.onDrop?.(k, d); }) : undefined}>
        <canvas ref={cv} style={{ width: `${size.w}px`, height: `${size.h}px` }} aria-label={tr("Waveform plot")} role="img" />
        {hov && near && (() => {
          const tx = toX(hov[0]);
          const flip = hov[0] > size.w - 230;
          const hasMore = near.of > near.rows.length;
          const fit = fitTip(near.rows.length, hasMore, size.h, hov[1]);
          // a pane too short for every row keeps the nearest traces, in their own order
          const keep = fit.rows < near.rows.length ? new Set([...near.rows].sort((a, b) => a.d - b.d).slice(0, fit.rows)) : null;
          const rows = keep ? near.rows.filter(r => keep.has(r)) : near.rows;
          const hidden = near.of - rows.length;
          return (
            <div class={'wave-tip' + (flip ? ' flip' : '') + (fit.compact ? ' compact' : '')} style={{ left: `${flip ? hov[0] - 12 : hov[0] + 12}px`, top: `${fit.top}px` }} aria-hidden="true">
              <div class="wt-x">{eng(tx + off, xUnit, hd)}</div>
              {rows.map(({ s, ci, v }) => (
                <div key={s.name + ci} class={'wt-row' + (near!.hot === s.name ? ' hot' : '')}><i style={{ background: seriesColor(host.current ?? document.body, s, ci) }} /><span>{shown(s)}</span><b>{isFinite(v) ? readVal(v, s.unit, 4) : '–'}{refDelta(s, v, tx)}</b></div>
              ))}
              {fit.note === 'full' && <div class="wt-more">{tr("The")} {near.rows.length} {tr("nearest of")} {near.of} {tr("in this pane. The signal list has the rest.")}</div>}
              {fit.note === 'short' && <div class="wt-more short">{hidden} {tr("more in the signal list")}</div>}
            </div>
          );
        })()}
        {ph !== null && ph >= vx[0] && ph <= vx[1] && n > 0 && allSeries.length > 0 && (() => {
          const px = toPx(ph), flip = px > size.w - 230;
          const shownN = Math.min(allSeries.length, TIP_ROWS);
          const fit = fitTip(shownN, allSeries.length > TIP_ROWS, size.h - PAD_T, null);
          return (
            <div class={'wave-tip pinned' + (flip ? ' flip' : '') + (fit.compact ? ' compact' : '')} style={{ left: `${flip ? px - 8 : px + 8}px`, top: `${PAD_T + 4}px` }} aria-label={tr("Values at the playhead")}>
              <div class="wt-x">{eng(ph + off, xUnit, rd)}</div>
              {allSeries.slice(0, fit.rows).map(({ s, ci }) => {
                const v = interpAt(x, s.values, ph);
                return <div key={s.name + ci} class="wt-row"><i style={{ background: seriesColor(host.current ?? document.body, s, ci) }} /><span>{shown(s)}</span><b>{isFinite(v) ? readVal(v, s.unit, 4) : '–'}{refDelta(s, v, ph)}</b></div>;
              })}
              {fit.note === 'full' && <div class="wt-more">{allSeries.length - TIP_ROWS} {tr("more: the signal list and the cursor table have them.")}</div>}
              {fit.note === 'short' && <div class="wt-more short">{allSeries.length - fit.rows} {tr("more in the signal list")}</div>}
            </div>
          );
        })()}
        {props.onPaneClose && panes.map((_, i) => { const t = props.paneClose?.(i); return t ? <button key={'px' + i} class="wave-pane-x" title={t} aria-label={t} style={{ left: `${PAD_L + plotW - 24}px`, top: `${paneTop(i) + 2}px` }} onMouseDown={e => e.stopPropagation()} onClick={e => { e.stopPropagation(); props.onPaneClose!(i); }}><Icon name="close" size={12} /></button> : null; })}
        {dropPane !== null && <div class="wave-drop" aria-hidden="true" style={{ left: `${PAD_L}px`, top: `${paneTop(dropPane)}px`, width: `${plotW}px`, height: `${paneH}px` }} />}
        {n === 0 && <div class="wave-empty">{tr("No data yet. Run an analysis to see waveforms.")}</div>}
      </div>
      {props.scrub && !xLog && n > 1 && (
        <div class="wave-scrub">
          <label for="ws-time">{tr("Go to")}</label>
          <input id="ws-time" class="ws-t" spellcheck={false} placeholder={tr("time, e.g. 65.5m")}
            value={phText ?? (ph !== null ? eng(ph + off, xUnit, rd).replace(/\u2060/g, '') : '')}
            title={tr("Type a time and press Enter: the playhead goes there and the view centres on it")}
            onInput={e => setPhText((e.target as HTMLInputElement).value)}
            onKeyDown={e => {
              if (e.key === 'Enter') { const v = parseEng((e.target as HTMLInputElement).value.replace(/[\u2060\u2009\s]/g, '')); if (isFinite(v)) goTo(v - off); setPhText(null); }
              else if (e.key === 'Escape') setPhText(null);
            }}
            onBlur={() => setPhText(null)} />
          <ScrubTrack lo={fullX[0]} hi={fullX[1]} value={ph} span={vx[1] - vx[0]} win={props.xRange ?? xr} label={uiText("Scrub through the run")} onChange={goTo} />
          <span class="ws-end">{eng(fullX[1] + off, xUnit, 4)}</span>
          {ph !== null && <button class="ws-x" title={tr("Remove the playhead")} aria-label={tr("Remove the playhead")} onClick={() => setPh(null)}>×</button>}
        </div>
      )}
      </div>
      {showRead && cur && (
        <div class="wave-read" aria-label={tr("Cursor readout")}>
          <Resizer v="--wave-read-w" edge="left" min={180} max={() => window.innerWidth * 0.5} label={tr("the cursor readout")} />
          <table>
            <thead><tr><th>{tr("Cursor")}</th><th>A</th><th>B</th><th>Δ</th></tr></thead>
            <tbody>
              <tr><td>{xUnit === 's' ? uiText("Time") : xUnit === 'Hz' ? uiText("Freq") : 'X'}</td><td>{eng(cur[0] + off, xUnit, rd)}</td><td>{eng(cur[1] + off, xUnit, rd)}</td><td>{eng(cur[1] - cur[0], xUnit, 4)}</td></tr>
              {xUnit === 's' && <tr><td>1/Δ</td><td /><td /><td>{eng(1 / Math.abs(cur[1] - cur[0] || 1e-30), 'Hz')}</td></tr>}
              {allSeries.map(({ s, ci }) => {
                const a = interpAt(x, s.values, cur[0]), b = interpAt(x, s.values, cur[1]);
                return <tr key={s.name + ci}><td><i class="sw" style={{ background: cssColour(s, ci) }} />{shown(s)}</td><td>{readVal(a, s.unit, 3)}</td><td>{readVal(b, s.unit, 3)}</td><td>{readVal(b - a, s.unit, 3)}</td></tr>;
              })}
            </tbody>
          </table>
          <div class="wave-hint">{uiText("Drag A / B to move · drag to box-zoom · Ctrl drag or right drag to pan · wheel zooms · double-click resets")}</div>
        </div>
      )}
    </div>
  );
}
