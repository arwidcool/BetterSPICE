import { uiText, tr } from '@/locales/language';
// The MCU debugger in the Code tab: breakpoints on the line numbers (kept on the part as `breakpoints`, outside the
// code text), Continue / Pause / Step, where the program stopped, and its variables, pins and buses. Commands go to
// the live core (state/sim.ts debugCmd, engine/mcuDebugCore.ts); the state comes back in engine/mcuDebug.ts.
import { useEffect, useRef, useState } from 'preact/hooks';
import { effect } from '@preact/signals';
import { applyOps, doc, type Part } from '@/shell/adapters';
import { select } from '@/state/circuit';
import { debugCmd, enginePartId, running, play, pause, time } from '@/state/sim';
import { dbgStates, dbgHalt, dbgStepping, dbgNote } from '@/engine/mcuDebug';
import type { DbgPin, DbgState } from '@/engine/mcuDebugTypes';
import { fmtTime } from '@/shell/format';
import { shiftBreakpoints } from './mcuBreakpoints';
import './mcuDebug.css';

export { shiftBreakpoints };

/** Breakpoint lines of a part (1-based). */
export function breakpointsOf(part: Part): number[] {
  const b = (part as { breakpoints?: unknown }).breakpoints;
  return Array.isArray(b) ? b.filter((n): n is number => typeof n === 'number') : [];
}

/** Set or clear the breakpoint on a line (an undoable document change; the engine gets it through the sync below). */
export function toggleBreakpoint(part: Part, line: number) {
  const cur = breakpointsOf(part), on = cur.includes(line);
  const next = on ? cur.filter(x => x !== line) : [...cur, line].sort((a, b) => a - b);
  applyOps([{ op: 'set', id: part.id, key: 'breakpoints', value: next }], 'user', on ? `${part.id}: removed the breakpoint at line ${line}` : `${part.id}: breakpoint at line ${line}`);
}

// the engine follows the breakpoints in the document: every change (a click in the gutter, undo, redo) is sent once.
// A load or an edit that rebuilds a part sends them from the document itself (mcuDebugCore.ts apply).
const sent = new Map<string, string>();
let primed = false;
effect(() => {
  const parts = doc.value.parts;
  for (const p of parts) {
    if (p.type !== 'mcu') continue;
    const id = enginePartId(p.id), v = JSON.stringify(breakpointsOf(p));
    const was = sent.get(id);
    sent.set(id, v);
    if (primed && was !== undefined && was !== v) void debugCmd(id, { op: 'bp', lines: breakpointsOf(p) });
    else if (primed && was === undefined && v !== '[]') void debugCmd(id, { op: 'bp', lines: breakpointsOf(p) });
  }
  primed = true;
});

const at = (t: number) => fmtTime(t);

/** Continue, Pause, Step and what the program is doing. */
export function McuDebugBar({ part }: { part: Part }) {
  const eid = enginePartId(part.id);
  const h = dbgHalt.value, here = h?.part === eid;
  const stepping = dbgStepping.value === eid;
  const run = running.value;
  const bps = breakpointsOf(part);
  const note = dbgNote.value?.part === eid ? dbgNote.value.text : '';
  const st = dbgStates.value[eid];
  const plural = bps.length > 1 ? 's' : '';
  let text: string;
  if (here && h) text = `Paused at line ${h.line}${h.thread !== 'main' ? `, in ${h.thread}` : ''}, at ${at(h.t)}`;
  else if (h) text = `${h.part} paused at line ${h.line}. Continue runs both.`;
  else if (stepping) text = 'Running to the next statement';
  else if (bps.length) text = `${run ? 'Running. ' : ''}Stops at line${plural} ${bps.join(', ')}`;
  else text = run ? 'Running. Click a line number to stop there.' : 'Click a line number to stop there.';
  const cont = async () => {
    const r = await debugCmd(eid, { op: 'cont' });
    if (!dbgHalt.peek() && !r.state?.halted && r.note !== 'error') play();
  };
  const step = async () => {
    if (running.peek()) pause();
    await debugCmd(eid, { op: 'step' });
  };
  const pauseNext = () => { void debugCmd(eid, { op: 'pause' }); };
  const held = !!h;
  return (
    <div class={'dbg-bar' + (here ? ' here' : '')} role="toolbar" aria-label={uiText("{1} debugger", part.id)}>
      <button type="button" class={'dbg-btn' + (held ? ' pri' : '')} disabled={!held && run && !stepping} title={tr("Run on to the next breakpoint")} onClick={cont}>{tr("Continue")}</button>
      <button type="button" class="dbg-btn" disabled={!run || held || stepping} title={tr("Stop at the next statement this MCU runs")} onClick={pauseNext}>{tr("Pause")}</button>
      <button type="button" class="dbg-btn" disabled={stepping || (!!h && !here)} title={tr("Run to the next statement of this MCU. The circuit runs on as long as that takes.")} onClick={step}>{uiText("Step")}</button>
      <span class="dbg-status" aria-live="polite">{text}</span>
      {h && !here && <button type="button" class="dbg-btn link" onClick={() => { const v = doc.peek().parts.find(p => p.id === h.part || h.part.endsWith('/' + p.id)); if (v) select([v.id]); }}>{tr("Show")} {h.part}</button>}
      {note && <span class="dbg-note">{note}</span>}
      {st && !st.running && !held && <span class="dbg-note">{tr("The chip is not running: its supply is below the brown-out level.")}</span>}
    </div>
  );
}

/** Names the Arduino-style surface gives the locals of an inlined function (name_3_x): "x in name". */
function niceVar(n: string, fns: Set<string>): string {
  const m = /^([A-Za-z_]\w*?)_(\d+)_(\w+)$/.exec(n);
  if (!m || !fns.has(m[1])) return n;
  return m[3] === 'ret' ? `${m[1]}() returns` : `${m[3]} in ${m[1]}()`;
}
function fnNames(code: string): Set<string> {
  const s = new Set<string>();
  for (const m of code.matchAll(/\b(?:fn|void|int|float|bool|long|byte|unsigned|double|uint8_t|uint16_t|uint32_t)\s+([A-Za-z_]\w*)\s*\(/g)) s.add(m[1]);
  return s;
}
function num(v: number): string {
  if (!Number.isFinite(v)) return String(v);
  if (Number.isInteger(v)) return String(v);
  const a = Math.abs(v);
  return a >= 1e4 || a < 1e-3 ? v.toExponential(3) : String(+v.toPrecision(5));
}
function pinValue(p: DbgPin): string {
  const k = p.kind;
  if (k.startsWith('analog')) return `${p.value.toFixed(3)} V, code ${p.code ?? 0}`;
  if (k.startsWith('dac')) return `${p.value.toFixed(3)} V`;
  if (k.startsWith('pwm')) return `${((p.duty ?? 0) * 100).toFixed(1)} %` + (p.next !== undefined && p.next !== p.duty ? `, next ${(p.next * 100).toFixed(1)} %` : '');
  if (k === 'out') return p.value ? 'high' : 'low';
  if (k === 'open drain') return (p.value ? 'released' : 'low') + (p.read !== undefined ? `, reads ${p.read ? 'high' : 'low'}` : '');
  return p.level ? 'high' : 'low';
}
const hex = (b: number) => '0x' + b.toString(16).toUpperCase().padStart(2, '0');

/** Variables, pins, buses and threads of the program: read while paused, and 4 times a second while running. */
export function McuVars({ part, code }: { part: Part; code: string }) {
  const eid = enginePartId(part.id);
  const st: DbgState | undefined = dbgStates.value[eid];
  const [open, setOpen] = useState(true);
  // values that changed since the stop before (a step shows what it did); the reads in between do not count
  const prev = useRef<{ key: string; vals: Map<string, number>; base: Map<string, number> }>({ key: '', vals: new Map(), base: new Map() });
  if (st?.halted) {
    const key = `${st.line}@${st.t}`;
    if (key !== prev.current.key) prev.current = { key, vals: new Map(st.vars), base: prev.current.vals };
  } else if (st && prev.current.vals.size === 0) prev.current.vals = new Map(st.vars);
  const ch = new Set<string>();
  if (st?.halted) for (const [n, v] of st.vars) { const o = prev.current.base.get(n); if (o !== undefined && o !== v) ch.add(n); }
  useEffect(() => {
    if (!open) return;
    let last = NaN;
    const tick = () => {
      const t = time.peek();
      if (running.peek() || dbgStepping.peek() || t !== last) { last = t; void debugCmd(eid, { op: 'state' }); }
    };
    tick();
    const iv = setInterval(tick, 250);
    return () => clearInterval(iv);
  }, [open, eid]);
  const fns = fnNames(code);
  return (
    <details class="dbg-vars" open={open} onToggle={e => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary>{tr("Variables")}{st && !st.halted && running.value ? <span class="dbg-live">{tr("live")}</span> : null}</summary>
      {!st ? <p class="dbg-empty">{tr("Waiting for the program.")}</p> : (
        <>
          <table>
            <tbody>
              {st.vars.length === 0 && <tr><td class="dbg-empty" colSpan={2}>{tr("The program has no variables.")}</td></tr>}
              {st.vars.map(([n, v]) => <tr key={n} class={ch.has(n) ? 'chg' : ''}><td class="nm">{niceVar(n, fns)}</td><td class="val">{num(v)}</td></tr>)}
            </tbody>
          </table>
          {st.pins.length > 0 && (
            <table class="dbg-pins">
              <thead><tr><th>{uiText("Pin")}</th><th>{tr("Role")}</th><th>{tr("Value")}</th><th class="val">{tr("At pin")}</th></tr></thead>
              <tbody>
                {st.pins.map(p => <tr key={p.name}><td class="nm">{p.name}</td><td>{p.kind}</td><td>{pinValue(p)}</td><td class="val">{p.volts.toFixed(3)} V</td></tr>)}
              </tbody>
            </table>
          )}
          {st.buses.length > 0 && (
            <table class="dbg-pins">
              <thead><tr><th>{tr("Bus")}</th><th>{tr("Last data")}</th><th>{tr("Now")}</th></tr></thead>
              <tbody>
                {st.buses.map(b => (
                  <tr key={b.name}>
                    <td class="nm">{b.name} <span class="dim">{b.kind}</span></td>
                    <td>{b.bytes.length ? b.bytes.slice(0, 8).map(hex).join(' ') + (b.bytes.length > 8 ? ` +${b.bytes.length - 8}` : '') : uiText("none")}{b.kind === 'can' && b.id !== undefined ? uiText(", id {1}", hex(b.id)) : ''}{b.kind === 'i2c' && b.ack !== undefined ? (b.ack ? uiText(", acked") : uiText(", no ack")) : ''}</td>
                    <td>{b.busy ? uiText("sending") : uiText("idle")}{b.queued ? uiText(", {1} waiting", b.queued) : ''}{b.rx ? uiText(", {1} received", b.rx) : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {st.threads.length > 1 && (
            <table class="dbg-pins">
              <thead><tr><th>{tr("Block")}</th><th>{tr("Now")}</th><th class="val">{tr("Line")}</th></tr></thead>
              <tbody>
                {st.threads.map(t => <tr key={t.name} class={t.state === 'paused' ? 'chg' : ''}><td class="nm">{t.name}</td><td>{t.state}{t.until !== null && t.state === 'in wait' ? uiText(" until {1}", at(t.until)) : ''}</td><td class="val">{t.line ?? ''}</td></tr>)}
              </tbody>
            </table>
          )}
        </>
      )}
    </details>
  );
}
