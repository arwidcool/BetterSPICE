//! Edge-case parameter sweep: every ext type / variant with each numeric parameter at the
//! boundaries of its allowed range must neither panic nor produce NaN/inf values in a
//! short transient (signal pins driven by pulse sources so state machines move).
use bs_engine::params::specs;
use std::panic::{catch_unwind, AssertUnwindSafe};

const EXT_TYPES: &[&str] = &[
    "relay", "relay_latch", "ssr", "sw", "encoder", "amux", "opto", "fuse", "pptc", "ntc", "ptc", "rtd", "tcouple", "xtal", "resonator", "xo", "dcmotor", "stepper",
    "servo", "bldc", "solenoid", "buzzer", "speaker", "photodiode", "phototr", "ldr", "solar", "hall", "gate", "logic", "lvlshift", "rs485", "can", "rs232",
    "isolator", "conn", "net_tie", "jumper", "rnet", "strain", "ferrite", "cap3", "cmc", "ldo", "buckic", "loadsw", "ws2812", "bridge",
    "diode2", "esd", "crd", "scr", "triac", "diac", "mov", "gdt", "chip", "csa", "led_rgb", "led_bar", "seg7", "seg7x4", "ledmatrix", "lamp", "mcu", "display", "darr", "boostic", "charger", "batprot", "timer556",
    "digipot", "asensor", "bridge_sensor", "mic", "touch", "pir", "ultrasonic", "irrx", "inamp", "mult", "ota", "audioamp", "isense_hall", "hbridge2", "stepdrv",
    "psu_module", "offline", "antenna", "saw", "balun", "rfamp", "attenuator", "pot_dual", "xfmr_multi", "peltier", "gas", "gatedrv", "hbridge", "supervisor",
    "pwmctl", "ledctl", "chgctl",
];

fn norm(s: &str) -> String {
    s.replace('−', "-").replace('’', "'")
}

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
            // pulse source through 1 k, period differs per pin
            let per = 0.35e-3 + 0.13e-3 * k as f64;
            parts.push(format!(r#"{{"id":"P{k}","type":"vpulse","pins":[[{x},20],[{x},0]],"p":{{"v1":0,"v2":3.3,"delay":0.1e-3,"rise":1e-6,"fall":1e-6,"width":{},"period":{per}}}}}"#, per / 2.0));
            parts.push(format!(r#"{{"id":"R{k}","type":"res","pins":[[{x},20],[{x},10]],"p":{{"r":1000}}}}"#));
        }
        wires.push(format!("[{x},0,0,0]"));
        wires.push(format!("[{x},-10,0,-10]"));
    }
    let var = v.as_ref().map_or(String::new(), |v| format!(r#","variant":"{v}""#));
    parts.push(format!(r#"{{"id":"U1","type":"{t}"{var},"pins":[{}],"p":{params}}}"#, pins.join(",")));
    format!(r#"{{"bsc":1,"name":"t","parts":[{}],"wires":[{}],"labels":[]}}"#, parts.join(","), wires.join(","))
}

fn run(json: &str) -> Result<(), String> {
    let (tx, rx) = std::sync::mpsc::channel();
    let j = json.to_string();
    std::thread::Builder::new().stack_size(8 << 20).spawn(move || {
        let _ = tx.send(run_inner(&j));
    }).unwrap();
    match rx.recv_timeout(std::time::Duration::from_secs(20)) {
        Ok(r) => r,
        Err(_) => Err("TIMEOUT (> 20 s)".to_string()),
    }
}

fn run_inner(json: &str) -> Result<(), String> {
    let r = catch_unwind(AssertUnwindSafe(|| {
        let c = match bs_engine::load(json) {
            Ok(c) => c,
            Err(_) => return Ok(()), // rejected by validation is fine
        };
        match bs_engine::analysis::tran(&c, 1.5e-3, 2e-5) {
            Ok(w) => {
                for s in &w.series {
                    if s.values.iter().any(|v| !v.is_finite()) {
                        return Err(format!("non-finite value in {}", s.name));
                    }
                }
                Ok(())
            }
            Err(_) => Ok(()), // convergence failures are reported, not panics
        }
    }));
    match r {
        Ok(x) => x,
        Err(e) => Err(format!("PANIC: {}", e.downcast_ref::<String>().cloned().or_else(|| e.downcast_ref::<&str>().map(|s| s.to_string())).unwrap_or_default())),
    }
}

const FLOOR_EDGE_TYPES: usize = 50;
const FLOOR_EDGE_CASES: usize = 4500;

#[test]
#[ignore = "about 15 minutes in release; run with: cargo test --release -p bs-engine --test ext_param_edges -- --ignored --nocapture (BS_EDGE_ONLY=ldo,relay narrows it)"]
fn ext_param_edges_do_not_panic() {
    let path = format!("{}/../bs-import/data/symbols.json", env!("CARGO_MANIFEST_DIR"));
    let text = std::fs::read_to_string(&path).unwrap();
    let j: serde_json::Value = serde_json::from_str(&text).unwrap();
    let hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(|_| {}));
    let mut bad = Vec::new();
    let (mut types_run, mut cases_run) = (0usize, 0usize);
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
        types_run += 1;
        for (v, nm) in cases {
            let sp = specs(t);
            let mut vals: Vec<(String, f64)> = Vec::new();
            for s in &sp {
                let mut cand = Vec::new();
                if s.min.is_finite() {
                    if !s.open_min {
                        cand.push(s.min);
                    }
                    cand.push(s.min + 1e-9_f64.max(s.min.abs() * 1e-6));
                } else {
                    cand.push(-1e6);
                }
                if s.max.is_finite() {
                    cand.push(s.max);
                } else {
                    cand.push(1e6);
                }
                for c in cand {
                    vals.push((s.key.to_string(), c));
                }
            }
            eprintln!("== {t} {v:?} ({} cases)", vals.len());
            cases_run += vals.len();
            for (k, x) in vals {
                let t0 = std::time::Instant::now();
                let params = format!(r#"{{"{k}":{x:e}}}"#);
                let json = build_json(t, &v, &nm, &params);
                let r = run(&json);
                if t0.elapsed().as_secs_f64() > 2.0 {
                    eprintln!("SLOW {t} {v:?} {k}={x:e}: {:.1}s", t0.elapsed().as_secs_f64());
                }
                if let Err(e) = r {
                    bad.push(format!("{t} {v:?} {k}={x:e}: {e}"));
                }
            }
        }
    }
    std::panic::set_hook(hook);
    eprintln!("{types_run} types, {cases_run} parameter edge cases run");
    // floor: a missing symbols.json entry or an empty spec list ran nothing and passed (BS_EDGE_ONLY narrows the run)
    assert!(cases_run > 0, "no parameter edge case ran");
    if std::env::var("BS_EDGE_ONLY").is_err() {
        assert!(types_run >= FLOOR_EDGE_TYPES && cases_run >= FLOOR_EDGE_CASES, "only {types_run} types and {cases_run} cases ran");
    }
    assert!(bad.is_empty(), "{} failures:\n{}", bad.len(), bad.join("\n"));
}
