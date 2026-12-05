//! A circuit or model file must not make ngspice read a file by an absolute path through a code model
//! (`filesource` here; `d_source`, `table2D` and `table3D` the same way; `d_state` only from BetterSPICE's own state
//! folder, below). Its own test binary: one ngspice per process.

#[test]
fn a_code_model_does_not_read_a_file_by_absolute_path() {
    bs_ngspice::require_ngspice!();
    let d = std::env::temp_dir().join(format!("bs-deck-file-read-{}", std::process::id()));
    std::fs::create_dir_all(&d).unwrap();
    let f = d.join("outside.txt");
    std::fs::write(&f, "0 1.234\n1 1.234\n").unwrap();
    let p = f.to_string_lossy().replace('\\', "/");
    let deck = format!(
        "* t\nV1 a 0 1\nR1 a 0 1k\na1 %vd([out 0]) src\n.model src filesource(file=\"{p}\" amploffset=[0] amplscale=[1] timeoffset=0 timescale=1 timerelative=false amplstep=false)\nR2 out 0 1k\n.tran 0.1m 1m\n.end\n"
    );
    let r = bs_ngspice::run_ngspice(&deck, None);
    let _ = std::fs::remove_dir_all(&d);
    if let Ok(w) = r {
        let last = w.get("V(OUT)").and_then(|s| s.values.last().copied());
        assert!(last.map_or(true, |v| (v - 1.234).abs() > 1e-6), "ngspice read {p} from the deck: V(OUT) = {last:?}");
    }
}

/// The circuit around a left-out card still runs, and the run's warning names what was left out and why.
#[test]
fn a_left_out_code_model_is_named_in_the_warning() {
    bs_ngspice::require_ngspice!();
    let deck = "* t\nV1 a 0 2\nR1 a b 1k\nR2 b 0 1k\n.model src filesource(file=\"x.txt\")\n.model buf d_buffer(rise_delay=1n fall_delay=1n)\n.op\n.end\n";
    let w = bs_ngspice::run_ngspice(deck, None).unwrap_or_else(|e| panic!("{e}"));
    let v = w.get("V(B)").and_then(|s| s.values.last().copied());
    assert!(v.is_some_and(|v| (v - 1.0).abs() < 1e-9), "V(B) = {v:?}");
    assert!(
        w.warnings.iter().any(|l| l.contains("1 line(s) of the deck were left out") && l.contains("the model type filesource (reads a file)")),
        "{:?}",
        w.warnings
    );
}

/// `p` as ngspice 47 can take it in a quoted model parameter: on Windows (paths without case) the whole lower-case
/// words `temp`, `temper` and `vt` in capitals (ngspice crashed on them, FX4); elsewhere as it is.
fn ngspice_path(p: &std::path::Path) -> String {
    let s = p.to_string_lossy().replace('\\', "/");
    if !cfg!(windows) {
        return s;
    }
    let mut out = String::new();
    let mut w = String::new();
    for c in s.chars().chain(std::iter::once('\0')) {
        if c.is_ascii_alphanumeric() || c == '_' {
            w.push(c);
            continue;
        }
        out.push_str(&if ["temp", "temper", "vt"].contains(&w.as_str()) { w.to_ascii_uppercase() } else { w.clone() });
        w.clear();
        if c != '\0' {
            out.push(c);
        }
    }
    out
}

/// Item 2.10: a d_state table is read only from BetterSPICE's own state folder, where the deck builder copies a
/// vendor library's table; the same table by an absolute path elsewhere, or by a path through `..` out of the own
/// folder, is left out (the run then has no model for the counter).
#[test]
fn a_d_state_table_is_read_only_from_the_own_state_folder() {
    bs_ngspice::require_ngspice!();
    let pid = std::process::id();
    let own_dir = bs_ngspice::deck_allow::state_file_dirs().remove(0);
    let out_dir = std::env::temp_dir().join(format!("bs-deck-file-read-st-{pid}"));
    let name = format!("bs-deck-file-read-{pid}.txt");
    // one state whose output is high
    let table = "0 1s 0 -> 0\n0 1s 1 -> 0\n";
    for d in [&own_dir, &out_dir] {
        std::fs::create_dir_all(d).unwrap();
        std::fs::write(d.join(&name), table).unwrap();
    }
    let q_high = |p: &str| {
        let deck = format!(
            "* t\nV1 clk 0 PULSE(0 5 0.1m 1u 1u 0.1m 0.2m)\nacount [low] clk low [iq] tab\nalow low low\nabuf iq q buf\n\
.model low d_pulldown\n.model tab d_state(state_file=\"{p}\")\n.model buf d_buffer(rise_delay=1n fall_delay=1n)\nRQ q 0 1meg\n.tran 10u 1m\n.end\n"
        );
        match bs_ngspice::run_ngspice(&deck, None) {
            Ok(w) => w.get("V(Q)").and_then(|s| s.values.last().copied()).is_some_and(|v| v > 2.0),
            Err(_) => false,
        }
    };
    let own = ngspice_path(&own_dir.join(&name));
    let outside = ngspice_path(&out_dir.join(&name));
    let up = ngspice_path(&own_dir.join("..").join(out_dir.file_name().unwrap()).join(&name));
    let (r_out, r_up, r_own) = (q_high(&outside), q_high(&up), q_high(&own));
    let _ = std::fs::remove_dir_all(&out_dir);
    let _ = std::fs::remove_file(own_dir.join(&name));
    assert!(!r_out, "ngspice read the table at {outside}");
    assert!(!r_up, "ngspice read the table at {up}");
    assert!(r_own, "the table in the own state folder did not load: {own}");
}
