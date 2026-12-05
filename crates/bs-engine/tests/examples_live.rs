//! Example circuits run in the live engine (same path as the WASM live view).
use bs_engine::*;

fn run_live(path: &str, sim_s: f64) {
    let p = format!("{}/../../examples/{}", env!("CARGO_MANIFEST_DIR"), path);
    // a missing example must fail: returning here made every caller pass without running anything
    let txt = std::fs::read_to_string(&p).unwrap_or_else(|e| panic!("{path}: cannot read {p}: {e}"));
    let c = load(&txt).unwrap_or_else(|d| panic!("{path}: {d:#?}"));
    let mut l = Live::new(&c).unwrap_or_else(|d| panic!("{path}: {d:#?}"));
    // wasm: exact step budget per call
    l.set_steps_per_ms(1.0);
    let mut t = 0.0;
    for _ in 0..2000 {
        let r = l.advance(sim_s / 200.0, 200.0);
        assert!(!r.stopped, "{path}: {:#?}", r.diags);
        t = r.t;
        if t >= sim_s {
            break;
        }
    }
    assert!(t > 0.0);
}

#[test]
fn linear_cccv_charger_live() {
    run_live("batteries-and-charging/linear-cccv-charger.bsc", 5e-3);
}

/// Logic outputs straight into resistor + LED (fsm blocks) and the DTL NAND gate: they stopped at t = 0
/// with E_TIMESTEP / E_SINGULAR when the transient Newton halved a junction's updates from iteration 8
/// on while it was still walking up to its knee, and the fsm outputs sat at 0 V for the operating point
#[test]
fn fsm_led_examples_live() {
    for (path, sim_s) in [
        ("mixed-signal/fsm-traffic-light.bsc", 0.12),
        ("state-machines/knight-rider-scanner.bsc", 0.024),
        ("state-machines/led-dice-fsm.bsc", 0.03),
        ("state-machines/pedestrian-crossing-controller.bsc", 0.03),
        ("state-machines/turnstile-controller.bsc", 0.03),
        ("state-machines/two-way-traffic-light.bsc", 0.024),
        ("logic-families/dtl-nand-gate.bsc", 0.002),
    ] {
        run_live(path, sim_s);
    }
}

#[test]
fn fast_step_into_led_converges() {
    // 0 -> 5 V in 1 ps through 380 Ohm into an LED (no junction charge): the anode walks 0 -> 1.9 V
    // under pnjlim in more than 8 iterations, the same at every h
    let c = load(
        r#"{"bsc":1,"parts":[{"id":"V1","type":"vpwl","pins":[[0,0],[0,10]],"p":{"points":[[0,0],[1e-6,0],[1.000000000001e-6,5],[1,5]]}},
      {"id":"R1","type":"res","pins":[[0,0],[10,0]],"p":{"r":380}},{"id":"D1","type":"led","pins":[[10,0],[10,10]],"p":{"color":"red"}},
      {"id":"G","type":"gnd","pins":[[0,10]]}],"wires":[[0,10,10,10]],"labels":[{"name":"A","at":[10,0]}]}"#,
    )
    .unwrap();
    let w = analysis::tran(&c, 1e-4, 1e-6).unwrap_or_else(|d| panic!("{}", d[0].message));
    let a = *w.get("V(A)").unwrap().values.last().unwrap();
    assert!((1.7..2.2).contains(&a), "LED anode {a}");
    // an fsm whose initial state drives its output high: the operating point already has the LED on
    let c = load(
        r#"{"bsc":1,"parts":[{"id":"U1","type":"fsm","pins":[[0,0],[0,10]],"p":{"inputs":0,"outputs":1,"states":[{"name":"a","out":[1]}],"transitions":[]}},
      {"id":"R1","type":"res","pins":[[0,0],[10,0]],"p":{"r":330}},{"id":"D1","type":"led","pins":[[10,0],[10,10]],"p":{"color":"red"}},
      {"id":"G","type":"gnd","pins":[[0,10]]}],"wires":[[0,10,10,10]],"labels":[{"name":"A","at":[10,0]}]}"#,
    )
    .unwrap();
    let op = analysis::op(&c).unwrap_or_else(|d| panic!("{}", d[0].message));
    let a = op.node_v[op.net_names.iter().position(|n| n == "A").unwrap()];
    assert!((1.7..2.2).contains(&a), "operating point LED anode {a}");
}

#[test]
fn bridge_ldo_ac_zero_is_symmetry_not_a_stamp() {
    let txt = std::fs::read_to_string(format!("{}/tests/circuits/bridge_ldo.bsc", env!("CARGO_MANIFEST_DIR"))).unwrap();
    let c = load(&txt).unwrap();
    let src = c.parts.iter().find(|p| p.kind == "vsin").unwrap().id.clone();
    let r = analysis::ac(&c, &src, 10.0, 1e5, 5).unwrap();
    // the AC source floats across a balanced bridge at its zero-bias (t = 0) operating point:
    // both inputs move +-0.5 and the rail sees exactly zero, so it (and everything behind it) is flagged
    assert!(r.get("V(N@8,10)").unwrap().mag_db.iter().all(|m| (m + 6.0206).abs() < 1e-3));
    assert!(r.get("V(N@8,4)").unwrap().is_zero());
    assert!(r.series.iter().all(|s| s.mag_db.iter().all(|&m| m >= -300.0)));
}

#[test]
fn sim_ac_settings_are_parsed() {
    let json = r#"{"bsc":1,"sim":{"ac":{"source":"V1","fStart":100,"fStop":1e4,"ppd":10}},
      "parts":[{"id":"V1","type":"vsin","pins":[[0,0],[0,4]]},{"id":"R1","type":"res","pins":[[0,0],[4,0]],"p":{"r":1000}},
      {"id":"C1","type":"cap","pins":[[4,0],[4,4]],"p":{"c":1.59155e-7}},{"id":"G","type":"gnd","pins":[[0,4]]}],"wires":[[0,4,4,4]],"labels":[{"name":"OUT","at":[4,0]}]}"#;
    let c = load(json).unwrap();
    let s = c.file.sim.ac.as_ref().unwrap();
    assert_eq!((s.source.as_deref(), s.f_start, s.f_stop, s.ppd), (Some("V1"), Some(100.0), Some(1e4), Some(10)));
    let r = analysis::ac_default(&c).unwrap();
    assert_eq!(r.f.len(), 21);
    // RC pole at 1 kHz: -3 dB
    let k = r.f.iter().position(|&f| (f - 1000.0).abs() < 1e-6).unwrap();
    assert!((r.get("V(OUT)").unwrap().mag_db[k] + 3.0103).abs() < 0.01);
    // round trip keeps it
    let back: bs_engine::BscFile = serde_json::from_str(&serde_json::to_string(&c.file).unwrap()).unwrap();
    assert_eq!(back.sim.ac.unwrap().ppd, Some(10));
}

#[test]
fn high_q_lc_keeps_its_amplitude() {
    // Q = 1e4, 1000 cycles: trapezoidal must not damp; decay exp(-R t / 2L) = 0.7290 at 200 us
    // (ngspice-47 at reltol 1e-6: 0.729776, ours 0.729780)
    let txt = std::fs::read_to_string(format!("{}/tests/circuits/lc_highq.bsc", env!("CARGO_MANIFEST_DIR"))).unwrap();
    let c = load(&txt).unwrap();
    let w = analysis::tran(&c, 2e-4, 5e-9).unwrap();
    let s = &w.get("V(T)").unwrap().values;
    let amp = w.t.iter().zip(s).filter(|(t, _)| **t > 1.995e-4).map(|(_, v)| v.abs()).fold(0.0, f64::max);
    let want = (-2e-4f64 * 0.00316 / 2e-6).exp();
    assert!((amp / want - 1.0).abs() < 3e-3, "amplitude {amp} vs {want}");
}

#[test]
fn breakpoint_just_before_stop_is_hit() {
    // pulse corner 1 ns before tstop: the run must land on it and on tstop
    for gap in [1e-9, 1e-12, 3e-6] {
        let p = format!(r#"{{"v1":0,"v2":1,"delay":{},"rise":1e-9,"fall":1e-9,"width":1,"period":2}}"#, 1e-3 - gap);
        let c = bs_engine::load(&format!(
            r#"{{"bsc":1,"parts":[{{"id":"V1","type":"vpulse","pins":[[0,0],[0,4]],"p":{p}}},{{"id":"R1","type":"res","pins":[[0,0],[4,0]]}},{{"id":"C1","type":"cap","pins":[[4,0],[0,4]],"p":{{"c":1e-9}}}},{{"id":"G","type":"gnd","pins":[[0,4]]}}]}}"#
        ))
        .unwrap();
        let w = analysis::tran(&c, 1e-3, 1e-5).unwrap();
        let last = *w.t.last().unwrap();
        assert!((last - 1e-3).abs() < 1e-15, "gap {gap}: last point {last}");
        let corner = 1e-3 - gap;
        assert!(w.t.iter().any(|&t| (t - corner).abs() < 1e-15 * 1e3 + 1e-18) || gap < 1e-11, "gap {gap}: corner {corner} not a time point: {:?}", &w.t[w.t.len().saturating_sub(5)..]);
    }
}
