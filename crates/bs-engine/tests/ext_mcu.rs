//! mcu: ctrl programs on MCU pins (DEVICES_EXT B9).
mod common;
use bs_engine::analysis;
use common::*;

#[test]
fn attiny85_runs_a_program() {
    // PB3 (pin 2) analog in, PB0 (pin 5) digital out: high when the input exceeds 1 V
    let p = r#"{"vdd":5,"pinmap":{"PB3":"ain0","PB0":"out0"},"code":"fn step(s, t, ain) { dout(0, ain[0] > 1.0); }","fs":1e4}"#;
    let c = net_var(
        &[
            ("V5", "vdc", &["v5", "0"], r#"{"v":5}"#),
            ("VI", "vpwl", &["ain", "0"], r#"{"points":[[0,0],[1e-3,0],[1.001e-3,2]]}"#),
            ("U1", "mcu", &["", "ain", "", "0", "o", "", "", "v5"], p),
            ("RL", "res", &["o", "0"], r#"{"r":1e5}"#),
        ],
        &[("U1", "attiny85_dip8")],
    );
    let w = analysis::tran(&c, 2e-3, 1e-5).unwrap();
    assert!(wave_at(&w, "V(o)", 0.9e-3) < 0.1);
    assert!(wave_at(&w, "V(o)", 1.9e-3) > 4.9, "{}", wave_at(&w, "V(o)", 1.9e-3));
    // supply current idd flows VCC -> GND
    let op = analysis::op(&c).unwrap();
    let k = op.part_ids.iter().position(|p| p == "U1").unwrap();
    assert!(op.pin_i[k][7] > 9e-3, "{}", op.pin_i[k][7]);
}

/// A pinmap channel number far beyond the supported 159 is an error, not a multi-gigabyte allocation.
#[test]
fn absurd_channel_numbers_are_rejected() {
    for ch in ["ain4000000000", "out99999999999", "out1000000"] {
        let p = format!(r#"{{"vdd":5,"pinmap":{{"PB3":"{ch}"}},"code":"fn step(s, t, ain) {{ }}"}}"#);
        let c = net_var(&[("V5", "vdc", &["v5", "0"], r#"{"v":5}"#), ("U1", "mcu", &["", "a", "", "0", "o", "", "", "v5"], &p)], &[("U1", "attiny85_dip8")]);
        let e = analysis::op(&c).unwrap_err();
        assert!(e.iter().any(|d| d.message.contains("U1 (mcu)")), "{ch}: {e:#?}");
    }
}

#[test]
fn mcu_without_code_is_a_gpio_chip_and_bad_pinmap_is_reported() {
    // no program: a powered chip (idd from VCC) whose pins are inputs, not a placeholder
    let c = net_var(&[("V5", "vdc", &["v5", "0"], r#"{"v":5}"#), ("U1", "mcu", &["", "", "", "0", "", "", "", "v5"], "{}")], &[("U1", "attiny85_dip8")]);
    let op = analysis::op(&c).unwrap();
    assert!(!op.diags.iter().any(|d| d.code == "W_NO_MODEL"), "{:?}", op.diags);
    let k = op.part_ids.iter().position(|p| p == "U1").unwrap();
    assert!(close_rel(op.pin_i[k][7], 10e-3, 1e-2), "{}", op.pin_i[k][7]);
    let r = net_unchecked(&[("V5", "vdc", &["v5", "0"], r#"{"v":5}"#), ("U1", "mcu", &["v5", "0", "a", "b", "c", "d"], r#"{"pinmap":{"PZ9":"out0"},"code":"fn step(s,t,a){}"}"#)]);
    let c = r.unwrap();
    let e = analysis::op(&c).unwrap_err();
    assert!(e.iter().any(|d| d.message.starts_with("U1 (mcu) pinmap names pin PZ9")), "{e:#?}");
}
