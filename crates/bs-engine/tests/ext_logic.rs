//! gate and logic (74xx / 4000) on the shared din / dout blocks (DEVICES_EXT B8).
mod common;
use bs_engine::analysis;
use bs_engine::*;
use common::*;

fn net_name(p: &str) -> String {
    match p {
        "GND" | "VSS" => "0".to_string(),
        "VCC" | "VDD" => "vcc".to_string(),
        _ => p.to_lowercase().replace('\'', "_"),
    }
}

/// A logic package with every pin on a net named after it (GND / VSS -> ground,
/// VCC / VDD -> "vcc" at `vcc` volts). `drive` sets input pins: (pin, source JSON, kind).
/// Listed outputs get 100 k to ground.
fn chip(variant: &str, pins: &[&str], vcc: f64, drive: &[(&str, &str, &str)], loads: &[&str]) -> Circuit {
    let nets: Vec<String> = pins.iter().map(|p| net_name(p)).collect();
    let vp = format!(r#"{{"v":{vcc}}}"#);
    let mut parts: Vec<(String, String, Vec<String>, String)> = vec![("VCC".into(), "vdc".into(), vec!["vcc".into(), "0".into()], vp)];
    parts.push(("U1".into(), "logic".into(), nets, "{}".into()));
    for (pin, src, kind) in drive {
        parts.push((format!("V_{pin}"), kind.to_string(), vec![net_name(pin), "0".into()], src.to_string()));
    }
    for l in loads {
        let n = net_name(l);
        parts.push((format!("R_{n}"), "res".into(), vec![n, "0".into()], r#"{"r":1e5}"#.into()));
    }
    let pv: Vec<Vec<&str>> = parts.iter().map(|p| p.2.iter().map(|s| s.as_str()).collect()).collect();
    let list: Vec<(&str, &str, &[&str], &str)> = parts.iter().zip(&pv).map(|(p, v)| (p.0.as_str(), p.1.as_str(), v.as_slice(), p.3.as_str())).collect();
    net_var(&list, &[("U1", variant)])
}

fn dc(v: f64) -> String {
    format!(r#"{{"v":{v}}}"#)
}

/// PWL source from (time, level 0/1) steps with 5 ns edges.
fn pwl(vcc: f64, seq: &[(f64, u8)]) -> String {
    let lv = |b: u8| if b == 1 { vcc } else { 0.0 };
    let mut last = seq.first().map_or(0, |s| s.1);
    let mut pts = vec![format!("[0,{}]", lv(last))];
    for &(t, b) in seq.iter().skip(1) {
        if b != last {
            pts.push(format!("[{t},{}]", lv(last)));
            pts.push(format!("[{},{}]", t + 5e-9, lv(b)));
            last = b;
        }
    }
    format!(r#"{{"points":[{}]}}"#, pts.join(","))
}

const Q2: &[&str] = &["1A", "1B", "1Y", "2A", "2B", "2Y", "GND", "3Y", "3A", "3B", "4Y", "4A", "4B", "VCC"];

#[test]
fn hc00_truth_table_and_supply_kcl() {
    let (s0, s5) = (dc(0.0), dc(5.0));
    let drive = [
        ("1A", s0.as_str(), "vdc"),
        ("1B", s0.as_str(), "vdc"),
        ("2A", s0.as_str(), "vdc"),
        ("2B", s5.as_str(), "vdc"),
        ("3A", s5.as_str(), "vdc"),
        ("3B", s0.as_str(), "vdc"),
        ("4A", s5.as_str(), "vdc"),
        ("4B", s5.as_str(), "vdc"),
    ];
    let c = chip("00", Q2, 5.0, &drive, &["1Y", "2Y", "3Y", "4Y"]);
    let op = analysis::op(&c).unwrap();
    // high: 5 V through 50 ohm into 100 k; low: 0
    let vh = 5.0 * 1e5 / (1e5 + 50.0);
    for (n, want) in [("1y", vh), ("2y", vh), ("3y", vh), ("4y", 0.0)] {
        assert!((v(&op, n) - want).abs() < 1e-4, "{n} = {}", v(&op, n));
    }
    // KCL: the VCC pin supplies icc + the three high outputs
    let k = op.part_ids.iter().position(|p| p == "U1").unwrap();
    let ivcc = op.pin_i[k][13];
    let want = 2e-6 * (5f64 / 0.2).tanh() + 3.0 * vh / 1e5;
    assert!(close_rel(ivcc, want, 1e-3), "{ivcc} {want}");
    assert!(op.pin_i[k].iter().sum::<f64>().abs() < 1e-12);
}

#[test]
fn hc595_shift_latch_and_oe() {
    // shift 1,0,1,1,0,0,1,0 (first bit ends in QH), then pulse RCLK
    let bits = [1u8, 0, 1, 1, 0, 0, 1, 0];
    let mut ser = vec![(0.0, bits[0])];
    let mut clk = vec![(0.0, 0u8)];
    for (k, b) in bits.iter().enumerate() {
        let t = 1e-6 * k as f64;
        ser.push((t + 0.1e-6, *b));
        clk.push((t + 0.5e-6, 1));
        clk.push((t + 0.8e-6, 0));
    }
    let rclk = [(0.0, 0u8), (9e-6, 1), (9.5e-6, 0)];
    let noe = [(0.0, 0u8), (12e-6, 1)];
    let pins = ["QB", "QC", "QD", "QE", "QF", "QG", "QH", "GND", "QH'", "nSRCLR", "SRCLK", "RCLK", "nOE", "SER", "QA", "VCC"];
    let (sp, cp, rp, op_) = (pwl(5.0, &ser), pwl(5.0, &clk), pwl(5.0, &rclk), pwl(5.0, &noe));
    let v5 = dc(5.0);
    let drive = [("SER", sp.as_str(), "vpwl"), ("SRCLK", cp.as_str(), "vpwl"), ("RCLK", rp.as_str(), "vpwl"), ("nOE", op_.as_str(), "vpwl"), ("nSRCLR", v5.as_str(), "vdc")];
    let outs = ["QA", "QB", "QC", "QD", "QE", "QF", "QG", "QH", "QH'"];
    let c = chip("595", &pins, 5.0, &drive, &outs);
    let w = analysis::tran(&c, 14e-6, 1e-7).unwrap();
    assert!(wave_at(&w, "V(qa)", 8.9e-6) < 0.1);
    for (k, q) in ["qa", "qb", "qc", "qd", "qe", "qf", "qg", "qh"].iter().enumerate() {
        let want = bits[7 - k] == 1;
        let got = wave_at(&w, &format!("V({q})"), 11e-6) > 2.5;
        assert_eq!(got, want, "{q}");
    }
    // nOE high: QA..QH released (the load pulls them to 0), QH' still driven
    assert!(wave_at(&w, "V(qa)", 13.5e-6) < 0.01 && wave_at(&w, "V(qd)", 13.5e-6) < 0.01);
    assert_eq!(wave_at(&w, "V(qh_)", 13.5e-6) > 2.5, bits[0] == 1);
}

#[test]
fn hc165_load_and_shift_out() {
    let pins = ["SH_nLD", "CLK", "E", "F", "G", "H", "nQH", "GND", "QH", "SER", "A", "B", "C", "D", "CLK_INH", "VCC"];
    let par = [1u8, 1, 0, 1, 0, 0, 0, 1];
    let srcs: Vec<String> = par.iter().map(|b| dc(*b as f64 * 5.0)).collect();
    let ld = pwl(5.0, &[(0.0, 0), (0.5e-6, 1)]);
    let mut clk = vec![(0.0, 0u8)];
    for k in 0..7 {
        let t = 1e-6 + 1e-6 * k as f64;
        clk.push((t, 1));
        clk.push((t + 0.4e-6, 0));
    }
    let ck = pwl(5.0, &clk);
    let z = dc(0.0);
    let names = ["A", "B", "C", "D", "E", "F", "G", "H"];
    let mut drive: Vec<(&str, &str, &str)> = names.iter().zip(&srcs).map(|(n, s)| (*n, s.as_str(), "vdc")).collect();
    drive.push(("SH_nLD", ld.as_str(), "vpwl"));
    drive.push(("CLK", ck.as_str(), "vpwl"));
    drive.push(("SER", z.as_str(), "vdc"));
    drive.push(("CLK_INH", z.as_str(), "vdc"));
    let c = chip("165", &pins, 5.0, &drive, &["QH", "nQH"]);
    let w = analysis::tran(&c, 8.5e-6, 1e-7).unwrap();
    for k in 0..8 {
        let t = 0.8e-6 + 1e-6 * k as f64;
        let want = par[7 - k] == 1;
        assert_eq!(wave_at(&w, "V(qh)", t) > 2.5, want, "bit {k}");
        assert_eq!(wave_at(&w, "V(nqh)", t) > 2.5, !want);
    }
}

#[test]
fn hc138_hc151_decode_and_select() {
    let pins = ["A", "B", "C", "nG2A", "nG2B", "G1", "nY7", "GND", "nY6", "nY5", "nY4", "nY3", "nY2", "nY1", "nY0", "VCC"];
    let outs = ["nY0", "nY1", "nY2", "nY3", "nY4", "nY5", "nY6", "nY7"];
    for code in [0u32, 5, 7] {
        let s: Vec<String> = (0..3).map(|b| dc(((code >> b) & 1) as f64 * 5.0)).collect();
        let (z, h) = (dc(0.0), dc(5.0));
        let drive = [("A", s[0].as_str(), "vdc"), ("B", s[1].as_str(), "vdc"), ("C", s[2].as_str(), "vdc"), ("nG2A", z.as_str(), "vdc"), ("nG2B", z.as_str(), "vdc"), ("G1", h.as_str(), "vdc")];
        let op = analysis::op(&chip("138", &pins, 5.0, &drive, &outs)).unwrap();
        for k in 0..8 {
            assert_eq!(v(&op, &format!("ny{k}")) < 0.1, k == code, "code {code} y{k}");
        }
    }
    let pins = ["D3", "D2", "D1", "D0", "Y", "nW", "nG", "GND", "C", "B", "A", "D7", "D6", "D5", "D4", "VCC"];
    let data = [0u8, 1, 1, 0, 1, 0, 0, 1];
    for code in 0..8u32 {
        let ds: Vec<String> = data.iter().map(|b| dc(*b as f64 * 5.0)).collect();
        let s: Vec<String> = (0..3).map(|b| dc(((code >> b) & 1) as f64 * 5.0)).collect();
        let z = dc(0.0);
        let dn = ["D0", "D1", "D2", "D3", "D4", "D5", "D6", "D7"];
        let mut drive: Vec<(&str, &str, &str)> = dn.iter().zip(&ds).map(|(n, s)| (*n, s.as_str(), "vdc")).collect();
        drive.extend([("A", s[0].as_str(), "vdc"), ("B", s[1].as_str(), "vdc"), ("C", s[2].as_str(), "vdc"), ("nG", z.as_str(), "vdc")]);
        let op = analysis::op(&chip("151", &pins, 5.0, &drive, &["Y", "nW"])).unwrap();
        assert_eq!(v(&op, "y") > 2.5, data[code as usize] == 1, "code {code}");
        assert_eq!(v(&op, "nw") > 2.5, data[code as usize] == 0);
    }
}

#[test]
fn counters_161_4040_4017() {
    let pins = ["nCLR", "CLK", "A", "B", "C", "D", "ENP", "GND", "nLOAD", "ENT", "QD", "QC", "QB", "QA", "RCO", "VCC"];
    let ck = r#"{"v1":0,"v2":5,"delay":1e-6,"rise":5e-9,"fall":5e-9,"width":0.5e-6,"period":1e-6}"#;
    let (h, z) = (dc(5.0), dc(0.0));
    let drive = [
        ("CLK", ck, "vpulse"),
        ("nCLR", h.as_str(), "vdc"),
        ("ENP", h.as_str(), "vdc"),
        ("ENT", h.as_str(), "vdc"),
        ("nLOAD", h.as_str(), "vdc"),
        ("A", z.as_str(), "vdc"),
        ("B", z.as_str(), "vdc"),
        ("C", z.as_str(), "vdc"),
        ("D", z.as_str(), "vdc"),
    ];
    let c = chip("161", &pins, 5.0, &drive, &["QA", "QB", "QC", "QD", "RCO"]);
    let w = analysis::tran(&c, 20.9e-6, 1e-7).unwrap();
    let q = |t: f64| ["qa", "qb", "qc", "qd"].iter().enumerate().map(|(k, n)| ((wave_at(&w, &format!("V({n})"), t) > 2.5) as u32) << k).sum::<u32>();
    assert_eq!(q(20.9e-6), 4);
    assert_eq!(q(15.9e-6), 15);
    assert!(wave_at(&w, "V(rco)", 15.9e-6) > 2.5 && wave_at(&w, "V(rco)", 16.9e-6) < 2.5);
    // 4040 counts falling edges at VDD 10 V (cd4000 default family)
    let pins = ["Q12", "Q6", "Q5", "Q7", "Q4", "Q3", "Q2", "VSS", "Q1", "CLK", "RST", "Q9", "Q8", "Q10", "Q11", "VDD"];
    let ck = r#"{"v1":0,"v2":10,"delay":1e-6,"rise":20e-9,"fall":20e-9,"width":0.5e-6,"period":1e-6}"#;
    let c = chip("4040", &pins, 10.0, &[("CLK", ck, "vpulse"), ("RST", z.as_str(), "vdc")], &["Q1", "Q2", "Q3", "Q4"]);
    let w = analysis::tran(&c, 11.2e-6, 1e-7).unwrap();
    let q = ["q1", "q2", "q3", "q4"].iter().enumerate().map(|(k, n)| ((wave_at(&w, &format!("V({n})"), 11.2e-6) > 5.0) as u32) << k).sum::<u32>();
    assert_eq!(q, 10);
    // 4017: after 7 clocks Q7 is high and the rest low; CO high for counts 0-4
    let pins = ["Q5", "Q1", "Q0", "Q2", "Q6", "Q7", "Q3", "VSS", "Q8", "Q4", "Q9", "CO", "CLK_INH", "CLK", "RST", "VDD"];
    let ck = r#"{"v1":0,"v2":5,"delay":1e-6,"rise":20e-9,"fall":20e-9,"width":0.5e-6,"period":1e-6}"#;
    let c = chip("4017", &pins, 5.0, &[("CLK", ck, "vpulse"), ("RST", z.as_str(), "vdc"), ("CLK_INH", z.as_str(), "vdc")], &["Q0", "Q6", "Q7", "Q8", "CO"]);
    let w = analysis::tran(&c, 7.9e-6, 1e-7).unwrap();
    assert!(wave_at(&w, "V(q7)", 7.9e-6) > 2.5 && wave_at(&w, "V(q6)", 7.9e-6) < 2.5 && wave_at(&w, "V(q0)", 7.9e-6) < 2.5);
    assert!(wave_at(&w, "V(co)", 7.9e-6) < 2.5 && wave_at(&w, "V(co)", 3.9e-6) > 2.5);
}

#[test]
fn hc74_dff_and_4511() {
    let pins = ["1nCLR", "1D", "1CLK", "1nPRE", "1Q", "1nQ", "GND", "2nQ", "2Q", "2nPRE", "2CLK", "2D", "2nCLR", "VCC"];
    let d = pwl(5.0, &[(0.0, 1), (2e-6, 0)]);
    let ck = r#"{"v1":0,"v2":5,"delay":1e-6,"rise":5e-9,"fall":5e-9,"width":0.5e-6,"period":2e-6}"#;
    let (h, z) = (dc(5.0), dc(0.0));
    let drive = [
        ("1D", d.as_str(), "vpwl"),
        ("1CLK", ck, "vpulse"),
        ("1nCLR", h.as_str(), "vdc"),
        ("1nPRE", h.as_str(), "vdc"),
        ("2D", z.as_str(), "vdc"),
        ("2CLK", z.as_str(), "vdc"),
        ("2nCLR", h.as_str(), "vdc"),
        ("2nPRE", z.as_str(), "vdc"),
    ];
    let c = chip("74", &pins, 5.0, &drive, &["1Q", "1nQ", "2Q", "2nQ"]);
    let w = analysis::tran(&c, 4e-6, 1e-7).unwrap();
    assert!(wave_at(&w, "V(1q)", 0.9e-6) < 2.5 && wave_at(&w, "V(1q)", 1.2e-6) > 2.5 && wave_at(&w, "V(1q)", 3.5e-6) < 2.5);
    assert!(wave_at(&w, "V(1nq)", 1.2e-6) < 2.5);
    assert!(wave_at(&w, "V(2q)", 2e-6) > 2.5);
    // 4511: BCD 7 -> a, b, c lit
    let pins = ["B", "C", "nLT", "nBL", "LE", "D", "A", "VSS", "e", "d", "c", "b", "a", "g", "f", "VDD"];
    let drive = [("A", h.as_str(), "vdc"), ("B", h.as_str(), "vdc"), ("C", h.as_str(), "vdc"), ("D", z.as_str(), "vdc"), ("nLT", h.as_str(), "vdc"), ("nBL", h.as_str(), "vdc"), ("LE", z.as_str(), "vdc")];
    let op = analysis::op(&chip("4511", &pins, 5.0, &drive, &["a", "b", "c", "d", "e", "f", "g"])).unwrap();
    let lit: Vec<bool> = ["a", "b", "c", "d", "e", "f", "g"].iter().map(|n| v(&op, n) > 2.5).collect();
    assert_eq!(lit, vec![true, true, true, false, false, false, false]);
}

#[test]
fn schmitt_hc14_hysteresis_and_supply_warning() {
    let pins = ["1A", "1Y", "2A", "2Y", "3A", "3Y", "GND", "4Y", "4A", "5Y", "5A", "6Y", "6A", "VCC"];
    let tri = r#"{"points":[[0,0],[1e-5,5],[2e-5,0]]}"#;
    let z = dc(0.0);
    let mut drive: Vec<(&str, &str, &str)> = vec![("1A", tri, "vpwl")];
    for p in ["2A", "3A", "4A", "5A", "6A"] {
        drive.push((p, z.as_str(), "vdc"));
    }
    let c = chip("14", &pins, 5.0, &drive, &["1Y"]);
    let w = analysis::tran(&c, 2e-5, 2e-8).unwrap();
    let s = wave(&w, "V(1y)");
    let kf = (1..s.len()).find(|&k| s[k - 1] > 2.5 && s[k] <= 2.5).unwrap();
    let kr = (kf..s.len()).find(|&k| s[k - 1] < 2.5 && s[k] >= 2.5).unwrap();
    let vin_f = wave_at(&w, "V(1a)", w.t[kf]);
    let vin_r = wave_at(&w, "V(1a)", w.t[kr]);
    // thresholds 2.5 V +/- 0.075 Vcc
    assert!((vin_f - 2.875).abs() < 0.02 && (vin_r - 2.125).abs() < 0.02, "{vin_f} {vin_r}");
    let c = chip("14", &pins, 1.5, &drive, &["1Y"]);
    let op = analysis::op(&c).unwrap();
    assert!(op.diags.iter().any(|d| d.code == "W_SUPPLY" && d.message == "U1 supply is 1.5 V, below its minimum 2 V."), "{:?}", op.diags);
}

#[test]
fn gate_type_internal_and_pin_supply() {
    let c = net_var(
        &[("VA", "vdc", &["a", "0"], r#"{"v":3.3}"#), ("VB", "vdc", &["b", "0"], r#"{"v":3.3}"#), ("U1", "gate", &["a", "b", "o"], r#"{"vcc":3.3}"#), ("R1", "res", &["o", "0"], r#"{"r":1e5}"#)],
        &[("U1", "nand2")],
    );
    assert!(analysis::op(&c).map(|op| v(&op, "o") < 0.01).unwrap());
    let c = net_var(&[("VA", "vdc", &["a", "0"], r#"{"v":0}"#), ("U1", "gate", &["a", "o"], r#"{"vcc":3.3}"#), ("R1", "res", &["o", "0"], r#"{"r":1e5}"#)], &[("U1", "inv")]);
    let op = analysis::op(&c).unwrap();
    assert!(close(v(&op, "o"), 3.3 * 1e5 / (1e5 + 50.0), 1e-6), "{}", v(&op, "o"));
    let c = net_var(
        &[("VV", "vdc", &["vcc", "0"], r#"{"v":5}"#), ("VA", "vdc", &["a", "0"], r#"{"v":0}"#), ("U1", "gate", &["a", "a", "a", "a", "o", "vcc", "0"], "{}"), ("R1", "res", &["o", "0"], r#"{"r":1e5}"#)],
        &[("U1", "nor4_p")],
    );
    let op = analysis::op(&c).unwrap();
    assert!(v(&op, "o") > 4.99);
}
