import { uiText, tr } from '@/locales/language';
// The timebase control (simulated seconds per real second): slider, value field and unit. Shared by the toolbar and the viewer.
import { computed, signal } from '@preact/signals';
import { useRef, useState } from 'preact/hooks';
import { showToast } from '@/state/ui';
import { parseValue } from '@/editor/inline';
import { speed, sim } from './adapters';
import { eng } from './format';
import { hotkeyParen } from './commands';
import { dt as liveDt, dtBase, liveQuality, liveRate, liveSimplified, running, setLiveQuality } from '@/state/sim';
import type { LiveQuality } from '@/engine/live/protocol';

import { TB_UNITS, TB_MIN, TB_MAX, tbUnitFor, snapMant, tbSpan, rollTimebase, dragLg } from './timebaseRoll';

/** unit picked in the selector (or by typing a value with a prefix); kept while the timebase stays within 1 ... 1000 of it */
const tbPick = signal<number | null>(null);
export const tbUnit = computed(() => {
  const v = speed.value, u = tbPick.value;
  return u !== null && v >= u * 0.9995 && v <= u * 1000.5 ? u : tbUnitFor(v);
});
export const tbName = (u: number) => TB_UNITS.find(x => x[1] === u)?.[0] ?? 's';
/** clean float noise: 2e-9 stays 2e-9, not 2.0000000000000003e-9 */
const tbClean = (v: number) => Math.max(TB_MIN, Math.min(TB_MAX, Number(v.toPrecision(4))));
/** A new unit in the selector lands next to the old timebase, not 1000 times away (200 ns to "µs" was 200 µs/s): a unit up
 *  starts at its lowest (1 µs), a unit down at its highest (1000 ns, the slider's right end). */
export function unitStep(from: number, to: number): number {
  return to > from ? to : Math.min(1000 * to, TB_MAX);
}
function setTimebase(v: number, unit?: number) {
  if (!(v > 0)) return;
  if (unit !== undefined) tbPick.value = unit;
  sim.setSpeed(tbClean(v));
}
/** "20" = 20 of the selected unit; "20n", "20 ns", "1e-8", "2m" are absolute and switch the unit */
function commitTimebase(text: string) {
  const t = text.replace(/\s+/g, '').replace(/\/s$/, '');
  const plain = /^[-+]?(?:\d+\.?\d*|\.\d+)$/.test(t);
  // (a typo or a value of 0 or less is said, also a plain "0" or "-5"; 5x was read as 5 s/s)
  const x = plain ? Number(t) * tbUnit.peek() : parseValue(t, 's');
  if (plain && x > 0) setTimebase(x);
  else if (x > 0) setTimebase(x, tbUnitFor(Math.max(TB_MIN, Math.min(TB_MAX, x))));
  else showToast(uiText("Timebase: \"{1}\" is not a time above zero. Try 20, 500 ps, 2 µ or 10m.", text.trim()), 5000);
}

function TimebaseInput() {
  const [edit, setEdit] = useState<string | null>(null);
  const cancelled = useRef(false);
  const u = tbUnit.value;
  const idle = String(Number((speed.value / u).toPrecision(4)));
  const shown = edit ?? idle;
  return <input class="simfield speed-in" aria-label={uiText("Simulated time per real second")} value={shown} spellcheck={false}
    title={uiText("Type a value in the selected unit (20), or with a unit to switch to it (500 ps, 2 µ, 10m)")}
    onFocus={e => { cancelled.current = false; setEdit(shown); (e.currentTarget as HTMLInputElement).select(); }}
    onInput={e => setEdit((e.currentTarget as HTMLInputElement).value)}
    onBlur={() => { const text = edit; setEdit(null); if (cancelled.current) { cancelled.current = false; return; } if (text !== null && text.trim() && text.trim() !== idle) commitTimebase(text); }}
    onKeyDown={e => { if (e.key === 'Enter') (e.currentTarget as HTMLInputElement).blur(); if (e.key === 'Escape') { cancelled.current = true; setEdit(null); (e.currentTarget as HTMLInputElement).blur(); } e.stopPropagation(); }} />;
}

/** The slider's drag is the timebase's own (not the browser's): a drag past either end rolls on into the next or previous
 *  unit (timebaseRoll.ts), where the browser's slider stops at 1000 ns. A click on the track jumps there, as before. */
const THUMB = 16;
let drag: { lg: number; x: number; id: number } | null = null;
function slideStart(e: PointerEvent) {
  if (e.button !== 0) return;
  e.preventDefault();
  const el = e.currentTarget as HTMLInputElement, r = el.getBoundingClientRect(), u = tbUnit.peek(), span = tbSpan(u);
  // (preventDefault also stops the focus a click gives a slider: focus it, so the arrow keys move it after a click)
  el.focus({ preventScroll: true });
  el.setPointerCapture(e.pointerId);
  const track = Math.max(1, r.width - THUMB), cur = Math.log10(speed.peek() / u) / span;
  const atThumb = Math.abs(e.clientX - (r.left + THUMB / 2 + cur * track)) <= THUMB / 2 + 2;
  const frac = Math.max(0, Math.min(1, (e.clientX - r.left - THUMB / 2) / track));
  drag = { lg: atThumb ? Math.log10(speed.peek()) : Math.log10(u) + frac * span, x: e.clientX, id: e.pointerId };
  if (!atThumb) { const t = rollTimebase(drag.lg, u); setTimebase(t.value, t.unit); }
}
function slideMove(e: PointerEvent) {
  if (!drag || e.pointerId !== drag.id) return;
  const el = e.currentTarget as HTMLInputElement, u = tbUnit.peek();
  drag.lg = dragLg(drag.lg, e.clientX - drag.x, el.getBoundingClientRect().width - THUMB, u); drag.x = e.clientX;
  const t = rollTimebase(drag.lg, u);
  // (the unit a roll lands in is kept: 1000 ns rolls into µs and stays there while the drag goes on)
  setTimebase(t.value, t.unit);
}
function slideEnd(e: PointerEvent) {
  if (!drag || e.pointerId !== drag.id) return;
  drag = null; try { (e.currentTarget as HTMLInputElement).releasePointerCapture(e.pointerId); } catch { /* already released */ }
}

export function Timebase() {
  const u = tbUnit.value, hi = tbSpan(u);
  return (
    <div class="speedgrp" role="group" aria-label={uiText("Simulation speed")} title={tr("Timebase: simulated time per real second (drag the slider, past its ends into the next unit, pick the unit, or type a value)")}>
      <small>{uiText("Timebase")}</small>
      <input type="range" class="speed-range" aria-label={uiText("Timebase slider")} min={0} max={hi} step={0.005}
        value={Math.log10(speed.value / u)} onPointerDown={slideStart} onPointerMove={slideMove} onPointerUp={slideEnd} onPointerCancel={slideEnd} onInput={e => setTimebase(snapMant(Number((e.currentTarget as HTMLInputElement).value)) * u, u)} />
      <TimebaseInput />
      <select class="simfield speed-unitsel" aria-label={uiText("Timebase unit")} value={String(u)}
        onChange={e => { const nu = Number((e.currentTarget as HTMLSelectElement).value); setTimebase(unitStep(u, nu), nu); }}>
        {TB_UNITS.map(([name, m]) => <option key={name} value={String(m)}>{name}</option>)}
      </select>
      <span class="speed-unit">/s</span>
      <QualitySelect />
      <TimebaseNote />
    </div>
  );
}

/** Live quality (engine/live/core.ts): what the live view may give up to keep the timebase. Simulate never changes. */
export const QUALITIES: [LiveQuality, string, string][] = [
  ['exact', 'Exact', 'Exact (default): the circuit as drawn, at its own step. If this computer cannot run it at the timebase, the view runs slower and says so.'],
  ['balanced', 'Balanced', 'Balanced: keeps the timebase by raising the live step above the circuit\'s own. Fast edges, ringing and MHz ripple are drawn coarser.'],
  ['fast', 'Fast', 'Fast: as Balanced, and sine sources too fast for the timebase are held at their average (each one is marked). The fastest and the least exact.'],
];
export const qualityName = (q: LiveQuality) => QUALITIES.find(x => x[0] === q)?.[1] ?? 'Exact';

function QualitySelect() {
  const q = liveQuality.value;
  return <select class={'simfield tb-quality' + (q !== 'exact' ? ' tb-reduced' : '')} aria-label={uiText("Live quality")} value={q}
    title={uiText("Live quality: what the live view may give up to keep the timebase.") + "\n" + QUALITIES.map(x => x[2]).join('\n') + uiText("\nSimulate{1} always runs the full circuit.", hotkeyParen('sim.simulate'))}
    onChange={e => setLiveQuality((e.currentTarget as HTMLSelectElement).value as LiveQuality)}>
    {QUALITIES.map(([v, name]) => <option key={v} value={v}>{uiText(name)}</option>)}
  </select>;
}

/** What the live view does at this timebase: falls behind it (any quality), or keeps it with reduced accuracy
 *  (Balanced / Fast: a raised step, sources held at their average). The banner over the canvas says the same in full. */
export function liveState() {
  const d = liveDt.value, b = dtBase.value, sp = speed.value, rate = liveRate.value, q = liveQuality.value;
  const raised = q !== 'exact' && b > 0 && d > b * 1.01;
  const held = liveSimplified.value;
  return { d, b, sp, rate, q, raised, held, behind: running.value && rate > 0 && rate < 0.8 * sp, reduced: running.value && (raised || held.list.length > 0) };
}

function TimebaseNote() {
  if (!running.value) return null;
  const s = liveState();
  if (s.behind) {
    return <span class="tb-note tb-behind" title={uiText("The live view covers {1} per second, not the {2} set: this circuit needs more engine steps per second than this computer can run (fast sources, switching edges or ringing keep each step short).", eng(s.rate, 's', 3), eng(s.sp, 's', 3)) + (s.q === 'exact' ? " " + uiText("Live quality Balanced or Fast keeps the timebase with reduced accuracy.") : " " + uiText("Lower the timebase, or run Simulate (F5) for the full time."))}>{uiText("runs at") + " "}{eng(s.rate, 's', 2)}/s</span>;
  }
  if (s.reduced) {
    const parts = [s.raised ? `step ${eng(s.d, 's', 2)}` : '', s.held.list.length ? `${s.held.list.length} averaged` : ''].filter(Boolean).join(' · ');
    return <span class="tb-note tb-behind" title={uiText("Reduced accuracy (Live quality {1}): see the banner over the schematic.", qualityName(s.q))}>{parts}</span>;
  }
  return null;
}
