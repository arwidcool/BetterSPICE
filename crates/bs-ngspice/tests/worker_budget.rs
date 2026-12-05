//! RV1 (0.8.0 review): a run that goes to a worker process keeps the caller's memory budget (`budget::with`) and point cap
//! (`budget::with_max_points`). Both are thread-local in the calling process, and the job sent to a worker carried
//! neither, so a run there had no limit at all. Since FX4 (00f75cfe4) every run after a deck that made ngspice call its
//! exit handler goes to a worker for the rest of the session, so from then on the app's vendor transients were no longer
//! stopped at the memory limit (docs/MODELS.md, Memory of a vendor run) and the DC-start helper's settling power-up ran
//! on for minutes past its 5,000-point rule (FX5 614ac79df).

#[test]
#[ignore = "the ngspice worker process of the test below"]
fn worker_entry() {
    std::process::exit(bs_ngspice::worker_main());
}

/// An undefined parameter in a subcircuit header: ngspice calls its exit handler while it reads the deck (tests/fatal_parse.rs).
const BAD: &str = "* undefined parameter
.subckt G a b params: vcc1={vcc}
R1 a b {vcc1}
.ends
X1 n 0 G
V1 n 0 DC 1
.op
.end
";

/// A 100 kHz square wave into an RC: ngspice puts points at every edge, so 10 ms makes far more than 5,000 (tests/max_points.rs).
const SWITCHING: &str = "* switching
V1 IN 0 PULSE(0 5 0 10n 10n 5u 10u)
R1 IN OUT 1k
C1 OUT 0 1n
.tran 1u 10m 0 1u
.end
";

#[test]
fn a_run_in_a_worker_keeps_the_callers_budget_and_point_cap() {
    bs_ngspice::require_ngspice!();
    bs_ngspice::set_worker_command(std::env::current_exe().unwrap(), vec!["--ignored".into(), "--exact".into(), "worker_entry".into(), "--nocapture".into()]);
    // after this deck every later run of the process goes to a worker (SUSPECT, or STUCK when its ngspice is dead)
    assert!(bs_ngspice::run_ngspice(BAD, None).is_err(), "the deck with an undefined parameter must be refused");
    // the worker answers at all (no cap, no budget)
    let full = bs_ngspice::run_ngspice(SWITCHING, None).expect("the plain run, in a worker");
    assert!(full.x.len() > 5000, "the deck must make more than 5,000 points: {}", full.x.len());
    // the point cap goes with the job
    let capped = bs_ngspice::budget::with_max_points(5000, || bs_ngspice::run_ngspice(SWITCHING, None));
    assert_eq!(capped.as_ref().map(|w| w.x.len()).map_err(|e| e.code), Err("NG_POINTS"), "the capped run in a worker must stop past its points: {:?}", capped.as_ref().err());
    // the memory budget goes with the job: 100 kB, where 0.2 s of the square wave makes about 800,000 points of 4 vectors
    // (the 10 ms run ends before the budget's first look, in this process too)
    let b = bs_ngspice::budget::Budget { limit: 1e5, factor: 3.0, from: "--max-memory".into(), advice: "the advice".into() };
    let over = bs_ngspice::budget::with(b, || bs_ngspice::run_ngspice(&SWITCHING.replace(".tran 1u 10m", ".tran 1u 0.2"), None));
    let e = over.expect_err("the run over its budget in a worker must stop");
    assert_eq!(e.code, "NG_MEMORY", "{e:?}");
    assert!(e.message.contains("(--max-memory)") && e.fix == "the advice", "{e:?}");
    // and neither stays with the worker: the next plain run is whole
    let again = bs_ngspice::run_ngspice(SWITCHING, None).expect("the run after them");
    assert_eq!(again.x.len(), full.x.len());
    // RV1-2: while the run is in a worker, progress() projects its size with the caller's budget, as for a run here
    let runner = std::thread::spawn(|| {
        let b = bs_ngspice::budget::Budget { limit: 4e10, factor: 3.0, from: "--max-memory".into(), advice: String::new() };
        bs_ngspice::budget::with(b, || bs_ngspice::run_ngspice(&SWITCHING.replace(".tran 1u 10m", ".tran 1u 0.1"), None))
    });
    let mut seen = None;
    while !runner.is_finished() {
        if let Some(m) = bs_ngspice::progress().memory.filter(|m| m.projected_need.is_some()) {
            seen = Some(m);
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    let w = runner.join().unwrap().expect("the 0.1 s run within its budget");
    let m = seen.expect("a projection while the worker ran");
    assert_eq!(m.signals, 3, "{m:?}");
    assert!(m.points > 1000 && (m.points as usize) < w.x.len(), "{m:?} of {}", w.x.len());
    assert_eq!((m.limit, m.limit_from.as_deref()), (Some(4e10), Some("--max-memory")), "{m:?}");
    let need = m.projected_need.unwrap();
    assert!((need - 3.0 * m.projected_bytes.unwrap()).abs() < 1.0, "{m:?}");
}
