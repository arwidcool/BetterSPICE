//! Engine adapter: one JSON-in / JSON-out surface over `bs-engine` used by the CLI, MCP server
//! and the desktop app's `simulate` command.
use crate::diag::DiagJson;
use serde_json::Value;

/// A transient or DC sweep as `serde_json::to_value` gives it. Inside a `bs_cols::Scope` (the desktop app's packed
/// results, the CLI and MCP hub) the columns move into the scope's store instead of being copied there, so a run of
/// gigabytes is held once, not twice; the value and its markers are the ones `to_value` gives in the scope.
pub fn waves_value(mut w: bs_engine::Waves) -> Value {
    if !bs_cols::active() {
        return serde_json::to_value(&w).unwrap_or(Value::Null);
    }
    let t = bs_cols::put(std::mem::take(&mut w.t));
    let cols: Vec<Result<usize, Vec<f64>>> = w.series.iter_mut().map(|s| bs_cols::put(std::mem::take(&mut s.values))).collect();
    let mut v = serde_json::to_value(&w).unwrap_or(Value::Null);
    let mark = |c: Result<usize, Vec<f64>>| match c {
        Ok(k) => bs_cols::marker(k),
        Err(short) => serde_json::to_value(short).unwrap_or(Value::Null),
    };
    v["t"] = mark(t);
    if let Some(series) = v.get_mut("series").and_then(|s| s.as_array_mut()) {
        for (s, c) in series.iter_mut().zip(cols) {
            s["values"] = mark(c);
        }
    }
    v
}

/// Validate a `.bsc` document. Returns every Diag (errors and warnings).
pub fn validate(json: &str) -> Vec<DiagJson> {
    let json = json.strip_prefix('\u{feff}').unwrap_or(json);
    if let Err(e) = serde_json::from_str::<Value>(json) {
        return vec![DiagJson::error(
            "E_PARSE",
            format!("The circuit is not valid JSON: {e}."),
            "Fix the JSON syntax at that line and column, or re-save the file from BetterSPICE.",
        )];
    }
    let d = format_diags(json);
    if !d.is_empty() {
        return d;
    }
    imp::validate(json)
}

/// The checks the app makes when it opens a file (ui/src/editor/docops.ts `normalizeDoc`) that the engine's loader
/// does not (D31): the format version is the number 1, and every part has an id, used once. Without them validate
/// passed a file the app refuses to open. Empty when the text is not a JSON object (other checks report that).
pub fn format_diags(json: &str) -> Vec<DiagJson> {
    let json = json.strip_prefix('\u{feff}').unwrap_or(json);
    let Ok(Value::Object(o)) = serde_json::from_str::<Value>(json) else { return Vec::new() };
    let mut out = Vec::new();
    match o.get("bsc") {
        Some(v) if v.as_f64() == Some(1.0) => {}
        v => out.push(DiagJson::error(
            "E_PARSE",
            match v {
                None => "Unsupported .bsc file: the \"bsc\" format version is missing, expected 1.".to_string(),
                Some(v) => format!("Unsupported .bsc version: \"bsc\" is {}, expected 1.", crate::mcp::clip_text(&v.to_string(), 40)),
            },
            "Set \"bsc\": 1 at the top of the file (the only format version), or re-save the file from BetterSPICE.",
        )),
    }
    let mut seen = std::collections::HashSet::new();
    for (i, p) in o.get("parts").and_then(|p| p.as_array()).into_iter().flatten().enumerate() {
        match p.get("id").and_then(|v| v.as_str()) {
            Some(id) if !id.is_empty() => {
                if !seen.insert(id.to_string()) {
                    out.push(DiagJson::error("E_PARSE", format!("Part id {} is used twice.", crate::mcp::clip_text(id, 60)), "Give every part its own id (R1, R2, ...)."));
                }
            }
            _ => out.push(DiagJson::error("E_PARSE", format!("parts[{i}] has no \"id\"."), "Give every part a unique id, a string such as R1 or C2.")),
        }
    }
    out
}

/// Run an analysis. `analysis` is one of `op`, `tran`, `ac`, `dc` (alias `dc_sweep`).
/// `params`: tran `{stop, maxStep}`, ac `{source, fStart, fStop, ptsPerDec}`,
/// dc `{source, start, stop, step}`. Numbers may be strings with SI suffixes ("10m", "1u", "1meg").
/// Missing tran params fall back to `sim.simulate` in the file.
/// The result is the engine's result object with an extra `"analysis"` key.
pub fn simulate(json: &str, analysis: &str, params: &Value) -> Result<Value, Vec<DiagJson>> {
    imp::simulate(json, analysis, params)
}

/// Validate a `.bsc` file from disk, resolving its child sheet files (`bs_engine::load_path`).
pub fn validate_path(path: &std::path::Path) -> Vec<DiagJson> {
    match read_file(path) {
        Err(d) => d,
        Ok(t) => {
            let d = validate(&t);
            if d.iter().any(|x| x.code == "E_PARSE") {
                return d;
            }
            #[cfg(feature = "engine")]
            {
                match imp::load_in(&t, &base_of(path)) {
                    Ok(c) => imp::conv(imp::validate_files(&c, &base_of(path))),
                    Err(d) => d,
                }
            }
            #[cfg(not(feature = "engine"))]
            {
                d
            }
        }
    }
}

/// Engine Diags in the CLI's JSON shape.
#[cfg(feature = "engine")]
pub fn conv_diags(d: Vec<bs_engine::Diag>) -> Vec<DiagJson> {
    imp::conv(d)
}

/// `simulate` for an in-memory document saved at `path` (sheet files resolve next to it); falls back
/// to `simulate` when there is no path.
pub fn simulate_in(json: &str, path: Option<&std::path::Path>, analysis: &str, params: &Value) -> Result<Value, Vec<DiagJson>> {
    #[cfg(feature = "engine")]
    {
        if let Some(base) = path.and_then(|p| p.parent()) {
            let c = imp::load_in(json, base)?;
            return imp::simulate_circuit(&c, analysis, params);
        }
    }
    let _ = path;
    simulate(json, analysis, params)
}

/// `validate` for an in-memory document saved at `path` (sheet files resolve next to it).
pub fn validate_in(json: &str, path: Option<&std::path::Path>) -> Vec<DiagJson> {
    #[cfg(feature = "engine")]
    {
        if let Some(base) = path.and_then(|p| p.parent()) {
            if serde_json::from_str::<Value>(json).is_ok() {
                return match imp::load_in(json, base) {
                    Ok(c) => imp::conv(imp::validate_files(&c, base)),
                    Err(d) => d,
                };
            }
        }
    }
    let _ = path;
    validate(json)
}

/// The diagnostics of an operating point: its run-time warnings (a diode across a source, a part over a rating it carries,
/// the convergence doctor's note) or, if it fails, the errors. Empty without the engine or when the circuit does not load.
pub fn op_diags(json: &str, path: Option<&std::path::Path>) -> Vec<DiagJson> {
    #[cfg(feature = "engine")]
    {
        let loaded = match path.and_then(|p| p.parent()) {
            Some(base) => imp::load_in(json, base).ok(),
            None => bs_engine::load(json).ok(),
        };
        if let Some(c) = loaded {
            return match bs_engine::analysis::op(&c) {
                Ok(r) => imp::conv(r.diags),
                Err(d) => imp::conv(d),
            };
        }
    }
    let _ = (json, path);
    Vec::new()
}

/// A `.bsc` file's text (bs_cli::fsx::read_text: BOM dropped, folders / binary / non-UTF-8 files named), as a Diag.
pub fn read_file(path: &std::path::Path) -> Result<String, Vec<DiagJson>> {
    crate::fsx::read_text(path).map_err(|m| vec![DiagJson::error("E_FILE", m, "Pass an existing .bsc file (paths are relative to the current directory).")])
}

/// The base folder for a file's sheet / model references: its parent, `.` for a bare file name.
#[allow(dead_code)]
fn base_of(path: &std::path::Path) -> std::path::PathBuf {
    match path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p.to_path_buf(),
        _ => std::path::PathBuf::from("."),
    }
}

/// `simulate` for a file on disk (child sheets resolved).
pub fn simulate_path(path: &std::path::Path, analysis: &str, params: &Value) -> Result<Value, Vec<DiagJson>> {
    let t = read_file(path)?;
    // a file the app would not open does not run here either (D31)
    let d = format_diags(&t);
    if !d.is_empty() {
        return Err(d);
    }
    #[cfg(feature = "engine")]
    {
        let c = imp::load_in(&t, &base_of(path))?;
        imp::simulate_circuit(&c, analysis, params)
    }
    #[cfg(not(feature = "engine"))]
    {
        imp::simulate(&t, analysis, params)
    }
}

/// ngspice netlist of a `.bsc` file on disk (child sheets resolved).
pub fn export_spice_path(path: &std::path::Path) -> Result<String, Vec<DiagJson>> {
    #[cfg(feature = "spice-export")]
    {
        let c = imp::load_in(&read_file(path)?, &base_of(path))?;
        let subckt = c.parts.iter().any(|p| p.kind == "subckt" && p.str("model").map(|m| !m.is_empty()).unwrap_or(false));
        // a built-in part with a vendor model (an op-amp with a catalog modelId) runs that model in Simulate, so the
        // export is the deck Simulate runs too: it wrote the behavioural stand-in before, which is not what Simulate runs
        if !subckt && bs_models::accurate::needs_accurate(&c) {
            if let Ok((deck, _)) = bs_models::accurate::accurate_deck(&c, &base_of(path), &[]) {
                return Ok(deck);
            }
        }
        if subckt {
            // the deck Simulate runs, as File > Export SPICE netlist writes it (bs_models::accurate::export_deck_json):
            // each p.lib / modelId found as Simulate and verify find it (bs_models::accurate::resolve_vendor). Only a
            // model that lookup does not know falls back to the KiCad-Spice-Library lookup, and when neither finds it
            // the error is verify's (bs_verify::vendor::simulate_deck): the file and every place both lookups tried
            let dir = base_of(path);
            return match bs_models::accurate::accurate_deck(&c, &dir, &[]) {
                Ok((deck, _)) => Ok(deck),
                Err(_) => {
                    let lib = bs_verify::vendor::default_library();
                    bs_verify::vendor::simulate_deck(&c, Some(&dir), lib.as_deref(), None)
                        .map_err(|m| vec![DiagJson::error("E_MODEL", m, "Check the part's model / lib / pinmap, set BSPICE_MODELS to the Model library folder, or convert the model file by hand.")])
                }
            };
        }
        Ok(bs_engine::export::to_spice(&c))
    }
    #[cfg(not(feature = "spice-export"))]
    {
        export_spice(&read_file(path)?)
    }
}

/// Faust program of a `.bsc` file on disk (`bspice export-faust`, bs_engine::export_faust) with the export's notes. Empty
/// lists take the circuit's own inputs and outputs, fmax 0 the default.
/// The options of `bspice export-faust` (bs_engine::export_faust::FaustOpts without the engine types).
#[derive(Clone, Debug, Default)]
pub struct FaustCli {
    pub inputs: Vec<String>,
    pub outputs: Vec<String>,
    /// 0: the default
    pub fmax: f64,
    /// `auto`, `sos` or `dk` (checked by the caller)
    pub method: String,
    /// empty: the default rates
    pub srs: Vec<f64>,
    /// 0: the default
    pub iters: usize,
    /// None: every control the dk method can make live; Some(empty): all frozen (`--controls none`)
    pub controls: Option<Vec<String>>,
    /// dk oversampling factor, 1: none
    pub oversample: usize,
    /// dk: op-amps clip at their rails (`--opamps rails`)
    pub opamp_rails: bool,
    /// dk port solver: newton (or empty), table, omega
    pub solver: String,
}

pub fn export_faust_path(path: &std::path::Path, f: FaustCli) -> Result<(String, Vec<DiagJson>), Vec<DiagJson>> {
    #[cfg(feature = "engine")]
    {
        use bs_engine::export_faust::{FaustOpts, Method};
        let c = imp::load_in(&read_file(path)?, &base_of(path))?;
        let o = FaustOpts {
            inputs: f.inputs,
            outputs: f.outputs,
            fmax: f.fmax,
            source_name: path.file_name().map(|n| n.to_string_lossy().into_owned()),
            method: Method::parse(&f.method).unwrap_or_default(),
            srs: f.srs,
            iters: f.iters,
            controls: f.controls,
            oversample: f.oversample,
            opamp_rails: f.opamp_rails,
            solver: bs_engine::export_faust::PortSolver::parse(&f.solver).unwrap_or_default(),
        };
        let x = bs_engine::export_faust::to_faust(&c, &o).map_err(imp::conv)?;
        Ok((x.text, imp::conv(x.notes)))
    }
    #[cfg(not(feature = "engine"))]
    {
        let _ = (path, f);
        Err(vec![faust_engine_missing()])
    }
}

/// The Faust export of an in-memory document saved at `path` (sheet files resolve next to it), for the MCP
/// `export_faust`: `opts` as bs_engine::export_faust::FaustOpts::from_json reads them (an `out` key is the caller's).
/// Returns `{text, method, notes, controls}`.
pub fn export_faust_doc(json: &str, path: Option<&std::path::Path>, opts: &Value) -> Result<Value, Vec<DiagJson>> {
    #[cfg(feature = "engine")]
    {
        use bs_engine::export_faust::{to_faust, FaustOpts};
        let base = path.map(base_of).unwrap_or_else(|| std::path::PathBuf::from("."));
        let c = imp::load_in(json, &base)?;
        let mut o = FaustOpts::from_json(opts).map_err(imp::conv)?;
        if o.source_name.is_none() {
            o.source_name = path.and_then(|p| p.file_name()).map(|n| n.to_string_lossy().into_owned());
        }
        let x = to_faust(&c, &o).map_err(imp::conv)?;
        let controls: Vec<String> = x.controls().into_iter().map(String::from).collect();
        Ok(serde_json::json!({"text": x.text, "method": x.method, "notes": imp::conv(x.notes), "controls": controls}))
    }
    #[cfg(not(feature = "engine"))]
    {
        let _ = (json, path, opts);
        Err(vec![faust_engine_missing()])
    }
}

/// One circuit of `bspice verify-faust`: its sidecar (`<name>.faust.json`, if any), then the checks of
/// bs_engine::export_faust::verify. Ok(None) when the sidecar skips it, with the reason.
pub fn verify_faust_path(path: &std::path::Path) -> Result<Result<Vec<(String, String, f64, f64, bool, String)>, String>, Vec<DiagJson>> {
    #[cfg(feature = "engine")]
    {
        use bs_engine::export_faust::verify::{verify, Spec};
        let side = path.with_extension("faust.json");
        let spec = match std::fs::read_to_string(&side) {
            Ok(t) => Spec::parse(&t).map_err(|e| vec![DiagJson::error("E_FILE", format!("{}: {e}.", side.display()), "Fix the sidecar: keys method, source, output, sr, stop, tol, skip, note.")])?,
            Err(_) => Spec::default(),
        };
        if let Some(why) = &spec.skip {
            return Ok(Err(why.clone()));
        }
        let c = imp::load_in(&read_file(path)?, &base_of(path))?;
        let checks = verify(&c, &spec).map_err(imp::conv)?;
        Ok(Ok(checks.into_iter().map(|k| (k.method.to_string(), k.what, k.value, k.tol, k.pass, k.how)).collect()))
    }
    #[cfg(not(feature = "engine"))]
    {
        let _ = path;
        Err(vec![faust_engine_missing()])
    }
}

/// What `bspice export-faust --list` prints: the inputs, outputs and controls the export can take, `*` on the ones it
/// takes when none is named.
pub fn faust_interface_path(path: &std::path::Path) -> Result<String, Vec<DiagJson>> {
    #[cfg(feature = "engine")]
    {
        use std::fmt::Write as _;
        let c = imp::load_in(&read_file(path)?, &base_of(path))?;
        let io = bs_engine::export_faust::interface(&c);
        let mut t = String::new();
        let mark = |d: bool| if d { "*" } else { " " };
        let _ = writeln!(t, "inputs (* taken when none is named):");
        if io.inputs.is_empty() {
            let _ = writeln!(t, "    none: the circuit has no voltage source");
        }
        for p in &io.inputs {
            let _ = writeln!(t, "  {} {}  ({})", mark(p.default), p.name, p.why);
        }
        let _ = writeln!(t, "outputs:");
        if io.outputs.is_empty() {
            let _ = writeln!(t, "    none: place a voltage probe on the output, or name the net with --output");
        }
        for p in &io.outputs {
            let _ = writeln!(t, "  {} {}  ({})", mark(p.default), p.name, p.why);
        }
        let _ = writeln!(t, "controls (* live in the dk program, the others frozen at their value in the file):");
        if io.controls.is_empty() {
            let _ = writeln!(t, "    none");
        }
        for k in &io.controls {
            let taper = k.taper.as_deref().map(|x| format!(", {x} taper")).unwrap_or_default();
            let log = if k.log { ", log" } else { "" };
            let _ = writeln!(t, "  {} {}.{} = {}  ({}{}, {} to {}{})", mark(k.live), k.part, k.key, k.value, k.kind, taper, k.min, k.max, log);
        }
        let ports: Vec<&str> = io.ports.iter().map(|s| s.as_str()).collect();
        let method = io.method.as_str();
        let _ = writeln!(t, "method (default): {method}");
        if !ports.is_empty() {
            let _ = writeln!(t, "kept nonlinear by the dk method: {}", ports.join(", "));
        }
        let rest: Vec<&str> = io.linearized.iter().map(|s| s.as_str()).filter(|s| !ports.contains(s)).collect();
        if !rest.is_empty() {
            let _ = writeln!(t, "linearized at the operating point: {}", rest.join(", "));
        }
        Ok(t)
    }
    #[cfg(not(feature = "engine"))]
    {
        let _ = path;
        Err(vec![faust_engine_missing()])
    }
}

#[cfg(not(feature = "engine"))]
fn faust_engine_missing() -> DiagJson {
    DiagJson::error("E_ENGINE_MISSING", "export-faust needs the engine, which this build does not include (cargo feature `engine` of bs-cli is off).", "Rebuild bs-cli with the `engine` feature.")
}

pub fn engine_available() -> bool {
    cfg!(feature = "engine")
}

/// Read a number from `params` under any of `keys` (camelCase and snake_case accepted).
pub fn num(params: &Value, keys: &[&str]) -> Option<f64> {
    keys.iter().find_map(|k| params.get(*k)).and_then(|v| match v {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => parse_si(s),
        _ => None,
    })
}

/// `num`, but a value that is given and is not a number is an error instead of silently running with the default
/// (`--stop abc` used to run a transient to the file's stop time and exit 0). `null` / `""` count as not given.
pub fn num_strict(params: &Value, keys: &[&str], analysis: &str) -> Result<Option<f64>, Vec<DiagJson>> {
    let Some((k, v)) = keys.iter().find_map(|k| params.get(*k).map(|v| (*k, v))) else { return Ok(None) };
    match v {
        Value::Null => Ok(None),
        Value::String(s) if s.trim().is_empty() => Ok(None),
        _ => num(params, &[k]).map(Some).ok_or_else(|| {
            vec![DiagJson::error(
                "E_PARAM",
                format!("The {analysis} parameter `{k}` is {v}, which is not a number."),
                "Use a number, optionally with an SI suffix: 10m, 1u, 4.7k, 1meg.",
            )]
        }),
    }
}

pub fn text<'a>(params: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter().find_map(|k| params.get(*k)).and_then(|v| v.as_str())
}

/// A number and the text after it (`5min` -> 5, "min"), from the longest prefix that parses; None without a number.
fn number_and_unit(s: &str) -> Option<(f64, String)> {
    let t = s.trim();
    if let Ok(v) = t.parse::<f64>() {
        return Some((v, String::new()));
    }
    let lower = t.to_ascii_lowercase();
    let mut best: Option<(usize, f64)> = None;
    for end in 1..=lower.len() {
        if lower.is_char_boundary(end) {
            if let Ok(v) = lower[..end].parse::<f64>() {
                best = Some((end, v));
            }
        }
    }
    let (end, v) = best?;
    Some((v, lower[end..].trim().to_string()))
}

/// A time limit (`--timeout`, the MCP `timeout`) in seconds: a plain number of seconds, or with `s`, `min` or `h`. The
/// SPICE suffixes of simulation values do not apply: `2m` was read as 2 ms (milli) and `5min` as 5 ms, so a run meant for
/// minutes stopped at once, and `2h` read as 2 s. A bare `m` is refused with the spelling for minutes.
pub fn parse_duration(s: &str) -> Result<f64, String> {
    let shown = crate::mcp::clip_text(s.trim(), 40);
    let Some((v, unit)) = number_and_unit(s) else {
        return Err(format!("{shown} is not a time. Give seconds (30 or 30s), minutes (5min) or hours (2h)."));
    };
    match unit.as_str() {
        "" | "s" => Ok(v),
        "min" => Ok(v * 60.0),
        "h" => Ok(v * 3600.0),
        "m" => Err(format!("{shown} is ambiguous: m is milli in SPICE values, not minutes. Write {}min for minutes, or {} for seconds.", fmt_plain(v), fmt_plain(v * 60.0))),
        _ => Err(format!("{shown} is not a time. Give seconds (30 or 30s), minutes (5min) or hours (2h).")),
    }
}

/// A memory size (`--max-memory`, `maxMemory`, `BSPICE_MAX_MEMORY`) in bytes: a plain number, or with `k`, `meg`, `G` or
/// `T` (powers of 1000), an optional `B` after it (`8GB`). A bare `m` (or `M`, `MB`) is milli in SPICE values: 500m was
/// half a byte, so it is refused with the spelling for megabytes.
pub fn parse_size(s: &str) -> Result<f64, String> {
    let shown = crate::mcp::clip_text(s.trim(), 40);
    let bad = || format!("{shown} is not a memory size. Give bytes with k, meg, G or T, for example 8G or 500meg.");
    let Some((v, unit)) = number_and_unit(s) else { return Err(bad()) };
    let unit = unit.strip_suffix('b').unwrap_or(&unit);
    match unit {
        "" => Ok(v),
        "k" => Ok(v * 1e3),
        "meg" => Ok(v * 1e6),
        "g" => Ok(v * 1e9),
        "t" => Ok(v * 1e12),
        "m" => Err(format!("{shown} is ambiguous: m is milli in SPICE values. Write {}meg for megabytes, or {}G.", fmt_plain(v), fmt_plain(v / 1000.0))),
        _ => Err(bad()),
    }
}

/// A number as short plain text (120, 0.5, 2.5e-5).
fn fmt_plain(v: f64) -> String {
    let t = format!("{v}");
    if t.len() > 12 {
        format!("{v:e}")
    } else {
        t
    }
}

/// Parse a number with an optional SPICE/SI suffix: `10m`, `1u`, `4.7k`, `2meg`, `1e-6`, `100n`, `5ms`.
pub fn parse_si(s: &str) -> Option<f64> {
    let t = s.trim();
    if let Ok(v) = t.parse::<f64>() {
        return Some(v);
    }
    let lower = t.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    // longest numeric prefix that parses as f64
    let mut best: Option<(usize, f64)> = None;
    for end in 1..=bytes.len() {
        if !lower.is_char_boundary(end) {
            continue;
        }
        if let Ok(v) = lower[..end].parse::<f64>() {
            best = Some((end, v));
        }
    }
    let (end, base) = best?;
    let suf = &lower[end..];
    let mult = if suf.starts_with("meg") {
        1e6
    } else if suf.starts_with("mil") {
        25.4e-6
    } else {
        match suf.chars().next() {
            None => 1.0,
            Some('f') => 1e-15,
            Some('p') => 1e-12,
            Some('n') => 1e-9,
            Some('u') | Some('µ') => 1e-6,
            Some('m') => 1e-3,
            Some('k') => 1e3,
            Some('g') => 1e9,
            Some('t') => 1e12,
            Some('s') | Some('v') | Some('a') | Some('h') | Some('o') => 1.0,
            _ => return None,
        }
    };
    Some(base * mult)
}

#[cfg(feature = "engine")]
mod imp {
    use super::*;
    use bs_engine as e;

    pub fn conv(d: Vec<e::Diag>) -> Vec<DiagJson> {
        d.into_iter()
            .map(|x| DiagJson {
                severity: match x.severity {
                    e::Severity::Error => "Error".into(),
                    e::Severity::Warning => "Warning".into(),
                },
                code: x.code.to_string(),
                message: x.message,
                fix: x.fix,
                parts: x.parts,
                at: x.at,
                time: x.time,
                apply: x.apply,
            })
            .collect()
    }

    /// `bs_engine::validate`, plus the vendor model files that are not on this computer as errors (D05: validate only
    /// warned "runs in Simulate", and the run then failed late). The "accurate-only" warning of such a part goes.
    pub fn validate_files(c: &e::Circuit, base: &std::path::Path) -> Vec<e::Diag> {
        let mut d = e::validate(c);
        let missing = crate::models_cmd::bs_models::accurate::missing_model_files(c, base);
        if !missing.is_empty() {
            let gone: Vec<&String> = missing.iter().flat_map(|m| m.parts.iter()).collect();
            d.retain(|x| !(x.code == e::codes::E_MODEL && x.severity == e::Severity::Warning && x.parts.iter().any(|p| gone.contains(&p))));
            d.extend(missing);
        }
        d
    }

    pub fn validate(json: &str) -> Vec<DiagJson> {
        match e::parse(json) {
            Err(d) => conv(d),
            Ok(c) => conv(e::validate(&c)),
        }
    }

    fn bad(key: &str, analysis: &str, fix: &str) -> Vec<DiagJson> {
        // `source`, `output` and `at` are names (a source id, a net, a break point), not numbers
        let what = if matches!(key, "source" | "output" | "at") { "is missing" } else { "is missing or not a number" };
        vec![DiagJson::error(
            "E_PARAM",
            format!("The {analysis} analysis needs parameter `{key}`, which {what}."),
            fix.to_string(),
        )]
    }

    fn first_source(c: &e::Circuit, kinds: &[&str]) -> Option<String> {
        c.parts.iter().find(|p| kinds.contains(&p.kind.as_str())).map(|p| p.id.clone())
    }

    fn ser<T: serde::Serialize>(v: &T, analysis: &str) -> Result<Value, Vec<DiagJson>> {
        let mut v = serde_json::to_value(v).map_err(|err| {
            vec![DiagJson::error(
                "E_INTERNAL",
                format!("Could not serialize the {analysis} result: {err}."),
                "Report this with the circuit attached.",
            )]
        })?;
        if let Value::Object(m) = &mut v {
            m.insert("analysis".into(), Value::String(analysis.into()));
        }
        Ok(v)
    }

    /// [`ser`] for a transient or DC sweep, its columns moved into an open `bs_cols::Scope` ([`super::waves_value`]).
    fn ser_waves(w: e::Waves, analysis: &str) -> Result<Value, Vec<DiagJson>> {
        if !bs_cols::active() {
            return ser(&w, analysis);
        }
        let mut v = super::waves_value(w);
        if let Value::Object(m) = &mut v {
            m.insert("analysis".into(), Value::String(analysis.into()));
        }
        Ok(v)
    }

    pub fn simulate(json: &str, analysis: &str, params: &Value) -> Result<Value, Vec<DiagJson>> {
        let c = e::load(json).map_err(conv)?;
        simulate_circuit(&c, analysis, params)
    }

    /// In-memory document whose sheet `file` references resolve against `base`.
    pub fn load_in(json: &str, base: &std::path::Path) -> Result<e::Circuit, Vec<DiagJson>> {
        let mut f = e::circuit::parse_file(json).map_err(conv)?;
        let d = e::hier::resolve_sheet_files(&mut f, base, 0);
        if e::diag::has_errors(&d) {
            return Err(conv(d));
        }
        e::from_file(f).map_err(conv)
    }

    /// The file's options, with `reltol` from the call when given (`--reltol 1e-6`, used by tools/robustness).
    fn sim_options(c: &e::Circuit, params: &Value) -> Result<e::analysis::SimOptions, Vec<DiagJson>> {
        let mut o = e::analysis::SimOptions::for_circuit(c);
        if let Some(r) = num_strict(params, &["reltol"], "simulation")? {
            if !(r > 0.0 && r < 1.0) {
                return Err(vec![DiagJson::error("E_PARAM", format!("reltol {r} must be between 0 and 1."), "Use for example --reltol 1e-3.")]);
            }
            o.reltol = r;
        }
        if let Some(r) = text(params, &["rescue"]) {
            o.rescue = match r.to_ascii_lowercase().as_str() {
                "on" | "true" | "1" => true,
                "off" | "false" | "0" => false,
                _ => return Err(vec![DiagJson::error("E_PARAM", format!("rescue `{r}` is not on or off."), "Use --rescue off to switch the convergence doctor off.")]),
            };
        }
        // `predictor` (a transient): the Newton predictor (`--predictor`, the app's Simulate menu). Off unless asked for
        match params.get("predictor") {
            None | Some(Value::Null) => {}
            Some(Value::Bool(b)) => o.predictor = *b,
            Some(v) => {
                o.predictor = match v.as_str().map(|s| s.to_ascii_lowercase()).as_deref() {
                    Some("on" | "true" | "1") => true,
                    Some("off" | "false" | "0") => false,
                    _ => return Err(vec![DiagJson::error("E_PARAM", format!("predictor `{v}` is not on or off."), "Use --predictor to switch the Newton predictor on.")]),
                };
            }
        }
        Ok(o)
    }

    pub fn simulate_circuit(c: &e::Circuit, analysis: &str, params: &Value) -> Result<Value, Vec<DiagJson>> {
        let c = c.clone();
        match analysis.to_ascii_lowercase().as_str() {
            "op" | "dc_op" => {
                let o = sim_options(&c, params)?;
                let r = e::analysis::op_with(&c, &o).map_err(conv)?;
                ser(&r, "op")
            }
            "tran" | "transient" => {
                let sim = c.file.sim.simulate.clone().unwrap_or_default();
                let stop = num_strict(params, &["stop", "tstop"], "transient")?.or(sim.stop).ok_or_else(|| {
                    bad("stop", "transient", "Pass a stop time (for example --stop 10m) or set sim.simulate.stop in the .bsc file.")
                })?;
                // no step in the call or the file: the app's Auto maximum step, from the circuit (bs_engine::autostep)
                // (once: on a 40,000-part board the Auto step takes seconds; its reason goes into a refusal, D03)
                let typed = num_strict(params, &["maxStep", "max_step", "tstep"], "transient")?.or(sim.max_step);
                let auto = if typed.is_none() { e::autostep::auto_max_step(&c, stop).filter(|a| a.value > 0.0 && a.value.is_finite()) } else { None };
                let max_step = typed.unwrap_or_else(|| auto.as_ref().map(|a| a.value).unwrap_or(stop / e::autostep::PTS_PER_RUN));
                if !(stop > 0.0 && stop.is_finite()) || !(max_step > 0.0 && max_step.is_finite()) {
                    return Err(vec![DiagJson::error(
                        "E_PARAM",
                        format!("Transient stop ({}) and max step ({}) must both be positive and finite.", e::diag::eng(stop, "s"), e::diag::eng(max_step, "s")),
                        "Use a positive stop time and max step, for example stop 10m, max step 1u.",
                    )]);
                }
                // the integration method of Setup (F6): `method` in the call, else the file's sim.simulate.method (trap | gear | be)
                let mut o = sim_options(&c, params)?;
                if let Some(m) = text(params, &["method"]) {
                    o.method = e::analysis::Method::from_setup(m).ok_or_else(|| {
                        vec![DiagJson::error("E_PARAM", format!("The integration method `{m}` is not one of trap, gear, be."), "Use method trap, gear (second-order Gear) or be (backward Euler).")]
                    })?;
                }
                // the CLI and MCP paths (D03): an estimate before the run, a refusal that names the options, and a
                // memory watchdog during it. The desktop app has its own notice before a big run and does not come here.
                if super::budget::active() {
                    let keep = super::budget::keep_mask(&c, params)?;
                    // the Auto step's reason when the call and the file give none (the step the refusal is about)
                    let why = auto.map(|a| a.reason);
                    super::budget::check_tran(&c, stop, max_step, keep.as_deref(), params, why.as_deref())?;
                    let mut r = super::budget::watch(params, || e::analysis::tran_keep(&c, stop, max_step, &o, keep.as_deref())).map_err(conv)?;
                    if let Some(k) = &keep {
                        // the signals left out of `--probes` were not recorded: they are not in the result either
                        let mut i = 0;
                        r.series.retain(|_| {
                            i += 1;
                            k.get(i - 1).copied().unwrap_or(false)
                        });
                    }
                    return ser_waves(r, "tran");
                }
                let r = e::analysis::tran_with(&c, stop, max_step, &o).map_err(conv)?;
                ser_waves(r, "tran")
            }
            "ac" => {
                let source = text(params, &["source", "src"])
                    .map(|s| s.to_string())
                    .or_else(|| first_source(&c, &["vsin", "vdc", "vpulse", "isin", "idc"]))
                    .ok_or_else(|| {
                        bad("source", "AC", "Name the input source id (for example --source V1). The circuit has no voltage or current source.")
                    })?;
                let f_start = num_strict(params, &["fStart", "f_start", "fstart"], "AC")?.unwrap_or(1.0);
                let f_stop = num_strict(params, &["fStop", "f_stop", "fstop"], "AC")?.unwrap_or(1e6);
                let ppd = num_strict(params, &["ptsPerDec", "pts_per_dec", "points"], "AC")?.unwrap_or(20.0);
                if !(ppd >= 1.0 && ppd.is_finite()) {
                    return Err(vec![DiagJson::error(
                        "E_PARAM",
                        format!("AC points per decade must be at least 1, got {ppd}."),
                        "Use for example --ppd 20.",
                    )]);
                }
                let ppd = ppd.min(u32::MAX as f64) as u32;
                if !(f_start > 0.0 && f_stop > f_start && f_stop.is_finite()) {
                    return Err(vec![DiagJson::error(
                        "E_PARAM",
                        format!("AC sweep needs 0 < fStart < fStop (both finite), got fStart {}, fStop {}.", e::diag::eng(f_start, "Hz"), e::diag::eng(f_stop, "Hz")),
                        "Use for example --fstart 1 --fstop 1meg.",
                    )]);
                }
                let o = sim_options(&c, params)?;
                let r = e::analysis::ac_with(&c, &source, f_start, f_stop, ppd, &o).map_err(conv)?;
                ser(&r, "ac")
            }
            "dc" | "dc_sweep" | "dcsweep" => {
                let source = text(params, &["source", "src"])
                    .map(|s| s.to_string())
                    .or_else(|| first_source(&c, &["vdc", "idc"]))
                    .ok_or_else(|| bad("source", "DC sweep", "Name the swept source id (for example --source V1)."))?;
                let start = num_strict(params, &["start"], "DC sweep")?.ok_or_else(|| bad("start", "DC sweep", "Pass --start <value>."))?;
                let stop = num_strict(params, &["stop"], "DC sweep")?.ok_or_else(|| bad("stop", "DC sweep", "Pass --stop <value>."))?;
                let step = num_strict(params, &["step"], "DC sweep")?.unwrap_or((stop - start) / 100.0);
                if !(start.is_finite() && stop.is_finite() && step.is_finite()) || step == 0.0 || (stop - start) / step < 0.0 {
                    return Err(vec![DiagJson::error(
                        "E_PARAM",
                        format!("DC sweep step {step} does not move from {start} to {stop} (all three must be finite numbers)."),
                        "Use a non-zero step with the same sign as stop - start.",
                    )]);
                }
                let o = sim_options(&c, params)?;
                let r = e::analysis::dc_sweep_with(&c, &source, start, stop, step, &o).map_err(conv)?;
                ser_waves(r, "dc")
            }
            "noise" => {
                // the call's values, else the file's sim.noise, else defaults (the first source, 1 Hz to 1 MHz, 20 per decade)
                let saved = c.file.sim.extra.get("noise").cloned().unwrap_or(Value::Null);
                let pick = |keys: &[&str]| -> Value { keys.iter().find_map(|k| params.get(*k).filter(|v| !v.is_null())).or_else(|| keys.iter().find_map(|k| saved.get(*k))).cloned().unwrap_or(Value::Null) };
                let p = serde_json::json!({
                    "source": pick(&["source", "src"]), "output": pick(&["output", "out", "node"]),
                    "fStart": pick(&["fStart", "f_start", "fstart"]), "fStop": pick(&["fStop", "f_stop", "fstop"]), "ptsPerDec": pick(&["ptsPerDec", "pts_per_dec", "points", "ppd"]),
                });
                let source = text(&p, &["source"]).map(|s| s.to_string()).or_else(|| first_source(&c, &["vsin", "vdc", "vpulse", "isin", "idc"])).ok_or_else(|| {
                    bad("source", "noise", "Name the input source id (for example --source V1). The circuit has no voltage or current source.")
                })?;
                let output = text(&p, &["output"]).map(|s| s.to_string()).filter(|s| !s.trim().is_empty()).ok_or_else(|| {
                    bad("output", "noise", "Name the output net (for example --output OUT, or V(OUT,REF) for a difference).")
                })?;
                let f_start = num_strict(&p, &["fStart"], "noise")?.unwrap_or(1.0);
                let f_stop = num_strict(&p, &["fStop"], "noise")?.unwrap_or(1e6);
                let ppd = num_strict(&p, &["ptsPerDec"], "noise")?.unwrap_or(20.0);
                if !(ppd >= 1.0 && ppd.is_finite()) {
                    return Err(vec![DiagJson::error("E_PARAM", format!("Noise points per decade must be at least 1, got {ppd}."), "Use for example --ppd 20.")]);
                }
                if !(f_start > 0.0 && f_stop > f_start && f_stop.is_finite()) {
                    return Err(vec![DiagJson::error(
                        "E_PARAM",
                        format!("A noise sweep needs 0 < fStart < fStop (both finite), got fStart {}, fStop {}.", e::diag::eng(f_start, "Hz"), e::diag::eng(f_stop, "Hz")),
                        "Use for example --fstart 1 --fstop 1meg.",
                    )]);
                }
                let o = sim_options(&c, params)?;
                let r = e::noise::noise(&c, &output, &source, f_start, f_stop, ppd.min(u32::MAX as f64) as u32, &o).map_err(conv)?;
                ser(&r, "noise")
            }
            "pz" | "pole_zero" | "polezero" => {
                let saved = c.file.sim.extra.get("pz").cloned().unwrap_or(Value::Null);
                let pick = |keys: &[&str]| -> Option<String> {
                    keys.iter().find_map(|k| params.get(*k).and_then(|v| v.as_str())).or_else(|| keys.iter().find_map(|k| saved.get(*k).and_then(|v| v.as_str()))).map(|s| s.to_string()).filter(|s| !s.trim().is_empty())
                };
                let source = pick(&["source", "src"]).or_else(|| first_source(&c, &["vsin", "vdc", "vpulse", "isin", "idc"])).ok_or_else(|| {
                    bad("source", "pole-zero", "Name the input source id (for example --source V1). The circuit has no voltage or current source.")
                })?;
                let output = pick(&["output", "out", "node"]).ok_or_else(|| bad("output", "pole-zero", "Name the output net (for example --output OUT)."))?;
                let o = sim_options(&c, params)?;
                let r = e::pz::pz(&c, &output, &source, &o).map_err(conv)?;
                ser(&r, "pz")
            }
            "loopgain" | "loop" | "loop_gain" => {
                // the call's values, else the file's sim.loopgain, else defaults (10 Hz to 10 MHz, 20 per decade)
                let saved = c.file.sim.extra.get("loopgain").cloned().unwrap_or(Value::Null);
                let pick = |keys: &[&str]| -> Value { keys.iter().find_map(|k| params.get(*k).filter(|v| !v.is_null())).or_else(|| keys.iter().find_map(|k| saved.get(*k))).cloned().unwrap_or(Value::Null) };
                let p = serde_json::json!({
                    "at": pick(&["at", "break", "probe"]),
                    "fStart": pick(&["fStart", "f_start", "fstart"]), "fStop": pick(&["fStop", "f_stop", "fstop"]), "ptsPerDec": pick(&["ptsPerDec", "pts_per_dec", "points", "ppd"]),
                });
                let at = text(&p, &["at"]).map(|s| s.to_string()).filter(|s| !s.trim().is_empty()).ok_or_else(|| {
                    bad("at", "loop-gain", "Name the break point in the loop: a 0 V source in series (--at VINJ), a pin (--at U1.in-), a net joining two pins, or a wire (--at wire:x,y).")
                })?;
                let f_start = num_strict(&p, &["fStart"], "loop-gain")?.unwrap_or(10.0);
                let f_stop = num_strict(&p, &["fStop"], "loop-gain")?.unwrap_or(1e7);
                let ppd = num_strict(&p, &["ptsPerDec"], "loop-gain")?.unwrap_or(20.0);
                if !(ppd >= 1.0 && ppd.is_finite()) {
                    return Err(vec![DiagJson::error("E_PARAM", format!("Loop-gain points per decade must be at least 1, got {ppd}."), "Use for example --ppd 20.")]);
                }
                let o = sim_options(&c, params)?;
                let r = e::loopgain::loopgain(&c, &at, f_start, f_stop, ppd.min(u32::MAX as f64) as u32, &o).map_err(conv)?;
                ser(&r, "loopgain")
            }
            other => Err(vec![DiagJson::error("E_PARAM", format!("Unknown analysis `{}`.", crate::mcp::clip_text(other, 80)), "Use one of: op, tran, ac, dc, noise, pz, loopgain.")]),
        }
    }
}

#[cfg(not(feature = "engine"))]
mod imp {
    use super::*;
    fn missing() -> DiagJson {
        DiagJson::error(
            "E_ENGINE_MISSING",
            "This build was compiled without the simulation engine (cargo feature `engine` of crate bs-cli is off).",
            "Rebuild with `cargo build -p bs-cli --features engine` once crates/bs-engine is merged.",
        )
    }
    pub fn validate(_json: &str) -> Vec<DiagJson> {
        vec![missing()]
    }
    pub fn simulate(_json: &str, _analysis: &str, _params: &Value) -> Result<Value, Vec<DiagJson>> {
        Err(vec![missing()])
    }
}

#[cfg(test)]
mod beta_f1 {
    use serde_json::json;

    /// D31: the format version and part ids are checked as the app's normalizeDoc does.
    #[test]
    fn files_the_app_refuses_are_refused() {
        let ok = r#"{"bsc":1,"parts":[{"id":"R1","type":"res","pins":[[0,0],[4,0]],"p":{"r":1}}]}"#;
        assert!(super::format_diags(ok).is_empty());
        // HO8: 1.0 is the number 1, as in the app; the engine's loader takes it too (validate ran clean, op refused it)
        let float_one = ok.replacen("\"bsc\":1", "\"bsc\":1.0", 1);
        assert!(super::format_diags(&float_one).is_empty() && super::validate(&float_one).iter().all(|d| d.code != "E_PARSE"), "{:?}", super::validate(&float_one));
        for (bad, what) in [
            (r#"{"bsc":1.5,"parts":[]}"#, "is 1.5"),
            (r#"{"bsc":2,"parts":[]}"#, "is 2,"),
            (r#"{"bsc":99,"parts":[]}"#, "is 99"),
            (r#"{"bsc":0,"parts":[]}"#, "is 0"),
            (r#"{"parts":[]}"#, "missing"),
            (r#"{"bsc":"1","parts":[]}"#, "\"1\""),
            (r#"{"bsc":1,"parts":[{"type":"res","pins":[]}]}"#, "parts[0] has no"),
            (r#"{"bsc":1,"parts":[{"id":"R1","type":"res","pins":[]},{"id":"R1","type":"res","pins":[]}]}"#, "used twice"),
        ] {
            let d = super::format_diags(bad);
            assert!(d.iter().any(|x| x.code == "E_PARSE" && x.message.contains(what)), "{bad}: {d:?}");
        }
    }

    const RC: &str = include_str!("../tests/fixtures/rc.bsc");

    /// ENG-05: `--probes` could not name an auto-named net (`N@8,0` holds a comma): the list is read against the
    /// circuit's own signal names.
    #[cfg(feature = "engine")]
    #[test]
    fn probes_with_commas_in_their_names_stay_whole() {
        let names: Vec<String> = ["V(N@8,0)", "V(OUT)", "I(L1)", "V(A,B)"].iter().map(|s| s.to_string()).collect();
        let got = super::budget::split_signals("V(N@8,0),V(OUT), I(L1)", &names);
        assert_eq!(got, vec!["V(N@8,0)", "V(OUT)", "I(L1)"]);
        assert_eq!(super::budget::split_signals("N@8,0,OUT", &names), vec!["N@8,0", "OUT"]);
        assert_eq!(super::budget::split_signals("V(A,B)", &names), vec!["V(A,B)"]);
        // a name the circuit does not have still splits the old way, so the error names the piece
        assert_eq!(super::budget::split_signals("X1,Y2", &names), vec!["X1", "Y2"]);
    }

    /// D03: over the limit, a transient is refused before it starts with the limit and the ways out; under it, the
    /// run is the plain run; `--probes` keeps only the signals named, at every step.
    #[test]
    fn a_transient_over_the_memory_limit_is_refused_with_the_options() {
        let p = json!({"stop": "10m", "maxStep": "1n", "maxMemory": "100meg"});
        let e = super::budget::budgeted(11.0, || super::simulate(RC, "tran", &p)).unwrap_err();
        assert!(e[0].code == "E_MEMORY" && e[0].message.contains("--max-memory") && e[0].fix.contains("--max-step") && e[0].fix.contains("--probes"), "{e:?}");
        let small = json!({"stop": "1m", "maxStep": "10u"});
        let a = super::budget::budgeted(11.0, || super::simulate(RC, "tran", &small)).unwrap();
        let b = super::simulate(RC, "tran", &small).unwrap();
        assert_eq!(a, b, "a run within the limit is the plain run");
        // the same run without the budget (the desktop app) is not refused
        assert!(super::simulate(RC, "tran", &json!({"stop": "1m", "maxStep": "10n", "maxMemory": "1k"})).is_ok());
        let names: Vec<String> = b["series"].as_array().unwrap().iter().map(|s| s["name"].as_str().unwrap().to_string()).collect();
        let keep = json!({"stop": "1m", "maxStep": "10u", "probes": [names[0].clone()]});
        let k = super::budget::budgeted(11.0, || super::simulate(RC, "tran", &keep)).unwrap();
        assert_eq!(k["series"].as_array().unwrap().len(), 1);
        assert_eq!(k["series"][0], b["series"][0], "every step of the kept signal");
        let e = super::budget::budgeted(11.0, || super::simulate(RC, "tran", &json!({"stop": "1m", "probes": ["V(NOPE)"]}))).unwrap_err();
        assert!(e[0].message.contains("NOPE"), "{e:?}");
    }

    /// FX1: --timeout and --max-memory take their own units, not the SPICE suffixes of circuit values: `2m` read as 2 ms
    /// and `5min` as 5 ms (a run meant for minutes stopped at once), `2h` as 2 s, `500M` as half a byte. A bare m is
    /// refused with the spelling that was meant.
    #[test]
    fn timeouts_and_memory_sizes_take_their_own_units() {
        use super::{parse_duration, parse_size};
        for (t, s) in [("30", 30.0), ("30s", 30.0), (" 1.5min ", 90.0), ("5min", 300.0), ("2h", 7200.0), ("2H", 7200.0), ("1e3", 1000.0)] {
            assert_eq!(parse_duration(t).unwrap(), s, "{t}");
        }
        let e = parse_duration("2m").unwrap_err();
        assert!(e.contains("2min") && e.contains("120") && e.contains("milli"), "{e}");
        for bad in ["5ms", "1d", "x", "", "2 minutes"] {
            assert!(parse_duration(bad).is_err(), "{bad}");
        }
        for (t, b) in [("4096", 4096.0), ("1k", 1e3), ("500meg", 5e8), ("500MEG", 5e8), ("8G", 8e9), ("8GB", 8e9), ("1.5g", 1.5e9), ("1T", 1e12), ("64kB", 64e3)] {
            assert_eq!(parse_size(t).unwrap(), b, "{t}");
        }
        for bad in ["500m", "50M", "50MB"] {
            let e = parse_size(bad).unwrap_err();
            assert!(e.contains("meg for megabytes"), "{bad}: {e}");
        }
        assert!(parse_size("8GiB").is_err() && parse_size("8u").is_err());
        // through the run's parameters: E_PARAM with the message
        let e = super::budget::timeout_secs(&json!({"timeout": "2m"})).unwrap_err();
        assert!(e[0].code == "E_PARAM" && e[0].message.contains("2min"), "{e:?}");
        assert_eq!(super::budget::timeout_secs(&json!({"timeout": "5min"})).unwrap(), Some(300.0));
        let e = super::budget::limit(&json!({"maxMemory": "500M"})).unwrap_err();
        assert!(e[0].code == "E_PARAM" && e[0].message.contains("500meg"), "{e:?}");
        assert_eq!(super::budget::limit(&json!({"maxMemory": "500meg"})).unwrap().0, 5e8);
    }

    /// HO4: a timeout that is not a positive number of seconds is an E_PARAM (it was taken as no limit at all).
    #[test]
    fn a_timeout_that_is_not_a_positive_number_of_seconds_is_refused() {
        use super::budget::timeout_secs;
        assert_eq!(timeout_secs(&json!({})).unwrap(), None);
        assert_eq!(timeout_secs(&json!({"timeout": 30})).unwrap(), Some(30.0));
        assert_eq!(timeout_secs(&json!({"timeout": "2s"})).unwrap(), Some(2.0));
        for bad in [json!(-1), json!("-1"), json!("nan"), json!("inf"), json!(0), json!(true)] {
            let e = timeout_secs(&json!({"timeout": bad.clone()})).err().unwrap_or_else(|| panic!("{bad} accepted"));
            assert_eq!(e[0].code, "E_PARAM", "{bad}");
        }
        // and the run refuses it before it starts
        let e = super::budget::budgeted(11.0, || super::simulate(RC, "tran", &json!({"stop": "1m", "maxStep": "10u", "timeout": "-1"}))).unwrap_err();
        assert!(e.iter().any(|x| x.code == "E_PARAM" && x.message.contains("timeout")), "{e:?}");
    }

    /// D03: --timeout stops a run that goes on too long and says so.
    #[test]
    fn a_transient_past_its_timeout_is_stopped_with_the_reason() {
        let p = json!({"stop": "2", "maxStep": "1u", "timeout": 0.3, "maxMemory": "1T"});
        let t0 = std::time::Instant::now();
        let e = super::budget::budgeted(11.0, || super::simulate(RC, "tran", &p)).unwrap_err();
        assert!(t0.elapsed().as_secs_f64() < 10.0);
        assert!(e[0].code == "E_TIMEOUT" && e[0].message.contains("--timeout"), "{e:?}");
    }
}

#[cfg(test)]
mod tests {
    use super::parse_si;
    #[test]
    fn si() {
        assert_eq!(parse_si("10m"), Some(10e-3));
        assert_eq!(parse_si("1u"), Some(1e-6));
        assert_eq!(parse_si("4.7k"), Some(4700.0));
        assert_eq!(parse_si("2meg"), Some(2e6));
        assert_eq!(parse_si("1e-6"), Some(1e-6));
        assert_eq!(parse_si("5ms"), Some(5e-3));
        assert_eq!(parse_si("100"), Some(100.0));
        assert_eq!(parse_si("abc"), None);
    }

    const RC: &str = include_str!("../tests/fixtures/rc.bsc");

    /// `--fstop inf` used to reach bs-engine, which overflowed (`attempt to add with overflow`) and panicked.
    #[test]
    fn non_finite_sweep_limits_are_rejected_not_passed_to_the_engine() {
        use serde_json::json;
        for (an, p) in [
            ("ac", json!({"source": "V1", "fStart": "1", "fStop": "inf"})),
            ("tran", json!({"stop": "inf", "maxStep": "1u"})),
            ("tran", json!({"stop": "1m", "maxStep": "inf"})),
            ("dc", json!({"source": "V1", "start": "0", "stop": "inf", "step": "1"})),
            ("dc", json!({"source": "V1", "start": "nan", "stop": "1", "step": "0.1"})),
        ] {
            let e = super::simulate(RC, an, &p).expect_err(&format!("{an} {p} must be rejected"));
            assert_eq!(e[0].code, "E_PARAM", "{an} {p}: {:?}", e[0]);
        }
    }

    /// Setup's integration method (`method`: trap, gear, be) reaches the engine; an unknown name is refused.
    #[test]
    fn transient_takes_the_setup_integration_method() {
        use serde_json::json;
        for m in ["trap", "gear", "be"] {
            let r = super::simulate(RC, "tran", &json!({"stop": "1m", "maxStep": "10u", "method": m})).unwrap_or_else(|d| panic!("{m}: {d:?}"));
            assert!(r.get("t").is_some(), "{m}");
        }
        let e = super::simulate(RC, "tran", &json!({"stop": "1m", "maxStep": "10u", "method": "rk4"})).expect_err("unknown method");
        assert_eq!(e[0].code, "E_PARAM");
        assert!(e[0].message.contains("rk4"), "{:?}", e[0]);
        assert!(!e[0].fix.contains("as backward Euler"), "gear is second-order Gear now: {:?}", e[0]);
    }

    /// `reltol` reaches the engine in every analysis (tools/robustness runs the suite at 1e-6), and a value outside (0, 1) is refused.
    #[test]
    fn reltol_is_taken_and_checked() {
        use serde_json::json;
        for (an, p) in [
            ("op", json!({"reltol": "1e-6"})),
            ("tran", json!({"stop": "1m", "maxStep": "10u", "reltol": "1e-6"})),
            ("ac", json!({"source": "V1", "reltol": "1e-6"})),
            ("dc", json!({"source": "V1", "start": "0", "stop": "1", "step": "0.5", "reltol": "1e-6"})),
        ] {
            super::simulate(RC, an, &p).unwrap_or_else(|d| panic!("{an}: {d:?}"));
        }
        // `rescue` switches the convergence doctor off (tools/robustness runs BetterSPICE both ways)
        for r in ["off", "on"] {
            super::simulate(RC, "op", &json!({ "rescue": r })).unwrap_or_else(|d| panic!("rescue {r}: {d:?}"));
        }
        // a missing name parameter is not "not a number" (output, at); a missing number parameter still says so
        let e = super::simulate(RC, "pz", &json!({})).expect_err("pz without output");
        assert!(e[0].message.contains("`output`, which is missing.") && !e[0].message.contains("number"), "{}", e[0].message);
        let e = super::simulate(RC, "dc", &json!({ "source": "V1" })).expect_err("dc without start");
        assert!(e[0].message.contains("`start`, which is missing or not a number"), "{}", e[0].message);
        let e = super::simulate(RC, "op", &json!({ "rescue": "maybe" })).expect_err("rescue maybe");
        assert_eq!(e[0].code, "E_PARAM");
        // `predictor` (`--predictor`, the app's Simulate menu): the Newton predictor, true / false or on / off
        for p in [json!(true), json!(false), json!("on"), json!("off")] {
            super::simulate(RC, "tran", &json!({ "stop": "1m", "maxStep": "10u", "predictor": p })).unwrap_or_else(|d| panic!("predictor {p}: {d:?}"));
        }
        let e = super::simulate(RC, "tran", &json!({ "stop": "1m", "maxStep": "10u", "predictor": "maybe" })).expect_err("predictor maybe");
        assert_eq!(e[0].code, "E_PARAM");
        for bad in ["0", "1", "-1e-3", "inf", "x"] {
            let e = super::simulate(RC, "op", &json!({ "reltol": bad })).expect_err(bad);
            assert_eq!(e[0].code, "E_PARAM", "{bad}: {:?}", e[0]);
        }
    }
}

/// ngspice netlist of a `.bsc` circuit (`bspice export-spice`). Uses `bs_engine::export::to_spice`
/// (cargo feature `spice-export`, on once AG1 lands the exporter).
pub fn export_spice(json: &str) -> Result<String, Vec<DiagJson>> {
    #[cfg(feature = "spice-export")]
    {
        let c = bs_engine::load(json).map_err(imp::conv)?;
        Ok(bs_engine::export::to_spice(&c))
    }
    #[cfg(not(feature = "spice-export"))]
    {
        let _ = json;
        Err(vec![DiagJson::error(
            "E_ENGINE_MISSING",
            "export-spice needs bs_engine::export::to_spice, which this build does not include (cargo feature `spice-export` of bs-cli is off).",
            "Rebuild with `cargo build -p bs-cli --features spice-export` once the engine's SPICE exporter is merged.",
        )])
    }
}

/// The memory and time budget of a transient on the CLI and MCP paths (D03). Before, a long run kept every step until
/// the computer ran out of memory (5 GB in 45 s for a 1 MHz sine over 10 s, 15.9 GB for a 1 s buck run). Every step is
/// still kept (owner rule: a run never thins unless the user asks): a run that will not fit is refused before it starts
/// with what it needs and the ways out, and a run that grows past the limit anyway (more short steps than the estimate)
/// is stopped with the same advice. The desktop app asks the user instead (its pre-run notice) and does not use this.
pub mod budget {
    use crate::diag::DiagJson;
    use serde_json::Value;
    use std::cell::Cell;

    thread_local! {
        /// Bytes of memory a run holds per byte of its result on this path (0: no budget, the desktop app).
        static FACTOR: Cell<f64> = const { Cell::new(0.0) };
        /// Set by the watchdog when it stopped the run: (why, the advice).
        static STOPPED: std::cell::RefCell<Option<(String, String)>> = const { std::cell::RefCell::new(None) };
    }

    /// The CLI's `tran` with `--out x.csv`: the run's columns, their JSON copy and the CSV text. Measured: 861 MB peak
    /// for a 120 MB result (2.5e6 points of 6 columns).
    pub const CLI_CSV_FACTOR: f64 = 7.5;
    /// The CLI's `tran` with JSON out (the default): 1294 MB peak for the same 120 MB result.
    pub const CLI_FACTOR: f64 = 11.0;
    /// The MCP and `bspice app` path (the columns go to a store, bs_cols): the run, the store, a waveform answer.
    pub const MCP_FACTOR: f64 = 3.0;

    /// Run `f` (one simulate call) with the budget on: `factor` bytes of memory per byte of result.
    pub fn budgeted<T>(factor: f64, f: impl FnOnce() -> T) -> T {
        struct Reset(f64);
        impl Drop for Reset {
            fn drop(&mut self) {
                FACTOR.with(|c| c.set(self.0));
            }
        }
        let _r = Reset(FACTOR.with(|c| c.replace(factor)));
        f()
    }

    pub fn active() -> bool {
        FACTOR.with(|c| c.get()) > 0.0
    }

    /// Memory the system can give now (bytes); None where unknown.
    pub fn available_memory() -> Option<u64> {
        sys::available()
    }

    /// Memory this process holds now (bytes); None where unknown.
    pub fn process_memory() -> Option<u64> {
        sys::process()
    }

    /// "2.7 GB", "240 MB", "12 kB".
    pub fn bytes(b: f64) -> String {
        if b >= 1e9 {
            format!("{:.1} GB", b / 1e9)
        } else if b >= 1e6 {
            format!("{:.0} MB", b / 1e6)
        } else {
            format!("{:.0} kB", (b / 1e3).max(1.0))
        }
    }

    /// A size in bytes (None when not given), or why the text is not one ([`super::parse_size`]).
    fn size(v: &Value) -> Option<Result<f64, String>> {
        match v {
            Value::Number(n) => Some(Ok(n.as_f64().unwrap_or(f64::NAN))),
            Value::String(s) => Some(super::parse_size(s)),
            Value::Null => None,
            _ => Some(Ok(f64::NAN)),
        }
    }

    /// The memory limit of a run: `maxMemory` (`--max-memory 8G`), else `BSPICE_MAX_MEMORY`, else 80 % of the memory
    /// free now (8 GB where that is unknown). (limit in bytes, where it came from)
    pub fn limit(params: &Value) -> Result<(f64, &'static str), Vec<DiagJson>> {
        if let Some(v) = params.get("maxMemory").or_else(|| params.get("max_memory")).and_then(size) {
            let fix = "Use for example --max-memory 8G (8 GB) or --max-memory 500meg.";
            let v = v.map_err(|m| vec![DiagJson::error("E_PARAM", format!("maxMemory: {m}"), fix)])?;
            if !(v > 0.0 && v.is_finite()) {
                return Err(vec![DiagJson::error("E_PARAM", "maxMemory must be a positive size in bytes.", fix)]);
            }
            return Ok((v, "--max-memory"));
        }
        if let Some(v) = std::env::var("BSPICE_MAX_MEMORY").ok().and_then(|s| size(&Value::String(s))).and_then(|r| r.ok()).filter(|v| *v > 0.0 && v.is_finite()) {
            return Ok((v, "BSPICE_MAX_MEMORY"));
        }
        Ok(match available_memory() {
            Some(a) => (a as f64 * 0.8, "80 % of the memory free now"),
            None => (8e9, "the default"),
        })
    }

    /// `timeout` (`--timeout 30`, seconds; MCP `timeout`): None when not given. A value that is not a positive number of
    /// seconds is an E_PARAM, as `--max-memory`: `--timeout -1`, `nan` or `inf` were taken as no limit at all (HO4).
    pub fn timeout_secs(params: &Value) -> Result<Option<f64>, Vec<DiagJson>> {
        let fix = "Use for example --timeout 30 (seconds), --timeout 5min or --timeout 2h. Leave it out for no limit.";
        let t = match params.get("timeout") {
            None | Some(Value::Null) => return Ok(None),
            Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
            // seconds, min or h, never the SPICE suffixes: `2m` read as 2 ms
            Some(Value::String(s)) => super::parse_duration(s).map_err(|m| vec![DiagJson::error("E_PARAM", format!("timeout: {m}"), fix)])?,
            Some(_) => f64::NAN,
        };
        if t > 0.0 && t.is_finite() {
            Ok(Some(t))
        } else {
            Err(vec![DiagJson::error("E_PARAM", "timeout must be a positive number of seconds.", fix)])
        }
    }

    fn advice(limit_from: &str) -> String {
        let raise = if limit_from == "--max-memory" { "a larger --max-memory" } else { "--max-memory to change the limit (for example --max-memory 16G)" };
        format!(
            "Raise the maximum step (--max-step) or shorten the stop time (--stop), keep only the signals you need with --probes V(OUT),I(L1) (every step of those is kept), or use {raise}. The run keeps every step: nothing is thinned."
        )
    }

    /// The same limit on an ngspice run of a vendor-model circuit (`bspice tran`, MCP): ngspice's points are known only
    /// while it runs, so the run is stopped as soon as its projected size passes the limit (bs_ngspice::budget,
    /// E_MEMORY). `factor`: this path's bytes per byte of result, as for the built-in engine.
    pub fn ngspice_budget(params: &Value, factor: f64) -> Result<bs_ngspice::budget::Budget, Vec<DiagJson>> {
        timeout_secs(params)?;
        let (limit, from) = limit(params)?;
        let raise = if from == "--max-memory" { "a larger --max-memory" } else { "--max-memory to change the limit (for example --max-memory 16G)" };
        let advice = format!(
            "Keep only the signals you need with --probes V(OUT),I(L1) (every step of those is kept), shorten the stop time (--stop), or use {raise}. The run keeps every step: nothing is thinned."
        );
        Ok(bs_ngspice::budget::Budget { limit, factor, from: from.to_string(), advice })
    }

    #[cfg(feature = "engine")]
    /// A `--probes` list as the signals it names. Commas separate signals, but auto-named nets hold one (`N@8,0`) and so
    /// does a difference `V(OUT,REF)`: at each place the longest run of comma-separated pieces that is a signal of the
    /// circuit (with or without V( )) is taken as one name, else the piece stands alone.
    pub fn split_signals(text: &str, names: &[String]) -> Vec<String> {
        let low: std::collections::HashSet<String> = names.iter().map(|n| n.to_ascii_lowercase()).collect();
        let known = |s: &str| {
            let l = s.trim().to_ascii_lowercase();
            low.contains(&l) || low.contains(&format!("v({l})"))
        };
        let pieces: Vec<&str> = text.split(',').collect();
        let mut out = vec![];
        let mut i = 0;
        while i < pieces.len() {
            let mut take = 1;
            for n in (2..=(pieces.len() - i).min(4)).rev() {
                if known(&pieces[i..i + n].join(",")) {
                    take = n;
                    break;
                }
            }
            let w = pieces[i..i + take].join(",").trim().to_string();
            if !w.is_empty() {
                out.push(w);
            }
            i += take;
        }
        out
    }

    #[cfg(feature = "engine")]
    /// `--probes V(OUT),I(L1)` (or `probes` as an array) as a mask over the transient's series; None to keep all.
    pub fn keep_mask(c: &bs_engine::Circuit, params: &Value) -> Result<Option<Vec<bool>>, Vec<DiagJson>> {
        let want: Vec<String> = match params.get("probes") {
            Some(Value::Array(a)) => a.iter().filter_map(|v| v.as_str()).map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect(),
            Some(Value::String(s)) => split_signals(s, &bs_engine::analysis::series_names(c)),
            _ => return Ok(None),
        };
        if want.is_empty() {
            return Ok(None);
        }
        let names = bs_engine::analysis::series_names(c);
        let low: Vec<String> = names.iter().map(|n| n.to_ascii_lowercase()).collect();
        let mut mask = vec![false; names.len()];
        for w in &want {
            let l = w.to_ascii_lowercase();
            // (a part's readout `@M1[rpm]` is a signal name as it is; a bare net name means its voltage)
            let l = if l.contains('(') || l.starts_with('@') { l } else { format!("v({l})") };
            match low.iter().position(|n| *n == l) {
                Some(k) => mask[k] = true,
                None => {
                    let some: Vec<&str> = names.iter().take(8).map(|s| s.as_str()).collect();
                    return Err(vec![DiagJson::error(
                        "E_PARAM",
                        format!("--probes names `{}`, which is not a signal of this circuit.", crate::mcp::clip_text(w, 60)),
                        format!("Use the signal names of the result, for example {}.", some.join(", ")),
                    )]);
                }
            }
        }
        Ok(Some(mask))
    }

    #[cfg(feature = "engine")]
    /// The estimate before a transient: the points it keeps (the stop time over the smallest step any part or the maximum
    /// step allows, as the engine sizes its recording) times the signals and the time axis times 8 bytes, times this
    /// path's factor.
    pub fn check_tran(c: &bs_engine::Circuit, stop: f64, max_step: f64, keep: Option<&[bool]>, params: &Value, auto: Option<&str>) -> Result<(), Vec<DiagJson>> {
        let factor = FACTOR.with(|f| f.get());
        timeout_secs(params)?;
        let (limit, from) = limit(params)?;
        let series = keep.map(|k| k.iter().filter(|b| **b).count()).unwrap_or_else(|| bs_engine::analysis::series_names(c).len());
        let result_of = |floor: f64| ((stop / floor).ceil() * 1.05 + 1024.0) * (series + 1) as f64 * 8.0;
        // the maximum step alone gives a lower bound; the parts' own limits (a sine's 20 steps a cycle) only add points
        let mut floor = max_step;
        if result_of(floor) * factor <= limit {
            if let Ok(e) = bs_engine::engine::Engine::new(c) {
                floor = floor.min(e.device_max_step().0);
            }
        }
        let result = result_of(floor);
        let need = result * factor;
        if need <= limit {
            return Ok(());
        }
        let pts = (stop / floor).ceil() * 1.05;
        let free = available_memory().map(|a| format!(", {} is free now", bytes(a as f64))).unwrap_or_default();
        let step = match auto {
            Some(r) => format!(" The maximum step is {} (Auto: {r}).", bs_engine::diag::eng(max_step, "s")),
            None => format!(" The step is {} at most.", bs_engine::diag::eng(floor, "s")),
        };
        Err(vec![DiagJson::error(
            "E_MEMORY",
            format!(
                "This transient keeps about {} points of {series} signals ({} of results, about {} of memory while it runs{free}). The limit is {} ({from}).{step}",
                // the app's number style (HN10): 90,000, 4.9 million
                bs_ngspice::budget::count(pts),
                bytes(result),
                bytes(need),
                bytes(limit)
            ),
            advice(from),
        )])
    }

    #[cfg(feature = "engine")]
    /// Run `f` (the transient) under the watchdog: it stops the run when the process holds more memory than the limit,
    /// or after `timeout` seconds when one is given, and the error says why.
    pub fn watch<T>(params: &Value, f: impl FnOnce() -> Result<T, Vec<bs_engine::Diag>>) -> Result<T, Vec<bs_engine::Diag>> {
        let (limit, from) = limit(params).unwrap_or((f64::INFINITY, ""));
        let timeout = timeout_secs(params).ok().flatten();
        let t0 = std::time::Instant::now();
        let mut last = t0;
        let from = from.to_string();
        STOPPED.with(|s| s.borrow_mut().take());
        let hook = move |frac: f64| -> bool {
            let now = std::time::Instant::now();
            if now.duration_since(last).as_millis() < 100 {
                return false;
            }
            last = now;
            if let Some(t) = timeout {
                if now.duration_since(t0).as_secs_f64() > t {
                    let why = format!("The transient was stopped after {t:.0} s (--timeout), {:.0} % of the way to the stop time.", frac * 100.0);
                    let fix = "Give it longer with a larger --timeout, raise the maximum step (--max-step) or shorten the stop time (--stop).".to_string();
                    STOPPED.with(|s| *s.borrow_mut() = Some((why, fix)));
                    return true;
                }
            }
            if let Some(m) = process_memory() {
                if m as f64 > limit {
                    let why = format!(
                        "The transient was stopped {:.0} % of the way to the stop time: it held {} of memory, over the limit of {} ({from}). It takes more short steps than the estimate made before the run.",
                        frac * 100.0,
                        bytes(m as f64),
                        bytes(limit)
                    );
                    STOPPED.with(|s| *s.borrow_mut() = Some((why, advice(&from))));
                    return true;
                }
            }
            false
        };
        let r = bs_engine::analysis::run_state::with_hook(hook, f);
        match STOPPED.with(|s| s.borrow_mut().take()) {
            Some((why, fix)) if r.is_err() => {
                let code = if why.contains("--timeout") { "E_TIMEOUT" } else { "E_MEMORY" };
                Err(vec![bs_engine::Diag::error(code, why, fix)])
            }
            _ => r,
        }
    }

    #[cfg(windows)]
    mod sys {
        #[repr(C)]
        struct MemoryStatusEx {
            length: u32,
            memory_load: u32,
            total_phys: u64,
            avail_phys: u64,
            total_page_file: u64,
            avail_page_file: u64,
            total_virtual: u64,
            avail_virtual: u64,
            avail_extended_virtual: u64,
        }
        #[repr(C)]
        struct Counters {
            cb: u32,
            page_fault_count: u32,
            peak_working_set: usize,
            working_set: usize,
            quota_peak_paged_pool: usize,
            quota_paged_pool: usize,
            quota_peak_non_paged_pool: usize,
            quota_non_paged_pool: usize,
            pagefile_usage: usize,
            peak_pagefile_usage: usize,
        }
        #[link(name = "kernel32")]
        extern "system" {
            fn GlobalMemoryStatusEx(buf: *mut MemoryStatusEx) -> i32;
            fn GetCurrentProcess() -> *mut std::ffi::c_void;
            fn K32GetProcessMemoryInfo(p: *mut std::ffi::c_void, c: *mut Counters, cb: u32) -> i32;
        }
        pub fn available() -> Option<u64> {
            let mut m = MemoryStatusEx { length: std::mem::size_of::<MemoryStatusEx>() as u32, memory_load: 0, total_phys: 0, avail_phys: 0, total_page_file: 0, avail_page_file: 0, total_virtual: 0, avail_virtual: 0, avail_extended_virtual: 0 };
            // SAFETY: a MEMORYSTATUSEX of the right size with its length set, as the call requires
            (unsafe { GlobalMemoryStatusEx(&mut m) } != 0).then_some(m.avail_phys)
        }
        pub fn process() -> Option<u64> {
            let mut c = Counters { cb: std::mem::size_of::<Counters>() as u32, page_fault_count: 0, peak_working_set: 0, working_set: 0, quota_peak_paged_pool: 0, quota_paged_pool: 0, quota_peak_non_paged_pool: 0, quota_non_paged_pool: 0, pagefile_usage: 0, peak_pagefile_usage: 0 };
            let cb = c.cb;
            // SAFETY: PROCESS_MEMORY_COUNTERS of the right size, for the current process's pseudo handle
            (unsafe { K32GetProcessMemoryInfo(GetCurrentProcess(), &mut c, cb) } != 0).then_some(c.working_set.max(c.pagefile_usage) as u64)
        }
    }

    #[cfg(target_os = "linux")]
    mod sys {
        fn field(file: &str, key: &str) -> Option<u64> {
            let t = std::fs::read_to_string(file).ok()?;
            let l = t.lines().find(|l| l.starts_with(key))?;
            l.split_whitespace().nth(1)?.parse::<u64>().ok().map(|kb| kb * 1024)
        }
        pub fn available() -> Option<u64> {
            field("/proc/meminfo", "MemAvailable:")
        }
        pub fn process() -> Option<u64> {
            field("/proc/self/status", "VmRSS:")
        }
    }

    #[cfg(not(any(windows, target_os = "linux")))]
    mod sys {
        pub fn available() -> Option<u64> {
            None
        }
        pub fn process() -> Option<u64> {
            None
        }
    }
}
