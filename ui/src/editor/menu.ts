import { uiText } from '@/locales/language';
// Part context menu (right-click) and the model dialog hand-off to the shell.
// The model dialog belongs to the shell (AG3): `openModelDialog(partId, tab)` exported from @/shell. Until it exists
// the request is published on `uiRequest` so the shell can still react.
import { quantityOps, offerFor, quantityOf, scopeOps, scopeChoice, companion, selectionAfter, type Quantity } from '../engine/probepair';
import * as C from '../state/circuit';
import * as S from '../state/sim';
import { uiRequest } from './signals';
import { hotkeyOf } from '../shell/commands';

/** a context-menu key hint in the menu's own form ("Ctrl C"), following the user's bindings */
const keyHint = (id: string) => hotkeyOf(id).replace(/\+/g, ' ');
import { CATALOG } from './symbols/index';
import { inlineAsk, inlineEdit, validName, parseValue } from './inline';
import { openNoteEditor } from './textedit';
import { engv, engineValue, parseEng, TS } from '../engine/format';
import { pkey, gndDomain, type BscPart, type BscProbe, type Pt } from '../engine/types';
import { probePin } from '../engine/probe';
import { PHYSICAL, qtyProbeLabel, readoutLabel, readoutUnit } from '../panels/inspector/ext-readouts';
import { probeName, customName } from '../engine/probeName';
import { renameProbe } from '../state/probeNames';
import { elementIds, labelId, wireId, freeDomain, renameDomainOps, isBlankSubckt } from './docops';
import { showToast } from '../state/ui';
import { clickFuse, replaceFuse, resetAction, isOpenLive } from './fuseState';
import { bypassOf, canBypass, canShort } from './bypass';
import { bypassTargets, setBypass } from './bypassCmd';
import { fuseValueKey } from './geometry';
import { netGroundDomain, netShortName } from './netname';
import { pathPrefix } from './flatten';
import { quickKindOf } from '../panels/model/quick';
import { openModuleDialog, showModulePins, watchModule, moduleTarget } from '../panels/modules/state';

const SHELL = import.meta.glob(['../shell/index.ts', '../shell/index.tsx']);

export type ModelTab = 'library' | 'quick' | 'advanced';

/** Ask the shell to open the model picker for a part. */
export async function openModelDialog(partId: string, tab: ModelTab = 'library'): Promise<void> {
  for (const load of Object.values(SHELL)) {
    try {
      const m: any = await load();
      if (typeof m.openModelDialog === 'function') { m.openModelDialog(partId, tab); return; }
    } catch (e) {
      console.error('Loading @/shell for openModelDialog failed', e);
    }
  }
  uiRequest.value = { kind: 'model', id: partId, tab, t: Date.now() };
}

/** The voltage probe of the net at grid point `at`, named like the hover card ("V OUT", "V R1 pin 2"). On the
 *  isolated side of a circuit it reads against that side's own ground ("V OUT (ISO2)"): against GND it showed only
 *  the barrier's float. `singleEnded` (Shift+click) keeps the reading against GND. */
export function netProbe(at: Pt, singleEnded = false): BscProbe {
  const d = C.doc.peek(), t = C.topology.peek(), n = t.netOf.get(pkey(at[0], at[1]));
  const name = netShortName(t, n, pathPrefix(C.sheetPath.peek()));
  const dom = n !== undefined ? netGroundDomain(d, t, n) : null;
  // on an isolated side, a Shift+click probe says what it reads against: "V OUT (vs GND)" next to "V OUT (ISO2)"
  return dom && !singleEnded ? { label: `V ${name} (${dom.name})`, kind: 'vd', at: [at[0], at[1]], ref: dom.at }
    : { label: `V ${name}${dom ? ' (vs GND)' : ''}`, kind: 'v', at: [at[0], at[1]] };
}

/** The probe a part gets from "Add probe": current for two-pin parts, else the voltage of the net at its first pin. */
function partProbe(id: string): BscProbe | null {
  const part = C.doc.peek().parts.find(p => p.id === id);
  if (!part || !part.pins.length) return null;
  if (part.pins.length === 2 && part.type !== 'gnd') return { label: `I ${part.id}`, kind: 'i', part: part.id };
  return netProbe(part.pins[0]);
}
/** The current probe of pin `k` of a part with three or more pins ("I Q1 B", "I U1 pin 3"): the current into that pin
 *  (the probe's "pin", docs/ARCHITECTURE.md). Null for a part with fewer pins (its one current is "Add probe"). */
export function pinCurrentProbe(id: string, k: number): BscProbe | null {
  const part = C.doc.peek().parts.find(p => p.id === id);
  if (!part || part.type === 'gnd' || part.pins.length < 3 || !(k >= 0 && k < part.pins.length)) return null;
  const nm = CATALOG[part.type]?.pinNames(part.variant, part.p)?.[k];
  const name = nm && nm !== String(k + 1) && !/^\d+$/.test(nm) ? nm.toUpperCase() : `pin ${k + 1}`;
  return { label: `I ${part.id} ${name}`, kind: 'i', part: part.id, pin: k };
}
/** Add a scope probe for a part (see partProbe). */
export function probePart(id: string) { const p = partProbe(id); if (p) probeOnce(p); }

/** The physical quantities part `id` reports, in its order: the keys of its live readouts (Frame.extra), else the ones its
 *  type documents (ext-readouts.ts PHYSICAL) before the live view has run. */
export function partQuantities(id: string): string[] {
  const part = C.doc.peek().parts.find(p => p.id === id);
  if (!part) return [];
  const live = S.readoutFrame.peek()?.extra?.[id];
  const keys = live ? Object.keys(live).filter(k => typeof live[k] === 'number') : [];
  return keys.length ? keys : PHYSICAL[part.type] ?? [];
}
/** A probe of physical quantity `key` of part `id` ("rpm M1"): on the part, its live value shown beside it, plotted on
 *  the scope like any probe (docs/ARCHITECTURE.md, "kind": "q"). */
export function qtyProbe(id: string, key: string): BscProbe {
  return { label: qtyProbeLabel(id, key), kind: 'q', part: id, q: key, value: true };
}
/** "Speed (rpm)", "Angle (°)", "State": the menu text of a quantity. */
function qtyText(type: string, key: string): string {
  const r = readoutLabel(type, key), u = readoutUnit(type, key);
  return r ? (u ? `${r.label} (${u})` : r.label) : key;
}
/** The menu of part `id`'s physical quantities: each one probes it (or removes the probe it has). */
export function showQuantityMenu(host: HTMLElement, x: number, y: number, id: string) {
  const part = C.doc.peek().parts.find(p => p.id === id);
  if (!part) return;
  const items: Item[] = partQuantities(id).map((k): Item => {
    const want = qtyProbe(id, k), have = existingProbe(want);
    return have ? [`Remove probe ${have.label}`, '', () => C.applyOps({ op: 'del', ids: ['p:' + have.label] })] : [`Probe ${qtyText(part.type, k)}`, '', () => probeOnce(want)];
  });
  if (items.length) showMenu(host, x, y, `${id}: physical quantities`, items);
}

/** The probe already showing what `p` would: the same part's current, or a voltage on the same net. */
export function existingProbe(p: BscProbe): BscProbe | undefined {
  const d = C.doc.peek(), t = C.topology.peek();
  if (p.kind === 'i') return d.probes.find(q => q.kind === 'i' && q.part === p.part && probePin(q) === probePin(p));
  if (p.kind === 'q') return d.probes.find(q => q.kind === 'q' && q.part === p.part && q.q === p.q);
  if ((p.kind !== 'v' && p.kind !== 'vd') || !p.at) return undefined;
  const net = (q?: Pt) => (q ? t.netOf.get(pkey(q[0], q[1])) : undefined);
  const n = net(p.at), r = p.kind === 'vd' ? net(p.ref) : undefined;
  return n === undefined ? undefined : d.probes.find(q => q.kind === p.kind && net(q.at) === n && (p.kind !== 'vd' || net(q.ref) === r));
}
/** Add a scope probe unless one already shows that net or current: then say which, select it and flash its point. */
export function probeOnce(p: BscProbe): boolean {
  const have = existingProbe(p);
  if (!have) { S.addProbe(p); return true; }
  showToast(uiText("{1} already shows this {2}", have.label, p.kind === 'i' ? 'current' : p.kind === 'q' ? 'quantity' : 'net'), 3000);
  C.select(['p:' + have.label]);
  const at = have.at || C.doc.peek().parts.find(q => q.id === have.part)?.pins[0];
  if (at) { C.highlight([], [at]); const h = C.highlights.peek(); setTimeout(() => { if (C.highlights.peek() === h) C.highlight([]); }, 1600); }
  return false;
}

let open: HTMLDivElement | null = null;
/** Removes the window listeners of the open menu (outside click, keys). */
let release: (() => void) | null = null;
export function closeMenu() { release?.(); release = null; if (open) { open.remove(); open = null; } }

type Item = [string, string, () => void];

/** Main value of a type, edited from its label (double-click) or "Edit value…". */
export const MAIN_PARAM: Record<string, string> = { res: 'r', cap: 'c', ind: 'l', vdc: 'v', battery: 'v', vsin: 'amp', idc: 'i', isin: 'amp', reg: 'vset', vref: 'v', pot: 'r', fuse: 'itrip', vcvs: 'gain', vccs: 'gm', ccvs: 'rt', cccs: 'gain', pwmgen: 'freq', ctrl: 'fs', opamp: 'gbw' };
const PARAM_NAME: Record<string, string> = { r: 'resistance', c: 'capacitance', l: 'inductance', v: 'voltage', amp: 'amplitude', i: 'current', vset: 'output voltage', itrip: 'trip current', irated: 'rated current', t_open: 'opening temperature', gain: 'gain', gm: 'transconductance', rt: 'transresistance', freq: 'frequency', fs: 'sample rate', gbw: 'gain-bandwidth' };

/** Edit a part's main value in place at host px (x, y) ("4k7", "10u", ...). False when the type has none. */
export function editPartValue(host: HTMLElement, x: number, y: number, partId: string): boolean {
  const part = C.doc.peek().parts.find(p => p.id === partId);
  // a fuse edits the value its label shows (its rating, or the opening temperature of a thermal fuse)
  const key = part ? (part.type === 'fuse' ? fuseValueKey(part) : MAIN_PARAM[part.type]) : undefined;
  if (!part || !key) return false;
  const cur0 = part.p?.[key] ?? CATALOG[part.type]?.params[key];
  // a value stored as text ("1M" from a file or an agent) is edited as the number the engine reads from it (1 milli), the
  // value the label shows: the text as it is would read here as another value (M is mega when typed)
  const cur = typeof cur0 === 'string' && isFinite(engineValue(cur0, part.type, key)) ? engineValue(cur0, part.type, key) : cur0;
  // the short form ("4.7k") only when it is the exact value: Enter on 4.753k must not round it to 4.75k
  const short = typeof cur === 'number' ? engv(cur, '').replace(TS, '') : '';
  const shown = typeof cur === 'number' ? (parseEng(short) === cur ? short : String(Number(cur.toPrecision(12)))) : String(cur ?? '');
  inlineEdit(host, x, y, {
    label: `${part.id} ${PARAM_NAME[key] ?? key}`, value: shown, kind: 'value',
    hint: 'For example 4.7k, 10u or 2.2e-3 · Enter to apply',
    validate: txt => (txt && isFinite(parseValue(txt)) ? null : `"${txt}" is not a number. Type a value such as 4.7k, 10u or 2.2e-3.`),
    onCommit: txt => { if (txt !== shown && parseValue(txt) !== cur) S.setParam(part.id, key, parseValue(txt)); },
  });
  return true;
}

/** Toggle a switch, or step a selector switch to its next position (click on the part, "Toggle" in its menu). On a DIP
 *  switch `at` (the grid point clicked) picks the switch under the pointer: its row runs from pin com k to pin a k;
 *  `state` is a bit mask (bit k-1 = switch k on). */
export function toggleSwitch(id: string, at?: Pt): boolean {
  const part = C.doc.peek().parts.find(p => p.id === id);
  // a blown fuse / tripped breaker: the click replaces / resets it (editor/fuseState.ts)
  if (part && part.type === 'fuse') return clickFuse(part);
  if (part && part.type === 'sw' && /^dip\d+$/.test(part.variant || '') && at && part.pins.length >= 2) {
    let k = 0, best = Infinity;
    for (let j = 0; 2 * j + 1 < part.pins.length; j++) {
      const [a, b] = [part.pins[2 * j], part.pins[2 * j + 1]];
      const d = Math.hypot(at[0] - (a[0] + b[0]) / 2, at[1] - (a[1] + b[1]) / 2);
      if (d < best) { best = d; k = j; }
    }
    const st = (Math.round(Number(part.p?.state ?? 0)) || 0) ^ (1 << k);
    C.applyOps({ op: 'set', id: part.id, key: 'state', value: st }, 'user', { summary: `${part.id}: switch ${k + 1} ${st & (1 << k) ? 'on' : 'off'}` });
    return true;
  }
  if (part && part.type === 'switch') {
    const closed = part.p?.closed === 0 || part.p?.closed === false ? 1 : 0;
    C.applyOps({ op: 'set', id: part.id, key: 'closed', value: closed }, 'user', { summary: `${part.id} ${closed ? 'closed' : 'opened'}` });
    return true;
  }
  if (part && part.type === 'sw' && !/^(push_|dip)/.test(part.variant || '')) {
    const n = part.variant === 'rotary' ? Math.max(2, Math.round(Number(part.p?.positions ?? (part.pins.length - 1)))) : 2;
    const st = (Math.round(Number(part.p?.state ?? 0)) + 1) % n;
    C.applyOps({ op: 'set', id: part.id, key: 'state', value: st }, 'user', { summary: `${part.id} → position ${st}` });
    return true;
  }
  const c = part && clickAction(part);
  if (part && c) {
    const v = c.next(Number(part.p?.[c.key] ?? 0) || 0);
    C.applyOps({ op: 'set', id: part.id, key: c.key, value: v }, 'user', { summary: `${part.id}: ${c.what(v)}` });
    return true;
  }
  return false;
}

/** The other parts a click works like a hand on (DEVICES_EXT "clickable"): the latching relay's test lever, a solder
 *  jumper, a touch pad, a PIR's motion, an opto-interrupter's slot, an encoder's knob (one detent per click). */
function clickAction(part: BscPart): { key: string; next: (v: number) => number; what: (v: number) => string } | null {
  const flip = (v: number) => (v >= 0.5 ? 0 : 1);
  switch (part.type) {
    case 'relay_latch': return { key: 'state', next: flip, what: v => (v ? 'set' : 'reset') };
    case 'jumper': return { key: 'state', next: flip, what: v => (part.variant === '3way' ? `c joined to ${v ? 'b' : 'a'}` : v ? 'closed' : 'opened') };
    case 'touch': return { key: 'touch', next: flip, what: v => (v ? 'touched' : 'released') };
    case 'pir': return { key: 'motion', next: flip, what: v => (v ? 'motion' : 'no motion') };
    case 'opto': return part.variant === 'slot' ? { key: 'blocked', next: flip, what: v => (v ? 'slot blocked' : 'slot clear') } : null;
    case 'encoder': return { key: 'pos', next: v => Math.round(v) + 1, what: v => `detent ${v}` };
    default: return null;
  }
}

/** "Edit points…": the first cell of the inspector's PWL table takes the focus. The edit request alone focused the
 *  inspector's first field, the Source type list (a typed letter turned the source into DC or sine). Waits for the
 *  table (the inspector may still be opening), then a few frames more: the shell and the inspector focus their own
 *  first field a frame or two after the request. */
function focusPwlTable() {
  const until = performance.now() + 1500;
  let after = -1;
  const tick = () => {
    const cell = document.querySelector<HTMLElement>('.insp-field.pwl input[data-cell="0-0"], .insp-field.pwl input');
    if (cell && after < 0) after = 3;
    if (cell && after-- === 0) { cell.focus(); cell.scrollIntoView({ block: 'nearest' }); if (cell instanceof HTMLInputElement) cell.select(); return; }
    if (performance.now() < until) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

/** Types that take no device model: no Assign / Quick model in their menu. */
const NO_MODEL = /^(gnd|switch|sw|wireseg|vdc|vsin|vpulse|vpwl|vsquare|vfunc|ifunc|idc|isin|battery)$/;

/** A ground symbol's domain items: start a new isolated domain, rename the domain everywhere in the sheet (one undo
 *  step: before, every symbol, flag and label had to be edited by hand), or make it the main ground again. */
function groundItems(part: BscPart, x: number, y: number): Item[] {
  const dom = gndDomain(part.p), d = C.doc.peek(), fresh = freeDomain(d);
  const items: Item[] = [[`Start a new ground domain (${fresh})`, '', () => C.applyOps({ op: 'set', id: part.id, key: 'net', value: fresh }, 'user', { summary: `${part.id} starts ground domain ${fresh}` })]];
  if (!dom) return items;
  items.push([`Rename domain ${dom}…`, '', () => inlineAsk({
    label: `Rename ground domain ${dom}`, value: dom, hint: 'Every ground symbol, flag and label of this name · Enter to apply',
    validate: t => validName(t) ?? (/^(gnd|0)$/i.test(t) ? 'GND and 0 are the main ground. Use "Make it the main ground".' : null),
    onCommit: name => { if (name !== dom) C.applyOps(renameDomainOps(C.doc.peek(), dom, name), 'user', { summary: `Renamed ground domain ${dom} to ${name}` }); },
  }, [x, y])]);
  items.push(['Make it the main ground', '', () => C.applyOps({ op: 'set', id: part.id, key: 'net', value: null }, 'user', { summary: `${part.id} is the main ground` })]);
  return items;
}

/** Show the part context menu at host-relative CSS px. */
export function showPartMenu(host: HTMLElement, x: number, y: number, partId: string, pins: { id: string; k: number }[] = []) {
  if (!C.selection.peek().includes(partId)) C.select([partId]);
  const part = C.doc.peek().parts.find(p => p.id === partId);
  const items: Item[] = [
    ...(part && (part.type === 'switch' || (part.type === 'sw' && !/^(push_|dip)/.test(part.variant || '')) || clickAction(part)) ? [[part.type === 'encoder' ? 'Step one detent' : 'Toggle', 'Click', () => toggleSwitch(partId)] as Item] : []),
    // Replace fuse / Reset breaker (always offered: a fuse that is not blown is simply fitted new)
    ...(part && resetAction(part) ? [[resetAction(part) as string, isOpenLive(part) ? 'Click' : '', () => replaceFuse(partId)] as Item] : []),
    ...(part && part.type === 'gnd' ? groundItems(part, x, y) : []),
    ...(part && MAIN_PARAM[part.type] ? [['Edit value…', 'Dbl-click value', () => editPartValue(host, x, y, partId)] as Item] : []),
    ...(part && part.type === 'vpwl' ? [['Edit points…', '', () => { uiRequest.value = { kind: 'edit', id: partId, t: Date.now() }; focusPwlTable(); }] as Item] : []),
    // a Subcircuit / IC without a model: draw its inside as a sheet (it opens in its own tab)
    ...(part && isBlankSubckt(part) ? [['Edit subcircuit', 'Dbl-click', () => editSubcircuit(partId)] as Item] : []),
    ...(part && !NO_MODEL.test(part.type) ? [['Assign model…', isBlankSubckt(part) ? '' : 'Dbl-click', () => openModelDialog(partId, 'library')], ...(quickKindOf(part) ? [['Quick model…', '', () => openModelDialog(partId, 'quick')]] : [])] as Item[] : []),
    ['Copy', keyHint('edit.copy'), () => C.copySelection()],
    ['Duplicate', keyHint('edit.duplicate'), () => C.duplicateSelection()],
    ['Rotate', keyHint('edit.rotate'), () => C.rotateSelection()],
    ['Mirror', keyHint('edit.mirror'), () => C.mirrorSelection()],
    ['Delete', keyHint('edit.delete'), () => C.deleteSelection()],
    // leave the part out of the simulation without deleting it (editor/bypass.ts); the whole selection, one undo step
    ...((): Item[] => {
      if (!part || !canBypass(part)) return [];
      const ids = bypassTargets().map(p => p.id);
      const all = ids.length ? ids : [partId];
      const by = bypassOf(part);
      const out: Item[] = [];
      if (by) out.push(['Put back in the circuit', keyHint('part.bypass'), () => { setBypass(all, null); }]);
      if (by !== 'open') out.push(['Bypass (open)', by ? '' : keyHint('part.bypass'), () => { setBypass(all, 'open'); }]);
      if (by !== 'short' && canShort(part)) out.push(['Bypass (short)', '', () => { setBypass(all, 'short'); }]);
      return out;
    })(),
    ...((): Item[] => {
      // a part already probed offers to remove that probe instead of adding a second one
      const want = partProbe(partId), have = want ? existingProbe(want) : undefined;
      return have ? [[`Remove probe ${have.label}`, '', () => C.applyOps({ op: 'del', ids: ['p:' + have.label] })]] : [['Add probe', '', () => probePart(partId)]];
    })(),
    // a right click on a pin of a part with three or more pins: the current into that pin (Ib of a transistor); on a
    // point it shares with another part (the base resistor's end), that part's menu offers it too
    ...pins.flatMap(({ id, k }): Item[] => {
      const want = pinCurrentProbe(id, k), have = want ? existingProbe(want) : undefined;
      if (!want) return [];
      const pinName = want.label.slice(`I ${id} `.length);
      return have ? [[`Remove probe ${have.label}`, '', () => C.applyOps({ op: 'del', ids: ['p:' + have.label] })]]
        : [[id === partId ? "Probe this pin's current" : `Probe the current into ${id} ${pinName}`, '', () => probeOnce(want)]];
    }),
    // a part that reports physical quantities (a motor's speed and angle, a relay's armature, a thermistor's temperature):
    // each can be probed, shown beside the part and plotted
    ...(partQuantities(partId).length ? [['Probe a physical quantity…', '', () => showQuantityMenu(host, x, y, partId)] as Item] : []),
    ['Calculate…', keyHint('tools.calc'), () => { uiRequest.value = { kind: 'calc', id: partId, t: Date.now() }; }],
    ['Create module from selection…', keyHint('edit.subcircuit'), () => { openModuleDialog(); }],
    ['Properties', '', () => { uiRequest.value = { kind: 'edit', id: partId, t: Date.now() }; }],
  ];
  showMenu(host, x, y, partId, items);
}

/** Opens a sheet of the current view (the editor sets it: file-backed sheets are read next to the open file). */
export const sheetOpener = { open: (id: string): Promise<unknown> => C.openSheet(id) };
/** Edit a subcircuit: a sheet ("sh:S1" or its id) opens; a blank Subcircuit / IC part becomes a sheet first. */
export function editSubcircuit(id: string) {
  const sid = id.startsWith('sh:') ? id.slice(3) : (C.doc.peek().sheets || []).some(s => s.id === id) && !C.doc.peek().parts.some(p => p.id === id) ? id : C.subcktToSheet(id);
  if (sid) void sheetOpener.open(sid);
}
/** Context menu for a sheet: edit (open) it, or the usual edits. */
export function showSheetMenu(host: HTMLElement, x: number, y: number, sheetId: string) {
  const id = 'sh:' + sheetId;
  if (!C.selection.peek().includes(id)) C.select([id]);
  showMenu(host, x, y, sheetId, [
    ['Edit subcircuit', 'Dbl-click', () => editSubcircuit(id)],
    ['Module pins…', 'Dbl-click a pin', () => showModulePins(sheetId)],
    ['Put its inputs and outputs on a scope', '', () => { showModulePins(sheetId); const t = moduleTarget.peek(); showToast(t ? watchModule(t) : uiText("Select the module first."), 5000); }],
    ['Rename…', '', () => {
      const was = (C.doc.peek().sheets || []).find(sh => sh.id === sheetId)?.name ?? sheetId;
      inlineAsk({ label: `Rename sheet ${was}`, value: was, validate: t => (t.trim() ? null : 'Type a name or press Esc.'), onCommit: name => { if (name !== was) C.applyOps({ op: 'set', id, key: 'name', value: name }, 'user', { summary: `Renamed sheet ${was} to ${name}` }); } }, [x, y]);
    }],
    ...(C.selection.peek().filter(s => s.startsWith('sh:') || C.doc.peek().parts.some(p => p.id === s)).length > 1 ? [['Create module from selection…', keyHint('edit.subcircuit'), () => openModuleDialog()] as Item] : []),
    ['Copy', keyHint('edit.copy'), () => C.copySelection()],
    ['Duplicate', keyHint('edit.duplicate'), () => C.duplicateSelection()],
    // no Rotate: a sheet's box stays upright (rotating one on its own only moved it)
    ['Delete', keyHint('edit.delete'), () => C.deleteSelection()],
  ]);
}

/** Edit the text of a text note in place (a placed note could only be deleted and typed again). */
export function editGraphicText(host: HTMLElement, x: number, y: number, id: string): boolean {
  const g = (C.doc.peek().graphics || [])[+id.slice(3)];
  if (g?.kind !== 'text') return false;
  const was = String(g.text ?? '');
  inlineEdit(host, x, y, { label: 'Text', value: was, placeholder: 'Note on the schematic', hint: 'Enter to apply · Esc to cancel', validate: t => (t.trim() ? null : 'Type a text or press Esc. Del removes the note.'),
    onCommit: text => { if (text !== was) C.applyOps({ op: 'set', id, key: 'text', value: text }, 'user', { summary: 'Edited a text note' }); } });
  return true;
}

/* ---- one probe, a chosen quantity (voltage, current or both): see engine/probepair.ts ---- */
const QWORD: Record<Quantity, string> = { v: 'voltage', i: 'current', vi: 'voltage and current' };
/** The net of a grid point: a pin or wire end, or a point along a wire. */
export function netOfPt(pt: Pt): number | undefined {
  const t = C.topology.peek(), n = t.netOf.get(pkey(pt[0], pt[1]));
  if (n !== undefined) return n;
  const i = C.doc.peek().wires.findIndex(w => (w[0] === w[2] && pt[0] === w[0] && pt[1] >= Math.min(w[1], w[3]) && pt[1] <= Math.max(w[1], w[3])) || (w[1] === w[3] && pt[1] === w[1] && pt[0] >= Math.min(w[0], w[2]) && pt[0] <= Math.max(w[0], w[2])));
  return i >= 0 ? t.wireNet[i] : undefined;
}
/** A probe label not used yet: `base`, else `base 2`, `base 3`... (a pair's voltage is named after its part: "V R1" next to "I R1"). */
function freeProbeLabel(base: string): string {
  const used = new Set(C.doc.peek().probes.map(q => q.label));
  if (!used.has(base)) return base;
  for (let k = 2; ; k++) if (!used.has(`${base} ${k}`)) return `${base} ${k}`;
}
/** Make probe `p` measure voltage, current or both. A point with no single current path keeps voltage only, and says why. */
export function setProbeQuantity(p: BscProbe, q: Quantity): boolean {
  const r = quantityOps(C.doc.peek(), p, q, netOfPt, (at, part) => part ? freeProbeLabel(`V ${part}`) : netProbe(at).label, () => 'q' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5));
  if ('why' in r) { showToast(r.why, 6000); return false; }
  if (r.ops.length) {
    const was = C.selection.peek().includes('p:' + p.label), before = C.doc.peek().probes;
    C.applyOps(r.ops, 'user', { summary: `${p.label}: measures ${QWORD[q]}` });
    // the probe the user has selected may be the member the change removes (voltage to current drops the voltage probe): the
    // choice must stay on screen, so the selection moves to the probe that now carries the quantity
    if (was && !C.selection.peek().length) { const id = selectionAfter(before, C.doc.peek().probes, p); if (id) C.select([id]); }
  }
  return true;
}
/** What the tag of a probe reads: its name only, the voltage, the current or both (a name only tag has no value). */
export function setProbeTag(p: BscProbe, t: 'name' | Quantity) {
  const id = 'p:' + p.label;
  C.applyOps([{ op: 'set', id, key: 'value', value: t === 'name' ? undefined : true }, { op: 'set', id, key: 'tagShow', value: t === 'name' || t === 'vi' ? undefined : t }] as any, 'user', { summary: `${p.label}: tag shows ${t === 'name' ? 'the name' : QWORD[t]}` });
}
/** Which of its quantities the live scope draws for probe `p`. */
export function setProbeScope(p: BscProbe, q: Quantity) {
  C.applyOps(scopeOps(C.doc.peek().probes, p, q), 'user', { summary: `${p.label}: scope shows ${QWORD[q]}` });
}
/** The primary probe of the one at hand (the one that carries the tag), by label. */
export function probeByLabel(label: string): BscProbe | undefined { return C.doc.peek().probes.find(q => q.label === label); }

/** Context menu of a probe: what it measures, what its tag reads, what goes to the scope. */
export function showProbeMenu(host: HTMLElement, x: number, y: number, label: string) {
  const p = probeByLabel(label);
  if (!p) return;
  if (!C.selection.peek().includes('p:' + label)) C.select(['p:' + label]);
  const d = C.doc.peek(), probes = d.probes, have = quantityOf(probes, p), offer = offerFor(d, p, netOfPt);
  const tag = !p.value ? 'name' : p.tagShow === 'v' || p.tagShow === 'i' ? p.tagShow : 'vi';
  const ck = (on: boolean) => (on ? '✓ ' : '    ');
  // a part's physical quantity measures just that: its tag shows the name, or the name and the value
  const items: Item[] = p.kind === 'q' ? [
    [`${ck(tag === 'name')}Tag: name only`, '', () => setProbeTag(p, 'name')],
    [`${ck(tag !== 'name')}Tag: name and value`, '', () => setProbeTag(p, 'vi')],
  ] : [
    [`${ck(have === 'v')}Measure voltage`, '', () => { setProbeQuantity(p, 'v'); }],
    [`${ck(have === 'i')}Measure current${offer.i ? '' : ' (no single path here)'}`, '', () => { setProbeQuantity(p, 'i'); }],
    [`${ck(have === 'vi')}Measure voltage and current${offer.i ? '' : ' (no single path here)'}`, '', () => { setProbeQuantity(p, 'vi'); }],
    [`${ck(tag === 'name')}Tag: name only`, '', () => setProbeTag(p, 'name')],
    [`${ck(tag === 'v')}Tag: voltage`, '', () => setProbeTag(p, 'v')],
    [`${ck(tag === 'i')}Tag: current`, '', () => setProbeTag(p, 'i')],
    [`${ck(tag === 'vi')}Tag: voltage and current`, '', () => setProbeTag(p, 'vi')],
    ...(have === 'vi' ? (['v', 'i', 'vi'] as Quantity[]).map(q => [`${ck(scopeChoice(probes, p) === q)}Scope: ${QWORD[q]}`, '', () => setProbeScope(p, q)] as Item) : []),
    ['Name…', 'Dbl-click', () => renameProbeInline(host, x, y, p.label)],
    ...(p.tag !== undefined ? [['Tag back beside the probe', '', () => C.applyOps({ op: 'set', id: 'p:' + p.label, key: 'tag', value: undefined } as any, 'user', { summary: `${p.label} tag back beside its probe` })] as Item] : []),
    ['Delete', 'Del', () => C.applyOps({ op: 'del', ids: ['p:' + p.label, ...(companion(probes, p) ? ['p:' + companion(probes, p)!.label] : [])] })],
  ];
  showMenu(host, x, y, probeName(p), items);
}

/** Name a probe in place (double-click its tag, or Name… in its menu): its own name, shown everywhere it appears
 *  (engine/probeName.ts); empty = the automatic name. A name another probe shows gets a warning, it is still allowed. */
export function renameProbeInline(host: HTMLElement, x: number, y: number, label: string) {
  // (a sub-sheet's probe reads "S1/V OUT" in the scope: the open sheet knows it as "V OUT")
  const p = probeByLabel(label) ?? (label.includes('/') ? probeByLabel(label.slice(label.lastIndexOf('/') + 1)) : undefined);
  if (!p) return;
  const pair = typeof p.pair === 'string' && p.pair ? C.doc.peek().probes.filter(q => q.pair === p.pair).length > 1 : false;
  const strip = (s: string) => (pair ? s.replace(/^[VI] (?=\S)/, '') : s);
  const own = customName(p);
  inlineEdit(host, x, y, {
    label: 'Probe name', value: own ? strip(own) : strip(p.label), placeholder: strip(p.label),
    hint: `Enter to name it · empty for the automatic name ${strip(p.label)} · Esc to cancel`, validate: () => null,
    onCommit: t => renameProbe(p, t.trim() === strip(p.label) ? '' : t),
  });
}

/** Context menu of a drawing on the schematic (text, line, rectangle, ...): it had none. */
export function showGraphicMenu(host: HTMLElement, x: number, y: number, id: string) {
  if (!C.selection.peek().includes(id)) C.select([id]);
  const g = (C.doc.peek().graphics || [])[+id.slice(3)];
  showMenu(host, x, y, g?.kind === 'text' ? 'Text note' : 'Drawing', [
    ...(g?.kind === 'text' ? [['Edit text…', 'Dbl-click', () => { if (!openNoteEditor({ index: +id.slice(3) })) editGraphicText(host, x, y, id); }] as Item] : []),
    ['Copy', keyHint('edit.copy'), () => C.copySelection()],
    ['Duplicate', keyHint('edit.duplicate'), () => C.duplicateSelection()],
    ['Rotate', keyHint('edit.rotate'), () => C.rotateSelection()],
    ['Delete', keyHint('edit.delete'), () => C.deleteSelection()],
  ]);
}

/** Context menu for a net (wire, label, flag) at grid point `at`: probe, label, highlight or select it. */
export function showNetMenu(host: HTMLElement, x: number, y: number, at: [number, number], netName: string) {
  const d = C.doc.peek(), t = C.topology.peek(), n = t.netOf.get(pkey(at[0], at[1]));
  const onNet = (q: [number, number]) => n !== undefined && t.netOf.get(pkey(q[0], q[1])) === n;
  const labels = d.labels.filter(l => onNet(l.at));
  const here = d.labels.filter(l => l.at[0] === at[0] && l.at[1] === at[1]);
  const items: Item[] = [
    ['Add probe (scope)', '', () => probeOnce(netProbe(at))],
    ['Add to logic analyzer…', '', () => {
      inlineAsk({
        label: `Logic threshold for ${netName} (V)`, value: '1.65', kind: 'value', hint: '5 V CMOS 2.5 · 3.3 V CMOS 1.65 · TTL 1.4',
        validate: t => (isFinite(parseEng(t)) && parseEng(t) > 0 ? null : `"${t}" is not a voltage. Type for example 1.65.`),
        onCommit: t => S.addLogicProbe(at, `D ${netName}`, parseEng(t)),
      }, [x, y]);
    }],
    // a labelled net renames every label of it in this sheet (one undo step); an unnamed one gets its first label
    labels.length
      ? ['Rename net…', '', () => inlineAsk({ label: `Rename net ${labels[0].name}`, value: labels[0].name, validate: validName, onCommit: name => {
        if (name !== labels[0].name) C.applyOps([{ op: 'del', ids: labels.map(labelId) }, ...labels.map(l => ({ op: 'label' as const, name, at: l.at, value: l.value, dir: l.dir, dirHand: l.dirHand }))], 'user', { summary: `Renamed net ${labels[0].name} to ${name}` });
      } }, [x, y])]
      : ['Add net label…', keyHint('tool.label'), () => inlineAsk({ label: 'Net label name', value: 'NET1', validate: validName, onCommit: name => C.applyOps({ op: 'label', name, at }) }, [x, y])],
    ...(labels.length ? [(() => {
      // every label of the net together, as Rename does
      const show = !labels.every(l => l.value === true);
      return [show ? 'Show voltage on label' : 'Hide voltage on label', '', () => C.applyOps(labels.map(l => ({ op: 'set' as const, id: labelId(l), key: 'value', value: show || undefined })), 'user', { summary: `${labels[0].name}: voltage ${show ? 'shown' : 'hidden'}` })] as Item;
    })()] : []),
    ...(here.length ? [['Rotate label', keyHint('place.res'), () => C.rotateLabels(here.map(labelId))] as Item] : []),
    ['Highlight net', '', () => { const h = { at }; C.netHighlight.value = h; setTimeout(() => { if (C.netHighlight.peek() === h) C.netHighlight.value = null; }, 3000); }],
    ['Select connected', '', () => C.select([...d.wires.filter((_, i) => n !== undefined && t.wireNet[i] === n).map(wireId), ...labels.map(labelId)])],
  ];
  showMenu(host, x, y, netName, items);
}

/** Context menu of the empty canvas at grid point `at`: paste there, place the common parts, fit, select all. */
export function showCanvasMenu(host: HTMLElement, x: number, y: number, at: [number, number]) {
  const place = (type: string, name: string, key: string): Item => [`Place ${name}`, key, () => C.startPlacing(type)];
  showMenu(host, x, y, 'Schematic', [
    ...(C.hasClipboard() ? [['Paste here', keyHint('edit.paste'), () => C.paste(at)] as Item] : []),
    // the keys as bound now (a rebound key showed its old letter here)
    place('res', 'resistor', keyHint('place.res')), place('cap', 'capacitor', keyHint('place.cap')), place('vdc', 'DC source', keyHint('place.vdc')), place('gnd', 'ground', keyHint('tool.gnd')),
    ['Wire', keyHint('tool.wire'), () => C.setTool('wire')],
    ['Net label', keyHint('tool.label'), () => C.setTool('label', '')],
    ['Fit view', keyHint('view.fit'), () => C.viewFit()],
    ['Select all', keyHint('edit.selectAll'), () => C.select(elementIds(C.doc.peek(), false))],
  ]);
}

function showMenu(host: HTMLElement, x: number, y: number, head: string, items: Item[]) {
  closeMenu();
  const m = document.createElement('div');
  m.className = 'bs-menu';
  m.setAttribute('role', 'menu');
  const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  m.innerHTML = `<div class="bs-menu-head">${esc(head)}</div>` + items.map(([l, k], i) => `<button role="menuitem" data-i="${i}"><span>${esc(l)}</span>${k ? `<kbd>${esc(k)}</kbd>` : ''}</button>`).join('');
  host.appendChild(m);
  const r = host.getBoundingClientRect();
  m.style.left = Math.max(4, Math.min(x, r.width - m.offsetWidth - 4)) + 'px';
  m.style.top = Math.max(4, Math.min(y, r.height - m.offsetHeight - 4)) + 'px';
  m.addEventListener('mousedown', e => e.stopPropagation());
  m.addEventListener('click', e => { const b = (e.target as HTMLElement).closest('button'); if (!b) return; const it = items[+b.dataset.i!]; closeMenu(); it[2](); });
  const off = (e: Event) => { if (!m.contains(e.target as Node)) closeMenu(); };
  // Esc closes; ↑ / ↓ (Home / End) move between the items and Enter runs the focused one
  const keys = (e: KeyboardEvent) => {
    const bs = [...m.querySelectorAll('button')] as HTMLButtonElement[], i = bs.indexOf(document.activeElement as HTMLButtonElement);
    const go = (k: number) => { e.preventDefault(); e.stopPropagation(); bs[(k + bs.length) % bs.length]?.focus(); };
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeMenu(); }
    else if (e.key === 'ArrowDown') go(i + 1);
    else if (e.key === 'ArrowUp') go(i < 0 ? bs.length - 1 : i - 1);
    else if (e.key === 'Home') go(0);
    else if (e.key === 'End') go(bs.length - 1);
    else if (e.key === 'Enter' && i >= 0) { e.preventDefault(); e.stopPropagation(); bs[i].click(); }
    // any other key goes on to the editor (Delete, R, Ctrl+Z, ...): the menu, made for the old selection, closes rather than stay
    else if (!['Shift', 'Control', 'Alt', 'Meta', 'Tab', 'CapsLock', ' '].includes(e.key)) closeMenu();
  };
  // armed on the next tick so the click that opened the menu does not close it; closeMenu() (item click, another menu,
  // editor teardown) always removes both listeners, so a key later is not swallowed by a menu that is already gone
  let armed = true;
  setTimeout(() => { if (armed) { window.addEventListener('mousedown', off, true); window.addEventListener('keydown', keys, true); } });
  release = () => { armed = false; window.removeEventListener('mousedown', off, true); window.removeEventListener('keydown', keys, true); };
  (m.querySelector('button') as HTMLButtonElement | null)?.focus();
  open = m;
}

export const MENU_STYLE = `
.bs-editor .bs-menu { position: absolute; z-index: 8; min-width: 190px; padding: 4px 0; background: var(--surface); border: 1px solid var(--rule);
  border-radius: 2px; font-family: var(--font-sans); color: var(--text); }
.bs-editor .bs-menu-head { padding: 6px 12px 4px; font-size: 11px; font-weight: 600; color: var(--muted); letter-spacing: .06em; }
.bs-editor .bs-menu button { display: flex; width: 100%; align-items: center; justify-content: space-between; gap: 16px; padding: 6px 12px;
  background: none; border: 0; color: inherit; font: 500 13px var(--font-sans); text-align: left; cursor: pointer; white-space: nowrap; }
.bs-editor .bs-menu button:hover, .bs-editor .bs-menu button:focus { background: var(--raised); outline: none; }
.bs-editor .bs-menu kbd { font: 500 11px var(--font-sans); color: var(--muted); }
`;
