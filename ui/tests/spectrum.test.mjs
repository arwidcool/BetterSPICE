// Windows, FFT, units, averaging, peaks and distortion figures of the live FFT tab (ui/src/panels/scope/spectrum.ts).
// Run: node --test ui/tests/spectrum.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
register('./ts-hooks.mjs', import.meta.url);
const S = await import('../src/panels/scope/spectrum.ts');

const N = 4096, FS = 1e6, DT = 1 / FS;
/** Samples of sum(A_i sin(2 pi f_i t + ph_i)) + noise. */
function sig(tones, noiseRms = 0, n = N, seed = 1) {
  let s = seed; const rnd = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
  const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
  return Float64Array.from({ length: n }, (_, k) => tones.reduce((a, [A, f, ph = 0]) => a + A * Math.sin(2 * Math.PI * f * k * DT + ph), 0) + noiseRms * gauss());
}
const fOfBin = m => (m * FS) / N;
const dB = x => 20 * Math.log10(x);
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg ?? ''} got ${a}, want ${b} +-${tol}`);

test('windows: coherent gain and noise bandwidth match the textbook values', () => {
  const want = { rect: [1, 1], hann: [0.5, 1.5], hamming: [0.54, 1.3628], blackman: [0.42, 1.7268], blackmanharris: [0.35875, 2.0044], flattop: [0.21558, 3.7702] };
  for (const [name, [cg, enbw]] of Object.entries(want)) {
    const f = S.windowFigures(S.windowCoeffs(name, 1024));
    near(f.cg, cg, 1e-4, name + ' cg'); near(f.enbw, enbw, 2e-3, name + ' enbw');
  }
});

test('real FFT agrees with a direct DFT', () => {
  const x = sig([[1, fOfBin(37)], [0.5, fOfBin(200), 1]], 0.1, 64);
  const { re, im } = S.realFft(x);
  for (let k = 0; k <= 32; k++) {
    let r = 0, i = 0;
    for (let m = 0; m < 64; m++) { r += x[m] * Math.cos((2 * Math.PI * k * m) / 64); i -= x[m] * Math.sin((2 * Math.PI * k * m) / 64); }
    near(re[k], r, 1e-9, 're' + k); near(im[k], i, 1e-9, 'im' + k);
  }
});

test('a bin-centred sine of 1 V peak reads the same in every window: -3.01 dBV, 0.7071 V rms', () => {
  for (const w of S.WINDOWS) {
    const sp = S.spectrumOf(sig([[1, fOfBin(128)]]), DT, w.id);
    near(sp.amp[128], 1, 1e-3, w.id + ' peak amplitude');
    const lv = S.displayLevels(sp, 'dBV', 50);
    near(lv.y[128 - 1], -3.0103, 0.01, w.id + ' dBV');
    near(lv.f[128 - 1], fOfBin(128), 1e-6, 'freq');
  }
});

test('a tone between bins: the peak read from its band is within 0.1 dB in every window but the rectangular', () => {
  for (const w of S.WINDOWS.filter(x => x.id !== 'rect')) {
    const sp = S.spectrumOf(sig([[2, fOfBin(128.5)]]), DT, w.id);
    const p = S.findPeaks(sp.amp, sp.df, sp.enbw, w.lobe, 1)[0];
    near(dB(p.rms), dB(2 / Math.SQRT2), 0.1, w.id + ' band level');
    near(p.f, fOfBin(128.5), sp.df * 0.1, w.id + ' frequency');
  }
});

test('flat top keeps a tone half way between bins within 0.05 dB on the bin itself, Hann loses up to 1.5 dB', () => {
  const x = sig([[1, fOfBin(128.5)]]);
  const peak = w => Math.max(...S.spectrumOf(x, DT, w).amp.slice(126, 132));
  near(dB(peak('flattop')), 0, 0.1);
  assert.ok(dB(peak('hann')) < -1.0 && dB(peak('hann')) > -1.6);
});

test('dBm into a load: 1 V peak (0.5 V^2 / 50 ohm = 10 mW) is 10 dBm, 600 ohm gives 0.83 mW', () => {
  near(S.levelOf(Math.SQRT1_2, 'dBm', 50), 10, 1e-9);
  near(S.levelOf(Math.SQRT1_2, 'dBm', 600), 10 * Math.log10(0.5 / 600 / 1e-3), 1e-9);
  near(S.levelOf(0.5, 'dBV'), -6.0206, 1e-3);
  assert.equal(S.levelOf(0.5, 'Vrms'), 0.5);
  near(S.levelOf(0.5, 'Vpk'), 0.5 * Math.SQRT2, 1e-12);
  near(S.levelOf(0.5, 'dBm', 50, 'A'), -6.0206, 1e-3); // a current has no dBm: it stays dBA
  assert.equal(S.unitLabel('dBm', 'A'), 'dBA');
});

test('THD: 1 V fundamental with 1 % third and 0.5 % second harmonic reads 1.118 %', () => {
  const x = sig([[1, fOfBin(100)], [0.01, fOfBin(300)], [0.005, fOfBin(200)]]);
  for (const w of ['hann', 'blackmanharris', 'flattop', 'hamming', 'blackman']) {
    const sp = S.spectrumOf(x, DT, w), d = S.distortion(sp.amp, sp.df, sp.enbw, S.windowInfo(w).lobe);
    near(d.f0, fOfBin(100), sp.df * 0.05, w + ' f0');
    near(d.rms, 1 / Math.SQRT2, 2e-3, w + ' rms');
    near(d.thd * 100, Math.hypot(1, 0.5), 0.03, w + ' THD %');
    assert.equal(d.harmonics.length, 2, w + ' harmonics found');
    near(dB(d.harmonics[1].rms / d.rms), dB(0.01), 0.05, w + ' H3 relative');
  }
});

test('THD of an off-bin tone does not depend on where it falls', () => {
  const f = fOfBin(100.37);
  const x = sig([[1, f], [0.02, 3 * f]]);
  const sp = S.spectrumOf(x, DT, 'blackmanharris'), d = S.distortion(sp.amp, sp.df, sp.enbw, 4);
  near(d.thd * 100, 2, 0.1);
});

test('SNR, SINAD and THD+N of a sine with known noise', () => {
  // 1 V peak (0.5 W/ohm... mean square 0.5) and noise of 0.01 V rms: SNR 10 log(0.5 / 1e-4) = 36.99 dB
  const x = sig([[1, fOfBin(400)]], 0.01, 65536);
  const n = 65536, dt = DT;
  const sp = S.spectrumOf(x, dt, 'hann'), d = S.distortion(sp.amp, sp.df, sp.enbw, 2);
  near(d.snr, 36.99, 0.6, 'SNR');
  near(d.sinad, d.snr, 0.05, 'SINAD equals SNR without harmonics');
  near(d.thdn * 100, 1.414, 0.12, 'THD+N %');
  assert.ok(d.thd < 0.002);
  near(d.noiseRms, 0.01, 6e-4);
  near(d.enob, (d.sinad - 1.76) / 6.02, 1e-9);
  void n;
});

test('SINAD includes harmonics and SFDR is the gap to the largest spur', () => {
  const x = sig([[1, fOfBin(100)], [0.01, fOfBin(300)], [0.003, fOfBin(777)]], 1e-5, 16384);
  const sp = S.spectrumOf(x, DT, 'blackmanharris'), d = S.distortion(sp.amp, sp.df, sp.enbw, 4);
  near(d.sfdr, 40, 0.3, 'SFDR');
  near(d.spur.f, fOfBin(300) * 1, sp.df * 0.2);
  assert.ok(d.sinad < d.snr);
  // power of H3 (0.01) and the 0.003 spur lands in the noise term: SINAD = -10 log(1e-4 + 9e-6 + ~0)
  near(d.sinad, -10 * Math.log10((0.01 ** 2 + 0.003 ** 2) / 1), 0.4, 'SINAD');
});

test('no tone, no figures: white noise gives null', () => {
  const x = sig([], 0.1, 8192);
  const sp = S.spectrumOf(x, DT, 'hann');
  assert.equal(S.distortion(sp.amp, sp.df, sp.enbw, 2), null);
});

test('peaks: strongest first, with a spacing, frequency and RMS level', () => {
  const x = sig([[1, fOfBin(50)], [0.5, fOfBin(180)], [0.1, fOfBin(600)]], 1e-4);
  const sp = S.spectrumOf(x, DT, 'hann');
  const p = S.findPeaks(sp.amp, sp.df, sp.enbw, 2, 5);
  assert.deepEqual(p.map(q => Math.round(q.f / sp.df)), [50, 180, 600]);
  near(p[1].rms, 0.5 / Math.SQRT2, 2e-3);
});

test('averaging: linear holds the mean of the last N spectra, exponential settles, max holds the largest', () => {
  const mk = a => Float64Array.from([a, a, a]);
  const A = new S.Averager();
  A.mode = 'linear'; A.count = 3;
  let o;
  for (const a of [1, 2, 3]) o = A.add(mk(a), 'k');
  near(o[0], Math.sqrt((1 + 4 + 9) / 3), 1e-12);
  o = A.add(mk(4), 'k');                       // the window slides: 2, 3, 4
  near(o[0], Math.sqrt((4 + 9 + 16) / 3), 1e-12);
  o = A.add(mk(0), 'k'); o = A.add(mk(0), 'k'); o = A.add(mk(0), 'k');
  near(o[0], 0, 1e-6);
  A.mode = 'exp'; A.count = 4;
  o = A.add(mk(1), 'k');                        // a new mode starts again
  near(o[0], 1, 1e-12);
  o = A.add(mk(0), 'k');
  near(o[0], Math.sqrt(0.75), 1e-12);
  A.mode = 'max';
  A.add(mk(1), 'k'); A.add(mk(5), 'k'); o = A.add(mk(2), 'k');
  assert.equal(o[0], 5);
  o = A.add(mk(2), 'other trace');             // another trace: the hold starts over
  assert.equal(o[0], 2);
  A.mode = 'off';
  const raw = mk(7);
  assert.equal(A.add(raw, 'k'), raw);
});

test('averaged noise settles: the spread of a noise floor falls with the averages', () => {
  const A = new S.Averager(); A.mode = 'linear'; A.count = 16;
  const spread = a => { const m = a.reduce((s, v) => s + v, 0) / a.length; return Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / a.length) / m; };
  let one, avg;
  for (let i = 0; i < 16; i++) { const sp = S.spectrumOf(sig([], 0.1, 2048, 7 + i), DT, 'hann'); one ??= sp.amp.slice(10, 1000); avg = A.add(sp.amp, 'n').slice(10, 1000); }
  assert.ok(spread(avg) < spread(one) / 2.5, `${spread(avg)} vs ${spread(one)}`);
});

test('uniformGrid resamples uneven samples so a sine peaks at its frequency', () => {
  const t = [], v = [];
  for (let i = 0, tt = 0; tt < 4096e-6; i++) { tt += DT * (0.5 + ((i * 7) % 5) / 4); t.push(tt); v.push(Math.sin(2 * Math.PI * fOfBin(100) * tt)); }
  const g = S.uniformGrid(t, v, 4096, 1 << 16);
  const sp = S.spectrumOf(g.u, g.dt, 'hann');
  let k = 1; for (let q = 1; q < sp.amp.length; q++) if (sp.amp[q] > sp.amp[k]) k = q;
  near(k * sp.df, 1e6 / 4096 * 100, sp.df * 1.5);
});

test('record length and resolution bandwidth: Hann on 4096 points at 1 MS/s has 244 Hz bins and 366 Hz RBW', () => {
  const sp = S.spectrumOf(sig([[1, fOfBin(10)]]), DT, 'hann');
  near(sp.df, 244.14, 0.01); near(S.rbw(sp), 366.2, 0.1);
});

test('peak threshold: a tone 80 dB down is left out when minRel asks for 60 dB, and kept without it', () => {
  const x = sig([[1, fOfBin(50)], [1e-4, fOfBin(400)]], 1e-6, 8192);
  const sp = S.spectrumOf(x, DT, 'blackmanharris');
  const all = S.findPeaks(sp.amp, sp.df, sp.enbw, 4, 5, 4);
  const cut = S.findPeaks(sp.amp, sp.df, sp.enbw, 4, 5, 4, 1e-3);
  assert.equal(all.length, 2); assert.equal(cut.length, 1);
  assert.equal(Math.round(cut[0].f / sp.df), 100 * 0 + Math.round(fOfBin(50) / sp.df));
});

test('a sine sampled for a non-integer number of cycles still reads its level with a flat top window (scalloping)', () => {
  for (const frac of [0.0, 0.25, 0.5]) {
    const sp = S.spectrumOf(sig([[1, fOfBin(200 + frac)]], 0, 4096), DT, 'flattop');
    let best = 0; for (const a of sp.amp) best = Math.max(best, a);
    near(20 * Math.log10(best), 0, 0.12, 'flattop peak, offset ' + frac);
  }
});

test('BUG-HN1-1: SNR of an off-bin tone under the default Hann window is not capped by its leakage', () => {
  // 1 V peak at bin 100.37 (not coherent), noise 1 mV rms: SNR = 20 log(0.7071 / 1e-3) = 56.99 dB. The Hann sidelobes
  // outside the main lobe used to count as noise and capped the figure near 34 dB.
  const n = 16384;
  const x = sig([[1, (100.37 * FS) / n]], 1e-3, n);
  for (const w of ['hann', 'blackmanharris', 'flattop']) {
    const sp = S.spectrumOf(x, DT, w), d = S.distortion(sp.amp, sp.df, sp.enbw, S.windowInfo(w).lobe);
    near(d.snr, 56.99, 0.8, w + ' SNR');
    near(d.enob, (56.99 - 1.76) / 6.02, 0.15, w + ' ENOB');
  }
});

// A fundamental in FFT bin 2 (two periods in the record): the peak search used to start at bin 1 + lobe and picked a harmonic.
// Closed form: the harmonics are put in at exact amplitudes, so THD = sqrt(sum a_h^2) / a_1. On two periods the Hann window
// lets neighbouring harmonics (every 2 bins here) share bins, and the DC lobe hides the fundamental's lower skirt (read from its
// mirror image), so the figure is held to 3 % of itself rather than the 0.1 % of a long record.
test('fundamental in bin 2 (two periods): found as the fundamental, THD within 3 % of the closed form', () => {
  const n = 4096, f = 2 * FS / n;
  const A = [1, 0, 0.2, 0, 0.12, 0, 0.07, 0, 0.04];     // harmonics 1..9, odd only like a symmetric clipper
  const x = sig(A.map((a, i) => [a, (i + 1) * f, 0.4 * i]).filter(t => t[0] > 0), 0, n);
  const want = Math.sqrt(A.slice(1).reduce((s, a) => s + a * a, 0)) / A[0];
  for (const w of ['hann', 'hamming']) {   // lobe 2: bin 2 is the first bin clear of the DC lobe
    const sp = S.spectrumOf(x, DT, w), d = S.distortion(sp.amp, sp.df, sp.enbw, S.windowInfo(w).lobe);
    assert.ok(d, w + ' found a tone');
    near(d.f0, f, sp.df * 0.2, w + ' f0');
    near(d.thd, want, want * 0.03, w + ' THD');
    assert.equal(d.harmonics.length, 4, w + ' harmonics');
  }
});

test('DC plus a tone in bin 2: the tone is the fundamental, its level is not inflated by DC', () => {
  const n = 4096, f = 2 * FS / n;
  const x = sig([[1, f]], 0, n).map(v => v + 0.3);
  const sp = S.spectrumOf(x, DT, 'hann'), d = S.distortion(sp.amp, sp.df, sp.enbw, 2);
  assert.ok(d);
  near(d.f0, f, sp.df * 0.05, 'f0');
  near(d.rms, 1 / Math.SQRT2, 0.01, 'rms');
  assert.ok(d.thd < 1e-6, 'a pure tone has no distortion, got ' + d.thd);
});

test('pure DC (and DC with a little noise): no peak in the DC lobe or bin 2, whatever the window', () => {
  for (const noise of [0, 1e-6]) {
    const x = sig([], noise, 4096).map(v => v + 0.7);
    for (const w of ['hann', 'blackmanharris', 'flattop', 'rect']) {
      const sp = S.spectrumOf(x, DT, w);
      // (rounding noise far from DC may still show up as a "peak"; that was always so, and is not what this test is about)
      const near0 = S.findPeaks(sp.amp, sp.df, sp.enbw, S.windowInfo(w).lobe, 20, 4).filter(p => p.k <= S.windowInfo(w).lobe + 1);
      assert.equal(near0.length, 0, `${w} noise ${noise}: ${near0.map(p => p.k)}`);
    }
  }
});

test('a pure tone near bin 2 (1.994 and 2.3 periods): its own skirt is not read as harmonics, frequency within 0.05 bin', () => {
  for (const per of [1.994, 2.3]) {
    const n = 4096, x = Float64Array.from({ length: n }, (_, k) => 0.3 * Math.sin(2 * Math.PI * per * k / n));
    const sp = S.spectrumOf(x, 1 / n, 'hann'), d = S.distortion(sp.amp, sp.df, sp.enbw, 2);
    assert.ok(d, 'found');
    near(d.f0 / sp.df, per, 0.05, per + ' f0 in bins');
    assert.ok(d.thd < 0.005, per + ' THD ' + d.thd);
  }
});
