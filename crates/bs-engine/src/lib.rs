//! bs-engine: BetterSPICE simulation engine (MNA, Newton, adaptive transient).
//!
//! Contract: docs/ARCHITECTURE.md ("Engine API", "Diagnostics") and
//! docs/DEVICES.md. Pure Rust, no unsafe, builds for wasm32-unknown-unknown.

#![forbid(unsafe_code)]
#![allow(clippy::result_large_err, clippy::needless_range_loop, clippy::too_many_arguments)]

pub mod analysis;
pub mod autostep;
pub mod checks;
pub mod circuit;
pub mod device;
pub mod devices;
pub mod diag;
pub mod doctor;
pub mod engine;
pub mod export;
pub mod export_faust;
pub mod hier;
pub mod loopgain;
pub mod math;
pub mod matrix;
pub mod measure;
pub mod num;
pub mod noise;
pub mod par;
pub mod params;
pub mod pz;
pub mod readouts;
pub mod stress;
pub mod temperature;
pub mod threads;
pub mod tolerance;
pub mod types;

mod live;

pub use circuit::{BscFile, Circuit, LabelDef, Net, Part, PartDef, PinRef, ProbeDef, SimSettings};
pub use diag::{codes, Diag, Severity};
pub use export::to_spice;
pub use live::Live;
pub use types::{AcResult, AcSeries, Frame, OpResult, Report, Series, Waves};

/// Parse `.bsc` JSON and build nets, without validation.
pub fn parse(json: &str) -> Result<Circuit, Vec<Diag>> {
    let f = circuit::parse_file(json)?;
    let mut c = circuit::netlist(f);
    temperature::apply(&mut c);
    Ok(c)
}

/// Build a circuit from an already parsed file model.
pub fn from_file(file: BscFile) -> Result<Circuit, Vec<Diag>> {
    let mut c = circuit::netlist(file);
    // the circuit temperature (sim.temp) goes to every part whose model depends on it
    temperature::apply(&mut c);
    let mut d = checks::check(&c);
    if diag::has_errors(&d) {
        return Err(d);
    }
    d.extend(temperature::check(&c.file));
    c.diags = d;
    Ok(c)
}

/// Parse + netlist + validate. Warnings end up in `Circuit::diags`; any error
/// returns `Err` with every diag found (errors and warnings).
pub fn load(json: &str) -> Result<Circuit, Vec<Diag>> {
    let f = circuit::parse_file(json)?;
    from_file(f)
}

/// Read a `.bsc` file from disk, load its sheet files (relative paths), then
/// netlist and validate like `load`.
pub fn load_path(path: &std::path::Path) -> Result<Circuit, Vec<Diag>> {
    let txt = std::fs::read_to_string(path).map_err(|e| {
        vec![Diag::error(codes::E_PARSE, format!("Cannot read {}: {e}.", path.display()), "Check the file path.")]
    })?;
    let mut f = circuit::parse_file(&txt)?;
    let base = path.parent().unwrap_or(std::path::Path::new("."));
    let d = hier::resolve_sheet_files(&mut f, base, 0);
    if diag::has_errors(&d) {
        return Err(d);
    }
    from_file(f)
}

/// Run every pre-solve check on a circuit (errors and warnings).
pub fn validate(c: &Circuit) -> Vec<Diag> {
    let mut d = checks::check(c);
    checks::check_model_values(c, &mut d);
    d
}
