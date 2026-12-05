//! FX4: two vendor models crashed bspice (the 0.8.0 suite's edge check M01, `bspice models smoke`: "2 crashed").
//!
//! 1. KiCad 74LS393 / 74HC393: the deck points the d_state counter at BetterSPICE's own state table in the temp folder.
//!    ngspice 47 in its PSpice / LTspice compatibility modes rewrites `temp` and `vt` in model cards, quoted strings
//!    included, and crashed while loading a card whose state_file path holds one of them as a whole lower-case word: the
//!    suite's temp folder `D:/BetterSPICE-temp/...` made every run of the part crash (0xC0000005). Now the path is
//!    given in a form ngspice can load.
//! 2. KiCad LM2596_03: its raw text stops with "Undefined parameter [ic]" and makes ngspice call its exit handler; the
//!    converted retry, loaded into the same ngspice, crashed the process while ngspice read it. Now every run after such
//!    a load goes to a worker process (a clean ngspice). This one needs the Model library (BSPICE_MODELS).

use bs_models::deck::closure_full;
use bs_models::parse::{DefRef, Library};
use std::path::PathBuf;

#[test]
#[ignore = "the ngspice worker process of the tests below"]
fn worker_entry() {
    std::process::exit(bs_ngspice::worker_main());
}

fn use_own_workers() {
    bs_ngspice::set_worker_command(std::env::current_exe().unwrap(), vec!["--ignored".into(), "--exact".into(), "worker_entry".into(), "--nocapture".into()]);
}

/// A divide-by-4 counter as the KiCad Digital Logic libraries write one: a d_state model whose state_file is a bare name.
const LIB: &str = "* counter\n.subckt CNT4 clk qa qb\nacount [low] clk low [iqa iqb] cnt4\nalow low low\nabuf1 iqa qa buf\nabuf2 iqb qb buf\n\
.model low d_pulldown\n.model cnt4 d_state(state_file=count4.txt reset_delay=26n)\n.model buf d_buffer(rise_delay=10n fall_delay=10n)\n.ends\n";

/// The count sequence in the ngspice d_state format (state, outputs, input -> next state).
const TABLE: &str = "0 0s 0s 0 -> 1\n0 0s 0s 1 -> 1\n1 1s 0s 0 -> 2\n1 1s 0s 1 -> 2\n2 0s 1s 0 -> 3\n2 0s 1s 1 -> 3\n3 1s 1s 0 -> 0\n3 1s 1s 1 -> 0\n";

#[test]
fn a_d_state_table_in_a_temp_named_folder_loads_in_ngspice() {
    bs_ngspice::require_ngspice!();
    let dir = std::env::temp_dir().join(format!("bs-fx4-{}", std::process::id())).join("Suite-temp").join("dig");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("cnt.lib"), LIB).unwrap();
    std::fs::write(dir.join("count4.txt"), TABLE).unwrap();
    let mut lib = Library::new();
    let f = lib.load_file(&dir.join("cnt.lib")).unwrap();
    let def = lib.find_subckt("CNT4", Some(f)).map(DefRef::Subckt).unwrap();
    let d = closure_full(&mut lib, def);
    let body = d.text();
    let card = body.lines().find(|l| l.contains("d_state")).unwrap();
    let path = card.split('"').nth(1).unwrap_or_else(|| panic!("an absolute path: {card}"));
    assert!(bs_models::deck::ngspice_safe_path(path), "{card}");
    // the same deck shape Simulate runs (ngbehavior=ltpsa, where the rewrite happens), in this process: the load used to
    // crash it. A 1 kHz clock: after 2.6 ms (three rising edges) the count is 3, qa and qb high
    let deck = format!(
        "* fx4 d_state\n.options ngbehavior=ltpsa\nV1 clk 0 PULSE(0 5 0.5m 1u 1u 0.5m 1m)\nXU clk qa qb CNT4\nRA qa 0 1meg\nRB qb 0 1meg\n{body}\n.tran 10u 2.6m\n.end\n"
    );
    let w = bs_ngspice::run_ngspice(&deck, None).unwrap_or_else(|e| panic!("{e}\n{deck}"));
    let last = |n: &str| w.get(n).or_else(|| w.get(&format!("v({n})"))).unwrap_or_else(|| panic!("no {n}")).values.last().copied().unwrap();
    assert!(last("qa") > 2.0 && last("qb") > 2.0, "count 3 after three edges: qa {} V, qb {} V", last("qa"), last("qb"));
    let _ = std::fs::remove_dir_all(dir.parent().unwrap().parent().unwrap());
}

/// The vendor file of the KiCad LM2596_03 under the Model library, when it is installed.
fn lm2596() -> Option<PathBuf> {
    let base = PathBuf::from(std::env::var_os("BSPICE_MODELS")?);
    let p = base.join("sources/models/KiCad-Spice-Library/Models/uncategorized/Bordodynovs Electronics Lib/sub/LM2596xx.txt");
    p.is_file().then_some(p)
}

#[test]
fn a_model_whose_raw_text_stops_ngspice_does_not_take_its_converted_retry_down() {
    let Some(file) = lm2596() else { bs_ngspice::skip_test!("the Model library is not installed (BSPICE_MODELS)") };
    bs_ngspice::require_ngspice!();
    use_own_workers();
    // the bench of `bspice models smoke` for an IC box: every pin to ground through 1 Mohm, the first fed from 5 V
    let lib = file.to_string_lossy().replace('\\', "/");
    let pins = 5;
    let mut parts = vec![serde_json::json!({"id": "V1", "type": "vdc", "pins": [[4, 0], [0, 0]], "p": {"v": 5.0}})];
    let mut labels = vec![serde_json::json!({"name": "VS", "at": [4, 0]})];
    let mut dut = vec![];
    for k in 0..pins {
        let x = 8 + 4 * k as i32;
        parts.push(serde_json::json!({"id": format!("RP{k}"), "type": "res", "pins": [[x, 0], [0, 0]], "p": {"r": 1e6}}));
        if k == 0 {
            parts.push(serde_json::json!({"id": "RS", "type": "res", "pins": [[4, 0], [x, 0]], "p": {"r": 1e4}}));
        }
        labels.push(serde_json::json!({"name": format!("P{k}"), "at": [x, 0]}));
        dut.push(serde_json::json!([x, 0]));
    }
    let pinout: Vec<String> = (0..pins).map(|k| format!("p{k}:{}", if k % 2 == 0 { "l" } else { "r" })).collect();
    parts.push(serde_json::json!({"id": "DUT", "type": "subckt", "pins": dut, "p": {"model": "LM2596_03", "lib": lib, "pinout": pinout.join(" ")}}));
    parts.push(serde_json::json!({"id": "GND", "type": "gnd", "pins": [[0, 0]]}));
    let doc = serde_json::json!({"bsc": 1, "name": "fx4 LM2596_03", "parts": parts, "wires": [], "labels": labels}).to_string();
    // it used to end the process here (0xC0000005)
    let r = bs_models::accurate::simulate_accurate(&doc, "op", &serde_json::json!({}), std::path::Path::new("."));
    match r {
        Ok(v) => {
            let waves: bs_ngspice::NgWaves = serde_json::from_value(v["waves"].clone()).unwrap();
            let p0 = waves.get("V(P0)").map(|s| s.values[0]).expect("V(P0)");
            assert!(p0.is_finite() && p0 > 0.0 && p0 < 5.0, "V(P0) = {p0}");
        }
        // a model that cannot run says so, naming the part
        Err(d) => assert!(d.iter().any(|x| x.message.contains("DUT") || x.parts.iter().any(|p| p == "DUT")), "{d:?}"),
    }
}
