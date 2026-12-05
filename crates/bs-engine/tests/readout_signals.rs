//! Physical quantities of the behavioural parts as signals (`@ID[key]`, crate::readouts): every readout is a series of
//! the transient, the DC sweep and the operating point, with its unit, and measurements read it. Each part type is
//! checked against a hand calculation from its documented equations (docs/DEVICES_EXT.md) and datasheet figures.
mod common;
use bs_engine::analysis;
use bs_engine::measure::{eval, Data, MeasureDef};
use common::*;
use std::f64::consts::PI;

fn measure(w: &bs_engine::Waves, kind: &str, signal: &str) -> (f64, String) {
    let m = MeasureDef { name: "m".into(), kind: kind.into(), signal: signal.into(), ..MeasureDef::default() };
    let r = eval(&m, &Data::Waves(w));
    (r.value.unwrap_or_else(|| panic!("{kind} of {signal}: {:?}", r.note)), r.unit)
}

/// Trapezoidal integral of a series over the run.
fn integral(w: &bs_engine::Waves, name: &str) -> f64 {
    let s = wave(w, name);
    (1..w.t.len()).map(|k| 0.5 * (s[k] + s[k - 1]) * (w.t[k] - w.t[k - 1])).sum()
}

// default brushed motor (A17): 12 V, 3000 rpm no load, 1 A stall, 50 mA no load, tau_mech 50 ms, L 1 mH
const R: f64 = 12.0;
fn w0() -> f64 {
    3000.0 * 2.0 * PI / 60.0
}
fn ke() -> f64 {
    (12.0 - 0.05 * R) / w0()
}

/// 12 V switched onto the motor at 1 ms.
fn motor_step(params: &str, var: &str) -> bs_engine::Circuit {
    let ty = if var.is_empty() { "dcmotor".to_string() } else { format!("dcmotor:{var}") };
    net(&[
        ("V1", "vpulse", &["p", "0"], r#"{"v1":0,"v2":12,"delay":1e-3,"rise":1e-6,"fall":1e-6,"width":10,"period":20}"#),
        ("M1", Box::leak(ty.into_boxed_str()), &["p", "0"], params),
    ])
}

/// A DC motor at rated voltage reaches the documented no-load speed with the time constant from J and b:
/// w(t) = w0 (1 - exp(-t / tau)), tau = J / (b + ke kt / R) = tau_mech. Speed, angle, torque and back-EMF are signals.
#[test]
fn dcmotor_speed_angle_torque_back_emf() {
    let w = analysis::tran(&motor_step("{}", ""), 0.4, 1e-4).unwrap();
    for (n, u) in [("@M1[rpm]", "rpm"), ("@M1[angle]", "°"), ("@M1[torque]", "N·m"), ("@M1[back_emf]", "V"), ("@M1[p_mech]", "W"), ("@M1[eff]", "")] {
        assert_eq!(w.get(n).unwrap_or_else(|| panic!("no {n}")).unit, u, "{n}");
    }
    let tau = 0.05;
    // 63.2 % of the no-load speed one time constant after the step (the 83 us L / R lag shifts it by 0.2 %)
    let f = wave_at(&w, "@M1[rpm]", 1e-3 + tau) / 3000.0;
    assert!((f - (1.0 - (-1f64).exp())).abs() < 0.005, "{f}");
    // the documented no-load speed at the end (1 - exp(-7.98) = 0.99966)
    let end = measure(&w, "final", "@M1[rpm]");
    assert_eq!(end.1, "rpm");
    assert!(close(end.0, 3000.0 * (1.0 - (-(0.399f64) / tau).exp()), 1e-3), "{}", end.0);
    // 10 to 90 % rise of a first-order step: tau ln 9 = 109.9 ms
    let rise = measure(&w, "rise", "@M1[rpm]");
    assert_eq!(rise.1, "s");
    assert!(close(rise.0, tau * 9f64.ln(), 0.01), "{}", rise.0);
    // back-EMF ke w, and at the end V - R i (no di/dt left): 12 - 12 x 0.05 = 11.4 V
    let rpm_end = *wave(&w, "@M1[rpm]").last().unwrap();
    let emf_end = *wave(&w, "@M1[back_emf]").last().unwrap();
    assert!(close(emf_end, ke() * rpm_end * 2.0 * PI / 60.0, 1e-9), "{emf_end}");
    let i_end = *wave(&w, "I(M1)").last().unwrap();
    assert!(close(emf_end, 12.0 - R * i_end, 1e-4), "{emf_end} vs {}", 12.0 - R * i_end);
    assert!(close(emf_end, 11.4, 2e-3), "{emf_end}");
    // the angle is the integral of the speed: 6 deg/s per rpm; by hand 18000 (t - td - tau (1 - exp(-(t - td) / tau)))
    let ang = *wave(&w, "@M1[angle]").last().unwrap();
    assert!(close(ang, 6.0 * integral(&w, "@M1[rpm]"), 1e-6), "{ang} vs {}", 6.0 * integral(&w, "@M1[rpm]"));
    let by_hand = 18000.0 * (0.399 - tau * (1.0 - (-(0.399f64) / tau).exp()));
    assert!(close(ang, by_hand, 2e-3), "{ang} vs {by_hand}");
    // torque on the shaft = J dw/dt while it runs up with no load: (b + ke^2 / R) w0 exp(-1) at t = tau
    let b = ke() * 0.05 / w0();
    let t_tau = wave_at(&w, "@M1[torque]", 1e-3 + tau);
    let want = (b + ke() * ke() / R) * w0() * (-1f64).exp();
    assert!(close(t_tau, want, 0.01), "{t_tau} vs {want}");
    // a gear motor: output speed and angle divided by the ratio
    let g = analysis::tran(&motor_step(r#"{"gear":30}"#, "gear"), 0.4, 1e-4).unwrap();
    assert!(close(*wave(&g, "@M1[rpm]").last().unwrap(), rpm_end / 30.0, 1e-9));
    assert!(close(*wave(&g, "@M1[angle]").last().unwrap(), ang / 30.0, 1e-6));
    // with commutation ripple the angle is the rotor's own theta unknown: the same integral of the speed
    let r = analysis::tran(&motor_step(r#"{"ripple":0.1}"#, ""), 0.2, 2e-5).unwrap();
    let ar = *wave(&r, "@M1[angle]").last().unwrap();
    assert!(close(ar, 6.0 * integral(&r, "@M1[rpm]"), 1e-3), "{ar} vs {}", 6.0 * integral(&r, "@M1[rpm]"));
}

/// The operating point and a DC sweep carry the readouts too: the motor at 6 V turns at half its no-load speed.
#[test]
fn dcmotor_readouts_at_op_and_dc_sweep() {
    let c = net(&[("V1", "vdc", &["p", "0"], r#"{"v":12}"#), ("M1", "dcmotor", &["p", "0"], "{}")]);
    let op = analysis::op(&c).unwrap();
    let rpm = op.readouts.iter().find(|r| r.name == "@M1[rpm]").unwrap();
    assert!(close(rpm.value, 3000.0, 1e-6), "{}", rpm.value);
    let m = MeasureDef { name: "n".into(), kind: "value".into(), signal: "@M1[rpm]".into(), ..MeasureDef::default() };
    let r = eval(&m, &Data::Op(&op));
    assert!(close(r.value.unwrap(), 3000.0, 1e-6) && r.unit == "rpm", "{r:?}");
    let w = analysis::dc_sweep(&c, "V1", 0.0, 12.0, 6.0).unwrap();
    let s = wave(&w, "@M1[rpm]");
    assert!(close(s[1], 1500.0, 1e-6) && close(s[2], 3000.0, 1e-6), "{s:?}");
}

/// Relay (A1): the armature follows the coil current with the documented pick-up and drop-out. A coil voltage ramped
/// slowly up to 6 V and back: the relay operates at vpick = 0.75 vcoil = 3.75 V (plus the 4 ms armature travel
/// t_op - t_rise) and releases at vdrop = 0.1 vcoil = 0.5 V (NO opens 0.05 t_rel later); i_coil is V / rcoil.
#[test]
fn relay_pick_up_drop_out_as_signals() {
    let c = net(&[
        ("VC", "vpwl", &["c", "0"], r#"{"points":[[0,0],[1,6],[2,0]]}"#),
        ("K1", "relay:spst_no", &["c", "0", "s", "o"], r#"{"vcoil":5,"rcoil":70}"#),
        ("VS", "vdc", &["s", "0"], r#"{"v":1}"#),
        ("RL", "res", &["o", "0"], r#"{"r":1000}"#),
    ]);
    let w = analysis::tran(&c, 2.0, 2e-4).unwrap();
    assert_eq!(w.get("@K1[i_coil]").unwrap().unit, "A");
    let up = rising_crossings(&w, "@K1[state]", 0.5);
    assert_eq!(up.len(), 1, "{up:?}");
    // 3.75 V on the ramp at 0.625 s; the coil current lags a ramp by L / R (0.05 H / 70 ohm open, 1.5 x that closed);
    // then the travel t_op - t_rise = 5 ms - (L/R) ln(5 / 1.25) = 5 - 0.99 ms
    let (tau_o, tau_c) = (0.05 / 70.0, 0.075 / 70.0);
    let t_up = 5e-3 - tau_o * (5.0f64 / 1.25).ln();
    assert!((up[0] - (0.625 + tau_o + t_up)).abs() < 2e-4, "operate at {} vs {}", up[0], 0.625 + tau_o + t_up);
    // the NO contact carries the load current while the relay is operated
    assert!(close_rel(wave_at(&w, "I(RL)", 1.0), 1e-3, 1e-3), "{}", wave_at(&w, "I(RL)", 1.0));
    let s = wave(&w, "@K1[state]");
    let down = (1..s.len()).find(|&k| w.t[k] > 1.0 && s[k - 1] > 0.5 && s[k] < 0.5).map(|k| w.t[k]).unwrap();
    // 0.5 V at 2 - 0.5 / 6 s (the current L / R later), and a form A relay opens its NO contact t_rel = 3 ms after
    let want = 2.0 - 0.5 / 6.0 + tau_c + 3e-3;
    assert!((down - want).abs() < 2e-4, "release at {down} vs {want}");
    // the coil current is the coil voltage over rcoil (L / R = 0.7 ms against a 1 s ramp)
    assert!(close(wave_at(&w, "@K1[i_coil]", 0.5), 3.0 / 70.0, 2e-3), "{}", wave_at(&w, "@K1[i_coil]", 0.5));
    // the armature position runs from 0 to 1
    let a = wave(&w, "@K1[a]");
    assert!(a.iter().all(|&x| (0.0..=1.0).contains(&x)) && close(wave_at(&w, "@K1[a]", 1.0), 1.0, 1e-9));
}

/// Stepper (A18): one full step is 360 / steps = 1.8 degrees, the `step` count follows, and the `torque` signal is the
/// torque that turns the rotor: J dw/dt = T - b w while it swings into a step (no load), with
/// T = kt (-iA sin te + iB cos te), kt = t_hold / (sqrt 2 i_rated) (two phases at the rated current hold t_hold at the
/// best angle).
#[test]
fn stepper_angle_step_and_torque_signals() {
    let (a, b) = (
        r#"{"points":[[0,2.8],[0.05,2.8],[0.0501,0],[0.1,0],[0.1001,-2.8],[0.15,-2.8]]}"#,
        r#"{"points":[[0,0],[0.05,0],[0.0501,2.8],[0.1,2.8],[0.1001,0],[0.15,0]]}"#,
    );
    let c = net(&[("VA", "vpwl", &["a", "0"], a), ("VB", "vpwl", &["b", "0"], b), ("M1", "stepper", &["a", "0", "b", "0"], r#"{"t_detent":0}"#)]);
    let w = analysis::tran(&c, 0.15, 5e-5).unwrap();
    for (t, deg, step) in [(0.049, 0.0, 0.0), (0.099, 1.8, 1.0), (0.149, 3.6, 2.0)] {
        assert!((wave_at(&w, "@M1[angle]", t) - deg).abs() < 0.02, "angle at {t}: {}", wave_at(&w, "@M1[angle]", t));
        assert_eq!(wave_at(&w, "@M1[step]", t).round(), step);
    }
    let kt = 0.4 / (2f64.sqrt() * 1.0);
    let (j, bb, nr) = (5.4e-6, 1e-4, 50.0);
    let (ia, ib, th, rpm, tq) = (wave(&w, "I(M1.a+)"), wave(&w, "I(M1.b+)"), wave(&w, "@M1[angle]"), wave(&w, "@M1[rpm]"), wave(&w, "@M1[torque]"));
    let mut checked = 0;
    for k in 1..w.t.len() - 1 {
        let te = nr * th[k].to_radians();
        let want = kt * (-ia[k] * te.sin() + ib[k] * te.cos());
        assert!((tq[k] - want).abs() <= 1e-9 + 1e-6 * want.abs(), "torque at {}: {} vs {want}", w.t[k], tq[k]);
        // while it swings into the new step: J dw/dt = T - b w (central difference of the speed)
        if w.t[k] > 0.0502 && w.t[k] < 0.06 {
            let wv = |i: usize| rpm[i] * 2.0 * PI / 60.0;
            let dw = (wv(k + 1) - wv(k - 1)) / (w.t[k + 1] - w.t[k - 1]);
            if dw.abs() > 1.0 {
                assert!(close(j * dw, tq[k] - bb * wv(k), 0.05), "J dw/dt {} vs T - b w {} at {}", j * dw, tq[k] - bb * wv(k), w.t[k]);
                checked += 1;
            }
        }
    }
    assert!(checked > 20, "{checked}");
}

/// Solenoid (A21): the plunger travel `x` (mm) goes from 0 to the stroke after the coil is switched on, the state turns
/// 1 at half stroke, and the pull is 1/2 i^2 dL/dx.
#[test]
fn solenoid_travel_force_and_state() {
    let c = net(&[
        ("V1", "vpulse", &["p", "0"], r#"{"v1":0,"v2":12,"delay":1e-3,"rise":1e-6,"fall":1e-6,"width":1,"period":2}"#),
        ("L1", "solenoid", &["p", "0"], "{}"),
    ]);
    let w = analysis::tran(&c, 0.05, 2e-5).unwrap();
    assert_eq!(w.get("@L1[x]").unwrap().unit, "mm");
    assert_eq!(w.get("@L1[force]").unwrap().unit, "N");
    assert!(close(*wave(&w, "@L1[x]").last().unwrap(), 5.0, 1e-9));
    assert_eq!(*wave(&w, "@L1[state]").last().unwrap(), 1.0);
    let dl = (60e-3 - 20e-3) / 5e-3;
    let k = w.t.len() / 2;
    let i = wave(&w, "I(L1)")[k];
    assert!(close(wave(&w, "@L1[force]")[k], 0.5 * i * i * dl, 1e-9));
    // at rest pulled in: i = 12 / 24 = 0.5 A, F = 0.5 x 0.25 x 8 = 1 N
    assert!(close(*wave(&w, "@L1[force]").last().unwrap(), 1.0, 1e-3), "{}", wave(&w, "@L1[force]").last().unwrap());
    let t_in = rising_crossings(&w, "@L1[x]", 4.999).first().copied().unwrap_or(f64::NAN);
    eprintln!("solenoid pulled in {} ms after the step (t_move 10 ms)", (t_in - 1e-3) * 1e3);
}

/// Servo (A19): 2 ms pulses at 50 Hz set the target to the full range (180 degrees); the horn moves there from 90
/// degrees at up to `speed` = 600 deg/s at 5 V (0.1 s / 60 degrees) and stays.
#[test]
fn servo_angle_follows_the_pulse_width() {
    let c = net(&[
        ("V5", "vdc", &["v", "0"], r#"{"v":5}"#),
        ("VP", "vpulse", &["s", "0"], r#"{"v1":0,"v2":5,"delay":0,"rise":1e-6,"fall":1e-6,"width":2e-3,"period":20e-3}"#),
        ("S1", "servo", &["s", "v", "0"], "{}"),
    ]);
    let w = analysis::tran(&c, 0.4, 1e-4).unwrap();
    assert_eq!(w.get("@S1[angle]").unwrap().unit, "°");
    // (the measured width is 2 ms plus 1.4 us of the 1 us edges above the 1.5 V threshold: 180.25 degrees)
    let tg = wave_at(&w, "@S1[target]", 0.1);
    assert!(close(tg, 180.0 * (2.0014e-3 - 1e-3) / 1e-3, 1e-4), "{tg}");
    assert!(close(*wave(&w, "@S1[angle]").last().unwrap(), tg, 1e-6), "{}", wave(&w, "@S1[angle]").last().unwrap());
    // full speed between 100 and 160 degrees: 600 deg/s
    let t1 = rising_crossings(&w, "@S1[angle]", 100.0)[0];
    let t2 = rising_crossings(&w, "@S1[angle]", 160.0)[0];
    assert!(close(60.0 / (t2 - t1), 600.0, 0.02), "{} deg/s", 60.0 / (t2 - t1));
}

/// NTC thermistor (A10): `T` and `r` are signals; r follows the beta law R25 exp(B (1/T - 1/T25)) of the signal T, and a
/// 1 mA current heats it to the steady rise P / delta (2 mW/K) with the time constant tau = 10 s.
#[test]
fn ntc_temperature_and_resistance_signals() {
    let c = net(&[("I1", "idc", &["a", "0"], r#"{"i":1e-3}"#), ("TH1", "ntc", &["a", "0"], "{}")]);
    let w = analysis::tran(&c, 100.0, 0.05).unwrap();
    assert_eq!(w.get("@TH1[T]").unwrap().unit, "°C");
    assert_eq!(w.get("@TH1[r]").unwrap().unit, "Ω");
    let (t, r, v) = (wave(&w, "@TH1[T]"), wave(&w, "@TH1[r]"), wave(&w, "V(a)"));
    for k in [1, w.t.len() / 3, w.t.len() - 1] {
        let tk = t[k] + 273.15;
        let want = 10e3 * (3950.0 * (1.0 / tk - 1.0 / 298.15)).exp();
        assert!(close(r[k], want, 1e-9), "r {} vs {want}", r[k]);
        assert!(close(v[k] / 1e-3, r[k], 1e-6), "V / I {} vs r {}", v[k] / 1e-3, r[k]);
    }
    // steady state (10 time constants): T - 25 = I^2 R(T) / delta
    let tf = *t.last().unwrap();
    let rf = *r.last().unwrap();
    assert!(close(tf - 25.0, 1e-6 * rf / 2e-3, 1e-3), "rise {} vs {}", tf - 25.0, 1e-6 * rf / 2e-3);
    assert!(tf > 28.0 && tf < 30.0, "{tf}");
}

/// Speaker (A23): at its resonance fs a Thiele-Small driver is resistive, Zmax = Re (1 + Qms / Qes) = 6.4 x 4.75 =
/// 30.4 ohm; 2 V amplitude at 150 Hz takes 2^2 / (2 x 30.4) = 65.8 mW, which the `p` signal reads.
#[test]
fn speaker_power_at_resonance() {
    let c = net(&[("V1", "vsin", &["p", "0"], r#"{"amp":2,"freq":150}"#), ("SP1", "speaker", &["p", "0"], "{}")]);
    let w = analysis::tran(&c, 0.5, 2e-5).unwrap();
    assert_eq!(w.get("@SP1[p]").unwrap().unit, "W");
    let p = *wave(&w, "@SP1[p]").last().unwrap();
    let want = 4.0 / (2.0 * 6.4 * (1.0 + 3.0 / 0.8));
    // (the readout is the input power through a 20 ms average: a little ripple at 2 x 150 Hz is left)
    assert!(close(p, want, 0.03), "{p} vs {want}");
    let (v, i) = (wave(&w, "V(p)"), wave(&w, "I(SP1)"));
    let mut acc = 0.0;
    for k in 1..w.t.len() {
        if w.t[k] > 0.5 - 10.0 / 150.0 {
            acc += 0.5 * (v[k] * i[k] + v[k - 1] * i[k - 1]) * (w.t[k] - w.t[k - 1]);
        }
    }
    let vi = acc / (10.0 / 150.0);
    assert!(close(vi, want, 0.01), "{vi} vs {want}");
}

/// Fan (A17, owner decision 28 Nov): a fan's no-load current is its rated current with the blades on, so the whole
/// torque kt i_noload at w0 is the air load (kt i_noload) (w / w0)^2 and there is no viscous friction on top: at v_rated
/// it runs exactly rpm_noload at exactly i_noload (before: 2863 rpm at 93.3 mA for the default 3000 rpm, 50 mA).
#[test]
fn fan_runs_its_rated_speed_at_its_rated_current() {
    for (p, v, rpm, inl) in [("{}", 12.0, 3000.0, 0.05), (r#"{"v_rated":5,"rpm_noload":8000,"i_noload":0.1,"i_stall":0.5}"#, 5.0, 8000.0, 0.1)] {
        let c = net_var(&[("V1", "vdc", &["p", "0"], &format!(r#"{{"v":{v}}}"#)), ("M1", "dcmotor", &["p", "0"], p)], &[("M1", "fan")]);
        let op = analysis::op(&c).unwrap();
        let i = op.pin_i[op.part_ids.iter().position(|x| x == "M1").unwrap()][0];
        let r = op.readouts.iter().find(|r| r.name == "@M1[rpm]").unwrap().value;
        assert!(close(i, inl, 1e-9), "{p}: {i} A vs {inl}");
        assert!(close(r, rpm, 1e-9), "{p}: {r} rpm vs {rpm}");
    }
    // and it gets there in a transient from rest (12 V switched on at 1 ms)
    let w = analysis::tran(&motor_step("{}", "fan"), 1.0, 2e-4).unwrap();
    assert!(close(*wave(&w, "@M1[rpm]").last().unwrap(), 3000.0, 1e-4), "{}", wave(&w, "@M1[rpm]").last().unwrap());
    assert!(close(*wave(&w, "I(M1)").last().unwrap(), 0.05, 1e-3), "{}", wave(&w, "I(M1)").last().unwrap());
}

/// Solenoid (A21, owner decision 28 Nov): `t_move` is the plunger's travel time at v_rated, from the moment it starts to
/// move (the coil current reaching i_pull) to full stroke; the mass is solved for it (the current dips while the plunger
/// moves, which a constant-force estimate missed: 11.6 ms for t_move = 10 ms before). Default and two other values.
#[test]
fn solenoid_travel_takes_t_move() {
    for t_move in [10e-3, 4e-3, 30e-3] {
        let c = net(&[
            ("V1", "vpulse", &["p", "0"], r#"{"v1":0,"v2":12,"delay":1e-3,"rise":1e-7,"fall":1e-7,"width":1,"period":2}"#),
            ("L1", "solenoid", &["p", "0"], &format!(r#"{{"t_move":{t_move}}}"#)),
        ]);
        let w = analysis::tran(&c, 1e-3 + 3.0 * t_move, t_move / 400.0).unwrap();
        let x = wave(&w, "@L1[x]");
        let k0 = x.iter().position(|&v| v > 0.0).unwrap();
        let t0 = w.t[k0 - 1];
        let t1 = rising_crossings(&w, "@L1[x]", 5.0 - 1e-9).first().copied().unwrap();
        // the start is the coil current reaching i_pull = 0.7 x 12 / 24 = 0.35 A: (L / R) ln(1 / 0.3) after the step
        assert!((t0 - (1e-3 + 20e-3 / 24.0 * (1.0f64 / 0.3).ln())).abs() < t_move / 200.0 + 2e-6, "start {t0}");
        let travel = t1 - t0;
        assert!(close(travel, t_move, 0.01), "t_move {t_move}: travel {travel}");
    }
}

/// BLDC (A20, owner decision 28 Nov): kv is the no-load speed per volt of line-to-line back-EMF (peak). Generator check:
/// the motor pulled to 750 rpm by a 50 Hz sine drive (8 poles), then disconnected, shows a line-to-line peak of
/// 750 / kv volts at its terminals, for both back-EMF shapes.
#[test]
fn bldc_kv_is_rpm_per_volt_line_to_line() {
    for emf in ["sine", "trap"] {
        let c = net(&[
            ("VU", "vsin", &["su", "0"], r#"{"amp":8,"freq":50,"phase":0}"#),
            ("VV", "vsin", &["sv", "0"], r#"{"amp":8,"freq":50,"phase":-120}"#),
            ("VW", "vsin", &["sw", "0"], r#"{"amp":8,"freq":50,"phase":-240}"#),
            ("VG", "vpulse", &["g", "0"], r#"{"v1":1,"v2":0,"delay":0.3,"rise":1e-6,"fall":1e-6,"width":1,"period":2}"#),
            ("SU", "vswitch", &["su", "u", "g", "0"], r#"{"ron":1e-3,"roff":1e9}"#),
            ("SV", "vswitch", &["sv", "v", "g", "0"], r#"{"ron":1e-3,"roff":1e9}"#),
            ("SW", "vswitch", &["sw", "w", "g", "0"], r#"{"ron":1e-3,"roff":1e9}"#),
            ("RU", "res", &["u", "0"], r#"{"r":1e7}"#),
            ("M1", "bldc", &["u", "v", "w"], &format!(r#"{{"kv":200,"r_phase":2,"l_phase":0.001,"poles":8,"j":2e-6,"emf":"{emf}"}}"#)),
        ]);
        // (Gear: the switches cut 1.5 A out of the windings, which leaves the trapezoidal rule's inductor voltage
        // alternating step by step by about 1.5 V around the true terminal voltage)
        let o = analysis::SimOptions { method: analysis::Method::Gear, ..analysis::SimOptions::default() };
        let w = analysis::tran_with(&c, 0.33, 2e-5, &o).unwrap();
        let (u, v) = (wave(&w, "V(u)"), wave(&w, "V(v)"));
        // the line-to-line peak in one electrical period, against the speed at that moment (a trapezoidal motor on a
        // sine drive hunts a little around 750 rpm)
        let (kp, peak) = (0..w.t.len()).filter(|&k| w.t[k] > 0.305 && w.t[k] < 0.325).map(|k| (k, (u[k] - v[k]).abs())).fold((0, 0.0), |a, x| if x.1 > a.1 { x } else { a });
        let rpm = wave(&w, "@M1[rpm]")[kp].abs();
        assert!(close(rpm, 750.0, 0.1), "{emf}: {rpm} rpm");
        assert!(close(peak, rpm / 200.0, 0.01), "{emf}: line-to-line peak {peak} V at {rpm} rpm, kv 200: {} V", rpm / 200.0);
    }
}

/// BLDC on a bus (A20): a 1000 kv motor driven six-step (180 degree, each phase at the bus or 0 V as its Hall sensor
/// says) from 10 V runs at about kv x V_bus = 10 000 rpm with no load. The square drive's line-to-line voltage has a
/// fundamental of 2 sqrt(3) / pi x 10 = 11.0 V peak, so it settles between 10 000 and 11 000 rpm.
#[test]
fn bldc_six_step_from_a_bus_runs_kv_times_volts() {
    for emf in ["trap", "sine"] {
        let c = net_var(
            &[
                ("V5", "vdc", &["h5", "0"], r#"{"v":5}"#),
                ("RA", "res", &["h5", "ha"], r#"{"r":10e3}"#),
                ("RB", "res", &["h5", "hb"], r#"{"r":10e3}"#),
                ("RC", "res", &["h5", "hc"], r#"{"r":10e3}"#),
                ("EU", "vcvs", &["u", "0", "ha", "0"], r#"{"gain":2}"#),
                ("EV", "vcvs", &["v", "0", "hb", "0"], r#"{"gain":2}"#),
                ("EW", "vcvs", &["w", "0", "hc", "0"], r#"{"gain":2}"#),
                ("M1", "bldc", &["u", "v", "w", "ha", "hb", "hc", "h5", "0"], &format!(r#"{{"emf":"{emf}"}}"#)),
            ],
            &[("M1", "hall")],
        );
        let w = analysis::tran(&c, 0.1, 5e-6).unwrap();
        let rpm = avg_between(&w, "@M1[rpm]", 0.08, 0.1).abs();
        eprintln!("six-step {emf}: {rpm} rpm");
        assert!(rpm > 9500.0 && rpm < 11500.0, "{emf}: {rpm} rpm");
    }
}
