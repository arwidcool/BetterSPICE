//! An operating point that never ends has a time limit and says what happened; Cancel on one ngspice cannot stop
//! tells the user too. (BSPICE_NG_OP_S is set to 3 s here; the app's default is 120 s.)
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

#[test]
fn an_operating_point_that_never_ends_stops_with_a_clear_message() {
    bs_ngspice::require_ngspice!();
    std::env::set_var("BSPICE_NG_OP_S", "3");
    let t0 = Instant::now();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(bs_ngspice::run_ngspice(STUBBORN, None).map(|_| ()));
    });
    let r = rx.recv_timeout(Duration::from_secs(60)).expect("no answer: the operating point has no time limit");
    match r {
        Ok(()) => eprintln!("this ngspice converged on the deck; nothing to test"),
        // the Mac build of ngspice gives up on this deck at once ("singular matrix") instead of running on
        Err(e) if e.code == "NG_RUN" && t0.elapsed() < Duration::from_secs(3) => eprintln!("this ngspice failed on the deck at once ({}); nothing to test", e.message),
        Err(e) => {
            assert_eq!(e.code, "NG_OP_STALLED", "{e:?}");
            assert!(e.message.contains("operating point") && e.message.contains("3 s"), "{e:?}");
            assert!(t0.elapsed() < Duration::from_secs(30), "{:?}", t0.elapsed());
            // ngspice did not stop: the message says it keeps a core, and what to do
            if bs_ngspice::is_stuck() {
                assert!(e.fix.contains("restart the program"), "{e:?}");
                assert!(e.fix.contains("processor core"), "{e:?}");
            }
        }
    }
    // the stuck thread would keep the test process alive at exit on some systems
    eprintln!("op_limit: ok after {:?}, stuck={}", t0.elapsed(), bs_ngspice::is_stuck());
    std::process::exit(0);
}
