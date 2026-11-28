// The start-up kick in a Simulate transient (oscKick.ts has the rule). A run is never kicked behind the user's back
// unless it sat still: a transient that moves is shown as it is. One that sat still, in a circuit that could oscillate,
// is run once more with the kick; when that run leaves the balance the user is told once per circuit ("Kick it",
// "Always kick oscillators"). With Always on (or after Kick it for this circuit) the kicked run is shown at once.
// Simulate > Simulate with a start-up kick kicks the next run without asking.
import { signal } from '@preact/signals';
import { buildTopology } from '@/engine/topology';
import type { BscDoc } from '@/engine/types';
import { root, onChange } from '@/state/circuit';
import { showToast } from '@/state/ui';
import { register } from '@/shell/commands';
import { eng } from '@/shell/format';
import { KICK_DV, KICK_ID, balancedWords, kickedDoc, leftBalance, mayOscillate, planKick, satStill, type KickPart, type KickPlan } from './oscKick';
import type { AnalysisResult } from './types';

const ALWAYS_KEY = 'bs.kick.always', OFFERED_KEY = 'bs.kick.offered';
const store = {
  get(k: string): string | null { try { return localStorage.getItem(k); } catch { return null; } },
  set(k: string, v: string) { try { localStorage.setItem(k, v); } catch { /* the choice lasts this run */ } },
};

/** Setting: kick every oscillator that sits balanced, without asking (saved). */
export const alwaysKick = signal(store.get(ALWAYS_KEY) === '1');
export function setAlwaysKick(on: boolean) { alwaysKick.value = on; store.set(ALWAYS_KEY, on ? '1' : '0'); }

/** What a run needs to add the kick: where and how (the plan) and the run's stop time. */
export interface KickRequest { plan: KickPlan; stop: number }

/** The offer on screen: the circuit, the words, and the kicked run ready to show (null: not run yet, the first run
 *  was too long to repeat behind the user's back; Kick it runs it). */
export interface KickOffer { key: string; words: string; result: AnalysisResult | null; growing: boolean }
/** The words of an offer made without the kicked run. */
export const NOT_RUN_WORDS = 'This circuit sat still. It may be an oscillator that needs a start-up kick.';
/** A transient that sat still is run again with the kick only when it took less than this (ms): a longer one would make
 *  Simulate slower than 0.3.8 (a 12 s run became 25 s). It gets the offer without the kicked run instead. */
export const PROBE_MAX_MS = 2000;
export const kickOffer = signal<KickOffer | null>(null);

/** Circuits the offer was shown for (saved: shown once per circuit), and the ones the user kicked this session. */
const offered = new Set<string>((() => { try { return JSON.parse(store.get(OFFERED_KEY) ?? '[]') as string[]; } catch { return []; } })());
const accepted = new Set<string>();
/** The same answers for the live view (state/liveKick.ts): one offer per circuit for both, Kick it and the stable list
 *  shared, so a circuit kicked in one is kicked in the other. */
export const liveCircuitKey = () => circuitKey();
export const wasOffered = (key: string) => offered.has(key);
export function markOffered(key: string) { offered.add(key); store.set(OFFERED_KEY, JSON.stringify([...offered].slice(-200))); }
export const isAccepted = (key: string) => accepted.has(key);
export function markAccepted(key: string) { accepted.add(key); }
export function markStableNow() { const s = shapeNow(); if (!isStable(s)) { stable.push(s); if (stable.length > 50) stable.shift(); } }
export const stableNow = () => isStable(shapeNow());

/** Circuits that stayed at rest after the kick: stable, nothing to offer. Known by the root's parts, wires and sheets
 *  (an edit makes new arrays): the flat document a run uses is a new object on every run of a circuit with sheets, and
 *  the run itself makes a new root when it marks the analysis it was run with, so neither identifies the circuit. */
type Shape = { parts: unknown; wires: unknown; sheets: unknown };
const stable: Shape[] = [];
const shapeNow = (): Shape => { const r = root.peek(); return { parts: r.parts, wires: r.wires, sheets: r.sheets }; };
const isStable = (k: Shape) => stable.some(s => s.parts === k.parts && s.wires === k.wires && s.sheets === k.sheets);
const circuitKey = () => JSON.stringify([root.peek().name ?? '', root.peek().parts.length, root.peek().wires.length]);
onChange(e => { if (e.kind === 'load') kickOffer.value = null; });

/** The kick for this flat circuit, or null when no node qualifies. */
export function planFor(doc: BscDoc, maxStep: number): KickPlan | null {
  try {
    const t = buildTopology(doc), shift = t.hasGround ? 0 : 1;
    const parts: KickPart[] = doc.parts.map((q, i) => ({ id: q.id, type: q.type, p: q.p as Record<string, unknown> | undefined, pins: q.pins, nets: (t.pinNets[i] ?? []).map(n => n + shift) }));
    return planKick(parts, maxStep);
  } catch { return null; }
}

/** The circuit a run uses: with the kick when one is asked for. */
export function withKick(doc: BscDoc, req: KickRequest | undefined): BscDoc {
  return req ? kickedDoc(doc, req.plan, req.stop) : doc;
}

/** Simulate > Simulate with a start-up kick: the next transient is kicked without asking. */
let forced = false;
export function kickNextRun() { forced = true; }
export function takeForced(): boolean { const f = forced; forced = false; return f; }

/** The kicked run as the plot shows it: the kick source's own signals left out, a note saying what was done. */
export function asKicked(r: AnalysisResult, plan: KickPlan, growing: boolean, asked = false): AnalysisResult {
  if (r.kind === 'ac' || r.kind === 'op') return r;
  const keep = (s: { name: string }) => !s.name.includes(KICK_ID);
  const waves = { ...r.waves, series: r.waves.series.filter(keep), ...(r.waves.all ? { all: r.waves.all.filter(keep) } : {}) };
  const words = `Started with a ${eng(KICK_DV, 'V').replace(/⁠/g, '')} kick on ${plan.part}'s input at t = 0, ${asked ? 'as asked (Simulate with a start-up kick)' : 'because the circuit sat exactly balanced'}.${growing ? ' The oscillation is still growing at the stop time: a longer run shows it settle.' : ''}`;
  return { ...r, waves, note: r.note ? `${words} ${r.note}` : words };
}

/** After a transient: when it sat still and a kick makes it leave the balance, show the kicked run (Always on, or the
 *  user kicked this circuit before) or offer it once. `rerun` runs the same transient with the kick. */
export async function afterTran(r: AnalysisResult, doc: BscDoc, maxStep: number, stop: number, rerun: (k: KickRequest) => Promise<AnalysisResult>): Promise<AnalysisResult> {
  if (r.kind !== 'tran') return r;
  const all = r.waves.all, t = all ? (r.waves.allT ?? r.waves.t) : r.waves.t;
  // (a source that still moves in the second half, the part satStill looks at, drives it: not waiting for noise)
  if (!satStill(t, all ?? r.waves.series) || !mayOscillate(doc.parts, t.length ? (Number(t[0]) + Number(t[t.length - 1])) / 2 : 0)) return r;
  const key = circuitKey(), auto = alwaysKick.peek() || accepted.has(key);
  // shown once: a circuit whose offer was passed over is left alone (Simulate with a start-up kick still kicks it)
  if (!auto && offered.has(key)) return r;
  // a circuit whose kicked run already died away (a stable circuit at rest) is not tried again until it changes
  const shape = shapeNow();
  if (isStable(shape)) return r;
  const plan = planFor(doc, maxStep);
  if (!plan) return r;
  // a long run is not repeated behind the user's back: the offer comes without the kicked run (Always still kicks)
  if (!auto && !(r.elapsedMs < PROBE_MAX_MS)) {
    offered.add(key);
    store.set(OFFERED_KEY, JSON.stringify([...offered].slice(-200)));
    kickOffer.value = { key, words: NOT_RUN_WORDS, result: null, growing: false };
    return r;
  }
  let k: AnalysisResult;
  try { k = await rerun({ plan, stop }); } catch { return r; }
  if (k.kind !== 'tran') return r;
  const kt = k.waves.all ? (k.waves.allT ?? k.waves.t) : k.waves.t;
  const how = leftBalance(kt, k.waves.all ?? k.waves.series);
  if (!how) { stable.push(shape); if (stable.length > 50) stable.shift(); return r; }
  const kicked = asKicked(k, plan, how === 'growing');
  if (auto) {
    showToast(`${balancedWords(plan.who)}: started it with a ${eng(KICK_DV, 'V').replace(/⁠/g, '')} kick. Simulate > Always kick oscillators turns this off.`, 7000);
    return kicked;
  }
  offered.add(key);
  store.set(OFFERED_KEY, JSON.stringify([...offered].slice(-200)));
  kickOffer.value = { key, words: balancedWords(plan.who), result: kicked, growing: how === 'growing' };
  return r;
}

/** "Kick it": this circuit's kicked run (null when the offer came without it: the caller runs it); later runs of it are
 *  kicked when they sit still. */
export function acceptKick(): AnalysisResult | null {
  const o = kickOffer.peek();
  if (!o) return null;
  // (an offer that had not run is a one-off kick: the circuit may be one at rest, whose later long runs must not be
  // repeated with the kick behind the user's back)
  if (o.result) accepted.add(o.key);
  kickOffer.value = null;
  return o.result;
}
export function dismissKick() { kickOffer.value = null; }

let registered = false;
/** The Simulate menu entries (registered once, from the Analysis view). */
export function registerKickCommands(runKicked: () => void) {
  if (registered) return;
  registered = true;
  register('analysis.kickRun', 'Simulate with a start-up kick', undefined, () => { kickNextRun(); runKicked(); }, 'Simulate/Simulate with a start-up kick',
    { group: 2.1 });
  register('analysis.kickAlways', 'Always kick oscillators', undefined, () => setAlwaysKick(!alwaysKick.peek()), 'Simulate/Always kick oscillators',
    { group: 2.1, checked: () => alwaysKick.value });
}
