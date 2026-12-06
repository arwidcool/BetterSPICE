import { uiText } from '@/locales/language';
// The start-up kick in the live view, the same rule as Simulate's (panels/analysis/oscKick.ts, oscKickRun.ts). A live
// view that sits still, in a circuit that could oscillate (something with gain, something that stores energy), is an
// oscillator waiting for noise: it gets the same 5 µV pulse, one live step long, on the control input of the part with
// gain. Always kick oscillators (and a Kick it given for this circuit, here or after Simulate) kicks it at once; otherwise
// the live view offers it once per circuit (the same once as Simulate's offer). A circuit that moves is never kicked, and
// one whose kick dies away (stable) is not tried again until it changes.
//
// The pulse goes into the document the engine runs (sim.setLiveKick: the user's circuit is not touched), so the WASM, the
// native and the JS engine all run the same kick. It is taken out again once it has fired.
import { signal, effect } from '@preact/signals';
import * as S from './sim';
import { onChange } from './circuit';
import { pkey } from '@/engine/types';
import { showToast } from './ui';
import { eng } from '@/shell/format';
import { KICK_DV, FLAT_V, STARTED_V, balancedWords, liveKickedDoc, mayOscillate, type KickPlan } from '@/panels/analysis/oscKick';
import { alwaysKick, setAlwaysKick, planFor, liveCircuitKey, wasOffered, markOffered, isAccepted, markAccepted, markStableNow, stableNow } from '@/panels/analysis/oscKickRun';

/** Wall time the live view must sit still before it counts (ms): long enough to be seen standing, short enough to act. */
export const STILL_WALL_MS = 1000;
/** Simulated time it must sit still: one second at the timebase, and at least this many live steps. */
export const STILL_STEPS = 200;
/** Windows of that length the kicked circuit gets to leave the balance (more while its swing still grows, up to the max). */
const LEAVE_WINDOWS = 3, LEAVE_WINDOWS_MAX = 60;

/** The offer on screen (LiveKickNotice): the circuit and the words. */
export interface LiveKickOffer { key: string; words: string }
export const liveKickOffer = signal<LiveKickOffer | null>(null);

type Phase =
  | { k: 'watch' }
  | { k: 'offered'; plan: KickPlan }
  | { k: 'kicked'; plan: KickPlan; auto: boolean; at: number; win: number; lastWin: number; flat: number; winEnd: number; n: number; removed: boolean }
  | { k: 'done' };
let phase: Phase = { k: 'watch' };
/** stillness watch: since when (sim time, wall time) every node stayed within its band */
let t0 = NaN, wall0 = 0, lastT = NaN;
let lo = new Float64Array(0), hi = new Float64Array(0);
/** one pin point of each net of the circuit: the nets are read by place, so an engine edit that numbers them anew (the
 *  kick going in and out) is not taken for a jump */
let pts: string[] = [];
let ptsDoc: unknown = null;
function samplePoints(f: S.LiveFrame): string[] {
  const d = S.liveDoc();
  if (ptsDoc === d) return pts;
  const seen = new Set<number>(), out: string[] = [];
  for (const p of d.parts) for (const q of p.pins) { const k = pkey(q[0], q[1]), n = f.netOfPoint.get(k); if (n !== undefined && n > 0 && !seen.has(n)) { seen.add(n); out.push(k); } }
  ptsDoc = d; pts = out;
  return out;
}
const vAt = (f: S.LiveFrame, k: string) => { const n = f.netOfPoint.get(k); return n === undefined ? NaN : Number(f.nodeV[n]); };

function restartWatch(f: S.LiveFrame | null) {
  t0 = f ? f.t : NaN; wall0 = performance.now();
  const ks = f ? samplePoints(f) : [];
  if (lo.length !== ks.length) { lo = new Float64Array(ks.length); hi = new Float64Array(ks.length); }
  for (let i = 0; i < ks.length; i++) { const v = vAt(f!, ks[i]); lo[i] = v; hi[i] = v; }
}
/** widen the bands by a frame; the largest band after it */
function widen(f: S.LiveFrame): number {
  const ks = samplePoints(f);
  if (ks.length !== lo.length) { restartWatch(f); return 0; }
  let worst = 0;
  for (let i = 0; i < ks.length; i++) {
    const v = vAt(f, ks[i]);
    if (!isFinite(v)) continue;
    if (!isFinite(lo[i]) || !isFinite(hi[i])) { lo[i] = v; hi[i] = v; continue; }
    if (v < lo[i]) lo[i] = v;
    if (v > hi[i]) hi[i] = v;
    if (hi[i] - lo[i] > worst) worst = hi[i] - lo[i];
  }
  return worst;
}
const window_ = () => Math.max(S.speed.peek() * 1, STILL_STEPS * S.dt.peek());

/** Back to watching (a load, an edit, Reset): an offer for the old state goes, a kick not fired yet is dropped. */
export function liveKickReset() {
  if (phase.k === 'kicked' && !phase.removed) S.setLiveKick(null);
  phase = { k: 'watch' };
  restartWatch(null);
  lastT = NaN;
  if (liveKickOffer.peek()) liveKickOffer.value = null;
}

/** Kick the live view now (the offer's Kick it, or Always): the pulse two live steps from the present time. */
export function kickLiveNow(auto: boolean): boolean {
  const f = S.frame.peek(), doc = S.liveDoc();
  const plan = phase.k === 'offered' ? phase.plan : planFor(doc, S.dt.peek());
  if (!f || !plan) return false;
  const at = f.t + 2 * S.dt.peek();
  S.setLiveKick(d => liveKickedDoc(d, plan, at));
  kicks++;
  phase = { k: 'kicked', plan, auto, at, win: window_(), lastWin: 0, flat: 0, winEnd: NaN, n: 0, removed: false };
  restartWatch(null);
  if (liveKickOffer.peek()) liveKickOffer.value = null;
  return true;
}

function onStill() {
  const doc = S.liveDoc();
  if (!mayOscillate(doc.parts) || stableNow()) { phase = { k: 'done' }; return; }
  const plan = planFor(doc, S.dt.peek());
  if (!plan) { phase = { k: 'done' }; return; }
  const key = liveCircuitKey();
  if (alwaysKick.peek() || isAccepted(key)) { kickLiveNow(true); return; }
  // once per circuit, shared with Simulate's offer: a circuit whose offer was passed over is left alone
  if (wasOffered(key)) { phase = { k: 'done' }; return; }
  markOffered(key);
  phase = { k: 'offered', plan };
  liveKickOffer.value = { key, words: balancedWords(plan.who) };
}

function afterKick(p: Extract<Phase, { k: 'kicked' }>, f: S.LiveFrame) {
  // the pulse has fired: take its source out again (an edit with the state kept; the source gives 0 A from then on)
  if (!p.removed && f.t > p.at + 4 * S.dt.peek()) { p.removed = true; S.setLiveKick(null); }
  if (f.t < p.at) return;
  if (!isFinite(t0)) { restartWatch(f); p.winEnd = f.t + p.win; return; }
  const sw = widen(f);
  if (sw > STARTED_V) {
    phase = { k: 'done' };
    if (p.auto) showToast(uiText("{1}: started it with a {2} kick. Simulate > Always kick oscillators turns this off.", balancedWords(p.plan.who), eng(KICK_DV, 'V').replace(/⁠/g, '')), 7000);
    else showToast(uiText("Kicked: {1} left the balance and the circuit oscillates.", p.plan.part), 5000);
    return;
  }
  if (f.t < p.winEnd) return;
  // a window has passed: a swing that still grows gets the next one (an unstable balance grows from the kick, window
  // after window, however slowly); one that stopped growing two windows in a row has died away
  p.n++;
  p.flat = sw > p.lastWin ? 0 : p.flat + 1;
  p.lastWin = sw;
  if (p.n < LEAVE_WINDOWS || (p.flat < 2 && p.n < LEAVE_WINDOWS_MAX)) { restartWatch(f); p.winEnd = f.t + p.win; return; }
  // the kick died away: a stable circuit at rest, not tried again until it changes
  markStableNow();
  phase = { k: 'done' };
  if (!p.auto) showToast(uiText("The kick died away: {1} settles back, so this circuit does not oscillate on its own.", p.plan.part), 6000);
}

function onFrame(f: S.LiveFrame) {
  if (!f.nodeV.length) return;
  // Reset (or a load) took the time back: watch again from there
  if (isFinite(lastT) && f.t < lastT) liveKickReset();
  if (f.t === lastT) return;
  lastT = f.t;
  if (phase.k === 'kicked') { afterKick(phase, f); return; }
  if (phase.k !== 'watch') return;
  if (!S.running.peek() || S.halted.peek() || S.circuitEmpty.peek()) { restartWatch(null); return; }
  if (!isFinite(t0)) { restartWatch(f); return; }
  // any node that moves more than FLAT_V (the bar of Simulate's "sat still") starts the watch over
  if (widen(f) > FLAT_V) { restartWatch(f); return; }
  if (f.t - t0 >= window_() && performance.now() - wall0 >= STILL_WALL_MS) onStill();
}

let installed = false;
/** Start watching the live view (once, from the app). */
export function installLiveKick() {
  if (installed) return;
  installed = true;
  effect(() => { const f = S.frame.value; if (f) onFrame(f); });
  // a new circuit, a changed part or value: watch again (a kicked circuit that was edited may sit still once more)
  onChange(e => { if (e.kind === 'load' || e.kind === 'topology' || e.kind === 'params') liveKickReset(); });
}

/** The offer's buttons. */
export function acceptLiveKick() { const o = liveKickOffer.peek(); if (o) markAccepted(o.key); kickLiveNow(false); }
export function alwaysLiveKick() { setAlwaysKick(true); const o = liveKickOffer.peek(); if (o) markAccepted(o.key); kickLiveNow(true); }
/** For tests: what the watch is doing, and how many kicks were given since the app started. */
export const liveKickPhase = () => phase.k;
let kicks = 0;
export const liveKickCount = () => kicks;
export function dismissLiveKick() { liveKickOffer.value = null; phase = { k: 'done' }; }
