//! Agent DF, 7 November: what `W_TRAP_RINGING` flags and what it must not.
//!
//! The warning is for point-to-point alternation of the trapezoidal rule (a period of two time steps that follows
//! the step). A ring the steps resolve is real ringing and is never flagged; the Setup method (`be`, `gear`) now
//! reaches the built-in engine, so the advice in the message can be followed.
mod common;
use bs_engine::analysis::{tran, Method, SimOptions};
use common::*;

fn flagged(w: &bs_engine::Waves) -> bool {
    w.diags.iter().any(|d| d.code == "W_TRAP_RINGING")
}

/// Cycles of `name` seen as local extrema above 2 % of its swing (a resolved ring has dozens).
fn extrema(w: &bs_engine::Waves, name: &str) -> usize {
    let v = wave(w, name);
    let (lo, hi) = v.iter().fold((f64::INFINITY, f64::NEG_INFINITY), |(a, b), &x| (a.min(x), b.max(x)));
    let thr = 0.02 * (hi - lo);
    let (mut n, mut last, mut dir) = (0, v[0], 0i32);
    for &x in &v[1..] {
        let d = x - last;
        if d.abs() > thr {
            let nd = if d > 0.0 { 1 } else { -1 };
            if dir != 0 && nd != dir {
                n += 1;
            }
            dir = nd;
            last = x;
        } else if (dir > 0 && x > last) || (dir < 0 && x < last) {
            last = x;
        }
    }
    n
}

/// Real ringing, resolved by the steps (8 to 50 points per period): an undamped LC tank, series RLC steps at several Q,
/// a transformer's leakage ring and a bare switch node with a 12 ns stray ring. Each rings (it has many extrema) and none
/// is flagged.
#[test]
fn resolved_real_ringing_is_not_flagged() {
    let (l, c) = (1e-3f64, 1e-6f64);
    let t0 = 2.0 * std::f64::consts::PI * (l * c).sqrt();
    // lossless tank, ic on the capacitor, 8 / 20 / 50 points per period
    for div in [8.0, 20.0, 50.0] {
        let ckt = net(&[("C1", "cap", &["a", "0"], r#"{"c":1e-6,"ic":1.0}"#), ("L1", "ind", &["a", "0"], r#"{"l":1e-3}"#)]);
        let w = tran(&ckt, 20.0 * t0, t0 / div).unwrap();
        assert!(extrema(&w, "V(a)") >= 30, "tank at {div} points per period does not ring: {}", extrema(&w, "V(a)"));
        assert!(!flagged(&w), "LC tank at {div} points per period flagged: {:?}", w.diags);
    }
    // series RLC step, Q = 2, 10, 50, 200
    for q in [2.0f64, 10.0, 50.0, 200.0] {
        let r = (l / c).sqrt() / q;
        let ckt = net(&[
            ("V1", "vpulse", &["in", "0"], &format!(r#"{{"v1":0,"v2":1,"delay":{},"rise":{},"fall":{},"width":1,"period":2}}"#, t0 / 10.0, t0 / 1000.0, t0 / 1000.0)),
            ("R1", "res", &["in", "b"], &format!(r#"{{"r":{r}}}"#)),
            ("L1", "ind", &["b", "c"], r#"{"l":1e-3}"#),
            ("C1", "cap", &["c", "0"], r#"{"c":1e-6}"#),
        ]);
        let w = tran(&ckt, (20.0 * t0 * (q / 10.0).max(1.0)).min(0.05), t0 / 20.0).unwrap();
        assert!(extrema(&w, "V(c)") >= if q >= 10.0 { 10 } else { 2 }, "RLC Q {q} does not ring");
        assert!(!flagged(&w), "RLC Q {q} flagged: {:?}", w.diags);
    }
    // transformer leakage ring: 5 V step into k = 0.95, secondary 2 nF and 200 ohm, 5 ns step (about 200 per ring)
    let ckt = net(&[
        ("V1", "vpulse", &["in", "0"], r#"{"v1":0,"v2":5,"delay":1e-6,"rise":1e-8,"fall":1e-8,"width":2e-5,"period":5e-5}"#),
        ("R1", "res", &["in", "p"], r#"{"r":0.5}"#),
        ("T1", "xfmr", &["p", "0", "s", "0"], r#"{"lp":1e-4,"ratio":1,"k":0.95}"#),
        ("C1", "cap", &["s", "0"], r#"{"c":2e-9}"#),
        ("RL", "res", &["s", "0"], r#"{"r":200}"#),
    ]);
    let w = tran(&ckt, 1e-4, 5e-9).unwrap();
    assert!(extrema(&w, "V(s)") >= 10);
    assert!(!flagged(&w), "transformer leakage ring flagged: {:?}", w.diags);
}

/// A bare switch node (20 nH stray, 150 pF, freewheel diode) rings at about 12 ns. With 1 ns steps (12 points per period)
/// that is not flagged. With a 5 ns step the ring is not resolved (about two points per period): the points alternate,
/// the warning appears, and its text says the step is the question. The node that alternates is x, the stray inductance
/// into the open switch (L / Roff = 20 fs, so the trapezoidal rule multiplies its mode by about -(1 - 8e-6) per step and
/// keeps whatever the turn-off leaves). Whether that residue clears the detector's floor depends on the step sequence:
/// with the integration states of the last Newton load it was flagged at 5, 10 and 30 ns steps, with them at the
/// solution (item 1.8) at 5 and 20 ns, not at 10 ns (measured 5 Dec).
#[test]
fn switch_node_ring_flagged_only_when_the_step_cannot_resolve_it() {
    let parts = [
        ("V1", "vdc", &["vin", "0"][..], r#"{"v":12}"#),
        ("LS", "ind", &["vin", "x"][..], r#"{"l":2e-8}"#),
        ("S1", "vswitch", &["x", "sw", "g", "0"][..], r#"{"ron":0.05,"roff":1e6,"von":2.5,"voff":1.5}"#),
        ("VG", "vpulse", &["g", "0"][..], r#"{"v1":0,"v2":5,"delay":1e-6,"rise":5e-9,"fall":5e-9,"width":2e-6,"period":4e-6}"#),
        ("D1", "diode", &["0", "sw"][..], r#"{"is":1e-9,"n":1.05,"rs":0.05,"cj0":5e-11}"#),
        ("L1", "ind", &["sw", "o"][..], r#"{"l":2.2e-5}"#),
        ("C1", "cap", &["o", "0"][..], r#"{"c":1e-5}"#),
        ("RL", "res", &["o", "0"][..], r#"{"r":6}"#),
        ("CP", "cap", &["sw", "0"][..], r#"{"c":1.5e-10}"#),
    ];
    let ckt = net(&parts);
    let fine = tran(&ckt, 20e-6, 1e-9).unwrap();
    assert!(extrema(&fine, "V(sw)") > 100, "the switch node does not ring: {}", extrema(&fine, "V(sw)"));
    assert!(!flagged(&fine), "{:?}", fine.diags);
    // the plain trapezoidal rule (the ringing guard off, as before 11 November): the unresolved ring alternates
    let plain = SimOptions { trap_guard: false, ..SimOptions::default() };
    let coarse = bs_engine::analysis::tran_with(&ckt, 20e-6, 5e-9, &plain).unwrap();
    let d = coarse.diags.iter().find(|d| d.code == "W_TRAP_RINGING").unwrap_or_else(|| panic!("an unresolved ring is expected to alternate: {:?}", coarse.diags));
    assert!(d.message.contains("two time steps") && d.fix.contains("Gear or Backward Euler") && d.fix.contains("tenth of its period"), "{d:?}");
    // Gear is second-order Gear now, not backward Euler
    assert!(!d.fix.contains("both as backward Euler"), "{d:?}");
    // with the guard (the default) the alternation gets Gear-2 steps: no point-to-point oscillation left, a note instead
    let guarded = tran(&ckt, 20e-6, 5e-9).unwrap();
    assert!(!flagged(&guarded), "{:?}", guarded.diags);
    assert!(guarded.diags.iter().any(|d| d.code == "W_TRAP_GEAR"), "{:?}", guarded.diags);
}

/// The advice in the message works: the example flagged by CE (joule-thief) is clean with Setup's Gear or Backward Euler (Gear is second-order
/// Gear, the others backward Euler), whether the method comes from the file's `sim.simulate.method` or from
/// the options.
#[test]
fn setup_method_reaches_the_engine_and_removes_the_alternation() {
    let json = std::fs::read_to_string(format!("{}/../../examples/oscillators/joule-thief.bsc", env!("CARGO_MANIFEST_DIR"))).unwrap();
    let c = bs_engine::load(&json).unwrap();
    let s = c.file.sim.simulate.clone().unwrap();
    let (stop, ms) = (s.stop.unwrap(), s.max_step.unwrap());
    let trap = tran(&c, stop, ms).unwrap();
    assert!(flagged(&trap));
    for m in ["be", "gear", "euler"] {
        let mut c2 = c.clone();
        c2.file.sim.simulate.as_mut().unwrap().extra.insert("method".into(), m.into());
        assert_eq!(SimOptions::for_circuit(&c2).method, if m == "gear" { Method::Gear } else { Method::Euler }, "{m}");
        let w = tran(&c2, stop, ms).unwrap();
        assert!(!flagged(&w), "{m}: {:?}", w.diags);
    }
    assert_eq!(SimOptions::for_circuit(&c).method, Method::Trap);
    assert_eq!(Method::from_setup("trap"), Some(Method::Trap));
    assert_eq!(Method::from_setup("nonsense"), None);
}
