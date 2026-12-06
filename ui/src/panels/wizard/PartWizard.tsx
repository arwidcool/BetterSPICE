import { uiText, tr } from '@/locales/language';
// Part Wizard: steps. Fields come from the
// template JSON with min / typ / max / unit, test conditions and a datasheet hint per field; every field is checked
// as you type (messages next to it); pins map package pins to the device's pins with a picture of the symbol; the symbol
// is the built-in one, a library or KiCad symbol, or drawn in the symbol editor; the model step shows the fitted
// parameters (overridable), runs a test circuit and maps a vendor SPICE file; Save writes My parts or a file and the
// result always loads back. Open a .bspart or a saved part to edit it.
import { Fragment } from 'preact';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { closeDialog, showToast, logActivity } from '@/state/ui';
import { downloadText, pickFile } from '@/shell/files';
import * as D from '@/agent/desktop';
import { eng } from '@/shell/format';
import { templates, loadTemplates, sectionOf, familyOf, type Template, type TField } from './templates';
import { families, loadTaxonomy } from '@/panels/library/taxonomy';
import { PartSym } from '@/panels/library/symbols';
import { Icon } from '@/shell/icons';
import { wiz, patch, setValue, setCond, resetWizard, emptySpice, empty as emptyState, STEPS, STEP, type PinRow, type WizState, type Mounting } from './state';
import { emptyCurve } from './curves';
import { CurveEditor } from './CurveEditor';
import { history, undo, redo } from './history';
import {
  buildBspart, runChecks, fileName, isFilled, toJson, fieldNumbers, fieldIssuesIn, resolve, defaultPins, autoAssign, symbolSync, syncSymbol,
  liveDefs, stepErrors, isGeneric, condUnit, normPin, dispUnit, modelUse, THERMAL_USED, numText, crossIssues, type Resolved,
} from './build';
import { PACKAGES, findPackage, packagesFor, type PkgPreset } from './packages';
import { verifyPart, type VerifyResult } from './verify';
import { importBspartText } from './open';
import { IS_WEB_APP } from '@/web/mode';
import { MSG_ENCRYPTED } from '@/web/vendorModels';
import { TYPE_SYM } from '@/panels/inspector/params';
import { CATALOG } from '@/editor/symbols/catalog';
import { filterModels, loadCatalog, ensureAll, models, partDocs, makerName, type Model } from '@/panels/library/catalog';
import { saveUserPart, removeUserItem, userParts, type UserPart } from '@/editor/userlib';
import { symbolDocSvg, symbolSvg } from '@/editor/symbols/index';
import { registeredSymbols, type SymbolDoc } from '@/editor/symbols/usersym';
import { kicadSymbols } from '@/symbol-editor/model';
import { placeLibraryItem } from '@/panels/library/MyParts';

// A template is told apart by its kind: several share a name ("ldo", "mcu", "charger", "logic"). Drafts saved before this stored the name.
const isChosen = (t: Template, chosen: string | null) => chosen === t.kind;
const useTemplate = () => templates.value.find(t => t.kind === wiz.value.template) ?? templates.value.find(t => t.name === wiz.value.template);
const slugId = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'part';
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/* ------------------------------------------------------------ pins helpers */
const samePins = (a: PinRow[], b: PinRow[]) => a.length === b.length && a.every((p, i) => p.number === b[i].number && p.name === b[i].name && normPin(p.function) === normPin(b[i].function));
/** New state after a change of type / variant / device: the pin table follows the device when it still is the old default. */
function withPins(prev: WizState, next: WizState, t: Template | undefined, tPrev: Template | undefined): WizState {
  if (!t) return next;
  const wasDefault = !prev.pkg.pins.length || (tPrev ? samePins(prev.pkg.pins, defaultPins(prev, tPrev)) : false);
  return wasDefault ? { ...next, pkg: { ...next.pkg, pins: defaultPins(next, t) } } : next;
}
const nextNumber = (pins: PinRow[]) => { const used = new Set(pins.map(p => p.number.trim())); for (let k = 1; ; k++) if (!used.has(String(k))) return String(k); };
function resizePins(pins: PinRow[], n: number): PinRow[] {
  const out = pins.slice(0, Math.max(0, n));
  while (out.length < n) out.push({ number: nextNumber(out), name: '', function: '' });
  return out;
}

/** The symbol (from the editor, a library symbol or a KiCad file) attached to the part; the pin table takes its pin
 *  numbers and names (pins it lacks are added), so table and symbol stay one list. */
export function adoptSymbol(sym: SymbolDoc, note: string) {
  const st = wiz.value;
  const mpn = st.identity.mpn.trim() || st.identity.family.trim() || sym.name || 'part';
  const s: SymbolDoc = { ...structuredClone(sym), id: sym.id && st.symbol?.id === sym.id ? sym.id : slugId(mpn) };
  const t = useTemplate();
  // an untouched default table (one pin per device pin, in device order) says nothing about this package: its
  // functions come from the symbol's pin names instead (+IN -> in+, V- -> v-, OUT -> out)
  const fresh = !st.pkg.pins.length || (t ? samePins(st.pkg.pins, defaultPins(st, t)) : false);
  let pins = st.pkg.pins.map(p => { const sp = s.pins.find(x => x.number === p.number.trim()); return { ...(sp && sp.name ? { ...p, name: sp.name } : p), ...(fresh ? { function: '' } : {}) }; });
  const add = s.pins.filter(sp => !pins.some(p => p.number.trim() === sp.number)).map(sp => ({ number: sp.number, name: sp.name, function: sp.role === 'nc' ? 'nc' : '' }));
  pins = [...pins, ...add];
  if (fresh) pins = pins.filter(p => s.pins.some(sp => sp.number === p.number.trim()));
  pins = autoAssign(pins, resolve({ ...st, pkg: { ...st.pkg, pins } }, t).pins);
  patch({ symbol: s, pkg: { ...st.pkg, pins } });
  showToast(`${note}${add.length ? `; pin ${add.map(p => p.number).join(', ')} added to the pin table` : ''}`);
}

/** Opens the symbol editor on the wizard's pins; "Use in part" attaches the symbol (and syncs the pin table). */
export async function editWizardSymbol() {
  const st = wiz.value;
  const { openSymbolEditor } = await import('@/symbol-editor/index');
  openSymbolEditor({
    kind: 'pins', mpn: st.identity.mpn.trim() || st.identity.family.trim() || 'part',
    pins: st.pkg.pins.filter(p => p.number.trim()).map(p => ({ number: p.number.trim(), name: p.name.trim() || p.function.toUpperCase() || p.number.trim(), function: p.function || undefined })),
    symbol: st.symbol ?? undefined,
    onSave: sym => adoptSymbol(sym, `Symbol ${sym.name || sym.id} attached to the part`),
  });
}

/** A KiCad symbol library's text: the named symbol (or the only / first one) attached to the part. Returns the names found. */
export function importKicadSymbolText(text: string, pick?: string): string[] {
  const list = kicadSymbols(text);
  if (!list.length) throw new Error('the file has no symbol with pins');
  const hit = (pick && list.find(x => x.name === pick)) || list[0];
  adoptSymbol(hit.sym, `KiCad symbol ${hit.name} attached`);
  return list.map(x => x.name);
}

/** .SUBCKT name and node list of every subcircuit in a SPICE model file ("+" continuation lines joined). */
export function parseSubckts(text: string): { name: string; nodes: string[] }[] {
  const lines = text.replace(/\r/g, '').split('\n');
  const joined: string[] = [];
  for (const l of lines) { if (/^\s*\+/.test(l) && joined.length) joined[joined.length - 1] += ' ' + l.replace(/^\s*\+/, ''); else joined.push(l); }
  const out: { name: string; nodes: string[] }[] = [];
  for (const l of joined) {
    const m = /^\s*\.subckt\s+(\S+)\s*(.*)$/i.exec(l);
    if (!m) continue;
    const nodes: string[] = [];
    for (const tok of m[2].split(/\s+/).filter(Boolean)) { if (/=|^params:?$/i.test(tok) || tok.startsWith('*') || tok.startsWith(';')) break; nodes.push(tok); }
    out.push({ name: m[1], nodes });
  }
  return out;
}

/** A SPICE model file attached: file name, the subcircuit matching the part number (or the first), its nodes mapped to
 *  package pins by name, number or order. */
export function attachSpiceText(file: string, text: string) {
  const st = wiz.value;
  const found = parseSubckts(text);
  const mpn = st.identity.mpn.trim().toLowerCase();
  const sub = found.find(f => f.name.toLowerCase() === mpn) ?? found.find(f => mpn && (mpn.startsWith(f.name.toLowerCase()) || f.name.toLowerCase().startsWith(mpn))) ?? found[0];
  const encrypted = /\$CDNENCSTART|BEGIN_PROTECTED|\.protect|encrypted/i.test(text);
  patch({ spice: { ...st.spice, file, found, encrypted, subckt: sub?.name ?? st.spice.subckt, nodes: sub?.nodes ?? [], pins: sub ? mapNodes(sub.nodes, st.pkg.pins) : st.spice.pins } });
  if (IS_WEB_APP && encrypted) showToast(MSG_ENCRYPTED, 10000, { kind: 'warn' });
  showToast(found.length ? `Read ${found.length} subcircuit${found.length > 1 ? 's' : ''} from ${file}${sub ? `; using ${sub.name} (${sub.nodes.length} nodes)` : ''}` : uiText("{1} has no .SUBCKT line: type the subcircuit name and its pins by hand", file));
}
function mapNodes(nodes: string[], pins: PinRow[]): string[] {
  const used = new Set<string>();
  const by = (n: string) => {
    const k = normPin(n);
    const p = pins.find(p => !used.has(p.number) && (normPin(p.name) === k || p.number === n || normPin(p.function) === k));
    return p?.number;
  };
  const out = nodes.map(n => { const x = by(n); if (x) used.add(x); return x ?? ''; });
  // the rest in order (vendor files usually list the nodes in package pin order)
  return out.map((x, i) => { if (x) return x; const p = pins.find(q => !used.has(q.number.trim()) && q.number.trim() === String(i + 1)) ?? pins.find(q => !used.has(q.number.trim())); if (p) { used.add(p.number.trim()); return p.number.trim(); } return ''; });
}

/* ------------------------------------------------------------ fields */
function FieldRow({ f, t }: { f: TField; t?: Template }) {
  const st = wiz.value;
  const v = st.values[f.key] ?? {};
  const active = st.focus === f.key;
  const issues = fieldIssuesIn(f, st, t);
  const bad = (c: string) => issues.some(i => i.col === c && i.level === 'error');
  // columns this part type does not show that the file has (kept as they are)
  const kept = (['min', 'typ', 'max'] as const).filter(c => typeof (v.extra as any)?.[c] === 'number');
  const showReq = issues.filter(i => !(i.col === 'field' && i.text.startsWith('required')) || active || st.step > 2);
  return (
    <div class={'fwrap' + (issues.some(i => i.level === 'error') ? ' haserr' : '')}>
      <div class={'frow' + (active ? ' active' : '')}>
        <span class="nm">{f.label}{f.required && <sup>*</sup>}<small>{f.symbol ?? f.key}{docsOnly(f, t) ? <em class="docs" title={tr("Stored in the part file and shown in its data. The simulation model does not read it.")}>{" " + uiText("· stored only")}</em> : null}</small></span>
        {(['min', 'typ', 'max'] as const).map(c => f.columns.includes(c) ? (
          <input key={c} class={'fin' + (bad(c) || (bad('field') && v[c]) ? ' bad' : '')} value={v[c] ?? ''} placeholder="–" aria-label={`${f.label} ${c}`} aria-invalid={bad(c) ? 'true' : undefined} spellcheck={false}
            onFocus={() => patch({ focus: f.key })} onInput={e => setValue(f.key, c, (e.currentTarget as HTMLInputElement).value)} />
        ) : <span key={c} class="fin na" aria-hidden="true">–</span>)}
        <span class="unit">{dispUnit(f.unit, f) || '–'}</span>
        <span class="hint">
          <label class={'pgw' + (bad('page') ? ' bad' : '')} title={tr("Datasheet page")}><span>p.</span><input class="pg" value={v.page ?? ''} placeholder="?" aria-label={`${f.label} datasheet page`} onInput={e => setValue(f.key, 'page', (e.currentTarget as HTMLInputElement).value)} /></label>
          <span>{f.datasheet_hint ?? uiText("See the Electrical Characteristics table.")}</span>
        </span>
      </div>
      {(f.conditions?.length || showReq.length > 0 || kept.length) ? (
        <div class="fsub">
          {f.conditions?.length ? <span class="conds">{tr("at")} {f.conditions.map(c => (
            <label key={c} class="cond"><span>{c}</span><input class={'fin sm' + (issues.some(i => i.col === 'cond' && i.text.includes(` ${c}:`)) ? ' bad' : '')} value={v.cond?.[c] ?? ''} placeholder={dispUnit(condUnit(c)) || '–'} aria-label={`${f.label} test condition ${c}`}
              onFocus={() => patch({ focus: f.key })} onInput={e => setCond(f.key, c, (e.currentTarget as HTMLInputElement).value)} /><em>{dispUnit(condUnit(c))}</em></label>
          ))}</span> : null}
          {showReq.map((i, k) => <span key={k} class={i.level === 'error' ? 'fmsg err' : 'fmsg'} role={i.level === 'error' ? 'alert' : undefined}>{i.text}</span>)}
          {kept.length ? <span class="muted" title={tr("The file has this value and the wizard keeps it as it is.")}>{tr("Also in the file:")} {kept.map(c => `${c} ${eng(Number((v.extra as any)[c]), dispUnit(f.unit, f))}`).join(', ')}</span> : null}
        </div>
      ) : null}
    </div>
  );
}

/** A field the simulation model does not read (found by changing it on a sample part, build.ts modelUse). */
const docsOnly = (f: TField, t?: Template) => { if (!t || THERMAL_USED.has(f.key)) return false; const u = modelUse(t); return !!u && !u.has(f.key); };

function FieldTable({ fields, t }: { fields: TField[]; t?: Template }) {
  const groups = [...new Set(fields.map(f => f.group))];
  if (!fields.length) return <div class="empty">{tr("This part type has no fields on this step.")}</div>;
  return <>
    {groups.map((g, gi) => (
      <div class="fgrp" key={g}>
        <h4>{g === 'Electrical' ? uiText("Electrical characteristics") : g}</h4>
        {gi === 0 && <div class="frow hd"><span>{tr("Parameter")}</span><span>{tr("Min")}</span><span>Typ</span><span>{tr("Max")}</span><span>{tr("Unit")}</span><span>{tr("Where to find it in the datasheet")}</span></div>}
        {fields.filter(f => f.group === g).map(f => <FieldRow key={f.key} f={f} t={t} />)}
      </div>
    ))}
  </>;
}

/* ------------------------------------------------------------ model parameters (the inspector's fields) */
function ParamTable({ r, fitted, title, intro }: { r: Resolved; fitted: Resolved; title: string; intro: string }) {
  const st = wiz.value;
  const [all, setAll] = useState(false);
  const defs = liveDefs(r);
  if (!r.type) return <div class="fgrp"><h4>{title}</h4><p class="wiz-p">{r.error ?? uiText("Choose the part type first.")}</p></div>;
  if (!defs.length) return <div class="fgrp"><h4>{title}</h4><p class="wiz-p">{tr("The")} {CATALOG[r.type]?.name ?? r.type} {tr("model has no settable parameters.")}</p></div>;
  const shown = all ? defs : defs.filter((d, i) => i < 8 || d.main || st.live[d.key] !== undefined);
  const setLive = (k: string, v: string) => { const live = { ...wiz.value.live }; if (v.trim()) live[k] = v; else delete live[k]; patch({ live }); };
  const show = (x: unknown, unit?: string) => (typeof x === 'number' ? eng(x, unit ?? '') : x === undefined ? '–' : String(x));
  return (
    <div class="fgrp"><h4>{title}</h4>
      <p class="wiz-p">{intro}</p>
      <div class="lrow hd"><span>{tr("Parameter")}</span><span>{tr("Used now")}</span><span>{tr("Your value")}</span><span>{tr("Unit")}</span></div>
      {shown.map(d => {
        const raw = st.live[d.key] ?? '';
        const fv = fitted.draft?.p?.[d.key] ?? d.def;
        return (
          <div class="lrow" key={d.key + (d.canon ?? '')}>
            <span class="nm">{d.label}<small>{d.key}{d.note ? ' · ' + d.note : ''}</small></span>
            <span class="usednow">{show(r.draft?.p?.[d.key] ?? d.def, d.unit)}{raw ? <small>{tr("your value")}</small> : <small>{fitted.fromFields?.has(d.key) ? uiText("from the datasheet fields") : uiText("model default")}</small>}</span>
            {d.options?.length ? (
              <select class="input" value={raw} aria-label={uiText("{1} (model parameter {2})", d.label, d.key)} onChange={e => setLive(d.key, (e.currentTarget as HTMLSelectElement).value)}>
                <option value="">{uiText("Keep {1}", show(fv))}</option>{d.options.map(o => <option key={o} value={o}>{o}</option>)}
              </select>
            ) : (
              <input class="fin" value={raw} placeholder={show(fv, d.unit)} aria-label={uiText("{1} (model parameter {2})", d.label, d.key)} spellcheck={false} onInput={e => setLive(d.key, (e.currentTarget as HTMLInputElement).value)} />
            )}
            <span class="unit">{d.unit || '–'}</span>
          </div>
        );
      })}
      {defs.length > shown.length || all ? <button class="btn2 sm addpin" onClick={() => setAll(!all)}>{all ? uiText("Show fewer") : uiText("Show all {1} parameters", defs.length)}</button> : null}
    </div>
  );
}

/* ------------------------------------------------------------ step 1: part type */
/** Catalog kind -> the part template that describes it (a part number typed in the type search starts from it). */
const KIND_TEMPLATE: Record<string, string> = {
  nmos: 'transistor.nmos', pmos: 'transistor.pmos', npn: 'transistor.npn', pnp: 'transistor.pnp', jfet: 'transistor.jfet', diode: 'diode.rectifier',
  zener: 'diode.zener', schottky: 'diode.schottky', led: 'diode.led', opamp: 'analog.opamp', comparator: 'analog.comparator',
  regulator: 'regulator.ldo', reference: 'analog.reference', timer: 'analog.timer555', logic: 'logic.gate',
};
const templateOf = (m: Model) => (m.dialect === 'BSPART' ? partDocs.get(m.mpn)?.kind : undefined) ?? KIND_TEMPLATE[m.kind];

/** Library parts whose part number matches the search ("TL431"): one per part number, with the template to start from. */
function catalogHits(q: string): { m: Model; t: Template }[] {
  models.value; // re-run as the catalog loads
  if (q.trim().length < 3) return [];
  const out: { m: Model; t: Template }[] = [], seen = new Set<string>();
  for (const m of filterModels(q, null, ['All'])) {
    const k = m.mpn.toLowerCase(), t = templates.value.find(x => x.kind === templateOf(m));
    if (!t || seen.has(k) || !m.mpn.toLowerCase().includes(q.trim().toLowerCase().replace(/\s+/g, ''))) continue;
    seen.add(k); out.push({ m, t });
    if (out.length >= 4) break;
  }
  return out;
}

function deviceLabel(type: string) { return CATALOG[type]?.name ?? type; }

/** Switch the part type: values typed for other types stay in the draft (switching back restores them); the pin table
 *  follows the new device only while it is still the old type's default. */
function chooseTemplate(t: Template, extra: Partial<WizState> = {}) {
  const st = wiz.value, tPrev = useTemplate();
  if (isChosen(t, st.template) && !Object.keys(extra).length) return;
  const variant = t.variants?.includes(st.identity.variant) ? st.identity.variant : '';
  const next: WizState = { ...st, ...extra, template: t.kind, identity: { ...st.identity, ...(extra.identity ?? {}), variant }, focus: null };
  wiz.value = withPins(st, next, t, tPrev);
  // "Device type of your choice" sits at the bottom of the list, but its device box is drawn at the top: bring the
  // box into view and focus it, or the user is left with a greyed-out Next and nothing to choose in sight
  if (isGeneric(t) && !next.device) showDeviceBox();
}

/** Scroll the "Any device" device-type box into view and focus it (after the render that adds it). */
function showDeviceBox() {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const s = document.querySelector<HTMLSelectElement>('[role="dialog"][aria-label="Part wizard"] select[aria-label="Device type"]');
    if (!s) return;
    s.scrollIntoView({ block: 'center', behavior: 'smooth' });
    s.focus({ preventScroll: true });
  }));
}

/** QA and agents: start a fresh part of this kind as the Part type step does (default pin table, no values). */
export async function startTemplate(kind: string): Promise<boolean> {
  await loadTemplates();
  const t = templates.value.find(x => x.kind === kind);
  if (!t) return false;
  wiz.value = { ...emptyState(), step: 1 };
  chooseTemplate(t);
  return true;
}
/** QA: fill every field and every curve of the part being made with values that pass the checks (a part number, a number
 *  inside each field's range, five points per curve). `skipCurves`: leave the curves empty. */
export function fillSample(opts: { skipCurves?: boolean } = {}) {
  const st = wiz.value, t = useTemplate();
  if (!t) return;
  const values: WizState['values'] = {};
  for (const f of t.fields) {
    const [lo, hi] = f.range ?? [0, 1];
    const mid = lo > 0 && hi / lo > 100 ? Math.sqrt(lo * hi) : (lo + hi) / 2 || hi / 2 || 1;
    const v: Record<string, string> = {};
    for (const c of f.columns) v[c] = numText(c === 'min' ? mid * 0.9 : c === 'max' ? mid * 1.1 : mid);
    values[f.key] = { ...v, ...(f.conditions?.length ? { cond: Object.fromEntries(f.conditions.map(k => [k, numText(k === 'ta' || k === 'tj' ? 25 : k === 'f' ? 1000 : 0.01)])) } : {}) } as WizState['values'][string];
  }
  const curves: WizState['curves'] = {};
  if (!opts.skipCurves) for (const c of t.curves ?? []) {
    const log = c.x_unit === 'Hz', n = 6;
    const rows = Array.from({ length: n }, (_, i) => ({ x: numText(log ? Math.pow(10, 2 + i) : 1 + i * 2), y: numText(c.y_unit === 'dB' ? 80 - 10 * i : c.y_unit === 'deg' ? 90 - 10 * i : 0.1 * (i + 1)) }));
    curves[c.key] = { ...emptyCurve(), rows };
  }
  patch({ values, curves, identity: { ...st.identity, mpn: st.identity.mpn.trim() || 'WALK-' + t.name } });
  // values made up from the ranges can break a rule between two fields: drop the second field of an error
  for (let k = 0; k < 6; k++) {
    const bad = crossIssues(t, wiz.value).filter(c => c.level === 'error');
    if (!bad.length) break;
    const v = { ...wiz.value.values };
    for (const c of bad) { const k = t.fields.find(x => x.key === c.keys[0])?.required ? c.keys[1] : c.keys[0]; delete v[k]; }
    patch({ values: v });
  }
}

function StepType() {
  const st = wiz.value;
  const [q, setQ] = useState('');
  // a part number is looked up in the whole catalog (loaded once something is typed)
  useEffect(() => { if (q.trim().length >= 3) void loadCatalog().then(() => ensureAll()); }, [q.trim().length >= 3]);
  const hits = catalogHits(q);
  const startFrom = (m: Model, t: Template) => {
    chooseTemplate(t, { step: 1, identity: { ...st.identity, mpn: m.mpn, manufacturer: makerName(m.mfr) || st.identity.manufacturer, description: m.desc || st.identity.description } });
  };
  const fams = families.value;
  const groups = new Map<string, { label: string; list: Template[] }>();
  const order = [...fams.map(f => f.id), 'other'];
  const ql = q.trim().toLowerCase();
  for (const t of templates.value) {
    if (ql && !`${t.label} ${t.kind} ${t.device} ${(t.devices ?? []).join(' ')}`.toLowerCase().includes(ql)) continue;
    const f = isGeneric(t) ? { id: 'other', label: 'Other' } : familyOf(t, fams);
    const g = groups.get(f.id) ?? { label: f.label, list: [] };
    g.list.push(t); groups.set(f.id, g);
  }
  const t = useTemplate();
  const mine = userParts.value.filter(u => u.kind === 'part' && !u.error);
  return <>
    <div class="wiz-tools">
      <label class="srch"><Icon name="search" size={18} /><input placeholder={uiText("Search {1} part types or a part number", templates.value.length)} value={q} aria-label={tr("Search part types")} onInput={e => setQ((e.currentTarget as HTMLInputElement).value)} /></label>
      <button class="btn2 sm" onClick={async () => {
        const f = await pickFile('.bspart,.json');
        if (!f) return;
        try { await importBspartText(await f.text(), f.name); showToast(`Opened ${f.name}: edit it and Save to My parts`); } catch (e) { showToast(`Cannot open ${f.name}: ${errMsg(e)}`); }
      }}>{uiText("Open .bspart…")}</button>
      {mine.length > 0 && <select class="input sm" value="" aria-label={tr("Edit a saved part")} onChange={async e => {
        const id = (e.currentTarget as HTMLSelectElement).value; const it = mine.find(u => u.id === id);
        if (it) { const { editPartInWizard } = await import('./open'); await editPartInWizard(it); }
      }}><option value="">{tr("Edit a saved part…")}</option>{mine.map(u => <option key={u.id} value={u.id}>{u.name}{u.source === 'library' ? " " + uiText("(library, saves a copy)") : ''}</option>)}</select>}
    </div>
    {t && isGeneric(t) && (
      <div class="fgrp"><h4>{uiText("Any device · device type")}</h4>
        <label class="idrow"><span class="nm">{tr("Simulates as")}<sup>*</sup></span>
          <select class="input" value={st.device} aria-label={tr("Device type")} onChange={e => {
            const dev = (e.currentTarget as HTMLSelectElement).value, prev = wiz.value;
            const keep = Object.fromEntries(Object.entries(prev.live).filter(([k]) => liveDefs(resolve({ ...prev, device: dev, live: {} }, t)).some(d => d.key === k)));
            wiz.value = withPins(prev, { ...prev, device: dev, live: keep, identity: { ...prev.identity, variant: '' } }, t, t);
          }}>
            <option value="">{uiText("Choose…")}</option>
            {[...(t.devices ?? [])].sort((a, b) => deviceLabel(a).localeCompare(deviceLabel(b))).map(d => <option key={d} value={d}>{deviceLabel(d)} ({d})</option>)}
          </select>
          <span class="hint"><span>{tr("For parts without a datasheet template (potentiometer, battery, flip-flop, supervisor, transmission line, ...): the part keeps the device's own parameters (step 3).")}</span></span>
        </label>
      </div>
    )}
    {hits.length > 0 && <div class="fgrp"><h4>{tr("In the library")}</h4>
      {hits.map(({ m, t }) => (
        <div class="idrow" key={m.mpn + m.dialect}>
          <span class="nm">{m.mpn}<small>{m.mfr || m.dialect}</small></span>
          <span>{m.mpn} {tr("is a")} {t.label.split(' · ').pop()} {tr("in the library")}{m.desc ? ` (${m.desc})` : ''}.</span>
          <span class="hint"><button class="btn2 sm" onClick={() => startFrom(m, t)}>{tr("Start from it")}</button></span>
        </div>
      ))}
    </div>}
    {order.filter(id => groups.has(id)).map(id => {
      const g = groups.get(id)!;
      return (
        <div class="fgrp" key={id}>
          <h4>{g.label} · {g.list.length}</h4>
          <div class="tpl-grid">
            {g.list.map(t => (
              <button key={t.kind} class={'tpl' + (isChosen(t, st.template) ? ' on' : '')} aria-pressed={isChosen(t, st.template)} onClick={() => chooseTemplate(t)}>
                <PartSym type={t.device || 'subckt'} fallback={TYPE_SYM[t.device] ?? 'ic'} />
                <b>{t.label.split(' · ').pop()}</b>
                <span>{isGeneric(t) ? uiText("{1} device types, their own parameters", t.devices?.length ?? 0) : `${t.fields.length} setting${t.fields.length === 1 ? '' : 's'}, ${t.fields.filter(f => f.required).length} needed${t.variants?.length ? `, ${t.variants.length} variant${t.variants.length === 1 ? '' : 's'}` : ''}`}</span>
              </button>
            ))}
          </div>
        </div>
      );
    })}
    {groups.size === 0 && !hits.length && <div class="empty">{tr("No part type or library part matches “")}{q}”.</div>}
  </>;
}

/* ------------------------------------------------------------ step 2: identity and type options */
function TextField({ label, value, onInput, hint, req, ph, err }: { label: string; value: string; onInput: (v: string) => void; hint: string; req?: boolean; ph?: string; err?: string }) {
  return (
    <label class={'idrow' + (err ? ' haserr' : '')}>
      <span class="nm">{label}{req && <sup>*</sup>}</span>
      <input class={'input' + (err ? ' bad' : '')} value={value} placeholder={ph} aria-label={label} aria-invalid={err ? 'true' : undefined} onInput={e => onInput((e.currentTarget as HTMLInputElement).value)} />
      <span class="hint">{err ? <span class="fmsg err" role="alert">{err}</span> : <span>{hint}</span>}</span>
    </label>
  );
}

const FUNCS = ['not', 'and', 'or', 'nand', 'nor', 'xor'];
const COLORS = ['red', 'green', 'blue', 'yellow', 'white', 'orange', 'amber', 'ir', 'uv'];

function TypeOptions({ t }: { t: Template }) {
  const st = wiz.value;
  const setOpt = (k: 'variant' | 'function' | 'polarity' | 'topology' | 'color', v: string) => {
    const prev = wiz.value;
    wiz.value = withPins(prev, { ...prev, identity: { ...prev.identity, [k]: v } }, t, t);
  };
  const variants = isGeneric(t) ? (CATALOG[st.device]?.variants ?? []).map(v => ({ id: v.id, name: v.name })) : (t.variants ?? []).map(v => ({ id: v, name: CATALOG[t.device]?.variants?.find(x => x.id === v)?.name ?? v.replace(/_/g, ' ') }));
  const rows: preact.JSX.Element[] = [];
  if (variants.length) rows.push(
    <label class="idrow" key="variant"><span class="nm">{tr("Variant")}</span>
      <select class="input" value={st.identity.variant} aria-label={tr("Variant")} onChange={e => setOpt('variant', (e.currentTarget as HTMLSelectElement).value)}>
        <option value="">Type default ({variants[0].name})</option>{variants.map(v => <option key={v.id} value={v.id}>{v.name}</option>)}
      </select>
      <span class="hint"><span>{tr("The device variant: contact form, sensor kind, controller mode, ... It sets the pins the model has (step 4).")}</span></span></label>);
  if (t.kind === 'logic.gate') rows.push(
    <label class="idrow" key="fn"><span class="nm">{tr("Gate function")}<sup>*</sup></span>
      <select class="input" value={st.identity.function} aria-label={tr("Gate function")} onChange={e => setOpt('function', (e.currentTarget as HTMLSelectElement).value)}>
        <option value="">Choose… (NAND until set)</option>{FUNCS.map(f => <option key={f} value={f}>{f.toUpperCase()}</option>)}
      </select><span class="hint"><span>{uiText("One gate of the package. For a quad part, map one gate's pins and mark the others nc.")}</span></span></label>);
  if (t.kind === 'transistor.jfet') rows.push(
    <label class="idrow" key="pol"><span class="nm">{uiText("Channel")}</span>
      <select class="input" value={st.identity.polarity} aria-label={uiText("JFET channel")} onChange={e => setOpt('polarity', (e.currentTarget as HTMLSelectElement).value)}>
        <option value="">{tr("N-channel (default)")}</option><option value="n">{tr("N-channel")}</option><option value="p">P-channel</option>
      </select><span class="hint"><span>{uiText("From the part title (\"N-Channel JFET\").")}</span></span></label>);
  if (t.kind === 'analog.reference') rows.push(
    <label class="idrow" key="top"><span class="nm">{tr("Topology")}</span>
      <select class="input" value={st.identity.topology} aria-label={tr("Reference topology")} onChange={e => setOpt('topology', (e.currentTarget as HTMLSelectElement).value)}>
        <option value="">{tr("Series (default)")}</option><option value="series">{tr("Series (out, gnd)")}</option><option value="shunt">{tr("Shunt (cathode, anode, ref, TL431 style)")}</option>
      </select><span class="hint"><span>{uiText("A shunt reference sits across the load like a Zener.")}</span></span></label>);
  if (t.kind === 'diode.led') rows.push(
    <label class="idrow" key="col"><span class="nm">{tr("Colour")}</span>
      <select class="input" value={st.identity.color} aria-label={tr("LED colour")} onChange={e => setOpt('color', (e.currentTarget as HTMLSelectElement).value)}>
        <option value="">{tr("Red (default)")}</option>{COLORS.map(c => <option key={c} value={c}>{c}</option>)}
      </select><span class="hint"><span>{uiText("The colour the LED glows in the live view.")}</span></span></label>);
  if (!rows.length) return null;
  return <div class="fgrp"><h4>{tr("Type options")}</h4>{rows}</div>;
}

function StepIdentity({ t }: { t: Template }) {
  const id = wiz.value.identity;
  const set = (k: keyof typeof id) => (v: string) => patch({ identity: { ...wiz.value.identity, [k]: v } });
  const mine = userParts.value.find(u => u.source === 'user' && u.kind === 'part' && u.name.trim().toLowerCase() === id.mpn.trim().toLowerCase() && u.id !== wiz.value.editing?.id);
  return <>
    <div class="fgrp"><h4>{uiText("Identity")}</h4>
      <TextField label={tr("Part number (MPN)")} req value={id.mpn} onInput={set('mpn')} ph="AP2112K-3.3TRG1" err={id.mpn.trim() ? undefined : 'Required: the part is saved and placed under this number.'}
        hint={mine ? uiText("My parts already has {1} ({2}). Saving asks before replacing it.", mine.name, mine.file) : uiText("Full orderable part number from the ordering information table, including the voltage option and package suffix.")} />
      <TextField label={tr("Manufacturer")} value={id.manufacturer} onInput={set('manufacturer')} ph="Diodes Incorporated" hint={tr("Company name as printed on the datasheet cover.")} />
      <TextField label={tr("Family")} value={id.family} onInput={set('family')} ph="AP2112" hint={tr("Series name shared by all voltage and package options.")} />
      <TextField label={tr("Description")} value={id.description} onInput={set('description')} ph="600 mA CMOS LDO, 3.3 V, SOT-23-5" hint={tr("One line: what it is, the key ratings and the package. Library search finds it.")} />
      <TextField label="Datasheet URL" value={id.datasheetUrl} onInput={set('datasheetUrl')} ph="https://…" hint={tr("Link to the manufacturer PDF. It is stored in provenance so anyone can check the numbers.")}
        err={id.datasheetUrl.trim() && !/^(https?:\/\/|file:)/i.test(id.datasheetUrl.trim()) ? 'Start the link with https://' : undefined} />
      <label class="idrow">
        <span class="nm">{tr("Datasheet file")}</span>
        {D.isDesktop()
          // desktop: the path, so the PDF can be found again; the webview's file input only knows the name
          ? <span class="wiz-pick"><input class="input" value={id.datasheetFile} placeholder={uiText("AP2112.pdf")} aria-label={tr("Datasheet file")} onInput={e => set('datasheetFile')((e.currentTarget as HTMLInputElement).value)} /><button class="btn2 sm" onClick={async e => { e.preventDefault(); const p = await D.pickFile('Datasheet', [{ name: 'PDF', extensions: ['pdf'] }]); if (p) set('datasheetFile')(p); }}>{tr("Browse…")}</button></span>
          : <input class="input" type="file" accept=".pdf" aria-label="Attach datasheet PDF" onChange={e => { const f = (e.currentTarget as HTMLInputElement).files?.[0]; if (f) set('datasheetFile')(f.name); }} />}
        <span class="hint"><span>{id.datasheetFile ? uiText("Attached: {1}", id.datasheetFile) : uiText("Optional. The file name is recorded. Keep the PDF next to the .bspart.")}</span></span>
      </label>
    </div>
    <TypeOptions t={t} />
  </>;
}

/* ------------------------------------------------------------ step 4: pins, package, symbol */
function SymbolCard({ t, r }: { t: Template; r: Resolved }) {
  const st = wiz.value;
  const sym = st.symbol;
  const [kicad, setKicad] = useState<{ text: string; names: string[] } | null>(null);
  const svg = useMemo(() => {
    try { return sym ? symbolDocSvg(sym, { width: 160, height: 112 }) : r.type ? symbolSvg(r.type, r.variant, { width: 160, height: 112, params: r.draft?.p }) : ''; } catch { return ''; }
  }, [sym, r.type, r.variant]);
  const sync = symbolSync(sym, st.pkg.pins, r.pins);
  const lib = useMemo(() => registeredSymbols().filter(s => s.pins?.length).sort((a, b) => String(a.name || a.id).localeCompare(String(b.name || b.id))), [userParts.value]);
  return (
    <div class="fgrp"><h4>{uiText("Symbol")}</h4>
      <div class="symrow">
        <span class="wiz-sym-img lg" role="img" aria-label={sym ? uiText("Custom symbol {1}", sym.name || sym.id) : uiText("Built-in symbol of the {1}", deviceLabel(r.type ?? t.device))} dangerouslySetInnerHTML={{ __html: svg }} />
        <div class="symside">
          <p class="wiz-p">{sym ? <>{tr("Custom symbol")} <b>{sym.name || sym.id}</b>, {sym.pins.length}{" " + uiText("pins.") + " "}{sync.inSync ? uiText("Same pin numbers and names as the pin table.") : <span class="badtxt">{tr("Not in step with the pin table.")}</span>}</>
            : <>{tr("Built-in symbol of the")} <b>{deviceLabel(r.type ?? t.device)}</b>{uiText(": its pins are the device pins on the right. Draw your own to show the package pins.")}</>}</p>
          <div class="wiz-sym-btns">
            <button class="btn2 sm" onClick={() => { editWizardSymbol(); }}>{sym ? uiText("Edit symbol…") : uiText("Draw symbol…")}</button>
            {lib.length > 0 && <select class="input sm" value="" aria-label={tr("Use a library symbol")} onChange={e => { const s = lib.find(x => x.id === (e.currentTarget as HTMLSelectElement).value); if (s) adoptSymbol(s, `Library symbol ${s.name || s.id} attached`); }}>
              <option value="">{tr("Library symbol…")}</option>{lib.map(s => <option key={s.id} value={s.id}>{s.name || s.id} ({s.pins.length} {tr("pins)")}</option>)}
            </select>}
            <button class="btn2 sm" onClick={async () => {
              const f = await pickFile('.kicad_sym');
              if (!f) return;
              try { const text = await f.text(); const names = importKicadSymbolText(text); if (names.length > 1) setKicad({ text, names }); } catch (e) { showToast(`Cannot import ${f.name}: ${errMsg(e)}`); }
            }}>{uiText("Import KiCad symbol…")}</button>
            {kicad && <select class="input sm" aria-label={tr("Symbol from the KiCad library")} onChange={e => { try { importKicadSymbolText(kicad.text, (e.currentTarget as HTMLSelectElement).value); } catch (x) { showToast(errMsg(x)); } }}>
              {kicad.names.map(n => <option key={n} value={n}>{n}</option>)}
            </select>}
            {sym && !sync.inSync && <button class="btn2 sm pri" onClick={() => { patch({ symbol: syncSymbol(sym, wiz.value.pkg.pins, wiz.value.identity.family || wiz.value.identity.mpn, r.pins) }); showToast('Symbol pins now match the pin table'); }}>{uiText("Sync symbol")}</button>}
            {sym && <button class="btn2 sm" onClick={() => patch({ symbol: null })}>{tr("Use built-in")}</button>}
          </div>
          {sym && !sync.inSync && <p class="fmsg err">{[
            sync.missingOnSymbol.length ? `pin ${sync.missingOnSymbol.join(', ')} not on the symbol` : '',
            sync.missingInTable.length ? `symbol pin ${sync.missingInTable.join(', ')} not in the pin table` : '',
            sync.renamed.length ? `pin ${sync.renamed.join(', ')} named differently` : '',
          ].filter(Boolean).join('; ')}.</p>}
        </div>
      </div>
    </div>
  );
}

function StepPins({ t, r }: { t: Template; r: Resolved }) {
  const pk = wiz.value.pkg;
  const [count, setCount] = useState('');
  const [armReset, setArmReset] = useState(false);
  const setPins = (pins: PinRow[]) => patch({ pkg: { ...wiz.value.pkg, pins } });
  const dev = r.pins;
  // a device with a pin called nc (a relay's normally-closed contact) has it once: there it is the contact, not "not connected"
  const funcs = [...dev, ...(dev.includes('nc') ? [] : ['nc']), 'other'];
  const nums = pk.pins.map(p => p.number.trim());
  const pre = findPackage(pk.name);
  const offered = packagesFor(t.kind, r.type ?? wiz.value.device, templates.value);
  const groups = [...new Set(offered.map(p => p.group))];
  // a package saved earlier stays visible even when this kind of part doesn't offer it; the Check step warns about it
  const offList = !!pre && !offered.some(p => p.name === pre.name);
  const applyPreset = (p: PkgPreset) => {
    const cur = wiz.value.pkg.pins;
    patch({ pkg: { ...wiz.value.pkg, name: p.name, mounting: p.mounting, pins: cur.length < p.pins ? resizePins(cur, p.pins) : cur } });
  };
  return <>
    <div class="fgrp"><h4>{uiText("Package")}</h4>
      <label class="idrow"><span class="nm">{uiText("Common package")}</span>
        <select class="input" value={pre?.name ?? ''} aria-label={tr("Common package")} onChange={e => { const p = PACKAGES.find(x => x.name === (e.currentTarget as HTMLSelectElement).value); if (p) applyPreset(p); }}>
          <option value="">{offered.length ? uiText("Pick one to fill name, mounting and pin count…") : uiText("No common packages for this part: type the name below")}</option>
          {groups.map(g => <optgroup key={g} label={g}>{offered.filter(p => p.group === g).map(p => <option key={p.name} value={p.name}>{p.name} · {p.pins} pins</option>)}</optgroup>)}
          {offList && pre && <option value={pre.name}>{pre.name} · not usual for this part</option>}
        </select>
        <span class="hint"><span>{offList && pre ? uiText("{1} is not a usual package for this kind of part. Pick another, or keep it if the datasheet really says so.", pre.name) : pre ? `${pre.name}: ${pre.pins} pins, ${pre.mounting === 'smd' ? 'surface mount' : 'through hole'}${pre.note ? `, ${pre.note}` : ''}.` : uiText("Or type any package name below.")}</span></span></label>
      <label class="idrow"><span class="nm">{tr("Package name")}</span><input class="input" value={pk.name} placeholder="SOT-23-5" aria-label={tr("Package name")} onInput={e => patch({ pkg: { ...pk, name: (e.currentTarget as HTMLInputElement).value } })} /><span class="hint"><span>{tr("Package outline name from the ordering information or the mechanical drawing.")}</span></span></label>
      <label class="idrow"><span class="nm">{uiText("Mounting")}</span>
        <select class="input" value={pk.mounting} aria-label={tr("Mounting")} onChange={e => patch({ pkg: { ...pk, mounting: (e.currentTarget as HTMLSelectElement).value as Mounting } })}><option value="smd">{tr("Surface mount")}</option><option value="tht">{tr("Through hole")}</option><option value="chassis">{tr("Chassis (screw, panel)")}</option><option value="module">Module / board</option></select>
        <span class="hint"><span>{uiText("How the package attaches to the board.")}</span></span></label>
      {pre && pk.pins.length > pre.pins && <p class="fmsg err">{pre.name} {tr("has")} {pre.pins} {tr("pins but the table has")} {pk.pins.length}. <button class="btn2 sm" onClick={() => setPins(pk.pins.slice(0, pre.pins))}>{tr("Remove the last")} {pk.pins.length - pre.pins}</button></p>}
    </div>
    <div class="fgrp"><h4>{uiText("Pins · map each package pin to a pin of the") + " "}{deviceLabel(r.type ?? t.device)} {tr("model")}</h4>
      <div class="devmap" aria-label={tr("Device pins")}>
        {dev.length ? dev.map(d => { const m = pk.pins.filter(p => normPin(p.function) === d).map(p => p.number || '?'); return <span key={d} class={'chip' + (m.length ? '' : ' miss')}><b>{d}</b> → {m.length ? m.join(', ') : uiText("no pin")}</span>; })
          : <span class="muted">{r.error ? uiText("Model pins unknown: {1}", r.error) : uiText("This model has no pins to map.")}</span>}
      </div>
      <div class="prow hd"><span>{uiText("Pin number")}</span><span>{uiText("Name on datasheet")}</span><span>{uiText("Function (device pin)")}</span><span /></div>
      {pk.pins.map((p, i) => {
        const n = p.number.trim();
        const err = !n ? 'no number' : nums.indexOf(n) !== i ? `pin ${n} is used twice` : '';
        const fl = normPin(p.function);
        return (
          <Fragment key={i}>
            <div class={'prow' + (err ? ' haserr' : '')}>
              <input class={'input' + (err ? ' bad' : '')} value={p.number} aria-label={uiText("Pin {1} number", i + 1)} aria-invalid={err ? 'true' : undefined} onInput={e => setPins(pk.pins.map((x, j) => j === i ? { ...x, number: (e.currentTarget as HTMLInputElement).value } : x))} />
              <input class="input" value={p.name} aria-label={uiText("Pin {1} name", i + 1)} onInput={e => setPins(pk.pins.map((x, j) => j === i ? { ...x, name: (e.currentTarget as HTMLInputElement).value } : x))} />
              <select class={'input' + (!p.function ? ' warnb' : '')} value={funcs.includes(fl) ? fl : p.function} aria-label={uiText("Pin {1} function", i + 1)} onChange={e => setPins(pk.pins.map((x, j) => j === i ? { ...x, function: (e.currentTarget as HTMLSelectElement).value } : x))}>
                <option value="">{uiText("Unassigned")}</option>
                {funcs.map(f => <option key={f} value={f}>{f === 'nc' && !dev.includes('nc') ? uiText("nc (not connected)") : f === 'other' ? uiText("other (not in the model)") : f}</option>)}
                {p.function && !funcs.includes(fl) && <option value={p.function}>{p.function} (not a model pin)</option>}
              </select>
              <button class="btn2 sm" aria-label={uiText("Remove pin {1}", p.number || i + 1)} onClick={() => setPins(pk.pins.filter((_, j) => j !== i))}>{tr("Remove")}</button>
            </div>
            {err && <div class="fsub"><span class="fmsg err" role="alert">{tr("Pin row")} {i + 1}: {err}</span></div>}
          </Fragment>
        );
      })}
      <div class="pinbar">
        <button class="btn2 sm" onClick={() => setPins([...pk.pins, { number: nextNumber(pk.pins), name: '', function: '' }])}>{uiText("+ Add pin")}</button>
        <label class="cnt"><span>{tr("Pin count")}</span><input class="fin sm" value={count} placeholder={String(pk.pins.length)} aria-label={tr("Pin count")} onInput={e => setCount((e.currentTarget as HTMLInputElement).value)} /></label>
        <button class="btn2 sm" disabled={!/^\d+$/.test(count.trim()) || Number(count) > 1024} onClick={() => { setPins(resizePins(pk.pins, Number(count))); setCount(''); }}>{tr("Set")}</button>
        <button class="btn2 sm" disabled={!dev.length} title="Give unassigned pins a function from their datasheet names (VIN -> in, GND -> gnd, NC -> nc)" onClick={() => setPins(autoAssign(pk.pins, dev))}>{tr("Auto-assign functions")}</button>
        <button class={'btn2 sm' + (armReset ? ' danger' : '')} disabled={!dev.length} onClick={() => { if (!armReset) { setArmReset(true); setTimeout(() => setArmReset(false), 4000); return; } setArmReset(false); setPins(defaultPins(wiz.value, t)); }}>{armReset ? uiText("Press again to reset") : uiText("One pin per device pin")}</button>
      </div>
      <p class="wiz-p">Several package pins may share a function (four source pins of an SO-8 MOSFET): they are tied together in the model. Power pins are pins like any other (v+, vcc, gnd). One part is one unit: for a dual op-amp or a quad gate, map one unit and mark the other unit's pins nc.</p>
    </div>
    <SymbolCard t={t} r={r} />
    <FieldTable t={t} fields={t.fields.filter(f => sectionOf(f.group) === 'package')} />
  </>;
}

/* ------------------------------------------------------------ step 6: model and verify */
function VerifyCard({ t }: { t: Template }) {
  const [res, setRes] = useState<VerifyResult | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <div class="fgrp"><h4>{uiText("Verify")}</h4>
      <p class="wiz-p">{tr("Runs the part as it will be placed in a small test circuit for its type (forward current for a diode, R")}<sub>DS(on)</sub> {tr("at V")}<sub>GS</sub>{" " + uiText("for a MOSFET, h")}<sub>FE</sub> {tr("for a transistor, a follower for an op-amp, a loaded regulator, ...) and compares the result with your datasheet values.")}</p>
      <button class="btn2 pri" disabled={busy} onClick={async () => { setBusy(true); try { setRes(await verifyPart(buildBspart(wiz.value, t))); } finally { setBusy(false); } }}>{busy ? uiText("Running…") : uiText("Run the test circuit")}</button>
      {res && <div class={'verify' + (res.ok ? ' ok' : ' warn')} aria-live="polite">
        <b>{res.title}</b>
        {res.error && <p class="fmsg err">{res.error}</p>}
        {res.lines.map((l, i) => <div key={i} class={'vline ' + l.status}><i />{l.label}<span>{l.measured}{l.expected ? uiText(" (datasheet {1})", l.expected) : ''}</span></div>)}
        {!res.error && <p class="wiz-p">{res.ok ? uiText("The model matches the datasheet values.") : uiText("A value is off by more than the tolerance: check the field and its test condition, or tune the model parameter above.")}</p>}
      </div>}
    </div>
  );
}

function StepModel({ t, r }: { t: Template; r: Resolved }) {
  const st = wiz.value;
  const sp = st.spice;
  const set = (p: Partial<typeof sp>) => patch({ spice: { ...wiz.value.spice, ...p } });
  const fitted = useMemo(() => resolve({ ...st, live: {} }, t), [st, t]);
  const pinNums = st.pkg.pins.map(p => p.number.trim()).filter(Boolean);
  return <>
    <div class="fgrp"><h4>{uiText("Live model")}</h4>
      <p class="wiz-p">{uiText("The live view and Simulate use the") + " "}<b>{deviceLabel(r.type ?? t.device)}</b> {tr("model")}{r.variant ? <>{" " + uiText("(variant") + " "}<b>{r.variant}</b>)</> : null}{uiText(", fitted from your datasheet fields.") + " "}{r.error ? <span class="badtxt">{r.error}</span> : null}</p>
    </div>
    {!isGeneric(t) && <ParamTable r={r} fitted={fitted} title={tr("Model parameters")} intro="What the simulation uses, from your datasheet fields (or the model default). Type a value to override one, for example to match a curve. It is saved in model.live.p. The inspector shows the same parameters." />}
    <VerifyCard t={t} />
    <div class="fgrp"><h4>{uiText("Vendor SPICE model (optional, used by Simulate)")}</h4>
      {IS_WEB_APP && <p class="wiz-p muted" data-web-spice-note>{tr("In the web app the file is read here only for its subcircuit names and nodes. Its text is not stored, and Simulate does not run it in the browser: the live view and Simulate use the model fitted from your datasheet fields above. The part keeps the file name, so the desktop app can run the vendor model.")}</p>}
      <label class="idrow"><span class="nm">{uiText("Model file")}</span>
        <span class="wiz-pick"><input class="input" value={sp.file} placeholder={uiText("vendor/AP2112.lib")} aria-label={tr("SPICE model file")} onInput={e => set({ file: (e.currentTarget as HTMLInputElement).value })} />
          <button class="btn2 sm" onClick={async e => {
            e.preventDefault();
            const f = await pickFile('.lib,.mod,.sub,.subckt,.cir,.sp,.spi,.txt,.ckt');
            if (f) { try { attachSpiceText(f.name, await f.text()); } catch (x) { showToast(`Cannot read ${f.name}: ${errMsg(x)}`); } }
          }}>{uiText("Attach…")}</button>
          {sp.file && <button class="btn2 sm" onClick={e => { e.preventDefault(); patch({ spice: emptySpice() }); }}>{tr("Remove")}</button>}
        </span>
        <span class="hint"><span>{uiText("Path relative to the .bspart file. Attach reads the .SUBCKT lines so the nodes can be mapped to pins.")}</span></span></label>
      {sp.file && <>
        <label class="idrow"><span class="nm">{uiText("Subcircuit")}</span>
          {sp.found.length > 1
            ? <select class="input" value={sp.subckt} aria-label={tr("Subcircuit name")} onChange={e => { const f = sp.found.find(x => x.name === (e.currentTarget as HTMLSelectElement).value); if (f) set({ subckt: f.name, nodes: f.nodes, pins: mapNodes(f.nodes, st.pkg.pins) }); }}>{sp.found.map(f => <option key={f.name} value={f.name}>{f.name} ({f.nodes.length} {tr("nodes)")}</option>)}</select>
            : <input class="input" value={sp.subckt} placeholder={uiText("AP2112K-3.3")} aria-label={tr("Subcircuit name")} onInput={e => set({ subckt: (e.currentTarget as HTMLInputElement).value })} />}
          <span class="hint"><span>{uiText("The name after .SUBCKT in the model file.")}</span></span></label>
        <label class="idrow"><span class="nm">{uiText("Dialect")}</span><select class="input" value={sp.dialect} aria-label={uiText("SPICE dialect")} onChange={e => set({ dialect: (e.currentTarget as HTMLSelectElement).value as typeof sp.dialect })}>{['spice3', 'pspice', 'ltspice', 'hspice'].map(d => <option key={d}>{d}</option>)}</select><span class="hint"><span>Which simulator the file was written for. BetterSPICE converts it.</span></span></label>
        <label class="idrow"><span class="nm">{tr("Encrypted")}</span><select class="input" value={sp.encrypted ? 'yes' : 'no'} aria-label={tr("Encrypted model")} onChange={e => set({ encrypted: (e.currentTarget as HTMLSelectElement).value === 'yes' })}><option value="no">{uiText("No")}</option><option value="yes">{tr("Yes")}</option></select><span class="hint"><span>{tr("Encrypted files cannot be converted, so Simulate uses the live model and says so.")}</span></span></label>
        {IS_WEB_APP && sp.encrypted && <p class="fmsg err" role="alert" data-web-encrypted>{MSG_ENCRYPTED}</p>}
        <div class="prow hd"><span>{uiText("Node")}</span><span>{uiText("Subcircuit node")}</span><span>{uiText("Package pin")}</span><span /></div>
        {(sp.nodes.length ? sp.nodes : sp.pins.map((_, i) => `node ${i + 1}`)).map((n, i) => (
          <div class="prow" key={i}>
            <span class="muted">{i + 1}</span><span><b>{n}</b></span>
            <select class={'input' + (sp.pins[i] ? '' : ' warnb')} value={sp.pins[i] ?? ''} aria-label={uiText("Package pin for node {1}", n)} onChange={e => { const pins = [...wiz.value.spice.pins]; while (pins.length <= i) pins.push(''); pins[i] = (e.currentTarget as HTMLSelectElement).value; set({ pins }); }}>
              <option value="">{tr("Not mapped")}</option>{st.pkg.pins.filter(p => p.number.trim()).map(p => <option key={p.number} value={p.number.trim()}>{p.number}{p.name ? ` ${p.name}` : ''}</option>)}
            </select><span />
          </div>
        ))}
        {!sp.nodes.length && <button class="btn2 sm addpin" onClick={() => set({ pins: [...sp.pins, ''] })}>{uiText("+ Add node")}</button>}
        {pinNums.length === 0 && <p class="fmsg err">{tr("Add package pins on step 4 to map the nodes.")}</p>}
      </>}
    </div>
  </>;
}

/* ------------------------------------------------------------ step 6: datasheet curves */
function StepCurves({ t, r }: { t: Template; r: Resolved }) {
  const list = t.curves ?? [];
  if (!list.length) return <div class="fgrp"><h4>{tr("Datasheet curves")}</h4><p class="wiz-p">{tr("This part type has no datasheet graphs to enter. Nothing is needed here: go on to the model.")}</p></div>;
  return <>
    <div class="pdf"><span>{tr("Each graph is a list of x and y points. Paste a table from the PDF, type the rows, or digitize a screenshot of the graph. Curves are optional and are saved with the part. Where the model has parameters for a curve, Fit to the model fills them.")}</span></div>
    {list.map(c => <CurveEditor key={c.key} c={c} t={t} r={r} />)}
  </>;
}

/* ------------------------------------------------------------ step 7: save */
async function savePart(name: string, json: string) {
  try {
    if (D.isDesktop()) {
      const path = await D.saveFile(json + '\n', null, name, [{ name: 'BetterSPICE part', extensions: ['bspart'] }]);
      if (!path) return;
      logActivity('user', `Saved part ${path}`); showToast(uiText("Saved {1}", path.split(/[\\/]/).pop()));
      return;
    }
    downloadText(name, json + '\n'); logActivity('user', `Saved part ${name}`); showToast(uiText("Saved {1}", name));
  } catch (e) { showToast(uiText("Could not save {1}: {2}", name, errMsg(e))); }
}

/** Save to My parts: replaces the part being edited (a new part number renames its file), asks before replacing
 *  another part with the same number (`confirmed`). Returns the saved item, or null with a message shown. */
export async function saveToMyParts(json: string, confirmed = false): Promise<UserPart | 'confirm' | null> {
  const st = wiz.value;
  const bs = JSON.parse(json);
  const mpn = String(bs.identity?.mpn ?? '').trim();
  const other = userParts.peek().find(u => u.source === 'user' && u.kind === 'part' && u.name.trim().toLowerCase() === mpn.toLowerCase() && u.id !== st.editing?.id);
  if (other && !confirmed) return 'confirm';
  try {
    const it = await saveUserPart(bs);
    // renamed: the old file goes (it is the same part under its old number)
    if (st.editing && st.editing.id !== it.id && userParts.peek().some(u => u.id === st.editing!.id)) await removeUserItem(st.editing.id);
    const renamed = st.editing && st.editing.mpn && st.editing.mpn !== it.name ? st.editing.mpn : null;
    patch({ editing: { id: it.id, file: it.file, mpn: it.name }, orig: bs });
    logActivity('user', `Saved part ${it.file} to My parts`);
    showToast(renamed ? `Renamed ${renamed} to ${it.name} in My parts` : uiText("Saved {1} to My parts", it.name), 6000, { kind: 'ok', action: { label: 'Place now', run: () => { closeDialog(); placeLibraryItem(it); } } });
    return it;
  } catch (e) { showToast(uiText("Could not save to My parts: {1}", errMsg(e))); return null; }
}

function StepSave({ json, name, errors, checks }: { json: string; name: string; errors: number; checks: ReturnType<typeof runChecks> }) {
  const st = wiz.value;
  const [armReset, setArmReset] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  const mpn = st.identity.mpn.trim();
  const other = userParts.value.find(u => u.source === 'user' && u.kind === 'part' && u.name.trim().toLowerCase() === mpn.toLowerCase() && u.id !== st.editing?.id);
  const loads = checks.some(c => c.text.startsWith('Loads back'));
  const doSave = async (ok: boolean) => {
    const r = await saveToMyParts(json, ok);
    if (r === 'confirm') { setConfirm(true); return; }
    setConfirm(false);
    if (r) setSaved(r.file);
  };
  return (
    <div class="fgrp"><h4>{uiText("Save")}</h4>
      {st.editing && <p class="wiz-p">{tr("Editing")} <b>{st.editing.mpn}</b> {tr("from My parts (")}{st.editing.file}). {st.editing.mpn !== mpn && mpn ? <>{tr("Saving renames it to")} <b>{mpn}</b>.</> : uiText("Saving replaces it.")}</p>}
      <p class="wiz-p">{tr("The part is written as")} <b>{name}</b>{" " + uiText("(BetterSPICE part standard 1.0).") + " "}<b>{tr("Save to My parts")}</b> {tr("puts it in the library at once, where search finds it with its symbol. The file can go in")} <b>{uiText("parts/library/")}</b> {tr("or next to your circuit.")}</p>
      {errors > 0 ? <p class="wiz-p badtxt">{errors} {tr("check")}{errors > 1 ? 's' : ''} {tr("still fail")}{errors > 1 ? '' : 's'}{" " + uiText("(see Checks, and click one to go to its step). My parts takes only a part that passes, but a draft file can still be downloaded.")}</p>
        : <p class="wiz-p">{loads ? uiText("Every check passes and the part loads back exactly as saved.") : uiText("Every check passes.")}</p>}
      {other && !confirm && <p class="wiz-p">{tr("My parts already has")} <b>{other.name}</b> ({other.file}{uiText("), and saving asks before replacing it.")}</p>}
      {confirm && other && <p class="fmsg err" role="alert">{tr("Replace")} {other.name} ({other.file}{uiText(") in My parts with this part?") + " "}<button class="btn2 sm danger" onClick={() => doSave(true)}>{tr("Replace")}</button> <button class="btn2 sm" onClick={() => setConfirm(false)}>{tr("Cancel")}</button></p>}
      <div class="save-row">
        <button class="btn2 pri" disabled={errors > 0} title={errors ? uiText("Fix the failing checks first") : undefined} onClick={() => doSave(false)}>{st.editing ? uiText("Save changes to My parts") : uiText("Save to My parts")}</button>
        <button class="btn2" onClick={() => savePart(name, json)}>{errors ? uiText("Download draft") + " " : D.isDesktop() ? uiText("Save file") + " " : uiText("Download") + " "}{name}</button>
        <button class="btn2" onClick={() => { navigator.clipboard?.writeText(json).then(() => showToast('Copied JSON')).catch(() => showToast('Clipboard not available')); }}>{uiText("Copy JSON")}</button>
        <button class={'btn2' + (armReset ? ' danger' : '')} title={armReset ? uiText("Press again to clear every field") : uiText("Clear every field and start a new part")}
          onClick={() => { if (!armReset) { setArmReset(true); setTimeout(() => setArmReset(false), 4000); return; } setArmReset(false); resetWizard(); }}>{armReset ? uiText("Press again to clear") : uiText("Start a new part")}</button>
      </div>
      {saved && <p class="wiz-p">{tr("Saved as")} <b>{saved}</b>. <button class="btn2 sm" onClick={() => { const it = userParts.peek().find(u => u.file === saved && u.source === 'user'); if (it) { closeDialog(); placeLibraryItem(it); } }}>{tr("Place it now")}</button></p>}
    </div>
  );
}

/* ------------------------------------------------------------ side cards */
function DropoutPreview({ t }: { t: Template }) {
  const st = wiz.value;
  const f = (k: string) => t.fields.find(x => x.key === k);
  const vout = (f('vout') && (fieldNumbers(f('vout')!, st).typ ?? fieldNumbers(f('vout')!, st).max)) ?? 3.3;
  const vdo = (f('vdo') && (fieldNumbers(f('vdo')!, st).typ ?? fieldNumbers(f('vdo')!, st).max)) ?? 0.25;
  const vinMax = Math.max((f('vin') && fieldNumbers(f('vin')!, st).max) ?? 6, vout + vdo + 0.1);
  const X = (v: number) => 40 + (v / vinMax) * 380, Y = (v: number) => 130 - (v / (vout * 1.2 || 1)) * 110;
  const knee = vout + vdo;
  const d = `M${X(0)} ${Y(0)} L${X(knee * 0.9)} ${Y(vout * 0.85)} L${X(knee)} ${Y(vout)} L${X(vinMax)} ${Y(vout)}`;
  return (
    <div class="card"><h5>{tr("Dropout preview")} <span>{uiText("V_OUT vs V_IN")}</span></h5>
      <svg viewBox="0 0 430 150" role="img" aria-label={tr("Dropout preview")}>
        <path d="M40 20 L420 20 M40 75 L420 75 M40 130 L420 130 M40 20 L40 130" stroke="var(--rule)" fill="none" />
        <text x="34" y="24" text-anchor="end" class="ax">{eng(vout * 1.2, 'V')}</text><text x="34" y="134" text-anchor="end" class="ax">0</text>
        <text x="40" y="146" class="ax">0 V</text><text x="420" y="146" text-anchor="end" class="ax">{eng(vinMax, 'V')}</text>
        <path d={d} fill="none" stroke="var(--accent)" stroke-width="2" />
        <path d={`M${X(knee)} 20 L${X(knee)} 130`} stroke="var(--muted)" stroke-dasharray="3 3" />
        <text x={Math.min(X(knee) + 6, 330)} y="34" class="lbl">V_DO {eng(vdo, 'V')}</text>
      </svg>
    </div>
  );
}

function JsonPreview({ json, name }: { json: string; name: string }) {
  const lines = json.split('\n');
  return (
    <div class="card"><h5>{name} <span>{uiText("BetterSPICE part standard 1.0")}</span></h5>
      <pre class="code">{lines.map((ln, i) => {
        const m = /^(\s*)"([^"]+)":(.*)$/.exec(ln);
        return <div key={i}>{m ? <>{m[1]}<b>{m[2]}</b>:<i>{m[3]}</i></> : ln}</div>;
      })}</pre>
    </div>
  );
}

/* ------------------------------------------------------------ dialog */
export function PartWizard() {
  useEffect(() => { loadTemplates(); loadTaxonomy(); }, []);
  // Ctrl+Z and Ctrl+Shift+Z / Ctrl+Y undo and redo the draft while no text box has the focus (a text box keeps its own undo)
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k !== 'z' && k !== 'y') return;
      const tg = e.target as HTMLElement | null;
      if (tg && (/^(TEXTAREA|SELECT)$/.test(tg.tagName) || (tg.tagName === 'INPUT' && !['checkbox', 'radio', 'button', 'file'].includes((tg as HTMLInputElement).type)) || tg.isContentEditable)) return;
      e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
      if (k === 'y' || e.shiftKey) redo(); else undo();
    };
    document.addEventListener('keydown', h, true);
    return () => document.removeEventListener('keydown', h, true);
  }, []);
  const st = wiz.value;
  const t = useTemplate();
  const obj = useMemo(() => buildBspart(st, t), [st, t]);
  const json = useMemo(() => toJson(obj), [obj]);
  const checks = useMemo(() => runChecks(st, t), [st, t]);
  const r = useMemo(() => resolve(st, t), [st, t]);
  const errors = checks.filter(c => c.level === 'error').length;
  const errSteps = stepErrors(checks);
  const name = fileName(st);
  const fields = t?.fields ?? [];
  const filled = fields.filter(f => isFilled(f, st)).length;
  const stepDone = (i: number) => i < st.step && !errSteps.has(i);
  const go = (i: number) => patch({ step: Math.max(0, Math.min(STEPS.length - 1, i)), focus: null });
  const canNext = st.step !== 0 || (!!t && !(isGeneric(t) && !st.device));
  const elec = fields.filter(f => sectionOf(f.group) === 'electrical' || sectionOf(f.group) === 'noise');
  const therm = fields.filter(f => sectionOf(f.group) === 'thermal');
  const here = checks.filter(c => c.level === 'error' && c.step === st.step).length;
  const fittedGeneric = useMemo(() => (t && isGeneric(t) ? resolve({ ...st, live: {} }, t) : r), [st, t, r]);

  return (
    <div class="backdrop" onMouseDown={e => { if (e.target === e.currentTarget) closeDialog(); }}>
      <div class="dlg wiz" role="dialog" aria-label={tr("Part wizard")}>
        <div class="dlg-h">
          <h2>{st.editing ? uiText("Edit part · {1}", st.editing.mpn) : st.orig ? uiText("Edit part (copy)") : uiText("New part")}</h2>
          <span class="pill">{tr("Type")} <b>{t ? (isGeneric(t) && st.device ? uiText("Any device · {1}", deviceLabel(st.device)) : t.label) : uiText("not chosen")}</b></span>
          <span class="pill">{uiText("Writes") + " "}<b>{name}</b></span>
          <span class="wiz-undo">
            <button class="btn2 sm" disabled={!history.value.undo} title={tr("Undo the last change (Ctrl+Z when no text box is focused)")} onClick={() => undo()}>{tr("Undo")}</button>
            <button class="btn2 sm" disabled={!history.value.redo} title={tr("Redo (Ctrl+Shift+Z)")} onClick={() => redo()}>{tr("Redo")}</button>
          </span>
          <span class="x">{uiText("Esc to close · progress is saved")}</span>
        </div>
        <div class="steps" role="tablist">
          {STEPS.map((s, i) => (
            <button key={s} role="tab" aria-selected={i === st.step} class={'step' + (i === st.step ? ' on' : stepDone(i) ? ' done' : '') + (errSteps.has(i) && i < st.step ? ' err' : '')} disabled={i > 0 && !t} onClick={() => go(i)}
              title={errSteps.has(i) ? uiText("This step has a problem (see Checks)") : undefined}>
              <i>{errSteps.has(i) && i < st.step ? '!' : stepDone(i) && i !== st.step ? '✓' : i + 1}</i>{s}
            </button>
          ))}
        </div>
        <div class="wiz-b">
          <div class="wiz-form">
            {st.step >= 2 && st.step <= 4 && t && !isGeneric(t) && (
              <div class="pdf">
                <span>{st.identity.datasheetFile ? <><b>{st.identity.datasheetFile}</b>{" " + uiText("attached ·") + " "}</> : null}{uiText("each field names the table, row and conditions to read. Type values with prefixes (4.7k, 10m, 2.2u)")}</span>
                <span class="pill"><i class={filled ? '' : 'off'} />{filled} {tr("of")} {fields.length} {tr("filled")}</span>
              </div>
            )}
            {st.step === 0 && <StepType />}
            {st.step === 1 && t && <StepIdentity t={t} />}
            {st.step === 2 && t && (isGeneric(t)
              ? <ParamTable r={r} fitted={fittedGeneric} title={`${deviceLabel(st.device)} parameters`} intro="An Any-device part keeps the device's own parameters (the inspector's fields). Type the values from the datasheet. Empty fields keep the model default." />
              : <FieldTable t={t} fields={elec} />)}
            {st.step === 3 && t && <StepPins t={t} r={r} />}
            {st.step === 4 && <FieldTable t={t} fields={therm} />}
            {st.step === STEP.curves && t && <StepCurves t={t} r={r} />}
            {st.step === STEP.model && t && <StepModel t={t} r={r} />}
            {st.step === STEP.save && <StepSave json={json} name={name} errors={errors} checks={checks} />}
          </div>
          <div class="wiz-side">
            {t?.kind === 'regulator.ldo' && <DropoutPreview t={t} />}
            <div class="card"><h5>{tr("Checks")} <span>{uiText("run as you type ·") + " "}{errors ? uiText("{1} to fix", errors) : uiText("all pass")}</span></h5>
              <div class="check">
                {checks.map((c, i) => <Fragment key={i}><i class={c.level === 'ok' ? '' : c.level === 'warn' ? 'w' : 'e'} /><span class={c.step !== undefined ? 'link' : ''} onClick={() => { if (c.step !== undefined) go(c.step); }}>{c.step !== undefined ? <b class="stepno">{c.step + 1}</b> : null}{c.text}</span></Fragment>)}
              </div>
            </div>
            <JsonPreview json={json} name={name} />
          </div>
        </div>
        <div class="dlg-f wiz-f">
          {/* a disabled Next said nothing about why */}
          {!canNext ? (t && isGeneric(t)
            ? <span>{tr("Choose what the part simulates as before you go on.")} <button class="linkbtn" onClick={showDeviceBox}>{tr("Choose the device type")}</button></span>
            : <span>{tr("Pick a part type above to start.")}</span>)
            : here ? <span class="badtxt">{here} {tr("problem")}{here > 1 ? 's' : ''} {tr("on this step (marked in red). You can go on and come back, and nothing is lost.")}</span>
              : <span>{tr("Fields marked")} <b class="req">*</b> {tr("are required for simulation. Everything else improves accuracy.")}</span>}
          <span class="grow" />
          <button class="btn2" disabled={st.step === 0} onClick={() => go(st.step - 1)}>{tr("Back")}</button>
          {st.step >= 2 && st.step < STEP.save && <button class="btn2" onClick={() => go(st.step + 1)}>{tr("Skip optional")}</button>}
          {st.step < STEP.save ? <button class="btn2 pri" disabled={!canNext} title={canNext ? undefined : uiText("Pick a part type first")} onClick={() => go(st.step + 1)}>{tr("Next:")} {STEPS[st.step + 1].toLowerCase()}</button>
            : <button class="btn2 pri" disabled={errors > 0} title={errors ? uiText("Fix the failing checks first") : undefined} onClick={async () => { const r = await saveToMyParts(json); if (r === 'confirm') showToast('My parts already has this part number: use Replace on the Save step'); }}>{uiText("Save to My parts")}</button>}
        </div>
      </div>
    </div>
  );
}
