//! opto (DEVICES_EXT A7): CTR, saturation, speed, darlington, slot, triac, logic output.
mod common;
use bs_engine::analysis;
use bs_engine::*;
use common::*;

/// LED fed with `iled` (idc); collector to 5 V through `rc`; emitter grounded.
fn ce(variant: &str, iled: f64, rc: f64, extra: &str) -> Circuit {
    let i = format!(r#"{{"i":{iled}}}"#);
    let r = format!(r#"{{"r":{rc}}}"#);
    let p = format!("{{{extra}}}");
    net_var(
        &[
            ("I1", "idc", &["a", "0"], &i),
            ("U1", "opto", &["a", "0", "c", "0"], &p),
            ("V1", "vdc", &["v5", "0"], r#"{"v":5}"#),
            ("RC", "res", &["v5", "c"], &r),
        ],
        &[("U1", variant)],
    )
}

fn ic(op: &OpResult, rc: f64) -> f64 {
    (5.0 - v(op, "c")) / rc
}

#[test]
fn transistor_ctr_and_saturation() {
    // active region: the collector-base photodiode delivers ctr If / bf, which reaches the collector bf + 1 times
    // (DEVICES_EXT A7): Ic = ctr If (bf + 1) / bf = 10 mA x 301 / 300 at the default bf 300
    let op = analysis::op(&ce("transistor", 10e-3, 100.0, "")).unwrap();
    assert!(close_rel(ic(&op, 100.0), 10e-3 * 301.0 / 300.0, 1e-3), "{}", ic(&op, 100.0));
    assert!(close(v(&op, "a"), 1.2, 1e-3), "vf {}", v(&op, "a"));
    let op = analysis::op(&ce("transistor", 2e-3, 100.0, r#""ctr":0.5"#)).unwrap();
    assert!(close_rel(ic(&op, 100.0), 1e-3 * 301.0 / 300.0, 1e-3), "{}", ic(&op, 100.0));
    // saturation: 10 k cannot carry 10 mA, Vce(sat) about 0.1 V
    let op = analysis::op(&ce("transistor", 10e-3, 10e3, "")).unwrap();
    let vce = v(&op, "c");
    assert!(vce > 0.03 && vce < 0.2, "vce sat {vce}");
    // dark: only iceo
    let op = analysis::op(&ce("transistor", 0.0, 100.0, "")).unwrap();
    assert!(ic(&op, 100.0) < 2e-8, "{}", ic(&op, 100.0));
}

#[test]
fn transistor_rise_time() {
    // LED current step at 10 us; collector current follows with tau = tr / 2.2
    let c = net_var(
        &[
            ("VI", "vpulse", &["vi", "0"], r#"{"v1":0,"v2":5,"delay":1e-5,"rise":1e-9,"width":1,"period":2}"#),
            ("RI", "res", &["vi", "a"], r#"{"r":380}"#),
            ("U1", "opto", &["a", "0", "c", "0"], "{}"),
            ("V1", "vdc", &["v5", "0"], r#"{"v":5}"#),
            ("RC", "res", &["v5", "c"], r#"{"r":100}"#),
        ],
        &[("U1", "transistor")],
    );
    let w = analysis::tran(&c, 1e-4, 1e-7).unwrap();
    let tau = 4e-6 / 2.2;
    let ifin = wave_at(&w, "I(U1.anode)", 9e-5);
    let ic = |t: f64| (5.0 - wave_at(&w, "V(c)", t)) / 100.0;
    assert!(close(ic(9e-5), ifin, 2e-3), "{} {}", ic(9e-5), ifin);
    let r = ic(1e-5 + tau) / ic(9e-5);
    assert!((r - (1.0 - (-1f64).exp())).abs() < 0.02, "{r}");
}

#[test]
fn darlington_slot_reflective() {
    // darlington: Ic = ctr If (bf + 2)/(bf + 1). 2 %: the 1 nS base-emitter leak of the first transistor takes about
    // 0.55 V x 1 nS = 0.55 nA of its 55 nA photocurrent, so Ic reads about 1 % low
    let op = analysis::op(&ce("darlington", 1e-3, 100.0, "")).unwrap();
    assert!(close_rel(ic(&op, 100.0), 5e-3 * 302.0 / 301.0, 2e-2), "{}", ic(&op, 100.0));
    // slot: ctr 0.2 open (Ic = ctr If (bf + 1) / bf, as the transistor variant), dark when blocked
    let op = analysis::op(&ce("slot", 10e-3, 100.0, "")).unwrap();
    assert!(close_rel(ic(&op, 100.0), 2e-3 * 301.0 / 300.0, 2e-3), "{}", ic(&op, 100.0));
    let op = analysis::op(&ce("slot", 10e-3, 100.0, r#""blocked":1"#)).unwrap();
    assert!(ic(&op, 100.0) < 2e-8);
    // reflective: ctr 0.05 * reflect
    let op = analysis::op(&ce("reflective", 20e-3, 100.0, r#""reflect":0.5"#)).unwrap();
    assert!(close_rel(ic(&op, 100.0), 0.5e-3 * 301.0 / 300.0, 2e-3), "{}", ic(&op, 100.0));
}

#[test]
fn transistor_b_base_pin() {
    // base tied to emitter through 10 k: steals 0.6 V / 10 k of the photocurrent's gain path
    let c = net_var(
        &[
            ("I1", "idc", &["a", "0"], r#"{"i":10e-3}"#),
            ("U1", "opto", &["a", "0", "c", "0", "b"], "{}"),
            ("RB", "res", &["b", "0"], r#"{"r":1e7}"#),
            ("V1", "vdc", &["v5", "0"], r#"{"v":5}"#),
            ("RC", "res", &["v5", "c"], r#"{"r":100}"#),
        ],
        &[("U1", "transistor_b")],
    );
    let op = analysis::op(&c).unwrap();
    let i = (5.0 - v(&op, "c")) / 100.0;
    assert!(close_rel(i, 10e-3, 2e-2), "{i}");
    assert!(v(&op, "b") > 0.5 && v(&op, "b") < 0.8);
}

#[test]
fn triac_output_fires_and_holds_to_zero_current() {
    // MOC3021: 230 V rms through 2.2 k; LED 15 mA from 3 ms to 25 ms
    let c = net_var(
        &[
            ("VI", "vpwl", &["vi", "0"], r#"{"points":[[0,0],[0.003,0],[0.0030001,5],[0.025,5],[0.0250001,0]]}"#),
            ("RI", "res", &["vi", "a"], r#"{"r":250}"#),
            ("U1", "opto", &["a", "0", "m1", "m2"], "{}"),
            ("VL", "vsin", &["vl", "0"], r#"{"amp":325,"freq":50}"#),
            ("RL", "res", &["vl", "m2"], r#"{"r":2200}"#),
            ("RG", "res", &["m1", "0"], r#"{"r":1e-3}"#),
        ],
        &[("U1", "triac")],
    );
    let w = analysis::tran(&c, 0.04, 2e-5).unwrap();
    let il = |t: f64| wave_at(&w, "I(RL)", t);
    // random phase: fires at once at 3 ms (v = 263 V)
    assert!(il(3.2e-3) > 0.1, "{}", il(3.2e-3));
    // at 15 ms: i = -(325 - v_on) / 2.2 k with v_on about vtm 1.8 V
    let i15 = -il(15e-3);
    assert!(i15 > (325.0 - 2.5) / 2200.0 && i15 < (325.0 - 1.4) / 2200.0, "{i15}");
    // LED off at 25 ms: conducts until the current zero at 30 ms, then blocks
    assert!(il(28e-3) > 0.05);
    assert!(il(35e-3).abs() < 1e-3);
}

#[test]
fn triac_zc_waits_for_zero_cross() {
    let c = net_var(
        &[
            ("VI", "vpwl", &["vi", "0"], r#"{"points":[[0,0],[0.003,0],[0.0030001,5]]}"#),
            ("RI", "res", &["vi", "a"], r#"{"r":250}"#),
            ("U1", "opto", &["a", "0", "m1", "m2"], "{}"),
            ("VL", "vsin", &["vl", "0"], r#"{"amp":325,"freq":50}"#),
            ("RL", "res", &["vl", "m2"], r#"{"r":2200}"#),
            ("RG", "res", &["m1", "0"], r#"{"r":1e-3}"#),
        ],
        &[("U1", "triac_zc")],
    );
    let w = analysis::tran(&c, 0.02, 2e-5).unwrap();
    assert!(wave_at(&w, "I(RL)", 6e-3).abs() < 1e-3);
    assert!(wave_at(&w, "I(RL)", 15e-3) < -0.1);
}

#[test]
fn logic_output_6n137() {
    let build = |iled: f64, en: Option<f64>| {
        let i = format!(r#"{{"i":{iled}}}"#);
        let mut parts: Vec<(&str, &str, &[&str], &str)> = vec![
            ("I1", "idc", &["a", "0"], &i),
            ("U1", "opto", &["a", "0", "v5", "o", "0", "en"], "{}"),
            ("V1", "vdc", &["v5", "0"], r#"{"v":5}"#),
            ("RL", "res", &["v5", "o"], r#"{"r":350}"#),
        ];
        let ev = en.map(|e| format!(r#"{{"v":{e}}}"#));
        if let Some(ev) = &ev {
            parts.push(("VE", "vdc", &["en", "0"], ev.as_str()));
        } else {
            parts.push(("RE", "res", &["en", "0"], r#"{"r":1e9}"#));
        }
        analysis::op(&net_var(&parts, &[("U1", "logic")])).unwrap()
    };
    // LED on, en open (internal pull-up): output low ~ 0.4 V + 10 ohm * 13 mA
    let op = build(10e-3, None);
    assert!(v(&op, "o") > 0.4 && v(&op, "o") < 0.6, "{}", v(&op, "o"));
    // supply current 7 mA + pull-up/load current through the output
    let isup = -op.pin_i[op.part_ids.iter().position(|p| p == "V1").unwrap()][0];
    assert!(close_rel(isup, 7e-3 + (5.0 - v(&op, "o")) / 350.0, 2e-2), "{isup}");
    // LED below if_th: output released (high)
    let op = build(2e-3, None);
    assert!(v(&op, "o") > 4.99);
    // en low disables
    let op = build(10e-3, Some(0.0));
    assert!(v(&op, "o") > 4.99);
}
