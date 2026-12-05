//! F21: vendor libraries in one deck, and operating points from ngspice's transient-op fallback.
//!
//! 1. Two libraries that define the same helper names differently (TI's OPA2990 and TLV9061 macromodels both define
//!    VNSE_0, VOS_SRC_0, VCCS_LIM_ZO_0 ... with other pins and parameters) run side by side in one deck, and each part gives
//!    the result it gives alone. Before, ngspice kept the first definition ("redefinition of .subckt ... ignored") and
//!    stopped on the second part ("Mismatch: 5 formal but 0 actual params", "Undefined parameter").
//! 2. An operating point that ngspice only finds through its transient-op fallback is the settled state, not the state
//!    10 us after power-up (an OPA2990 on a supply through 100 ohm onto 1 uF read 0.63 V on its supply pin).

use std::path::{Path, PathBuf};

/// A folder of our own two "vendor" libraries: each an amplifier subcircuit that calls a helper of the same name
/// (HELP_0) and a switch model of the same name (SWX), defined differently. B's helper sits in an included file.
fn libs() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("bs_f21_libs_{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    // A: out = in (a follower through a gain-1 helper with two pins)
    std::fs::write(
        dir.join("amp_a.lib"),
        "* library A\n.subckt AMPA inp inn out vcc vee\nX1 inp n1 HELP_0\nE1 out 0 n1 inn 1e6\nS1 vcc n2 vcc vee SWX\nR2 n2 vee 100k\n.ends AMPA\n\
         .subckt HELP_0 a b\n.param G=1\nE1 b 0 a 0 {G}\n.ends\n.model SWX VSWITCH(RON=1k ROFF=1meg VON=1 VOFF=0.5)\n",
    )
    .unwrap();
    // B: out = 2 * in + 0.1 (a helper with three pins and parameters, the shape that made ngspice fail on A's version)
    std::fs::write(
        dir.join("helpers_b.inc"),
        "* helpers of library B\n.subckt HELP_0 a b c PARAMS: G=1 OFS=0\nE1 b c a 0 {G}\nV1 c 0 {OFS}\n.ends\n.model SWX VSWITCH(RON=10 ROFF=1g VON=2 VOFF=1)\n",
    )
    .unwrap();
    std::fs::write(
        dir.join("amp_b.lib"),
        "* library B\n.include helpers_b.inc\n.subckt AMPB inp inn out vcc vee\nX1 inp n1 n3 HELP_0 PARAMS: G=2 OFS=0.1\nE1 out 0 n1 inn 1e6\nS1 vcc n2 vcc vee SWX\nR2 n2 vee 10k\n.ends AMPB\n",
    )
    .unwrap();
    dir
}

/// A circuit of independent stages on one ideal 5 V supply: stage A (AMPA, a DC input of 1 V), stage B (AMPB, a pulse
/// from 0.5 V to 1.5 V). Connectivity by labels.
fn circuit(dir: &Path, a: bool, b: bool) -> String {
    let mut parts = vec![];
    let mut labels = vec![];
    let mut x = 0;
    let mut part = |typ: &str, id: &str, nets: &[&str], p: serde_json::Value, parts: &mut Vec<serde_json::Value>, labels: &mut Vec<serde_json::Value>| {
        let mut pins = vec![];
        for n in nets {
            x += 4;
            pins.push(serde_json::json!([x, 0]));
            if *n == "0" {
                parts.push(serde_json::json!({"type": "gnd", "id": format!("G{x}"), "pins": [[x, 0]]}));
            } else {
                labels.push(serde_json::json!({"at": [x, 0], "name": n}));
            }
        }
        let mut d = serde_json::json!({"type": typ, "id": id, "pins": pins, "p": p});
        if typ == "opamp" {
            d["variant"] = "5pin".into();
        }
        parts.push(d);
    };
    part("vdc", "VS", &["VCC", "0"], serde_json::json!({"v": 5}), &mut parts, &mut labels);
    let lib = |f: &str| dir.join(f).to_string_lossy().replace('\\', "/");
    if a {
        part("vdc", "VA", &["INA", "0"], serde_json::json!({"v": 1.0}), &mut parts, &mut labels);
        part("res", "RLA", &["OUTA", "0"], serde_json::json!({"r": 2000}), &mut parts, &mut labels);
        part("opamp", "UA", &["INA", "OUTA", "OUTA", "VCC", "0"], serde_json::json!({"model": "AMPA", "lib": lib("amp_a.lib"), "pinmap": [0, 1, 2, 3, 4]}), &mut parts, &mut labels);
    }
    if b {
        part("vpulse", "VB", &["INB", "0"], serde_json::json!({"v1": 0.5, "v2": 1.5, "delay": 1e-6, "rise": 1e-7, "fall": 1e-7, "width": 2e-5, "period": 4e-5}), &mut parts, &mut labels);
        part("res", "RLB", &["OUTB", "0"], serde_json::json!({"r": 2000}), &mut parts, &mut labels);
        part("opamp", "UB", &["INB", "OUTB", "OUTB", "VCC", "0"], serde_json::json!({"model": "AMPB", "lib": lib("amp_b.lib"), "pinmap": [0, 1, 2, 3, 4]}), &mut parts, &mut labels);
    }
    serde_json::json!({"bsc": 1, "name": "f21-two-libraries", "parts": parts, "wires": [], "labels": labels, "probes": []}).to_string()
}

fn run(json: &str, analysis: &str, params: serde_json::Value, dir: &Path) -> (serde_json::Value, bs_ngspice::NgWaves) {
    let r = bs_models::accurate::simulate_accurate(json, analysis, &params, dir).unwrap_or_else(|e| panic!("{analysis}: {e:?}"));
    let w: bs_ngspice::NgWaves = serde_json::from_value(r["waves"].clone()).unwrap();
    (r, w)
}

fn val(w: &bs_ngspice::NgWaves, name: &str, k: usize) -> f64 {
    w.get(name).unwrap_or_else(|| panic!("no {name}")).values[k]
}

#[test]
fn two_libraries_with_the_same_helper_names_run_side_by_side() {
    bs_ngspice::require_ngspice!();
    let dir = libs();
    let both = circuit(&dir, true, true);
    let (deck, _) = bs_models::accurate::prepare_accurate(&bs_engine::load(&both).unwrap(), &dir).unwrap_or_else(|e| panic!("{e:?}"));
    // every top-level subcircuit and model once: B's helper and switch model under names of their own
    let mut names: Vec<String> = vec![];
    let mut depth = 0;
    for l in deck.lines() {
        let low = l.trim().to_ascii_lowercase();
        let w = low.split_whitespace().next().unwrap_or("");
        if (w == ".subckt" || w == ".model") && depth == 0 {
            names.push(low.split_whitespace().nth(1).unwrap().split('(').next().unwrap().to_string());
        }
        if w == ".subckt" {
            depth += 1;
        } else if w == ".ends" {
            depth -= 1;
        }
    }
    let mut sorted = names.clone();
    sorted.sort();
    sorted.dedup();
    assert_eq!(sorted.len(), names.len(), "a name defined twice: {names:?}\n{deck}");
    for n in ["help_0", "help_0__ampb", "swx", "swx__ampb", "ampa", "ampb"] {
        assert!(names.iter().any(|x| x == n), "{n} missing: {names:?}\n{deck}");
    }
    let low = deck.to_ascii_lowercase();
    assert!(low.contains("x1 inp n1 n3 help_0__ampb params: g=2 ofs=0.1") && low.contains("s1 vcc n2 vcc vee swx__ampb"), "{deck}");
    assert!(low.contains("x1 inp n1 help_0\n") && low.contains("s1 vcc n2 vcc vee swx\n"), "library A keeps its names: {deck}");

    // DC: against the hand calculation and against each stage alone
    let (r, w) = run(&both, "op", serde_json::json!({}), &dir);
    assert!(!r["diags"].to_string().to_ascii_lowercase().contains("redefinition"), "{}", r["diags"]);
    let (_, wa) = run(&circuit(&dir, true, false), "op", serde_json::json!({}), &dir);
    let (_, wb) = run(&circuit(&dir, false, true), "op", serde_json::json!({}), &dir);
    let (a, b) = (val(&w, "V(OUTA)", 0), val(&w, "V(OUTB)", 0));
    assert!((a - 1.0).abs() < 1e-5 && (b - (2.0 * 0.5 + 0.1)).abs() < 1e-5, "OUTA {a} (1 V), OUTB {b} (1.1 V)");
    assert!((a - val(&wa, "V(OUTA)", 0)).abs() <= 1e-12 && (b - val(&wb, "V(OUTB)", 0)).abs() <= 1e-12, "the stages alone: {} {}", val(&wa, "V(OUTA)", 0), val(&wb, "V(OUTB)", 0));

    // transient: OUTB follows 2 * VB + 0.1 through the pulse in both decks
    let p = serde_json::json!({"stop": 6e-5, "maxStep": 1e-7});
    let (_, t) = run(&both, "tran", p.clone(), &dir);
    let (_, tb) = run(&circuit(&dir, false, true), "tran", p, &dir);
    let at = |w: &bs_ngspice::NgWaves, s: &str, time: f64| {
        let k = w.x.iter().position(|&x| x >= time).unwrap();
        w.get(s).unwrap().values[k]
    };
    for time in [0.5e-6, 10e-6, 25e-6, 50e-6] {
        let (x, y) = (at(&t, "V(OUTB)", time), at(&tb, "V(OUTB)", time));
        let want = 2.0 * at(&t, "V(INB)", time) + 0.1;
        assert!((x - want).abs() < 1e-4 && (x - y).abs() < 1e-4, "t {time}: OUTB {x} alone {y} hand {want}");
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// The model library's catalog, when a Model library is installed (BSPICE_MODELS or the standard folders); the source
/// tree's own catalog lists models whose files a checkout does not carry.
fn model_library() -> Option<PathBuf> {
    let d = PathBuf::from(std::env::var_os("BSPICE_MODELS")?);
    let cat = d.join("catalog");
    (cat.join("categories.json").is_file() && d.join("library/raw/ti-pspice/SBOMAN7/opa2990.lib").is_file() && d.join("library/raw-fix/audit/opamp/TLV9061.lib").is_file()).then_some(cat)
}

/// Two followers on a supply that comes from 21 V through 100 ohm onto 1 uF, the shape of a user circuit: the input of
/// the first is `vin`, of the second 1.94 V.
fn followers(vin: f64, second: &str) -> String {
    let opa = serde_json::json!({"model": "OPA2990", "modelId": "0a1e69b3d0c5a426", "pinmap": [0, 1, 4, 2, 3]});
    let tlv = serde_json::json!({"model": "TLV9061", "modelId": "d65025afa3dd6fa9", "pinmap": [0, 1, 4, 2, 3]});
    let mut parts = vec![];
    let mut labels = vec![];
    let mut x = 0;
    let mut add = |typ: &str, id: &str, nets: &[&str], p: serde_json::Value| {
        let mut pins = vec![];
        for n in nets {
            x += 4;
            pins.push(serde_json::json!([x, 0]));
            if *n == "0" {
                parts.push(serde_json::json!({"type": "gnd", "id": format!("G{x}"), "pins": [[x, 0]]}));
            } else {
                labels.push(serde_json::json!({"at": [x, 0], "name": n}));
            }
        }
        let mut d = serde_json::json!({"type": typ, "id": id, "pins": pins, "p": p});
        if typ == "opamp" {
            d["variant"] = "5pin".into();
        }
        parts.push(d);
    };
    add("vdc", "VIN", &["SRC", "0"], serde_json::json!({"v": vin}));
    add("vdc", "VREF", &["SRC2", "0"], serde_json::json!({"v": 1.94}));
    add("vdc", "VBAT", &["BAT", "0"], serde_json::json!({"v": 21.0}));
    add("res", "RF", &["BAT", "RAIL"], serde_json::json!({"r": 100}));
    add("cap", "CR", &["RAIL", "0"], serde_json::json!({"c": 1e-6}));
    add("res", "RI1", &["SRC", "P1"], serde_json::json!({"r": 10000}));
    add("res", "RI2", &["SRC2", "P2"], serde_json::json!({"r": 10000}));
    add("opamp", "U1", &["P1", "OUT1", "OUT1", "RAIL", "0"], opa.clone());
    add("opamp", "U2", &["P2", "OUT2", "OUT2", "RAIL", "0"], if second == "tlv" { tlv } else { opa });
    add("res", "RL1", &["OUT1", "0"], serde_json::json!({"r": 376000}));
    add("res", "RL2", &["OUT2", "0"], serde_json::json!({"r": 376000}));
    serde_json::json!({"bsc": 1, "name": "f21-followers", "parts": parts, "wires": [], "labels": labels, "probes": []}).to_string()
}

/// With the Model library installed: TI OPA2990 and TLV9061 (helpers VNSE_0, VOS_SRC_0, ... defined differently) in
/// one circuit, and the operating point of OPA2990 followers whose supply comes through 100 ohm, over the input range.
/// The hand calculation: the rail sits at 21 V - 100 ohm x (2 x 120 uA quiescent current + the output loads), and
/// each follower's output at its input (within the 0.3 mV offset).
#[test]
fn ti_models_side_by_side_and_settled_operating_points() {
    bs_ngspice::require_ngspice!();
    let Some(cat) = model_library() else {
        eprintln!("Model library (BSPICE_MODELS with the TI files) not here; skipped");
        return;
    };
    std::env::set_var("BETTERSPICE_CATALOG", &cat);
    let base = std::env::temp_dir();
    // two TI libraries in one deck run: before, "Mismatch: 5 formal but 0 actual params"
    let (r, w) = run(&followers(4.0, "tlv"), "op", serde_json::json!({}), &base);
    let deck = r["netlist"].as_str().unwrap_or("").to_ascii_lowercase();
    assert!(deck.contains(".subckt vnse_0 ") && deck.contains(".subckt vnse_0__tlv9061 "), "{deck}");
    let (o1, o2) = (val(&w, "V(OUT1)", 0), val(&w, "V(OUT2)", 0));
    assert!((o1 - 4.0).abs() < 2e-3 && (o2 - 1.94).abs() < 2e-3, "OUT1 {o1} OUT2 {o2}");
    // the operating point over the input range (2.0, 15.56 and 16.5 V gave 0.63 V on the rail before)
    for vin in [0.5, 2.0, 6.0, 12.0, 15.56, 16.5] {
        let (r, w) = run(&followers(vin, "opa"), "op", serde_json::json!({}), &base);
        let rail = val(&w, "V(RAIL)", 0);
        let out = val(&w, "V(OUT1)", 0);
        let load = (out + val(&w, "V(OUT2)", 0)) / 376e3;
        let hand = 21.0 - 100.0 * (2.0 * 120e-6 + load);
        assert!((rail - hand).abs() < 1e-3, "vin {vin}: rail {rail} V, hand {hand} V, {}", r["diags"]);
        assert!((out - vin).abs() < 2e-3, "vin {vin}: OUT1 {out}");
        // a DC state: no current in the rail capacitor
        let ic = w.series.iter().find(|s| s.raw.eq_ignore_ascii_case("@cr[i]")).map(|s| s.values[0].abs()).unwrap_or(0.0);
        assert!(ic < 1e-9, "vin {vin}: {ic} A in CR");
    }
}

/// The settle run of an operating point holds the circuit's own sources at their DC value, not their waveforms.
#[test]
fn settle_run_holds_sources_at_dc() {
    let deck = "* c\nVB INB 0 DC 5e-1 PULSE(5e-1 1.5e0 0 1e-9 1e-9 5e-6 1e-5)\nVI IN 0 DC 1 SIN (1 1 1e3)\nV2 a 0 DC 3\nR1 a 0 1k\n.subckt S a b\nV1 a b DC 0 PULSE(0 1 0 1n 1n 1u 2u)\n.ends\n";
    let got = bs_models::accurate::dc_sources(deck);
    assert_eq!(got, "* c\nVB INB 0 DC 5e-1\nVI IN 0 DC 1\nV2 a 0 DC 3\nR1 a 0 1k\n.subckt S a b\nV1 a b DC 0 PULSE(0 1 0 1n 1n 1u 2u)\n.ends\n");
}
