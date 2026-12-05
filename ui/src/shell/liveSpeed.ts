// How fast the live view really runs, in words: circuit time per real second, set against the timebase asked for.
// One source for the toolbar note, its tooltip and the banner (owner, 3 Dec: "how fast the sim is actually running,
// it was not clear"). The numbers are the measured rate (state/sim.ts liveRate) and the timebase (speed).
import { eng } from './format';

/** rate / timebase as a short multiplier: 0.16×, 0.5×, 1× (never a rounded-up 1× for a view that is behind). */
export function speedRatio(rate: number, sp: number): string {
  if (!(rate > 0) || !(sp > 0)) return '–';
  const r = rate / sp;
  if (r >= 0.995 && r < 1.005) return '1×';
  if (r < 1) {
    // rounded down, so a view that is behind never reads as 1×
    const d = r < 0.01 ? Number(r.toPrecision(2)) : Math.floor(r * 100) / 100;
    return String(d) + '×';
  }
  return r.toPrecision(2) + '×';
}

/** "162 µs of circuit time per second, 0.16× the 1 ms/s timebase" */
export function runSpeedLong(rate: number, sp: number): string {
  return `${eng(rate, 's', 3)} of circuit time per real second, ${speedRatio(rate, sp)} the ${eng(sp, 's', 3)}/s timebase`;
}

/** the toolbar form: "162 µs/s, 0.16× the timebase" */
export function runSpeedShort(rate: number, sp: number): string {
  return `${eng(rate, 's', 3)}/s, ${speedRatio(rate, sp)} the timebase`;
}

/** What the banner needs to tell the step story: the raised max step `d`, the circuit's own `b`, the mean step really
 *  taken `mean` (state/sim.ts liveMeanDt, 0 = not measured) and whether the view is behind the timebase. */
export interface StepFacts { raised: boolean; behind: boolean; d: number; b: number; mean: number; rate: number; sp: number }

/** Balanced or Fast has raised the max step, the view is still behind, and the steps really taken stay far below that
 *  max (a quarter of it or less): the circuit's switching edges set the step, so raising the max buys nothing. */
export function edgeBound(s: StepFacts): boolean {
  return s.raised && s.behind && s.mean > 0 && s.mean < s.d / 4;
}

/** The banner's step clause (no capital, no full stop). Edge-bound: says so with the mean step and the speed; else the
 *  raised step against the circuit's own. '' when the step was not raised. */
export function stepClause(s: StepFacts, qualityLabel: string): string {
  if (edgeBound(s)) return `still behind: this circuit's switching edges set the step (about ${eng(s.mean, 's', 2)}), so ${qualityLabel} cannot speed it up. Running at ${speedRatio(s.rate, s.sp)} the timebase`;
  if (s.raised) return `live step ${eng(s.d, 's', 3)} instead of the circuit's ${eng(s.b, 's', 3)}`;
  return '';
}

/** The status bar's step: the mean step really taken (state/sim.ts liveMeanDt) when it is clearly below the max step the
 *  live view allows, with that max beside it ("40 ns (max 50 µs)"); else the max step alone. `title` names both. */
export function statusStep(d: number, mean: number): { text: string; title: string } {
  if (!(d > 0)) return { text: eng(d, 's'), title: '' };
  if (mean > 0 && mean < 0.8 * d) {
    return { text: `${eng(mean, 's', 3)} (max ${eng(d, 's', 3)})`, title: `Mean step really taken over the last half second: ${eng(mean, 's', 3)}. The live view's max step is ${eng(d, 's', 3)}; the circuit's edges, sources and error control keep the steps shorter.` };
  }
  return { text: eng(d, 's'), title: `The live view's max step ${eng(d, 's', 3)}; the steps taken are about as long.` };
}
