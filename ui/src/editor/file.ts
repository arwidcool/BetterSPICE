// Open / save .bsc. Desktop (Tauri): native dialogs through ui/src/agent/desktop.ts (AG2's command wrappers).
// File watching / reload in place is done by the agent bridge (calls circuit.reloadDoc).
// Browser: file input + download. Errors become E_FILE diagnostics through circuit.openDoc / docDiags; nothing is swallowed.
import * as C from '../state/circuit';
import * as D from '../agent/desktop';
import { inlineAsk } from './inline';
import { showToast, whileBusy } from '../state/ui';
import { fsaAvailable, setLastSave } from '../web/support';

const FILTERS = [{ name: 'BetterSPICE circuit', extensions: ['bsc', 'json'] }];

export const isDesktop = D.isDesktop;

function pick(accept: string): Promise<File | null> {
  return new Promise(resolve => {
    const i = document.createElement('input');
    i.type = 'file'; i.accept = accept;
    i.onchange = () => resolve(i.files?.[0] ?? null);
    // resolves null if the dialog is dismissed and focus returns
    window.addEventListener('focus', () => setTimeout(() => { if (!i.files?.length) resolve(null); }, 600), { once: true });
    i.click();
  });
}

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function fileError(action: string, e: unknown) {
  C.docDiags.value = [...C.docDiags.peek(), {
    severity: 'error', code: 'E_FILE', message: `${action} failed: ${e instanceof Error ? e.message : String(e)}`,
    fix: 'Check the path and permissions, then try again.', parts: [], at: [], time: null, source: 'editor',
  }];
}

/** Load a circuit: into the empty start document, otherwise into a new tab (never over unsaved work); a file that is
 *  already open is just shown. Same rule as opening a recent file. */
function load(text: string, path: string): boolean {
  // (a browser only knows the file's name: another file of that name, or the file as edited since, is not "already open")
  const already = /^([a-zA-Z]:|[\\/])/.test(path) ? C.docs.peek().find(t => t.path && t.path.toLowerCase() === path.toLowerCase()) : undefined;
  if (already) { C.switchTab(already.id); return true; }
  const fresh = C.isFreshStart();
  return fresh ? C.openDoc(text, path) : C.openTab(text, path) !== null;
}

/** A circuit file this big (bytes of text) opens under a busy note: parsing, the drawing and the live view's start take
 *  seconds at tens of thousands of parts (HX4-16). */
const BIG_TEXT = 1_500_000;
function loadShown(text: string, path: string): boolean | Promise<boolean> {
  if (text.length < BIG_TEXT) return load(text, path);
  const name = path.split(/[\\/]/).pop() || path;
  return whileBusy(`Opening ${name} (${(text.length / 1e6).toFixed(1)} MB)…`, () => load(text, path));
}

/** Load a circuit as Open does (the hosted web app's recent files and Open picker use it). */
export const openLoaded = loadShown;

/** Show an Open dialog and load the chosen .bsc. Resolves true when a circuit was opened. */
export async function openFile(): Promise<boolean> {
  try {
    if (isDesktop()) {
      const r = await D.openFile('Open circuit', FILTERS);
      if (!r) return false;
      const ok = await loadShown(r.text, r.path);
      // on the recent list only once it opened (HX4-6), and only a circuit's own file type: one opened by a typed name
      // of another type would be refused when picked from the list
      if (ok && /\.(bsc|json)$/i.test(r.path)) D.tauriInvoke<void>('add_recent', { path: r.path }).catch(e => showToast(`${r.path} opened, but the recent files list could not be updated: ${e}`));
      return ok;
    }
    // the hosted web app in Chromium: the picker keeps the file, so Save writes back to it (web/files.ts)
    if (fsaAvailable()) return await (await import('../web/files')).openPicked(loadShown);
    const f = await pick('.bsc,.json,application/json');
    if (!f) return false;
    return await loadShown(await f.text(), f.name);
  } catch (e) { fileError('Open', e); return false; }
}

/** The file name for a browser Save as, asked in the canvas (null = cancelled). */
function askName(name: string): Promise<string | null> {
  return new Promise(resolve => {
    const shown = inlineAsk({
      label: 'Save as (file name)', value: name, hint: 'Enter to download a copy · Esc to cancel',
      validate: t => (t && !/[\\/:*?"<>|]/.test(t) ? null : 'Type a file name without \\ / : * ? " < > |.'),
      onCommit: t => resolve(t), onCancel: () => resolve(null),
    });
    if (!shown) resolve(name);
  });
}

/** Save to the current path (desktop), or show Save As / download. Resolves the saved path or name, null on cancel. */
export async function saveFile(saveAs = false): Promise<string | null> {
  // what is written, and for which tab: edits (an agent, a slider) can land while the dialog or the write is open
  const r = C.root.peek(), tab = C.activeDoc.peek();
  const text = C.serialize(r);
  // and that tab's modules kept in their own files: the list of whichever tab is shown when the dialog returns was saved
  const sheets = C.sheetFilesToSave(r);
  // a circuit's own name may hold characters no file name can ("Isolated grounds: transformer and optocoupler")
  const name = C.filePath.peek()?.split(/[\\/]/).pop() || `${(r.name || 'circuit').replace(/\s*:\s*/g, ' - ').replace(/[\\/*?"<>|]+/g, '_').trim() || 'circuit'}.bsc`;
  try {
    if (isDesktop()) {
      // only a real location is saved to without asking: an example or import carries just a file name, which the
      // desktop side would write into its own working folder
      const cur = C.filePath.peek();
      const at = !saveAs && cur && /^([a-zA-Z]:|[\\/])/.test(cur) ? cur : undefined;
      const path = await D.saveFile(text, at, name, FILTERS);
      if (path) {
        // file-based child sheets that were opened are saved in the root file's folder (never to a path with a drive,
        // share or root: C.sheetFilePath), and a Save As copy never over another design's file of the same name
        const kept = await C.writeSheetFiles(path, cur, sheets, { read: D.readText, write: D.writeText });
        // the copy is not complete: the tab stays unsaved
        if (kept.length) { showToast(`Module not saved: ${kept.join(', ')} already exists.`, 8000, { kind: 'error' }); return path; }
        C.markSaved(path, r, tab);
      }
      return path;
    }
    // the hosted web app in Chromium: back to the file the tab was opened from, else the Save picker (web/files.ts)
    if (fsaAvailable()) {
      const saved = await (await import('../web/files')).saveWeb(text, tab, name, saveAs);
      if (saved) C.markSaved(saved, r, tab);
      return saved;
    }
    // browser Save as, and the first Save of a circuit that has no file yet (it downloaded "untitled.bsc" without a word):
    // ask for the file name first (a download cannot show a dialog); without a canvas it downloads as is
    const asked = saveAs || !C.filePath.peek() ? await askName(name) : name;
    if (asked === null) return null;
    const file = /\.bsc$/i.test(asked) ? asked : asked + '.bsc';
    download(file, text);
    setLastSave('download');
    C.markSaved(file, r, tab);
    return file;
  } catch (e) { fileError('Save', e); return null; }
}
export const saveFileAs = () => saveFile(true);
