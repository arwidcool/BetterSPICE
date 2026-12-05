// Cancel during an accurate-mode (ngspice) Simulate: the run stops with "Simulation cancelled." (the UI's cue for a
// cancel, shown as a toast rather than an error banner) and the next run works. Own test binary: ngspice is one
// global instance and cancel() would stop any other test's run.
use std::time::{Duration, Instant};

#[test]
fn cancel_accurate_run_then_run_again() {
    bs_ngspice::require_ngspice!();
    let dir = std::env::temp_dir().join(format!("bs-models-cancel-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("v.lib"), "* vendor\n.subckt BUF in out vcc vee\nE1 out 0 in 0 1\nR1 vcc vee 10k\n.ends\n").unwrap();
    let json = r#"{"bsc":1,"name":"acc","sim":{"simulate":{"stop":20,"maxStep":1e-6}},"parts":[
      {"id":"V1","type":"vpulse","pins":[[0,0],[0,4]],"p":{"v1":0,"v2":1,"period":1e-5}},
      {"id":"U1","type":"subckt","pins":[[0,0],[8,0],[0,4],[0,4]],"p":{"model":"BUF","lib":"v.lib","pinmap":[0,1,2,3]}},
      {"id":"R2","type":"res","pins":[[8,0],[0,4]],"p":{"r":1000}},
      {"id":"G","type":"gnd","pins":[[0,4]]}],"wires":[],"labels":[{"name":"OUT","at":[8,0]}]}"#;
    let d2 = dir.clone();
    // D61: the run is a scoped job, as the app's Simulate is (src-tauri commands.rs simulate_blocking). `busy` comes on with
    // the preparation (finding the model, writing the deck, loading ngspice), and an unscoped run has nothing to stop
    // until ngspice itself starts: the old fixed 300 ms wait for that failed whenever the preparation took longer (a cold
    // catalog read on a loaded PC), with cancel() false. A scoped job is stopped wherever it is
    let h = std::thread::spawn(move || bs_ngspice::scoped(None, || bs_models::accurate::simulate_accurate(json, "tran", &serde_json::json!({}), &d2)));
    let t0 = Instant::now();
    while !bs_ngspice::progress().busy && t0.elapsed() < Duration::from_secs(20) {
        std::thread::sleep(Duration::from_millis(20));
    }
    std::thread::sleep(Duration::from_millis(300));
    assert!(bs_ngspice::progress().busy, "the 20 s transient is still running");
    assert!(bs_ngspice::cancel(), "a run to cancel");
    let e = h.join().unwrap().expect_err("cancelled run");
    assert_eq!(e[0].message, "Simulation cancelled.", "{e:?}");
    assert!(t0.elapsed() < Duration::from_secs(15), "cancel took {:?}", t0.elapsed());
    let short = json.replace("\"stop\":20", "\"stop\":1e-4");
    let again = bs_models::accurate::simulate_accurate(&short, "tran", &serde_json::json!({}), &dir).unwrap_or_else(|e| panic!("run after cancel: {e:?}"));
    assert!(again["waves"]["x"].as_array().is_some_and(|x| x.len() > 10));
    // a Cancel while the bar already shows the run but ngspice has not started (the preparation) stops the job as well
    let d3 = dir.clone();
    let h = std::thread::spawn(move || bs_ngspice::scoped(None, || bs_models::accurate::simulate_accurate(json, "tran", &serde_json::json!({}), &d3)));
    let t1 = Instant::now();
    while !bs_ngspice::progress().busy && t1.elapsed() < Duration::from_secs(20) {
        std::thread::sleep(Duration::from_millis(1));
    }
    assert!(bs_ngspice::cancel(), "a job in its preparation can be cancelled");
    let e = h.join().unwrap().expect_err("cancelled in the preparation");
    assert_eq!(e[0].message, "Simulation cancelled.", "{e:?}");
    assert!(t1.elapsed() < Duration::from_secs(15), "cancel took {:?}", t1.elapsed());
    let _ = std::fs::remove_dir_all(&dir);
}
