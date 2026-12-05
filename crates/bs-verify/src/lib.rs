//! bs-verify: run a `.bsc` circuit through bs-engine and through ngspice (same netlist, exported by
//! `bs_engine::export`), compare the results point by point and classify them with the tolerances of
//! docs/ARCHITECTURE.md ("Verification against SPICE"). Also builds the HTML verification report
//! and the per-circuit report (`bspice report`).
//!
//! Suite layout: `verification/circuits/<name>.bsc` + `<name>.verify.json` (the analyses to run).

pub mod approx;
pub mod compare;
pub mod decks;
pub mod html;
pub mod measure;
pub mod par;
pub mod periodic;
pub mod plot;
pub mod report;
pub mod report_html;
pub mod report_progress;
pub mod report_run;
pub mod report_sec;
pub mod spectrum;
pub mod suite;
pub mod vendor;

use std::path::{Path, PathBuf};
use std::time::Instant;

use bs_engine::analysis::{self, SimOptions};
use bs_engine::Circuit;
use serde::{Deserialize, Serialize};

use compare::{decimate, interp, stats, union_grid, wrap_deg};

/// Relative tolerance both simulators run with for the suite (ARCHITECTURE.md).
pub const SUITE_RELTOL: f64 = 1e-6;
/// Op point: |err| <= 1e-6 V, or <= 1e-6 relative.
pub const OP_ABS_V: f64 = 1e-6;
pub const OP_REL: f64 = 1e-6;
/// Op point for currents: |err| <= 1e-9 A, or <= 1e-6 relative.
pub const OP_ABS_I: f64 = 1e-9;
/// Transient: max error <= 0.1 % of the signal range.
pub const TRAN_FRAC: f64 = 1e-3;
/// AC: |d mag| <= 0.01 dB, |d phase| <= 0.1 deg.
pub const AC_DB: f64 = 0.01;
pub const AC_DEG: f64 = 0.1;
/// AC points where the reference magnitude is more than 160 dB below its maximum are not compared
/// (phase and dB are numerically meaningless there).
pub const AC_FLOOR_REL: f64 = 1e-8;

/// Device types of the "exact" class (ARCHITECTURE.md).
pub const EXACT_TYPES: &[&str] = &[
    "res", "cap", "ind", "vdc", "vsin", "vpulse", "vpwl", "idc", "isin", "switch", "diode", "npn", "pnp", "nmos", "pmos", "njf", "pjf", "vcvs", "vccs", "ccvs", "cccs", "xfmr", "xfmr_wdg",
    // exported with exact device equations too: led = diode with LED defaults, pot = two resistors, cmc = coupled inductors or
    // the network fitted to its curves
    "led", "pot", "cmc",
    // the voltage-controlled switch: its smoothstep law in ln g as a B source (bs-engine export.rs)
    "vswitch",
    // transmission lines: lossless = ngspice T, constant R/G = LTRA (our lumped-loss sections
    // are compared with a per-circuit `tranTol`), geometry losses = the same ladder in ngspice
    "tline", "tline_diff",
    // logic: XSPICE primitives between adc / dac bridges with the engine's threshold, delays, edge shape and rout
    // (bs-engine export_logic.rs)
    "not", "and", "or", "nand", "nor", "xor", "dff", "counter4", "jkff", "tff", "dlatch", "srlatch",
];

/// Verification class of a device type: "exact", "approximate" or "none" (ground, labels).
pub fn device_class(kind: &str) -> &'static str {
    if kind == "gnd" {
        "none"
    } else if EXACT_TYPES.contains(&kind) {
        "exact"
    } else {
        "approximate"
    }
}

/// Sidecar `<name>.verify.json`.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Spec {
    /// What the circuit checks (shown in the report).
    pub note: String,
    pub analyses: Vec<AnalysisSpec>,
    /// Signals to compare when an analysis lists none: `V(NET)`, `I(V1)`. Empty = every node
    /// voltage plus voltage-source and inductor currents.
    pub signals: Vec<String>,
    /// Override of the suite reltol (both simulators).
    pub reltol: Option<f64>,
    /// Extra solver options applied to both simulators: `vntol`, `abstol`, `gmin`, `chgtol`, `trtol`
    /// (debugging a mismatch: does it scale with the tolerance?).
    pub options: std::collections::BTreeMap<String, f64>,
    /// Transient tolerance as a fraction of the signal range (default 0.1 %): for a model
    /// that is an approximation of the ngspice one by design (lumped-loss line vs LTRA).
    #[serde(rename = "tranTol")]
    pub tran_tol: Option<f64>,
    /// Integration method for both simulators: `trap` (default), `gear` or `be`. The environment variable
    /// `BSPICE_VERIFY_METHOD` sets it for every circuit without one (a test of what a method change does).
    pub method: Option<String>,
    /// Free-running oscillator (multivibrator, blocking oscillator): its first transition is set by round-off, so two
    /// correct simulators start the cycle at different times. A transient signal that fails the point-by-point test
    /// is then compared from this time on by what does not depend on the phase (period, and over whole periods the
    /// mean, rms and 2 % / 98 % levels; see `periodic.rs`).
    #[serde(rename = "periodicFrom")]
    pub periodic_from: Option<f64>,
    /// Signals on which BetterSPICE deliberately differs from ngspice because ngspice is wrong there (proved
    /// against an independent reference, written in `why`). Such a signal that fails the ngspice comparison passes
    /// as `PASS!` when its error stays within `bound` (an absolute bound in the signal unit, set just above the
    /// measured difference, so a growing difference still fails). Signals not listed are compared as always.
    #[serde(rename = "knownDifferences")]
    pub known_differences: Vec<KnownDifference>,
    /// Closed-form checks on the engine's result (`suite::Expect`): a number from a formula, with its tolerance or a
    /// datasheet window. Added to the analysis they read; with `"reference": "expect"` they are its only checks.
    pub expect: Vec<suite::Expect>,
    /// What the analyses are compared with: "ngspice" (default, the export), "netlist" (`referenceNetlist`, a
    /// hand-written ngspice netlist) or "expect" (no ngspice run: only the `expect` checks, for parts with no export).
    pub reference: Option<String>,
    /// File of the hand-written reference netlist, relative to the sidecar (`"reference": "netlist"`). Its nodes carry
    /// the circuit's net names, its sources the exporter's element names (`V1`, `VIN`), and the AC source its `ac 1`.
    #[serde(rename = "referenceNetlist")]
    pub reference_netlist: Option<String>,
    /// The reference netlist's text (read by `verify_file`).
    #[serde(skip)]
    pub reference_text: Option<String>,
    /// Noise analysis: relative tolerance of the output noise density and total (default 1e-3).
    #[serde(rename = "noiseTol")]
    pub noise_tol: Option<f64>,
    /// The known bug this circuit exposes (D26, W1-01): it is kept failing and every failing row names it.
    pub bug: String,
}

/// One entry of [`Spec::known_differences`].
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct KnownDifference {
    /// "op", "tran", "dc" or "ac".
    pub analysis: String,
    /// `V(OUT)`, `I(V1)` as in the report (compared case-insensitively).
    pub signal: String,
    /// Only the analyses whose label contains this text (`dc VIN 0 .. 0.74`); empty = every analysis of the kind. A
    /// sweep is split in the sidecar so that the range where ngspice is wrong is separate and the rest is compared
    /// as always.
    pub when: String,
    /// Largest accepted |ours - ngspice| in the signal unit.
    pub bound: f64,
    /// Why ngspice is wrong and how that was proven.
    pub why: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum AnalysisSpec {
    Op {
        #[serde(default)]
        signals: Vec<String>,
    },
    Tran {
        stop: f64,
        #[serde(rename = "maxStep")]
        max_step: f64,
        #[serde(default)]
        signals: Vec<String>,
    },
    Ac {
        source: String,
        fstart: f64,
        fstop: f64,
        #[serde(default = "ppd_default")]
        ppd: u32,
        #[serde(default)]
        signals: Vec<String>,
    },
    Dc {
        source: String,
        start: f64,
        stop: f64,
        step: f64,
        #[serde(default)]
        signals: Vec<String>,
    },
    /// Output noise density `output` (`V(OUT)` or `V(OUT,REF)`) with `source` as the input, as ngspice `.noise`.
    Noise {
        output: String,
        source: String,
        fstart: f64,
        fstop: f64,
        #[serde(default = "ppd_noise")]
        ppd: u32,
        #[serde(default)]
        signals: Vec<String>,
    },
}

fn ppd_noise() -> u32 {
    10
}

fn ppd_default() -> u32 {
    20
}

impl AnalysisSpec {
    pub fn kind(&self) -> &'static str {
        match self {
            AnalysisSpec::Op { .. } => "op",
            AnalysisSpec::Tran { .. } => "tran",
            AnalysisSpec::Ac { .. } => "ac",
            AnalysisSpec::Dc { .. } => "dc",
            AnalysisSpec::Noise { .. } => "noise",
        }
    }
    pub fn label(&self) -> String {
        use bs_engine::diag::eng;
        match self {
            AnalysisSpec::Op { .. } => "op".into(),
            AnalysisSpec::Tran { stop, max_step, .. } => format!("tran {} / max step {}", eng(*stop, "s"), eng(*max_step, "s")),
            AnalysisSpec::Ac { source, fstart, fstop, ppd, .. } => format!("ac {} {} .. {}, {}/dec", source, eng(*fstart, "Hz"), eng(*fstop, "Hz"), ppd),
            AnalysisSpec::Dc { source, start, stop, step, .. } => format!("dc {} {} .. {} step {}", source, start, stop, step),
            AnalysisSpec::Noise { output, source, fstart, fstop, ppd, .. } => format!("noise {} / {} {} .. {}, {}/dec", output, source, eng(*fstart, "Hz"), eng(*fstop, "Hz"), ppd),
        }
    }
    fn signals(&self) -> &[String] {
        match self {
            AnalysisSpec::Op { signals } | AnalysisSpec::Tran { signals, .. } | AnalysisSpec::Ac { signals, .. } | AnalysisSpec::Dc { signals, .. } | AnalysisSpec::Noise { signals, .. } => signals,
        }
    }
}

/// Decimated overlay data for plots.
#[derive(Clone, Debug, Default, Serialize)]
pub struct PlotData {
    pub x: Vec<f64>,
    pub ours: Vec<f64>,
    pub ngspice: Vec<f64>,
    /// AC only: phase in degrees.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub ours_phase: Vec<f64>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub ngspice_phase: Vec<f64>,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct SignalResult {
    /// `V(OUT)`, `I(V1)`.
    pub name: String,
    /// "V" or "A".
    pub unit: String,
    /// Main error figure, in the signal unit (dB for AC magnitude).
    pub max_abs: f64,
    /// op: relative error; tran/dc: max error / range (fraction); ac: max |d phase| in degrees.
    pub secondary: f64,
    pub rms: f64,
    /// x (time, frequency, sweep value) of the largest error.
    pub at: f64,
    pub ours_at: f64,
    pub ref_at: f64,
    /// Tolerance the main error figure is compared with (signal unit, dB for AC).
    pub tol: f64,
    /// One line describing the error and the tolerance.
    pub detail: String,
    pub pass: bool,
    /// For failures: which side is closer to a refined ngspice reference.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub diagnosis: String,
    /// "" = compared with ngspice at the suite settings; "converged" = passed against ngspice at
    /// reltol 1e-10 because ngspice at the suite reltol had not converged to the tolerance.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub reference: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plot: Option<PlotData>,
    /// Vendor-model transients only: the steady-state figures over the last quarter (mean, and frequency and duty of a
    /// switching signal), the figures that mean something where the pointwise error measures edge timing.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub steady: Option<periodic::Steady>,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct AnalysisResult {
    pub kind: String,
    pub label: String,
    pub signals: Vec<SignalResult>,
    /// Engine / ngspice failure or setup problem (the analysis then fails).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub ours_points: usize,
    pub ng_points: usize,
    pub ours_ms: f64,
    pub ng_ms: f64,
    pub pass: bool,
    /// How the analysis was run when it differs from the suite settings (ngspice stopped at the suite reltol).
    #[serde(skip_serializing_if = "String::is_empty")]
    pub note: String,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct CircuitResult {
    pub file: String,
    pub name: String,
    pub note: String,
    /// Device types used (excluding gnd), sorted.
    pub devices: Vec<String>,
    pub analyses: Vec<AnalysisResult>,
    /// The exported netlist (without analysis card).
    pub netlist: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Not compared (approximate-class parts, nothing to run); does not count as a failure.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skipped: Option<String>,
    /// Vendor subckt with a behavioural equivalent (ngspice runs the vendor model, the engine runs the equivalent),
    /// reported as APPROX, not PASS / FAIL. A switching circuit: the worst steady-state figure in percent (last-quarter
    /// means in % of each signal's scale, switching frequency in %, duty in points). Otherwise the worst pointwise
    /// transient error in percent of range.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approximate: Option<f64>,
    /// The strict pointwise figure (worst transient voltage error in percent of range), always kept beside `approximate`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approximate_pointwise: Option<f64>,
    /// What `approximate` is: "steady state: ..." (with the signal and figure that set it) or "pointwise".
    #[serde(skip_serializing_if = "String::is_empty")]
    pub approximate_basis: String,
    pub pass: bool,
}

/// Spec for a circuit without a sidecar (`bspice verify --all`): op, a transient from
/// `sim.simulate` (or 3 periods of the slowest periodic source), and AC on the first sine source.
/// Err = why it is skipped (approximate-class parts).
pub fn auto_spec(c: &Circuit) -> Result<Spec, String> {
    let approx: Vec<String> = c
        .parts
        .iter()
        .filter(|p| device_class(&p.kind) == "approximate")
        .filter(|p| !(p.kind == "subckt" && p.has("model") && p.has("equiv")))
        .map(|p| if p.kind == "subckt" && p.has("model") { format!("{} (vendor subckt without a behavioural equivalent: accurate-only)", p.id) } else { format!("{} ({})", p.id, p.kind) })
        .collect();
    if !approx.is_empty() {
        return Err(format!("approximate-class parts are not compared point by point: {}", approx.join(", ")));
    }
    let mut a = vec![AnalysisSpec::Op { signals: vec![] }];
    let sim = c.file.sim.simulate.as_ref();
    let fmin = c
        .parts
        .iter()
        .filter_map(|p| match p.kind.as_str() {
            "vsin" | "isin" => Some(p.num("freq", 50.0)),
            "vpulse" => Some(1.0 / p.num("period", 1e-5)),
            _ => None,
        })
        .filter(|f| *f > 0.0 && f.is_finite())
        .fold(f64::INFINITY, f64::min);
    // A circuit with nothing in it that drives a time-varying signal (no sine / pulse / PWL source, no clock, no
    // controller) can only oscillate on its own, and a free-running oscillator starts from an unstable operating point:
    // the first edge comes when round-off has grown to a signal, so two correct simulators differ by a fixed phase
    // for ever (a 3-inverter ring oscillator with the same 6.45 ns period failed at 99.7 %). Such a circuit gets the
    // periodic comparison for a signal that fails point by point, from half the run on. A driven circuit has no
    // free phase and keeps the strict test.
    const DRIVERS: [&str; 14] = ["vsin", "isin", "vpulse", "vpwl", "vsquare", "vfunc", "ifunc", "pwmgen", "ctrl", "mcu", "fsm", "vco", "sh", "pwmctl"];
    let free_running = !c.parts.iter().any(|p| DRIVERS.contains(&p.kind.as_str()));
    let mut periodic_from = None;
    if let Some(st) = sim.and_then(|s| s.stop) {
        let ms = sim.and_then(|s| s.max_step).unwrap_or(st / 1000.0);
        a.push(AnalysisSpec::Tran { stop: st, max_step: ms, signals: vec![] });
        if free_running {
            periodic_from = Some(0.5 * st);
        }
    } else if fmin.is_finite() {
        a.push(AnalysisSpec::Tran { stop: 3.0 / fmin, max_step: 1.0 / (400.0 * fmin), signals: vec![] });
    }
    if let Some(src) = c.parts.iter().find(|p| p.kind == "vsin") {
        let f = src.num("freq", 50.0).max(1e-3);
        a.push(AnalysisSpec::Ac { source: src.id.clone(), fstart: f / 1000.0, fstop: f * 1000.0, ppd: 10, signals: vec![] });
    }
    let vendor = has_vendor(c);
    // An inductive circuit that switches (a converter, a transformer rectifier) at the suite's reltol 1e-6: ngspice's
    // default abstol of 1 pA makes its local-error control chase picoamps of the diode / MOSFET charge at every
    // switching edge, so each edge costs thousands of tiny steps. cuk.bsc ran for more than 20 minutes (2.2 GB),
    // sepic.bsc for 111 s, bridge-rectifier-transformer.bsc for more than 90 s; at abstol 1 nA (still 1e-9 of an
    // ampere-level circuit) they take seconds and the same signals agree with the live engine. The engine runs with
    // the same abstol, so both sides keep one tolerance.
    let has = |kinds: &[&str]| c.parts.iter().any(|p| kinds.contains(&p.kind.as_str()));
    // Only these two shapes: a pulse-driven inductor / transformer circuit with a switching device (every converter), and
    // a transformer rectifier. Sine-driven LC circuits with a diode or a transistor (crystal radio, class-C amplifier,
    // LC choke filter) pass at the default abstol and lost accuracy at 1 nA, so they keep it.
    let switching = (has(&["ind", "xfmr", "xfmr_wdg"]) && has(&["diode", "led", "nmos", "pmos", "npn", "pnp", "switch"]) && has(&["vpulse", "vsquare"]))
        || (has(&["xfmr", "xfmr_wdg"]) && has(&["diode"]) && has(&["vsin"]));
    let mut options = std::collections::BTreeMap::new();
    if switching {
        options.insert("abstol".to_string(), 1e-9);
    }
    Ok(Spec {
        options,
        note: if vendor {
            "auto spec (no .verify.json), vendor subckt with behavioural equivalent: ngspice runs the vendor model as Simulate runs it (its deck, the circuit's simulate options, reltol 1e-3 unless they set one, from 0 V when it has no operating point), bs-engine the equivalent".into()
        } else {
            "auto spec (no .verify.json): op, transient from sim.simulate, AC on the first sine source".into()
        },
        analyses: a,
        reltol: if vendor { Some(1e-3) } else { None },
        periodic_from,
        ..Default::default()
    })
}

/// Every `.bsc` under `p` (recursive, sorted), with or without a sidecar.
pub fn collect_all(p: &Path) -> Vec<PathBuf> {
    let mut out = vec![];
    fn walk(p: &Path, out: &mut Vec<PathBuf>) {
        if p.is_dir() {
            let mut v: Vec<PathBuf> = std::fs::read_dir(p).map(|rd| rd.flatten().map(|e| e.path()).collect()).unwrap_or_default();
            v.sort();
            for e in v {
                walk(&e, out);
            }
        } else if p.extension().map(|x| x == "bsc").unwrap_or(false) {
            out.push(p.to_path_buf());
        }
    }
    walk(p, &mut out);
    out
}

/// Find the sidecar spec for a circuit (`x.verify.json` next to `x.bsc`).
pub fn spec_path(bsc: &Path) -> PathBuf {
    let stem = bsc.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    bsc.with_file_name(format!("{stem}.verify.json"))
}

/// Every `.bsc` under `p` (recursive, sorted) that has a sidecar spec, or `p` itself.
pub fn collect(p: &Path) -> Vec<PathBuf> {
    let mut out = vec![];
    fn walk(p: &Path, out: &mut Vec<PathBuf>) {
        if p.is_dir() {
            let mut v: Vec<PathBuf> = std::fs::read_dir(p).map(|rd| rd.flatten().map(|e| e.path()).collect()).unwrap_or_default();
            v.sort();
            for e in v {
                walk(&e, out);
            }
        } else if p.extension().map(|x| x == "bsc").unwrap_or(false) && spec_path(p).exists() {
            out.push(p.to_path_buf());
        }
    }
    if p.is_file() {
        out.push(p.to_path_buf());
    } else {
        walk(p, &mut out);
    }
    out
}

/// ngspice element name the exporter writes for part `id` with SPICE letter `prefix`
/// (mirrors `bs_engine::export`).
pub fn spice_elem(id: &str, prefix: char) -> String {
    let up = id.to_ascii_uppercase();
    let clean: String = up.chars().map(|ch| if ch.is_ascii_alphanumeric() || ch == '_' { ch } else { '_' }).collect();
    if clean.starts_with(prefix) {
        clean
    } else {
        format!("{prefix}{clean}")
    }
}

/// `spice_elem` for a part of `c`, under the id the deck gives it (`export::spice_ids`: another part may clean up to the
/// same name). Worked out only when another part really shares the name: a verify asks once per signal.
fn deck_elem(c: &Circuit, id: &str, prefix: char) -> String {
    let own = spice_elem(id, prefix);
    if c.parts.iter().filter(|q| spice_elem(&q.id, prefix) == own).count() > 1 {
        return spice_elem(&bs_engine::export::spice_id(c, id), prefix);
    }
    own
}

/// ngspice vector name for an engine series name, or None if ngspice has no such vector.
pub fn ng_name(c: &Circuit, ours: &str) -> Option<String> {
    let inner = ours.strip_prefix("V(").or_else(|| ours.strip_prefix("I(")).and_then(|s| s.strip_suffix(')'))?;
    // a hand-written reference netlist names its nodes after the circuit's nets and its sources as the exporter does
    if REF_DECK.with(|r| r.borrow().is_some()) {
        if ours.starts_with("V(") {
            return c.nets.iter().any(|n| n.name == inner).then(|| ours.to_string());
        }
        return c.part(inner).map(|p| format!("I({})", deck_elem(c, &p.id, if p.kind.starts_with('i') { 'I' } else { 'V' })));
    }
    if ours.starts_with("V(") {
        let n = c.nets.iter().position(|n| n.name == inner)?;
        return Some(format!("V({})", bs_engine::export::spice_net_name(c, n)));
    }
    // currents: "I(V1)" two-pin part, "I(T1.p1)" multi-pin part
    let (id, pin) = match inner.split_once('.') {
        Some((a, b)) => (a, Some(b)),
        None => (inner, None),
    };
    let p = c.part(id)?;
    match (p.kind.as_str(), pin) {
        ("vdc" | "vsin" | "vpulse" | "vpwl", None) => Some(format!("I({})", deck_elem(c, id, 'V'))),
        // I(L1) is the current into the part; with a parallel Rp or Cp (exported beside the L) ngspice's i(L1) is only
        // the inductor branch: verify's own deck puts a 0 V sense source at pin a of the whole part (`sense_inductors`)
        ("ind", None) if has_parasitic_shunt(p) => Some(format!("I({})", sense_name(c, id))),
        ("ind", None) => Some(format!("I({})", deck_elem(c, id, 'L'))),
        ("xfmr_wdg", None) => Some(format!("I(V{}_S0)", deck_elem(c, id, 'T'))),
        ("xfmr", Some("p1")) => Some(format!("I({}_P)", deck_elem(c, id, 'L'))),
        ("xfmr", Some("s1")) => Some(format!("I({}_S)", deck_elem(c, id, 'L'))),
        // the first pin of a winding: the current of its first section's sense source
        ("xfmr_wdg", Some(pin)) => bs_engine::devices::xfmr_wdg::winding_start_sections(p).iter().find(|(n, _, _)| n == pin).map(|(_, _, k)| format!("I(V{}_S{k})", deck_elem(c, id, 'T'))),
        _ => None,
    }
}

/// An inductor whose export carries a parallel Rp or Cp beside the L, or is a nonlinear L (`lisat`, `isat`: ngspice
/// turns an `L='expr'` into a behavioural element with no branch vector i(L)), so I(L) needs the sense source.
fn has_parasitic_shunt(p: &bs_engine::circuit::Part) -> bool {
    p.num("rp", f64::INFINITY).is_finite() && p.num("rp", f64::INFINITY) > 0.0 || p.num("cp", 0.0) > 0.0 || bs_engine::devices::passive_x::ind_nonlinear(p)
}

/// Name of the zero-volt sense source verify's deck puts at pin a of inductor `id` (see `sense_inductors`).
fn sense_name(c: &Circuit, id: &str) -> String {
    format!("V{}_SNS", deck_elem(c, id, 'L'))
}

/// Verify's own deck only: for every inductor with a parallel Rp / Cp the exporter writes `L`, `R<id>_RP`, `C<id>_CP`
/// side by side on the same pin nodes. Put a 0 V source in series at pin a, so the current through it is the current
/// into the whole part (what the engine's I(L) is), and move the first node of those elements behind it. The normal
/// export (export-spice, Simulate) does not get the source.
fn sense_inductors(c: &Circuit, deck: &str) -> String {
    let parts: Vec<_> = c.parts.iter().filter(|p| p.kind == "ind" && has_parasitic_shunt(p)).collect();
    if parts.is_empty() {
        return deck.to_string();
    }
    let mut out = String::with_capacity(deck.len() + 128);
    let mut sensed: Vec<&str> = Vec::new();
    for line in deck.lines() {
        let mut done = false;
        for p in &parts {
            let (l, r, cc) = (deck_elem(c, &p.id, 'L'), format!("{}_RP", deck_elem(c, &p.id, 'R')), format!("{}_CP", deck_elem(c, &p.id, 'C')));
            let mut it = line.split_whitespace();
            let (Some(name), Some(a)) = (it.next(), it.next()) else { continue };
            if name != l && name != r && name != cc {
                continue;
            }
            let sns = format!("{}_a", sense_name(c, &p.id).to_ascii_lowercase());
            let rest = line.trim_start()[name.len()..].trim_start()[a.len()..].to_string();
            if name == l && !sensed.contains(&p.id.as_str()) {
                out.push_str(&format!("{} {} {} 0\n", sense_name(c, &p.id), a, sns));
                sensed.push(p.id.as_str());
            }
            out.push_str(&format!("{name} {sns}{rest}\n"));
            done = true;
            break;
        }
        if !done {
            out.push_str(line);
            out.push('\n');
        }
    }
    out
}

/// Default signal list: every node voltage plus currents ngspice also reports.
fn default_signals(c: &Circuit, ours_names: &[String]) -> Vec<String> {
    ours_names.iter().filter(|n| ng_name(c, n).is_some()).cloned().collect()
}

thread_local! {
    /// The body of the hand-written reference netlist of the circuit being verified (`Spec::reference_netlist`).
    static REF_DECK: std::cell::RefCell<Option<String>> = const { std::cell::RefCell::new(None) };
}

thread_local! {
    /// Set while verifying a circuit with vendor `subckt` parts: (circuit folder, model library).
    static VENDOR: std::cell::RefCell<Option<(Option<PathBuf>, Option<PathBuf>)>> = const { std::cell::RefCell::new(None) };
}

/// ngspice deck: the circuit (with vendor `subckt` parts, the deck Simulate runs: `vendor::simulate_deck`), analysis /
/// option lines, `.end`.
fn deck(c: &Circuit, ac_source: Option<&str>, lines: &[&str]) -> Result<String, String> {
    if let Some(body) = REF_DECK.with(|r| r.borrow().clone()) {
        let mut d = body;
        for l in lines {
            d.push_str(l);
            d.push('\n');
        }
        d.push_str(".end\n");
        return Ok(d);
    }
    let ctx = VENDOR.with(|v| v.borrow().clone());
    let vendor = ctx.is_some();
    let d = match ctx {
        Some((base, lib)) => vendor::simulate_deck(c, base.as_deref(), lib.as_deref(), ac_source)?,
        None => bs_engine::export::to_spice_ac(c, ac_source),
    };
    let mut d = sense_inductors(c, &d);
    // Simulate's .save cards: the circuit's own nets and element currents, not the thousands of vectors inside the
    // vendor subcircuits (the mains flyback's 5.2 million points with every internal vector ended its worker process)
    if vendor {
        d.push_str(&bs_models::accurate::save_cards(c, &d, lines.iter().any(|l| l.starts_with(".ac"))));
    }
    for l in lines {
        // a vendor circuit's transient runs with the circuit's own simulate options, as Simulate runs it (after the
        // suite's line, so they win where both set one)
        if vendor && l.starts_with(".tran") {
            if let Some(o) = file_options(c) {
                d.push_str(&format!(".options {o}\n"));
            }
        }
        d.push_str(l);
        d.push('\n');
    }
    d.push_str(".end\n");
    Ok(d)
}

/// `sim.simulate.options` of the circuit file: only `name=value` words, as Simulate takes them.
fn file_options(c: &Circuit) -> Option<String> {
    let t = c.file.sim.simulate.as_ref()?.extra.get("options")?.as_str()?;
    let ok = |w: &&str| {
        w.split_once('=').is_some_and(|(k, v)| {
            k.chars().next().is_some_and(|ch| ch.is_ascii_alphabetic())
                && k.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '_')
                && !v.is_empty()
                && v.chars().all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '+'))
        })
    };
    let w: Vec<&str> = t.split_whitespace().filter(ok).collect();
    (!w.is_empty()).then(|| w.join(" "))
}

/// True while a circuit with vendor parts is verified on this thread.
fn vendor_run_ctx() -> bool {
    VENDOR.with(|v| v.borrow().is_some())
}

fn has_vendor(c: &Circuit) -> bool {
    c.parts.iter().any(|p| p.kind == "subckt" && p.str("model").map(|m| !m.trim().is_empty()).unwrap_or(false))
}

thread_local! {
    static GRID_NGSPICE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Transient comparison grid: false = union of both simulators' points (ARCHITECTURE.md),
/// true = ngspice's own accepted points only.
pub fn set_grid_ngspice(on: bool) {
    GRID_NGSPICE.with(|g| g.set(on));
}

/// The transient comparison grid of this thread (pass it on to worker threads with `set_grid_ngspice`).
pub fn grid_ngspice() -> bool {
    GRID_NGSPICE.with(|g| g.get())
}

thread_local! {
    static EXTRA: std::cell::RefCell<Vec<(String, f64)>> = const { std::cell::RefCell::new(Vec::new()) };
}

thread_local! {
    /// Integration method of the circuit being verified (`Spec::method`, or the environment variable
    /// `BSPICE_VERIFY_METHOD`): `trap` (default), `gear` (second-order Gear in both)
    /// or `be` (backward Euler in both).
    static METHOD: std::cell::RefCell<Option<String>> = const { std::cell::RefCell::new(None) };
}

thread_local! {
    /// Transient tolerance of the circuit being verified (`Spec::tran_tol`).
    static TRAN_TOL: std::cell::Cell<f64> = const { std::cell::Cell::new(TRAN_FRAC) };
}

thread_local! {
    /// `Spec::periodic_from` of the circuit being verified.
    static PERIODIC_FROM: std::cell::Cell<Option<f64>> = const { std::cell::Cell::new(None) };
}

fn tran_frac() -> f64 {
    TRAN_TOL.with(|t| t.get())
}

fn opts(reltol: f64) -> SimOptions {
    let mut o = SimOptions { reltol, ..SimOptions::default() };
    if let Some(m) = METHOD.with(|m| m.borrow().clone()).and_then(|m| bs_engine::analysis::Method::from_setup(&m)) {
        o.method = m;
    }
    EXTRA.with(|e| {
        for (k, v) in e.borrow().iter() {
            match k.as_str() {
                "vntol" => o.vntol = *v,
                "abstol" => o.abstol = *v,
                "gmin" => o.gmin = *v,
                "chgtol" => o.chgtol = *v,
                "trtol" => o.trtol = *v,
                _ => {}
            }
        }
    });
    o
}

fn diags_text(d: &[bs_engine::Diag]) -> String {
    d.iter().filter(|x| x.is_error()).map(|x| format!("{}: {}", x.code, x.message)).collect::<Vec<_>>().join(" | ")
}

fn ng_text(e: &bs_ngspice::NgError) -> String {
    // ngspice refusing a run for memory is the machine, not the circuit: say so (D17)
    if suite::is_memory_error(&e.message) || e.log.iter().any(|l| suite::is_memory_error(l)) {
        let why = e.log.iter().find(|l| suite::is_memory_error(l)).cloned().unwrap_or_else(|| e.message.clone());
        return suite::memory_message(&why);
    }
    // the message carries ngspice's reasons; add the last log lines for context
    let n = e.log.len();
    if n == 0 {
        e.message.clone()
    } else {
        format!("{} (ngspice log, last lines: {})", e.message, e.log[n.saturating_sub(6)..].join(" | "))
    }
}

/// How many min/max buckets a stored plot keeps.
const PLOT_BUCKETS: usize = 250;

/// Run one circuit file with its sidecar spec.
pub fn verify_file(bsc: &Path) -> CircuitResult {
    let file = bsc.to_string_lossy().replace('\\', "/");
    let mut r = CircuitResult { file: file.clone(), ..Default::default() };
    let text = match std::fs::read_to_string(bsc) {
        Ok(t) => t,
        Err(e) => {
            r.error = Some(format!("Cannot read {file}: {e}."));
            return r;
        }
    };
    let sp = spec_path(bsc);
    let spec: Spec = match std::fs::read_to_string(&sp) {
        Ok(t) => match serde_json::from_str(&t) {
            Ok(s) => s,
            Err(e) => {
                r.error = Some(format!("{} is not a valid verify spec: {e}.", sp.display()));
                return r;
            }
        },
        Err(_) => {
            let c = match bs_engine::load_path(bsc) {
                Ok(c) => c,
                Err(d) => {
                    r.error = Some(format!("{file} does not load in bs-engine: {}", diags_text(&d)));
                    return r;
                }
            };
            match auto_spec(&c) {
                Ok(s) => s,
                Err(why) => {
                    r.name = c.file.name.clone();
                    r.skipped = Some(why);
                    return r;
                }
            }
        }
    };
    let mut spec = spec;
    if let Err(e) = read_reference(bsc, &mut spec) {
        r.error = Some(e);
        return r;
    }
    match bs_engine::load_path(bsc) {
        Ok(c) => {
            let vend = has_vendor(&c);
            if vend {
                VENDOR.with(|v| *v.borrow_mut() = Some((bsc.parent().map(|p| p.to_path_buf()), vendor::default_library())));
            }
            let mut res = verify_circuit(c, &spec, &file);
            VENDOR.with(|v| *v.borrow_mut() = None);
            if vend && res.error.is_none() && res.analyses.iter().all(|a| a.error.is_none()) {
                // vendor model in ngspice vs our behavioural equivalent: approximate, never PASS / FAIL
                // transient error (% of range) when there is a transient, else AC magnitude error as %
                let tran = res.analyses.iter().filter(|a| a.kind == "tran").flat_map(|a| a.signals.iter()).filter(|s| !s.max_abs.is_nan() && s.unit == "V").map(|s| 100.0 * s.secondary).fold(f64::NAN, f64::max);
                let ac = res.analyses.iter().filter(|a| a.kind == "ac").flat_map(|a| a.signals.iter()).filter(|s| !s.max_abs.is_nan()).map(|s| 100.0 * (10f64.powf(s.max_abs / 20.0) - 1.0)).fold(f64::NAN, f64::max);
                // an op-only circuit: the worst relative node-voltage error (it was left out, so a vendor divider 50 % off
                // read APPROX 0.00 %, HO2)
                let op = res.analyses.iter().filter(|a| a.kind == "op").flat_map(|a| a.signals.iter()).filter(|s| !s.max_abs.is_nan() && s.unit == "V").map(|s| 100.0 * s.secondary).fold(f64::NAN, f64::max);
                let compared = res.analyses.iter().flat_map(|a| a.signals.iter()).any(|s| !s.max_abs.is_nan());
                if !compared {
                    // nothing was compared (the op was not comparable and nothing else ran): a SKIP with the reason,
                    // never a perfect APPROX 0.00 % (the D20 rule: 0 measured is not a pass)
                    res.skipped = Some(format!("vendor model: nothing was compared with ngspice{}", if res.note.is_empty() { String::new() } else { format!(" ({})", res.note) }));
                    return res;
                }
                let worst = if tran.is_finite() { tran } else if ac.is_finite() { ac } else if op.is_finite() { op } else { 0.0 };
                // the means' floor: 1 % of the circuit's largest level (Steady::with_floor), and the details say so
                let top = res.analyses.iter().filter(|a| a.kind == "tran").flat_map(|a| a.signals.iter()).filter_map(|s| s.steady.as_ref()).map(|st| st.mean_ref.abs()).fold(0.0f64, f64::max);
                for sg in res.analyses.iter_mut().filter(|a| a.kind == "tran").flat_map(|a| a.signals.iter_mut()) {
                    if let Some(st) = sg.steady.as_mut() {
                        st.with_floor(0.01 * top);
                        if let Some(i) = sg.detail.find(" | steady state over the last quarter") {
                            sg.detail.truncate(i);
                        }
                        sg.detail = format!("{} | {}", sg.detail, st.detail());
                    }
                }
                // a switching circuit (a signal with a switching frequency in the reference): the steady-state figures, as
                // LV-VS1 reads these circuits. The pointwise figure there measures edge timing and the start (bs-engine
                // starts from its operating point, ngspice from 0 V when it has none), about 100 % for a converter that agrees
                let steady: Vec<(&str, &periodic::Steady)> =
                    res.analyses.iter().filter(|a| a.kind == "tran").flat_map(|a| a.signals.iter()).filter(|s| s.unit == "V").filter_map(|s| s.steady.as_ref().map(|st| (s.name.as_str(), st))).collect();
                if steady.iter().any(|(_, st)| st.freq_ref.is_some()) {
                    let (name, st) = steady.iter().copied().fold(("", None::<&periodic::Steady>), |b, (n, st)| if b.1.is_none_or(|w| st.worst() > w.worst()) { (n, Some(st)) } else { b });
                    let st = st.expect("a steady figure");
                    let w = st.worst();
                    let what = if st.freq_pct.is_some_and(|f| f >= w) {
                        format!("switching frequency {w:.2} %")
                    } else if st.duty_pts.is_some_and(|d| d >= w) {
                        format!("duty {w:.2} points")
                    } else {
                        format!("mean {w:.2} % of its level or range")
                    };
                    let freqs: Vec<String> = steady.iter().filter_map(|(n, s)| s.freq_pct.map(|f| format!("{n} {f:.2} %"))).collect();
                    res.approximate = Some(w);
                    res.approximate_basis = format!(
                        "steady state over the last quarter (means, switching frequency and duty): worst {name} {what}, switching frequency of {}, pointwise worst {} % of range",
                        freqs.join(", "),
                        if tran.is_finite() { format!("{tran:.1}") } else { "-".into() }
                    );
                } else {
                    res.approximate = Some(worst);
                    res.approximate_basis = if tran.is_finite() || ac.is_finite() { "pointwise".into() } else { "op".into() };
                }
                res.approximate_pointwise = Some(worst);
            }
            res
        }
        Err(d) => {
            let _ = text;
            let tag = if spec.bug.is_empty() { String::new() } else { format!(" [{}]", spec.bug) };
            r.error = Some(format!("{file} does not load in bs-engine: {}{tag}", diags_text(&d)));
            r
        }
    }
}

/// Read the sidecar's `referenceNetlist` (relative to the circuit's folder) into `spec.reference_text`. No-op without one.
pub fn read_reference(bsc: &Path, spec: &mut Spec) -> Result<(), String> {
    let Some(rn) = spec.reference_netlist.clone() else { return Ok(()) };
    let rp = bsc.parent().map(|d| d.join(&rn)).unwrap_or_else(|| PathBuf::from(&rn));
    let t = std::fs::read_to_string(&rp).map_err(|e| format!("Cannot read the reference netlist {}: {e}.", rp.display()))?;
    spec.reference_text = Some(t);
    Ok(())
}

/// Run one circuit (JSON text) with a spec. `file` is only used in messages.
pub fn verify_text(text: &str, spec: &Spec, file: &str) -> CircuitResult {
    match bs_engine::load(text) {
        Ok(c) => verify_circuit(c, spec, file),
        Err(d) => CircuitResult { file: file.to_string(), note: spec.note.clone(), error: Some(format!("{file} does not load in bs-engine: {}", diags_text(&d))), ..Default::default() },
    }
}

/// An ngspice op error that says ngspice found no DC solution (its iteration limit, gmin and source stepping, the
/// transient op), the one op failure of a vendor model that is "not comparable". ngspice missing, a model file not found
/// or a deck ngspice refuses is not that: before, every "ngspice op failed" was called "no DC operating point" and, in a
/// circuit with only an op, left nothing compared and an APPROX 0.00 % (HO2).
fn no_dc_solution(e: &str) -> bool {
    let l = e.to_ascii_lowercase();
    l.starts_with("ngspice op failed")
        && ["iteration limit", "gmin stepping failed", "source stepping failed", "transient op failed", "no convergence", "timestep too small"].iter().any(|w| l.contains(w))
}

/// Run one netlisted circuit with a spec (hierarchical circuits: load with `bs_engine::load_path`).
pub fn verify_circuit(c: Circuit, spec: &Spec, file: &str) -> CircuitResult {
    let mut r = CircuitResult { file: file.to_string(), note: spec.note.clone(), ..Default::default() };
    r.name = if c.file.name.is_empty() { file.to_string() } else { c.file.name.clone() };
    let mut devs: Vec<String> = c.parts.iter().map(|p| p.kind.clone()).filter(|k| k != "gnd").collect();
    devs.sort();
    devs.dedup();
    r.devices = devs;
    r.netlist = bs_engine::export::to_spice(&c);
    let reltol = spec.reltol.unwrap_or(SUITE_RELTOL);
    EXTRA.with(|e| *e.borrow_mut() = spec.options.iter().map(|(k, v)| (k.clone(), *v)).collect());
    TRAN_TOL.with(|t| t.set(spec.tran_tol.unwrap_or(TRAN_FRAC)));
    PERIODIC_FROM.with(|p| p.set(spec.periodic_from));
    METHOD.with(|m| *m.borrow_mut() = spec.method.clone().or_else(|| std::env::var("BSPICE_VERIFY_METHOD").ok()).filter(|m| !m.is_empty() && m != "trap"));
    NOISE_TOL.with(|t| t.set(spec.noise_tol.unwrap_or(1e-3)));
    let mode = spec.reference.clone().unwrap_or_else(|| if spec.reference_netlist.is_some() { "netlist".into() } else { "ngspice".into() });
    match mode.as_str() {
        "ngspice" | "expect" => {}
        "netlist" => match &spec.reference_text {
            Some(t) => REF_DECK.with(|d| *d.borrow_mut() = Some(suite::reference_body(t))),
            None => {
                r.error = Some(format!("{file}: reference netlist needs referenceNetlist, the file of the hand-written ngspice netlist."));
                return r;
            }
        },
        m => {
            r.error = Some(format!("{file}: reference {m} is not one of ngspice, netlist, expect."));
            return r;
        }
    }
    if mode == "netlist" {
        r.netlist = REF_DECK.with(|d| d.borrow().clone()).unwrap_or_default();
    }
    // parts the exporter leaves out cannot be compared with ngspice: say so (SKIP) instead of failing on the missing
    // physics (D19); their sidecar takes "reference": "expect"
    if mode == "ngspice" && !has_vendor(&c) {
        let missing = suite::not_exported(&r.netlist);
        if !missing.is_empty() {
            r.skipped = Some(format!("no ngspice export for {}: check these parts with closed forms (\"reference\": \"expect\" in the .verify.json) (D19)", missing.join(", ")));
            return r;
        }
    }
    let mut nth: std::collections::HashMap<&'static str, usize> = std::collections::HashMap::new();
    for a in &spec.analyses {
        let k = nth.entry(a.kind()).or_insert(0);
        let n = *k;
        *k += 1;
        let has_expect = spec.expect.iter().any(|e| e.analysis.eq_ignore_ascii_case(a.kind()) && e.nth == n);
        if mode == "expect" {
            // no ngspice export: the engine's result against the closed forms only
            let t0 = Instant::now();
            let run = suite::run_engine(&c, a, &opts(reltol));
            let mut ar = AnalysisResult { kind: a.kind().into(), label: a.label(), ours_ms: t0.elapsed().as_secs_f64() * 1e3, ours_points: 1, ..Default::default() };
            ar.signals = suite::expects_for(&c, &spec.expect, a.kind(), n, &run);
            ar.note = "closed-form checks on bs-engine's result (no ngspice reference for these parts)".into();
            if let Err(e) = &run {
                ar.error = Some(format!("bs-engine {} failed: {e}", a.kind()));
            } else if ar.signals.is_empty() {
                ar.error = Some(format!("{file} {}: no expect check reads this analysis.", a.label()));
            }
            ar.pass = ar.error.is_none() && ar.signals.iter().all(|s| s.pass);
            r.analyses.push(ar);
            continue;
        }
        let mut ar = run_analysis(&c, a, reltol, reltol, &spec.signals);
        // a vendor model without a DC operating point in ngspice (a controller's oscillator and latch): Simulate's .op
        // fails the same way, even with its convergence aids, so there is nothing to compare with. Not comparable, not
        // a failure (the owner's rule for verify), and the circuit's other analyses still count
        if vendor_run_ctx() && matches!(a, AnalysisSpec::Op { .. }) && ar.error.as_deref().is_some_and(no_dc_solution) {
            let why = format!("op not comparable: ngspice finds no DC operating point of the vendor model, and Simulate's .op stops the same way ({})", ar.error.as_deref().unwrap_or("").chars().take(160).collect::<String>());
            r.note = if r.note.is_empty() { why } else { format!("{}. {why}", r.note) };
            continue;
        }
        // ngspice gives up on some switching circuits at the suite's tight reltol ("Timestep too small" a few ns after a
        // gate edge, whatever the options): the circuit is then compared at the next looser reltol it completes at,
        // for both simulators, and the analysis says so
        let mut reltol = reltol;
        if matches!(a, AnalysisSpec::Tran { .. }) && spec.reltol.is_none() && ngspice_stalled(&ar) {
            for rt in STALL_LADDER {
                let r2 = run_analysis(&c, a, rt, rt, &spec.signals);
                if r2.error.is_none() || !ngspice_stalled(&r2) {
                    let first = ar.error.clone().unwrap_or_default();
                    ar = r2;
                    reltol = rt;
                    ar.note = format!(
                        "ngspice stops at the suite reltol {SUITE_RELTOL:e} ({}); both simulators were run at reltol {rt:e}",
                        first.split(" | ").next().unwrap_or("").trim_start_matches("ngspice tran failed: ngspice simulation failed: ")
                    );
                    break;
                }
            }
        }
        // a vendor circuit is measured as approximate (the stand-in against the vendor model), never PASS / FAIL: the
        // finer reference re-runs only explain a FAIL, and on the mains examples they cost minutes of ngspice
        if ar.error.is_none() && !vendor_run_ctx() && ar.signals.iter().any(|s| !s.pass) {
            match a {
                AnalysisSpec::Tran { stop, max_step, .. } => with_refine_limit(&mut ar, |ar| refine_tran(&c, *stop, *max_step, reltol, ar)),
                AnalysisSpec::Op { .. } | AnalysisSpec::Dc { .. } => with_refine_limit(&mut ar, |ar| refine_static(&c, a, reltol, &spec.signals, ar)),
                AnalysisSpec::Ac { .. } | AnalysisSpec::Noise { .. } => {}
            }
        }
        if has_expect {
            let run = suite::run_engine(&c, a, &opts(reltol));
            ar.signals.extend(suite::expects_for(&c, &spec.expect, a.kind(), n, &run));
        }
        apply_known_differences(spec, a.kind(), &mut ar);
        ar.pass = ar.error.is_none() && !ar.signals.is_empty() && ar.signals.iter().all(|s| s.pass);
        if ar.error.is_none() && ar.signals.is_empty() {
            ar.error = Some(format!("{file} {}: no signal could be matched between bs-engine and ngspice.", a.label()));
        }
        r.analyses.push(ar);
    }
    REF_DECK.with(|d| *d.borrow_mut() = None);
    r.pass = r.error.is_none() && !r.analyses.is_empty() && r.analyses.iter().all(|a| a.pass);
    // a circuit kept failing for a known bug names it in every failing row
    if !r.pass && !spec.bug.is_empty() {
        let tag = format!(" [{}]", spec.bug);
        if let Some(e) = r.error.as_mut() {
            e.push_str(&tag);
        }
        for a in r.analyses.iter_mut() {
            if let Some(e) = a.error.as_mut() {
                e.push_str(&tag);
            }
            for sg in a.signals.iter_mut().filter(|s| !s.pass && !s.detail.contains(&tag)) {
                sg.detail.push_str(&tag);
            }
        }
    }
    r
}

thread_local! {
    /// `Spec::noise_tol` of the circuit being verified.
    static NOISE_TOL: std::cell::Cell<f64> = const { std::cell::Cell::new(1e-3) };
}

/// Default signals left out because no element of the deck is on their net (D25), for the analysis note.
fn note_dropped(ar: &mut AnalysisResult, dropped: &[String]) {
    if dropped.is_empty() {
        return;
    }
    let d = format!("not compared, no element on the net in the reference deck: {}", dropped.join(", "));
    ar.note = if ar.note.is_empty() { d } else { format!("{}; {d}", ar.note) };
}

/// A default signal ngspice has no vector for: element-less net in the deck (D25), or, with a hand-written reference
/// netlist, a net that netlist does not model.
fn droppable(defaults: bool, nn: &str, nodes: &std::collections::HashSet<String>) -> bool {
    defaults && (REF_DECK.with(|d| d.borrow().is_some()) || suite::elementless(nn, nodes))
}

/// A signal listed in the sidecar's `knownDifferences` that failed the comparison with ngspice passes when its error
/// is within the listed bound (reference "known": `PASS!`); beyond the bound it still fails, and says so.
fn apply_known_differences(spec: &Spec, kind: &str, ar: &mut AnalysisResult) {
    let label = ar.label.clone();
    for sg in ar.signals.iter_mut().filter(|s| !s.pass && !s.max_abs.is_nan()) {
        let Some(k) = spec.known_differences.iter().find(|k| k.analysis.eq_ignore_ascii_case(kind) && k.signal.eq_ignore_ascii_case(&sg.name) && (k.when.is_empty() || label.contains(&k.when))) else { continue };
        if sg.max_abs <= k.bound {
            sg.pass = true;
            sg.reference = "known".into();
            sg.diagnosis = format!("known difference, ngspice is wrong here (bound {}): {}", fmt(k.bound, &sg.unit), k.why);
        } else {
            sg.diagnosis = format!("beyond the known difference of this signal (bound {}): {}", fmt(k.bound, &sg.unit), k.why);
        }
    }
}

/// Looser reltols tried, in order, when ngspice cannot finish a transient at the suite reltol.
const STALL_LADDER: [f64; 3] = [1e-5, 1e-4, 1e-3];

/// ngspice's own "Timestep too small" failure of the transient (not ours, not a netlist error).
fn ngspice_stalled(ar: &AnalysisResult) -> bool {
    ar.error.as_deref().map(|e| e.starts_with("ngspice tran failed") && e.contains("Timestep too small")).unwrap_or(false)
}

fn options_line(reltol: f64) -> String {
    let mut l = format!(".options reltol={reltol:e}");
    match METHOD.with(|m| m.borrow().clone()).as_deref() {
        Some("gear") => l.push_str(" method=gear"),
        Some("be") | Some("euler") => l.push_str(" method=gear maxord=1"),
        _ => {}
    }
    EXTRA.with(|e| {
        for (k, v) in e.borrow().iter() {
            l.push_str(&format!(" {k}={v:e}"));
        }
    });
    l
}

/// Our run (`ours`, on this thread) and the ngspice reference of `deck` side by side: they are independent, so a
/// circuit costs the longer of the two instead of their sum. One after the other when the Threads setting is 1, or
/// without a deck (ngspice is then not run). Returns (ours, its ms, ngspice's result, its ms).
type NgRun = Result<bs_ngspice::NgWaves, bs_ngspice::NgError>;
fn side_by_side<T>(ours: impl FnOnce() -> T, deck: Option<&str>) -> (T, f64, Option<NgRun>, f64) {
    let ms = |t: Instant| t.elapsed().as_secs_f64() * 1e3;
    // read on this thread: ngspice may run on another one
    let vendor = VENDOR.with(|v| v.borrow().is_some());
    let note = std::sync::Mutex::new(None::<String>);
    let ng = |d: &str| {
        let t1 = Instant::now();
        let r = if vendor {
            let (r, n) = run_vendor_ngspice(d);
            *note.lock().unwrap_or_else(|e| e.into_inner()) = n;
            r
        } else {
            suite::run_ngspice_cached(d)
        };
        (r, ms(t1))
    };
    let out = side_by_side_run(ours, deck, ng);
    if let Some(n) = note.into_inner().unwrap_or_else(|e| e.into_inner()) {
        NG_NOTE.with(|x| *x.borrow_mut() = Some(n));
    }
    out
}

thread_local! {
    /// What the ngspice run of a vendor circuit needed beyond the first try (for the analysis note).
    static NG_NOTE: std::cell::RefCell<Option<String>> = const { std::cell::RefCell::new(None) };
}

/// ngspice on a vendor circuit's deck, retried as Simulate retries it (bs_models::accurate::simulate_accurate): a
/// transient whose DC operating point ngspice cannot find starts again from 0 V (`uic`, like a power-up), and a run that
/// still stops on convergence runs once more with Simulate's convergence aids (`aided_card`). The vendor model is the
/// reference here, so verify compares with what Simulate shows. Returns the result and what the run needed.
fn run_vendor_ngspice(deck: &str) -> (NgRun, Option<String>) {
    use bs_models::accurate::{aided_card, convergence_failure};
    let first = suite::run_ngspice_cached(deck);
    let Err(e) = &first else { return (first, None) };
    let lines: Vec<&str> = deck.lines().collect();
    let is_card = |l: &&str| matches!(l.split_whitespace().next().unwrap_or("").to_ascii_lowercase().as_str(), ".op" | ".tran" | ".ac" | ".dc");
    let Some(k) = lines.iter().rposition(is_card) else { return (first, None) };
    let (head, card, tail) = (lines[..k].join("\n"), lines[k].trim_end(), lines[k + 1..].join("\n"));
    let mut errs = vec![e.clone()];
    let op_failed = |x: &bs_ngspice::NgError| format!("{} {}", x.message, x.log.join(" ")).to_ascii_lowercase().contains("operating point");
    if card.starts_with(".tran") && !card.ends_with(" uic") && op_failed(e) {
        match suite::run_ngspice_cached(&format!("{head}\n{card} uic\n{tail}\n")) {
            Ok(w) => return (Ok(w), Some("ngspice found no DC operating point of the vendor model, so its transient started from 0 V (uic), as Simulate does. bs-engine starts from its operating point".into())),
            Err(e2) => errs.push(e2),
        }
    }
    let fails: Vec<_> = errs.iter().filter_map(convergence_failure).collect();
    let Some((aided, words)) = aided_card(card, &fails) else { return (first, None) };
    match suite::run_ngspice_cached(&format!("{head}\n{aided}\n{tail}\n")) {
        Ok(w) => (Ok(w), Some(format!("ngspice stopped on the first run, so it ran again with Simulate's convergence aids: {}", words.join(", ")))),
        Err(mut e3) => {
            e3.message = format!("{} (also with Simulate's convergence aids: {})", e3.message.trim_end_matches('.'), words.join(", "));
            (Err(e3), None)
        }
    }
}

fn side_by_side_run<T>(ours: impl FnOnce() -> T, deck: Option<&str>, ng: impl Fn(&str) -> (NgRun, f64) + Sync) -> (T, f64, Option<NgRun>, f64) {
    let ms = |t: Instant| t.elapsed().as_secs_f64() * 1e3;
    let Some(d) = deck else {
        let t0 = Instant::now();
        let r = ours();
        return (r, ms(t0), None, 0.0);
    };
    if bs_engine::threads::get() <= 1 || cfg!(target_arch = "wasm32") {
        let t0 = Instant::now();
        let r = ours();
        let ours_ms = ms(t0);
        let (n, ng_ms) = ng(d);
        return (r, ours_ms, Some(n), ng_ms);
    }
    std::thread::scope(|s| {
        let h = s.spawn(|| ng(d));
        let t0 = Instant::now();
        let r = ours();
        let ours_ms = ms(t0);
        let (n, ng_ms) = h.join().unwrap_or_else(|_| {
            (Err(bs_ngspice::NgError { code: "NG_RUN", message: "The ngspice thread panicked.".into(), fix: "Run with --threads 1 and report the circuit.".into(), log: vec![] }), 0.0)
        });
        (r, ours_ms, Some(n), ng_ms)
    })
}

fn run_analysis(c: &Circuit, a: &AnalysisSpec, reltol: f64, ng_reltol: f64, default_sig: &[String]) -> AnalysisResult {
    NG_NOTE.with(|x| *x.borrow_mut() = None);
    let mut ar = run_analysis_inner(c, a, reltol, ng_reltol, default_sig);
    if let Some(n) = NG_NOTE.with(|x| x.borrow_mut().take()) {
        ar.note = if ar.note.is_empty() { n } else { format!("{}. {n}", ar.note) };
    }
    ar
}

fn run_analysis_inner(c: &Circuit, a: &AnalysisSpec, reltol: f64, ng_reltol: f64, default_sig: &[String]) -> AnalysisResult {
    let mut ar = AnalysisResult { kind: a.kind().into(), label: a.label(), ..Default::default() };
    let o = opts(reltol);
    let opt_line = options_line(ng_reltol);
    let wanted: Vec<String> = if !a.signals().is_empty() { a.signals().to_vec() } else { default_sig.to_vec() };
    match a {
        AnalysisSpec::Op { .. } => {
            let deck = deck(c, None, &[&opt_line, ".op"]);
            let (ours, ours_ms, ng, ng_ms) = side_by_side(|| analysis::op_with(c, &o), deck.as_deref().ok());
            ar.ours_ms = ours_ms;
            let ours = match ours {
                Ok(v) => v,
                Err(d) => {
                    ar.error = Some(format!("bs-engine op failed: {}", diags_text(&d)));
                    return ar;
                }
            };
            if let Err(e) = deck {
                ar.error = Some(format!("vendor export failed: {e}"));
                return ar;
            }
            ar.ng_ms = ng_ms;
            let ng = match ng.expect("ngspice ran") {
                Ok(v) => v,
                Err(e) => {
                    ar.error = Some(format!("ngspice op failed: {}", ng_text(&e)));
                    return ar;
                }
            };
            ar.ours_points = 1;
            ar.ng_points = 1;
            // our values by series name
            let mut vals: Vec<(String, f64, &str)> = vec![];
            for n in 1..c.nets.len() {
                vals.push((format!("V({})", c.nets[n].name), ours.node_v[n], "V"));
            }
            for (pi, p) in c.parts.iter().enumerate() {
                if p.pins.len() == 2 && p.kind != "gnd" {
                    vals.push((format!("I({})", p.id), ours.pin_i[pi][0], "A"));
                } else if p.kind == "xfmr" {
                    vals.push((format!("I({}.p1)", p.id), ours.pin_i[pi][0], "A"));
                    vals.push((format!("I({}.s1)", p.id), ours.pin_i[pi][2], "A"));
                } else if p.kind == "xfmr_wdg" {
                    for (name, k, _) in bs_engine::devices::xfmr_wdg::winding_start_sections(p) {
                        vals.push((format!("I({}.{name})", p.id), ours.pin_i[pi][k], "A"));
                    }
                }
            }
            let names: Vec<String> = vals.iter().map(|v| v.0.clone()).collect();
            let defaults = wanted.is_empty();
            let nodes = deck.as_ref().map(|d| suite::deck_nodes(d)).unwrap_or_default();
            let mut dropped: Vec<String> = vec![];
            let wanted = if wanted.is_empty() { default_signals(c, &names) } else { wanted };
            for w in &wanted {
                let Some((_, ov, unit)) = vals.iter().find(|v| &v.0 == w) else {
                    ar.signals.push(missing(w, "bs-engine has no such signal"));
                    continue;
                };
                let Some(nn) = ng_name(c, w) else {
                    ar.signals.push(missing(w, "no ngspice vector maps to it"));
                    continue;
                };
                let Some(ns) = ng.get(&nn) else {
                    if droppable(defaults, &nn, &nodes) {
                        dropped.push(w.clone());
                        continue;
                    }
                    ar.signals.push(missing(w, &format!("ngspice has no vector {nn}")));
                    continue;
                };
                let rv = ns.values.first().copied().unwrap_or(f64::NAN);
                let err = (ov - rv).abs();
                let rel = err / rv.abs().max(f64::MIN_POSITIVE);
                let abs_tol = if *unit == "V" { OP_ABS_V } else { OP_ABS_I };
                let pass = err <= abs_tol || rel <= OP_REL;
                ar.signals.push(SignalResult {
                    name: w.clone(),
                    unit: unit.to_string(),
                    max_abs: err,
                    secondary: rel,
                    rms: err,
                    at: 0.0,
                    ours_at: *ov,
                    ref_at: rv,
                    tol: abs_tol.max(OP_REL * rv.abs()),
                    detail: format!("ours {} vs ngspice {} (|err| {}, rel {:.2e}); tolerance {} or 1e-6 relative", fmt(*ov, unit), fmt(rv, unit), fmt(err, unit), rel, fmt(abs_tol, unit)),
                    pass,
                    diagnosis: String::new(),
                    reference: String::new(),
                    plot: None,
                    steady: None,
                });
            }
            note_dropped(&mut ar, &dropped);
        }
        AnalysisSpec::Tran { stop, max_step, .. } | AnalysisSpec::Dc { stop, step: max_step, .. } => {
            let is_tran = matches!(a, AnalysisSpec::Tran { .. });
            // the ngspice deck first, so ngspice runs beside our run (same errors, in the same order, as one after
            // the other)
            let card = match a {
                AnalysisSpec::Dc { source, start, stop, step, .. } => match c.part(source) {
                    None => Err(format!("dc sweep source {source} is not in the circuit")),
                    Some(p) => {
                        let letter = if p.kind.starts_with('i') { 'I' } else { 'V' };
                        Ok(format!(".dc {} {:e} {:e} {:e}", deck_elem(c, source, letter), start, stop, step))
                    }
                },
                _ => Ok(format!(".tran {:e} {:e} 0 {:e}{}", max_step, stop, max_step, uic(c))),
            };
            let deck = card.and_then(|card| deck(c, None, &[&opt_line, &card]).map_err(|e| format!("vendor export failed: {e}")));
            let (ours, ours_ms, ng, ng_ms) = side_by_side(
                || match a {
                    AnalysisSpec::Dc { source, start, stop, step, .. } => analysis::dc_sweep_with(c, source, *start, *stop, *step, &o),
                    _ => analysis::tran_with(c, *stop, *max_step, &o),
                },
                deck.as_deref().ok(),
            );
            ar.ours_ms = ours_ms;
            let ours = match ours {
                Ok(v) => v,
                Err(d) => {
                    ar.error = Some(format!("bs-engine {} failed: {}", a.kind(), diags_text(&d)));
                    return ar;
                }
            };
            if let Err(e) = deck {
                ar.error = Some(e);
                return ar;
            }
            ar.ng_ms = ng_ms;
            let ng = match ng.expect("ngspice ran") {
                Ok(v) => v,
                Err(e) => {
                    ar.error = Some(format!("ngspice {} failed: {}", a.kind(), ng_text(&e)));
                    return ar;
                }
            };
            ar.ours_points = ours.t.len();
            ar.ng_points = ng.x.len();
            // comparison grid: union of both simulators' points (default), or ngspice's own accepted
            // points only (`--grid ngspice`: ngspice values are exact there, only ours is interpolated)
            let grid = if is_tran && GRID_NGSPICE.with(|g| g.get()) {
                let mut g: Vec<f64> = ng.x.clone();
                g.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
                g.dedup();
                g
            } else {
                union_grid(&ours.t, &ng.x)
            };
            if grid.len() < 2 {
                ar.error = Some(format!(
                    "{} produced {} points in bs-engine and {} in ngspice over a common range of {} points; nothing to compare (check the sweep direction / stop time).",
                    a.label(),
                    ours.t.len(),
                    ng.x.len(),
                    grid.len()
                ));
                return ar;
            }
            let names: Vec<String> = ours.series.iter().map(|s| s.name.clone()).collect();
            let defaults = wanted.is_empty();
            let nodes = deck.as_ref().map(|d| suite::deck_nodes(d)).unwrap_or_default();
            let mut dropped: Vec<String> = vec![];
            let wanted = if wanted.is_empty() { default_signals(c, &names) } else { wanted };
            // ngspice dc sweeps can run downward; sort its scale
            let (ngx, ng_perm) = sorted_with_perm(&ng.x);
            // a free-running oscillator: the phase reference is the first signal that is a clean periodic wave in both simulators
            let phase = if is_tran {
                PERIODIC_FROM.with(|p| p.get()).and_then(|from| {
                    wanted.iter().find_map(|w| {
                        let os = ours.get(w)?;
                        let ns = ng.get(&ng_name(c, w)?)?;
                        let ngy: Vec<f64> = ng_perm.iter().map(|&i| ns.values[i]).collect();
                        let yo: Vec<f64> = grid.iter().map(|&x| interp(&ours.t, &os.values, x)).collect();
                        let yr: Vec<f64> = grid.iter().map(|&x| interp(&ngx, &ngy, x)).collect();
                        periodic::pilot(&grid, &yo, &yr, from)
                    })
                })
            } else {
                None
            };
            for w in &wanted {
                let Some(os) = ours.get(w) else {
                    ar.signals.push(missing(w, "bs-engine has no such signal"));
                    continue;
                };
                let Some(nn) = ng_name(c, w) else {
                    ar.signals.push(missing(w, "no ngspice vector maps to it"));
                    continue;
                };
                let Some(ns) = ng.get(&nn) else {
                    if droppable(defaults, &nn, &nodes) {
                        dropped.push(w.clone());
                        continue;
                    }
                    ar.signals.push(missing(w, &format!("ngspice has no vector {nn}")));
                    continue;
                };
                let ngy: Vec<f64> = ng_perm.iter().map(|&i| ns.values[i]).collect();
                let yo: Vec<f64> = grid.iter().map(|&x| interp(&ours.t, &os.values, x)).collect();
                let yr: Vec<f64> = grid.iter().map(|&x| interp(&ngx, &ngy, x)).collect();
                let st = stats(&grid, &yo, &yr);
                let unit = if os.unit == "A" { "A" } else { "V" };
                let abs_floor = if unit == "V" { OP_ABS_V } else { OP_ABS_I };
                let tol;
                let (detail, mut pass): (String, bool);
                let mut edge: Option<EdgeCheck> = None;
                let mut periodic: Option<periodic::Periodic> = None;
                if is_tran {
                    tol = (tran_frac() * st.range).max(abs_floor.max(OP_REL * st.max_ref));
                    let pointwise = st.max_abs <= tol;
                    edge = if pointwise { None } else { edge_check(c, *stop, &ours.t, &os.values, &ngx, &ngy, tol) };
                    pass = pointwise || edge.as_ref().map(|e| e.pass).unwrap_or(false);
                    if !pass {
                        if let Some(from) = PERIODIC_FROM.with(|p| p.get()) {
                            periodic = periodic::check(&grid, &yo, &yr, from, abs_floor.max(OP_REL * st.max_ref), phase.as_ref());
                            pass = periodic.as_ref().map(|p| p.pass).unwrap_or(false);
                        }
                    }
                    detail = format!(
                        "max |err| {} at t = {} (ours {}, ngspice {}), {:.4} % of range {} (flat signals: of the op-tolerance floor / 0.1 %); tolerance {}",
                        fmt(st.max_abs, unit),
                        bs_engine::diag::eng(st.at, "s"),
                        fmt(st.ours_at, unit),
                        fmt(st.ref_at, unit),
                        100.0 * st.max_abs * tran_frac() / tol,
                        fmt(st.range, unit),
                        fmt(tol, unit)
                    );
                } else {
                    // dc sweep: every point is an operating point
                    let mut worst_ratio = 0.0f64;
                    for i in 0..grid.len() {
                        let t = abs_floor.max(OP_REL * yr[i].abs());
                        worst_ratio = worst_ratio.max((yo[i] - yr[i]).abs() / t);
                    }
                    tol = abs_floor.max(OP_REL * st.ref_at.abs());
                    pass = worst_ratio <= 1.0;
                    detail = format!(
                        "max |err| {} at {} = {} (ours {}, ngspice {}); tolerance per point {} or 1e-6 relative (worst point uses {:.2}x of it)",
                        fmt(st.max_abs, unit),
                        ours.x_name,
                        st.at,
                        fmt(st.ours_at, unit),
                        fmt(st.ref_at, unit),
                        fmt(abs_floor, unit),
                        worst_ratio
                    );
                }
                let err: Vec<f64> = yo.iter().zip(yr.iter()).map(|(a, b)| a - b).collect();
                let _ = err;
                // a vendor model against its stand-in: the steady-state figures, on each simulator's own points
                let steady = if is_tran && vendor_run_ctx() && unit == "V" { periodic::steady(&ours.t, &os.values, &ngx, &ngy, *stop, abs_floor.max(1e-3)) } else { None };
                let (dx, dy) = decimate(&grid, &[&yo, &yr], PLOT_BUCKETS);
                ar.signals.push(SignalResult {
                    name: w.clone(),
                    unit: unit.into(),
                    max_abs: st.max_abs,
                    // fraction of the effective range (the range, or the flat-signal floor tol / 0.1 %)
                    secondary: if is_tran { st.max_abs * tran_frac() / tol } else { st.max_abs / st.range.max(f64::MIN_POSITIVE) },
                    rms: st.rms,
                    at: st.at,
                    ours_at: st.ours_at,
                    ref_at: st.ref_at,
                    tol,
                    detail: {
                        let mut d = match &edge {
                            Some(e) => format!("{detail} | edge-aware: {}", e.detail),
                            None => detail,
                        };
                        if let Some(p) = &periodic {
                            d = format!("{d} | {}", p.detail);
                        }
                        if let Some(st) = &steady {
                            d = format!("{d} | {}", st.detail());
                        }
                        d
                    },
                    pass,
                    diagnosis: String::new(),
                    reference: if periodic.as_ref().map(|p| p.pass).unwrap_or(false) {
                        "periodic".into()
                    } else if edge.as_ref().map(|e| e.pass).unwrap_or(false) {
                        "edge".into()
                    } else {
                        String::new()
                    },
                    plot: Some(PlotData { x: dx, ours: dy[0].clone(), ngspice: dy[1].clone(), ..Default::default() }),
                    steady,
                });
            }
            note_dropped(&mut ar, &dropped);
        }
        AnalysisSpec::Ac { source, fstart, fstop, ppd, .. } => {
            let card = format!(".ac dec {ppd} {fstart:e} {fstop:e}");
            let deck = deck(c, Some(source), &[&opt_line, &card]);
            let (ours, ours_ms, ng, ng_ms) = side_by_side(|| analysis::ac_with(c, source, *fstart, *fstop, *ppd, &o), deck.as_deref().ok());
            ar.ours_ms = ours_ms;
            let ours = match ours {
                Ok(v) => v,
                Err(d) => {
                    ar.error = Some(format!("bs-engine ac failed: {}", diags_text(&d)));
                    return ar;
                }
            };
            if let Err(e) = deck {
                ar.error = Some(format!("vendor export failed: {e}"));
                return ar;
            }
            ar.ng_ms = ng_ms;
            let ng = match ng.expect("ngspice ran") {
                Ok(v) => v,
                Err(e) => {
                    ar.error = Some(format!("ngspice ac failed: {}", ng_text(&e)));
                    return ar;
                }
            };
            ar.ours_points = ours.f.len();
            ar.ng_points = ng.x.len();
            let names: Vec<String> = ours.series.iter().map(|s| s.name.clone()).collect();
            let defaults = wanted.is_empty();
            let nodes = deck.as_ref().map(|d| suite::deck_nodes(d)).unwrap_or_default();
            let mut dropped: Vec<String> = vec![];
            let wanted: Vec<String> = if wanted.is_empty() { default_signals(c, &names) } else { wanted.into_iter().filter(|w| w.starts_with("V(")).collect() };
            // largest AC magnitude of any node: the absolute floor is 160 dB below it
            let global_max = ng
                .series
                .iter()
                .filter(|s| s.unit == "V")
                .flat_map(|s| {
                    let im = s.imag.clone().unwrap_or_else(|| vec![0.0; s.values.len()]);
                    s.values.iter().zip(im).map(|(re, im)| (re * re + im * im).sqrt()).collect::<Vec<_>>()
                })
                .fold(0.0f64, f64::max);
            let abs_floor_db = 20.0 * (global_max * AC_FLOOR_REL).max(1e-300).log10();
            let same_grid = ours.f.len() == ng.x.len() && ours.f.iter().zip(ng.x.iter()).all(|(a, b)| (a - b).abs() <= 1e-9 * b.abs());
            for w in &wanted {
                let Some(os) = ours.get(w) else {
                    ar.signals.push(missing(w, "bs-engine has no such signal"));
                    continue;
                };
                let Some(nn) = ng_name(c, w) else {
                    ar.signals.push(missing(w, "no ngspice vector maps to it"));
                    continue;
                };
                let Some(ns) = ng.get(&nn) else {
                    if droppable(defaults, &nn, &nodes) {
                        dropped.push(w.clone());
                        continue;
                    }
                    ar.signals.push(missing(w, &format!("ngspice has no vector {nn}")));
                    continue;
                };
                let im = ns.imag.clone().unwrap_or_else(|| vec![0.0; ns.values.len()]);
                let ng_mag: Vec<f64> = ns.values.iter().zip(im.iter()).map(|(re, im)| (re * re + im * im).sqrt()).collect();
                let ng_db: Vec<f64> = ng_mag.iter().map(|m| 20.0 * m.max(1e-300).log10()).collect();
                let ng_ph: Vec<f64> = ns.values.iter().zip(im.iter()).map(|(re, im)| im.atan2(*re).to_degrees()).collect();
                let (f, odb, oph, rdb, rph): (Vec<f64>, Vec<f64>, Vec<f64>, Vec<f64>, Vec<f64>) = if same_grid {
                    (ours.f.clone(), os.mag_db.clone(), os.phase_deg.clone(), ng_db.clone(), ng_ph.clone())
                } else {
                    let lo: Vec<f64> = ours.f.iter().map(|x| x.log10()).collect();
                    let lr: Vec<f64> = ng.x.iter().map(|x| x.log10()).collect();
                    let g = union_grid(&lo, &lr);
                    let uo = unwrap(&os.phase_deg);
                    let ur = unwrap(&ng_ph);
                    (
                        g.iter().map(|x| 10f64.powf(*x)).collect(),
                        g.iter().map(|&x| interp(&lo, &os.mag_db, x)).collect(),
                        g.iter().map(|&x| interp(&lo, &uo, x)).collect(),
                        g.iter().map(|&x| interp(&lr, &ng_db, x)).collect(),
                        g.iter().map(|&x| interp(&lr, &ur, x)).collect(),
                    )
                };
                let max_db_ref = rdb.iter().cloned().fold(f64::NEG_INFINITY, f64::max);
                let floor_db = (max_db_ref + 20.0 * AC_FLOOR_REL.log10()).max(abs_floor_db);
                let ours_above = (0..f.len()).filter(|&i| rdb[i] < floor_db && odb[i] >= floor_db + 20.0).map(|i| f[i]).next();
                let (mut md, mut mp, mut at, mut oa, mut ra, mut acc, mut cnt) = (0.0f64, 0.0f64, f.first().copied().unwrap_or(0.0), 0.0, 0.0, 0.0, 0usize);
                for i in 0..f.len() {
                    if rdb[i] < floor_db {
                        continue;
                    }
                    let d = (odb[i] - rdb[i]).abs();
                    let p = wrap_deg(oph[i] - rph[i]).abs();
                    let d = if d.is_nan() { f64::INFINITY } else { d };
                    if d > md {
                        md = d;
                        at = f[i];
                        oa = odb[i];
                        ra = rdb[i];
                    }
                    mp = mp.max(if p.is_nan() { f64::INFINITY } else { p });
                    acc += d * d;
                    cnt += 1;
                }
                let mut pass = md <= AC_DB && mp <= AC_DEG;
                let mut extra = String::new();
                if let Some(fa) = ours_above {
                    pass = false;
                    extra = format!(
                        "; at {} ngspice is below the floor ({:.1} dB) but ours is 20 dB or more above it",
                        bs_engine::diag::eng(fa, "Hz"),
                        floor_db
                    );
                } else if cnt == 0 {
                    extra = format!("; no AC signal at this node in either simulator (all points below {floor_db:.1} dB)");
                }
                ar.signals.push(SignalResult {
                    name: w.clone(),
                    unit: "dB".into(),
                    max_abs: md,
                    secondary: mp,
                    rms: if cnt > 0 { (acc / cnt as f64).sqrt() } else { 0.0 },
                    at,
                    ours_at: oa,
                    ref_at: ra,
                    tol: AC_DB,
                    detail: format!(
                        "max |d mag| {:.2e} dB at {} (ours {:.6} dB, ngspice {:.6} dB), max |d phase| {:.2e} deg; tolerance 0.01 dB, 0.1 deg ({} of {} points above the floor, 160 dB below the signal and the largest node)",
                        md,
                        bs_engine::diag::eng(at, "Hz"),
                        oa,
                        ra,
                        mp,
                        cnt,
                        f.len()
                    ) + extra.as_str(),
                    pass,
                    diagnosis: String::new(),
                    reference: String::new(),
                    plot: Some(PlotData { x: f, ours: odb, ngspice: rdb, ours_phase: oph, ngspice_phase: rph }),
                    steady: None,
                });
            }
            note_dropped(&mut ar, &dropped);
        }
        AnalysisSpec::Noise { output, source, fstart, fstop, ppd, .. } => run_noise(c, &mut ar, &o, &opt_line, output, source, *fstart, *fstop, *ppd),
    }
    ar
}

/// Noise: the engine's output noise density and total against ngspice `.noise` on the same deck.
#[allow(clippy::too_many_arguments)]
fn run_noise(c: &Circuit, ar: &mut AnalysisResult, o: &SimOptions, opt_line: &str, output: &str, source: &str, fstart: f64, fstop: f64, ppd: u32) {
    let t0 = Instant::now();
    let ours = match bs_engine::noise::noise(c, output, source, fstart, fstop, ppd, o) {
        Ok(r) => r,
        Err(d) => {
            ar.error = Some(format!("bs-engine noise failed: {}", diags_text(&d)));
            return;
        }
    };
    ar.ours_ms = t0.elapsed().as_secs_f64() * 1e3;
    let in_ref = REF_DECK.with(|d| d.borrow().is_some());
    let node = |n: &str| -> Option<String> {
        if in_ref {
            Some(n.to_ascii_lowercase())
        } else {
            bs_engine::noise::net_index(c, n).map(|k| bs_engine::export::spice_net_name(c, k))
        }
    };
    let (on, oref) = bs_engine::noise::split_output(output);
    let Some(out) = node(&on) else {
        ar.error = Some(format!("noise output {output} is not a net of the circuit"));
        return;
    };
    let v = match oref.as_deref().and_then(|r| if r == "0" { None } else { node(r) }) {
        Some(r) => format!("v({out},{r})"),
        None => format!("v({out})"),
    };
    let letter = c.part(source).map(|p| if p.kind.starts_with('i') { 'I' } else { 'V' }).unwrap_or('V');
    let card = format!(".noise {v} {} dec {ppd} {fstart:e} {fstop:e}", deck_elem(c, source, letter));
    let d = match deck(c, Some(source), &[opt_line, &card]) {
        Ok(d) => d,
        Err(e) => {
            ar.error = Some(format!("vendor export failed: {e}"));
            return;
        }
    };
    let t1 = Instant::now();
    let (f, ng_on, ng_total) = match suite::ng_noise(&d) {
        Ok(x) => x,
        Err(e) => {
            ar.error = Some(format!("ngspice noise failed: {e}"));
            return;
        }
    };
    ar.ng_ms = t1.elapsed().as_secs_f64() * 1e3;
    ar.ours_points = ours.f.len();
    ar.ng_points = f.len();
    let tol = NOISE_TOL.with(|t| t.get());
    if f.len() != ours.f.len() {
        ar.error = Some(format!("noise: ngspice gave {} frequency points, bs-engine {}", f.len(), ours.f.len()));
        return;
    }
    let (mut worst, mut at, mut oa, mut ra, mut wabs) = (-1.0f64, 0.0, 0.0, 0.0, 0.0f64);
    for i in 0..f.len() {
        if ng_on[i] <= 0.0 {
            continue;
        }
        let e = (ours.onoise[i] - ng_on[i]).abs() / ng_on[i];
        if e > worst || e.is_nan() {
            worst = if e.is_nan() { f64::INFINITY } else { e };
            at = f[i];
            oa = ours.onoise[i];
            ra = ng_on[i];
            wabs = (ours.onoise[i] - ng_on[i]).abs();
        }
    }
    if worst < 0.0 {
        ar.error = Some("noise: ngspice gave no point with output noise above zero".into());
        return;
    }
    let row = |name: &str, max_abs: f64, rel: f64, at: f64, o: f64, r: f64, detail: String| SignalResult {
        name: name.into(),
        unit: "V".into(),
        max_abs,
        secondary: rel,
        rms: max_abs,
        at,
        ours_at: o,
        ref_at: r,
        tol: tol * r.abs(),
        detail,
        pass: rel <= tol,
        diagnosis: String::new(),
        reference: String::new(),
        plot: None,
        steady: None,
    };
    ar.signals.push(row(
        "onoise",
        wabs,
        worst,
        at,
        oa,
        ra,
        format!("output noise density: worst rel err {worst:.2e} at {} (ours {oa:.6e}, ngspice {ra:.6e} V/rtHz); tolerance {tol:e} relative", bs_engine::diag::eng(at, "Hz")),
    ));
    let et = (ours.onoise_total - ng_total).abs() / ng_total.abs().max(f64::MIN_POSITIVE);
    ar.signals.push(row(
        "onoise_total",
        (ours.onoise_total - ng_total).abs(),
        et,
        0.0,
        ours.onoise_total,
        ng_total,
        format!("integrated output noise: ours {} vs ngspice {} (rel {et:.2e}); tolerance {tol:e} relative", fmt(ours.onoise_total, "V"), fmt(ng_total, "V")),
    ));
}

/// Result of the edge-aware transient comparison.
#[derive(Clone, Debug)]
pub struct EdgeCheck {
    pub pass: bool,
    pub detail: String,
}

/// Corner times of the circuit's pulse / PWL sources up to `stop` (the engines' breakpoints).
pub fn source_breakpoints(c: &Circuit, stop: f64) -> Vec<f64> {
    let mut v = vec![0.0, stop];
    for p in &c.parts {
        match p.kind.as_str() {
            "vpulse" => {
                let (d, r, f, w, per) = (p.num("delay", 0.0), p.num("rise", 1e-9), p.num("fall", 1e-9), p.num("width", 5e-6), p.num("period", 1e-5));
                if per <= 0.0 {
                    continue;
                }
                let mut k = 0.0;
                while d + k * per < stop && v.len() < 200_000 {
                    let t0 = d + k * per;
                    for t in [t0, t0 + r, t0 + r + w, t0 + r + w + f] {
                        if t > 0.0 && t < stop {
                            v.push(t);
                        }
                    }
                    k += 1.0;
                }
            }
            "vpwl" => {
                if let Some(a) = p.p.get("points").and_then(|x| x.as_array()) {
                    for pt in a {
                        if let Some(t) = pt.get(0).and_then(|x| x.as_f64()) {
                            if t > 0.0 && t < stop {
                                v.push(t);
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }
    v.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    v.dedup_by(|a, b| (*a - *b).abs() <= 1e-15 * stop.max(1e-30));
    v
}

/// Integral of y over [a, b] on a signal's own grid (trapezoid; the window ends are interpolated,
/// interior points are the simulator's accepted points).
fn integral_on(x: &[f64], y: &[f64], a: f64, b: f64) -> f64 {
    let n = x.len().min(y.len());
    if n < 2 || b <= a {
        return 0.0;
    }
    let mut pts: Vec<(f64, f64)> = vec![(a, interp(x, y, a))];
    let k0 = x.partition_point(|&t| t <= a);
    let k1 = x.partition_point(|&t| t < b);
    for k in k0..k1.min(n) {
        pts.push((x[k], y[k]));
    }
    pts.push((b, interp(x, y, b)));
    pts.windows(2).map(|w| 0.5 * (w[0].1 + w[1].1) * (w[1].0 - w[0].0)).sum()
}

/// Edge-aware comparison: between consecutive source corners, compare the window integral
/// (charge for a current, volt-seconds for a voltage) and the settled value just before the next
/// corner, each simulator on its own accepted points. Interpolation between differently placed points
/// at fast edges does not enter. Pass: every window integral within 0.1 % of the largest window
/// integral magnitude (or tol x window length) and every settled value within the pointwise tolerance.
pub fn edge_check(c: &Circuit, stop: f64, xo: &[f64], yo: &[f64], xr: &[f64], yr: &[f64], tol: f64) -> Option<EdgeCheck> {
    let mut bps = source_breakpoints(c, stop);
    let smooth = bps.len() < 3;
    if smooth {
        // no source corners (sine drive): 200 equal windows, and the time points both simulators
        // computed stand in for the settled values
        bps = (0..=200).map(|k| stop * k as f64 / 200.0).collect();
    }
    let mut ints = vec![];
    let mut settled = vec![];
    for w in bps.windows(2) {
        let (a, b) = (w[0], w[1]);
        if b - a <= 0.0 {
            continue;
        }
        let qo = integral_on(xo, yo, a, b);
        let qr = integral_on(xr, yr, a, b);
        ints.push((a, b, qo, qr));
        // settled value: last accepted point of each side at or before b (they both land on b)
        let so = interp(xo, yo, b - 1e-12 * (b - a));
        let sr = interp(xr, yr, b - 1e-12 * (b - a));
        settled.push((b, so, sr));
    }
    let qmax = ints.iter().map(|x| x.3.abs()).fold(0.0f64, f64::max);
    let (mut wq, mut wq_at, mut wq_ratio) = (0.0f64, 0.0, 0.0f64);
    for &(a, b, qo, qr) in &ints {
        let lim = (TRAN_FRAC * qmax).max(tol * (b - a));
        let r = (qo - qr).abs() / lim.max(f64::MIN_POSITIVE);
        if r > wq_ratio {
            wq_ratio = r;
            wq = (qo - qr).abs();
            wq_at = a;
        }
    }
    let (mut ws, mut ws_at) = (0.0f64, 0.0);
    let mut nshared = 0usize;
    if smooth {
        let span = stop.max(f64::MIN_POSITIVE);
        let mut k = 0usize;
        for (i, &t) in xr.iter().enumerate() {
            while k + 1 < xo.len() && xo[k] < t - 1e-12 * span {
                k += 1;
            }
            if k < xo.len() && (xo[k] - t).abs() <= 1e-12 * span {
                nshared += 1;
                let d = (yo[k] - yr[i]).abs();
                if d > ws {
                    ws = d;
                    ws_at = t;
                }
            }
        }
        // fewer than 20 coinciding points: the window integrals alone decide (labelled in the detail)
    } else {
        for &(b, so, sr) in &settled {
            if (so - sr).abs() > ws {
                ws = (so - sr).abs();
                ws_at = b;
            }
        }
    }
    let pass = wq_ratio <= 1.0 && (ws <= tol || (smooth && nshared < 20));
    Some(EdgeCheck {
        pass,
        detail: format!(
            "{} {}: worst window-integral difference {:.3e} (window at {}, {:.2}x of 0.1 % of the largest window integral), worst {} difference {:.3e} at {} (tolerance {:.3e}) -> {}",
            ints.len(),
            if smooth { "equal windows (no source corners)" } else { "windows between source corners" },
            wq,
            bs_engine::diag::eng(wq_at, "s"),
            wq_ratio,
            if smooth && nshared >= 20 {
                format!("shared-point ({nshared} time points both computed)")
            } else if smooth {
                format!("shared-point (only {nshared} coinciding time points; integrals decide)")
            } else {
                "settled-value".to_string()
            },
            ws,
            bs_engine::diag::eng(ws_at, "s"),
            tol,
            if pass { "PASS~ (pointwise error is interpolation at edges)" } else { "fails the edge-aware check too" }
        ),
    })
}

/// Seconds the diagnostic re-runs of a failing analysis (reltol 1e-10 reference, finer-step reference) may take
/// before they are stopped; `BSPICE_VERIFY_REFINE_TIMEOUT` (seconds) overrides it. ngspice at reltol 1e-10 does not
/// finish on some behavioural decks (CH: `opa1` dc), and a diagnosis is not worth a hung run.
pub const REFINE_LIMIT_S: f64 = 60.0;

/// Run a diagnostic re-run with a wall-clock limit. The ngspice runs inside are a cancellable job; when the limit
/// passes they are cancelled, the re-run ends with whatever it had, and the failing signals say why they have no
/// diagnosis. The failure itself (the comparison at the suite tolerance) is unchanged.
fn with_refine_limit(ar: &mut AnalysisResult, f: impl FnOnce(&mut AnalysisResult)) {
    let limit = std::env::var("BSPICE_VERIFY_REFINE_TIMEOUT").ok().and_then(|v| v.trim().parse::<f64>().ok()).filter(|v| *v > 0.0).unwrap_or(REFINE_LIMIT_S);
    with_limit(ar, limit, f);
}

fn with_limit(ar: &mut AnalysisResult, limit: f64, f: impl FnOnce(&mut AnalysisResult)) {
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::Arc;
    static GROUP: AtomicU64 = AtomicU64::new(0x7265_6669_0000);
    let group = GROUP.fetch_add(1, Ordering::SeqCst);
    let done = Arc::new(AtomicBool::new(false));
    let fired = Arc::new(AtomicBool::new(false));
    let dog = {
        let (done, fired) = (done.clone(), fired.clone());
        std::thread::spawn(move || {
            let t0 = Instant::now();
            while !done.load(Ordering::SeqCst) {
                if t0.elapsed().as_secs_f64() >= limit {
                    fired.store(true, Ordering::SeqCst);
                    bs_ngspice::cancel_group(group);
                    return;
                }
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
        })
    };
    bs_ngspice::scoped(Some(group), || f(ar));
    done.store(true, Ordering::SeqCst);
    let _ = dog.join();
    if fired.load(Ordering::SeqCst) {
        for sg in ar.signals.iter_mut().filter(|s| !s.pass) {
            sg.diagnosis = format!("no diagnosis: the reference re-run (reltol 1e-10 or finer step) was stopped after {limit:.0} s; the failure above is as measured at the suite tolerance");
        }
    }
}

/// ngspice reltol of the "converged" reference used when an op / dc signal fails.
pub const CONVERGED_RELTOL: f64 = 1e-10;

/// For failing op / dc signals: rerun ngspice with reltol 1e-10. When ours is within tolerance of
/// that converged ngspice answer while ngspice at the suite reltol is not, the mismatch is
/// ngspice's own Newton stopping error: the signal passes against the converged reference and says
/// so. Otherwise the diagnosis line tells which side is off.
fn refine_static(c: &Circuit, a: &AnalysisSpec, reltol: f64, sig: &[String], ar: &mut AnalysisResult) {
    let conv = run_analysis(c, a, reltol, CONVERGED_RELTOL, sig);
    if conv.error.is_some() {
        return;
    }
    for sg in ar.signals.iter_mut().filter(|s| !s.pass && !s.max_abs.is_nan()) {
        let Some(cs) = conv.signals.iter().find(|x| x.name == sg.name) else { continue };
        let floor = if sg.unit == "A" { OP_ABS_I } else { OP_ABS_V };
        // ngspice at the suite reltol vs converged ngspice
        let ng_self = match (&sg.plot, &cs.plot) {
            (Some(p), Some(q)) if p.ngspice.len() == q.ngspice.len() => p
                .ngspice
                .iter()
                .zip(q.ngspice.iter())
                .map(|(x, y)| (x - y).abs() / floor.max(OP_REL * y.abs()))
                .fold(0.0, f64::max),
            _ => (sg.ref_at - cs.ref_at).abs() / floor.max(OP_REL * cs.ref_at.abs()),
        };
        let ours_ratio = match &cs.plot {
            Some(q) => q.ours.iter().zip(q.ngspice.iter()).map(|(x, y)| (x - y).abs() / floor.max(OP_REL * y.abs())).fold(0.0, f64::max),
            None => cs.max_abs / floor.max(OP_REL * cs.ref_at.abs()),
        };
        let d = format!(
            "against ngspice at reltol {:e}: ours max err {} ({:.2}x tolerance); ngspice at reltol {:e} is itself {:.2}x tolerance away from it",
            CONVERGED_RELTOL,
            fmt(cs.max_abs, &sg.unit),
            ours_ratio,
            reltol,
            ng_self
        );
        if ours_ratio <= 1.0 && ng_self > 1.0 {
            sg.pass = true;
            sg.reference = "converged".into();
            sg.diagnosis = d + " -> PASS against the converged reference (the mismatch is ngspice's Newton stopping error)";
        } else if ours_ratio > 1.0 {
            sg.diagnosis = d + " -> ours differs from the converged ngspice answer: a model or equation difference";
        } else {
            sg.diagnosis = d;
        }
    }
}

/// For failing transient signals: rerun ngspice with a 20x smaller max step (and reltol / 100) as a
/// reference and say which simulator is closer to it, so a finding names the right side.
fn refine_tran(c: &Circuit, stop: f64, max_step: f64, reltol: f64, ar: &mut AnalysisResult) {
    // 20x finer than the example's step; 10x or 5x when 20x would pass the limit of a million points (flyback: 10 ms at 50 ns)
    let factor = [20.0, 10.0, 5.0].into_iter().find(|f| stop / (max_step / f) <= 1e6).unwrap_or(20.0);
    let fine_step = max_step / factor;
    let fine_rel = (reltol / 100.0).max(1e-12);
    if stop / fine_step > 1e6 {
        for sg in ar.signals.iter_mut().filter(|s| !s.pass) {
            sg.diagnosis = format!(
                "no fine-reference diagnosis: a 20x finer run would need {:.1e} points (limit 1e6); rerun this circuit with a shorter stop time to diagnose",
                stop / fine_step
            );
        }
        return;
    }
    let deck = |ms: f64, rt: f64| deck(c, None, &[&options_line(rt), &format!(".tran {:e} {:e} 0 {:e}{}", ms, stop, ms, uic(c))]).unwrap_or_default();
    // the reference: try reltol / 100 first, then the suite reltol with the fine step
    let mut fine_rel = fine_rel;
    let fine = match suite::run_ngspice_cached(&deck(fine_step, fine_rel)) {
        Ok(f) => Ok(f),
        Err(_) => {
            fine_rel = reltol;
            suite::run_ngspice_cached(&deck(fine_step, reltol))
        }
    };
    let (fine, ng, ours) = match (fine, suite::run_ngspice_cached(&deck(max_step, reltol)), analysis::tran_with(c, stop, max_step, &opts(reltol))) {
        (Ok(f), Ok(n), Ok(o)) => (f, n, o),
        (f, n, o) => {
            let why = match (f, n, o) {
                (Err(e), _, _) => format!("the fine ngspice reference failed: {}", ng_text(&e)),
                (_, Err(e), _) => format!("ngspice rerun failed: {}", ng_text(&e)),
                (_, _, Err(d)) => format!("bs-engine rerun failed: {}", diags_text(&d)),
                _ => String::new(),
            };
            for sg in ar.signals.iter_mut().filter(|s| !s.pass) {
                sg.diagnosis = format!("no fine-reference diagnosis: {why}");
            }
            return;
        }
    };
    let ours_fine = analysis::tran_with(c, stop, fine_step, &opts(fine_rel)).ok();
    for sg in ar.signals.iter_mut().filter(|s| !s.pass) {
        let (Some(nn), Some(os)) = (ng_name(c, &sg.name), ours.get(&sg.name)) else { continue };
        let (Some(fs), Some(ns)) = (fine.get(&nn), ng.get(&nn)) else { continue };
        let g = union_grid(&union_grid(&ours.t, &ng.x), &fine.x);
        let yf: Vec<f64> = g.iter().map(|&x| interp(&fine.x, &fs.values, x)).collect();
        let yo: Vec<f64> = g.iter().map(|&x| interp(&ours.t, &os.values, x)).collect();
        let yn: Vec<f64> = g.iter().map(|&x| interp(&ng.x, &ns.values, x)).collect();
        let so = stats(&g, &yo, &yf);
        let sn = stats(&g, &yn, &yf);
        // ours interpolated onto ngspice's own time points (ngspice values exact), and the error at
        // time points both simulators computed (breakpoints): separates interpolation from the solution
        let on_ng = ng.x.iter().zip(ns.values.iter()).map(|(&t, &v)| (interp(&ours.t, &os.values, t) - v).abs()).fold(0.0f64, f64::max);
        let span = stop.max(f64::MIN_POSITIVE);
        let mut shared = 0.0f64;
        let mut nshared = 0usize;
        let mut k = 0usize;
        for (i, &t) in ng.x.iter().enumerate() {
            while k + 1 < ours.t.len() && ours.t[k] < t - 1e-12 * span {
                k += 1;
            }
            if (ours.t[k] - t).abs() <= 1e-12 * span {
                shared = shared.max((os.values[k] - ns.values[i]).abs());
                nshared += 1;
            }
        }
        let mut d = format!(
            "on ngspice's own time points: {}; at the {} time points both computed: {}; ",
            fmt(on_ng, &sg.unit),
            nshared,
            fmt(shared, &sg.unit)
        );
        d += &format!(
            "against ngspice with max step {} and reltol {:e}: ours max err {} at {}, ngspice max err {} at {}",
            bs_engine::diag::eng(fine_step, "s"),
            fine_rel,
            fmt(so.max_abs, &sg.unit),
            bs_engine::diag::eng(so.at, "s"),
            fmt(sn.max_abs, &sg.unit),
            bs_engine::diag::eng(sn.at, "s")
        );
        if let Some(of) = &ours_fine {
            if let Some(ofs) = of.get(&sg.name) {
                let yof: Vec<f64> = g.iter().map(|&x| interp(&of.t, &ofs.values, x)).collect();
                let sof = stats(&g, &yof, &yf);
                d.push_str(&format!("; ours at the fine settings: max err {} at {}", fmt(sof.max_abs, &sg.unit), bs_engine::diag::eng(sof.at, "s")));
            }
        }
        d.push_str(if so.max_abs > 2.0 * sn.max_abs {
            " -> ours is the less accurate side"
        } else if sn.max_abs > 2.0 * so.max_abs {
            " -> ngspice is the less accurate side at these settings"
        } else {
            " -> both are similarly far from the reference"
        });
        // The point-by-point mismatch at the example's step is the step's own sampling error when
        //  (a) ours is within the tolerance of the fine reference and ngspice is not (ngspice is the less accurate side), or
        //  (b) ours at the fine settings is within the tolerance of ngspice at the fine settings and ours is not the less
        //      accurate side at the example's step: both simulators agree once the step resolves the waveform.
        // Never applied to a signal whose fine runs still differ by more than the tolerance (a model difference).
        let ours_fine_err = ours_fine.as_ref().and_then(|of| {
            let ofs = of.get(&sg.name)?;
            let yof: Vec<f64> = g.iter().map(|&x| interp(&of.t, &ofs.values, x)).collect();
            Some(stats(&g, &yof, &yf).max_abs)
        });
        let fine_ok = ours_fine_err.map(|e| e <= sg.tol).unwrap_or(false);
        if so.max_abs <= sg.tol && sn.max_abs > sg.tol {
            sg.pass = true;
            sg.reference = "fine".into();
            d.push_str(&format!(
                " -> PASS against the fine reference: ours is within the tolerance {} of ngspice at max step {}; the mismatch at the example's step is ngspice's step error",
                fmt(sg.tol, &sg.unit),
                bs_engine::diag::eng(fine_step, "s")
            ));
        } else if fine_ok && so.max_abs <= 2.0 * sn.max_abs {
            sg.pass = true;
            sg.reference = "fine".into();
            d.push_str(&format!(
                " -> PASS against the fine reference: at max step {} ours agrees with ngspice within the tolerance {} (the mismatch at the example's step is sampling error shared by both)",
                bs_engine::diag::eng(fine_step, "s"),
                fmt(sg.tol, &sg.unit)
            ));
        }
        sg.diagnosis = d;
    }
}

/// ` uic` when a capacitor or inductor has an initial condition: without it ngspice ignores `IC=`.
/// (bs-engine's own `ic` semantics: verification finding F9.)
fn uic(c: &Circuit) -> &'static str {
    if c.parts.iter().any(|p| matches!(p.kind.as_str(), "cap" | "ind") && p.has("ic")) {
        " uic"
    } else {
        ""
    }
}

fn sorted_with_perm(x: &[f64]) -> (Vec<f64>, Vec<usize>) {
    let mut idx: Vec<usize> = (0..x.len()).collect();
    idx.sort_by(|&a, &b| x[a].partial_cmp(&x[b]).unwrap_or(std::cmp::Ordering::Equal));
    (idx.iter().map(|&i| x[i]).collect(), idx)
}

fn unwrap(ph: &[f64]) -> Vec<f64> {
    let mut out = Vec::with_capacity(ph.len());
    let mut off = 0.0;
    for (i, &p) in ph.iter().enumerate() {
        if i > 0 {
            let d = p + off - out[i - 1];
            if d > 180.0 {
                off -= 360.0;
            } else if d < -180.0 {
                off += 360.0;
            }
        }
        out.push(p + off);
    }
    out
}

fn missing(name: &str, why: &str) -> SignalResult {
    SignalResult { name: name.into(), detail: format!("{name}: {why}"), pass: false, max_abs: f64::NAN, ..Default::default() }
}

/// Engineering format with unit ("1.234 mV").
pub fn fmt(x: f64, unit: &str) -> String {
    if !x.is_finite() {
        return format!("{x} {unit}");
    }
    let a = x.abs();
    if a == 0.0 {
        return format!("0 {unit}");
    }
    let (s, p) = if a >= 1e9 {
        (1e-9, "G")
    } else if a >= 1e6 {
        (1e-6, "M")
    } else if a >= 1e3 {
        (1e-3, "k")
    } else if a >= 1.0 {
        (1.0, "")
    } else if a >= 1e-3 {
        (1e3, "m")
    } else if a >= 1e-6 {
        (1e6, "u")
    } else if a >= 1e-9 {
        (1e9, "n")
    } else if a >= 1e-12 {
        (1e12, "p")
    } else if a >= 1e-15 {
        (1e15, "f")
    } else {
        return format!("{x:.3e} {unit}");
    };
    format!("{:.4} {p}{unit}", x * s)
}

/// Summary over many circuit results.
#[derive(Clone, Debug, Default, Serialize)]
pub struct Summary {
    pub circuits: usize,
    pub circuits_pass: usize,
    pub analyses: usize,
    pub analyses_pass: usize,
    pub signals: usize,
    pub signals_pass: usize,
    /// Per device type: (type, circuits, circuits passing, worst tran error fraction of range, worst op abs V, worst ac dB)
    pub by_device: Vec<DeviceSummary>,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct DeviceSummary {
    pub device: String,
    pub class: String,
    pub circuits: usize,
    pub circuits_pass: usize,
    pub analyses: usize,
    pub analyses_pass: usize,
    /// Worst op error (V).
    pub op_max_v: f64,
    /// Worst tran error as fraction of range.
    pub tran_max_frac: f64,
    /// Worst AC magnitude error (dB) and phase (deg).
    pub ac_max_db: f64,
    pub ac_max_deg: f64,
    /// Worst dc-sweep error (V).
    pub dc_max_v: f64,
}

pub fn summarize(rs: &[CircuitResult]) -> Summary {
    let rs: Vec<&CircuitResult> = rs.iter().filter(|r| r.skipped.is_none() && r.approximate.is_none()).collect();
    let rs = &rs[..];
    let mut s = Summary { circuits: rs.len(), ..Default::default() };
    let mut devs: Vec<String> = rs.iter().flat_map(|r| r.devices.iter().cloned()).collect();
    devs.sort();
    devs.dedup();
    for r in rs {
        if r.pass {
            s.circuits_pass += 1;
        }
        for a in &r.analyses {
            s.analyses += 1;
            if a.pass {
                s.analyses_pass += 1;
            }
            s.signals += a.signals.len();
            s.signals_pass += a.signals.iter().filter(|x| x.pass).count();
        }
    }
    for d in devs {
        let mut ds = DeviceSummary { device: d.clone(), class: device_class(&d).into(), ..Default::default() };
        for r in rs.iter().filter(|r| r.devices.contains(&d)).copied() {
            ds.circuits += 1;
            if r.pass {
                ds.circuits_pass += 1;
            }
            for a in &r.analyses {
                ds.analyses += 1;
                if a.pass {
                    ds.analyses_pass += 1;
                }
                for sg in &a.signals {
                    let m = if sg.max_abs.is_nan() { f64::INFINITY } else { sg.max_abs };
                    match a.kind.as_str() {
                        "op" if sg.unit == "V" => ds.op_max_v = ds.op_max_v.max(m),
                        "tran" => ds.tran_max_frac = ds.tran_max_frac.max(if sg.max_abs.is_nan() { f64::INFINITY } else { sg.secondary }),
                        "ac" => {
                            ds.ac_max_db = ds.ac_max_db.max(m);
                            ds.ac_max_deg = ds.ac_max_deg.max(sg.secondary);
                        }
                        "dc" if sg.unit == "V" => ds.dc_max_v = ds.dc_max_v.max(m),
                        _ => {}
                    }
                }
            }
        }
        s.by_device.push(ds);
    }
    s
}

/// What an APPROX circuit's figure is: the steady-state figures of a switching circuit with the pointwise figure beside
/// them, or the pointwise figure alone.
pub fn approx_text(r: &CircuitResult) -> String {
    let a = r.approximate.unwrap_or(f64::NAN);
    if r.approximate_basis.starts_with("steady") {
        format!("{a:.2} %, {}", r.approximate_basis)
    } else if r.approximate_basis == "op" {
        format!("worst {a:.2} % relative error of the op node voltages")
    } else {
        format!("worst {a:.2} % of range (pointwise)")
    }
}

/// Plain-text table: circuit, analysis, signal, max err, tolerance, PASS/FAIL.
pub fn text_table(rs: &[CircuitResult], failures_only: bool) -> String {
    let mut rows: Vec<[String; 6]> = vec![["circuit".into(), "analysis".into(), "signal".into(), "max err".into(), "tolerance".into(), "result".into()]];
    for r in rs {
        let cname = Path::new(&r.file).file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
        if let Some(a) = r.approximate {
            if !failures_only {
                // the analysis the figure comes from (tran, else AC, else op), not "tran" for every circuit
                let kind = ["tran", "ac", "op"].into_iter().find(|k| r.analyses.iter().any(|x| x.kind == *k)).unwrap_or("-");
                rows.push([cname.clone(), kind.into(), "-".into(), format!("vendor model (ngspice) vs behavioural equivalent: {}", approx_text(r)), "-".into(), format!("APPROX ±{a:.1} %")]);
            }
            continue;
        }
        if let Some(why) = &r.skipped {
            if !failures_only {
                rows.push([cname.clone(), "-".into(), "-".into(), why.clone(), "-".into(), "SKIP".into()]);
            }
            continue;
        }
        if let Some(e) = &r.error {
            rows.push([cname.clone(), "-".into(), "-".into(), e.clone(), "-".into(), "FAIL".into()]);
            continue;
        }
        for a in &r.analyses {
            if let Some(e) = &a.error {
                rows.push([cname.clone(), a.kind.clone(), "-".into(), e.clone(), "-".into(), "FAIL".into()]);
                continue;
            }
            for sg in &a.signals {
                if failures_only && sg.pass {
                    continue;
                }
                let (err, tol) = err_tol_text(&a.kind, sg);
                let word = match (sg.pass, bug_tag(&sg.detail)) {
                    (false, Some(t)) => format!("FAIL {t}"),
                    _ => result_word(sg).into(),
                };
                rows.push([cname.clone(), a.kind.clone(), sg.name.clone(), err, tol, word]);
            }
        }
    }
    let mut w = [0usize; 6];
    for row in &rows {
        for (i, c) in row.iter().enumerate() {
            if i != 3 || c.len() < 60 {
                w[i] = w[i].max(c.chars().count());
            }
        }
    }
    let mut out = String::new();
    for row in &rows {
        for (i, c) in row.iter().enumerate() {
            out.push_str(c);
            if i < 5 {
                let pad = w[i].saturating_sub(c.chars().count()) + 2;
                out.push_str(&" ".repeat(pad));
            }
        }
        out.push('\n');
    }
    out
}

/// The known-bug tag a failing row ends with (`... [D07]`), if any.
pub fn bug_tag(detail: &str) -> Option<&str> {
    let d = detail.trim_end();
    let i = d.rfind(" [")?;
    let t = &d[i + 1..];
    (t.ends_with(']') && t.len() > 2 && !t[1..t.len() - 1].contains(' ')).then_some(t)
}

/// "PASS", "PASS*" (against the converged ngspice reference) or "FAIL".
pub fn result_word(sg: &SignalResult) -> &'static str {
    match (sg.pass, sg.reference.as_str()) {
        (true, "converged") => "PASS*",
        (true, "edge") => "PASS~",
        (true, "fine") => "PASS^",
        (true, "periodic") => "PASS#",
        (true, "known") => "PASS!",
        (true, _) => "PASS",
        _ => "FAIL",
    }
}

/// Short error / tolerance strings for tables.
pub fn err_tol_text(kind: &str, sg: &SignalResult) -> (String, String) {
    if sg.max_abs.is_nan() {
        return (sg.detail.clone(), "-".into());
    }
    if sg.reference == "expect" {
        return (format!("{} ({:.1e} rel)", fmt(sg.max_abs, &sg.unit), sg.secondary), format!("{} (closed form)", fmt(sg.tol, &sg.unit)));
    }
    match kind {
        "op" => (format!("{} ({:.1e} rel)", fmt(sg.max_abs, &sg.unit), sg.secondary), format!("{} or 1e-6 rel", fmt(if sg.unit == "V" { OP_ABS_V } else { OP_ABS_I }, &sg.unit))),
        "tran" => (format!("{} ({:.4} %)", fmt(sg.max_abs, &sg.unit), 100.0 * sg.secondary), format!("{} ({} %)", fmt(sg.tol, &sg.unit), if sg.max_abs > 0.0 && sg.secondary > 0.0 { format!("{:.3}", 100.0 * sg.secondary * sg.tol / sg.max_abs).trim_end_matches('0').trim_end_matches('.').to_string() } else { "0.1".into() })),
        "dc" => (fmt(sg.max_abs, &sg.unit), format!("{} or 1e-6 rel/pt", fmt(if sg.unit == "V" { OP_ABS_V } else { OP_ABS_I }, &sg.unit))),
        "ac" => (format!("{:.2e} dB / {:.2e} deg", sg.max_abs, sg.secondary), "0.01 dB / 0.1 deg".into()),
        _ => (fmt(sg.max_abs, &sg.unit), fmt(sg.tol, &sg.unit)),
    }
}

/// Versions for reports.
pub fn versions() -> (String, String) {
    let ours = format!("bs-engine {}", env!("CARGO_PKG_VERSION"));
    let ng = match bs_ngspice::find_library() {
        Some(p) => {
            let ver = p.parent().map(|d| d.join("VERSION.txt")).and_then(|f| std::fs::read_to_string(f).ok()).and_then(|s| s.split_whitespace().next().map(|w| w.to_string())).unwrap_or_default();
            if ver.is_empty() {
                format!("ngspice ({})", p.display())
            } else {
                ver
            }
        }
        None => "ngspice not found".into(),
    };
    (ours, ng)
}

/// SPICE number with suffix ("10n", "4.7k", "1meg", "2e-3"); NaN if unreadable.
pub fn si(s: &str) -> f64 {
    let l = s.trim().to_ascii_lowercase();
    let split = l.find(|c: char| !(c.is_ascii_digit() || c == '.' || c == '-' || c == '+' || c == 'e')).unwrap_or(l.len());
    // "1e7" keeps the e; "1meg" splits at m
    let (num, suf) = l.split_at(split);
    let mult = if suf.starts_with("meg") {
        1e6
    } else {
        match suf.chars().next() {
            Some('f') => 1e-15,
            Some('p') => 1e-12,
            Some('n') => 1e-9,
            Some('u') => 1e-6,
            Some('m') => 1e-3,
            Some('k') => 1e3,
            Some('g') => 1e9,
            Some('t') => 1e12,
            _ => 1.0,
        }
    };
    num.parse::<f64>().map(|v| v * mult).unwrap_or(f64::NAN)
}

/// Repository root: the first ancestor of the working directory (or the executable) that holds
/// `examples/`, `crates/` and `Cargo.toml`.
pub fn repo_root() -> Option<PathBuf> {
    let mut c: Vec<PathBuf> = vec![];
    if let Ok(d) = std::env::current_dir() {
        c.extend(d.ancestors().map(|p| p.to_path_buf()));
    }
    if let Ok(e) = std::env::current_exe() {
        c.extend(e.ancestors().map(|p| p.to_path_buf()));
    }
    c.into_iter().find(|p| p.join("examples").is_dir() && p.join("crates").is_dir() && p.join("Cargo.toml").is_file())
}

#[cfg(test)]
mod known_difference_tests {
    use super::*;

    fn failing(name: &str, err: f64) -> SignalResult {
        SignalResult { name: name.into(), unit: "V".into(), max_abs: err, pass: false, ..Default::default() }
    }

    fn spec() -> Spec {
        Spec {
            known_differences: vec![KnownDifference { analysis: "dc".into(), signal: "V(OUT)".into(), when: "0 .. 0.74".into(), bound: 0.04, why: "ngspice is wrong".into() }],
            ..Default::default()
        }
    }

    /// A listed signal inside its bound passes as `PASS!`; beyond the bound, in another analysis of the kind, on another
    /// signal, or in another kind of analysis it keeps failing.
    #[test]
    fn known_difference_passes_only_inside_its_bound_signal_and_window() {
        let sp = spec();
        let mk = |label: &str| AnalysisResult { label: label.into(), signals: vec![failing("V(OUT)", 0.03), failing("V(IN)", 0.03), failing("V(OUT)", 0.05)], ..Default::default() };
        let mut ar = mk("dc VIN 0 .. 0.74 step 0.02");
        apply_known_differences(&sp, "dc", &mut ar);
        assert!(ar.signals[0].pass && ar.signals[0].reference == "known" && result_word(&ar.signals[0]) == "PASS!");
        assert!(ar.signals[0].diagnosis.contains("ngspice is wrong"));
        assert!(!ar.signals[1].pass, "another signal");
        assert!(!ar.signals[2].pass && ar.signals[2].diagnosis.contains("beyond"), "beyond the bound: {}", ar.signals[2].diagnosis);
        let mut other = mk("dc VIN 0.74 .. 5 step 0.02");
        apply_known_differences(&sp, "dc", &mut other);
        assert!(other.signals.iter().all(|s| !s.pass), "another window of the sweep");
        let mut tran = mk("tran 1 us");
        apply_known_differences(&sp, "tran", &mut tran);
        assert!(tran.signals.iter().all(|s| !s.pass), "another kind");
    }

    #[test]
    fn sidecar_with_known_differences_and_method_parses() {
        let s: Spec = serde_json::from_str(r#"{"analyses":[{"type":"op"}],"method":"gear","knownDifferences":[{"analysis":"op","signal":"V(OUT)","bound":0.04,"why":"x"}]}"#).unwrap();
        assert_eq!(s.method.as_deref(), Some("gear"));
        assert_eq!(s.known_differences.len(), 1);
    }
}

#[cfg(test)]
mod refine_limit_tests {
    use super::*;

    /// A diagnostic re-run that never finishes is cancelled at the limit: the job it runs as sees the cancel, the failing
    /// signal gets the reason, and a passing one is left alone. A re-run that finishes in time is not touched.
    #[test]
    fn a_refine_rerun_that_hangs_is_cancelled_at_the_limit() {
        let sig = |n: &str, pass: bool| SignalResult { name: n.into(), unit: "V".into(), pass, diagnosis: "kept".into(), ..Default::default() };
        let mut ar = AnalysisResult { signals: vec![sig("V(A)", false), sig("V(B)", true)], ..Default::default() };
        let t0 = Instant::now();
        with_limit(&mut ar, 0.2, |_| {
            // stands for the ngspice run: it only ends when its job is cancelled
            while !bs_ngspice::job_cancelled() && t0.elapsed().as_secs_f64() < 20.0 {
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
        });
        assert!(t0.elapsed().as_secs_f64() < 5.0, "the hung re-run was not stopped: {:?}", t0.elapsed());
        assert!(ar.signals[0].diagnosis.contains("was stopped after"), "{}", ar.signals[0].diagnosis);
        assert_eq!(ar.signals[1].diagnosis, "kept");
        let mut ar2 = AnalysisResult { signals: vec![sig("V(A)", false)], ..Default::default() };
        with_limit(&mut ar2, 30.0, |a| a.signals[0].diagnosis = "refined".into());
        assert_eq!(ar2.signals[0].diagnosis, "refined");
    }
}

#[cfg(test)]
mod not_comparable_tests {
    /// HO2: only ngspice's own "no DC solution" makes a vendor op not comparable; a missing ngspice or a missing model
    /// stays an error of the analysis.
    #[test]
    fn only_a_dc_solution_ngspice_cannot_find_is_not_comparable() {
        assert!(super::no_dc_solution("ngspice op failed: ngspice simulation failed: doAnalyses: iteration limit reached | run simulation(s) aborted"));
        assert!(super::no_dc_solution("ngspice op failed: Warning: Dynamic gmin stepping failed | Warning: source stepping failed"));
        assert!(!super::no_dc_solution("ngspice op failed: ngspice.dll was not found (looked in $BSPICE_NGSPICE and vendor/ngspice/bin above the working directory and the executable)."));
        assert!(!super::no_dc_solution("ngspice op failed: U1: model file x.lib (p.lib) was not found. Looked in: here"));
        assert!(!super::no_dc_solution("bs-engine op failed: iteration limit reached"));
    }
}
