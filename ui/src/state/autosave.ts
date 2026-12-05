// Autosave and crash recovery. Every document with unsaved edits is copied to localStorage a moment after each change
// (browser and desktop WebView alike); on the next start, copies left behind (the window was closed, crashed or the
// tab reloaded without saving) are reopened in their own tabs, marked unsaved, with a toast saying so. A copy is
// dropped once its document is saved or closed. In a plain browser, leaving the page with unsaved edits asks first
// (the desktop app asks in its own close handler).
// After a run that ended without closing (a crash, the app was stopped, the power went: the desktop app's marker file, or
// a browser tab's heartbeat left behind) the start asks first: Reopen, or Start fresh, which keeps the copies for
// KEEP_DAYS for File > Recover unsaved circuits (state/crashCore.ts, shell/CrashPrompt.tsx).
import * as C from './circuit';
import { showToast } from './ui';
import { saveSession, startupDocs, SESSION_KEY, restoreOnStart } from './session';
import { parseSession } from './sessionCore';
import { tabId, tabAlive, otherTabAlive, beat, forgetTab, startHeartbeat, claimTabId, leftBehind, oneWindow } from './tabs';
import { KEEP_DAYS, KEEP_MS, addKept, mergeDocs, parseKept, type CopyDoc } from './crashCore';
import { askAfterCrash } from './crashAsk';

export const AUTOSAVE_KEY = 'bspice.autosave.v1';
/** Each browser tab keeps its own copy (`bspice.autosave.v1.<tab id>`); the bare key is what older versions wrote, for all tabs. */
// a function: a duplicated tab's id changes at start (claimTabId)
const ownKey = () => `${AUTOSAVE_KEY}.${tabId}`;
const keysOfCopies = (): string[] => {
  const out: string[] = [];
  for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k && (k === AUTOSAVE_KEY || k.startsWith(AUTOSAVE_KEY + '.'))) out.push(k); }
  return out;
};
/** Remove every autosave copy (the desktop app, one window: "Don't save" on close drops what the last run kept). */
export function dropAllAutosave() { try { for (const k of keysOfCopies()) localStorage.removeItem(k); } catch { /* storage unavailable */ } }
/** The copies written at or before `at` (ms): what a "Don't save" discarded, `at` its cutoff. Unsaved work written after it
 *  is not among them (it is recovered after a crash as usual). */
export function copiesBefore(at: number): string[] {
  const out: string[] = [];
  try {
    for (const k of keysOfCopies()) {
      let t = 0;
      try { t = Number(JSON.parse(localStorage.getItem(k) ?? '{}').time) || 0; } catch { /* unreadable: old enough */ }
      if (t <= at) out.push(k);
    }
  } catch { /* storage unavailable */ }
  return out;
}
/** Copies that did not reopen at the last start (kept for the user or support, never overwritten by autosave). */
export const AUTOSAVE_FAILED_KEY = 'bspice.autosave.failed';
interface Saved { time: number; docs: { title: string; path: string | null; text: string; sheetFiles?: string[]; base?: string }[] }
/** Put copies that did not reopen beside the ones kept there before (the same copy once). Every writer of the key replaced
 *  it, so a second failure deleted a copy whose toast had said it was kept. */
export function keepFailed(time: number, docs: Saved['docs']) {
  let had: Saved['docs'] = [];
  try { const o = JSON.parse(localStorage.getItem(AUTOSAVE_FAILED_KEY) ?? 'null'); if (o && Array.isArray(o.docs)) had = o.docs.filter((d: any) => typeof d?.text === 'string'); } catch { /* unreadable: replaced */ }
  try { localStorage.setItem(AUTOSAVE_FAILED_KEY, JSON.stringify({ time, docs: mergeDocs(had, docs) } satisfies Saved)); } catch { /* storage unavailable */ }
}

let timer: ReturnType<typeof setTimeout> | null = null;
let warned = false;

/** Write the unsaved documents now (or clear the copy when nothing is unsaved). Returns how many were kept. */
export function autosaveNow(): number {
  if (timer) { clearTimeout(timer); timer = null; }
  const docs = C.dirtyDocs();
  try {
    beat();
    if (!docs.length) localStorage.removeItem(ownKey());
    else localStorage.setItem(ownKey(), JSON.stringify({ time: Date.now(), docs } satisfies Saved));
    warned = false;
    saveSession();
  } catch (e) {
    // never silent: a full or blocked storage means unsaved work is not protected
    if (!warned) { warned = true; showToast(`Autosave failed (${e instanceof Error ? e.message : String(e)}): save your work with Ctrl+S.`, 8000); }
  }
  return docs.length;
}

function schedule() {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => { timer = null; autosaveNow(); }, 1500);
}

/** Reopen documents an earlier session left unsaved. Returns how many were recovered. `session`: a stored session was
 *  just reopened, written by browser tab `tab` at `time`: that tab's copy is the session's own unsaved circuits (taken
 *  over, not reopened twice) unless it is newer than the session (the session was not written while another tab was open). */
export function recoverAutosave(session?: { tab: string; time: number }): number {
  // this tab's own copy (it was reloaded), the copies of tabs that stopped, and the bare key of older versions; never the
  // copy of a tab that is open right now: that is its live work, not a crash leftover
  let saved: Saved | null = null;
  const claimed: string[] = [];
  try {
    for (const k of keysOfCopies()) {
      const id = k === AUTOSAVE_KEY ? '' : k.slice(AUTOSAVE_KEY.length + 1);
      if (id && tabAlive(id)) continue;
      let one: Saved | null = null;
      try { const s = localStorage.getItem(k); one = s ? JSON.parse(s) : null; } catch { one = null; }
      claimed.push(k);
      if (!one || !Array.isArray(one.docs) || !one.docs.length) continue;
      if (session && id === session.tab && !(Number(one.time) > session.time)) continue;
      saved = saved ? { time: Math.max(saved.time, one.time), docs: [...saved.docs, ...one.docs] } : one;
    }
    // taken over: the copies move into this tab's own, which autosaveNow writes below
    for (const k of claimed) { localStorage.removeItem(k); if (k !== AUTOSAVE_KEY && k !== ownKey()) forgetTab(k.slice(AUTOSAVE_KEY.length + 1)); }
  } catch { /* storage unavailable */ }
  if (!saved || !Array.isArray(saved.docs) || !saved.docs.length) return 0;
  const n = openCopies(saved, 'Recovered');
  autosaveNow();
  return n;
}

/** Open kept copies in their own tabs, marked unsaved, and say so (`verb`: "Recovered", "Reopened"). Returns how many opened. */
function openCopies(saved: Saved, verb: string): number {
  let n = 0;
  const when = new Date(saved.time).toLocaleString();
  const failed: Saved['docs'] = [];
  for (const d of saved.docs) {
    if (typeof d?.text !== 'string') continue;
    const id = C.openTab(d.text, d.path ?? null, 'file');
    // a copy that does not open is kept aside (the next autosave would overwrite it), never dropped silently
    if (id === null) { failed.push(d); continue; }
    // the recovered copy is not on disk yet; its file-backed sheets came embedded and are saved to their files again
    if (Array.isArray(d.sheetFiles)) C.adoptSheetFiles(d.sheetFiles.filter((f: unknown) => typeof f === 'string'));
    C.markUnsaved();
    C.setRestoredBase(typeof d.base === 'string' ? d.base : undefined);
    n++;
  }
  if (failed.length) keepFailed(saved.time, failed);
  const lost = failed.length ? ` ${failed.map(d => d.title).join(', ')} could not be reopened. The copy is kept in browser storage under "${AUTOSAVE_FAILED_KEY}".` : '';
  if (n) showToast(`${verb} ${n} unsaved circuit${n > 1 ? 's' : ''} from ${when}. Save to keep ${n > 1 ? 'them' : 'it'}.${lost}`, 9000);
  else if (lost) showToast(`An autosaved circuit from ${when} could not be reopened:${lost}`, 10000);
  return n;
}

/* ---------- after a run that ended without closing ---------- */

/** The copies "Start fresh" put aside (state/crashCore.ts KeptSet), dropped after KEEP_DAYS. */
export const AUTOSAVE_KEPT_KEY = 'bspice.autosave.kept';

/** What a start would reopen as unsaved, without taking it, by the same rules as Reopen (session.ts startupDocs and
 *  recoverAutosave): the unsaved tabs of the stored session, and the copies of tabs that are not open, except the copy of
 *  the tab that wrote the session when it is not newer (it holds the same circuits). `keys`: every copy's storage key. */
function pendingCopies(): { keys: string[]; docs: CopyDoc[]; time: number } {
  const keys: string[] = [];
  let docs: CopyDoc[] = [];
  let time = 0;
  try {
    const s = restoreOnStart.peek() ? parseSession(localStorage.getItem(SESSION_KEY)) : null;
    if (s) {
      const unsaved = s.tabs.filter(t => t.dirty && typeof t.text === 'string');
      if (unsaved.length) time = s.time;
      docs = unsaved.map(t => ({ title: t.title, path: t.path, text: t.text!, ...(t.sheetFiles ? { sheetFiles: t.sheetFiles } : {}), ...(t.base ? { base: t.base } : {}) }));
    }
    for (const k of keysOfCopies()) {
      const id = k === AUTOSAVE_KEY ? '' : k.slice(AUTOSAVE_KEY.length + 1);
      if (id && tabAlive(id)) continue;
      let one: Saved | null = null;
      try { const v = localStorage.getItem(k); one = v ? JSON.parse(v) : null; } catch { one = null; }
      keys.push(k);
      if (!one || !Array.isArray(one.docs)) continue;
      if (s?.tab && id === s.tab && !(Number(one.time) > s.time)) continue;
      docs = mergeDocs(docs, one.docs.filter(d => typeof d?.text === 'string'));
      time = Math.max(time, Number(one.time) || 0);
    }
  } catch { /* storage unavailable: nothing to ask about */ }
  return { keys, docs, time };
}

/** Start fresh: the unsaved copies move to the kept store (KEEP_DAYS) and the session is forgotten. False (and nothing
 *  changed) when the store cannot take them: the start then reopens them, nothing is lost. */
function keepAside(p: { keys: string[]; docs: CopyDoc[]; time: number }): boolean {
  try {
    const now = Date.now();
    localStorage.setItem(AUTOSAVE_KEPT_KEY, addKept(localStorage.getItem(AUTOSAVE_KEPT_KEY), { time: p.time || now, until: now + KEEP_MS, docs: p.docs }, now));
  } catch { return false; }
  try {
    for (const k of p.keys) { localStorage.removeItem(k); if (k !== AUTOSAVE_KEY && k !== ownKey()) forgetTab(k.slice(AUTOSAVE_KEY.length + 1)); }
    localStorage.removeItem(SESSION_KEY);
  } catch { /* storage unavailable: the copies stay where they were as well */ }
  return true;
}

/** The kept sets still in their time (the store is rewritten without the older ones). */
function keptSets(): ReturnType<typeof parseKept> {
  let raw: string | null = null;
  try { raw = localStorage.getItem(AUTOSAVE_KEPT_KEY); } catch { return []; }
  if (raw === null) return [];
  const sets = parseKept(raw);
  try {
    if (!sets.length) localStorage.removeItem(AUTOSAVE_KEPT_KEY);
    else if (sets.length !== (JSON.parse(raw).sets?.length ?? 0)) localStorage.setItem(AUTOSAVE_KEPT_KEY, JSON.stringify({ v: 1, sets }));
  } catch { /* storage unavailable */ }
  return sets;
}

/** File > Recover unsaved circuits: reopen what "Start fresh" kept. Returns how many circuits opened. */
export function recoverKept(): number {
  const sets = keptSets();
  if (!sets.length) { showToast(`No unsaved circuits are kept. After Start fresh they are kept for ${KEEP_DAYS} days.`, 6000); return 0; }
  const docs = sets.reduce<CopyDoc[]>((a, s) => mergeDocs(a, s.docs), []);
  const n = openCopies({ time: Math.max(...sets.map(s => s.time)), docs }, 'Reopened');
  // reopened: from now on the tabs' own autosave copies keep them
  try { localStorage.removeItem(AUTOSAVE_KEPT_KEY); } catch { /* storage unavailable */ }
  autosaveNow();
  return n;
}

/** Start autosaving (and, unless `recover` is false, reopen what an earlier session left unsaved). */
export function installAutosave(opts: { recover?: boolean; desktop?: boolean; session?: boolean } = {}) {
  // desktop: the cutoff of a "Don't save" whose copies are still to be dropped (src-tauri desktop.rs: the start time of the
  // first run after it; what was written before it belongs to the run that discarded), 0 for none
  let discardedAt = 0;
  // the stored session is the one "Don't save" left (its unsaved tabs were discarded)
  let discarded = false;
  // desktop: the last run did not close the normal way (its marker file, src-tauri desktop.rs)
  let unclean = false;
  // the desktop app is one window: no browser heartbeats (tabs.ts oneWindow)
  if (opts.desktop) oneWindow();
  const start = async () => {
    // a duplicated browser tab has the id of the tab it came from: it takes its own first
    if (!opts.desktop) await claimTabId();
    // another browser tab is open: its work is its own, this one starts blank (the web app only; the desktop app is one window)
    const another = !opts.desktop && otherTabAlive();
    // a browser tab: a heartbeat left behind (read before this page beats) is a page that stopped without closing
    const stopped = opts.desktop ? [] : leftBehind();
    const crashed = opts.desktop ? unclean : stopped.length > 0;
    if (!opts.desktop) { for (const id of stopped) if (id !== tabId) forgetTab(id); startHeartbeat(); }
    keptSets(); // drop what Start fresh kept longer than KEEP_DAYS
    // after a crash, ask before the unsaved circuits come back: Reopen (as below), or Start fresh (kept aside)
    let fresh = false;
    if (crashed && !discarded && !another && opts.recover !== false) {
      const p = pendingCopies();
      if (p.docs.length && await askAfterCrash(p.docs.map(d => d.title), new Date(p.time || Date.now()).toLocaleString()) === 'fresh') {
        fresh = keepAside(p);
        const n = p.docs.length;
        showToast(fresh ? `Started fresh. The ${n === 1 ? 'unsaved circuit is' : `${n} unsaved circuits are`} kept for ${KEEP_DAYS} days: File > Recover unsaved circuits reopens ${n === 1 ? 'it' : 'them'}.`
          : 'There is no room to keep the unsaved circuits aside, so they are reopened.', 9000);
      }
    }
    // session: reopen last time's tabs (or one blank sheet), see state/session.ts; otherwise only what a crash left unsaved
    if (opts.session) await startupDocs(discarded, session => (opts.recover !== false && !fresh ? recoverAutosave(session) : 0), another, fresh);
    if (opts.session) autosaveNow();
    else if (opts.recover !== false && !fresh) recoverAutosave();
    C.onChange(() => schedule());
    // saving, closing or switching documents changes `dirty` / `docs` without a document change
    C.docs.subscribe(() => schedule());
  };
  if (opts.desktop) {
    // desktop: after "Don't save" on close the Rust side leaves a marker, and the copies and session written before its
    // cutoff are dropped, not recovered. The marker stays until a start finds none of them left: WebView2 writes its storage to disk
    // later than the page changes it, so the drop of a start that was quit soon after can be lost (V5)
    import('@tauri-apps/api/core')
      .then(async ({ invoke }) => {
        const [d, u] = await Promise.all([invoke<number | boolean>('take_autosave_discarded'), invoke<boolean>('take_unclean_exit').catch(() => false)]);
        unclean = !!u;
        // an older backend answers true (taken once): everything kept so far was discarded
        discardedAt = typeof d === 'number' ? d : d ? Date.now() : 0;
        if (!discardedAt) return;
        const old = copiesBefore(discardedAt);
        let s: ReturnType<typeof parseSession> = null;
        try { s = parseSession(localStorage.getItem(SESSION_KEY)); } catch { /* storage unavailable */ }
        discarded = !!s && s.time <= discardedAt;
        try { for (const k of old) localStorage.removeItem(k); } catch { /* storage unavailable */ }
        // nothing of the discarded work was left: the drop is on disk, the marker has done its work
        if (!old.length && !discarded) await invoke('autosave_discard_done').catch(() => { /* an older backend: it took the marker already */ });
      })
      .catch(e => console.warn('take_autosave_discarded failed. Recovering the autosave copy', e))
      .finally(() => { void start(); });
  } else void start();
  if (!opts.desktop) {
    window.addEventListener('beforeunload', e => {
      autosaveNow();
      if (C.docs.peek().some(t => t.dirty)) { e.preventDefault(); e.returnValue = ''; }
    });
  }
}
