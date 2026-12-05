// "Checked against datasheet": the stored result of the datasheet program for a catalog model
// (ui/public/catalog/datasheet-check.json, written by tools/model-index/datasheet_check.py from the part-check results).
// Only a model with a record is marked; no record, no mark. Informational: no run reads it.
import { signal } from '@preact/signals';
import { resolveModelIdNow } from './aliases';

export interface CheckSpec { i: string; r: 'PASS' | 'FLAG' | 'NOTE'; q?: 1; lo?: number; ty?: number; hi?: number; u: string; m: number; p: number; w?: string; b?: Record<string, number> }
/** g: the series code when the sheet is the maker's series datasheet (it covers the part without printing its full ordering code). */
export interface Check { c: 1; d: string; o: 'PASS' | 'FLAG' | 'PARTIAL'; v: string; k: string; t: string; u: string; h: string; s: CheckSpec[]; n: number; g?: string }

const base = () => (import.meta.env.BASE_URL || '/').replace(/\/?$/, '/');
/** Records by catalog model id; null until the file is read. */
export const checks = signal<Record<string, Check> | null>(null);
let loading: Promise<void> | null = null;

export function setChecks(models: Record<string, Check> | null) { checks.value = models; }

/** Read the file once. A catalog without it just has no marks. */
export function ensureChecks(): Promise<void> {
  return (loading ??= (async () => {
    try {
      const r = await fetch(base() + 'catalog/datasheet-check.json');
      if (!r.ok || !(r.headers.get('content-type') ?? '').includes('json')) { checks.value = {}; return; }
      const j = await r.json();
      checks.value = j && typeof j === 'object' && j.models && typeof j.models === 'object' ? j.models : {};
    } catch { checks.value = {}; }
  })());
}

/** The record of a catalog model id (reads the signal, so a row redraws when the file arrives). */
export function checkOfId(id: string | undefined): Check | undefined {
  const all = checks.value;
  if (!all || !id) return undefined;
  return all[id] ?? all[resolveModelIdNow(id)];
}
export const checkOfModel = (m: { id?: string }) => checkOfId(m.id);

/** The record of a placed part's model: by its modelId; none for an edited copy of the model text (that is not the vendor's model). */
export function checkOfPart(p: { p?: Record<string, unknown> }): Check | undefined {
  const q = p.p;
  if (!q || (typeof q.modelText === 'string' && q.modelText.trim())) return undefined;
  return checkOfId(typeof q.modelId === 'string' ? q.modelId : undefined);
}

/** "Checked against datasheet" filter: the model has a record. */
export const isChecked = (m: { id?: string }) => !!checkOfId(m.id);

/** The catalog model has no datasheet-check record (the file is read; a model of the app's own parts carries no id and is not marked). */
export const isUnverified = (m: { id?: string }) => !!m.id && checks.value !== null && !checkOfId(m.id);
/** A placed part runs a catalog model (not an edited copy) that has no record. */
export function isUnverifiedPart(p: { p?: Record<string, unknown> }): boolean {
  const q = p.p;
  if (!q || (typeof q.modelText === 'string' && q.modelText.trim())) return false;
  return typeof q.modelId === 'string' && isUnverified({ id: q.modelId });
}
export const UNVERIFIED_TIP = 'Not yet checked against its datasheet. Verify before use.';
/** The entry was rewritten from its datasheet (catalog files dsfix/ and audit/). */
export const isCorrected = (m: { origin?: string }) => m.origin === 'corrected from datasheet';

/** The spec ids of the part-check program (stage4 / bench4 SPEC tables), as the user reads them. */
export const SPEC_LABEL: Record<string, string> = {
  vos: 'Input offset voltage', iq: 'Supply current', gbw: 'Gain-bandwidth', sr: 'Slew rate',
  hfe: 'DC current gain (hFE)', vcesat: 'Vce(sat)', vbesat: 'Vbe(sat)',
  vf: 'Forward voltage', ir: 'Reverse leakage current', vz: 'Zener voltage',
  vth: 'Gate threshold voltage', rds: 'On-resistance RDS(on)', cvos: 'Input offset voltage',
  lvih: 'Input high level (VIH)', lvil: 'Input low level (VIL)', lvoh: 'Output high level (VOH)', lvol: 'Output low level (VOL)',
  ltpd: 'Propagation delay', ivce: 'Vce(sat)', ivth: 'Gate threshold voltage', lvf: 'Forward voltage',
  octr: 'Current transfer ratio (CTR)', jidss: 'Drain current at VGS = 0 (IDSS)', jvgsoff: 'Gate cut-off voltage VGS(off)',
  tigt: 'Gate trigger current', tvgt: 'Gate trigger voltage', vref: 'Reference voltage', ttrig: 'Trigger level',
  // switchers (s), comparators (c), linear regulators (r) and timers (t) of the part-check program
  svfb: 'Feedback voltage (VFB)', sfsw: 'Switching frequency', ctpd: 'Propagation delay', ciq: 'Supply current',
  riq: 'Quiescent current', rdrop: 'Dropout voltage', rvout: 'Output voltage', tthr: 'Threshold voltage', tiq: 'Supply current',
};
const PREFIX: [number, string][] = [[1e9, 'G'], [1e6, 'M'], [1e3, 'k'], [1, ''], [1e-3, 'm'], [1e-6, 'µ'], [1e-9, 'n'], [1e-12, 'p']];
/** 0.000097 V -> "97 µV". */
export function fmtSI(v: number | undefined, unit: string): string {
  if (v == null) return '';
  // the records write ohms as "ohm" ("8 mohm" read as 8 megohm at a glance): the app's Ω
  if (unit === 'ohm') unit = 'Ω';
  if (v === 0) return `0 ${unit}`.trim();
  const a = Math.abs(v);
  const [f, p] = PREFIX.find(([f]) => a >= f * 0.9995) ?? PREFIX[PREFIX.length - 1];
  return `${+(v / f).toPrecision(3)} ${p}${unit}`.trim();
}
/** The sheet's limit(s) as text: "min 1 mV · typ 2 mV · max 3 mV". */
export function sheetText(s: CheckSpec): string {
  const parts: string[] = [];
  if (s.lo != null) parts.push(`min ${fmtSI(s.lo, s.u)}`);
  if (s.ty != null) parts.push(`typ ${fmtSI(s.ty, s.u)}`);
  if (s.hi != null) parts.push(`max ${fmtSI(s.hi, s.u)}`);
  return parts.join(' · ');
}
export const OVERALL_TEXT: Record<Check['o'], string> = { PASS: 'Checked against datasheet', PARTIAL: 'Checked against datasheet', FLAG: 'Datasheet check: flagged' };
/** The headline, saying plainly when the sheet is the series datasheet: "Checked against the series datasheet (IHLP-2525CZ-01)". */
export function overallText(c: Check): string {
  if (!c.g) return OVERALL_TEXT[c.o];
  return c.o === 'FLAG' ? `Series datasheet check: flagged (${c.g})` : `Checked against the series datasheet (${c.g})`;
}
/** One sentence: what was checked and how it came out. */
export function checkSentence(c: Check): string {
  const flagged = c.s.filter(s => s.r === 'FLAG');
  if (flagged.length) return `${flagged.map(s => SPEC_LABEL[s.i] ?? s.i).join(', ')} outside the sheet's limits.`;
  return `${c.s.length} spec${c.s.length === 1 ? '' : 's'} within the sheet${c.n ? `, ${c.n} could not be checked` : ''}.`;
}

/** The record as an agent reads it (model_info): plain keys, SI values. */
export function checkForAgent(c: Check | undefined) {
  if (!c) return undefined;
  return {
    checkedAgainstDatasheet: true, result: c.o, date: c.d,
    datasheet: { title: c.t, url: c.u, sha256: c.h, vendor: c.v, ...(c.g ? { seriesDatasheet: c.g } : {}) },
    specs: c.s.map(s => ({ spec: s.i, label: SPEC_LABEL[s.i] ?? s.i, verdict: s.r, unsureReading: !!s.q, unit: s.u, datasheetMin: s.lo, datasheetTyp: s.ty, datasheetMax: s.hi, datasheetPage: s.p, model: s.m, row: s.w, bias: s.b })),
    specsNotCheckable: c.n,
  };
}
