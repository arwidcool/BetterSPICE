// The start queue: what shows first at a start. On the first open of an install the Welcome tutorial goes first and
// What's new waits for it to close (finished, skipped or left for a tour). Without a Welcome the gate is open at once.
import { effect, signal } from '@preact/signals';

/** pending: the Welcome is still to come; open: it is on screen (or a tour started from it runs); done: nothing to wait for */
export type WelcomeState = 'pending' | 'open' | 'done';

/** Whether this start will show the Welcome: the install has not seen it yet, and the run is not automated (unless ?tour=first). */
export function welcomeComing(tourStored: string | null, search: string, webdriver: boolean): boolean {
  const q = new URLSearchParams(search);
  if ((webdriver || q.has('e2e')) && q.get('tour') !== 'first') return false;
  try { if (tourStored && JSON.parse(tourStored)?.seen) return false; } catch { /* unreadable: treated as not seen, like the tour's own load */ }
  return true;
}

function initial(): WelcomeState {
  if (typeof location === 'undefined') return 'done';
  let stored: string | null = null;
  try { stored = localStorage.getItem('bs.tour'); } catch { /* storage blocked */ }
  return welcomeComing(stored, location.search, typeof navigator !== 'undefined' && !!navigator.webdriver) ? 'pending' : 'done';
}

export const welcome = signal<WelcomeState>(initial());
/** the welcome or a tour started from it is on screen (set by the tutorial store) */
export const tourOnScreen = signal(false);
/** the Welcome was opened */
export function welcomeOpened() { welcome.value = 'open'; }
/** the Welcome will not show at this start (seen before) */
export function welcomeSkipped() { welcome.value = 'done'; }
// the gate opens when the Welcome and any tour started from it are closed, finished or skipped
effect(() => { if (welcome.value === 'open' && !tourOnScreen.value) welcome.value = 'done'; });

/** Run `fn` once, as soon as the Welcome is out of the way (at once when it never comes). Returns a cancel function. */
export function afterWelcome(fn: () => void): () => void {
  let ran = false;
  const stop = effect(() => {
    if (welcome.value !== 'done' || ran) return;
    ran = true;
    queueMicrotask(() => stop());
    fn();
  });
  return () => { ran = true; queueMicrotask(() => stop()); };
}
