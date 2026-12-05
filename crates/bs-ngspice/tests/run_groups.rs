//! Cancelling one job among several: the values of a parameter step run side by side (in-process and in worker
//! processes). When one fails, the others of its group stop, also one still waiting for its turn; another group's run
//! goes on. Cancel stops a queued job as well as the running ones.
use std::time::{Duration, Instant};

// a few seconds in ngspice: long enough to cancel, short enough to finish when it must
const LONG: &str = "* long rc\nV1 in 0 PULSE(0 1 0 1n 1n 5u 10u)\nR1 in out 1k\nC1 out 0 1n\n.tran 1u 200m\n.end\n";
const SHORT: &str = "* short rc\nV1 in 0 DC 1\nR1 in out 1k\nC1 out 0 1u\n.tran 10u 5m\n.end\n";

/// This test binary is also the worker process: `<test exe> --ignored --exact worker_entry --nocapture`. (libtest's own
/// lines on stdout are skipped by the protocol.)
#[test]
#[ignore = "the worker process of groups_and_queued_jobs"]
fn worker_entry() {
    std::process::exit(bs_ngspice::worker_main());
}

/// The app closes or crashes during a parameter step: the worker's stdin closes and it stops at once, not when its
/// run is over.
#[test]
fn a_worker_stops_when_the_app_is_gone() {
    bs_ngspice::require_ngspice!();
    use std::io::{BufRead, Write};
    use std::process::{Command, Stdio};
    let mut w = Command::new(std::env::current_exe().unwrap()).args(["--ignored", "--exact", "worker_entry", "--nocapture"]).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().unwrap();
    let mut stdin = w.stdin.take().unwrap();
    let job = serde_json::json!({ "netlist": LONG, "analysis": null, "omp": 1 });
    writeln!(stdin, "{job}").unwrap();
    stdin.flush().unwrap();
    // its first progress line: the run is going
    let mut out = std::io::BufReader::new(w.stdout.take().unwrap());
    let mut line = String::new();
    loop {
        line.clear();
        assert!(out.read_line(&mut line).unwrap() > 0, "the worker ended before its run started");
        if line.starts_with("%%") {
            break;
        }
    }
    drop(stdin);
    let t0 = Instant::now();
    let st = loop {
        if let Some(st) = w.try_wait().unwrap() {
            break Some(st);
        }
        if t0.elapsed() > Duration::from_secs(10) {
            break None;
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    if st.is_none() {
        let _ = w.kill();
    }
    let _ = w.wait();
    assert!(st.is_some(), "the worker is still running 10 s after its stdin closed");
}

fn wait_for(what: &str, secs: u64, ok: impl Fn() -> bool) {
    let t0 = Instant::now();
    while !ok() {
        assert!(t0.elapsed() < Duration::from_secs(secs), "timed out waiting for {what}: {:?}", bs_ngspice::progress());
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// All in one test: the pool, the groups and ngspice are process-global.
#[test]
fn groups_and_queued_jobs() {
    bs_ngspice::require_ngspice!();
    bs_ngspice::set_worker_command(std::env::current_exe().unwrap(), vec!["--ignored".into(), "--exact".into(), "worker_entry".into(), "--nocapture".into()]);
    bs_ngspice::set_parallel(4);
    let job = |group: Option<u64>, deck: &'static str| std::thread::spawn(move || bs_ngspice::scoped(group, || bs_ngspice::run_ngspice(deck, None).map(|w| w.x.len()).map_err(|e| e.code)));

    // one value in-process, two in workers; another group's long run beside them
    let g1 = 1_000_001u64;
    let a = job(Some(g1), LONG);
    wait_for("the first run in ngspice", 20, || bs_ngspice::progress().busy);
    let b = job(Some(g1), LONG);
    wait_for("the second run in a worker", 20, || bs_ngspice::remote_runs() >= 1);
    let other = job(Some(2_000_002), SHORT);
    let c = job(Some(g1), LONG);
    wait_for("the third run in a worker", 20, || bs_ngspice::remote_runs() >= 2);
    let t0 = Instant::now();
    assert!(bs_ngspice::cancel_group(g1), "its runs were going");
    assert_eq!(a.join().unwrap(), Err("NG_CANCELLED"));
    assert_eq!(b.join().unwrap(), Err("NG_CANCELLED"));
    assert_eq!(c.join().unwrap(), Err("NG_CANCELLED"));
    assert!(t0.elapsed() < Duration::from_secs(15), "took {:?}", t0.elapsed());
    assert!(other.join().unwrap().is_ok(), "another group's run goes on");
    // a value that starts after the failure does not run at all
    assert_eq!(job(Some(g1), SHORT).join().unwrap(), Err("NG_CANCELLED"));
    assert!(!bs_ngspice::cancel_group(g1), "nothing of that group is left");
    // a new step's values run
    assert!(job(Some(3_000_003), SHORT).join().unwrap().is_ok());

    // Threads 1: one lane, the second job waits for the session. Cancel stops the running one and the waiting one
    bs_ngspice::set_parallel(1);
    let a = job(None, LONG);
    wait_for("the run in ngspice", 20, || bs_ngspice::progress().busy);
    let b = job(None, LONG);
    wait_for("the second job in the queue", 20, || bs_ngspice::progress().queued >= 1);
    assert!(bs_ngspice::cancel());
    assert_eq!(a.join().unwrap(), Err("NG_CANCELLED"));
    assert_eq!(b.join().unwrap(), Err("NG_CANCELLED"), "a queued job does not start after Cancel");
    // Cancel while a job prepares its deck: it does not start either, and the job after it does
    let (tx, rx) = std::sync::mpsc::channel::<()>();
    let (ready_tx, ready_rx) = std::sync::mpsc::channel::<()>();
    let prep = std::thread::spawn(move || {
        bs_ngspice::scoped(None, || {
            ready_tx.send(()).unwrap();
            rx.recv().unwrap();
            bs_ngspice::run_ngspice(SHORT, None).map(|_| ()).map_err(|e| e.code)
        })
    });
    ready_rx.recv().unwrap();
    assert!(bs_ngspice::cancel(), "a job is going, though not in ngspice yet");
    tx.send(()).unwrap();
    assert_eq!(prep.join().unwrap(), Err("NG_CANCELLED"));
    assert!(job(None, SHORT).join().unwrap().is_ok());
    assert!(!bs_ngspice::cancel(), "nothing left");
}
