//! An operating point that does not converge never checks ngspice's stop flag. Cancel returns, but ngspice keeps its
//! thread, and the next run used to hang for good: it now goes to a worker process, or is refused without one.
use std::time::{Duration, Instant};

// a diode with IS = 1e18 A: optran goes on and on (found by fuzzing part values)
const STUBBORN: &str = "* stubborn
V1 IN 0 DC 0 SIN(0 5e0 1e3 0 0 0)
C1 IN OUT 1e-5
D1 0 OUT DM
RL OUT 0 1e5
.model DM D(IS=1e18 N=1.752e0 RS=5.68e-1 CJO=4e-12 VJ=1e0 M=5e-1 FC=5e-1 TT=0 BV=1e2 IBV=1e-3)
.op
.end
";
const SHORT: &str = "* short\nV1 in 0 DC 1\nR1 in out 1k\nR2 out 0 3k\n.op\n.end\n";

#[test]
#[ignore = "the worker process of a_stuck_run_does_not_block_the_next_one"]
fn worker_entry() {
    std::process::exit(bs_ngspice::worker_main());
}

#[test]
fn a_stuck_run_does_not_block_the_next_one() {
    bs_ngspice::require_ngspice!();
    let h = std::thread::spawn(|| bs_ngspice::run_ngspice(STUBBORN, None).map(|_| ()).map_err(|e| (e.code, e.message, e.fix)));
    let t0 = Instant::now();
    while !bs_ngspice::progress().busy {
        // the Mac build of ngspice gives up on this deck at once ("singular matrix"): nothing gets stuck
        if h.is_finished() {
            eprintln!("this ngspice finished with the deck at once: {:?}; nothing to test", h.join().unwrap().err());
            return;
        }
        assert!(t0.elapsed() < Duration::from_secs(20), "it never started");
        std::thread::sleep(Duration::from_millis(20));
    }
    std::thread::sleep(Duration::from_secs(2));
    if h.is_finished() {
        eprintln!("this ngspice converged on the deck; nothing to test");
        return;
    }
    assert!(bs_ngspice::cancel());
    let cancelled = h.join().unwrap().unwrap_err();
    assert_eq!(cancelled.0, "NG_CANCELLED");
    // the user is told that ngspice did not stop, what that costs and what the choice is
    assert!(cancelled.1.contains("did not stop"), "{cancelled:?}");
    assert!(cancelled.2.contains("processor core") && cancelled.2.contains("restart the program"), "{cancelled:?}");
    assert!(bs_ngspice::is_stuck());

    // no worker program: a clear refusal, at once
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(bs_ngspice::run_ngspice(SHORT, None).map(|_| ()).map_err(|e| (e.code, e.message)));
    });
    let r = rx.recv_timeout(Duration::from_secs(20)).expect("the next run hangs");
    let e = r.expect_err("this process's ngspice is stuck");
    assert!(e.1.contains("could not stop"), "{e:?}");

    // with one: the run works, on Threads 1 too
    bs_ngspice::set_worker_command(std::env::current_exe().unwrap(), vec!["--ignored".into(), "--exact".into(), "worker_entry".into(), "--nocapture".into()]);
    bs_ngspice::set_parallel(1);
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(bs_ngspice::run_ngspice(SHORT, None).map(|w| w.get("V(OUT)").map(|s| s.values[0])).map_err(|e| e.to_string()));
    });
    let v = rx.recv_timeout(Duration::from_secs(30)).expect("the next run hangs").unwrap();
    assert!((v.unwrap() - 0.75).abs() < 1e-9);
    // the stuck thread would keep the test process alive at exit on some systems
    std::process::exit(0);
}
