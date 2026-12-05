//! The validate and equiv workers run many models in one process. A deck ngspice cannot even parse (an undefined
//! parameter in a subcircuit header, as in the raw 74HC00 text) makes ngspice call its exit handler; sometimes the
//! library goes on working, sometimes every later command is refused or kills the process. The worker ends itself
//! only when a failure is `fatal`. So after such a deck either its own failure is fatal (the worker restarts before
//! the next model), or the next model, an innocent one, must still run and give the right answer: it must never carry
//! the failure (or the crash) that the earlier deck caused.

use bs_models::ng::{self, Mode};
use std::time::Duration;

const BAD: &str = "* undefined parameter
.subckt G a b params: vcc1={vcc}
R1 a b {vcc1}
.ends
X1 n 0 G
V1 n 0 DC 1
.op
.end";

const GOOD: &str = "* divider
V1 n 0 DC 10
R1 n m 1k
R2 m 0 3k
.op
.end";

fn lines(s: &str) -> Vec<String> {
    s.lines().map(|l| l.to_string()).collect()
}

#[test]
fn a_model_after_an_exit_handler_deck_is_not_blamed_for_it() {
    bs_ngspice::require_ngspice!();
    for mode in [Mode::Ltpsa, Mode::Native] {
        let bad = ng::run(&lines(BAD), mode, Duration::from_secs(10));
        let f = bad.expect_err("the deck with an undefined parameter must be refused");
        eprintln!("{mode:?}: the bad deck: fatal {} kind {}: {}", f.fatal, f.kind, f.message);
        if f.fatal {
            // the worker ends after this model (validate.rs / equiv.rs `dead`): the next one gets a fresh ngspice
            continue;
        }
        for round in 0..3 {
            match ng::run(&lines(GOOD), mode, Duration::from_secs(10)) {
                Ok(p) => {
                    let m = p.v.get("v(m)").or_else(|| p.v.get("m")).unwrap_or_else(|| panic!("{mode:?} round {round}: node m in {:?}", p.v.keys().collect::<Vec<_>>()));
                    assert!((m[0] - 7.5).abs() < 1e-9, "{mode:?} round {round}: V(m) = {}", m[0]);
                }
                Err(e) => panic!("{mode:?} round {round}: an innocent model failed after a deck that called the exit handler, which was not marked fatal (`{}`): {} {}", f.message, e.kind, e.message),
            }
        }
    }
}
