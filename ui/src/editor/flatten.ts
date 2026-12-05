// Hierarchy helpers: resolve a sheet path, write a child back into its parents, flatten a hierarchical .bsc into
// one flat .bsc for the live engine, and map the flat engine frame back onto any sheet being viewed.
//
// Flattening (same rule as docs/ARCHITECTURE.md: instance prefixes "S1/R3"):
//  - parts / wires / local labels / probes of an instance get the path prefix ("S1/", "S1/S2/") on ids and names,
//  - every instance is moved to its own coordinate block (offset) so geometric connectivity never mixes sheets,
//  - globals and power flags keep their names (global nets), gnd parts stay ground,
//  - a child port "VIN" and the parent's sheet pin "VIN" become the same label "S1:VIN".
import type { BscDoc, BscPart, BscSheet, Pt } from '../engine/types';
import { pkey, sheetPinAt, isBusName, gndDomain } from '../engine/types';
import type { BscLabel } from '../engine/types';
import { auxPinPoints, useDocSymbols } from './symbols/index';
import { RATING_KEYS } from './rating';

/** Labels that tie the extra package pins of custom symbols (several GND pins, exposed pad) to their device pin, for
 *  engines that only read pins, wires and labels. Names are unique per part and device pin ("~aux:U3:2"); rank -1
 *  (as bs-engine gives sheet pins) joins the points but never names the net, so a net keeps the user's label. */
export function auxLabels(d: BscDoc, prefix = '', off: Pt = [0, 0]): BscLabel[] {
  const out: BscLabel[] = [];
  useDocSymbols(d);
  for (const p of d.parts) {
    if (typeof (p as any).symbol !== 'string') continue;
    for (const [q, k] of auxPinPoints(p as any)) {
      const name = `~aux:${prefix}${p.id}:${k}`, m = p.pins[k];
      if (!m) continue;
      out.push({ name, at: [m[0] + off[0], m[1] + off[1]], rank: -1 }, { name, at: [q[0] + off[0], q[1] + off[1]], rank: -1 });
    }
  }
  return out;
}
/** The parts as the engines should see them: the package and rating notes (editor/rating.ts) are not the circuit and
 *  stay out of what the engines and the SPICE export read. The same array when no part carries one. */
export function withoutNotes(parts: BscPart[]): BscPart[] {
  if (!parts.some(p => RATING_KEYS.some(k => k in p))) return parts;
  return parts.map(p => RATING_KEYS.some(k => k in p) ? Object.fromEntries(Object.entries(p).filter(([k]) => !RATING_KEYS.includes(k))) as unknown as BscPart : p);
}
/** The document as the live engine should see it: aux pins of custom symbols joined by labels, rating notes left out. */
// (first: on a tie of rank the engine names a net after its last label, so the user's labels win)
export function withAuxLabels(d: BscDoc): BscDoc {
  const l = auxLabels(d), parts = withoutNotes(d.parts);
  return l.length || parts !== d.parts ? { ...d, parts, labels: l.length ? [...l, ...d.labels] : d.labels } : d;
}

export interface SheetRef { id: string; name: string }

/** Child document of a sheet (embedded doc, or one loaded from its file into `doc`). */
export function sheetDoc(sh: BscSheet): BscDoc | null { return sh.doc && typeof sh.doc === 'object' ? (sh.doc as BscDoc) : null; }

/** The document shown at a sheet path (root for []). Null when a sheet on the path has no loaded document. */
export function resolvePath(root: BscDoc, path: SheetRef[]): BscDoc | null {
  let d: BscDoc | null = root;
  for (const r of path) {
    const sh: BscSheet | undefined = (d?.sheets || []).find(s => s.id === r.id);
    d = sh ? sheetDoc(sh) : null;
    if (!d) return null;
  }
  return d;
}

/** New root with the document at `path` replaced by `child` (all parents copied, the rest shared). */
export function replaceAtPath(root: BscDoc, path: SheetRef[], child: BscDoc): BscDoc {
  if (!path.length) return child;
  const [head, ...rest] = path;
  const sheets = (root.sheets || []).map(sh => {
    if (sh.id !== head.id) return sh;
    const cur = sheetDoc(sh);
    return { ...sh, doc: rest.length && cur ? replaceAtPath(cur, rest, child) : child };
  });
  return { ...root, sheets };
}

export function hasSheets(d: BscDoc): boolean { return !!(d.sheets && d.sheets.length); }

export interface FlatResult {
  doc: BscDoc;
  /** instance prefix ("" for root, "S1/" ...) -> coordinate offset in the flat doc */
  offsets: Map<string, Pt>;
  /** sheets without a loaded document (their contents are missing from the flat doc) */
  missing: string[];
  /** sheets left out because their id holds a slash, colon or backslash (as bs-engine's hier.rs refuses them): the id is
   *  a path element of every name inside, so "A/B" at the root and B inside A would share parts and nets */
  refused: string[];
  /** sheets left out because they sit deeper than {@link MAX_SHEET_DEPTH} levels, where bs-engine's hier.rs refuses them */
  deep: string[];
}

/** Levels of sheets inside sheets that are flattened, as in bs-engine's hier.rs: a sheet below that is left out. */
export const MAX_SHEET_DEPTH = 16;

const BLOCK = 4000; // grid units between instance coordinate blocks

/** A name as it goes into a flat join name: trimmed (bs-engine trims every name) and with `\\`, `/` and `:` escaped. The flat
 *  names are paths ("S1/X" = X in sheet S1, "S1:X" = pin X of S1, "/X" = X at the root, plain = global): a user name
 *  holding those characters ("S1/X" in sheet M and X in M's sheet S1; a global called "S1/X") must never read as one.
 *  Names without them are unchanged. */
/** The names bs-engine reads as the main ground wherever they stand (hier.rs: labels `0` and `GND`, any case). */
const isGroundName = (n: string) => /^(gnd|0)$/i.test(n.trim());
export function flatName(n: string): string { return n.trim().replace(/[\\/:]/g, c => '\\' + c); }

export function flatten(root: BscDoc): FlatResult {
  const out: BscDoc = { ...root, parts: [], wires: [], labels: [], probes: [], power: [], globals: [], graphics: [], sheets: [], ports: [] };
  const offsets = new Map<string, Pt>();
  const missing: string[] = [], refused: string[] = [], deep: string[] = [];
  let block = 0;
  const walk = (d: BscDoc, prefix: string, off: Pt, pinNames: string[] = [], depth = 0) => {
    offsets.set(prefix, off);
    const P = (q: Pt): Pt => [q[0] + off[0], q[1] + off[1]];
    for (const p of withoutNotes(d.parts)) out.parts.push({ ...p, id: prefix + p.id, pins: p.pins.map(P) } as BscPart);
    for (const w of d.wires) out.wires.push([w[0] + off[0], w[1] + off[1], w[2] + off[0], w[3] + off[1]]);
    out.labels.push(...auxLabels(d, prefix, off));
    // rule 2: inside one sheet, labels, globals, power flags and ports share one namespace (a label 0 / GND is the main
    // ground in every sheet, as in bs-engine's flattening).
    //  - a local label named like a global / power net of the same sheet joins that global net
    //  - a local label named like a port of the same (child) sheet joins the port ("S1:X")
    //  - other local labels stay local to the instance; root locals get "/" so they never meet child globals
    const globalNames = new Set<string>([...(d.globals || []).map(g => g.name.trim()), ...(d.power || []).map(p => p.net.trim())]);
    // ... or like a pin of the box this sheet sits in: a module needs no port on the wire, a label of the pin's name ties it
    const portNames = new Set<string>(prefix ? [...(d.ports || []).map(p => p.name.trim()), ...pinNames.map(n => n.trim())] : []);
    const inst = prefix.slice(0, -1);
    // the flat name of a name used on this sheet: global (as is), a pin of this sheet ("S1:X") or local to the instance ("S1/X", root "/X")
    const flat = (raw: string) => { const n = raw.trim(), f = flatName(n); return globalNames.has(n) || isGroundName(n) ? f : portNames.has(n) ? inst + ':' + f : (prefix || '/') + f; };
    for (const l of d.labels) {
      if (isBusName(l.name)) continue; // bus names never join nets
      out.labels.push({ ...l, name: flat(l.name), at: P(l.at) });
    }
    // an isolated ground (rule 3a) is a named point of its domain: it joins this sheet's labels and ports of that name,
    // so it gets the name they get here (bs-engine joins the domain's symbols and power flags itself)
    for (const p of d.parts) {
      const dm = p.type === 'gnd' && p.pins.length ? gndDomain(p.p) : '';
      if (dm && !globalNames.has(dm.trim())) out.labels.push({ name: flat(dm), at: P(p.pins[0]) });
    }
    for (const g of d.globals || []) out.globals!.push({ ...g, name: flatName(g.name), at: P(g.at) });
    for (const pw of d.power || []) out.power!.push({ ...pw, net: flatName(pw.net), at: P(pw.at) });
    // ports of this instance join the parent's sheet pin through a shared label
    // a port that also carries a global / power name of its sheet joins that global net as well
    if (prefix) for (const po of d.ports || []) {
      out.labels.push({ name: inst + ':' + flatName(po.name), at: P(po.at) });
      if (globalNames.has(po.name.trim()) || isGroundName(po.name)) out.labels.push({ name: flatName(po.name), at: P(po.at) });
    }
    for (const pr of d.probes) out.probes.push({ ...pr, label: prefix + pr.label, ...(pr.at ? { at: P(pr.at) } : {}), ...(pr.ref ? { ref: P(pr.ref) } : {}), ...(pr.part ? { part: prefix + pr.part } : {}) });
    for (const sh of d.sheets || []) {
      const cp = prefix + sh.id + '/';
      if (/[\\/:]/.test(sh.id)) { refused.push(cp.slice(0, -1)); continue; }
      for (const sp of sh.pins || []) out.labels.push({ name: cp.slice(0, -1) + ':' + flatName(sp.name), at: P(sheetPinAt(sh, sp)) });
      const child = sheetDoc(sh);
      if (!child) { missing.push(cp.slice(0, -1)); continue; }
      if (depth >= MAX_SHEET_DEPTH) { deep.push(cp.slice(0, -1)); continue; }
      block++;
      walk(child, cp, [block * BLOCK, 0], (sh.pins || []).map(sp => sp.name), depth + 1);
    }
  };
  walk(root, '', [0, 0]);
  return { doc: out, offsets, missing, refused, deep };
}

/** Map a flat frame point key for a point (x, y) of the sheet with prefix. */
export function flatKey(offsets: Map<string, Pt>, prefix: string, x: number, y: number): string | null {
  const o = offsets.get(prefix);
  return o ? pkey(x + o[0], y + o[1]) : null;
}

/** Prefix string of a sheet path ("" root, "S1/", "S1/S2/"). */
export function pathPrefix(path: SheetRef[]): string { return path.map(p => p.id + '/').join(''); }

/** Coordinate offset of every instance in flatten(root) (same walk, without building the flat document). */
export function flatOffsets(root: BscDoc): Map<string, Pt> {
  const offsets = new Map<string, Pt>();
  let block = 0;
  const walk = (d: BscDoc, prefix: string, off: Pt, depth = 0) => {
    offsets.set(prefix, off);
    for (const sh of d.sheets || []) {
      const child = sheetDoc(sh);
      if (!child || /[\\/:]/.test(sh.id) || depth >= MAX_SHEET_DEPTH) continue;
      block++;
      walk(child, prefix + sh.id + '/', [block * BLOCK, 0], depth + 1);
    }
  };
  walk(root, '', [0, 0]);
  return offsets;
}

/** Diagnostics as the sheet at `path` shows them. The engines run the flattened hierarchy, so their diagnostics name
 *  parts "S1/R1" and points in the instance's coordinate block (x + 4000 n): inside a sheet, a root diagnostic of R1
 *  tagged the sheet's own R1, and the sheet's own problems were drawn in another block, off the canvas. Engine
 *  diagnostics keep the parts of this sheet (prefix dropped) and its points (offset removed); one with parts or points
 *  only elsewhere is left out. Editor-side diagnostics (source 'editor': file, ops, model notices) are the open
 *  sheet's already. A circuit without sheets is returned as it is. */
export function viewDiags<D extends { parts: string[]; at: Pt[]; source?: string }>(diags: D[], root: BscDoc, path: SheetRef[], offsets: Map<string, Pt> = flatOffsets(root)): D[] {
  if (!hasSheets(root)) return diags;
  const prefix = pathPrefix(path), off = offsets.get(prefix) ?? [0, 0];
  const out: D[] = [];
  for (const d of diags) {
    if (d.source === 'editor') { out.push(d); continue; }
    const parts = d.parts.filter(id => id.startsWith(prefix) && !id.slice(prefix.length).includes('/')).map(id => id.slice(prefix.length));
    // the points of a diagnostic about parts lie in those parts' block; one about points only: the block they fall in
    if (d.parts.length && !parts.length) continue;
    const mine = (q: Pt) => (d.parts.length ? true : Math.abs(q[0] - off[0]) < BLOCK / 2);
    const at = d.at.filter(mine).map(q => [q[0] - off[0], q[1] - off[1]] as Pt);
    if (!d.parts.length && d.at.length && !at.length) continue;
    out.push(parts.length === d.parts.length && at.length === d.at.length && !prefix ? d : { ...d, parts, at });
  }
  return out;
}
