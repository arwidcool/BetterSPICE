import { uiText, tr } from '@/locales/language';
// Import report: summary, matched / unmatched parts with pin maps, warnings from the importer.
import { closeDialog } from '@/state/ui';
import { importReport } from './importer';
import * as C from '@/state/circuit';
import { openModelDialog } from '@/editor/menu';
import { signal } from '@preact/signals';
import { CATALOG } from '@/editor/symbols/catalog';

/** the technical detail of each row (library symbol names, pin maps, the rule that matched, confidence) is shown only when asked for */
const showDetails = signal(false);

/** Parts a report row names (its ref, or a warning's parts) that exist in the open sheet. */
function rowParts(x: unknown): string[] {
  if (!x || typeof x !== 'object') return [];
  const o = x as Record<string, unknown>, ids = [o.ref, o.id, o.designator, ...(Array.isArray(o.parts) ? o.parts : [])].filter((v): v is string => typeof v === 'string');
  const have = new Set(C.doc.peek().parts.map(p => p.id));
  return [...new Set(ids)].filter(id => have.has(id));
}
/** Select and show the parts of a row on the canvas (the report closes so they can be seen). */
function showParts(ids: string[]) { C.select(ids); C.viewFocus(ids); closeDialog(); }

/** Human labels for the importer's report keys (crates/bs-import/src/report.rs); others are split from camelCase. */
const LABEL: Record<string, string> = {
  format: 'Format', gridMm: 'Grid', components: 'Components', matchedCount: 'Recognised', unmatchedCount: 'Not recognised',
  skippedCount: 'Skipped (no simulation)', matchedPercent: 'Recognised share', unmatchedPassives: 'Passives not recognised', parts: 'Simulated parts',
  source: 'Nets in the source', bsc: 'Nets in the circuit', pinsChecked: 'Pins checked', rejoined: 'Joined with ~ labels', merged: 'Nets merged',
  addedSupplies: 'Added supplies', errors: 'Errors', unmatched: 'Not recognised (placed as boxes)', matched: 'Recognised', skipped: 'Skipped', warnings: 'Warnings', sheets: 'Sheets',
};
const human = (k: string) => LABEL[k] ?? k.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ').replace(/^./, c => c.toUpperCase());
const trim = (v: number, d = 3) => String(+v.toFixed(d));

function fmtVal(v: unknown, k = ''): string {
  if (v == null) return '–';
  if (typeof v === 'number') {
    if (k === 'gridMm') return `${trim(v)} mm`;
    if (/percent$/i.test(k)) return `${trim(v, 1)} %`;
    return Number.isInteger(v) ? v.toLocaleString('en-US') : trim(v);
  }
  if (typeof v === 'object') return Object.entries(v as Record<string, unknown>).map(([a, b]) => `${a}→${String(b)}`).join(', ');
  return String(v);
}

/** Fields of a row that only make sense to someone who knows the importer: the plain view leaves them out (UX-20). */
const TECHNICAL = new Set(['confidence', 'pinmap', 'rule', 'sheet', 'pins', 'reason', 'symbol']);
/** One row of a list: reference first, then the interesting fields in a readable order. `detail` adds the importer's own words
 *  (the library symbol it came from, the rule and pin map it matched by, how sure it was). */
function rowText(x: unknown, detail = true): string {
  if (x == null || typeof x !== 'object') return String(x ?? '');
  const o = x as Record<string, unknown>;
  if (typeof o.message === 'string') return `${o.message}${o.fix ? ` Fix: ${String(o.fix)}` : ''}${o.code ? ` (${String(o.code)})` : ''}`;
  const ref = o.ref ?? o.id ?? o.designator;
  // plain: "R1: Resistor 10k". detail: "R1 (Device:R) → res value 10k · confidence 0.9 · pinmap a→1 ..."
  const kind = o.type ? (CATALOG[String(o.type)]?.name ?? String(o.type)) : '';
  if (!detail && o.type) return `${ref ?? ''}${ref ? ': ' : ''}${[kind, o.variant ? `(${String(o.variant)})` : '', o.value ? String(o.value) : ''].filter(Boolean).join(' ')}`;
  const head = [ref, o.symbol ? `(${String(o.symbol)})` : '', o.type ? `→ ${String(o.type)}${o.variant ? ' · ' + String(o.variant) : ''}` : '', o.value ? `value ${String(o.value)}` : '']
    .filter(Boolean).join(' ');
  const rest = Object.entries(o).filter(([k, v]) => !['ref', 'id', 'designator', 'symbol', 'type', 'variant', 'value'].includes(k) && (detail || !TECHNICAL.has(k)) && v != null && v !== '')
    .map(([k, v]) => `${human(k).toLowerCase()} ${fmtVal(v, k)}`).join(' · ');
  return [head, rest].filter(Boolean).join(' · ');
}

export function ImportReport() {
  const r = importReport.value;
  if (!r) return null;
  const rep = r.report;
  const summary = typeof rep.summary === 'string' ? rep.summary : null;
  const scalars = Object.entries(rep).filter(([k, v]) => typeof v !== 'object' && k !== 'summary' && k !== 'file');
  // nested counters (nets: { source, bsc, pinsChecked, ... }) are tiles too
  for (const [k, v] of Object.entries(rep)) if (k === 'nets' && v && typeof v === 'object' && !Array.isArray(v)) for (const [a, b] of Object.entries(v)) if (typeof b !== 'object') scalars.push([a, b]);
  const order = ['errors', 'unmatched', 'warnings', 'matched', 'skipped', 'addedSupplies', 'unmatchedPassives', 'sheets'];
  const sections = Object.entries(rep).filter(([k, v]) => k !== 'nets' && v && typeof v === 'object' && (!Array.isArray(v) || v.length))
    .sort((a, b) => (order.indexOf(a[0]) + 1 || 99) - (order.indexOf(b[0]) + 1 || 99));
  return (
    <div class="backdrop" onMouseDown={e => { if (e.target === e.currentTarget) closeDialog(); }}>
      <div class="dlg imp" role="dialog" aria-label={tr("Import report")}>
        <div class="dlg-h"><h2>{tr("Import report")}</h2><span class="pill">{tr("File")} <b>{r.file}</b></span><span class="x">{uiText("Esc to close")}</span></div>
        <div class="imp-b">
          {summary && <p class="imp-sum">{summary}</p>}
          <p class="imp-dt"><button class="btn2 sm" aria-pressed={showDetails.value} onClick={() => { showDetails.value = !showDetails.value; }}>{showDetails.value ? uiText("Hide details") : uiText("Details")}</button> <span class="muted">{showDetails.value ? uiText("Showing the words the importer used for each part.") : uiText("The parts as they were understood. Details shows how each was matched.")}</span></p>
          {scalars.length > 0 && <div class="imp-stats">{scalars.map(([k, v]) => <div key={k} class="stat"><div class="stat-lab">{human(k)}</div><div class="stat-fig">{fmtVal(v, k)}</div></div>)}</div>}
          {sections.length === 0 && !summary && <p class="muted">{tr("The importer returned no report details.")}</p>}
          {sections.map(([k, v]) => {
            const list = Array.isArray(v) ? v : Object.entries(v as object).map(([a, b]) => ({ ref: a, value: b }));
            return (
              <div key={k} class="fgrp"><h4>{human(k)} · {list.length}</h4>
                {list.map((x, i) => {
                  // rows that name a part: click shows it; an unrecognised part offers its model picker
                  const ids = rowParts(x);
                  return <div key={i} class={'imp-row' + (k === 'errors' ? ' bad' : k === 'unmatched' || k === 'warnings' ? ' warn' : '') + (ids.length ? ' act' : '')} role={ids.length ? 'button' : undefined} tabIndex={ids.length ? 0 : undefined}
                    title={ids.length ? uiText("Show {1} on the schematic", ids.join(', ')) : undefined}
                    onClick={ids.length ? () => showParts(ids) : undefined} onKeyDown={ids.length ? e => { if (e.key === 'Enter') showParts(ids); } : undefined}>
                    {rowText(x, showDetails.value)}
                    {k === 'unmatched' && ids.length === 1 && <button class="btn2 sm imp-assign" onClick={e => { e.stopPropagation(); closeDialog(); C.select(ids); openModelDialog(ids[0], 'library'); }}>{tr("Assign model…")}</button>}
                  </div>;
                })}
              </div>
            );
          })}
        </div>
        <div class="dlg-f"><span>{tr("The imported circuit is open in a new tab.")}</span><span class="grow" /><button class="btn2 pri" onClick={closeDialog}>{tr("Close")}</button></div>
      </div>
    </div>
  );
}
