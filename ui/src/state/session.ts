// Start-up session restore. Every open tab (in order, with the shown one) is kept in browser storage a moment after each
// change, next to the autosave copy (state/autosave.ts calls saveSession from autosaveNow). The next start reopens them:
// saved files are read from disk again, examples and never-saved circuits come back from their kept text, unsaved edits
// stay unsaved. With nothing to restore the app opens one blank sheet, not an example.
// File > "Reopen last session on start" turns this off; the app then starts blank every time (a copy of unsaved work
// left by a crash is still offered, as before).
import { signal } from '@preact/signals';
import * as C from './circuit';
import * as D from '../agent/desktop';
import { showToast, rememberPref } from './ui';
import { keepFailed } from './autosave';
import { otherTabAlive, tabId } from './tabs';
import { handleIdOfTab } from '../web/tabHandles';
import { buildSession, parseSession, planRestore, reopenedNote, skippedNote, type SessionTab } from './sessionCore';

export const SESSION_KEY = 'bspice.session.v1';

/** File > Reopen last session on start (remembered with the other preferences). */
export const restoreOnStart = signal(true);
rememberPref('restoreSession', restoreOnStart, v => typeof v === 'boolean');

let restoring = false;

/** Keep the open tabs now (or forget the session when restoring is switched off). */
export function saveSession() {
  if (restoring) return; // a half-restored list must not replace the whole one
  if (otherTabAlive()) return; // two browser tabs: the stored list stays the one the first wrote, not whichever wrote last
  try {
    if (!restoreOnStart.peek()) { localStorage.removeItem(SESSION_KEY); return; }
    const list = C.sessionDocs().map(t => { const handle = handleIdOfTab(t.id); return handle ? { ...t, handle } : t; });
    if (!list.length) return;
    const s = { ...buildSession(list, Math.max(0, list.findIndex(t => t.id === C.activeDoc.peek()))), tab: tabId };
    try { localStorage.setItem(SESSION_KEY, JSON.stringify(s)); }
    catch {
      // storage full: keep the files and the unsaved work, drop the examples (they can be opened again)
      const lean = { ...s, tabs: s.tabs.filter(t => t.kind === 'file' || t.dirty || !t.example) };
      localStorage.setItem(SESSION_KEY, JSON.stringify(lean));
    }
  } catch { /* storage unavailable: autosave already says so */ }
}

/** The start tab is still the untouched built-in example (nothing opened over it, nothing edited). */
function startDemoUntouched(): boolean {
  const t0 = C.docs.peek().find(t => t.id === 0);
  return !!t0 && !!t0.example && !t0.path && !t0.dirty && (C.activeDoc.peek() !== 0 || C.activity.peek().length === 0);
}

async function reopen(plan: { tabs: SessionTab[]; active: number }, savedAt: number): Promise<number> {
  const known = new Set(C.docs.peek().map(t => t.id));
  const ids: (number | null)[] = [];
  const skipped: { title: string; why: string }[] = [];
  const failed: { title: string; path: string | null; text: string }[] = [];
  for (const t of plan.tabs) {
    let text = t.text ?? '';
    if (t.kind === 'file' && !t.dirty) {
      const open = C.docs.peek().find(x => x.path && t.path && x.path.toLowerCase() === t.path.toLowerCase());
      if (open) { ids.push(open.id); continue; }
      try { text = await D.readText(t.path!); } catch (e) { skipped.push({ title: t.title, why: /No such file|not found|cannot find|os error 2|os error 3/i.test(String(e)) ? 'the file is missing' : 'the file cannot be read' }); ids.push(null); continue; }
    }
    const id = C.openTab(text, t.path, 'file');
    if (id === null) { skipped.push({ title: t.title, why: 'the circuit could not be opened' }); if (t.text) failed.push({ title: t.title, path: t.path, text: t.text }); ids.push(null); continue; }
    // the hosted web app: the tab is bound to its file again, so Save writes back to it (web/files.ts)
    if (t.handle) await (await import('../web/files')).restoreHandle(id, t.handle);
    if (t.example) C.markExample();
    if (t.dirty) { if (Array.isArray(t.sheetFiles)) C.adoptSheetFiles(t.sheetFiles.filter(f => typeof f === 'string')); C.markUnsaved(); C.setRestoredBase(t.base, id); }
    ids.push(id);
  }
  // a file the user asked for while this ran (double-clicked in Explorer) is what they want to see; otherwise the tab that
  // was shown, or the nearest one before it that opened
  const mine = new Set(ids);
  const asked = C.docs.peek().filter(t => !known.has(t.id) && !mine.has(t.id)).pop();
  if (asked) C.switchTab(asked.id);
  else for (let k = plan.active; k >= 0; k--) { const id = ids[k]; if (id != null) { C.switchTab(id); break; } }
  if (failed.length) keepFailed(savedAt, failed);
  // the unsaved circuits that came back are said, as the autosave recovery says them (state/autosave.ts), with any
  // tab that did not
  const unsaved = plan.tabs.filter((t, k) => t.dirty && ids[k] != null).length;
  const note = [reopenedNote(unsaved, new Date(savedAt).toLocaleString()), skippedNote(skipped)].filter(Boolean).join(' ');
  const n = ids.filter(x => x != null).length;
  if (note) showToast(note, 9000);
  return n;
}

/**
 * The start-up document policy, run once before autosave listens. Reopens the last session when asked to and there is
 * one; otherwise offers what a crash left unsaved (`recover`). Then the built-in example the app starts with is closed,
 * so the app opens on what the user had, or on one blank sheet (the canvas then shows its own "Empty sheet" hint).
 * `discarded`: the last close was "Don't save", so unsaved edits are not brought back. `fresh`: "Start fresh" after a crash
 * (state/autosave.ts): nothing is reopened, the app starts on one blank sheet.
 */
export async function startupDocs(discarded: boolean, recover: (session?: { tab: string; time: number }) => number, another = false, fresh = false): Promise<void> {
  restoring = true;
  try {
    let raw: string | null = null;
    try { raw = localStorage.getItem(SESSION_KEY); } catch { /* storage unavailable */ }
    // `another`: a second browser tab starts blank, the first one has the session's tabs
    const s = restoreOnStart.peek() && !another && !fresh ? parseSession(raw) : null;
    if (s) {
      await reopen(planRestore(s, discarded), s.time);
      // unsaved circuits other browser tabs left behind (closed or crashed while this session was kept) are not in the
      // session: they come back too. The copy of the tab that wrote the session holds the session's own circuits
      // after "Don't save" the discarded copies are gone already (autosave.ts): what is left is newer work
      if (s.tab) recover({ tab: s.tab, time: s.time });
    } else if (!another && !fresh) recover();
    if (startDemoUntouched()) C.closeTab(0); // the last tab becomes one blank, untitled sheet
  } finally { restoring = false; }
  saveSession();
  watchSession();
}

let watching = false;
/** The start-up session has been restored (the tabs of last time are back). */
export const sessionStarted = () => watching;
/** Keep the stored tabs current: shortly after tabs open, close, switch or turn unsaved (edits are kept by autosave's
 *  timer), and when the page is hidden or closed. */
function watchSession() {
  if (watching) return;
  watching = true;
  let t: ReturnType<typeof setTimeout> | null = null;
  const soon = () => { if (t) clearTimeout(t); t = setTimeout(() => { t = null; saveSession(); }, 250); };
  C.docs.subscribe(soon);
  C.activeDoc.subscribe(soon);
  restoreOnStart.subscribe(soon);
  window.addEventListener('pagehide', saveSession);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveSession(); });
}
