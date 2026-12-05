//! `bspice verify-faust`: each Faust export checked against the engine.
//!
//! - method `sos`: the cascade, with no pole or zero dropped, against the AC analysis from 20 Hz to 20 kHz (relative
//!   difference, default tolerance 1e-5);
//! - method `dk`: the DK model run in Rust (the same arithmetic as the Faust program, `tests/export_faust_dk.rs`
//!   checks that with `faustprobe`) against `analysis::tran` on the circuit's own sources, at one sample rate (relative
//!   RMS difference of each output, default tolerance 1e-2 at 48 kHz).
//!
//! A `<name>.faust.json` sidecar next to the circuit changes the defaults:
//! `{"method": "dk", "source": ["V1"], "output": ["OUT"], "sr": 96000, "stop": 0.02, "tol": 0.005}`, or
//! `{"skip": "why"}`.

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
            if !["method", "source", "output", "sr", "stop", "tol", "skip", "note"].contains(&k.as_str()) {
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

/// The checks of `c` under `s`.
pub fn verify(c: &Circuit, s: &Spec) -> Result<Vec<Check>, Vec<Diag>> {
    let o = FaustOpts { inputs: s.inputs.clone(), outputs: s.outputs.clone(), method: s.method, fmax: 1e15, srs: vec![if s.sr > 0.0 { s.sr } else { 48_000.0 }], ..Default::default() };
    let x = to_faust(c, &o)?;
    let mut out = Vec::new();
    if let Some(m) = &x.dk {
        let tol = if s.tol > 0.0 { s.tol } else { DK_TOL };
        for (what, value, how) in against_tran(c, m, 0, s.stop)? {
            out.push(Check { method: "dk", what, value, tol, pass: value <= tol, how });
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
    let sr = m.sets[set].sr;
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
    let y = m.run(set, &u);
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
        let refv: Vec<f64> = (0..n).map(|k| interp(&w.t, &a, k as f64 / sr) - interp(&w.t, &b, k as f64 / sr) - m.y_op[o]).collect();
        let e2: f64 = (0..n).map(|k| (y[o][k] - refv[k]) * (y[o][k] - refv[k])).sum::<f64>();
        let r2: f64 = refv.iter().map(|v| v * v).sum::<f64>();
        let rel = if r2 > 0.0 { (e2 / r2).sqrt() } else { e2.sqrt() };
        out.push((format!("V({name})"), rel, format!("against tran, {} ms at {} Hz, relative RMS difference", (stop * 1e3).round(), sr)));
    }
    Ok(out)
}
