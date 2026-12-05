// UI state owned by the ui-shell agent: view mode, dialogs, menus, panels, activity log, agent presence.
import { signal, computed, effect } from '@preact/signals';

export type ViewMode = 'schematic' | 'analysis' | 'split';
export type DialogId = 'examples' | 'palette' | 'wizard' | 'simsetup' | 'about' | 'shortcuts' | 'model' | 'import' | 'export' | 'module' | 'update' | 'share' | 'report' | 'whatsnew' | 'calc' | 'calcpick' | 'claude' | 'problem' | 'suggest' | null;
export type ScopeTab = 'scope' | 'bode' | 'fft';
export type SidePanel = 'inspector' | 'diagnostics' | 'activity';
export type Author = 'user' | `ai:${string}`;

export interface ActivityEntry {
  id: number;
  time: number; // epoch ms
  /** 'notice': a toast, kept so a message that has gone can be read again */
  author: Author | 'notice';
  summary: string;
  partIds: string[];
}

export interface AgentPresence {
  name: string;
  action: string;
}

export const viewMode = signal<ViewMode>('schematic');
/** A signal remembered per viewer under `key` (localStorage `bs.prefs`); automated runs start from the defaults. */
export function rememberPref<T>(key: string, s: { value: T; peek(): T }, ok: (v: unknown) => boolean) {
  if (automated) return;
  try { const v = JSON.parse(localStorage.getItem('bs.prefs') || '{}')[key]; if (v !== undefined && ok(v)) s.value = v as T; } catch { /* no prefs yet */ }
  effect(() => {
    const v = s.value;
    try { const all = JSON.parse(localStorage.getItem('bs.prefs') || '{}'); all[key] = v; localStorage.setItem('bs.prefs', JSON.stringify(all)); } catch { /* session only */ }
  });
}
export const dialog = signal<DialogId>(null);
export const openMenu = signal<string | null>(null);
export const scopeTab = signal<ScopeTab>('scope');
export const sidePanel = signal<SidePanel>('inspector');
// Theme and voltage colours are remembered per viewer (localStorage `bs.view`); automated runs (puppeteer, ?e2e) start
// from the defaults every time so one test's choice cannot leak into the next.
const VIEW_KEY = 'bs.view';
const automated = typeof navigator !== 'undefined' && (navigator.webdriver || (typeof location !== 'undefined' && /[?&]e2e\b/.test(location.search)));
function savedView(): { theme?: string; themeId?: string; vcolor?: string; look?: string; lookPicked?: boolean } {
  if (automated) return {};
  try { return JSON.parse(localStorage.getItem(VIEW_KEY) || '{}') || {}; } catch { return {}; }
}
/** no `bs.view` yet: a new install (every earlier version writes it on its first start) */
export const freshView = !automated && (() => { try { return localStorage.getItem(VIEW_KEY) === null; } catch { return false; } })();
const view0 = savedView();
/** View > Theme (0.8.2): Dark (the default), Graphite (dark, lifted), Slate (dark, a cool blue-gray, after 0.8.2), Gray (light,
 *  no white) and Light. Each sits on a
 *  base ground, dark or light (`theme`), which the canvas, the plots, exports and reports follow; the variant adds its
 *  own colours on top (data-theme, styles/tokens.css). Up to 0.8.1 only `theme` was saved: a saved light stays Light. */
export type ThemeId = 'dark' | 'graphite' | 'slate' | 'gray' | 'light';
export const THEMES: { id: ThemeId; label: string; base: 'dark' | 'light'; note: string }[] = [
  { id: 'dark', label: 'Dark', base: 'dark', note: 'near-black, the default' },
  { id: 'graphite', label: 'Graphite', base: 'dark', note: 'dark gray, softer than Dark' },
  { id: 'slate', label: 'Slate', base: 'dark', note: 'blue-gray, between Graphite and Gray' },
  { id: 'gray', label: 'Gray', base: 'light', note: 'light gray, softer than Light' },
  { id: 'light', label: 'Light', base: 'light', note: 'white panels' },
];
const isThemeId = (t: unknown): t is ThemeId => THEMES.some(x => x.id === t);
export const themeId = signal<ThemeId>(isThemeId(view0.themeId) ? view0.themeId : view0.theme === 'light' ? 'light' : 'dark');
/** the base ground of the theme in use: 'dark' or 'light' */
export const theme = computed<'dark' | 'light'>(() => THEMES.find(x => x.id === themeId.value)?.base ?? 'dark');
/** pick a theme (View > Theme, the command palette, the browser viewer's button) */
export function pickTheme(t: ThemeId) { themeId.value = t; }
/** Ctrl+Shift+L: the next theme in the menu's order, Dark > Graphite > Slate > Gray > Light > Dark */
export function nextTheme() { const i = THEMES.findIndex(x => x.id === themeId.peek()); themeId.value = THEMES[(i + 1) % THEMES.length].id; }
export const voltageColours = signal<'standard' | 'design'>(view0.vcolor === 'design' ? 'design' : 'standard');
/** View > Live look: Classic (the look up to 0.3.x) or New (one absolute voltage scale, dots sized by current).
 *  New is the default for everyone (0.4.1); a look the user picked in the menu is kept. (0.4.0 saved its default
 *  as if picked, so its "classic" without `lookPicked` is not a choice.) Automated runs keep Classic for the checks. */
const lookPicked = signal<boolean>(view0.lookPicked === true);
export const liveLook = signal<'classic' | 'new'>(lookPicked.peek() && (view0.look === 'new' || view0.look === 'classic') ? view0.look : automated ? 'classic' : 'new');
/** the user's choice in View > Live look (remembered as picked) */
export function pickLiveLook(l: 'classic' | 'new') { lookPicked.value = true; liveLook.value = l; }
rememberPref('viewMode', viewMode, v => v === 'schematic' || v === 'analysis' || v === 'split');
if (!automated) effect(() => {
  const v = JSON.stringify({ theme: theme.value, themeId: themeId.value, vcolor: voltageColours.value, look: liveLook.value, ...(lookPicked.value ? { lookPicked: true } : {}) });
  try { localStorage.setItem(VIEW_KEY, v); } catch { /* storage blocked: the choice lasts for this session */ }
});
/** Panes the user hid (View > Hide library / inspector / dock), remembered per viewer like the theme. */
export type Pane = 'lib' | 'side' | 'dock';
const PANES_KEY = 'bs.panes';
function savedPanes(): Pane[] {
  if (automated) return [];
  try { const v = JSON.parse(localStorage.getItem(PANES_KEY) || '[]'); return Array.isArray(v) ? v.filter((p): p is Pane => ['lib', 'side', 'dock'].includes(p)) : []; } catch { return []; }
}
export const hiddenPanes = signal<Pane[]>(savedPanes());
if (!automated) effect(() => { const v = JSON.stringify(hiddenPanes.value); try { localStorage.setItem(PANES_KEY, v); } catch { /* session only */ } });
export function togglePane(p: Pane) {
  const h = hiddenPanes.peek();
  hiddenPanes.value = h.includes(p) ? h.filter(x => x !== p) : [...h, p];
  requestAnimationFrame(() => window.dispatchEvent(new Event('resize'))); // canvases and the toolbar re-measure
}
/** Bring a hidden pane back: a command that needs it (a dock tab key, / search, My parts) shows it instead of acting
 *  on something the user cannot see. */
export function showPane(p: Pane) { if (hiddenPanes.peek().includes(p)) togglePane(p); }
export const activeTool = signal<string>('select');
export const docTitle = signal('rectifier_ldo.bsc');
export const docSaved = signal(true);

/** Last edit author per part id; drives the AI badge in the inspector. */
export const lastAuthor = signal<Record<string, Author>>({});

export const activity = signal<ActivityEntry[]>([]);
export const agentPresence = signal<AgentPresence | null>(null);
export const followAI = signal(true);
/** An AI agent has talked to this window this session (the Follow AI pill appears only then). */
export const agentSeen = signal(false);
effect(() => { if (agentPresence.value) agentSeen.value = true; });
/** Part ids highlighted by clicking an activity entry or diagnostic. */
export const highlight = signal<{ parts: string[]; points: [number, number][] }>({ parts: [], points: [] });

export type ToastKind = 'info' | 'ok' | 'warn' | 'error';
export interface ToastAction { label: string; run: () => void }
/** A second, plain link on a toast (the web app's update notice: What's new). */
export interface ToastLink { label: string; href: string }
export interface Toast { id: number; text: string; kind: ToastKind; at: number; action?: ToastAction; link?: ToastLink }
/** Toasts on screen, oldest first (at most 3). */
export const toasts = signal<Toast[]>([]);

let nextId = 1;
export function logActivity(author: Author | 'notice', summary: string, partIds: string[] = []): ActivityEntry {
  const e: ActivityEntry = { id: nextId++, time: Date.now(), author, summary, partIds };
  const list = activity.value;
  activity.value = list.length >= 2000 ? [...list.slice(-1999), e] : [...list, e];
  if (partIds.length) {
    const la = { ...lastAuthor.value };
    for (const p of partIds) la[p] = author as Author;
    lastAuthor.value = la;
  }
  return e;
}

/** Show a toast for `ms` (default 2.4 s; failures and warnings pass longer so they are read, not missed). `kind` colours
 *  it (failures are recognised by their wording when not given); `action` adds one button (Undo, Open Diagnostics).
 *  Click dismisses, hovering keeps it, up to 3 stack, and each is logged to Activity as a notice. */
export function showToast(text: string, ms = 2400, opts: { kind?: ToastKind; action?: ToastAction; link?: ToastLink } = {}) {
  text = plainToastText(text);
  // long messages (failures with their reason) stay long enough to read: about 45 ms per character, up to 10 s
  ms = Math.max(ms, Math.min(10000, 1000 + text.length * 45), opts.action ? 6000 : 0);
  const kind = opts.kind ?? (/\b(failed|cannot|could not|error|refused|not found)\b/i.test(text) ? 'error' : 'info');
  // the same message again while it is still up (a failing retry, two listeners for one event) is one toast that starts its
  // time over, not a second and third one stacked on top of the first
  const same = toasts.peek().find(x => x.text === text && x.kind === kind);
  if (same) {
    toastTimers.get(same.id)?.stop();
    toastTimers.set(same.id, toastTimer(same.id, ms));
    toasts.value = [...toasts.peek().filter(x => x !== same), { ...same, at: Date.now() }];
    return;
  }
  const t: Toast = { id: toastSeq++, text, kind, at: Date.now(), action: opts.action, link: opts.link };
  const list = [...toasts.peek(), t];
  for (const old of list.slice(0, -3)) toastTimers.get(old.id)?.stop();
  toasts.value = list.slice(-3);
  toastTimers.set(t.id, toastTimer(t.id, ms));
  logActivity('notice', text);
}
/** The words a person reads in a toast: the internal author tag of a refused edit ("Edit rejected (user): label needs a name"
 *  is the diagnostic's text, written for the AI agent that gets it back) becomes plain words. */
export function plainToastText(text: string): string {
  return text.replace(/^Edit rejected \([\w-]+\): ?/, 'That change was not made: ');
}
/** What went wrong with a file, in words a person can act on: the engine's raw parser text ("Unexpected token '<', ...") says nothing. */
export function plainFileError(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  if (e instanceof SyntaxError || /^(Unexpected (token|end of|non-whitespace)|Expected |JSON\.parse|.* is not valid JSON)/i.test(m)) return 'it is not a BetterSPICE file (the text inside is not valid JSON)';
  return m;
}
let toastSeq = 1;
const toastTimers = new Map<number, { pause(): void; resume(): void; stop(): void }>();
function toastTimer(id: number, ms: number) {
  let left = ms, start = Date.now(), h: ReturnType<typeof setTimeout> | null = setTimeout(() => dismissToast(id), ms);
  return {
    pause() { if (h) { clearTimeout(h); h = null; left -= Date.now() - start; } },
    resume() { if (!h) { start = Date.now(); h = setTimeout(() => dismissToast(id), Math.max(1200, left)); } },
    stop() { if (h) clearTimeout(h); h = null; toastTimers.delete(id); },
  };
}
export function dismissToast(id: number) { toastTimers.get(id)?.stop(); toasts.value = toasts.peek().filter(t => t.id !== id); }
export function holdToast(id: number, hold: boolean) { const t = toastTimers.get(id); if (hold) t?.pause(); else t?.resume(); }

export function openDialog(d: DialogId) { openMenu.value = null; dialog.value = d; }
export function closeDialog() { dialog.value = null; }

export const isAIActing = computed(() => agentPresence.value !== null);

/**
 * Epoch ms until which AI ops must be rejected (set by Take over). The agent bridge reads it with isAIBlocked()
 * and answers every AI op with the error "user took over" while it is in the future.
 */
export const aiBlockedUntil = signal(0);
export const TAKE_OVER_MS = 10_000;
export function isAIBlocked(now = Date.now()) { return now < aiBlockedUntil.peek(); }

export function takeOver() {
  const p = agentPresence.value;
  agentPresence.value = null;
  followAI.value = false;
  aiBlockedUntil.value = Date.now() + TAKE_OVER_MS;
  logActivity('user', p ? `Took over from ${p.name}. AI edits are blocked for 10 s` : 'Took over. AI edits are blocked for 10 s');
}

// ---------- Console (ctrl block log() output and script errors) ----------
export interface ConsoleEntry { id: number; time: number; simTime?: number; part: string; level: 'log' | 'warn' | 'error'; text: string }
export const consoleLog = signal<ConsoleEntry[]>([]);
let consoleId = 1;
const CONSOLE_MAX = 5000;
let consoleQueue: ConsoleEntry[] = [];
export function pushConsole(part: string, text: string, level: 'log' | 'warn' | 'error' = 'log', simTime?: number) {
  // the lines of one frame land in one update (one copy of the list, one render), not one per line
  if (!consoleQueue.length) queueMicrotask(() => {
    const q = consoleQueue; consoleQueue = [];
    const l = consoleLog.peek();
    consoleLog.value = l.length + q.length > CONSOLE_MAX ? [...l, ...q].slice(-CONSOLE_MAX) : [...l, ...q];
  });
  consoleQueue.push({ id: consoleId++, time: Date.now(), simTime, part, level, text });
}

/** A long piece of work the page cannot answer during (opening a circuit of many megabytes): the shell shows this text with
 *  a spinner that keeps turning while the page is busy (a compositor animation), so the page never looks frozen. HX4-16. */
export const busyNote = signal<string | null>(null);
const frames = (n: number) => new Promise<void>(res => { const step = (k: number) => (k <= 0 ? setTimeout(res, 0) : requestAnimationFrame(() => step(k - 1))); step(n); });
/** Show `label` (painted first), run `work`, and clear it once the frames after the work (drawing, the live view's
 *  start) have run too. */
export async function whileBusy<T>(label: string, work: () => T | Promise<T>): Promise<T> {
  busyNote.value = label;
  try {
    if (typeof requestAnimationFrame === 'function') await frames(2);
    const r = await work();
    if (typeof requestAnimationFrame === 'function') await frames(3);
    return r;
  } finally { busyNote.value = null; }
}

