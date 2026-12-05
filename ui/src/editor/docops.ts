// Pure document operations. Every edit (user, hotkey, AI) is one of these ops; applyOp returns a new doc.
import { withSpiceNames } from '../engine/spiceNames';
import type { BscDoc, BscLabel, BscPart, BscProbe, BscWire, Pt, BscPower, BscGlobal, BscGraphic, BscSheet, BscPort } from '../engine/types';
import { sheetPinAt, gndDomain, isGroundPower, isBusName } from '../engine/types';
import type { PinDir } from '../engine/types';
import { buildTopology } from '../engine/topology';
import { pkey } from '../engine/types';
import { parseVoltageText } from '../engine/powerSource';
import { keepColours, withColours } from '../engine/probeName';
import { CATALOG, defaultVariant, fitOrient, placePins, xform, isLevel1Mos, mosFitDefaults, mosVariantPresets, type Orient } from './symbols/catalog';
import { pinNames, partLayoutVariant } from './symbols/pins';
import { partSymbol, placePartPins, registerDocSymbols, findSymbol, useDocSymbols, auditSymbol, auxPinPoints, type SymbolDoc } from './symbols/index';
import { bspartToDraft, draftPart } from './bspart';
import { engv } from '../engine/format';
import { storedParam } from '../engine/paramtext';
import { retypePart } from './retype';
import { RATING_KEYS } from './rating';
import { flatten, replaceAtPath, resolvePath } from './flatten';
import { pinContinuity, windingsOf } from './xfmr';
import { boxIssues, issuesAt, nameCells, sheetRect, flagHits } from './modplace';
import { bypassOf, canBypass, canShort } from './bypass';

export type Op =
  | { op: 'add'; part: Partial<BscPart> & { type: string; at?: Pt; rot?: number; mirror?: boolean }; /** false: never put in series with a wire it lands on (paste, duplicate) */ splice?: boolean; /** a copy of a part (paste, duplicate): exactly the source's values and variant, no catalog defaults added */ exact?: boolean }
  | { op: 'wire'; a: Pt; b: Pt; via?: 'hv' | 'vh'; /** a drawn wire: routed so it joins only what its two ends touch */ avoid?: boolean }
  | { op: 'move'; ids: string[]; dx: number; dy: number }
  | { op: 'rotate'; ids: string[]; dir?: 1 | -1 }
  | { op: 'mirror'; ids: string[] }
  | { op: 'set'; id: string; key: string; value: unknown }
  | { op: 'del'; ids: string[] }
  /** leave parts out of the simulation without deleting them: "open" (not fitted), "short" (a wire between the two pins
   *  of a two-pin part), null (back in the circuit). One op for a whole selection. editor/bypass.ts */
  | { op: 'bypass'; ids: string[]; mode: 'open' | 'short' | null }
  | { op: 'label'; name: string; at: Pt; value?: boolean; dir?: BscLabel['dir']; dirHand?: boolean }
  | { op: 'probe'; probe: BscProbe }
  | { op: 'doc'; key: string; value: unknown }
  | { op: 'power'; net: string; at: Pt; style?: string; rot?: number; mirror?: boolean; /** volts: the flag is then an ideal source from its net to the main ground (a name such as "+5V" gives it when absent) */ v?: number | string }
  | { op: 'global'; name: string; at: Pt }
  | { op: 'port'; name: string; at: Pt }
  | { op: 'graphic'; g: BscGraphic }
  | { op: 'sheet'; sheet: Partial<BscSheet> & { name: string; at: Pt } }
  | { op: 'subcircuit'; ids: string[]; name?: string; /** names of the pins of the module this sheet is the inside of: a net label of such a name ties the pin, so it stays out of the new module (a port does the same) */ keep?: string[]; /** the module's pins as the create dialog chose them (names, directions, sides); absent: one pin per crossing net, named after it */ pins?: PlanSpec[] }
  /** Edit a module's pins as a whole list (add, remove, rename, direction, side, order, tie to a net inside): see modpinsOp */
  | { op: 'modpins'; sheet: string; pins: ModPinSpec[] }
  /** One pin's direction (a label; headless `bspice mcp` has this op too): null clears it */
  | { op: 'pindir'; sheet: string; pin: string; dir: PinDir | null }
  | { op: 'bus'; a: Pt; b: Pt; via?: 'hv' | 'vh' }
  | { op: 'busEntry'; at: Pt; to: Pt }
  | { op: 'create_symbol'; symbol: SymbolDoc; replace?: boolean }
  | { op: 'create_part'; bspart: any; replace?: boolean }
  /** give a part a symbol of its own (pins moved to the symbol's pin points, wires stay where they are), or null: back to
   *  the built-in drawing. `base`: the symbol's pin points that match the part's pins now (default: its current symbol). */
  | { op: 'part_symbol'; id: string; symbol: SymbolDoc | null; symPins?: string[]; base?: Pt[] }
  | { op: 'place_part'; partRef: string; at?: Pt; rot?: number; mirror?: boolean; id?: string; p?: Record<string, any> };

/** Change class, used by the live engine: params only -> setParam, otherwise edit (topology). */
export type ChangeKind = 'params' | 'topology' | 'meta' | 'load';

export interface OpResult { doc: BscDoc; summary: string; partIds: string[]; kind: ChangeKind; added?: string[] }

/* ------------------------------------------------------------ element ids */
export const wireId = (w: BscWire) => `w:${w[0]},${w[1]},${w[2]},${w[3]}`;
export const labelId = (l: BscLabel) => `l:${l.name}@${l.at[0]},${l.at[1]}`;
/**
 * After an edit from prev to d: net labels it did not touch are fixed on the side they show now (dirs, by label id, from
 * the geometry of prev), and a moved or renamed one is freed to choose again, unless its side was set by hand. Without
 * this every edit re-chose the sides of all labels in turn, and moving one label flipped others.
 */
export function pinLabelDirs(prev: BscDoc, d: BscDoc, dirs: Map<string, NonNullable<BscLabel['dir']>>): BscDoc {
  const before = new Set(prev.labels.map(labelId));
  const fresh = (d.sheets || []).filter(sh => { const o = (prev.sheets || []).find(x => x.id === sh.id); return !o || o.at[0] !== sh.at[0] || o.at[1] !== sh.at[1] || o.size[0] !== sh.size[0] || o.size[1] !== sh.size[1] || o.name !== sh.name; }).map(sheetRect);
  let changed = false;
  const labels = d.labels.map(l => {
    const id = labelId(l);
    if (!before.has(id)) {
      if (!l.dir || l.dirHand) return l;
      changed = true;
      const { dir: _, ...rest } = l;
      return rest as BscLabel;
    }
    // (a side fixed before, of a label this edit did not touch, that now runs into a new or grown box is freed)
    if (l.dir && !l.dirHand && fresh.some(r => flagHits(l, l.dir!, r))) { changed = true; const { dir: _d, ...rest } = l; return rest as BscLabel; }
    const dir = l.dir ? undefined : dirs.get(id);
    if (!dir) return l;
    // a box that is new or moved or grown must not get the flag fixed in a direction that now runs into it: left free, the
    // layout chooses a side that does not
    if (fresh.length && fresh.some(r => flagHits(l, dir, r))) return l;
    changed = true;
    return { ...l, dir };
  });
  return changed ? { ...d, labels } : d;
}
export const probeId = (p: BscProbe) => `p:${p.label}`;
/** Scope pane new probes go to when the op does not say (the scope the user last clicked); set by the scope dock. */
let probeScopeDefault = 0;
export function setProbeScopeDefault(n: number) { probeScopeDefault = Math.max(0, Math.floor(n) || 0); }
export const powerId = (p: BscPower) => `pw:${p.net}@${p.at[0]},${p.at[1]}`;
export const globalId = (g: BscGlobal) => `g:${g.name}@${g.at[0]},${g.at[1]}`;
export const portId = (p: BscPort) => `po:${p.name}@${p.at[0]},${p.at[1]}`;
export const graphicId = (i: number) => `gr:${i}`;
export const sheetId = (sh: BscSheet) => `sh:${sh.id}`;
export const busId = (w: BscWire) => `bu:${w[0]},${w[1]},${w[2]},${w[3]}`;
export const busEntryId = (e: { at: Pt }) => `be:${e.at[0]},${e.at[1]}`;
export const isWireId = (s: string) => s.startsWith('w:');
export const isLabelId = (s: string) => s.startsWith('l:');
export const isProbeId = (s: string) => s.startsWith('p:');
export function parseWireId(s: string): BscWire | null {
  const m = /^w:(-?\d+),(-?\d+),(-?\d+),(-?\d+)$/.exec(s);
  return m ? [+m[1], +m[2], +m[3], +m[4]] : null;
}

/* ------------------------------------------------------------ helpers */
export function emptyDoc(name = 'untitled'): BscDoc {
  return { bsc: 1, name, sim: { dt: 1e-6, speed: 1e-3, vRange: 10 }, parts: [], wires: [], labels: [], probes: [] };
}

/** Fill in missing arrays/fields; throws Error with an exact message on a malformed document. */
export function normalizeDoc(raw: any, depth = 0): BscDoc {
  if (!raw || typeof raw !== 'object') throw new Error('The file is not a JSON object.');
  if (raw.bsc !== 1) throw new Error(`Unsupported .bsc version: "bsc" is ${JSON.stringify(raw.bsc)}, expected 1.`);
  const d: BscDoc = { ...raw, name: String(raw.name ?? 'untitled'), sim: { ...(raw.sim || {}) } } as BscDoc;
  // `parts: "nope"` used to open as an empty circuit, as if nothing were wrong; missing or null still means none
  for (const k of ['parts', 'wires', 'labels', 'probes'] as const) {
    if (raw[k] !== undefined && raw[k] !== null && !Array.isArray(raw[k])) throw new Error(`"${k}" must be an array.`);
  }
  d.parts = Array.isArray(raw.parts) ? raw.parts : [];
  d.wires = Array.isArray(raw.wires) ? raw.wires : [];
  d.labels = Array.isArray(raw.labels) ? raw.labels : [];
  d.probes = Array.isArray(raw.probes) ? raw.probes : [];
  for (const k of ['symbols', 'partDefs'] as const) {
    if (raw[k] !== undefined && (typeof raw[k] !== 'object' || raw[k] === null || Array.isArray(raw[k]))) throw new Error(`"${k}" must be an object that maps ids to definitions.`);
  }
  for (const k of ['power', 'globals', 'graphics', 'sheets', 'ports', 'buses', 'busEntries'] as const) {
    if (raw[k] !== undefined && !Array.isArray(raw[k])) throw new Error(`"${k}" must be an array.`);
  }
  // names and points of everything drawn: a missing one used to crash every redraw instead of failing here
  d.labels.forEach((l, i) => { if (!l || !isName(l.name) || !isGridPt(l.at)) throw new Error(`labels[${i}] needs "name" and an integer [x, y] "at".`); });
  (d.power || []).forEach((p, i) => { if (!p || !isName(p.net) || !isGridPt(p.at)) throw new Error(`power[${i}] needs "net" and an integer [x, y] "at".`); });
  for (const k of ['globals', 'ports'] as const) (d[k] || []).forEach((g, i) => { if (!g || !isName(g.name) || !isGridPt(g.at)) throw new Error(`${k}[${i}] needs "name" and an integer [x, y] "at".`); });
  (d.graphics || []).forEach((g, i) => { if (!g || typeof g.kind !== 'string' || !isNumPt(g.at)) throw new Error(`graphics[${i}] needs "kind" and an [x, y] "at".`); });
  d.probes.forEach((p, i) => { if (!p || typeof p.label !== 'string' || (p.at !== undefined && !isGridPt(p.at)) || (p.ref !== undefined && !isGridPt(p.ref))) throw new Error(`probes[${i}] needs a "label" and integer [x, y] points.`); });
  // a probe written without "kind" (hand-written or older files) is a voltage probe at its point, or a current probe of
  // its part (a differential one when it has a reference point): without it the scope listed the trace but never read
  // a value ("SW -"). A differential probe ("vd") keeps its kind, and so does a part's physical quantity ("q": `part`
  // and the readout key `q`, from 1.0.0).
  d.probes = d.probes.map(p => (p.kind === 'v' || p.kind === 'vd' || p.kind === 'i' || (p.kind === 'q' && typeof p.part === 'string' && typeof p.q === 'string' && p.q !== '') ? p : { ...p, kind: p.part && !p.at ? 'i' : p.at && p.ref ? 'vd' : 'v' }));
  (d.buses || []).forEach((w, i) => { if (!Array.isArray(w) || w.length !== 4 || w.some(v => !Number.isInteger(v))) throw new Error(`buses[${i}] must be [x1, y1, x2, y2] integers.`); });
  (d.busEntries || []).forEach((e, i) => { if (!e || !isGridPt(e.at) || !isGridPt(e.to)) throw new Error(`busEntries[${i}] needs integer [x, y] "at" and "to".`); });
  if (d.sheets) d.sheets = d.sheets.map((sh, i) => {
    if (!sh || typeof sh.id !== 'string' || !Array.isArray(sh.at) || !Array.isArray(sh.size)) throw new Error(`sheets[${i}] needs "id", "at" and "size".`);
    const out = { ...sh, pins: Array.isArray(sh.pins) ? sh.pins : [] };
    // an embedded child gets the same checks and wire clean-up as the root: a child without "wires" opened and then
    // crashed every redraw, and a wire ending on another one connected on the root sheet but not inside a sheet
    if (sh.doc !== undefined && sh.doc !== null) out.doc = normalizeChild(sh.doc, `Sheet ${sh.id}`, depth);
    return out;
  });
  const ids = new Set<string>();
  d.parts.forEach((p, i) => {
    if (!p || typeof p.id !== 'string' || !p.id) throw new Error(`parts[${i}] has no "id".`);
    if (typeof p.type !== 'string') throw new Error(`Part ${p.id} has no "type".`);
    if (!Array.isArray(p.pins) || p.pins.some(q => !Array.isArray(q) || q.length !== 2 || !Number.isInteger(q[0]) || !Number.isInteger(q[1])))
      throw new Error(`Part ${p.id} has invalid "pins": expected an array of [x, y] integer grid points.`);
    if (ids.has(p.id)) throw new Error(`Part id ${p.id} is used twice.`);
    ids.add(p.id);
  });
  // ngspice's source parameter names (pw, per, td, vo, ...) read as BetterSPICE's, as the engine does (HX4-14)
  d.parts = d.parts.map(p => { const q = withSpiceNames(p.type, p.p); return q === p.p ? p : { ...p, p: q }; });
  registerDocSymbols(d);
  d.wires.forEach((w, i) => {
    if (!Array.isArray(w) || w.length !== 4 || w.some(v => !Number.isInteger(v))) throw new Error(`wires[${i}] must be [x1, y1, x2, y2] integers.`);
  });
  checkBounds(d);
  // wires join only at their ends: a hand- or AI-written file with a wire ending on another one (T-junction) or a pin
  // on a wire is split here, as every edit does, so it opens with the connectivity it shows
  d.wires = normalizeWires(d, true);
  return d;
}

/** Largest grid coordinate a circuit may use. Real boards stay under a few hundred (the biggest example reaches 116); a wire
 *  or pin at 1e9 or 1e300 made the editor, the netlist and the topology walk every cell of it, which froze the window for
 *  10 to 60 s and then failed with "Map maximum size exceeded" (BRK-02). */
export const MAX_COORD = 100000;
/** Refuse a document with a point outside +/- MAX_COORD, naming the part or wire, before anything walks it. */
export function checkBounds(d: BscDoc) {
  const out = (v: unknown) => typeof v === 'number' && !(Math.abs(v) <= MAX_COORD);
  const pts = (q: unknown): boolean => Array.isArray(q) && q.some(v => (Array.isArray(v) ? pts(v) : out(v)));
  const fail = (what: string, q: unknown): never => {
    throw new Error(`${what} is outside the drawing area (${JSON.stringify(q)}): grid coordinates must lie between -${MAX_COORD} and ${MAX_COORD}.`);
  };
  d.parts.forEach(p => { if (pts(p.pins)) fail(`Part ${p.id}`, p.pins.find(q => pts(q))); });
  d.wires.forEach((w, i) => { if (pts(w)) fail(`Wire ${i + 1}`, w); });
  (d.buses || []).forEach((w, i) => { if (pts(w)) fail(`Bus ${i + 1}`, w); });
  d.labels.forEach(l => { if (pts(l.at)) fail(`Label ${l.name}`, l.at); });
  d.probes.forEach(p => { if (pts(p.at) || pts(p.ref)) fail(`Probe ${p.label}`, pts(p.at) ? p.at : p.ref); });
  (d.power || []).forEach(p => { if (pts(p.at)) fail(`Power flag ${p.net}`, p.at); });
  for (const k of ['globals', 'ports'] as const) (d[k] || []).forEach(g => { if (pts(g.at)) fail(`${k === 'ports' ? 'Port' : 'Global label'} ${g.name}`, g.at); });
  (d.graphics || []).forEach((g, i) => { if (pts(g.at) || pts(g.to) || pts(g.pts)) fail(`Graphic ${i + 1}`, g.at); });
  (d.busEntries || []).forEach((e, i) => { if (pts(e.at) || pts(e.to)) fail(`Bus entry ${i + 1}`, e.at); });
  (d.sheets || []).forEach(sh => { if (pts(sh.at) || pts(sh.size)) fail(`Sheet ${sh.id}`, pts(sh.at) ? sh.at : sh.size); });
}

/** normalizeDoc for the circuit embedded in a sheet; the message names the sheet. */
function normalizeChild(doc: unknown, what: string, depth: number): BscDoc {
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) throw new Error(`${what}: "doc" must be a circuit object.`);
  if (depth >= 32) throw new Error(`${what}: sheets are nested more than 32 deep.`);
  try { return normalizeDoc({ bsc: 1, ...doc }, depth + 1); } catch (e) { throw new Error(`${what}: ${e instanceof Error ? e.message : e}`); }
}

/** Isolated ground domains of a sheet, in the order their first symbol appears. */
export function groundDomains(doc: BscDoc): string[] {
  return [...new Set(doc.parts.map(p => (p.type === 'gnd' ? gndDomain(p.p) : '')).filter(Boolean))];
}
/** A domain name no ground, flag, label or global of the sheet uses yet: ISO1, ISO2, ... */
export function freeDomain(doc: BscDoc): string {
  const used = new Set([...groundDomains(doc), ...doc.labels.map(l => l.name), ...(doc.power || []).map(p => p.net), ...(doc.globals || []).map(g => g.name)]);
  let k = 1;
  while (used.has('ISO' + k)) k++;
  return 'ISO' + k;
}
/** Ops renaming domain `from` to `to` in one sheet: every ground symbol, power flag, global and net label of that name. */
export function renameDomainOps(doc: BscDoc, from: string, to: string): Op[] {
  const ops: Op[] = [];
  for (const p of doc.parts) if (p.type === 'gnd' && gndDomain(p.p) === from) ops.push({ op: 'set', id: p.id, key: 'net', value: to });
  for (const p of doc.power || []) if (p.net === from) ops.push({ op: 'set', id: powerId(p), key: 'net', value: to });
  for (const g of doc.globals || []) if (g.name === from) ops.push({ op: 'set', id: globalId(g), key: 'name', value: to });
  const labels = doc.labels.filter(l => l.name === from);
  if (labels.length) ops.push({ op: 'del', ids: labels.map(labelId) }, ...labels.map(l => ({ op: 'label' as const, name: to, at: l.at, value: l.value, dir: l.dir, dirHand: l.dirHand })));
  return ops;
}

export function nextId(doc: BscDoc, type: string, taken?: Set<string>): string {
  const pre = CATALOG[type]?.prefix || type.toUpperCase().slice(0, 2);
  let max = 0;
  const re = new RegExp('^' + pre + '(\\d+)$');
  for (const p of doc.parts) { const m = re.exec(p.id); if (m) max = Math.max(max, +m[1]); }
  // a subcircuit edited as a sheet keeps its id (X1): the next part does not take it again
  for (const sh of doc.sheets || []) { const m = re.exec(sh.id); if (m) max = Math.max(max, +m[1]); }
  if (taken) for (const id of taken) { const m = re.exec(id); if (m) max = Math.max(max, +m[1]); }
  return pre + (max + 1);
}

const eqPt = (a: Pt, b: Pt) => a[0] === b[0] && a[1] === b[1];
const onSegInside = (p: Pt, w: BscWire) => {
  const [x1, y1, x2, y2] = w;
  if (x1 === x2 && p[0] === x1) return p[1] > Math.min(y1, y2) && p[1] < Math.max(y1, y2);
  if (y1 === y2 && p[1] === y1) return p[0] > Math.min(x1, x2) && p[0] < Math.max(x1, x2);
  return false;
};

/** True when a pin put at `q`, inside the wire `own`, would land on another wire that crosses `own` there without a
 *  junction: the pin splits that wire and joins its net to the net of `own`. A part put in series on a wire (a quick
 *  fix, a calculator) checks its pin points with this. */
export function crossedAt(wires: readonly (readonly number[])[], own: readonly number[], q: Pt): boolean {
  if (!onSegInside(q, own as BscWire)) return false;
  const same = (w: readonly number[]) => (w[0] === own[0] && w[1] === own[1] && w[2] === own[2] && w[3] === own[3]) || (w[0] === own[2] && w[1] === own[3] && w[2] === own[0] && w[3] === own[1]);
  return wires.some(w => !same(w) && (onSegInside(q, w as BscWire) || eqPt([w[0], w[1]], q) || eqPt([w[2], w[3]], q)));
}

/** While a long batch of plain additions is applied (a paste or a duplicate of hundreds of parts is one op per part,
 *  wire and label), each op would normalize the whole document again: quadratic, 18 s for 1600 parts. The batch
 *  turns this on, the ops skip their own normalization and the caller normalizes once at the end. */
let deferNormalize = false;
export function setDeferNormalize(on: boolean) { deferNormalize = on; }
/** Ops that only add elements and need no normalized wires from the op before them (cloneOps' vocabulary). */
export function isPlainAddBatch(list: readonly any[]): boolean {
  return list.length > 8 && list.every(o => o && ((o.op === 'add' && o.splice === false) || (o.op === 'wire' && !o.avoid) || o.op === 'label' || o.op === 'power' || o.op === 'global' || o.op === 'port' || o.op === 'probe' || o.op === 'graphic'));
}
const settle = (nd: BscDoc) => { if (!deferNormalize) nd.wires = normalizeWires(nd); };

/** Split wires at connection points lying strictly inside them (T-junctions), drop zero-length and duplicate wires. */
export function normalizeWires(doc: BscDoc, asSaved = false): BscWire[] {
  const pts = new Map<string, Pt>();
  const addPt = (p: Pt) => pts.set(pkey(p[0], p[1]), p);
  for (const w of doc.wires) { addPt([w[0], w[1]]); addPt([w[2], w[3]]); }
  for (const p of doc.parts) for (const q of p.pins) addPt(q);
  for (const l of doc.labels) addPt(l.at);
  for (const p of connPoints(doc)) addPt(p);
  // bucket points by row and column for speed
  const byX = new Map<number, Pt[]>(), byY = new Map<number, Pt[]>();
  for (const p of pts.values()) {
    let a = byX.get(p[0]); if (!a) byX.set(p[0], a = []); a.push(p);
    let b = byY.get(p[1]); if (!b) byY.set(p[1], b = []); b.push(p);
  }
  const out: BscWire[] = [];
  const seen = new Set<string>();
  const push = (w: BscWire) => {
    if (w[0] === w[2] && w[1] === w[3] && !asSaved) return;
    const k1 = `${w[0]},${w[1]},${w[2]},${w[3]}`, k2 = `${w[2]},${w[3]},${w[0]},${w[1]}`;
    if (seen.has(k1) || seen.has(k2)) return;
    seen.add(k1); out.push(w);
  };
  for (const w of doc.wires) {
    const [x1, y1, x2, y2] = w;
    let inner: Pt[] = [];
    if (x1 === x2) inner = (byX.get(x1) || []).filter(p => onSegInside(p, w));
    else if (y1 === y2) inner = (byY.get(y1) || []).filter(p => onSegInside(p, w));
    if (!inner.length) { push(w); continue; }
    const d = (p: Pt) => Math.abs(p[0] - x1) + Math.abs(p[1] - y1);
    inner.sort((a, b) => d(a) - d(b));
    let prev: Pt = [x1, y1];
    for (const p of inner) { push([prev[0], prev[1], p[0], p[1]]); prev = p; }
    push([prev[0], prev[1], x2, y2]);
  }
  // a load (asSaved) keeps the pieces the file has: merging them changed 68 of 715 saved examples on every reopen (BRK-05).
  // The merge changes no connectivity, so the first edit still tidies the wires as before.
  return asSaved ? out : mergeCollinear(out, doc);
}

/** A part dropped onto a wire goes in series with it: after splitting, the wire piece that runs straight from one of
 *  its pins to another of its pins would short the part, so it is removed. Only pieces created by the split go: a wire
 *  the user drew pin to pin (a deliberate bypass) is in `drawn` and stays. */
export function spliceParts(nd: BscDoc, ids: Iterable<string>, drawn: BscWire[]): BscWire[] {
  const sel = new Set(ids);
  const pinOf = new Map<string, string>();
  let any = false;
  for (const p of nd.parts) if (sel.has(p.id) && p.pins.length > 1) for (const q of p.pins) { pinOf.set(pkey(q[0], q[1]), p.id); any = true; }
  if (!any) return nd.wires;
  const had = new Set<string>();
  for (const w of drawn) { had.add(`${w[0]},${w[1]},${w[2]},${w[3]}`); had.add(`${w[2]},${w[3]},${w[0]},${w[1]}`); }
  return nd.wires.filter(w => {
    const a = pinOf.get(pkey(w[0], w[1])), b = pinOf.get(pkey(w[2], w[3]));
    return !(a && a === b && !had.has(`${w[0]},${w[1]},${w[2]},${w[3]}`));
  });
}

/** Connection points other than pins, wire ends and local labels: power flags, globals, ports, sheet pins and the
 *  extra package pins of custom symbols (a tab tied to GND: a wire through it is split there, one ending there is kept). */
export function connPoints(doc: BscDoc): Pt[] {
  const out: Pt[] = [];
  for (const p of doc.parts) if (p.symbol) for (const [q] of auxPinPoints(p as any)) out.push(q);
  for (const p of doc.power || []) out.push(p.at);
  for (const g of doc.globals || []) out.push(g.at);
  for (const p of doc.ports || []) out.push(p.at);
  for (const sh of doc.sheets || []) for (const sp of sh.pins || []) out.push(sheetPinAt(sh, sp));
  return out;
}

/** Join two collinear wires that meet end to end at a point nothing else touches (keeps documents tidy after moves). */
function mergeCollinear(wires: BscWire[], doc: BscDoc): BscWire[] {
  const keep = new Set<string>();
  for (const p of doc.parts) for (const q of p.pins) keep.add(pkey(q[0], q[1]));
  for (const l of doc.labels) keep.add(pkey(l.at[0], l.at[1]));
  for (const p of connPoints(doc)) keep.add(pkey(p[0], p[1]));
  for (const pr of doc.probes) { if (pr.at) keep.add(pkey(pr.at[0], pr.at[1])); if (pr.ref) keep.add(pkey(pr.ref[0], pr.ref[1])); }
  // one pass with an endpoint index (was a restart-per-merge loop: quadratic on big imported documents)
  const ws: (BscWire | null)[] = wires.slice();
  const ends = new Map<string, number[]>();
  const addEnd = (k: string, i: number) => { let l = ends.get(k); if (!l) ends.set(k, l = []); l.push(i); };
  const dropEnd = (k: string, i: number) => { const l = ends.get(k); if (!l) return; const j = l.indexOf(i); if (j >= 0) l.splice(j, 1); };
  ws.forEach((w, i) => { addEnd(pkey(w![0], w![1]), i); addEnd(pkey(w![2], w![3]), i); });
  const queue = [...ends.keys()];
  while (queue.length) {
    const k = queue.pop()!;
    const l = ends.get(k);
    if (!l || l.length !== 2 || keep.has(k)) continue;
    const a = ws[l[0]]!, b = ws[l[1]]!;
    const ha = a[1] === a[3], hb = b[1] === b[3], va = a[0] === a[2], vb = b[0] === b[2];
    if (!((ha && hb && a[1] === b[1]) || (va && vb && a[0] === b[0]))) continue;
    const [px, py] = k.split(',').map(Number);
    const oa: Pt = a[0] === px && a[1] === py ? [a[2], a[3]] : [a[0], a[1]];
    const ob: Pt = b[0] === px && b[1] === py ? [b[2], b[3]] : [b[0], b[1]];
    // the far ends must lie on opposite sides (no overlap)
    if ((oa[0] - px) * (ob[0] - px) + (oa[1] - py) * (ob[1] - py) >= 0) continue;
    const ia = l[0], ib = l[1];
    ws[ia] = null; ws[ib] = null;
    ends.delete(k);
    const ka = pkey(oa[0], oa[1]), kb = pkey(ob[0], ob[1]);
    dropEnd(ka, ia); dropEnd(kb, ib);
    const j = ws.length;
    ws.push([oa[0], oa[1], ob[0], ob[1]]);
    addEnd(ka, j); addEnd(kb, j);
    queue.push(ka, kb);
  }
  return ws.filter((w): w is BscWire => !!w);
}

/** Orientation of a multi-pin part (or null when its pins match no orientation of the symbol). */
export function partOrient(p: BscPart): { o: Orient; off: Pt } | null {
  const us = partSymbol(p as any);
  if (us) return typeof us === 'string' ? null : fitTurned(us.local, p);
  const info = CATALOG[p.type];
  if (!info || info.twoPin) return null;
  return fitTurned(info.pins(partLayoutVariant(p), { ...info.params, ...(p.p || {}) }), p);
}

/** Quarter turns (0-3, clockwise on screen) stored on a one-pin part or a power flag; a missing or odd value is upright. */
export function turnsOf(rot: unknown): number {
  const r = typeof rot === 'number' && isFinite(rot) ? Math.round(rot) : 0;
  return ((r % 4) + 4) % 4;
}
/** fitOrient, except for a part with one pin: that pin cannot show which way the symbol points, so the part carries it
 *  (`rot` quarter turns clockwise, `mirror`), as a power flag does. This is what lets grounds and test points turn. */
function fitTurned(local: Pt[], p: BscPart): { o: Orient; off: Pt } | null {
  if (local.length === 1 && p.pins.length === 1) {
    const o: Orient = { r: turnsOf(p.rot), m: !!p.mirror }, t = xform(o, local[0]);
    return { o, off: [p.pins[0][0] - t[0], p.pins[0][1] - t[1]] };
  }
  return fitOrient(local, p.pins);
}
/** The turn / mirror a point map applies to a symbol that points somewhere (a one-pin part, a power flag): its orientation
 *  after the map. A move leaves it; a quarter turn adds one; a mirror flips it. */
export function turnedOrient(rot: unknown, mirror: unknown, f: (q: Pt) => Pt): { rot: number; mirror: boolean } {
  const z = f([0, 0]), L = (v: Pt): Pt => { const b = f(v); return [b[0] - z[0], b[1] - z[1]]; };
  const cur: Orient = { r: turnsOf(rot), m: !!mirror };
  const nx = L(xform(cur, [1, 0])), ny = L(xform(cur, [0, 1]));
  for (const m of [false, true]) for (let r = 0; r < 4; r++) {
    const a = xform({ r, m }, [1, 0]), b = xform({ r, m }, [0, 1]);
    if (a[0] === nx[0] && a[1] === nx[1] && b[0] === ny[0] && b[1] === ny[1]) return { rot: r, mirror: m };
  }
  return { rot: cur.r, mirror: cur.m };
}
/** `o` with `rot` / `mirror` set from `t` (absent when upright, so files that never turned stay as they were). */
function withTurn<T extends object>(o: T, t: { rot: number; mirror: boolean }): T {
  const r: Record<string, unknown> = { ...(o as Record<string, unknown>) };
  if (t.rot) r.rot = t.rot; else delete r.rot;
  if (t.mirror) r.mirror = true; else delete r.mirror;
  return r as T;
}

function fmtParam(type: string, key: string, v: unknown): string {
  if (key === 'windings' && Array.isArray(v)) return v.map((w: any) => `${w?.name}: ${(w?.turns || []).join('+')} T`).join(', ');
  if (typeof v !== 'number') return JSON.stringify(v);
  const unit: Record<string, string> = { r: 'Ω', c: 'F', l: 'H', v: 'V', amp: type.startsWith('i') ? 'A' : 'V', freq: 'Hz', i: 'A', vset: 'V', rout: 'Ω', ron: 'Ω', roff: 'Ω', fsw: 'Hz', fs: 'Hz' };
  return engv(v, unit[key] || '');
}

/** Connection points a route must keep clear of: a Set (every point is foreign) or point key -> net (-1 = shared by
 *  several nets); a route may touch points and wires of its own net. */
type RoutePts = Set<string> | Map<string, number>;
/** Wires with the net they carry (-1 = foreign to every route). */
type NetWire = { w: BscWire; n: number };

/** True when the polyline touches anything it must not: a connection point of another net other than its two ends,
 *  or a wire of another net except where it crosses one square (interior to interior) or meets it at its own two
 *  ends. Touching would join nets. */
function routeClash(poly: Pt[], F: Pt, M: Pt, wires: NetWire[], pts: RoutePts, net: number): boolean {
  const own = (x: number, y: number) => (x === F[0] && y === F[1]) || (x === M[0] && y === M[1]);
  const foreign = (x: number, y: number) => {
    if (own(x, y)) return false;
    if (pts instanceof Set) return pts.has(pkey(x, y));
    const n = pts.get(pkey(x, y));
    return n !== undefined && (n < 0 || n !== net);
  };
  for (let i = 0; i + 1 < poly.length; i++) {
    const [ax, ay] = poly[i], [bx, by] = poly[i + 1];
    if (ax === bx && ay === by) continue;
    const x0 = Math.min(ax, bx), x1 = Math.max(ax, bx), y0 = Math.min(ay, by), y1 = Math.max(ay, by);
    routeBudget -= wires.length + x1 - x0 + y1 - y0;
    if (x0 === x1) { for (let y = y0; y <= y1; y++) if (foreign(x0, y)) return true; }
    else for (let x = x0; x <= x1; x++) if (foreign(x, y0)) return true;
    for (const { w, n } of wires) {
      if (w[0] !== w[2] && w[1] !== w[3]) continue; // diagonal drawing wires never join
      if (n >= 0 && n === net) continue; // its own net: touching changes nothing
      const ix0 = Math.max(x0, Math.min(w[0], w[2])), ix1 = Math.min(x1, Math.max(w[0], w[2]));
      const iy0 = Math.max(y0, Math.min(w[1], w[3])), iy1 = Math.min(y1, Math.max(w[1], w[3]));
      if (ix0 > ix1 || iy0 > iy1) continue;
      if (ix0 !== ix1 || iy0 !== iy1) return true; // runs along the wire
      if (own(ix0, iy0)) continue;
      const endOfRoute = (ix0 === ax && iy0 === ay) || (ix0 === bx && iy0 === by);
      const endOfWire = (ix0 === w[0] && iy0 === w[1]) || (ix0 === w[2] && iy0 === w[3]);
      if (endOfRoute || endOfWire) return true;
    }
  }
  return false;
}

/** The plain L from F to M (first run along the wire's original direction `hv`). */
export function lRoute(F: Pt, M: Pt, hv: boolean): Pt[] { return [F, hv ? [M[0], F[1]] : [F[0], M[1]], M]; }

/**
 * Route a wire of net `net` between the fixed end F and the moved end M: the straight run or an L bend (the first run
 * along the wire's original direction `hv`), the other L, then Z / U routes with the middle run in a free column or
 * row. The first route that touches no wire or connection point of another net wins: a route that touched one would
 * join nets (two inputs of an op-amp dragged down used to run into each other and short). `bodies` are segments no
 * route may touch (the line between the two pins of a moved part: a wire along it would run through the symbol).
 * Returns null when every route is blocked (the caller ties the ends with net labels instead of shorting nets).
 */
export function routeWire(F: Pt, M: Pt, hv: boolean, wires: BscWire[] | NetWire[], pts: RoutePts, bodies: BscWire[] = [], net = -1, deep = false): Pt[] | null {
  const first = lRoute(F, M, hv), c2: Pt = hv ? [F[0], M[1]] : [M[0], F[1]];
  // only wires near the two ends can be in the way: filter once instead of per candidate. The margin must reach every
  // candidate (span below goes 8 past the ends): a Z route on a row outside it ran along a wire of another net and shorted
  // the two
  const m = 9, bx0 = Math.min(F[0], M[0]) - m, bx1 = Math.max(F[0], M[0]) + m, by0 = Math.min(F[1], M[1]) - m, by1 = Math.max(F[1], M[1]) + m;
  const near: NetWire[] = [];
  for (const x of wires) {
    const nw: NetWire = Array.isArray(x) ? { w: x, n: -1 } : x, w = nw.w;
    if (Math.max(w[0], w[2]) >= bx0 && Math.min(w[0], w[2]) <= bx1 && Math.max(w[1], w[3]) >= by0 && Math.min(w[1], w[3]) <= by1) near.push(nw);
  }
  for (const w of bodies) near.push({ w, n: -1 });
  if (!routeClash(first, F, M, near, pts, net)) return first;
  if (!routeClash([F, c2, M], F, M, near, pts, net)) return [F, c2, M];
  if (routeBudget <= 0) return null; // this edit has searched enough (see ROUTE_BUDGET): only the two Ls were tried
  const cand: Pt[][] = [];
  const span = (a: number, b: number) => {
    const lo = Math.min(a, b), hi = Math.max(a, b), mid = (a + b) / 2, out: number[] = [];
    for (let v = lo - 8; v <= hi + 8; v++) if (v !== a && v !== b) out.push(v);
    // the columns / rows nearest the middle: a long move used to try hundreds, each against every nearby wire
    return out.sort((p, q) => Math.abs(p - mid) - Math.abs(q - mid)).slice(0, 32);
  };
  for (const x of span(F[0], M[0])) cand.push([F, [x, F[1]], [x, M[1]], M]);
  for (const y of span(F[1], M[1])) cand.push([F, [F[0], y], [M[0], y], M]);
  for (const c of cand) if (!routeClash(c, F, M, near, pts, net)) return c;
  return deep ? gridRoute(F, M, near, pts, net) : null;
}

/**
 * Last resort of routeWire (deep): the cheapest orthogonal path (length plus 3 per bend) over the grid around the two ends
 * that touches no connection point or wire of another net, crossing wires only square on and never at an end. Any shape,
 * where the Z and U routes above have one free column or row to choose.
 */
function gridRoute(F: Pt, M: Pt, wires: NetWire[], pts: RoutePts, net: number): Pt[] | null {
  const m = 10, x0 = Math.min(F[0], M[0]) - m, y0 = Math.min(F[1], M[1]) - m, x1 = Math.max(F[0], M[0]) + m, y1 = Math.max(F[1], M[1]) + m;
  const W = x1 - x0 + 1, H = y1 - y0 + 1;
  if (W * H > 12000) return null;
  const at = (x: number, y: number) => (y - y0) * W + (x - x0);
  // per cell: bit 1 a horizontal wire runs through, 2 a vertical one, 4 a wire ends here
  const occ = new Uint8Array(W * H);
  for (const { w, n } of wires) {
    if (n >= 0 && n === net) continue;
    if (w[0] !== w[2] && w[1] !== w[3]) continue;
    const ax = Math.max(Math.min(w[0], w[2]), x0), bx = Math.min(Math.max(w[0], w[2]), x1), ay = Math.max(Math.min(w[1], w[3]), y0), by = Math.min(Math.max(w[1], w[3]), y1);
    if (ax > bx || ay > by) continue;
    for (let y = ay; y <= by; y++) for (let x = ax; x <= bx; x++) occ[at(x, y)] |= w[0] === w[2] ? 2 : 1;
    for (const [ex, ey] of [[w[0], w[1]], [w[2], w[3]]]) if (ex >= x0 && ex <= x1 && ey >= y0 && ey <= y1) occ[at(ex, ey)] |= 4;
  }
  const isF = (x: number, y: number) => x === F[0] && y === F[1], isM = (x: number, y: number) => x === M[0] && y === M[1];
  const pt = (x: number, y: number) => { if (isF(x, y) || isM(x, y)) return false; if (pts instanceof Set) return pts.has(pkey(x, y)); const v = pts.get(pkey(x, y)); return v !== undefined && (v < 0 || v !== net); };
  const inside = (x: number, y: number) => x >= x0 && x <= x1 && y >= y0 && y <= y1;
  const free = (x: number, y: number) => inside(x, y) && (isM(x, y) || (!pt(x, y) && !occ[at(x, y)]));
  const DX = [1, 0, -1, 0], DY = [0, 1, 0, -1];
  const cost = new Map<number, number>(), prev = new Map<number, number>();
  const key = (x: number, y: number, d: number) => (at(x, y) << 2) | d;
  let open: { k: number; x: number; y: number; d: number; c: number }[] = [];
  for (let d = 0; d < 4; d++) { cost.set(key(F[0], F[1], d), 0); open.push({ k: key(F[0], F[1], d), x: F[0], y: F[1], d, c: 0 }); }
  let goal = -1, guard = 0;
  while (open.length && guard++ < 60000) {
    let bi = 0; for (let i = 1; i < open.length; i++) if (open[i].c < open[bi].c) bi = i;
    const cur = open[bi]; open[bi] = open[open.length - 1]; open.pop();
    if (cost.get(cur.k)! < cur.c) continue;
    if (isM(cur.x, cur.y)) { goal = cur.k; break; }
    for (let nd = 0; nd < 4; nd++) {
      if (nd === ((cur.d + 2) & 3)) continue;
      // (leaving the start in a direction, or going on / turning anywhere else: the cell turned in must be free)
      let nx = cur.x + DX[nd], ny = cur.y + DY[nd], extra = 0;
      const o = inside(nx, ny) ? occ[at(nx, ny)] : 1;
      if (!isM(nx, ny) && o && !pt(nx, ny) && !(o & 4) && (nd % 2 === 0 ? o === 2 : o === 1)) { nx += DX[nd]; ny += DY[nd]; extra = 1; } // square across one wire
      if (!free(nx, ny)) continue;
      const c = cur.c + 1 + extra + (nd !== cur.d && !isF(cur.x, cur.y) ? 3 : 0), k = key(nx, ny, nd);
      if (c < (cost.get(k) ?? Infinity)) { cost.set(k, c); prev.set(k, cur.k); open.push({ k, x: nx, y: ny, d: nd, c }); }
    }
  }
  if (goal < 0) return null;
  const cells: Pt[] = [];
  for (let k: number | undefined = goal; k !== undefined; k = prev.get(k)) { const idx = k >> 2; cells.push([x0 + (idx % W), y0 + Math.floor(idx / W)]); }
  cells.reverse();
  const out: Pt[] = [cells[0]];
  for (let i = 1; i + 1 < cells.length; i++) {
    const a = out[out.length - 1], b = cells[i], c = cells[i + 1];
    if (!((a[0] === b[0] && b[0] === c[0]) || (a[1] === b[1] && b[1] === c[1]))) out.push(b);
  }
  out.push(cells[cells.length - 1]);
  return out;
}

/* ------------------------------------------------------------ selection transform with rubber-band wires */
type PtMap = (p: Pt) => Pt;

/** Work allowed for the route search of one edit (wire comparisons + grid steps). Rotating 340 parts of a big sheet
 *  as a group re-routes hundreds of long wires; unbounded, that took 52 s. Past the budget only the two Ls are tried. */
const ROUTE_BUDGET = 4e6;
let routeBudget = ROUTE_BUDGET;

const topoCache = new WeakMap<BscDoc, ReturnType<typeof buildTopology>>();
/** Topology of a document, built once per document object (drag previews ask every frame). */
function topologyOf(d: BscDoc) { let t = topoCache.get(d); if (!t) topoCache.set(d, t = buildTopology(d)); return t; }

/** Net labels that join the ends of rubber bands no route could reach without touching another net: the net's own
 *  label name when it has one, else the next free NET<n>. */
function tieLabels(doc: BscDoc, labels: BscLabel[], tie: { net: number; at: Pt[] }[], topo: ReturnType<typeof buildTopology>): BscLabel[] {
  // every name of this sheet and of the sheets inside it: a new NET<k> must not meet a global label of a child sheet
  // (the engine keeps sheet-local labels apart, but a name used nowhere needs no rule to stay apart)
  const taken = new Set<string>();
  const names = (d: BscDoc, depth: number) => {
    for (const x of [...d.labels.map(l => l.name), ...(d.power || []).map(p => p.net), ...(d.globals || []).map(g => g.name), ...(d.ports || []).map(p => p.name)]) taken.add(x);
    if (depth < 16) for (const sh of d.sheets || []) if (sh.doc && typeof sh.doc === 'object') names(sh.doc as BscDoc, depth + 1);
  };
  names(doc, 0);
  const named = new Map<number, string>(), out: BscLabel[] = [];
  let k = 1;
  for (const t of tie) {
    let name = named.get(t.net);
    if (!name) {
      const nm = t.net >= 0 ? topo.netNames.get(t.net) : undefined;
      if (nm && doc.labels.some(l => l.name === nm)) name = nm;
      else { while (taken.has('NET' + k)) k++; name = 'NET' + k; taken.add(name); }
      if (t.net >= 0) named.set(t.net, name);
    }
    for (const q of t.at) if (![...labels, ...out].some(l => l.name === name && l.at[0] === q[0] && l.at[1] === q[1])) out.push({ name, at: [q[0], q[1]] });
  }
  return out;
}

/** Offset (from (dx, dy) on) at which no pin of the turned sheet lands on anything of another net: elements that stay,
 *  turned elements of the selection (wires ending on a pin of a selected sheet follow it and are routed later). */
function sheetClear(doc: BscDoc, sel: Set<string>, f: PtMap, sh: BscSheet, dx: number, dy: number): Pt {
  const topo = topologyOf(doc), occ = new Map<string, number>(), segs: { w: BscWire; n: number }[] = [];
  const net = (q: Pt) => topo.netOf.get(pkey(q[0], q[1])) ?? -1;
  const put = (selected: boolean, q: Pt) => { const t = selected ? f(q) : q, k = pkey(t[0], t[1]), n = net(q), o = occ.get(k); occ.set(k, o === undefined || o === n ? n : -1); };
  for (const p of doc.parts) for (const q of p.pins) put(sel.has(p.id), q);
  for (const l of doc.labels) put(sel.has(labelId(l)), l.at);
  for (const p of doc.power || []) put(sel.has(powerId(p)), p.at);
  for (const g of doc.globals || []) put(sel.has(globalId(g)), g.at);
  for (const p of doc.ports || []) put(sel.has(portId(p)), p.at);
  const onSelSheet = new Set<string>();
  for (const o of doc.sheets || []) for (const sp of o.pins || []) { const q = sheetPinAt(o, sp); if (sel.has(sheetId(o))) onSelSheet.add(pkey(q[0], q[1])); else put(false, q); }
  doc.wires.forEach((w, i) => {
    if (onSelSheet.has(pkey(w[0], w[1])) || onSelSheet.has(pkey(w[2], w[3]))) return;
    const mine = sel.has(wireId(w));
    const p = mine ? f([w[0], w[1]]) : [w[0], w[1]], q = mine ? f([w[2], w[3]]) : [w[2], w[3]];
    segs.push({ w: [p[0], p[1], q[0], q[1]], n: topo.wireNet[i] });
  });
  const on = (q: Pt, w: BscWire) => (w[0] === w[2] ? q[0] === w[0] && q[1] >= Math.min(w[1], w[3]) && q[1] <= Math.max(w[1], w[3]) : w[1] === w[3] && q[1] === w[1] && q[0] >= Math.min(w[0], w[2]) && q[0] <= Math.max(w[0], w[2]));
  const clear = (ox: number, oy: number) => (sh.pins || []).every(sp => {
    const p = sheetPinAt(sh, sp), q: Pt = [p[0] + ox, p[1] + oy], n = net(p), o = occ.get(pkey(q[0], q[1]));
    return (o === undefined || o === n) && !segs.some(x => x.n !== n && on(q, x.w));
  });
  if (clear(dx, dy)) return [dx, dy];
  for (let d = 2; d <= 60; d += 2) for (const [sx, sy] of [[0, -d], [0, d], [-d, 0], [d, 0]]) if (clear(dx + sx, dy + sy)) return [dx + sx, dy + sy];
  return [dx, dy];
}

/** The side a flag pointing `dir` from `at` points to after the point map `f` (a turn or a mirror; a move gives the same side). */
export function turnedSide(at: Pt, dir: NonNullable<BscLabel['dir']>, f: PtMap): NonNullable<BscLabel['dir']> {
  const v = { r: [1, 0], d: [0, 1], l: [-1, 0], u: [0, -1] }[dir];
  const o = f(at), e = f([at[0] + v[0], at[1] + v[1]] as Pt);
  const dx = e[0] - o[0], dy = e[1] - o[1];
  if (Math.abs(dx) >= Math.abs(dy)) return dx > 0 ? 'r' : dx < 0 ? 'l' : dir;
  return dy > 0 ? 'd' : 'u';
}

/** A text box turns with the circuit: its `angle` (degrees, counter-clockwise on screen) follows the map. A move changes
 *  nothing; a mirror keeps the text readable (it flips the slope, not the letters). */
function turnedText(g: BscGraphic, f: PtMap): { angle?: number } {
  const z = f([0, 0]), a = L2(f, z, [1, 0]), b = L2(f, z, [0, 1]);
  if (a[0] === 1 && a[1] === 0 && b[0] === 0 && b[1] === 1) return {};
  const ang = typeof g.angle === 'number' ? g.angle : 0, th = -ang * Math.PI / 180;
  const flip = a[0] * b[1] - a[1] * b[0] < 0;
  let out: number;
  if (flip) out = (360 - ang) % 360;
  else { const v = L2(f, z, [Math.cos(th), Math.sin(th)]); out = ((Math.round(-Math.atan2(v[1], v[0]) * 180 / Math.PI) % 360) + 360) % 360; }
  return { angle: out };
}
/** `g` with the turned text angle (no `angle` key when the text is upright, as files that never turned it). */
function withAngle(g: BscGraphic, t: { angle?: number }): BscGraphic {
  if (t.angle === undefined) return g;
  const r: BscGraphic = { ...g };
  if (t.angle) r.angle = t.angle; else delete r.angle;
  return r;
}
const L2 = (f: PtMap, z: Pt, v: Pt): Pt => { const b = f(v); return [b[0] - z[0], b[1] - z[1]]; };

function transformSelection(doc: BscDoc, ids: string[], f: PtMap, turning = false): BscDoc {
  routeBudget = ROUTE_BUDGET;
  const sel = new Set(ids);
  const moved = new Map<string, Pt>(); // original point key -> new point (for attached wires)
  const parts = doc.parts.map(p => {
    if (!sel.has(p.id)) return p;
    const pins = p.pins.map(q => { const n = f(q); moved.set(pkey(q[0], q[1]), n); return n; });
    // one pin cannot show a turn: the part keeps its own orientation (grounds, test points, antennas turn with the circuit)
    return pins.length === 1 ? withTurn({ ...p, pins }, turnedOrient(p.rot, p.mirror, f)) : { ...p, pins };
  });
  const selWires = new Set<number>();
  doc.wires.forEach((w, i) => { if (sel.has(wireId(w))) selWires.add(i); });
  const wires: BscWire[] = [];
  doc.wires.forEach((w, i) => {
    if (selWires.has(i)) {
      const a = f([w[0], w[1]]), b = f([w[2], w[3]]);
      moved.set(pkey(w[0], w[1]), a); moved.set(pkey(w[2], w[3]), b);
    }
  });
  /** pins of selected sheets: original point key -> new point */
  const sheetPins = new Map<string, Pt>();
  const sheets = doc.sheets ? doc.sheets.map(sh => {
    if (!sel.has(sheetId(sh))) return sh;
    // sheets translate only (rotate / mirror keep the box upright): use the move of the box's centre. The top-left
    // corner's move shifted a sheet turned on its own by its width (the corner went round the centre to another corner)
    const c: Pt = [sh.at[0] + (sh.size?.[0] ?? 0) / 2, sh.at[1] + (sh.size?.[1] ?? 0) / 2], n = f(c);
    let dx = Math.round(n[0] - c[0]), dy = Math.round(n[1] - c[1]);
    // a turn: everything around the box turns while it only moves, so one of its pins can land on something of another
    // net. It steps aside until none does (a turn is not a drop, see selectionMap).
    if (turning) { const off = sheetClear(doc, sel, f, sh, dx, dy); dx = off[0]; dy = off[1]; }
    for (const sp of sh.pins) { const p = sheetPinAt(sh, sp), q: Pt = [p[0] + dx, p[1] + dy]; moved.set(pkey(p[0], p[1]), q); sheetPins.set(pkey(p[0], p[1]), q); }
    return { ...sh, at: [sh.at[0] + dx, sh.at[1] + dy] as Pt };
  }) : undefined;
  // a name on a pin of a selected sheet stays on that pin (sheets only translate; turned on its own it left the pin open)
  const mvPt = (q: Pt) => sheetPins.get(pkey(q[0], q[1])) ?? f(q);
  const labels = doc.labels.map(l => {
    if (!sel.has(labelId(l))) return l;
    const at = mvPt(l.at); moved.set(pkey(l.at[0], l.at[1]), at);
    // a turn or a mirror turns the flag with the circuit (a move leaves it); an unset side is chosen again afterwards
    return l.dir ? { ...l, at, dir: turnedSide(l.at, l.dir, f) } : { ...l, at };
  });
  const mvAt = <T extends { at: Pt }>(o: T): T => { const at = mvPt(o.at); moved.set(pkey(o.at[0], o.at[1]), at); return { ...o, at }; };
  const power = doc.power ? doc.power.map(p => (sel.has(powerId(p)) ? withTurn(mvAt(p), turnedOrient(p.rot, p.mirror, f)) : p)) : undefined;
  const globals = doc.globals ? doc.globals.map(g => (sel.has(globalId(g)) ? mvAt(g) : g)) : undefined;
  const ports = doc.ports ? doc.ports.map(p => (sel.has(portId(p)) ? mvAt(p) : p)) : undefined;
  const fx = (q: [number, number]) => f(q as Pt) as [number, number];
  const graphics = doc.graphics ? doc.graphics.map((g, i) => (sel.has(graphicId(i))
    ? withAngle({ ...g, at: fx(g.at), ...(g.to ? { to: fx(g.to) } : {}), ...(g.pts ? { pts: g.pts.map(fx) } : {}) }, g.kind === 'text' ? turnedText(g, f) : {}) : g)) : undefined;
  const buses = doc.buses ? doc.buses.map(w => { if (!sel.has(busId(w))) return w; const a = f([w[0], w[1]]), b = f([w[2], w[3]]); return [a[0], a[1], b[0], b[1]] as BscWire; }) : undefined;
  const busEntries = doc.busEntries ? doc.busEntries.map(e => (sel.has(busEntryId(e)) ? { ...e, at: f(e.at), to: f(e.to) } : e)) : undefined;
  // Wires with one moved end are re-routed from their fixed end to the moved end (rubber band); so are the unselected
  // pins / labels that touched a moved point (they keep their connection through a new wire). The routes are chosen
  // after everything else is placed, so they can keep clear of it (see routeWire). Every element keeps the net it had
  // before the edit: a route may touch its own net, never another one.
  const topo = topologyOf(doc);
  const netAt = (q: Pt) => topo.netOf.get(pkey(q[0], q[1])) ?? -1;
  const wireNets: number[] = [];
  const bends: { fixed: Pt; mov: Pt; hv: boolean; net: number }[] = [];
  doc.wires.forEach((w, i) => {
    if (selWires.has(i)) {
      // an end on a pin of a selected sheet follows that pin (sheets only translate; a turned wire end left the pin open)
      const sa = sheetPins.get(pkey(w[0], w[1])), sb = sheetPins.get(pkey(w[2], w[3]));
      const a = sa || f([w[0], w[1]]), b = sb || f([w[2], w[3]]);
      if ((sa || sb) && a[0] !== b[0] && a[1] !== b[1]) { bends.push({ fixed: sa ? a : b, mov: sa ? b : a, hv: w[1] === w[3], net: topo.wireNet[i] }); return; }
      wires.push([a[0], a[1], b[0], b[1]]); wireNets.push(topo.wireNet[i]); return;
    }
    const ma = moved.get(pkey(w[0], w[1])), mb = moved.get(pkey(w[2], w[3]));
    if (!ma && !mb) { wires.push(w); wireNets.push(topo.wireNet[i]); return; }
    const a: Pt = ma || [w[0], w[1]], b: Pt = mb || [w[2], w[3]];
    if (a[0] === b[0] && a[1] === b[1]) return;
    // a straight stretch is routed too: it may now run over a pin of another net
    bends.push({ fixed: ma ? b : a, mov: ma ? a : b, hv: w[1] === w[3], net: topo.wireNet[i] });
  });
  const stay = new Set<string>();
  for (const p of doc.parts) if (!sel.has(p.id)) for (const q of p.pins) stay.add(pkey(q[0], q[1]));
  for (const l of doc.labels) if (!sel.has(labelId(l))) stay.add(pkey(l.at[0], l.at[1]));
  for (const p of doc.power || []) if (!sel.has(powerId(p))) stay.add(pkey(p.at[0], p.at[1]));
  for (const g of doc.globals || []) if (!sel.has(globalId(g))) stay.add(pkey(g.at[0], g.at[1]));
  for (const p of doc.ports || []) if (!sel.has(portId(p))) stay.add(pkey(p.at[0], p.at[1]));
  for (const sh of doc.sheets || []) if (!sel.has(sheetId(sh))) for (const sp of sh.pins) { const q = sheetPinAt(sh, sp); stay.add(pkey(q[0], q[1])); }
  for (const [k, np] of moved) {
    if (!stay.has(k)) continue;
    const [ox, oy] = k.split(',').map(Number);
    if (ox === np[0] && oy === np[1]) continue;
    bends.push({ fixed: [ox, oy], mov: np, hv: ox !== np[0] || oy === np[1], net: topo.netOf.get(k) ?? -1 });
  }
  const tie: { net: number; at: Pt[] }[] = [];
  if (bends.length) {
    // every connection point with the net it carries (-1 where a moved point landed on another net's point)
    const pts = new Map<string, number>();
    const put = (q: Pt, n: number) => { const k = pkey(q[0], q[1]), o = pts.get(k); pts.set(k, o === undefined || o === n ? n : -1); };
    // pins of moved parts are foreign even to their own net: a route through one would be cut by spliceParts
    parts.forEach((p, i) => p.pins.forEach((q, j) => put(q, sel.has(p.id) ? -1 : topo.pinNets[i]?.[j] ?? -1)));
    labels.forEach((l, i) => put(l.at, netAt(doc.labels[i].at)));
    const flags = (now: { at: Pt }[] | undefined, was: { at: Pt }[] | undefined) => (now || []).forEach((o, i) => put(o.at, netAt(was![i].at)));
    flags(power, doc.power); flags(globals, doc.globals); flags(ports, doc.ports);
    (sheets || []).forEach((sh, i) => sh.pins.forEach(sp => put(sheetPinAt(sh, sp), netAt(sheetPinAt(doc.sheets![i], sp)))));
    for (const bd of bends) put(bd.fixed, bd.net); // a route must not run through another wire's fixed end
    const bodies: BscWire[] = [];
    for (const p of parts) if (sel.has(p.id) && p.pins.length === 2 && (p.pins[0][0] === p.pins[1][0] || p.pins[0][1] === p.pins[1][1])) bodies.push([p.pins[0][0], p.pins[0][1], p.pins[1][0], p.pins[1][1]]);
    const nw: NetWire[] = wires.map((w, i) => ({ w, n: wireNets[i] }));
    for (const bd of bends) {
      const route = routeWire(bd.fixed, bd.mov, bd.hv, nw, pts, bodies, bd.net);
      // every route blocked: the two ends are tied by net labels instead of a wire that would short two nets
      if (!route) { tie.push({ net: bd.net, at: [bd.fixed, bd.mov] }); continue; }
      for (let i = 0; i + 1 < route.length; i++) {
        const w: BscWire = [route[i][0], route[i][1], route[i + 1][0], route[i + 1][1]];
        wires.push(w); wireNets.push(bd.net); nw.push({ w, n: bd.net });
      }
    }
  }
  if (tie.length) labels.push(...tieLabels(doc, labels, tie, topo));
  const probes = doc.probes.map(pr => {
    const out = { ...pr };
    if (pr.at) { const m = moved.get(pkey(pr.at[0], pr.at[1])); if (m) out.at = m; }
    if (pr.ref) { const m = moved.get(pkey(pr.ref[0], pr.ref[1])); if (m) out.ref = m; }
    return out;
  });
  const nd: BscDoc = { ...doc, parts, wires, labels, probes };
  if (power) nd.power = power;
  if (globals) nd.globals = globals;
  if (ports) nd.ports = ports;
  if (graphics) nd.graphics = graphics;
  if (sheets) nd.sheets = sheets;
  if (buses) nd.buses = buses;
  if (busEntries) nd.busEntries = busEntries;
  // the drag preview skips the clean-up (split at T points, merge, splice into a wire): the drop does it
  if (fastPreview) return nd;
  nd.wires = normalizeWires(nd);
  nd.wires = spliceParts(nd, ids, wires);
  return nd;
}

let fastPreview = false;
/** The document as it would look with `ids` moved by (dx, dy), for the drag preview only (no wire clean-up). */
export function previewMove(doc: BscDoc, ids: string[], dx: number, dy: number): BscDoc {
  if (!dx && !dy) return doc;
  fastPreview = true;
  try { return transformSelection(doc, ids, q => [q[0] + dx, q[1] + dy]); } finally { fastPreview = false; }
}

/** Bounding box (grid) of the selected elements' points. */
export function selectionPoints(doc: BscDoc, ids: string[]): Pt[] {
  const sel = new Set(ids), pts: Pt[] = [];
  for (const p of doc.parts) if (sel.has(p.id)) pts.push(...p.pins);
  for (const w of doc.wires) if (sel.has(wireId(w))) pts.push([w[0], w[1]], [w[2], w[3]]);
  for (const l of doc.labels) if (sel.has(labelId(l))) pts.push(l.at);
  for (const p of doc.power || []) if (sel.has(powerId(p))) pts.push(p.at);
  for (const g of doc.globals || []) if (sel.has(globalId(g))) pts.push(g.at);
  for (const p of doc.ports || []) if (sel.has(portId(p))) pts.push(p.at);
  (doc.graphics || []).forEach((g, i) => { if (sel.has(graphicId(i))) { pts.push(g.at as Pt); if (g.to) pts.push(g.to as Pt); if (g.pts) pts.push(...(g.pts as Pt[])); } });
  for (const sh of doc.sheets || []) if (sel.has(sheetId(sh))) pts.push(sh.at, [sh.at[0] + sh.size[0], sh.at[1] + sh.size[1]]);
  for (const w of doc.buses || []) if (sel.has(busId(w))) pts.push([w[0], w[1]], [w[2], w[3]]);
  for (const e of doc.busEntries || []) if (sel.has(busEntryId(e))) pts.push(e.at, e.to);
  return pts;
}
function center(pts: Pt[]): Pt {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of pts) { x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]); }
  return [Math.round((x0 + x1) / 2), Math.round((y0 + y1) / 2)];
}

/** The point map of a move / rotate / mirror op (rotation and mirror act about the centre of the selection), or null when
 *  there is nothing to transform. Shared by applyOp and by the UI, which re-selects the moved elements under their new ids. */
export function selectionMap(doc: BscDoc, op: { op: 'move'; ids: string[]; dx: number; dy: number } | { op: 'rotate'; ids: string[]; dir?: 1 | -1 } | { op: 'mirror'; ids: string[] }): PtMap | null {
  if (op.op === 'move') return q => [q[0] + op.dx, q[1] + op.dy];
  const f = turnMap(doc, op);
  if (!f || !landsOnOtherNet(doc, op.ids, f)) return f;
  // A turn or flip is not a drop: it must not join nets by where a pin happens to land (mirroring a diode whose pin abuts
  // the next part put its other pin on that part and shorted the diode). The selection steps aside until nothing joins.
  for (let d = 2; d <= 60; d += 2) for (const [sx, sy] of [[0, -d], [0, d], [-d, 0], [d, 0]]) {
    const g: PtMap = q => { const r = f(q); return [r[0] + sx, r[1] + sy]; };
    if (!landsOnOtherNet(doc, op.ids, g)) return g;
  }
  return f;
}

/** True when the map puts a selected connection point on something of another net that stays where it is, or a selected
 *  wire across such a point. Wires with an end on a moved point do not count: they are routed afterwards (routeWire). */
export function landsOnOtherNet(doc: BscDoc, ids: string[], f: PtMap): boolean {
  const sel = new Set(ids), topo = topologyOf(doc);
  const net = (q: Pt) => topo.netOf.get(pkey(q[0], q[1])) ?? -1;
  const stay = new Map<string, number>(), from: Pt[] = [];
  const add = (selected: boolean, q: Pt) => { if (selected) from.push(q); else stay.set(pkey(q[0], q[1]), net(q)); };
  for (const p of doc.parts) for (const q of p.pins) add(sel.has(p.id), q);
  for (const l of doc.labels) add(sel.has(labelId(l)), l.at);
  for (const p of doc.power || []) add(sel.has(powerId(p)), p.at);
  for (const g of doc.globals || []) add(sel.has(globalId(g)), g.at);
  for (const p of doc.ports || []) add(sel.has(portId(p)), p.at);
  for (const sh of doc.sheets || []) for (const sp of sh.pins || []) { const q = sheetPinAt(sh, sp); if (!sel.has(sheetId(sh))) stay.set(pkey(q[0], q[1]), net(q)); }
  const movedKeys = new Set(from.map(q => pkey(q[0], q[1])));
  const selWires: { a: Pt; b: Pt; n: number }[] = [], fixed: { w: BscWire; n: number }[] = [];
  doc.wires.forEach((w, i) => {
    if (sel.has(wireId(w))) { selWires.push({ a: f([w[0], w[1]]), b: f([w[2], w[3]]), n: topo.wireNet[i] }); movedKeys.add(pkey(w[0], w[1])); movedKeys.add(pkey(w[2], w[3])); }
  });
  doc.wires.forEach((w, i) => {
    if (sel.has(wireId(w))) return;
    const ka = pkey(w[0], w[1]), kb = pkey(w[2], w[3]), ma = movedKeys.has(ka), mb = movedKeys.has(kb);
    if (!ma && !mb) fixed.push({ w, n: topo.wireNet[i] });
    // the wire is routed anew, but from this end, which stays (a junction of wires that all go elsewhere too)
    else if (ma !== mb) stay.set(ma ? kb : ka, topo.wireNet[i]);
  });
  const onWire = (q: Pt, w: BscWire) => (w[0] === w[2] ? q[0] === w[0] && q[1] >= Math.min(w[1], w[3]) && q[1] <= Math.max(w[1], w[3])
    : w[1] === w[3] && q[1] === w[1] && q[0] >= Math.min(w[0], w[2]) && q[0] <= Math.max(w[0], w[2]));
  const clash = (q: Pt, n: number) => {
    const s = stay.get(pkey(q[0], q[1]));
    return (s !== undefined && s !== n) || fixed.some(x => x.n !== n && onWire(q, x.w));
  };
  for (const q of from) if (clash(f(q), net(q))) return true;
  for (const w of selWires) {
    if (clash(w.a, w.n) || clash(w.b, w.n)) return true;
    if (selWires.length > 64) continue;
    const seg: BscWire = [w.a[0], w.a[1], w.b[0], w.b[1]];
    for (const [k, n] of stay) if (n !== w.n) { const [x, y] = k.split(',').map(Number); if (onWire([x, y], seg)) return true; }
    // running along a wire that stays (crossing one square does not join)
    for (const x of fixed) if (x.n !== w.n && (onWire([x.w[0], x.w[1]], seg) || onWire([x.w[2], x.w[3]], seg))) return true;
  }
  return false;
}

/** The rotation or mirror of the selection in place (see selectionMap). */
function turnMap(doc: BscDoc, op: { op: 'rotate'; ids: string[]; dir?: 1 | -1 } | { op: 'mirror'; ids: string[] }): PtMap | null {
  const all = selectionPoints(doc, op.ids);
  if (!all.length) return null;
  // graphics (text boxes) may sit on fractional points: the centre comes from the grid points alone, which a turn maps
  // onto grid points, so it stays where it is and four turns are the identity (a centre rounded from the text boxes'
  // corners moved with every turn and walked the selection 2 grid units per round)
  const grid = all.filter(p => Number.isInteger(p[0]) && Number.isInteger(p[1]));
  const whole = grid.length > 0;
  const pts = whole ? grid : all;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of pts) { x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]); }
  if (op.op === 'mirror') {
    // about the exact centre of the selection: x -> (x0 + x1) - x stays on the grid and mirroring twice is the identity
    const sx = whole ? x0 + x1 : 2 * Math.round((x0 + x1) / 2);
    return q => [sx - q[0], q[1]];
  }
  // A quarter turn about (cx, cy) keeps grid points on the grid only when cx and cy are both whole or both half
  // numbers. The exact centre of the selection is used when it qualifies, so turning four times returns every
  // point to where it started. Otherwise (odd width with even height or the reverse) the turn is about the anchor of
  // the first part, which stays put however often the selection is turned, or about a rounded centre.
  let cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  if (!whole) [cx, cy] = center(pts);
  else if (((x0 + x1) & 1) !== ((y0 + y1) & 1)) {
    const anchored = doc.parts.find(p => op.ids.includes(p.id) && partOrient(p));
    const o = anchored ? partOrient(anchored) : null;
    // no part with an orientation (two-pin parts, wires): the first point of the selection, which a turn about it
    // keeps in place (a rounded centre moved with every turn and walked the selection across the sheet)
    [cx, cy] = o ? o.off : pts[0];
  }
  const dir = op.dir || 1;
  return q => (dir > 0 ? [cx - (q[1] - cy), cy + (q[0] - cx)] : [cx + (q[1] - cy), cy - (q[0] - cx)]);
}

/** Every selectable element id of a document (parts, wires, labels, flags, graphics, sheets, buses; probes on request). */
export function elementIds(d: BscDoc, probes = true): string[] {
  const ids: string[] = [];
  d.parts.forEach(p => ids.push(p.id));
  d.wires.forEach(w => ids.push(wireId(w)));
  d.labels.forEach(l => ids.push(labelId(l)));
  if (probes) d.probes.forEach(p => ids.push(probeId(p)));
  (d.power || []).forEach(p => ids.push(powerId(p)));
  (d.globals || []).forEach(g => ids.push(globalId(g)));
  (d.ports || []).forEach(p => ids.push(portId(p)));
  (d.graphics || []).forEach((_, i) => ids.push(graphicId(i)));
  (d.sheets || []).forEach(sh => ids.push(sheetId(sh)));
  (d.buses || []).forEach(w => ids.push(busId(w)));
  (d.busEntries || []).forEach(e => ids.push(busEntryId(e)));
  return ids;
}

/** Element ids after their points went through f (wire / label / flag / bus ids carry coordinates). */
export function mapIds(ids: string[], f: (p: Pt) => Pt): string[] {
  return ids.map(id => {
    const w = /^(w|bu):(-?\d+),(-?\d+),(-?\d+),(-?\d+)$/.exec(id);
    if (w) { const a = f([+w[2], +w[3]]), b = f([+w[4], +w[5]]); return `${w[1]}:${a[0]},${a[1]},${b[0]},${b[1]}`; }
    const l = /^(l|pw|g|po):(.*)@(-?\d+),(-?\d+)$/.exec(id);
    if (l) { const a = f([+l[3], +l[4]]); return `${l[1]}:${l[2]}@${a[0]},${a[1]}`; }
    const e = /^be:(-?\d+),(-?\d+)$/.exec(id);
    if (e) { const a = f([+e[1], +e[2]]); return `be:${a[0]},${a[1]}`; }
    return id;
  });
}

/** The monitor's probes follow a module's pins: those of a removed pin go, those of a renamed pin take the new name. */
function followPinProbes(d: BscDoc, sid: string, removed: string[], renames: Map<string, string>): BscDoc {
  if (!d.probes?.some(pr => pr.modSheet === sid && typeof pr.modPin === 'string')) return d;
  const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return { ...d, probes: d.probes.filter(pr => !(pr.modSheet === sid && typeof pr.modPin === 'string' && removed.includes(pr.modPin))).map(pr => {
    if (pr.modSheet !== sid || typeof pr.modPin !== 'string' || !renames.has(pr.modPin)) return pr;
    const to = renames.get(pr.modPin)!;
    return { ...pr, modPin: to, label: String(pr.label).replace(new RegExp(`(\\s)${esc(pr.modPin)}$`), `$1${to.replace(/\$/g, '$$$$')}`) };
  }) };
}

/** A pin that went from a module's box because its port was deleted inside, and what it was joined to in the parent. */
export interface DroppedPin { sheet: string; pin: string; /** "R1.2, C3.1" (parts on the net the pin touched), empty when it touched nothing */ joined: string }
/** A port placed, renamed or deleted inside the sheet at `path` shows on the sheet's box in the parent: a port without a
 *  pin there joins nothing, and nothing said so. A renamed port's pin keeps its place (and the wires on it). */
export function syncSheetPins(root: BscDoc, path: { id: string; name: string }[], before: BscDoc, after: BscDoc, report?: DroppedPin[]): BscDoc {
  if (!path.length || before.ports === after.ports) return root;
  const names = (d: BscDoc) => new Set((d.ports || []).map(p => p.name));
  const was = names(before), now = names(after);
  // (a pin whose name a net label inside still carries stays: the label ties it with no port)
  const labelled = new Set(after.labels.filter(l => !isBusName(l.name)).map(l => l.name.trim()));
  const added = [...now].filter(n => !was.has(n)), gone = [...was].filter(n => !now.has(n) && !labelled.has(n.trim()));
  if (!added.length && !gone.length) return root;
  const up = path.slice(0, -1), parent = resolvePath(root, up), sid = path[path.length - 1].id;
  const sh0 = parent?.sheets?.find(s => s.id === sid);
  if (!parent || !sh0) return root;
  let sh: BscSheet = { ...sh0, pins: [...(sh0.pins || [])] };
  const left = added.slice();
  const dropped: string[] = [], renamed = new Map<string, string>();
  for (const g of gone) {
    const i = sh.pins.findIndex(p => p.name === g);
    if (i < 0) continue;
    const rn = left.findIndex(n => !sh.pins.some(p => p.name === n));
    if (rn >= 0) { const to = left.splice(rn, 1)[0]; sh.pins[i] = { ...sh.pins[i], name: to }; renamed.set(g, to); }
    else {
      if (report) {
        // what the pin tied to in the parent, read before it goes
        const topo = topologyOf(parent), q = sheetPinAt(sh0, sh0.pins.find(p => p.name === g)!), net = topo.netOf.get(pkey(q[0], q[1]));
        const on: string[] = [];
        if (net !== undefined) parent.parts.forEach((p, pi) => p.pins.forEach((_, j) => { if (topo.pinNets[pi][j] === net) on.push(`${p.id}.${j + 1}`); }));
        report.push({ sheet: sh0.name || sid, pin: g, joined: on.slice(0, 4).join(', ') + (on.length > 4 ? ` and ${on.length - 4} more` : '') });
      }
      sh.pins.splice(i, 1); dropped.push(g);
    }
  }
  const xs = (after.ports || []).map(p => p.at[0]), mid = (Math.min(...xs) + Math.max(...xs)) / 2;
  for (const name of left) {
    if (sh.pins.some(p => p.name === name)) continue;
    const at = after.ports!.find(p => p.name === name)!.at;
    sh = addSheetPin(parent, sh, name, at[0] > mid ? 'r' : 'l');
  }
  const nd: BscDoc = followPinProbes({ ...parent, sheets: parent.sheets!.map(s => (s.id === sid ? sh : s)) }, sid, dropped, renamed);
  nd.wires = normalizeWires(nd);
  return replaceAtPath(root, up, nd);
}

/** The sheet with a new pin at a free place on its edge (nothing of the parent sits there), the box grown when it is full. */
function addSheetPin(parent: BscDoc, sh: BscSheet, name: string, prefer: 'l' | 'r'): BscSheet {
  const topo = topologyOf(parent);
  const taken = (q: Pt) => topo.netOf.has(pkey(q[0], q[1])) || parent.wires.some(w => onSegInside(q, w));
  const free = (s: BscSheet, side: 'l' | 'r' | 't' | 'b', offset: number) => !s.pins.some(p => p.side === side && p.offset === offset) && !taken(sheetPinAt(s, { name, side, offset }));
  for (const side of [prefer, prefer === 'l' ? 'r' : 'l', 't', 'b'] as const) {
    const len = side === 'l' || side === 'r' ? sh.size[1] : sh.size[0];
    for (let offset = 2; offset < len; offset += 2) if (free(sh, side, offset)) return { ...sh, pins: [...sh.pins, { name, side, offset }] };
  }
  // full: grow the side that no pin hangs on (a pin on it would move off its wires)
  if (!sh.pins.some(p => p.side === 'b')) { const size: [number, number] = [sh.size[0], sh.size[1] + 2]; return { ...sh, size, pins: [...sh.pins, { name, side: prefer, offset: sh.size[1] }] }; }
  const size: [number, number] = [sh.size[0] + 2, sh.size[1]];
  if (!sh.pins.some(p => p.side === 'r')) return { ...sh, size, pins: [...sh.pins, { name, side: 't', offset: sh.size[0] }] };
  return sh;
}

/** The ids of `want` that exist in d. A wire that was split, merged or reversed by the edit is found again: it stands for
 *  every wire lying on it. */
export function liveIds(d: BscDoc, want: string[]): string[] {
  const have = new Set(elementIds(d));
  const out: string[] = [];
  let scans = 0;
  for (const id of want) {
    if (have.has(id)) { out.push(id); continue; }
    const m = /^w:(-?\d+),(-?\d+),(-?\d+),(-?\d+)$/.exec(id);
    if (!m) continue;
    const [x1, y1, x2, y2] = [+m[1], +m[2], +m[3], +m[4]];
    const r = wireId([x2, y2, x1, y1]);
    if (have.has(r)) { out.push(r); continue; }
    const lo = (a: number, b: number) => Math.min(a, b), hi = (a: number, b: number) => Math.max(a, b);
    if (++scans > 300) continue; // a huge edit: do not rescan the whole sheet for every wire
    for (const w of d.wires) {
      const within = (px: number, py: number) => (x1 === x2 ? px === x1 && py >= lo(y1, y2) && py <= hi(y1, y2) : y1 === y2 ? py === y1 && px >= lo(x1, x2) && px <= hi(x1, x2) : false);
      // on it (split by the edit), or holding it (merged with the wire it now runs on: a nudged wire lost the selection,
      // and the next arrow key did nothing)
      const on = (px: number, py: number) => (w[0] === w[2] ? px === w[0] && py >= lo(w[1], w[3]) && py <= hi(w[1], w[3]) : w[1] === w[3] && py === w[1] && px >= lo(w[0], w[2]) && px <= hi(w[0], w[2]));
      if ((within(w[0], w[1]) && within(w[2], w[3])) || (on(x1, y1) && on(x2, y2))) out.push(wireId(w));
    }
  }
  return [...new Set(out)];
}

/** New pins after a variant or pin-count change: same orientation and centre as before. */
function relayout(p: BscPart, variant: string | undefined, params: Record<string, any>): Pt[] | null {
  const info = CATALOG[p.type];
  if (!info || info.twoPin || (p as any).symbol) return null; // custom symbols keep their pins
  const fit = fitOrient(info.pins(partLayoutVariant(p), { ...info.params, ...(p.p || {}) }), p.pins);
  const o = fit ? fit.o : { r: 0, m: false };
  const off = fit ? fit.off : center(p.pins);
  return placePins(p.type, variant, off, o, { ...info.params, ...params });
}

/** What every pin of a part is connected to besides the part itself: the other parts' pins, and the net's names. Two documents
 *  in which a pin has the same signature connect it to the same things. */
function pinSignatures(d: BscDoc, id: string): string[] {
  const t = buildTopology(d);
  const pi = d.parts.findIndex(p => p.id === id);
  if (pi < 0) return [];
  return d.parts[pi].pins.map((_, j) => {
    const n = t.pinNets[pi]?.[j];
    if (n === undefined || n < 0) return '';
    const own = `${id} pin `;
    const mem = (t.netMembers[n] || []).filter(m => !m.startsWith(own));
    return [...mem, ...(t.netNames.get(n) !== undefined ? [`name ${t.netNames.get(n)}`] : [])].sort().join('|');
  });
}

/** For every pin of a part: the other pins of the same part on its net (indices). */
function ownGroups(d: BscDoc, id: string): number[][] {
  const t = buildTopology(d);
  const pi = d.parts.findIndex(p => p.id === id);
  if (pi < 0) return [];
  const nets = t.pinNets[pi] || [];
  return nets.map((n, j) => (n === undefined || n < 0 ? [] : nets.map((m, k) => (k !== j && m === n ? k : -1)).filter(k => k >= 0)));
}

/** A transformer's windings changed: the part with its new pins and the document around it. A pin that continues an old one (same
 *  name, or renamed in place) keeps its wires, routed to its new place; a new pin starts unconnected. The new layout can put a
 *  pin on another net's wire or on a corner a rubber band leaves, which would join the nets, so the part slides (its wires
 *  follow) to the nearest place where every pin is connected to exactly what it was connected to before. */
function placeWindings(doc: BscDoc, part: BscPart, np0: BscPart, cont: (number | null)[]): { np: BscPart; nd: BscDoc; off: Pt } {
  const before = pinSignatures(doc, part.id), beforeOwn = ownGroups(doc, part.id);
  const build = (off: Pt) => {
    const pins = np0.pins.map(q => [q[0] + off[0], q[1] + off[1]] as Pt);
    const np: BscPart = { ...np0, pins };
    const map = new Map<string, Pt>();
    cont.forEach((o, j) => { if (o !== null && part.pins[o] && pins[j]) map.set(pkey(part.pins[o][0], part.pins[o][1]), pins[j]); });
    const moved = transformSelection(doc, [part.id], q => map.get(pkey(q[0], q[1])) || q);
    const nd: BscDoc = { ...moved, parts: moved.parts.map(p => (p.id === part.id ? np : p)) };
    nd.wires = normalizeWires(nd);
    return { np, nd, off };
  };
  const wk = (w: BscWire) => (w[0] < w[2] || (w[0] === w[2] && w[1] <= w[3]) ? w.join() : [w[2], w[3], w[0], w[1]].join());
  const oldPts = new Set(part.pins.map(q => pkey(q[0], q[1])));
  // wires that do not touch the part stay exactly as they are (one split by a pin that landed on it is a joined net)
  const foreign = doc.wires.filter(w => !oldPts.has(pkey(w[0], w[1])) && !oldPts.has(pkey(w[2], w[3]))).map(wk);
  const ok = (b: { nd: BscDoc; np: BscPart }) => {
    const have = new Set(b.nd.wires.map(wk));
    if (!foreign.every(k => have.has(k))) return false;
    // a new pin touches nothing at all (no wire end, label or pin of anything else on its point)
    const deg = buildTopology(b.nd).degree;
    if (!cont.every((o, j) => o !== null || (deg.get(pkey(b.np.pins[j][0], b.np.pins[j][1])) ?? 0) <= 1)) return false;
    const after = pinSignatures(b.nd, part.id), own = ownGroups(b.nd, part.id);
    // the pins this pin shares a net with, as old pin indices (-1: a new pin)
    const asOld = (g: number[]) => g.map(k => cont[k] ?? -1).sort((x, y) => x - y).join();
    return cont.every((o, j) => (o === null ? after[j] === '' && own[j].length === 0 : after[j] === before[o] && asOld(own[j]) === beforeOwn[o].slice().sort((x, y) => x - y).join()));
  };
  const first = build([0, 0]);
  if (ok(first)) return first;
  for (let d = 1; d <= 24; d++) for (const [sx, sy] of [[0, d], [0, -d], [d, 0], [-d, 0]] as Pt[]) { const b = build([sx, sy]); if (ok(b)) return b; }
  return first;
}

/* ------------------------------------------------------------ apply */
/** `rot` of add / place_part as quarter turns 0-3: quarter turns or degrees (90, 180, 270) are both accepted (a 90
 *  read as quarter turns used to give 180°). */
function quarterTurns(rot: unknown, what: string): number {
  const r = Number(rot || 0), q = Math.abs(r) >= 4 && r % 90 === 0 ? r / 90 : r;
  if (!Number.isInteger(q)) throw new Error(`${what}: rot ${JSON.stringify(rot)} must be quarter turns (0-3) or degrees (90, 180, 270)`);
  return ((q % 4) + 4) % 4;
}

const isGridPt = (q: unknown): q is Pt => Array.isArray(q) && q.length === 2 && Number.isInteger(q[0]) && Number.isInteger(q[1]);
const isNumPt = (q: unknown) => Array.isArray(q) && q.length === 2 && q.every(v => typeof v === 'number' && isFinite(v));
const isName = (v: unknown) => typeof v === 'string' && v.trim() !== '';
function need(ok: boolean, what: string, got: unknown) { if (!ok) throw new Error(`${what}, got ${JSON.stringify(got)}.`); }
const needPt = (q: unknown, what: string) => need(isGridPt(q), `${what} must be an [x, y] integer grid point`, q);

/** Shape checks of an op before it is applied: a fractional coordinate gave a document that does not open again,
 *  a missing name or point crashed every redraw. Graphics may sit on fractional points. */
/** A power flag's voltage: a finite number of volts or voltage text ("5V", "-3.3V", "3V3"); anything else made a flag that silently drove nothing. */
function needVolts(v: unknown, what: string) {
  need(typeof v === 'number' ? Number.isFinite(v) : typeof v === 'string' && parseVoltageText(v) !== null, `${what} must be a voltage: a number of volts or text such as "5V" or "-3.3V"`, v);
}
function checkOp(op: Op) {
  const o = op as any;
  switch (op.op) {
    case 'add':
      need(!!o.part && typeof o.part === 'object' && typeof o.part.type === 'string', 'add needs part: {type, ...}', o.part);
      if (o.part.pins !== undefined) need(Array.isArray(o.part.pins) && o.part.pins.every(isGridPt), 'part.pins must be [x, y] integer grid points', o.part.pins);
      if (o.part.at !== undefined) needPt(o.part.at, 'part.at');
      break;
    case 'wire': case 'bus': needPt(o.a, `${op.op}.a`); needPt(o.b, `${op.op}.b`); break;
    // the document's own structure is changed by the element ops, never set whole (doc.rs refuses the same keys)
    case 'doc': need(!['bsc', 'parts', 'wires', 'labels', 'probes'].includes(o.key), `doc cannot set "${o.key}": use the add, wire, label, probe, move and del ops`, o.key); break;
    case 'move': need(Number.isInteger(o.dx ?? 0) && Number.isInteger(o.dy ?? 0), 'move dx and dy must be whole grid units', [o.dx, o.dy]); break;
    case 'set': if (o.key === 'pins') need(Array.isArray(o.value) && o.value.every(isGridPt), 'pins must be [x, y] integer grid points', o.value);
      else if (typeof o.key === 'string' && o.key !== 'pkg' && RATING_KEYS.includes(o.key)) need(o.value === undefined || o.value === null || (typeof o.value === 'number' && o.value > 0 && isFinite(o.value)), `${o.key} is a rating: a number above 0`, o.value);
      break;
    case 'label': need(isName(o.name), 'label needs a name', o.name); needPt(o.at, 'label.at'); break;
    case 'power': if (o.net !== undefined) need(isName(o.net), 'power.net must be a net name', o.net); needPt(o.at, 'power.at'); if (o.v !== undefined && o.v !== null) needVolts(o.v, 'power.v'); break;
    case 'global': case 'port': need(isName(o.name), `${op.op} needs a name`, o.name); needPt(o.at, `${op.op}.at`); break;
    case 'sheet': need(!!o.sheet && isName(o.sheet.name), 'sheet needs a name', o.sheet); needPt(o.sheet.at, 'sheet.at');
      need(o.sheet.id === undefined || (typeof o.sheet.id === 'string' && !/[\\/:]/.test(o.sheet.id)), 'sheet.id must be letters and digits (S1), without a slash, colon or backslash', o.sheet.id); if (o.sheet.size !== undefined) needPt(o.sheet.size, 'sheet.size'); break;
    case 'busEntry': needPt(o.at, 'busEntry.at'); needPt(o.to, 'busEntry.to'); break;
    case 'bypass':
      need(Array.isArray(o.ids) && o.ids.length > 0 && o.ids.every((x: unknown) => typeof x === 'string'), 'bypass needs ids: the part ids', o.ids);
      need(o.mode === null || o.mode === undefined || o.mode === 'open' || o.mode === 'short', 'bypass mode is "open", "short" or null (back in the circuit)', o.mode);
      break;
    case 'pindir': need(typeof o.sheet === 'string' && typeof o.pin === 'string', 'pindir needs sheet: "S1" and pin: the pin name', o.sheet); need(o.dir === null || o.dir === 'in' || o.dir === 'out' || o.dir === 'io', 'pindir dir is "in", "out", "io" or null', o.dir); break;
    case 'modpins': need(typeof o.sheet === 'string' && Array.isArray(o.pins), 'modpins needs sheet: "S1" and pins: [{name, ...}]', o.sheet); for (const q of o.pins) { need(!!q && typeof q === 'object' && typeof q.name === 'string', 'every pin needs a name', q); if (q.tie !== undefined && q.tie !== null) needPt(q.tie, 'pin.tie'); if (q.offset !== undefined) need(Number.isInteger(q.offset) && q.offset >= 0, 'pin.offset must be a whole number of grid units', q.offset); } break;
    case 'probe':
      need(!!o.probe && typeof o.probe === 'object', 'probe needs probe: {label, kind, ...}', o.probe);
      for (const k of ['at', 'ref']) if (o.probe[k] !== undefined) needPt(o.probe[k], `probe.${k}`);
      break;
    case 'graphic':
      need(!!o.g && typeof o.g.kind === 'string', 'graphic needs g: {kind, at, ...}', o.g);
      need(isNumPt(o.g.at), 'graphic.at must be an [x, y] point', o.g.at);
      if (o.g.to !== undefined) need(isNumPt(o.g.to), 'graphic.to must be an [x, y] point', o.g.to);
      if (o.g.pts !== undefined) need(Array.isArray(o.g.pts) && o.g.pts.every(isNumPt), 'graphic.pts must be [x, y] points', o.g.pts);
      break;
  }
}

/* ---- numbers written as text: an agent's op that writes "10n" or "100k" for a numeric parameter stores the number the
 * engine reads (SPICE rules: engineValue, the engine's params.rs parse_value), so every part of the app reads it the same
 * way; text that is not a number there is refused. A hand-written file keeps loading as it is (normalizeDoc). The CLI's
 * doc ops do the same from crates/bs-cli/src/param_kinds.json (tools/param-kinds/gen.mjs, from this catalog). */
let textKeys: Set<string> | null = null;
/** Keys that hold text in some part (a default or a variant preset that is text): never read as numbers. */
function textParamKeys(): Set<string> {
  if (textKeys) return textKeys;
  textKeys = new Set();
  for (const info of Object.values(CATALOG)) for (const o of [info.params, ...Object.values(info.variantParams ?? {})]) for (const [k, v] of Object.entries(o ?? {})) if (typeof v === 'string') textKeys.add(k);
  return textKeys;
}
/** A parameter of part type `type` whose default (or a variant's preset) is a number and never text. */
export function isNumericParam(type: string, key: string): boolean {
  const info = CATALOG[type];
  if (!info || textParamKeys().has(key)) return false;
  return [info.params, ...Object.values(info.variantParams ?? {})].some(o => typeof (o as Record<string, unknown> | undefined)?.[key] === 'number');
}
/** The value an op stores for parameter `key` of a `type` part (engine/paramtext.ts storedParam). */
export function paramNumber(type: string, id: string, key: string, v: unknown): unknown {
  return storedParam(v, isNumericParam(type, key), textParamKeys().has(key), id || type, key, type);
}
const PART_KEYS = new Set(['id', 'type', 'variant', 'pins', 'sliders', 'breakpoints', 'symbol', 'rot', 'mirror', 'at', 'bypass']);
/** The op with engineering text for numeric parameters stored as numbers (set on a part, add, place_part's p). */
function numericOp(doc: BscDoc, op: Op): Op {
  const o = op as any;
  if (op.op === 'set' && typeof o.value === 'string' && typeof o.key === 'string' && !PART_KEYS.has(o.key) && !RATING_KEYS.includes(o.key)) {
    const part = doc.parts.find(p => p.id === o.id);
    if (part) { const v = paramNumber(part.type, part.id, o.key, o.value); if (v !== o.value) return { ...o, value: v }; }
  }
  if (op.op === 'add' && o.part && typeof o.part === 'object' && o.part.p && typeof o.part.p === 'object') {
    const p = o.part.p as Record<string, unknown>;
    if (Object.values(p).some(v => typeof v === 'string')) return { ...o, part: { ...o.part, p: Object.fromEntries(Object.entries(p).map(([k, v]) => [k, paramNumber(o.part.type, o.part.id ?? '', k, v)])) } };
  }
  return op;
}

export function applyOp(doc: BscDoc, op: Op): OpResult {
  useDocSymbols(doc);
  checkOp(op);
  op = numericOp(doc, op);
  switch (op.op) {
    case 'create_symbol': return createSymbol(doc, op.symbol, !!op.replace);
    case 'create_part': return createPart(doc, op.bspart, !!op.replace);
    case 'place_part': return placePart(doc, op);
    case 'part_symbol': return partSymbolOp(doc, op);
    case 'add': {
      const src = op.part;
      const info = CATALOG[src.type];
      const taken = new Set(doc.parts.map(p => p.id));
      if (typeof src.id === 'string' && /[\s:/]/.test(src.id)) throw new Error(`Part id "${src.id}": a part id cannot hold spaces, ":" or "/".`);
      let id = typeof src.id === 'string' && src.id && !taken.has(src.id) ? src.id : nextId(doc, src.type);
      const variant = op.exact ? src.variant : src.variant ?? defaultVariant(src.type);
      // (a MOSFET given with its own level-1 values, an agent's or a fit's, stays level 1 on a power symbol: mosFitDefaults)
      // (a copy keeps exactly what its source had: a diode saved without values simulates with the engine's own, and its
      // copy must not turn into the library's signal diode)
      const p = op.exact ? { ...(src.p || {}) } : { ...(info ? info.params : {}), ...(variant && info?.variantParams?.[variant] || {}), ...(isLevel1Mos(src.p) && ['power', 'gan', 'sic'].includes(variant ?? '') ? mosFitDefaults(src.type, variant, src.p!) : {}), ...(src.p || {}) };
      // null: a default the caller clears (a vendor .model card that leaves the key to the engine's default)
      for (const k of Object.keys(p)) if (p[k] === null) delete p[k];
      if (src.type === 'reg' && variant) p.kind = variant;
      // a new isolated ground joins the domain placed last (rename it in the inspector to start another domain)
      if (src.type === 'gnd' && variant === 'iso' && !gndDomain(src.p)) p.net = [...doc.parts].reverse().map(q => q.type === 'gnd' ? gndDomain(q.p) : '').find(Boolean) || 'ISO1';
      let pins = src.pins;
      let nd0 = doc;
      if ((src as any).symbol !== undefined) nd0 = embedSymbol(doc, (src as any).symbol, id);
      if (!pins) {
        const at = src.at || [0, 0];
        const o = { r: quarterTurns(src.rot, `Part ${id}`), m: !!src.mirror };
        pins = (src as any).symbol !== undefined ? placePartPins({ ...(src as any), variant, p }, at, o) : placePins(src.type, variant, at, o, p);
      } else if ((src as any).symbol !== undefined) {
        const us = partSymbol({ ...(src as any), variant, p, pins });
        if (typeof us === 'string') throw new Error(`Part ${id}: ${us}`);
        if (us && us.local.length !== pins.length) throw new Error(`Part ${id}: ${pins.length} pins given but symbol "${(src as any).symbol}" maps ${us.local.length} device pins`);
      }
      const part: BscPart = { id, type: src.type, pins: pins.map(q => [q[0], q[1]] as Pt), p };
      if (variant) part.variant = variant;
      for (const k of Object.keys(src)) if (!['id', 'type', 'variant', 'pins', 'p', 'at', 'rot', 'mirror'].includes(k)) (part as any)[k] = (src as any)[k];
      // a part with one pin is turned by what it carries, not by where its pins are (grounds, test points)
      if (part.pins.length === 1 && !(src as any).symbol) { const r = quarterTurns(src.rot, `Part ${id}`); if (r) part.rot = r; if (src.mirror) part.mirror = true; }
      const nd = { ...nd0, parts: [...doc.parts, part] };
      settle(nd);
      if (op.splice !== false) nd.wires = spliceParts(nd, [id], doc.wires);
      return { doc: nd, summary: `Added ${id}`, partIds: [id], kind: 'topology', added: [id] };
    }
    case 'wire': {
      const a = op.a, b = op.b;
      let segs: BscWire[] = [];
      let tie: BscLabel[] = [];
      if (op.avoid) {
        // a drawn wire joins the nets of its two ends and nothing else: the L the mouse chose could run through another
        // part's pins and short them. The route search of moves (routeWire) keeps to these two nets; when every route
        // is blocked the ends are tied by a net label pair instead.
        const topo = topologyOf(doc), na = topo.netOf.get(pkey(a[0], a[1])), nb = topo.netOf.get(pkey(b[0], b[1]));
        const OWN = 1e9, own = (n: number | undefined) => n !== undefined && (n === na || n === nb);
        const pts = new Map<string, number>();
        for (const [k, n] of topo.netOf) pts.set(k, own(n) ? OWN : n);
        const nw: NetWire[] = doc.wires.map((w, i) => ({ w, n: own(topo.wireNet[i]) ? OWN : topo.wireNet[i] }));
        routeBudget = ROUTE_BUDGET;
        const route = routeWire(a, b, op.via !== 'vh', nw, pts, [], OWN);
        if (route) { for (let i = 0; i + 1 < route.length; i++) if (route[i][0] !== route[i + 1][0] || route[i][1] !== route[i + 1][1]) segs.push([route[i][0], route[i][1], route[i + 1][0], route[i + 1][1]]); }
        else tie = tieLabels(doc, doc.labels, [{ net: na ?? nb ?? -1, at: [a, b] }], topo);
      } else if (a[0] === b[0] || a[1] === b[1]) segs.push([a[0], a[1], b[0], b[1]]);
      else {
        const c: Pt = op.via === 'vh' ? [a[0], b[1]] : [b[0], a[1]];
        segs.push([a[0], a[1], c[0], c[1]], [c[0], c[1], b[0], b[1]]);
      }
      const nd = { ...doc, wires: [...doc.wires, ...segs], ...(tie.length ? { labels: [...doc.labels, ...tie] } : {}) };
      settle(nd);
      return { doc: nd, summary: `Wired (${a[0]}, ${a[1]}) to (${b[0]}, ${b[1]})`, partIds: [], kind: 'topology' };
    }
    case 'move': {
      if (!op.dx && !op.dy) return { doc, summary: 'Moved nothing', partIds: [], kind: 'meta' };
      const nd = transformSelection(doc, op.ids, q => [q[0] + op.dx, q[1] + op.dy]);
      const ids = op.ids.filter(i => !i.includes(':'));
      return { doc: nd, summary: `Moved ${describeIds(op.ids)}`, partIds: ids, kind: 'topology' };
    }
    case 'rotate': case 'mirror': {
      // a module's box stays upright: turning only modules is no edit (it re-ordered the wires of the sheet and filled the undo list)
      if (op.ids.length && op.ids.every(i => i.startsWith('sh:'))) return { doc, summary: 'A module stays upright', partIds: [], kind: 'meta' };
      const f = selectionMap(doc, op);
      if (!f) return { doc, summary: 'Nothing to ' + op.op, partIds: [], kind: 'meta' };
      const nd = transformSelection(doc, op.ids, f, true);
      // the last word: a turn never changes what is connected to what, whatever the routes and labels above made of it
      if (!sameConnections(doc, nd, new Set(), '')) throw new Error(`${op.op === 'rotate' ? 'Rotating' : 'Mirroring'} ${describeIds(op.ids)} here would change its connections (a sheet's box stays upright). Do it without the sheet, or move the selection to a free area first.`);
      return { doc: nd, summary: `${op.op === 'rotate' ? 'Rotated' : 'Mirrored'} ${describeIds(op.ids)}`, partIds: op.ids.filter(i => !i.includes(':')), kind: 'topology' };
    }
    case 'set': {
      if (op.id === '$doc' || op.id === '') return applyOp(doc, { op: 'doc', key: op.key, value: op.value });
      const ext = setExtra(doc, op.id, op.key, op.value);
      if (ext) return ext;
      // the bypass is not a parameter: the bypass op checks it (open, short on two pins, null)
      if (op.key === 'bypass') return applyOp(doc, { op: 'bypass', ids: [op.id], mode: (op.value ?? null) as 'open' | 'short' | null });
      const idx = doc.parts.findIndex(p => p.id === op.id);
      if (idx < 0) throw new Error(`No part named ${op.id}.`);
      const part = doc.parts[idx];
      let np: BscPart;
      let kind: ChangeKind = 'params';
      let pinNote = '';
      let placedWindings = false;
      if (op.key === 'id') {
        const nid = String(op.value);
        if (!nid || doc.parts.some(p => p.id === nid)) throw new Error(`Cannot rename ${part.id} to "${nid}": the id is empty or already used.`);
        // ":" marks element ids (w:, l:, ...) and "/" sheet paths: a part named R:1 could no longer be edited at all
        if (/[\s:/]/.test(nid)) throw new Error(`Cannot rename ${part.id} to "${nid}": a part id cannot hold spaces, ":" or "/".`);
        np = { ...part, id: nid };
        const parts = doc.parts.map((p, i) => (i === idx ? np : p));
        const probes = doc.probes.map(pr => (pr.part === part.id ? { ...pr, part: nid } : pr));
        return { doc: { ...doc, parts, probes }, summary: `Renamed ${part.id} to ${nid}`, partIds: [nid], kind: 'topology' };
      }
      if (op.key === 'type') {
        const to = String(op.value);
        const rp = retypePart(part, to);
        if (!rp) throw new Error(`Cannot change ${part.id} from ${part.type} to ${to}: only sources can switch type in place (DC, sine, pulse, PWL, battery, DC/sine current).`);
        if (rp === part) return { doc, summary: `${part.id} is already ${to}`, partIds: [part.id], kind: 'meta' };
        const parts = doc.parts.map((p, i) => (i === idx ? rp : p));
        return { doc: { ...doc, parts }, summary: `Changed ${part.id} from ${part.type} to ${to}`, partIds: [part.id], kind: 'topology' };
      }
      if (op.key === 'variant') {
        const v = String(op.value);
        const p = { ...(part.p || {}) };
        if (part.type === 'reg') p.kind = v;
        // the physics a variant promises (a Zener's breakdown, a power MOSFET's channel, a pack's cells): every key still at
        // the old variant's preset (or unset) takes the new variant's, and a preset key the new variant lacks is cleared;
        // values the user or a vendor model set are kept
        const info = CATALOG[part.type];
        const vp = info?.variantParams;
        if (vp && v !== part.variant) {
          // (a MOSFET that runs level 1 on a power symbol has that symbol's level-1 preset: mosVariantPresets)
          const mp = mosVariantPresets(part.type, part.p, part.variant, v);
          const wasV = mp ? mp.was : part.variant ? vp[part.variant] ?? {} : {}, nowV = mp ? mp.now : vp[v] ?? {};
          const was: Record<string, unknown> = { ...info.params, ...wasV }, now: Record<string, unknown> = { ...info.params, ...nowV };
          for (const k of new Set([...Object.keys(wasV), ...Object.keys(nowV)])) {
            if (p[k] !== undefined && p[k] !== was[k]) continue;
            if (now[k] === undefined) delete p[k]; else p[k] = now[k];
          }
        }
        np = { ...part, variant: v, p };
        const pins = relayout(part, v, p);
        if (pins && (pins.length !== part.pins.length || pins.some((q, k) => !eqPt(q, part.pins[k])))) { np.pins = pins; kind = 'topology'; }
        else kind = 'params'; // some variants change the physics (body diode, pin function, transmission-line cross section): the live engine must rebuild the part
      } else if (op.key === 'pins') {
        np = { ...part, pins: (op.value as Pt[]).map(q => [q[0], q[1]] as Pt) };
        kind = 'topology';
      } else if (RATING_KEYS.includes(op.key)) {
        // a part's package and ratings (editor/rating.ts): notes for the over-limit warning, kept on the part outside p so
        // the engines and the SPICE export never see them
        np = { ...part };
        if (op.value === undefined || op.value === null || op.value === '') delete np[op.key]; else np[op.key] = op.value;
        kind = 'meta';
      } else if (op.key === 'sliders') {
        // inspector slider ranges per parameter ({ v: { min, max, log } }): part-level, the engines ignore it
        np = { ...part };
        if (op.value && typeof op.value === 'object' && Object.keys(op.value).length) np.sliders = op.value; else delete np.sliders;
        kind = 'meta';
      } else if (op.key === 'breakpoints') {
        // MCU debugger breakpoints: code line numbers, part-level next to the code (the live core sends them to the engine)
        np = { ...part };
        const ls = Array.isArray(op.value) ? [...new Set((op.value as unknown[]).filter((n): n is number => Number.isInteger(n) && (n as number) > 0))].sort((a, b) => a - b) : [];
        if (ls.length) np.breakpoints = ls; else delete np.breakpoints;
        kind = 'meta';
      } else {
        const p = { ...(part.p || {}), [op.key]: op.value };
        if (op.value === undefined || op.value === null) delete p[op.key];
        np = { ...part, p };
        if (part.type === 'reg' && op.key === 'kind') np.variant = String(op.value);
        // a parameter that sets the pins (ctrl inputs / outputs, ADC bits, a subcircuit's pinout and title, ...): the symbol
        // is laid out again, as for a variant change
        const info = CATALOG[part.type];
        if (info && !info.twoPin && !(part as any).symbol) {
          // a part in its older form (layoutVariant) keeps it when a value changes, and takes the new form when its kind does
          const was = info.pins(partLayoutVariant(part), { ...info.params, ...(part.p || {}) }), now = info.pins(op.key === 'kind' ? np.variant : partLayoutVariant(np), { ...info.params, ...p });
          if (was.length !== now.length || now.some((q, k) => !eqPt(q, was[k]))) {
            const pins = relayout(part, np.variant, p);
            if (pins) { np.pins = pins; kind = 'topology'; }
          }
        }
      }
      let nd = { ...doc, parts: doc.parts.map((p, i) => (i === idx ? np : p)) };
      if (np.pins !== part.pins && op.key !== 'pins') {
        // pins moved (variant / pin-count change): wires on the old pin points follow pin by pin (rubber band);
        // pins listed by the user (an MCU program's declarations, a pinout) follow by name: a wire stays on the pin
        // that keeps its name, a wire on a pin that is gone stays where it was
        const map = new Map<string, Pt>();
        const info = CATALOG[part.type];
        const byName = (op.key === 'code' || op.key === 'pinout') && info && !(part as any).symbol;
        const was = byName ? pinNames(part.type, part.variant, { ...info.params, ...(part.p || {}) }) : [];
        const now = byName ? pinNames(np.type, np.variant, { ...info.params, ...(np.p || {}) }) : [];
        const unique = (v: string[]) => new Set(v).size === v.length;
        // the new index of old pin k where pins follow by name (null: gone); a current probe's `pin` follows it too
        let pinTo: ((k: number) => number | null) | null = null;
        if (op.key === 'windings' && info && !(part as any).symbol) {
          // a transformer's windings and taps changed: a pin keeps its wires when it keeps its name (or is renamed in place in a
          // winding with the same number of terminals); wires on a pin that is gone stay where they were, unconnected
          const c = pinContinuity(windingsOf(part.p), windingsOf(np.p));
          const placed = placeWindings(doc, part, np, c.map);
          np = placed.np; nd = placed.nd; placedWindings = true; const off = placed.off;
          pinTo = k => { const j = c.map.indexOf(k); return j >= 0 ? j : null; };
          const bits = [c.removed.length ? `removed ${c.removed.join(', ')} (wires left unconnected where they were)` : '', c.added.length ? `new ${c.added.join(', ')} (unconnected)` : ''].filter(Boolean);
          if (off[0] || off[1]) bits.push(`moved by (${off[0]}, ${off[1]}) to keep clear of other wires`);
          if (bits.length) pinNote = ' · pins ' + bits.join('; ');
        } else if (byName && unique(was) && unique(now) && was.length === part.pins.length && now.length === np.pins.length) {
          part.pins.forEach((q, k) => { const j = now.indexOf(was[k]); if (j >= 0) map.set(pkey(q[0], q[1]), np.pins[j]); });
          pinTo = k => { const j = now.indexOf(was[k]); return j >= 0 ? j : null; };
        } else part.pins.forEach((q, k) => { if (np.pins[k]) map.set(pkey(q[0], q[1]), np.pins[k]); });
        if (!placedWindings) {
          const moved = transformSelection(doc, [part.id], q => map.get(pkey(q[0], q[1])) || q);
          nd = { ...moved, parts: moved.parts.map(p => (p.id === part.id ? np : p)) };
        }
        // (a probe on a pin that is gone keeps its index, as a wire on it stays where it was)
        const to = pinTo;
        if (to && nd.probes.some(pr => pr.kind === 'i' && pr.part === part.id)) {
          nd = { ...nd, probes: nd.probes.map(pr => {
            if (pr.kind !== 'i' || pr.part !== part.id) return pr;
            const k = typeof pr.pin === 'number' && Number.isInteger(pr.pin) && pr.pin >= 0 ? pr.pin : 0, j = to(k);
            return j === null || j === k ? pr : { ...pr, pin: j };
          }) };
        }
      }
      if (kind === 'topology') nd.wires = normalizeWires(nd);
      return { doc: nd, summary: `Set ${part.id}.${op.key} = ${fmtParam(part.type, op.key, op.value)}${pinNote}`, partIds: [part.id], kind };
    }
    case 'bypass': {
      const mode = op.mode ?? null;
      if (mode !== null && mode !== 'open' && mode !== 'short') throw new Error(`A bypass is "open", "short" or null (back in the circuit), not ${JSON.stringify(mode)}.`);
      const ids = [...new Set(op.ids)];
      for (const id of ids) {
        const p = doc.parts.find(x => x.id === id);
        if (!p) throw new Error(`No part named ${id}.`);
        if (mode && !canBypass(p)) throw new Error(`${id} is a ground symbol, which cannot be bypassed.`);
        if (mode === 'short' && !canShort(p)) throw new Error(`${id} has ${p.pins.length} pins, so it cannot be bypassed as a short: only a two-pin part can be. Bypass it as open.`);
      }
      const set = new Set(ids);
      let changed = false;
      const parts = doc.parts.map(p => {
        if (!set.has(p.id) || bypassOf(p) === mode) return p;
        changed = true;
        if (mode) return { ...p, bypass: mode };
        const { bypass: _b, ...rest } = p as BscPart & { bypass?: unknown };
        return rest as BscPart;
      });
      const list = ids.join(', ');
      const summary = mode ? `Bypassed ${list} (${mode})` : `Put ${list} back in the circuit`;
      return changed ? { doc: { ...doc, parts }, summary, partIds: ids, kind: 'topology' } : { doc, summary, partIds: ids, kind: 'meta' };
    }
    case 'del': {
      const sel = new Set(op.ids);
      const parts = doc.parts.filter(p => !sel.has(p.id));
      const wires = doc.wires.filter(w => !sel.has(wireId(w)));
      const labels = doc.labels.filter(l => !sel.has(labelId(l)));
      // (the probes that stay keep the colour they show: engine/probeName.ts keepColours)
      let probes = keepColours(doc.probes, doc.probes.filter(p => !sel.has(probeId(p)) && !(p.part && sel.has(p.part))));
      // half of a Both probe is gone (its part was deleted): the other half is a plain probe now and takes the tag over
      probes = probes.map(p => {
        const gone = p.pair ? doc.probes.find(q => q !== p && q.pair === p.pair && !probes.includes(q)) : undefined;
        if (!gone) return p;
        const { pair: _pair, tagShow: _ts, noScope: _ns, ...rest } = p;
        return { ...rest, ...(p.value === undefined && gone.value === true ? { value: true } : {}), ...(p.tag === undefined && gone.tag ? { tag: gone.tag } : {}) };
      });
      const nd: BscDoc = { ...doc, parts, wires, labels, probes };
      let n = doc.parts.length - parts.length + doc.wires.length - wires.length + doc.labels.length - labels.length;
      if (doc.power) { nd.power = doc.power.filter(p => !sel.has(powerId(p))); n += doc.power.length - nd.power.length; }
      if (doc.globals) { nd.globals = doc.globals.filter(g => !sel.has(globalId(g))); n += doc.globals.length - nd.globals.length; }
      if (doc.ports) { nd.ports = doc.ports.filter(p => !sel.has(portId(p))); n += doc.ports.length - nd.ports.length; }
      if (doc.sheets) { nd.sheets = doc.sheets.filter(sh => !sel.has(sheetId(sh))); n += doc.sheets.length - nd.sheets.length; }
      if (doc.graphics) nd.graphics = doc.graphics.filter((_, i) => !sel.has(graphicId(i)));
      if (doc.buses) nd.buses = doc.buses.filter(w => !sel.has(busId(w)));
      if (doc.busEntries) nd.busEntries = doc.busEntries.filter(e => !sel.has(busEntryId(e)));
      // nothing left to read: the probes go too (Ctrl+A, which leaves probes out, then Del left a ring on an empty sheet
      // and a trace that reads nothing)
      if (!parts.length && !wires.length && !labels.length && !nd.power?.length && !nd.globals?.length && !nd.ports?.length && !nd.sheets?.length) nd.probes = [];
      const kind: ChangeKind = n ? 'topology' : 'meta';
      return { doc: nd, summary: `Deleted ${describeIds(op.ids)}`, partIds: op.ids.filter(i => !i.includes(':')), kind };
    }
    case 'label': {
      // the same name already at that point (the label tool clicked twice there, a repeated op): a second flag would be
      // drawn over the first and could not be told apart (one id for both); nothing changes
      if (doc.labels.some(l => l.name === op.name && l.at[0] === op.at[0] && l.at[1] === op.at[1])) return { doc, summary: `Label ${op.name} is already at (${op.at[0]}, ${op.at[1]})`, partIds: [], kind: 'meta' };
      const nd = { ...doc, labels: [...doc.labels, { name: op.name, at: [op.at[0], op.at[1]] as Pt, ...(op.value ? { value: true } : {}), ...(op.dirHand && op.dir ? { dir: op.dir, dirHand: true } : {}) }] };
      settle(nd);
      return { doc: nd, summary: `Label ${op.name} at (${op.at[0]}, ${op.at[1]})`, partIds: [], kind: 'topology' };
    }
    case 'power': {
      const style = op.style || (/^(gnd|0)$/i.test(op.net) ? 'gnd' : 'bar');
      // "+5V", "-3.3V", "12V" as the name also give the voltage; a ground flag has none
      const volts = style === 'gnd' ? null : op.v !== undefined && op.v !== null ? (typeof op.v === 'string' ? parseVoltageText(op.v) : op.v) : parseVoltageText(String(op.net || ''), false);
      const pw: BscPower = { net: String(op.net || 'VCC'), at: [op.at[0], op.at[1]], style, ...(op.rot ? { rot: op.rot } : {}), ...(op.mirror ? { mirror: true } : {}), ...(volts !== null && Number.isFinite(volts) ? { v: volts } : {}) };
      const nd: BscDoc = { ...doc, power: [...(doc.power || []), pw] };
      settle(nd);
      return { doc: nd, summary: `Power flag ${pw.net} at (${pw.at[0]}, ${pw.at[1]})`, partIds: [], kind: 'topology' };
    }
    case 'global': {
      const nd: BscDoc = { ...doc, globals: [...(doc.globals || []), { name: op.name, at: [op.at[0], op.at[1]] }] };
      settle(nd);
      return { doc: nd, summary: `Global label ${op.name}`, partIds: [], kind: 'topology' };
    }
    case 'port': {
      const nd: BscDoc = { ...doc, ports: [...(doc.ports || []), { name: op.name, at: [op.at[0], op.at[1]] }] };
      settle(nd);
      return { doc: nd, summary: `Port ${op.name}`, partIds: [], kind: 'topology' };
    }
    case 'graphic': {
      return { doc: { ...doc, graphics: [...(doc.graphics || []), { ...op.g }] }, summary: `Added ${op.g.kind}`, partIds: [], kind: 'meta' };
    }
    case 'sheet': {
      const taken = new Set((doc.sheets || []).map(s => s.id));
      let id = op.sheet.id && !taken.has(op.sheet.id) ? op.sheet.id : '';
      for (let k = 1; !id; k++) if (!taken.has('S' + k)) id = 'S' + k;
      const sh: BscSheet = { size: [8, 6], pins: [], ...op.sheet, id } as BscSheet;
      if (sh.doc !== undefined && sh.doc !== null) sh.doc = normalizeChild(sh.doc, `Sheet ${id}`, 0);
      const nd: BscDoc = { ...doc, sheets: [...(doc.sheets || []), sh] };
      nd.wires = normalizeWires(nd);
      return { doc: nd, summary: `Sheet ${id} (${sh.name})`, partIds: [], kind: 'topology', added: [id] };
    }
    case 'bus': {
      const a = op.a, b = op.b, segs: BscWire[] = [];
      if (a[0] === b[0] || a[1] === b[1]) segs.push([a[0], a[1], b[0], b[1]]);
      else { const c: Pt = op.via === 'vh' ? [a[0], b[1]] : [b[0], a[1]]; segs.push([a[0], a[1], c[0], c[1]], [c[0], c[1], b[0], b[1]]); }
      return { doc: { ...doc, buses: [...(doc.buses || []), ...segs] }, summary: `Bus (${a[0]}, ${a[1]}) to (${b[0]}, ${b[1]})`, partIds: [], kind: 'meta' };
    }
    case 'busEntry': {
      return { doc: { ...doc, busEntries: [...(doc.busEntries || []), { at: [op.at[0], op.at[1]], to: [op.to[0], op.to[1]] }] }, summary: `Bus entry at (${op.at[0]}, ${op.at[1]})`, partIds: [], kind: 'meta' };
    }
    case 'modpins': return modpinsOp(doc, op);
    case 'pindir': {
      const sh = (doc.sheets || []).find(x => x.id === String(op.sheet).replace(/^sh:/, ''));
      if (!sh) throw new Error(`There is no module ${op.sheet} here.`);
      if (!(sh.pins || []).some(p => p.name === op.pin)) throw new Error(`Module ${sh.id} has no pin "${op.pin}".`);
      return modpinsOp(doc, { sheet: sh.id, pins: (sh.pins || []).map(p => ({ from: p.name, name: p.name, offset: p.offset, side: p.side, ...(p.name === op.pin ? { dir: op.dir } : {}) })) });
    }
    case 'subcircuit': {
      const r = subcircuitFromSelection(doc, op.ids, op.name || 'Subcircuit', op.pins, undefined, op.keep);
      return { doc: r.doc, summary: `Created sheet ${r.sheetId} (${op.name || 'Subcircuit'}) from ${describeIds(op.ids)}`, partIds: op.ids.filter(i => !i.includes(':')), kind: 'topology', added: [r.sheetId] };
    }
    case 'probe': {
      let label = op.probe.label || 'probe';
      const scope = op.probe.scope ?? (probeScopeDefault ? probeScopeDefault : undefined);
      const used = new Set(doc.probes.map(p => p.label));
      if (used.has(label)) { let k = 2; while (used.has(label + ' ' + k)) k++; label = label + ' ' + k; }
      // an agent's probe without "kind" gets one as a file's does (normalizeDoc): without it the probe read null forever
      const pk = op.probe.kind === 'v' || op.probe.kind === 'vd' || op.probe.kind === 'i' || op.probe.kind === 'q' ? op.probe.kind : op.probe.part && !op.probe.at ? 'i' : op.probe.at && op.probe.ref ? 'vd' : 'v';
      // a part's physical quantity ("rpm" of M1): the part and one of its readout keys; named "rpm M1" when no label is
      // given, its value shown beside the part unless the op says value: false
      if (pk === 'q') {
        const part = doc.parts.find(p => p.id === op.probe.part), q = typeof op.probe.q === 'string' ? op.probe.q.trim() : '';
        if (!part) throw new Error(`A quantity probe needs "part", the id of a part in the circuit${op.probe.part ? ` (there is no ${op.probe.part})` : ''}.`);
        if (!q) throw new Error(`A quantity probe needs "q", one of ${part.id}'s readouts (for a dcmotor: rpm, angle, torque or back_emf, see docs/DEVICES_EXT.md).`);
        if (!op.probe.label) { label = `${q} ${part.id}`; if (used.has(label)) { let k = 2; while (used.has(label + ' ' + k)) k++; label = label + ' ' + k; } }
        const { at: _a, ref: _r, pin: _p, value: _v, ...rest } = op.probe;
        const made: BscProbe = { ...rest, kind: 'q', part: part.id, q, label, ...(op.probe.value === false ? {} : { value: true }), ...(scope !== undefined ? { scope } : {}) };
        return { doc: { ...doc, probes: [...doc.probes, ...withColours(doc.probes, [made])] }, summary: `Probe ${label}`, partIds: [part.id], kind: 'meta' };
      }
      // quantity 'v' | 'i' | 'vi': one probe that measures a voltage, a current or both (two probes sharing a `pair`, as the file keeps them)
      const qty = (op.probe as any).quantity;
      if (qty !== undefined) {
        if (qty !== 'v' && qty !== 'i' && qty !== 'vi') throw new Error('Probe quantity must be "v", "i" or "vi" (voltage, current, both).');
        const { quantity: _q, ...rest } = op.probe as any;
        const two = (p: BscDoc['parts'][number]) => p.pins.length === 2 && p.type !== 'gnd';
        let part: string | undefined = rest.part;
        let at: Pt | undefined = rest.at;
        if (!part && qty !== 'v' && at) part = doc.parts.find(p => two(p) && p.pins.some(q => q[0] === at![0] && q[1] === at![1]))?.id;
        // (the pin whose current the probe reads, 0 when left out: the voltage of a pair is that same pin's)
        if (!at && part) { const pp = doc.parts.find(p => p.id === part); at = pp?.pins[Number.isInteger(rest.pin) && rest.pin >= 0 ? rest.pin : 0] ?? pp?.pins[0]; }
        if (qty !== 'v' && !part) throw new Error('A probe with quantity i or vi needs "part" (the two-pin part whose current it shows), or "at" on a pin of one.');
        if (qty !== 'i' && !at) throw new Error('A probe with quantity v or vi needs "at" (the point whose voltage it shows).');
        const pair = qty === 'vi' ? `pr${doc.probes.length + 1}${Math.random().toString(36).slice(2, 5)}` : undefined;
        const uniq = (l: string, taken: Set<string>) => { let x = l, k = 2; while (taken.has(x)) x = `${l} ${k++}`; taken.add(x); return x; };
        const taken = new Set(doc.probes.map(p => p.label));
        const extra = { ...(rest.scope !== undefined || scope !== undefined ? { scope: rest.scope ?? scope } : {}), ...(rest.value === true ? { value: true } : {}), ...(Array.isArray(rest.tag) ? { tag: rest.tag } : {}), ...(typeof rest.color === 'string' ? { color: rest.color } : {}) };
        const made: BscProbe[] = [];
        if (qty !== 'i') made.push({ label: uniq(op.probe.label || `V ${part ?? 'probe'}`, taken), kind: 'v', at, ...(pair ? { pair } : {}), ...extra });
        if (qty !== 'v') made.push({ label: uniq(qty === 'i' && op.probe.label ? op.probe.label : `I ${part}`, taken), kind: 'i', part, ...(Number.isInteger(rest.pin) && rest.pin >= 0 ? { pin: rest.pin } : {}), ...(pair ? { pair } : {}), ...extra });
        return { doc: { ...doc, probes: [...doc.probes, ...withColours(doc.probes, made)] }, summary: `Probe ${made.map(m => m.label).join(' and ')}`, partIds: part ? [part] : [], kind: 'meta' };
      }
      // a new probe gets its colour stored once (engine/probeName.ts): adding or removing others never changes it
      return { doc: { ...doc, probes: [...doc.probes, ...withColours(doc.probes, [{ ...op.probe, kind: pk, label, ...(scope !== undefined ? { scope } : {}) }])] }, summary: `Probe ${label}`, partIds: op.probe.part ? [op.probe.part] : [], kind: 'meta' };
    }
    case 'doc': {
      const nd: BscDoc = { ...doc };
      if (op.key.startsWith('sim.')) {
        const k = op.key.slice(4);
        nd.sim = { ...doc.sim, [k]: op.value };
        return { doc: nd, summary: `Set ${op.key} = ${JSON.stringify(op.value)}`, partIds: [], kind: k === 'dt' ? 'topology' : 'meta' };
      }
      (nd as any)[op.key] = op.value;
      return { doc: nd, summary: `Set ${op.key}`, partIds: [], kind: 'meta' };
    }
  }
  throw new Error(`Unknown op ${JSON.stringify((op as any).op)}.`);
}

/** 'set' on power flags, globals, ports, graphics and sheets (e.g. rename a net, edit a text). */
function setExtra(doc: BscDoc, id: string, key: string, value: unknown): OpResult | null {
  // what normalizeDoc asks of a file: an empty name or a fractional point here gave a circuit that saved but did not open
  if (/^(pw|g|po):/.test(id) && (key === 'net' || key === 'name')) need(isName(value), `${key} must be a name`, value);
  if (/^(pw|g|po|sh):/.test(id) && key === 'at') needPt(value, 'at');
  if (id.startsWith('pw:') && key === 'v' && value !== undefined && value !== null) needVolts(value, 'v');
  if (id.startsWith('sh:') && key === 'size') needPt(value, 'size');
  if (id.startsWith('gr:') && key === 'at') need(isNumPt(value), 'at must be an [x, y] point', value);
  const upd = <T>(list: T[] | undefined, idOf: (t: T, i: number) => string): T[] | null => {
    if (!list) return null;
    const i = list.findIndex((t, k) => idOf(t, k) === id);
    if (i < 0) return null;
    return list.map((t, k) => (k === i ? { ...t, [key]: value } : t));
  };
  const done = (nd: BscDoc, kind: ChangeKind): OpResult => {
    if (kind === 'topology') nd.wires = normalizeWires(nd);
    return { doc: nd, summary: `Set ${describeIds([id])}.${key} = ${JSON.stringify(value)}`, partIds: [], kind };
  };
  if (id.startsWith('p:') && key !== 'label') { const l = upd(doc.probes, p => probeId(p)); if (l) return done({ ...doc, probes: l }, 'meta'); }
  // a net label's voltage readout; its name and place are its id, and change through del + label
  if (id.startsWith('l:') && key === 'value') { const l = upd(doc.labels, n => labelId(n)); if (l) return done({ ...doc, labels: l }, 'meta'); }
  // the side its flag points to, by hand (Rotate)
  if (id.startsWith('l:') && key === 'dir' && ['r', 'l', 'u', 'd'].includes(String(value)) && doc.labels.some(n => labelId(n) === id))
    return done({ ...doc, labels: doc.labels.map(n => (labelId(n) === id ? { ...n, dir: value as BscLabel['dir'], dirHand: true } : n)) }, 'meta');
  if (id.startsWith('pw:')) { const l = upd(doc.power, p => powerId(p)); if (l) return done({ ...doc, power: l }, 'topology'); }
  if (id.startsWith('g:')) { const l = upd(doc.globals, g => globalId(g)); if (l) return done({ ...doc, globals: l }, 'topology'); }
  if (id.startsWith('po:')) { const l = upd(doc.ports, p => portId(p)); if (l) return done({ ...doc, ports: l }, 'topology'); }
  if (id.startsWith('gr:')) { const l = upd(doc.graphics, (_, i) => graphicId(i)); if (l) return done({ ...doc, graphics: l }, 'meta'); }
  if (id.startsWith('sh:')) { const l = upd(doc.sheets, sh => sheetId(sh)); if (l) return done({ ...doc, sheets: l }, key === 'name' || key === 'file' ? 'meta' : 'topology'); }
  if (id.includes(':')) throw new Error(`No element ${id}.`);
  return null;
}

export function describeIds(ids: string[]): string {
  const names = ids.map(i => (isWireId(i) ? 'wire' : isLabelId(i) ? 'label ' + i.slice(2).split('@')[0] : isProbeId(i) ? 'probe ' + i.slice(2)
    : i.startsWith('pw:') ? 'power ' + i.slice(3).split('@')[0] : i.startsWith('g:') ? 'global ' + i.slice(2).split('@')[0]
    : i.startsWith('po:') ? 'port ' + i.slice(3).split('@')[0] : i.startsWith('gr:') ? 'graphic' : i.startsWith('sh:') ? 'sheet ' + i.slice(3)
    : i.startsWith('bu:') ? 'bus' : i.startsWith('be:') ? 'bus entry' : i));
  const uniq: string[] = [];
  let wires = 0;
  for (const n of names) { if (n === 'wire') wires++; else uniq.push(n); }
  if (wires) uniq.push(wires === 1 ? '1 wire' : wires + ' wires');
  return uniq.length > 5 ? uniq.slice(0, 4).join(', ') + ` and ${uniq.length - 4} more` : uniq.join(', ');
}

/** Ops that recreate the selected elements shifted by (dx, dy) with fresh ids. */
export interface ClipSrc { parts: BscPart[]; wires: BscWire[]; labels: BscLabel[]; power?: BscPower[]; globals?: BscGlobal[]; graphics?: BscGraphic[]; ports?: BscPort[]; buses?: BscWire[]; busEntries?: { at: Pt; to: Pt }[]; sheets?: BscSheet[]; probes?: BscProbe[] }
/** The first offset of `tries` at which a copy of `src` touches nothing in `doc` (no copied pin, wire end, label or flag
 *  on a connection point or inside a wire, no copied wire over a connection point), else one past the right edge of
 *  the copy. A duplicate that landed on a wire was joined to it (both pins on the wire's net) and dragged wires along
 *  when it was moved away. */
export function freeOffset(doc: BscDoc, src: ClipSrc, tries: Pt[], stay = false): Pt {
  const occ = topologyOf(doc).degree;
  const occX = new Map<number, number[]>(), occY = new Map<number, number[]>();
  for (const k of occ.keys()) { const [x, y] = k.split(',').map(Number); let a = occX.get(x); if (!a) occX.set(x, a = []); a.push(y); let b = occY.get(y); if (!b) occY.set(y, b = []); b.push(x); }
  const wX = new Map<number, BscWire[]>(), wY = new Map<number, BscWire[]>();
  for (const w of doc.wires) {
    if (w[0] === w[2]) { let a = wX.get(w[0]); if (!a) wX.set(w[0], a = []); a.push(w); }
    else if (w[1] === w[3]) { let a = wY.get(w[1]); if (!a) wY.set(w[1], a = []); a.push(w); }
  }
  const pts: Pt[] = [...src.parts.flatMap(p => p.pins), ...src.wires.flatMap(w => [[w[0], w[1]], [w[2], w[3]]] as Pt[]), ...src.labels.map(l => l.at),
    ...[...(src.power || []), ...(src.globals || []), ...(src.ports || [])].map(o => o.at), ...(src.sheets || []).flatMap(sh => (sh.pins || []).map(sp => sheetPinAt(sh, sp)))];
  const between = (v: number, a: number, b: number) => v > Math.min(a, b) && v < Math.max(a, b);
  const clash = (dx: number, dy: number) => {
    for (const q of pts) {
      const x = q[0] + dx, y = q[1] + dy;
      if (occ.has(pkey(x, y))) return true;
      if ((wX.get(x) || []).some(w => between(y, w[1], w[3])) || (wY.get(y) || []).some(w => between(x, w[0], w[2]))) return true;
    }
    for (const w of src.wires) {
      const x1 = w[0] + dx, y1 = w[1] + dy, x2 = w[2] + dx, y2 = w[3] + dy;
      if (x1 === x2 && (occX.get(x1) || []).some(y => between(y, y1, y2))) return true;
      if (y1 === y2 && (occY.get(y1) || []).some(x => between(x, x1, x2))) return true;
    }
    return false;
  };
  for (const t of tries) if (!clash(t[0], t[1])) return t;
  // a paste at the mouse in a crowded sheet: exactly where the user pointed (the copy's own join is theirs to see)
  if (stay && tries.length) return tries[0];
  // none of the tries is free: further along the row of the last one, a copy's width plus 4 at a time, to the first
  // free spot (the same spot every time stacked the 11th and later pastes on one another)
  const xs = pts.map(q => q[0]), last = tries[tries.length - 1] || [0, 0];
  const stride = Math.max(...xs, 0) - Math.min(...xs, 0) + 4;
  for (let k = 1; k < 1000; k++) if (!clash(last[0] + k * stride, last[1])) return [last[0] + k * stride, last[1]];
  return [last[0] + stride, last[1]];
}

export function cloneOps(doc: BscDoc, src: ClipSrc, dx: number, dy: number): { ops: Op[]; ids: string[] } {
  const taken = new Set(doc.parts.map(p => p.id));
  const ops: Op[] = [], ids: string[] = [];
  const renamed = new Map<string, string>();
  for (const p of src.parts) {
    const id = nextId(doc, p.type, taken);
    taken.add(id); ids.push(id); renamed.set(p.id, id);
    // a copy is not dropped onto a wire on purpose: it must not cut one it happens to land on
    ops.push({ op: 'add', splice: false, exact: true, part: { ...JSON.parse(JSON.stringify(p)), id, pins: p.pins.map(q => [q[0] + dx, q[1] + dy] as Pt) } });
  }
  for (const w of src.wires) { ops.push({ op: 'wire', a: [w[0] + dx, w[1] + dy], b: [w[2] + dx, w[3] + dy] }); ids.push(wireId([w[0] + dx, w[1] + dy, w[2] + dx, w[3] + dy])); }
  for (const l of src.labels) { ops.push({ op: 'label', name: l.name, at: [l.at[0] + dx, l.at[1] + dy], value: l.value, dir: l.dir, dirHand: l.dirHand }); ids.push(`l:${l.name}@${l.at[0] + dx},${l.at[1] + dy}`); }
  for (const p of src.power || []) { const at: Pt = [p.at[0] + dx, p.at[1] + dy]; ops.push({ op: 'power', net: p.net, at, style: p.style, rot: p.rot, mirror: p.mirror, ...(typeof p.v === 'number' ? { v: p.v } : {}) }); ids.push(powerId({ ...p, at })); }
  for (const g of src.globals || []) { const at: Pt = [g.at[0] + dx, g.at[1] + dy]; ops.push({ op: 'global', name: g.name, at }); ids.push(globalId({ ...g, at })); }
  for (const p of src.ports || []) { const at: Pt = [p.at[0] + dx, p.at[1] + dy]; ops.push({ op: 'port', name: p.name, at }); ids.push(portId({ ...p, at })); }
  for (const w of src.buses || []) { ops.push({ op: 'bus', a: [w[0] + dx, w[1] + dy], b: [w[2] + dx, w[3] + dy] }); ids.push(busId([w[0] + dx, w[1] + dy, w[2] + dx, w[3] + dy])); }
  for (const e of src.busEntries || []) { const at: Pt = [e.at[0] + dx, e.at[1] + dy], to: Pt = [e.to[0] + dx, e.to[1] + dy]; ops.push({ op: 'busEntry', at, to }); ids.push(busEntryId({ at })); }
  // a pasted sheet gets a fresh id (S1, S2, ...): the first one no sheet of the document or of this paste uses
  const sheetsTaken = new Set((doc.sheets || []).map(sh => sh.id));
  // ... and a name of its own: a sheet named after its id (an edited subcircuit X1) is named after the new id, a name
  // the user gave gets " 2", " 3" ... (the copy of X1 read "X1" on its box and in its "↳ X1" tab)
  const namesTaken = new Set((doc.sheets || []).map(sh => sh.name));
  const sheetMap = new Map<string, string>();
  for (const sh of src.sheets || []) {
    let sid = ''; for (let k = 1; !sid; k++) if (!sheetsTaken.has('S' + k)) sid = 'S' + k;
    sheetsTaken.add(sid);
    const { id: _old, ...rest } = JSON.parse(JSON.stringify(sh)) as BscSheet;
    // the copy of a sheet kept in its own file is embedded: two boxes on one file wrote it twice on Save, the last edit won
    if (rest.doc) delete rest.file;
    let name = rest.name === sh.id ? sid : rest.name;
    // (the copy of "Module 2" is "Module 3", not "Module 2 2")
    if (namesTaken.has(name)) { const stem = name.replace(/ \d+$/, ''); let k = 2; while (namesTaken.has(`${stem} ${k}`)) k++; name = `${stem} ${k}`; }
    namesTaken.add(name);
    sheetMap.set(sh.id, sid);
    ops.push({ op: 'sheet', sheet: { ...rest, id: sid, name, at: [sh.at[0] + dx, sh.at[1] + dy] } });
    ids.push('sh:' + sid);
  }
  let gi = (doc.graphics || []).length;
  for (const g of src.graphics || []) {
    const sh = (q: [number, number]) => [q[0] + dx, q[1] + dy] as [number, number];
    ops.push({ op: 'graphic', g: { ...g, at: sh(g.at), ...(g.to ? { to: sh(g.to) } : {}), ...(g.pts ? { pts: g.pts.map(sh) } : {}) } });
    ids.push(graphicId(gi++));
  }
  // probes travel with a whole copied circuit: part probes follow the renamed part ("I R1" -> "I R3"), point
  // probes move with the paste; the probe op makes a label that is already used unique
  for (const pr of src.probes || []) {
    const np: BscProbe = JSON.parse(JSON.stringify(pr));
    if (pr.part) {
      const nid = renamed.get(pr.part);
      if (!nid) continue;
      np.part = nid;
      np.label = pr.label.replace(/[A-Za-z0-9_]+/g, t => (t === pr.part ? nid : t));
    }
    if (pr.at) np.at = [pr.at[0] + dx, pr.at[1] + dy];
    if (pr.ref) np.ref = [pr.ref[0] + dx, pr.ref[1] + dy];
    // the probes of a module's pins (the monitor) belong to the copy of the module, named after it ("S1 IN" -> "S2 IN")
    if (typeof pr.modSheet === 'string') {
      const ns = sheetMap.get(pr.modSheet);
      if (!ns) continue;
      np.modSheet = ns;
      const swap = (t: string) => (t.startsWith(pr.modSheet + ' ') ? ns + t.slice(String(pr.modSheet).length) : t);
      np.label = swap(String(pr.label));
      if (typeof pr.group === 'string') np.group = swap(pr.group);
    }
    ops.push({ op: 'probe', probe: np });
  }
  return { ops, ids };
}


/* ------------------------------------------------------------ create subcircuit from selection */
/**
 * Move the selected parts (+ wires fully between them, labels, power flags, globals, graphics) into a new child
 * sheet. Every net that crosses the selection boundary gets a port in the child and a pin on the new sheet
 * symbol; the outside wiring is rubber-banded from the old connection point to that pin.
 */
/** A generic Subcircuit / IC part (type subckt) or generic IC box (chip, variant generic) with no vendor model: its
 *  inside can be drawn as a sheet instead. */
export function isBlankSubckt(p: BscPart | undefined): boolean {
  const generic = !!p && (p.type === 'subckt' || (p.type === 'chip' && (!p.variant || p.variant === 'generic')));
  return generic && !p!.p?.model && !p!.p?.modelId && !p!.p?.lib && typeof (p as { symbol?: unknown }).symbol !== 'string';
}

/** Ops that turn a blank subckt part into a hierarchical sheet in place: same id (when free), same pins (each pin a
 *  sheet pin on the same side, so the wiring around it stays connected) and a child document with a port per pin. */
export function sheetFromSubcktOps(doc: BscDoc, partId: string): { ops: Op[]; sheetId: string } {
  const part = doc.parts.find(p => p.id === partId);
  if (!part || !isBlankSubckt(part)) throw new Error(`${partId} is not a Subcircuit / IC or generic IC part without a model.`);
  const info = CATALOG[part.type];
  const params = { ...info.params, ...(part.p || {}) };
  const local = info.pins(part.variant, params), spec = info.ic!(part.variant, params);
  const fit = fitOrient(local, part.pins);
  if (!fit || spec.pins.length !== local.length) throw new Error(`The pins of ${partId} do not match its pin list (${String(params.pinout)}).`);
  // the local rectangle the pins sit on (left / right pins at x = ±xg, top / bottom at y = ±yg)
  const lr = local.filter((_, i) => spec.pins[i].side === 'l' || spec.pins[i].side === 'r');
  const tb = local.filter((_, i) => spec.pins[i].side === 't' || spec.pins[i].side === 'b');
  const xg = lr.length ? Math.max(...lr.map(q => Math.abs(q[0]))) : Math.max(0, ...tb.map(q => Math.abs(q[0]))) + 2;
  const yg = tb.length ? Math.max(...tb.map(q => Math.abs(q[1]))) : Math.max(0, ...lr.map(q => Math.abs(q[1]))) + 2;
  const corners = [[-xg, -yg], [xg, yg]].map(q => { const t = xform(fit.o, q as Pt); return [t[0] + fit.off[0], t[1] + fit.off[1]] as Pt; });
  const x0 = Math.min(corners[0][0], corners[1][0]), y0 = Math.min(corners[0][1], corners[1][1]);
  const x1 = Math.max(corners[0][0], corners[1][0]), y1 = Math.max(corners[0][1], corners[1][1]);
  const names = new Set<string>();
  const pins: BscSheet['pins'] = part.pins.map((q, i) => {
    const side: 'l' | 'r' | 't' | 'b' = q[0] === x0 ? 'l' : q[0] === x1 ? 'r' : q[1] === y0 ? 't' : 'b';
    let name = String(spec.pins[i].name || i + 1);
    if (names.has(name)) { let k = 2; while (names.has(`${name}_${k}`)) k++; name = `${name}_${k}`; }
    names.add(name);
    return { name, side, offset: side === 'l' || side === 'r' ? q[1] - y0 : q[0] - x0 };
  });
  const sheet = { name: String(params.title && params.title !== 'X' ? params.title : part.id), at: [x0, y0] as Pt, size: [x1 - x0, y1 - y0] as Pt, pins };
  if (pins.some((sp, i) => { const q = sheetPinAt(sheet as BscSheet, sp); return q[0] !== part.pins[i][0] || q[1] !== part.pins[i][1]; }))
    throw new Error(`The pins of ${partId} are not on the edge of its box.`);
  // the child: one port per pin, laid out like the sheet's pins at twice the spacing (room to draw between them)
  const ports: BscPort[] = part.pins.map((q, i) => ({ name: pins[i].name, at: [4 + 2 * (q[0] - x0), 4 + 2 * (q[1] - y0)] as Pt }));
  const child: BscDoc = { bsc: 1, name: sheet.name, sim: { ...doc.sim }, parts: [], wires: [], labels: [], probes: [], ports };
  const taken = new Set((doc.sheets || []).map(sh => sh.id));
  let sheetId = taken.has(part.id) ? '' : part.id;
  for (let k = 1; !sheetId; k++) if (!taken.has('S' + k)) sheetId = 'S' + k;
  return { ops: [{ op: 'del', ids: [part.id] }, { op: 'sheet', sheet: { id: sheetId, ...sheet, doc: child } }], sheetId };
}

export function subcircuitFromSelection(doc: BscDoc, ids: string[], name = 'Subcircuit', spec?: PlanSpec[], plan?: ModulePlan, keep?: string[]): { doc: BscDoc; sheetId: string } {
  // The new sheet box and its pins go where the selection was. Wiring and labels that stay behind can sit on a pin or
  // under the box and join nets that must stay apart, so every result is checked against the original connections
  // (flattened, pin by pin) and the sheet is moved aside until nothing is joined or lost. The box also has to stand
  // clear of what is around it (parts, wires, names, other boxes: modplace.ts), so among the places that connect right
  // the nearest clear one is taken, and when none is clear the one that sits on the least.
  // ground: no GND pin when the sheet holds its own ground symbol, unless a part inside reaches ground only through
  // wiring that stays outside (then the GND pin is needed; without it every attempt failed)
  type Pick = { r: ReturnType<typeof buildSubcircuit>; n: number; d: number };
  const st: { best: Pick | null } = { best: null };
  /** 'clear': connects right and stands clear; 'ok': connects right, sits on something; 'bad': joins or loses a connection */
  const consider = (r: ReturnType<typeof buildSubcircuit>, shift: Pt): 'clear' | 'ok' | 'bad' => {
    if (!sameConnections(doc, r.doc, r.inside, r.sheetId, keep)) return 'bad';
    const n = boxIssues(r.doc, r.sheetId), d = Math.abs(shift[0]) + Math.abs(shift[1]);
    const b = st.best;
    if (!b || n < b.n || (n === b.n && d < b.d)) st.best = { r, n, d };
    return n === 0 ? 'clear' : 'ok';
  };
  const done = () => ({ doc: st.best!.r.doc, sheetId: st.best!.r.sheetId });
  for (const gndPin of [false, true]) for (const link of ['wires', 'labels'] as const) {
    const r0 = buildSubcircuit(doc, ids, name, [0, 0], link, gndPin, spec, plan, keep);
    const c0 = consider(r0, [0, 0]);
    if (c0 === 'clear') return done();
    // static view of what stands around the box: the document without it, without the wiring that follows its pins
    const sh0 = r0.doc.sheets!.find(x => x.id === r0.sheetId)!;
    const pinKeys = new Set((sh0.pins || []).map(sp => { const q = sheetPinAt(sh0, sp); return pkey(q[0], q[1]); }));
    const around: BscDoc = { ...r0.doc, wires: r0.statics, labels: r0.doc.labels.filter(l => !pinKeys.has(pkey(l.at[0], l.at[1]))), sheets: (r0.doc.sheets || []).filter(x => x.id !== r0.sheetId) };
    const cand: Pt[] = [];
    for (let dx = -30; dx <= 30; dx++) for (let dy = -30; dy <= 30; dy++) if ((dx || dy) && (Math.abs(dx) <= 8 && Math.abs(dy) <= 8 || (dx % 2 === 0 && dy % 2 === 0))) cand.push([dx, dy]);
    cand.sort((a, b) => a[0] * a[0] + a[1] * a[1] - b[0] * b[0] - b[1] * b[1]);
    let tried = 0, bad = c0 === 'bad' ? 1 : 0, ok = c0 === 'ok';
    const least: { shift: Pt; n: number }[] = [];
    for (const sft of cand) {
      const n = issuesAt(around, sh0, [sh0.at[0] + sft[0], sh0.at[1] + sft[1]]);
      if (n > 0) { least.push({ shift: sft, n }); continue; }
      if (++tried > 12 || (bad >= 3 && !ok)) break; // (a selection that does not connect right at the first places will not at the next either)
      const c = consider(buildSubcircuit(doc, ids, name, sft, link, gndPin, spec, plan, keep), sft);
      if (c === 'clear') return done();
      if (c === 'bad') bad++; else ok = true;
    }
    if (ok || !bad) {
      // nothing clear: the connection-safe places that sit on the least
      least.sort((a, b) => a.n - b.n || Math.abs(a.shift[0]) + Math.abs(a.shift[1]) - Math.abs(b.shift[0]) - Math.abs(b.shift[1]));
      for (const l of least.slice(0, 6)) if (consider(buildSubcircuit(doc, ids, name, l.shift, link, gndPin, spec, plan, keep), l.shift) === 'clear') return done();
    }
    if (!st.best) {
      // (the old search: steps along the axes, for selections whose own wiring is what blocks)
      for (let d = 4; d <= 48; d += 4) for (const sft of [[d, 0], [-d, 0], [0, d], [0, -d]] as Pt[]) { const c = consider(buildSubcircuit(doc, ids, name, sft, link, gndPin, spec, plan, keep), sft); if (c === 'clear') return done(); if (c === 'ok') break; }
    }
  }
  if (st.best) return done();
  throw new Error('This selection cannot be moved into a sheet without changing the connections around it (wires or labels that stay behind run into the new sheet). Select the whole block, wires and labels included, or move it to an empty area first.');
}

/** Pin-by-pin connectivity of two documents is the same when every part of `inside` is read as living in sheet `sid`. */
export function sameConnections(before: BscDoc, after: BscDoc, inside: Set<string>, sid: string, keep?: string[]): boolean {
  const classes = (d: BscDoc, rename: (id: string) => string, ports: BscPort[]) => {
    const t = buildTopology(d), g = new Map<number, string[]>();
    const add = (n: number | undefined, x: string) => { if (n === undefined) return; let l = g.get(n); if (!l) g.set(n, l = []); l.push(x); };
    d.parts.forEach((p, i) => p.pins.forEach((_, j) => add(t.pinNets[i][j], rename(p.id) + ':' + j)));
    // the sheet's own ports count as connections (flatten leaves them out at its top level)
    for (const po of ports) add(t.netOf.get(pkey(po.at[0], po.at[1])), 'port:' + po.name);
    return [...g.values()].map(l => [...new Set(l)].sort().join('|')).sort().join(';');
  };
  // `before` is flattened too: it may already hold sheets, whose parts the flat copy of `after` also has. A document
  // with ports is read as the child sheet it is: there, same-name ports and labels named like a port are one net.
  const asSheet = (d: BscDoc): BscDoc => (d.ports?.length ? { bsc: 1, name: '', sim: {}, parts: [], wires: [], labels: [], probes: [], sheets: [{ id: 'W', name: 'W', at: [0, 0], size: [2, 2], pins: [], doc: d }] } as unknown as BscDoc : d);
  // a net label named like a pin of the enclosing module is a connection to the outside, as a port is
  const tieLabels = (d: BscDoc): BscPort[] => (keep?.length ? d.labels.filter(l => keep.includes(l.name.trim())).map(l => ({ name: l.name.trim(), at: l.at })) : []);
  const read = (d: BscDoc) => { const fl = flatten(asSheet(d)), o = fl.offsets.get(d.ports?.length ? 'W/' : '') ?? [0, 0]; return { doc: fl.doc, ports: [...(d.ports || []), ...tieLabels(d)].map(p => ({ ...p, at: [p.at[0] + o[0], p.at[1] + o[1]] as Pt })) }; };
  const strip = (id: string) => (id.startsWith('W/') ? id.slice(2) : id);
  const prefixes = [...inside].filter(x => x.endsWith('/'));
  const isIn = (id: string) => inside.has(id) || prefixes.some(x => id.startsWith(x));
  const b = read(before), a = read(after);
  return classes(b.doc, id => (isIn(strip(id)) ? sid + '/' + strip(id) : strip(id)), b.ports) === classes(a.doc, strip, a.ports);
}

export function buildSubcircuit(doc: BscDoc, ids: string[], name: string, shift: Pt, link: 'wires' | 'labels' = 'wires', gndPin = false, spec?: PlanSpec[], plan?: ModulePlan, keep?: string[]): { doc: BscDoc; sheetId: string; inside: Set<string>; statics: BscWire[] } {
  const sel = new Set(ids);
  const inParts = doc.parts.filter(p => sel.has(p.id));
  // modules in the selection move into the new one with their wiring (a module of modules)
  const inSheets = (doc.sheets || []).filter(s => sel.has(sheetId(s)));
  const sheetOut = (s: BscSheet) => !sel.has(sheetId(s));
  if (!inParts.length && !inSheets.length) throw new Error('Select at least one part to create a subcircuit.');
  // A wire net that touches only selected parts (and labels / flags, which are names, not structure) belongs to the
  // selection even when its wires and labels were not clicked: selecting just the parts would otherwise leave their
  // wiring outside, tangled with the pins of the new sheet.
  {
    const mine = new Set<string>(), foreign = new Set<string>();
    for (const p of doc.parts) for (const q of p.pins) (sel.has(p.id) ? mine : foreign).add(pkey(q[0], q[1]));
    for (const p of doc.ports || []) foreign.add(pkey(p.at[0], p.at[1]));
    for (const sh of doc.sheets || []) for (const sp of sh.pins || []) { const q = sheetPinAt(sh, sp); (sheetOut(sh) ? foreign : mine).add(pkey(q[0], q[1])); }
    const root = new Map<string, string>();
    const find = (k: string): string => { let r = root.get(k) ?? k; while (root.has(r) && root.get(r) !== r) r = root.get(r)!; root.set(k, r); return r; };
    for (const w of doc.wires) { const a = find(pkey(w[0], w[1])), b = find(pkey(w[2], w[3])); if (a !== b) root.set(a, b); }
    const comp = new Map<string, { wires: BscWire[]; mine: boolean; foreign: boolean }>();
    for (const w of doc.wires) {
      const r = find(pkey(w[0], w[1]));
      let c = comp.get(r); if (!c) comp.set(r, c = { wires: [], mine: false, foreign: false });
      c.wires.push(w);
      for (const k of [pkey(w[0], w[1]), pkey(w[2], w[3])]) { if (mine.has(k)) c.mine = true; if (foreign.has(k)) c.foreign = true; }
    }
    const goes = new Set<string>();
    for (const c of comp.values()) if (c.mine && !c.foreign) for (const w of c.wires) { sel.add(wireId(w)); goes.add(find(pkey(w[0], w[1]))); }
    if (goes.size) {
      const inNet = (at: Pt) => goes.has(find(pkey(at[0], at[1])));
      // (a label named like one of this sheet's ports joins that port: it stays with the port, or the net loses it)
      const portNames = new Set([...(doc.ports || []).map(p => p.name), ...(keep || [])]);
      for (const l of doc.labels) if (inNet(l.at) && !portNames.has(l.name)) sel.add(labelId(l));
      for (const p of doc.power || []) if (inNet(p.at)) sel.add(powerId(p));
      for (const g of doc.globals || []) if (inNet(g.at)) sel.add(globalId(g));
    }
  }
  const inPartIds = new Set(inParts.map(p => p.id));
  // points owned by the selection
  const own = new Set<string>();
  for (const p of inParts) for (const q of p.pins) own.add(pkey(q[0], q[1]));
  for (const sh of inSheets) for (const sp of sh.pins || []) { const q = sheetPinAt(sh, sp); own.add(pkey(q[0], q[1])); }
  const inWire = (w: BscWire) => sel.has(wireId(w)) || (own.has(pkey(w[0], w[1])) && own.has(pkey(w[2], w[3])));
  // grow along selected wires so wire-connected interior points count as owned
  for (let changed = true; changed;) {
    changed = false;
    for (const w of doc.wires) if (sel.has(wireId(w))) for (const k of [pkey(w[0], w[1]), pkey(w[2], w[3])]) if (!own.has(k)) { own.add(k); changed = true; }
  }
  const inWires = doc.wires.filter(inWire);
  // names and flags move only when what they name moves: one on a wire or pin that stays behind stays with it
  // (a bus drawn with the selection moves in with it, name and entries included: a bus line, its entries and its label are
  // drawing aids of one thing, and left behind they would hang in the parent attached to nothing)
  const inBuses = (doc.buses || []).filter(w => sel.has(busId(w)));
  const onBusLine = (q: Pt) => inBuses.some(w => (w[0] === w[2] ? q[0] === w[0] && q[1] >= Math.min(w[1], w[3]) && q[1] <= Math.max(w[1], w[3]) : w[1] === w[3] && q[1] === w[1] && q[0] >= Math.min(w[0], w[2]) && q[0] <= Math.max(w[0], w[2])));
  // (a label that sits on nothing, dropped on a part's body, that the user selected with the part goes in with it: left behind
  // it would hang in the parent over the empty place the part was)
  const floating = (q: Pt) => !doc.parts.some(p => p.pins.some(pp => eqPt(pp, q))) && !doc.wires.some(w => onSegInside(q, w) || eqPt([w[0], w[1]], q) || eqPt([w[2], w[3]], q))
    && !(doc.sheets || []).some(sh => (sh.pins || []).some(sp => eqPt(sheetPinAt(sh, sp), q))) && ![...(doc.ports || []), ...(doc.power || []), ...(doc.globals || [])].some(o => eqPt(o.at, q));
  for (const l of doc.labels) if (!own.has(pkey(l.at[0], l.at[1])) && !(isBusName(l.name) && onBusLine(l.at)) && !(ids.includes(labelId(l)) && floating(l.at))) sel.delete(labelId(l));
  const inEntries = (doc.busEntries || []).filter(e => sel.has(busEntryId(e)));
  for (const l of doc.labels) if ((doc.ports || []).some(p => p.name === l.name) || (keep || []).includes(l.name.trim())) sel.delete(labelId(l));
  for (const p of doc.power || []) if (!own.has(pkey(p.at[0], p.at[1]))) sel.delete(powerId(p));
  for (const g of doc.globals || []) if (!own.has(pkey(g.at[0], g.at[1]))) sel.delete(globalId(g));
  const inLabels = doc.labels.filter(l => sel.has(labelId(l)));
  const inPower = (doc.power || []).filter(p => sel.has(powerId(p)));
  const inGlobals = (doc.globals || []).filter(g => sel.has(globalId(g)));
  const inGraphics = (doc.graphics || []).filter((_, i) => sel.has(graphicId(i)));

  // boundary: a net touched by both the selection and the outside
  const topo = buildTopology(doc);
  const inside = new Set<number>(), outside = new Set<number>();
  doc.parts.forEach((p, i) => topo.pinNets[i].forEach(n => (inPartIds.has(p.id) ? inside : outside).add(n)));
  for (const sh of doc.sheets || []) for (const sp of sh.pins || []) { const q = sheetPinAt(sh, sp), n = topo.netOf.get(pkey(q[0], q[1])); if (n !== undefined) (sheetOut(sh) ? outside : inside).add(n); }
  doc.wires.forEach((w, i) => (inWire(w) ? inside : outside).add(topo.wireNet[i]));
  for (const l of doc.labels) { const ln = topo.netOf.get(pkey(l.at[0], l.at[1])); if (ln !== undefined) (sel.has(labelId(l)) ? inside : outside).add(ln); }
  for (const p of doc.power || []) (sel.has(powerId(p)) ? inside : outside).add(topo.netOf.get(pkey(p.at[0], p.at[1]))!);
  for (const g of doc.globals || []) (sel.has(globalId(g)) ? inside : outside).add(topo.netOf.get(pkey(g.at[0], g.at[1]))!);
  // the ports of a sheet and the pins of sheets beside the selection stay outside too: inside a sheet, a block whose net
  // leaves only through a port was cut off from it (a nested subcircuit lost its connection, and nothing noticed)
  const stayPts: Pt[] = [...(doc.ports || []).map(p => p.at), ...(keep?.length ? doc.labels.filter(l => keep.includes(l.name.trim())).map(l => l.at) : []), ...(doc.sheets || []).filter(sheetOut).flatMap(sh => (sh.pins || []).map(sp => sheetPinAt(sh, sp)))];
  for (const q of stayPts) { const n = topo.netOf.get(pkey(q[0], q[1])); if (n !== undefined) outside.add(n); }
  // only the main ground counts: an isolated ground (a named domain) is not net 0
  const childHasGround = inParts.some(p => p.type === 'gnd' && !gndDomain(p.p)) || inPower.some(isGroundPower);
  const crossing = [...inside].filter(n => outside.has(n) && !(n === 0 && topo.hasGround && childHasGround && !gndPin));
  // nets wholly inside that the user asked for as pins (the create dialog's "add a pin"): a pin with nothing outside yet
  const extra = (spec || []).map(q => q.net).filter((n, i, a) => !crossing.includes(n) && inside.has(n) && a.indexOf(n) === i);
  const boundary = [...crossing, ...extra];
  const specOf = (n: number) => (spec || []).find(q => q.net === n);
  if (spec) {
    const seen = new Set<string>();
    for (const q of spec) {
      const nm = String(q.name ?? '').trim();
      if (!nm) throw new Error('Every pin needs a name.');
      if (seen.has(nm)) throw new Error(`Two pins are called "${nm}": two different nets would join through the name.`);
      seen.add(nm);
      if (!inside.has(q.net)) throw new Error(`Pin "${nm}" names a net that is not in the selection.`);
    }
  }

  // bounding box of the selection
  const pts: Pt[] = [];
  for (const p of inParts) pts.push(...p.pins);
  for (const sh of inSheets) pts.push(sh.at, [sh.at[0] + sh.size[0], sh.at[1] + sh.size[1]]);
  for (const w of inWires) pts.push([w[0], w[1]], [w[2], w[3]]);
  let bx0 = Math.min(...pts.map(p => p[0])), by0 = Math.min(...pts.map(p => p[1])), bx1 = Math.max(...pts.map(p => p[0])), by1 = Math.max(...pts.map(p => p[1]));
  // child coordinates: selection moved so its corner sits at (6, 4)
  const cdx = 6 - bx0, cdy = 4 - by0;
  const C = (q: Pt): Pt => [q[0] + cdx, q[1] + cdy];

  // one port / sheet pin per boundary net, named after the net when it has a name
  const usedNames = new Set<string>();
  const ports: { name: string; inner: Pt; outer: Pt[]; dir: Pt; net: string; n: number; pdir?: PinDir; order?: number; auto: string }[] = [];
  let auto = 1;
  // names the user chose are taken first: an automatic name must not meet one of them
  for (const q of spec || []) usedNames.add(String(q.name).trim());
  for (const n of boundary) {
    const sp = specOf(n);
    let nm = topo.netNames.get(n) || (n === 0 && topo.hasGround ? 'GND' : '');
    const autoName = nm;
    if (sp) { nm = String(sp.name).trim(); if (isGroundName(nm) && !(n === 0 && topo.hasGround)) throw new Error(groundPinProblem(nm)); }
    else if (!nm || usedNames.has(nm)) { while (usedNames.has('N' + auto)) auto++; nm = nm && !usedNames.has(nm) ? nm : 'N' + auto++; }
    usedNames.add(nm);
    // inner point: a selection point on this net; outer points: where outside things touch it
    let inner: Pt | null = null;
    const outer: Pt[] = [];
    let dir: Pt = [-1, 0];
    for (const k of own) if (topo.netOf.get(k) === n) {
      const q = k.split(',').map(Number) as Pt;
      if (!inner) inner = q;
      const touchesOutside = doc.wires.some(w => !inWire(w) && ((w[0] === q[0] && w[1] === q[1]) || (w[2] === q[0] && w[3] === q[1])))
        || doc.parts.some(p => !inPartIds.has(p.id) && p.pins.some(pp => pp[0] === q[0] && pp[1] === q[1]))
        || stayPts.some(pp => pp[0] === q[0] && pp[1] === q[1]);
      if (touchesOutside) {
        outer.push(q); inner = q;
        const w = doc.wires.find(w => !inWire(w) && ((w[0] === q[0] && w[1] === q[1]) || (w[2] === q[0] && w[3] === q[1])));
        if (w) { const o: Pt = w[0] === q[0] && w[1] === q[1] ? [w[2], w[3]] : [w[0], w[1]]; dir = [Math.sign(o[0] - q[0]), Math.sign(o[1] - q[1])]; }
      }
    }
    if (sp?.side) dir = sp.side === 'l' ? [-1, 0] : sp.side === 'r' ? [1, 0] : sp.side === 't' ? [0, -1] : [0, 1];
    if (inner) ports.push({ name: nm, inner, outer, dir, net: topo.netNames.get(n) || '', n, pdir: sp?.dir, order: sp?.order, auto: autoName });
  }
  // what the dialog shows: every pin as it is placed
  if (plan) {
    plan.pins = ports.map(p => ({ net: p.n, name: p.name, label: p.net, crossing: crossing.includes(p.n), side: Math.abs(p.dir[0]) >= Math.abs(p.dir[1]) ? (p.dir[0] > 0 ? 'r' : 'l') : (p.dir[1] > 0 ? 'b' : 't') }));
  }

  // sheet box over the selection, pins on the side facing the outside wiring
  const sheetIds = new Set((doc.sheets || []).map(s => s.id));
  let sid = ''; for (let k = 1; !sid; k++) if (!sheetIds.has('S' + k)) sid = 'S' + k;
  const pinsL: typeof ports = [], pinsR: typeof ports = [], pinsT: typeof ports = [], pinsB: typeof ports = [];
  for (const p of ports) {
    if (Math.abs(p.dir[0]) >= Math.abs(p.dir[1])) (p.dir[0] > 0 ? pinsR : pinsL).push(p); else (p.dir[1] > 0 ? pinsB : pinsT).push(p);
  }
  // (chosen pins: room for the names on the left and right, and for top and bottom pins four apart)
  const topStart = Math.max(2, nameCells(name) + 1 + ((nameCells(name) + 1) % 2));
  const W = Math.max(8, (pinsT.length ? topStart - 2 : 0) + Math.max(pinsT.length, pinsB.length) * (spec ? 4 : 2) + 2, bx1 - bx0 >= 8 ? Math.min(bx1 - bx0, 16) : 8, spec ? pinTextWidth(pinsL.map(p => p.name), pinsR.map(p => p.name)) : 0);
  const H = Math.max(6, Math.max(pinsL.length, pinsR.length) * 2 + 2);
  // The box stands where the pins line up with the wiring that arrives at them (the commonest offset between a pin and
  // the point its wire comes from), so the wires run straight into the box instead of jogging; else centred on the selection.
  const order = (list: typeof ports, vertical: boolean) => list.slice().sort((a, b) => (a.order !== undefined && b.order !== undefined ? a.order - b.order : vertical ? a.inner[1] - b.inner[1] : a.inner[0] - b.inner[0]));
  const fit = (sides: { list: typeof ports; first: number; step: number }[], vertical: boolean, centre: number) => {
    const votes = new Map<number, number>();
    for (const { list, first, step } of sides) order(list, vertical).forEach((p, k) => { const at = p.outer[0] ?? p.inner; const d = at[vertical ? 1 : 0] - (first + step * k); votes.set(d, (votes.get(d) ?? 0) + 1); });
    let best = centre, n = 0;
    for (const [d, c] of votes) if (c > n || (c === n && Math.abs(d - centre) < Math.abs(best - centre))) { best = d; n = c; }
    return n ? best : centre;
  };
  const cx0 = Math.round((bx0 + bx1) / 2 - W / 2), cy0 = Math.round((by0 + by1) / 2 - H / 2);
  const sx = fit([{ list: pinsT, first: topStart, step: spec ? 4 : 2 }, { list: pinsB, first: 2, step: spec ? 4 : 2 }], false, cx0) + shift[0];
  const sy = fit([{ list: pinsL, first: 2, step: 2 }, { list: pinsR, first: 2, step: 2 }], true, cy0) + shift[1];
  const sheetPins: { name: string; side: 'l' | 'r' | 't' | 'b'; offset: number; dir?: PinDir }[] = [];
  const pinPos = new Map<string, Pt>();
  const pinSide = new Map<string, 'l' | 'r' | 't' | 'b'>();
  const lay = (list: typeof ports, side: 'l' | 'r' | 't' | 'b') => {
    const sorted = list.slice().sort((a, b) => (a.order !== undefined && b.order !== undefined ? a.order - b.order : side === 'l' || side === 'r' ? a.inner[1] - b.inner[1] : a.inner[0] - b.inner[0]));
    sorted.forEach((p, k) => {
      // (top pins start to the right of the box's name, which is printed above the top left corner)
      const offset = (side === 't' ? topStart : 2) + (spec && (side === 't' || side === 'b') ? 4 : 2) * k;
      sheetPins.push({ name: p.name, side, offset, ...(p.pdir ? { dir: p.pdir } : {}) });
      pinSide.set(pkey(...(side === 'l' ? [sx, sy + offset] : side === 'r' ? [sx + W, sy + offset] : side === 't' ? [sx + offset, sy] : [sx + offset, sy + H]) as Pt), side);
      pinPos.set(p.name, side === 'l' ? [sx, sy + offset] : side === 'r' ? [sx + W, sy + offset] : side === 't' ? [sx + offset, sy] : [sx + offset, sy + H]);
    });
  };
  lay(pinsL, 'l'); lay(pinsR, 'r'); lay(pinsT, 't'); lay(pinsB, 'b');

  // child document
  const child: BscDoc = {
    bsc: 1, name, sim: { ...doc.sim },
    parts: inParts.map(p => ({ ...p, pins: p.pins.map(C) })),
    ...(inSheets.length ? { sheets: inSheets.map(sh => ({ ...sh, at: C(sh.at) })) } : {}),
    ...(inBuses.length ? { buses: inBuses.map(w => [w[0] + cdx, w[1] + cdy, w[2] + cdx, w[3] + cdy] as BscWire) } : {}),
    ...(inEntries.length ? { busEntries: inEntries.map(e => ({ ...e, at: C(e.at), to: C(e.to) })) } : {}),
    wires: inWires.map(w => [w[0] + cdx, w[1] + cdy, w[2] + cdx, w[3] + cdy] as BscWire),
    labels: inLabels.map(l => ({ ...l, at: C(l.at) })),
    probes: doc.probes.filter(pr => (pr.part && inPartIds.has(pr.part)) || (pr.at && own.has(pkey(pr.at[0], pr.at[1])) && (!pr.ref || own.has(pkey(pr.ref[0], pr.ref[1])))))
      .map(pr => ({ ...pr, ...(pr.at ? { at: C(pr.at) } : {}), ...(pr.ref ? { ref: C(pr.ref) } : {}) })),
    power: inPower.map(p => ({ ...p, at: C(p.at) })),
    globals: inGlobals.map(g => ({ ...g, at: C(g.at) })),
    graphics: inGraphics.map(g => ({ ...g, at: [g.at[0] + cdx, g.at[1] + cdy] as [number, number], ...(g.to ? { to: [g.to[0] + cdx, g.to[1] + cdy] as [number, number] } : {}), ...(g.pts ? { pts: g.pts.map(q => [q[0] + cdx, q[1] + cdy] as [number, number]) } : {}) })),
    // a port at every point where the outside touched this net (same-name ports join inside the sheet)
    ports: ports.flatMap(p => (p.outer.length ? p.outer : [p.inner]).map(q => ({ name: p.name, at: C(q) }))),
  };
  child.wires = normalizeWires(child);
  {
    // A net can reach the outside only through a name (a label left behind next to a pin): every part of it inside must
    // still reach a port, so each piece of the net that has none gets one (ports of one name join inside the sheet).
    const ct = buildTopology(child);
    const have = new Map<string, Set<number>>();
    const note = (name: string, at: Pt) => { const cn = ct.netOf.get(pkey(at[0], at[1])); if (cn === undefined) return false; let h = have.get(name); if (!h) have.set(name, h = new Set()); if (h.has(cn)) return false; h.add(cn); return true; };
    for (const po of child.ports || []) note(po.name, po.at);
    for (const p of ports) for (const k of own) if (topo.netOf.get(k) === p.n) {
      const q = C(k.split(',').map(Number) as Pt);
      if (note(p.name, q)) child.ports!.push({ name: p.name, at: q });
    }
  }
  // custom symbols used inside travel with the child (file-backed sheets stay self-contained)
  const usedSyms = new Set(inParts.map(p => (p as any).symbol).filter((x: unknown) => typeof x === 'string'));
  if (usedSyms.size && doc.symbols) child.symbols = Object.fromEntries(Object.entries(doc.symbols as object).filter(([k]) => usedSyms.has(k)));

  // parent: remove the selection, rubber-band outside wiring from each old point to its sheet pin
  const moved = new Map<string, Pt>();
  // link 'labels': the outside stays exactly where it is and is tied to the sheet pins by net labels (no wires to route)
  if (link === 'wires') for (const p of ports) { const pp = pinPos.get(p.name)!; for (const q of p.outer) moved.set(pkey(q[0], q[1]), pp); }
  // a wire may run straight to a pin only when it leaves the pin square to the frame, outward; any other approach (along the
  // frame, from inside) is routed
  const outward = (fixed: Pt, pin: Pt) => {
    const side = pinSide.get(pkey(pin[0], pin[1])), dx = fixed[0] - pin[0], dy = fixed[1] - pin[1];
    if (!side || (!dx && !dy)) return true;
    return side === 'l' ? dx < 0 && dy === 0 : side === 'r' ? dx > 0 && dy === 0 : side === 't' ? dy < 0 && dx === 0 : dy > 0 && dx === 0;
  };
  const keepWires: BscWire[] = [], keepNet: number[] = [];
  const statics: BscWire[] = [];
  const bends: { fixed: Pt; mov: Pt; hv: boolean; net: number }[] = [];
  const netOfPt = (q: Pt) => topo.netOf.get(pkey(q[0], q[1])) ?? -1;
  doc.wires.forEach((w, wi) => {
    if (inWire(w)) return;
    const ma = moved.get(pkey(w[0], w[1])), mb = moved.get(pkey(w[2], w[3]));
    if (!ma && !mb) { keepWires.push(w); keepNet.push(topo.wireNet[wi]); statics.push(w); return; }
    const a: Pt = ma || [w[0], w[1]], b: Pt = mb || [w[2], w[3]];
    if ((a[0] === b[0] || a[1] === b[1]) && outward(ma ? b : a, ma ? a : b)) { keepWires.push([a[0], a[1], b[0], b[1]]); keepNet.push(topo.wireNet[wi]); return; }
    bends.push({ fixed: ma ? b : a, mov: ma ? a : b, hv: w[1] === w[3], net: topo.wireNet[wi] });
  });
  // outside parts that touched the selection pin-to-pin get a wire to the sheet pin
  for (const p of doc.parts) {
    if (inPartIds.has(p.id)) continue;
    for (const q of p.pins) {
      const m = moved.get(pkey(q[0], q[1]));
      if (!m) continue;
      if ((q[0] === m[0] || q[1] === m[1]) && outward(q, m)) { keepWires.push([q[0], q[1], m[0], m[1]]); keepNet.push(netOfPt(q)); }
      else bends.push({ fixed: q, mov: m, hv: true, net: netOfPt(q) });
    }
  }
  // ... and so do the ports and sheet pins that sit right on a pin of the selection
  for (const q of stayPts) {
    const m = moved.get(pkey(q[0], q[1]));
    if (!m) continue;
    if ((q[0] === m[0] || q[1] === m[1]) && outward(q, m)) { keepWires.push([q[0], q[1], m[0], m[1]]); keepNet.push(netOfPt(q)); }
    else bends.push({ fixed: q, mov: m, hv: true, net: netOfPt(q) });
  }
  const parentLabels = doc.labels.filter(l => !sel.has(labelId(l)));
  // a net that reached the outside only through a label name keeps doing so: the label goes on the sheet pin
  // (not a second one of the same name on a point that carries it already: two flags stacked on one pin)
  for (const p of ports) if (p.net && parentLabels.some(l => l.name === p.net) && !/^(gnd|0)$/i.test(p.net) && !parentLabels.some(l => l.name === p.net && eqPt(l.at, pinPos.get(p.name)!))) parentLabels.push({ name: p.net, at: pinPos.get(p.name)! });
  if (link === 'labels') {
    const taken = new Set([...parentLabels.map(l => l.name), ...(doc.power || []).map(x => x.net), ...(doc.globals || []).map(x => x.name)]);
    for (const p of ports) {
      if (!p.outer.length) continue;
      let ln = p.net && !/^(gnd|0)$/i.test(p.net) && !sel.has('l:' + p.net) ? p.net : '';
      if (!ln) { ln = `${sid}_${p.name}`; while (taken.has(ln)) ln += '_'; taken.add(ln); }
      parentLabels.push({ name: ln, at: pinPos.get(p.name)! });
      for (const q of p.outer) parentLabels.push({ name: ln, at: [q[0], q[1]] });
    }
  }
  if (bends.length) {
    // the new wiring is routed clear of everything else (a plain L bend ran into other pins and wires and joined nets)
    routeBudget = ROUTE_BUDGET;
    // connection points with the net they belong to (-1: several, or the box); a route may touch its own net
    const keepPts = new Map<string, number>();
    const put = (q: Pt, nn: number) => { const k = pkey(q[0], q[1]), o = keepPts.get(k); keepPts.set(k, o === undefined || o === nn ? nn : -1); };
    for (const p of doc.parts) if (!inPartIds.has(p.id)) for (const q of p.pins) put(q, netOfPt(q));
    for (const l of parentLabels) put(l.at, netOfPt(l.at));
    for (const o of [...(doc.power || []).filter(x => !sel.has(powerId(x))), ...(doc.globals || []).filter(x => !sel.has(globalId(x))), ...(doc.ports || [])]) put(o.at, netOfPt(o.at));
    for (const sh of (doc.sheets || []).filter(sheetOut)) for (const sp of sh.pins || []) put(sheetPinAt(sh, sp), netOfPt(sheetPinAt(sh, sp)));
    for (const p of ports) put(pinPos.get(p.name)!, p.n);
    for (const bd of bends) put(bd.fixed, bd.net);
    // the box itself (frame and inside) and the line of its name: no new wire runs across or along them
    for (let x = sx; x <= sx + W; x++) for (let y = sy; y <= sy + H; y++) keepPts.set(pkey(x, y), -1);
    for (let x = sx; x <= sx + nameCells(name); x++) keepPts.set(pkey(x, sy - 1), -1);
    for (const bd of bends) {
      // blocked everywhere: the plain L (the connection check of subcircuitFromSelection then moves the sheet aside)
      const route = routeWire(bd.fixed, bd.mov, bd.hv, keepWires.map((w, i) => ({ w, n: keepNet[i] })), keepPts, [], bd.net, true) ?? lRoute(bd.fixed, bd.mov, bd.hv);
      for (let i = 0; i + 1 < route.length; i++) { keepWires.push([route[i][0], route[i][1], route[i + 1][0], route[i + 1][1]]); keepNet.push(bd.net); }
    }
  }
  const parent: BscDoc = {
    ...doc,
    parts: doc.parts.filter(p => !inPartIds.has(p.id)),
    wires: keepWires,
    labels: parentLabels,
    probes: doc.probes.filter(pr => !((pr.part && inPartIds.has(pr.part)) || (pr.at && own.has(pkey(pr.at[0], pr.at[1])) && (!pr.ref || own.has(pkey(pr.ref[0], pr.ref[1])))))),
    sheets: [...(doc.sheets || []).filter(sheetOut), { id: sid, name, at: [sx, sy] as Pt, size: [W, H] as [number, number], pins: sheetPins, doc: child }],
  };
  if (doc.power) parent.power = doc.power.filter(p => !sel.has(powerId(p)));
  if (doc.globals) parent.globals = doc.globals.filter(g => !sel.has(globalId(g)));
  if (doc.graphics) parent.graphics = doc.graphics.filter((_, i) => !sel.has(graphicId(i)));
  if (doc.buses) parent.buses = doc.buses.filter(w => !sel.has(busId(w)));
  if (doc.busEntries) parent.busEntries = doc.busEntries.filter(e => !sel.has(busEntryId(e)));
  parent.wires = normalizeWires(parent);
  // A net label that sat on the pin of a part that moved into the module (or on its wiring) is left over once it touches
  // nothing: the name already rides on the module's pin, so the old flag would hang in the empty place the part was.
  {
    const keepNames = new Set((keep || []).map(n => n.trim()));
    const holds = (q: Pt) => parent.parts.some(p => p.pins.some(pp => eqPt(pp, q)))
      || parent.wires.some(w => onSegInside(q, w) || eqPt([w[0], w[1]], q) || eqPt([w[2], w[3]], q))
      || (parent.sheets || []).some(sh => (sh.pins || []).some(sp => eqPt(sheetPinAt(sh, sp), q)))
      || [...(parent.ports || []), ...(parent.power || []), ...(parent.globals || [])].some(o => eqPt(o.at, q));
    parent.labels = parent.labels.filter(l => !own.has(pkey(l.at[0], l.at[1])) || keepNames.has(l.name.trim()) || holds(l.at));
  }
  // (the parts of a module that moved in are named under it in the flat circuit: "S1/R2" becomes "S3/S1/R2")
  return { doc: parent, sheetId: sid, inside: new Set([...inPartIds, ...inSheets.map(s => s.id + '/')]), statics };
}

export { xform };

/* ------------------------------------------------------------ symbols and parts (docs/SYMBOL_FORMAT.md, docs/BSPART.md) */
/** Library lookup for place_part (user parts, then parts/library), set by editor/userlib.ts. */
let libraryLookup: (ref: string) => any | undefined = () => undefined;
export function setPartLookup(fn: (ref: string) => any | undefined) { libraryLookup = fn; }

/** Copy a library symbol into the document (doc.symbols) so the file stays self-contained. */
function embedSymbol(doc: BscDoc, symId: unknown, partId: string): BscDoc {
  if (typeof symId !== 'string' || !symId) throw new Error(`Part ${partId}: "symbol" must be a symbol id string, got ${JSON.stringify(symId)}`);
  const own = (doc.symbols as Record<string, SymbolDoc> | undefined)?.[symId];
  if (own) return doc;
  const sym = findSymbol(symId);
  if (!sym) throw new Error(`Part ${partId}: symbol "${symId}" is not defined. Create it first with {"op": "create_symbol", "symbol": {...}}`);
  return { ...doc, symbols: { ...((doc.symbols as object) || {}), [symId]: sym } };
}

function createSymbol(doc: BscDoc, raw: any, replace: boolean): OpResult {
  const a = auditSymbol(raw);
  if (a.errors.length) throw new Error(`create_symbol: ${a.errors.join('; ')}`);
  const sym = { bssym: 1, ...raw } as SymbolDoc;
  const cur = (doc.symbols as Record<string, SymbolDoc> | undefined) || {};
  if (cur[sym.id] && !replace && JSON.stringify(cur[sym.id]) !== JSON.stringify(sym)) throw new Error(`create_symbol: symbol "${sym.id}" already exists in this document with a different drawing. Pass "replace": true to overwrite it`);
  const nd: BscDoc = { ...doc, symbols: { ...cur, [sym.id]: sym } };
  // parts already using this symbol keep their pins: the new drawing must keep the same pin positions
  const summary = `Symbol ${sym.id} (${sym.pins.length} pins)${a.warnings.length ? ` · ${a.warnings.length} layout warning${a.warnings.length > 1 ? 's' : ''}: ${a.warnings[0]}` : ''}`;
  return { doc: nd, summary, partIds: [], kind: doc.parts.some(p => (p as any).symbol === sym.id) ? 'topology' : 'meta' };
}

const partKey = (s: string) => s.trim().toLowerCase();
/** Part definitions stored in the document (doc.partDefs, by MPN). */
function docPartDef(doc: BscDoc, ref: string): any | undefined {
  const defs = (doc.partDefs as Record<string, any> | undefined) || {};
  if (defs[ref]) return defs[ref];
  const k = partKey(ref);
  for (const [id, v] of Object.entries(defs)) if (partKey(id) === k || partKey(String(v?.identity?.mpn || '')) === k) return v;
  return undefined;
}

function createPart(doc: BscDoc, bs: any, replace: boolean): OpResult {
  const draft = bspartToDraft(bs); // throws with the exact problem
  const defs = (doc.partDefs as Record<string, any> | undefined) || {};
  if (defs[draft.ref] && !replace && JSON.stringify(defs[draft.ref]) !== JSON.stringify(bs)) throw new Error(`create_part: part "${draft.ref}" already exists in this document with different data. Pass "replace": true to overwrite it`);
  let nd: BscDoc = { ...doc, partDefs: { ...defs, [draft.ref]: bs } };
  if (draft.symbol) nd = { ...nd, symbols: { ...((doc.symbols as object) || {}), [draft.symbol.id]: { bssym: 1, ...draft.symbol } } };
  return { doc: nd, summary: `Part ${draft.ref} (${draft.type}${draft.variant ? ' ' + draft.variant : ''}${draft.symbol ? ', symbol ' + draft.symbol.id : ''})`, partIds: [], kind: 'meta' };
}

/** A part's own symbol (editor/symbols/fromBuiltin.ts makes one from the drawing it shows): the symbol goes into
 *  doc.symbols, the part keeps its place and orientation and its pins move to the new pin points. */
function partSymbolOp(doc: BscDoc, op: Extract<Op, { op: 'part_symbol' }>): OpResult {
  const idx = doc.parts.findIndex(p => p.id === op.id);
  if (idx < 0) throw new Error(`No part named ${op.id}.`);
  const part = doc.parts[idx] as BscPart & { symbol?: unknown; symPins?: unknown };
  const info = CATALOG[part.type];
  // where the part's pins sit in the frame of the symbol it shows now
  let base: Pt[] | null = Array.isArray(op.base) ? op.base.map(q => [q[0], q[1]] as Pt) : null;
  if (!base) {
    const us = partSymbol(part as any);
    if (typeof us === 'string') throw new Error(`${part.id}: ${us}`);
    if (us) base = us.local;
    else if (info?.twoPin) {
      const [a, b] = part.pins;
      base = [[0, 0], [Math.abs(b[0] - a[0]) + Math.abs(b[1] - a[1]), 0]];
    } else if (info) base = info.pins(partLayoutVariant(part), { ...info.params, ...(part.p || {}) });
  }
  const fit = base ? fitOrient(base, part.pins) : null;
  if (!fit) throw new Error(`${part.id}: its pins do not match its symbol, so the new pin points cannot be placed. Rotate or reset the part first`);
  const at = (q: Pt): Pt => { const t = xform(fit.o, q); return [t[0] + fit.off[0], t[1] + fit.off[1]]; };
  const { symbol: _s, symPins: _sp, symVariant: _sv, ...plain } = part as any;
  if (op.symbol === null) {
    if (!part.symbol) return { doc, summary: `${part.id} already uses its built-in symbol`, partIds: [part.id], kind: 'meta' };
    let local: Pt[];
    if (info?.twoPin) {
      const d = Math.max(2, Math.round(Math.hypot(base![1][0] - base![0][0], base![1][1] - base![0][1])));
      local = [base![0], [base![0][0] + d, base![0][1]]];
    } else if (info) local = info.pins(partLayoutVariant(part), { ...info.params, ...(part.p || {}) });
    else throw new Error(`${part.id}: unknown part type ${part.type}`);
    const np: BscPart = { ...plain, pins: local.map(at) };
    return { doc: { ...doc, parts: doc.parts.map((p, i) => (i === idx ? np : p)) }, summary: `${part.id} uses its built-in symbol again`, partIds: [part.id], kind: 'topology' };
  }
  const a = auditSymbol(op.symbol);
  if (a.errors.length) throw new Error(`${part.id}: ${a.errors.join('; ')}`);
  const sym = { ...op.symbol, bssym: 1 } as SymbolDoc;
  const others = doc.parts.some((p, i) => i !== idx && (p as any).symbol === sym.id);
  if (others) throw new Error(`${part.id}: symbol "${sym.id}" is also used by other parts. Give this part's symbol its own id`);
  const symPins = Array.isArray(op.symPins) ? op.symPins.map(String) : undefined;
  const trial = { ...plain, symbol: sym.id, ...(symPins ? { symPins } : {}) };
  const symbols = { ...((doc.symbols as Record<string, SymbolDoc> | undefined) || {}), [sym.id]: sym };
  const nd0: BscDoc = { ...doc, symbols };
  useDocSymbols(nd0);
  const us = partSymbol(trial);
  useDocSymbols(doc);
  if (!us || typeof us === 'string') throw new Error(`${part.id}: ${typeof us === 'string' ? us : 'the symbol could not be used'}`);
  const np: BscPart = { ...trial, pins: us.local.map(at) };
  const moved = np.pins.filter((q, k) => !eqPt(q, part.pins[k])).length;
  return { doc: { ...nd0, parts: doc.parts.map((p, i) => (i === idx ? np : p)) }, summary: `${part.id}: own symbol ${sym.id}${moved ? `, ${moved} pin${moved > 1 ? 's' : ''} moved` : ''}`, partIds: [part.id], kind: 'topology' };
}

function placePart(doc: BscDoc, op: Extract<Op, { op: 'place_part' }>): OpResult {
  if (typeof op.partRef !== 'string' || !op.partRef.trim()) throw new Error('place_part: "partRef" must be the part number (identity.mpn) or library file name of a part');
  const bs = docPartDef(doc, op.partRef) ?? libraryLookup(op.partRef);
  if (!bs) { const have = Object.keys((doc.partDefs as object) || {}); throw new Error(`place_part: no part "${op.partRef}" in this document or the parts library${have.length ? ` (this document defines ${have.slice(0, 8).join(", ")}${have.length > 8 ? ", …" : ""})` : ""}. Create it with {"op": "create_part", "bspart": {...}} first`); }
  const draft = bspartToDraft(bs);
  let d = doc;
  // the definition and its symbol travel with the document
  if (!docPartDef(doc, draft.ref)) d = { ...d, partDefs: { ...((d.partDefs as object) || {}), [draft.ref]: bs } };
  if (draft.symbol && !(d.symbols as any)?.[draft.symbol.id]) d = { ...d, symbols: { ...((d.symbols as object) || {}), [draft.symbol.id]: { bssym: 1, ...draft.symbol } } };
  useDocSymbols(d);
  const part = { ...draftPart(draft), p: { ...draft.p, ...(op.p || {}) }, ...(op.id ? { id: op.id } : {}), at: op.at || [0, 0], rot: quarterTurns(op.rot, 'place_part'), mirror: !!op.mirror } as any;
  const r = applyOp(d, { op: 'add', part });
  return { ...r, summary: `Placed ${draft.ref} as ${r.partIds[0]}` };
}

/* ------------------------------------------------------------ modules: the pins of a sheet box */
export type PinSide = 'l' | 'r' | 't' | 'b';
/** One pin as the create dialog chose it. `net` is the net id of the document being turned into a module (its topology). */
export interface PlanSpec { net: number; name: string; dir?: PinDir; side?: PinSide; order?: number }
/** What creating a module would make: the pins as placed, before anything is applied (filled by buildSubcircuit). */
export interface ModulePlan { pins: { net: number; name: string; label: string; crossing: boolean; side: PinSide }[] }
/**
 * One pin of a module in `modpins`. `from` is the pin's current name (absent: a new pin). `tie` is a point inside the
 * module on the net the pin should reach: a net label of the pin's name is put there (a module needs no port drawn on
 * the wire). `side` / `offset` default to the pin's current place, or the first free slot on its side.
 */
export interface ModPinSpec { from?: string; name: string; dir?: PinDir | null; side?: PinSide; offset?: number; tie?: Pt | null }

export const MAX_PIN_NAME = 64;
/** Longest pin name drawn whole inside the box; longer ones end in an ellipsis (the pin window shows them whole). */
export const PIN_NAME_DRAWN = 18;
/** Width (grid units, even) a box needs for its left and right pin names. */
export function pinTextWidth(left: string[], right: string[]): number {
  const n = (l: string[]) => Math.min(PIN_NAME_DRAWN + 1, Math.max(0, ...l.map(x => x.length)));
  const w = (n(left) + n(right)) * 0.34 + (left.length || right.length ? 3.5 : 0);
  return Math.ceil(w / 2) * 2;
}
/** The names the engine reads as the main ground (hier.rs: the legacy labels `0` and `GND`, any case). */
export const isGroundName = (raw: string): boolean => /^(gnd|0)$/i.test(String(raw ?? '').trim());
/** Why a ground name cannot go on a pin whose net is not the ground: that label would tie the net to the main ground and
 *  change the circuit. (A pin on the ground net itself may be called GND: it only exposes the ground.) */
export const groundPinProblem = (raw: string): string => `"${String(raw ?? '').trim()}" is a ground name: a pin called that ties its net to the main ground, so the circuit would change. Name the pin something else. Only a pin on the ground net itself may be called GND.`;
/** Why a pin name cannot be used (null: fine). The engine joins nets by these names, so they must stay plain. */
export function pinNameProblem(raw: string): string | null {
  const n = String(raw ?? '').trim();
  if (!n) return 'A pin needs a name.';
  if (n.length > MAX_PIN_NAME) return `A pin name can be at most ${MAX_PIN_NAME} characters.`;
  if (/[\u0000-\u001f\u007f]/.test(n)) return 'A pin name cannot hold a line break, a tab or another control character.';
  if (isBusName(n)) return `"${n}" names a bus (a vector like D[0..7]), which never joins a net. Give each pin its own name (D0, D1, ...).`;
  return null;
}

/** Net id at a point of `d` (a wire end, a pin, a label, or anywhere along a wire), else undefined. */
export function netAtPoint(d: BscDoc, p: Pt): number | undefined {
  const t = topologyOf(d), n = t.netOf.get(pkey(p[0], p[1]));
  if (n !== undefined) return n;
  for (let i = 0; i < d.wires.length; i++) if (onSegInside(p, d.wires[i])) return t.wireNet[i];
  return undefined;
}

/** Points inside `child` that a pin of this name is tied to: its ports and the net labels of that name. */
export function pinTiePoints(child: BscDoc, name: string): { ports: Pt[]; labels: Pt[] } {
  return { ports: (child.ports || []).filter(p => p.name.trim() === name).map(p => p.at), labels: child.labels.filter(l => l.name.trim() === name && !isBusName(l.name)).map(l => l.at) };
}

/**
 * Move the points in `moved` (old point key -> new point) of a document whose sheet box has already been changed to
 * `nd`: wires ending on them follow with the same rubber-band routing a moved selection gets, names sitting on the old
 * point follow, probes follow, and parts or other boxes that touched the old point are joined to the new one. Every
 * element keeps the net it had.
 */
function rewireMoved(old: BscDoc, nd: BscDoc, moved: Map<string, Pt>, ownPinNets: Map<string, number>, ownOldKeys: Set<string>): BscDoc {
  if (!moved.size) return nd;
  const topo = topologyOf(old);
  const netAt = (q: Pt) => topo.netOf.get(pkey(q[0], q[1])) ?? -1;
  const follow = (q: Pt): Pt => moved.get(pkey(q[0], q[1])) ?? q;
  const wires: BscWire[] = [], wireNets: number[] = [];
  const bends: { fixed: Pt; mov: Pt; hv: boolean; net: number }[] = [];
  old.wires.forEach((w, i) => {
    const ma = moved.get(pkey(w[0], w[1])), mb = moved.get(pkey(w[2], w[3]));
    if (!ma && !mb) { wires.push(w); wireNets.push(topo.wireNet[i]); return; }
    const a: Pt = ma || [w[0], w[1]], b: Pt = mb || [w[2], w[3]];
    if (a[0] === b[0] && a[1] === b[1]) return;
    bends.push({ fixed: ma ? b : a, mov: ma ? a : b, hv: w[1] === w[3], net: topo.wireNet[i] });
  });
  // parts and the pins of other boxes that touched an old point of this box stay, and get a wire to the new point
  const stay = new Set<string>();
  for (const p of old.parts) for (const q of p.pins) stay.add(pkey(q[0], q[1]));
  for (const k of ownOldKeys) stay.delete(k);
  for (const x of old.sheets || []) for (const sp of x.pins) { const q = sheetPinAt(x, sp); const k = pkey(q[0], q[1]); if (!ownOldKeys.has(k)) stay.add(k); }
  for (const [k, np] of moved) {
    if (!stay.has(k)) continue;
    const [ox, oy] = k.split(',').map(Number);
    if (ox === np[0] && oy === np[1]) continue;
    bends.push({ fixed: [ox, oy], mov: np, hv: ox !== np[0] || oy === np[1], net: topo.netOf.get(k) ?? -1 });
  }
  const labels = old.labels.map(l => (moved.has(pkey(l.at[0], l.at[1])) ? { ...l, at: follow(l.at) } : l));
  const mvAt = <T extends { at: Pt }>(o: T): T => (moved.has(pkey(o.at[0], o.at[1])) ? { ...o, at: follow(o.at) } : o);
  const power = old.power ? old.power.map(mvAt) : undefined, globals = old.globals ? old.globals.map(mvAt) : undefined, ports = old.ports ? old.ports.map(mvAt) : undefined;
  const tie: { net: number; at: Pt[] }[] = [];
  if (bends.length) {
    const pts = new Map<string, number>();
    const put = (q: Pt, n: number) => { const k = pkey(q[0], q[1]), o = pts.get(k); pts.set(k, o === undefined || o === n ? n : -1); };
    nd.parts.forEach((p, i) => p.pins.forEach((q, j) => put(q, topo.pinNets[i]?.[j] ?? -1)));
    labels.forEach((l, i) => put(l.at, netAt(old.labels[i].at)));
    const flags = (now: { at: Pt }[] | undefined, was: { at: Pt }[] | undefined) => (now || []).forEach((o, i) => put(o.at, netAt(was![i].at)));
    flags(power, old.power); flags(globals, old.globals); flags(ports, old.ports);
    for (const sh of nd.sheets || []) for (const sp of sh.pins) { const q = sheetPinAt(sh, sp); put(q, ownPinNets.get(pkey(q[0], q[1])) ?? netAt(q)); }
    for (const bd of bends) put(bd.fixed, bd.net);
    routeBudget = ROUTE_BUDGET;
    const nw: NetWire[] = wires.map((w, i) => ({ w, n: wireNets[i] }));
    for (const bd of bends) {
      const route = routeWire(bd.fixed, bd.mov, bd.hv, nw, pts, [], bd.net);
      if (!route) { tie.push({ net: bd.net, at: [bd.fixed, bd.mov] }); continue; }
      for (let i = 0; i + 1 < route.length; i++) { const w: BscWire = [route[i][0], route[i][1], route[i + 1][0], route[i + 1][1]]; wires.push(w); wireNets.push(bd.net); nw.push({ w, n: bd.net }); }
    }
  }
  if (tie.length) labels.push(...tieLabels(old, labels, tie, topo));
  const probes = nd.probes.map(pr => {
    const out = { ...pr };
    if (pr.at) { const m = moved.get(pkey(pr.at[0], pr.at[1])); if (m) out.at = m; }
    if (pr.ref) { const m = moved.get(pkey(pr.ref[0], pr.ref[1])); if (m) out.ref = m; }
    return out;
  });
  const r: BscDoc = { ...nd, wires, labels, probes };
  if (power) r.power = power;
  if (globals) r.globals = globals;
  if (ports) r.ports = ports;
  r.wires = normalizeWires(r);
  return r;
}

/**
 * The pins of one module as a whole list (see ModPinSpec): add, remove, rename, direction, side, order, and a tie to a
 * net inside. Renaming a pin renames its ports and the net labels inside that carry the name (they are the same
 * connection). The box only ever grows. Wires, probes and names on a pin that moves follow it. Unless a pin is removed,
 * the result must connect exactly what the document connected before (checked), so the circuit simulates the same.
 */
function modpinsOp(doc: BscDoc, op: { sheet: string; pins: ModPinSpec[] }): OpResult {
  const sid = String(op.sheet).replace(/^sh:/, '');
  const sh = (doc.sheets || []).find(s => s.id === sid);
  if (!sh) throw new Error(`There is no module ${sid} here.`);
  const old = sh.pins || [];
  const oldBy = new Map(old.map(p => [p.name, p]));
  const specs = op.pins.map(s => ({ ...s, name: String(s.name ?? '').trim() }));
  const seen = new Set<string>(), from = new Set<string>();
  for (const s of specs) {
    const bad = pinNameProblem(s.name);
    if (bad) throw new Error(bad);
    if (seen.has(s.name)) throw new Error(`Two pins are called "${s.name}": two different nets would join through the name.`);
    seen.add(s.name);
    if (s.from !== undefined) {
      if (!oldBy.has(s.from)) throw new Error(`Module ${sid} has no pin "${s.from}".`);
      if (from.has(s.from)) throw new Error(`Pin "${s.from}" is listed twice.`);
      from.add(s.from);
    }
    if (s.side !== undefined && !/^[lrtb]$/.test(s.side)) throw new Error(`A pin side is l, r, t or b, got ${JSON.stringify(s.side)}.`);
    if (s.dir !== undefined && s.dir !== null && s.dir !== 'in' && s.dir !== 'out' && s.dir !== 'io') throw new Error(`A pin direction is in, out or io, got ${JSON.stringify(s.dir)}.`);
  }
  const removed = old.filter(p => !from.has(p.name));
  const child = sh.doc && typeof sh.doc === 'object' ? (sh.doc as BscDoc) : null;
  const renames = new Map<string, string>(specs.filter(s => s.from !== undefined && s.from !== s.name).map(s => [s.from!, s.name]));
  // inside: renames, removed ports, and the ties asked for
  let nc = child;
  if (!child && (renames.size || specs.some(s => s.tie))) throw new Error(`Module ${sid} has no circuit loaded, so its pins cannot be renamed or tied here (open the design with its sheet file).`);
  if (child) {
    const globalNames = new Set([...(child.power || []).map(p => p.net.trim()), ...(child.globals || []).map(g => g.name.trim())]);
    for (const s of specs) {
      const unchanged = s.from !== undefined && s.from === s.name;
      if (!unchanged && globalNames.has(s.name) && !/^(gnd|0)$/i.test(s.name)) {
        throw new Error(`Inside ${sh.name} a power flag or global label is called "${s.name}": a pin of that name would join it. Pick another name.`);
      }
      if (s.tie && netAtPoint(child, s.tie) === undefined) throw new Error(`Nothing of ${sh.name} lies at (${s.tie[0]}, ${s.tie[1]}) to tie pin "${s.name}" to.`);
      // a ground name on a net that is not the ground would short it (the engine reads a label 0 / GND as the main ground)
      if (isGroundName(s.name) && (!unchanged || s.tie)) {
        const pts: Pt[] = s.tie ? [s.tie] : s.from !== undefined ? (() => { const t = pinTiePoints(child, s.from!); return [...t.ports, ...t.labels]; })() : [];
        const gt = topologyOf(child);
        if (pts.some(q => { const n = netAtPoint(child, q); return n !== undefined && !(n === 0 && gt.hasGround); })) throw new Error(groundPinProblem(s.name));
      }
      // a name that already labels a net inside joins that net: it must be the net the pin is tied to
      const leaving = renames.has(s.name);
      if (!unchanged && !leaving) {
        const here = pinTiePoints(child, s.name), others = [...here.ports, ...here.labels];
        if (others.length && s.tie && netAtPoint(child, others[0]) !== netAtPoint(child, s.tie)) throw new Error(`Inside ${sh.name}, "${s.name}" already names another net (a net label or port of that name). Pick another pin name, or tie the pin to that net.`);
      }
    }
    const gone = new Set(removed.map(p => p.name));
    const ports = (child.ports || []).filter(p => !gone.has(p.name.trim())).map(p => (renames.has(p.name.trim()) ? { ...p, name: renames.get(p.name.trim())! } : p));
    const labels = child.labels.map(l => (renames.has(l.name.trim()) && !isBusName(l.name) ? { ...l, name: renames.get(l.name.trim())! } : l));
    // ties: a net label of the pin's name on the net (not when one is already there)
    for (const s of specs) {
      if (!s.tie) continue;
      const want = netAtPoint(child, s.tie);
      const have = [...ports.filter(p => p.name.trim() === s.name).map(p => p.at), ...labels.filter(l => l.name.trim() === s.name).map(l => l.at)];
      if (have.some(q => netAtPoint(child, q) === want)) continue;
      labels.push({ name: s.name, at: [s.tie[0], s.tie[1]] });
    }
    nc = { ...child, labels };
    if (child.ports || ports.length) nc.ports = ports;
    nc.wires = normalizeWires(nc);
  }
  // the box: places for the pins, the size they need
  const keep = (s: (typeof specs)[number]) => (s.from !== undefined ? oldBy.get(s.from)! : undefined);
  const placed: { s: (typeof specs)[number]; side: PinSide; offset: number | undefined }[] = specs.map(s => {
    const o = keep(s), side = (s.side ?? o?.side ?? 'l') as PinSide;
    return { s, side, offset: s.offset ?? (o && o.side === side ? o.offset : undefined) };
  });
  const names = (side: PinSide) => placed.filter(p => p.side === side).map(p => p.s.name);
  const wNeed = Math.max(sh.size[0], pinTextWidth(names('l'), names('r')));
  const bare: BscDoc = { ...doc, sheets: (doc.sheets || []).map(x => (x.id === sid ? { ...x, pins: [] } : x)) };
  const bt = topologyOf(bare);
  const oldKeys = new Set(old.map(p => { const q = sheetPinAt(sh, p); return pkey(q[0], q[1]); }));
  const busy = (q: Pt) => (bt.netOf.has(pkey(q[0], q[1])) || bare.wires.some(w => onSegInside(q, w))) && !oldKeys.has(pkey(q[0], q[1]));
  const sideName: Record<PinSide, string> = { l: 'left', r: 'right', t: 'top', b: 'bottom' };
  const ot = topologyOf(doc);
  /** The module with its new pins, the box grown `gl` cells to the left and `gr` to the right (names that do not fit
   *  widen it; which way it widens is chosen below). Throws when a pin would land on something. */
  const attempt = (gl: number, gr: number) => {
    const pl = placed.map(p => ({ ...p }));
    const at: Pt = [sh.at[0] - gl, sh.at[1]];
    let size: Pt = [sh.size[0] + gl + gr, sh.size[1]];
    const point = (side: PinSide, offset: number) => sheetPinAt({ ...sh, at, size, pins: [] }, { name: '', side, offset });
    const slots = new Map<PinSide, Set<number>>([['l', new Set()], ['r', new Set()], ['t', new Set()], ['b', new Set()]]);
    for (const p of pl) if (p.offset !== undefined) {
      if (slots.get(p.side)!.has(p.offset)) throw new Error(`Two pins sit at the same place on the ${sideName[p.side]} side (slot ${p.offset}).`);
      slots.get(p.side)!.add(p.offset);
    }
    for (const p of pl) if (p.offset === undefined) {
      const tb = p.side === 't' || p.side === 'b', used = slots.get(p.side)!;
      // (top pins start to the right of the box's name)
      let off = p.side === 't' ? Math.max(2, nameCells(sh.name) + 1 + ((nameCells(sh.name) + 1) % 2)) : 2;
      for (; ; off += tb ? 4 : 2) {
        if (off > 400) throw new Error('No free place is left on that side of the module.');
        if (used.has(off) || (tb && [...used].some(u => Math.abs(u - off) < 4))) continue;
        if (!busy(point(p.side, off))) break;
      }
      p.offset = off; used.add(off);
    }
    size = [Math.max(size[0], ...pl.filter(p => p.side === 't' || p.side === 'b').map(p => p.offset! + 2)), Math.max(sh.size[1], ...pl.filter(p => p.side === 'l' || p.side === 'r').map(p => p.offset! + 2))];
    const newPins: BscSheet['pins'] = pl.map(p => {
      const o = keep(p.s);
      const { dir: _d, ...rest } = (o ?? {}) as BscSheet['pins'][number];
      const dir = p.s.dir === undefined ? o?.dir : p.s.dir ?? undefined;
      return { ...rest, name: p.s.name, side: p.side, offset: p.offset!, ...(dir ? { dir } : {}) };
    });
    const nsh: BscSheet = { ...sh, at, size, pins: newPins, ...(nc ? { doc: nc } : {}) };
    // the pins that stay in the module move to their new points: wires, names and probes follow
    const moved = new Map<string, Pt>(), ownNets = new Map<string, number>();
    newPins.forEach((np, i) => {
      const o = keep(pl[i].s);
      if (!o) return;
      const to = sheetPinAt(nsh, np), from = sheetPinAt(sh, o);
      ownNets.set(pkey(to[0], to[1]), ot.netOf.get(pkey(from[0], from[1])) ?? -1);
      if (from[0] !== to[0] || from[1] !== to[1]) moved.set(pkey(from[0], from[1]), to);
    });
    // a point a pin moves to must be free of other things (or be a point another pin of this box leaves)
    for (const [, to] of moved) if (busy(to) && !moved.has(pkey(to[0], to[1]))) throw new Error(`A pin of ${sh.name} would land on a wire or part at (${to[0]}, ${to[1]}). Move that first or pick another side.`);
    let nd: BscDoc = { ...doc, sheets: (doc.sheets || []).map(x => (x.id === sid ? nsh : x)) };
    // probes of the monitor follow a rename; those of a removed pin go
    nd = followPinProbes(nd, sid, removed.map(r => r.name), renames);
    nd = rewireMoved(doc, nd, moved, ownNets, oldKeys);
    if (!removed.length && !sameConnections(doc, nd, new Set(), '')) throw new Error(`That change would connect or disconnect something around ${sh.name}, so it was not made. Move the wires near the box first.`);
    return nd;
  };
  // A name too long for the box widens it, and it must widen where there is room: to the right, to the left, or both ways;
  // when neither is clear it stays as it is (the drawing shortens a name that does not fit and the pin window shows it whole).
  // The box counts as clear when it sits on nothing it did not already sit on.
  const grow = wNeed - sh.size[0], half = 2 * Math.floor(grow / 4); // (a half that keeps the pins on even places)
  const modes: [number, number][] = grow > 0 ? [[0, grow], [grow, 0], [half, grow - half], [0, 0]] : [[0, 0]];
  const before = boxIssues(doc, sid);
  let nd: BscDoc | null = null, bestN = Infinity, firstErr: unknown = null;
  for (const [gl, gr] of modes) {
    let r: BscDoc;
    try { r = attempt(gl, gr); } catch (e) { firstErr ??= e; continue; }
    const n = boxIssues(r, sid);
    if (n < bestN) { nd = r; bestN = n; }
    if (n <= before) break;
  }
  if (!nd) throw firstErr as Error;
  const crowded = bestN > before;
  // asked for what the module already is (the net a pin is tied to, the side or direction it has): not an edit
  if (!removed.length && JSON.stringify(nd) === JSON.stringify(doc)) return { doc, summary: `Module ${sid}: nothing changed`, partIds: [], kind: 'meta' };
  const bits: string[] = [];
  const added = specs.filter(s => s.from === undefined).map(s => s.name);
  if (added.length) bits.push(`added ${added.join(', ')}`);
  if (removed.length) bits.push(`removed ${removed.map(p => p.name).join(', ')}`);
  if (renames.size) bits.push(`renamed ${[...renames].map(([a, b]) => `${a} to ${b}`).join(', ')}`);
  if (!bits.length) bits.push('changed');
  return { doc: nd, summary: `Module ${sid}: ${bits.join('; ')}${crowded ? '. The box now sits on something next to it: move one of them.' : ''}`, partIds: [], kind: 'topology' };
}
