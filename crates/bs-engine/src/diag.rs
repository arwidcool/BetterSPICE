//! Diagnostics: every problem the engine finds is one `Diag` with a direct
//! message and a one-line fix. See docs/ARCHITECTURE.md, "Diagnostics".

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Severity {
    Error,
    Warning,
}

/// Diagnostic codes (string constants so they serialize as-is).
pub mod codes {
    pub const E_NO_GROUND: &str = "E_NO_GROUND";
    pub const E_FLOATING_NET: &str = "E_FLOATING_NET";
    pub const E_UNCONNECTED_PIN: &str = "E_UNCONNECTED_PIN";
    pub const E_VSRC_LOOP: &str = "E_VSRC_LOOP";
    pub const E_VSRC_SHORT: &str = "E_VSRC_SHORT";
    pub const E_ISRC_OPEN: &str = "E_ISRC_OPEN";
    pub const E_PARAM: &str = "E_PARAM";
    pub const E_SINGULAR: &str = "E_SINGULAR";
    pub const E_NEWTON: &str = "E_NEWTON";
    pub const E_TIMESTEP: &str = "E_TIMESTEP";
    pub const E_MODEL: &str = "E_MODEL";
    /// Controller script compile or runtime error.
    pub const E_SCRIPT: &str = "E_SCRIPT";
    /// File could not be parsed as `.bsc` JSON.
    pub const E_PARSE: &str = "E_PARSE";
    /// A result that is not a finite number (overflow / 0 * inf in a model).
    pub const E_NUMERIC: &str = "E_NUMERIC";
    /// An isolated ground domain is wired to the main ground or to another domain.
    pub const W_ISO_TIED: &str = "W_ISO_TIED";
    /// A two-terminal part (resistor, capacitor, diode, LED) has both pins on one net: a wire runs across it.
    pub const W_PART_SHORTED: &str = "W_PART_SHORTED";
    /// The first run failed to converge and a retry with other settings worked (the convergence doctor).
    pub const W_CONVERGENCE_AIDS: &str = "W_CONVERGENCE_AIDS";
    /// A part runs over its power rating.
    pub const W_OVER_POWER: &str = "W_OVER_POWER";
    /// A part sees more voltage than its rating (a capacitor's working voltage, a semiconductor's Vmax, a diode's reverse voltage).
    pub const W_OVER_VOLTAGE: &str = "W_OVER_VOLTAGE";
    /// A part carries more current than its rating (an inductor's rated current, a diode's forward current, a transistor's Imax).
    pub const W_OVER_CURRENT: &str = "W_OVER_CURRENT";
    /// A diode or LED sits straight across an ideal voltage source: nothing limits its current.
    pub const W_DIODE_ACROSS_SOURCE: &str = "W_DIODE_ACROSS_SOURCE";
    /// A node voltage or a part current far outside any physical range (an ill-posed circuit: no resistance in a loop).
    pub const W_UNPHYSICAL: &str = "W_UNPHYSICAL";
    /// A noise analysis left out a part whose model has no noise generators, or the input has no path to the output.
    pub const W_NOISE_MODEL: &str = "W_NOISE_MODEL";
    /// A pole-zero result that does not reproduce the AC response, or a part the pole-zero analysis cannot handle.
    pub const W_PZ: &str = "W_PZ";
    /// A loop-gain result to read with care: several crossovers, or none in the sweep.
    pub const W_LOOP: &str = "W_LOOP";
    /// A Faust export to read with care: parts linearized at the operating point, frozen controls, poles and zeros
    /// replaced by their low-frequency value, an input an output does not use.
    pub const W_FAUST: &str = "W_FAUST";
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Diag {
    pub severity: Severity,
    /// E_FLOATING_NET, E_VSRC_LOOP, E_NEWTON, ... (see [`codes`]).
    pub code: String,
    /// One direct sentence naming the thing.
    pub message: String,
    /// One short action.
    pub fix: String,
    /// Part ids to highlight.
    #[serde(default)]
    pub parts: Vec<String>,
    /// Grid points to highlight.
    #[serde(default)]
    pub at: Vec<[i32; 2]>,
    /// Simulation time when it happened.
    #[serde(default)]
    pub time: Option<f64>,
    /// Setup changes that make the fix: `{"method": "gear", "maxStep": 2e-7}` (the transient Setup's field names, as in
    /// `sim.simulate`). The "Fix convergence" button writes them; absent for every other diagnostic.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub apply: Option<serde_json::Value>,
}

impl Diag {
    pub fn error(code: &str, message: impl Into<String>, fix: impl Into<String>) -> Diag {
        Diag {
            severity: Severity::Error,
            code: code.to_string(),
            message: message.into(),
            fix: fix.into(),
            parts: Vec::new(),
            at: Vec::new(),
            time: None,
            apply: None,
        }
    }
    pub fn warning(code: &str, message: impl Into<String>, fix: impl Into<String>) -> Diag {
        Diag { severity: Severity::Warning, ..Diag::error(code, message, fix) }
    }
    pub fn with_parts<I, S>(mut self, parts: I) -> Diag
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        for p in parts {
            let p = p.into();
            if !self.parts.contains(&p) {
                self.parts.push(p);
            }
        }
        self
    }
    pub fn with_at<I: IntoIterator<Item = [i32; 2]>>(mut self, at: I) -> Diag {
        for a in at {
            if !self.at.contains(&a) {
                self.at.push(a);
            }
        }
        self
    }
    pub fn with_apply(mut self, apply: serde_json::Value) -> Diag {
        self.apply = Some(apply);
        self
    }
    pub fn at_time(mut self, t: f64) -> Diag {
        self.time = Some(t);
        self
    }
    pub fn is_error(&self) -> bool {
        self.severity == Severity::Error
    }
}

impl std::fmt::Display for Diag {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {} {}", self.code, self.message, self.fix)
    }
}

/// True if any diag is an error.
pub fn has_errors(d: &[Diag]) -> bool {
    d.iter().any(|x| x.is_error())
}

/// Engineering formatting for messages: 4.7 kΩ, 12 mV, 1.5 µs.
pub fn eng(v: f64, unit: &str) -> String {
    if !v.is_finite() {
        return format!("{v} {unit}");
    }
    let a = v.abs();
    if a == 0.0 {
        return format!("0 {unit}");
    }
    if a < 1e-15 {
        // below femto: plain exponent (time steps of 1e-19 s must not read as "0 s")
        return format!("{v:.2e} {unit}");
    }
    if a >= 1e15 {
        // past tera: an exponent too (1e300 s was written out in 289 digits, D32)
        return format!("{v:.3e} {unit}");
    }
    const P: [(f64, &str); 10] = [
        (1e12, "T"),
        (1e9, "G"),
        (1e6, "M"),
        (1e3, "k"),
        (1.0, ""),
        (1e-3, "m"),
        (1e-6, "µ"),
        (1e-9, "n"),
        (1e-12, "p"),
        (1e-15, "f"),
    ];
    for (m, p) in P {
        if a >= m * 0.9995 {
            let x = v / m;
            let s = format!("{:.3}", x);
            let s = s.trim_end_matches('0').trim_end_matches('.').to_string();
            return format!("{s} {p}{unit}");
        }
    }
    format!("{v:e} {unit}")
}
