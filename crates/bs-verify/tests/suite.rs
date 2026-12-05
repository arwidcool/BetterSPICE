//! Runs part of the verification suite against ngspice (skipped when the ngspice DLL is missing)
//! and builds a report.
use std::path::PathBuf;

fn suite(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../verification/circuits").join(name)
}

#[test]
fn linear_circuits_match_ngspice() {
    if bs_ngspice::find_library().is_none() {
        eprintln!("skipping: ngspice DLL not found (run scripts/fetch-ngspice.ps1)");
        return;
    }
    for c in ["divider.bsc", "rc_step.bsc", "rlc_step.bsc", "controlled_sources.bsc", "rc_ladder50.bsc", "lowr_series_rc.bsc", "lowr_jumpers.bsc", "lowr_open_tree.bsc"] {
        let r = bs_verify::verify_file(&suite(c));
        assert!(r.pass, "{c} fails against ngspice:\n{}", bs_verify::text_table(&[r.clone()], true));
    }
}

#[test]
fn html_and_report_build() {
    if bs_ngspice::find_library().is_none() {
        return;
    }
    let r = bs_verify::verify_file(&suite("rc_sine.bsc"));
    let page = bs_verify::html::verify_report(&[r], "test");
    assert!(page.contains("<svg") && page.contains("rc_sine"));
    let json = std::fs::read_to_string(suite("bjt_ce.bsc")).unwrap();
    let f = suite("bjt_ce.bsc").to_string_lossy().to_string();
    let rep = bs_verify::report::build(&json, &f, &Default::default()).unwrap();
    assert!(rep.contains("Operating point") && rep.contains("AC analysis") && rep.contains("FFT of V out"), "report misses sections");
}

#[test]
fn vendor_path_catches_a_wrong_pin_map() {
    if bs_ngspice::find_library().is_none() {
        return;
    }
    let Some(lib) = bs_verify::vendor::default_library() else {
        eprintln!("skipping: KiCad-Spice-Library not found");
        return;
    };
    // as `bspice verify-vendor` does: its direct reference decks `.include` the untouched vendor files
    bs_ngspice::allow_deck_scripts(true);
    let mut fx = bs_verify::vendor::fixtures();
    let ok = bs_verify::vendor::run_fixture(&lib, &fx[4]); // 2N2222
    assert!(ok.pass, "{:?}", ok.error);
    fx[4].node_order = &["b", "c", "e"]; // swapped collector / base
    let bad = bs_verify::vendor::run_fixture(&lib, &fx[4]);
    assert!(!bad.pass, "a swapped pin map must not match the direct run");
    // subckt part (`.bsc` model / lib / pinmap): LM358 with in+ and in- swapped
    let k = fx.iter().position(|f| f.model == "LM358/NS").unwrap();
    let ok = bs_verify::vendor::run_fixture(&lib, &fx[k]);
    assert!(ok.pass, "{:?}", ok.error);
    assert!(ok.ours_line.starts_with("XU1 "), "{}", ok.ours_line);
    fx[k].node_order = &["in-", "in+", "v+", "v-", "out"];
    let bad = bs_verify::vendor::run_fixture(&lib, &fx[k]);
    assert!(!bad.pass, "a swapped subckt pinmap must not match the direct run");
}

#[test]
fn approximate_closed_form_fixtures_run() {
    // fixtures with a closed-form reference need neither ngspice nor the model library
    // (example-file fixtures are long transients; they run in `bspice verify-approx`)
    let mut ran = 0usize;
    let mut metrics = 0usize;
    for f in bs_verify::approx::fixtures().iter().filter(|f| f.file.is_none() && matches!(f.reference, bs_verify::approx::Reference::Analytic(..))) {
        let r = bs_verify::approx::run_fixture(None, f);
        ran += 1;
        metrics += r.metrics.len();
        assert!(r.error.is_none(), "{}: {:?}", f.name, r.error);
        for m in &r.metrics {
            assert!(m.error.is_none(), "{} / {}: {:?}", f.name, m.label, m.error);
            assert!(m.err_pct.is_finite(), "{} / {}", f.name, m.label);
        }
    }
    println!("{ran} closed-form fixtures, {metrics} metrics");
    // floor: a filter that matched no fixture passed with nothing run
    assert!(ran >= FLOOR_APPROX_FIXTURES && metrics >= FLOOR_APPROX_METRICS, "only {ran} fixtures with {metrics} metrics ran");
}
const FLOOR_APPROX_FIXTURES: usize = 15;
const FLOOR_APPROX_METRICS: usize = 20;

fn example(rel: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../examples").join(rel)
}

/// First time the series crosses `thr` going `up` after `after`.
fn crossing(x: &[f64], y: &[f64], thr: f64, up: bool, after: f64) -> Option<f64> {
    (1..x.len()).find(|&i| x[i] > after && ((y[i - 1] < thr) != (y[i] < thr)) && ((y[i] >= thr) == up)).map(|i| x[i - 1] + (thr - y[i - 1]) * (x[i] - x[i - 1]) / (y[i] - y[i - 1]))
}

/// The auto spec of a switching converter relaxes ngspice's absolute current tolerance (abstol 1 pA made cuk.bsc run for
/// more than 20 minutes and sepic.bsc for 111 s at the suite's reltol 1e-6); a plain RC keeps the defaults.
#[test]
fn auto_spec_relaxes_abstol_for_switching_inductive_circuits() {
    for (f, want) in [("switching-converters/cuk.bsc", true), ("switching-converters/sepic.bsc", true), ("diode-circuits/bridge-rectifier-transformer.bsc", true)] {
        let c = bs_engine::load_path(&example(f)).unwrap();
        let spec = bs_verify::auto_spec(&c).unwrap();
        assert_eq!(spec.options.get("abstol").is_some(), want, "{f}");
    }
    // sine-driven LC circuits passed at the default abstol and lost accuracy at 1 nA
    for f in ["diode-circuits/bridge-lc-choke-input-filter.bsc", "rf/crystal-radio-am-receiver.bsc", "transistor-amplifiers/class-c-tuned-amplifier.bsc"] {
        if let Ok(c) = bs_engine::load_path(&example(f)) {
            assert!(bs_verify::auto_spec(&c).unwrap().options.is_empty(), "{f}");
        }
    }
    let rc = bs_engine::load_path(&suite("rc_step.bsc")).unwrap();
    assert!(bs_verify::auto_spec(&rc).unwrap().options.is_empty());
}

/// cuk.bsc through the whole auto-spec verification (op + 10 ms transient at reltol 1e-6) used to run for more than
/// 20 minutes in ngspice; it now takes seconds and agrees with the live engine.
#[test]
fn cuk_verifies_against_ngspice_in_reasonable_time() {
    if bs_ngspice::find_library().is_none() {
        return;
    }
    let t = std::time::Instant::now();
    let c = bs_engine::load_path(&example("switching-converters/cuk.bsc")).unwrap();
    let spec = bs_verify::auto_spec(&c).unwrap();
    let r = bs_verify::verify_circuit(c, &spec, "cuk.bsc");
    assert!(r.pass, "cuk fails against ngspice:\n{}", bs_verify::text_table(&[r.clone()], true));
    assert!(t.elapsed().as_secs() < 120, "cuk took {:?}", t.elapsed());
}

/// The op-amp, reference and PWM generator of analog-pwm-loop and the dead-time block of deadtime-half-bridge are
/// exported to ngspice (they were comments: "approximate-class model, not exported"), and ngspice accepts the deck
/// (its title "op-amp error amp" was once taken for an error message).
#[test]
fn behavioural_blocks_run_in_ngspice() {
    if bs_ngspice::find_library().is_none() {
        return;
    }
    let series = |w: &bs_ngspice::NgWaves, n: &str| w.series.iter().find(|s| s.name.eq_ignore_ascii_case(n)).map(|s| s.values.clone()).unwrap_or_else(|| panic!("no {n} in {:?}", w.series.iter().map(|s| s.name.clone()).collect::<Vec<_>>()));
    // pwm loop: the error amp integrates up from 0 V towards the 1.25 V reference, the PWM output switches at 100 kHz
    // (100 periods in the 1 ms run, two edges each)
    let c = bs_engine::load_path(&example("digital-control/analog-pwm-loop.bsc")).unwrap();
    let deck = bs_engine::export::to_spice_deck(&c, &[".tran 5e-8 1m 0 5e-8"]);
    assert!(!deck.contains("not exported"), "{deck}");
    let w = bs_ngspice::run_ngspice(&deck, None).unwrap();
    let (vctrl, pwm) = (series(&w, "v(vctrl)"), series(&w, "v(pwm)"));
    assert!(vctrl.last().copied().unwrap() > 0.02 && vctrl.last().copied().unwrap() < 2.5, "vctrl {:?}", vctrl.last());
    let edges = (1..pwm.len()).filter(|&i| (pwm[i - 1] < 1.65) != (pwm[i] < 1.65)).count();
    assert!((196..=202).contains(&edges), "{edges} PWM edges in 1 ms at 100 kHz");
    // dead time: HIN falls at 5 us, LIN rises 200 ns later; HIN rises 200 ns after LIN falls at 10 us
    let c = bs_engine::load_path(&example("mixed-signal/deadtime-half-bridge.bsc")).unwrap();
    let deck = bs_engine::export::to_spice_deck(&c, &[".tran 2e-8 12u 0 2e-8"]);
    assert!(!deck.contains("not exported"), "{deck}");
    let w = bs_ngspice::run_ngspice(&deck, None).unwrap();
    let (hin, lin) = (series(&w, "v(hin)"), series(&w, "v(lin)"));
    let hin_dn = crossing(&w.x, &hin, 2.5, false, 1e-6).unwrap();
    let lin_up = crossing(&w.x, &lin, 2.5, true, 1e-6).unwrap();
    assert!((lin_up - hin_dn - 200e-9).abs() < 30e-9, "HIN falls {hin_dn:e}, LIN rises {lin_up:e}");
    let lin_dn = crossing(&w.x, &lin, 2.5, false, 6e-6).unwrap();
    let hin_up = crossing(&w.x, &hin, 2.5, true, 6e-6).unwrap();
    assert!((hin_up - lin_dn - 200e-9).abs() < 30e-9, "LIN falls {lin_dn:e}, HIN rises {hin_up:e}");
}

/// The twelve examples that failed `verify --all` after the cuk fix, and why each passes now.
#[test]
fn free_running_oscillators_agree_in_steady_state() {
    if bs_ngspice::find_library().is_none() {
        return;
    }
    // the start-up is set by round-off: pointwise they differ by a whole swing, periodic steady state agrees
    for rel in ["oscillators/bjt-astable-multivibrator.bsc", "oscillators/joule-thief.bsc"] {
        let r = bs_verify::verify_file(&example(rel));
        assert!(r.pass, "{rel}:\n{}", bs_verify::text_table(&[r.clone()], false));
        let tran = r.analyses.iter().find(|a| a.kind == "tran").unwrap();
        assert!(tran.signals.iter().any(|s| s.reference == "periodic"), "{rel} should pass through the periodic check");
    }
}

#[test]
fn sampling_error_of_a_coarse_max_step_passes_against_the_fine_reference() {
    if bs_ngspice::find_library().is_none() {
        return;
    }
    // bias-tee: 10 points per 10 MHz period; both simulators are 9.5 mV from the converged answer, ours is 14 fV off it at
    // the fine settings
    let r = bs_verify::verify_file(&example("rf/bias-tee.bsc"));
    assert!(r.pass, "{}", bs_verify::text_table(&[r.clone()], false));
    let tran = r.analyses.iter().find(|a| a.kind == "tran").unwrap();
    assert!(tran.signals.iter().any(|s| s.reference == "fine"));
}

#[test]
fn ngspice_that_stops_at_the_suite_reltol_is_compared_at_a_looser_one() {
    if bs_ngspice::find_library().is_none() {
        return;
    }
    let r = bs_verify::verify_file(&example("power-and-drives/h-bridge-motor.bsc"));
    assert!(r.pass, "{}", bs_verify::text_table(&[r.clone()], false));
    let tran = r.analyses.iter().find(|a| a.kind == "tran").unwrap();
    assert!(tran.note.contains("Timestep too small") && tran.note.contains("reltol"), "{:?}", tran.note);
}

/// Three LC sections whose inductors carry a parallel Rp (L40), Cp (L41) or both (L42): verify compares I(L40..42)
/// against ngspice again, through a 0 V sense source that only verify's own deck has.
#[test]
fn inductor_with_rp_or_cp_verifies_its_current() {
    if bs_ngspice::find_library().is_none() {
        return;
    }
    let text = r#"{"bsc":1,"labels":[{"at":[88,0],"name":"LCOUT"}],"name":"lc rp cp","parts":[
{"id":"VS4","p":{"fall":2e-09,"period":1e-06,"rise":2e-09,"v1":0,"v2":1,"width":5e-07},"pins":[[60,0],[60,4]],"type":"vpulse"},
{"id":"G1","p":{},"pins":[[60,4]],"type":"gnd"},
{"id":"R4","p":{"r":301.0},"pins":[[60,0],[64,0]],"type":"res"},
{"id":"C40","p":{"c":9.1e-11},"pins":[[64,0],[64,4]],"type":"cap"},
{"id":"G2","p":{},"pins":[[64,4]],"type":"gnd"},
{"id":"L40","p":{"l":8.2e-06,"rp":4544.3},"pins":[[66,0],[70,0]],"type":"ind"},
{"id":"C41","p":{"c":9.1e-11},"pins":[[72,0],[72,4]],"type":"cap"},
{"id":"G3","p":{},"pins":[[72,4]],"type":"gnd"},
{"id":"L41","p":{"l":8.2e-06,"cp":3.767e-12},"pins":[[74,0],[78,0]],"type":"ind"},
{"id":"C42","p":{"c":9.1e-11},"pins":[[80,0],[80,4]],"type":"cap"},
{"id":"G4","p":{},"pins":[[80,4]],"type":"gnd"},
{"id":"L42","p":{"l":8.2e-06,"rp":4544.3,"cp":3.767e-12,"dcr":0.1},"pins":[[82,0],[86,0]],"type":"ind"},
{"id":"R5","p":{"r":301.0},"pins":[[88,0],[88,4]],"type":"res"},
{"id":"G5","p":{},"pins":[[88,4]],"type":"gnd"}],
"probes":[],"wires":[[64,0,66,0],[70,0,72,0],[72,0,74,0],[78,0,80,0],[80,0,82,0],[86,0,88,0]],"power":[],"graphics":[],
"sim":{"simulate":{"stop":4e-06,"maxStep":2e-09}}}"#;
    let c = bs_engine::load(text).unwrap();
    // the normal export has no sense source: only verify's deck does
    let export = bs_engine::export::to_spice_ac(&c, None);
    assert!(!export.contains("_SNS") && export.contains("RL40_RP") && export.contains("CL41_CP"), "{export}");
    for id in ["L40", "L41", "L42"] {
        assert!(bs_verify::ng_name(&c, &format!("I({id})")).is_some(), "I({id}) is not mapped to an ngspice vector");
    }
    let spec = bs_verify::auto_spec(&c).unwrap();
    let r = bs_verify::verify_circuit(c, &spec, "lc_rp_cp.bsc");
    assert!(r.error.is_none() && r.pass, "{}", bs_verify::text_table(&[r.clone()], false));
    for id in ["I(L40)", "I(L41)", "I(L42)"] {
        let hit = r.analyses.iter().any(|a| a.signals.iter().any(|s| s.name == id && s.max_abs.is_finite()));
        assert!(hit, "{id} was not compared:\n{}", bs_verify::text_table(&[r.clone()], false));
    }
}

/// HO2: a vendor-model circuit verified by its op only. The op signals make the APPROX figure (a vendor divider whose
/// equivalent is 50 % off read APPROX 0.00 %), and a vendor circuit with nothing compared is a SKIP with the reason,
/// never a perfect APPROX 0.00 %.
#[test]
fn a_vendor_circuit_with_only_an_op_or_nothing_compared_is_not_approx_zero() {
    if bs_ngspice::find_library().is_none() {
        eprintln!("skipping: ngspice DLL not found (run scripts/fetch-ngspice.ps1)");
        return;
    }
    let d = std::env::temp_dir().join(format!("bs-verify-ho2-{}", std::process::id()));
    std::fs::create_dir_all(&d).unwrap();
    std::fs::write(d.join("mydiv.lib"), ".subckt MYDIV in out gnd\nR1 in out 1k\nR2 out gnd 1k\n.ends MYDIV\n").unwrap();
    // the equivalent is the upper resistor alone: 5 V at OUT against the vendor model's 3.333 V
    let bsc = r#"{"bsc": 1, "name": "vendor divider", "parts": [
 {"id": "G1", "type": "gnd", "pins": [[0, 4]]},
 {"id": "V1", "type": "vdc", "pins": [[0, 0], [0, 4]], "p": {"v": 10}},
 {"id": "U1", "type": "subckt", "pins": [[4, 0], [8, 0], [6, 4]], "p": {"model": "MYDIV", "lib": "mydiv.lib", "pinout": "IN:l OUT:r GND:b", "pinmap": [0, 1, 2], "equiv": {"type": "res", "p": {"r": 1000}, "pins": [0, 1]}}},
 {"id": "G2", "type": "gnd", "pins": [[6, 4]]},
 {"id": "RL", "type": "res", "pins": [[8, 0], [8, 4]], "p": {"r": 1000}},
 {"id": "G3", "type": "gnd", "pins": [[8, 4]]}
], "wires": [[0, 0, 4, 0]], "labels": [{"name": "OUT", "at": [8, 0]}, {"name": "IN", "at": [4, 0]}]}"#;
    let op = d.join("div_op.bsc");
    std::fs::write(&op, bsc).unwrap();
    let r = bs_verify::verify_file(&op);
    let a = r.approximate.unwrap_or_else(|| panic!("an APPROX figure: {r:?}"));
    assert!((a - 50.0).abs() < 0.1, "APPROX {a} %, the equivalent's V(OUT) is 50 % off: {}", bs_verify::text_table(&[r.clone()], false));
    assert!(bs_verify::text_table(&[r.clone()], false).contains("op node voltages"));
    // a sidecar with no analysis: nothing is compared
    let none = d.join("div_none.bsc");
    std::fs::write(&none, bsc).unwrap();
    std::fs::write(d.join("div_none.verify.json"), r#"{"analyses": []}"#).unwrap();
    let r = bs_verify::verify_file(&none);
    assert!(r.approximate.is_none(), "nothing compared must not be APPROX {:?}", r.approximate);
    assert!(r.skipped.as_deref().is_some_and(|s| s.contains("nothing was compared")), "{:?}", r.skipped);
    let _ = std::fs::remove_dir_all(&d);
}
