import { uiText } from '@/locales/language';
// The calculators in the app: what the open circuit tells them (selection, a selected wire's or part's measured current,
// voltage and dissipation over the live view), what the selection suggests, and running a button: one undo step,
// select what was placed, then the view, the analysis, the measurements, the live view and the note.
import { signal } from '@preact/signals';
import { fromParts } from './lib/fromParts';
import * as C from '@/state/circuit';
import * as S from '@/state/sim';
import { readingOf, sim } from '@/shell/adapters';
import { closeDialog, showToast, viewMode } from '@/state/ui';
import { analysisKind, runCurrentAnalysis, showAllSignals, setShowAll } from '@/panels/analysis/state';
import { ovOf, setOv, anFitYNow } from '@/panels/analysis/view-state';
import { scopesShown } from '@/panels/scope/scopes';
import { activeScope } from '@/panels/scope/scope-options';
import { docDiags } from '@/state/circuit';
import { wireId } from '@/editor/docops';
import { eng } from '@/shell/format';
import { CALCS } from './defs/index';
import { prepare, labelOf, probeLabels, ownScopePane, hiddenFor } from './prep';
import type { CalcAction, CalcContext, CalcDef, CalcState, CalcSuggestion, Field, Solved } from './types';

/* ---------------------------------------------------------------- measured values of the selection */
interface Acc { key: string; n: number; i2: number; ipk: number; p: number; v2: number }
let acc: Acc | null = null;
/** bumped when a measured value changes enough to show (about 4 times a second) */
export const measuredVersion = signal(0);
let lastBump = 0;
function selectedTarget(): { wire?: number; part?: string } | null {
  const sel = C.selection.peek();
  if (sel.length !== 1) return null;
  const id = sel[0];
  if (id.startsWith('w:')) { const i = C.doc.peek().wires.findIndex(w => wireId(w) === id); return i >= 0 ? { wire: i } : null; }
  if (id.includes(':')) return null;
  return C.doc.peek().parts.some(p => p.id === id) ? { part: id } : null;
}
/** Sample the selected wire or part on every live frame while the calculator window is open. */
export function watchMeasured(): () => void {
  acc = null;
  const stop = S.frame.subscribe(f => {
    if (!f) return;
    const t = selectedTarget();
    if (!t) { acc = null; return; }
    const key = t.wire !== undefined ? `w${t.wire}` : `p${t.part}`;
    if (!acc || acc.key !== key) acc = { key, n: 0, i2: 0, ipk: 0, p: 0, v2: 0 };
    let i = NaN, p = NaN, v = NaN;
    if (t.wire !== undefined) i = f.wireI?.[t.wire] ?? NaN;
    else { const r = readingOf(t.part!); if (r) { i = r.i; p = r.p; v = r.v; } }
    if (!isFinite(i)) return;
    acc.n++; acc.i2 += i * i; acc.ipk = Math.max(acc.ipk, Math.abs(i));
    if (isFinite(p)) acc.p += p;
    if (isFinite(v)) acc.v2 += v * v;
    const now = Date.now();
    if (now - lastBump > 250) { lastBump = now; measuredVersion.value++; }
  });
  return () => { stop(); acc = null; };
}
function measured(): Record<string, number> {
  const out: Record<string, number> = {};
  const t = selectedTarget();
  if (t?.part) { const r = readingOf(t.part); if (r) { out['part:V'] = Math.abs(r.v); out['part:I'] = Math.abs(r.i); out['part:P'] = Math.abs(r.p); out['signal:I'] = Math.abs(r.i); out['signal:V'] = Math.abs(r.v); } }
  if (t?.wire !== undefined) { const i = S.frame.peek()?.wireI?.[t.wire]; if (i !== undefined && isFinite(i)) out['signal:I'] = Math.abs(i); }
  if (acc && acc.n > 1) {
    out['signal:I'] = out['signal:Irms'] = Math.sqrt(acc.i2 / acc.n);
    out['signal:Ipk'] = acc.ipk;
    if (acc.key.startsWith('p')) { out['part:P'] = Math.abs(acc.p / acc.n); out['part:V'] = out['signal:V'] = Math.sqrt(acc.v2 / acc.n); out['part:I'] = out['signal:I']; }
  }
  return out;
}

/** What the calculators get from the open circuit now. */
export function currentContext(): CalcContext {
  const d = C.doc.peek(), ids = new Set(C.selection.peek());
  return { selection: [...d.parts.filter(p => ids.has(p.id)).map(p => ({ id: p.id, type: p.type, p: p.p ?? {} })), ...d.wires.filter(w => ids.has(wireId(w))).map(w => ({ id: wireId(w), type: 'wire', p: {} }))], placeAt: [0, 0], measured: measured() };
}

/** The value a field with `from` can take from the circuit now, and where it comes from (for the chip). */
export function fromValue(f: Field, ctx: CalcContext): { v: number; why: string } | null {
  if (!f.from) return null;
  const m = ctx.measured?.[f.from];
  const sel = C.selection.peek();
  if (m !== undefined && isFinite(m) && m > 0) {
    const what = sel[0]?.startsWith('w:') ? 'wire' : sel[0];
    const kind = f.from === 'signal:Ipk' ? 'peak' : /^signal:I|^part:[VI]$/.test(f.from) ? 'RMS' : f.from === 'part:P' ? 'mean' : '';
    return { v: m, why: `from ${what}${kind ? `, ${kind}` : ''}` };
  }
  return fromParts(f.from, ctx.selection);
}

/* ---------------------------------------------------------------- suggestions */
export interface Suggestion { def: CalcDef; s: CalcSuggestion }
/** What each calculator makes of the selection, best first (its own suggest(), else the fields with `from`, else a
 *  selected part whose type is one of its keywords). */
export function suggestions(ctx: CalcContext): Suggestion[] {
  if (!ctx.selection.length) return [];
  const out: Suggestion[] = [];
  for (const def of CALCS) {
    let s: CalcSuggestion | null = null;
    if (def.suggest) { try { s = def.suggest(ctx.selection); } catch { s = null; } }
    else {
      const v: Record<string, number> = {}, from: string[] = [];
      for (const f of def.fields) { const x = f.from?.startsWith('part:') ? fromValue(f, { ...ctx, measured: {} }) : null; if (x) { v[f.key] = x.v; from.push(`${f.label.toLowerCase()} ${x.why}`); } }
      if (from.length) s = { why: `Fills ${from.join(', ')}`, v };
      else { const p = ctx.selection.find(q => def.keywords.some(k => k.toLowerCase() === q.type.toLowerCase())); if (p) s = { why: `${p.id} selected`, parts: [p.id] }; }
    }
    if (s) out.push({ def, s });
  }
  return out;
}

/* ---------------------------------------------------------------- running a button */
/** The visible sheet in grid units, a little inside the edges. */
function viewRect(): [number, number, number, number] | null {
  const v = C.view.peek(), vp = C.viewport.peek(), sc = v.zoom * 20;
  if (!vp.w || !vp.h || !sc) return null;
  const hw = vp.w / 2 / sc, hh = vp.h / 2 / sc;
  return [v.cx - hw * 0.92, v.cy - hh * 0.88, v.cx + hw * 0.92, v.cy + hh * 0.88];
}
const UNIT: Record<string, string> = { r: 'Ω', c: 'F', l: 'H', v: 'V', i: 'A', freq: 'Hz' };

export async function runAction(def: CalcDef, action: CalcAction, s: CalcState, r: Solved): Promise<boolean> {
  const ctx = currentContext();
  const before = C.doc.peek();
  let p;
  try { p = prepare(before, def, action, s, r, ctx, viewRect()); }
  catch (e) { showToast(`${def.title}: ${e instanceof Error ? e.message : String(e)}`, 6000); return false; }
  if (!p.ops.length) { showToast(uiText("Nothing to do with these values."), 3500); return false; }
  const label = labelOf(action, s, ctx);
  // the result shows on its own: in a circuit that has probes already, the calculator's probes get a scope pane of their own
  const pane = scopesShown.peek(), ops = ownScopePane(before, p.ops, pane), ours = probeLabels(ops);
  const res = C.applyOps(ops, 'user', { summary: `${def.title}: ${label}` });
  if (res === null) {
    const d = docDiags.peek().filter(x => x.code === 'E_OP').pop();
    showToast(uiText("The calculator's edit was refused{1}", d ? `: ${d.message.replace(/^Edit rejected \(user\): /, '')}` : '.'), 8000);
    return false;
  }
  closeDialog();
  if (p.places) {
    C.select(p.added);
    const pts = C.doc.peek().parts.filter(q => p!.added.includes(q.id)).flatMap(q => q.pins);
    if (!p.inView && pts.length) {
      const cx = pts.reduce((a, q) => a + q[0], 0) / pts.length, cy = pts.reduce((a, q) => a + q[1], 0) / pts.length;
      C.viewSet(C.view.peek().zoom, [cx, cy]);
    }
  }
  const o = p.open;
  let note = o?.note;
  if (!note) {
    const sets = (p.ops as any[]).filter(x => x.op === 'set' && x.id !== '$doc');
    if (sets.length) note = `Set ${sets.map(x => `${x.id} to ${typeof x.value === 'number' ? eng(x.value, UNIT[x.key] ?? '') : String(x.value)}`).join(', ')}.`;
    else if (p.places) note = `Placed ${p.added.filter(id => !/^GND/.test(id)).join(', ')}.`;
  }
  if (ours.length && before.probes.length) activeScope.value = pane;
  if (o?.view) viewMode.value = o.view;
  if (o?.live) sim.play();
  if (note) showToast(note, 7000);
  if (o?.analysis) {
    const kind = o.analysis.kind as any;
    analysisKind.value = kind;
    // the plot shows the calculator's traces: the circuit's other probes are hidden in this view (shown again from the
    // legend, never deleted), "All signals" is off, and the y axis fits what is left
    if (ours.length) {
      setOv(kind, { hidden: hiddenFor(C.root.peek().probes.map(q => q.label), ours, ovOf(kind).hidden) });
      if (showAllSignals.peek()) setShowAll(false);
    }
    if (o.view === 'schematic' || !o.view) viewMode.value = 'split';
    await runCurrentAnalysis();
    anFitYNow.value++;
  }
  return true;
}
