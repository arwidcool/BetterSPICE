//! Simulate (accurate mode) re-runs a transient that stops with "timestep too small" once with ngspice's standard
//! convergence aids and says so. The case: the discrete PNP LDO example with U1 on the TI TLV9001 model (the owner's
//! circuit, 2026-10-31): the op-amp recovers from negative saturation as the input leaves dropout at 2.16 ms and its
//! output-clamp switches (10 mV wide, 10 mΩ to 1 TΩ) stopped ngspice at a 200 µs maximum step.

fn example_with_tlv9001(stop: f64) -> Option<String> {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    // the repo's library folder, or the installed model library the tiers point BSPICE_MODELS at
    let has = |r: &std::path::Path| r.join("library/raw/bordodynov/lib/lib/sub/TLV9001.sub").is_file();
    if !has(&root) && !std::env::var_os("BSPICE_MODELS").is_some_and(|m| has(std::path::Path::new(&m))) {
        return None;
    }
    let text = std::fs::read_to_string(root.join("examples/linear-regulators/discrete-pnp-ldo.bsc")).ok()?;
    let mut d: serde_json::Value = serde_json::from_str(&text).ok()?;
    d["sim"]["simulate"]["stop"] = serde_json::json!(stop);
    for p in d["parts"].as_array_mut()? {
        if p["id"] == "U1" {
            let o = p["p"].as_object_mut()?;
            for (k, v) in [("pinmap", serde_json::json!([0, 1, 4, 2, 3])), ("model", "TLV9001".into()), ("lib", "bordodynov/lib/lib/sub/TLV9001.sub".into()), ("libSource", "raw".into()), ("modelId", "03faf28451546961".into()), ("modelLine", 33.into())] {
                o.insert(k.into(), v);
            }
        }
    }
    Some(d.to_string())
}

#[test]
fn timestep_too_small_reruns_with_aids() {
    bs_ngspice::require_ngspice!();
    let Some(json) = example_with_tlv9001(0.1) else { bs_ngspice::skip_test!("model library (library/raw) not here") };
    let base = std::env::temp_dir();
    let r = bs_models::accurate::simulate_accurate(&json, "tran", &serde_json::json!({"probes": ["V(OUT)", "V(IN)"]}), &base).unwrap_or_else(|e| panic!("{e:?}"));
    let aid = r["diags"].as_array().unwrap().iter().find(|d| d["code"] == bs_models::accurate::W_CONVERGENCE_AIDS).unwrap_or_else(|| panic!("no aids warning: {}", r["diags"]));
    let msg = aid["message"].as_str().unwrap();
    assert!(msg.contains("timestep too small") && msg.contains("near Q1") && msg.contains("method=gear"), "{msg}");
    assert_eq!(aid["parts"], serde_json::json!(["Q1"]));
    let net = r["netlist"].as_str().unwrap();
    let tail: Vec<&str> = net.lines().rev().take(3).collect();
    assert!(tail[2] == ".options method=gear itl4=100" && tail[1].starts_with(".tran ") && tail[1].ends_with(" 0 2e-5"), "{tail:?}");
    let w: bs_ngspice::NgWaves = serde_json::from_value(r["waves"].clone()).unwrap();
    assert!((w.x.last().copied().unwrap_or(0.0) - 0.1).abs() < 1e-9, "the whole 100 ms ran");
    let (vin, vout) = (&w.get("V(IN)").unwrap().values, &w.get("V(OUT)").unwrap().values);
    // regulation (3.3 V nominal from 2 x 1.65 V) above 4 V in, dropout of about 50 mV at the 3 V minimum
    for (i, o) in vin.iter().zip(vout) {
        if *i > 4.0 {
            assert!((o - 3.3).abs() < 0.01, "Vout {o} at Vin {i}");
        }
    }
    let lo = vout.iter().cloned().fold(f64::INFINITY, f64::min);
    assert!((2.85..3.0).contains(&lo), "dropout minimum {lo}");
}

#[test]
fn a_circuit_that_runs_takes_no_retry() {
    bs_ngspice::require_ngspice!();
    let Some(json) = example_with_tlv9001(0.1) else { bs_ngspice::skip_test!("model library (library/raw) not here") };
    // the aids' own setup from the start: the first run succeeds, so there is no second run and no warning
    let r = bs_models::accurate::simulate_accurate(&json, "tran", &serde_json::json!({"maxStep": "20u", "method": "gear"}), &std::env::temp_dir()).unwrap_or_else(|e| panic!("{e:?}"));
    assert!(!r["diags"].to_string().contains("W_CONVERGENCE_AIDS"), "{}", r["diags"]);
    assert!(!r["netlist"].as_str().unwrap().contains("itl4=100"));
}
