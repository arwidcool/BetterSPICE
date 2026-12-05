//! Named measurements with pass/fail limits (rise time, overshoot, settling, ripple, delay, efficiency, gain at a
//! frequency, phase margin ...) evaluated on a finished run. The UI has a twin in `ui/src/panels/measure/measure.ts`:
//! both follow `docs/USER_GUIDE.md` ("Measurements") and are tested on the same synthetic waveforms.
//!
//! A measurement is a `MeasureDef` (saved in the `.bsc` as `measurements: [...]`). `eval` turns it and a run into a
//! `MeasureResult`: the value, its unit and, when the definition has a `min` or `max` limit, PASS or FAIL. A limit
//! that cannot be checked (the value does not exist: the output never settles) counts as FAIL.

use crate::math::CrMath as _;
use serde::{Deserialize, Serialize};

use crate::types::{AcResult, OpResult, Waves};

/// One measurement as saved in the circuit.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeasureDef {
    pub name: String,
    /// `min` `max` `mean` `rms` `pp` `final` `value` `at` `freq` `duty` `rise` `fall` `overshoot` `settling` `ripple`
    /// `delay` `efficiency` and for an AC result `gain` `phase` `bw3db` `ugf` `phase_margin` `gain_margin`.
    pub kind: String,
    /// The signal: a series name ("V(OUT)", a probe label) or, for `efficiency`, the output power expression.
    #[serde(default)]
    pub signal: String,
    /// Second signal: `delay` target, or the input power expression of `efficiency`.
    #[serde(default)]
    pub signal2: String,
    /// Window start and end on the x axis (s, Hz or swept value). Empty: the whole run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to: Option<f64>,
    /// `at`: the x position (time) and `gain` / `phase`: the frequency.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<f64>,
    /// `settling`: the band as a fraction of the step (default 0.02).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub band: Option<f64>,
    /// `rise` / `fall`: the lower and upper thresholds as fractions of the step (default 0.1 and 0.9).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub low: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub high: Option<f64>,
    /// `delay`: the level as a fraction of each signal's swing (default 0.5). `bw3db`: the reference gain in dB
    /// (default the gain of the first frequency).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub level: Option<f64>,
    /// `delay`: which edge, `rise` (default), `fall`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edge: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max: Option<f64>,
}

/// The value of one measurement and its verdict.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct MeasureResult {
    pub name: String,
    pub kind: String,
    /// `None` when it cannot be measured on this run (see `note`).
    pub value: Option<f64>,
    pub unit: String,
    /// `Some(true)` PASS, `Some(false)` FAIL, `None` no limits set.
    pub pass: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// Every kind with the data it reads: ("time" = transient, DC sweep or op; "ac" = AC result).
pub const KINDS: &[(&str, &str)] = &[
    ("min", "time"), ("max", "time"), ("mean", "time"), ("rms", "time"), ("pp", "time"), ("final", "time"), ("value", "time"), ("at", "time"),
    ("freq", "time"), ("duty", "time"), ("rise", "time"), ("fall", "time"), ("overshoot", "time"), ("settling", "time"), ("ripple", "time"),
    ("delay", "time"), ("efficiency", "time"),
    ("gain", "ac"), ("phase", "ac"), ("bw3db", "ac"), ("ugf", "ac"), ("phase_margin", "ac"), ("gain_margin", "ac"),
];

/// The data a measurement reads.
pub enum Data<'a> {
    /// Transient or DC sweep (x = time or the swept value).
    Waves(&'a Waves),
    /// AC sweep (x = frequency).
    Ac(&'a AcResult),
    /// Operating point: every net voltage (`V(NET)`), part current (`I(ID)`) and readout (`@M1[rpm]`).
    Op(&'a OpResult),
}

/// One signal of a run; `y` borrows the run's column (a transient of gigabytes used to be copied whole for every
/// measurement).
struct Sig<'a> {
    name: String,
    unit: String,
    y: std::borrow::Cow<'a, [f64]>,
}

/// Evaluate every definition on one run.
pub fn eval_all(defs: &[MeasureDef], d: &Data) -> Vec<MeasureResult> {
    defs.iter().map(|m| eval(m, d)).collect()
}

/// Case-insensitive series lookup. A bare net name ("OUT") also finds "V(OUT)".
fn find<'a, 'b>(sigs: &'a [Sig<'b>], name: &str) -> Option<&'a Sig<'b>> {
    let n = name.trim();
    if n.is_empty() {
        return None;
    }
    sigs.iter().find(|s| s.name.eq_ignore_ascii_case(n)).or_else(|| {
        let v = format!("V({n})");
        sigs.iter().find(|s| s.name.eq_ignore_ascii_case(&v))
    })
}

fn unit_of(kind: &str, sig_unit: &str) -> String {
    match kind {
        "freq" | "bw3db" | "ugf" => "Hz".into(),
        "duty" | "overshoot" | "efficiency" => "%".into(),
        "rise" | "fall" | "settling" | "delay" => "s".into(),
        "gain" | "gain_margin" => "dB".into(),
        "phase" | "phase_margin" => "deg".into(),
        _ => sig_unit.into(),
    }
}

/// Evaluate one definition. Never panics: a missing signal or an unmeasurable shape gives `value: None` and a note.
pub fn eval(m: &MeasureDef, d: &Data) -> MeasureResult {
    let kind = m.kind.as_str();
    let is_ac_kind = KINDS.iter().any(|(k, w)| *k == kind && *w == "ac");
    let mut unit = unit_of(kind, "");
    let r: Result<f64, String> = match (d, is_ac_kind) {
        (Data::Ac(a), true) => ac_value(m, a),
        (Data::Ac(_), false) => Err(format!("{} needs a transient, DC or operating-point result, not an AC sweep.", m.kind)),
        (_, true) => Err(format!("{} needs an AC sweep result.", m.kind)),
        (Data::Waves(w), false) => {
            let sigs: Vec<Sig> = w.series.iter().map(|s| Sig { name: s.name.clone(), unit: s.unit.clone(), y: std::borrow::Cow::Borrowed(&s.values) }).collect();
            if unit.is_empty() {
                unit = find(&sigs, &m.signal).map(|s| s.unit.clone()).unwrap_or_default();
            }
            if kind == "efficiency" {
                unit = "%".into();
            }
            time_value(m, &w.t, &sigs)
        }
        (Data::Op(o), false) => {
            let mut sigs = Vec::new();
            for (k, n) in o.net_names.iter().enumerate() {
                if k > 0 && k < o.node_v.len() {
                    sigs.push(Sig { name: format!("V({n})"), unit: "V".into(), y: vec![o.node_v[k]].into() });
                }
            }
            for (i, id) in o.part_ids.iter().enumerate() {
                if let Some(c) = o.pin_i.get(i).and_then(|p| p.first()) {
                    sigs.push(Sig { name: format!("I({id})"), unit: "A".into(), y: vec![*c].into() });
                }
            }
            for r in &o.readouts {
                sigs.push(Sig { name: r.name.clone(), unit: r.unit.clone(), y: vec![r.value].into() });
            }
            if unit.is_empty() {
                unit = find(&sigs, &m.signal).map(|s| s.unit.clone()).unwrap_or_default();
            }
            op_value(m, &sigs)
        }
    };
    let (value, note) = match r {
        Ok(v) if v.is_finite() => (Some(v), None),
        Ok(_) => (None, Some("The value is not a finite number.".to_string())),
        Err(e) => (None, Some(e)),
    };
    let pass = verdict(value, m.min, m.max);
    MeasureResult { name: m.name.clone(), kind: m.kind.clone(), value, unit, pass, min: m.min, max: m.max, note }
}

/// PASS / FAIL against the limits; `None` when there are none. A limit on a value that does not exist fails.
pub fn verdict(value: Option<f64>, min: Option<f64>, max: Option<f64>) -> Option<bool> {
    if min.is_none() && max.is_none() {
        return None;
    }
    let Some(v) = value else { return Some(false) };
    Some(min.is_none_or(|lo| v >= lo) && max.is_none_or(|hi| v <= hi))
}

fn op_value(m: &MeasureDef, sigs: &[Sig]) -> Result<f64, String> {
    match m.kind.as_str() {
        "value" | "final" | "min" | "max" | "mean" | "rms" | "at" => {
            let s = find(sigs, &m.signal).ok_or_else(|| no_signal(&m.signal, sigs))?;
            let v = s.y[0];
            Ok(if m.kind == "rms" { v.abs() } else { v })
        }
        "pp" => Ok(0.0),
        "efficiency" => {
            let x = [0.0, 1.0];
            let p = expr_series(&m.signal, &x, sigs, 2, true)?;
            let q = expr_series(&m.signal2, &x, sigs, 2, true)?;
            ratio_pct(p[0], q[0])
        }
        k => Err(format!("{k} needs a transient result. An operating point has no waveform.")),
    }
}

fn no_signal(name: &str, sigs: &[Sig]) -> String {
    if name.trim().is_empty() {
        return "Pick a signal.".into();
    }
    let have: Vec<&str> = sigs.iter().take(6).map(|s| s.name.as_str()).collect();
    format!("There is no signal \"{}\" in this result{}.", name.trim(), if have.is_empty() { String::new() } else { format!(" (it has {})", have.join(", ")) })
}

fn ratio_pct(out: f64, inp: f64) -> Result<f64, String> {
    if inp.abs() < 1e-30 {
        return Err("The input power is zero.".into());
    }
    Ok(100.0 * out / inp)
}

/// The samples of `[from, to]`.
fn window(x: &[f64], y: &[f64], from: Option<f64>, to: Option<f64>) -> (Vec<f64>, Vec<f64>) {
    let n = x.len().min(y.len());
    let (lo, hi) = (from.unwrap_or(f64::NEG_INFINITY), to.unwrap_or(f64::INFINITY));
    let eps = |v: f64| 1e-12 * v.abs().max(1e-30);
    let mut ox = Vec::new();
    let mut oy = Vec::new();
    for i in 0..n {
        if x[i] >= lo - eps(lo) && x[i] <= hi + eps(hi) && y[i].is_finite() {
            ox.push(x[i]);
            oy.push(y[i]);
        }
    }
    (ox, oy)
}

/// The samples of `[from, to]` plus the two window ends themselves, linearly interpolated, when `from` or `to` falls between
/// two samples: the time-weighted kinds (mean, rms, efficiency) integrate over the whole window, not only between the first
/// and last sample inside it (a window ending up to one step after the last sample lost that step). An end that lies on a
/// sample, or outside the data, adds nothing, so a whole-run measurement is unchanged.
fn window_ends(x: &[f64], y: &[f64], from: Option<f64>, to: Option<f64>) -> (Vec<f64>, Vec<f64>) {
    let (mut ox, mut oy) = window(x, y, from, to);
    let n = x.len().min(y.len());
    if n < 2 {
        return (ox, oy);
    }
    let eps = |v: f64| 1e-12 * v.abs().max(1e-30);
    // the interpolated value at `at` when it lies strictly between two finite samples
    let inner = |at: f64| -> Option<f64> {
        if !at.is_finite() || at <= x[0] || at >= x[n - 1] {
            return None;
        }
        let k = x[..n].partition_point(|v| *v <= at);
        let (x0, x1) = (x[k - 1], x[k]);
        if at - x0 <= eps(at) || x1 - at <= eps(at) || !(x1 > x0) || !y[k - 1].is_finite() || !y[k].is_finite() {
            return None;
        }
        Some(y[k - 1] + (y[k] - y[k - 1]) * (at - x0) / (x1 - x0))
    };
    if let (Some(a), Some(b)) = (from, to) {
        if !(a < b) {
            return (ox, oy);
        }
    }
    if let Some(a) = from {
        if let Some(v) = inner(a) {
            ox.insert(0, a);
            oy.insert(0, v);
        }
    }
    if let Some(b) = to {
        if let Some(v) = inner(b) {
            ox.push(b);
            oy.push(v);
        }
    }
    (ox, oy)
}

/// Value at `at` by linear interpolation (the ends hold).
pub fn interp(x: &[f64], y: &[f64], at: f64) -> Option<f64> {
    let n = x.len().min(y.len());
    if n == 0 || !at.is_finite() {
        return None;
    }
    if at <= x[0] {
        return Some(y[0]);
    }
    if at >= x[n - 1] {
        return Some(y[n - 1]);
    }
    let k = x[..n].partition_point(|v| *v <= at).max(1);
    let (x0, x1) = (x[k - 1], x[k]);
    Some(if x1 > x0 { y[k - 1] + (y[k] - y[k - 1]) * (at - x0) / (x1 - x0) } else { y[k] })
}

/// `Err` when `at` lies outside the data `x` (ascending): `interp` holds the ends, which is right for drawing but wrong for a
/// measurement (a gain "at 1 MHz" read from a sweep that stops at 10 kHz would be the gain at 10 kHz).
fn within(x: &[f64], at: f64, what: &str, unit: &str) -> Result<(), String> {
    let e = |v: f64| crate::diag::eng(v, unit).trim_end().to_string();
    let (Some(&a), Some(&b)) = (x.first(), x.last()) else { return Ok(()) };
    let eps = 1e-9 * (b - a).abs().max(a.abs()).max(b.abs());
    if at < a - eps || at > b + eps {
        return Err(format!("The {what} {} is outside the result, which covers {} to {}.", e(at), e(a), e(b)));
    }
    Ok(())
}

/// Time-weighted mean and rms (trapezoids): the engine's steps are uneven, a plain mean of the samples is wrong.
fn mean_rms(x: &[f64], y: &[f64]) -> (f64, f64) {
    let n = y.len();
    if n == 0 {
        return (f64::NAN, f64::NAN);
    }
    let (mut span, mut ws, mut wq) = (0.0, 0.0, 0.0);
    for k in 1..n {
        let dt = x[k] - x[k - 1];
        if dt > 0.0 {
            span += dt;
            ws += dt * (y[k] + y[k - 1]) / 2.0;
            wq += dt * (y[k] * y[k] + y[k - 1] * y[k - 1]) / 2.0;
        }
    }
    if span > 0.0 {
        (ws / span, (wq / span).sqrt())
    } else {
        (y.iter().sum::<f64>() / n as f64, (y.iter().map(|v| v * v).sum::<f64>() / n as f64).sqrt())
    }
}

fn min_max(y: &[f64]) -> (f64, f64) {
    y.iter().fold((f64::INFINITY, f64::NEG_INFINITY), |(a, b), v| (a.min(*v), b.max(*v)))
}

/// Time of the first crossing of `level` in direction `rising` at or after index `from`, interpolated.
fn cross(x: &[f64], y: &[f64], level: f64, rising: bool, from: usize) -> Option<(f64, usize)> {
    for k in from.max(1)..y.len() {
        let (a, b) = (y[k - 1], y[k]);
        let hit = if rising { a < level && b >= level } else { a > level && b <= level };
        if hit {
            let f = if b != a { (level - a) / (b - a) } else { 0.0 };
            return Some((x[k - 1] + f * (x[k] - x[k - 1]), k));
        }
    }
    None
}

/// The two levels a step is measured between. A window that holds one clean transition (its first and last value
/// differ by at least half the swing) uses those values, so overshoot and ringing do not move the 10 % and 90 % points.
/// Otherwise (a pulse train) the minimum and maximum.
fn step_levels(y: &[f64]) -> (f64, f64, bool) {
    let (mn, mx) = min_max(y);
    let (ini, fin) = (y[0], y[y.len() - 1]);
    if (fin - ini).abs() >= 0.5 * (mx - mn) && (mx - mn) > 0.0 {
        (ini, fin, true)
    } else {
        (mn, mx, false)
    }
}

fn time_value(m: &MeasureDef, t: &[f64], sigs: &[Sig]) -> Result<f64, String> {
    let kind = m.kind.as_str();
    if kind == "efficiency" {
        let (lo, hi) = (m.from, m.to);
        let p = expr_series(&m.signal, t, sigs, t.len(), false)?;
        let q = expr_series(&m.signal2, t, sigs, t.len(), false)?;
        let (tx, py) = window_ends(t, &p, lo, hi);
        let (_, qy) = window_ends(t, &q, lo, hi);
        if py.len() < 2 || py.len() != qy.len() {
            return Err("The window holds fewer than two points.".into());
        }
        return ratio_pct(mean_rms(&tx, &py).0, mean_rms(&tx, &qy).0);
    }
    let s = find(sigs, &m.signal).ok_or_else(|| no_signal(&m.signal, sigs))?;
    if kind == "at" || kind == "value" {
        let at = m.at.ok_or("Give the time.")?;
        within(t, at, "position", "")?;
        return interp(t, &s.y, at).ok_or_else(|| "The result is empty.".into());
    }
    let (x, y) = window(t, &s.y, m.from, m.to);
    if y.is_empty() {
        return Err("The window holds no points.".into());
    }
    let (mn, mx) = min_max(&y);
    match kind {
        "min" => Ok(mn),
        "max" => Ok(mx),
        "pp" | "ripple" => Ok(mx - mn),
        "final" => Ok(y[y.len() - 1]),
        "mean" | "rms" => {
            let (xe, ye) = window_ends(t, &s.y, m.from, m.to);
            let (mean, rms) = mean_rms(&xe, &ye);
            Ok(if kind == "mean" { mean } else { rms })
        }
        "freq" | "duty" => {
            let (f, dty) = freq_duty(&x, &y);
            let v = if kind == "freq" { f } else { dty * 100.0 };
            if v.is_finite() { Ok(v) } else { Err("No repeating edges in the window.".into()) }
        }
        "rise" | "fall" => {
            if y.len() < 2 {
                return Err("The window holds fewer than two points.".into());
            }
            let (a, b, _) = step_levels(&y);
            let rising = kind == "rise";
            // the lower level is where the edge starts: for a rise the smaller level, for a fall the larger
            let (start, end) = if rising { (a.min(b), a.max(b)) } else { (a.max(b), a.min(b)) };
            if (end - start).abs() < 1e-30 {
                return Err("The signal does not move.".into());
            }
            let (lf, hf) = (m.low.unwrap_or(0.1), m.high.unwrap_or(0.9));
            if !(0.0 <= lf && lf < hf && hf <= 1.0) {
                return Err("Thresholds must satisfy 0 <= low < high <= 1.".into());
            }
            let (l1, l2) = (start + lf * (end - start), start + hf * (end - start));
            let (t1, k) = cross(&x, &y, l1, rising, 1).ok_or("The signal never crosses the lower threshold.")?;
            let (t2, _) = cross(&x, &y, l2, rising, k).ok_or("The signal never reaches the upper threshold.")?;
            Ok(t2 - t1)
        }
        "overshoot" => {
            if y.len() < 2 {
                return Err("The window holds fewer than two points.".into());
            }
            let (ini, fin, clean) = step_levels(&y);
            if !clean {
                return Err("The window holds no single step: start it before the edge and end it after the output has settled.".into());
            }
            let step = fin - ini;
            let peak = if step > 0.0 { mx - fin } else { fin - mn };
            Ok(100.0 * peak.max(0.0) / step.abs())
        }
        "settling" => {
            if y.len() < 2 {
                return Err("The window holds fewer than two points.".into());
            }
            let (ini, fin, clean) = step_levels(&y);
            if !clean {
                return Err("The window holds no single step: start it before the edge and end it after the output has settled.".into());
            }
            let band = m.band.unwrap_or(0.02).abs() * (fin - ini).abs();
            let t0 = x[0];
            // the last interval that leaves the band; the crossing back in is interpolated
            let mut last_out: Option<usize> = None;
            for k in 0..y.len() {
                if (y[k] - fin).abs() > band {
                    last_out = Some(k);
                }
            }
            match last_out {
                None => Ok(0.0),
                Some(k) if k + 1 >= y.len() => Err("The signal is still outside the band at the end of the window.".into()),
                Some(k) => {
                    let (a, b) = ((y[k] - fin).abs(), (y[k + 1] - fin).abs());
                    let f = if (a - b).abs() > 0.0 { (a - band) / (a - b) } else { 1.0 };
                    Ok(x[k] + f.clamp(0.0, 1.0) * (x[k + 1] - x[k]) - t0)
                }
            }
        }
        "delay" => {
            let s2 = find(sigs, &m.signal2).ok_or_else(|| no_signal(&m.signal2, sigs))?;
            let (xa, ya) = window(t, &s.y, m.from, m.to);
            let (xb, yb) = window(t, &s2.y, m.from, m.to);
            if ya.len() < 2 || yb.len() < 2 {
                return Err("The window holds fewer than two points.".into());
            }
            let rising = !m.edge.as_deref().is_some_and(|e| e.eq_ignore_ascii_case("fall"));
            let f = m.level.unwrap_or(0.5);
            let at = |x: &[f64], y: &[f64]| {
                let (a, b) = min_max(y);
                cross(x, y, a + f * (b - a), rising, 1).map(|c| c.0)
            };
            let ta = at(&xa, &ya).ok_or("The first signal has no such edge in the window.")?;
            let tb = at(&xb, &yb).ok_or("The second signal has no such edge in the window.")?;
            Ok(tb - ta)
        }
        k => Err(format!("Unknown measurement kind \"{k}\".")),
    }
}

/// Frequency and duty (0..1) of a repeating signal: rising crossings of the middle level with a hysteresis of 10 % of the
/// swing (ringing around the middle is not an edge). NaN when there are fewer than two edges. Mirrors `traceStats`.
pub fn freq_duty(x: &[f64], y: &[f64]) -> (f64, f64) {
    let (mn, mx) = min_max(y);
    let (mid, pp) = ((mn + mx) / 2.0, mx - mn);
    if !(pp > 1e-12 && pp > 1e-3 * mn.abs().max(mx.abs())) {
        return (f64::NAN, f64::NAN);
    }
    let lo = mid - 0.1 * pp;
    let mut rises = Vec::new();
    let mut armed = false;
    for k in 1..y.len() {
        if y[k - 1] < lo {
            armed = true;
        }
        if armed && y[k - 1] < mid && y[k] >= mid {
            rises.push(x[k - 1] + (x[k] - x[k - 1]) * (mid - y[k - 1]) / (y[k] - y[k - 1]));
            armed = false;
        }
        if y[k] < lo {
            armed = true;
        }
    }
    if rises.len() < 2 {
        return (f64::NAN, f64::NAN);
    }
    let span = rises[rises.len() - 1] - rises[0];
    let (r0, r1) = (rises[0], rises[rises.len() - 1]);
    let hi: f64 = (1..y.len()).map(|k| high_time(x[k - 1], x[k], y[k - 1], y[k], mid, r0, r1)).sum();
    ((rises.len() - 1) as f64 / span, if span > 0.0 { hi / span } else { f64::NAN })
}

/// The time of `[x0, x1]` inside `[a, b]` where the straight line from `y0` to `y1` is at or above `mid`. A step that
/// crosses the middle counts from the crossing (counting the whole step by its first sample read a sampled sine's duty
/// one sample per period high). Twin of `highTime` in ui/src/panels/scope/trace-stats.ts (the measurements and the scope).
pub fn high_time(x0: f64, x1: f64, y0: f64, y1: f64, mid: f64, a: f64, b: f64) -> f64 {
    let (lo, hi) = (x0.max(a), x1.min(b));
    if !(hi > lo) {
        return 0.0;
    }
    match (y0 >= mid, y1 >= mid) {
        (true, true) => hi - lo,
        (false, false) => 0.0,
        (up0, _) => {
            let tc = x0 + (x1 - x0) * (mid - y0) / (y1 - y0);
            if up0 { (hi.min(tc) - lo).max(0.0) } else { (hi - lo.max(tc)).max(0.0) }
        }
    }
}

// ------------------------------------------------------------------------------------------------ AC

fn ac_value(m: &MeasureDef, a: &AcResult) -> Result<f64, String> {
    let s = {
        let n = m.signal.trim();
        a.series.iter().find(|s| s.name.eq_ignore_ascii_case(n)).or_else(|| a.series.iter().find(|s| s.name.eq_ignore_ascii_case(&format!("V({n})"))))
    }
    .ok_or_else(|| if m.signal.trim().is_empty() { "Pick a signal.".to_string() } else { format!("There is no signal \"{}\" in this AC result.", m.signal.trim()) })?;
    let f = &a.f;
    if f.len() < 2 || s.mag_db.len() != f.len() {
        return Err("The AC result is empty.".into());
    }
    let lf: Vec<f64> = f.iter().map(|v| v.max(1e-30).cr_log10()).collect();
    let at_f = |ys: &[f64], hz: f64| interp(&lf, ys, hz.max(1e-30).cr_log10());
    let phase = unwrap_phase(&s.phase_deg);
    match m.kind.as_str() {
        "gain" | "phase" => {
            let hz = m.at.ok_or("Give the frequency.")?;
            within(f, hz, "frequency", "Hz")?;
            at_f(if m.kind == "gain" { &s.mag_db } else { &phase }, hz).ok_or_else(|| "Empty result.".into())
        }
        "bw3db" => {
            let r = m.level.unwrap_or(s.mag_db[0]);
            let c = cross_db(&lf, &s.mag_db, r - 3.0103, false).ok_or("The gain never falls 3 dB below its reference in the sweep.")?;
            Ok(10f64.cr_powf(c))
        }
        "ugf" => Ok(10f64.cr_powf(cross_db(&lf, &s.mag_db, 0.0, false).ok_or("The gain never crosses 0 dB downward in the sweep.")?)),
        "phase_margin" | "gain_margin" => {
            // A loop gain measured as an inverting transfer starts 180 degrees away from the loop's own phase (0, -90 or -180 at
            // low frequency): +-180 is an inverting loop of type 0 and +90 an inverting integrator, while -90 is an
            // integrator that is not inverted. Turn the first kind to start in (-135, 45].
            let q = phase[0] - 360.0 * (phase[0] / 360.0).round();
            let off = 360.0 * (phase[0] / 360.0).round() + if q > 45.0 { 180.0 } else if q < -135.0 { -180.0 } else { 0.0 };
            let adj: Vec<f64> = phase.iter().map(|p| p - off).collect();
            if m.kind == "phase_margin" {
                let u = cross_db(&lf, &s.mag_db, 0.0, false).ok_or("The loop gain never crosses 0 dB downward in the sweep.")?;
                Ok(180.0 + interp(&lf, &adj, u).unwrap_or(f64::NAN))
            } else {
                gain_margin_of(&lf, &s.mag_db, &adj).ok_or_else(|| "The loop phase never reaches -180 degrees in the sweep.".into())
            }
        }
        k => Err(format!("Unknown measurement kind \"{k}\".")),
    }
}

/// The gain margin as MATLAB and python-control margin() give it (one rule with the loop-gain view, bs-engine loopgain.rs, and
/// the report, HX2-11): of every point where the loop phase `adj` (degrees, unwrapped) passes -180 + 360 k in either direction,
/// minus the gain there, the one nearest 0 dB (the smallest |log gm|; on a tie the lowest frequency). It was the first
/// downward crossing of -180 only, so a conditionally stable loop read the deep margin far below the crossover. `lf` is
/// log10 f; `mag` in dB. Points where |T| is below -250 dB carry no phase that means anything and are left out.
pub fn gain_margin_of(lf: &[f64], mag: &[f64], adj: &[f64]) -> Option<f64> {
    let n = lf.len().min(mag.len()).min(adj.len());
    let mut best: Option<f64> = None;
    for k in 1..n {
        let (a, b) = (adj[k - 1], adj[k]);
        if !(a.is_finite() && b.is_finite() && mag[k - 1].is_finite() && mag[k].is_finite()) || mag[k - 1] < -250.0 || mag[k] < -250.0 {
            continue;
        }
        let (k0, k1) = (((a + 180.0) / 360.0).floor(), ((b + 180.0) / 360.0).floor());
        if k0 == k1 {
            continue;
        }
        let target = 360.0 * k0.max(k1) - 180.0;
        let t = if b != a { (target - a) / (b - a) } else { 0.0 };
        let gm = -(mag[k - 1] + t * (mag[k] - mag[k - 1]));
        if best.is_none_or(|g| gm.abs() < g.abs()) {
            best = Some(gm);
        }
    }
    best
}

/// x (here log10 f) where y first crosses `level` in the given direction, interpolated.
fn cross_db(x: &[f64], y: &[f64], level: f64, rising: bool) -> Option<f64> {
    cross(x, y, level, rising, 1).map(|c| c.0)
}

/// Phase with the +-180 wraps removed, so a loop's phase keeps falling past -180.
pub fn unwrap_phase(p: &[f64]) -> Vec<f64> {
    let mut out = Vec::with_capacity(p.len());
    let mut off = 0.0;
    for (k, v) in p.iter().enumerate() {
        if k > 0 {
            let d = v - p[k - 1];
            if d > 180.0 {
                off -= 360.0 * ((d + 180.0) / 360.0).floor();
            } else if d < -180.0 {
                off += 360.0 * ((-d + 180.0) / 360.0).floor();
            }
        }
        out.push(v + off);
    }
    out
}

// ------------------------------------------------------------------------------------------------ expressions

/// Evaluate a signal expression ("V(OUT)*I(RL)", "-V(IN)*I(V1)") sample by sample. Operators + - * / and brackets, numbers,
/// `V(name)` / `I(name)` and "quoted series names". `n` samples; with `scalar` signals are single values.
fn expr_series(src: &str, _x: &[f64], sigs: &[Sig], n: usize, scalar: bool) -> Result<Vec<f64>, String> {
    if src.trim().is_empty() {
        return Err("Give the power expression, for example V(OUT)*I(RL).".into());
    }
    let b: Vec<char> = src.chars().collect();
    let mut p = Parser { b: &b, i: 0, sigs, n, scalar };
    let v = p.expr()?;
    p.ws();
    if p.i < b.len() {
        return Err(format!("Unexpected \"{}\" in the expression.", b[p.i..].iter().collect::<String>()));
    }
    Ok(match v {
        V::S(s) => vec![s; n],
        V::A(a) => a,
    })
}

enum V {
    S(f64),
    A(Vec<f64>),
}

fn zip(a: V, b: V, f: impl Fn(f64, f64) -> f64) -> V {
    match (a, b) {
        (V::S(x), V::S(y)) => V::S(f(x, y)),
        (V::S(x), V::A(y)) => V::A(y.iter().map(|v| f(x, *v)).collect()),
        (V::A(x), V::S(y)) => V::A(x.iter().map(|v| f(*v, y)).collect()),
        (V::A(x), V::A(y)) => V::A(x.iter().zip(&y).map(|(a, b)| f(*a, *b)).collect()),
    }
}

struct Parser<'a> {
    b: &'a [char],
    i: usize,
    sigs: &'a [Sig<'a>],
    n: usize,
    scalar: bool,
}

impl Parser<'_> {
    fn ws(&mut self) {
        while self.i < self.b.len() && self.b[self.i].is_whitespace() {
            self.i += 1;
        }
    }
    fn expr(&mut self) -> Result<V, String> {
        let mut v = self.term()?;
        loop {
            self.ws();
            match self.b.get(self.i) {
                Some('+') => {
                    self.i += 1;
                    v = zip(v, self.term()?, |a, b| a + b);
                }
                Some('-') => {
                    self.i += 1;
                    v = zip(v, self.term()?, |a, b| a - b);
                }
                _ => return Ok(v),
            }
        }
    }
    fn term(&mut self) -> Result<V, String> {
        let mut v = self.unary()?;
        loop {
            self.ws();
            match self.b.get(self.i) {
                Some('*') => {
                    self.i += 1;
                    v = zip(v, self.unary()?, |a, b| a * b);
                }
                Some('/') => {
                    self.i += 1;
                    v = zip(v, self.unary()?, |a, b| a / b);
                }
                _ => return Ok(v),
            }
        }
    }
    fn unary(&mut self) -> Result<V, String> {
        self.ws();
        if self.b.get(self.i) == Some(&'-') {
            self.i += 1;
            return Ok(zip(V::S(0.0), self.unary()?, |a, b| a - b));
        }
        self.atom()
    }
    fn atom(&mut self) -> Result<V, String> {
        self.ws();
        let Some(&c) = self.b.get(self.i) else { return Err("The expression ends early.".into()) };
        if c == '(' {
            self.i += 1;
            let v = self.expr()?;
            self.ws();
            if self.b.get(self.i) != Some(&')') {
                return Err("Missing a closing bracket.".into());
            }
            self.i += 1;
            return Ok(v);
        }
        if c == '"' {
            let s = self.i + 1;
            let e = self.b[s..].iter().position(|ch| *ch == '"').ok_or("Missing a closing quote.")? + s;
            let name: String = self.b[s..e].iter().collect();
            self.i = e + 1;
            return self.lookup(&name);
        }
        if c.is_ascii_digit() || c == '.' {
            let s = self.i;
            while self.i < self.b.len() && (self.b[self.i].is_ascii_digit() || self.b[self.i] == '.' || ((self.b[self.i] == 'e' || self.b[self.i] == 'E') && self.i + 1 < self.b.len() && (self.b[self.i + 1].is_ascii_digit() || self.b[self.i + 1] == '-' || self.b[self.i + 1] == '+')) || ((self.b[self.i] == '-' || self.b[self.i] == '+') && matches!(self.b[self.i - 1], 'e' | 'E'))) {
                self.i += 1;
            }
            let t: String = self.b[s..self.i].iter().collect();
            return t.parse::<f64>().map(V::S).map_err(|_| format!("\"{t}\" is not a number."));
        }
        if c.is_ascii_alphabetic() {
            let s = self.i;
            while self.i < self.b.len() && (self.b[self.i].is_ascii_alphanumeric() || self.b[self.i] == '_') {
                self.i += 1;
            }
            if self.b.get(self.i) == Some(&'(') {
                let e = self.b[self.i..].iter().position(|ch| *ch == ')').ok_or("Missing a closing bracket.")? + self.i;
                let name: String = self.b[s..=e].iter().collect();
                self.i = e + 1;
                return self.lookup(&name);
            }
            let name: String = self.b[s..self.i].iter().collect();
            return self.lookup(&name);
        }
        Err(format!("Unexpected \"{c}\" in the expression."))
    }
    fn lookup(&self, name: &str) -> Result<V, String> {
        let s = find(self.sigs, name).ok_or_else(|| no_signal(name, self.sigs))?;
        if self.scalar {
            return Ok(V::S(s.y[0]));
        }
        if s.y.len() != self.n {
            return Err(format!("The signal \"{name}\" has a different number of points."));
        }
        Ok(V::A(s.y.to_vec()))
    }
}

// ------------------------------------------------------------------------------------------------ tests

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{AcSeries, Series};

    fn waves(t: Vec<f64>, series: Vec<(&str, Vec<f64>)>) -> Waves {
        Waves { t, series: series.into_iter().map(|(n, v)| Series { name: n.into(), unit: "V".into(), values: v }).collect(), x_name: "time".into(), diags: vec![] }
    }
    fn def(kind: &str, signal: &str) -> MeasureDef {
        MeasureDef { name: kind.into(), kind: kind.into(), signal: signal.into(), ..Default::default() }
    }
    fn val(m: &MeasureDef, w: &Waves) -> f64 {
        let r = eval(m, &Data::Waves(w));
        r.value.unwrap_or_else(|| panic!("{} gave no value: {:?}", m.kind, r.note))
    }

    /// First order step 0 -> 1 with time constant tau, sampled finely over 20 tau: rise 10-90 % is tau*ln 9, settling to 2 % is tau*ln 50.
    fn rc_step(tau: f64) -> Waves {
        let n = 40001;
        let t: Vec<f64> = (0..n).map(|k| k as f64 * 20.0 * tau / (n - 1) as f64).collect();
        let v: Vec<f64> = t.iter().map(|x| 1.0 - (-x / tau).cr_exp()).collect();
        waves(t, vec![("V(OUT)", v)])
    }

    #[test]
    fn rise_time_of_an_rc_step_is_tau_ln9() {
        let w = rc_step(1e-3);
        let got = val(&def("rise", "V(OUT)"), &w);
        assert!((got - 1e-3 * 9f64.cr_ln()).abs() < 1e-6 * 1e-3 * 100.0 + 2e-8, "{got}");
        // 20-80 % through the thresholds
        let mut m = def("rise", "V(OUT)");
        m.low = Some(0.2);
        m.high = Some(0.8);
        let want = 1e-3 * ((1.0f64 - 0.2).cr_ln() - (1.0f64 - 0.8).cr_ln()).abs();
        assert!((val(&m, &w) - want).abs() < 3e-8, "{} vs {want}", val(&m, &w));
    }

    #[test]
    fn settling_of_an_rc_step_is_tau_ln50() {
        let w = rc_step(1e-3);
        let got = val(&def("settling", "V(OUT)"), &w);
        let want = 1e-3 * 50f64.cr_ln();
        assert!((got - want).abs() < 2e-8 * 10.0, "{got} vs {want}");
        // the band is a fraction of the step
        let mut m = def("settling", "V(OUT)");
        m.band = Some(0.1);
        assert!((val(&m, &w) - 1e-3 * 10f64.cr_ln()).abs() < 2e-7);
    }

    /// Second order step response with damping zeta: overshoot = exp(-pi zeta / sqrt(1 - zeta^2)).
    #[test]
    fn overshoot_of_a_second_order_step() {
        let (zeta, w0): (f64, f64) = (0.3, 2.0 * std::f64::consts::PI * 1e3);
        let wd = w0 * (1.0 - zeta * zeta).sqrt();
        let n = 40001;
        let t: Vec<f64> = (0..n).map(|k| k as f64 * 20e-3 / (n - 1) as f64).collect();
        let v: Vec<f64> = t
            .iter()
            .map(|x| 1.0 - (-zeta * w0 * x).cr_exp() * ((wd * x).cr_cos() + zeta * w0 / wd * (wd * x).cr_sin()))
            .collect();
        let w = waves(t, vec![("V(OUT)", v)]);
        let want = 100.0 * (-std::f64::consts::PI * zeta / (1.0 - zeta * zeta).sqrt()).cr_exp();
        let got = val(&def("overshoot", "V(OUT)"), &w);
        assert!((got - want).abs() < 0.02, "{got} vs {want}");
        // the 10-90 % rise ignores the ring: it uses the first and last value
        assert!(val(&def("rise", "V(OUT)"), &w) > 0.0);
    }

    #[test]
    fn ripple_is_pp_after_a_start_time() {
        // a ramp-up for 1 ms, then a 100 mV pp triangle on 5 V
        let n = 4001;
        let t: Vec<f64> = (0..n).map(|k| k as f64 * 1e-6).collect();
        let v: Vec<f64> = t.iter().map(|x| if *x < 1e-3 { 5.0 * x / 1e-3 } else { 5.0 + 0.1 * (((x - 1e-3) / 1e-4).fract() - 0.5).abs() * 2.0 - 0.05 }).collect();
        let w = waves(t, vec![("V(OUT)", v)]);
        let mut m = def("ripple", "V(OUT)");
        m.from = Some(1.5e-3);
        let got = val(&m, &w);
        assert!((got - 0.1).abs() < 2e-3, "{got}");
        m.min = Some(0.0);
        m.max = Some(0.05);
        let r = eval(&m, &Data::Waves(&w));
        assert_eq!(r.pass, Some(false));
        m.max = Some(0.2);
        assert_eq!(eval(&m, &Data::Waves(&w)).pass, Some(true));
    }

    #[test]
    fn frequency_duty_mean_rms_and_at() {
        // 1 kHz, 30 % duty square 0..10 V sampled every 2 us for 10 ms
        let n = 5001;
        let t: Vec<f64> = (0..n).map(|k| k as f64 * 2e-6).collect();
        let v: Vec<f64> = t.iter().map(|x| if (x * 1e3).fract() < 0.3 { 10.0 } else { 0.0 }).collect();
        let w = waves(t, vec![("V(SW)", v)]);
        assert!((val(&def("freq", "V(SW)"), &w) - 1000.0).abs() < 1.0);
        assert!((val(&def("duty", "V(SW)"), &w) - 30.0).abs() < 0.5);
        assert!((val(&def("mean", "V(SW)"), &w) - 3.0).abs() < 0.05);
        assert!((val(&def("rms", "V(SW)"), &w) - (0.3f64 * 100.0).sqrt()).abs() < 0.05);
        assert_eq!(val(&def("max", "V(SW)"), &w), 10.0);
        assert_eq!(val(&def("pp", "V(SW)"), &w), 10.0);
        let mut at = def("at", "V(SW)");
        at.at = Some(0.1e-3);
        assert_eq!(val(&at, &w), 10.0);
        at.at = Some(0.5e-3);
        assert_eq!(val(&at, &w), 0.0);
    }

    #[test]
    fn mean_and_rms_over_a_window_cover_the_window_ends() {
        // y = t sampled every 1 ms over 0..10 ms; the window 0.5..9.5 ms ends between samples. Hand integral of t over
        // [a, b]: mean (a + b) / 2 = 5 ms, rms sqrt((b^3 - a^3) / (3 (b - a))). Trapezoids of t^2 on a 1 ms grid overshoot
        // the exact square slightly, so rms is checked against the same trapezoids written out by hand.
        let t: Vec<f64> = (0..=10).map(|k| k as f64 * 1e-3).collect();
        let w = waves(t.clone(), vec![("V(X)", t.clone())]);
        let mut m = def("mean", "V(X)");
        m.from = Some(0.5e-3);
        m.to = Some(9.5e-3);
        assert!((val(&m, &w) - 5e-3).abs() < 1e-15, "mean {}", val(&m, &w));
        // samples 0.5, 1, 2, ..., 9, 9.5 ms: trapezoids of y^2
        let mut xs = vec![0.5e-3];
        xs.extend((1..=9).map(|k| k as f64 * 1e-3));
        xs.push(9.5e-3);
        let mut q = 0.0;
        for k in 1..xs.len() {
            q += (xs[k] - xs[k - 1]) * (xs[k] * xs[k] + xs[k - 1] * xs[k - 1]) / 2.0;
        }
        let want = (q / 9e-3).sqrt();
        m.kind = "rms".into();
        assert!((val(&m, &w) - want).abs() < 1e-15, "rms {} want {}", val(&m, &w), want);
        // a window ending on a sample and the whole run are unchanged
        m.kind = "mean".into();
        m.from = Some(1e-3);
        m.to = Some(9e-3);
        assert!((val(&m, &w) - 5e-3).abs() < 1e-15);
        m.from = None;
        m.to = None;
        assert!((val(&m, &w) - 5e-3).abs() < 1e-15);
        // RC charge 1 - exp(-t/tau) sampled every 32 us to 12.8 ms, window 0..10 ms (no sample at 10 ms): the hand integral
        let tau = 1e-3;
        let t2: Vec<f64> = (0..=400).map(|k| k as f64 * 32e-6).collect();
        let v2: Vec<f64> = t2.iter().map(|x| 1.0 - (-x / tau).cr_exp()).collect();
        let w2 = waves(t2, vec![("V(OUT)", v2)]);
        let mut m2 = def("mean", "V(OUT)");
        m2.from = Some(0.0);
        m2.to = Some(10e-3);
        let exact = 1.0 - tau * (1.0 - (-10.0f64).cr_exp()) / 10e-3;
        // trapezoids on a 32 us grid are within 1e-5 of the exact mean; without the window end (last sample 9.984 ms) the
        // mean was 1.6e-4 low
        assert!((val(&m2, &w2) - exact).abs() < 2e-5, "rc mean {} exact {}", val(&m2, &w2), exact);
    }

    #[test]
    fn delay_between_two_signals() {
        let n = 2001;
        let t: Vec<f64> = (0..n).map(|k| k as f64 * 1e-6).collect();
        let ramp = |t0: f64| -> Vec<f64> { t.iter().map(|x| ((x - t0) / 100e-6).clamp(0.0, 1.0)).collect() };
        let w = waves(t.clone(), vec![("V(A)", ramp(200e-6)), ("V(B)", ramp(500e-6))]);
        let mut m = def("delay", "V(A)");
        m.signal2 = "V(B)".into();
        assert!((val(&m, &w) - 300e-6).abs() < 1e-8);
        // a falling edge
        let fall = |t0: f64| -> Vec<f64> { t.iter().map(|x| 1.0 - ((x - t0) / 100e-6).clamp(0.0, 1.0)).collect() };
        let w2 = waves(t.clone(), vec![("V(A)", fall(300e-6)), ("V(B)", fall(450e-6))]);
        m.edge = Some("fall".into());
        assert!((val(&m, &w2) - 150e-6).abs() < 1e-8);
    }

    #[test]
    fn efficiency_from_two_power_expressions() {
        let t: Vec<f64> = (0..101).map(|k| k as f64 * 1e-3).collect();
        let w = waves(
            t.clone(),
            vec![("V(OUT)", vec![5.0; 101]), ("I(RL)", vec![1.0; 101]), ("V(IN)", vec![12.0; 101]), ("I(V1)", vec![-0.5; 101])],
        );
        let mut m = def("efficiency", "V(OUT)*I(RL)");
        m.signal2 = "-V(IN)*I(V1)".into();
        // 5 W out, 6 W in
        assert!((val(&m, &w) - 100.0 * 5.0 / 6.0).abs() < 1e-9);
        m.signal2 = "V(IN".into();
        assert!(eval(&m, &Data::Waves(&w)).value.is_none());
    }

    #[test]
    fn missing_signals_and_limits() {
        let w = rc_step(1e-3);
        let mut m = def("max", "V(NOPE)");
        m.max = Some(2.0);
        let r = eval(&m, &Data::Waves(&w));
        assert!(r.value.is_none() && r.note.is_some());
        assert_eq!(r.pass, Some(false), "a limit on a missing value fails");
        let m2 = def("max", "V(NOPE)");
        assert_eq!(eval(&m2, &Data::Waves(&w)).pass, None);
        // a bare net name finds V(NET)
        assert!(eval(&def("max", "out"), &Data::Waves(&w)).value.is_some());
    }

    /// Single pole low-pass: gain at the corner is -3.0103 dB, bw3db is the corner, no phase margin (no 0 dB crossing needed).
    fn ac_pole(fc: f64, a0_db: f64) -> AcResult {
        let ppd = 100;
        let f: Vec<f64> = (0..=(6 * ppd)).map(|k| 10f64.cr_powf(k as f64 / ppd as f64)).collect();
        let a0 = 10f64.cr_powf(a0_db / 20.0);
        let mag: Vec<f64> = f.iter().map(|x| 20.0 * (a0 / (1.0 + (x / fc).cr_powi(2)).sqrt()).cr_log10()).collect();
        let ph: Vec<f64> = f.iter().map(|x| -(x / fc).cr_atan().to_degrees()).collect();
        AcResult { f, series: vec![AcSeries { name: "V(OUT)".into(), mag_db: mag, phase_deg: ph }], diags: vec![] }
    }

    #[test]
    fn ac_gain_bandwidth_and_phase() {
        let a = ac_pole(1000.0, 0.0);
        let mut m = def("gain", "V(OUT)");
        m.at = Some(1000.0);
        let g = eval(&m, &Data::Ac(&a)).value.unwrap();
        assert!((g + 3.0103).abs() < 5e-3, "{g}");
        let bw = eval(&def("bw3db", "V(OUT)"), &Data::Ac(&a)).value.unwrap();
        assert!((bw - 1000.0).abs() < 5.0, "{bw}");
        m.kind = "phase".into();
        let p = eval(&m, &Data::Ac(&a)).value.unwrap();
        assert!((p + 45.0).abs() < 0.1, "{p}");
        // a time measurement on an AC result is refused with a reason
        let r = eval(&def("rise", "V(OUT)"), &Data::Ac(&a));
        assert!(r.value.is_none() && r.note.unwrap().contains("transient"));
    }

    /// Two poles at 1 kHz and 10 kHz with 40 dB DC gain: unity gain where |A| = 1, margin = 180 - atan(f/1k) - atan(f/10k).
    #[test]
    fn phase_and_gain_margin_of_a_two_pole_loop() {
        let (p1, p2, a0) = (1e3f64, 1e4f64, 100.0f64);
        let ppd = 200;
        let f: Vec<f64> = (0..=(6 * ppd)).map(|k| 10f64.cr_powf(k as f64 / ppd as f64)).collect();
        let mag: Vec<f64> = f.iter().map(|x| 20.0 * (a0 / ((1.0 + (x / p1).cr_powi(2)).sqrt() * (1.0 + (x / p2).cr_powi(2)).sqrt())).cr_log10()).collect();
        let ph: Vec<f64> = f.iter().map(|x| -(x / p1).cr_atan().to_degrees() - (x / p2).cr_atan().to_degrees()).collect();
        let a = AcResult { f: f.clone(), series: vec![AcSeries { name: "V(T)".into(), mag_db: mag, phase_deg: ph }], diags: vec![] };
        let ugf = eval(&def("ugf", "V(T)"), &Data::Ac(&a)).value.unwrap();
        // solve |A(f)| = 1 by bisection on the formula
        let g = |x: f64| a0 / ((1.0 + (x / p1).cr_powi(2)).sqrt() * (1.0 + (x / p2).cr_powi(2)).sqrt());
        let (mut lo, mut hi) = (1e3f64, 1e6f64);
        for _ in 0..200 {
            let mid = (lo * hi).sqrt();
            if g(mid) > 1.0 { lo = mid } else { hi = mid }
        }
        assert!((ugf / lo - 1.0).abs() < 0.01, "{ugf} vs {lo}");
        let pm = eval(&def("phase_margin", "V(T)"), &Data::Ac(&a)).value.unwrap();
        let want = 180.0 - (lo / p1).cr_atan().to_degrees() - (lo / p2).cr_atan().to_degrees();
        assert!((pm - want).abs() < 0.3, "{pm} vs {want}");
        // two poles never reach -180: no gain margin
        assert!(eval(&def("gain_margin", "V(T)"), &Data::Ac(&a)).value.is_none());
        // add a third pole at 20 kHz: phase reaches -180 and the margin is finite
        let p3 = 2e4f64;
        let mag3: Vec<f64> = f.iter().map(|x| 20.0 * (g(*x) / (1.0 + (x / p3).cr_powi(2)).sqrt()).cr_log10()).collect();
        let ph3: Vec<f64> = f.iter().map(|x| -(x / p1).cr_atan().to_degrees() - (x / p2).cr_atan().to_degrees() - (x / p3).cr_atan().to_degrees()).collect();
        let a3 = AcResult { f, series: vec![AcSeries { name: "V(T)".into(), mag_db: mag3, phase_deg: ph3 }], diags: vec![] };
        let gm = eval(&def("gain_margin", "V(T)"), &Data::Ac(&a3)).value.unwrap();
        assert!(gm.is_finite() && gm.abs() < 60.0, "{gm}");
        // an inverting loop (phase wrapped from +-180) gives the same margin
        let inv = AcResult {
            f: a3.f.clone(),
            series: vec![AcSeries {
                name: "V(T)".into(),
                mag_db: a3.series[0].mag_db.clone(),
                phase_deg: a3.series[0].phase_deg.iter().map(|p| { let q = p + 180.0; if q > 180.0 { q - 360.0 } else { q } }).collect(),
            }],
            diags: vec![],
        };
        let pm1 = eval(&def("phase_margin", "V(T)"), &Data::Ac(&a3)).value.unwrap();
        let pm2 = eval(&def("phase_margin", "V(T)"), &Data::Ac(&inv)).value.unwrap();
        assert!((pm1 - pm2).abs() < 1e-6, "{pm1} {pm2}");
    }

    /// The gain margin as margin() of MATLAB / python-control gives it, on the five loops of HX2-8 (values from python-control
    /// 0.10.2, D:/BetterSPICE-temp/agents/hx2/repro/HX2-8.python-control.py): T = K (1 + j f / z).. / (1 + j f / p).., f in Hz.
    #[test]
    fn gain_margin_as_margin_gives_it() {
        let cases: [(&str, f64, &[f64], &[f64], Option<f64>); 6] = [
            ("third order, unstable", 1000.0, &[], &[1e3, 1e3, 1e3], Some(-41.9382)),
            ("third order, stable", 4.0, &[], &[1e3, 1e3, 1e3], Some(6.0206)),
            ("conditionally stable, the crossing below fc nearer 0 dB", 1e7, &[1e2, 1e2], &[1.0, 1.0, 1.0, 1e5, 1e5], Some(-26.5256)),
            ("conditionally stable, the crossing above fc nearer 0 dB", 1e7, &[1e2, 1e2], &[1.0, 1.0, 1.0, 3e3, 3e3], Some(14.3489)),
            ("two crossings below fc", 1e7, &[1e2, 1e2], &[1.0, 1.0, 1.0, 1e6], Some(-26.5592)),
            ("never reaches -180", 1000.0, &[], &[1e2, 1e6], None),
        ];
        let ppd = 200;
        let f: Vec<f64> = (0..=(11 * ppd)).map(|k| 10f64.cr_powf(-2.0 + k as f64 / ppd as f64)).collect();
        for (name, k, zs, ps, want) in cases {
            let t = |x: f64| -> (f64, f64) {
                let (mut m, mut p) = (k.abs().cr_log10() * 20.0, 0.0);
                for &z in zs {
                    m += 10.0 * (1.0 + (x / z).cr_powi(2)).cr_log10();
                    p += (x / z).cr_atan().to_degrees();
                }
                for &q in ps {
                    m -= 10.0 * (1.0 + (x / q).cr_powi(2)).cr_log10();
                    p -= (x / q).cr_atan().to_degrees();
                }
                (m, p)
            };
            // the phase as an AC result gives it: wrapped into (-180, 180]
            let wrap = |p: f64| p - 360.0 * ((p + 180.0) / 360.0).ceil() + 360.0;
            let a = AcResult { f: f.clone(), series: vec![AcSeries { name: "V(T)".into(), mag_db: f.iter().map(|&x| t(x).0).collect(), phase_deg: f.iter().map(|&x| wrap(t(x).1)).collect() }], diags: vec![] };
            let gm = eval(&def("gain_margin", "V(T)"), &Data::Ac(&a)).value;
            match want {
                Some(w) => assert!(gm.is_some_and(|g| (g - w).abs() < 0.02), "{name}: {gm:?} dB, margin() {w} dB"),
                None => assert!(gm.is_none(), "{name}: {gm:?}"),
            }
        }
    }

    /// A loop with an integrator (type II compensator) starts at -90 degrees and keeps falling: PI loop gain
    /// L = (fc / f) / (1 + j f / p2) has its unity-gain frequency where |L| = 1 and the margin 180 - 90 - atan(f / p2).
    /// A phase that starts just past -90 must not be taken for an inverting loop.
    #[test]
    fn phase_margin_of_a_loop_with_an_integrator() {
        let (fc, p2) = (1e3f64, 2e4f64);
        let ppd = 200;
        let f: Vec<f64> = (0..=(6 * ppd)).map(|k| 10f64.cr_powf(k as f64 / ppd as f64)).collect();
        let mag: Vec<f64> = f.iter().map(|x| 20.0 * ((fc / x) / (1.0 + (x / p2).cr_powi(2)).sqrt()).cr_log10()).collect();
        let ph: Vec<f64> = f.iter().map(|x| -90.0 - (x / p2).cr_atan().to_degrees()).collect();
        let a = AcResult { f, series: vec![AcSeries { name: "V(T)".into(), mag_db: mag, phase_deg: ph }], diags: vec![] };
        // |L(f)| = 1 by bisection on the formula
        let g = |x: f64| (fc / x) / (1.0 + (x / p2).cr_powi(2)).sqrt();
        let (mut lo, mut hi) = (1e2f64, 1e6f64);
        for _ in 0..200 {
            let mid = (lo * hi).sqrt();
            if g(mid) > 1.0 { lo = mid } else { hi = mid }
        }
        let want = 180.0 - 90.0 - (lo / p2).cr_atan().to_degrees();
        let pm = eval(&def("phase_margin", "V(T)"), &Data::Ac(&a)).value.unwrap();
        assert!((pm - want).abs() < 0.3, "{pm} vs {want}");
        // the same loop measured inverted (phase +90 - atan at the start, wrapped into +-180) has the same margin
        let inv = AcResult {
            f: a.f.clone(),
            series: vec![AcSeries {
                name: "V(T)".into(),
                mag_db: a.series[0].mag_db.clone(),
                phase_deg: a.series[0].phase_deg.iter().map(|p| { let q = p + 180.0; if q > 180.0 { q - 360.0 } else { q } }).collect(),
            }],
            diags: vec![],
        };
        let pm2 = eval(&def("phase_margin", "V(T)"), &Data::Ac(&inv)).value.unwrap();
        assert!((pm2 - want).abs() < 0.3, "inverted: {pm2} vs {want}");
    }

    /// A value "at" a position the result does not cover is not measurable (the ends must not be held): the gain of the RC
    /// filter at 1 MHz is -76 dB, not the -36 dB at the 10 kHz where the sweep stops.
    #[test]
    fn a_value_outside_the_result_is_not_measured() {
        let a = ac_pole(1000.0, 0.0); // 1 Hz to 1 MHz
        let mut m = def("gain", "V(OUT)");
        m.at = Some(1e7);
        let r = eval(&m, &Data::Ac(&a));
        assert!(r.value.is_none() && r.note.as_deref().unwrap_or("").contains("outside"), "{r:?}");
        m.at = Some(0.1);
        assert!(eval(&m, &Data::Ac(&a)).value.is_none());
        m.kind = "phase".into();
        assert!(eval(&m, &Data::Ac(&a)).value.is_none());
        m.at = Some(1e6); // the last point of the sweep is inside
        assert!(eval(&m, &Data::Ac(&a)).value.is_some());
        let w = rc_step(1e-3);
        let end = *w.t.last().unwrap();
        let mut at = def("at", "V(OUT)");
        at.at = Some(end * 2.0);
        assert!(eval(&at, &Data::Waves(&w)).value.is_none());
        at.at = Some(end);
        assert!(eval(&at, &Data::Waves(&w)).value.is_some());
        at.at = Some(-1.0);
        assert!(eval(&at, &Data::Waves(&w)).value.is_none());
    }

    #[test]
    fn unwrap_phase_removes_jumps() {
        let u = unwrap_phase(&[-170.0, -179.0, 179.0, 170.0, 160.0]);
        assert_eq!(u, vec![-170.0, -179.0, -181.0, -190.0, -200.0]);
    }
}
