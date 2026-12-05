//! solenoid, servo, encoder (DEVICES_EXT A21, A19, A5).
mod common;
use bs_engine::analysis;
use bs_engine::*;
use common::*;

fn state(l: &Live, id: &str) -> f64 {
    l.frame().state[l.circuit().part_index(id).unwrap()]
}
fn node(l: &Live, n: &str) -> f64 {
    let f = l.frame();
    f.node_v[f.net_names.iter().position(|x| x == n).unwrap()]
}

#[test]
fn solenoid_pulls_in_with_current_dip_and_releases() {
    let c = net(&[
        ("V1", "vpwl", &["p", "0"], r#"{"points":[[0,0],[1e-3,0],[1.001e-3,12],[0.1,12],[0.100001,0]]}"#),
        ("L1", "solenoid", &["p", "0"], "{}"),
    ]);
    let w = analysis::tran(&c, 0.2, 2e-5).unwrap();
    let i = wave(&w, "I(L1)");
    // the current rises with tau = l_out / r, dips while the plunger moves (L rises), then reaches v/r
    let k_peak = (1..i.len() - 1).find(|&k| w.t[k] > 2e-3 && w.t[k] < 0.09 && i[k] > i[k - 1] && i[k] > i[k + 1] && i[k] > 0.3).expect("current dip");
    let i_peak = i[k_peak];
    let i_min = i[k_peak..].iter().take_while(|_| true).cloned().fold(f64::MAX, f64::min);
    assert!(i_peak > 0.35 && i_min < i_peak, "{i_peak} {i_min}");
    assert!(close(wave_at(&w, "I(L1)", 0.099), 0.5, 1e-3));
    // live: in at the operating point with 12 V, out after the supply drops
    let c = net(&[("V1", "vdc", &["p", "0"], r#"{"v":12}"#), ("L1", "solenoid", &["p", "0"], "{}")]);
    let mut l = Live::new(&c).unwrap();
    assert!(close(state(&l, "L1"), 5.0, 1e-9));
    l.set_param("V1", "v", 2.0).unwrap();
    l.advance(0.1, 1e9);
    assert!(state(&l, "L1") < 1e-9, "{}", state(&l, "L1"));
    // 5 V: 0.21 A, below i_pull (0.35 A) but above i_release (0.15 A): stays where it is (hysteresis)
    let c = net(&[("V1", "vdc", &["p", "0"], r#"{"v":12}"#), ("L1", "solenoid", &["p", "0"], "{}")]);
    let mut l = Live::new(&c).unwrap();
    l.set_param("V1", "v", 5.0).unwrap();
    l.advance(0.1, 1e9);
    assert!(close(state(&l, "L1"), 5.0, 1e-9), "{}", state(&l, "L1"));
}

fn servo(pw: f64, variant: &str) -> Circuit {
    let sp = format!(r#"{{"v1":0,"v2":5,"delay":0,"rise":1e-6,"fall":1e-6,"width":{pw},"period":20e-3}}"#);
    net_var(
        &[("VS", "vpulse", &["sig", "0"], &sp), ("V5", "vdc", &["vcc", "0"], r#"{"v":5}"#), ("M1", "servo", &["sig", "vcc", "0"], "{}")],
        &[("M1", variant)],
    )
}

#[test]
fn servo_follows_pulse_width() {
    // 2 ms -> 180 deg from the 90 deg start at 600 deg/s (slower over the last 10 deg)
    let mut l = Live::new(&servo(2e-3, "analog")).unwrap();
    l.advance(0.1, 1e9);
    let a = state(&l, "M1");
    assert!(a > 120.0 && a < 150.0, "{a}");
    l.advance(0.4, 1e9);
    assert!((state(&l, "M1") - 180.0).abs() < 0.5, "{}", state(&l, "M1"));
    // 1 ms -> 0 deg
    let mut l = Live::new(&servo(1e-3, "digital")).unwrap();
    l.advance(0.5, 1e9);
    assert!(state(&l, "M1").abs() < 0.5, "{}", state(&l, "M1"));
    // continuous: 1.75 ms -> half speed forward (300 deg/s)
    let mut l = Live::new(&servo(1.75e-3, "continuous")).unwrap();
    l.advance(0.1, 1e9);
    let a0 = state(&l, "M1");
    l.advance(0.2, 1e9);
    let rate = (state(&l, "M1") - a0) / 0.2;
    assert!((rate - 300.0).abs() < 10.0, "{rate}");
}

#[test]
fn servo_supply_current_while_moving() {
    let c = servo(2e-3, "analog");
    let w = analysis::tran(&c, 0.4, 1e-4).unwrap();
    // moving: i_idle + i_stall; settled: i_idle
    let i_move = wave_at(&w, "I(M1.vcc)", 0.05);
    let i_end = wave_at(&w, "I(M1.vcc)", 0.39);
    assert!(close(i_move, 0.806, 1e-2), "{i_move}");
    assert!(close_rel(i_end, 6e-3, 0.05), "{i_end}");
}

#[test]
fn encoder_quadrature_order_and_rpm() {
    let c = net(&[
        ("V1", "vdc", &["v", "0"], r#"{"v":5}"#),
        ("RA", "res", &["v", "a"], r#"{"r":10e3}"#),
        ("RB", "res", &["v", "b"], r#"{"r":10e3}"#),
        ("E1", "encoder", &["a", "0", "b"], "{}"),
    ]);
    let mut l = Live::new(&c).unwrap();
    l.advance(1e-3, 1e9);
    assert!(node(&l, "a") > 4.9 && node(&l, "b") > 4.9, "detent: both open");
    // one click CW over 20 ms: A closes at 5 ms, B at 10 ms, A opens at 15 ms, B at 20 ms
    l.set_param("E1", "pos", 1.0).unwrap();
    let mut seq = Vec::new();
    let (mut la, mut lb) = (true, true);
    for _ in 0..300 {
        l.advance(1e-4, 1e9);
        let (a, b) = (node(&l, "a") > 2.5, node(&l, "b") > 2.5);
        if a != la {
            seq.push(('A', a, l.frame().t));
            la = a;
        }
        if b != lb {
            seq.push(('B', b, l.frame().t));
            lb = b;
        }
    }
    let kinds: Vec<(char, bool)> = seq.iter().map(|s| (s.0, s.1)).collect();
    assert_eq!(kinds, vec![('A', false), ('B', false), ('A', true), ('B', true)], "{seq:?}");
    let t0 = seq[0].2;
    assert!((seq[1].2 - t0 - 5e-3).abs() < 2e-4 && (seq[3].2 - t0 - 15e-3).abs() < 2e-4, "{seq:?}");
    // continuous 60 rpm with 20 ppr: 20 A pulses per second
    let c = net(&[
        ("V1", "vdc", &["v", "0"], r#"{"v":5}"#),
        ("RA", "res", &["v", "a"], r#"{"r":10e3}"#),
        ("RB", "res", &["v", "b"], r#"{"r":10e3}"#),
        ("E1", "encoder", &["a", "0", "b"], r#"{"rpm":60}"#),
    ]);
    let w = analysis::tran(&c, 1.0, 1e-3).unwrap();
    let falls = rising_crossings(&w, "V(a)", 2.5).len();
    assert!((falls as i32 - 20).abs() <= 1, "{falls}");
    // a spin rate no shaft reaches is rejected: 1e12 rpm schedules billions of quadrature edges
    // (a multi-gigabyte allocation)
    let r = net_unchecked(&[
        ("V1", "vdc", &["v", "0"], r#"{"v":5}"#),
        ("RA", "res", &["v", "a"], r#"{"r":10e3}"#),
        ("RB", "res", &["v", "b"], r#"{"r":10e3}"#),
        ("E1", "encoder", &["a", "0", "b"], r#"{"rpm":1e12}"#),
    ]);
    let ds = match r {
        Ok(c) => c.diags,
        Err(d) => d,
    };
    assert!(ds.iter().any(|d| d.message.contains("rpm")), "rpm = 1e12 must be rejected: {ds:?}");
}

#[test]
fn servo_easing_into_target_keeps_the_live_step() {
    // the horn closing in on its target used to report a discrete change on every step, which pinned the
    // live step at the 1 ns event size (servo-pwm-sweep: ~650 k steps for 40 ms of the sweep)
    let p = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples/power-and-drives/servo-pwm-sweep.bsc");
    let c = load_path(&p).unwrap();
    let mut l = Live::new(&c).unwrap();
    let mut steps = 0u64;
    while l.frame().t < 0.4 {
        steps += l.advance(2e-3, 1e9).steps as u64;
    }
    assert!(steps < 80_000, "{steps} steps for 0.4 s at dt 10 us");
    let a = state(&l, "M1");
    assert!(a > 20.0 && a < 180.0, "the horn follows the sweep: {a}");
}
