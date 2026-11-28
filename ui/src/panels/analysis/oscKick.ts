// Start-up kick for oscillators that sit at a perfect balance. A symmetric astable, a Schmitt-trigger relaxation
// oscillator or an inverter ring has an operating point where every node is in equilibrium; a real circuit leaves it at
// once on noise, a simulation started from that operating point can stay there for good (flat lines). The kick is a
// single current pulse into one control node at t = 0, sized to move that node by a few microvolts.
//
// Pure (no state, no DOM): ui/tests/osc-kick.test.mjs checks it. The run that uses it is oscKickRun.ts.
import type { BscDoc, BscPart, Pt } from '@/engine/types';
import { fixedNets, type StepPart } from './autoStep';
import type { Series } from './types';

/** Size of the kick: the node moves about this much (V). */
export const KICK_DV = 5e-6;
/** A run whose node voltages move less than this over the second half of the run sat still (V). */
export const FLAT_V = 1e-4;
/** A kicked run that swings more than this at its end oscillates (V): 2000 times the kick. */
export const STARTED_V = 1e-2;
/** Id of the kick source in the circuit the engine runs (never in the user's file). */
export const KICK_ID = 'KICKSTART';

/** Parts that give gain, and the pins that control them, best first (index in docs/DEVICES.md pin order): an op amp
 *  wired as an inverting stage has its + input on ground, so its - input is next. */
const CONTROL_PINS: Record<string, number[]> = {
  npn: [1, 0], pnp: [1, 0], nmos: [1, 0], pmos: [1, 0], njf: [1, 0], pjf: [1, 0], igbt: [1, 0],
  opamp: [0, 1, 2], comparator: [0, 1], not: [0], schmitt: [0], buffer: [0], nand: [0], nor: [0], and: [0], or: [0], xor: [0],
  timer555: [5, 1],
};

export interface KickPart extends StepPart { pins: Pt[] }

export interface KickPlan {
  /** grid point of the kicked node (a pin of `part`) */
  at: Pt;
  net: number;
  part: string;
  /** the current pulse: amplitude (A) and width (s) */
  amp: number;
  width: number;
  /** the parts that give gain, for the message ("Q1 and Q2 sit exactly balanced") */
  who: string[];
}

/** The parts that give gain. */
export function gainParts<T extends { type: string }>(parts: T[]): T[] {
  return parts.filter(p => p.type in CONTROL_PINS);
}

/** Parts that run on a clock or a program of their own: they move the circuit in time whatever it does. */
const CLOCKED = new Set(['mcu', 'ctrl', 'pwmgen', 'pwmctl', 'vco', 'xo', 'fsm', 'hdl', 'buckic', 'boostic']);
const numOr = (v: unknown, d: number) => (typeof v === 'number' && isFinite(v) ? v : d);

/** The first part that still moves the circuit in time at or after `t` (s): a sine, pulse, square or function
 *  generator source, a PWL source until its last point (for good with a repeat), an MCU or another clocked block.
 *  Such a circuit is driven, not waiting for noise. Null when nothing does. The kick's own source is not counted. */
export function drivenBy(parts: { id?: string; type: string; p?: Record<string, unknown> }[], t = 0): string | null {
  for (const q of parts) {
    if (q.id === KICK_ID) continue;
    const p = q.p ?? {};
    switch (q.type) {
      case 'vsin': case 'isin': if (numOr(p.amp, 1) !== 0) return q.id ?? q.type; break;
      case 'vpulse': if (numOr(p.v1, 0) !== numOr(p.v2, 5)) return q.id ?? q.type; break;
      case 'vsquare': if (numOr(p.vlo, 0) !== numOr(p.vhi, 5)) return q.id ?? q.type; break;
      case 'vfunc': case 'ifunc': if (numOr(q.type === 'vfunc' ? p.vpp : p.ipp, 1) !== 0) return q.id ?? q.type; break;
      case 'vpwl': {
        const pts = Array.isArray(p.points) ? (p.points as unknown[]).filter((x): x is number[] => Array.isArray(x) && typeof x[0] === 'number' && typeof x[1] === 'number') : [];
        if (pts.length < 2 || pts.every(x => x[1] === pts[0][1])) break;
        const end = numOr(p.td, 0) + Math.max(...pts.map(x => x[0]));
        if (typeof p.r === 'number' || t < end) return q.id ?? q.type;
        break;
      }
      default: if (CLOCKED.has(q.type)) return q.id ?? q.type;
    }
  }
  return null;
}

/** Could the circuit oscillate on its own: something with gain and something that stores energy (or a delay), and no
 *  source or clocked part that moves it in time at or after `t` (drivenBy: a driven circuit that stands still is not
 *  waiting for noise). */
export function mayOscillate(parts: { id?: string; type: string; p?: Record<string, unknown> }[], t = 0): boolean {
  if (drivenBy(parts, t)) return false;
  const gain = gainParts(parts);
  if (!gain.length) return false;
  return parts.some(p => p.type === 'cap' || p.type === 'ind' || p.type === 'xtal' || p.type === 'crystal') || gain.some(g => g.type === 'not' && gain.length >= 3);
}

const num = (v: unknown, d: number) => (typeof v === 'number' && isFinite(v) && v > 0 ? v : d);

/** Where and how hard to kick: the control pin of the first part with gain whose node is free to move. `step` is the
 *  run's maximum step (the pulse lasts one step, so the solver sees it). Null when no node qualifies. */
export function planKick(parts: KickPart[], step: number): KickPlan | null {
  const fixed = fixedNets(parts);
  const gain = gainParts(parts);
  const pick = (): { g: KickPart; net: number; at: Pt } | null => {
    for (const g of gain) for (const k of CONTROL_PINS[g.type]) {
      const net = g.nets[k], at = g.pins[k];
      if (net !== undefined && at && !fixed.has(net)) return { g, net, at };
    }
    return null;
  };
  const hit = pick();
  if (hit) {
    const { g, net, at } = hit;
    // node capacitance: the capacitors on it, plus a picofarad of everything else
    let c = 1e-12, rmin = Infinity;
    for (const q of parts) {
      if (!q.nets.includes(net)) continue;
      if (q.type === 'cap') c += num(q.p?.c, 1e-6);
      if (q.type === 'res') rmin = Math.min(rmin, num(q.p?.r, 1000));
    }
    const width = step > 0 && isFinite(step) ? step : 1e-9;
    // charge for the capacitance, plus the current a resistor on the node carries away at that voltage
    const amp = KICK_DV * c / width + (isFinite(rmin) ? KICK_DV / rmin : 0);
    return { at: [at[0], at[1]], net, part: g.id, amp, width, who: gain.slice(0, 3).map(x => x.id) };
  }
  return null;
}

/** "Q1 and Q2 sit exactly balanced", "U1 sits exactly balanced". */
export function balancedWords(who: string[]): string {
  if (!who.length) return 'The circuit sits exactly balanced';
  const names = who.length === 1 ? who[0] : who.length === 2 ? `${who[0]} and ${who[1]}` : `${who.slice(0, -1).join(', ')} and ${who[who.length - 1]}`;
  return `${names} ${who.length === 1 ? 'sits' : 'sit'} exactly balanced`;
}

/** The circuit with the kick added: a current source pulse from ground into the node, one maximum step long at t = 0
 *  (a square of a period ten times the run, so it fires once), its ground pin on a ground of its own far from the
 *  drawing. `stop`: the run's stop time. */
export function kickedDoc(doc: BscDoc, plan: KickPlan, stop: number): BscDoc {
  let maxX = 0, maxY = 0;
  for (const p of doc.parts) for (const q of p.pins) { maxX = Math.max(maxX, q[0]); maxY = Math.max(maxY, q[1]); }
  for (const w of doc.wires) { maxX = Math.max(maxX, w[0], w[2]); maxY = Math.max(maxY, w[1], w[3]); }
  const g: Pt = [maxX + 1000, maxY + 1000];
  const period = Math.max(10 * stop, 1000 * plan.width);
  const edge = Math.max(1e-12, plan.width / 10);
  const src: BscPart = { id: KICK_ID, type: 'ifunc', pins: [[plan.at[0], plan.at[1]], g], p: { wave: 'square', levels: 'from0', ipp: plan.amp, freq: 1 / period, duty: (plan.width + edge) / period, rise: edge, fall: edge, delay: 0 } };
  const gnd: BscPart = { id: `${KICK_ID}_GND`, type: 'gnd', pins: [g] };
  return { ...doc, parts: [...doc.parts, src, gnd] };
}

/** The live view's kick (state/liveKick.ts): the same current pulse, one live step long, starting at the simulated time
 *  `at` (the live view has run past t = 0 when it is found sitting still). Before `at` the source gives 0 A (a pulse
 *  wave holds its low level before its start delay), and its period of 10^9 s never brings a second pulse. */
export const LIVE_KICK_PERIOD = 1e9;
export function liveKickedDoc(doc: BscDoc, plan: KickPlan, at: number): BscDoc {
  const d = kickedDoc(doc, plan, LIVE_KICK_PERIOD / 10);
  return { ...d, parts: d.parts.map(p => (p.id === KICK_ID ? { ...p, p: { ...p.p, freq: 1 / LIVE_KICK_PERIOD, duty: (plan.width + Math.max(1e-12, plan.width / 10)) / LIVE_KICK_PERIOD, delay: Math.max(0, at) } } : p)) };
}

/** Largest swing (V) of the voltage signals between the fractions `a` and `b` of a run (0 = start, 1 = stop). */
export function swingIn(t: ArrayLike<number>, series: Pick<Series, 'unit' | 'values'>[], a: number, b: number): number {
  const n = t.length;
  if (n < 2) return 0;
  const t0 = Number(t[0]), span = Number(t[n - 1]) - t0, ta = t0 + a * span, tb = t0 + b * span;
  let worst = 0;
  for (const s of series) {
    if (s.unit !== 'V' || s.values.length !== n) continue;
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < n; i++) {
      const x = Number(t[i]);
      if (x < ta || x > tb) continue;
      const v = Number(s.values[i]);
      if (!isFinite(v)) continue;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    if (hi > lo) worst = Math.max(worst, hi - lo);
  }
  return worst;
}

/** The run sat still: no voltage moved more than FLAT_V over its second half. */
export function satStill(t: ArrayLike<number>, series: Pick<Series, 'unit' | 'values'>[]): boolean {
  return t.length > 2 && swingIn(t, series, 0.5, 1) < FLAT_V;
}

/** The kicked run left the balance: it swings by more than STARTED_V at the end, or its swing grows (the last
 *  quarter more than twice the second, and well above the kick). A circuit that is stable lets the kick die away. */
export function leftBalance(t: ArrayLike<number>, series: Pick<Series, 'unit' | 'values'>[]): 'oscillates' | 'growing' | null {
  const q2 = swingIn(t, series, 0.25, 0.5), q4 = swingIn(t, series, 0.75, 1);
  if (q4 > STARTED_V) return 'oscillates';
  if (q4 > 20 * KICK_DV && q4 > 2 * q2) return 'growing';
  return null;
}
