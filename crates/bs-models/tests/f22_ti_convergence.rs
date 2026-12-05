//! F22: DC operating points of TI macromodels that ngspice does not find by Newton iteration from its usual start, the
//! start of transients, DC sweeps and AC analyses from that operating point, and the converter's switch law.
//!
//! 1. TI's OPA2990 macromodel (and others of the same architecture) defeats Newton iteration, gmin stepping and source
//!    stepping at some bias points, in PSpice 23.1 too ("Convergence problem in bias point calculation" on a follower
//!    at 2 V on 5 V with 10 kohm), and ngspice then returns its transient-op state. Newton iteration from a state near
//!    the answer (every node, the subcircuits' too) converges to the DC operating point PSpice gives where it converges
//!    (a gain-2 stage at 1 V: PSpice 2.00035259 V).
//! 2. The converter's VSWITCH law ran in ngspice's PSpice mode, where a B source's exp() is linear above 14: a 1 Tohm
//!    ROFF was 17.6 Mohm, and an OPA2990 stage's output clamp switches leaked 0.11 uA (its output 1.7 mV low).

use std::path::PathBuf;

fn model_library() -> Option<PathBuf> {
    let d = PathBuf::from(std::env::var_os("BSPICE_MODELS")?);
    let cat = d.join("catalog");
    (cat.join("categories.json").is_file() && d.join("library/raw/ti-pspice/SBOMAN7/opa2990.lib").is_file()).then_some(cat)
}

/// A circuit from (type, id, nets, params) rows; connectivity by labels.
fn circuit(rows: &[(&str, &str, &[&str], serde_json::Value)]) -> String {
    let mut parts = vec![];
    let mut labels = vec![];
    let mut x = 0;
    for (typ, id, nets, p) in rows {
        let mut pins = vec![];
        for n in *nets {
            x += 4;
            pins.push(serde_json::json!([x, 0]));
            if *n == "0" {
                parts.push(serde_json::json!({"type": "gnd", "id": format!("G{x}"), "pins": [[x, 0]]}));
            } else {
                labels.push(serde_json::json!({"at": [x, 0], "name": n}));
            }
        }
        let mut d = serde_json::json!({"type": typ, "id": id, "pins": pins, "p": p});
        if *typ == "opamp" {
            d["variant"] = "5pin".into();
        }
        parts.push(d);
    }
    serde_json::json!({"bsc": 1, "name": "f22", "parts": parts, "wires": [], "labels": labels, "probes": []}).to_string()
}

fn opa() -> serde_json::Value {
    serde_json::json!({"model": "OPA2990", "modelId": "0a1e69b3d0c5a426", "pinmap": [0, 1, 4, 2, 3]})
}

/// An OPA2990 follower at 2 V (10 kohm load) and a gain-2 stage at 1 V (10 k / 10 k, 2 kohm load) on 5 V.
fn stages() -> String {
    circuit(&[
        ("vdc", "VS", &["VCC", "0"], serde_json::json!({"v": 5})),
        ("vdc", "VA", &["INA", "0"], serde_json::json!({"v": 2.0})),
        ("res", "RLA", &["OUTA", "0"], serde_json::json!({"r": 10e3})),
        ("opamp", "UA", &["INA", "OUTA", "OUTA", "VCC", "0"], opa()),
        ("vdc", "VB", &["INB", "0"], serde_json::json!({"v": 1.0})),
        ("res", "RF", &["OUTB", "FB"], serde_json::json!({"r": 10e3})),
        ("res", "RG", &["FB", "0"], serde_json::json!({"r": 10e3})),
        ("res", "RLB", &["OUTB", "0"], serde_json::json!({"r": 2e3})),
        ("opamp", "UB", &["INB", "FB", "OUTB", "VCC", "0"], opa()),
    ])
}

fn run(json: &str, analysis: &str, params: serde_json::Value) -> (serde_json::Value, bs_ngspice::NgWaves) {
    let r = bs_models::accurate::simulate_accurate(json, analysis, &params, &std::env::temp_dir()).unwrap_or_else(|e| panic!("{analysis}: {e:?}"));
    let w: bs_ngspice::NgWaves = serde_json::from_value(r["waves"].clone()).unwrap();
    (r, w)
}

fn val(w: &bs_ngspice::NgWaves, name: &str, k: usize) -> f64 {
    w.get(name).unwrap_or_else(|| panic!("no {name}")).values[k]
}

/// The converter's VSWITCH law in ngspice (the mode Simulate runs it in): RON and ROFF beyond the thresholds, the
/// geometric mean at the middle. Before, ROFF = 1 Tohm read 17.6 Mohm.
#[test]
fn converted_switch_holds_roff_and_ron() {
    bs_ngspice::require_ngspice!();
    let dir = std::env::temp_dir().join(format!("bs_f22_sw_{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let f = dir.join("sw.lib");
    std::fs::write(&f, "* switch\n.subckt SWT a b c\nS1 a b c 0 SWM\n.ends\n.MODEL SWM VSWITCH (RON=10M ROFF=1T VON=10M VOFF=0)\n").unwrap();
    let mut lib = bs_models::Library::with_search(vec![]);
    let fid = lib.load_file(&f).unwrap();
    let def = bs_models::parse::DefRef::Subckt(lib.find_subckt("SWT", Some(fid)).unwrap());
    let deck = bs_models::deck::closure_full(&mut lib, def);
    let c = bs_models::convert::convert(&lib, &deck, "pspice");
    let text = c.deck.text();
    assert!(text.contains("*exp(-0.5*("), "{text}");
    for (vc, r) in [(-1.0, 1e12), (0.005, (0.01f64 * 1e12).sqrt()), (0.02, 0.01)] {
        let net = format!("* t\nVA a 0 DC 1\nVC c 0 DC {vc}\nX1 a 0 c SWT\n{text}\n.op\n.end\n");
        let w = bs_ngspice::run_ngspice(&net, None).unwrap_or_else(|e| panic!("{e}"));
        let i = -val(&w, "I(VA)", 0);
        assert!((1.0 / i / r - 1.0).abs() < 1e-6, "control {vc} V: R {} ohm, want {r}", 1.0 / i);
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// With the Model library installed: the follower and the gain-2 stage get the DC operating point PSpice 23.1 gives for
/// the same circuit (OUTA 2.00025716 V, OUTB 2.00035259 V, VS 1.540 mA), a true DC solution (OUTB = 2 x FB), and a DC
/// sweep starts there (ngspice's own first point was its transient-op state, 0.17 mV low).
#[test]
fn opa2990_stages_get_the_dc_operating_point() {
    bs_ngspice::require_ngspice!();
    let Some(cat) = model_library() else {
        eprintln!("Model library (BSPICE_MODELS with the TI files) not here; skipped");
        return;
    };
    std::env::set_var("BETTERSPICE_CATALOG", &cat);
    let (r, w) = run(&stages(), "op", serde_json::json!({}));
    let (a, b, fb) = (val(&w, "V(OUTA)", 0), val(&w, "V(OUTB)", 0), val(&w, "V(FB)", 0));
    assert!((a - 2.00025716).abs() < 2e-6 && (b - 2.00035259).abs() < 2e-6, "OUTA {a} OUTB {b} {}", r["diags"]);
    // 10 k / 10 k: FB is half of OUTB (the pin current is pA)
    assert!((b / 2.0 - fb).abs() < 1e-6, "OUTB {b} FB {fb}");
    let is = -val(&w, "I(VS)", 0);
    assert!((is - 1.540e-3).abs() < 2e-6, "I(VS) {is}");
    // the gain-2 stage alone, swept from 1 V: the first point is the operating point
    let gain = circuit(&[
        ("vdc", "VS", &["VCC", "0"], serde_json::json!({"v": 5})),
        ("vdc", "VIN", &["IN", "0"], serde_json::json!({"v": 1.0})),
        ("res", "RF", &["OUT", "FB"], serde_json::json!({"r": 10e3})),
        ("res", "RG", &["FB", "0"], serde_json::json!({"r": 10e3})),
        ("res", "RL", &["OUT", "0"], serde_json::json!({"r": 2e3})),
        ("opamp", "U1", &["IN", "FB", "OUT", "VCC", "0"], opa()),
    ]);
    let (_, op) = run(&gain, "op", serde_json::json!({}));
    let o = val(&op, "V(OUT)", 0);
    assert!((o - 2.00035259).abs() < 2e-6, "op OUT {o}");
    let (r, dc) = run(&gain, "dc", serde_json::json!({"source": "VIN", "start": 1.0, "stop": 1.5, "step": 0.1}));
    let d0 = val(&dc, "V(OUT)", 0);
    assert!((d0 - o).abs() < 1e-6, "sweep starts at {d0} V, op {o} V: {}", r["netlist"].as_str().unwrap_or("").lines().last().unwrap_or(""));
    let d1 = val(&dc, "V(OUT)", 1);
    assert!((d1 - d0 - 0.2).abs() < 1e-4, "slope: {d0} then {d1}");
}

/// With the Model library installed: two OPA2990 followers whose supply comes through 100 ohm onto 1 uF. ngspice's own
/// operating point is its state 10 us after power-up (the rail at 2.0 V); the DC operating point has the rail at
/// 21 V - 100 ohm x (2 x 120 uA + the loads), and a transient from it stays there.
#[test]
fn opa2990_on_a_slow_supply_starts_from_the_dc_operating_point() {
    bs_ngspice::require_ngspice!();
    let Some(cat) = model_library() else {
        eprintln!("Model library (BSPICE_MODELS with the TI files) not here; skipped");
        return;
    };
    std::env::set_var("BETTERSPICE_CATALOG", &cat);
    let c = circuit(&[
        ("vdc", "VIN", &["SRC", "0"], serde_json::json!({"v": 2.0})),
        ("vdc", "VREF", &["SRC2", "0"], serde_json::json!({"v": 1.94})),
        ("vdc", "VBAT", &["BAT", "0"], serde_json::json!({"v": 21.0})),
        ("res", "RF", &["BAT", "RAIL"], serde_json::json!({"r": 100})),
        ("cap", "CR", &["RAIL", "0"], serde_json::json!({"c": 1e-6})),
        ("res", "RI1", &["SRC", "P1"], serde_json::json!({"r": 10000})),
        ("res", "RI2", &["SRC2", "P2"], serde_json::json!({"r": 10000})),
        ("opamp", "U1", &["P1", "OUT1", "OUT1", "RAIL", "0"], opa()),
        ("opamp", "U2", &["P2", "OUT2", "OUT2", "RAIL", "0"], opa()),
        ("res", "RL1", &["OUT1", "0"], serde_json::json!({"r": 376000})),
        ("res", "RL2", &["OUT2", "0"], serde_json::json!({"r": 376000})),
    ]);
    let (r, w) = run(&c, "op", serde_json::json!({}));
    let rail = val(&w, "V(RAIL)", 0);
    let load = (val(&w, "V(OUT1)", 0) + val(&w, "V(OUT2)", 0)) / 376e3;
    let hand = 21.0 - 100.0 * (2.0 * 120e-6 + load);
    assert!((rail - hand).abs() < 1e-3, "rail {rail} V, hand {hand} V");
    // Newton iteration from a seed: the deck that ran starts at every node
    assert!(r["netlist"].as_str().unwrap_or("").contains(".nodeset V(XU1."), "{}", r["netlist"]);
    assert!(r["diags"].as_array().unwrap().iter().any(|d| d["code"] == "W_OP_SETTLED"), "{}", r["diags"]);
    let (_, t) = run(&c, "tran", serde_json::json!({"stop": 1e-3, "maxStep": 1e-5}));
    let r0 = val(&t, "V(RAIL)", 0);
    let r1 = val(&t, "V(RAIL)", t.x.len() - 1);
    assert!((r0 - rail).abs() < 1e-4 && (r1 - rail).abs() < 1e-3, "transient rail {r0} V to {r1} V, op {rail} V");
}

/// The power-up's sources: ramped from 0 to their DC value, the rest of the deck kept.
#[test]
fn ramped_sources_and_the_sweep_start() {
    let deck = "* c\nVB INB 0 DC 5e-1\nV2 a 0 DC 0\nI1 0 b DC 1e-3\nV3 c 0 3\nR1 a 0 1k\n.subckt S a b\nV1 a b DC 2\n.ends\n";
    let got = bs_models::accurate::ramp_sources(deck, 1e-3);
    assert_eq!(got, "* c\nVB INB 0 DC 0 PWL(0 0 1e-3 0.5)\nV2 a 0 DC 0\nI1 0 b DC 0 PWL(0 0 1e-3 1e-3)\nV3 c 0 DC 0 PWL(0 0 1e-3 3)\nR1 a 0 1k\n.subckt S a b\nV1 a b DC 2\n.ends\n");
    let mut w = bs_ngspice::NgWaves::default();
    for (n, v) in [("V(OUT)", 1.5), ("V(XU1.47)", 437.25), ("V(A.XU1.AG1#BRANCH_1_0)", 0.0), ("I(V1)", 1e-3)] {
        w.series.push(bs_ngspice::NgSeries { name: n.into(), raw: n.to_ascii_lowercase(), unit: "V".into(), values: vec![v], imag: None });
    }
    assert_eq!(bs_models::accurate::state_cards(&w, 0, ".nodeset"), ".nodeset V(OUT)=1.5e0 V(XU1.47)=4.3725e2\n");
}
