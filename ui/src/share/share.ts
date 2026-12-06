import { APP_NAME } from '@/appName';
// Making a share link and an Interactive HTML file from the circuit that is open. The page of the viewer (src/viewer) reads
// them back with the same codec.
import * as C from '@/state/circuit';
import type { BscDoc } from '@/engine/types';
import { encodeDoc, linkFor, linkSize, LINK_MAX, LINK_SHORT, type LinkSize } from './codec';
import { viewerBaseUrl } from './config';
import { vendorParts } from './vendor';
import { saveUserFile } from '@/shell/files';

/** The open circuit as plain data, every child sheet inside it (a link has no files next to it). */
export function openCircuit(): BscDoc { return JSON.parse(C.serialize(C.root.peek(), true)) as BscDoc; }

/** Sheets that are files on disk and were never opened: they are not in the circuit's data, so a link would lack them. */
export function missingSheets(d: BscDoc): string[] {
  const out: string[] = [];
  for (const sh of d.sheets ?? []) {
    if (sh.file && !(sh.doc && typeof sh.doc === 'object')) out.push(sh.name || sh.id);
    else if (sh.doc && typeof sh.doc === 'object') out.push(...missingSheets(sh.doc as BscDoc).map(n => `${sh.name || sh.id}/${n}`));
  }
  return out;
}

export interface ShareInfo {
  doc: BscDoc; payload: string; link: string; length: number; size: LinkSize; compressed: boolean;
  vendor: ReturnType<typeof vendorParts>; missing: string[];
}

export async function makeShare(base = viewerBaseUrl()): Promise<ShareInfo> {
  const doc = openCircuit();
  const payload = await encodeDoc(doc);
  const link = linkFor(base, payload);
  return { doc, payload, link, length: link.length, size: linkSize(link.length), compressed: !payload.startsWith('~'), vendor: vendorParts(doc), missing: missingSheets(doc) };
}

export { LINK_MAX, LINK_SHORT };

// ---------- Interactive HTML ----------
const TEMPLATE_PATH = 'viewer/single.html';

export class TemplateMissing extends Error {}

/** The page the viewer build made for single files: the viewer, its styles and the engine in one text with a marker for the circuit. */
export async function fetchTemplate(): Promise<string> {
  const url = new URL((import.meta.env.BASE_URL || '/').replace(/\/?$/, '/') + TEMPLATE_PATH, document.baseURI).href;
  let text = '';
  try {
    const r = await fetch(url);
    if (r.ok) text = await r.text();
  } catch { /* offline or blocked: reported below */ }
  // a dev server answers an unknown path with its own index page: the template has these two marks
  if (!text.includes('id="bs-wasm"') || !text.includes('<!--BS_CIRCUIT-->')) throw new TemplateMissing('The interactive HTML template is not part of this build. Run "npm run build:viewer" in ui/ and then "npm run build" (or build the app again).');
  return text;
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** A complete .html file for this circuit. The circuit travels as the same text as a share link (checksum included). */
export async function buildInteractiveHtml(doc: BscDoc, template?: string): Promise<string> {
  const t = template ?? await fetchTemplate();
  const payload = await encodeDoc(doc);
  const name = doc.name || 'circuit';
  return t.replace('<!--BS_CIRCUIT-->', () => `<script type="application/octet-stream" id="bs-circuit">${payload}</script>`)
    .replace(/<title>[^<]*<\/title>/, () => `<title>${esc(name)} - ${APP_NAME}</title>`);
}

export const htmlName = (d: BscDoc) => (d.name || 'circuit').replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '').toLowerCase().slice(0, 60) || 'circuit';

/** Build the file and offer it for saving. Resolves the saved name, or null when the person cancelled. */
export async function exportInteractiveHtml(): Promise<{ name: string; bytes: number } | null> {
  const doc = openCircuit();
  const html = await buildInteractiveHtml(doc);
  const name = C.exportBase(doc) + '.html';
  const blob = new Blob([html], { type: 'text/html' });
  const saved = await saveUserFile(name, blob, { name: 'Interactive HTML page', extensions: ['html'] });
  return saved ? { name: saved, bytes: blob.size } : null;
}
