import { uiText } from '@/locales/language';
// In-app user guide: where it is shown and where it is open. The text itself (generated from the manual sources by
// tools/manual/guide.mjs into public/guide/) loads on first use (guide/data.ts), so none of it is in the startup path.
// Three places, one view: a floating panel (default, works over dialogs), a tab of the dock, a pop-out window.
import { signal, computed } from '@preact/signals';
import { rememberPref, showToast, showPane } from '@/state/ui';
import { dockExtra } from '@/panels/dock-state';
import { popOut, popouts, dockBack, dockOut } from '@/panels/scope/popout';
import { setPaneSize } from '@/shell/Resizer';

export type GuidePlace = 'float' | 'dock' | 'popout';
/** where F1 opens the guide: the floating panel or the dock tab (a pop-out is a state, not a setting) */
export const guideMode = signal<'float' | 'dock'>('float');
rememberPref('guideMode', guideMode, v => v === 'float' || v === 'dock');
/** the floating panel is shown */
export const guideFloat = signal(false);
/** the window the floating panel is in: 0 = the main window, else the id of a pop-out (F1 pressed in a pop-out) */
export const guideHost = signal(0);
export const guideOut = computed(() => popouts.value.find(p => p.kind === 'guide') ?? null);
export const guidePlace = computed<GuidePlace>(() => guideOut.value ? 'popout' : guideMode.value);
/** whether the guide is on screen anywhere */
export const guideShown = computed(() => !!guideOut.value || (guideMode.value === 'dock' ? dockExtra.value === 'guide' : guideFloat.value));

export interface GuideNav { id: string; n: number }
/** current place in the guide: a section id ('toc' = the contents); n changes on every jump so a repeat jump scrolls again */
export const guideNav = signal<GuideNav>({ id: 'toc', n: 0 });
const hist = signal<{ ids: string[]; pos: number }>({ ids: ['toc'], pos: 0 });
/** the places visited, for the QA run */
export const guideHistory = () => hist.peek();
export const canBack = computed(() => hist.value.pos > 0);
export const canForward = computed(() => hist.value.pos < hist.value.ids.length - 1);
/** the search box text and the find bar, shared by every place the guide is shown */
export const guideQuery = signal('');

/** Go to a section id. push = false for back / forward. */
export function guideGo(id: string, push = true) {
  const h = hist.peek();
  if (push && h.ids[h.pos] !== id) hist.value = { ids: [...h.ids.slice(0, h.pos + 1), id].slice(-80), pos: Math.min(h.pos + 1, 79) };
  guideNav.value = { id, n: guideNav.peek().n + 1 };
}
export function guideBack() { const h = hist.peek(); if (h.pos > 0) { hist.value = { ...h, pos: h.pos - 1 }; guideGo(h.ids[h.pos - 1], false); } }
export function guideForward() { const h = hist.peek(); if (h.pos < h.ids.length - 1) { hist.value = { ...h, pos: h.pos + 1 }; guideGo(h.ids[h.pos + 1], false); } }

/**
 * Show the guide (at section `id` when given). `fromPopout` = the id of the pop-out window the request came from:
 * the floating panel then opens in that window, where the reader is, instead of behind it in the main window.
 */
export function openGuide(id?: string, fromPopout = 0) {
  if (id) guideGo(id);
  const out = guideOut.peek();
  if (out) { try { out.win.focus(); } catch { /* closed */ } return; }
  // (a dock that is itself in a pop-out window has no room in the main window: the panel is used then)
  if (guideMode.peek() === 'dock' && !fromPopout && !dockOut.peek()) {
    showPane('dock');
    dockExtra.value = 'guide';
    // the dock is short by default; the guide reads better taller
    const h = document.querySelector<HTMLElement>('section.scope')?.getBoundingClientRect().height ?? 0;
    if (h && h < 330) setPaneSize('--dock-h', Math.min(window.innerHeight - 300, 460));
    return;
  }
  guideHost.value = fromPopout;
  guideFloat.value = true;
}
export function closeGuide() {
  const out = guideOut.peek();
  if (out) { dockBack(out.id); return; }
  if (guideMode.peek() === 'dock' && dockExtra.peek() === 'guide') dockExtra.value = 'none';
  guideFloat.value = false;
}
/** F1 on the guide's own button, the menu item: toggle */
export function toggleGuide() { if (guideShown.peek()) closeGuide(); else openGuide(); }

export function setGuidePlace(p: GuidePlace) {
  const out = guideOut.peek();
  if (p === 'popout') {
    if (out) { out.win.focus(); return; }
    guideFloat.value = false;
    if (dockExtra.peek() === 'guide') dockExtra.value = 'none';
    if (popOut('guide', [], 'BetterSPICE · User guide') === null) { guideFloat.value = true; showToast(uiText("The guide window could not be opened. It stays in the main window.")); }
    return;
  }
  if (out) dockBack(out.id);
  guideMode.value = p;
  guideFloat.value = false;
  if (p === 'float') { if (dockExtra.peek() === 'guide') dockExtra.value = 'none'; guideHost.value = 0; guideFloat.value = true; }
  else openGuide();
}
