//! `bspice verify-faust`: each Faust export checked against the engine.
//!
//! - method `sos`: the cascade, with no pole or zero dropped, against the AC analysis from 20 Hz to 20 kHz (relative
//!   difference, default tolerance 1e-5);
//! - method `dk`: the DK model run in Rust (the same arithmetic as the Faust program, `tests/export_faust_dk.rs`
//!   checks that with `faustprobe`) against `analysis::tran` on the circuit's own sources, at one sample rate (relative
//!   RMS difference of each output, default tolerance 1e-2 at 48 kHz); and, for a model without nonlinear ports that has
//!   live controls, its response with each control at 5 values against the AC analysis of the circuit with that value
//!   (largest relative difference from 20 Hz to 20 kHz, tolerance 1e-6).
//!
//! A `<name>.faust.json` sidecar next to the circuit changes the defaults:
//! `{"method": "dk", "source": ["V1"], "output": ["OUT"], "sr": 96000, "stop": 0.02, "tol": 0.005, "oversample": 4,
//! "opamps": "rails"}`, or
//! `{"skip": "why"}`. With `oversample`, the transient reference is sampled at the high rate and decimated by the
//! program's own filter, and the program's output is compared with it half the filter's latency later.

use super::{dk, to_faust, FaustOpts, Method, Sos};
use crate::analysis;
use crate::circuit::Circuit;
use crate::diag::{codes, Diag};
use crate::math::CrMath as _;
use crate::num::C64;

/// What to check; the defaults, or a `.faust.json` sidecar.
#[derive(Clone, Debug, Default)]
pub struct Spec {
    pub method: Method,
    pub inputs: Vec<String>,
    pub outputs: Vec<String>,
    /// sample rate of the dk comparison (Hz); 0 takes 48 kHz
    pub sr: f64,
    /// length of the dk comparison (s); 0 takes the circuit's simulation time, from 10 to 50 ms
    pub stop: f64,
    /// 0 takes the method's default
    pub tol: f64,
    /// the circuit is not checked, and why
    pub skip: Option<String>,
    /// oversampling of the dk program (0 or 1: none)
    pub oversample: usize,
    /// the op-amps clip at their rails (`"opamps": "rails"`)
    pub opamp_rails: bool,
    /// the port solver (`"solver": "table"` or `"omega"`)
    pub solver: super::PortSolver,
}

impl Spec {
    /// The spec in a sidecar's JSON text.
    pub fn parse(text: &str) -> Result<Spec, String> {
        let v: serde_json::Value = serde_json::from_str(text).map_err(|e| format!("not JSON: {e}"))?;
        let o = v.as_object().ok_or("not a JSON object")?;
        let list = |k: &str| -> Vec<String> {
            match o.get(k) {
                Some(serde_json::Value::String(s)) => s.split(',').map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect(),
                Some(serde_json::Value::Array(a)) => a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect(),
                _ => Vec::new(),
            }
        };
        let num = |k: &str| o.get(k).and_then(|x| x.as_f64()).unwrap_or(0.0);
        for k in o.keys() {
            if !["method", "source", "output", "sr", "stop", "tol", "skip", "note", "oversample", "opamps", "solver"].contains(&k.as_str()) {
                return Err(format!("unknown key `{k}`"));
            }
        }
        let method = match o.get("method").and_then(|x| x.as_str()) {
            None => Method::Auto,
            Some(m) => Method::parse(m).ok_or(format!("unknown method `{m}`"))?,
        };
        Ok(Spec {
            method,
            inputs: list("source"),
            outputs: list("output"),
            sr: num("sr"),
            stop: num("stop"),
            tol: num("tol"),
            skip: o.get("skip").and_then(|x| x.as_str()).map(|s| s.to_string()),
            oversample: o.get("oversample").and_then(|x| x.as_u64()).unwrap_or(1) as usize,
            opamp_rails: o.get("opamps").and_then(|x| x.as_str()) == Some("rails"),
            solver: match o.get("solver").and_then(|x| x.as_str()) {
                None => super::PortSolver::Newton,
                Some(s) => super::PortSolver::parse(s).ok_or(format!("unknown solver `{s}`"))?,
            },
        })
    }
}

/// One comparison.
#[derive(Clone, Debug, serde::Serialize)]
pub struct Check {
    pub method: &'static str,
    /// `V1 -> V(OUT)` (sos) or `V(OUT)` (dk)
    pub what: String,
    pub value: f64,
    pub tol: f64,
    pub pass: bool,
    /// how it was measured
    pub how: String,
}

/// The default tolerances.
pub const SOS_TOL: f64 = 1e-5;
pub const DK_TOL: f64 = 1e-2;
/// Tolerance of the live controls' check against AC: the model is the bilinear transform of the circuit, exact.
pub const DK_AC_TOL: f64 = 1e-6;

/// The checks of `c` under `s`.
pub fn verify(c: &Circuit, s: &Spec) -> Result<Vec<Check>, Vec<Diag>> {
    let o = FaustOpts { inputs: s.inputs.clone(), outputs: s.outputs.clone(), method: s.method, fmax: 1e15, srs: vec![if s.sr > 0.0 { s.sr } else { 48_000.0 }], oversample: s.oversample, opamp_rails: s.opamp_rails, solver: s.solver, ..Default::default() };
    let x = to_faust(c, &o)?;
    let mut out = Vec::new();
    if let Some(m) = &x.wdf {
        let tol = if s.tol > 0.0 { s.tol } else { DK_TOL };
        for (what, value, how) in against_tran_wdf(c, m, if s.sr > 0.0 { s.sr } else { 48_000.0 }, s.stop)? {
            out.push(Check { method: "wdf", what, value, tol, pass: value <= tol, how });
        }
    } else if let Some(m) = &x.dk {
        let tol = if s.tol > 0.0 { s.tol } else { DK_TOL };
        for (what, value, how) in against_tran(c, m, 0, s.stop)? {
            out.push(Check { method: "dk", what, value, tol, pass: value <= tol, how });
        }
        for (what, value, how) in against_ac_controls(c, m, 0)? {
            out.push(Check { method: "dk", what, value, tol: DK_AC_TOL, pass: value <= DK_AC_TOL, how });
        }
    } else {
        let tol = if s.tol > 0.0 { s.tol } else { SOS_TOL };
        for sos in &x.sos {
            let value = against_ac(c, sos)?;
            out.push(Check { method: "sos", what: sos.transfer.clone(), value, tol, pass: value <= tol, how: "cascade against AC, 20 Hz to 20 kHz, largest relative difference".into() });
        }
    }
    Ok(out)
}

/// Largest relative difference between the cascade and the AC analysis, 20 Hz to 20 kHz, 10 points per decade.
pub fn against_ac(c: &Circuit, s: &Sos) -> Result<f64, Vec<Diag>> {
    let r = analysis::ac(c, &s.input, 20.0, 20_000.0, 10)?;
    let name = format!("V({})", s.output);
    let Some(ser) = r.series.iter().find(|x| x.name == name) else {
        return Err(vec![Diag::error(codes::E_PARAM, format!("The AC analysis has no {name}."), "Name an output net the AC analysis shows.")]);
    };
    let h: Vec<(f64, C64)> = r
        .f
        .iter()
        .zip(ser.mag_db.iter().zip(&ser.phase_deg))
        .map(|(&f, (&m, &ph))| {
            let a = 10f64.cr_powf(m / 20.0);
            let t = ph.to_radians();
            (f, C64::new(a * t.cr_cos(), a * t.cr_sin()))
        })
        .collect();
    let peak = h.iter().map(|(_, x)| x.norm()).fold(0.0, f64::max);
    Ok(h.iter()
        .map(|(f, x)| {
            let e = s.eval(C64::new(0.0, 2.0 * std::f64::consts::PI * f));
            (e - *x).norm() / x.norm().max(1e-6 * peak)
        })
        .fold(0.0, f64::max))
}

/// The values a control is checked at: 0, 1/4, 1/2, 3/4 and 1 of its range, spaced geometrically for a log range.
pub fn control_values(k: &super::Control) -> Vec<f64> {
    (0..5)
        .map(|i| {
            let t = i as f64 / 4.0;
            if k.log && k.min > 0.0 && k.max > 0.0 {
                k.min * (k.max / k.min).cr_powf(t)
            } else {
                k.min + (k.max - k.min) * t
            }
        })
        .collect()
}

/// The response of a DK model without nonlinear ports with each live control at [`control_values`] (the others at
/// their value in the file) against the AC analysis of the circuit with the same value, from each input to each output,
/// 20 Hz to 20 kHz, 10 points per decade: (control, largest relative difference, how). Empty when the model has no live
/// control or has ports (its small-signal response would need the operating point at each value).
pub fn against_ac_controls(c: &Circuit, m: &dk::DkModel, set: usize) -> Result<Vec<(String, f64, String)>, Vec<Diag>> {
    let mut out = Vec::new();
    if m.controls.is_empty() || m.nq > 0 {
        return Ok(out);
    }
    let theta0: Vec<f64> = m.controls.iter().map(|k| k.value).collect();
    for (ci, k) in m.controls.iter().enumerate() {
        let vals = control_values(k);
        let mut worst = 0.0f64;
        for &val in &vals {
            let mut theta = theta0.clone();
            theta[ci] = val;
            let mats = m.mats_at(set, &theta);
            let mut c2 = c.clone();
            let pi = c2.part_index(&k.part).ok_or_else(|| vec![Diag::error(codes::E_PARAM, format!("There is no part {}.", k.part), "Name a control by its part id.")])?;
            c2.parts[pi].p.insert(k.key.clone(), serde_json::json!(val));
            // every transfer at this value, then the differences relative to the largest of them (a channel that does
            // not reach an output is 0 there, and its rounding noise is no reference)
            let mut paths: Vec<(usize, usize, Vec<f64>, Vec<C64>)> = Vec::new();
            for (j, input) in m.inputs.iter().enumerate() {
                let r = analysis::ac(&c2, input, 20.0, 20_000.0, 10)?;
                for (o, name) in m.outputs.iter().enumerate() {
                    let (on, oref) = crate::noise::split_output_in(c, name);
                    let series = |net: &str| -> Result<Vec<C64>, Vec<Diag>> {
                        let n = format!("V({net})");
                        let s = r.series.iter().find(|x| x.name == n).ok_or_else(|| vec![Diag::error(codes::E_PARAM, format!("The AC analysis has no {n}."), "Name an output net the AC analysis shows.")])?;
                        Ok(s.mag_db
                            .iter()
                            .zip(&s.phase_deg)
                            .map(|(&mg, &ph)| {
                                // the AC analysis floors magnitudes at -300 dB: that is a 0
                                let a = if mg <= -300.0 { 0.0 } else { 10f64.cr_powf(mg / 20.0) };
                                let t = ph.to_radians();
                                C64::new(a * t.cr_cos(), a * t.cr_sin())
                            })
                            .collect())
                    };
                    let mut h = series(&on)?;
                    if let Some(rn) = &oref {
                        for (x, y) in h.iter_mut().zip(series(rn)?) {
                            *x -= y;
                        }
                    }
                    paths.push((o, j, r.f.clone(), h));
                }
            }
            let peak = paths.iter().flat_map(|p| p.3.iter().map(|x| x.norm())).fold(0.0, f64::max);
            for (o, j, fs, h) in &paths {
                for (fi, &f) in fs.iter().enumerate() {
                    let e = mats_resp(m, &mats, f, *o, *j);
                    worst = worst.max((e - h[fi]).norm() / h[fi].norm().max(1e-6 * peak));
                }
            }
        }
        let shown: Vec<String> = vals.iter().map(|v| super::short(*v)).collect();
        out.push((format!("{}.{}", k.part, k.key), worst, format!("against AC with {}.{} at {}, 20 Hz to 20 kHz at {} Hz, largest relative difference", k.part, k.key, shown.join(", "), m.sets[set].sr)));
    }
    Ok(out)
}

fn mats_resp(m: &dk::DkModel, mats: &dk::DkMats, f: f64, o: usize, j: usize) -> C64 {
    m.response(mats, f).map_or(C64::new(f64::NAN, 0.0), |h| h[o][j])
}

/// Linear interpolation of (t, v) at time `x`.
fn interp(t: &[f64], v: &[f64], x: f64) -> f64 {
    let i = t.partition_point(|&a| a <= x);
    if i == 0 {
        return v[0];
    }
    if i >= t.len() {
        return *v.last().unwrap();
    }
    v[i - 1] + (v[i] - v[i - 1]) * (x - t[i - 1]) / (t[i] - t[i - 1])
}

/// The DK model at its sample-rate set `set`, run on the circuit's own input sources (their waveforms less their DC
/// value), against `analysis::tran` with a maximum step of a sixteenth of the sample period: (output, relative RMS
/// difference, how). `stop` 0 takes the circuit's simulation time, from 10 to 50 ms.
pub fn against_tran(c: &Circuit, m: &dk::DkModel, set: usize, stop: f64) -> Result<Vec<(String, f64, String)>, Vec<Diag>> {
    let io = Io { inputs: &m.inputs, outputs: &m.outputs, u_op: &m.u_op, y_op: &m.y_op };
    tran_compare(c, &io, m.out_sr(set), m.os.max(1), stop, &|u| m.run(set, u))
}

/// [`against_tran`] for the wave digital filter of the `wdf` method, at the rate `sr`.
pub fn against_tran_wdf(c: &Circuit, m: &super::wdf::WdfModel, sr: f64, stop: f64) -> Result<Vec<(String, f64, String)>, Vec<Diag>> {
    let io = Io { inputs: &m.inputs, outputs: &m.outputs, u_op: &m.u_op, y_op: &m.y_op };
    tran_compare(c, &io, sr, 1, stop, &|u| m.run(sr, u))
}

/// What a model takes and gives, for [`tran_compare`].
struct Io<'a> {
    inputs: &'a [String],
    outputs: &'a [String],
    u_op: &'a [f64],
    y_op: &'a [f64],
}

/// A model run: the input channels in, the output channels out.
type Runner<'a> = dyn Fn(&[Vec<f64>]) -> Vec<Vec<f64>> + 'a;

/// A model, run by `run` on the circuit's own input sources at `sr` (oversampled by `os`), against the transient
/// analysis.
fn tran_compare(c: &Circuit, m: &Io, sr: f64, os: usize, stop: f64, run: &Runner<'_>) -> Result<Vec<(String, f64, String)>, Vec<Diag>> {
    let stop = if stop > 0.0 { stop } else { c.file.sim.simulate.as_ref().and_then(|s| s.stop).unwrap_or(0.01).clamp(0.01, 0.05) };
    let n = (stop * sr) as usize;
    // a source that moves during the comparison must be an input, or the program holds it at its DC value
    let moving: Vec<String> = c
        .parts
        .iter()
        .filter(|p| super::INPUT_KINDS.contains(&p.kind.as_str()) && !m.inputs.contains(&p.id))
        .filter(|p| {
            let w = crate::devices::sources::Wave::from_part(p);
            let v0 = w.value(0.0);
            (0..n).any(|k| (w.value(k as f64 / sr) - v0).abs() > 1e-9 * (1.0 + v0.abs()))
        })
        .map(|p| p.id.clone())
        .collect();
    if !moving.is_empty() {
        return Err(vec![Diag::error(
            codes::E_PARAM,
            format!("{} {} during the comparison but {} not an input of the program, which holds {} at the operating point.", moving.join(", "), if moving.len() == 1 { "varies" } else { "vary" }, if moving.len() == 1 { "is" } else { "are" }, if moving.len() == 1 { "it" } else { "them" }),
            "Name every moving source as an input (\"source\" in the .faust.json sidecar, --source on export).",
        )
        .with_parts(moving)]);
    }
    let u: Vec<Vec<f64>> = m
        .inputs
        .iter()
        .enumerate()
        .map(|(j, id)| {
            let w = crate::devices::sources::Wave::from_part(c.part(id).unwrap());
            (0..n).map(|k| w.value(k as f64 / sr) - m.u_op[j]).collect()
        })
        .collect();
    let y = run(&u);
    let w = analysis::tran(c, stop, 1.0 / (sr * 16.0))?;
    let mut out = Vec::new();
    for (o, name) in m.outputs.iter().enumerate() {
        let (on, oref) = crate::noise::split_output_in(c, name);
        let series = |net: &str| w.get(&format!("V({net})")).map(|s| s.values.clone());
        let Some(a) = series(&on) else {
            return Err(vec![Diag::error(codes::E_PARAM, format!("The transient analysis has no V({on})."), "Probe the output net.")]);
        };
        let b = match &oref {
            Some(r) => series(r).ok_or_else(|| vec![Diag::error(codes::E_PARAM, format!("The transient analysis has no V({r})."), "Probe the reference net.")])?,
            None => vec![0.0; a.len()],
        };
        let at = |tm: f64| interp(&w.t, &a, tm) - interp(&w.t, &b, tm) - m.y_op[o];
        // with oversampling: the reference at the high rate through the program's decimator, which delays it by half
        // the program's latency; the first latency's samples (the filters filling) are left out
        let (refv, lag, from) = if os == 1 {
            ((0..n).map(|k| at(k as f64 / sr)).collect::<Vec<f64>>(), 0, 0)
        } else {
            let hi: Vec<f64> = (0..n * os).map(|s| at(s as f64 / (sr * os as f64))).collect();
            (os_decimate(&hi, os), dk::OS_TAPS / 2, dk::OS_TAPS)
        };
        let ks = from..n - lag;
        let e2: f64 = ks.clone().map(|k| (y[o][k + lag] - refv[k]) * (y[o][k + lag] - refv[k])).sum::<f64>();
        let r2: f64 = ks.map(|k| refv[k] * refv[k]).sum::<f64>();
        let rel = if r2 > 0.0 { (e2 / r2).sqrt() } else { e2.sqrt() };
        let osd = if os > 1 { format!(", oversampled by {os} (reference decimated by the same filter)") } else { String::new() };
        out.push((format!("V({name})"), rel, format!("against tran, {} ms at {} Hz{osd}, relative RMS difference", (stop * 1e3).round(), sr)));
    }
    Ok(out)
}

/// `hi` (at K times the rate) through the decimator of the K-times oversampled program: one sample in K, the sum of
/// the filter's polyphase branches on the sub-samples, latest first ([`dk::os_filter`]).
pub fn os_decimate(hi: &[f64], k: usize) -> Vec<f64> {
    let h = dk::os_filter(k);
    let len = hi.len() / k;
    (0..len)
        .map(|n| {
            let mut acc = 0.0;
            for (i, hv) in h.iter().enumerate() {
                let s = (n * k + k - 1) as isize - i as isize;
                if s >= 0 {
                    acc += hv * hi[s as usize];
                }
            }
            acc
        })
        .collect()
}
