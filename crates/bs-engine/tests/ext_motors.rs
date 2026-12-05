//! dcmotor, stepper, bldc (DEVICES_EXT A17, A18, A20) against hand calculations.
mod common;
use bs_engine::analysis;
use bs_engine::*;
use common::*;
use std::f64::consts::PI;

// default brushed motor: 12 V, 3000 rpm, 1 A stall, 50 mA no-load, tau_mech 50 ms
const R: f64 = 12.0;
fn w0() -> f64 {
    3000.0 * 2.0 * PI / 60.0
}
fn ke() -> f64 {
    (12.0 - 0.05 * R) / w0()
}

fn motor_dc(vs: f64, params: &str) -> Circuit {
    let vp = format!(r#"{{"v":{vs}}}"#);
    net(&[("V1", "vdc", &["p", "0"], &vp), ("M1", "dcmotor", &["p", "0"], params)])
}

fn state(l: &Live, id: &str) -> f64 {
    l.frame().state[l.circuit().part_index(id).unwrap()]
}

#[test]
fn dcmotor_no_load_speed_and_current() {
    let op = analysis::op(&motor_dc(12.0, "{}")).unwrap();
    let i = op.pin_i[op.part_ids.iter().position(|p| p == "M1").unwrap()][0];
    assert!(close(i, 0.05, 1e-6), "{i}");
    let l = Live::new(&motor_dc(12.0, "{}")).unwrap();
    assert!(close(state(&l, "M1"), 3000.0, 1e-6), "{}", state(&l, "M1"));
    // half voltage: w = (v - R i) / ke with b w = ke i -> w = v / (ke + R b / ke) = w0 / 2
    let l = Live::new(&motor_dc(6.0, "{}")).unwrap();
    assert!(close(state(&l, "M1"), 1500.0, 1e-6));
    // gear motor: output rpm / gear
    let l = Live::new(&motor_dc(12.0, r#"{"gear":30}"#)).unwrap();
    assert!(close(state(&l, "M1"), 100.0, 1e-6));
}

#[test]
fn dcmotor_load_torque_and_stall() {
    // t_load 0.01 N m: ke i = b w + t, v = R i + ke w
    let b = ke() * 0.05 / w0();
    let t = 0.01;
    let w = (12.0 * ke() / R - t) / (b + ke() * ke() / R);
    let l = Live::new(&motor_dc(12.0, r#"{"t_load":0.01}"#)).unwrap();
    assert!(close(state(&l, "M1"), w * 60.0 / (2.0 * PI), 1e-4), "{} vs {}", state(&l, "M1"), w * 60.0 / (2.0 * PI));
    // stalled by a load above the stall torque: i = v / R = i_stall
    let op = analysis::op(&motor_dc(12.0, r#"{"t_load":1}"#)).unwrap();
    let i = op.pin_i[op.part_ids.iter().position(|p| p == "M1").unwrap()][0];
    assert!(close(i, 1.0, 1e-3), "{i}");
}

#[test]
fn dcmotor_start_up_time_constant_and_back_emf() {
    // 12 V switched on at 1 ms, off (open) at 400 ms
    let c = net(&[
        ("V1", "vdc", &["s", "0"], r#"{"v":12}"#),
        ("VG", "vpulse", &["g", "0"], r#"{"v1":0,"v2":1,"delay":1e-3,"rise":1e-6,"fall":1e-6,"width":0.399,"period":10}"#),
        ("S1", "vswitch", &["s", "p", "g", "0"], r#"{"ron":1e-3,"roff":1e9}"#),
        ("M1", "dcmotor", &["p", "0"], "{}"),
    ]);
    let w = analysis::tran(&c, 0.5, 1e-3).unwrap();
    // current: i = (v - ke w) / R; at t = 1 ms + tau_mech the speed is 63 % of w0
    let i_at = |t: f64| wave_at(&w, "I(M1)", t);
    let w_at = |t: f64| (12.0 - R * i_at(t)) / ke();
    let f = w_at(0.051) / w0();
    assert!((f - (1.0 - (-1f64).exp())).abs() < 0.01, "{f}");
    // inrush near the stall current
    let imax = wave(&w, "I(M1)").iter().cloned().fold(0.0, f64::max);
    assert!(imax > 0.95 && imax < 1.0, "{imax}");
    // after the switch opens the terminals show the back-EMF ke w (coasting, decays with J / b)
    let v = wave_at(&w, "V(p)", 0.4012);
    let wf = w_at(0.399);
    assert!(close(v, ke() * wf, 2e-3), "{v} vs {}", ke() * wf);
    let tau_coast = 0.05 * (ke() * 0.05 / w0() + ke() * ke() / R) / (ke() * 0.05 / w0());
    let v2 = wave_at(&w, "V(p)", 0.4012 + 0.05);
    assert!(close(v2 / v, (-0.05 / tau_coast).exp(), 5e-3), "{} {}", v2 / v, (-0.05 / tau_coast).exp());
}

#[test]
fn dcmotor_fan_and_ripple() {
    // fan: the air load (ke i_nl)(w / w0)^2 is the whole no-load torque (no viscous b): solve v = R i + ke w,
    // ke i = k w^2, which gives w0 at v_rated (owner decision 28 Nov; before, b = ke i_nl / w0 came on top)
    let k = ke() * 0.05 / (w0() * w0());
    let bb = ke() * ke() / R;
    let w = (-bb + (bb * bb + 4.0 * k * ke() * 12.0 / R).sqrt()) / (2.0 * k);
    assert!(close(w, w0(), 1e-9), "{w}");
    let c = net_var(&[("V1", "vdc", &["p", "0"], r#"{"v":12}"#), ("M1", "dcmotor", &["p", "0"], "{}")], &[("M1", "fan")]);
    let l = Live::new(&c).unwrap();
    assert!(close(state(&l, "M1"), w * 60.0 / (2.0 * PI), 1e-4), "{} {}", state(&l, "M1"), w * 60.0 / (2.0 * PI));
    // commutation ripple at 2 segments rpm / 60
    let c = motor_dc(12.0, r#"{"ripple":0.2,"segments":3}"#);
    let w = analysis::tran(&c, 0.02, 2e-5).unwrap();
    let i = wave(&w, "I(M1)");
    let (lo, hi) = i.iter().skip(i.len() / 2).fold((f64::MAX, f64::MIN), |a, &v| (a.0.min(v), a.1.max(v)));
    assert!(hi - lo > 1e-3, "{lo} {hi}");
}

/// Bipolar stepper driven by voltage sources (2.8 V = 1 A) with a full-step table.
#[test]
fn stepper_full_steps() {
    // A+, B+, A-, B-, A+ every 50 ms
    let (a, b) = (
        r#"{"points":[[0,2.8],[0.05,2.8],[0.0501,0],[0.1,0],[0.1001,-2.8],[0.15,-2.8],[0.1501,0],[0.2,0],[0.2001,2.8]]}"#,
        r#"{"points":[[0,0],[0.05,0],[0.0501,2.8],[0.1,2.8],[0.1001,0],[0.15,0],[0.1501,-2.8],[0.2,-2.8],[0.2001,0]]}"#,
    );
    let c = net(&[("VA", "vpwl", &["a", "0"], a), ("VB", "vpwl", &["b", "0"], b), ("M1", "stepper", &["a", "0", "b", "0"], "{}")]);
    let mut l = Live::new(&c).unwrap();
    for (k, want) in [0.0, 1.8, 3.6, 5.4, 7.2].iter().enumerate() {
        let t_end = 0.05 * (k as f64 + 1.0) - 1e-3;
        l.advance(t_end - l.frame().t, 1e9);
        let ang = state(&l, "M1");
        assert!((ang - want).abs() < 0.05, "step {k}: {ang} vs {want}");
    }
}

#[test]
fn stepper_unipolar5_steps() {
    // 28BYJ-48 style: com at 2.8 V; a2 sinks (com -> a2: A+) then b2 sinks (com -> b2: B+): +1.8 deg
    let c = net_var(
        &[
            ("V5", "vdc", &["com", "0"], r#"{"v":2.8}"#),
            ("SA2", "vpwl", &["a2", "0"], r#"{"points":[[0,0],[0.02,0],[0.0201,2.8]]}"#),
            ("SB2", "vpwl", &["b2", "0"], r#"{"points":[[0,2.8],[0.02,2.8],[0.0201,0]]}"#),
            ("RB1", "res", &["b1", "com"], r#"{"r":1e6}"#),
            ("RA1", "res", &["a1", "com"], r#"{"r":1e6}"#),
            ("M1", "stepper", &["com", "a1", "b1", "a2", "b2"], r#"{"steps":200}"#),
        ],
        &[("M1", "unipolar5")],
    );
    let mut l = Live::new(&c).unwrap();
    l.advance(0.019, 1e9);
    assert!(state(&l, "M1").abs() < 0.05, "{}", state(&l, "M1"));
    l.advance(0.05, 1e9);
    let a = state(&l, "M1");
    assert!((a - 1.8).abs() < 0.05, "{a}");
}

#[test]
fn bldc_aligns_and_halls_report_sector() {
    let c = net_var(
        &[
            ("V1", "vdc", &["s", "0"], r#"{"v":1}"#),
            ("RU", "res", &["s", "u"], r#"{"r":0.8}"#),
            ("RV", "res", &["vv", "0"], r#"{"r":1e-3}"#),
            ("RW", "res", &["w", "0"], r#"{"r":1e6}"#),
            ("VH", "vdc", &["hv", "0"], r#"{"v":5}"#),
            ("RA", "res", &["hv", "ha"], r#"{"r":10e3}"#),
            ("RB", "res", &["hv", "hb"], r#"{"r":10e3}"#),
            ("RC", "res", &["hv", "hc"], r#"{"r":10e3}"#),
            ("M1", "bldc", &["u", "vv", "w", "ha", "hb", "hc", "hv", "0"], r#"{"emf":"sine","t_load":1e-3}"#),
        ],
        &[("M1", "hall")],
    );
    let mut l = Live::new(&c).unwrap();
    l.advance(0.5, 1e9);
    let f = l.frame();
    let get = |n: &str| f.node_v[f.net_names.iter().position(|x| x == n).unwrap()] > 2.5;
    let pat = (get("ha"), get("hb"), get("hc"));
    // 1 A u -> v: aligned at theta_e = 150 deg (H = 1,1,0) or 330 deg (0,0,1)
    assert!(pat == (true, true, false) || pat == (false, false, true), "{pat:?}");
    assert!(state(&l, "M1").abs() < 1.0, "still turning: {} rpm", state(&l, "M1"));
}

/// The Hall sensors and their supply load the DC point (only the rotor is held there). The supply draws
/// 5 mA tanh(V / 0.2 V) (motors.rs Bldc): fed from 5 V through 1 kOhm it sits at the root of
/// 5 mA tanh(v / 0.2) = (5 - v) / 1 kOhm, and at angle 0 the open-drain outputs a and b are on (50 Ohm against a
/// 10 kOhm pull-up), c off. Before, the DC point had no supply current (hs at 5 V) and every output off, and the first
/// transient step had to jump there (with a 1 kOhm feed on both supply pins it failed: E_TIMESTEP at t = 0).
#[test]
fn bldc_hall_sensors_load_the_dc_point() {
    let c = net_var(
        &[
            ("V5", "vdc", &["p5", "0"], r#"{"v":5}"#),
            ("RS", "res", &["p5", "hs"], r#"{"r":1000}"#),
            ("RA", "res", &["p5", "ha"], r#"{"r":10e3}"#),
            ("RB", "res", &["p5", "hb"], r#"{"r":10e3}"#),
            ("RC", "res", &["p5", "hc"], r#"{"r":10e3}"#),
            ("RU", "res", &["u", "0"], r#"{"r":1000}"#),
            ("RV", "res", &["vv", "0"], r#"{"r":1000}"#),
            ("RW", "res", &["w", "0"], r#"{"r":1000}"#),
            ("M1", "bldc", &["u", "vv", "w", "ha", "hb", "hc", "hs", "0"], "{}"),
        ],
        &[("M1", "hall")],
    );
    // the supply current i: 5 mA tanh((5 - 1000 i) / 0.2) = i, by bisection
    let (mut lo, mut hi) = (0.0f64, 5e-3f64);
    for _ in 0..200 {
        let i = 0.5 * (lo + hi);
        if 5e-3 * ((5.0 - 1000.0 * i) / 0.2).tanh() > i {
            lo = i;
        } else {
            hi = i;
        }
    }
    let i = 0.5 * (lo + hi);
    let op = analysis::op(&c).unwrap();
    assert!(close(v(&op, "hs"), 5.0 - 1000.0 * i, 1e-6), "hs {} V, want {} V", v(&op, "hs"), 5.0 - 1000.0 * i);
    // the outputs: 10 kOhm from 5 V into 50 Ohm
    let on = 5.0 * 50.0 / (10e3 + 50.0);
    assert!(close(v(&op, "ha"), on, 1e-6) && close(v(&op, "hb"), on, 1e-6), "ha {} hb {} V, want {on} V", v(&op, "ha"), v(&op, "hb"));
    assert!(v(&op, "hc") > 4.99, "hc {} V", v(&op, "hc"));
    // the run starts from that point and goes on
    let mut l = Live::new(&c).unwrap();
    let r = l.advance(1e-3, 1e9);
    assert!(r.diags.iter().all(|d| !d.code.starts_with("E_")), "{:?}", r.diags.iter().map(|d| &d.code).collect::<Vec<_>>());
    assert!(l.frame().t >= 1e-3 * (1.0 - 1e-9), "stopped at {}", l.frame().t);
}

#[test]
fn motor_diags() {
    let r = net_unchecked(&[("V1", "vdc", &["p", "0"], r#"{"v":12}"#), ("M1", "dcmotor", &["p", "0"], r#"{"i_noload":2}"#)]);
    let d = match r {
        Ok(c) => c.diags,
        Err(d) => d,
    };
    assert!(d.iter().any(|d| d.message == "M1 (dcmotor) parameter i_noload = 2 must be below i_stall = 1."), "{d:#?}");
}

/// The ULN2003 + 28BYJ-48 example (examples/power-and-drives/stepper-uln2003.bsc) turns one full step per 5 ms
/// window in wave drive: A1, B1, A2, B2. Output shaft step = 360 / 32 / 63.68 = 0.1767 degrees.
/// `BS_STEPPER_P` (JSON) overrides M1's parameters for tuning.
#[test]
fn stepper_uln2003_example_steps() {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples/power-and-drives/stepper-uln2003.bsc");
    let mut doc: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    if let Ok(extra) = std::env::var("BS_STEPPER_P") {
        let extra: serde_json::Value = serde_json::from_str(&extra).unwrap();
        for p in doc["parts"].as_array_mut().unwrap() {
            if p["id"] == "M1" {
                for (k, v) in extra.as_object().unwrap() {
                    p["p"][k] = v.clone();
                }
            }
        }
    }
    let c = load(&doc.to_string()).unwrap_or_else(|d| panic!("{d:?}"));
    let mut l = Live::new(&c).unwrap();
    let step = 360.0 / 32.0 / 63.68;
    let mut angles = vec![];
    for k in 1..=12 {
        let t_end = 0.005 * k as f64 - 2e-4;
        l.advance(t_end - l.frame().t, 1e9);
        angles.push(state(&l, "M1"));
    }
    // the turning direction follows the wiring order (this one turns backwards): count steps either way
    let sign = if angles.last().copied().unwrap_or(0.0) < 0.0 { -1.0 } else { 1.0 };
    let steps: Vec<f64> = angles.iter().map(|a| (sign * a / step * 100.0).round() / 100.0).collect();
    println!("STEPPER angles in steps at the end of each window: {steps:?}");
    // it starts at phase A1's unstable rest point, so the first windows are unsteady; from the seventh window on it
    // moves exactly one step per window (it rocked in place with the NEMA 17 defaults before 0.4.2)
    for k in 7..steps.len() {
        let d = steps[k] - steps[6];
        assert!((d - (k - 6) as f64).abs() < 0.2, "window {k}: {d} steps after window 6, want {}: {steps:?}", k - 6);
    }
}
