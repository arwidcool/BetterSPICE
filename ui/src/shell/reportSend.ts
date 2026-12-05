// Help > Report a problem > Send: the report the user sees in the dialog, as the JSON that goes to the report Worker
// (web/report/worker.js), and the one function that sends it. No imports from the app, so it can be tested alone.
// Nothing here runs unless the user presses Send; the preview text names every field and attachment of the body.

/** The report Worker (docs/REPORTS.md). */
export const REPORT_URL = 'https://report.bspicesim.com';
/** The Worker's limits (web/report/worker.js LIMITS): the dialog checks them first, so a refusal is rare. */
export const LIMITS = { description: 20000, contact: 200, circuit: 1000000, screenshot: 1400000, diagnostics: 200000,
  /** Pictures per suggestion and the base64 of one (the Worker's caps). */
  pictures: 3, picture: 1400000 };
/** The app's own limits for Help > Suggest a feature (the Worker has no counterpart): the one-line wish, a picture as chosen (2 MB),
 *  a picture once shrunk (under 1 MB), its longest side, and the whole body (MAX_REPORT_BYTES in web/report/wrangler.jsonc). */
export const SUGGEST_LIMITS = { wish: 200, pictureFile: 2 * 1024 * 1024, pictureShrunk: 1000000, pictureSide: 1920, body: 6000000 };

export interface Attachment { name: string; text: string }
export interface Picture { type: 'image/png' | 'image/jpeg'; data: string; width: number; height: number; name?: string }
export interface ReportInput {
  description: string; version: string; build: string; os: string; diagnostics: string;
  contact?: string | null; circuit?: Attachment | null; screenshot?: Picture | null;
  kind?: 'bug' | 'suggestion'; pictures?: Picture[];
}
export interface ReportBody {
  v: 1; description: string; version: string; build: string; os: string; diagnostics: string;
  contact?: string; circuit?: { name: string; text: string }; screenshot?: { type: string; data: string };
  kind?: 'bug' | 'suggestion'; pictures?: { type: string; data: string }[];
}

/** The JSON body: optional items only when they are given. */
export function reportBody(r: ReportInput): ReportBody {
  const b: ReportBody = { v: 1, description: r.description.trim(), version: r.version || 'unknown', build: r.build || 'unknown', os: r.os || 'unknown', diagnostics: r.diagnostics };
  const c = (r.contact ?? '').trim();
  if (c) b.contact = c;
  if (r.circuit) b.circuit = { name: r.circuit.name, text: r.circuit.text };
  if (r.screenshot) b.screenshot = { type: r.screenshot.type, data: r.screenshot.data };
  if (r.kind) b.kind = r.kind;
  if (r.pictures && r.pictures.length) b.pictures = r.pictures.map(p => ({ type: p.type, data: p.data }));
  return b;
}

const kb = (n: number) => (n < 1024 ? `${n} bytes` : n < 1048576 ? `${(n / 1024).toFixed(1)} kB` : `${(n / 1048576).toFixed(2)} MB`);
/** Bytes of a base64 text once decoded. */
export const b64Bytes = (d: string) => Math.floor((d.length * 3) / 4) - (d.endsWith('==') ? 2 : d.endsWith('=') ? 1 : 0);

/** What the dialog shows under "This is what will be sent": every field of the body, in words. */
export function reportPreview(b: ReportBody, shot?: { width: number; height: number } | null): string {
  const L = [
    'What happened:',
    b.description || '(not written yet)',
    '',
    `Version: ${b.version}`,
    `Build: ${b.build}`,
    `System: ${b.os}`,
    `Contact address: ${b.contact ?? 'none'}`,
    `Circuit file: ${b.circuit ? `${b.circuit.name} (${kb(new TextEncoder().encode(b.circuit.text).length)})` : 'not attached'}`,
    `Screenshot: ${b.screenshot ? `${b.screenshot.type === 'image/png' ? 'PNG' : 'JPEG'}${shot ? ` ${shot.width} x ${shot.height} px` : ''}, ${kb(b64Bytes(b.screenshot.data))} (shown below)` : 'not attached'}`,
    '',
    'Diagnostics:',
    b.diagnostics,
  ];
  return L.join('\n');
}

/** Why the report cannot be sent yet, or null when it can. */
export function reportProblem(b: ReportBody): string | null {
  if (!b.description) return 'Write what happened first.';
  if (b.description.length > LIMITS.description) return `The description is longer than ${LIMITS.description} characters.`;
  if (b.contact && (b.contact.length > LIMITS.contact || /[\r\n]/.test(b.contact))) return `The contact address is longer than ${LIMITS.contact} characters.`;
  if (b.circuit && b.circuit.text.length > LIMITS.circuit) return 'The circuit is bigger than 1 MB. Leave it out, or attach it to a GitHub issue.';
  if (b.screenshot && b.screenshot.data.length > LIMITS.screenshot) return 'The screenshot is too big to send. Leave it out.';
  if (b.diagnostics.length > LIMITS.diagnostics) return 'The diagnostics are too long. Leave out the log.';
  return null;
}

// ---- Help > Suggest a feature: the same body and path as a report, with kind "suggestion" and up to 3 pictures ----

export interface SuggestInput {
  what: string; why: string; version: string; build: string; os: string;
  contact?: string | null; circuit?: Attachment | null; screenshot?: Picture | null; pictures?: Picture[];
}
/** The suggestion as a report body: the one line and the why become the description; no diagnostics are sent. */
export function suggestionBody(i: SuggestInput): ReportBody {
  const what = i.what.trim(), why = i.why.trim();
  return reportBody({ description: why ? `${what}\n\n${why}` : what, version: i.version, build: i.build, os: i.os, diagnostics: '',
    contact: i.contact, circuit: i.circuit, screenshot: i.screenshot, kind: 'suggestion', pictures: i.pictures });
}

/** The picture types the file picker takes (WebP is shrunk to JPEG before it is sent: the Worker takes PNG and JPEG). */
export const PICTURE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
const EXT_TYPE: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };
/** The picture type of a chosen file (its type, else its extension), or null when it is not PNG, JPEG or WebP. */
export function pictureTypeOf(f: { name: string; type: string }): string | null {
  const t = (f.type || '').toLowerCase();
  if (PICTURE_TYPES.includes(t)) return t;
  if (t) return null;
  return EXT_TYPE[(f.name.split('.').pop() || '').toLowerCase()] ?? null;
}
/** Why a chosen file cannot be added (the message the dialog shows), or null. `have` pictures are already added. */
export function checkPictureFile(f: { name: string; type: string; size: number }, have: number): string | null {
  if (have >= LIMITS.pictures) return `Up to ${LIMITS.pictures} pictures can be added.`;
  if (!pictureTypeOf(f)) return 'Only PNG, JPEG and WebP pictures can be added.';
  if (f.size > SUGGEST_LIMITS.pictureFile) return 'Pictures can be at most 2 MB each.';
  if (f.size <= 0) return 'The picture file is empty.';
  return null;
}
/** The size a picture is drawn at: the longest side at most `max`, the shape kept. */
export function fitSize(w: number, h: number, max: number = SUGGEST_LIMITS.pictureSide): { width: number; height: number } {
  const k = Math.min(1, max / Math.max(w, h));
  return { width: Math.max(1, Math.round(w * k)), height: Math.max(1, Math.round(h * k)) };
}
/** The name of a picture after it was re-encoded as JPEG: the extension becomes .jpg. */
export function jpegName(name: string): string { return name.replace(/\.[A-Za-z0-9]+$/, '') + '.jpg'; }

/** What the dialog shows under "This is what will be sent" for a suggestion: every field of the body, in words. */
export function suggestionPreview(i: { what: string; why: string }, b: ReportBody, shot?: { width: number; height: number } | null, pictures: Picture[] = []): string {
  const kind = (t: string) => (t === 'image/png' ? 'PNG' : 'JPEG');
  const L = [
    'What would you like:',
    i.what.trim() || '(not written yet)',
    '',
    'What it would help you do:',
    i.why.trim() || '(not written yet)',
    '',
    `Version: ${b.version}`,
    `Build: ${b.build}`,
    `System: ${b.os}`,
    `Contact address: ${b.contact ?? 'none'}`,
    `Circuit file: ${b.circuit ? `${b.circuit.name} (${kb(new TextEncoder().encode(b.circuit.text).length)})` : 'not attached'}`,
    `Screenshot: ${b.screenshot ? `${kind(b.screenshot.type)}${shot ? ` ${shot.width} x ${shot.height} px` : ''}, ${kb(b64Bytes(b.screenshot.data))} (shown below)` : 'not attached'}`,
    `Pictures: ${pictures.length ? `${pictures.length} (shown below)` : 'none added'}`,
    ...pictures.map((p, n) => `  ${n + 1}. ${p.name ?? 'picture'}: ${kind(p.type)} ${p.width} x ${p.height} px, ${kb(b64Bytes(p.data))}`),
    '',
    'No diagnostics or log are sent with a suggestion.',
  ];
  return L.join('\n');
}

/** Why the suggestion cannot be sent yet, or null when it can. */
export function suggestionProblem(i: { what: string }, b: ReportBody): string | null {
  if (!i.what.trim()) return 'Write what you would like first.';
  if (i.what.trim().length > SUGGEST_LIMITS.wish || /[\r\n]/.test(i.what.trim())) return `The first line is longer than ${SUGGEST_LIMITS.wish} characters.`;
  if (b.pictures && b.pictures.length > LIMITS.pictures) return `Up to ${LIMITS.pictures} pictures can be sent.`;
  if (b.pictures && b.pictures.some(p => p.data.length > LIMITS.picture)) return 'A picture is too big to send. Remove it and add a smaller one.';
  const r = reportProblem(b);
  if (r) return r;
  if (JSON.stringify(b).length > SUGGEST_LIMITS.body) return 'Everything together is too big to send. Remove a picture or the circuit file.';
  return null;
}

export type SendResult = { ok: true; id: string } | { ok: false; message: string };

/** The Worker's answer (HTTP status and text) as a result the dialog shows. */
export function readAnswer(status: number, text: string): SendResult {
  let j: { id?: unknown; error?: { message?: unknown } } | null = null;
  try { j = JSON.parse(text); } catch { j = null; }
  if (status === 201 && j && typeof j.id === 'string') return { ok: true, id: j.id };
  const msg = j && j.error && typeof j.error.message === 'string' ? j.error.message : `The report service answered ${status}.`;
  return { ok: false, message: msg };
}

/** The address reports go to: REPORT_URL, or a loopback test Worker named in localStorage bs.reportUrl (tests only). */
export function reportUrl(stored: string | null): string {
  if (stored && /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\/?$/.test(stored)) return stored.replace(/\/$/, '');
  return REPORT_URL;
}

/** Send with the page's fetch (the web app, and the desktop app opened in a browser tab). */
export async function sendWithFetch(base: string, body: ReportBody, f: typeof fetch = fetch): Promise<SendResult> {
  try {
    const r = await f(`${base}/api/report`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-bspice': '1' }, body: JSON.stringify(body), credentials: 'omit', referrerPolicy: 'no-referrer' });
    return readAnswer(r.status, await r.text());
  } catch {
    return { ok: false, message: 'No answer from the report service. Check the internet connection.' };
  }
}
