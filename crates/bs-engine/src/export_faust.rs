//! Faust DSP export of an audio circuit (`bspice export-faust`). The plan is in `proposals/faust-export/PROPOSAL.md`.
//!
//! [`interface`] finds what a Faust program of the circuit takes and gives: the input voltage sources (the AC source of
//! Setup, else the sine sources), the outputs (the voltage probes) and the controls (every pot, every parameter with a
//! `sliders` range).
//!
//! [`to_faust`] writes the `sos` method, phase 1 of the plan: the small-signal transfer from each input to each output at
//! the operating point, from the pole-zero analysis ([`crate::pz`]), as a cascade of Faust `fi.tf2s` and `fi.tf1s`
//! sections. The coefficients stay analog and Faust applies the bilinear transform at its own sample rate, prewarped at
//! each section's natural frequency, so one file runs at any sample rate. A pole or zero above `fmax` would land near
//! Nyquist and bend the top of the audio band (the bilinear transform squeezes every analog frequency below Nyquist), so
//! each one is replaced by its low-frequency value, a constant factor, and the export says what that changes at `fmax`.
//! The `sos` method freezes the controls at their value in the file. The `dk` method ([`dk`], phases 2 and 3) keeps
//! the distortion of the nonlinear parts and makes the pots and the resistors with a `sliders` range live: sliders of
//! the program, whose matrices follow them at control rate (a Woodbury update, see [`dk::Wb`]).

use crate::analysis::SimOptions;
use crate::circuit::{point_key, Circuit};
use crate::diag::{codes, Diag};
use crate::math::CrMath as _;
use crate::num::C64;
use crate::pz::{PzResult, PzRoot};

pub mod dk;
pub mod verify;
pub mod wdf;

/// Voltage sources an export takes as inputs.
pub const INPUT_KINDS: &[&str] = &["vsin", "vdc", "vpulse", "vpwl", "vfunc", "vsquare", "battery"];
/// Extension parts built from linear primitives only (docs/DEVICES_EXT.md): not listed as linearized.
const LINEAR_EXT: &[&str] = &["pot_dual", "rnet", "xfmr_multi", "attenuator", "jumper", "net_tie", "conn", "tp", "fiducial", "mhole"];
/// A pole and a zero closer than this, relative to their size, cancel: they come from a part of the circuit the output
/// does not see (the root finder polishes each root to about 1e-12, so a true pair is far closer).
pub const CANCEL_TOL: f64 = 1e-7;
/// Largest pole-zero self check (`PzResult::check`, the relative difference between the response rebuilt from the roots
/// and a direct AC solve) the export accepts.
pub const MAX_CHECK: f64 = 1e-4;
/// The default `fmax` (Hz): poles and zeros above it are replaced by their low-frequency value.
pub const DEFAULT_FMAX: f64 = 20_000.0;

/// What the export writes. Empty lists take the defaults of [`interface`].
#[derive(Clone, Debug, Default)]
pub struct FaustOpts {
    /// Input source ids, in the order of the Faust inputs.
    pub inputs: Vec<String>,
    /// Output nets (`OUT`, or `OUT,REF` for a difference), in the order of the Faust outputs.
    pub outputs: Vec<String>,
    /// Highest frequency (Hz) the model keeps poles and zeros for; 0 takes [`DEFAULT_FMAX`].
    pub fmax: f64,
    /// The circuit file's name, written in the header.
    pub source_name: Option<String>,
    /// The method: `sos`, `dk`, or the default (`dk` when the circuit has a diode, transistor or multiplier or a control
    /// the dk program makes live, else `sos`).
    pub method: Method,
    /// Sample rates of the `dk` program (it holds one set of matrices per rate); empty takes [`dk::DEFAULT_SRS`].
    pub srs: Vec<f64>,
    /// Newton iterations per sample of the `dk` program; 0 chooses them ([`dk::choose_iters`]).
    pub iters: usize,
    /// The controls the `dk` program makes live, by part id; None takes every control it can ([`live_capable`]), an
    /// empty list freezes them all.
    pub controls: Option<Vec<String>>,
    /// Oversampling of the `dk` program: K sub-steps per sample between an interpolation and a decimation filter
    /// ([`dk::os_filter`]); 0 or 1 is none.
    pub oversample: usize,
    /// The `dk` method keeps the op-amps nonlinear, clipping at their rails (a port each), instead of linearizing them.
    pub opamp_rails: bool,
    /// How the `dk` program finds the port voltages each sample.
    pub solver: PortSolver,
}

/// The port solver of the `dk` program: Newton from the last sample, or a start that Newton steps refine, read from a
/// table of the port voltage (one port voltage) or given by the Wright omega function (one diode port).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum PortSolver {
    #[default]
    Newton,
    Table,
    Omega,
}

impl PortSolver {
    pub fn parse(s: &str) -> Option<PortSolver> {
        match s.trim().to_ascii_lowercase().as_str() {
            "newton" => Some(PortSolver::Newton),
            "table" => Some(PortSolver::Table),
            "omega" => Some(PortSolver::Omega),
            _ => None,
        }
    }
}

impl FaustOpts {
    /// The options as JSON, the same keys as `bspice export-faust`'s (the WASM `exportFaust`, the MCP `export_faust`):
    /// `source` and `outputs` (a list, or a string `"V1,V2"`; `output` is taken too, as the command's `--output`), `method` (`auto`, `sos`, `dk`), `sr` (a rate or a list),
    /// `iters`, `controls` (a list of part ids, or `"none"`; absent takes every control the dk program can make live),
    /// `oversample` (K, 1 to 16), `opamps` (`linear` or `rails`), `solver` (`newton`, `table` or `omega`), `fmax`,
    /// `sourceName` (the file name for the header).
    /// Unknown keys are refused.
    pub fn from_json(v: &serde_json::Value) -> Result<FaustOpts, Vec<Diag>> {
        use serde_json::Value as V;
        let o = match v {
            V::Null => return Ok(FaustOpts::default()),
            V::Object(o) => o,
            _ => return Err(err("The Faust export options are not a JSON object.", "Pass an object such as {\"method\": \"dk\"}.")),
        };
        for k in o.keys() {
            if !["source", "outputs", "output", "method", "sr", "iters", "controls", "oversample", "opamps", "solver", "fmax", "sourceName", "out"].contains(&k.as_str()) {
                return Err(err(format!("`{k}` is not a Faust export option."), "Use source, outputs, method, sr, iters, controls, oversample, opamps, solver, fmax."));
            }
        }
        let list = |k: &str| -> Result<Vec<String>, Vec<Diag>> {
            match o.get(k) {
                None | Some(V::Null) => Ok(Vec::new()),
                Some(V::String(s)) => Ok(s.split(',').map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect()),
                Some(V::Array(a)) => a.iter().map(|x| x.as_str().map(|s| s.trim().to_string()).ok_or_else(|| err(format!("`{k}` holds something other than names."), "Give names as strings."))).collect(),
                Some(_) => Err(err(format!("`{k}` is neither a name list nor a string."), "Give a list such as [\"V1\"] or a string \"V1,V2\".")),
            }
        };
        let num = |x: &V| x.as_f64().or_else(|| x.as_str().and_then(crate::params::parse_value));
        let method = match o.get("method") {
            None | Some(V::Null) => Method::Auto,
            Some(m) => m.as_str().and_then(Method::parse).ok_or_else(|| err(format!("`{m}` is not a method of the Faust export."), "Use auto, sos, dk or wdf."))?,
        };
        let srs: Vec<f64> = match o.get("sr") {
            None | Some(V::Null) => Vec::new(),
            Some(V::Array(a)) => a.iter().map(|x| num(x).ok_or_else(|| err(format!("`{x}` is not a sample rate."), "Give rates in Hz, such as 48000."))).collect::<Result<_, _>>()?,
            Some(V::String(s)) => s.split(',').filter(|x| !x.trim().is_empty()).map(|x| crate::params::parse_value(x.trim()).ok_or_else(|| err(format!("`{x}` is not a sample rate."), "Give rates in Hz, such as 48000 or 44.1k."))).collect::<Result<_, _>>()?,
            Some(x) => vec![num(x).ok_or_else(|| err(format!("`{x}` is not a sample rate."), "Give rates in Hz, such as 48000."))?],
        };
        let iters = match o.get("iters") {
            None | Some(V::Null) => 0,
            Some(x) => match x.as_u64() {
                Some(n) if (1..=100).contains(&n) => n as usize,
                _ => return Err(err(format!("`{x}` is not a number of Newton iterations."), "Give a whole number from 1 to 100, or leave it out to let the export choose.")),
            },
        };
        let oversample = match o.get("oversample") {
            None | Some(V::Null) => 1,
            Some(x) => match x.as_u64().or_else(|| x.as_str().and_then(|s| s.trim().parse().ok())) {
                Some(n) if (1..=dk::MAX_OVERSAMPLE as u64).contains(&n) => n as usize,
                _ => return Err(err(format!("`{x}` is not an oversampling factor."), format!("Give a whole number from 1 to {}, such as 2 or 4.", dk::MAX_OVERSAMPLE))),
            },
        };
        let opamp_rails = match o.get("opamps").map(|x| x.as_str().map(|s| s.trim().to_ascii_lowercase())) {
            None | Some(None) if o.get("opamps").is_none_or(|x| x.is_null()) => false,
            Some(Some(s)) if s == "linear" => false,
            Some(Some(s)) if s == "rails" => true,
            _ => return Err(err(format!("`{}` is not an op-amp model of the Faust export.", o.get("opamps").map(|x| x.to_string()).unwrap_or_default()), "Use linear (the default) or rails.")),
        };
        let solver = match o.get("solver") {
            None | Some(V::Null) => PortSolver::Newton,
            Some(x) => x.as_str().and_then(PortSolver::parse).ok_or_else(|| err(format!("`{x}` is not a port solver of the Faust export."), "Use newton (the default), table or omega."))?,
        };
        let controls = match o.get("controls") {
            None | Some(V::Null) => None,
            Some(V::String(s)) if s.trim().eq_ignore_ascii_case("none") => Some(Vec::new()),
            Some(_) => {
                let l = list("controls")?;
                Some(if l.len() == 1 && l[0].eq_ignore_ascii_case("none") { Vec::new() } else { l })
            }
        };
        let fmax = match o.get("fmax") {
            None | Some(V::Null) => 0.0,
            Some(x) => match num(x) {
                Some(f) if f.is_finite() && f > 0.0 => f,
                _ => return Err(err(format!("`{x}` is not a frequency."), "Give fmax in Hz, such as 20000 or 20k.")),
            },
        };
        Ok(FaustOpts {
            inputs: list("source")?,
            outputs: if o.contains_key("outputs") { list("outputs")? } else { list("output")? },
            fmax,
            source_name: o.get("sourceName").and_then(|x| x.as_str()).map(|s| s.to_string()),
            method,
            srs,
            iters,
            controls,
            oversample,
            opamp_rails,
            solver,
        })
    }
}

impl FaustExport {
    /// `{text, method, notes, controls}`: what the WASM `exportFaust` and the MCP `export_faust` return (`controls`: the
    /// live ones, the sliders of a `dk` program).
    /// The parts the program turns into sliders, in slider order (dk or wdf; none for sos).
    pub fn controls(&self) -> Vec<&str> {
        let ks = self.dk.as_ref().map(|m| &m.controls).or(self.wdf.as_ref().map(|m| &m.controls));
        ks.map(|ks| ks.iter().map(|k| k.part.as_str()).collect()).unwrap_or_default()
    }

    pub fn to_json(&self) -> serde_json::Value {
        let controls = self.controls();
        serde_json::json!({"text": self.text, "method": self.method, "notes": self.notes, "controls": controls})
    }
}

/// How the export models the circuit.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Method {
    /// `dk` when the circuit has a part the dk method keeps nonlinear or a live control, else `sos`.
    #[default]
    Auto,
    /// Small-signal transfer as second-order sections (phase 1).
    Sos,
    /// Nodal DK method: the distortion of diodes, BJTs, JFETs and multipliers (phase 2), live controls (phase 3).
    Dk,
    /// Wave digital filter (`wdmodels.lib`): series-parallel circuits with at most one diode port, at the root.
    Wdf,
}

impl Method {
    pub fn parse(s: &str) -> Option<Method> {
        match s.to_ascii_lowercase().as_str() {
            "auto" => Some(Method::Auto),
            "sos" => Some(Method::Sos),
            "dk" => Some(Method::Dk),
            "wdf" => Some(Method::Wdf),
            _ => None,
        }
    }
}

/// The inputs, outputs and controls a Faust program of the circuit can have.
#[derive(Clone, Debug, Default, serde::Serialize)]
pub struct Interface {
    /// Every voltage source that can be an input; `default` marks the ones taken when none is named.
    pub inputs: Vec<Port>,
    /// The outputs found in the file (voltage probes, else labels named like an output).
    pub outputs: Vec<Port>,
    pub controls: Vec<Control>,
    /// Nonlinear parts: the `sos` method exports their small-signal model at the operating point.
    pub linearized: Vec<String>,
    /// The parts the `dk` method keeps nonlinear (its ports).
    pub ports: Vec<String>,
    /// The op-amps: the `dk` method keeps their small-signal model, or their rail clipping with `opamps: rails`.
    pub opamps: Vec<String>,
    /// The method the export takes when none is named: `dk` with ports or a live control, else `sos`.
    pub method: String,
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct Port {
    /// A source id for an input, a net name for an output.
    pub name: String,
    /// Where it comes from: `sim.ac.source`, `sine source`, `voltage source`, `probe VOUT`, `label OUT`.
    pub why: String,
    pub default: bool,
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct Control {
    pub part: String,
    pub key: String,
    pub value: f64,
    pub min: f64,
    pub max: f64,
    pub log: bool,
    /// The part type.
    pub kind: String,
    /// The taper of a pot: `linear`, `log` or `rlog`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub taper: Option<String>,
    /// The `dk` program can make it live ([`live_capable`]).
    pub live: bool,
}

/// One section of a cascade, with analog coefficients.
#[derive(Clone, Debug, serde::Serialize)]
pub struct Section {
    /// 1 or 2.
    pub order: u8,
    /// Numerator `b2 s² + b1 s + b0` (`b2` = 0 in a first-order section), scaled so the section has a gain of 1 at `wn`
    /// where it can (the scale is in [`Sos::gain`]).
    pub num: [f64; 3],
    /// Denominator `s² + a1 s + a0`, or `s + a0` (`[0, 1, a0]`) in a first-order section.
    pub den: [f64; 3],
    /// The prewarp frequency (rad/s): the section's natural frequency, at most 2π `fmax`.
    pub wn: f64,
    /// What the section holds, for the comment in the file.
    pub note: String,
}

/// The transfer from one input to one output as a cascade of sections.
#[derive(Clone, Debug, serde::Serialize)]
pub struct Sos {
    /// The pole-zero analysis' name of the transfer: `V(VOUT)/V(V1)`.
    pub transfer: String,
    pub input: String,
    pub output: String,
    pub sections: Vec<Section>,
    /// The constant factor after the sections.
    pub gain: f64,
    pub poles: usize,
    pub zeros: usize,
    pub dropped_poles: usize,
    pub dropped_zeros: usize,
    /// Pole-zero pairs that cancel (a complex pair counts 2), left out of the cascade.
    pub cancelled: usize,
    pub fmax: f64,
    /// Exported over exact response at `fmax`, in dB: what replacing the dropped roots changes there.
    pub drop_error_db: f64,
    /// The pole-zero self check.
    pub check: f64,
}

impl Sos {
    /// The analog response of the cascade at the complex frequency `s` (rad/s).
    pub fn eval(&self, s: C64) -> C64 {
        let mut h = C64::new(self.gain, 0.0);
        for sec in &self.sections {
            h = h * sec.eval(s);
        }
        h
    }
}

impl Section {
    pub fn eval(&self, s: C64) -> C64 {
        let poly = |c: &[f64; 3]| C64::new(c[2], 0.0) + C64::new(c[1], 0.0) * s + C64::new(c[0], 0.0) * s * s;
        poly(&self.num) / poly(&self.den)
    }
}

/// Can the `dk` program make this control live? The position of a pot or dual pot, and the resistance of a plain
/// resistor (no temperature coefficient, parasitic or voltage coefficient): each sets resistances only.
pub fn live_capable(c: &Circuit, k: &Control) -> bool {
    match (k.kind.as_str(), k.key.as_str()) {
        ("pot" | "pot_dual", "pos") => true,
        ("res", "r") => c.part(&k.part).is_some_and(|p| !crate::devices::passive_x::res_wants(p) && crate::devices::part_is_linear(p)),
        _ => false,
    }
}

/// The controls `o` makes live, and the others.
fn split_controls(c: &Circuit, io: &Interface, o: &FaustOpts) -> Result<(Vec<Control>, Vec<Control>), Vec<Diag>> {
    if let Some(names) = &o.controls {
        for n in names {
            match io.controls.iter().find(|k| k.part == *n) {
                None => return Err(err(format!("{n} is not a control of the circuit."), "Name a pot, or a part with a slider range (bspice export-faust --list shows them).")),
                Some(k) if !live_capable(c, k) => {
                    return Err(err(format!("{n}.{} cannot be a live control: the dk method makes pot positions and plain resistances live.", k.key), "Leave it out of --controls, and it stays at its value in the file."))
                }
                _ => {}
            }
        }
    }
    Ok(io.controls.iter().cloned().partition(|k| live_capable(c, k) && o.controls.as_ref().is_none_or(|n| n.contains(&k.part))))
}

/// The written program, its cascades and the notes to show with it.
#[derive(Clone, Debug)]
pub struct FaustExport {
    pub text: String,
    /// `sos` or `dk`
    pub method: &'static str,
    /// The cascades of the `sos` method.
    pub sos: Vec<Sos>,
    /// The model of the `dk` method.
    pub dk: Option<dk::DkModel>,
    /// The model of the `wdf` method.
    pub wdf: Option<wdf::WdfModel>,
    pub notes: Vec<Diag>,
}

/// The inputs, outputs, controls and nonlinear parts of a circuit, as [`to_faust`] reads them.
pub fn interface(c: &Circuit) -> Interface {
    let ac_source = c.file.sim.ac.as_ref().and_then(|a| a.source.clone()).filter(|s| !s.trim().is_empty());
    let ac_ok = ac_source.as_deref().and_then(|s| c.part(s)).is_some_and(|p| INPUT_KINDS.contains(&p.kind.as_str()));
    let mut inputs = Vec::new();
    for p in &c.parts {
        if !INPUT_KINDS.contains(&p.kind.as_str()) {
            continue;
        }
        let is_ac = ac_source.as_deref() == Some(p.id.as_str());
        let why = if is_ac {
            "sim.ac.source"
        } else if p.kind == "vsin" {
            "sine source"
        } else {
            "voltage source"
        };
        let default = if ac_ok { is_ac } else { p.kind == "vsin" };
        inputs.push(Port { name: p.id.clone(), why: why.to_string(), default });
    }
    let mut outputs: Vec<Port> = Vec::new();
    for pr in &c.file.probes {
        if !(pr.kind.is_empty() || pr.kind == "v") {
            continue;
        }
        let Some(at) = pr.at else { continue };
        let Some(&n) = c.net_of_point.get(&point_key(at)) else { continue };
        if n == 0 || outputs.iter().any(|o| o.name == c.nets[n].name) {
            continue;
        }
        let label = if pr.label.is_empty() { c.nets[n].name.clone() } else { pr.label.clone() };
        // a probe on a source's node shows that source: not an output to take by default
        let on_source = c.parts.iter().any(|p| INPUT_KINDS.contains(&p.kind.as_str()) && p.nets.len() == 2 && ((p.nets[0] == n && p.nets[1] == 0) || (p.nets[1] == n && p.nets[0] == 0)));
        let why = if on_source { format!("probe {label}, on a source") } else { format!("probe {label}") };
        outputs.push(Port { name: c.nets[n].name.clone(), why, default: !on_source });
    }
    if outputs.is_empty() {
        for l in &c.file.labels {
            if l.name.to_ascii_uppercase().contains("OUT") && crate::noise::net_index(c, &l.name).is_some_and(|n| n != 0) && !outputs.iter().any(|o| o.name == l.name) {
                outputs.push(Port { name: l.name.clone(), why: format!("label {}", l.name), default: true });
            }
        }
    }
    let mut controls = Vec::new();
    for p in &c.parts {
        if p.kind == "pot" || p.kind == "pot_dual" {
            let taper = match p.variant.as_deref() {
                Some("log") => "log",
                Some("rlog") => "rlog",
                _ => "linear",
            };
            controls.push(Control { part: p.id.clone(), key: "pos".into(), value: p.num("pos", 0.5).clamp(0.0, 1.0), min: 0.0, max: 1.0, log: false, kind: p.kind.clone(), taper: Some(taper.into()), live: false });
        }
    }
    for fp in &c.file.parts {
        let Some(sl) = fp.extra.get("sliders").and_then(|v| v.as_object()) else { continue };
        let Some(p) = c.part(&fp.id) else { continue };
        for (key, r) in sl {
            if controls.iter().any(|k| k.part == p.id && k.key == *key) {
                continue;
            }
            let Some(value) = p.p.get(key).and_then(|v| v.as_f64()) else { continue };
            let num = |k: &str, d: f64| r.get(k).and_then(|v| v.as_f64()).unwrap_or(d);
            controls.push(Control {
                part: p.id.clone(),
                key: key.clone(),
                value,
                min: num("min", value.min(0.0)),
                max: num("max", value.max(0.0)),
                log: r.get("log").and_then(|v| v.as_bool()).unwrap_or(false),
                kind: p.kind.clone(),
                taper: None,
                live: false,
            });
        }
    }
    for i in 0..controls.len() {
        controls[i].live = live_capable(c, &controls[i]);
    }
    let ports: Vec<String> = c.parts.iter().filter(|p| dk_port(p)).map(|p| p.id.clone()).collect();
    let method = if ports.is_empty() && !controls.iter().any(|k| k.live) { "sos" } else { "dk" }.to_string();
    let linearized = c
        .parts
        .iter()
        .filter(|p| !crate::devices::part_is_linear(p) && !LINEAR_EXT.contains(&p.kind.as_str()) && !matches!(p.kind.as_str(), "probe" | "label"))
        .map(|p| p.id.clone())
        .collect();
    let opamps = c.parts.iter().filter(|p| p.kind == "opamp").map(|p| p.id.clone()).collect();
    Interface { inputs, outputs, controls, linearized, ports, opamps, method }
}

fn err(m: impl Into<String>, fix: impl Into<String>) -> Vec<Diag> {
    vec![Diag::error(codes::E_PARAM, m, fix)]
}

/// The Faust program of a circuit by the `sos` method (see the module docs).
pub fn to_faust(c: &Circuit, o: &FaustOpts) -> Result<FaustExport, Vec<Diag>> {
    let io = interface(c);
    let inputs: Vec<String> = if o.inputs.is_empty() { io.inputs.iter().filter(|p| p.default).map(|p| p.name.clone()).collect() } else { o.inputs.clone() };
    let outputs: Vec<String> = if o.outputs.is_empty() { io.outputs.iter().filter(|p| p.default).map(|p| p.name.clone()).collect() } else { o.outputs.clone() };
    if inputs.is_empty() {
        return Err(err("The circuit has no input voltage source for the Faust export.", "Name the input source (for example V1), or set the AC source in Setup."));
    }
    if outputs.is_empty() {
        return Err(err("The circuit has no voltage probe to take as the Faust output.", "Place a voltage probe on the output, or name the output net (for example OUT)."));
    }
    for i in &inputs {
        match c.part(i) {
            None => return Err(err(format!("There is no source {i} in the circuit."), "Name the input source by its id, for example V1.")),
            Some(p) if !INPUT_KINDS.contains(&p.kind.as_str()) => {
                return Err(vec![Diag::error(
                    codes::E_PARAM,
                    format!("{i} is a {}, not a voltage source: the Faust export takes voltage sources as inputs.", p.kind),
                    "Drive the input with a voltage source (vsin), or name another source.",
                )
                .with_parts([i.clone()])])
            }
            _ => {}
        }
    }
    let (live, frozen) = split_controls(c, &io, o)?;
    let use_dk = match o.method {
        Method::Dk => true,
        Method::Wdf => return to_faust_wdf(c, o, &inputs, &outputs, &live, &frozen),
        Method::Sos => false,
        Method::Auto => c.parts.iter().any(dk_port) || !live.is_empty() || o.opamp_rails && c.parts.iter().any(|p| p.kind == "opamp"),
    };
    if use_dk {
        return to_faust_dk(c, o, &inputs, &outputs, &live, &frozen);
    }
    let fmax = if o.fmax > 0.0 { o.fmax } else { DEFAULT_FMAX };
    let so = SimOptions::for_circuit(c);
    let mut paths: Vec<Option<Sos>> = Vec::new();
    let mut notes = Vec::new();
    if o.oversample > 1 {
        notes.push(Diag::warning(codes::W_FAUST, "Oversampling applies to the dk method only: a linear program makes no harmonics to alias.".to_string(), "Leave oversample out with the sos method."));
    }
    if o.solver != PortSolver::Newton {
        notes.push(Diag::warning(codes::W_FAUST, "The port solver applies to the dk method only: a linear program has no ports.".to_string(), "Leave solver out with the sos method."));
    }
    for out in &outputs {
        for inp in &inputs {
            match crate::pz::pz(c, out, inp, &so) {
                Ok(r) => paths.push(Some(sos_of(&r, inp, out, fmax)?)),
                Err(d) if d.len() == 1 && d[0].message.contains("is zero at the operating point") => {
                    notes.push(Diag::warning(
                        codes::W_FAUST,
                        format!("The transfer from {inp} to V({out}) is zero at the operating point: that output does not use {inp}."),
                        "Check the input and output names, or leave that input out.",
                    ));
                    paths.push(None);
                }
                Err(d) => return Err(d),
            }
        }
    }
    if !io.linearized.is_empty() {
        notes.push(
            Diag::warning(
                codes::W_FAUST,
                format!("{} {} nonlinear: the Faust model is {} small-signal model at the operating point.", io.linearized.join(", "), if io.linearized.len() == 1 { "is" } else { "are" }, if io.linearized.len() == 1 { "its" } else { "their" }),
                "Keep the signal small, or use Simulate to see the distortion.",
            )
            .with_parts(io.linearized.clone()),
        );
    }
    if !io.controls.is_empty() {
        let names: Vec<String> = io.controls.iter().map(|k| format!("{}.{}", k.part, k.key)).collect();
        let fix = if o.controls.is_none() && io.controls.iter().any(|k| live_capable(c, k)) { "The dk method (--method dk) makes the pots and resistors live." } else { "Change the value in the circuit and export again." };
        notes.push(Diag::warning(codes::W_FAUST, format!("{} {} frozen at the value in the file.", names.join(", "), if names.len() == 1 { "is" } else { "are" }), fix));
    }
    for s in paths.iter().flatten() {
        if s.dropped_poles + s.dropped_zeros > 0 {
            notes.push(Diag::warning(
                codes::W_FAUST,
                format!(
                    "{}: {} above {} {} replaced by their low-frequency value, which changes the response by {:.3} dB at {}.",
                    s.transfer,
                    roots_text(s.dropped_poles, s.dropped_zeros),
                    hz(fmax),
                    if s.dropped_poles + s.dropped_zeros == 1 { "is" } else { "are" },
                    (s.drop_error_db * 1000.0).round() / 1000.0 + 0.0,
                    hz(fmax)
                ),
                "Raise fmax to keep them: the program then needs a sample rate above twice fmax.",
            ));
        }
    }
    let text = write(c, o, &io, &inputs, &outputs, &paths, fmax);
    Ok(FaustExport { text, method: "sos", sos: paths.into_iter().flatten().collect(), dk: None, wdf: None, notes })
}

/// A part the dk method keeps nonlinear (a port).
pub fn dk_port(p: &crate::circuit::Part) -> bool {
    matches!(p.kind.as_str(), "diode" | "led" | "njf" | "pjf" | "mult") || (matches!(p.kind.as_str(), "npn" | "pnp") && p.variant.as_deref() != Some("prebias"))
}

fn plural(n: usize, one: &str, many: &str) -> String {
    if n == 1 { one.to_string() } else { many.to_string() }
}

fn to_faust_dk(c: &Circuit, o: &FaustOpts, inputs: &[String], outputs: &[String], live: &[Control], frozen: &[Control]) -> Result<FaustExport, Vec<Diag>> {
    let srs: Vec<f64> = if o.srs.is_empty() { dk::DEFAULT_SRS.to_vec() } else { o.srs.clone() };
    if srs.iter().any(|s| !(s.is_finite() && *s >= 1000.0)) {
        return Err(err("A sample rate of the dk method is not a rate in Hz.", "Give rates such as 48000 or 44100,48000,96000."));
    }
    if o.oversample > dk::MAX_OVERSAMPLE {
        return Err(err(format!("Oversampling by {} is more than the export takes.", o.oversample), format!("Give a factor from 1 to {}.", dk::MAX_OVERSAMPLE)));
    }
    let os = o.oversample.max(1);
    let mut srs: Vec<f64> = srs.iter().map(|s| s * os as f64).collect();
    srs.sort_by(f64::total_cmp);
    srs.dedup();
    let mut m = dk::build(c, inputs, outputs, &srs, o.iters.max(1), live, o.opamp_rails)?;
    m.os = os;
    match o.solver {
        PortSolver::Newton => {}
        PortSolver::Table => m.use_table(c)?,
        PortSolver::Omega => m.use_omega()?,
    }
    if o.iters > 0 {
        m.iters_why = "set by --iters".into();
    } else {
        let (n, why) = dk::choose_iters(c, &m);
        m.iters = n;
        m.iters_why = why;
    }
    let mut notes = Vec::new();
    if !m.linearized.is_empty() {
        let n = m.linearized.len();
        notes.push(
            Diag::warning(
                codes::W_FAUST,
                format!("{} {} kept as {} small-signal model at the operating point (no clipping, no rails).", m.linearized.join(", "), plural(n, "is", "are"), plural(n, "its", "their")),
                if m.linearized.iter().any(|id| c.part(id).is_some_and(|p| p.kind == "opamp")) {
                    "Keep the signal inside their linear range, or export with opamps rails (--opamps rails) to make the op-amps clip."
                } else {
                    "Keep the signal inside their linear range, or use Simulate to see their limits."
                },
            )
            .with_parts(m.linearized.clone()),
        );
    }
    if !m.ignored.is_empty() {
        notes.push(Diag::warning(codes::W_FAUST, format!("The Faust model leaves out {}.", m.ignored.join("; ")), "Compare with Simulate where it matters."));
    }
    if !m.fixed_caps.is_empty() {
        let n = m.fixed_caps.len();
        notes.push(Diag::warning(
            codes::W_FAUST,
            format!("The junction capacitances of {} {} fixed at {} operating-point value.", m.fixed_caps.join(", "), plural(n, "are", "are"), plural(n, "their", "their")),
            "They matter only at high frequencies or for fast switching.",
        ));
    }
    if !m.gmin_nodes.is_empty() {
        notes.push(Diag::warning(
            codes::W_FAUST,
            format!("{} {} set by nonlinear parts only and {} held to ground by 1e-12 S.", m.gmin_nodes.join(", "), plural(m.gmin_nodes.len(), "is", "are"), plural(m.gmin_nodes.len(), "is", "are")),
            "Add a resistor between that node and ground or a rail.",
        ));
    }
    if !frozen.is_empty() {
        let names: Vec<String> = frozen.iter().map(|k| format!("{}.{}", k.part, k.key)).collect();
        notes.push(Diag::warning(codes::W_FAUST, format!("{} {} frozen at the value in the file.", names.join(", "), plural(names.len(), "is", "are")), "Change the value in the circuit and export again."));
    }
    if !live.is_empty() && m.nq > 0 {
        notes.push(Diag::warning(
            codes::W_FAUST,
            "The operating point of the nonlinear parts is the one at the controls' values in the file: the program removes that DC from its outputs, so moving a control that changes the bias can shift the outputs' DC.".to_string(),
            "Put the bias network out of the controls' reach, or block the output's DC.",
        ));
    }
    let text = m.faust(&dk_head(c, o, frozen, &m));
    Ok(FaustExport { text, method: "dk", sos: Vec::new(), dk: Some(m), wdf: None, notes })
}

fn to_faust_wdf(c: &Circuit, o: &FaustOpts, inputs: &[String], outputs: &[String], live: &[Control], frozen: &[Control]) -> Result<FaustExport, Vec<Diag>> {
    let m = wdf::build(c, inputs, outputs, live)?;
    let mut notes = Vec::new();
    let only = |what: &str, key: &str| Diag::warning(codes::W_FAUST, format!("{what} applies to the dk method only."), format!("Leave {key} out with the wdf method."));
    if o.oversample > 1 {
        notes.push(only("Oversampling", "oversample"));
    }
    if o.solver != PortSolver::Newton {
        notes.push(only("The port solver", "solver"));
    }
    if !o.srs.is_empty() || o.iters > 0 {
        notes.push(Diag::warning(codes::W_FAUST, "The wdf program runs at any sample rate and solves its diodes in closed form: it takes no sample rates and no iterations.".to_string(), "Leave sr and iters out with the wdf method."));
    }
    if !m.ignored.is_empty() {
        notes.push(Diag::warning(codes::W_FAUST, format!("The Faust model leaves out {}.", m.ignored.join("; ")), "Compare with Simulate where it matters."));
    }
    if !m.probes.is_empty() {
        notes.push(Diag::warning(
            codes::W_FAUST,
            format!("{} {} read across a probe of 1e12 ohms added to the tree.", m.probes.join(", "), plural(m.probes.len(), "is", "are")),
            "It loads the node by 1e-12 S, far below the circuit's own parts.",
        ));
    }
    if !frozen.is_empty() {
        let names: Vec<String> = frozen.iter().map(|k| format!("{}.{}", k.part, k.key)).collect();
        notes.push(Diag::warning(codes::W_FAUST, format!("{} {} frozen at the value in the file.", names.join(", "), plural(names.len(), "is", "are")), "Change the value in the circuit and export again."));
    }
    let text = m.faust(&wdf_head(c, o, frozen, &m));
    Ok(FaustExport { text, method: "wdf", sos: Vec::new(), dk: None, wdf: Some(m), notes })
}

fn wdf_head(c: &Circuit, o: &FaustOpts, frozen: &[Control], m: &wdf::WdfModel) -> String {
    use std::fmt::Write as _;
    let ct = crate::export::comment_text;
    let name = if c.file.name.trim().is_empty() { o.source_name.clone().unwrap_or_else(|| "circuit".into()) } else { c.file.name.clone() };
    let mut t = String::new();
    let _ = writeln!(t, "// {}", ct(&name));
    let _ = writeln!(t, "// Faust model written by BetterSPICE {} (bspice export-faust, method wdf).", env!("CARGO_PKG_VERSION"));
    if let Some(src) = &o.source_name {
        let _ = writeln!(t, "// Circuit file: {}", ct(src));
    }
    let _ = writeln!(t, "//");
    let _ = writeln!(t, "// The circuit as a wave digital filter (wdmodels.lib, capacitors and inductors by the bilinear transform):");
    match &m.root {
        wdf::WRoot::Diode { ids, .. } => {
            let _ = writeln!(t, "// a tree of series and parallel adaptors under the root {}, solved in closed form by the", ct(ids));
            let _ = writeln!(t, "// Wright omega function.");
        }
        wdf::WRoot::Source { .. } => {
            let _ = writeln!(t, "// a tree of series and parallel adaptors under the input source.");
        }
    }
    let _ = writeln!(t, "// Signal level: 1.0 is 1 V. The circuit has no DC: the program starts at rest.");
    for (i, u) in m.inputs.iter().enumerate() {
        let _ = writeln!(t, "//   input {i}: {}", ct(u));
    }
    for (i, y) in m.outputs.iter().enumerate() {
        let _ = writeln!(t, "//   output {i}: V({})", ct(y));
    }
    let _ = writeln!(t, "// Any sample rate (wdmodels.lib reads ma.SR). Compile with -double.");
    let control_line = |t: &mut String, k: &Control| {
        let taper = k.taper.as_deref().map(|x| format!(", {x} taper")).unwrap_or_default();
        let _ = writeln!(t, "//   {}.{} = {} ({}{})", ct(&k.part), ct(&k.key), k.value, ct(&k.kind), taper);
    };
    if !m.controls.is_empty() {
        let _ = writeln!(t, "//");
        let _ = writeln!(t, "// Live controls (sliders, computed at control rate, not smoothed):");
        for k in &m.controls {
            control_line(&mut t, k);
        }
    }
    if !frozen.is_empty() {
        let _ = writeln!(t, "//");
        let _ = writeln!(t, "// Frozen controls:");
        for k in frozen {
            control_line(&mut t, k);
        }
    }
    let _ = writeln!(t);
    let _ = writeln!(t, "declare name \"{}\";", quoted(&name));
    let _ = writeln!(t, "declare bspice_version \"{}\";", env!("CARGO_PKG_VERSION"));
    let _ = writeln!(t, "declare bspice_method \"wdf\";");
    if let Some(src) = &o.source_name {
        let _ = writeln!(t, "declare bspice_source \"{}\";", quoted(src));
    }
    let _ = writeln!(t);
    t
}

fn dk_head(c: &Circuit, o: &FaustOpts, frozen: &[Control], m: &dk::DkModel) -> String {
    use std::fmt::Write as _;
    let ct = crate::export::comment_text;
    let name = if c.file.name.trim().is_empty() { o.source_name.clone().unwrap_or_else(|| "circuit".into()) } else { c.file.name.clone() };
    let mut t = String::new();
    let _ = writeln!(t, "// {}", ct(&name));
    let _ = writeln!(t, "// Faust model written by BetterSPICE {} (bspice export-faust, method dk).", env!("CARGO_PKG_VERSION"));
    if let Some(src) = &o.source_name {
        let _ = writeln!(t, "// Circuit file: {}", ct(src));
    }
    let _ = writeln!(t, "//");
    let _ = writeln!(t, "// The circuit as a state-space system around its nonlinear parts (nodal DK method, trapezoidal");
    let _ = writeln!(t, "// rule): {} state{}, {} port voltage{} {}", m.nx, if m.nx == 1 { "" } else { "s" }, m.nv, if m.nv == 1 { "" } else { "s" }, m.solver_text());
    let _ = writeln!(t, "// ({}).", ct(&m.iters_why));
    let ports: Vec<String> = m.ports.iter().map(|p| format!("{} ({})", p.id, p.kind)).collect();
    if !ports.is_empty() {
        let _ = writeln!(t, "// Nonlinear parts: {}", ct(&ports.join(", ")));
    }
    let rails = m.ports.iter().any(|p| p.kind == "opamp");
    if rails {
        let _ = writeln!(t, "// The op-amps clip at their rails (gain, poles, output resistance and current limit kept, slew rate left out).");
    }
    if !m.linearized.is_empty() {
        let _ = writeln!(t, "// Linearized at the operating point: {}", ct(&m.linearized.join(", ")));
    }
    let _ = writeln!(t, "// Signal level: 1.0 is 1 V. The inputs are the source voltages less their DC value, the outputs");
    let _ = writeln!(t, "// have their DC value removed, and the program starts at the operating point:");
    for (i, u) in m.inputs.iter().enumerate() {
        let _ = writeln!(t, "//   input {i}: {} (DC {} V)", ct(u), short(m.u_op[i]));
    }
    for (i, y) in m.outputs.iter().enumerate() {
        let _ = writeln!(t, "//   output {i}: V({}) (DC {} V)", ct(y), short(m.y_op[i]));
    }
    let rates: Vec<String> = (0..m.sets.len()).map(|i| format!("{}", m.out_sr(i))).collect();
    let _ = writeln!(t, "// Sample rates: {} Hz (another rate takes the nearest set, and its frequencies scale with it).", rates.join(", "));
    if m.os > 1 {
        let _ = writeln!(t, "// Oversampled by {}: {} sub-steps per sample on matrices at {} times the rate, the inputs interpolated and", m.os, m.os, m.os);
        let _ = writeln!(t, "// the outputs decimated by a {}-tap low-pass (68 dB down from 0.59 of the rate on, flat to 0.41),", dk::OS_TAPS * m.os + 1);
        let _ = writeln!(t, "// a latency of {} samples.", dk::OS_TAPS);
    }
    let _ = writeln!(t, "// Compile with -double.");
    let control_line = |t: &mut String, k: &Control| {
        let taper = k.taper.as_deref().map(|x| format!(", {x} taper")).unwrap_or_default();
        let _ = writeln!(t, "//   {}.{} = {} ({}{})", ct(&k.part), ct(&k.key), k.value, ct(&k.kind), taper);
    };
    if !m.controls.is_empty() {
        let _ = writeln!(t, "//");
        let _ = writeln!(t, "// Live controls (sliders, computed at control rate, not smoothed), {} variable resistance{}:", m.vres.len(), if m.vres.len() == 1 { "" } else { "s" });
        for k in &m.controls {
            control_line(&mut t, k);
        }
    }
    if !frozen.is_empty() {
        let _ = writeln!(t, "//");
        let _ = writeln!(t, "// Frozen controls:");
        for k in frozen {
            control_line(&mut t, k);
        }
    }
    let _ = writeln!(t);
    let _ = writeln!(t, "declare name \"{}\";", quoted(&name));
    let _ = writeln!(t, "declare bspice_version \"{}\";", env!("CARGO_PKG_VERSION"));
    let _ = writeln!(t, "declare bspice_method \"dk\";");
    if let Some(src) = &o.source_name {
        let _ = writeln!(t, "declare bspice_source \"{}\";", quoted(src));
    }
    let _ = writeln!(t, "declare bspice_sr \"{}\";", rates.join(","));
    if m.os > 1 {
        let _ = writeln!(t, "declare bspice_oversample \"{}\";", m.os);
    }
    if rails {
        let _ = writeln!(t, "declare bspice_opamps \"rails\";");
    }
    match m.solver {
        dk::Solver::Newton => {}
        dk::Solver::Table => {
            let _ = writeln!(t, "declare bspice_solver \"table\";");
        }
        dk::Solver::Omega(_) => {
            let _ = writeln!(t, "declare bspice_solver \"omega\";");
        }
    }
    let _ = writeln!(t);
    t
}

/// A value for a comment: 4 significant digits.
fn short(x: f64) -> String {
    let s = format!("{:.4e}", x);
    let v: f64 = s.parse().unwrap_or(x);
    format!("{}", v + 0.0)
}

fn roots_text(p: usize, z: usize) -> String {
    let part = |n: usize, w: &str| format!("{n} {w}{}", if n == 1 { "" } else { "s" });
    match (p, z) {
        (p, 0) => part(p, "pole"),
        (0, z) => part(z, "zero"),
        (p, z) => format!("{} and {}", part(p, "pole"), part(z, "zero")),
    }
}

/// A frequency for a sentence: `20 kHz`, `50 Hz`, `1.2 MHz`.
fn hz(f: f64) -> String {
    let (v, u) = if f >= 1e6 {
        (f / 1e6, "MHz")
    } else if f >= 1e3 {
        (f / 1e3, "kHz")
    } else {
        (f, "Hz")
    };
    let s = format!("{v:.3}");
    let s = s.trim_end_matches('0').trim_end_matches('.');
    format!("{s} {u}")
}

/// The cascade of one pole-zero result (see the module docs).
pub fn sos_of(r: &PzResult, input: &str, output: &str, fmax: f64) -> Result<Sos, Vec<Diag>> {
    let wcut = 2.0 * std::f64::consts::PI * fmax;
    let bad = |m: String, fix: &str| vec![Diag::error(codes::E_NUMERIC, m, fix.to_string())];
    if r.check > MAX_CHECK {
        return Err(bad(
            format!("The poles and zeros of {} rebuild its AC response only to {:.2e}: too far off for an export.", r.transfer, r.check),
            "Run the pole-zero analysis on the stage that sets the response, or check the circuit for parts with extreme values.",
        ));
    }
    if let Some(p) = r.poles.iter().find(|p| p.re >= 0.0) {
        return Err(bad(
            format!("{} has a pole at {} with a real part of {:.3e} rad/s: the circuit is unstable or integrates at DC.", r.transfer, hz(p.f), p.re),
            "The export needs a stable circuit with DC feedback: check for an oscillator, or an integrator with nothing to bleed its capacitor.",
        ));
    }
    let pairs_ok = |v: &[PzRoot]| v.iter().filter(|x| x.im > 0.0).count() == v.iter().filter(|x| x.im < 0.0).count();
    if !pairs_ok(&r.poles) || !pairs_ok(&r.zeros) {
        return Err(bad(format!("The complex poles or zeros of {} do not come in conjugate pairs.", r.transfer), "Report the circuit: the pole-zero analysis should give conjugate pairs."));
    }
    // complex roots by their upper half (each stands for the pair), real roots alone; both split by |s| against the cut
    let groups = |v: &[PzRoot]| -> Vec<C64> { v.iter().filter(|x| x.im >= 0.0).map(|x| x.s()).collect() };
    let order = |s: &C64| if s.im > 0.0 { 2 } else { 1 };
    let count = |v: &[C64]| v.iter().map(order).sum::<usize>();
    // pole-zero pairs that cancel leave the transfer unchanged: drop both
    let (mut ps, mut zs) = (groups(&r.poles), groups(&r.zeros));
    let mut cancelled = 0;
    let mut k = 0;
    while k < ps.len() {
        let p = ps[k];
        match zs.iter().position(|z| (z.im > 0.0) == (p.im > 0.0) && (*z - p).norm() <= CANCEL_TOL * p.norm()) {
            Some(j) => {
                cancelled += order(&p);
                zs.remove(j);
                ps.remove(k);
            }
            None => k += 1,
        }
    }
    let (mut kp, mut dp): (Vec<C64>, Vec<C64>) = ps.into_iter().partition(|s| s.norm() <= wcut);
    let (kz, dz): (Vec<C64>, Vec<C64>) = zs.into_iter().partition(|s| s.norm() <= wcut);
    // a kept zero needs a pole: bring back the lowest dropped poles until the cascade is proper (no section with more
    // zeros than poles, which the bilinear transform turns into a pole at Nyquist)
    dp.sort_by(|a, b| a.norm().total_cmp(&b.norm()));
    while count(&kz) > count(&kp) && !dp.is_empty() {
        kp.push(dp.remove(0));
    }
    if count(&kz) > count(&kp) {
        return Err(bad(format!("{} has more zeros than poles: it is not a filter a Faust cascade can follow.", r.transfer), "Check for an ideal differentiator or a capacitor straight from the input to the output."));
    }
    // the low-frequency value of the dropped roots: (s - z) -> -z, 1/(s - p) -> -1/p (a pair: |z|², 1/|p|²)
    let mut dropped = 1.0;
    for z in &dz {
        dropped *= if z.im > 0.0 { z.re * z.re + z.im * z.im } else { -z.re };
    }
    for p in &dp {
        dropped /= if p.im > 0.0 { p.re * p.re + p.im * p.im } else { -p.re };
    }
    // denominators: complex pole pairs, then the real poles paired by size, an odd one left first-order
    struct Group {
        den: [f64; 3],
        order: u8,
        rep: C64,
        zeros: Vec<C64>,
        note: String,
    }
    let mut gs: Vec<Group> = Vec::new();
    for p in kp.iter().filter(|p| p.im > 0.0) {
        let q = p.norm() / (2.0 * p.re.abs());
        gs.push(Group { den: [1.0, -2.0 * p.re, p.re * p.re + p.im * p.im], order: 2, rep: *p, zeros: vec![], note: format!("poles {} Q {:.3}", hz(p.norm() / (2.0 * std::f64::consts::PI)), q) });
    }
    let mut real: Vec<f64> = kp.iter().filter(|p| p.im == 0.0).map(|p| p.re).collect();
    real.sort_by(|a, b| b.total_cmp(a));
    for ch in real.chunks(2) {
        let f = |x: f64| hz(x.abs() / (2.0 * std::f64::consts::PI));
        match ch {
            [a, b] => gs.push(Group { den: [1.0, -(a + b), a * b], order: 2, rep: C64::new((a * b).sqrt().copysign(-1.0), 0.0), zeros: vec![], note: format!("poles {}, {}", f(*a), f(*b)) }),
            [a] => gs.push(Group { den: [0.0, 1.0, -a], order: 1, rep: C64::new(*a, 0.0), zeros: vec![], note: format!("pole {}", f(*a)) }),
            _ => {}
        }
    }
    // zeros: each complex pair to the nearest second-order group still free of zeros, then the real zeros to the
    // nearest group with room (a count argument shows both always fit)
    let room = |g: &Group| g.order as usize - g.zeros.iter().map(order).sum::<usize>();
    let dist = |z: &C64, g: &Group| (*z - g.rep).norm() / g.rep.norm().max(1e-300);
    for z in kz.iter().filter(|z| z.im > 0.0) {
        let best = (0..gs.len()).filter(|&k| gs[k].order == 2 && room(&gs[k]) == 2).min_by(|&a, &b| dist(z, &gs[a]).total_cmp(&dist(z, &gs[b])));
        match best {
            Some(k) => gs[k].zeros.push(*z),
            None => return Err(bad(format!("The zeros of {} could not be paired with its poles.", r.transfer), "Report the circuit: every zero pair should find a pole pair.")),
        }
    }
    for z in kz.iter().filter(|z| z.im == 0.0) {
        let best = (0..gs.len()).filter(|&k| room(&gs[k]) > 0).min_by(|&a, &b| dist(z, &gs[a]).total_cmp(&dist(z, &gs[b])));
        match best {
            Some(k) => gs[k].zeros.push(*z),
            None => return Err(bad(format!("The zeros of {} could not be paired with its poles.", r.transfer), "Report the circuit: every zero should find a pole.")),
        }
    }
    let mut gain = r.gain * dropped;
    let mut sections = Vec::new();
    for g in gs {
        // numerator: the product of the group's zero factors
        let mut num = [0.0, 0.0, 1.0];
        let mut znote = Vec::new();
        for z in &g.zeros {
            if z.im > 0.0 {
                num = [0.0, 0.0, 0.0];
                num[0] = 1.0;
                num[1] = -2.0 * z.re;
                num[2] = z.re * z.re + z.im * z.im;
                znote.push(format!("zeros {}", hz(z.norm() / (2.0 * std::f64::consts::PI))));
            } else {
                // multiply by (s - z)
                num = [num[1], num[2] - z.re * num[1], -z.re * num[2]];
                znote.push(format!("zero {}", hz(z.re.abs() / (2.0 * std::f64::consts::PI))));
            }
        }
        let w0 = if g.order == 2 { g.den[2].sqrt() } else { g.den[2] };
        let wn = w0.min(wcut);
        let mut sec = Section { order: g.order, num, den: g.den, wn, note: if znote.is_empty() { g.note } else { format!("{}, {}", g.note, znote.join(", ")) } };
        // a gain of 1 at wn, or where the section is neither zero nor infinite (a notch sits at wn)
        let mag = |w: f64| sec.eval(C64::new(0.0, w)).norm();
        let scale = [wn, wn * 0.1, wn * 10.0, wn * 0.01, wn * 100.0].iter().map(|&w| mag(w)).find(|m| m.is_finite() && *m > 1e-6).unwrap_or(1.0);
        for v in sec.num.iter_mut() {
            *v /= scale;
        }
        gain *= scale;
        sections.push(sec);
    }
    sections.sort_by(|a, b| a.wn.total_cmp(&b.wn));
    let mut s = Sos {
        transfer: r.transfer.clone(),
        input: input.to_string(),
        output: output.to_string(),
        sections,
        gain,
        poles: r.poles.len(),
        zeros: r.zeros.len(),
        dropped_poles: count(&dp),
        dropped_zeros: count(&dz),
        cancelled,
        fmax,
        drop_error_db: 0.0,
        check: r.check,
    };
    if s.dropped_poles + s.dropped_zeros > 0 {
        let at = C64::new(0.0, wcut);
        let mut exact = C64::new(r.gain, 0.0);
        for z in &r.zeros {
            exact = exact * (at - z.s());
        }
        for p in &r.poles {
            exact = exact / (at - p.s());
        }
        s.drop_error_db = 20.0 * (s.eval(at).norm() / exact.norm()).cr_log10();
    }
    Ok(s)
}

/// A number as a Faust literal: always with a decimal point, the shortest form that reads back to the same f64.
pub fn fnum(x: f64) -> String {
    if x == 0.0 || !x.is_finite() {
        return "0.0".into();
    }
    let s = format!("{x:e}");
    let (m, e) = s.split_once('e').unwrap_or((&s, "0"));
    let m = if m.contains('.') { m.to_string() } else { format!("{m}.0") };
    if e == "0" {
        m
    } else {
        format!("{m}e{e}")
    }
}

/// A Faust identifier from a part or net name: letters, digits and `_`.
pub fn ident(s: &str) -> String {
    let t: String = s.chars().map(|ch| if ch.is_ascii_alphanumeric() { ch } else { '_' }).collect();
    if t.is_empty() {
        "x".into()
    } else {
        t
    }
}

/// Text for inside a Faust string literal.
fn quoted(s: &str) -> String {
    s.chars().map(|ch| if ch == '"' { '\'' } else if ch.is_control() || ch == '\\' { ' ' } else { ch }).collect()
}

fn section_text(s: &Section) -> String {
    let w = s.wn;
    if s.order == 2 {
        format!(
            "fi.tf2s({}, {}, {}, {}, {}, {})",
            fnum(s.num[0]),
            fnum(s.num[1] / w),
            fnum(s.num[2] / (w * w)),
            fnum(s.den[1] / w),
            fnum(s.den[2] / (w * w)),
            fnum(w)
        )
    } else {
        format!("fi.tf1s({}, {}, {}, {})", fnum(s.num[1]), fnum(s.num[2] / w), fnum(s.den[2] / w), fnum(w))
    }
}

fn write(c: &Circuit, o: &FaustOpts, io: &Interface, inputs: &[String], outputs: &[String], paths: &[Option<Sos>], fmax: f64) -> String {
    use std::fmt::Write as _;
    let ct = crate::export::comment_text;
    let name = if c.file.name.trim().is_empty() { o.source_name.clone().unwrap_or_else(|| "circuit".into()) } else { c.file.name.clone() };
    let mut t = String::new();
    let _ = writeln!(t, "// {}", ct(&name));
    let _ = writeln!(t, "// Faust model written by BetterSPICE {} (bspice export-faust, method sos).", env!("CARGO_PKG_VERSION"));
    if let Some(src) = &o.source_name {
        let _ = writeln!(t, "// Circuit file: {}", ct(src));
    }
    let _ = writeln!(t, "//");
    let _ = writeln!(t, "// The small-signal transfer from each input to each output at the operating point, as a cascade");
    let _ = writeln!(t, "// of second-order sections. The coefficients are analog: fi.tf2s and fi.tf1s apply the bilinear");
    let _ = writeln!(t, "// transform at the running sample rate, prewarped at each section's natural frequency.");
    let _ = writeln!(t, "// Signal level: 1.0 is 1 V. Poles and zeros above {} are replaced by their low-frequency", hz(fmax));
    let _ = writeln!(t, "// value, so the model is meant for sample rates of {} and above. Compile with -double when a", hz(2.0 * fmax));
    let _ = writeln!(t, "// section sits far below the sample rate (a few Hz at 96 kHz).");
    if !io.controls.is_empty() {
        let _ = writeln!(t, "//");
        let _ = writeln!(t, "// Frozen controls:");
        for k in &io.controls {
            let taper = k.taper.as_deref().map(|x| format!(", {x} taper")).unwrap_or_default();
            let _ = writeln!(t, "//   {}.{} = {} ({}{})", ct(&k.part), ct(&k.key), k.value, ct(&k.kind), taper);
        }
    }
    if !io.linearized.is_empty() {
        let _ = writeln!(t, "//");
        let _ = writeln!(t, "// Linearized at the operating point: {}", ct(&io.linearized.join(", ")));
    }
    let _ = writeln!(t);
    let _ = writeln!(t, "declare name \"{}\";", quoted(&name));
    let _ = writeln!(t, "declare bspice_version \"{}\";", env!("CARGO_PKG_VERSION"));
    let _ = writeln!(t, "declare bspice_method \"sos\";");
    if let Some(src) = &o.source_name {
        let _ = writeln!(t, "declare bspice_source \"{}\";", quoted(src));
    }
    let _ = writeln!(t, "declare bspice_fmax \"{}\";", fmax);
    let _ = writeln!(t);
    let _ = writeln!(t, "import(\"stdfaust.lib\");");
    // one definition per path: h_<input>_<output>
    let mut names: Vec<Option<String>> = Vec::new();
    for (k, p) in paths.iter().enumerate() {
        let Some(s) = p else {
            names.push(None);
            continue;
        };
        let (i, j) = (k % inputs.len(), k / inputs.len());
        let id = format!("h_{}_{}", ident(&inputs[i]), ident(&outputs[j]));
        let id = if names.iter().flatten().any(|n| *n == id) { format!("{id}_{k}") } else { id };
        let _ = writeln!(t);
        let mut what = roots_text(s.poles, s.zeros);
        if s.cancelled > 0 {
            what += &format!(", {} pole-zero pair{} cancel", s.cancelled, if s.cancelled == 1 { "" } else { "s" });
        }
        if s.dropped_poles + s.dropped_zeros > 0 {
            what += &format!(", {} above {} folded into the gain", roots_text(s.dropped_poles, s.dropped_zeros), hz(fmax));
        }
        let _ = writeln!(t, "// {}: {}, self check {:.1e}", ct(&s.transfer), what, s.check);
        let mut stages: Vec<(String, String)> = s.sections.iter().map(|sec| (section_text(sec), sec.note.clone())).collect();
        if s.gain != 1.0 || stages.is_empty() {
            stages.push((format!("*({})", fnum(s.gain)), String::new()));
        }
        let pad = id.len() + 3;
        for (n, (code, note)) in stages.iter().enumerate() {
            let lead = if n == 0 { format!("{id} = ") } else { format!("{}: ", " ".repeat(pad - 2)) };
            let end = if n + 1 == stages.len() { ";" } else { "" };
            let comment = if note.is_empty() { String::new() } else { format!("  // {note}") };
            let _ = writeln!(t, "{lead}{code}{end}{comment}");
        }
        names.push(Some(id));
    }
    let _ = writeln!(t);
    if inputs.len() == 1 && outputs.len() == 1 {
        match &names[0] {
            Some(n) => {
                let _ = writeln!(t, "process = {n};");
            }
            None => {
                let _ = writeln!(t, "process = *(0.0);");
            }
        }
    } else {
        let args: Vec<String> = inputs.iter().map(|i| format!("x_{}", ident(i))).collect();
        let mut outs = Vec::new();
        for j in 0..outputs.len() {
            let terms: Vec<String> = (0..inputs.len()).filter_map(|i| names[j * inputs.len() + i].as_ref().map(|n| format!("({} : {n})", args[i]))).collect();
            outs.push(if terms.is_empty() { "0.0".to_string() } else { terms.join(" + ") });
        }
        let _ = writeln!(t, "process({}) = {};", args.join(", "), outs.join(",\n    "));
    }
    t
}
