#![forbid(unsafe_code)]
//! bs-parts: the `.bspart` part standard (docs/BSPART.md).
//!
//! * [`load`] parses and validates a `.bspart` JSON text.
//! * [`validate`] checks a parsed [`Part`] against its template (`parts/templates/<name>.json`, embedded at build time).
//! * [`to_bsc_part`] maps a part to a `.bsc` device type and parameters (docs/DEVICES.md).
//!
//! Every [`Issue`] names the JSON path, the value and what is allowed.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::fmt;

mod templates;
pub mod quick;
pub mod symbol;
pub use symbol::{validate_symbol, SymPin, Symbol};
pub use quick::{basic_defaults, quick_model, QuickDiag, QuickModel, QUICK_KINDS};
pub use templates::{template_for_kind, template_names, templates, Curve as TemplateCurve, Field, Template};

/// Thermal voltage at 27 °C, used to derive diode saturation currents.
pub const VT: f64 = 0.025852;

// ------------------------------------------------------------------ data model

/// A value read from a datasheet: any of min / typ / max plus unit, test conditions and where it came from.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct Quantity {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub typ: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unit: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub conditions: BTreeMap<String, f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<Source>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unverified: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

impl Quantity {
    /// The value a simulation should use: typ, else the midpoint of min and max, else whichever exists.
    pub fn nominal(&self) -> Option<f64> {
        match (self.min, self.typ, self.max) {
            (_, Some(t), _) => Some(t),
            (Some(a), None, Some(b)) => Some(0.5 * (a + b)),
            (Some(a), None, None) => Some(a),
            (None, None, Some(b)) => Some(b),
            _ => None,
        }
    }
    pub fn cond(&self, key: &str) -> Option<f64> {
        self.conditions.get(key).copied()
    }
}

/// Accepts a bare number (shorthand for `{typ: n}`) or a full quantity object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum QuantityIn {
    Number(f64),
    Full(Quantity),
}

impl QuantityIn {
    pub fn into_quantity(self) -> Quantity {
        match self {
            QuantityIn::Number(n) => Quantity { typ: Some(n), ..Default::default() },
            QuantityIn::Full(q) => q,
        }
    }
}

fn de_quantities<'de, D: serde::Deserializer<'de>>(d: D) -> Result<BTreeMap<String, Quantity>, D::Error> {
    let m: BTreeMap<String, QuantityIn> = BTreeMap::deserialize(d)?;
    Ok(m.into_iter().map(|(k, v)| (k, v.into_quantity())).collect())
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct Source {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub table: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub row: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub figure: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub datasheet: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct Identity {
    #[serde(default)]
    pub mpn: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manufacturer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub family: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub aliases: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub polarity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub topology: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub function: Option<String>,
    /// Device variant for controller / driver kinds (pwmctl: vmode, cmode, ...; gatedrv: low, half_bridge, ...).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub variant: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lifecycle: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct Pin {
    pub number: String,
    #[serde(default)]
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub function: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct Package {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mounting: Option<String>,
    #[serde(default)]
    pub pins: Vec<Pin>,
    #[serde(default, deserialize_with = "de_quantities", skip_serializing_if = "BTreeMap::is_empty")]
    pub fields: BTreeMap<String, Quantity>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct Curve {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub x: Option<String>,
    #[serde(default)]
    pub x_unit: String,
    #[serde(default)]
    pub y_unit: String,
    #[serde(default)]
    pub points: Vec<[f64; 2]>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub conditions: BTreeMap<String, f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<Source>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unverified: bool,
    /// bspart 1.1: axis scales, `"lin"` or `"log"`. Absent: log x for frequency curves, linear otherwise.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub x_scale: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub y_scale: Option<String>,
    /// bspart 1.1: the points were read off an image of the graph (digitized), not typed from a table.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub digitized: bool,
    /// bspart 1.1: free note (which figure or line of a family).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    /// Unknown keys of a later minor version, kept on save.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct LiveModel {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub variant: Option<String>,
    #[serde(default, skip_serializing_if = "Map::is_empty")]
    pub p: Map<String, Value>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub pins: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct SpiceModel {
    pub file: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, rename = "type", skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dialect: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pins: Vec<String>,
    #[serde(default)]
    pub encrypted: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct Model {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub live: Option<LiveModel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spice: Option<SpiceModel>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct Datasheet {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub date: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct Provenance {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub datasheet: Option<Datasheet>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub verified_by: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
}

/// One `.bspart` file.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct Part {
    pub bspart: String,
    pub kind: String,
    #[serde(default)]
    pub identity: Identity,
    #[serde(default)]
    pub package: Package,
    #[serde(default, deserialize_with = "de_quantities", skip_serializing_if = "BTreeMap::is_empty")]
    pub electrical: BTreeMap<String, Quantity>,
    #[serde(default, deserialize_with = "de_quantities", skip_serializing_if = "BTreeMap::is_empty")]
    pub noise: BTreeMap<String, Quantity>,
    #[serde(default, deserialize_with = "de_quantities", skip_serializing_if = "BTreeMap::is_empty")]
    pub thermal: BTreeMap<String, Quantity>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub curves: BTreeMap<String, Curve>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<Model>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provenance: Option<Provenance>,
    /// Custom schematic symbol (docs/SYMBOL_FORMAT.md §7); absent = the device's built-in symbol.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub symbol: Option<Symbol>,
    /// Unknown top-level keys, kept on save.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Part {
    /// Looks a field up in whichever section its template group puts it.
    pub fn get(&self, key: &str) -> Option<&Quantity> {
        self.electrical
            .get(key)
            .or_else(|| self.noise.get(key))
            .or_else(|| self.thermal.get(key))
            .or_else(|| self.package.fields.get(key))
    }
    pub fn nominal(&self, key: &str) -> Option<f64> {
        self.get(key).and_then(Quantity::nominal)
    }
    /// Number of values marked `unverified`.
    pub fn unverified_count(&self) -> usize {
        [&self.electrical, &self.noise, &self.thermal, &self.package.fields]
            .iter()
            .flat_map(|m| m.values())
            .filter(|q| q.unverified)
            .count()
            + self.curves.values().filter(|c| c.unverified).count()
    }
}

// ------------------------------------------------------------------ issues

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum Severity {
    Error,
    Warning,
}

/// One validation finding. `path` is the JSON path (`electrical.vdo.typ`), `message` the full sentence.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Issue {
    pub severity: Severity,
    pub path: String,
    pub message: String,
}

impl Issue {
    fn err(path: impl Into<String>, msg: impl Into<String>) -> Issue {
        let path = path.into();
        let message = format!("{}: {}", path, msg.into());
        Issue { severity: Severity::Error, path, message }
    }
    fn warn(path: impl Into<String>, msg: impl Into<String>) -> Issue {
        let path = path.into();
        let message = format!("{}: {}", path, msg.into());
        Issue { severity: Severity::Warning, path, message }
    }
    pub fn is_error(&self) -> bool {
        self.severity == Severity::Error
    }
}

impl fmt::Display for Issue {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self.severity {
            Severity::Error => write!(f, "error: {}", self.message),
            Severity::Warning => write!(f, "warning: {}", self.message),
        }
    }
}

/// Formats a number with its unit for messages: `25 V`, `2.5e-7 A`, `1000 Hz`.
pub fn fmt_val(v: f64, unit: &str) -> String {
    let a = v.abs();
    let num = if v == 0.0 || (1e-3..1e6).contains(&a) {
        let s = format!("{:.6}", v);
        let s = s.trim_end_matches('0').trim_end_matches('.').to_string();
        if s == "-0" { "0".to_string() } else { s }
    } else {
        format!("{:e}", v)
    };
    if unit.is_empty() { num } else { format!("{} {}", num, unit) }
}

// ------------------------------------------------------------------ load / validate

/// Parses a `.bspart` JSON text and validates it. Returns the part when there are no errors
/// (warnings are dropped; use [`load_with_warnings`] to keep them).
pub fn load(json: &str) -> Result<Part, Vec<Issue>> {
    load_with_warnings(json).map(|(p, _)| p)
}

/// Like [`load`] but also returns the warnings.
pub fn load_with_warnings(json: &str) -> Result<(Part, Vec<Issue>), Vec<Issue>> {
    let raw: Value = serde_json::from_str(json).map_err(|e| {
        vec![Issue::err("(file)", format!("not valid JSON at line {} column {}: {}", e.line(), e.column(), e))]
    })?;
    let mut pre = Vec::new();
    if let Some(obj) = raw.as_object() {
        if !obj.contains_key("bspart") {
            pre.push(Issue::err("bspart", "missing. The first key must be \"bspart\": \"1.0\""));
        }
        if !obj.contains_key("kind") {
            pre.push(Issue::err("kind", format!("missing. Expected one of {}", known_kinds().join(", "))));
        }
    } else {
        pre.push(Issue::err("(file)", "the top level must be a JSON object"));
    }
    if !pre.is_empty() {
        return Err(pre);
    }
    let part: Part = serde_json::from_value(raw).map_err(|e| vec![Issue::err("(file)", format!("wrong shape: {}", e))])?;
    let issues = validate(&part);
    if issues.iter().any(Issue::is_error) {
        Err(issues)
    } else {
        Ok((part, issues))
    }
}

pub fn known_kinds() -> Vec<&'static str> {
    templates().iter().map(|t| t.kind.as_str()).collect()
}

fn is_sha256(s: &str) -> bool {
    s.len() == 64 && s.chars().all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c))
}

/// Validates a parsed part against its template. Returns errors and warnings (empty = valid).
pub fn validate(part: &Part) -> Vec<Issue> {
    let mut out = Vec::new();
    let major_ok = part.bspart.split('.').next() == Some("1") && part.bspart.split('.').count() == 2
        && part.bspart.split('.').all(|s| !s.is_empty() && s.chars().all(|c| c.is_ascii_digit()));
    if !major_ok {
        out.push(Issue::err("bspart", format!("version \"{}\" is not supported. This reader handles 1.x", part.bspart)));
    }
    let tpl = match template_for_kind(&part.kind) {
        Some(t) => t,
        None => {
            out.push(Issue::err("kind", format!("\"{}\" is not a known kind. Expected one of {}", part.kind, known_kinds().join(", "))));
            return out;
        }
    };
    if part.identity.mpn.trim().is_empty() {
        out.push(Issue::err("identity.mpn", "missing. Every part needs its manufacturer part number"));
    }
    check_enum(&mut out, "identity.polarity", part.identity.polarity.as_deref(), &["n", "p"]);
    check_enum(&mut out, "identity.topology", part.identity.topology.as_deref(), &["series", "shunt"]);
    check_enum(&mut out, "identity.function", part.identity.function.as_deref(), &["not", "and", "or", "nand", "nor", "xor"]);
    check_enum(&mut out, "identity.lifecycle", part.identity.lifecycle.as_deref(), &["active", "nrnd", "obsolete"]);
    check_enum(&mut out, "package.mounting", part.package.mounting.as_deref(), &["smd", "tht", "chassis", "module"]);

    // sections
    let sections: [(&str, &BTreeMap<String, Quantity>); 4] = [
        ("electrical", &part.electrical),
        ("noise", &part.noise),
        ("thermal", &part.thermal),
        ("package.fields", &part.package.fields),
    ];
    for (sec, map) in sections.iter() {
        for (key, q) in map.iter() {
            let path = format!("{}.{}", sec, key);
            match tpl.field(key) {
                None => out.push(Issue::warn(&path, format!("unknown key for {}. Kept but ignored", tpl.kind))),
                Some(f) => {
                    if f.section() != *sec {
                        out.push(Issue::err(&path, format!(
                            "belongs in \"{}\" (template group \"{}\"), not \"{}\"", f.section(), f.group, sec)));
                    }
                    check_quantity(&mut out, &path, q, f);
                }
            }
        }
    }
    for f in tpl.fields.iter().filter(|f| f.required) {
        if part.get(&f.key).is_none() {
            out.push(Issue::err(format!("{}.{}", f.section(), f.key), format!(
                "missing. Required by {} for simulation ({}, {})", tpl.kind, f.label, f.symbol)));
        }
    }

    // curves
    for (key, c) in part.curves.iter() {
        let path = format!("curves.{}", key);
        match tpl.curves.iter().find(|tc| tc.key == *key) {
            None => out.push(Issue::warn(&path, format!("unknown curve for {}. Kept but ignored", tpl.kind))),
            Some(tc) => {
                if c.x_unit != tc.x_unit {
                    out.push(Issue::err(format!("{}.x_unit", path), format!("\"{}\" does not match the template unit \"{}\"", c.x_unit, tc.x_unit)));
                }
                if c.y_unit != tc.y_unit {
                    out.push(Issue::err(format!("{}.y_unit", path), format!("\"{}\" does not match the template unit \"{}\"", c.y_unit, tc.y_unit)));
                }
            }
        }
        if c.points.is_empty() {
            out.push(Issue::err(format!("{}.points", path), "empty. A curve needs at least one [x, y] point"));
        }
        let scale_ok = |v: &Option<String>| v.as_deref().map_or(true, |s| s == "lin" || s == "log");
        if !scale_ok(&c.x_scale) {
            out.push(Issue::err(format!("{}.x_scale", path), format!("\"{}\" is not a scale. Use \"lin\" or \"log\"", c.x_scale.as_deref().unwrap_or(""))));
        }
        if !scale_ok(&c.y_scale) {
            out.push(Issue::err(format!("{}.y_scale", path), format!("\"{}\" is not a scale. Use \"lin\" or \"log\"", c.y_scale.as_deref().unwrap_or(""))));
        }
        if part.bspart == "1.0" && (c.x_scale.is_some() || c.y_scale.is_some() || c.digitized || c.note.is_some()) {
            out.push(Issue::warn(&path, "uses x_scale, y_scale, digitized or note, which are new in bspart 1.1, and the file says 1.0 (kept)".to_string()));
        }
        for (i, p) in c.points.iter().enumerate() {
            if c.x_scale.as_deref() == Some("log") && p[0].is_finite() && p[0] <= 0.0 {
                out.push(Issue::err(format!("{}.points[{}]", path, i), format!("x {} is not above zero, and the x axis is logarithmic", fmt_val(p[0], &c.x_unit))));
            }
            if c.y_scale.as_deref() == Some("log") && p[1].is_finite() && p[1] <= 0.0 {
                out.push(Issue::err(format!("{}.points[{}]", path, i), format!("y {} is not above zero, and the y axis is logarithmic", fmt_val(p[1], &c.y_unit))));
            }
        }
        for (i, w) in c.points.windows(2).enumerate() {
            if !(w[1][0] > w[0][0]) {
                out.push(Issue::err(format!("{}.points[{}]", path, i + 1), format!(
                    "x {} is not greater than the previous x {}. Points must be sorted by strictly increasing x",
                    fmt_val(w[1][0], &c.x_unit), fmt_val(w[0][0], &c.x_unit))));
            }
        }
        for (i, p) in c.points.iter().enumerate() {
            if !p[0].is_finite() || !p[1].is_finite() {
                out.push(Issue::err(format!("{}.points[{}]", path, i), "contains a non-finite number"));
            }
        }
    }

    // package pins
    let mut seen: Vec<&str> = Vec::new();
    for (i, pin) in part.package.pins.iter().enumerate() {
        if pin.number.trim().is_empty() {
            out.push(Issue::err(format!("package.pins[{}].number", i), "empty. Give the pin number as printed in the pinout"));
        } else if seen.contains(&pin.number.as_str()) {
            out.push(Issue::err(format!("package.pins[{}].number", i), format!("\"{}\" is used twice", pin.number)));
        }
        seen.push(pin.number.as_str());
    }

    // model
    if let Some(m) = &part.model {
        if let Some(live) = &m.live {
            if let Some(dev) = &live.device {
                let allowed = tpl.allowed_devices();
                if !allowed.iter().any(|d| d == dev) {
                    out.push(Issue::err("model.live.device", format!(
                        "\"{}\" is not allowed for {}. Expected {}", dev, tpl.kind, allowed.join(" or "))));
                }
            }
            for (k, v) in live.p.iter() {
                if !(v.is_number() || v.is_string() || v.is_boolean()) {
                    out.push(Issue::err(format!("model.live.p.{}", k), "must be a number, string or boolean"));
                } else if let Some(x) = v.as_f64() {
                    if !x.is_finite() {
                        out.push(Issue::err(format!("model.live.p.{}", k), "must be finite"));
                    }
                }
            }
            if !part.package.pins.is_empty() {
                let nums: Vec<&str> = part.package.pins.iter().map(|p| p.number.as_str()).collect();
                for (dev_pin, num) in live.pins.iter() {
                    if !nums.contains(&num.as_str()) {
                        out.push(Issue::err(format!("model.live.pins.{}", dev_pin), format!(
                            "package pin \"{}\" does not exist. Package pins are {}", num, nums.join(", "))));
                    }
                }
            }
        }
        if let Some(sp) = &m.spice {
            if sp.file.trim().is_empty() {
                out.push(Issue::err("model.spice.file", "empty. Give the model file path relative to the .bspart file"));
            }
            if let Some(h) = &sp.sha256 {
                if !is_sha256(h) {
                    out.push(Issue::err("model.spice.sha256", format!("\"{}\" is not 64 lowercase hex characters", h)));
                }
            }
            check_enum(&mut out, "model.spice.dialect", sp.dialect.as_deref(), &["spice3", "pspice", "ltspice", "hspice"]);
            check_enum(&mut out, "model.spice.type", sp.kind.as_deref(), &["subckt", "model"]);
        }
    }
    if let Some(ds) = part.provenance.as_ref().and_then(|p| p.datasheet.as_ref()) {
        if let Some(h) = &ds.sha256 {
            if !is_sha256(h) {
                out.push(Issue::err("provenance.datasheet.sha256", format!("\"{}\" is not 64 lowercase hex characters", h)));
            }
        }
    }
    if let Some(sym) = &part.symbol {
        let pk: Vec<String> = part.package.pins.iter().map(|p| p.number.clone()).collect();
        out.extend(validate_symbol(sym, "symbol.", if pk.is_empty() { None } else { Some(&pk) }));
    }
    for (k, _) in part.extra.iter() {
        out.push(Issue::warn(k.as_str(), "unknown top-level key. Kept but ignored"));
    }
    out
}

fn check_enum(out: &mut Vec<Issue>, path: &str, v: Option<&str>, allowed: &[&str]) {
    if let Some(v) = v {
        if !allowed.contains(&v) {
            out.push(Issue::err(path, format!("\"{}\" is not allowed. Expected one of {}", v, allowed.join(", "))));
        }
    }
}

fn check_quantity(out: &mut Vec<Issue>, path: &str, q: &Quantity, f: &Field) {
    if q.min.is_none() && q.typ.is_none() && q.max.is_none() {
        out.push(Issue::err(path, "has none of min, typ, max. Give at least one"));
    }
    if let Some(u) = &q.unit {
        if *u != f.unit {
            out.push(Issue::err(format!("{}.unit", path), format!(
                "\"{}\" does not match the template unit \"{}\". Store values in SI base units", u, f.unit)));
        }
    }
    let (lo, hi) = (f.range[0], f.range[1]);
    for (name, v) in [("min", q.min), ("typ", q.typ), ("max", q.max)] {
        if let Some(v) = v {
            if !v.is_finite() {
                out.push(Issue::err(format!("{}.{}", path, name), "is not a finite number"));
            } else if v < lo || v > hi {
                out.push(Issue::err(format!("{}.{}", path, name), format!(
                    "{} is outside the allowed range {} to {}", fmt_val(v, &f.unit), fmt_val(lo, &f.unit), fmt_val(hi, &f.unit))));
            }
        }
    }
    let pairs = [("min", q.min, "typ", q.typ), ("typ", q.typ, "max", q.max), ("min", q.min, "max", q.max)];
    for (an, a, bn, b) in pairs {
        if let (Some(a), Some(b)) = (a, b) {
            if a > b {
                out.push(Issue::err(path, format!(
                    "{} {} is greater than {} {}. Expected min ≤ typ ≤ max", an, fmt_val(a, &f.unit), bn, fmt_val(b, &f.unit))));
                break;
            }
        }
    }
    if let Some(p) = q.source.as_ref().and_then(|s| s.page) {
        if p < 1 {
            out.push(Issue::err(format!("{}.source.page", path), format!("{} is not a page number. Pages start at 1", p)));
        }
    }
}

// ------------------------------------------------------------------ mapping to .bsc

/// A `.bsc` part without geometry: `type`, optional `variant`, parameters `p`, and which package pin
/// each device pin (DEVICES.md order) uses.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct BscPart {
    #[serde(rename = "type")]
    pub device: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub variant: Option<String>,
    pub p: Map<String, Value>,
    /// Device pin names in DEVICES.md order.
    pub pin_names: Vec<String>,
    /// Device pin name -> package pin number (only for pins the package maps).
    pub pin_map: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum MapError {
    /// The kind has no live device yet (e.g. crystals); simulate it through `model.spice`.
    NoLiveDevice { kind: String },
    /// A value needed for the mapping is missing.
    Missing { path: String, why: String },
    /// The part does not validate.
    Invalid(Vec<Issue>),
    /// A device pin cannot be placed on the part's custom symbol (SYMBOL_FORMAT.md §7).
    Symbol(String),
}

impl fmt::Display for MapError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            MapError::NoLiveDevice { kind } => write!(f,
                "{} has no live-view device yet. Place it with a vendor SPICE model (model.spice) and use Simulate", kind),
            MapError::Missing { path, why } => write!(f, "{}: missing; {}", path, why),
            MapError::Symbol(m) => write!(f, "{}", m),
            MapError::Invalid(v) => {
                let msgs: Vec<String> = v.iter().filter(|i| i.is_error()).map(|i| i.message.clone()).collect();
                write!(f, "part is invalid: {}", msgs.join(", "))
            }
        }
    }
}

impl std::error::Error for MapError {}

fn pin_names(device: &str, variant: Option<&str>) -> Vec<&'static str> {
    match device {
        "res" | "cap" | "ind" | "fuse" | "switch" => vec!["a", "b"],
        "diode" | "led" => vec!["anode", "cathode"],
        "npn" | "pnp" | "igbt" => vec!["c", "b", "e"],
        "nmos" | "pmos" => if variant == Some("4pin") { vec!["d", "g", "s", "b"] } else { vec!["d", "g", "s"] },
        "njf" | "pjf" => vec!["d", "g", "s"],
        "opamp" => match variant {
            Some("3pin") => vec!["in+", "in-", "out"],
            Some("8pin") => vec!["in+", "in-", "out", "v+", "v-", "null1", "null2"],
            Some("sd") => vec!["in+", "in-", "out", "v+", "v-", "en"],
            _ => vec!["in+", "in-", "out", "v+", "v-"],
        },
        "comparator" => vec!["in+", "in-", "out", "v+", "v-"],
        "vref" => if variant == Some("shunt") { vec!["cathode", "anode", "ref"] } else { vec!["out", "gnd"] },
        "timer555" => vec!["gnd", "trig", "out", "reset", "ctrl", "thr", "dis", "vcc"],
        "reg" => vec!["in", "out", "gnd"],
        "xfmr" => vec!["p1", "p2", "s1", "s2"],
        "vswitch" => vec!["a", "b", "c+", "c-"],
        "not" => vec!["in", "out"],
        "and" | "or" | "nand" | "nor" | "xor" => vec!["in1", "in2", "out"],
        "ctrl" => vec!["ain0", "out0", "gnd"],
        "pwmctl" => vec!["vin", "gnd", "fb", "comp", "cs", "gate", "ss", "en", "rt"],
        "gatedrv" => match variant {
            Some("half_bridge") => vec!["hin", "lin", "vdd", "gnd", "ho", "hs", "lo", "vb"],
            Some("high_boot") => vec!["in", "vdd", "gnd", "ho", "hs", "vb"],
            _ => vec!["in", "vdd", "gnd", "out"],
        },
        "ledctl" => vec!["vin", "gnd", "cs", "gate", "dim"],
        "chgctl" => vec!["vin", "bat", "gnd", "cs", "gate"],
        "vco" => vec!["ctrl", "out", "gnd"],
        _ => vec![],
    }
}

/// Package pin functions that feed each device pin (when the names differ).
fn pin_aliases(device: &str, dev_pin: &str) -> &'static [&'static str] {
    match (device, dev_pin) {
        ("vswitch", "a") => &["no", "a"],
        ("vswitch", "b") => &["com", "b"],
        ("vswitch", "c+") => &["coil+", "c+"],
        ("vswitch", "c-") => &["coil-", "c-"],
        _ => &[],
    }
}

/// Maps a part to a `.bsc` device (DEVICES.md) with parameters. `model.live.p` overrides derived values.
pub fn to_bsc_part(part: &Part) -> Result<BscPart, MapError> {
    let issues = validate(part);
    if issues.iter().any(Issue::is_error) {
        return Err(MapError::Invalid(issues));
    }
    let tpl = template_for_kind(&part.kind).expect("validated");
    let n = |k: &str| part.nominal(k);
    let need = |k: &str, why: &str| -> Result<f64, MapError> {
        part.nominal(k).ok_or_else(|| MapError::Missing {
            path: format!("{}.{}", tpl.field(k).map(|f| f.section()).unwrap_or("electrical"), k),
            why: why.to_string(),
        })
    };
    let mut p = Map::new();
    let set = |p: &mut Map<String, Value>, k: &str, v: Option<f64>| {
        if let Some(v) = v {
            if v.is_finite() {
                p.insert(k.to_string(), Value::from(v));
            }
        }
    };
    let diode_is = |vf_key: &str, n_id: f64| -> Option<f64> {
        let q = part.get(vf_key)?;
        let vf = q.typ.or(q.max).or(q.min)?;
        let i = q.cond("if").unwrap_or(0.01);
        Some(i / ((vf / (n_id * VT)).exp() - 1.0))
    };
    let mut variant: Option<String> = None;
    let device: String;
    match part.kind.as_str() {
        "passive.resistor" => { device = "res".into(); set(&mut p, "r", Some(need("resistance", "the resistor value is the only simulation parameter")?)); }
        "passive.capacitor" => {
            device = "cap".into();
            set(&mut p, "c", Some(need("capacitance", "needed for C")?));
            set(&mut p, "esr", n("esr"));
        }
        "passive.inductor" => {
            device = "ind".into();
            set(&mut p, "l", Some(need("inductance", "needed for L")?));
            set(&mut p, "dcr", n("dcr"));
        }
        "passive.transformer" => {
            device = "xfmr".into();
            set(&mut p, "lp", Some(need("lp", "needed for the primary inductance")?));
            set(&mut p, "ratio", Some(need("turns_ratio", "needed for the turns ratio")?));
            let k = n("coupling").or_else(|| match (n("leakage_inductance"), n("lp")) {
                (Some(ll), Some(lp)) if lp > 0.0 && ll < lp => Some((1.0 - ll / lp).sqrt()),
                _ => None,
            });
            set(&mut p, "k", k);
        }
        "diode.rectifier" | "diode.schottky" => {
            device = "diode".into();
            let schottky = part.kind == "diode.schottky";
            variant = Some(if schottky { "schottky".into() } else if n("if_avg").map_or(false, |i| i < 0.5) { "signal".into() } else { "rectifier".into() });
            let nid = n("n_ideality").unwrap_or(if schottky { 1.0 } else { 1.8 });
            set(&mut p, "n", Some(nid));
            set(&mut p, "is", diode_is("vf", nid));
            set(&mut p, "rs", n("rs"));
            set(&mut p, "bv", n("vrrm"));
            set(&mut p, "cj0", n("cj"));
            set(&mut p, "tt", n("trr").map(|t| t / 1.5));
        }
        "diode.zener" => {
            device = "diode".into();
            variant = Some("zener".into());
            let nid = 1.5;
            set(&mut p, "n", Some(nid));
            let vf = part.get("vf").and_then(|q| q.typ.or(q.max)).unwrap_or(0.8);
            let iff = part.get("vf").and_then(|q| q.cond("if")).unwrap_or(0.01);
            set(&mut p, "is", Some(iff / ((vf / (nid * VT)).exp() - 1.0)));
            let vzq = part.get("vz").expect("required");
            // V_Z is quoted at I_ZT across the whole part: the junction breaks down at V_Z - I_ZT * Z_ZT
            let iz = vzq.cond("iz").unwrap_or(0.005);
            set(&mut p, "bv", Some(need("vz", "needed for the breakdown voltage")? - iz * n("zzt").unwrap_or(0.0)));
            set(&mut p, "ibv", Some(iz));
            set(&mut p, "rs", n("zzt"));
        }
        "diode.tvs" => {
            device = "diode".into();
            variant = Some("tvs".into());
            let vbr = need("vbr", "needed for the breakdown voltage")?;
            let vc = need("vc", "needed for the clamping slope")?;
            let ipp = need("ipp", "needed for the clamping slope")?;
            set(&mut p, "n", Some(1.5));
            set(&mut p, "is", Some(1e-12));
            set(&mut p, "bv", Some(vbr));
            set(&mut p, "ibv", Some(part.get("vbr").and_then(|q| q.cond("iz")).unwrap_or(1e-3)));
            set(&mut p, "rs", Some(((vc - vbr) / ipp).max(0.0)));
            set(&mut p, "cj0", n("cj"));
        }
        "diode.led" => {
            device = "led".into();
            let nid = n("n_ideality").unwrap_or(1.9);
            let rs = n("rs").unwrap_or(2.0);
            let q = part.get("vf").expect("required");
            let vf = q.nominal().unwrap_or(2.0);
            let i = q.cond("if").unwrap_or(0.02);
            let vj = (vf - i * rs).max(0.3);
            p.insert("is".into(), Value::from(i / ((vj / (nid * VT)).exp() - 1.0)));
            set(&mut p, "n", Some(nid));
            set(&mut p, "rs", Some(rs));
            if let Some(c) = &part.identity.color {
                p.insert("color".into(), Value::from(c.clone()));
            }
        }
        "transistor.npn" | "transistor.pnp" => {
            device = if part.kind.ends_with("npn") { "npn".into() } else { "pnp".into() };
            set(&mut p, "bf", Some(need("hfe", "needed for the current gain")?));
            set(&mut p, "vaf", n("vaf"));
            if let Some(q) = part.get("vbe") {
                let vbe = q.nominal().unwrap_or(0.65).abs();
                let ic = q.cond("ic").map(f64::abs).unwrap_or(0.01);
                p.insert("is".into(), Value::from(ic / (vbe / VT).exp()));
            }
            set(&mut p, "cjc", n("cob"));
            set(&mut p, "cje", n("cib"));
        }
        "transistor.nmos" | "transistor.pmos" => {
            let nch = part.kind.ends_with("nmos");
            device = if nch { "nmos".into() } else { "pmos".into() };
            let vth = need("vgs_th", "needed for the threshold voltage")?.abs();
            let rq = part.get("rds_on").expect("required");
            let rds = rq.typ.or(rq.max).or(rq.min).unwrap_or(1.0);
            let vgs = rq.cond("vgs").map(f64::abs).unwrap_or(10.0);
            let kp = if vgs > vth { 1.0 / (rds * (vgs - vth)) } else { 1.0 / rds };
            set(&mut p, "vto", Some(if nch { vth } else { -vth }));
            set(&mut p, "kp", Some(kp));
            if let (Some(ciss), Some(crss)) = (n("ciss"), n("crss")) {
                set(&mut p, "cgs", Some((ciss - crss).max(0.0)));
                set(&mut p, "cgd", Some(crss));
            }
            let signal_pins = part.package.pins.iter().filter(|p| p.number != "tab").count();
            let power = n("id_max").map_or(false, |i| i >= 1.0);
            if power || signal_pins == 3 {
                p.insert("bodyDiode".into(), Value::from(1));
            }
            variant = Some(if power { "power".into() } else { "enh".into() });
        }
        "transistor.jfet" => {
            let pch = part.identity.polarity.as_deref() == Some("p");
            device = if pch { "pjf".into() } else { "njf".into() };
            let voff = need("vgs_off", "needed for the pinch-off voltage")?;
            let idss = need("idss", "needed for beta = I_DSS / V_GS(off)^2")?;
            set(&mut p, "vto", Some(voff));
            set(&mut p, "beta", Some(idss / (voff * voff)));
        }
        "transistor.igbt" => {
            device = "igbt".into();
            let vth = need("vge_th", "needed for the gate threshold")?;
            set(&mut p, "vth", Some(vth));
            let q = part.get("vce_sat").expect("required");
            set(&mut p, "vce_sat", q.nominal());
            if let (Some(ic), Some(vge)) = (q.cond("ic"), q.cond("vgs")) {
                if vge > vth {
                    set(&mut p, "kp", Some(2.0 * ic / ((vge - vth) * (vge - vth))));
                }
            }
        }
        "analog.opamp" => {
            device = "opamp".into();
            variant = Some("5pin".into());
            let db = need("avol", "needed for the open-loop gain")?;
            set(&mut p, "gain", Some(10f64.powf(db / 20.0)));
            set(&mut p, "gbw", Some(need("gbw", "needed for the gain-bandwidth product")?));
            set(&mut p, "slew", Some(need("slew", "needed for the slew rate")?));
            set(&mut p, "vos", n("vos"));
            set(&mut p, "iq", n("iq"));
            set(&mut p, "rout", n("rout"));
            set(&mut p, "rail", n("vout_swing_headroom"));
        }
        "analog.comparator" => {
            device = "comparator".into();
            set(&mut p, "tpd", Some(need("tpd", "needed for the propagation delay")?));
            set(&mut p, "hyst", n("hyst"));
            set(&mut p, "opendrain", Some(if n("output_type").unwrap_or(0.0) >= 0.5 { 1.0 } else { 0.0 }));
        }
        "analog.reference" => {
            device = "vref".into();
            if part.identity.topology.as_deref() == Some("shunt") {
                variant = Some("shunt".into());
            }
            set(&mut p, "v", Some(need("vref", "needed for the reference voltage")?));
            set(&mut p, "rout", n("zout"));
        }
        "analog.timer555" => { device = "timer555".into(); }
        "regulator.ldo" => {
            device = "reg".into();
            p.insert("kind".into(), Value::from("ldo"));
            set(&mut p, "vset", Some(need("vout", "needed for the output voltage")?));
            set(&mut p, "vdo", n("vdo"));
            set(&mut p, "iq", n("iq"));
            set(&mut p, "ilim", n("ilim").or(n("iout_max")));
            set(&mut p, "psrr_db", n("psrr"));
            set(&mut p, "noise_vrms", n("noise"));
        }
        "regulator.buck" | "regulator.boost" => {
            device = "reg".into();
            let k = if part.kind.ends_with("buck") { "buck" } else { "boost" };
            p.insert("kind".into(), Value::from(k));
            let vout = need("vout", "needed for the output voltage")?;
            set(&mut p, "vset", Some(vout));
            set(&mut p, "eff", n("eff"));
            set(&mut p, "fsw", n("fsw"));
            set(&mut p, "ilim", n("iout_max"));
            set(&mut p, "iq", n("iq"));
            if let Some(r) = n("vripple") {
                if vout.abs() > 0.0 {
                    set(&mut p, "ripple", Some(r / vout.abs()));
                }
            }
            set(&mut p, "tau", n("t_ss").map(|t| t / 3.0));
        }
        "regulator.chargepump" => {
            device = "reg".into();
            p.insert("kind".into(), Value::from("chargepump"));
            let mode = need("mode", "needed: -1 for an inverter, 2 for a doubler")?;
            p.insert("mode".into(), Value::from(mode));
            set(&mut p, "rout", n("rout"));
            set(&mut p, "iq", n("iq"));
            set(&mut p, "ilim", n("ilim"));
            set(&mut p, "fsw", n("fsw"));
        }
        "logic.gate" => {
            let f = part.identity.function.clone().ok_or_else(|| MapError::Missing {
                path: "identity.function".into(),
                why: "needed to choose the gate: not, and, or, nand, nor or xor".into(),
            })?;
            device = f;
            set(&mut p, "vdd", Some(need("vcc", "needed for the logic supply")?));
            set(&mut p, "tpd", n("tpd"));
        }
        "digital.mcu" => {
            device = "ctrl".into();
            p.insert("inputs".into(), Value::from(1));
            p.insert("outputs".into(), Value::from(1));
            set(&mut p, "bits", Some(need("adc_bits", "needed for the ADC resolution")?));
            set(&mut p, "fs", Some(need("adc_rate", "needed for the sample / step rate")?));
            set(&mut p, "vref", Some(need("vref", "needed for the ADC full scale")?));
            set(&mut p, "vhi", Some(need("vdd", "needed for the output high level")?));
            set(&mut p, "rout", n("io_rout"));
            set(&mut p, "tr", n("t_rise"));
            p.insert("code".into(), Value::from("// write the firmware here\nfn init(s) { }\nfn step(s, t, ain) { }\n"));
        }
        "controller.pwm" => {
            device = "pwmctl".into();
            variant = Some(part.identity.variant.clone().unwrap_or_else(|| "vmode".into()));
            set(&mut p, "vref", Some(need("vref", "needed for the feedback regulation point")?));
            set(&mut p, "fsw", Some(need("fsw", "needed for the switching frequency")?));
            set(&mut p, "dmax", Some(need("dmax", "needed for the duty-cycle limit")?));
            set(&mut p, "dmin", n("dmin"));
            set(&mut p, "ea_gain", n("ea_gain").map(|db| 10f64.powf(db / 20.0)));
            set(&mut p, "ea_gm", n("ea_gm"));
            set(&mut p, "ea_gbw", n("ea_gbw"));
            set(&mut p, "cs_limit", n("cs_limit"));
            set(&mut p, "cs_gain", n("cs_gain"));
            set(&mut p, "slope", n("slope"));
            set(&mut p, "ss_time", n("ss_time"));
            set(&mut p, "uvlo_on", n("uvlo_on"));
            set(&mut p, "uvlo_off", n("uvlo_off"));
            set(&mut p, "deadtime", n("deadtime"));
            set(&mut p, "gate_drive", n("gate_source"));
            set(&mut p, "ton", n("ton"));
            set(&mut p, "blanking", n("blanking"));
            // the engine checks uvlo_off < uvlo_on with uvlo_off defaulting to 4 V; an EN-pin threshold alone would fail
            if let (Some(on), None) = (n("uvlo_on"), n("uvlo_off")) {
                set(&mut p, "uvlo_off", Some((on - 0.5).max(0.0)));
            }
        }
        "driver.gate" => {
            device = "gatedrv".into();
            variant = Some(part.identity.variant.clone().unwrap_or_else(|| "low".into()));
            set(&mut p, "src_a", Some(need("src_a", "needed for the source current")?));
            set(&mut p, "snk_a", Some(need("snk_a", "needed for the sink current")?));
            set(&mut p, "tpd", Some(need("tpd", "needed for the propagation delay")?));
            set(&mut p, "vdd_uvlo", n("vdd_uvlo"));
            set(&mut p, "deadtime", n("deadtime"));
        }
        "controller.led" => {
            device = "ledctl".into();
            variant = Some(part.identity.variant.clone().unwrap_or_else(|| "buck_cc".into()));
            set(&mut p, "vcs", Some(need("vcs", "needed for the LED current set point")?));
            set(&mut p, "fsw", Some(need("fsw", "needed for the switching frequency")?));
        }
        "controller.charger" => {
            device = "chgctl".into();
            variant = Some(part.identity.variant.clone().unwrap_or_else(|| "cccv".into()));
            set(&mut p, "vfloat", Some(need("vfloat", "needed for the float voltage")?));
            set(&mut p, "ichg", Some(need("ichg", "needed for the charge current")?));
            set(&mut p, "iterm", n("iterm"));
            set(&mut p, "precharge", n("precharge"));
        }
        "converter.adc" => {
            device = "adc".into();
            set(&mut p, "bits", Some(need("bits", "needed for the resolution")?));
            set(&mut p, "fs", Some(need("fs", "needed for the sample rate")?));
            set(&mut p, "vref", Some(need("vref", "needed for the full scale")?));
            p.insert("arch".into(), Value::from(if n("arch_sd").unwrap_or(0.0) >= 0.5 { "sigma_delta" } else { "sar" }));
        }
        "converter.dac" => {
            device = "dac".into();
            set(&mut p, "bits", Some(need("bits", "needed for the resolution")?));
            set(&mut p, "vref", Some(need("vref", "needed for the full scale")?));
            set(&mut p, "tsettle", Some(need("tsettle", "needed for the settling time")?));
        }
        "timing.pll" => {
            device = "vco".into();
            set(&mut p, "f0", Some(need("f0", "needed for the VCO centre frequency")?));
            set(&mut p, "kvco", Some(need("kvco", "needed for the VCO gain")?));
            set(&mut p, "vhi", n("vhi"));
        }
        // extended templates (parts/templates/ext/, also relay / fuse / crystal): every field names the device
        // parameter it fills, so the mapping is generic; a required field without a value is reported as missing
        // generic.device (parts/templates/generic.json): any device type, named by model.live.device; its parameters
        // are model.live.p (applied below)
        "generic.device" => {
            device = part.model.as_ref().and_then(|m| m.live.as_ref()).and_then(|l| l.device.clone()).ok_or_else(|| MapError::Missing {
                path: "model.live.device".into(),
                why: "a generic.device part names the device type it simulates as".into(),
            })?;
            variant = part.identity.variant.clone();
        }
        other => {
            let dev = match &tpl.device {
                Some(d) if tpl.fields.iter().any(|f| f.param.is_some()) => d.clone(),
                _ => return Err(MapError::NoLiveDevice { kind: other.to_string() }),
            };
            device = dev;
            for f in tpl.fields.iter() {
                let Some(k) = &f.param else { continue };
                let v = if f.required { Some(need(&f.key, &format!("needed for the {} parameter {}", device, k))?) } else { n(&f.key) };
                // percentages are stored as written ("ctr": 100 %), device parameters are fractions (1 A/A)
                set(&mut p, k, if f.unit == "%" { v.map(|x| x / 100.0) } else { v });
            }
            if part.identity.variant.is_some() {
                variant = part.identity.variant.clone();
            }
        }
    }
    // live overrides
    if let Some(live) = part.model.as_ref().and_then(|m| m.live.as_ref()) {
        for (k, v) in live.p.iter() {
            p.insert(k.clone(), v.clone());
        }
        if live.variant.is_some() {
            variant = live.variant.clone();
        }
    }
    let mut names: Vec<String> = pin_names(&device, variant.as_deref()).into_iter().map(String::from).collect();
    if names.is_empty() {
        let v = variant.clone().or_else(|| tpl.variants.first().cloned()).unwrap_or_default();
        names = tpl.pins_by_variant.get(&v).unwrap_or(&tpl.pins).iter().map(|n| n.replace('−', "-").to_lowercase()).collect();
    }
    let mut pin_map = BTreeMap::new();
    if let Some(live) = part.model.as_ref().and_then(|m| m.live.as_ref()) {
        pin_map = live.pins.clone();
    }
    if pin_map.is_empty() {
        for name in names.iter() {
            let aliases = pin_aliases(&device, name);
            let found = part.package.pins.iter().find(|pp| {
                let f = pp.function.as_deref().unwrap_or("");
                f == name || aliases.contains(&f)
            });
            if let Some(pp) = found {
                pin_map.insert(name.clone(), pp.number.clone());
            }
        }
    }
    // custom symbol: every device pin must reach a symbol pin through its package pin number
    if let Some(sym) = &part.symbol {
        for name in names.iter() {
            let on_sym = pin_map.get(name).is_some_and(|num| sym.pins.iter().any(|sp| sp.number == *num && sp.role.as_deref() != Some("nc")));
            if !on_sym {
                return Err(MapError::Symbol(format!(
                    "symbol: device pin \"{}\" of {}{} is not on the symbol. Give a package pin the function \"{}\" or map it in model.live.pins",
                    name, device, variant.as_deref().map(|v| format!(" ({})", v)).unwrap_or_default(), name)));
            }
        }
    }
    Ok(BscPart { device, variant, p, pin_names: names, pin_map })
}
