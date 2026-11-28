// The start-up kick in the live view, the same rule as Simulate's (panels/analysis/oscKick.ts, oscKickRun.ts). A live
// view that sits still, in a circuit that could oscillate (something with gain, something that stores energy), is an
// oscillator waiting for noise: it gets the same 5 µV pulse, one live step long, on the control input of the part with
// gain. Always kick oscillators (and a Kick it given for this circuit, here or after Simulate) kicks it at once; otherwise
// the live view offers it once per circuit (the same once as Simulate's offer), and only when a trial run of the kicked
// circuit, off screen, leaves the balance (Simulate offers on its kicked run in the same way): a circuit at rest that
// waits for a touch, a switch or a signal lets the kick die away and gets no offer. A circuit that moves is never kicked, and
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
import { KICK_DV, KICK_ID, FLAT_V, STARTED_V, balancedWords, drivenBy, leftBalance, liveKickedDoc, mayOscillate, type KickPlan } from '@/panels/analysis/oscKick';
import { runTrans } from '@/panels/analysis/pool';
import type { BscDoc } from '@/engine/types';
import { alwaysKick, setAlwaysKick, planFor, liveCircuitKey, wasOffered, markOffered, isAccepted, markAccepted, markStableNow, stableNow } from '@/panels/analysis/oscKickRun';

/** Wall time the live view must sit still before it counts (ms): long enough to be seen standing, short enough to act. */
export const STILL_WALL_MS = 1000;
/** Simulated time it must sit still: one second at the timebase, and at least this many live steps. */
export const STILL_STEPS = 200;
/** Windows of that length the kicked circuit gets to leave the balance (more while its swing still grows, up to the max). */
const LEAVE_WINDOWS = 3, LEAVE_WINDOWS_MAX = 60;
/** Wall time (s) at the timebase between Kick it and the pulse. */
const KICK_LEAD_S = 0.25;
/** The trial before an offer: the kick at most this many windows in, then this many windows (fewer for a run that would
 *  take more than TRIAL_MAX_STEPS live steps, at least TRIAL_MIN_WINDOWS). */
const TRIAL_AT_WINDOWS = 5, TRIAL_WINDOWS = 20, TRIAL_MIN_WINDOWS = 3, TRIAL_MAX_STEPS = 1e6;

/** The offer on screen (LiveKickNotice): the circuit and the words. */
export interface LiveKickOffer { key: string; words: string }
export const liveKickOffer = signal<LiveKickOffer | null>(null);

type Phase =
  | { k: 'watch' }
  | { k: 'trial' }
  | { k: 'offered'; plan: KickPlan }
  | { k: 'kicked'; plan: KickPlan; auto: boolean; at: number; win: number; lastWin: number; flat: number; winEnd: number; n: number; removed: boolean }
  | { k: 'done' };
let phase: Phase = { k: 'watch' };
/** stillness watch: since when (sim time, wall time) every node stayed within its band */
let t0 = NaN, wall0 = 0, lastT = NaN;
let lo = new Float64Array(0), hi = new Float64Array(0);
/** one pin point of each net of the circuit: the nets are read by place, so an engine edit that numbers them anew (the
 *  kick going in and out) is not taken for a jump. Read on the engine's own net map (the whole circuit, whatever sheet
 *  is on screen), and taken again whenever that map changes: just after a load the engine still sends a frame or two
 *  of the old circuit, and points picked then stood for nets of the old circuit for good (1.0.0: the flyback example,
 *  opened after another circuit, was watched on one point, its 24 V supply, and was offered the kick while switching). */
let pts: string[] = [];
let ptsDoc: unknown = null, ptsMap: unknown = null;
function samplePoints(): string[] {
  const d = S.liveDoc(), m = S.liveNetOfPoint();
  if (ptsDoc === d && ptsMap === m) return pts;
  const seen = new Set<number>(), out: string[] = [];
  for (const p of d.parts) for (const q of p.pins) { const k = pkey(q[0], q[1]), n = m.get(k); if (n !== undefined && n > 0 && !seen.has(n)) { seen.add(n); out.push(k); } }
  ptsDoc = d; ptsMap = m;
  // the same points as before (the kick going in or out): the bands go on
  if (out.length !== pts.length || out.some((k, i) => k !== pts[i])) { pts = out; ptsGen++; }
  return pts;
}
/** counts each new set of points: bands widened on an older set are started over */
let ptsGen = 0, bandGen = -1;
const vAt = (f: S.LiveFrame, k: string) => { const n = S.liveNetOfPoint().get(k); return n === undefined ? NaN : Number(f.nodeV[n]); };

function restartWatch(f: S.LiveFrame | null) {
  t0 = f ? f.t : NaN; wall0 = performance.now();
  const ks = f ? samplePoints() : [];
  bandGen = f ? ptsGen : -1;
  if (lo.length !== ks.length) { lo = new Float64Array(ks.length); hi = new Float64Array(ks.length); }
  for (let i = 0; i < ks.length; i++) { const v = vAt(f!, ks[i]); lo[i] = v; hi[i] = v; }
}
/** widen the bands by a frame; the largest band after it */
function widen(f: S.LiveFrame): number {
  const ks = samplePoints();
  if (bandGen !== ptsGen || ks.length !== lo.length) { restartWatch(f); return 0; }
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
  trialGen++;
  phase = { k: 'watch' };
  restartWatch(null);
  lastT = NaN;
  if (liveKickOffer.peek()) liveKickOffer.value = null;
}

/** Kick the live view now (the offer's Kick it, or Always): the pulse a quarter second at the timebase from now. */
export function kickLiveNow(auto: boolean): boolean {
  const f = S.frame.peek(), doc = S.liveDoc();
  const plan = phase.k === 'offered' ? phase.plan : planFor(doc, S.dt.peek());
  if (!f || !plan) return false;
  // far enough ahead that the edit is in the engine before the pulse is due: two live steps were sometimes less than
  // the engine ran before the edit landed, and the pulse, one step long, was already past (the ring sat on, kicked)
  const at = f.t + Math.max(2 * S.dt.peek(), KICK_LEAD_S * S.speed.peek());
  S.setLiveKick(d => liveKickedDoc(d, plan, at));
  kicks++;
  phase = { k: 'kicked', plan, auto, at, win: window_(), lastWin: 0, flat: 0, winEnd: NaN, n: 0, removed: false };
  restartWatch(null);
  if (liveKickOffer.peek()) liveKickOffer.value = null;
  return true;
}

function onStill(t: number) {
  const doc = S.liveDoc();
  // a source that moves in time from here on (a pulse, a sine, a function generator, an MCU) drives the circuit: it is
  // not waiting for noise. Watch on: one that stops later (a PWL power-up ramp) then leaves it to itself.
  if (drivenBy(doc.parts, t)) { restartWatch(null); return; }
  if (!mayOscillate(doc.parts, t) || stableNow()) { phase = { k: 'done' }; return; }
  const plan = planFor(doc, S.dt.peek());
  if (!plan) { phase = { k: 'done' }; return; }
  const key = liveCircuitKey();
  if (alwaysKick.peek() || isAccepted(key)) { kickLiveNow(true); return; }
  // once per circuit, shared with Simulate's offer: a circuit whose offer was passed over is left alone
  if (wasOffered(key)) { phase = { k: 'done' }; return; }
  // the offer only when the kick would start it: a trial run of the kicked circuit, off screen
  phase = { k: 'trial' };
  const g = ++trialGen;
  trialKick(doc, plan, S.dt.peek(), window_()).then(how => {
    if (g !== trialGen || phase.k !== 'trial') return;
    if (!how) { if (how === null) markStableNow(); phase = { k: 'done' }; return; }
    markOffered(key);
    phase = { k: 'offered', plan };
    liveKickOffer.value = { key, words: balancedWords(plan.who) };
  });
}

let trialGen = 0;
/** Does the kick make this circuit leave its balance: the kicked circuit run from its start (the live view's own start,
 *  operating point or zero) with the kick a few windows in, then up to TRIAL_WINDOWS windows, every net watched
 *  (leftBalance, Simulate's rule). Null: the kick dies away (a circuit at rest); undefined: no answer (too long a run,
 *  an error). */
async function trialKick(doc: BscDoc, plan: KickPlan, dt: number, win: number): Promise<'oscillates' | 'growing' | null | undefined> {
  if (!(dt > 0) || !(win > 0)) return undefined;
  const at = TRIAL_AT_WINDOWS * win;
  const n = Math.min(TRIAL_WINDOWS, Math.floor((TRIAL_MAX_STEPS * dt - at) / win));
  if (n < TRIAL_MIN_WINDOWS) return undefined;
  try {
    const [r] = await runTrans([{ doc: liveKickedDoc(doc, plan, at), stop: at + n * win, maxStep: dt, start: at, extra: [], only: false, all: true }]);
    const keep = (q: { name: string }) => !q.name.includes(KICK_ID);
    const series = (r.all ?? r.series).filter(keep), t = r.all ? (r.allT ?? r.t) : r.t;
    return leftBalance(t, series);
  } catch { return undefined; }
}

function afterKick(p: Extract<Phase, { k: 'kicked' }>, f: S.LiveFrame) {
  // the pulse has fired: take its source out again (an edit with the state kept; the source gives 0 A from then on)
  if (!p.removed && f.t > p.at + 4 * S.dt.peek()) { p.removed = true; S.setLiveKick(null); }
  if (f.t < p.at) return;
  if (!isFinite(t0)) { restartWatch(f); p.winEnd = f.t + p.win; return; }
  const sw = widen(f);
  if (sw > STARTED_V) {
    phase = { k: 'done' };
    if (p.auto) showToast(`${balancedWords(p.plan.who)}: started it with a ${eng(KICK_DV, 'V').replace(/⁠/g, '')} kick. Simulate > Always kick oscillators turns this off.`, 7000);
    else showToast(`Kicked: ${p.plan.part} left the balance and the circuit oscillates.`, 5000);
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
  if (!p.auto) showToast(`The kick died away: ${p.plan.part} settles back, so this circuit does not oscillate on its own.`, 6000);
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
  // no net watched (nothing of this circuit in the engine's map yet): nothing shows it sits still
  if (!lo.length) return;
  if (f.t - t0 >= window_() && performance.now() - wall0 >= STILL_WALL_MS) onStill(f.t);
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
