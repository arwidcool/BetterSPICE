// run_ngspice reports progress while it runs, stops on cancel(), and the simulator works again right after.
use std::time::{Duration, Instant};

// tstep 1u: ngspice sizes its output for stop / tstep points up front (tstep 1n asked for 2e8 points = 6 GB and
// failed with "memory required" whenever less RAM was free); the 1 ns pulse edges still keep the run long
const LONG: &str = "* long rc\nV1 in 0 PULSE(0 1 0 1n 1n 5u 10u)\nR1 in out 1k\nC1 out 0 1n\n.tran 1u 200m\n.end\n";
const SHORT: &str = "* short rc\nV1 in 0 DC 1\nR1 in out 1k\nC1 out 0 1u\n.tran 10u 5m\n.end\n";

#[test]
fn progress_then_cancel_then_run_again() {
    bs_ngspice::require_ngspice!();
    let h = std::thread::spawn(|| bs_ngspice::run_ngspice(LONG, None));
    // progress appears while it runs
    let t0 = Instant::now();
    let mut seen = None;
    while t0.elapsed() < Duration::from_secs(20) {
        let p = bs_ngspice::progress();
        if p.busy && p.percent.is_some() {
            seen = Some(p);
            break;
        }
        if h.is_finished() {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    if seen.is_none() && h.is_finished() {
        let r = h.join().unwrap();
        panic!("the long run ended before any progress was seen: {:?}", r.map(|w| (w.x.len(), w.x.last().copied())));
    }
    let p = seen.unwrap_or_else(|| panic!("progress with a percentage while the run is going; last: {:?}", bs_ngspice::progress()));
    assert!(p.elapsed_ms > 0, "{p:?}");
    assert!(bs_ngspice::cancel());
    let r = h.join().unwrap();
    assert_eq!(r.err().map(|e| e.code), Some("NG_CANCELLED"));
    assert!(!bs_ngspice::progress().busy);
    assert!(!bs_ngspice::cancel(), "nothing left to cancel");
    // the next run works normally
    let w = bs_ngspice::run_ngspice(SHORT, None).expect("run after a cancel");
    assert!(w.x.len() > 10 && w.series.iter().any(|s| s.name.eq_ignore_ascii_case("v(out)")), "{:?}", w.series.iter().map(|s| &s.name).collect::<Vec<_>>());
    let t1 = Instant::now();
    let w2 = bs_ngspice::run_ngspice(SHORT, None).expect("second run after a cancel");
    assert!(w2.x.len() > 10 && t1.elapsed() < Duration::from_secs(10));
}
