//! Spectrum maths for the report: windows with their gains, a real FFT, tones, and the distortion figures THD, THD+N,
//! SNR, SINAD and SFDR. A port of `ui/src/panels/scope/spectrum.ts` (the live FFT tab), so the report and the app read the
//! same numbers from the same samples.
//!
//! Conventions (the ones a bench spectrum analyser uses): `amp[k]` is the single-sided PEAK amplitude of bin k, corrected for
//! the window's coherent gain, so a bin-centred sine of A volts peak reads A in every window. Power in a band of bins is
//! `sum(amp^2) / (2 ENBW)`, which does not depend on where a tone falls between bins.

use std::f64::consts::PI;

pub const WINDOWS: &[(&str, &str, usize)] = &[
    ("hann", "Hann", 2),
    ("hamming", "Hamming", 2),
    ("blackman", "Blackman", 3),
    ("blackmanharris", "Blackman-Harris", 4),
    ("flattop", "Flat top", 5),
    ("rect", "Rectangular", 2),
];

/// FFT size cap, as `FFT_CAP` in the app.
pub const FFT_CAP: usize = 1 << 20;

/// Canonical window id (unknown names fall back to Hann, as the app does).
pub fn window_id(name: &str) -> &'static str {
    let n = name.trim().to_ascii_lowercase();
    let n = match n.as_str() {
        "rectangular" | "none" | "boxcar" => "rect",
        "blackman-harris" | "blackman_harris" => "blackmanharris",
        "flat top" | "flat-top" => "flattop",
        o => o,
    };
    WINDOWS.iter().find(|w| w.0 == n).map(|w| w.0).unwrap_or("hann")
}
pub fn window_label(id: &str) -> &'static str {
    WINDOWS.iter().find(|w| w.0 == id).map(|w| w.1).unwrap_or("Hann")
}
pub fn lobe_of(id: &str) -> usize {
    WINDOWS.iter().find(|w| w.0 == id).map(|w| w.2).unwrap_or(2)
}

fn coef(name: &str) -> &'static [f64] {
    match name {
        "rect" => &[1.0],
        "hamming" => &[0.54, 0.46],
        "blackman" => &[0.42, 0.5, 0.08],
        "blackmanharris" => &[0.35875, 0.48829, 0.14128, 0.01168],
        "flattop" => &[0.21557895, 0.41663158, 0.277263158, 0.083578947, 0.006947368],
        _ => &[0.5, 0.5],
    }
}

/// The window's samples (periodic form).
pub fn window_coeffs(name: &str, n: usize) -> Vec<f64> {
    let c = coef(window_id(name));
    (0..n)
        .map(|k| {
            let x = 2.0 * PI * k as f64 / n as f64;
            c.iter().enumerate().map(|(j, a)| (if j % 2 == 1 { -1.0 } else { 1.0 }) * a * (j as f64 * x).cos()).sum()
        })
        .collect()
}

/// (coherent gain, equivalent noise bandwidth in bins, sum) of a window.
pub fn window_figures(w: &[f64]) -> (f64, f64, f64) {
    let n = w.len() as f64;
    let (s, s2) = w.iter().fold((0.0, 0.0), |a, v| (a.0 + v, a.1 + v * v));
    (s / n, if s != 0.0 { n * s2 / (s * s) } else { 1.0 }, s)
}

/// In-place complex FFT (n a power of two).
pub fn fft_in_place(re: &mut [f64], im: &mut [f64]) {
    let n = re.len();
    if n < 2 {
        return;
    }
    let bits = n.trailing_zeros();
    for i in 0..n {
        let j = (i.reverse_bits() >> (usize::BITS - bits)) as usize;
        if i < j {
            re.swap(i, j);
            im.swap(i, j);
        }
    }
    let cos: Vec<f64> = (0..n / 2).map(|k| (2.0 * PI * k as f64 / n as f64).cos()).collect();
    let sin: Vec<f64> = (0..n / 2).map(|k| -(2.0 * PI * k as f64 / n as f64).sin()).collect();
    let mut len = 2;
    while len <= n {
        let half = len >> 1;
        let step = n / len;
        let mut i = 0;
        while i < n {
            let mut tw = 0;
            for j in 0..half {
                let (a, b) = (i + j, i + j + half);
                let vr = re[b] * cos[tw] - im[b] * sin[tw];
                let vi = re[b] * sin[tw] + im[b] * cos[tw];
                re[b] = re[a] - vr;
                im[b] = im[a] - vi;
                re[a] += vr;
                im[a] += vi;
                tw += step;
            }
            i += len;
        }
        len <<= 1;
    }
}

/// FFT of n real samples (a power of two, n >= 4): bins 0 ..= n/2.
pub fn real_fft(x: &[f64]) -> (Vec<f64>, Vec<f64>) {
    let n = x.len();
    let h = n >> 1;
    let mut zr: Vec<f64> = (0..h).map(|m| x[2 * m]).collect();
    let mut zi: Vec<f64> = (0..h).map(|m| x[2 * m + 1]).collect();
    fft_in_place(&mut zr, &mut zi);
    let (mut re, mut im) = (vec![0.0; h + 1], vec![0.0; h + 1]);
    for k in 0..=h {
        let (a, b) = (k % h, (h - k) % h);
        let (er, ei) = ((zr[a] + zr[b]) / 2.0, (zi[a] - zi[b]) / 2.0);
        let (or, oi) = ((zi[a] + zi[b]) / 2.0, -(zr[a] - zr[b]) / 2.0);
        let (c, s) = ((2.0 * PI * k as f64 / n as f64).cos(), -(2.0 * PI * k as f64 / n as f64).sin());
        re[k] = er + or * c - oi * s;
        im[k] = ei + or * s + oi * c;
    }
    (re, im)
}

#[derive(Clone, Debug)]
pub struct Spectrum {
    pub n: usize,
    pub dt: f64,
    pub df: f64,
    /// Single-sided peak amplitude per bin 0 ..= n/2.
    pub amp: Vec<f64>,
    pub window: &'static str,
    pub enbw: f64,
    pub cg: f64,
}

/// Spectrum of n uniformly sampled points (n a power of two).
pub fn spectrum_of(u: &[f64], dt: f64, window: &str) -> Spectrum {
    let n = u.len();
    let name = window_id(window);
    let w = window_coeffs(name, n);
    let (cg, enbw, sum) = window_figures(&w);
    let xs: Vec<f64> = u.iter().zip(&w).map(|(v, w)| if v.is_finite() { v * w } else { 0.0 }).collect();
    let (re, im) = real_fft(&xs);
    let amp = (0..=n / 2)
        .map(|k| {
            let m = re[k].hypot(im[k]) / sum;
            if k == 0 || k == n / 2 {
                m
            } else {
                2.0 * m
            }
        })
        .collect();
    Spectrum { n, dt, df: 1.0 / (n as f64 * dt), amp, window: name, enbw, cg }
}

/// Samples of any spacing resampled onto a uniform grid of a power of two points (at least one per sample up to `cap`).
pub fn uniform_grid(t: &[f64], v: &[f64], points: usize, cap: usize) -> (Vec<f64>, f64) {
    let m = t.len();
    let (t0, t1) = (t[0], t[m - 1]);
    let mut n = 1usize;
    while n < cap.min(points.max(m)) {
        n <<= 1;
    }
    let dt = (t1 - t0) / (n as f64 - 1.0);
    let mut u = vec![0.0; n];
    let val = |k: usize| if v[k].is_finite() { v[k] } else { 0.0 };
    if m > n {
        let mut area = vec![0.0; m];
        for k in 1..m {
            area[k] = area[k - 1] + (t[k] - t[k - 1]) * (val(k) + val(k - 1)) / 2.0;
        }
        let vals: Vec<f64> = (0..m).map(val).collect();
        let mut j = 0usize;
        let integral = |x: f64, j: &mut usize| {
            while *j < m - 2 && t[*j + 1] < x {
                *j += 1;
            }
            let (a, b) = (t[*j], t[*j + 1]);
            let f = if b > a { ((x - a) / (b - a)).clamp(0.0, 1.0) } else { 0.0 };
            let vx = vals[*j] + (vals[*j + 1] - vals[*j]) * f;
            area[*j] + (x - a) * (vals[*j] + vx) / 2.0
        };
        let mut lo = integral(t0, &mut j);
        for k in 0..n {
            let a = t0.max(t0 + (k as f64 - 0.5) * dt);
            let b = t1.min(t0 + (k as f64 + 0.5) * dt);
            let hi = integral(b, &mut j);
            u[k] = if b > a { (hi - lo) / (b - a) } else { vals[j] };
            lo = hi;
        }
        return (u, dt);
    }
    let mut j = 0usize;
    for k in 0..n {
        let tk = t0 + k as f64 * dt;
        while j < m - 2 && t[j + 1] < tk {
            j += 1;
        }
        let a = t[j];
        let b = if j + 1 < m { t[j + 1] } else { a };
        let f = if b > a { ((tk - a) / (b - a)).clamp(0.0, 1.0) } else { 0.0 };
        let (va, vb) = (v[j], v[(j + 1).min(m - 1)]);
        u[k] = (if va.is_finite() { va } else { 0.0 }) * (1.0 - f) + (if vb.is_finite() { vb } else { 0.0 }) * f;
    }
    (u, dt)
}

pub fn band_mean_square(amp: &[f64], k0: isize, k1: isize, enbw: f64) -> f64 {
    let a = k0.max(0) as usize;
    let b = k1.min(amp.len() as isize - 1);
    if b < 0 {
        return 0.0;
    }
    let s: f64 = (a..=b as usize).map(|k| amp[k] * amp[k]).sum();
    s / (2.0 * enbw)
}

fn centroid(amp: &[f64], k0: isize, k1: isize) -> f64 {
    let (mut sw, mut s) = (0.0, 0.0);
    let a = k0.max(0);
    let b = k1.min(amp.len() as isize - 1);
    for k in a..=b {
        let p = amp[k as usize] * amp[k as usize];
        sw += p;
        s += p * k as f64;
    }
    if sw != 0.0 {
        s / sw
    } else {
        (k0 + k1) as f64 / 2.0
    }
}

/// Mean-square level of a tone at bin `k` that lies so close to DC (`k <= lobe`) that its lower skirt overlaps the DC lobe
/// (a window's DC response is zero from bin `lobe` up, so only the upper skirt is clean): the lower skirt is taken as the
/// mirror image of the upper one, and a neighbouring tone's skirt is never read twice. Only bins `k - w ..= k + w` count.
fn near_dc_mean_square(amp: &[f64], k: usize, w: usize, enbw: f64) -> f64 {
    let mut s = amp[k] * amp[k];
    for d in 1..=w {
        if k + d < amp.len() {
            s += 2.0 * amp[k + d] * amp[k + d];
        }
    }
    s / (2.0 * enbw)
}

/// Fraction of a bin by which a tone near DC lies above (+) or below (-) its peak bin `k`, from the clean upper neighbour only.
/// Exact for a Hann window (offset = (2r - 1) / (r + 1), r = amp[k+1] / amp[k]); other windows: the tone is taken at the bin.
fn near_dc_offset(amp: &[f64], k: usize, enbw: f64) -> f64 {
    if (enbw - 1.5).abs() > 0.02 || !(amp[k] > 0.0) || k + 1 >= amp.len() {
        return 0.0;
    }
    let r = amp[k + 1] / amp[k];
    ((2.0 * r - 1.0) / (r + 1.0)).clamp(-0.5, 0.5)
}

/// Half width of the band read for a tone near DC: one bin less than the lobe, so neighbouring harmonics stay apart.
fn near_dc_width(lobe: usize) -> usize {
    lobe.saturating_sub(1).max(1)
}

fn median_of(a: &[f64]) -> f64 {
    let mut b = a.to_vec();
    b.sort_by(|x, y| x.partial_cmp(y).unwrap_or(std::cmp::Ordering::Equal));
    if b.is_empty() {
        0.0
    } else {
        b[b.len() >> 1]
    }
}

fn local_floor(amp: &[f64], k: usize, skip: usize) -> f64 {
    let span = 24usize;
    let mut v = vec![];
    let lo = k.saturating_sub(span).max(1);
    let hi = (k + span).min(amp.len().saturating_sub(2));
    for q in lo..=hi {
        if q.abs_diff(k) > skip {
            v.push(amp[q]);
        }
    }
    median_of(&v)
}

#[derive(Clone, Debug)]
pub struct Peak {
    pub k: usize,
    pub f: f64,
    pub rms: f64,
}

/// The strongest tones, strongest first.
pub fn find_peaks(amp: &[f64], df: f64, enbw: f64, lobe: usize, max: usize, ratio: f64) -> Vec<Peak> {
    let n = amp.len();
    if n < 8 {
        return vec![];
    }
    let step = (n / 1024).max(1);
    let all: Vec<f64> = (1..n - 1).step_by(step).map(|k| amp[k]).collect();
    let floor = median_of(&all) * ratio;
    // From bin `lobe` up (a fundamental in bin 2 of a two-period record with a Hann window): the window's DC response is zero
    // there, so DC leakage cannot make a peak, but bin `lobe` must also stand clear of the DC bin itself.
    let mut cand: Vec<usize> = (lobe.max(2)..n - 1)
        .filter(|&k| amp[k] > floor && amp[k] >= amp[k - 1] && amp[k] > amp[k + 1] && (k != lobe || amp[k] > 1e-6 * amp[0]))
        .collect();
    cand.sort_by(|&a, &b| amp[b].partial_cmp(&amp[a]).unwrap_or(std::cmp::Ordering::Equal));
    let mut out: Vec<Peak> = vec![];
    for k in cand {
        if out.len() >= max {
            break;
        }
        if out.iter().any(|p| p.k.abs_diff(k) <= 2 * lobe) {
            continue;
        }
        if k <= lobe {
            // too close to DC to read the lower skirt (see near_dc_mean_square)
            out.push(Peak { k, f: (k as f64 + near_dc_offset(amp, k, enbw)) * df, rms: near_dc_mean_square(amp, k, near_dc_width(lobe), enbw).sqrt() });
            continue;
        }
        let (a, b) = (k as isize - lobe as isize, (k + lobe) as isize);
        let c = centroid(amp, a, b);
        out.push(Peak { k, f: c * df, rms: band_mean_square(amp, a, b, enbw).sqrt() });
    }
    out
}

#[derive(Clone, Debug)]
pub struct Harmonic {
    pub h: usize,
    pub f: f64,
    pub rms: f64,
}

#[derive(Clone, Debug)]
pub struct Distortion {
    pub f0: f64,
    pub rms: f64,
    pub harmonics: Vec<Harmonic>,
    /// Ratios of RMS values, 0.01 = 1 %.
    pub thd: f64,
    pub thdn: f64,
    /// Decibels.
    pub snr: f64,
    pub sinad: f64,
    pub sfdr: f64,
    pub enob: f64,
    /// The largest spur outside the fundamental: (frequency, rms).
    pub spur: Option<(f64, f64)>,
    pub noise_rms: f64,
}

/// THD, THD+N, SNR, SINAD and SFDR of the strongest tone. `None` when no tone stands clear of the noise floor.
pub fn distortion(amp: &[f64], df: f64, enbw: f64, lobe: usize, max_harmonic: usize) -> Option<Distortion> {
    let n = amp.len();
    if n < 16 {
        return None;
    }
    let nyq = n - 1;
    let lobe_i = lobe as isize;
    let peaks = find_peaks(amp, df, enbw, lobe, 1, 6.0);
    let p0 = peaks.first()?;
    let fc = p0.f / df;
    // A fundamental in the DC lobe's reach (bin 2 of a two-period record): bands are one bin narrower, the lower skirt is read
    // from its mirror image, the tone sits at its bin, and harmonics may share a bin between two bands (only the centre counts).
    let near_dc = fc.round() <= lobe as f64;
    let hw = if near_dc { near_dc_width(lobe) } else { lobe };
    let hw_i = hw as isize;
    let band = |kc: f64| (kc.round() as isize - hw_i, kc.round() as isize + hw_i);
    let (a1, b1) = band(fc);
    let pf = if near_dc { near_dc_mean_square(amp, fc.round() as usize, hw, enbw) } else { band_mean_square(amp, a1, b1, enbw) };
    if !(pf > 0.0) {
        return None;
    }
    let mut used = vec![false; n];
    for k in a1.max(0)..=b1.min(nyq as isize) {
        used[k as usize] = true;
    }
    let mut harmonics = vec![];
    let mut ph = 0.0;
    for h in 2..=max_harmonic {
        let kh = fc * h as f64;
        if kh + lobe as f64 >= nyq as f64 {
            break;
        }
        let reach = ((h as f64 * 0.12).ceil() as isize).max(1);
        let kr = kh.round() as isize;
        let (mut kb, mut best) = (kr, -1.0f64);
        for q in kr - reach..=kr + reach {
            if q > 0 && (q as usize) < nyq && amp[q as usize] > best {
                best = amp[q as usize];
                kb = q;
            }
        }
        if best < 0.0 {
            continue;
        }
        let kc = if near_dc { kb as f64 } else { centroid(amp, kb - hw_i, kb + hw_i) };
        let (a, b) = band(kc);
        if a <= 0 {
            continue;
        }
        if !(amp[kb as usize] > 3.0 * local_floor(amp, kb as usize, lobe + 1)) {
            continue;
        }
        let clash = if near_dc { used[kb as usize] } else { (a..=b.min(nyq as isize)).any(|k| used[k as usize]) };
        if clash {
            continue;
        }
        // (near DC a harmonic must also be a peak of its own: a bin on the fundamental's falling skirt is not one)
        if near_dc && !(amp[kb as usize] >= amp[kb as usize - 1] && amp[kb as usize] >= amp[kb as usize + 1]) {
            continue;
        }
        let ms = if near_dc { near_dc_mean_square(amp, kb as usize, hw, enbw) } else { band_mean_square(amp, a, b, enbw) };
        for k in a..=b.min(nyq as isize) {
            used[k as usize] = true;
        }
        harmonics.push(Harmonic { h, f: kc * df, rms: ms.sqrt() });
        ph += ms;
    }
    let (mut noise, mut n_bins, mut n_used) = (0.0, 0usize, 0usize);
    for k in lobe + 1..nyq {
        n_bins += 1;
        if used[k] {
            n_used += 1;
            continue;
        }
        noise += amp[k] * amp[k];
    }
    noise /= 2.0 * enbw;
    if n_bins > n_used && n_used > 0 {
        noise *= n_bins as f64 / (n_bins - n_used) as f64;
    }
    let (mut sk, mut sv) = (0usize, 0.0f64);
    for k in lobe + 1..nyq {
        if ((k as isize) < a1 || (k as isize) > b1) && amp[k] > sv && amp[k] >= amp[k - 1] && amp[k] >= amp[k + 1] {
            sv = amp[k];
            sk = k;
        }
    }
    let spur = (sk > 0).then(|| (centroid(amp, sk as isize - lobe_i, (sk + lobe) as isize) * df, band_mean_square(amp, sk as isize - lobe_i, (sk + lobe) as isize, enbw).sqrt()));
    let db = |r: f64| 10.0 * r.max(1e-300).log10();
    let sinad = db(pf / (ph + noise).max(1e-300));
    Some(Distortion {
        f0: p0.f,
        rms: pf.sqrt(),
        harmonics,
        thd: (ph / pf).sqrt(),
        thdn: ((ph + noise) / pf).sqrt(),
        snr: db(pf / noise.max(1e-300)),
        sinad,
        sfdr: spur.map(|s| 20.0 * (pf.sqrt() / s.1.max(1e-300)).log10()).unwrap_or(f64::INFINITY),
        enob: (sinad - 1.76) / 6.02,
        spur,
        noise_rms: noise.sqrt(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A bin-centred sine with a 2nd and 3rd harmonic and no noise: amplitudes and THD are exact in every window.
    fn tone(n: usize, dt: f64, f0: f64, h2: f64, h3: f64) -> Vec<f64> {
        (0..n).map(|k| {
            let t = k as f64 * dt;
            (2.0 * PI * f0 * t).sin() + h2 * (2.0 * PI * 2.0 * f0 * t).sin() + h3 * (2.0 * PI * 3.0 * f0 * t).sin() + 0.5
        }).collect()
    }

    #[test]
    fn a_bin_centred_sine_reads_its_amplitude_in_every_window() {
        let (n, dt) = (4096, 1e-5);
        let f0 = 10.0 / (n as f64 * dt);
        let u = tone(n, dt, f0, 0.0, 0.0);
        for (w, _, _) in WINDOWS {
            let sp = spectrum_of(&u, dt, w);
            let k = (f0 / sp.df).round() as usize;
            assert!((sp.amp[k] - 1.0).abs() < 1e-9, "{w}: {}", sp.amp[k]);
            assert!((sp.amp[0] - 0.5).abs() < 1e-9, "{w}: dc {}", sp.amp[0]);
        }
    }

    #[test]
    fn thd_of_known_harmonics() {
        let (n, dt) = (8192, 1e-5);
        let df = 1.0 / (n as f64 * dt);
        let f0 = 100.0 * df;
        let u = tone(n, dt, f0, 0.01, 0.003);
        let sp = spectrum_of(&u, dt, "blackmanharris");
        let d = distortion(&sp.amp, sp.df, sp.enbw, lobe_of("blackmanharris"), 9).expect("tone found");
        let want = (0.01f64.powi(2) + 0.003f64.powi(2)).sqrt();
        assert!((d.f0 - f0).abs() < df * 0.01, "f0 {}", d.f0);
        assert!((d.thd - want).abs() / want < 0.01, "thd {} vs {}", d.thd, want);
        assert_eq!(d.harmonics.len(), 2);
        assert!((d.rms - 1.0 / 2f64.sqrt()).abs() < 1e-3);
        assert!(d.sinad > 39.0 && d.sfdr > 38.0 && d.sfdr < 42.0, "sfdr {}", d.sfdr);
    }

    /// A fundamental in FFT bin 2 (two periods in the record), odd harmonics like a symmetric clipper. The peak search used to
    /// start at bin 1 + lobe and picked a harmonic. Closed form: THD = sqrt(sum a_h^2) / a_1. On two periods neighbouring
    /// harmonics (every 2 bins) share bins in a Hann window and the DC lobe hides the fundamental's lower skirt (read from its
    /// mirror image), so the figure is held to 3 % of itself, not the 0.1 % of a long record.
    #[test]
    fn a_fundamental_in_bin_two_is_found_and_its_thd_is_close_to_the_closed_form() {
        let (n, dt) = (4096usize, 1e-6f64);
        let f = 2.0 / (n as f64 * dt);
        let a = [1.0, 0.0, 0.2, 0.0, 0.12, 0.0, 0.07, 0.0, 0.04];
        let u: Vec<f64> = (0..n)
            .map(|k| a.iter().enumerate().map(|(i, &x)| x * (2.0 * PI * (i + 1) as f64 * f * k as f64 * dt + 0.4 * i as f64).sin()).sum())
            .collect();
        let want = a[1..].iter().map(|x| x * x).sum::<f64>().sqrt() / a[0];
        for w in ["hann", "hamming"] {
            let sp = spectrum_of(&u, dt, w);
            let d = distortion(&sp.amp, sp.df, sp.enbw, lobe_of(w), 9).expect(w);
            assert!((d.f0 - f).abs() < sp.df * 0.2, "{w} f0 {}", d.f0);
            assert!((d.thd - want).abs() < want * 0.03, "{w} thd {} vs {}", d.thd, want);
            assert_eq!(d.harmonics.len(), 4, "{w} harmonics");
        }
    }

    /// DC plus a tone in bin 2: the tone is the fundamental and DC does not inflate its level. Pure DC: no peak in the DC lobe (rounding noise further out may show as a peak, as it always did).
    #[test]
    fn dc_is_never_taken_for_a_fundamental_near_bin_two() {
        let (n, dt) = (4096usize, 1e-6f64);
        let f = 2.0 / (n as f64 * dt);
        let u: Vec<f64> = (0..n).map(|k| 0.3 + (2.0 * PI * f * k as f64 * dt).sin()).collect();
        let sp = spectrum_of(&u, dt, "hann");
        let d = distortion(&sp.amp, sp.df, sp.enbw, lobe_of("hann"), 9).expect("tone found");
        assert!((d.f0 - f).abs() < sp.df * 0.05 && (d.rms - 1.0 / 2f64.sqrt()).abs() < 0.01 && d.thd < 1e-6, "{} {} {}", d.f0, d.rms, d.thd);
        let dc = vec![0.7; n];
        for w in ["hann", "blackmanharris", "flattop", "rect"] {
            let sp = spectrum_of(&dc, dt, w);
            let near0: Vec<usize> = find_peaks(&sp.amp, sp.df, sp.enbw, lobe_of(w), 20, 4.0).iter().map(|p| p.k).filter(|&k| k <= lobe_of(w) + 1).collect();
            assert!(near0.is_empty(), "{w}: {near0:?}");
        }
    }

    /// A pure tone at 1.994 and 2.3 periods: its own skirt must not be read as harmonics, and its frequency is within 0.05 bin.
    #[test]
    fn a_pure_tone_near_bin_two_has_no_harmonics() {
        let n = 4096usize;
        for per in [1.994f64, 2.3] {
            let u: Vec<f64> = (0..n).map(|k| 0.3 * (2.0 * PI * per * k as f64 / n as f64).sin()).collect();
            let sp = spectrum_of(&u, 1.0 / n as f64, "hann");
            let d = distortion(&sp.amp, sp.df, sp.enbw, 2, 9).expect("tone found");
            assert!((d.f0 / sp.df - per).abs() < 0.05 && d.thd < 0.005, "{per}: f0 {} bins, thd {}", d.f0 / sp.df, d.thd);
        }
    }

    #[test]
    fn window_names_fall_back_to_hann() {
        assert_eq!(window_id("Rectangular"), "rect");
        assert_eq!(window_id("blackman-harris"), "blackmanharris");
        assert_eq!(window_id("nonsense"), "hann");
        let (cg, enbw, _) = window_figures(&window_coeffs("hann", 1024));
        assert!((cg - 0.5).abs() < 1e-12 && (enbw - 1.5).abs() < 1e-9);
    }

    #[test]
    fn uneven_samples_are_put_on_a_power_of_two_grid() {
        let t: Vec<f64> = (0..1000).map(|k| (k as f64 / 999.0).powf(1.2)).collect();
        let v: Vec<f64> = t.iter().map(|x| x * 2.0).collect();
        let (u, dt) = uniform_grid(&t, &v, 512, FFT_CAP);
        assert_eq!(u.len(), 1024);
        assert!((u[1023] - 2.0).abs() < 1e-9 && (dt * 1023.0 - 1.0).abs() < 1e-9);
    }

    /// The numbers the app's TypeScript (`ui/src/panels/scope/spectrum.ts`) gives for the same samples: a 1234.5 Hz tone
    /// with two harmonics and a little noise, unevenly spaced in time. The figures were printed by node from that file.
    #[test]
    fn the_port_gives_the_numbers_of_the_app() {
        let (n, dt) = (20000usize, 1e-5f64);
        let t: Vec<f64> = (0..n).map(|k| k as f64 * dt + 2e-7 * (k as f64 * 0.37).sin()).collect();
        let tau = 2.0 * PI;
        let v: Vec<f64> = (0..n)
            .map(|k| {
                let x = t[k];
                0.5 + (tau * 1234.5 * x).sin() + 0.02 * (tau * 2469.0 * x + 0.3).sin() + 0.005 * (tau * 3703.5 * x).sin() + 1e-4 * ((k * k) as f64 * 0.001).sin()
            })
            .collect();
        // window, f0, rms, thd, thdn, snr, sinad, sfdr, noise rms
        let want: [(&str, f64, f64, f64, f64, f64, f64, f64, f64); 3] = [
            ("hann", 1234.5000844021404, 0.7067411730087917, 0.02058082134812402, 0.021322965360729904, 45.07258541437491, 33.42304797203831, 33.99280885754735, 0.003941224031875371),
            ("blackmanharris", 1234.4999975563476, 0.7067516707298637, 0.020581886963421215, 0.020583291127797214, 72.38052050699464, 33.72970366594564, 33.992344251482436, 0.0001699185598208157),
            ("rect", 1234.9971064534857, 0.7038695723895353, 0.02082269062176318, 0.09452922075248828, 20.704692383732453, 20.48867844358434, 33.889835283114856, 0.06490192411242396),
        ];
        let (u, d) = uniform_grid(&t, &v, 16384, FFT_CAP);
        for (w, f0, rms, thd, thdn, snr, sinad, sfdr, noise) in want {
            let sp = spectrum_of(&u, d, w);
            let x = distortion(&sp.amp, sp.df, sp.enbw, lobe_of(w), 9).expect(w);
            let near = |a: f64, b: f64, what: &str| assert!((a - b).abs() <= 1e-6 * b.abs().max(1e-9), "{w} {what}: {a} against the app's {b}");
            near(sp.df, 5.000102039002854, "bin spacing");
            near(x.f0, f0, "f0");
            near(x.rms, rms, "rms");
            near(x.thd, thd, "thd");
            near(x.thdn, thdn, "thd+n");
            near(x.snr, snr, "snr");
            near(x.sinad, sinad, "sinad");
            near(x.sfdr, sfdr, "sfdr");
            near(x.noise_rms, noise, "noise");
            assert_eq!(x.harmonics.len(), 2, "{w}");
        }
    }
}
