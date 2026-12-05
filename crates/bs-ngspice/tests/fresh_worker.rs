//! `in_fresh_workers`: an Auto-step retry after a failed vendor deck runs in a new ngspice process. After the LM5116
//! buck failed at 40 ns, this process's ngspice (and the worker that ran the failed deck) no longer loaded the same
//! converted deck at 2 us ("Undefined parameter [l]"), while a new process ran it.
const GOOD: &str = "* divider
V1 n 0 DC 10
R1 n m 1k
R2 m 0 3k
.op
.end
";

fn v_m(w: &bs_ngspice::NgWaves) -> f64 {
    w.get("m").or_else(|| w.get("v(m)")).expect("node m").values[0]
}

#[test]
fn a_fresh_worker_run_gives_the_same_answer_in_a_new_process() {
    bs_ngspice::require_ngspice!();
    // without a worker command the runs stay in this process (a library caller that set none)
    let before = bs_ngspice::fresh_runs();
    if std::env::var_os("BSPICE_EXE").is_none() {
        let w = bs_ngspice::in_fresh_workers(|| bs_ngspice::run_ngspice(GOOD, None)).unwrap();
        assert!((v_m(&w) - 7.5).abs() < 1e-9);
        assert_eq!(bs_ngspice::fresh_runs(), before, "no worker command: in-process");
        return;
    }
    let exe = std::env::var_os("BSPICE_EXE").unwrap();
    bs_ngspice::set_worker_command(std::path::PathBuf::from(exe), vec!["ngspice-worker".to_string()]);
    // each run in the scope gets its own new worker (two runs, two workers), and the scope ends with the call
    let (a, b) = bs_ngspice::in_fresh_workers(|| (bs_ngspice::run_ngspice(GOOD, None), bs_ngspice::run_ngspice(GOOD, None)));
    assert!((v_m(&a.unwrap()) - 7.5).abs() < 1e-9);
    assert!((v_m(&b.unwrap()) - 7.5).abs() < 1e-9);
    assert_eq!(bs_ngspice::fresh_runs(), before + 2);
    let c = bs_ngspice::run_ngspice(GOOD, None).unwrap();
    assert!((v_m(&c) - 7.5).abs() < 1e-9);
    assert_eq!(bs_ngspice::fresh_runs(), before + 2, "outside the scope runs go the usual way");
}
