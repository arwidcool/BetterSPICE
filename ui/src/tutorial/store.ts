// Tutorial state: where the user is, what is remembered between runs, and every way of moving through a tour.
// Remembered per install in localStorage (`bs.tour`): that the welcome was shown, the Quick intro finished, and the Full
// tour's chapter, step and finished chapters. Nothing about the user's circuits is stored here.
import { effect, signal } from '@preact/signals';
import type { Chapter, Step } from './types';
import { QUICK } from './steps-quick';
import { CHAPTERS } from './steps-full';
import { enterPractice, leavePractice, inPractice, makeCtx } from './practice';
import { showToast } from '@/state/ui';
import { welcomeOpened, welcomeSkipped, tourOnScreen } from '@/state/startGate';

export type Kind = 'quick' | 'full';
export interface Pos { kind: Kind; ch: number; i: number }
export interface Saved { v: 1; seen: boolean; quick?: boolean; full?: { ch: number; i: number; done: number[] } }

const KEY = 'bs.tour';
function load(): Saved {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || 'null');
    if (v && v.v === 1) return { v: 1, seen: !!v.seen, quick: !!v.quick, full: v.full && Number.isInteger(v.full.ch) ? { ch: v.full.ch, i: Math.max(0, v.full.i | 0), done: Array.isArray(v.full.done) ? v.full.done.filter(Number.isInteger) : [] } : undefined };
  } catch { /* nothing stored, or storage blocked */ }
  return { v: 1, seen: false };
}
export const saved = signal<Saved>(load());
function persist(s: Saved) {
  saved.value = s;
  try { localStorage.setItem(KEY, JSON.stringify(s)); } catch { /* storage blocked: remembered for this session only */ }
}
/** Forget everything (the automated proof, and "show the welcome again" while developing). */
export function resetSaved() { try { localStorage.removeItem(KEY); } catch { /* ignore */ } saved.value = { v: 1, seen: false }; }

export const pos = signal<Pos | null>(null);
/** the chooser on screen: the first-open welcome, or the Full tour's chapter list */
export const chooser = signal<'welcome' | 'chapters' | null>(null);
export const tryState = signal<'waiting' | 'done'>('waiting');
/** a gentle correction for what the user just did instead (shown in the card) */
export const hintText = signal<string | null>(null);
/** the "Leave the tour?" question is showing */
export const askLeave = signal(false);
/** bumped when a click lands on a locked area: the card shakes and says what to do */
export const nudge = signal(0);

export const ctx = makeCtx();
export const chaptersOf = (): Chapter[] => CHAPTERS;
export function stepsOf(p: Pos): Step[] { return p.kind === 'quick' ? QUICK : CHAPTERS[p.ch]?.steps ?? []; }
export function curStep(): Step | null { const p = pos.peek(); return p ? stepsOf(p)[p.i] ?? null : null; }
export const totalSteps = () => CHAPTERS.reduce((a, c) => a + c.steps.length, 0);

let token = 0;
async function enter(): Promise<void> {
  const my = ++token, s = curStep();
  tryState.value = 'waiting'; hintText.value = null; askLeave.value = false;
  if (!s) return;
  try { await s.enter?.(ctx); } catch (e) { console.error('tutorial: step enter failed', s.id, e); }
  if (my !== token) return;
  if (s.tryIt) { try { if (s.tryIt.check(ctx)) tryState.value = 'done'; } catch { /* checked again by the loop */ } }
}
function leaveStep() { const s = curStep(); try { s?.leave?.(ctx); } catch (e) { console.error('tutorial: step leave failed', e); } }

function remember(p: Pos) {
  if (p.kind !== 'full') return;
  const cur = saved.peek();
  persist({ ...cur, full: { ch: p.ch, i: p.i, done: cur.full?.done ?? [] } });
}

export async function goto(p: Pos) {
  leaveStep();
  pos.value = p;
  remember(p);
  await enter();
}

function begin(): boolean {
  chooser.value = null;
  if (!inPractice() && !enterPractice()) { showToast('The practice circuit could not be opened.', 5000, { kind: 'error' }); return false; }
  return true;
}

export async function startQuick() {
  if (!begin()) return;
  persist({ ...saved.peek(), seen: true });
  await goto({ kind: 'quick', ch: 0, i: 0 });
}
export async function startFull(ch = 0, i = 0) {
  if (!begin()) return;
  persist({ ...saved.peek(), seen: true });
  const c = Math.max(0, Math.min(CHAPTERS.length - 1, ch));
  await goto({ kind: 'full', ch: c, i: Math.max(0, Math.min(CHAPTERS[c].steps.length - 1, i)) });
}
/** Full tour entry: the chapter list (opens the practice tab behind it, so a chapter starts at once). */
export function openChapters() {
  persist({ ...saved.peek(), seen: true });
  if (pos.peek()) { leaveStep(); pos.value = null; }
  chooser.value = 'chapters';
}

export function last(p: Pos): boolean { return p.i >= stepsOf(p).length - 1; }

export async function next() {
  const p = pos.peek(); if (!p) return;
  if (!last(p)) { await goto({ ...p, i: p.i + 1 }); return; }
  if (p.kind === 'quick') { persist({ ...saved.peek(), quick: true }); exit(); showToast('Quick intro done. Help > Full tour goes through every part of the app.', 5000); return; }
  // a chapter done: tick it and go back to the chapter list (practice tab stays open behind it)
  const cur = saved.peek(), done = new Set(cur.full?.done ?? []); done.add(p.ch);
  const nextCh = Math.min(CHAPTERS.length - 1, p.ch + 1);
  persist({ ...cur, full: { ch: nextCh, i: 0, done: [...done].sort((a, b) => a - b) } });
  leaveStep(); pos.value = null; askLeave.value = false;
  chooser.value = 'chapters';
}
export async function back() {
  const p = pos.peek(); if (!p || p.i === 0) return;
  await goto({ ...p, i: p.i - 1 });
}

/** Leave the tour altogether: the practice tab closes and the window is put back as the user had it. */
export function exit() {
  leaveStep();
  token++;
  pos.value = null; chooser.value = null; askLeave.value = false; hintText.value = null; tryState.value = 'waiting';
  leavePractice();
}

/** First open: the welcome, once per install. Returns true when it was shown. */
export function maybeWelcome(): boolean {
  if (saved.peek().seen || pos.peek() || chooser.peek()) { if (!chooser.peek() && !pos.peek()) welcomeSkipped(); return false; }
  persist({ ...saved.peek(), seen: true });
  chooser.value = 'welcome';
  tourOnScreen.value = true;
  welcomeOpened();
  return true;
}
// What's new waits for the Welcome: it is out of the way once neither the welcome nor a tour started from it is on screen.
effect(() => { tourOnScreen.value = !!chooser.value || !!pos.value; });
export function dismissWelcome() {
  chooser.value = null;
  showToast('You can start the tours any time from Help > Quick intro or Help > Full tour.', 5000);
}
