// The open circuit (.bsc document), selection, undo, and the ONE edit API shared by the UI, hotkeys and AI agents.
// Owned by the editor agent (AG4). Every mutation goes through applyOps() and is recorded in the activity log.
import { signal, computed, batch, effect } from '@preact/signals';
import type { BscDoc, BscLabel, BscPart, BscWire, Diag, Pt } from '../engine/types';
import { buildTopology } from '../engine/topology';
import { joinedNames } from '../editor/wireJoin';
import { pasteOffset, insideBox, clipPoints } from '../editor/centring';
import { applyOp, setDeferNormalize, isPlainAddBatch, normalizeWires, type PlanSpec, pinLabelDirs, cloneOps, freeOffset, sheetFromSubcktOps, syncSheetPins, type DroppedPin, normalizeDoc, checkBounds, selectionPoints, selectionMap, elementIds, mapIds, liveIds, wireId, labelId, probeId, powerId, globalId, portId, graphicId, sheetId, busId, busEntryId, type ChangeKind, type Op, type ClipSrc } from '../editor/docops';
import { bridgeLdoDoc } from '../editor/demo';
import { showToast } from './ui';
import { companion } from '../engine/probepair';
import { resolvePath, replaceAtPath, type SheetRef } from '../editor/flatten';
import { carryPartsAt, carryViewSettings, VIEW_KEYS } from '../editor/sliderKeep';
export type { SheetRef } from '../editor/flatten';
import { defaultVariant, typeInfo } from '../editor/symbols/catalog';

export type { Op, ChangeKind } from '../editor/docops';
export { wireId, labelId, probeId, powerId, globalId, portId, graphicId, sheetId, isWireId, isLabelId, isProbeId, parseWireId, describeIds } from '../editor/docops';

/** 'user' | 'ai:<name>' | 'file' */
export type Author = string;

export interface Activity {
  id: number;
  time: number;
  author: Author;
  summary: string;
  partIds: string[];
  ops: Op[];
}

export interface ChangeEvent {
  ops: Op[];
  author: Author;
  kind: ChangeKind;
  /** the document being viewed (root or a child sheet) */
  doc: BscDoc;
  prev: BscDoc;
  /** the whole hierarchy (root .bsc) after the change */
  root: BscDoc;
  /** sheet path of `doc` ([] = root) */
  path: SheetRef[];
  /** true when produced by undo / redo */
  history?: boolean;
}

/* ------------------------------------------------------------ signals */
export const doc = signal<BscDoc>(bridgeLdoDoc());
/** Root of the hierarchy (what is saved and simulated). Equals `doc` unless a child sheet is open. */
export const root = signal<BscDoc>(doc.peek());
/** Open sheet path: [] = root, [{id: 'S1', name: 'Power'}] = inside sheet S1 (breadcrumb). */
export const sheetPath = signal<SheetRef[]>([]);
/** Selected element ids: part ids, 'w:x1,y1,x2,y2' wires, 'l:name@x,y' labels, 'p:label' probes. */
export const selection = signal<string[]>([]);
/** Derived geometric netlist (nets, junctions, wire trees). */
export const topology = computed(() => buildTopology(doc.value));
/** File name / path of the open document, and whether it has unsaved edits. */
export const filePath = signal<string | null>(null);
export const dirty = signal(false);
/** The root as last opened or saved: undo / redo back to it clears `dirty` (steps restore the same objects). */
let savedRoot: BscDoc | null = null;
/** `savedRoot` plus bookkeeping the user did not edit (ApplyOptions.history false): undo / redo back to it is unedited too.
 *  Kept apart from savedRoot, which must stay what is on disk (fileChangedOnDisk). */
let cleanRoot: BscDoc | null = null;
export const canUndo = signal(false);
export const canRedo = signal(false);
/** Last N activity entries (newest last). AG3's activity panel can read this or subscribe with onActivity. */
export const activity = signal<Activity[]>([]);
/** Diagnostics from the editor side (file parse errors, invalid ops). sim.diags merges these. */
export const docDiags = signal<Diag[]>([]);
/** Parts/points to highlight (diagnostics panel click, activity click). */
export const highlights = signal<{ parts: string[]; points: Pt[]; code?: string } | null>(null);
/** Parts that just changed through reloadDoc (drawn with a fading outline). */
export const flash = signal<{ ids: string[]; until: number } | null>(null);
/** AI pointer drawn on the canvas. `at` in grid units. */
export const aiCursor = signal<{ name: string; at: Pt; action?: string } | null>(null);
/** When true the canvas pans to keep the AI pointer in view (the shell's "Follow AI" toggle). */
export const followAi = signal(true);

/** Shared view: zoom 1 = 20 px per grid unit; center in grid units. The canvas reads and writes it. */
export const view = signal<{ zoom: number; cx: number; cy: number; animate?: boolean }>({ zoom: 1, cx: 30, cy: 10 });
/** Canvas size in CSS px, written by the canvas. */
export const viewport = signal<{ w: number; h: number }>({ w: 0, h: 0 });
/** Bumped by viewFit() so the canvas fits the whole document. */
export const fitRequest = signal(0);

/** Active tool. */
export type Tool =
  | { kind: 'select' }
  | { kind: 'wire' }
  | { kind: 'probe' }
  | { kind: 'label'; name: string }
  | { kind: 'place'; type: string; variant?: string; params?: Record<string, any>; rot: number; mirror: boolean; /** extra part fields (custom symbol: symbol, symPins) */ extra?: Record<string, any>; /** placing a library part: its name for the status line */ label?: string }
  | { kind: 'power'; net: string; style: string; /** volts: a flag that is a source to the main ground */ v?: number }
  | { kind: 'global'; name: string }
  | { kind: 'port'; name: string }
  | { kind: 'graphic'; g: 'text' | 'line' | 'rect' | 'circle' }
  | { kind: 'bus' }
  | { kind: 'busEntry'; dir: 'ne' | 'nw' | 'se' | 'sw' }
  /** click a point of the open sheet and hand it to `onPick` (true: done, the tool goes back to select; false: pick again) */
  | { kind: 'pick'; prompt: string; onPick: (p: Pt) => boolean };
export const tool = signal<Tool>({ kind: 'select' });

/* ------------------------------------------------------------ listeners */
type ActivityCb = (a: Activity) => void;
type ChangeCb = (e: ChangeEvent) => void;
const activityCbs = new Set<ActivityCb>();
const changeCbs = new Set<ChangeCb>();
/** Subscribe to the activity log. Returns an unsubscribe function. */
export function onActivity(cb: ActivityCb): () => void { activityCbs.add(cb); return () => activityCbs.delete(cb); }
/** Subscribe to every document change (op list + author). Used by the live engine and the agent bridge. */
export function onChange(cb: ChangeCb): () => void { changeCbs.add(cb); return () => changeCbs.delete(cb); }

let actSeq = 0;
function record(author: Author, summary: string, partIds: string[], ops: Op[]) {
  const a: Activity = { id: ++actSeq, time: Date.now(), author, summary, partIds, ops };
  const list = activity.peek();
  activity.value = list.length >= 500 ? [...list.slice(-499), a] : [...list, a];
  for (const cb of activityCbs) { try { cb(a); } catch (e) { console.error('onActivity listener failed', e); } }
}
function emit(e: ChangeEvent) {
  for (const cb of changeCbs) { try { cb(e); } catch (err) { console.error('onChange listener failed', err); } }
}

/* ------------------------------------------------------------ undo */
interface Step {
  before: BscDoc; after: BscDoc; path: SheetRef[]; summary: string; merge?: string; time: number;
  /** parts this step renamed (sheet path as ids joined by '/'): a view setting set later follows the part to its old name */
  renames?: { at: string; from: string; to: string }[];
}
/** a history state that differs from `origin` (a state as saved or opened) only in view settings (editor/sliderKeep.ts):
 *  Undo or Redo back to it reads as saved when its view settings are the saved ones again */
const viewOrigin = new WeakMap<BscDoc, BscDoc>();
const keepOrigin = (was: BscDoc, now: BscDoc) => { if (now !== was) viewOrigin.set(now, viewOrigin.get(was) ?? was); return now; };
const histPathKey = (p: SheetRef[]) => p.map(r => r.id).join('/');
const undoStack: Step[] = [];
/** activity entry of the drag being merged (ApplyOptions.mergeAny) */
let mergedAct: { key: string; id: number } | null = null;
const redoStack: Step[] = [];
function syncHist() { canUndo.value = undoStack.length > 0; canRedo.value = redoStack.length > 0; }

/** Last author per part id (AG3: AI badge in the inspector). */
export const lastAuthor = signal<Record<string, Author>>({});

export interface ApplyOptions {
  /** consecutive applies with the same merge key within 1.5 s become one undo step (slider drags) */
  merge?: string;
  /** merge with the previous step whenever the key matches, however long ago (a key unique to one drag) */
  mergeAny?: boolean;
  /** do not record in activity (e.g. live drag previews) */
  silent?: boolean;
  /** custom activity summary */
  summary?: string;
  /** false: no undo step, the redo list is kept and the document is not marked edited (bookkeeping the user did not
   *  edit, e.g. the analysis last run: it is saved with the next save) */
  history?: false;
  /** a per-part view setting (an Inspector slider's range and Log, editor/sliderKeep.ts): no undo step and the redo list is
   *  kept, but the document is marked edited (it is saved with the file); Undo and Redo keep the setting as it is now */
  view?: true;
  /** apply the ops to the document at this sheet path instead of the open one, keeping the open sheet on screen: how the
   *  pins of a module are changed from its pin window while another sheet (or the module itself) is open. */
  at?: SheetRef[];
}

/**
 * Apply a batch of ops as ONE undo step. Throws nothing: an invalid op produces an E_OP Diag in docDiags
 * and the whole batch is rejected. Returns the summary, or null when rejected.
 */
/** The flag side of each net label as drawn now (from the open editor's geometry), for pinLabelDirs. */
let labelDirs: (() => Map<string, NonNullable<BscLabel['dir']>>) | null = null;
export function setLabelDirs(f: NonNullable<typeof labelDirs>) { labelDirs = f; return () => { if (labelDirs === f) labelDirs = null; }; }

export function applyOps(ops: Op[] | Op | any[], author: Author = 'user', opts: ApplyOptions = {}): string | null {
  const list = (Array.isArray(ops) ? ops : [ops]).map(normalizeOp);
  if (!list.length) return null;
  const path = sheetPath.peek();
  // document-level ops (the circuit's name, its sim settings) belong to the circuit, also while a sheet is open: they
  // went into the open sheet's own document (a tab renamed inside a sheet renamed the sheet)
  const onRoot = path.length > 0 && list.every(o => { const x = o as any; return x && (x.op === 'doc' || (x.op === 'set' && (x.id === '$doc' || x.id === ''))); });
  const aim = opts.at && !onRoot && JSON.stringify(opts.at.map(r => r.id)) !== JSON.stringify(path.map(r => r.id)) ? resolvePath(root.peek(), opts.at) : null;
  const up = !!aim;
  const basePath = up ? opts.at! : path;
  const prev = onRoot ? root.peek() : aim ?? doc.peek();
  let d = prev;
  let kind: ChangeKind | null = null;
  const summaries: string[] = [], partIds = new Set<string>(), added: string[] = [];
  const deferred = isPlainAddBatch(list);
  try {
    if (deferred) setDeferNormalize(true);
    for (const op of list) {
      const r = applyOp(d, op);
      d = r.doc;
      summaries.push(r.summary);
      r.partIds.forEach(id => partIds.add(id));
      if (r.added) added.push(...r.added);
      kind = mergeKind(kind, r.kind);
    }
    if (deferred) { setDeferNormalize(false); d = { ...d, wires: normalizeWires(d) }; }
    // an op that moves or draws something out to 1e9 (an agent's bad call) is refused like a file with such a point (BRK-02)
    if (d !== prev) checkBounds(d);
  } catch (e) {
    if (deferred) setDeferNormalize(false);
    const msg = e instanceof Error ? e.message : String(e);
    pushDocDiag({ severity: 'error', code: 'E_OP', message: `Edit rejected (${author}): ${msg}`, fix: 'Check the op and try again.', parts: [], at: [], time: null, source: 'editor' });
    return null;
  }
  if (d === prev) return null;
  if (!onRoot && !up && opts.history !== false && !opts.view && labelDirs) d = pinLabelDirs(prev, d, d.labels.some(l => !l.dir) ? labelDirs() : new Map());
  const summary = opts.summary || (summaries.length > 3 ? summaries.slice(0, 3).join('; ') + ` (+${summaries.length - 3})` : summaries.join('; '));
  const now = Date.now();
  const prevRoot = root.peek();
  // inside a sheet, a new, renamed or deleted port also changes the pins of the sheet's box in its parent
  const droppedPins: DroppedPin[] = [];
  const newRoot = onRoot ? d : up ? replaceAtPath(prevRoot, basePath, d) : syncSheetPins(replaceAtPath(prevRoot, path, d), path, prev, d, droppedPins);
  // the view stays on the open sheet (unchanged by a document-level op)
  const shown = onRoot ? doc.peek() : up ? (resolvePath(newRoot, path) ?? doc.peek()) : d, shownPrev = onRoot || up ? doc.peek() : prev;
  const top = undoStack[undoStack.length - 1];
  const merged = !!(opts.merge && top && top.merge === opts.merge && (opts.mergeAny || now - top.time < 1500));
  if (opts.history === false || opts.view) { /* not an edit of the circuit: nothing to undo */ }
  else if (merged) { top.after = newRoot; top.time = now; top.summary = summary; }
  else {
    const renames = list.filter((o): o is Extract<Op, { op: 'set' }> => o.op === 'set' && o.key === 'id' && typeof o.value === 'string').map(o => ({ at: histPathKey(basePath), from: o.id, to: String(o.value) }));
    undoStack.push({ before: prevRoot, after: newRoot, path, summary, merge: opts.merge, time: now, ...(renames.length ? { renames } : {}) });
    trimHistory(newRoot);
  }
  if (opts.history !== false && !opts.view) redoStack.length = 0;
  if (opts.view) {
    // a view setting holds in every history state of the part's life as it is now (editor/sliderKeep.ts), under the name the
    // part had in each: placed, given a range, moved, then Undo past the place and Redo lost the range (Redo went back to
    // states taken before it was set), and Undo of a rename brought back the range the part had before it
    const ids = new Set(list.filter((o): o is Extract<Op, { op: 'set' }> => o.op === 'set' && (VIEW_KEYS as readonly string[]).includes(o.key)).map(o => o.id));
    const at = histPathKey(basePath);
    for (const id0 of ids) {
      const keep = (st: BscDoc, id: string) => { const r = carryPartsAt(newRoot, st, basePath, id0, id); return r && keepOrigin(st, r); };
      let id = id0;
      for (let i = undoStack.length - 1; i >= 0; i--) {
        const s = undoStack[i], a = keep(s.after, id);
        if (!a) break;
        s.after = a;
        const rn = s.renames?.find(r => r.at === at && r.to === id);
        if (rn) id = rn.from;
        const b = keep(s.before, id);
        if (!b) break;
        s.before = b;
      }
      id = id0;
      for (let i = redoStack.length - 1; i >= 0; i--) {
        const s = redoStack[i], b = keep(s.before, id);
        if (!b) break;
        s.before = b;
        const rn = s.renames?.find(r => r.at === at && r.from === id);
        if (rn) id = rn.to;
        const a = keep(s.after, id);
        if (!a) break;
        s.after = a;
      }
    }
  }
  batch(() => {
    // bookkeeping on an unedited document (an equivalent attached on open, the analysis last run) keeps it unedited:
    // undo back to this state cleared `dirty` only for the root as opened, so an edit and its undo left it "unsaved"
    if (opts.history === false && (prevRoot === savedRoot || prevRoot === cleanRoot)) cleanRoot = newRoot;
    root.value = newRoot;
    doc.value = shown;
    if (opts.history !== false) dirty.value = true;
    // a renamed part stays selected; entries that no longer exist are dropped
    const renamed = list.filter((o): o is Extract<Op, { op: 'set' }> => o.op === 'set' && o.key === 'id' && typeof o.value === 'string');
    if (renamed.length) { const m = new Map(renamed.map(o => [o.id, String(o.value)])); selection.value = selection.peek().map(x => m.get(x) ?? x); }
    // a power flag is known by its net name and point: a flag given a new name stays selected under its new id
    const flagRenamed = list.filter((o): o is Extract<Op, { op: 'set' }> => o.op === 'set' && o.key === 'net' && typeof o.value === 'string' && o.id.startsWith('pw:') && o.id.includes('@'));
    if (flagRenamed.length) { const m = new Map(flagRenamed.map(o => [o.id, `pw:${String(o.value)}@${o.id.slice(o.id.lastIndexOf('@') + 1)}`])); selection.value = selection.peek().map(x => m.get(x) ?? x); }
    pruneSelection(shown, shownPrev);
    if (partIds.size) { const la = { ...lastAuthor.peek() }; partIds.forEach(id => { la[id] = author; }); lastAuthor.value = la; }
    syncHist();
  });
  if (!opts.silent) {
    // one drag (mergeAny key) is one activity entry, updated in place, like its single undo step
    const acts = activity.peek(), lastA = acts[acts.length - 1];
    if (merged && opts.mergeAny && mergedAct && mergedAct.key === opts.merge && lastA?.id === mergedAct.id) activity.value = [...acts.slice(0, -1), { ...lastA, time: now, summary, ops: list }];
    else { record(author, summary, [...partIds], list); mergedAct = opts.mergeAny && opts.merge ? { key: opts.merge, id: actSeq } : null; }
  }
  if (author.startsWith('ai:')) {
    // the AI pointer moves to whatever it touched
    const pts = selectionPoints(shown, [...partIds]);
    const last = list[list.length - 1] as any;
    const at: Pt | undefined = pts.length ? centerOf(pts) : last?.b || last?.at || last?.probe?.at;
    if (at) moveAiCursor(author.slice(3), at, summary.length > 60 ? summary.slice(0, 57) + '…' : summary);
  }
  emit({ ops: list, author, kind: kind || 'meta', doc: shown, prev: shownPrev, root: newRoot, path });
  if (droppedPins.length && !opts.silent) {
    // deleting a port inside a module takes its pin off the box: say what that disconnects (undo puts both back)
    const one = droppedPins.map(x => `pin ${x.pin} left ${x.sheet}` + (x.joined ? `, disconnected from ${x.joined}` : '')).join('; ');
    showToast(`${one.charAt(0).toUpperCase()}${one.slice(1)} (the port went, Undo restores it)`, 6000, { kind: 'info', action: { label: 'Undo', run: () => { undo(author); } } });
  }
  return summary;
}

function centerOf(pts: Pt[]): Pt {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of pts) { x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]); }
  return [(x0 + x1) / 2, (y0 + y1) / 2];
}

/** Accept MCP / control-API spellings too: add_part, set_param, set_model, delete, add_wire, move_parts. */
function normalizeOp(o: any): Op {
  if (!o || typeof o !== 'object') return o;
  let op: any = o;
  switch (o.op) {
    case 'add_part': op = { ...o, op: 'add' }; break;
    case 'set_param': op = { ...o, op: 'set' }; break;
    case 'set_model': op = { op: 'set', id: o.id, key: 'model', value: o.model }; break;
    case 'delete': op = { ...o, op: 'del' }; break;
    case 'add_wire': op = { ...o, op: 'wire' }; break;
    case 'move_parts': op = { ...o, op: 'move' }; break;
  }
  if (op.op === 'add' && op.part && (!Array.isArray(op.part.pins) || !op.part.pins.length) && !op.part.at) {
    const v = view.peek();
    op = { ...op, part: { ...op.part, pins: undefined, at: [Math.round(v.cx), Math.round(v.cy)] } };
  }
  if (op.op === 'place_part' && !op.at) { const v = view.peek(); op = { ...op, at: [Math.round(v.cx), Math.round(v.cy)] }; }
  if (op.op === 'add' && op.part && Array.isArray(op.part.pins) && !op.part.pins.length) op = { ...op, part: { ...op.part, pins: undefined } };
  return op as Op;
}

function mergeKind(a: ChangeKind | null, b: ChangeKind): ChangeKind {
  const rank: Record<ChangeKind, number> = { meta: 0, params: 1, topology: 2, load: 3 };
  return !a || rank[b] > rank[a] ? b : a;
}

function pruneSelection(d: BscDoc, before?: BscDoc) {
  const sel = selection.peek();
  if (!sel.length) return;
  const ids = new Set(elementIds(d));
  // graphics are named by their index: when one is removed (or put back by undo) the later ones shift, and a stale
  // "gr:2" would select a different drawing, so graphics leave the selection whenever their number changes
  if (before && (before.graphics?.length ?? 0) !== (d.graphics?.length ?? 0)) for (const k of [...ids]) if (k.startsWith('gr:')) ids.delete(k);
  const keep = sel.filter(s => ids.has(s));
  if (keep.length !== sel.length) selection.value = keep;
}

export function pushDocDiag(d: Diag) {
  docDiags.value = [...docDiags.peek().filter(x => x.code !== d.code || x.message !== d.message), d].slice(-20);
}
/** After a hand-drawn wire: say which named nets it made one (it is allowed, the user meant it, but it is worth a line). */
export function noteJoinedNames(before: BscDoc, after: BscDoc) {
  if (before === after) return;
  let groups: string[][] = [];
  try { groups = joinedNames(before, after); } catch { return; }
  for (const g of groups) pushDocDiag({ severity: 'warning', code: 'W_NETS_JOINED', message: `The wire joined the nets ${g.join(' and ')} into one net.`, fix: 'Undo the wire if the nets should stay apart.', parts: [], at: [], time: null, source: 'editor' });
}
export function clearDocDiags(code?: string) { docDiags.value = code ? docDiags.peek().filter(d => d.code !== code) : []; }

/** `r` is the state as saved (or opened clean), or that state with only view settings changed back to the saved ones. */
function isClean(r: BscDoc): boolean {
  if (r === savedRoot || r === cleanRoot) return true;
  const o = viewOrigin.get(r);
  return !!o && (o === savedRoot || o === cleanRoot) && carryViewSettings(o, r, false) === r;
}
function restore(r: BscDoc, path: SheetRef[], author: Author, summary: string) {
  const prev = doc.peek();
  let p = path, d = resolvePath(r, p);
  if (!d) { p = []; d = r; }
  const view = d;
  const moved = JSON.stringify(p) !== JSON.stringify(sheetPath.peek());
  batch(() => { root.value = r; sheetPath.value = p; doc.value = view; dirty.value = !isClean(r); pruneSelection(view, prev); syncHist(); if (moved) fitRequest.value++; });
  record(author, summary, [], []);
  emit({ ops: [], author, kind: 'topology', doc: view, prev, history: true, root: r, path: p });
}
/** How many undo steps are kept: a small circuit keeps up to 2000 (a step costs about 400 bytes per part, wire and label of
 *  the circuit: 35 KB for an 88-element circuit, measured), a big one 300, so the history stays under about 100 MB (BRK-04).
 *  It was 300 for everything, and the oldest steps dropped without a word. */
export function historyLimit(r: BscDoc): number {
  const n = r.parts.length + r.wires.length + r.labels.length + (r.power?.length ?? 0) + (r.graphics?.length ?? 0) + 1;
  return Math.min(2000, Math.max(300, Math.floor(250000 / n)));
}
let historyNoted = false;
function trimHistory(r: BscDoc) {
  const max = historyLimit(r);
  if (undoStack.length <= max) return;
  while (undoStack.length > max) undoStack.shift();
  // once per document: the oldest steps are gone, so Undo stops short of the file as it was opened
  if (!historyNoted) { historyNoted = true; showToast(`The undo history keeps the last ${max} steps. The older ones were dropped.`, 6000, { kind: 'info' }); }
}
export function undo(author: Author = 'user'): boolean {
  const s = undoStack.pop();
  if (!s) return false;
  redoStack.push(s);
  restore(keepOrigin(s.before, carryViewSettings(root.peek(), s.before)), s.path, author, `Undo: ${s.summary}`);
  return true;
}
export function redo(author: Author = 'user'): boolean {
  const s = redoStack.pop();
  if (!s) return false;
  undoStack.push(s);
  restore(keepOrigin(s.after, carryViewSettings(root.peek(), s.after)), s.path, author, `Redo: ${s.summary}`);
  return true;
}

/* ------------------------------------------------------------ documents */
/** JSON.parse for a circuit file with a message a person can use: "not a valid BetterSPICE circuit", the line and column when
 *  the parser gave a position, a web page and an empty file named as such. The parser's own text (it reads "Unexpected token
 *  '<', ..." or "Expected ',' or '}' after property value in JSON at position 28") goes to the console for the log. */
export function parseDocJson(text: string): any {
  try { return JSON.parse(text); } catch (e) {
    const raw = e instanceof Error ? e.message : String(e);
    console.warn(`circuit file is not valid JSON: ${raw}`);
    const t = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text; // a byte order mark
    if (!t.trim()) throw new Error('The file is empty, so it is not a BetterSPICE circuit.');
    if (/^\s*<(!doctype|html|\?xml|head|body)/i.test(t)) throw new Error('This is a web page, not a BetterSPICE circuit (a saved or downloaded page instead of the .bsc file).');
    const m = /position (\d+)/.exec(raw);
    let where = '';
    if (m) { const head = t.slice(0, +m[1]).split('\n'); where = ` Reading stopped at line ${head.length}, column ${head[head.length - 1].length + 1}.`; }
    throw new Error(`This is not a valid BetterSPICE circuit: the file is not readable JSON.${where}`);
  }
}
function parse(json: string | object): BscDoc {
  return normalizeDoc(typeof json === 'string' ? parseDocJson(json) : json);
}

/** Open a document (replaces the current one, clears undo). Returns false and sets an E_FILE Diag on failure. */
export function openDoc(json: string | object, path: string | null = null, author: Author = 'user'): boolean {
  let d: BscDoc;
  try { d = parse(json); } catch (e) {
    pushDocDiag({ severity: 'error', code: 'E_FILE', message: `Cannot open ${path || 'the circuit'}: ${e instanceof Error ? e.message : e}`, fix: 'Fix the file or open another one.', parts: [], at: [], time: null, source: 'editor' });
    return false;
  }
  const prev = doc.peek();
  undoStack.length = 0; redoStack.length = 0; historyNoted = false;
  loadedSheetFiles.clear(); // sheet files of the document that was open
  batch(() => {
    clearDocDiags(); // the editor's messages belong to the document that was open (E_OP, import hints, ...)
    root.value = d;
    sheetPath.value = [];
    doc.value = d;
    selection.value = [];
    highlights.value = null;
    lastAuthor.value = {}; annotations.value = []; // belong to the document that was open
    // so do its sheet tabs: a "↳ X1" tab stayed for the new circuit's own X1, which was never opened
    { const st = sheetTabs.peek(), id = activeDoc.peek(); if (st[id]) { const rest = { ...st }; delete rest[id]; sheetTabs.value = rest; } }
    filePath.value = path;
    dirty.value = false;
    savedRoot = d; cleanRoot = null;
    syncHist();
    fitRequest.value++;
    setExample(activeDoc.peek(), false); // markExample() after this when it is one
  });
  record(author, `Opened ${path || d.name}`, [], []);
  emit({ ops: [], author, kind: 'load', doc: d, prev, root: d, path: [] });
  warnUnknownTypes(d);
  if ((d.sheets || []).some(sh => sh.file && !sh.doc)) void loadSheetFiles();
  return true;
}

/** A part whose type the app does not know (a typo, or a file from a newer version) used to open silently as a box the
 *  simulation then refused: one warning naming the first parts. Parts with their own symbol or part definition are meant. */
function warnUnknownTypes(d: BscDoc) {
  const bad: BscPart[] = [];
  const walk = (x: BscDoc, depth: number) => {
    for (const p of x.parts) if (!typeInfo(p.type) && !(p as any).symbol && !(x as any).partDefs?.[p.type] && !(x as any).symbols?.[p.type]) bad.push(p);
    if (depth < 8) for (const sh of x.sheets || []) if (sh.doc) walk(sh.doc, depth + 1);
  };
  walk(d, 0);
  if (!bad.length) return;
  const names = bad.slice(0, 3).map(p => `${p.id} (type "${p.type}")`).join(', ') + (bad.length > 3 ? ` and ${bad.length - 3} more` : '');
  pushDocDiag({ severity: 'warning', code: 'W_UNKNOWN_TYPE', message: `${bad.length === 1 ? 'A part has' : `${bad.length} parts have`} a type this version does not know: ${names}. ${bad.length === 1 ? 'It' : 'They'} cannot be simulated.`, fix: 'Check the type name, or open the file in the version of BetterSPICE that made it.', parts: bad.slice(0, 20).map(p => p.id), at: [], time: null, source: 'editor' });
  showToast(`${bad.length === 1 ? 'One part has' : `${bad.length} parts have`} a type this version does not know (${bad[0].id}). See Diagnostics.`, 5000, { kind: 'warn' });
}

/** New empty document. */
// a new circuit's live view starts at rest (power-on: capacitors empty), so a first RC visibly charges (QL-06)
/** The one tab is the start document nobody has used: untouched (no activity), or an empty, never-saved sheet (the
 *  blank sheet the start-up leaves, which logs "Opened untitled"). File > Open and a file handed over from Explorer load
 *  into it instead of opening beside it (HX4-7: a stray empty "untitled" tab stayed next to the opened circuit). */
export function isFreshStart(): boolean {
  const list = docs.peek();
  if (list.length !== 1 || dirty.peek() || filePath.peek()) return false;
  if (activity.peek().length === 0) return true;
  const r = root.peek();
  return !list[0].example && !r.parts.length && !r.wires.length && !r.labels.length && !(r.sheets?.length) && !(r.probes?.length);
}
export function newDoc() { openDoc({ bsc: 1, name: 'untitled', sim: { dt: 1e-6, speed: 1e-3, vRange: 10, start: 'rest' }, parts: [], wires: [], labels: [], probes: [] }); }
/** File > New: the open tab when it is an untouched empty untitled (New used to stack those up), else a new tab named
 *  "untitled", "untitled 2", ... (four tabs could all read "untitled"). Returns the tab id. */
export function newTab(): number | null {
  const r = root.peek(), cur = docs.peek().find(t => t.id === activeDoc.peek());
  if (!filePath.peek() && !dirty.peek() && !undoStack.length && !cur?.example && !r.parts.length && !r.wires.length && !r.labels.length && !(r.sheets?.length)) return activeDoc.peek();
  const used = new Set([r.name, ...[...tabStates.values()].map(s => s.root.name)]);
  let name = 'untitled';
  for (let k = 2; used.has(name); k++) name = `untitled ${k}`;
  return openTab({ bsc: 1, name, sim: { dt: 1e-6, speed: 1e-3, vRange: 10, start: 'rest' }, parts: [], wires: [], labels: [], probes: [] });
}

/** Reload in place (file changed on disk / pushed by the bridge): keeps the view, is one undo step, flashes changed parts. */
export function reloadDoc(json: string | object, author: Author = 'file'): string[] | null {
  let d: BscDoc;
  try { d = parse(json); } catch (e) {
    pushDocDiag({ severity: 'error', code: 'E_FILE', message: `Reload failed: ${e instanceof Error ? e.message : e}`, fix: 'The file on disk is invalid. Fix it and save again.', parts: [], at: [], time: null, source: 'editor' });
    return null;
  }
  const prev = root.peek();
  const old = new Map(prev.parts.map(p => [p.id, JSON.stringify(p)]));
  const changed = d.parts.filter(p => old.get(p.id) !== JSON.stringify(p)).map(p => p.id);
  const topo = JSON.stringify([prev.wires, prev.labels, prev.parts.map(p => [p.id, p.type, p.pins, p.variant])]) !==
    JSON.stringify([d.wires, d.labels, d.parts.map(p => [p.id, p.type, p.pins, p.variant])]);
  undoStack.push({ before: prev, after: d, path: sheetPath.peek(), summary: 'Reloaded from file', time: Date.now() });
  redoStack.length = 0;
  let vp = sheetPath.peek(), view = resolvePath(d, vp);
  if (!view) { vp = []; view = d; }
  const v = view, prevView = doc.peek();
  batch(() => {
    clearDocDiags('E_FILE');
    root.value = d;
    sheetPath.value = vp;
    doc.value = v;
    pruneSelection(v, prevView);
    flash.value = { ids: changed, until: performance.now() + 1600 };
    // the document now is the file on disk: saved (undo back to the edits before the reload marks it edited again)
    savedRoot = d; cleanRoot = null;
    dirty.value = false;
    syncHist();
  });
  record(author, `Reloaded: ${changed.length ? changed.slice(0, 6).join(', ') + (changed.length > 6 ? '…' : '') + ' changed' : 'no part changes'}`, changed, []);
  emit({ ops: [], author, kind: topo ? 'topology' : 'params', doc: v, prev: prevView, root: d, path: vp });
  return changed;
}

/** The document as pretty .bsc JSON. Sheets kept in their own .bsc file are left as references unless `embedSheets`
 *  (the autosave copy keeps them: edits inside such a sheet were lost on crash recovery). `dir`: the folder of `d`'s own
 *  file relative to the top circuit's (a module's), `files`: the tab's module files. */
export function serialize(d: BscDoc = root.peek(), embedSheets = false, dir = '', files: Map<string, BscDoc> = loadedSheetFiles): string {
  if (!embedSheets && d.sheets && d.sheets.some(sh => sheetFileBacked(sh, dir, files))) d = { ...d, sheets: d.sheets.map(sh => (sheetFileBacked(sh, dir, files) ? (({ doc: _drop, ...rest }) => rest)(sh) as typeof sh : sh)) };
  // compact arrays of numbers on one line for readable diffs
  const s = JSON.stringify(d, null, 2);
  // anchored on real line breaks: pretty JSON puts every array element on its own line, and a JSON string never holds a raw
  // line break (it is written \n), so text the user typed inside a string ("[ 1,  10 ]") can not match
  return s.replace(/\[\n\s*(-?[\d.e+-]+),\n\s*(-?[\d.e+-]+)\n\s*\]/g, '[$1, $2]')
    .replace(/\[\n\s*(-?\d+),\n\s*(-?\d+),\n\s*(-?\d+),\n\s*(-?\d+)\n\s*\]/g, '[$1, $2, $3, $4]') + '\n';
}
/** The open document is not on disk (a recovered autosave copy): no undo step leads back to a saved state. */
/** True when `text` (the open file's content) is a document other than the one last opened or saved and other than the
 *  one in memory: someone else changed the file. Formatting is ignored; text that does not parse counts as a change. */
export function fileChangedOnDisk(text: string): boolean {
  let d: BscDoc;
  try { d = parse(text); } catch { return true; }
  const s = serialize(d);
  return s !== serialize() && (!savedRoot || s !== serialize(savedRoot));
}
/** The open file's content changed on disk (the watcher saw a write or a touch). What happens:
 *  - the disk text is what was last saved, or what is open: nothing (a cloud-sync client, an antivirus scan or an
 *    `attrib` touches files without changing them; BRK-01 reloaded over unsaved edits on every one of those);
 *  - the disk really differs and the tab has no unsaved edits: reload in place, as before;
 *  - the disk really differs and the tab has unsaved edits: keep the user's edits, say so, and offer the disk version
 *    (one undo step, so even that can be taken back). Returns what it did. */
let conflictShown = '';
export function diskChanged(text: string, path: string | null = filePath.peek()): 'same' | 'reloaded' | 'conflict' {
  if (!fileChangedOnDisk(text)) return 'same';
  if (!dirty.peek()) { conflictShown = ''; reloadDoc(text, 'file'); return 'reloaded'; }
  // one notice per distinct disk version: a writer that saves twice should not stack the same toast
  if (conflictShown === text) return 'conflict';
  conflictShown = text;
  const name = (path || 'The open file').split(/[\\/]/).pop();
  showToast(`${name} was changed on disk, but you have unsaved edits here. Your edits are kept, and saving will replace the disk version.`, 12000,
    { kind: 'info', action: { label: 'Load the disk version', run: () => { conflictShown = ''; reloadDoc(text, 'file'); } } });
  return 'conflict';
}
/** The first look at the file of a tab when it is watched (opened, switched to, brought back). A tab restored with unsaved
 *  edits has no saved baseline, so the disk differing from its edits is not a change made on disk: say nothing then (the
 *  web path does the same, web/files.ts). Later writes arrive as events and go through `diskChanged`. */
export function diskLookedAt(text: string, path: string | null = filePath.peek()): 'same' | 'reloaded' | 'conflict' | 'unknown' {
  if (!(dirty.peek() && !savedRoot)) return diskChanged(text, path);
  // restored with unsaved edits: the baseline kept with the copy says what the file was when the edits began
  const base = restoredBase.get(activeDoc.peek());
  if (base === undefined) {
    // an older copy without a baseline: say plainly that the file cannot be compared (once per tab), never "changed on disk"
    if (!baseNoted.has(activeDoc.peek())) {
      baseNoted.add(activeDoc.peek());
      const name = (path || 'The open file').split(/[\\/]/).pop();
      showToast(`${name} came back with unsaved edits from an older copy: BetterSPICE cannot tell whether the file changed on disk meanwhile. Saving replaces the file.`, 12000, { kind: 'info' });
    }
    return 'unknown';
  }
  let h: string | null = null;
  try { h = textHash(serialize(parse(text))); } catch { h = null; }
  if (h !== null && h === base) return 'same'; // the file is as it was when the edits began
  return diskChanged(text, path);
}
/** Baselines of tabs restored with unsaved edits: a hash of the file as last loaded or saved (see `diskLookedAt`). */
const restoredBase = new Map<number, string>();
const baseNoted = new Set<number>();
function textHash(s: string): string {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 2654435761); h2 = Math.imul(h2 ^ c, 1597334677); }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36) + ':' + s.length;
}
/** The baseline to keep with an unsaved copy of tab `id`: the file as last loaded or saved, or the one it was restored with. */
function baseFor(id: number, saved: BscDoc | null, path: string | null): string | undefined {
  if (!path) return undefined;
  return saved ? textHash(serialize(saved)) : restoredBase.get(id);
}
/** The tab just restored with unsaved edits was edited against a file whose baseline hash is `base` (from `baseFor`). */
export function setRestoredBase(base: string | undefined, tab: number = activeDoc.peek()) {
  if (typeof base === 'string') restoredBase.set(tab, base); else restoredBase.delete(tab);
  baseNoted.delete(tab);
}
/** The name an export (picture, report, interactive page, shared copy) suggests, without its extension: the open file's own
 *  name when it has one ("save-test" for save-test.bsc), else the circuit's name as before. The dialogs suggested
 *  "untitled_2.svg" for a circuit saved as save-test.bsc, because the circuit's inner name is not the file's name (UX-11). */
export function exportBase(r: BscDoc = root.peek()): string {
  const f = filePath.peek()?.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|]+/g, '_').trim();
  return f || (r.name || 'circuit').replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '').toLowerCase().slice(0, 60) || 'circuit';
}
export function markUnsaved() { savedRoot = null; cleanRoot = null; dirty.value = true; }
/** The document now on disk is `r` (default: the current root) of tab `tab` (default: the active one). A save that
 *  finished after more edits, or after the user switched tabs, marks only what it wrote. */
export function markSaved(path?: string, r: BscDoc = root.peek(), tab: number = activeDoc.peek()) {
  if (tab !== activeDoc.peek()) {
    const st = tabStates.get(tab);
    if (!st) return;
    if (path) st.file = path;
    st.saved = r; st.clean = null; st.dirty = st.root !== r;
    docs.value = docs.peek().map(t => (t.id === tab ? { ...t, path: st.file, title: titleOf(st.file, st.root), dirty: st.dirty, example: false } : t));
    return;
  }
  if (path) filePath.value = path;
  savedRoot = r; cleanRoot = null; dirty.value = root.peek() !== r;
  setExample(tab, false); // a saved copy is the user's circuit
}

/** Replace the whole hierarchy with `r` as bookkeeping the user did not edit (like ApplyOptions.history false, but for
 *  changes inside sheets that are not open, which applyOps cannot reach): no undo step, no activity line, not marked
 *  edited. The open sheet stays open; the live engine rebuilds from the new root. */
export function updateRootQuietly(r: BscDoc, author: Author = 'user'): void {
  const prevRoot = root.peek();
  if (r === prevRoot) return;
  const path = sheetPath.peek(), view = resolvePath(r, path);
  if (!view) return;
  const prev = doc.peek();
  if (prevRoot === savedRoot || prevRoot === cleanRoot) cleanRoot = r;
  batch(() => { root.value = r; doc.value = view; pruneSelection(view, prev); });
  emit({ ops: [], author, kind: 'params', doc: view, prev, root: r, path });
}

/* ------------------------------------------------------------ selection, tools, view */
export function select(ids: string[], author: Author = 'user') {
  selection.value = [...new Set(ids)];
  if (author.startsWith('ai:')) { const p = selectionPoints(doc.peek(), ids); if (p.length) moveAiCursor(author.slice(3), p[0]); }
}

export function startPlacing(type: string, variant?: string, params?: Record<string, any>, extra?: Record<string, any>, label?: string) {
  tool.value = { kind: 'place', type, variant: variant ?? defaultVariant(type), params, rot: 0, mirror: false, ...(extra ? { extra } : {}), ...(label ? { label } : {}) };
}
/** Place power flags (style bar | arrow | gnd | chassis). */
export function startPower(net = 'VCC', style = 'bar', v?: number) { tool.value = { kind: 'power', net, style, ...(v !== undefined ? { v } : {}) }; }
/** Place global labels (name '' = ask on click). */
export function startGlobal(name = '') { tool.value = { kind: 'global', name }; }
/** Place sheet ports (inside a child sheet; name '' = ask on click). */
export function startPort(name = '') { tool.value = { kind: 'port', name }; }
/** Draw bus wires (click points like the wire tool). */
export function startBus() { tool.value = { kind: 'bus' }; }
/** Place bus entries: click a member wire end; the entry goes one grid diagonally (dir) to the bus. */
export function startBusEntry(dir: 'ne' | 'nw' | 'se' | 'sw' = 'ne') { tool.value = { kind: 'busEntry', dir }; }
/** Draw graphics: text (click), line / rect / circle (drag). */
export function startGraphic(g: 'text' | 'line' | 'rect' | 'circle') { tool.value = { kind: 'graphic', g }; }
/** The probe tool places meter probes: their value is shown on the schematic beside the name (probe.value). */
export const probeMeter = signal(false);
// the meter flag belongs to the probe tool: any other tool ends it, so a later plain Probe (P, a scope's "Add a probe")
// does not keep placing meter probes
tool.subscribe(t => { if (t.kind !== 'probe' && probeMeter.peek()) probeMeter.value = false; });

export function setTool(kind: 'select' | 'wire' | 'probe' | 'label', labelName = 'NET1') {
  tool.value = kind === 'label' ? { kind, name: labelName } : ({ kind } as Tool);
}

export function highlight(parts: string[], points: Pt[] = [], code?: string) {
  highlights.value = parts.length || points.length ? { parts, points, code } : null;
}

function bboxOf(pts: Pt[]): [number, number, number, number] | null {
  if (!pts.length) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of pts) { x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]); }
  return [x0, y0, x1, y1];
}

/** Bring parts (ids) or grid points into view, animated. */
export function viewFocus(target: string[] | Pt[], author: Author = 'user') {
  const d = doc.peek();
  let pts: Pt[];
  if (target.length && typeof target[0] === 'string') pts = selectionPoints(d, target as string[]);
  else pts = target as Pt[];
  const bb = bboxOf(pts);
  if (!bb) return;
  const vp = viewport.peek();
  const w = Math.max(6, bb[2] - bb[0] + 8), h = Math.max(6, bb[3] - bb[1] + 8);
  // the same cap as a fit (editor.ts FIT_MAX_ZOOM): focusing one part used to zoom to 2.4x, labels about 26 px
  const zoom = vp.w ? Math.min(1.3, Math.max(0.2, Math.min(vp.w / (w * 20), vp.h / (h * 20)))) : 1;
  view.value = { zoom, cx: (bb[0] + bb[2]) / 2, cy: (bb[1] + bb[3]) / 2, animate: true };
  if (author.startsWith('ai:')) moveAiCursor(author.slice(3), [(bb[0] + bb[2]) / 2, (bb[1] + bb[3]) / 2]);
}
export function viewSet(zoom: number, center: Pt, animate = true) {
  view.value = { zoom: Math.min(5, Math.max(0.02, zoom)), cx: center[0], cy: center[1], animate };
}
export function viewFit() { fitRequest.value++; }

export function moveAiCursor(name: string, at: Pt, action?: string) { aiCursor.value = { name, at, action }; }
export function hideAiCursor() { aiCursor.value = null; }

/* ------------------------------------------------------------ convenience edits on the selection */
export function deleteSelection(author: Author = 'user') {
  const s = selection.peek();
  if (!s.length) return;
  // a probe set to Both is one probe stored as two: deleting its ring takes the other member with it
  const probes = doc.peek().probes, ids = new Set(s);
  for (const id of s) { const p = probes.find(q => probeId(q) === id); const c = p && companion(probes, p); if (c) ids.add(probeId(c)); }
  applyOps({ op: 'del', ids: [...ids] }, author);
}
/** Apply a move / rotate / mirror to the selection and keep the same elements selected: wires, labels and flags carry
 *  their coordinates in their ids, so the ids are mapped through the transform. */
function transformSelected(op: { op: 'move'; ids: string[]; dx: number; dy: number } | { op: 'rotate'; ids: string[]; dir?: 1 | -1 } | { op: 'mirror'; ids: string[] }, author: Author, opts?: ApplyOptions) {
  const before = doc.peek(), ids = op.ids;
  const f = selectionMap(before, op);
  if (!f || !applyOps(op, author, opts)) return false;
  selection.value = liveIds(doc.peek(), mapIds(ids, f));
  return true;
}
const SIDES = ['r', 'd', 'l', 'u'] as const;
/** The side a net label's flag points to now. */
export function labelSide(id: string): NonNullable<BscLabel['dir']> | undefined { return doc.peek().labels.find(l => labelId(l) === id)?.dir ?? labelDirs?.().get(id); }
/** Turn net labels a quarter, each about its own point: nothing else changes. */
export function rotateLabels(ids: string[], author: Author = 'user', dir: 1 | -1 = 1) {
  const ops = ids.map(id => ({ op: 'set' as const, id, key: 'dir', value: SIDES[(SIDES.indexOf(labelSide(id) ?? 'r') + dir + 4) % 4] }));
  if (ops.length) applyOps(ops as any, author, { summary: ids.length > 1 ? `Rotated ${ids.length} net labels` : 'Rotated a net label' });
}
export function rotateSelection(author: Author = 'user', dir: 1 | -1 = 1) {
  const s = selection.peek();
  if (s.length && s.every(id => id.startsWith('l:'))) { rotateLabels(s, author, dir); return; }
  if (s.length) transformSelected({ op: 'rotate', ids: s, dir }, author);
}
export function mirrorSelection(author: Author = 'user') {
  const s = selection.peek();
  if (s.length) transformSelected({ op: 'mirror', ids: s }, author);
}
/** Move the selection by (dx, dy) grid units (arrow keys) as one undo step per burst of nudges. */
let nudgeSeq = 0, nudgeSel = '';
export function nudgeSelection(dx: number, dy: number, author: Author = 'user') {
  const s = selection.peek();
  if (!s.length) return;
  // repeated nudges of one selection form one undo step: a burst goes on while the selection is exactly what the last
  // nudge left (wire / label ids change with every nudge); another selection starts a new step
  if (s.join('|') !== nudgeSel) nudgeSeq++;
  if (transformSelected({ op: 'move', ids: s, dx, dy }, author, { merge: 'nudge:' + nudgeSeq })) nudgeSel = selection.peek().join('|');
}
/** Move the given ids (end of a mouse drag) and keep them selected under their new ids. */
export function moveElements(ids: string[], dx: number, dy: number, author: Author = 'user') {
  transformSelected({ op: 'move', ids, dx, dy }, author);
}

interface Clip extends ClipSrc { origin: Pt }
let clip: Clip | null = null;
/** The clipboard holds something (a signal, so the toolbar's Paste button enables on Copy). */
const clipFilled = signal(false);
function gather(ids: string[]): Clip | null {
  const d = doc.peek(), sel = new Set(ids);
  const parts = d.parts.filter(p => sel.has(p.id));
  const wires = d.wires.filter(w => sel.has(wireId(w)));
  const labels = d.labels.filter(l => sel.has(labelId(l)));
  const power = (d.power || []).filter(p => sel.has(powerId(p)));
  const globals = (d.globals || []).filter(g => sel.has(globalId(g)));
  const graphics = (d.graphics || []).filter((_, i) => sel.has(graphicId(i)));
  const ports = (d.ports || []).filter(p => sel.has(portId(p)));
  const buses = (d.buses || []).filter(w => sel.has(busId(w)));
  const busEntries = (d.busEntries || []).filter(e => sel.has(busEntryId(e)));
  const sheets = (d.sheets || []).filter(sh => sel.has(sheetId(sh)));
  // copying the whole circuit (every part, Ctrl+A) takes its probes along: a circuit pasted into a new tab kept no
  // scope traces before. Probes of a partial copy stay behind (a duplicated resistor does not grow a probe).
  const all = d.parts.length > 0 && d.parts.every(p => sel.has(p.id));
  const onCopy = new Set<string>();
  if (all) {
    for (const p of parts) for (const q of p.pins) onCopy.add(q[0] + ',' + q[1]);
    for (const w of wires) { onCopy.add(w[0] + ',' + w[1]); onCopy.add(w[2] + ',' + w[3]); }
    for (const l of labels) onCopy.add(l.at[0] + ',' + l.at[1]);
  }
  const on = (q?: Pt) => !!q && onCopy.has(q[0] + ',' + q[1]);
  const probes = all ? d.probes.filter(pr => (pr.part ? sel.has(pr.part) : on(pr.at) && (!pr.ref || on(pr.ref)))) : [];
  const pts = selectionPoints(d, ids);
  const bb = bboxOf(pts);
  if (!bb) return null;
  return { parts, wires, labels, power, globals, graphics, ports, buses, busEntries, sheets, probes, origin: [Math.floor(bb[0]), Math.floor(bb[1])] };
}
export function copySelection(): boolean {
  const c = gather(selection.peek());
  if (!c) return false;
  clip = JSON.parse(JSON.stringify(c));
  clipFilled.value = true;
  try { navigator.clipboard?.writeText(JSON.stringify({ bscClip: 1, ...c })).catch(() => { /* clipboard permission denied: internal clipboard still works */ }); } catch { /* not available */ }
  return true;
}
export function cutSelection(author: Author = 'user') { if (copySelection()) deleteSelection(author); }
/** Paste the clipboard with its middle (bounding box of its parts and wires) on `at` (grid), or on the middle of the view
 *  when there is no pointer (the menu). When that spot would put a pin or wire end on something already there (it would
 *  join nets it only overlaps) the nearest free spot around it is used, as the copy used to be nudged. */
export function paste(at?: Pt, author: Author = 'user'): string[] {
  if (!clip) return [];
  const v = view.peek();
  const target: Pt = at ?? [Math.round(v.cx), Math.round(v.cy)];
  const { dx, dy } = pasteOffset(doc.peek(), clip, target);
  const { ops, ids } = cloneOps(doc.peek(), clip, dx, dy);
  if (applyOps(ops, author, { summary: `Pasted ${clip.parts.map(p => p.id).join(', ') || 'wires'}` })) {
    selection.value = liveIds(doc.peek(), ids);
  }
  return ids;
}
export function hasClipboard() { return clipFilled.value && !!clip; }
/** Offsets a duplicate tries (freeOffset): down-right in steps of 2 from the original. */
function copyTries(): Pt[] {
  const out: Pt[] = [];
  for (let k = 1; k <= 10; k++) out.push([k * 2, k * 2]);
  return out;
}
/** Paste from the system clipboard: an editor copy ({ bscClip: 1, ... }) or a whole .bsc document (its parts are added). */
export async function pasteFromSystem(at?: Pt, author: Author = 'user'): Promise<string[]> {
  let text = '';
  // each way of finding nothing to paste says so: Ctrl+V of ordinary text did nothing at all (BRK-12)
  try { text = await navigator.clipboard.readText(); } catch { showToast('Could not read the clipboard. Allow clipboard access for BetterSPICE, or copy the parts again.', 5000, { kind: 'warn' }); return []; }
  if (!text.trim()) { showToast('Nothing to paste: the clipboard is empty.', 3500, { kind: 'info' }); return []; }
  let o: any;
  try { o = JSON.parse(text); } catch { o = null; }
  if (!o || typeof o !== 'object' || (!o.bscClip && o.bsc !== 1)) { showToast('Nothing to paste: the clipboard text is not a BetterSPICE circuit or parts. Copy parts in BetterSPICE first (Ctrl+C).', 5000, { kind: 'info' }); return []; }
  // checked like a file: a hand-made clipboard text stayed in the clipboard and threw on every Ctrl+V after it
  let d: BscDoc;
  try { d = normalizeDoc({ name: 'clipboard', sim: {}, ...o, bsc: 1 }); } catch (e) {
    pushDocDiag({ severity: 'error', code: 'E_OP', message: `Cannot paste the clipboard: ${e instanceof Error ? e.message : e}`, fix: 'Copy the parts again.', parts: [], at: [], time: null, source: 'editor' });
    return [];
  }
  // every element counts for the position: a copy holding only flags, a sheet or a note did nothing in another window
  const bb = bboxOf(selectionPoints(d, elementIds(d, false)));
  if (!bb) { showToast('Nothing to paste: the copied circuit has no parts, wires or labels.', 3500, { kind: 'info' }); return []; }
  clip = { parts: d.parts, wires: d.wires, labels: d.labels, power: d.power || [], globals: d.globals || [], graphics: d.graphics || [], ports: d.ports || [], buses: d.buses || [], busEntries: d.busEntries || [], sheets: d.sheets || [], probes: d.probes, origin: Array.isArray(o.origin) ? o.origin : [Math.floor(bb[0]), Math.floor(bb[1])] };
  clipFilled.value = true;
  return paste(at, author);
}
/** Duplicate the selection. With `at` (Ctrl+D with the pointer on the canvas) the copy's middle goes there, unless the
 *  pointer is over the selection itself, where the copy would sit on its original: then it steps down-right as before. */
export function duplicateSelection(author: Author = 'user', at?: Pt): string[] {
  const c = gather(selection.peek());
  if (!c) return [];
  let dx: number, dy: number;
  if (at && !insideBox(clipPoints(c), at)) ({ dx, dy } = pasteOffset(doc.peek(), c, at));
  else [dx, dy] = freeOffset(doc.peek(), c, copyTries());
  const { ops, ids } = cloneOps(doc.peek(), c, dx, dy);
  if (applyOps(ops, author, { summary: `Duplicated ${c.parts.map(p => p.id).join(', ') || 'wires'}` })) selection.value = liveIds(doc.peek(), ids);
  return ids;
}

/** Find a part by id in the current document. */
export function partById(id: string): BscPart | undefined { return doc.peek().parts.find(p => p.id === id); }

/** Zoom the shared view around its centre (toolbar buttons). */
export function zoomBy(f: number) { const v = view.peek(); view.value = { zoom: Math.min(5, Math.max(0.02, v.zoom * f)), cx: v.cx, cy: v.cy, animate: true }; }
export function zoomIn() { zoomBy(1.25); }
export function zoomOut() { zoomBy(1 / 1.25); }

/* ------------------------------------------------------------ annotations (pinned notes) */
export interface Annotation { id: number; at: Pt; text: string; author: Author; time: number }
/** Pinned notes on the canvas (AI `annotate`, or the user). Drawn by the editor; click a note to dismiss it. */
export const annotations = signal<Annotation[]>([]);
let annSeq = 0;
/** Pin a note at a grid point. Returns its id. (The agent bridge calls this for `annotate`.) */
export function annotate(at: Pt, text: string, author: Author = 'user'): number {
  const a: Annotation = { id: ++annSeq, at: [at[0], at[1]], text: String(text), author, time: Date.now() };
  annotations.value = [...annotations.peek(), a];
  if (author.startsWith('ai:')) moveAiCursor(author.slice(3), a.at, `Note: ${a.text.length > 40 ? a.text.slice(0, 37) + '…' : a.text}`);
  return a.id;
}
export function removeAnnotation(id: number) { annotations.value = annotations.peek().filter(a => a.id !== id); }
export function clearAnnotations() { annotations.value = []; }

/** Assign a model to a part as one undo step: sets p.model, optionally the symbol variant (wires follow the pins) and params. */
export function assignModel(id: string, model: string, opts: { variant?: string; params?: Record<string, unknown> } = {}, author: Author = 'user'): string | null {
  const ops: Op[] = [{ op: 'set', id, key: 'model', value: model }];
  if (opts.variant !== undefined) ops.push({ op: 'set', id, key: 'variant', value: opts.variant });
  for (const [k, v] of Object.entries(opts.params || {})) ops.push({ op: 'set', id, key: k, value: v });
  return applyOps(ops, author, { summary: `Assigned model ${model} to ${id}` });
}

/* ------------------------------------------------------------ hierarchy navigation */
/** Child sheets loaded from files: sheet file name -> document (to save them back). The active tab's; every tab keeps
 *  its own (TabState.sheetFiles), and opening a document clears it: shared, a sheet of another design with the same
 *  file name was split out of its file and written over that design's own sheet file. */
export const loadedSheetFiles = new Map<string, BscDoc>();

/** Reads the file of a module kept in its own file (sheets[].file), relative to the open circuit's folder: set by the
 *  desktop app, which can read files (editor.ts). Null in a browser. */
let sheetReader: ((file: string) => Promise<string>) | null = null;
export function setSheetReader(f: ((file: string) => Promise<string>) | null) { sheetReader = f; }

/** A module file (sheets[].file) is named relative to the open circuit's folder: plain names, `.` and `..` (a folder
 *  beside it). A path with a root, a drive or a share (`/x`, `\x`, `C:x`, `C:\x`, `\\host\x`) is never read or
 *  written, the same rule as the engine's (bs-engine hier.rs, `sheet_file_is_relative`). */
export function sheetFileIsRelative(file: string): boolean {
  return !!file && !/^([a-zA-Z]:|[\\/])/.test(file);
}
/** Where the module file `file` of the circuit at `circuitPath` is read and written (desktop): in that circuit's folder.
 *  Null when `file` is not relative ({@link sheetFileIsRelative}). */
export function sheetFilePath(circuitPath: string | null, file: string): string | null {
  if (!sheetFileIsRelative(file)) return null;
  const dir = circuitPath ? circuitPath.replace(/[\\/][^\\/]*$/, '') : '';
  return dir ? dir + '/' + file : file;
}
const notRelative = (file: string) => `${file} is a path with a drive, share or root, and a module file is named relative to the circuit's folder`;
/** `file` named in the folder `dir` (relative to the top circuit's folder, '' = that folder), as one path relative to the
 *  top circuit's folder: `.` and `x/..` folded. A module's sheet files are named relative to the module's own file, as
 *  bs-engine hier.rs reads them (docs/ARCHITECTURE.md): read relative to the top circuit, a module inside a module in a
 *  subfolder was not found, and Save wrote it beside the top circuit. A top-level name is kept as written. */
export function sheetFileKey(dir: string, file: string): string {
  if (!dir) return file;
  const out: string[] = [];
  for (const seg of (dir + '/' + file).split(/[\\/]+/)) {
    if (seg === '.' || seg === '') continue;
    if (seg === '..' && out.length && out[out.length - 1] !== '..') out.pop();
    else out.push(seg);
  }
  return out.join('/');
}
/** The folder the sheet files inside sheet `sh` are named from, for a sheet in folder `dir`: a sheet with a relative
 *  `file` moves it to that file's folder (hier.rs `child_base`). */
function sheetDir(dir: string, sh: { file?: string }): string {
  if (!sh.file || !sheetFileIsRelative(sh.file)) return dir;
  const k = sheetFileKey(dir, sh.file), i = k.search(/[\\/][^\\/]*$/);
  return i < 0 ? '' : k.slice(0, i);
}
/** The folder of the sheet at `path` (relative to the top circuit's folder). */
function pathDir(r: BscDoc, path: SheetRef[]): string {
  let d: BscDoc | undefined = r, dir = '';
  for (const p of path) {
    const sh = d?.sheets?.find(s => s.id === p.id);
    if (!sh) break;
    dir = sheetDir(dir, sh);
    d = sh.doc as BscDoc | undefined;
  }
  return dir;
}

/** Read the files of the modules kept in their own file, at every level, as soon as the circuit opens: the live view and
 *  Simulate ran without them (the flat circuit just had no such module) until the module was opened by double-click, and
 *  even then the live view kept running without it. Not an edit (the circuit stays saved); a file that cannot be read, or
 *  that holds a module of its own chain (a cycle), is named in Diagnostics and that module stays out. */
export async function loadSheetFiles(): Promise<boolean> {
  const tab = activeDoc.peek(), start = root.peek(), base = filePath.peek();
  const own = (base ?? '').split(/[\\/]/).pop()?.toLowerCase() ?? '';
  const out = (sh: { id: string; name?: string; file?: string }, why: string) => pushDocDiag({ severity: 'warning', code: 'E_FILE', message: `Module ${sh.id}${sh.name ? ` (${sh.name})` : ''} is left out of the simulation: ${why}`, fix: sheetReader ? 'Check that the file is next to the circuit, or embed the module.' : 'Open the design in the desktop app, or embed the module.', parts: [], at: [], time: null, source: 'editor' });
  const fill = async (d: BscDoc, chain: string[], dir: string): Promise<BscDoc> => {
    let changed = false;
    const sheets = [];
    for (const sh of d.sheets || []) {
      let next = sh;
      if (sh.doc) { const c = await fill(sh.doc as BscDoc, chain, sheetDir(dir, sh)); if (c !== sh.doc) next = { ...sh, doc: c }; }
      else if (sh.file && /\.bsc$/i.test(sh.file)) {
        const file = sheetFileKey(dir, sh.file), key = sheetFileKey('.', file).toLowerCase();
        if (!sheetReader) out(sh, `its file ${sh.file} cannot be read here.`);
        else if (!sheetFileIsRelative(sh.file)) out(sh, `${notRelative(sh.file)}. It is not read.`);
        else if (chain.includes(key)) out(sh, `its file ${sh.file} holds a circuit that contains it (a module cannot contain itself).`);
        else {
          try {
            const child = await fill(normalizeDoc(JSON.parse(await sheetReader(file))), [...chain, key], sheetDir(dir, sh));
            loadedSheetFiles.set(file, child);
            next = { ...sh, doc: child };
          } catch (e) { out(sh, `${sh.file} could not be read (${e instanceof Error ? e.message : e}).`); }
        }
      }
      if (next !== sh) changed = true;
      sheets.push(next);
    }
    return changed ? { ...d, sheets } : d;
  };
  const r = await fill(start, own ? [own] : [], '');
  // the user moved on while the files were read (another tab, an edit): leave that alone
  if (r === start || activeDoc.peek() !== tab || root.peek() !== start) return false;
  const prev = doc.peek();
  const view = resolvePath(r, sheetPath.peek()) ?? r;
  batch(() => { root.value = r; doc.value = view; });
  if (savedRoot === start) savedRoot = r;
  if (cleanRoot === start) cleanRoot = r;
  emit({ ops: [], author: 'file', kind: 'topology', doc: view, prev, root: r, path: sheetPath.peek() });
  return true;
}

function goTo(path: SheetRef[], view: BscDoc, r: BscDoc = root.peek()) {
  const prev = doc.peek();
  batch(() => { root.value = r; sheetPath.value = path; doc.value = view; selection.value = []; highlights.value = null; fitRequest.value++; });
  emit({ ops: [], author: 'user', kind: 'meta', doc: view, prev, root: r, path });
}

/** Open (descend into) a sheet of the current view. Loads file-based sheets through `loader` when needed. */
export async function openSheet(sheetId: string, loader: ((file: string) => Promise<string>) | undefined = sheetReader ?? undefined): Promise<boolean> {
  const cur = doc.peek();
  const sh = (cur.sheets || []).find(s => s.id === sheetId);
  if (!sh) return false;
  const path = [...sheetPath.peek(), { id: sh.id, name: sh.name }];
  let child = sh.doc as BscDoc | undefined;
  let r = root.peek();
  const file = sh.file ? sheetFileKey(pathDir(r, sheetPath.peek()), sh.file) : '';
  if (!child) {
    if (!sh.file || !loader) {
      pushDocDiag({ severity: 'error', code: 'E_FILE', message: `Sheet ${sh.id} (${sh.name}) has no embedded circuit${sh.file ? ` and ${sh.file} cannot be read here` : ''}.`, fix: sh.file ? 'Open the design in the desktop app, or embed the sheet.' : 'Create the sheet contents with "Create subcircuit from selection".', parts: [], at: [], time: null, source: 'editor' });
      return false;
    }
    if (!sheetFileIsRelative(sh.file)) {
      pushDocDiag({ severity: 'error', code: 'E_FILE', message: `Cannot open sheet file ${notRelative(sh.file)}.`, fix: 'Put the file next to the design (or in a folder beside it) and give the sheet a relative path such as stage.bsc or ../blocks/stage.bsc.', parts: [], at: [], time: null, source: 'editor' });
      return false;
    }
    try {
      child = normalizeDoc(JSON.parse(await loader(file)));
    } catch (e) {
      pushDocDiag({ severity: 'error', code: 'E_FILE', message: `Cannot open sheet file ${sh.file}: ${e instanceof Error ? e.message : e}`, fix: 'Check that the file exists next to the design.', parts: [], at: [], time: null, source: 'editor' });
      return false;
    }
    loadedSheetFiles.set(file, child);
    // keep the loaded child in memory (not an edit); serialize() leaves file-backed sheets as references
    const withChild: BscDoc = { ...cur, sheets: (cur.sheets || []).map(s => (s.id === sh.id ? { ...s, doc: child } : s)) };
    const was = r;
    r = replaceAtPath(r, sheetPath.peek(), withChild);
    // loading a file is not an edit: undoing every edit made after it leaves the circuit saved again
    if (savedRoot === was) savedRoot = r;
    if (cleanRoot === was) cleanRoot = r;
  }
  goTo(path, child!, r);
  // a module read from its file now: the engine runs it (the view change alone kept the circuit it had)
  if (r !== root.peek() || !sh.doc) emit({ ops: [], author: 'file', kind: 'topology', doc: child!, prev: cur, root: r, path });
  return true;
}
/** Go up `levels` sheets (default 1). */
export function closeSheet(levels = 1) { gotoSheetLevel(Math.max(0, sheetPath.peek().length - levels)); }
/** Go to breadcrumb level (0 = root). */
export function gotoSheetLevel(level: number) {
  const path = sheetPath.peek().slice(0, Math.max(0, level));
  const view = resolvePath(root.peek(), path);
  if (view) goTo(path, view);
}
/** A sheet whose child lives in its own .bsc file (loaded by openSheet): saved there, referenced from the parent.
 *  Any other sheet with a `doc` stays embedded, whatever its `file` says (imports used `file` for the KiCad source). */
function sheetFileBacked(sh: { file?: string; doc?: unknown }, dir: string, files: Map<string, BscDoc> = loadedSheetFiles): boolean {
  return !!(sh.file && sh.doc && /\.bsc$/i.test(sh.file) && sheetFileIsRelative(sh.file) && files.has(sheetFileKey(dir, sh.file)));
}
/** Child sheet files edited in this session (file relative to the root file's folder -> .bsc text), for saving there. */
export function sheetFilesToSave(r: BscDoc = root.peek(), files: Map<string, BscDoc> = loadedSheetFiles): { file: string; text: string }[] {
  const out: { file: string; text: string }[] = [];
  const walk = (d: BscDoc, dir: string) => { for (const sh of d.sheets || []) { if (sh.doc) { if (sheetFileBacked(sh, dir, files)) out.push({ file: sheetFileKey(dir, sh.file!), text: serialize(sh.doc as BscDoc, false, sheetDir(dir, sh), files) }); walk(sh.doc as BscDoc, sheetDir(dir, sh)); } } };
  walk(r, '');
  return out;
}
/** Write the module files `sheets` (from {@link sheetFilesToSave}) for the circuit just saved at `path`, which was at
 *  `from` before. Each goes beside it ({@link sheetFilePath}). A save into another folder (Save As) writes copies there,
 *  but never over a file already there with other contents: that one belongs to another design, it is left alone and
 *  named in the result. A module's own file (where it was read from) is always written. */
export async function writeSheetFiles(path: string, from: string | null, sheets: { file: string; text: string }[], io: { read: (p: string) => Promise<string>; write: (p: string, text: string) => Promise<void> }): Promise<string[]> {
  const same = (a: string | null, b: string | null) => !!a && !!b && a.replace(/\\/g, '/').toLowerCase() === b.replace(/\\/g, '/').toLowerCase();
  const kept: string[] = [];
  for (const sf of sheets) {
    const to = sheetFilePath(path, sf.file);
    if (to === null) continue;
    if (!same(to, sheetFilePath(from, sf.file))) {
      const there = await io.read(to).then(t => t, () => null);
      if (there !== null && there !== sf.text) { kept.push(to); continue; }
    }
    await io.write(to, sf.text);
  }
  return kept;
}

/** Names of the pins of the module that is open (the sheet on screen is its inside): a net label of such a name ties the pin. */
export function enclosingPins(): string[] {
  const path = sheetPath.peek();
  if (!path.length) return [];
  const parent = resolvePath(root.peek(), path.slice(0, -1));
  return (parent?.sheets?.find(s => s.id === path[path.length - 1].id)?.pins || []).map(p => p.name.trim());
}
/** Move the selection into a new child sheet (one undo step). Returns the new sheet id or null. */
export function createSubcircuitFromSelection(name = 'Subcircuit', author: Author = 'user', pins?: PlanSpec[]): string | null {
  const ids = selection.peek();
  const before = new Set((doc.peek().sheets || []).map(s => s.id));
  const keep = enclosingPins();
  if (!applyOps({ op: 'subcircuit', ids, name, ...(pins ? { pins } : {}), ...(keep.length ? { keep } : {}) }, author)) return null;
  const sh = (doc.peek().sheets || []).find(s => !before.has(s.id));
  if (sh) selection.value = ['sh:' + sh.id];
  return sh ? sh.id : null;
}

/** Turn a blank Subcircuit / IC part into a hierarchical sheet in place (same id and pins, a port per pin inside; one
 *  undo step). Returns the sheet id, or null (the reason goes to Diagnostics). The caller opens it. */
export function subcktToSheet(partId: string, author: Author = 'user'): string | null {
  let r: { ops: Op[]; sheetId: string };
  try { r = sheetFromSubcktOps(doc.peek(), partId); } catch (e) {
    pushDocDiag({ severity: 'error', code: 'E_OP', message: `Cannot edit ${partId} as a subcircuit: ${e instanceof Error ? e.message : String(e)}`, fix: 'Check its pin list (Properties), or draw a sheet with "Create subcircuit from selection".', parts: [partId], at: [], time: null, source: 'editor' });
    return null;
  }
  if (!applyOps(r.ops, author, { summary: `${partId} is now an editable subcircuit (sheet ${r.sheetId})` })) return null;
  selection.value = ['sh:' + r.sheetId];
  return r.sheetId;
}

/** Sheets opened for editing, per document tab (shown as their own tabs after the circuit's tab): sheet id paths. */
export const sheetTabs = signal<Record<number, string[][]>>({});
const pathKey = (ids: string[]) => ids.join('/');
// every sheet the user goes into gets its tab (double-click, Edit subcircuit, breadcrumbs, the agent)
sheetPath.subscribe(p => {
  if (!p.length) return;
  const ids = p.map(r => r.id), id = activeDoc.peek(), cur = sheetTabs.peek()[id] || [];
  if (cur.some(x => pathKey(x) === pathKey(ids))) return;
  sheetTabs.value = { ...sheetTabs.peek(), [id]: [...cur, ids] };
});
/** Close a sheet's tab (the view goes back to the circuit when it was showing that sheet). */
export function closeSheetTab(tab: number, ids: string[]) {
  const cur = sheetTabs.peek()[tab] || [];
  sheetTabs.value = { ...sheetTabs.peek(), [tab]: cur.filter(x => pathKey(x) !== pathKey(ids) && !pathKey(x).startsWith(pathKey(ids) + '/')) };
  const cur2 = sheetPath.peek().map(r => r.id);
  if (tab === activeDoc.peek() && cur2.length >= ids.length && ids.every((x, k) => cur2[k] === x)) gotoSheetLevel(ids.length - 1);
}
/** Show the sheet at `ids` (sheet ids from the root) of the active circuit. False when it no longer exists. */
export async function gotoSheetPath(ids: string[], loader?: (file: string) => Promise<string>): Promise<boolean> {
  const cur = sheetPath.peek().map(r => r.id);
  let k = 0;
  while (k < cur.length && k < ids.length && cur[k] === ids[k]) k++;
  if (k === cur.length && k === ids.length) return true;
  gotoSheetLevel(k);
  for (const id of ids.slice(k)) if (!(await openSheet(id, loader))) return false;
  return true;
}
/** The sheet tabs of a document that still exist, with their names (the sheet's name, its parents' before it). */
export function liveSheetTabs(tab: number): { ids: string[]; name: string }[] {
  const r = tab === activeDoc.peek() ? root.peek() : tabStates.get(tab)?.root;
  if (!r) return [];
  const out: { ids: string[]; name: string }[] = [];
  for (const ids of sheetTabs.peek()[tab] || []) {
    let d: BscDoc | undefined = r;
    const names: string[] = [];
    for (const id of ids) { const sh: any = (d?.sheets || []).find(x => x.id === id); if (!sh) { d = undefined; break; } names.push(sh.name || sh.id); d = sh.doc; }
    if (d) out.push({ ids, name: names.join(' / ') });
  }
  return out;
}

/* ------------------------------------------------------------ document tabs */
/** `name` is the circuit's own name (doc.name); `example`: an opened example, not the user's file until saved. */
export interface DocTab { id: number; title: string; name: string; path: string | null; dirty: boolean; example?: boolean }
interface TabState { root: BscDoc; path: SheetRef[]; file: string | null; dirty: boolean; saved: BscDoc | null; clean: BscDoc | null; undo: Step[]; redo: Step[]; view: { zoom: number; cx: number; cy: number }; selection: string[]; diags: Diag[]; notes: Annotation[]; authors: Record<string, Author>; sheetFiles: Map<string, BscDoc> }
const tabStates = new Map<number, TabState>();
let tabSeq = 1;
const titleOf = (path: string | null, d: BscDoc) => (path ? path.split(/[\\/]/).pop()! : (d.name || 'untitled').replace(/[^\w.-]+/g, '_').toLowerCase() + '.bsc');
/** Open documents (tab strip). The active one is `activeDoc`. */
export const docs = signal<DocTab[]>([{ id: 0, title: titleOf(null, root.peek()), name: root.peek().name, path: null, dirty: false, example: true }]);
export const activeDoc = signal(0);
function setExample(id: number, on: boolean) {
  if (docs.peek().some(t => t.id === id && !!t.example !== on)) docs.value = docs.peek().map(t => (t.id === id ? { ...t, example: on } : t));
}
/** The active tab holds an opened example (named by its title, "example" instead of "saved"; Save asks where). */
export function markExample() { setExample(activeDoc.peek(), true); }

/** Tabs of the guided tour's practice circuit (tutorial/practice.ts): never shown as unsaved, never autosaved, so closing
 *  the window mid-tour neither asks nor leaves a recovery copy. */
const practiceTabs = new Set<number>();
export function markPractice(id: number, on: boolean) { if (on) practiceTabs.add(id); else practiceTabs.delete(id); refreshTabInfo(); }

function refreshTabInfo() {
  const id = activeDoc.peek(), t = titleOf(filePath.peek(), root.peek()), d = dirty.peek() && !practiceTabs.has(activeDoc.peek()), p = filePath.peek(), nm = root.peek().name || 'untitled';
  const list = docs.peek();
  const cur = list.find(x => x.id === id);
  if (cur && cur.title === t && cur.dirty === d && cur.path === p && cur.name === nm) return;
  docs.value = list.map(x => (x.id === id ? { ...x, title: t, dirty: d, path: p, name: nm } : x));
}
onChange(() => refreshTabInfo());
effect(() => { filePath.value; dirty.value; refreshTabInfo(); });

function stashActive() {
  tabStates.set(activeDoc.peek(), {
    root: root.peek(), path: sheetPath.peek(), file: filePath.peek(), dirty: dirty.peek(), saved: savedRoot, clean: cleanRoot,
    undo: undoStack.splice(0), redo: redoStack.splice(0), view: { ...view.peek() }, selection: selection.peek(), diags: docDiags.peek(), notes: annotations.peek(), authors: lastAuthor.peek(), sheetFiles: new Map(loadedSheetFiles),
  });
  refreshTabInfo();
}
function restoreTab(id: number) {
  const st = tabStates.get(id);
  if (!st) return;
  tabStates.delete(id);
  activeDoc.value = id;
  const prev = doc.peek();
  const v = resolvePath(st.root, st.path) || st.root;
  undoStack.length = 0; redoStack.length = 0;
  undoStack.push(...st.undo); redoStack.push(...st.redo);
  batch(() => {
    root.value = st.root; sheetPath.value = resolvePath(st.root, st.path) ? st.path : []; doc.value = v;
    filePath.value = st.file; dirty.value = st.dirty; savedRoot = st.saved; cleanRoot = st.clean; selection.value = st.selection; highlights.value = null;
    // pinned notes and AI badges belong to the tab (switching away and back dropped them)
    lastAuthor.value = st.authors; annotations.value = st.notes; docDiags.value = st.diags;
    loadedSheetFiles.clear(); for (const [k, v] of st.sheetFiles) loadedSheetFiles.set(k, v);
    view.value = { ...st.view, animate: false };
    syncHist();
  });
  emit({ ops: [], author: 'user', kind: 'load', doc: v, prev, root: st.root, path: sheetPath.peek() });
  refreshTabInfo();
}

/** Every open document with unsaved edits (active tab and background tabs), serialised: what autosave keeps. */
export function dirtyDocs(): { title: string; path: string | null; text: string; sheetFiles?: string[]; base?: string }[] {
  const out: { title: string; path: string | null; text: string; sheetFiles?: string[]; base?: string }[] = [];
  // file-backed sheets travel embedded, with their file names so a recovered copy saves them back to their files
  const entry = (title: string, path: string | null, r: BscDoc, files: Map<string, BscDoc> | undefined, id: number, saved: BscDoc | null) => {
    const sheetFiles = sheetFilesToSave(r, files).map(f => f.file);
    const base = baseFor(id, saved, path);
    out.push({ title, path, text: serialize(r, true), ...(sheetFiles.length ? { sheetFiles } : {}), ...(base ? { base } : {}) });
  };
  for (const t of docs.peek()) {
    if (practiceTabs.has(t.id)) continue;
    if (t.id === activeDoc.peek()) { if (dirty.peek()) entry(t.title, filePath.peek(), root.peek(), undefined, t.id, savedRoot); continue; }
    const st = tabStates.get(t.id);
    if (st?.dirty) entry(t.title, st.file, st.root, st.sheetFiles, t.id, st.saved);
  }
  return out;
}
const sessionText = new WeakMap<BscDoc, string>();
/** Every open document in tab order for the start-up session (state/session.ts): title, path, unsaved, example, and the
 *  text (embedded sheets included) unless the tab is a clean file on disk, which is read again at the next start. */
export function sessionDocs(): { id: number; title: string; path: string | null; dirty: boolean; example?: boolean; text: string; sheetFiles?: string[]; base?: string }[] {
  const out: ReturnType<typeof sessionDocs> = [];
  for (const t of docs.peek()) {
    if (practiceTabs.has(t.id)) continue;
    const active = t.id === activeDoc.peek(), st = active ? null : tabStates.get(t.id);
    if (!active && !st) continue;
    const r = active ? root.peek() : st!.root, path = active ? filePath.peek() : st!.file, dd = active ? dirty.peek() : st!.dirty;
    const onDisk = !!path && /^([a-zA-Z]:[\\/]|[\\/])/.test(path) && !dd;
    let text = '';
    if (!onDisk) { text = sessionText.get(r) ?? JSON.stringify(r); sessionText.set(r, text); }
    const files = dd ? sheetFilesToSave(r, active ? loadedSheetFiles : st!.sheetFiles).map(f => f.file) : [];
    const base = dd ? baseFor(t.id, active ? savedRoot : st!.saved, path) : undefined;
    out.push({ id: t.id, title: t.title, path, dirty: dd, ...(t.example ? { example: true } : {}), text, ...(files.length ? { sheetFiles: files } : {}), ...(base ? { base } : {}) });
  }
  return out;
}
/** A recovered autosave copy of the active document: its sheets named in `files` are file-backed again (Save writes them). */
export function adoptSheetFiles(files: string[]) {
  const want = new Set(files);
  const walk = (d: BscDoc, dir: string) => { for (const sh of d.sheets || []) { if (sh.doc && typeof sh.doc === 'object') { const f = sh.file ? sheetFileKey(dir, sh.file) : ''; if (f && want.has(f)) loadedSheetFiles.set(f, sh.doc as BscDoc); walk(sh.doc as BscDoc, sheetDir(dir, sh)); } } };
  walk(root.peek(), '');
}

/** Open a document in a new tab (examples, imports). Returns the tab id, or null when the document is invalid. */
export function openTab(json: string | object, path: string | null = null, author: Author = 'user'): number | null {
  const prevId = activeDoc.peek();
  stashActive();
  const id = tabSeq++;
  docs.value = [...docs.peek(), { id, title: 'untitled.bsc', name: 'untitled', path, dirty: false }];
  activeDoc.value = id;
  if (!openDoc(json, path, author)) {
    // invalid document: drop the tab, go back (keeping the message that says why)
    const why = docDiags.peek().filter(d => d.code === 'E_FILE');
    docs.value = docs.peek().filter(t => t.id !== id);
    restoreTab(prevId);
    for (const d of why) pushDocDiag(d);
    return null;
  }
  refreshTabInfo();
  return id;
}
/** Switch to another open document (keeps each tab's undo history, view and selection). */
export function switchTab(id: number) {
  if (id === activeDoc.peek() || !docs.peek().some(t => t.id === id)) return;
  stashActive();
  restoreTab(id);
}
/** Close a tab (the shell asks about unsaved changes first; `dirty` is in `docs`). The last tab becomes an empty document. */
export function closeTab(id: number) {
  const list = docs.peek();
  const i = list.findIndex(t => t.id === id);
  if (i < 0) return;
  if (list.length === 1) { newDoc(); refreshTabInfo(); return; }
  const rest = list.filter(t => t.id !== id);
  if (id === activeDoc.peek()) {
    const next = rest[Math.max(0, i - 1)];
    docs.value = rest;
    restoreTab(next.id);
  } else {
    tabStates.delete(id);
    docs.value = rest;
  }
}

/* ------------------------------------------------------------ cross-probing (Analysis view) */
/** Set true by the shell while the Analysis view is shown: canvas clicks then request traces instead of selecting. */
export const crossProbe = signal(false);
/**
 * A trace request from the canvas: kind 'v' with `net` (flat net name: label/power/global name with sheet prefix,
 * or "N@x,y" for unnamed nets, x,y = a grid point of the net in the open sheet) and `at`; or kind 'i' with `part`
 * (flat part id, e.g. "S1/R3"). `label` is a ready-made trace name.
 */
export const probeRequest = signal<{ kind: 'v' | 'i'; net?: string; at?: Pt; part?: string; label: string; t: number } | null>(null);
/** Net or part to emphasise on the canvas while its trace is hovered in the waveform viewer (same naming as probeRequest). */
export const netHighlight = signal<{ net?: string; at?: Pt; part?: string } | null>(null);
