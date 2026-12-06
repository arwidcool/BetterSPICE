import { tr } from '@/locales/language';
// Scrub track for the playhead (scope Go to bar, Analysis plots). The track is the whole run; dragging moves the
// playhead by the visible span per track width, so zoomed in it moves at the plot's own scale (finer), zoomed out
// across the whole run. A click on the track jumps there; the shaded band is the window the plots show.
import { useRef } from 'preact/hooks';

export function ScrubTrack({ lo, hi, value, span, win, label, onChange }: {
  lo: number; hi: number; value: number | null;
  /** visible x span (the zoom): drag sensitivity and keyboard step */
  span: number;
  /** the window the plots show (null: the whole run), drawn as the band */
  win: [number, number] | null;
  label: string;
  onChange: (x: number) => void;
}) {
  const el = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; v: number; k: number } | null>(null);
  const full = hi - lo || 1;
  const vis = Math.min(full, Math.max(full * 1e-9, span || full));
  const clamp = (x: number) => Math.max(lo, Math.min(hi, x));
  const at = (cx: number) => { const r = el.current!.getBoundingClientRect(); return lo + ((cx - r.left) / (r.width || 1)) * full; };
  const v = value ?? lo;
  const pct = (x: number) => `${((clamp(x) - lo) / full) * 100}%`;
  const w0 = win ? clamp(win[0]) : lo, w1 = win ? clamp(win[1]) : hi;
  return (
    <div ref={el} class="ws-track" role="slider" tabIndex={0} aria-label={label} aria-valuemin={lo} aria-valuemax={hi} aria-valuenow={v}
      title={tr("Drag to scrub: zoomed in it moves at the plot's scale. Click to jump. Arrow keys step (Shift: bigger steps).")}
      onPointerDown={e => {
        const target = e.currentTarget as HTMLDivElement;
        try { target.setPointerCapture(e.pointerId); } catch { /* not an active pointer (synthetic events) */ }
        const thumb = (e.target as HTMLElement).classList.contains('ws-thumb'), band = (e.target as HTMLElement).classList.contains('ws-win');
        // a click on the track jumps there (with no playhead yet too); the thumb is grabbed where it is; the band (the
        // window on screen) is grabbed at its centre and follows the pointer at the track's scale
        const start = thumb ? v : band ? (w0 + w1) / 2 : clamp(at(e.clientX));
        if (!thumb) onChange(start);
        drag.current = { x: e.clientX, v: start, k: band ? full : vis };
        e.preventDefault();
      }}
      onPointerMove={e => {
        const d = drag.current; if (!d) return;
        const r = el.current!.getBoundingClientRect();
        onChange(clamp(d.v + ((e.clientX - d.x) / (r.width || 1)) * d.k));
      }}
      onPointerUp={() => { drag.current = null; }}
      onPointerCancel={() => { drag.current = null; }}
      onKeyDown={e => {
        const step = vis / (e.shiftKey ? 20 : 200);
        const k = e.key === 'ArrowRight' || e.key === 'ArrowUp' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -1 : 0;
        if (k) { onChange(clamp(v + k * step)); e.preventDefault(); }
        else if (e.key === 'Home') { onChange(lo); e.preventDefault(); }
        else if (e.key === 'End') { onChange(hi); e.preventDefault(); }
      }}>
      <div class="ws-rail" />
      {w1 - w0 < full && <div class="ws-win" title={tr("The window on screen: drag it to move the view")} style={{ left: `min(${pct(w0)}, calc(100% - 24px))`, width: `${((w1 - w0) / full) * 100}%` }} />}
      <div class="ws-thumb" style={{ left: pct(v) }} />
    </div>
  );
}
