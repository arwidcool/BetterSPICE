//! photodiode, phototr, ldr, solar, hall (DEVICES_EXT B6, B7).
mod common;
use bs_engine::analysis;
use bs_engine::*;
use common::*;

fn state(l: &Live, id: &str, name: &str) -> f64 {
    let k = l.circuit().part_index(id).unwrap();
    let f = l.frame();
    f.extra[k][f.extra_names[k].iter().position(|n| n == name).unwrap()]
}
fn node(l: &Live, n: &str) -> f64 {
    let f = l.frame();
    f.node_v[f.net_names.iter().position(|x| x == n).unwrap()]
}

#[test]
fn photodiode_photocurrent_reverse_bias() {
    // reverse biased at 5 V through 100 k: V(R) = (s_lux lux + i_dark) 100 k
    let c = net(&[("V1", "vdc", &["v", "0"], r#"{"v":5}"#), ("D1", "photodiode", &["a", "v"], r#"{"lux":1000}"#), ("R1", "res", &["a", "0"], r#"{"r":1e5}"#)]);
    let op = analysis::op(&c).unwrap();
    assert!(close(v(&op, "a"), (5e-8 * 1000.0 + 2e-9) * 1e5, 1e-3), "{}", v(&op, "a"));
    // photovoltaic open circuit: v = n VT ln(1 + iph / i_dark)
    let c = net(&[("D1", "photodiode", &["a", "0"], r#"{"lux":1000}"#), ("R1", "res", &["a", "0"], r#"{"r":1e12}"#)]);
    let op = analysis::op(&c).unwrap();
    let want = 0.025865 * (1.0f64 + 5e-5 / 2e-9).ln();
    assert!(close(v(&op, "a"), want, 2e-3), "{} {want}", v(&op, "a"));
}

#[test]
fn phototransistor_light_current_and_lag() {
    let c = net(&[("V1", "vdc", &["v", "0"], r#"{"v":5}"#), ("RC", "res", &["v", "c"], r#"{"r":1000}"#), ("Q1", "phototr", &["c", "0"], r#"{"lux":1000}"#)]);
    let op = analysis::op(&c).unwrap();
    // light current s_lux lux + i_dark (1 mA + 0.1 uA) -> 1 V across 1 k
    assert!(close(5.0 - v(&op, "c"), (1e-3 + 1e-7) * 1000.0, 1e-3), "{}", v(&op, "c"));
    let mut l = Live::new(&c).unwrap();
    l.advance(1e-4, 1e9);
    l.set_param("Q1", "lux", 2000.0).unwrap();
    let t0 = l.frame().t;
    l.advance(15e-6 / 2.2, 1e9);
    let dt = l.frame().t - t0;
    let ic = (5.0 - node(&l, "c")) / 1000.0;
    let want = 2.0e-3 - 1.0e-3 * (-dt / (15e-6 / 2.2)).exp() + 1e-7;
    assert!(close_rel(ic, want, 5e-3), "{ic} {want}");
}

#[test]
fn ldr_resistance_and_response() {
    let c = net(&[("V1", "vdc", &["v", "0"], r#"{"v":5}"#), ("L1", "ldr", &["v", "a"], r#"{"lux":10}"#), ("R1", "res", &["a", "0"], r#"{"r":10000}"#)]);
    let op = analysis::op(&c).unwrap();
    // R(10 lx) = min(r10, r_dark) (DEVICES_EXT B7; beta W1-13: it was r10 || r_dark)
    let r = 15e3f64.min(1e6);
    assert!(close(v(&op, "a"), 5.0 * 1e4 / (1e4 + r), 1e-4));
    let mut l = Live::new(&c).unwrap();
    // 100 lx: R = 15 k * 10^-0.7 (below the 1 M ceiling), reached with tau = t_rise
    l.set_param("L1", "lux", 100.0).unwrap();
    l.advance(0.5, 1e9);
    let r100 = (15e3 * 10f64.powf(-0.7)).min(1e6);
    assert!(close(state(&l, "L1", "r"), r100, 1e-3), "{}", state(&l, "L1", "r"));
}

#[test]
fn solar_cell_isc_voc() {
    // short circuit: isc; open circuit: voc (rsh slightly lowers it)
    let c = net(&[("S1", "solar", &["p", "0"], "{}"), ("R1", "res", &["p", "0"], r#"{"r":1e-3}"#)]);
    let op = analysis::op(&c).unwrap();
    assert!(close(v(&op, "p") / 1e-3, 0.1, 2e-3), "{}", v(&op, "p") / 1e-3);
    let c = net(&[("S1", "solar", &["p", "0"], r#"{"cells":36}"#), ("R1", "res", &["p", "0"], r#"{"r":1e9}"#)]);
    let op = analysis::op(&c).unwrap();
    assert!(v(&op, "p") > 36.0 * 0.58 && v(&op, "p") < 36.0 * 0.6, "{}", v(&op, "p"));
}

#[test]
fn hall_switch_hysteresis_and_linear() {
    let c = net(&[("V1", "vdc", &["v", "0"], r#"{"v":5}"#), ("H1", "hall", &["v", "0", "o"], "{}"), ("R1", "res", &["v", "o"], r#"{"r":10000}"#)]);
    let mut l = Live::new(&c).unwrap();
    for (b, low) in [(5.0, false), (11.0, true), (8.0, true), (6.0, false)] {
        l.set_param("H1", "b", b).unwrap();
        l.advance(1e-4, 1e9);
        assert_eq!(node(&l, "o") < 0.1, low, "b = {b}: {}", node(&l, "o"));
    }
    let c = net_var(&[("V1", "vdc", &["v", "0"], r#"{"v":5}"#), ("H1", "hall", &["v", "0", "o"], r#"{"b":50}"#), ("R1", "res", &["o", "0"], r#"{"r":1e6}"#)], &[("H1", "linear")]);
    let op = analysis::op(&c).unwrap();
    // 2.5 V + 14 mV/mT * 50 mT = 3.2 V (behind 100 ohm into 1 M)
    assert!(close(v(&op, "o"), 3.2 * 1e6 / (1e6 + 100.0), 1e-4), "{}", v(&op, "o"));
}

/// Optical `link`: a 10 mA LED adds link_gain x I = 1e5 x 10 mA = 1000 lx to the photodiode
/// (and to a phototransistor), which then conducts s_lux x (lux + 1000). An `idc` drives its current out of its + pin
/// (docs/DEVICES.md), so + sits on the LED anode: with + on ground the LED was reverse biased, dark, and the photodiode
/// gave only its own 100 lx (5 uA), which the absolute `close` let pass.
#[test]
fn optical_link_led_drives_photodiode_and_phototr() {
    let op = analysis::op(&net_var(
        &[
            ("I1", "idc", &["la", "0"], r#"{"i":0.01}"#),
            ("D1", "led", &["la", "0"], "{}"),
            ("V1", "vdc", &["v", "0"], r#"{"v":5}"#),
            ("PD", "photodiode", &["0", "k"], r#"{"lux":100,"link":"D1"}"#),
            ("RL", "res", &["v", "k"], r#"{"r":1000}"#),
            ("Q1", "phototr", &["c", "0"], r#"{"lux":0,"link":"D1"}"#),
            ("RC", "res", &["v", "c"], r#"{"r":1000}"#),
        ],
        &[],
    ))
    .unwrap();
    let ipd = (5.0 - v(&op, "k")) / 1000.0;
    assert!(close_rel(ipd, 5e-8 * 1100.0, 2e-2), "{ipd}");
    let iq = (5.0 - v(&op, "c")) / 1000.0;
    assert!(close_rel(iq, 1e-6 * 1000.0, 5e-2), "{iq}");
}
