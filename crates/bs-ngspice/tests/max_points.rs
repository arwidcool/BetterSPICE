//! FX5: budget::with_max_points stops a transient once it has made more points than allowed (NG_POINTS), and only
//! inside it. bs_models::accurate's settling power-up uses it: a switching circuit there made a 0.1 s run of every node for
//! minutes, which the memory budget then took for the user's own run (E_MEMORY on the UC3843 boost example).

// a 100 kHz square wave into an RC: ngspice puts points at every edge, so 10 ms makes far more than 5,000
const SWITCHING: &str = "* switching
V1 IN 0 PULSE(0 5 0 10n 10n 5u 10u)
R1 IN OUT 1k
C1 OUT 0 1n
.tran 1u 10m 0 1u
.end
";

#[test]
fn a_capped_run_stops_past_its_points_and_an_uncapped_one_runs_on() {
    bs_ngspice::require_ngspice!();
    let full = bs_ngspice::run_ngspice(SWITCHING, None).expect("the plain run");
    assert!(full.x.len() > 5000, "the deck must make more than 5,000 points: {}", full.x.len());
    let capped = bs_ngspice::budget::with_max_points(5000, || bs_ngspice::run_ngspice(SWITCHING, None));
    let e = capped.expect_err("the capped run must stop");
    assert_eq!(e.code, "NG_POINTS", "{e:?}");
    // the cap ends with the closure: the next run on this thread is whole again
    let again = bs_ngspice::run_ngspice(SWITCHING, None).expect("the run after the cap");
    assert_eq!(again.x.len(), full.x.len());
    // a run that stays under the cap is untouched
    let short = bs_ngspice::budget::with_max_points(5000, || bs_ngspice::run_ngspice(&SWITCHING.replace(".tran 1u 10m 0 1u", ".tran 1u 100u 0 1u"), None)).expect("a short run");
    assert!(short.x.len() < 5000 && short.x.len() > 10, "{}", short.x.len());
}
