import { uiText } from '@/locales/language';
// Text input for engineering values: shows "200 ms" when idle, accepts "200m", "0.2", "1u", "4k7", "1meg" while editing.
// Keys: Enter applies, Esc cancels (the old value stays), Tab applies and moves on; Up / Down step the value (Shift
// finer, Ctrl a decade; PageUp / PageDown the next preset or a decade), as does Alt + wheel over the field. A step is
// one in the second significant digit of the decade the value moves into (4.7k -> 4.8k, 1.0 -> 0.99; Shift: the
// third), or the field's own linear `step`.
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { bareUnit, eng, engNum, parseEng, TS } from './format';
import { parseValue } from '@/editor/inline';
import { showToast } from '@/state/ui';

interface Props {
  value: string; unit?: string; onChange: (v: string) => void; class?: string; label: string; id?: string; width?: number;
  /** linear step for Up / Down (bit counts, a wiper position); without it the step follows the value's decade */
  step?: number;
  /** standard values (E-series, supply voltages): PageUp / PageDown move to the next one */
  presets?: number[];
  /** a reason the value cannot be used (it is then not applied), or null */
  validate?: (v: number) => string | null;
  /** told while typing (and on a refused commit) why the text cannot be used; null once it can */
  onInvalid?: (reason: string | null) => void;
  /** told when the field starts or stops being edited (the unit suffix shows while editing) */
  onEditing?: (editing: boolean) => void;
  /** the field can be unset (value ""): shown as this placeholder ("∞", "auto", "from the operating point"); an empty
   *  entry, ∞ / inf or "auto" calls onUnset */
  unset?: string;
  onUnset?: () => void;
  /** Up / Down (and Alt + wheel): the next value for the keys held, in place of the default step (the Inspector's nudge) */
  nudge?: (v: number, dir: 1 | -1, keys: { shift: boolean; ctrl: boolean }) => number;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const TSRE = new RegExp(escapeRe(TS), 'g');
/** units that never take an SI prefix (eng() writes them plain) */
const PLAIN_UNITS = new Set(['dB', 'dBV', 'dBA', 'dBm', '°', 'deg', '%', '°C', '°C/W']);
/** Esc is down right now (seen before any other key handler): a field unmounted by that key (its dialog closing) was
 *  cancelled, not left, so its text must not be committed. */
let escDown = false;
if (typeof window !== 'undefined') window.addEventListener('keydown', e => { if (e.key === 'Escape') { escDown = true; setTimeout(() => { escDown = false; }); } }, true);

const tidy = (x: number) => Number(x.toPrecision(10));

/** The text a field shows while editing: "4.7k", "1.5m", "100n" (no unit, no spaces), exact to the stored value. */
export function editText(value: string, unit = ''): string {
  const n = parseEng(value);
  if (!isFinite(n)) return value;
  // (a fraction without a unit is typed 0.75, not 750m)
  if (PLAIN_UNITS.has(unit) || bareUnit(unit) || (!unit && Math.abs(n) >= 1e-3 && Math.abs(n) < 1e3)) return String(tidy(n));
  for (const d of [4, 6, 9]) {
    const t = eng(n, '', d).replace(TSRE, '').replace(/\s+/g, '');
    // a field in metres keeps the whole unit after a prefix: "100mm", since "100m" typed there means 100 metres
    if (parseEng(t) === n || Math.abs(parseEng(t) - n) <= Math.abs(n) * 1e-12) return unit === 'm' && /\D$/.test(t) ? t + 'm' : t;
  }
  return value;
}

/** One step up (dir 1) or down (-1) from v: `step` when given, else 10 % of the decade moved into (fine: 1 %). */
export function stepValue(v: number, dir: 1 | -1, opts: { step?: number; fine?: boolean; decade?: boolean } = {}): number {
  if (!isFinite(v)) return v;
  if (opts.decade) return v === 0 ? dir * (opts.step ?? 1) : tidy(dir > 0 ? v * 10 : v / 10);
  if (opts.step) { const s = opts.step / (opts.fine ? 10 : 1); return tidy(Math.round((v + dir * s) / s) * s); }
  if (v === 0) return dir * (opts.fine ? 0.01 : 0.1);
  // the decade of the value we move towards: going down from 1.0 steps by 0.01 (to 0.99), going up by 0.1 (to 1.1)
  const a = Math.abs(v), towardZero = Math.sign(v) !== dir;
  const s = Math.pow(10, Math.floor(Math.log10(towardZero ? a * (1 - 1e-9) : a)) - (opts.fine ? 2 : 1));
  return tidy(Math.round((v + dir * s) / s) * s);
}

/** Next standard value above (dir 1) or below (-1) v, or null past the ends. */
export function nextPreset(v: number, dir: 1 | -1, presets: number[]): number | null {
  const sorted = [...presets].sort((a, b) => a - b);
  const eps = Math.abs(v) * 1e-6 + 1e-300;
  if (dir > 0) return sorted.find(p => p > v + eps) ?? null;
  for (let i = sorted.length - 1; i >= 0; i--) if (sorted[i] < v - eps) return sorted[i];
  return null;
}

/** Text that means "not set" in a field that can be unset: empty, ∞ / inf / infinity, auto, or its own placeholder. */
export function isUnsetText(text: string, unset?: string): boolean {
  const t = text.trim().toLowerCase();
  return t === '' || /^(\+?(∞|inf|infinity)|auto)$/.test(t) || (!!unset && t === unset.trim().toLowerCase());
}

/** Why `text` cannot be applied, or null. */
export function invalidReason(text: string, unit: string, validate?: (v: number) => string | null, unset?: string): string | null {
  if (text.trim() === '' || (unset !== undefined && isUnsetText(text, unset))) return null;
  const v = parseValue(text, unit);
  if (!isFinite(v)) return `"${text.trim()}" is not a value: try 4k7, 10u, 1meg${unit ? ` (in ${unit})` : ''}`;
  return validate?.(v) ?? null;
}

export function EngInput({ value, unit = '', onChange, class: cls = 'input', label, id, width, step, presets, validate, onInvalid, onEditing, unset, onUnset, nudge }: Props) {
  const [edit, setEditState] = useState<string | null>(null);
  // the text being typed, read synchronously: the unmount commit and a blur fired by the removal must not both apply it
  const editRef = useRef<string | null>(null);
  // the text the field opened with: leaving it untouched never commits (its rounding must not add an undo step)
  const startText = useRef<string | null>(null);
  const setEdit = (t: string | null) => { editRef.current = t; setEditState(t); };
  // Escape cancels: the blur it triggers must not commit the text typed so far
  const cancelled = useRef(false);
  // focus selects the whole value, so typing replaces it: selected after the edit text renders (selecting in onFocus
  // was lost when the value changed to the edit text) and kept through the mouseup of the click that focused it
  const inp = useRef<HTMLInputElement>(null);
  const selectAll = useRef(false), focusClick = useRef(false);
  useLayoutEffect(() => { if (selectAll.current && inp.current) { selectAll.current = false; inp.current.select(); } });
  const props = useRef({ value, unit, onChange, label, validate, onInvalid, onEditing, unset, onUnset });
  props.current = { value, unit, onChange, label, validate, onInvalid, onEditing, unset, onUnset };
  const n = parseEng(value);
  const shown = edit ?? (isFinite(n) ? engNum(n, unit, 4) : value);
  const reason = edit !== null ? invalidReason(edit, unit, validate, onUnset ? unset ?? '' : undefined) : null;
  const lastReason = useRef<string | null>(null);
  useEffect(() => { if (reason !== lastReason.current) { lastReason.current = reason; onInvalid?.(reason); } });
  const commit = (text: string | null) => {
    const { value, unit, onChange, label, validate, unset, onUnset } = props.current;
    const n = parseEng(value);
    if (text === null || text === startText.current) return;
    // a field that can be unset: empty (or ∞, auto) removes the value, so the engine uses its own default
    if (onUnset && isUnsetText(text, unset)) { if (value.trim() !== '') onUnset(); return; }
    // text that is not a usable value is not applied: say why instead of silently putting the old value back
    const why = invalidReason(text, unit, validate);
    if (why) { showToast(uiText("{1}: {2}. Kept {3}.", label, why, isFinite(n) ? engNum(n, unit, 4) : value), 5000, { kind: 'warn' }); return; }
    // an emptied field that cannot be unset keeps its value: say so (it used to snap back without a word)
    if (text.trim() === '') { showToast(uiText("{1}: nothing typed, so the value stays {2}. Type a number to change it.", label, isFinite(n) ? engNum(n, unit, 4) : value), 5000, { kind: 'warn' }); return; }
    const out = text.replace(/\s+/g, '').replace(new RegExp(escapeRe(unit) + '$'), '');
    // commit only a real change: focusing a field and leaving it must not add an undo step
    if (parseEng(out) !== parseEng(value)) onChange(out);
  };
  /** Up / Down / PageUp / PageDown / Alt+wheel: the new value is applied at once and stays selected for the next step */
  const stepBy = (dir: 1 | -1, mods: { fine?: boolean; decade?: boolean; preset?: boolean; keys?: { shift: boolean; ctrl: boolean } }) => {
    const { value, unit, validate, onChange } = props.current;
    const cur = parseValue(editRef.current ?? value, unit);
    const base = isFinite(cur) ? cur : parseEng(value);
    if (!isFinite(base)) return;
    const nv = mods.keys && nudge ? nudge(base, dir, mods.keys) : mods.preset && presets?.length ? nextPreset(base, dir, presets) ?? base : stepValue(base, dir, { step, fine: mods.fine, decade: mods.decade || (mods.preset && !presets?.length) });
    if (nv === base || validate?.(nv)) return;
    const t = editText(String(nv), unit);
    if (editRef.current !== null) { setEdit(t); startText.current = t; selectAll.current = true; }
    onChange(String(nv));
  };
  // unmounted while typing (the inspector switched to another part): the text still belongs to the part it was typed for
  useEffect(() => () => { const t = editRef.current; editRef.current = null; if (t !== null && !cancelled.current && !escDown) commit(t); }, []);
  return (
    <input ref={inp} id={id} class={cls + (reason ? ' bad' : '') + (onUnset && value === '' ? ' unset' : '')} aria-label={label} aria-invalid={reason ? true : undefined} title={reason ?? undefined} value={shown} placeholder={onUnset ? unset : undefined} spellcheck={false} style={width ? { width: `${width}px` } : undefined}
      onFocus={e => { cancelled.current = false; selectAll.current = true; focusClick.current = true; const t = editText(value, unit); startText.current = t; setEdit(t); props.current.onEditing?.(true); (e.currentTarget as HTMLInputElement).select(); }}
      onMouseUp={e => { if (focusClick.current) { focusClick.current = false; e.preventDefault(); } }}
      onInput={e => { focusClick.current = false; setEdit((e.currentTarget as HTMLInputElement).value); }}
      onWheel={e => { if (!e.altKey || !isFinite(parseEng(props.current.value))) return; e.preventDefault(); stepBy(e.deltaY < 0 ? 1 : -1, { fine: e.shiftKey, decade: e.ctrlKey, keys: { shift: e.shiftKey, ctrl: e.ctrlKey } }); }}
      onBlur={() => {
        const text = editRef.current;
        setEdit(null);
        props.current.onEditing?.(false);
        if (cancelled.current) { cancelled.current = false; startText.current = null; return; }
        commit(text);
        startText.current = null;
      }}
      onKeyDown={e => {
        focusClick.current = false;
        if (e.key === 'Enter') (e.currentTarget as HTMLInputElement).blur();
        else if (e.key === 'Escape') { cancelled.current = true; setEdit(null); (e.currentTarget as HTMLInputElement).blur(); }
        else if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.altKey && isFinite(parseEng(props.current.value))) { e.preventDefault(); stepBy(e.key === 'ArrowUp' ? 1 : -1, { fine: e.shiftKey, decade: e.ctrlKey || e.metaKey, keys: { shift: e.shiftKey, ctrl: e.ctrlKey || e.metaKey } }); }
        else if ((e.key === 'PageUp' || e.key === 'PageDown') && isFinite(parseEng(props.current.value))) { e.preventDefault(); stepBy(e.key === 'PageUp' ? 1 : -1, { preset: true }); }
        e.stopPropagation();
      }} />
  );
}
