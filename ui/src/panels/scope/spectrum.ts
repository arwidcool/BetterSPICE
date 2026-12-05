// Spectrum maths for the live FFT tab: windows with their gains, a real FFT, averaging, units, peaks and the
// distortion figures (THD, THD+N, SNR, SINAD, SFDR). Pure functions, no DOM and no signals, so node can test them.
//
// Conventions (the ones a bench spectrum analyser uses):
//  - amp[k] is the single-sided PEAK amplitude of bin k, corrected for the window's coherent gain, so a bin-centred
//    sine of A volts peak reads A in every window.
//  - A level is reported as an RMS value: dBV = 20 log10(Vrms), dBm = 10 log10(Vrms^2 / R / 1 mW).
//  - Power in a band of bins is sum(amp^2) / (2 ENBW), the mean square of the signal in that band. It does not depend on
//    where a tone falls between bins (no scalloping), which is why peaks and distortion are read from band power.

export type WindowName = 'rect' | 'hann' | 'hamming' | 'blackman' | 'blackmanharris' | 'flattop';

export interface WindowInfo { id: WindowName; label: string; /** main-lobe half width in bins (a tone's energy lies within +-lobe) */ lobe: number }
export const WINDOWS: WindowInfo[] = [
  { id: 'hann', label: 'Hann', lobe: 2 },
  { id: 'hamming', label: 'Hamming', lobe: 2 },
  { id: 'blackman', label: 'Blackman', lobe: 3 },
  { id: 'blackmanharris', label: 'Blackman-Harris', lobe: 4 },
  { id: 'flattop', label: 'Flat top', lobe: 5 },
  { id: 'rect', label: 'Rectangular', lobe: 2 },
];
export const windowInfo = (w: string): WindowInfo => WINDOWS.find(x => x.id === w) ?? WINDOWS[0];

/** Cosine-sum coefficients: w[k] = a0 - a1 cos(x) + a2 cos(2x) - a3 cos(3x) + a4 cos(4x), x = 2 pi k / n. */
const COEF: Record<WindowName, number[]> = {
  rect: [1],
  hann: [0.5, 0.5],
  hamming: [0.54, 0.46],
  blackman: [0.42, 0.5, 0.08],
  blackmanharris: [0.35875, 0.48829, 0.14128, 0.01168],
  flattop: [0.21557895, 0.41663158, 0.277263158, 0.083578947, 0.006947368],
};

/** The window's samples (periodic form, the right one for spectral analysis). */
export function windowCoeffs(name: string, n: number): Float64Array {
  const c = COEF[name as WindowName] ?? COEF.hann;
  const w = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    const x = (2 * Math.PI * k) / n;
    let s = 0;
    for (let j = 0; j < c.length; j++) s += (j % 2 ? -1 : 1) * c[j] * Math.cos(j * x);
    w[k] = s;
  }
  return w;
}

/** Window figures from its samples: coherent gain (mean) and equivalent noise bandwidth in bins. */
export function windowFigures(w: ArrayLike<number>): { cg: number; enbw: number; sum: number } {
  let s = 0, s2 = 0;
  const n = w.length;
  for (let k = 0; k < n; k++) { s += w[k]; s2 += w[k] * w[k]; }
  return { cg: s / n, enbw: s ? (n * s2) / (s * s) : 1, sum: s };
}

/* ------------------------------------------------------------ FFT */
const twCache = new Map<number, { cos: Float64Array; sin: Float64Array; rev: Uint32Array }>();
function tables(n: number) {
  let t = twCache.get(n);
  if (t) return t;
  const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
  for (let k = 0; k < n / 2; k++) { cos[k] = Math.cos((2 * Math.PI * k) / n); sin[k] = -Math.sin((2 * Math.PI * k) / n); }
  const rev = new Uint32Array(n);
  let bits = 0; while ((1 << bits) < n) bits++;
  for (let i = 0; i < n; i++) { let r = 0; for (let b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b); rev[i] = r; }
  if (twCache.size > 6) twCache.clear();
  twCache.set(n, t = { cos, sin, rev });
  return t;
}
/** In-place complex FFT of size n (a power of two). */
export function fftInPlace(re: Float64Array, im: Float64Array) {
  const n = re.length;
  if (n < 2) return;
  const { cos, sin, rev } = tables(n);
  for (let i = 0; i < n; i++) { const j = rev[i]; if (i < j) { let x = re[i]; re[i] = re[j]; re[j] = x; x = im[i]; im[i] = im[j]; im[j] = x; } }
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1, step = n / len;
    for (let i = 0; i < n; i += len) {
      for (let j = 0, tw = 0; j < half; j++, tw += step) {
        const a = i + j, b = a + half;
        const vr = re[b] * cos[tw] - im[b] * sin[tw], vi = re[b] * sin[tw] + im[b] * cos[tw];
        re[b] = re[a] - vr; im[b] = im[a] - vi; re[a] += vr; im[a] += vi;
      }
    }
  }
}

/** FFT of n real samples (a power of two, n >= 4) through one complex FFT of half the size. Returns bins 0 .. n/2. */
export function realFft(x: ArrayLike<number>): { re: Float64Array; im: Float64Array } {
  const n = x.length, h = n >> 1;
  const zr = new Float64Array(h), zi = new Float64Array(h);
  for (let m = 0; m < h; m++) { zr[m] = x[2 * m]; zi[m] = x[2 * m + 1]; }
  fftInPlace(zr, zi);
  const re = new Float64Array(h + 1), im = new Float64Array(h + 1);
  for (let k = 0; k <= h; k++) {
    const a = k % h, b = (h - k) % h;
    const er = (zr[a] + zr[b]) / 2, ei = (zi[a] - zi[b]) / 2;
    const or = (zi[a] + zi[b]) / 2, oi = -(zr[a] - zr[b]) / 2;
    const c = Math.cos((2 * Math.PI * k) / n), s = -Math.sin((2 * Math.PI * k) / n);
    re[k] = er + or * c - oi * s;
    im[k] = ei + or * s + oi * c;
  }
  return { re, im };
}

export interface Spectrum {
  /** points transformed and the sample spacing of the uniform grid */
  n: number; dt: number;
  /** bin spacing in Hz */
  df: number;
  /** single-sided peak amplitude per bin 0 .. n/2 (bin 0 is the DC level) */
  amp: Float64Array;
  window: WindowName; enbw: number; cg: number;
}

/** Spectrum of n uniformly sampled points (n a power of two): the window applied, amplitudes corrected for its gain. */
export function spectrumOf(u: ArrayLike<number>, dt: number, windowName: string): Spectrum {
  const n = u.length;
  const name = (COEF[windowName as WindowName] ? windowName : 'hann') as WindowName;
  const w = windowCoeffs(name, n), fig = windowFigures(w);
  const xs = new Float64Array(n);
  for (let k = 0; k < n; k++) { const v = Number(u[k]); xs[k] = (isFinite(v) ? v : 0) * w[k]; }
  const { re, im } = realFft(xs);
  const amp = new Float64Array(n / 2 + 1);
  for (let k = 0; k <= n / 2; k++) {
    const m = Math.hypot(re[k], im[k]) / fig.sum;
    amp[k] = k === 0 || k === n / 2 ? m : 2 * m;
  }
  return { n, dt, df: 1 / (n * dt), amp, window: name, enbw: fig.enbw, cg: fig.cg };
}

/** Samples (any spacing) resampled onto a uniform grid of a power of two points, at least one per sample up to `cap`
 *  (a coarser grid folds what lies above its Nyquist frequency down as false peaks). Past `cap` each grid point is the
 *  average of the waveform over its interval. */
export function uniformGrid(t: ArrayLike<number>, v: ArrayLike<number>, points: number, cap: number): { u: Float64Array; dt: number } {
  const m = t.length, t0 = Number(t[0]), t1 = Number(t[m - 1]);
  let n = 1; while (n < Math.min(cap, Math.max(points, m))) n <<= 1;
  const dt = (t1 - t0) / (n - 1);
  const u = new Float64Array(n);
  const val = (k: number) => { const x = Number(v[k]); return isFinite(x) ? x : 0; };
  if (m > n) {
    // box average of the piecewise-linear waveform over [tk - dt/2, tk + dt/2], from its running integral
    const area = new Float64Array(m);
    for (let k = 1; k < m; k++) area[k] = area[k - 1] + (Number(t[k]) - Number(t[k - 1])) * (val(k) + val(k - 1)) / 2;
    let j = 0;
    const integral = (x: number) => {
      while (j < m - 2 && Number(t[j + 1]) < x) j++;
      const a = Number(t[j]), b = Number(t[j + 1]), f = b > a ? Math.max(0, Math.min(1, (x - a) / (b - a))) : 0;
      const vx = val(j) + (val(j + 1) - val(j)) * f;
      return area[j] + (x - a) * (val(j) + vx) / 2;
    };
    let lo = integral(t0);
    for (let k = 0; k < n; k++) {
      const a = Math.max(t0, t0 + (k - 0.5) * dt), b = Math.min(t1, t0 + (k + 0.5) * dt);
      const hi = integral(b);
      u[k] = b > a ? (hi - lo) / (b - a) : val(j);
      lo = hi;
    }
    return { u, dt };
  }
  let j = 0;
  for (let k = 0; k < n; k++) {
    const tk = t0 + k * dt;
    while (j < m - 2 && Number(t[j + 1]) < tk) j++;
    const a = Number(t[j]), b = Number(t[j + 1] ?? a);
    const f = b > a ? Math.max(0, Math.min(1, (tk - a) / (b - a))) : 0;
    const va = Number(v[j]), vb = Number(v[Math.min(m - 1, j + 1)]);
    u[k] = (isFinite(va) ? va : 0) * (1 - f) + (isFinite(vb) ? vb : 0) * f;
  }
  return { u, dt };
}

/* ------------------------------------------------------------ averaging */
export type AvgMode = 'off' | 'linear' | 'exp' | 'max';

/** Averages spectra bin by bin in power (the way an analyser does, so noise settles to its mean level), or holds the
 *  maximum. linear: the mean of the last `count` spectra. exp: each new spectrum weighs 1/count. max: the largest amplitude
 *  seen in every bin since the last reset. */
export class Averager {
  mode: AvgMode = 'off';
  count = 8;
  private key = '';
  private sum: Float64Array | null = null;
  private ring: Float64Array[] = [];
  private pos = 0;
  private seen = 0;
  private out: Float64Array | null = null;
  reset() { this.sum = null; this.ring = []; this.pos = 0; this.seen = 0; this.out = null; }
  /** Add one spectrum (amp per bin); `key` names everything that makes spectra incomparable (trace, window, size). */
  add(amp: Float64Array, key: string): Float64Array {
    const tag = `${key}|${this.mode}|${this.count}`;
    if (tag !== this.key) { this.key = tag; this.reset(); }
    const n = amp.length;
    if (this.mode === 'off') return amp;
    if (!this.out || this.out.length !== n) this.out = new Float64Array(n);
    const out = this.out;
    if (this.mode === 'max') {
      if (!this.sum) { this.sum = Float64Array.from(amp); }
      else for (let k = 0; k < n; k++) if (amp[k] > this.sum[k]) this.sum[k] = amp[k];
      out.set(this.sum);
      return out;
    }
    if (this.mode === 'exp') {
      const a = 1 / Math.max(1, this.count);
      if (!this.sum) { this.sum = new Float64Array(n); for (let k = 0; k < n; k++) this.sum[k] = amp[k] * amp[k]; }
      else for (let k = 0; k < n; k++) this.sum[k] += a * (amp[k] * amp[k] - this.sum[k]);
      for (let k = 0; k < n; k++) out[k] = Math.sqrt(this.sum[k]);
      return out;
    }
    // linear: running sum over a ring of the last `count` power spectra
    const cnt = Math.max(1, Math.round(this.count));
    if (!this.sum) this.sum = new Float64Array(n);
    let slot = this.ring[this.pos];
    if (!slot) slot = this.ring[this.pos] = new Float64Array(n);
    const full = this.seen >= cnt;
    for (let k = 0; k < n; k++) { const p = amp[k] * amp[k]; this.sum[k] += p - (full ? slot[k] : 0); slot[k] = p; }
    this.pos = (this.pos + 1) % cnt;
    this.seen = Math.min(this.seen + 1, cnt);
    // (a smaller count after a larger one: the key changed, so the ring was rebuilt)
    for (let k = 0; k < n; k++) out[k] = Math.sqrt(Math.max(0, this.sum[k]) / this.seen);
    return out;
  }
  /** Spectra averaged so far (for the readout "avg 5/8"). */
  get done() { return this.mode === 'linear' ? this.seen : this.mode === 'off' ? 0 : this.seen || 1; }
}

/* ------------------------------------------------------------ units */
export type FftUnit = 'dBV' | 'dBm' | 'Vrms' | 'Vpk';
export const FFT_UNITS: { id: FftUnit; label: string }[] = [
  { id: 'dBV', label: 'dBV' }, { id: 'dBm', label: 'dBm' }, { id: 'Vrms', label: 'V rms' }, { id: 'Vpk', label: 'V peak' },
];
const FLOOR = 1e-15;

/** Convert an RMS amplitude to the chosen unit. `quantity` is 'A' for a current (dBA, A rms / A peak), else volts.
 *  dBm needs a voltage and a load in ohms. */
export function levelOf(rms: number, unit: FftUnit, loadOhm = 50, quantity: 'V' | 'A' = 'V'): number {
  if (unit === 'Vrms') return rms;
  if (unit === 'Vpk') return rms * Math.SQRT2;
  if (unit === 'dBm' && quantity === 'V') return 10 * Math.log10(Math.max(FLOOR * FLOOR, (rms * rms) / Math.max(1e-9, loadOhm)) / 1e-3);
  return 20 * Math.log10(Math.max(FLOOR, rms));
}
/** The axis label of a unit for a voltage or a current. */
export function unitLabel(unit: FftUnit, quantity: 'V' | 'A' = 'V'): string {
  if (quantity === 'A') return unit === 'Vrms' ? 'A rms' : unit === 'Vpk' ? 'A' : 'dBA';
  return unit === 'Vrms' ? 'V rms' : unit === 'Vpk' ? 'V' : unit;
}
/** The unit the plot really uses: dBm has no meaning for a current, which falls back to dBA. */
export const isLinearUnit = (u: FftUnit) => u === 'Vrms' || u === 'Vpk';

/** Per-bin display values for bins 1 .. n/2 - 1 (the DC and Nyquist bins are not drawn). */
export function displayLevels(sp: { amp: Float64Array; df: number }, unit: FftUnit, loadOhm: number, quantity: 'V' | 'A' = 'V'): { f: Float64Array; y: Float64Array } {
  const half = sp.amp.length - 1;
  const f = new Float64Array(half - 1), y = new Float64Array(half - 1);
  for (let k = 1; k < half; k++) { f[k - 1] = k * sp.df; y[k - 1] = levelOf(sp.amp[k] / Math.SQRT2, unit, loadOhm, quantity); }
  return { f, y };
}

/* ------------------------------------------------------------ peaks and distortion */
export interface Peak { k: number; /** frequency, interpolated within the bin */ f: number; /** RMS level of the whole tone */ rms: number }

/** Mean-square level of bins k0 .. k1 (inclusive): the power of what lies in that band, in V^2. */
export function bandMeanSquare(amp: ArrayLike<number>, k0: number, k1: number, enbw: number): number {
  let s = 0;
  const a = Math.max(0, k0), b = Math.min(amp.length - 1, k1);
  for (let k = a; k <= b; k++) s += amp[k] * amp[k];
  return s / (2 * enbw);
}
/** Frequency of the tone in bins k0 .. k1 as the power-weighted centre of its lobe, in bins. */
function centroid(amp: ArrayLike<number>, k0: number, k1: number): number {
  let sw = 0, s = 0;
  for (let k = Math.max(0, k0); k <= Math.min(amp.length - 1, k1); k++) { const p = amp[k] * amp[k]; sw += p; s += p * k; }
  return sw ? s / sw : (k0 + k1) / 2;
}
/** Mean-square level of a tone at bin k that lies so close to DC (k <= lobe) that its lower skirt overlaps the DC lobe
 *  (a window's DC response is zero from bin `lobe` up, so only the upper skirt is clean): the lower skirt is taken as the
 *  mirror image of the upper one, and a neighbouring tone's skirt is never read twice. Only bins k-w .. k+w count. */
function nearDcMeanSquare(amp: ArrayLike<number>, k: number, w: number, enbw: number): number {
  let s = amp[k] * amp[k];
  for (let d = 1; d <= w && k + d < amp.length; d++) s += 2 * amp[k + d] * amp[k + d];
  return s / (2 * enbw);
}
/** Fraction of a bin by which a tone near DC lies above (+) or below (-) its peak bin k, from the clean upper neighbour only.
 *  Exact for a Hann window (offset = (2r - 1) / (r + 1), r = amp[k+1] / amp[k]); other windows: the tone is taken at the bin. */
function nearDcOffset(amp: ArrayLike<number>, k: number, enbw: number): number {
  if (Math.abs(enbw - 1.5) > 0.02 || !(amp[k] > 0) || k + 1 >= amp.length) return 0;
  const r = amp[k + 1] / amp[k];
  return Math.max(-0.5, Math.min(0.5, (2 * r - 1) / (r + 1)));
}
/** Half width of the band read for a tone near DC: one bin less than the lobe, so neighbouring harmonics stay apart. */
const nearDcWidth = (lobe: number) => Math.max(1, lobe - 1);
const medianOf = (a: number[]) => { const b = a.slice().sort((x, y) => x - y); return b.length ? b[b.length >> 1] : 0; };
/** Median amplitude of the bins around k (excluding +-skip), a local noise floor. */
function localFloor(amp: ArrayLike<number>, k: number, skip: number, span = 24): number {
  const v: number[] = [];
  for (let q = Math.max(1, k - span); q <= Math.min(amp.length - 2, k + span); q++) if (Math.abs(q - k) > skip) v.push(amp[q]);
  return medianOf(v);
}

/** The strongest tones, strongest first: local maxima at least `ratio` times the median bin and `2 lobe + 1` bins
 *  apart, each with its interpolated frequency and the RMS level of its whole lobe. */
export function findPeaks(amp: ArrayLike<number>, df: number, enbw: number, lobe: number, max = 5, ratio = 4, minRel = 0): Peak[] {
  const n = amp.length;
  if (n < 8) return [];
  const all: number[] = [];
  const step = Math.max(1, Math.floor(n / 1024));
  for (let k = 1; k < n - 1; k += step) all.push(amp[k]);
  const floor = medianOf(all) * ratio;
  const cand: number[] = [];
  // From bin `lobe` up (a fundamental in bin 2 of a two-period record with a Hann window): the window's DC response is zero
  // there, so DC leakage cannot make a peak, but bin `lobe` must also stand clear of the DC bin itself.
  for (let k = Math.max(2, lobe); k < n - 1; k++) {
    if (!(amp[k] > floor && amp[k] >= amp[k - 1] && amp[k] > amp[k + 1])) continue;
    if (k === lobe && !(amp[k] > 1e-6 * amp[0])) continue;
    cand.push(k);
  }
  cand.sort((a, b) => amp[b] - amp[a]);
  const out: Peak[] = [];
  // minRel: leave out peaks below this fraction of the strongest (1e-3 = 60 dB down), like a peak threshold line
  const lowest = cand.length ? amp[cand[0]] * minRel : 0;
  for (const k of cand) {
    if (out.length >= max || amp[k] < lowest) break;
    if (out.some(p => Math.abs(p.k - k) <= 2 * lobe)) continue;
    if (k <= lobe) {
      // too close to DC to read the lower skirt (see nearDcMeanSquare)
      out.push({ k, f: (k + nearDcOffset(amp, k, enbw)) * df, rms: Math.sqrt(nearDcMeanSquare(amp, k, nearDcWidth(lobe), enbw)) });
      continue;
    }
    const c = centroid(amp, k - lobe, k + lobe);
    out.push({ k, f: c * df, rms: Math.sqrt(bandMeanSquare(amp, k - lobe, k + lobe, enbw)) });
  }
  return out;
}

export interface Distortion {
  /** fundamental frequency (Hz) and its RMS level */
  f0: number; rms: number;
  harmonics: { h: number; f: number; rms: number }[];
  /** ratios of RMS values, 0.01 = 1 % */
  thd: number; thdn: number;
  /** decibels */
  snr: number; sinad: number; sfdr: number; enob: number;
  /** the largest spur outside the fundamental */
  spur: { f: number; rms: number } | null;
  noiseRms: number;
}

/** THD, THD+N, SNR, SINAD and SFDR of the strongest tone (the fundamental, found automatically). Returns null when no
 *  tone stands clear of the noise floor. `maxHarmonic` harmonics (below Nyquist) are summed. */
export function distortion(amp: ArrayLike<number>, df: number, enbw: number, lobe: number, maxHarmonic = 9): Distortion | null {
  const n = amp.length, nyq = n - 1;
  if (n < 16) return null;
  const peaks = findPeaks(amp, df, enbw, lobe, 1, 6);
  if (!peaks.length) return null;
  const p0 = peaks[0], k0 = p0.k;
  // the fundamental band is re-centred on the interpolated frequency
  const fc = p0.f / df;
  // A fundamental in the DC lobe's reach (bin 2 of a two-period record): bands are one bin narrower, the lower skirt is read
  // from its mirror image, the tone sits at its bin, and harmonics may share the bin between two bands (only the centre counts).
  const nearDc = Math.round(fc) <= lobe;
  const hw = nearDc ? nearDcWidth(lobe) : lobe;
  const band = (kc: number) => [Math.round(kc) - hw, Math.round(kc) + hw] as const;
  const [a1, b1] = band(fc);
  const pf = nearDc ? nearDcMeanSquare(amp, Math.round(fc), hw, enbw) : bandMeanSquare(amp, a1, b1, enbw);
  if (!(pf > 0)) return null;
  const used = new Uint8Array(n);
  for (let k = Math.max(0, a1); k <= Math.min(nyq, b1); k++) used[k] = 1;
  const harmonics: Distortion['harmonics'] = [];
  let ph = 0;
  for (let h = 2; h <= maxHarmonic; h++) {
    const kh = fc * h;
    if (kh + lobe >= nyq) break;
    // the strongest bin near the expected one (the estimate of f0 is off by a fraction of a bin, times h)
    const reach = Math.max(1, Math.ceil(h * 0.12));
    let kb = Math.round(kh), best = -1;
    for (let q = Math.round(kh) - reach; q <= Math.round(kh) + reach; q++) if (q > 0 && q < nyq && amp[q] > best) { best = amp[q]; kb = q; }
    if (best < 0) continue;
    const kc = nearDc ? kb : centroid(amp, kb - hw, kb + hw);
    const [a, b] = band(kc);
    if (a <= 0) continue;
    // a harmonic must stand out of its neighbourhood, else it is noise (counted with the noise)
    if (!(amp[kb] > 3 * localFloor(amp, kb, lobe + 1))) continue;
    // (near DC a harmonic must also be a peak of its own: a bin on the fundamental's falling skirt is not one)
    if (nearDc && !(amp[kb] >= amp[kb - 1] && amp[kb] >= amp[kb + 1])) continue;
    let clash = false;
    if (nearDc) clash = !!used[kb]; else for (let k = a; k <= b; k++) if (used[k]) { clash = true; break; }
    if (clash) continue;
    const ms = nearDc ? nearDcMeanSquare(amp, kb, hw, enbw) : bandMeanSquare(amp, a, b, enbw);
    for (let k = a; k <= b; k++) used[k] = 1;
    harmonics.push({ h, f: kc * df, rms: Math.sqrt(ms) });
    ph += ms;
  }
  // noise: every bin above the DC lobe that no tone band covers
  // A tone that falls between bins leaks past its main lobe (a Hann sine caps SNR near 34 dB if only the lobe is left out),
  // so for the noise figure the fundamental and every harmonic found are masked LEAK bins wider than the band their own
  // power was read from.
  const LEAK = 8;
  const mask = new Uint8Array(n);
  const maskBand = (a: number, b: number) => { for (let k = Math.max(0, a - LEAK); k <= Math.min(nyq, b + LEAK); k++) mask[k] = 1; };
  maskBand(a1, b1);
  for (const hm of harmonics) { const [a, b] = band(hm.f / df); maskBand(a, b); }
  let noise = 0, nBins = 0, nUsed = 0;
  for (let k = lobe + 1; k < nyq; k++) { nBins++; if (mask[k]) { nUsed++; continue; } noise += amp[k] * amp[k]; }
  // (a spectrum so narrow that the masks leave almost nothing: read the noise outside the bands themselves)
  if (nBins - nUsed < 16) { noise = 0; nUsed = 0; for (let k = lobe + 1; k < nyq; k++) { if (used[k]) { nUsed++; continue; } noise += amp[k] * amp[k]; } }
  noise /= 2 * enbw;
  // the bins under the tone bands carry noise too: scale up by the bins left out
  if (nBins > nUsed && nUsed > 0) noise *= nBins / (nBins - nUsed);
  // spur: the largest bin outside the fundamental band
  let sk = -1, sv = 0;
  for (let k = lobe + 1; k < nyq; k++) if ((k < a1 || k > b1) && amp[k] > sv && amp[k] >= amp[k - 1] && amp[k] >= amp[k + 1]) { sv = amp[k]; sk = k; }
  const spur = sk > 0 ? { f: centroid(amp, sk - lobe, sk + lobe) * df, rms: Math.sqrt(bandMeanSquare(amp, sk - lobe, sk + lobe, enbw)) } : null;
  const db = (r: number) => 10 * Math.log10(Math.max(1e-300, r));
  const sinad = db(pf / Math.max(1e-300, ph + noise));
  return {
    f0: p0.f, rms: Math.sqrt(pf), harmonics,
    thd: Math.sqrt(ph / pf), thdn: Math.sqrt((ph + noise) / pf),
    snr: db(pf / Math.max(1e-300, noise)), sinad,
    sfdr: spur ? 20 * Math.log10(Math.sqrt(pf) / Math.max(1e-300, spur.rms)) : Infinity,
    enob: (sinad - 1.76) / 6.02,
    spur, noiseRms: Math.sqrt(noise),
  };
}

/** Resolution bandwidth of a spectrum (the equivalent noise bandwidth of its window), Hz. */
export const rbw = (sp: { df: number; enbw: number }) => sp.df * sp.enbw;
