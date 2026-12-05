// Part Wizard state, persisted to localStorage so "progress is saved" (closing the dialog, Back / Next and a reload
// keep every field). Drafts written by older versions are filled in field by field (load()).
import { signal, effect } from '@preact/signals';
import type { Col } from './templates';
import type { SymbolDoc } from '@/editor/symbols/usersym';
import { emptyCurve, readAxis, cellText, type CurveDoc, type CurveRow } from './curves';

export interface FieldVal {
  min?: string; typ?: string; max?: string; page?: string;
  /** test conditions as typed ("10m" at I_F), keyed by the template's condition names */
  cond?: Record<string, string>;
  /** quantity keys the wizard has no input for (note, unverified, source.table, ...), kept from an imported part */
  extra?: Record<string, unknown>;
}
export interface PinRow { number: string; name: string; function: string }
export type Mounting = 'smd' | 'tht' | 'chassis' | 'module';
export interface WizIdentity {
  mpn: string; manufacturer: string; family: string; description: string; datasheetUrl: string; datasheetFile: string;
  /** device variant (relay contact form, sensor kind, controller mode, ...); '' = the type's default */
  variant: string;
  /** logic gate function, JFET polarity, reference topology, LED colour ('' = default) */
  function: string; polarity: string; topology: string; color: string;
}
export interface WizState {
  step: number;
  template: string | null;
  identity: WizIdentity;
  /** "Any device" (generic.device): the device type the part simulates as */
  device: string;
  values: Record<string, FieldVal>;
  /** model.live.p: parameters typed on the model step (override the values fitted from the datasheet fields) */
  live: Record<string, string>;
  pkg: { name: string; mounting: Mounting; pins: PinRow[] };
  spice: { file: string; dialect: 'spice3' | 'pspice' | 'ltspice' | 'hspice'; subckt: string; encrypted: boolean;
    /** package pin number per .subckt node, in node order (model.spice.pins) */
    pins: string[];
    /** .subckt node names read from the attached file (for the mapping table) */
    nodes: string[];
    /** every .subckt in the attached file: name and nodes */
    found: { name: string; nodes: string[] }[] };
  /** datasheet graphs by curve key: the grid rows as typed, the axis scales and the test conditions (docs/BSPART.md section 8) */
  curves: Record<string, CurveDoc>;
  /** custom symbol (symbol editor, a library symbol or a KiCad import), written as the .bspart `symbol` section */
  symbol?: SymbolDoc | null;
  /** the part being edited: its My parts item (Save replaces it, a new part number renames it) */
  editing: { id: string; file: string; mpn: string } | null;
  /** the imported .bspart: keys the wizard does not edit are written back unchanged */
  orig: any | null;
  focus: string | null;
}

export const STEPS = ['Part type', 'Identity', 'Electrical', 'Pins and package', 'Thermal', 'Curves', 'Model and verify', 'Save'] as const;
/** Step numbers the checks and the QA scripts point at. */
export const STEP = { type: 0, identity: 1, electrical: 2, pins: 3, thermal: 4, curves: 5, model: 6, save: 7 } as const;

const emptyIdentity = (): WizIdentity => ({ mpn: '', manufacturer: '', family: '', description: '', datasheetUrl: '', datasheetFile: '', variant: '', function: '', polarity: '', topology: '', color: '' });
export const emptySpice = (): WizState['spice'] => ({ file: '', dialect: 'spice3', subckt: '', encrypted: false, pins: [], nodes: [], found: [] });
export const empty = (): WizState => ({
  step: 0, template: null, identity: emptyIdentity(), device: '',
  values: {}, live: {}, pkg: { name: '', mounting: 'smd', pins: [] },
  spice: emptySpice(), curves: {}, symbol: null, editing: null, orig: null, focus: null,
});

/** A curve from a draft: the older drafts kept "x y; x y" text per curve, the current ones a CurveDoc. */
export function normalizeCurve(v: any): CurveDoc {
  const c = emptyCurve();
  const str = (x: any) => (typeof x === 'string' ? x : x === undefined || x === null ? '' : String(x));
  if (typeof v === 'string') {
    c.rows = v.split(/[;\n]+/).map(s => s.trim()).filter(Boolean).map(p => p.split(/[\s,]+/)).filter(p => p.length >= 2).map(p => ({ x: p[0], y: p[1] }));
    return c;
  }
  if (!v || typeof v !== 'object') return c;
  if (Array.isArray(v.rows)) c.rows = v.rows.filter((r: any) => r && typeof r === 'object').map((r: any): CurveRow => ({ x: str(r.x), y: str(r.y) }));
  c.xScale = v.xScale === 'lin' || v.xScale === 'log' ? v.xScale : '';
  c.yScale = v.yScale === 'lin' || v.yScale === 'log' ? v.yScale : '';
  c.page = str(v.page); c.unverified = !!v.unverified; c.digitized = !!v.digitized; c.note = str(v.note);
  if (v.cond && typeof v.cond === 'object') c.cond = Object.fromEntries(Object.entries(v.cond).map(([k, x]) => [k, str(x)]));
  if (v.extra && typeof v.extra === 'object') c.extra = v.extra;
  return c;
}

const MOUNTINGS: Mounting[] = ['smd', 'tht', 'chassis', 'module'];
/** A draft or an imported state with every section present and of the right shape (a missing or wrong field would crash a step). */
export function normalize(j: any): WizState {
  const e = empty();
  if (!j || typeof j !== 'object') return e;
  const obj = (x: any) => (x && typeof x === 'object' && !Array.isArray(x) ? x : {});
  const str = (x: any) => (typeof x === 'string' ? x : x === undefined || x === null ? '' : String(x));
  const id = obj(j.identity), pkg = obj(j.pkg), sp = obj(j.spice);
  const identity = { ...e.identity };
  for (const k of Object.keys(identity) as (keyof WizIdentity)[]) identity[k] = str(id[k]);
  // "other" mounting (older drafts) is not a value the part standard knows; a module / chassis part is the closest
  const mounting = MOUNTINGS.includes(pkg.mounting) ? pkg.mounting : pkg.mounting === 'other' ? 'module' : 'smd';
  const pins: PinRow[] = Array.isArray(pkg.pins) ? pkg.pins.filter((p: any) => p && typeof p === 'object').map((p: any) => ({ number: str(p.number), name: str(p.name), function: str(p.function) })) : [];
  const values: Record<string, FieldVal> = {};
  for (const [k, v] of Object.entries(obj(j.values))) if (v && typeof v === 'object') values[k] = v as FieldVal;
  return {
    ...e,
    step: Number.isInteger(j.step) && j.step >= 0 && j.step < STEPS.length ? j.step : 0,
    template: typeof j.template === 'string' ? j.template : null,
    identity, device: str(j.device), values,
    live: Object.fromEntries(Object.entries(obj(j.live)).map(([k, v]) => [k, str(v)])),
    pkg: { name: str(pkg.name), mounting, pins },
    spice: { ...e.spice, file: str(sp.file), subckt: str(sp.subckt), encrypted: !!sp.encrypted, dialect: ['spice3', 'pspice', 'ltspice', 'hspice'].includes(sp.dialect) ? sp.dialect : 'spice3',
      pins: Array.isArray(sp.pins) ? sp.pins.map(str) : [], nodes: Array.isArray(sp.nodes) ? sp.nodes.map(str) : [], found: Array.isArray(sp.found) ? sp.found.filter((f: any) => f && typeof f.name === 'string' && Array.isArray(f.nodes)) : [] },
    curves: Object.fromEntries(Object.entries(obj(j.curves)).map(([k, v]) => [k, normalizeCurve(v)])),
    symbol: j.symbol && typeof j.symbol === 'object' && Array.isArray(j.symbol.pins) ? j.symbol : null,
    editing: j.editing && typeof j.editing.id === 'string' ? { id: j.editing.id, file: str(j.editing.file), mpn: str(j.editing.mpn) } : null,
    orig: j.orig && typeof j.orig === 'object' ? j.orig : null,
    focus: null,
  };
}

// The draft is kept twice: per tab (sessionStorage, kept over a reload of that tab) and as the last draft of any tab
// (localStorage, for a new tab or the next start). With one shared key, two tabs drafting parts at once wrote over each
// other, and a reload of one brought back the other tab's draft.
const KEY = 'bs.partWizard.v1';
function load(): WizState {
  for (const read of [() => sessionStorage.getItem(KEY), () => localStorage.getItem(KEY)]) {
    try {
      const s = read();
      if (s) return normalize(JSON.parse(s));
    } catch { /* storage unavailable or not JSON */ }
  }
  return empty();
}
export const wiz = signal<WizState>(load());
let loaded = true; // the draft as loaded is not written back: a tab that only reloaded is not the last to draft
effect(() => {
  const v = JSON.stringify(wiz.value);
  if (loaded) { loaded = false; return; }
  try { sessionStorage.setItem(KEY, v); } catch { /* ignore */ }
  try { localStorage.setItem(KEY, v); } catch { /* ignore */ }
});

export function patch(p: Partial<WizState>) { wiz.value = { ...wiz.value, ...p }; }
export function setValue(key: string, col: Col | 'page', v: string) {
  const cur = wiz.value.values[key] ?? {};
  wiz.value = { ...wiz.value, values: { ...wiz.value.values, [key]: { ...cur, [col]: v } } };
}
export function setCond(key: string, c: string, v: string) {
  const cur = wiz.value.values[key] ?? {};
  wiz.value = { ...wiz.value, values: { ...wiz.value.values, [key]: { ...cur, cond: { ...(cur.cond ?? {}), [c]: v } } } };
}
export function setCurve(key: string, f: (c: CurveDoc) => CurveDoc) {
  const cur = wiz.value.curves[key] ?? emptyCurve();
  wiz.value = { ...wiz.value, curves: { ...wiz.value.curves, [key]: f(cur) } };
}
export function resetWizard() { wiz.value = empty(); }
export { readAxis, cellText };
