import { uiText } from '@/locales/language';
// Live slider for a numeric part parameter: spans Min ... Max, linear or logarithmic (Log needs both ends on the same
// side of zero), remembered per part parameter in the document (part.sliders, ignored by the engines) until the part is
// deleted: kept when the slider moves, on reselect, through Undo and Redo, in the file and in a copy. Dragging edits
// the running simulation through the live parameter path, at most once per animation frame, and is one undo step. While
// a drag lasts the engine reaches each value linearly over the run time since the previous one (sim.applyDragged), as
// a turned pot would, instead of jumping once per frame.
import { applyOps, doc } from '@/state/circuit';
import { applyDragged } from '@/state/sim';
import type { Part } from '@/shell/adapters';
import { EngInput } from '@/shell/EngInput';
import { parseEng } from '@/shell/format';
import { CATALOG } from '@/editor';
import { periodRange, sourceRange } from './paramHints';
import { saveRange, type SliderRange } from './sliderRange';
export type { SliderRange };

/** units whose values are naturally signed: the default range is centred on zero */
const SIGNED = new Set(['V', 'A', 'V/V', 'A/A', 'S']);
const nice = (x: number) => { const d = Math.pow(10, Math.floor(Math.log10(x))); return [1, 2, 5, 10].map(m => m * d).find(m => m >= x * 0.9999)!; };
const r4 = (x: number) => Number(x.toPrecision(4));

/** Range when the user has not set one: the parameter's own range, else one around its default value (stable while
 *  the value moves), else, when the value lies outside that, one around the value. */
export function defaultRange(v: number, unit: string, dmin?: number, dmax?: number, def?: number): SliderRange {
  const r = around(def !== undefined && isFinite(def) ? def : v, unit, dmin, dmax);
  const lo = Math.min(r.min, r.max), hi = Math.max(r.min, r.max);
  return !isFinite(v) || (v >= lo && v <= hi) ? r : around(v, unit);
}
function around(v: number, unit: string, dmin?: number, dmax?: number): SliderRange {
  if (dmin !== undefined && dmax !== undefined && isFinite(dmin) && isFinite(dmax)) return { min: dmin, max: dmax, log: dmin > 0 && dmax / dmin >= 100 };
  if (unit === '%') return { min: 0, max: 1, log: false };
  if (unit === '°') return { min: -180, max: 180, log: false };
  if (!isFinite(v)) return { min: 0, max: 1, log: false };
  // a signed value at zero (a pulse's low level) gets a range of practical size, not ±1 p
  if (SIGNED.has(unit) || v < 0) { const m = v === 0 ? (unit === 'V' ? 10 : 1) : nice(2 * Math.abs(v)); return { min: -m, max: m, log: false }; }
  if (v > 0) return { min: r4(v / 10), max: r4(v * 10), log: true };
  return { min: 0, max: 1, log: false };
}

/** Log works between two values on the same side of zero (both positive, or both negative). */
export const logOk = (r: SliderRange) => r.min !== 0 && r.max !== 0 && r.min !== r.max && Math.sign(r.min) === Math.sign(r.max) && isFinite(r.min) && isFinite(r.max);

/** value -> slider position 0 ... 1 */
export function slPos(r: SliderRange, v: number): number {
  let x: number;
  if (r.log && logOk(r)) {
    const s = Math.sign(r.min), a = Math.log10(Math.abs(r.min)), b = Math.log10(Math.abs(r.max));
    x = (Math.log10(Math.max(1e-300, s * v)) - a) / (b - a);
  } else x = (v - r.min) / (r.max - r.min);
  return isFinite(x) ? Math.max(0, Math.min(1, x)) : 0;
}
/** slider position 0 ... 1 -> value (4 significant digits; the middle of a range across zero is exactly 0) */
export function slVal(r: SliderRange, x: number): number {
  if (r.log && logOk(r)) {
    const s = Math.sign(r.min), a = Math.log10(Math.abs(r.min)), b = Math.log10(Math.abs(r.max));
    return r4(s * Math.pow(10, a + x * (b - a)));
  }
  const v = r.min + x * (r.max - r.min);
  return Math.abs(v) < Math.abs(r.max - r.min) * 5e-4 ? 0 : r4(v);
}

/* ------------------------------------------------------------ live edits: one per frame, one undo step per drag */
let drag: string | null = null;
/** range of the parameter being dragged, held until release (a default range must not move under the pointer) */
let dragRange: { key: string; r: SliderRange } | null = null;
let dragSeq = 0;
let pending: { id: string; k: string; v: number; also?: Record<string, unknown> } | null = null;
let raf = 0;
function flush() {
  if (raf) { cancelAnimationFrame(raf); raf = 0; }
  const p = pending;
  pending = null;
  if (!p) return;
  // a drag merges into one undo step however long it lasts; keyboard steps merge like typed edits (1.5 s)
  // the other keys only when they change (the generator's Levels is Custom after the first value): an unchanged
  // non-number in the step made every value of the drag a whole-document engine edit instead of a live parameter
  const cur = doc.peek().parts.find(x => x.id === p.id)?.p as Record<string, unknown> | undefined;
  const also = Object.entries(p.also ?? {}).filter(([key, value]) => cur?.[key] !== value);
  const ops = [{ op: 'set' as const, id: p.id, key: p.k, value: p.v }, ...also.map(([key, value]) => ({ op: 'set' as const, id: p.id, key, value }))];
  if (drag) { const d = drag; applyDragged(() => applyOps(ops, 'user', { merge: d, mergeAny: true })); }
  else applyOps(ops, 'user', { merge: `user|${p.id}.${p.k}` });
}
function push(id: string, k: string, v: number, also?: Record<string, unknown>) {
  pending = { id, k, v, also };
  if (!raf) raf = requestAnimationFrame(() => { raf = 0; flush(); });
}
function endDrag() { flush(); drag = null; dragRange = null; }

/** Live edits from elsewhere (scrubbing a field's label): the same one-per-frame path, one undo step per drag. */
export function liveStart(key: string) { endDrag(); drag = `scrub:${key}:${++dragSeq}`; }
export function livePush(id: string, k: string, v: number) { push(id, k, v); }
export function liveEnd() { endDrag(); }

interface Props {
  part: Part; k: string; label: string;
  /** present value in SI units */
  v: number;
  unit?: string;
  /** shown = value × scale (duty in %) */
  scale?: number;
  /** the parameter's own range and default (inspector definitions) */
  dmin?: number; dmax?: number; def?: number;
  /** other keys set in the same step as the value (the function generator's offset also switches Levels to Custom) */
  also?: Record<string, unknown>;
}

export function ParamSlider({ part, k, label, v, unit = '', scale = 1, dmin, dmax, def, also }: Props) {
  const stored = (part.sliders as Record<string, SliderRange> | undefined)?.[k];
  const dk = `${part.id}.${k}`;
  // a source's start delay follows its period (paramHints.periodRange) unless the field has its own range
  const pr = dmin === undefined && dmax === undefined ? periodRange(part.type, k, part.p, v) : undefined;
  // the waveform fields of the sources (frequency, duty, edges, phase, offset) have their own ranges (paramHints.sourceRange)
  const sr = pr || (dmin !== undefined || dmax !== undefined) ? undefined : sourceRange(part.type, k, { ...(CATALOG[part.type]?.params ?? {}), ...(part.p ?? {}) }, v);
  const r = stored ?? (dragRange?.key === dk ? dragRange.r : sr ?? defaultRange(v, unit, pr?.min ?? dmin, pr?.max ?? dmax, def));
  const canLog = logOk(r);
  const log = r.log && canLog;
  const set = (nr: Partial<SliderRange>) => saveRange(part.id, k, { ...r, ...nr }, unit, scale);
  const lim = (which: 'min' | 'max') => (
    <EngInput class="input ps-lim" label={`${label} slider ${which === 'min' ? 'minimum' : 'maximum'}`} unit={unit} value={String(r[which] * scale)}
      validate={x => (which === 'min' ? (x < r.max * scale ? null : 'must be below the slider maximum') : x > r.min * scale ? null : 'must be above the slider minimum')}
      onChange={s => { const x = parseEng(s) / scale; if (isFinite(x)) set({ [which]: x }); }} />
  );
  return (
    <div class="ps">
      <input type="range" class="ps-range" min={0} max={1} step={0.001} aria-label={uiText("{1} slider", label)} value={slPos({ ...r, log }, v)}
        onPointerDown={() => {
          endDrag();
          drag = `slider:${dk}:${++dragSeq}`;
          dragRange = { key: dk, r };
          window.addEventListener('pointerup', endDrag, { once: true });
        }}
        onInput={e => push(part.id, k, slVal({ ...r, log }, Number((e.currentTarget as HTMLInputElement).value)), also)}
        onChange={() => { if (!drag) flush(); }}
        onKeyDown={e => e.stopPropagation()} />
      <div class="ps-lims">
        {lim('min')}
        <label class={'ps-log' + (canLog ? '' : ' off')} aria-disabled={canLog ? undefined : 'true'} title={canLog ? uiText("Logarithmic: equal steps per decade") : uiText("Log needs Min and Max on the same side of zero (both positive or both negative)")}>
          <input type="checkbox" aria-label={uiText("{1} slider logarithmic", label)} checked={log} disabled={!canLog} onChange={e => set({ log: (e.currentTarget as HTMLInputElement).checked })} />{uiText("Log")}</label>
        {lim('max')}
      </div>
    </div>
  );
}
