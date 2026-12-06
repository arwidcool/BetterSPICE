import { uiText, tr } from '@/locales/language';
// The calculator window (Tools > Calculators): the list on the left grouped
// Circuit / Parts / PCB / Units with a search, the calculator in the middle (title, blurb, tabs and pill choices,
// fields with unit menus and SOLVE / SOLVED chips, the formulas with real fractions, the headline results, the visuals,
// the buttons and notes) and related calculators on the right. It renders any CalcDef the same way.
import { Component, Fragment } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { signal } from '@preact/signals';
import { closeDialog, showToast } from '@/state/ui';
import { hotkeyOf } from '@/shell/commands';
import * as C from '@/state/circuit';
import { eng, parseEng } from '@/shell/format';
import { CALCS } from './defs/index';
import type { AdvView, CalcContext, CalcDef, CalcOpen, CalcState, Field, Formula, Output, Solved, Visual } from './types';
import type { Op as EditOp } from '../editor/docops';
import { calcId, calcVersion, byId, stateOf, setState, resetState, unitOf, setUnit, visible, openPicker, openCalc, viewOf, setView, calcFull, setFull, advOf, setAdv, resetAdv } from './state';
import './adv/adv.css';
import { currentContext, fromValue, measuredVersion, runAction, watchMeasured } from './run';
import { labelOf, openOf } from './prep';
import { fieldValue } from './lib/num';
import { VisualView } from './Visuals';
import './calc.css';

export const GROUPS = ['Circuit', 'Parts', 'PCB', 'Units'] as const;
export function CalcIcon({ def, size = 18, calc }: { def?: CalcDef; size?: number; calc?: boolean }) {
  const inner = calc || !def ? '<rect x="6" y="3" width="18" height="24"/><path d="M9 7h12v5H9zM10 16h2M14 16h2M18 16h2M10 20h2M14 20h2M18 20h2M10 24h2M14 24h2M18 24h2"/>' : def.icon;
  return <svg class="calc-ico" width={size} height={size} viewBox="0 0 30 30" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="square" aria-hidden="true" dangerouslySetInnerHTML={{ __html: inner }} />;
}
/** a label shown in capitals: the micro sign must stay one (capitalised it becomes a Greek capital mu, an M, and "dBµV" reads "DBMV") */
const Caps = ({ s }: { s: string }) => <>{s.split('µ').map((t, i) => <Fragment key={i}>{i > 0 && <span class="mu">µ</span>}{t}</Fragment>)}</>;
const Html = ({ s }: { s: string }) => <span dangerouslySetInnerHTML={{ __html: s }} />;
/** what a calculator search finds: every word in the title, blurb or keywords */
export function matches(d: CalcDef, q: string): boolean {
  const t = `${d.title} ${d.blurb} ${d.keywords.join(' ')} ${d.group}`.toLowerCase();
  return q.toLowerCase().split(/\s+/).filter(Boolean).every(w => t.includes(w));
}
const fmtIn = (x: number) => (isFinite(x) ? String(+x.toPrecision(4)) : '');
export function fmtOut(o: Output): string {
  if (o.text) return o.text;
  if (!isFinite(o.value)) return '–';
  if (!o.unit) return String(+o.value.toPrecision(o.digits ?? 3));
  return eng(o.value, o.unit, o.digits ?? 3);
}

/* ---------------------------------------------------------------- one field */
function FieldRow({ def, f, s, solved, ctxVer }: { def: CalcDef; f: Field; s: CalcState; solved: Solved; ctxVer: number }) {
  const isSolved = s.solve === f.key && !!f.solvable;
  const v = isSolved ? solved.v[f.key] : s.v[f.key];
  const [draft, setDraft] = useState<string | null>(null);
  /** the unit the field had when editing began: the automatic unit follows the value, so without this "2000" typed in a kHz
   *  field turns into MHz after the fourth digit and the number is read in the new unit */
  const locked = useRef(0);
  const mult = draft !== null && locked.current ? locked.current : unitOf(def, f, v);
  /** the text the field showed when it got focus: a field left as it was keeps its exact value (the text is rounded to 4 digits) */
  const shown = useRef('');
  /** the value the field had when it got focus: text that is not a number (or left as it was, or emptied) puts it back,
   *  so a rejected "1,5" or "3V3" in a resistor field does not leave the 1 or 3 typed on the way in place (hunt HN3) */
  const start = useRef(NaN);
  const from = useMemo(() => fromValue(f, currentContext()), [f, ctxVer]);
  const bad = isFinite(v) && ((f.min !== undefined && v < f.min) || (f.max !== undefined && v > f.max));
  const commit = (text: string) => {
    const t = text.trim();
    if (isSolved) return;
    const restore = () => { if (!Number.isNaN(start.current) && s.v[f.key] !== start.current) setState(def, { ...s, v: { ...s.v, [f.key]: start.current } }); };
    if (!t || t === shown.current) { restore(); return; }
    // "4.7k" carries its own prefix, "470Ω" its own unit: the value in the base unit whatever the menu says (num.ts)
    const { si, own, menu } = fieldValue(t, f.unit, f.units, mult, parseEng);
    if (!isFinite(si)) { restore(); return; }
    setState(def, { ...s, v: { ...s.v, [f.key]: si } });
    if (menu !== undefined) setUnit(def, f.key, menu);
    else if (own && f.units?.length) { const u = [...f.units].sort((a, b) => a[1] - b[1]).filter((q, i) => i === 0 || Math.abs(si) >= q[1] * 0.9995).pop(); if (u) setUnit(def, f.key, u[1]); }
  };
  const id = `calc-f-${def.id}-${f.key}`;
  return (
    <div class={'calc-field' + (isSolved ? ' solved' : '') + (bad ? ' bad' : '')}>
      <div class="calc-fh">
        <label class="calc-lbl" for={id}><Caps s={tr(f.label)} /></label>
        {from && !isSolved && <button class="calc-from" title={uiText("Use {1} {2}", eng(from.v, f.unit), from.why)} onClick={() => { setState(def, { ...s, v: { ...s.v, [f.key]: from.v } }); setUnit(def, f.key, 0); }}>{from.why}</button>}
        {f.solvable && <button class="calc-solve" aria-pressed={isSolved} title={isSolved ? uiText("This value is worked out from the others") : uiText("Work this value out from the others")} onClick={() => setState(def, { ...s, v: isSolved ? s.v : { ...s.v, [s.solve ?? '']: solved.v[s.solve ?? ''] ?? s.v[s.solve ?? ''] }, solve: f.key })}>{isSolved ? 'SOLVED' : 'SOLVE'}</button>}
      </div>
      <div class="calc-in">
        <input id={id} class="input" inputMode="decimal" spellcheck={false} readOnly={isSolved} aria-invalid={bad || undefined}
          value={draft ?? fmtIn(v / mult)}
          onFocus={e => { if (!isSolved) { start.current = v; locked.current = unitOf(def, f, v); shown.current = fmtIn(v / mult); setDraft(shown.current); (e.currentTarget as HTMLInputElement).select(); } }}
          onInput={e => { const t = (e.currentTarget as HTMLInputElement).value; setDraft(t); const { si } = fieldValue(t, f.unit, f.units, mult, parseEng); if (isFinite(si) && !/[a-zA-Zµ]$/.test(t.trim())) setState(def, { ...s, v: { ...s.v, [f.key]: si } }); }}
          onBlur={e => { commit((e.currentTarget as HTMLInputElement).value); setDraft(null); locked.current = 0; }}
          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); commit((e.currentTarget as HTMLInputElement).value); setDraft(null); locked.current = 0; (e.currentTarget as HTMLInputElement).blur(); } }} />
        {f.units?.length ? (
          <select class="calc-unit" aria-label={uiText("{1} unit", f.label)} value={String(mult)} onChange={e => setUnit(def, f.key, +(e.currentTarget as HTMLSelectElement).value)}>
            {f.units.map(([l, m]) => <option key={l} value={String(m)}>{l}</option>)}
          </select>
        ) : <span class="calc-unit fixed">{f.unit || ' '}</span>}
      </div>
      {f.note && <div class="calc-fnote">{f.note}</div>}
    </div>
  );
}

function Pills({ def, s, ch }: { def: CalcDef; s: CalcState; ch: NonNullable<CalcDef['choices']>[number] }) {
  const pick = (val: string) => {
    if ((s.c[ch.key] ?? ch.value) === val) return;
    const c = { ...s.c, [ch.key]: val }, dv = ch.defaults?.(c) ?? {};
    const v = { ...s.v };
    for (const [k, x] of Object.entries(dv)) if (typeof x === 'number' && isFinite(x)) { v[k] = x; setUnit(def, k, 0); }
    setState(def, { ...s, c, v });
  };
  return (
    <div class="calc-choice">
      <div class="calc-lbl">{tr(ch.label)}</div>
      <div class="calc-pills" role="radiogroup" aria-label={tr(ch.label)}>
        {ch.options.map(o => <button key={o.value} role="radio" aria-checked={(s.c[ch.key] ?? ch.value) === o.value} class={(s.c[ch.key] ?? ch.value) === o.value ? 'on' : ''} onClick={() => pick(o.value)}>{tr(o.label)}</button>)}
      </div>
    </div>
  );
}

function FormulaBox({ f }: { f: { title: string; items: Formula[] } }) {
  return (
    <div class="calc-card">
      <div class="calc-lbl calc-ftitle" dangerouslySetInnerHTML={{ __html: f.title }} />
      <div class="calc-formula">
        {f.items.map((x, i) => 'text' in x ? <Html key={i} s={x.text} /> : (
          <span key={i}><Html s={x.lhs} /> = {x.den ? <span class="frac"><Html s={x.num} /><Html s={x.den} /></span> : <Html s={x.num} />}</span>
        ))}
      </div>
    </div>
  );
}

/** schematic-like cells first, plots beside them; a table right after a drawing goes into its card when a plot is there.
 *  A drawing pairs with the plot or table after it (side by side); every other cell takes the whole row, so two plots
 *  never share a row (their text would shrink). */
function layout(vs: Visual[]): { cell: Visual[]; wide: boolean }[] {
  const cells: Visual[][] = [];
  const hasPlot = vs.some(v => v.kind === 'bode' || v.kind === 'xy');
  for (const v of vs) {
    const last = cells[cells.length - 1];
    if (v.kind === 'table' && hasPlot && last && ['schematic', 'pcb', 'svg'].includes(last[0].kind) && last.length === 1) last.push(v);
    else cells.push([v]);
  }
  const rank = (c: Visual[]) => (c[0].kind === 'table' ? 2 : c[0].kind === 'bode' || c[0].kind === 'xy' ? 1 : 0);
  const sorted = cells.map((c, i) => ({ c, i })).sort((a, b) => rank(a.c) - rank(b.c) || a.i - b.i).map(x => x.c);
  const out: { cell: Visual[]; wide: boolean }[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const c = sorted[i], n = sorted[i + 1];
    if (rank(c) === 0 && n && rank(n) > 0) { out.push({ cell: c, wide: false }, { cell: n, wide: false }); i++; }
    else out.push({ cell: c, wide: true });
  }
  return out;
}

/* ---------------------------------------------------------------- title row, Simple | Advanced (0.8.1) */
/** The Simple | Advanced switch: two big buttons next to the title (owner 2026-11-17: prominent, looks like buttons). */
function ViewSwitch({ def }: { def: CalcDef }) {
  if (!def.advanced) return null;
  const v = viewOf(def);
  return (
    <div class="calc-viewsw" role="group" aria-label={uiText("View")}>
      <button aria-pressed={v === 'simple'} class={v === 'simple' ? 'on' : ''} onClick={() => setView(def, 'simple')} title={tr("Today's calculator: the main values and one result set")}>{tr("Simple")}</button>
      <button aria-pressed={v === 'advanced'} class={v === 'advanced' ? 'on' : ''} onClick={() => setView(def, 'advanced')} title={tr("Corners, checks, parts, plots and the library pickers")}>{tr("Advanced")}</button>
    </div>
  );
}
function CalcHead({ def, right }: { def: CalcDef; right?: any }) {
  return (
    <div class="calc-head">
      <div class="calc-bigico"><CalcIcon def={def} size={30} /></div>
      <h2>{tr(def.title)}</h2>
      <ViewSwitch def={def} />
      {right}
    </div>
  );
}

/** A phone or a window narrower than 820 px: the calculator already fills it and the list is hidden, so there is no
 *  full screen (its side-by-side sections cannot fit; they drew over each other) and the window layout is used. */
const narrowMq = typeof matchMedia === 'function' ? matchMedia('(max-width: 820px)') : null;
const narrow = signal(!!narrowMq?.matches);
narrowMq?.addEventListener?.('change', e => { narrow.value = e.matches; });
const fullNow = () => calcFull.value && !narrow.value;

/* ---------------------------------------------------------------- Advanced view */
const loaded = new Map<string, AdvView>();
function AdvHost({ def }: { def: CalcDef }) {
  calcVersion.value;
  const full = fullNow();
  const [View, setV] = useState<AdvView | null>(() => loaded.get(def.id) ?? null);
  const [err, setErr] = useState('');
  useEffect(() => {
    if (View || !def.advanced) return;
    let live = true;
    def.advanced.load().then(m => { loaded.set(def.id, m.default); if (live) setV(() => m.default); }, e => live && setErr(e instanceof Error ? e.message : String(e)));
    return () => { live = false; };
  }, [def.id]);
  const ver = measuredVersion.value;
  const ctx = useMemo(() => currentContext(), [ver, C.selection.value]);
  const a = advOf(def);
  const Head = useMemo(() => (p: { right?: any }) => <CalcHead def={def} right={p.right} />, [def]);
  const place = async (label: string, ops: (c: CalcContext) => EditOp[], open?: CalcOpen) => {
    await runAction(def, { id: 'adv', label, ops: (_s, _r, c) => ops(c), open }, stateOf(def), { v: {}, outputs: [] });
  };
  if (err) return <><Head /><p class="calc-warn">{tr("The Advanced view could not load:")} {err}</p></>;
  if (!View) return <><Head /><p class="calc-load">{tr("Loading the Advanced view…")}</p></>;
  // a view that throws on odd input (0 Hz, 4700 dBm...) stops inside the calculator, not the whole window: the message shows
  // until a value changes, then the view is tried again
  return (
    <AdvBoundary ver={calcVersion.value} fallback={err => <><Head /><p class="calc-warn">{tr("The Advanced view cannot work these values out (")}{err}{uiText("). Change a value or") + " "}<button class="btn2 sm" onClick={() => resetAdv(def)}>{tr("reset the Advanced values")}</button>.</p></>}>
      <View def={def} a={a} set={p => setAdv(def, p)} reset={() => resetAdv(def)} full={full} ctx={ctx} place={place} Head={Head} />
    </AdvBoundary>
  );
}
class AdvBoundary extends Component<{ ver: number; fallback: (err: string) => any; children?: any }, { err: string }> {
  state = { err: '' };
  private errVer = -1;
  static getDerivedStateFromError(e: unknown) { return { err: e instanceof Error ? e.message : String(e) }; }
  componentDidCatch(e: unknown) { console.error(e); this.errVer = this.props.ver; }
  componentDidUpdate() { if (this.state.err && this.props.ver !== this.errVer) this.setState({ err: '' }); }
  render() { return this.state.err ? this.props.fallback(this.state.err) : this.props.children; }
}

/** Values a drawing cannot be built from: not a number, negative where the field starts at 0 or above, or more than a thousand times
 *  past its top. They are named in the window instead of drawn (a negative trace width drew a rect of negative height and a
 *  path of "-Infinity", with console errors; BRK-07). A value merely outside min .. max is still worked out, the field shows it in red. */
export function inputProblems(def: CalcDef, s: CalcState): string[] {
  const out: string[] = [];
  for (const f of def.fields) {
    if (!visible(f, s)) continue;
    const v = s.v[f.key];
    if (typeof v !== 'number') continue;
    if (!isFinite(v)) out.push(`${f.label} is not a number`);
    else if (f.min !== undefined && f.min >= 0 && v < 0) out.push(`${f.label} cannot be negative`);
    else if (f.max !== undefined && f.max > 0 && Math.abs(v) > f.max * 1000) out.push(`${f.label} is far too large`);
  }
  return out;
}

/* ---------------------------------------------------------------- one calculator */
function CalcView({ def }: { def: CalcDef }) {
  calcVersion.value;
  const ver = measuredVersion.value;
  const s = stateOf(def);
  const solved = useMemo(() => { try { return def.solve(s); } catch (e) { return { v: s.v, outputs: [], warnings: [`Cannot work this out: ${e instanceof Error ? e.message : String(e)}`] } as Solved; } }, [def, JSON.stringify(s)]);
  const ctx = useMemo(() => currentContext(), [ver, C.selection.value]);
  const problems = inputProblems(def, s);
  const visuals = useMemo(() => { if (problems.length) return []; try { return def.visuals?.(s, solved) ?? []; } catch (e) { console.error(e); return []; } }, [solved, problems.length]);
  const formulas = def.formulas?.(s);
  const tabs = def.choices?.find(c => c.key === 'tab' && visible(c, s));
  const [busy, setBusy] = useState(false);
  const acts = (def.actions ?? []).filter(a => { try { return !a.when || a.when(s, ctx); } catch { return false; } });
  const checked = acts.some(a => { try { const o = openOf(a, s, solved, ctx); return !!(o?.analysis || o?.live); } catch { return false; } });
  const copy = () => {
    const lines = [def.title, ...def.fields.filter(f => visible(f, s)).map(f => `${f.label}: ${eng(solved.v[f.key] ?? s.v[f.key], f.unit, 5).replace(/⁠/g, '')}${s.solve === f.key ? ' (solved)' : ''}`), ...solved.outputs.map(o => `${o.label}: ${fmtOut(o).replace(/⁠/g, '')}`)];
    navigator.clipboard?.writeText(lines.join('\n')).then(() => showToast(uiText("Copied the values."), 2500), () => showToast(uiText("Could not copy to the clipboard."), 4000));
  };
  const run = async (a: NonNullable<CalcDef['actions']>[number]) => { if (busy) return; setBusy(true); try { await runAction(def, a, s, solved); } finally { setBusy(false); } };
  const cells = layout(visuals);
  return (
    <section class="calc-view" aria-label={tr(def.title)}>
      <CalcHead def={def} right={checked && <span class="calc-chip"><i />{tr("Results checked by the simulator")}</span>} />
      <p class="calc-sub">{def.blurb}</p>
      {tabs && <div class="calc-tabs" role="tablist">{tabs.options.map(o => <button key={o.value} role="tab" aria-selected={(s.c.tab ?? tabs.value) === o.value} class={(s.c.tab ?? tabs.value) === o.value ? 'on' : ''} onClick={() => { if ((s.c.tab ?? tabs.value) === o.value) return; const c = { ...s.c, tab: o.value }, dv = tabs.defaults?.(c) ?? {}, v = { ...s.v }; for (const [k, x] of Object.entries(dv)) if (typeof x === 'number' && isFinite(x)) { v[k] = x; setUnit(def, k, 0); } setState(def, { ...s, c, v }); }}>{tr(o.label)}</button>)}</div>}
      <div class="calc-grid">
        <div class="calc-card calc-inputs">
          {(def.choices ?? []).filter(c => c.key !== 'tab' && visible(c, s)).map(c => <Pills key={c.key} def={def} s={s} ch={c} />)}
          {def.fields.filter(f => visible(f, s)).map(f => <FieldRow key={f.key} def={def} f={f} s={s} solved={solved} ctxVer={ver + C.selection.value.length} />)}
          <button class="calc-reset" onClick={() => resetState(def)}>{tr("Reset to the defaults")}</button>
        </div>
        <div class="calc-out">
          {formulas && <FormulaBox f={formulas} />}
          {solved.outputs.length > 0 && <div class="calc-res">{solved.outputs.map((o, i) => <div key={i}><div class="k" title={tr(o.label)}><Caps s={tr(o.label)} /></div><div class={'v' + (o.accent ? ' a' : '')}>{fmtOut(o)}</div></div>)}{Array.from({ length: (4 - solved.outputs.length % 4) % 4 }, (_, i) => <div key={'f' + i} aria-hidden="true" />)}</div>}
          {problems.length > 0 && <p class="calc-warn" role="alert">{tr("Check the input:")} {problems.join(', ')}{uiText(". The drawing and the buttons wait for a usable value.")}</p>}
          {(solved.warnings ?? []).map((w, i) => <p key={'w' + i} class="calc-warn">{w}</p>)}
          {(solved.notes ?? []).map((w, i) => <p key={'n' + i} class="calc-note">{w}</p>)}
        </div>
      </div>
      <div class="calc-below">
      {cells.length > 0 && (
        <div class="calc-vis">
          {cells.map(({ cell, wide }, i) => (
            <div key={i} class={'calc-card' + (wide ? ' wide' : '') + (cell[0].kind === 'bode' || cell[0].kind === 'xy' ? ' plot' : '')}>
              {cell.map((v, k) => <Fragment key={k}><div class="calc-lbl">{v.title ?? ''}</div><VisualView v={v} wide={wide} /></Fragment>)}
            </div>
          ))}
        </div>
      )}
      <div class="calc-actions">
        {acts.map(a => <button key={a.id} class={'btn2' + (a.primary ? ' pri' : '')} disabled={busy || problems.length > 0} onClick={() => run(a)}>{labelOf(a, s, ctx)}</button>)}
        <button class="btn2" onClick={copy}>{tr("Copy values")}</button>
      </div>
      {acts.length > 0 && <p class="calc-note">{tr("The buttons place the circuit at a free spot in view, drawn with library symbols and wires, with a source and probes, as one step you can undo. Apply writes the values into the parts you selected.")}</p>}
      {def.source && <p class="calc-src">{def.source}</p>}
      </div>
    </section>
  );
}

function Overview() {
  return (
    <section class="calc-view" aria-label={tr("All calculators")}>
      <div class="calc-head"><div class="calc-bigico"><CalcIcon calc size={30} /></div><h2>{tr("All calculators")}</h2></div>
      <p class="calc-sub">{tr("Each one is built for the simulator: values come in from the selected part or a measured signal, and results go back as part values or a placed circuit with the analysis that checks it.")}</p>
      {GROUPS.map(g => CALCS.some(d => d.group === g) && (
        <Fragment key={g}>
          <div class="calc-grp">{g}</div>
          <div class="calc-cards">{CALCS.filter(d => d.group === g).map(d => <button key={d.id} class="calc-cc" onClick={() => openCalc(d.id)}><span class="t"><CalcIcon def={d} size={26} />{tr(d.title)}</span><span class="p">{tr(d.blurb)}</span></button>)}</div>
        </Fragment>
      ))}
    </section>
  );
}

export function CalcWindow() {
  const id = calcId.value;
  const def = byId(id);
  const [q, setQ] = useState('');
  const main = useRef<HTMLDivElement>(null);
  useEffect(() => watchMeasured(), []);
  useEffect(() => { main.current?.scrollTo?.({ top: 0 }); }, [id]);
  // the numbers of a calculator can be NaN or infinite for values that mean nothing (0 Ω, 0 Hz, 4700 dBm): the text never shows the words, a dash stands in
  // (an Advanced view redraws by itself without this window rendering again, so this also watches the text: the first scan found
  // "duty range NaN to NaN %" in the advanced Buck stage with a negative value kept from the simple view)
  useLayoutEffect(() => {
    const el = main.current; if (!el) return;
    const dash = () => {
      const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let n = w.nextNode() as Text | null; n; n = w.nextNode() as Text | null) if (/NaN|Infinity/.test(n.data)) n.data = n.data.replace(/-?Infinity|NaN/g, '–');
    };
    dash();
    const mo = new MutationObserver(dash);
    mo.observe(el, { subtree: true, childList: true, characterData: true });
    return () => mo.disconnect();
  });
  // F11 switches between the window and full screen while the calculators are open
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'F11') { e.preventDefault(); e.stopPropagation(); setFull(!calcFull.peek()); } };
    window.addEventListener('keydown', k, true);
    return () => window.removeEventListener('keydown', k, true);
  }, []);
  const full = fullNow();
  calcVersion.value;
  const adv = !!def && viewOf(def) === 'advanced';
  const list = CALCS.filter(d => !q.trim() || matches(d, q));
  const related = def ? (def.related ?? []).map(byId).filter((d): d is CalcDef => !!d) : [];
  return (
    <div class="backdrop" onMouseDown={e => { if (e.target === e.currentTarget) closeDialog(); }}>
      <div class={'dlg calc-win' + (full ? ' full' : '') + (adv ? ' adv-on' : '')} role="dialog" aria-label={tr("Calculators")}>
        <div class="calc-bar">
          <span class="calc-crumbs">{uiText("Tools › Calculators ›") + " "}<b>{def?.title ?? uiText("All")}</b></span>
          <button class="calc-hk" title={uiText("Find a calculator{1}", hotkeyOf('tools.calc') ? ` (${hotkeyOf('tools.calc')})` : '')} onClick={() => openPicker('calc')}>{tr("Find a calculator")}{hotkeyOf('tools.calc').split('+').filter(Boolean).map(k => <kbd key={k}>{k}</kbd>)}</button>
          {!narrow.value && <button class={'calc-fs' + (full ? ' on' : '')} aria-pressed={full} title={full ? uiText("Back to the window (F11)") : uiText("Full screen: every section at once (F11)")} onClick={() => setFull(!full)}>
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">{full ? <path d="M6 2v4H2M10 2v4h4M6 14v-4H2M10 14v-4h4" /> : <path d="M2 6V2h4M14 6V2h-4M2 10v4h4M14 10v4h-4" />}</svg>
            {full ? uiText("Window") : uiText("Full screen")}<kbd>F11</kbd>
          </button>}
          <button class="btn2 sm" onClick={closeDialog}>{tr("Close")}</button>
        </div>
        <div class="calc-body">
          <nav class="calc-side" aria-label={tr("Calculators")}>
            <input class="input calc-search" type="search" placeholder={tr("Search calculators")} aria-label={tr("Search calculators")} value={q} onInput={e => setQ((e.currentTarget as HTMLInputElement).value)}
              onKeyDown={e => { if (e.key === 'Enter' && list[0]) { e.preventDefault(); openCalc(list[0].id); } }} />
            {GROUPS.map(g => list.some(d => d.group === g) && (
              <Fragment key={g}>
                <div class="calc-grp">{g}</div>
                {list.filter(d => d.group === g).map(d => <button key={d.id} class={'calc-item' + (d.id === id ? ' on' : '')} aria-current={d.id === id || undefined} title={tr(d.blurb)} onClick={() => openCalc(d.id)}><CalcIcon def={d} /><span>{tr(d.title)}</span></button>)}
              </Fragment>
            ))}
            {!q.trim() && <button class={'calc-item' + (id === 'all' ? ' on' : '')} onClick={() => openCalc('all')}><CalcIcon calc /><span>{tr("All calculators")}</span></button>}
            {!list.length && <p class="calc-none">{uiText("No calculator matches. Try filter, LED, via or dB.")}</p>}
          </nav>
          <div class={'calc-main' + (adv ? ' advanced' : '')} ref={main}>{def ? (adv ? <AdvHost key={def.id} def={def} /> : <AdvBoundary key={def.id} ver={calcVersion.value} fallback={err => <p class="calc-warn">{tr("This calculator cannot work these values out (")}{err}{uiText("). Change a value or") + " "}<button class="btn2 sm" onClick={() => resetState(def)}>{tr("reset the values")}</button>.</p>}><CalcView def={def} /></AdvBoundary>) : <Overview />}</div>
          <aside class="calc-rail">
            <div class="calc-lbl">{uiText("Related")}</div>
            {related.map(d => <button key={d.id} class="calc-rel" onClick={() => openCalc(d.id)}><CalcIcon def={d} size={30} /><span>{tr(d.title)}</span></button>)}
            <button class="calc-rel" onClick={() => openCalc('all')}><CalcIcon calc size={30} /><span>{tr("See all calculators")}</span></button>
            <p class="calc-note">{tr("Open with")} {hotkeyOf('tools.calc').replace(/\+/g, ' ') || uiText("the Tools menu")}, Tools &gt; Calculators, Ctrl K then "calculator", or right-click a part &gt; Calculate.</p>
          </aside>
        </div>
      </div>
    </div>
  );
}
