//! A quoted text on an element card that holds the word `temp`, `temper` or `vt` (a stimulus file in a temp folder:
//! `FILE="C:/Temp/x.stm"`) stopped ngspice 47 for the rest of the session ("cannot recover and awaits to be reset"),
//! or ended the process, on U, URC and X cards. Such a card must not reach ngspice: the run goes on without it, the
//! warning names it, and the next run works.
//!
//! The deck runs in a child process (this test binary again), so ngspice stopping or ending its process fails the
//! test with a message instead of taking the test run down; the child is killed after 60 s, so nothing hangs.

const BAD: &str = "* quoted temp on an element card
V1 in 0 2
R1 in m 1k
R2 m 0 1k
U1 FSTIM(1) $G_DPWR $G_DGND out IO_STD FILE=\"C:/Temp/stim.stm\"
.model IO_STD UIO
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

fn v_m(w: &bs_ngspice::NgWaves) -> Option<f64> {
    w.get("m").or_else(|| w.get("V(M)")).or_else(|| w.get("v(m)")).and_then(|s| s.values.last().copied())
}

/// The child: run the deck, then a plain one in the same ngspice, and print what happened.
#[test]
#[ignore = "run by a_quoted_temp_on_an_element_card_does_not_stop_ngspice in a child process"]
fn child_entry() {
    let bad = bs_ngspice::run_ngspice(BAD, None);
    match &bad {
        Ok(w) => println!("BAD ok m={:?} warnings={:?}", v_m(w), w.warnings),
        Err(e) => println!("BAD err {} {}", e.code, e.message),
    }
    println!("STUCK {}", bs_ngspice::is_stuck());
    match bs_ngspice::run_ngspice(GOOD, None) {
        Ok(w) => println!("GOOD m={:?}", v_m(&w)),
        Err(e) => println!("GOOD err {} {}", e.code, e.message),
    }
    println!("CHILD DONE");
}

#[test]
fn a_quoted_temp_on_an_element_card_does_not_stop_ngspice() {
    bs_ngspice::require_ngspice!();
    let mut child = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--ignored", "--exact", "child_entry", "--nocapture", "--test-threads=1"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let t0 = std::time::Instant::now();
    let status = loop {
        if let Some(s) = child.try_wait().unwrap() {
            break Some(s);
        }
        if t0.elapsed() > std::time::Duration::from_secs(60) {
            let _ = child.kill();
            let _ = child.wait();
            break None;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    };
    let mut out = String::new();
    if let Some(mut o) = child.stdout.take() {
        use std::io::Read;
        let _ = o.read_to_string(&mut out);
    }
    let status = status.unwrap_or_else(|| panic!("the child did not finish in 60 s: {out}"));
    assert!(status.success() && out.contains("CHILD DONE"), "the child process ended ({status}): ngspice took it down\n{out}");
    assert!(out.contains("STUCK false"), "ngspice stopped for the rest of the session\n{out}");
    assert!(out.contains("GOOD m=Some(7.5"), "the next run did not work\n{out}");
    // (the first line printed follows libtest's "test child_entry ... " on the same line)
    let bad = out.lines().find_map(|l| l.find("BAD ").map(|i| &l[i..])).unwrap_or("");
    assert!(bad.starts_with("BAD ok m=Some(1.0") || bad.starts_with("BAD ok m=Some(0.99999"), "the circuit around the card did not run: {bad}");
    assert!(bad.contains("left out") && bad.contains("in quotes"), "the warning does not name the left-out card: {bad}");
}
