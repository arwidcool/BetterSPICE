import { uiText } from '@/locales/language';
// Files in the hosted web app (IS_WEB_APP only), the way the desktop app has them, in browsers with the File System Access
// API (Chromium). Open keeps the file's handle, Save writes back to it, Save As uses the Save picker, tabs remember their
// file across a reload (handles live in IndexedDB, web/handleStore.ts), recent files are listed in the File menu, an open
// file is polled for changes made outside, and a big CSV streams straight to a file. Firefox and Safari have none of these
// APIs: there everything stays a download, and the Save command says so.
import { effect, signal } from '@preact/signals';
import * as C from '../state/circuit';
import { showToast } from '../state/ui';
import { HandleStore, idbKV, shouldPoll, fileMoved, staleError, type Rec } from './handleStore';
import { bindTab, unbindTab, handleOfTab, boundTabs, type TabHandle } from './tabHandles';
import { fsaAvailable, setLastSave } from './support';

const TYPES = [{ description: 'BetterSPICE circuit', accept: { 'application/json': ['.bsc', '.json'] } }];
const win = () => window as any;
const aborted = (e: unknown) => (e as { name?: string })?.name === 'AbortError';

let store: HandleStore | null = null;
const getStore = () => store ?? (store = new HandleStore(idbKV()));

/** Does the handle let us read ('read') or write ('readwrite') now? With `ask`, the browser may prompt (needs a click or key). */
export async function ensurePermission(h: any, mode: 'read' | 'readwrite', ask: boolean): Promise<boolean> {
  try {
    if (typeof h?.queryPermission !== 'function') return true;
    if (await h.queryPermission({ mode }) === 'granted') return true;
    if (!ask || typeof h.requestPermission !== 'function') return false;
    return (await h.requestPermission({ mode })) === 'granted';
  } catch { return false; }
}

/** A storage that fails must never stop a file from opening or saving: the file just is not remembered. */
async function rememberSafe(h: any): Promise<{ id: string }> {
  // a store that hangs (another tab holds the database) must not hold the file back either
  const slow = new Promise<{ id: string }>(res => setTimeout(() => res({ id: '' }), 3000));
  try { const r = await Promise.race([getStore().remember(h), slow]); void refreshRecent(); return r; } catch (e) { console.warn('file handle not kept', e); return { id: '' }; }
}

async function sameEntry(a: any, b: any): Promise<boolean> {
  try { return a === b || await a.isSameEntry(b); } catch { return false; }
}

/* ------------------------------------------------------------ open */

/** Bind the tab to the file: Save writes back to it, and the watch follows it. */
function attach(tab: number, id: string, handle: any, file: { lastModified: number; size: number } | null) {
  bindTab(tab, { id, handle, name: String(handle.name), mtime: file?.lastModified ?? 0, size: file?.size ?? 0 });
}

/** Open a file by handle in a tab (or show the tab that already has it). Resolves true when it is shown. Throws what the
 *  browser throws when the file cannot be read (callers decide the words). */
export async function openHandle(h: any, load: (text: string, name: string) => boolean | Promise<boolean>): Promise<boolean> {
  for (const t of boundTabs()) {
    const b = handleOfTab(t);
    if (b && await sameEntry(b.handle, h)) { C.switchTab(t); void rememberSafe(h); return true; }
  }
  const file: File = await h.getFile();
  const text = await file.text();
  if (!(await load(text, file.name))) return false;
  const tab = C.activeDoc.peek();
  attach(tab, (await rememberSafe(h)).id, h, file);
  return true;
}

/** File > Open: the picker, then the file in a tab. False when cancelled or the file did not open. */
export async function openPicked(load: (text: string, name: string) => boolean | Promise<boolean>): Promise<boolean> {
  let list: any[];
  try { list = await win().showOpenFilePicker({ types: TYPES, multiple: false, id: 'bsc-circuits' }); }
  catch (e) { if (aborted(e)) return false; throw e; }
  return openHandle(list[0], load);
}

/* ------------------------------------------------------------ save */

async function writeText(h: any, text: string): Promise<void> {
  const w = await h.createWritable();
  try { await w.write(text); } catch (e) { try { await w.abort(); } catch { /* already closed */ } throw e; }
  await w.close();
}

async function settle(b: TabHandle) {
  const f: File = await b.handle.getFile();
  b.mtime = f.lastModified; b.size = f.size;
}

/** Save the tab's circuit text: back to its file, or (Save As, a new circuit, a file that is gone or not allowed any more)
 *  to a file the user picks. Resolves the file name, null when the picker is cancelled. */
export async function saveWeb(text: string, tab: number, suggested: string, saveAs: boolean): Promise<string | null> {
  const b = handleOfTab(tab);
  if (b && !saveAs) {
    if (await ensurePermission(b.handle, 'readwrite', true)) {
      try { await writeText(b.handle, text); await settle(b); setLastSave('place'); return b.name; }
      catch (e) {
        if (!staleError(e)) throw e;
        showToast(uiText("{1} can no longer be written (it was moved or deleted). Choose where to save it.", b.name), 6000, { kind: 'warn' });
      }
    } else showToast(uiText("Saving to {1} was not allowed. Choose where to save it.", b.name), 6000, { kind: 'warn' });
  }
  let h: any;
  try { h = await win().showSaveFilePicker({ suggestedName: suggested, types: TYPES, id: 'bsc-circuits' }); }
  catch (e) { if (aborted(e)) return null; throw e; }
  await writeText(h, text);
  const f: File = await h.getFile();
  attach(tab, (await rememberSafe(h)).id, h, f);
  setLastSave('place');
  return String(h.name);
}

/* ------------------------------------------------------------ recent files */

export const recentList = signal<Rec[]>([]);
async function refreshRecent() { try { recentList.value = await getStore().recent(); } catch { recentList.value = []; } }

let registered: string[] = [];
async function syncRecentMenu(list: Rec[]) {
  const cmds = await import('../shell/commands');
  for (const id of registered) cmds.unregister(id);
  registered = [];
  list.slice(0, 8).forEach((r, i) => {
    const id = `file.recent.${i}`;
    cmds.register(id, `Recent: ${r.name}`, undefined, () => { void openRecent(r); }, `File/Recent ${i + 1}`, { group: 8 });
    registered.push(id);
  });
  if (list.length) {
    cmds.register('file.recent.clear', 'Clear recent files', undefined, () => {
      // no confirmation: Undo puts the list back
      getStore().clearRecent().then(ids => {
        void refreshRecent();
        showToast(uiText("Cleared the recent files"), 6000, { action: { label: 'Undo', run: () => { void getStore().restore(ids).then(refreshRecent); } } });
      }).catch(e => showToast(uiText("Cannot clear the recent list: {1}", e instanceof Error ? e.message : e)));
    }, 'File/Clear recent', { group: 8 });
    registered.push('file.recent.clear');
  }
}

/** Open a file from the recent list. A file that was moved, deleted or whose access was refused leaves the list with a
 *  message, never an error dialog. */
export async function openRecent(r: Rec): Promise<boolean> {
  try {
    if (!(await ensurePermission(r.handle, 'read', true))) throw Object.assign(new Error('access not allowed'), { name: 'NotAllowedError' });
    const { openLoaded } = await import('../editor/file');
    return await openHandle(r.handle, openLoaded);
  } catch (e) {
    if (!staleError(e)) { showToast(uiText("{1} could not be opened: {2}", r.name, e instanceof Error ? e.message : e), 6000, { kind: 'warn' }); return false; }
    try { await getStore().forget(r.id); } catch { /* storage unavailable */ }
    void refreshRecent();
    showToast(`${r.name} could not be opened. It was moved or deleted, or access was not allowed, so it is removed from the recent list.`, 7000, { kind: 'warn' });
    return false;
  }
}

/* ------------------------------------------------------------ reopen with the session */

/** A tab restored from the session: bind it again to the file it was bound to (the file is read again by the watch). */
export async function restoreHandle(tab: number, id: string): Promise<void> {
  try {
    const rec = await getStore().get(id);
    const t = C.docs.peek().find(x => x.id === tab);
    if (!rec || !t || t.path !== rec.name) return;
    bindTab(tab, { id, handle: rec.handle, name: rec.name, mtime: 0, size: 0 });
  } catch (e) { console.warn('file handle not restored', e); }
}

/* ------------------------------------------------------------ watch the open file */

let lastLook = 0, looking = false;
const goneNoted = new WeakSet<object>();
/** Look at the open tab's file now (at most every 0.5 s when asked for) and tell the document when it changed on disk.
 *  Without permission nothing is read and nothing is asked: a prompt needs the user's click. */
export async function lookAtFile(force = false): Promise<void> {
  if (looking || document.visibilityState !== 'visible') return;
  const now = Date.now();
  if (!shouldPoll(true, now, lastLook, force ? 500 : 2000)) return;
  const b = handleOfTab(C.activeDoc.peek());
  if (!b) return;
  lastLook = now; looking = true;
  try {
    if (!(await ensurePermission(b.handle, 'read', false))) return;
    const f: File = await b.handle.getFile();
    if (!fileMoved(b, f)) return;
    const first = b.mtime === 0;
    const text = await f.text();
    if (handleOfTab(C.activeDoc.peek()) !== b) return;
    b.mtime = f.lastModified; b.size = f.size;
    // a tab brought back with unsaved edits has no baseline: the disk differing from the edits is not a change on disk
    if (first && C.dirty.peek()) return;
    C.diskChanged(text, b.name);
  } catch (e) {
    if (staleError(e) && !goneNoted.has(b)) { goneNoted.add(b); showToast(uiText("{1} can no longer be read from disk. Save writes it again.", b.name), 6000, { kind: 'warn' }); }
  } finally { looking = false; }
}

/* ------------------------------------------------------------ streamed export */

/** A big export written to a file as it is made: the Save picker, then `createWritable` pieces. `begin` / `append` fit
 *  writeCsvPieces (panels/analysis/csvWrite.ts); `abort` throws the half file away (the browser keeps the old file until close). */
export function fileSink(suggested: string, mime = 'text/csv', ext = '.csv') {
  let w: any = null;
  return {
    async begin(text: string): Promise<string | null> {
      let h: any;
      try { h = await win().showSaveFilePicker({ suggestedName: suggested, types: [{ description: 'CSV', accept: { [mime]: [ext] } }], id: 'bsc-exports' }); }
      catch (e) { if (aborted(e)) return null; throw e; }
      w = await h.createWritable();
      await w.write(text);
      return String(h.name);
    },
    async append(_name: string, text: string, last: boolean): Promise<void> {
      if (text) await w.write(text);
      if (last) { await w.close(); w = null; }
    },
    async abort(): Promise<void> { try { await w?.abort(); } catch { /* closed */ } w = null; },
  };
}

/* ------------------------------------------------------------ start */

let started = false;
export async function startWebFiles(): Promise<void> {
  if (started) return;
  started = true;
  if (!fsaAvailable()) {
    // Firefox, Safari: no way to write back to a file, so the menu says what Save does
    const { getCommand, commandsVersion } = await import('../shell/commands');
    const c = getCommand('file.save');
    if (c) { c.label = 'Save (downloads a copy)'; commandsVersion.value++; }
    return;
  }
  // tabs closed, or turned into another document, lose their file
  C.docs.subscribe(list => {
    for (const t of boundTabs()) {
      const tab = list.find(x => x.id === t), b = handleOfTab(t);
      if (!tab || !b || tab.path !== b.name) unbindTab(t);
    }
  });
  effect(() => { void syncRecentMenu(recentList.value).catch(e => console.warn('recent menu', e)); });
  await refreshRecent();
  // the stored files no recent list and no stored tab needs are dropped
  try {
    const raw = localStorage.getItem('bspice.session.v1');
    const keep = raw ? (JSON.parse(raw).tabs ?? []).map((t: { handle?: string }) => t?.handle).filter(Boolean) : [];
    await getStore().prune(keep);
  } catch { /* storage unavailable */ }
  // looked at every 0.5 s whether 2 s have passed (a timer that fires a hair early would otherwise skip a whole turn)
  setInterval(() => { void lookAtFile(); }, 500);
  document.addEventListener('visibilitychange', () => { void lookAtFile(true); });
  C.activeDoc.subscribe(() => { void lookAtFile(true); });
  // automated runs (?e2e=1): the pieces the QA script drives (tools/qa/web-files.mjs)
  if (/[?&]e2e=1/.test(location.search)) void import('../panels/analysis/csvWrite').then(csv => { (window as any).__bsWebFiles = { csv, store: getStore, saveWeb, openHandle, openPicked, openRecent, lookAtFile, handleOfTab, boundTabs, recentList, fileSink, ensurePermission }; });
}
