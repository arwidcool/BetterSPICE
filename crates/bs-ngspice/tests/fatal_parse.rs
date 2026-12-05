//! A deck ngspice cannot even parse (an undefined parameter in a subcircuit header: the raw 74HC00 text, `vcc1={vcc}`)
//! makes ngspice call its exit handler and says it "cannot recover and awaits to be reset". The raw-text-first path
//! then ran the converted text in the same ngspice: the process died (0xC0000374 / 0xC0000005 in about half of the
//! attempts) or the second deck failed. A failed deck must leave the next run able to work, with the right answer.
const BAD: &str = "* undefined parameter
.subckt G a b params: vcc1={vcc}
R1 a b {vcc1}
.ends
X1 n 0 G
V1 n 0 DC 1
.op
.end
";

const GOOD: &str = "* divider
V1 n 0 DC 10
R1 n m 1k
R2 m 0 3k
.op
.end
";

#[test]
fn a_fatal_parse_error_does_not_take_the_next_run_down() {
    bs_ngspice::require_ngspice!();
    // with a worker (BSPICE_EXE = a bspice build) the run after the fatal error is answered there; without one it
    // is refused with a message that says what to do. Either way the process lives and nothing is half-answered.
    let worker = std::env::var_os("BSPICE_EXE");
    if let Some(exe) = &worker {
        bs_ngspice::set_worker_command(std::path::PathBuf::from(exe), vec!["ngspice-worker".to_string()]);
    }
    let bad = bs_ngspice::run_ngspice(BAD, None);
    assert!(bad.is_err(), "the deck with an undefined parameter must be refused");
    for round in 0..4 {
        match bs_ngspice::run_ngspice(GOOD, None) {
            Ok(good) => {
                assert!(worker.is_some(), "round {round}: a run in the retired ngspice cannot have worked");
                let m = good.get("m").or_else(|| good.get("v(m)")).expect("node m");
                assert!((m.values[0] - 7.5).abs() < 1e-9, "round {round}: V(m) = {}", m.values[0]);
            }
            Err(e) => {
                assert!(worker.is_none(), "round {round}: with a worker the run must succeed: {e:?}");
                assert!(e.message.contains("fatal error") && e.fix.contains("Restart"), "round {round}: {e:?}");
            }
        }
    }
}
