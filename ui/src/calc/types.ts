// Calculators (Tools > Calculators): the contract every calculator follows.
// A calculator is a pure description (CalcDef): fields, how to solve them, the formulas to show, what to draw and
// what its buttons do to the circuit. The window (ui/src/calc/CalcWindow.tsx) renders any CalcDef the same way, so a
// calculator file holds math and pictures only, and is tested without a browser.
// Layout: filter and trace calculators, result windows.
import type { Op as EditOp } from '../editor/docops';

/** A unit choice for a field: label shown, multiplier to SI. */
export type UnitChoice = [label: string, mult: number];

export interface Field {
  key: string;
  label: string;
  /** SI unit symbol of the stored value ('Ω', 'F', 'Hz', 'A', '°C', 'mm', ''…); the stored value is always SI */
  unit: string;
  /** unit dropdown; absent: a fixed unit (unit) */
  units?: UnitChoice[];
  /** default in SI */
  value: number;
  /** this field can be the one that is solved from the others ("SOLVE" chip); the def's solve() handles it */
  solvable?: boolean;
  /** shown only when this returns true (e.g. inductance only for RL) */
  when?: (s: CalcState) => boolean;
  min?: number; max?: number;
  /** a value can come from the circuit: 'part:C' = the selected part's capacitance, 'signal:I' = a wire's current, ... */
  from?: string;
  note?: string;
}

/** A row of pill choices (configuration, order, layer...). */
export interface Choice {
  key: string;
  label: string;
  options: { value: string; label: string }[];
  value: string;
  when?: (s: CalcState) => boolean;
  /** field values to start from when the user switches this choice (Buck -> Boost swaps the voltages): applied on the
   *  switch, over the current values; the fields keep what the user typed otherwise */
  defaults?: (c: Record<string, string>) => Partial<Record<string, number>>;
}

export interface CalcState {
  /** SI values by field key */
  v: Record<string, number>;
  /** choice values by choice key (tabs included under key 'tab') */
  c: Record<string, string>;
  /** the solvable field the user marked to be solved, if any */
  solve?: string;
}

/** One shown result. accent: the headline value (orange). text: shown instead of the formatted value (mm / mil, two
 *  values in one tile); value is then only used for copying when it is SI. */
export interface Output { label: string; value: number; unit: string; accent?: boolean; digits?: number; text?: string }

export interface Solved {
  /** the full state after solving (the solved field filled in) */
  v: Record<string, number>;
  outputs: Output[];
  /** plain-language warnings (out of range, beyond the formula's validity, ...) */
  warnings?: string[];
  /** plain-language notes that are no warning (how a value was found, what a result means), shown under the results */
  notes?: string[];
  /** anything the visuals / actions need (element lists, transfer function, ...) */
  extra?: any;
}

/** Formula box: each entry renders as `lhs = num / den` (den absent: no fraction) or as plain text. The strings may hold
 *  `<sub>`, `<sup>` and `<i>` markup (f<sub>c</sub>). */
export type Formula = { lhs: string; num: string; den?: string } | { text: string };

/** What to draw. The window renders each kind; 'svg' is free drawing (viewBox 0 0 w h, BetterSPICE colours). In the
 *  SVG kinds colours may be `var(--token)` (tokens.css) or the dark-theme hex colours of the mockup (#FF6B00, #888,
 *  #6E6E6E, #D0D0D0, #FFE14D, #22C55E, #3B82F6, #fff, #2A2A2A ...): the window maps those to the tokens, so a drawing
 *  follows the light theme. Text is drawn in Barlow whatever font-family it names. */
export type Visual =
  | { kind: 'bode'; title?: string; fStart: number; fStop: number; /** complex transfer at f (re, im), normalised */ h: (f: number) => [number, number]; markers?: { f: number; label: string }[]; minDb?: number }
  | { kind: 'xy'; title?: string; xLabel: string; yLabel: string; logX?: boolean; logY?: boolean; series: { name: string; pts: [number, number][]; color?: string }[]; markers?: { x: number; y?: number; label: string }[] }
  | { kind: 'schematic'; title?: string; svg: string; w: number; h: number }
  /** schematic, pcb, svg: `svg` is the INNER markup, without an <svg> element; the window wraps it in viewBox 0 0 w h */
  | { kind: 'pcb'; title?: string; svg: string; w: number; h: number }
  | { kind: 'svg'; title?: string; svg: string; w: number; h: number }
  | { kind: 'table'; title?: string; head: string[]; rows: (string | number)[][]; highlight?: number };

/** What a button does. The window runs it, then opens `open` (the views the result belongs in). */
export interface CalcAction {
  id: string;
  /** a text, or one made from the state and the selection ("Apply to selected parts (R3, C7)") */
  label: string | ((s: CalcState, ctx: CalcContext) => string);
  primary?: boolean;
  /** only offered when this holds (e.g. 'apply' needs a selection of the right part types) */
  when?: (s: CalcState, ctx: CalcContext) => boolean;
  /** document edits to apply as ONE undo step. Placed circuits follow the user-facing drawing rules: library symbols,
   *  wires (no label ties), no shorts, clean layout, a source and probes so the result can be seen at once.
   *  The window calls this once with placeAt [0, 0] to measure the circuit, then again with a free spot in view. Part ids,
   *  net label names and probe labels the open circuit already has are renamed (V1 -> V2, OUT -> OUT2) in the ops, in
   *  probe.part, in open.analysis.args.source and in the measurement signals (V(OUT), I(R1)): fixed ids are fine. */
  ops: (s: CalcState, r: Solved, ctx: CalcContext) => EditOp[];
  /** after the edit: open these views, run this analysis, add these measurements (limits from the calculator). A
   *  function gets the state the action runs with (a sweep or limits that follow the design). */
  open?: CalcOpen | ((s: CalcState, r: Solved, ctx: CalcContext) => CalcOpen);
}

/** What the window opens after an action's edit. */
export interface CalcOpen {
  view?: 'schematic' | 'analysis' | 'split';
  /** args: the setup fields as the circuit saves them, in the same undo step: ac {source, fStart, fStop, ppd},
   *  tran {stop, maxStep?, start?}, dc {source, start, stop, step}, op {}. A function gets the state (a stop time that
   *  follows a delay). */
  /** 0.8.1: every kind of the Analysis view (tol = tolerance / Monte Carlo with args {mode, runs, seed, base}, noise
   *  {out, source, fStart, fStop}, step, fft, pz, loop), saved where that view keeps its setup */
  analysis?: { kind: 'ac' | 'tran' | 'op' | 'dc' | 'step' | 'fft' | 'tol' | 'noise' | 'pz' | 'loop'; args: Record<string, any> | ((s: CalcState, r: Solved) => Record<string, any>) };
  /** saved in the circuit (replacing ones of the same name); args are merged in (at, level, low, high, band ...) */
  measurements?: { name: string; kind: string; signal: string; min?: number; max?: number; args?: Record<string, any> }[];
  live?: boolean;
  note?: string;
}

/** Facts from the open circuit the window passes in (selection, a hovered wire's current, ...). */
export interface CalcContext {
  selection: { id: string; type: string; p: Record<string, any> }[];
  /** free spot (grid) to place a new circuit at: the window picks it in view, away from existing parts */
  placeAt: [number, number];
  /** the open sheet's wires: a part put in series on the selected wire keeps its pins off the wires that cross it */
  wires?: number[][];
  /** a measured value offered for a field with `from`: 'signal:I' (RMS current of the selected wire or two-pin part over
   *  the live view while the window is open), 'signal:Irms', 'signal:Ipk', 'part:P' (mean dissipation of the selected
   *  part), 'part:V' (its voltage, RMS) */
  measured?: Record<string, number>;
}

export interface CalcDef {
  id: string;
  title: string;
  group: 'Circuit' | 'Parts' | 'PCB' | 'Units';
  /** line icon, SVG inner markup on a 30 x 30 box, stroke = currentColor */
  icon: string;
  /** one or two sentences under the title */
  blurb: string;
  /** words the calculator search finds it by */
  keywords: string[];
  choices?: Choice[];
  fields: Field[];
  solve: (s: CalcState) => Solved;
  formulas?: (s: CalcState) => { title: string; items: Formula[] };
  visuals?: (s: CalcState, r: Solved) => Visual[];
  actions?: CalcAction[];
  /** ids of related calculators (right rail) */
  related?: string[];
  /** where the method comes from (IPC-2221, Hammerstad-Jensen, datasheet note, ...), shown small under the formulas */
  source?: string;
  /** the field solved when the calculator first opens (default: the last solvable field) */
  solveDefault?: string;
  /** "From your selection" in the picker: what this calculator makes of the selected parts (null: nothing). Without it
   *  the picker fills fields whose `from` is 'part:<key>' from a selected part with that parameter, or offers the
   *  calculator when a selected part's type is one of its keywords. */
  suggest?: (sel: CalcContext['selection']) => CalcSuggestion | null;
  /** the Advanced view (0.8.1): the deep calculator of the design mockup*.html. Without it the calculator has the
   *  Simple view only (the CalcDef above, rendered as before). */
  advanced?: AdvancedDef;
}

/* ---------------------------------------------------------------- Advanced view (0.8.1) */
/** The Advanced view's own state: plain JSON (numbers in SI, strings for choices, nested objects allowed). It is kept
 *  per calculator for the session like the Simple state. */
export type AdvState = Record<string, any>;

/** One value the Simple and the Advanced view share: typed in one, it is the same in the other. `adv` is a dotted path
 *  into the Advanced state ('buck.vinNom', 'ind.l'). Choices link a Simple choice key to an Advanced string path; `map`
 *  translates choice values (Simple value -> Advanced value) where they differ. */
export interface AdvLink { simple: string; adv: string; toAdv?: (x: number, s: CalcState, a: AdvState) => number; toSimple?: (x: number, a: AdvState, s: CalcState) => number }
export interface AdvChoiceLink { simple: string; adv: string; map?: Record<string, string> }

export interface AdvancedDef {
  /** the view, loaded when Advanced is first shown (keeps the window light): import('./adv/<id>/view') */
  load: () => Promise<{ default: AdvView }>;
  /** the Advanced state a calculator starts from */
  defaults: () => AdvState;
  links?: AdvLink[];
  choiceLinks?: AdvChoiceLink[];
}

/** What the window gives an Advanced view. `set` merges a patch (dotted paths allowed: set({ 'ind.l': 4.7e-6 })) and
 *  re-renders; links to the Simple view follow by themselves. `full` is true in full screen. `place` runs a document
 *  edit like a Simple action (one undo step, a free spot in view, renaming, then `open`). */
export interface AdvViewProps {
  def: CalcDef;
  a: AdvState;
  set: (patch: AdvState) => void;
  reset: () => void;
  full: boolean;
  ctx: CalcContext;
  place: (label: string, ops: (ctx: CalcContext) => EditOp[], open?: CalcOpen) => Promise<void>;
  /** the title row (icon, title, the Simple | Advanced switch); `right` goes at its end (the view's head pills) */
  Head: (p: { right?: any }) => any;
}
export type AdvView = (p: AdvViewProps) => any;

/** What a calculator makes of the selection: why (shown in the picker) and the values it opens with. */
export interface CalcSuggestion { why: string; v?: Record<string, number>; c?: Record<string, string>; solve?: string; /** ids shown on the row (default: the selected ids) */ parts?: string[] }

/** Registry: every calculator file adds itself here (ui/src/calc/defs/index.ts imports them all). */
export const CALCS: CalcDef[] = [];
export function register(d: CalcDef) { if (!CALCS.some(x => x.id === d.id)) CALCS.push(guard(d)); }

/** The edge of every calculator: whatever state arrives (a missing, empty or text value, a choice that does not exist,
 *  zero, negative, huge, NaN) never throws or hangs the window. Values that are no numbers take the field's default, an
 *  unknown choice the default choice; a calculator that still cannot work the values out gives no results and a plain
 *  warning, and a result with a value that is not defined says so. The calculator files keep their formulas as they are. */
function guard(d: CalcDef): CalcDef {
  const clean = (s: CalcState): CalcState => {
    const v: Record<string, number> = {}, c: Record<string, string> = {};
    for (const f of d.fields) { const x = (s?.v as any)?.[f.key]; v[f.key] = typeof x === 'number' ? x : f.value; }
    for (const ch of d.choices ?? []) { const x = (s?.c as any)?.[ch.key]; c[ch.key] = typeof x === 'string' && ch.options.some(o => o.value === x) ? x : ch.value; }
    const solve = typeof s?.solve === 'string' && d.fields.some(f => f.key === s.solve) ? s.solve : undefined;
    return { v, c, solve };
  };
  const none = (s: CalcState, why: string): Solved => ({ v: s.v, outputs: [], warnings: [`These values give no result (${why}). Check them: a zero, a negative or a very large value is outside what this calculator can work out.`] });
  const solve0 = d.solve;
  d.solve = (s0: CalcState) => {
    const s = clean(s0);
    let r: Solved;
    try { r = solve0(s); } catch (e) { return none(s, e instanceof Error ? e.message : String(e)); }
    if (!r || !Array.isArray(r.outputs)) return none(s, 'no outputs');
    // a value that is not defined (NaN, infinity) shows a dash, whether the calculator formatted it or not
    const undef = (o: Output) => (o.text ? /NaN|Infinity/.test(o.text) : !Number.isFinite(o.value));
    if (r.outputs.some(undef)) {
      r = { ...r, outputs: r.outputs.map(o => (undef(o) ? { ...o, text: '–' } : o)) };
      if (!(r.warnings?.length)) r = { ...r, warnings: ['Some results are not defined for these values. Check zero, negative or very large inputs.'] };
    }
    return r;
  };
  const formulas0 = d.formulas;
  if (formulas0) d.formulas = (s: CalcState) => { try { return formulas0(clean(s)); } catch { return { title: '', items: [] }; } };
  const visuals0 = d.visuals;
  if (visuals0) d.visuals = (s: CalcState, r: Solved) => { try { return visuals0(clean(s), r).filter(v => !('svg' in v) || !/NaN|Infinity/.test(v.svg)); } catch { return []; } }; // a drawing with a coordinate that is not a number is left out
  const suggest0 = d.suggest;
  if (suggest0) d.suggest = sel => { try { return suggest0(sel); } catch { return null; } };
  d.actions = d.actions?.map(a => {
    const ops0 = a.ops, when0 = a.when, label0 = a.label, open0 = a.open;
    return {
      ...a,
      ops: (s: CalcState, r: Solved, ctx: CalcContext) => { try { return ops0(clean(s), r, ctx); } catch { return []; } },
      when: when0 ? (s: CalcState, ctx: CalcContext) => { try { return when0(clean(s), ctx); } catch { return false; } } : undefined,
      label: typeof label0 === 'function' ? (s: CalcState, ctx: CalcContext) => { try { return label0(clean(s), ctx); } catch { return a.id; } } : label0,
      open: typeof open0 === 'function' ? (s: CalcState, r: Solved, ctx: CalcContext) => { try { return open0(clean(s), r, ctx); } catch { return {}; } } : open0,
    };
  });
  return d;
}
