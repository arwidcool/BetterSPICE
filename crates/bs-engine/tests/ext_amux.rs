//! amux (DEVICES_EXT A6): decoding, enable, ron(v, supply), timing, clamps, supply check.
mod common;
use bs_engine::analysis;
use bs_engine::*;
use common::*;

/// Build an amux with pins named after the variant pin list (net = lower-case pin name),
/// plus extra parts.
fn mux(variant: &str, pins: &[&str], params: &str, extra: &[(&str, &str, Vec<String>, String)]) -> Circuit {
    let pn: Vec<String> = pins.iter().map(|p| if *p == "VSS" || *p == "VEE" || *p == "GND" { "0".to_string() } else { p.to_lowercase() }).collect();
    let pr: Vec<&str> = pn.iter().map(|s| s.as_str()).collect();
    let ev: Vec<Vec<&str>> = extra.iter().map(|e| e.2.iter().map(|s| s.as_str()).collect()).collect();
    let mut parts: Vec<(&str, &str, &[&str], &str)> = vec![("U1", "amux", &pr, params)];
    for (e, p) in extra.iter().zip(&ev) {
        parts.push((e.0, e.1, p.as_slice(), e.3.as_str()));
    }
    net_var(&parts, &[("U1", variant)])
}

fn vsrc(id: &str, n: &str, v: f64) -> (&'static str, &'static str, Vec<String>, String) {
    (Box::leak(id.to_string().into_boxed_str()), "vdc", vec![n.to_string(), "0".to_string()], format!(r#"{{"v":{v}}}"#))
}
fn res(id: &str, a: &str, b: &str, r: f64) -> (&'static str, &'static str, Vec<String>, String) {
    (Box::leak(id.to_string().into_boxed_str()), "res", vec![a.to_string(), b.to_string()], format!(r#"{{"r":{r}}}"#))
}

const P8: &[&str] = &["Y0", "Y1", "Y2", "Y3", "Y4", "Y5", "Y6", "Y7", "Z", "S0", "S1", "S2", "EN", "VDD", "VSS", "VEE"];

fn mux8(code: u32, en: f64, vdd: f64) -> OpResult {
    let mut ex = vec![vsrc("VD", "vdd", vdd), vsrc("VEN", "en", en), res("RZ", "z", "0", 1e6)];
    for k in 0..8 {
        ex.push(vsrc(&format!("VY{k}"), &format!("y{k}"), 0.3 * (k + 1) as f64));
    }
    for b in 0..3 {
        ex.push(vsrc(&format!("VS{b}"), &format!("s{b}"), if code >> b & 1 == 1 { vdd } else { 0.0 }));
    }
    analysis::op(&mux("1x8", P8, "{}", &ex)).unwrap()
}

#[test]
fn mux_1x8_routes_selected_channel() {
    for code in 0..8 {
        let op = mux8(code, 0.0, 5.0);
        let want = 0.3 * (code + 1) as f64;
        assert!(close(v(&op, "z"), want, 2e-4), "code {code}: {} vs {want}", v(&op, "z"));
    }
    // EN high opens every channel
    let op = mux8(3, 5.0, 5.0);
    // only leakage: 8 x 1 G from an average 1.35 V into 1 M = 10.8 mV
    assert!(close_rel(v(&op, "z"), 1.35 * 1e6 / (1e6 + 1.25e8), 2e-2), "{}", v(&op, "z"));
}

#[test]
fn ron_follows_signal_and_supply() {
    let build = |vdd: f64, vy: f64| {
        let ex = vec![vsrc("VD", "vdd", vdd), vsrc("VEN", "en", 0.0), vsrc("VY", "y0", vy), res("RZ", "z", "0", 1000.0)];
        let pins: Vec<&str> = P8.iter().map(|p| if p.starts_with('S') { "VSS" } else { p }).collect();
        analysis::op(&mux("1x8", &pins, "{}", &ex)).unwrap()
    };
    // hand: V(Z) = vy * 1000 / (1000 + ron(V(Z))), ron = 100 (5/span)^0.8 (1 + 0.3 u^2)
    for (vdd, vy) in [(5.0, 3.0), (5.0, 0.5), (10.0, 5.0), (15.0, 2.0)] {
        let mut z = vy;
        for _ in 0..50 {
            let u: f64 = 2.0 * (z - vdd / 2.0) / vdd;
            let ron = 100.0 * (5.0f64 / vdd).powf(0.8) * (1.0 + 0.3 * u * u);
            z = vy * 1000.0 / (1000.0 + ron);
        }
        let op = build(vdd, vy);
        assert!(close(v(&op, "z"), z, 2e-4), "vdd {vdd} vy {vy}: {} vs {z}", v(&op, "z"));
    }
}

#[test]
fn select_edge_switches_with_tsw() {
    // S0 steps at 1 us: Z moves from Y0 = 1 V to Y1 = 2 V
    let mut ex = vec![
        vsrc("VD", "vdd", 5.0),
        vsrc("VEN", "en", 0.0),
        vsrc("VY0", "y0", 1.0),
        vsrc("VY1", "y1", 2.0),
        res("RZ", "z", "0", 1e5),
    ];
    ex.push(("VS0", "vpulse", vec!["s0".into(), "0".into()], r#"{"v1":0,"v2":5,"delay":1e-6,"rise":1e-9,"width":1,"period":2}"#.into()));
    let pins: Vec<&str> = P8.iter().map(|p| if *p == "S1" || *p == "S2" || (p.starts_with('Y') && *p != "Y0" && *p != "Y1") { "VSS" } else { p }).collect();
    let c = mux("1x8", &pins, "{}", &ex);
    let w = analysis::tran(&c, 3e-6, 1e-8).unwrap();
    assert!(close(wave_at(&w, "V(z)", 0.9e-6), 1.0 * 1e5 / (1e5 + 100.0 * 1.0024), 1e-3));
    assert!(close(wave_at(&w, "V(z)", 2e-6), 2.0 * 1e5 / (1e5 + 100.0), 1e-3));
    // the threshold is crossed at 1 us + 0.5 ns; the new channel is closed within t_bbm + tsw
    let up = rising_crossings(&w, "V(z)", 1.5);
    assert_eq!(up.len(), 1);
    assert!(up[0] > 1e-6 && up[0] < 1e-6 + 1.2e-7, "{up:?}");
}

#[test]
fn quad_4066_dual_4052_triple_4053() {
    // 4066: switch k closed while Ck high
    let pins = ["Y0", "Z0", "C0", "Y1", "Z1", "C1", "Y2", "Z2", "C2", "Y3", "Z3", "C3", "VDD", "VSS"];
    let mut ex = vec![vsrc("VD", "vdd", 5.0)];
    for k in 0..4 {
        ex.push(vsrc(&format!("VY{k}"), &format!("y{k}"), 1.0 + k as f64));
        ex.push(res(&format!("RZ{k}"), &format!("z{k}"), "0", 1e6));
        ex.push(vsrc(&format!("VC{k}"), &format!("c{k}"), if k % 2 == 0 { 5.0 } else { 0.0 }));
    }
    let op = analysis::op(&mux("spst_quad", &pins, "{}", &ex)).unwrap();
    for k in 0..4 {
        let z = v(&op, &format!("z{k}"));
        if k % 2 == 0 {
            assert!(close(z, 1.0 + k as f64, 1e-3), "z{k} {z}");
        } else {
            assert!(z.abs() < 1e-2, "z{k} {z}");
        }
    }
    // 4052: code 2 routes X2 -> X and Y2 -> Y
    let pins = ["X0", "X1", "X2", "X3", "Y0", "Y1", "Y2", "Y3", "X", "Y", "S0", "S1", "EN", "VDD", "VSS", "VEE"];
    let mut ex = vec![vsrc("VD", "vdd", 5.0), vsrc("VEN", "en", 0.0), vsrc("VS0", "s0", 0.0), vsrc("VS1", "s1", 5.0), res("RX", "x", "0", 1e6), res("RY", "y", "0", 1e6)];
    for k in 0..4 {
        ex.push(vsrc(&format!("VX{k}"), &format!("x{k}"), 0.1 + k as f64));
        ex.push(vsrc(&format!("VYY{k}"), &format!("y{k}"), 0.2 + k as f64));
    }
    let op = analysis::op(&mux("2x4", &pins, "{}", &ex)).unwrap();
    assert!(close(v(&op, "x"), 2.1, 1e-3) && close(v(&op, "y"), 2.2, 1e-3), "{} {}", v(&op, "x"), v(&op, "y"));
    // 4053: X <- X1 (S0 high), Y <- Y0, Z <- Z1
    let pins = ["X0", "X1", "Y0", "Y1", "Z0", "Z1", "X", "Y", "Z", "S0", "S1", "S2", "EN", "VDD", "VSS", "VEE"];
    let mut ex = vec![vsrc("VD", "vdd", 5.0), vsrc("VEN", "en", 0.0), vsrc("VS0", "s0", 5.0), vsrc("VS1", "s1", 0.0), vsrc("VS2", "s2", 5.0)];
    for (n, v0) in [("x0", 1.0), ("x1", 1.5), ("y0", 2.0), ("y1", 2.5), ("z0", 3.0), ("z1", 3.5)] {
        ex.push(vsrc(&format!("V{n}"), n, v0));
    }
    for n in ["x", "y", "z"] {
        ex.push(res(&format!("R{n}"), n, "0", 1e6));
    }
    let op = analysis::op(&mux("3x2", &pins, "{}", &ex)).unwrap();
    assert!(close(v(&op, "x"), 1.5, 1e-3) && close(v(&op, "y"), 2.0, 1e-3) && close(v(&op, "z"), 3.5, 1e-3));
}

#[test]
fn mux_1x16_and_spdt() {
    let mut pins: Vec<String> = (0..16).map(|k| format!("Y{k}")).collect();
    pins.extend(["Z", "S0", "S1", "S2", "S3", "EN", "VDD", "VSS"].iter().map(|s| s.to_string()));
    let pr: Vec<&str> = pins.iter().map(|s| s.as_str()).collect();
    let code = 11u32;
    let mut ex = vec![vsrc("VD", "vdd", 5.0), vsrc("VEN", "en", 0.0), res("RZ", "z", "0", 1e6)];
    for k in 0..16 {
        ex.push(vsrc(&format!("VY{k}"), &format!("y{k}"), 0.1 + 0.25 * k as f64));
    }
    for b in 0..4 {
        ex.push(vsrc(&format!("VS{b}"), &format!("s{b}"), if code >> b & 1 == 1 { 5.0 } else { 0.0 }));
    }
    let op = analysis::op(&mux("1x16", &pr, "{}", &ex)).unwrap();
    assert!(close(v(&op, "z"), 0.1 + 0.25 * 11.0, 1e-3), "{}", v(&op, "z"));
    // spdt: IN low -> COM = NC, high -> COM = NO
    for (inp, want) in [(0.0, 1.0), (5.0, 2.0)] {
        let ex = vec![vsrc("VD", "vdd", 5.0), vsrc("VNC", "nc", 1.0), vsrc("VNO", "no", 2.0), vsrc("VIN", "in", inp), res("RC", "com", "0", 1e6)];
        let op = analysis::op(&mux("spdt", &["NO", "NC", "COM", "IN", "VDD", "GND"], "{}", &ex)).unwrap();
        assert!(close(v(&op, "com"), want, 1e-3), "{inp}: {}", v(&op, "com"));
    }
}

#[test]
fn family_threshold_clamps_and_supply() {
    // 1.6 V on S0: low for hc (2.5 V), high for hct (1.4 V)
    let build = |fam: &str, vdd: f64| {
        let mut ex = vec![vsrc("VD", "vdd", vdd), vsrc("VEN", "en", 0.0), vsrc("VS0", "s0", 1.6), vsrc("VY0", "y0", 1.0), vsrc("VY1", "y1", 2.0), res("RZ", "z", "0", 1e6)];
        ex.push(("RY", "res", vec!["y7".into(), "ext".into()], r#"{"r":1000}"#.into()));
        ex.push(vsrc("VEXT", "ext", 7.0));
        let pins: Vec<&str> = P8.iter().map(|p| if *p == "S1" || *p == "S2" || matches!(*p, "Y2" | "Y3" | "Y4" | "Y5" | "Y6") { "VSS" } else { p }).collect();
        let fp = format!(r#"{{"family":"{fam}"}}"#);
        analysis::op(&mux("1x8", &pins, &fp, &ex)).unwrap()
    };
    let op = build("hc", 5.0);
    assert!(close(v(&op, "z"), 1.0, 1e-3));
    let op = build("hct", 5.0);
    assert!(close(v(&op, "z"), 2.0, 1e-3));
    // Y7 pulled to 7 V through 1 k: the ESD diode to VDD clamps it near 5.6 V
    let y7 = v(&op, "y7");
    assert!(y7 > 5.3 && y7 < 5.9, "{y7}");
    // supply below the hc minimum (2 V): channels open, W_SUPPLY
    let op = build("hc", 1.5);
    assert!(v(&op, "z").abs() < 1e-2);
    let d = op.diags.iter().find(|d| d.code == "W_SUPPLY").expect("W_SUPPLY");
    assert_eq!(d.message, "U1 supply is 1.5 V, below its minimum 2 V.");
}

#[test]
fn amux_diags() {
    let mut c = mux8_circuit();
    c.parts.iter_mut().find(|p| p.id == "U1").unwrap().p.insert("family".into(), serde_json::json!("ttl"));
    let d = validate(&c);
    assert!(d.iter().any(|d| d.message == "U1 (amux) parameter family = \"ttl\" is unknown. Allowed values: hc, hct, ahc, lvc, cd4000, ls."), "{d:#?}");
}

fn mux8_circuit() -> Circuit {
    let ex = vec![vsrc("VD", "vdd", 5.0), vsrc("VEN", "en", 0.0), vsrc("VY", "y0", 1.0), res("RZ", "z", "0", 1000.0)];
    let pins: Vec<&str> = P8.iter().map(|p| if p.starts_with('S') || (p.starts_with('Y') && *p != "Y0") { "VSS" } else { p }).collect();
    mux("1x8", &pins, "{}", &ex)
}
