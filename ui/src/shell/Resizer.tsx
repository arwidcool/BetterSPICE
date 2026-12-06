import { uiText } from '@/locales/language';
// Drag handles between panes. Each handle drives one CSS variable on <html> (--lib-w, --side-w, --dock-h, ...);
// sizes persist per viewer, double-click resets, arrow keys nudge (keyboard accessible separator).
import { useRef } from 'preact/hooks';

const KEY = 'bs.layout';
type Sizes = Record<string, number>;

function load(): Sizes { try { return JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch { return {}; } }
function save(s: Sizes) { try { localStorage.setItem(KEY, JSON.stringify(s)); } catch { /* storage unavailable: session only */ } }
const sizes: Sizes = load();
const root = () => document.documentElement;

/** The size a pane may take in the current window. A size saved on a bigger monitor must not squeeze the canvas to
 *  nothing or push the side panel and status bar off screen; the saved size comes back when the window grows. */
function fitted(v: string, px: number): number {
  const W = window.innerWidth, H = window.innerHeight;
  if (v === '--lib-w' || v === '--side-w') {
    const other = v === '--lib-w' ? '--side-w' : '--lib-w';
    const mine = Math.min(px, W * 0.45), theirs = Math.min(sizes[other] ?? (other === '--lib-w' ? 312 : 340), W * 0.45);
    const room = W - 320; // the canvas keeps at least 320 px
    return mine + theirs > room ? Math.max(v === '--lib-w' ? 200 : 260, Math.round((mine * room) / (mine + theirs))) : mine;
  }
  if (v === '--wave-read-w') return Math.min(px, W * 0.5);
  if (v === '--dock-h' || v === '--split-h' || v === '--meas-h') return Math.max(90, Math.min(px, H - 260));
  return px;
}
function applySizes() {
  if (document.body?.classList.contains('resizing-x') || document.body?.classList.contains('resizing-y')) return; // a drag sets its own
  for (const [k, v] of Object.entries(sizes)) if (isFinite(v)) root().style.setProperty(k, Math.round(fitted(k, v)) + 'px');
}
if (typeof document !== 'undefined') { applySizes(); window.addEventListener('resize', applySizes); }

export function setPaneSize(v: string, px: number | null) {
  if (px === null) { delete sizes[v]; root().style.removeProperty(v); }
  else { sizes[v] = Math.round(px); root().style.setProperty(v, Math.round(fitted(v, px)) + 'px'); }
  save(sizes);
  window.dispatchEvent(new Event('resize')); // canvases and the toolbar re-measure
}
/** Forget every custom pane size (View > Reset layout). */
export function resetLayout() { for (const k of Object.keys(sizes)) setPaneSize(k, null); }

interface Props {
  /** CSS variable this handle sets */
  v: string;
  /** which edge of its (position: relative) parent the handle sits on */
  edge: 'left' | 'right' | 'top' | 'bottom';
  min: number;
  /** maximum in px, or a function of the window size */
  max: number | (() => number);
  label: string;
}

export function Resizer({ v, edge, min, max, label }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const horiz = edge === 'left' || edge === 'right';
  const sign = edge === 'right' || edge === 'bottom' ? 1 : -1;
  const clamp = (x: number) => Math.max(min, Math.min(typeof max === 'function' ? max() : max, x));
  const current = () => { const p = ref.current!.parentElement!.getBoundingClientRect(); return horiz ? p.width : p.height; };

  const down = (e: PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = ref.current!;
    el.setPointerCapture(e.pointerId);
    el.classList.add('on');
    document.body.classList.add(horiz ? 'resizing-x' : 'resizing-y');
    const start = horiz ? e.clientX : e.clientY, s0 = current();
    let raf = 0, last = s0;
    const move = (ev: PointerEvent) => {
      last = clamp(s0 + sign * ((horiz ? ev.clientX : ev.clientY) - start));
      if (!raf) raf = requestAnimationFrame(() => { raf = 0; root().style.setProperty(v, Math.round(last) + 'px'); window.dispatchEvent(new Event('resize')); });
    };
    const up = () => {
      el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); el.removeEventListener('pointercancel', up);
      el.classList.remove('on'); document.body.classList.remove('resizing-x', 'resizing-y');
      if (raf) cancelAnimationFrame(raf);
      // a click without a drag keeps the remembered size: storing the rendered one replaced a size saved on a bigger
      // window with the squeezed one shown on this window
      if (last !== s0) setPaneSize(v, last);
    };
    el.addEventListener('pointermove', move); el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up);
  };
  const key = (e: KeyboardEvent) => {
    const k = e.key, step = e.shiftKey ? 64 : 16;
    const d = horiz ? (k === 'ArrowRight' ? 1 : k === 'ArrowLeft' ? -1 : 0) : (k === 'ArrowDown' ? 1 : k === 'ArrowUp' ? -1 : 0);
    if (!d) return;
    e.preventDefault(); e.stopPropagation();
    setPaneSize(v, clamp(current() + sign * d * step));
  };
  return (
    <div ref={ref} class={`rsz rsz-${edge}`} role="separator" aria-orientation={horiz ? 'vertical' : 'horizontal'} aria-label={uiText("Resize {1}", label)}
      title={uiText("Drag to resize {1} · double-click to reset", label)} tabIndex={0}
      onPointerDown={down as any} onDblClick={() => setPaneSize(v, null)} onKeyDown={key as any} />
  );
}
