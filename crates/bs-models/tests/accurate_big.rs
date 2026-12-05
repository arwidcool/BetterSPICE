// Accurate-mode Simulate on a big vendor-model circuit (15 TI INA240A1 + 5 TLV9062; a file on this PC only, the
// `vendor_circuit` line of the git-ignored local-tests.txt): the deck saves only the circuit's own nets and branch currents, never the
// thousands of subcircuit-internal vectors, and the probes' nets are all there. Ignored by default (about 30 s in
// ngspice); run with `cargo test -p bs-models --release --test accurate_big -- --ignored --nocapture`.
// BS_DUMP=<file.json> also writes the result (the UI's large-result test, tools/qa/analysis.mjs, reads it).
use std::path::PathBuf;
use std::time::Instant;

fn repo() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

#[test]
#[ignore]
fn ref_buffer_demo_saves_only_circuit_nets() {
    bs_ngspice::require_ngspice!();
    let text = std::fs::read_to_string(repo().join("local-tests.txt")).unwrap_or_default();
    let file = PathBuf::from(text.lines().filter_map(|l| l.split_once('=')).find(|(k, _)| k.trim() == "vendor_circuit").map(|(_, v)| v.trim()).unwrap_or(""));
    let dir = file.parent().map(PathBuf::from).unwrap_or_default();
    let Ok(json) = std::fs::read_to_string(&file) else { bs_ngspice::skip_test!("{} not found", file.display()) };
    let t0 = Instant::now();
    let r = bs_models::accurate::simulate_accurate(&json, "tran", &serde_json::json!({}), &dir).unwrap_or_else(|e| panic!("{e:?}"));
    let ms = t0.elapsed().as_millis();
    let w = &r["waves"];
    let series = w["series"].as_array().unwrap();
    let points = w["x"].as_array().unwrap().len();
    let names: Vec<&str> = series.iter().map(|s| s["name"].as_str().unwrap()).collect();
    let internal = names.iter().filter(|n| n.contains('.')).count();
    let text = serde_json::to_string(&r).unwrap();
    eprintln!("ref-buffer-demo tran: {ms} ms, {} vectors ({internal} subcircuit-internal), {points} points, {:.1} MB JSON", names.len(), text.len() as f64 / 1e6);
    if let Ok(out) = std::env::var("BS_DUMP") {
        std::fs::write(&out, &text).unwrap();
    }
    assert_eq!(internal, 0, "subcircuit internals saved: {:?}", names.iter().filter(|n| n.contains('.')).take(10).collect::<Vec<_>>());
    for net in ["INA_REF_A", "INA_REF_B", "INA_REF_47R", "INA_REF_1K", "INA_REF_C", "STEP", "VCM"] {
        assert!(names.iter().any(|n| n.eq_ignore_ascii_case(&format!("V({net})"))), "V({net}) missing from {names:?}");
    }
}
