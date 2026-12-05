//! Audit item 1.8 (W4F): the integration states of a converged non-linear transient solve against a closed form.
//! A current step I into C parallel to a diode (no series resistance, no capacitance of its own):
//! C dV/dt = I - Is (exp(V / a) - 1), a = n Vt. With u = exp(-V / a) the equation is linear,
//! du/dt = -(I + Is) u / (a C) + Is / (a C), so from V(0) = 0: u(t) = u_inf + (1 - u_inf) exp(-(I + Is) t / (a C)),
//! u_inf = Is / (I + Is), V = -a ln u.
mod common;
use bs_engine::analysis;
use common::*;

const C: f64 = 1e-6;
const I: f64 = 1e-3;
const IS: f64 = 1e-14;
const T0: f64 = 2e-12; // the source's 1 ps edge, centred

fn exact(t: f64) -> f64 {
    let a = bs_engine::num::VT;
    let ui = IS / (I + IS);
    let u = ui + (1.0 - ui) * (-(I + IS) * (t - T0).max(0.0) / (a * C)).exp();
    -a * u.ln()
}

fn circuit() -> bs_engine::Circuit {
    // ifunc square from 0 to 1 mA, 1 ps edges, high for 5 ms
    net(&[
        ("I1", "ifunc", &["v", "0"], r#"{"wave":"square","freq":100,"ipp":1e-3,"rise":1e-12,"fall":1e-12}"#),
        ("C1", "cap", &["v", "0"], r#"{"c":1e-6}"#),
        ("D1", "diode", &["v", "0"], r#"{"is":1e-14,"n":1}"#),
    ])
}

/// worst |V - exact| over the run (at the solver's own time points)
fn worst(max_step: f64) -> (f64, f64) {
    let w = analysis::tran(&circuit(), 2e-3, max_step).unwrap();
    let s = wave(&w, "V(v)");
    let mut e = (0.0f64, 0.0);
    for (k, &t) in w.t.iter().enumerate() {
        let d = (s[k] - exact(t)).abs();
        if d > e.0 {
            e = (d, t);
        }
    }
    e
}

/// The states of each converged step are the solution's (engine.rs load_states_at_solution). With them taken at the last
/// Newton load (the iterate before the solution, the ngspice way) the error against the closed form was 4.27e-6 V at
/// 1 us steps and 4.4e-8 V at 0.1 us (ngspice on the exported netlist: 4.31e-6 V and 4.41e-8 V); at the solution it is
/// 5.6e-7 V and 4.8e-9 V, and it falls 100 times per decade of the step as the trapezoidal rule should.
#[test]
fn a_current_step_into_c_and_a_diode_follows_the_closed_form() {
    let (e1, t1) = worst(1e-6);
    let (e2, t2) = worst(1e-7);
    assert!(e1 < 1.5e-6, "1 us steps: {e1:.3e} V off at {t1:.4e} s");
    assert!(e2 < 1.5e-8, "0.1 us steps: {e2:.3e} V off at {t2:.4e} s");
    assert!(e1 / e2 > 50.0, "second order: {e1:.3e} V at 1 us, {e2:.3e} V at 0.1 us");
}

/// The operating point hands the transient the solution's states too (engine.rs reload_at_solution loads every part that
/// owns states there, not only the capacitors, inductors and FETs). A DC circuit stays at its operating point: 5 V through
/// 1 kOhm into a diode with a diffusion charge (tt 1 us, about 170 uF of small-signal capacitance at 4.3 mA). The
/// reference is the root of (5 - v) / 1 kOhm = Is (exp(v / Vt) - 1), found by bisection.
#[test]
fn a_dc_circuit_with_a_charged_diode_stays_at_its_operating_point() {
    let c = net(&[
        ("V1", "vdc", &["a", "0"], r#"{"v":5}"#),
        ("R1", "res", &["a", "d"], r#"{"r":1000}"#),
        ("D1", "diode", &["d", "0"], r#"{"is":1e-14,"n":1,"tt":1e-6}"#),
    ]);
    let a = bs_engine::num::VT;
    let (mut lo, mut hi) = (0.0f64, 1.0f64);
    for _ in 0..200 {
        let v = 0.5 * (lo + hi);
        if (5.0 - v) / 1000.0 > IS * ((v / a).exp() - 1.0) {
            lo = v;
        } else {
            hi = v;
        }
    }
    let root = 0.5 * (lo + hi);
    let w = analysis::tran(&c, 1e-3, 1e-6).unwrap();
    let s = wave(&w, "V(d)");
    let (mut e, mut at) = (0.0f64, 0.0);
    for (k, &t) in w.t.iter().enumerate() {
        let d = (s[k] - root).abs();
        if d > e {
            e = d;
            at = t;
        }
    }
    assert!(e < 1e-9, "V(d) {e:.3e} V off its operating point {root:.9} V at {at:.4e} s");
}
