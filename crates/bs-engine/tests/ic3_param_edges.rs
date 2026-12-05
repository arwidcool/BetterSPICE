//! IC3: the four causes behind the 17 red cases of the ext_param_edges sweep, each checked on its own in the regular
//! test run (the sweep is #[ignore]d and runs in the weekly tier only).
//! - gas: a sensor curve that gives no finite Rs above 0 (k = +-1e6) is refused, and a live edit keeps the variant's curve
//! - xtal / resonator: cm must be below c0 + cl (at cm = 1 MF the pin voltages grew to 1e294 V)
//! - ldo: IN and OUT within microvolts of each other (pass element between source and sink) steps normally
//! - inamp: gbw at its 1 PHz limit steps normally and warns that the part slews faster than its slew spec
mod common;
use bs_engine::*;
use common::*;

/// `net`'s circuit ("type:variant" included), loaded without panicking.
fn try_net(parts: &[(&str, &str, &[&str], &str)]) -> Result<Circuit, Vec<Diag>> {
    let mut ps = Vec::new();
    let mut labels = Vec::new();
    let mut x = 0;
    for (id, ty, pins, p) in parts {
        let mut pp = Vec::new();
        for pn in pins.iter() {
            x += 1;
            pp.push(format!("[{},0]", x * 2));
            labels.push(format!(r#"{{"name":"{pn}","at":[{},0]}}"#, x * 2));
        }
        let (t, var) = ty.split_once(':').map_or((*ty, String::new()), |(t, v)| (t, format!(r#","variant":"{v}""#)));
        ps.push(format!(r#"{{"id":"{id}","type":"{t}"{var},"pins":[{}],"p":{p}}}"#, pp.join(",")));
    }
    x += 1;
    ps.push(format!(r#"{{"id":"GND","type":"gnd","pins":[[{},0]]}}"#, x * 2));
    labels.push(format!(r#"{{"name":"0","at":[{},0]}}"#, x * 2));
    load(&format!(r#"{{"bsc":1,"name":"t","parts":[{}],"wires":[],"labels":[{}]}}"#, ps.join(","), labels.join(",")))
}

fn refused(parts: &[(&str, &str, &[&str], &str)], key: &str) -> String {
    match try_net(parts) {
        Ok(_) => panic!("{parts:?}: loaded, expected E_PARAM on {key}"),
        Err(d) => {
            let e = d.iter().find(|d| d.code == "E_PARAM" && d.message.contains(key)).unwrap_or_else(|| panic!("no E_PARAM naming {key}: {d:#?}"));
            e.message.clone()
        }
    }
}

/// Transient steps of `c` to `stop` (max step `ms`), at most `cap` of them: the number taken, or None when the cap ran
/// out first (a run that crawls fails fast here instead of after minutes).
fn steps_to(c: &Circuit, stop: f64, ms: f64, cap: u64) -> Option<(u64, engine::Engine)> {
    let o = analysis::SimOptions::for_circuit(c);
    let mut e = engine::Engine::new(c).unwrap_or_else(|d| panic!("{d:#?}"));
    e.opts.gmin = o.gmin;
    e.op().unwrap_or_else(|d| panic!("{d:#?}"));
    e.stop_bp = stop;
    e.start_tran_until(ms, stop);
    let mut n = 0;
    while e.t < stop * (1.0 - 1e-12) {
        if n >= cap {
            return None;
        }
        e.step().unwrap_or_else(|d| panic!("{d:#?}"));
        n += 1;
    }
    Some((n, e))
}

#[test]
fn gas_curve_without_a_finite_rs_is_refused() {
    let heater = ("V1", "vdc", &["h", "0"][..], r#"{"v":5}"#);
    let sense = ("V2", "vdc", &["s", "0"][..], r#"{"v":5}"#);
    let rl = ("RL", "res", &["a", "0"][..], r#"{"r":10000}"#);
    // (ppm / ppm0)^-k: 100 / 574.25 = 0.174 to the -1e6 is inf, to the +1e6 is 0. MQ-7: 100 / 99.04 to the +1e6 is inf
    for (ty, p) in [("gas", r#"{"k":1e6}"#), ("gas", r#"{"k":-1e6}"#), ("gas:mq135", r#"{"k":1e6}"#), ("gas:mq7", r#"{"k":-1e6}"#)] {
        let m = refused(&[heater, sense, ("U1", ty, &["h", "0", "s", "a"], p), rl], "k = ");
        assert!(m.contains("no finite resistance"), "{m}");
    }
    // the datasheet slope loads, and the sensor divides as Rs = r0 (ppm / ppm0)^-k says (warm: the heater at 5 V)
    let c = net(&[heater, sense, ("U1", "gas:mq135", &["h", "0", "s", "a"], r#"{"ppm":400}"#), rl]);
    let op = analysis::op(&c).unwrap();
    let rs = 76.6e3 * (400.0f64 / 116.6).powf(-1.0 / 2.769);
    assert!(close_rel(v(&op, "a"), 5.0 * 10e3 / (10e3 + rs), 1e-6), "V(a) {} want {}", v(&op, "a"), 5.0 * 10e3 / (10e3 + rs));
}

/// A live ppm edit on an MQ-135 read the curve 10 kOhm / 1000 ppm / 0.4 instead of the part's own (Gas::update), so the
/// live view left the curve Simulate uses.
#[test]
fn gas_live_edit_keeps_the_variant_curve() {
    let c = net(&[
        ("V1", "vdc", &["h", "0"], r#"{"v":5}"#),
        ("V2", "vdc", &["s", "0"], r#"{"v":5}"#),
        ("U1", "gas:mq135", &["h", "0", "s", "a"], r#"{"ppm":400}"#),
        ("RL", "res", &["a", "0"], r#"{"r":10000}"#),
    ]);
    let mut l = Live::new(&c).unwrap();
    l.advance(1e-3, 1e4);
    l.set_param("U1", "ppm", 2000.0).unwrap();
    l.advance(1e-3, 1e4);
    let n = l.circuit().nets.iter().position(|n| n.name == "a").unwrap();
    let rs = 76.6e3 * (2000.0f64 / 116.6).powf(-1.0 / 2.769);
    let want = 5.0 * 10e3 / (10e3 + rs);
    let got = l.frame().node_v[n];
    assert!(close_rel(got, want, 1e-4), "live V(a) {got} want {want} (MQ-135 curve)");
    // a value that gives no finite Rs is refused live as at load, and the old value stays
    assert!(l.set_param("U1", "k", 1e6).is_err());
    l.advance(1e-3, 1e4);
    assert!(close_rel(l.frame().node_v[n], want, 1e-4));
}

#[test]
fn crystal_cm_must_be_below_c0_plus_cl() {
    let drv = ("V1", "vdc", &["a", "0"][..], r#"{"v":1}"#);
    let r = ("R1", "res", &["b", "0"][..], r#"{"r":1000}"#);
    for (ty, pins, p, key) in [
        ("xtal", &["a", "b"][..], r#"{"cm":1e6}"#, "cm = 1e6"),
        ("xtal:4pin", &["a", "b", "0", "0"][..], r#"{"cm":1e6}"#, "cm = 1e6"),
        ("xtal", &["a", "b"][..], r#"{"c0":0,"cl":0}"#, "cm = 7e-15"),
        ("resonator:2pin", &["a", "b"][..], r#"{"cm":1e6}"#, "cm = 1e6"),
        ("resonator", &["a", "0", "b"][..], r#"{"cm":3e-11}"#, "cm = 3e-11"),
    ] {
        let m = refused(&[drv, ("U1", ty, pins, p), r], key);
        assert!(m.contains("must be below"), "{m}");
    }
    // the shipped values load: a 4 MHz crystal (7 fF beside 3 pF + 16 pF) and the default resonator (2 pF beside 27.5 pF)
    net(&[drv, ("U1", "xtal:2pin", &["a", "b"], r#"{"freq":4e6,"cl":1.6e-11,"esr":60,"c0":3e-12,"cm":7e-15}"#), r]);
    net(&[drv, ("U1", "resonator", &["a", "0", "b"], "{}"), r]);
}

/// IN and OUT of a fixed ldo pulled up by the same 1 us edge through 1 kOhm each, iq 0: the pass element sits between
/// source and sink within 5 uV. The 1 uV difference step of the Jacobian spanned that knee and the run took 216,000
/// steps at 1e-13 s for the first 70 ns of the edge (26 s for 1.5 ms).
#[test]
fn ldo_between_source_and_sink_steps_normally() {
    for iq in ["0", "1e-9", "5e-5"] {
        let pulse = r#"{"v1":0,"v2":3.3,"delay":1e-4,"rise":1e-6,"fall":1e-6,"width":1.75e-4,"period":3.5e-4}"#;
        let c = net(&[
            ("P0", "vpulse", &["p", "0"], pulse),
            ("R0", "res", &["p", "in"], r#"{"r":1000}"#),
            ("P2", "vpulse", &["q", "0"], pulse),
            ("R2", "res", &["q", "out"], r#"{"r":1000}"#),
            ("U1", "ldo:fixed3", &["in", "0", "out"], &format!(r#"{{"iq":{iq}}}"#)),
        ]);
        let (n, e) = steps_to(&c, 1.4e-3, 2e-5, 20_000).unwrap_or_else(|| panic!("iq {iq}: 20,000 steps did not reach 1.4 ms"));
        // at 1.4 ms both pulses are low (the fourth period's second half): no source, no load, 0 V
        let k = c.nets.iter().position(|x| x.name == "out").unwrap();
        let vo = e.node_v()[k];
        assert!(vo.abs() < 1e-3, "iq {iq}: V(out) {vo} after {n} steps");
    }
}

/// gbw 1 PHz beside the default slew 1.2 V/us: the slew tanh was 1.9 nV wide and the output chattered 1 mV around its
/// target at 1 ns steps (the sweep's 1.5 ms ran out of its 20 s).
#[test]
fn inamp_gbw_at_its_limit_steps_normally() {
    let pulse = r#"{"v1":0,"v2":1,"delay":1e-4,"rise":1e-6,"fall":1e-6,"width":2e-4,"period":5e-4}"#;
    let c = net(&[
        ("VS", "vdc", &["vp", "0"], r#"{"v":5}"#),
        ("P0", "vpulse", &["x", "0"], pulse),
        ("U1", "inamp:diff", &["x", "0", "0", "o", "vp", "0"], r#"{"gbw":1e15,"gain":2}"#),
        ("RL", "res", &["o", "0"], r#"{"r":10000}"#),
    ]);
    let w = c.diags.iter().find(|d| d.code == "W_PARAM").unwrap_or_else(|| panic!("no W_PARAM: {:#?}", c.diags));
    assert!(w.message.contains("slews faster"), "{}", w.message);
    let (n, e) = steps_to(&c, 2.5e-4, 2e-5, 20_000).expect("20,000 steps did not reach 0.25 ms");
    // the pulse is high (1 V) at 0.25 ms: out = ref + gain (in+ - in-) = 2 V, through the 1 ohm output stage into 10 kOhm
    let k = c.nets.iter().position(|x| x.name == "o").unwrap();
    let vo = e.node_v()[k];
    assert!(close_rel(vo, 2.0 * 10e3 / (10e3 + 1.0), 1e-3), "V(o) {vo} after {n} steps");
    // the shipped default (gbw 1 MHz) carries no warning
    let c = net(&[("VS", "vdc", &["vp", "0"], r#"{"v":5}"#), ("U1", "inamp:diff", &["x", "0", "0", "o", "vp", "0"], "{}"), ("RL", "res", &["x", "0"], r#"{"r":1000}"#)]);
    assert!(c.diags.iter().all(|d| d.code != "W_PARAM"), "{:#?}", c.diags);
}
