import { uiText, tr } from '@/locales/language';
// One numeric parameter field, shared by the inspector and All parameters: an engineering-notation input (4k7, 10u,
// 1meg) with the unit shown while typing, a standard-values menu (E-series, supply voltages), the reason a value is
// refused right under it, and a label that scrubs the value when dragged sideways (Shift: finer).
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import { signal } from '@preact/signals';
import { rememberPref } from '@/state/ui';
import type { Part } from '@/shell/adapters';
import { EngInput, stepValue } from '@/shell/EngInput';
import { engNum, parseEng } from '@/shell/format';
import type { ParamDef } from './params';
import { limitReason, presetValues, rangeWarning, sliderDefaultOn, unsetText } from './paramHints';
import { nudge } from './nudge';
import './inspector-extra.css';

interface InputProps {
  id: string; label: string; def: ParamDef;
  /** raw value as text: a number, "mixed" or "∞"; "" when the key is not set (see onUnset) */
  value: string;
  onChange: (v: number) => void;
  class?: string;
  /** the field can be left unset (unsetText(def)): empty, ∞ or "auto" calls this (the key is removed) */
  onUnset?: () => void;
  /** why a value is refused beyond def.limit (the engine's own range for this part: paramRefusal), or null */
  check?: (v: number) => string | null;
  /** the field's default as text ("1 kHz"): while the field is in use a short line under it says what the keys do
   *  and what the default is (the Inspector; All parameters says it once at the top) */
  hint?: string;
  /** values beyond this range still work, but a warning stands under the field (paramHints softRange) */
  soft?: [number, number];
}

/** The field's input and, under the row, why the text typed cannot be used. Renders two grid items. */
export function ParamInput({ id, label, def, value, onChange, class: cls = 'input insp-in', onUnset, check, hint, soft }: InputProps) {
  const [why, setWhy] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const unit = def.unit ?? '';
  const v = parseEng(value);
  const presets = presetValues(def.presets, v);
  return (
    <>
      {/* (a field in metres writes the unit itself while editing: "100mm", "5") */}
      <div class={'pi' + (presets.length ? ' has-pre' : '') + (editing && unit && unit !== 'm' ? ' has-unit' : '')}>
        <EngInput id={id} class={cls} label={label} unit={unit} value={value} step={def.step} presets={presets.length ? presets : undefined}
          validate={x => limitReason(def.limit, x, unit) ?? check?.(x) ?? null} onInvalid={setWhy} onEditing={setEditing} unset={onUnset ? unsetText(def) : undefined} onUnset={onUnset}
          nudge={(x, dir, keys) => nudge(x, dir, keys, { step: def.step, limit: def.limit })}
          onChange={s => onChange(parseEng(s))} />
        {editing && unit && unit !== 'm' && <span class="pi-unit" aria-hidden="true">{unit}</span>}
        {presets.length > 0 && <PresetMenu label={label} unit={unit} v={v} values={presets} onPick={onChange} />}
      </div>
      {why && <div class="pi-err" role="alert">{why}</div>}
      {!why && !editing && rangeWarning(soft, v, unit) && <div class="pi-warn" role="status">{rangeWarning(soft, v, unit)}</div>}
      {editing && hint !== undefined && !why && <NudgeHint dflt={hint} />}
    </>
  );
}

/** Under the field in use: what Up / Down do and the field's default. */
export function NudgeHint({ dflt }: { dflt: string }) {
  return (
    <div class="pi-hint">
      <kbd>↑</kbd><kbd>↓</kbd>{" " + uiText("one step ·") + " "}<kbd>{tr("Shift")}</kbd> ×10 · <kbd>Ctrl</kbd> {tr("fine")}{dflt ? <>{" " + uiText("· default") + " "}{dflt}</> : null}
    </div>
  );
}

/** A small heading over a run of fields (Levels, Timing, Edges), with a summary at its right. */
export function SubHead({ title, aside }: { title: string; aside?: string }) {
  return <div class="insp-sub" role="heading" aria-level={4}><span>{title}</span>{aside ? <span class="insp-sub-x">{aside}</span> : null}</div>;
}

/** Beside a changed value's label: puts the default back (one undo step). */
export function ResetBtn({ label, dflt, onReset }: { label: string; dflt: string; onReset: () => void }) {
  const what = `back to the default${dflt ? `, ${dflt}` : ''}`;
  return (
    <button type="button" class="insp-rs" title={what.replace(/^./, c => c.toUpperCase())} aria-label={`${label}: ${what}`} onClick={onReset}>
      <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 4.5h5a3 3 0 0 1 0 6H5M4.5 2.5l-2 2 2 2" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="square" /></svg>
    </button>
  );
}

/** Standard values: a small menu under the field, the nearest one marked and scrolled to. It sits on the page body, not
 *  in the inspector, and is placed from its measured size: right edge on the field's (so it opens leftward), shifted to
 *  stay inside the window, above the field when there is no room below, and scrolling when there is little room. */
function PresetMenu({ label, unit, v, values, onPick }: { label: string; unit: string; v: number; values: number[]; onPick: (v: number) => void }) {
  // the field's box when opened (left, top, right, bottom)
  const [at, setAt] = useState<[number, number, number, number] | null>(null);
  const btn = useRef<HTMLButtonElement>(null), menu = useRef<HTMLDivElement>(null);
  const near = isFinite(v) && values.length ? values.reduce((b, x) => (Math.abs(Math.log(Math.abs(x) || 1e-300) - Math.log(Math.abs(v) || 1e-300)) < Math.abs(Math.log(Math.abs(b) || 1e-300) - Math.log(Math.abs(v) || 1e-300)) ? x : b), values[0]) : NaN;
  const close = (refocus = false) => { setAt(null); if (refocus) btn.current?.focus(); };
  const open = () => {
    const r = btn.current!.closest('.pi')!.getBoundingClientRect();
    setAt([r.left, r.top, r.right, r.bottom]);
  };
  useLayoutEffect(() => {
    const m = menu.current;
    if (!at || !m) return;
    const vw = document.documentElement.clientWidth, vh = document.documentElement.clientHeight, gap = 4;
    const [fl, ft, fr, fb] = at;
    m.style.left = '0'; m.style.top = '0'; // (measured from the corner: the room to the right must not shrink it)
    m.style.minWidth = `${Math.min(Math.max(150, fr - fl), 220)}px`;
    m.style.maxHeight = `${Math.max(72, Math.min(228, vh - 2 * gap))}px`;
    const w = m.offsetWidth, h = m.offsetHeight;
    // below the field when it fits, else above, else wherever there is more room; always inside the window
    const below = vh - fb - gap - 2, above = ft - gap - 2;
    const top = h <= below || below >= above ? fb + 2 : ft - 2 - h;
    m.style.top = `${Math.max(gap, Math.min(top, vh - h - gap))}px`;
    m.style.left = `${Math.max(gap, Math.min(fr - w, vw - w - gap))}px`;
    const on = m.querySelector<HTMLElement>('.on') ?? m.querySelector<HTMLElement>('button');
    // scroll the menu only (scrollIntoView also scrolled the inspector, and a scroll outside closes the menu)
    if (on) { m.scrollTop = on.offsetTop - m.clientHeight / 2 + on.offsetHeight / 2; on.focus({ preventScroll: true }); }
  }, [at]);
  useEffect(() => {
    if (!at) return;
    const inside = (t: EventTarget | null) => t instanceof Node && !!menu.current?.contains(t);
    const down = (e: PointerEvent) => { if (!inside(e.target) && e.target !== btn.current && !(e.target instanceof Node && btn.current?.contains(e.target))) close(); };
    // only a scroll that moves the field (the inspector, the page) closes it, not a log or list scrolling elsewhere
    const gone = (e: Event) => { const t = e.target; if (t === window || t === document || (t instanceof Node && !inside(t) && !!btn.current && t.contains(btn.current))) close(); };
    window.addEventListener('pointerdown', down, true);
    window.addEventListener('scroll', gone, true);
    window.addEventListener('resize', gone);
    return () => { window.removeEventListener('pointerdown', down, true); window.removeEventListener('scroll', gone, true); window.removeEventListener('resize', gone); };
  }, [at]);
  const key = (e: KeyboardEvent) => {
    const items = [...(menu.current?.querySelectorAll<HTMLElement>('button') ?? [])];
    const i = items.indexOf(document.activeElement as HTMLElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); items[Math.max(0, Math.min(items.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))]?.focus(); }
    else if (e.key === 'Home' || e.key === 'End') { e.preventDefault(); items[e.key === 'Home' ? 0 : items.length - 1]?.focus(); }
    else if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); close(true); }
    e.stopPropagation();
  };
  return (
    <>
      <button ref={btn} type="button" class="pi-pre" aria-label={uiText("{1}: standard values", label)} aria-haspopup="listbox" aria-expanded={!!at} title={tr("Standard values (PageUp / PageDown in the field step through them)")}
        onClick={() => (at ? close() : open())}>
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M2 3.5 5 6.5 8 3.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="square" /></svg>
      </button>
      {at && (
        createPortal(
          <div ref={menu} class="pi-menu" role="listbox" aria-label={uiText("{1} standard values", label)} onKeyDown={key}>
            {values.map(x => (
              <button key={x} type="button" role="option" aria-selected={x === near} class={(x === near ? 'on' : '') + (isFinite(v) && Math.abs(x - v) <= Math.abs(v) * 1e-6 ? ' cur' : '')}
                onClick={() => { onPick(x); close(true); }}>{engNum(x, unit, 4)}</button>
            ))}
          </div>, document.body)
      )}
    </>
  );
}

interface ScrubProps {
  htmlFor: string; text: string; def: ParamDef;
  /** present value (NaN: not scrubbable, e.g. mixed) */
  v: number;
  onStart: () => void; onLive: (v: number) => void; onEnd: () => void;
  /** values to stop at beyond def.limit (ParamInput's check) */
  check?: (v: number) => string | null;
}

/** A field label that changes the value when dragged sideways: one step per 6 px (Shift: a tenth of that), clamped to
 *  the values the field accepts. A click without a drag still focuses the field. */
export function ScrubLabel({ htmlFor, text, def, v, onStart, onLive, onEnd, check }: ScrubProps) {
  const st = useRef<{ x: number; v0: number; last: number; moved: boolean; id: number } | null>(null);
  const swallow = useRef(false);
  const ok = isFinite(v);
  const unit = def.unit ?? '';
  const at = (v0: number, steps: number, fine: boolean) => {
    let x = v0;
    const dir = steps > 0 ? 1 : -1;
    for (let i = 0; i < Math.min(Math.abs(steps), 400); i++) {
      const nx = stepValue(x, dir, { step: def.step, fine });
      if (limitReason(def.limit, nx, unit) || check?.(nx)) break;
      x = nx;
    }
    return x;
  };
  return (
    <label class={'insp-lab' + (ok ? ' scrub' : '')} for={htmlFor} title={ok ? uiText("{1}: drag sideways to change (Shift: finer). Up / Down in the field step it", text) : undefined}
      onPointerDown={e => {
        if (!ok || e.button !== 0) return;
        st.current = { x: e.clientX, v0: v, last: v, moved: false, id: e.pointerId };
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      }}
      onPointerMove={e => {
        const s = st.current;
        if (!s || s.id !== e.pointerId) return;
        const dx = e.clientX - s.x;
        if (!s.moved && Math.abs(dx) < 4) return;
        if (!s.moved) { s.moved = true; onStart(); document.body.classList.add('scrubbing'); }
        const nv = at(s.v0, Math.trunc(dx / 6), e.shiftKey);
        if (nv !== s.last) { s.last = nv; onLive(nv); }
      }}
      onPointerUp={e => {
        const s = st.current;
        st.current = null;
        if (!s || s.id !== e.pointerId) return;
        if (s.moved) { swallow.current = true; document.body.classList.remove('scrubbing'); onEnd(); }
      }}
      onPointerCancel={() => { if (st.current?.moved) { document.body.classList.remove('scrubbing'); onEnd(); } st.current = null; }}
      onClick={e => { if (swallow.current) { swallow.current = false; e.preventDefault(); } }}>
      {text}
    </label>
  );
}

/** Sliders shown on fields other than the main one, per "type.key" (the main field and a field with a saved range show one). */
const sliderPref = signal<Record<string, boolean>>({});
rememberPref('inspSliders', sliderPref, v => !!v && typeof v === 'object' && !Array.isArray(v));

/** Whether a field shows its slider: the user's choice for this type's field, else for the main field or a saved range. */
export function sliderShown(part: Part, key: string, main: boolean): boolean {
  return sliderPref.value[`${part.type}.${key}`] ?? (main || !!(part.sliders as Record<string, unknown> | undefined)?.[key] || sliderDefaultOn(part.type, part.variant, part.p, key));
}

/** The small button beside a label that shows or hides the field's slider. */
export function SliderToggle({ part, k, label, on }: { part: Part; k: string; label: string; on: boolean }) {
  return (
    <button type="button" class={'insp-sl' + (on ? ' on' : '')} aria-pressed={on} aria-label={uiText("{1}: {2} slider", label, on ? 'hide' : 'show')} title={on ? uiText("Hide the slider") : uiText("Show a slider")}
      onClick={() => { sliderPref.value = { ...sliderPref.value, [`${part.type}.${k}`]: !on }; }}>
      <svg width="14" height="10" viewBox="0 0 14 10" aria-hidden="true"><path d="M1 5h12" stroke="currentColor" stroke-width="1.5" /><rect x="7" y="2" width="3" height="6" fill="currentColor" /></svg>
    </button>
  );
}
