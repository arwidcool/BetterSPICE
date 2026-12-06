import { uiText } from '@/locales/language';
// From an entry of "My models" to a part on the sheet, and what the web app can honestly say about it.
//  - a plain .MODEL card of a type the built-in engine has (D, NPN, PNP, NMOS / PMOS level 1-3, VDMOS, NJF, PJF) becomes a
//    part of that type with the card's numbers as its parameters, under their ngspice names (docs/DEVICES.md, "Full SPICE
//    device models"). It runs in the live view and in Simulate exactly as a catalog model card does (panels/model/ModelDialog
//    modelParams): the keys the card does not set are cleared so the engine uses its own defaults, as ngspice does.
//  - a card of any other type or level (BSIM, VBIC, switches, ...) is listed with the reason and cannot be placed: the web
//    app has no ngspice yet, and a generic stand-in would pretend.
//  - a .SUBCKT is placed as a box with its own nodes and the part says it cannot run in the web app yet (a notice in
//    Diagnostics, worded like the vendor-model notice).
//  - an encrypted model is placed the same way and carries the "encrypted PSpice model, desktop app only" message.
// The part remembers where it came from in one string, p.userModel = "<card|sub|enc>|<file name>|<name>". The model's text is
// never written into the circuit: see docs/WEB_MODELS.md.
import type { BscPart as Part, Diag } from '@/engine/types';
import { editor } from '@/shell/adapters';
import { showToast } from '@/state/ui';
import { CATALOG } from '@/editor/symbols/index';
import { mosFitDefaults } from '@/editor/symbols/catalog';
import { typeKeys } from '@/panels/inspector/params';
import { icPinout } from '@/panels/library/pinroles';
import { numericParams } from './modelParse';
import { MSG_ENCRYPTED, FIX_ENCRYPTED } from './vendorModels';
import { findEntry, modelText, type ModelEntry } from './userModels';

export const MSG_USER_SUBCKT = "This part's model is a subcircuit from your own file. In the browser app every part runs on its generic model, and this part has none, so it does not run until a later version. The full vendor model needs the desktop app.";
export const FIX_USER_SUBCKT = 'Until then the part is a plain box with open pins. Open this circuit in the desktop app, the full experience, to run the subcircuit.';
export const MSG_USER_MISSING = 'The model file this part came from is not in this browser. Add it under My models to see its nodes.';

export type CardPlan =
  | { ok: true; type: string; variant?: string; params: Record<string, unknown>; ignored: string[]; unresolved: string[]; level?: number }
  | { ok: false; reason: string };

const MOS_LEVELS = new Set([1, 2, 3]);

/** What the engine can do with a .MODEL card, and the part it becomes. */
export function cardPlan(e: ModelEntry): CardPlan {
  if (e.kind !== 'model' || !e.params) return { ok: false, reason: 'Not a model card.' };
  const t = e.type;
  const { values, unresolved, flags } = numericParams(e.params, e.file.globals);
  const level = values.level;
  const lv = typeof level === 'number' ? Math.round(level) : undefined;
  let type: string | undefined, variant: string | undefined, vdmos = false;
  if (t === 'D') {
    if (lv !== undefined && lv !== 1) return { ok: false, reason: `Diode level ${lv}: the engine runs level 1 diode cards only. The full model needs the desktop app.` };
    type = 'diode';
  } else if (t === 'NPN' || t === 'PNP') {
    if (lv !== undefined && lv !== 1) return { ok: false, reason: `Bipolar level ${lv} (VBIC, Mextram, HICUM and others): the engine runs the Gummel-Poon card (level 1) only. The full model needs the desktop app.` };
    type = t.toLowerCase();
  } else if (t === 'NMOS' || t === 'PMOS') {
    if (lv !== undefined && !MOS_LEVELS.has(lv)) return { ok: false, reason: `MOSFET level ${lv} (BSIM and others): the engine runs levels 1, 2 and 3 only. The full model needs the desktop app.` };
    type = t.toLowerCase();
  } else if (t === 'VDMOS') {
    type = flags.includes('pchan') ? 'pmos' : 'nmos'; variant = 'power'; vdmos = true;
  } else if (t === 'NJF' || t === 'PJF') {
    if (lv !== undefined && lv !== 1) return { ok: false, reason: `JFET level ${lv}: the engine runs the level 1 card only. The full model needs the desktop app.` };
    type = t.toLowerCase();
  } else {
    return { ok: false, reason: `${t} cards are not in the built-in engine. The full model needs the desktop app.` };
  }
  const known = typeKeys(type);
  const params: Record<string, unknown> = {};
  const ignored: string[] = [];
  for (const [k, v] of Object.entries(values)) {
    if (k === 'level' && type !== 'nmos' && type !== 'pmos') continue;
    if (known.has(k)) params[k] = v; else ignored.push(k);
  }
  for (const k of unresolved) if (!known.has(k)) ignored.push(k);
  for (const f of flags) if (f !== 'pchan' && f !== 'nchan') ignored.push(f);
  if (vdmos) params.vdmos = 1;
  // a card is the whole device model: the part's own values it does not set are cleared, so the engine uses its defaults there
  const info = CATALOG[type];
  const own = [...known, ...Object.keys(info?.params ?? {}), ...Object.values(info?.variantParams ?? {}).flatMap(o => Object.keys(o))];
  const keep = new Set(['color', 'temp', 'dtemp', 'mult', 'area']);
  for (const k of own) if (!(k in params) && !keep.has(k)) params[k] = null;
  for (const [k, v] of Object.entries(mosFitDefaults(type, variant, params))) if (!(k in params)) params[k] = v;
  return { ok: true, type, variant, params, ignored, unresolved: unresolved.filter(k => known.has(k)), level: lv };
}

/** One line for the library row: what the entry is and whether it runs. */
export function entryStatus(e: ModelEntry): { text: string; kind: 'ok' | 'stored' | 'enc' | 'no' } {
  if (e.kind === 'subckt') {
    if (e.encrypted) return { text: 'encrypted PSpice model, desktop app only', kind: 'enc' };
    return { text: `subcircuit, ${e.nodes?.length ?? 0} nodes. Stored and placeable, but in the browser it does not run yet. The desktop app runs it`, kind: 'stored' };
  }
  const p = cardPlan(e);
  if (!p.ok) return { text: p.reason, kind: 'no' };
  return { text: `runs in the live view and Simulate${p.level ? ` (level ${p.level})` : ''}`, kind: 'ok' };
}

const tag = (kind: 'card' | 'sub' | 'enc', e: ModelEntry) => `${kind}|${e.file.name}|${e.name}`;
const nodesOf = (e: ModelEntry) => (e.nodes ?? []).map(n => n.replace(/[\s:]+/g, '_'));

/** Start placing an entry (the next canvas click drops it). Returns false, with the reason shown, when it cannot be placed. */
export function placeEntry(e: ModelEntry): boolean {
  if (e.kind === 'subckt') {
    const nodes = nodesOf(e);
    if (!nodes.length) { showToast(`${e.name} has no nodes in its .SUBCKT line, so it has nothing to draw.`, 6000, { kind: 'warn' }); return false; }
    const enc = e.encrypted;
    editor.place('subckt', undefined, e.name, { title: e.name, pinout: icPinout(nodes), userModel: tag(enc ? 'enc' : 'sub', e) });
    showToast(enc ? MSG_ENCRYPTED : `${e.name} placed with its own ${nodes.length} nodes. In the browser it does not run until a later version, the desktop app runs it.`, enc ? 9000 : 6000, { kind: 'warn' });
    return true;
  }
  const p = cardPlan(e);
  if (!p.ok) { showToast(`${e.name} (${e.type}) cannot be placed: ${p.reason}`, 9000, { kind: 'warn' }); return false; }
  editor.place(p.type, p.variant, e.name, { ...p.params, userModel: tag('card', e) });
  const bits: string[] = [];
  if (p.ignored.length) bits.push(`The engine does not read ${p.ignored.length === 1 ? 'this parameter' : 'these parameters'} and left ${p.ignored.length === 1 ? 'it' : 'them'} out: ${p.ignored.slice(0, 8).join(', ')}${p.ignored.length > 8 ? ', ...' : ''}.`);
  if (p.unresolved.length) bits.push(`Could not work out ${p.unresolved.slice(0, 6).join(', ')}: ${p.unresolved.length === 1 ? 'it is' : 'they are'} left at the engine default.`);
  showToast(`${e.name} placed as a ${CATALOG[p.type]?.name ?? p.type}${bits.length ? '. ' + bits.join(' ') : ''}`, bits.length ? 9000 : 3000, bits.length ? { kind: 'warn' } : undefined);
  return true;
}

/** Part Wizard with the entry's file attached (its nodes mapped to package pins there). */
export async function openInWizard(e: ModelEntry): Promise<void> {
  const text = await modelText(e.file);
  if (text === null) { showToast(uiText("{1} cannot be read now{2}.", e.file.name, e.file.kind === 'folder' ? ': allow the folder again under My models' : ''), 6000, { kind: 'warn' }); return; }
  const [{ newPartInWizard }, { patch, wiz }, { attachSpiceText }] = await Promise.all([import('@/panels/wizard/open'), import('@/panels/wizard/state'), import('@/panels/wizard/PartWizard')]);
  newPartInWizard();
  patch({ identity: { ...wiz.value.identity, mpn: e.name } });
  attachSpiceText(e.file.name, text);
}

/* ------------------------------------------------------------ notices for placed parts */
export interface Ref { kind: 'card' | 'sub' | 'enc'; file: string; name: string }
export function refOf(p: Part): Ref | null {
  const s = (p.p as Record<string, unknown> | undefined)?.userModel;
  if (typeof s !== 'string') return null;
  const a = s.indexOf('|'), b = s.indexOf('|', a + 1);
  const kind = s.slice(0, a);
  if (a < 0 || b < 0 || (kind !== 'card' && kind !== 'sub' && kind !== 'enc')) return null;
  return { kind, file: s.slice(a + 1, b), name: s.slice(b + 1) };
}
/** How many parts of the circuit came from the user's own model files (the share dialog says what travels). */
export const userModelParts = (parts: Part[]): Part[] => parts.filter(p => refOf(p) !== null);

/** Notices of the parts that came from the user's own files: encrypted, and subcircuits the web app cannot run. */
export function userModelNotices(parts: Part[]): Diag[] {
  const out: Diag[] = [];
  for (const p of parts) {
    const r = refOf(p);
    if (!r || r.kind === 'card') continue;
    const have = findEntry(r.file, r.name);
    const enc = r.kind === 'enc' || !!have?.encrypted;
    out.push({
      severity: 'warning', code: enc ? 'W_WEB_ENCRYPTED' : 'W_WEB_USERSUB',
      message: `${enc ? MSG_ENCRYPTED : MSG_USER_SUBCKT} (${p.id}: ${r.name})${!have && !enc ? ` ${MSG_USER_MISSING}` : ''}`,
      fix: enc ? FIX_ENCRYPTED : FIX_USER_SUBCKT,
      parts: [p.id], at: p.pins.slice(0, 1) as [number, number][], time: null, source: 'editor',
    });
  }
  return out;
}
