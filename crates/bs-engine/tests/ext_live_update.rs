//! Live parameter edits of ext devices: `Live::set_param` on a running circuit must end up where a circuit
//! built with that value starts (same node voltages after a short run), and neither it nor `Live::edit`
//! may panic. Devices with path-dependent state (latches, batteries, thermal nodes) legitimately differ:
//! the sweep prints candidates, and fails only on panics unless BS_LIVE_STRICT=1.
mod common;
use bs_engine::params::specs;
use bs_engine::Live;
use std::panic::{catch_unwind, AssertUnwindSafe};

const EXT_TYPES: &[&str] = &[
    "relay", "relay_latch", "ssr", "sw", "encoder", "amux", "opto", "fuse", "pptc", "ntc", "ptc", "rtd", "tcouple", "xtal", "resonator", "xo", "dcmotor", "stepper",
    "servo", "bldc", "solenoid", "buzzer", "speaker", "photodiode", "phototr", "ldr", "solar", "hall", "gate", "logic", "lvlshift", "rs485", "can", "rs232",
    "isolator", "conn", "net_tie", "jumper", "rnet", "strain", "ferrite", "cap3", "cmc", "ldo", "buckic", "loadsw", "ws2812", "bridge",
    "diode2", "esd", "crd", "scr", "triac", "diac", "mov", "gdt", "chip", "csa", "led_rgb", "led_bar", "seg7", "seg7x4", "ledmatrix", "lamp", "mcu", "display", "darr", "boostic", "charger", "batprot", "timer556",
    "digipot", "asensor", "bridge_sensor", "mic", "touch", "pir", "ultrasonic", "irrx", "inamp", "mult", "ota", "audioamp", "isense_hall", "hbridge2", "stepdrv",
    "psu_module", "offline", "antenna", "saw", "balun", "rfamp", "attenuator", "pot_dual", "xfmr_multi", "peltier", "gas", "gatedrv", "hbridge", "supervisor",
    "pwmctl", "ledctl", "chgctl", "pot",
];

fn norm(s: &str) -> String {
    s.replace('−', "-").replace('’', "'")
}

/// Static drive: ground pins to 0, supply pins to 3.3 V, the other pins alternately 3.3 V and 0 V through 1 k.
fn build_json(t: &str, v: &Option<String>, nm: &[String], params: &str) -> String {
    let gnd = |s: &str| {
        let u = s.to_ascii_uppercase();
        u.starts_with("GND") || u.starts_with("VSS") || u == "V-" || u == "VEE" || u == "COM" && t == "ssr"
    };
    let sup = |s: &str| {
        let u = s.to_ascii_uppercase();
        u.starts_with("VCC") || u.starts_with("VDD") || matches!(u.as_str(), "VS" | "VM" | "VMOT" | "V+" | "VIN" | "AVCC" | "VBAT")
    };
    let mut parts = vec![r#"{"id":"G","type":"gnd","pins":[[0,0]]}"#.to_string(), r#"{"id":"VS","type":"vdc","pins":[[0,-10],[0,0]],"p":{"v":3.3}}"#.to_string()];
    let mut pins = Vec::new();
    let mut wires = Vec::new();
    for (k, name) in nm.iter().enumerate() {
        let x = 10 + 4 * k as i32;
        pins.push(format!("[{x},10]"));
        if gnd(name) {
            wires.push(format!("[{x},10,{x},0]"));
        } else if sup(name) {
            wires.push(format!("[{x},10,{x},-10]"));
        } else {
            let hi = k % 2 == 0;
            parts.push(format!(r#"{{"id":"R{k}","type":"res","pins":[[{x},10],[{x},20]],"p":{{"r":1000}}}}"#));
            wires.push(format!("[{x},20,{x},{}]", if hi { -10 } else { 0 }));
        }
        wires.push(format!("[{x},0,0,0]"));
        wires.push(format!("[{x},-10,0,-10]"));
    }
    let var = v.as_ref().map_or(String::new(), |v| format!(r#","variant":"{v}""#));
    parts.push(format!(r#"{{"id":"U1","type":"{t}"{var},"pins":[{}],"p":{params}}}"#, pins.join(",")));
    format!(r#"{{"bsc":1,"name":"t","parts":[{}],"wires":[{}],"labels":[]}}"#, parts.join(","), wires.join(","))
}

fn nodes(l: &Live) -> Vec<f64> {
    l.frame().node_v.clone()
}

fn net_v(l: &Live, name: &str) -> f64 {
    let n = l.circuit().nets.iter().position(|n| n.name == name).unwrap_or_else(|| panic!("no net {name}"));
    l.frame().node_v[n]
}

/// Changing a parameter that is not a live slider used to be ignored when the device's `update` answered
/// "applied in place" for any edit (inspector edits while the circuit runs): NTC `r25`, asensor `sens`,
/// pot_dual `r`, DC motor `v_rated`.
#[test]
fn non_live_parameter_edits_reach_the_device() {
    use common::net_var;
    // NTC divider: 1 k from 5 V, NTC to ground
    let c = net_var(&[("V1", "vdc", &["a", "0"], r#"{"v":5}"#), ("R1", "res", &["a", "n"], r#"{"r":1000}"#), ("N1", "ntc", &["n", "0"], r#"{"r25":10000}"#)], &[]);
    let mut l = Live::new(&c).unwrap();
    assert!((net_v(&l, "n") - 5.0 * 10.0 / 11.0).abs() < 0.05, "{}", net_v(&l, "n"));
    l.set_param("N1", "r25", 1000.0).unwrap();
    l.advance(0.05, 1e4);
    assert!((net_v(&l, "n") - 2.5).abs() < 0.1, "NTC r25 edit ignored: {}", net_v(&l, "n"));
    // analog sensor: out = offset + sens x
    let c = net_var(&[("V1", "vdc", &["vcc", "0"], r#"{"v":5}"#), ("S1", "asensor", &["vcc", "0", "o"], r#"{"x":25,"sens":0.01,"rout":100}"#), ("RL", "res", &["o", "0"], r#"{"r":1e9}"#)], &[]);
    let mut l = Live::new(&c).unwrap();
    assert!((net_v(&l, "o") - 0.25).abs() < 0.01, "{}", net_v(&l, "o"));
    l.set_param("S1", "sens", 0.02).unwrap();
    l.advance(0.01, 1e4);
    assert!((net_v(&l, "o") - 0.5).abs() < 0.01, "asensor sens edit ignored: {}", net_v(&l, "o"));
    // a live slider still applies in place
    l.set_param("S1", "x", 50.0).unwrap();
    l.advance(0.01, 1e4);
    assert!((net_v(&l, "o") - 1.0).abs() < 0.02, "{}", net_v(&l, "o"));
    // pot_dual: total resistance matters when the wiper is loaded
    let c = net_var(
        &[("V1", "vdc", &["a", "0"], r#"{"v":10}"#), ("P1", "pot_dual", &["a", "0", "w1", "a", "0", "w2"], r#"{"pos":0.5,"r":1000,"r_end":0}"#), ("RL", "res", &["w1", "0"], r#"{"r":1000}"#), ("R2", "res", &["w2", "0"], r#"{"r":1e9}"#)],
        &[],
    );
    let mut l = Live::new(&c).unwrap();
    let before = net_v(&l, "w1");
    l.set_param("P1", "r", 100000.0).unwrap();
    l.advance(0.01, 1e4);
    let after = net_v(&l, "w1");
    assert!(after < before * 0.2, "pot_dual r edit ignored: {before} -> {after}");
}

const FLOOR_LIVE_EDITS: usize = 3500;

#[test]
#[ignore = "sweep over every ext type; run with: cargo test --release -p bs-engine --test ext_live_update -- --ignored --nocapture"]
fn live_set_param_matches_a_fresh_build() {
    let path = format!("{}/../bs-import/data/symbols.json", env!("CARGO_MANIFEST_DIR"));
    let text = std::fs::read_to_string(&path).unwrap();
    let j: serde_json::Value = serde_json::from_str(&text).unwrap();
    let hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(|_| {}));
    let mut panics = Vec::new();
    let mut diffs = Vec::new();
    let mut compared = 0usize;
    for t in EXT_TYPES {
        if let Ok(only) = std::env::var("BS_EDGE_ONLY") {
            if !only.split(',').any(|o| o == *t) {
                continue;
            }
        }
        let Some(d) = j["types"].get(*t) else { continue };
        let names = |a: &serde_json::Value| a.as_array().unwrap().iter().map(|x| norm(x.as_str().unwrap())).collect::<Vec<_>>();
        let mut cases: Vec<(Option<String>, Vec<String>)> = Vec::new();
        if let Some(n) = d.get("names") {
            cases.push((None, names(n)));
        }
        if let Some(vs) = d.get("variants").and_then(|v| v.as_object()) {
            for (v, spec) in vs {
                cases.push(((v != "*").then(|| v.clone()), names(&spec["names"])));
            }
        }
        for (v, nm) in cases {
            if matches!(*t, "xtal" | "resonator" | "xo") {
                continue; // MHz oscillators: too slow for a sweep, no live-editable params of interest
            }
            for s in specs(t) {
                let mut vals = Vec::new();
                for c in [0.5, 2.0, 10.0, 0.01, 100.0] {
                    let ok = c >= s.min && c <= s.max && !(s.open_min && c <= s.min);
                    if ok && vals.len() < 2 {
                        vals.push(c);
                    }
                }
                for x in vals {
                    let base = build_json(t, &v, &nm, "{}");
                    let fresh = build_json(t, &v, &nm, &format!(r#"{{"{}":{x}}}"#, s.key));
                    let r = catch_unwind(AssertUnwindSafe(|| {
                        let (Ok(c0), Ok(c1)) = (bs_engine::load(&base), bs_engine::load(&fresh)) else { return None };
                        let (Ok(mut a), Ok(mut b)) = (Live::new(&c0), Live::new(&c1)) else { return None };
                        a.advance(1e-4, 1e4);
                        if a.set_param("U1", s.key, x).is_err() {
                            return None;
                        }
                        a.advance(4e-3, 1e4);
                        b.advance(4.1e-3, 1e4);
                        let (na, nb) = (nodes(&a), nodes(&b));
                        let worst = na.iter().zip(&nb).map(|(p, q)| (p - q).abs()).fold(0.0, f64::max);
                        Some(worst)
                    }));
                    compared += matches!(r, Ok(Some(_))) as usize;
                    match r {
                        Err(e) => panics.push(format!("{t} {v:?} {}={x}: PANIC {}", s.key, e.downcast_ref::<String>().cloned().or_else(|| e.downcast_ref::<&str>().map(|s| s.to_string())).unwrap_or_default())),
                        Ok(Some(w)) if w > 5e-3 => diffs.push(format!("{t} {v:?} {}={x}: node voltages differ by {w:.4} V", s.key)),
                        _ => {}
                    }
                }
            }
        }
    }
    std::panic::set_hook(hook);
    eprintln!("{compared} edits compared with a fresh build");
    // floor: every case that failed to build or refused the edit returned None, so a broken sweep compared nothing
    assert!(compared > 0, "no live edit was compared with a fresh build");
    if std::env::var("BS_EDGE_ONLY").is_err() {
        assert!(compared >= FLOOR_LIVE_EDITS, "only {compared} live edits were compared");
    }
    for d in &diffs {
        eprintln!("DIFF {d}");
    }
    assert!(panics.is_empty(), "{} panics:\n{}", panics.len(), panics.join("\n"));
    if std::env::var("BS_LIVE_STRICT").is_ok() {
        assert!(diffs.is_empty(), "{} differences", diffs.len());
    }
}
