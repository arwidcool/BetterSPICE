// Window indexes and per-trace statistics (min, max, average, RMS, p-p, frequency, duty): pure, no app state.
/** First index whose value is >= v in an ascending array (the same search as analysis/decimate lowerBound, kept here so
 *  this file has no imports and runs under plain node for its tests). */
function lowerBound(a: ArrayLike<number>, v: number): number {
  let lo = 0, hi = a.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (Number(a[m]) < v) lo = m + 1; else hi = m; }
  return lo;
}

/** Sample indexes [i0, i1) inside the window r (scope x coordinates; null = everything). */
export function windowIdx(x: ArrayLike<number>, r: [number, number] | null): [number, number] {
  if (!r) return [0, x.length];
  const i0 = lowerBound(x, r[0]);
  let i1 = lowerBound(x, r[1]);
  if (i1 < x.length && Number(x[i1]) <= r[1]) i1++;
  return [i0, i1];
}

/** The time of [x0, x1] inside [a, b] where the straight line from y0 to y1 is at or above `mid`. A step that crosses the
 *  middle counts from the crossing (counting the whole step by its first sample read a sampled sine's duty one sample per
 *  period high). Used by traceStats and measure.ts freqDuty; twin of `high_time` in crates/bs-engine/src/measure.rs. */
export function highTime(x0: number, x1: number, y0: number, y1: number, mid: number, a: number, b: number): number {
  const lo = Math.max(x0, a), hi = Math.min(x1, b);
  if (!(hi > lo)) return 0;
  const up0 = y0 >= mid, up1 = y1 >= mid;
  if (up0 && up1) return hi - lo;
  if (!up0 && !up1) return 0;
  const tc = x0 + (x1 - x0) * (mid - y0) / (y1 - y0);
  return up0 ? Math.max(0, Math.min(hi, tc) - lo) : Math.max(0, hi - Math.max(lo, tc));
}

export interface TraceStats { min: number; max: number; avg: number; rms: number; pp: number; freq: number; duty: number }

/** Statistics of v[i0..i1) sampled at times x. Average and RMS are time-weighted (trapezoids between samples: the
 *  engines take uneven steps, crowded at edges, and a plain sample mean then over-weights those stretches; a 30 %
 *  duty square read avg 4.05 V instead of 1.5 V). Frequency and duty use crossings of the mid level. */
export function traceStats(x: ArrayLike<number>, v: ArrayLike<number>, i0 = 0, i1 = v.length): TraceStats {
  let min = Infinity, max = -Infinity, sum = 0, sq = 0, n = 0, wsum = 0, wsq = 0, span = 0, py = NaN, pt = NaN;
  for (let k = i0; k < i1; k++) {
    const y = v[k]; if (!isFinite(y)) continue;
    if (y < min) min = y; if (y > max) max = y; sum += y; sq += y * y; n++;
    const t = Number(x[k]), dt = t - pt;
    if (isFinite(py) && dt > 0) { wsum += (y + py) / 2 * dt; wsq += (y * y + py * py) / 2 * dt; span += dt; }
    py = y; pt = t;
  }
  // a single sample (or no time span) falls back to the plain mean
  const avg = span > 0 ? wsum / span : n ? sum / n : NaN, rms = span > 0 ? Math.sqrt(wsq / span) : n ? Math.sqrt(sq / n) : NaN;
  const mid = (min + max) / 2, pp = max - min;
  const rises: number[] = [];
  let prev = NaN, prevT = NaN;
  // frequency / duty only for a real swing: ripple below 0.1 % of the level (a regulated rail) is not a waveform
  if (pp > 1e-12 && pp > 1e-3 * Math.max(Math.abs(min), Math.abs(max))) {
    // hysteresis: a rising edge counts only after the trace went 10 % of the swing below the middle, so ringing
    // or noise around the middle is not read as extra cycles
    const lo = mid - 0.1 * pp;
    let armed = false;
    for (let k = i0; k < i1; k++) {
      const y = v[k], t = Number(x[k]);
      if (!isFinite(y)) continue;
      if (y < lo) armed = true;
      if (armed && isFinite(prev) && prev < mid && y >= mid) { rises.push(prevT + (t - prevT) * (mid - prev) / (y - prev || 1)); armed = false; }
      prev = y; prevT = t;
    }
  }
  let freq = NaN, duty = NaN;
  if (rises.length >= 2) {
    const span = rises[rises.length - 1] - rises[0];
    freq = (rises.length - 1) / span;
    // duty over whole periods only
    let hi = 0, pv = NaN, pt = NaN;
    for (let k = i0; k < i1; k++) {
      const y = v[k], t = Number(x[k]);
      if (!isFinite(y)) continue;
      if (isFinite(pv)) hi += highTime(pt, t, pv, y, mid, rises[0], rises[rises.length - 1]);
      pv = y; pt = t;
    }
    duty = span > 0 ? hi / span : NaN;
  }
  return { min, max, avg, rms, pp, freq, duty };
}
