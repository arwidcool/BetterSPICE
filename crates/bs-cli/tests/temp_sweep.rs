//! The circuit temperature against ngspice and the `--temp` / `--corners` options of the analysis commands.
//! The ngspice comparisons are skipped when the ngspice DLL is missing. `cargo test -p bs-cli --test temp_sweep --
//! --nocapture` prints the tables.
use serde_json::{json, Value};
use std::path::PathBuf;
use std::process::Command;

fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests").join("fixtures").join("noisepz").join(name)
}

/// A fixture at circuit temperature `t`.
fn at_temp(name: &str, t: f64) -> bs_engine::Circuit {
    let mut v: Value = serde_json::from_str(&std::fs::read_to_string(fixture(name)).unwrap()).unwrap();
    if !v.get("sim").is_some_and(|s| s.is_object()) {
        v["sim"] = json!({});
    }
    v["sim"]["temp"] = json!(t);
    bs_engine::load(&v.to_string()).unwrap_or_else(|d| panic!("{name}: {d:?}"))
}

/// Engine against ngspice noise at circuit temperature `t`: every density point and the output total within `tol`.
fn noise_at(name: &str, t: f64, f1: f64, f2: f64, tol: f64) -> f64 {
    let c = at_temp(name, t);
    let o = bs_engine::analysis::SimOptions::for_circuit(&c);
    let r = bs_engine::noise::noise(&c, "OUT", "V1", f1, f2, 10, &o).unwrap_or_else(|d| panic!("{name}: {d:?}"));
    let deck = bs_engine::export::to_spice_ac(&c, Some("V1"));
    assert!(deck.contains(".temp "), "{deck}");
    let names = bs_engine::export::spice_net_names(&c);
    let node = names[bs_engine::noise::net_index(&c, "OUT").unwrap()].clone();
    let elem = bs_engine::export::elem(&bs_engine::export::spice_id(&c, "V1"), 'V');
    let ng = bs_cli::ngnoise::ng_noise(&deck, &node, None, &elem, f1, f2, 10).unwrap_or_else(|d| panic!("{name}: ngspice {d:?}\n{deck}"));
    let mut worst = 0.0f64;
    for i in 0..r.f.len() {
        worst = worst.max((r.onoise[i] - ng.onoise[i]).abs() / ng.onoise[i]);
    }
    let et = (r.onoise_total - ng.onoise_total).abs() / ng.onoise_total;
    println!("noise {name} at {t} degC: onoise_total engine {:.6e} V, ngspice {:.6e} V, worst density difference {:.4} %", r.onoise_total, ng.onoise_total, 100.0 * worst);
    assert!(worst < tol && et < tol, "{name} at {t} degC: density {worst}, total {et}");
    r.onoise_total
}

#[test]
fn noise_matches_ngspice_at_three_temperatures() {
    bs_ngspice::require_ngspice!();
    // a resistor divider: 4kT R, so the total scales with sqrt(T)
    let cold = noise_at("divider.bsc", -40.0, 1.0, 1e6, 1e-3);
    let hot = noise_at("divider.bsc", 85.0, 1.0, 1e6, 1e-3);
    assert!(((hot / cold).powi(2) - (85.0 + 273.15) / (-40.0 + 273.15)).abs() < 1e-6);
    noise_at("divider.bsc", 25.0, 1.0, 1e6, 1e-3);
    for t in [-40.0, 25.0, 85.0] {
        noise_at("ce.bsc", t, 1.0, 100e6, 1e-2);
        noise_at("jfet.bsc", t, 1.0, 100e6, 1e-2);
        noise_at("opamp.bsc", t, 1.0, 10e6, 1e-2);
    }
}

/// Operating point of every net in the engine and in ngspice at circuit temperature `t`; worst difference (V).
fn op_at(name: &str, t: f64) -> f64 {
    let c = at_temp(name, t);
    let r = bs_engine::analysis::op(&c).unwrap();
    let deck = bs_engine::export::to_spice_deck(&c, &[".op"]);
    let ng = bs_cli::ngspice::run_ngspice(&deck, None).unwrap_or_else(|d| panic!("{name}: {d:?}\n{deck}"));
    let names = bs_engine::export::spice_net_names(&c);
    let mut worst = 0.0f64;
    for (k, n) in names.iter().enumerate().skip(1) {
        let Some(s) = ng.get(&format!("V({n})")) else { continue };
        worst = worst.max((r.node_v[k] - s.values[0]).abs());
    }
    println!("op {name} at {t} degC: worst node difference {worst:.3e} V");
    worst
}

#[test]
fn operating_points_match_ngspice_at_three_temperatures() {
    bs_ngspice::require_ngspice!();
    for name in ["ce.bsc", "cs.bsc", "jfet.bsc", "diode.bsc", "twostage.bsc"] {
        for t in [-40.0, 25.0, 85.0] {
            // both stop Newton at reltol 1e-3 of a node (ngspice's default): tens of microvolts on a 5 V node
            assert!(op_at(name, t) < 1e-4, "{name} at {t} degC");
        }
    }
}

fn bspice(args: &[&str]) -> (String, String, i32) {
    let out = Command::new(env!("CARGO_BIN_EXE_bspice"))
        .args(args)
        .env("BSPICE_PORT", std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port().to_string())
        .stdin(std::process::Stdio::null())
        .output()
        .unwrap();
    (String::from_utf8_lossy(&out.stdout).into(), String::from_utf8_lossy(&out.stderr).into(), out.status.code().unwrap_or(-1))
}

#[test]
fn cli_op_runs_once_per_temperature_and_the_diode_falls_about_2_mv_per_kelvin() {
    let dir = std::env::temp_dir().join(format!("bspice-temp-sweep-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let f = dir.join("d.bsc");
    std::fs::write(
        &f,
        json!({"bsc": 1, "name": "d", "parts": [
            {"id": "V1", "type": "vdc", "pins": [[0, 0], [0, 8]], "p": {"v": 12}},
            {"id": "R1", "type": "res", "pins": [[0, 0], [4, 0]], "p": {"r": 11300}},
            {"id": "D1", "type": "diode", "pins": [[4, 0], [4, 8]]},
            {"id": "G1", "type": "gnd", "pins": [[0, 8]]}
        ], "wires": [[0, 8, 4, 8]], "labels": [{"name": "A", "at": [4, 0]}], "probes": []})
        .to_string(),
    )
    .unwrap();
    let fs = f.to_str().unwrap();
    let (out, err, code) = bspice(&["op", fs, "--temp", "-40,25,85"]);
    assert_eq!(code, 0, "{err}");
    let v: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(v["sweep"], "temperature");
    let runs = v["runs"].as_array().unwrap();
    assert_eq!(runs.iter().map(|r| r["label"].as_str().unwrap()).collect::<Vec<_>>(), ["-40 °C", "25 °C", "85 °C"]);
    let va = |r: &Value| {
        let res = &r["result"];
        let k = res["net_names"].as_array().unwrap().iter().position(|n| n == "A").unwrap();
        res["node_v"][k].as_f64().unwrap()
    };
    let tc = (va(&runs[2]) - va(&runs[0])) / 125.0;
    assert!((-2.2e-3..-1.5e-3).contains(&tc), "{tc} V/K");

    // corners: 3 supply values times 2 temperatures, labelled supply first
    let (out, err, code) = bspice(&["op", fs, "--corners", "V1=10.8,12,13.2", "--temp", "-40,85", "--out", "csv"]);
    assert_eq!(code, 0, "{err}");
    let head = out.lines().next().unwrap();
    assert_eq!(head, "signal,\"V1 10.8 V, -40 °C\",\"V1 10.8 V, 85 °C\",\"V1 12 V, -40 °C\",\"V1 12 V, 85 °C\",\"V1 13.2 V, -40 °C\",\"V1 13.2 V, 85 °C\"");
    assert!(out.lines().any(|l| l.starts_with("V(A),")), "{out}");

    // a transient as CSV: every signal once per run
    let (out, err, code) = bspice(&["tran", fs, "--stop", "1m", "--max-step", "100u", "--temp", "0 to 50 step 25", "--out", "csv"]);
    assert_eq!(code, 0, "{err}");
    let head = out.lines().next().unwrap();
    assert!(head.contains("V(A) · 0 °C") && head.contains("V(A) · 50 °C"), "{head}");

    // what the runs cannot be, said before any runs
    let (_, err, code) = bspice(&["op", fs, "--temp", "-40 to 125"]);
    assert_eq!(code, 2);
    assert!(err.contains("step"), "{err}");
    let _ = std::fs::remove_dir_all(&dir);
}
