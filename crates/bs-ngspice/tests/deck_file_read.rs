//! A circuit or model file must not make ngspice read a file by an absolute path through a code model
//! (`filesource` here; `d_source`, `d_state`, `table2D` and `table3D` the same way). Its own test binary: one ngspice
//! per process.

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
