//! The log files BSIM3 / BSIM4 model checks write into the working folder (the circuit's folder after a double click)
//! are moved to the temp folder after the run.
use std::path::PathBuf;

const B3: &str = "* bsim3\nVdd d 0 DC 3\nVg g 0 DC 1.5\nM1 d g 0 0 N1 W=10u L=0.35u\n.model N1 nmos level=49 version=3.2.4\n.tran 1u 10u\n.end\n";
const B4: &str = "* bsim4 out of range\nVdd d 0 DC 1.2\nVg g 0 DC 0.8\nM1 d g 0 0 N1 W=1n L=1n\n.model N1 nmos level=54 version=4.8.0 tox=1e-12 toxe=1e-12\n.tran 1u 10u\n.end\n";

fn names(d: &PathBuf) -> Vec<String> {
    let mut v: Vec<String> = std::fs::read_dir(d).unwrap().flatten().map(|e| e.file_name().to_string_lossy().to_string()).collect();
    v.sort();
    v
}

#[test]
fn model_check_logs_do_not_land_in_the_working_folder() {
    let Some(dll) = bs_ngspice::find_library() else { bs_ngspice::skip_test!("ngspice library not found") };
    std::env::set_var("BSPICE_NGSPICE", dll);
    let work = std::env::temp_dir().join(format!("bs-model-logs-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&work);
    std::fs::create_dir_all(&work).unwrap();
    // an unrelated file next to the "circuit" must stay
    std::fs::write(work.join("circuit.bsc"), "{}").unwrap();
    std::env::set_current_dir(&work).unwrap();
    let logs = std::env::temp_dir().join("bspice-ngspice-logs");
    let _ = std::fs::remove_file(logs.join("b3v32check.log"));
    let _ = std::fs::remove_file(logs.join("bsim4.out"));
    for deck in [B3, B4] {
        bs_ngspice::run_ngspice(deck, None).unwrap_or_else(|e| panic!("{e}"));
    }
    assert_eq!(names(&work), vec!["circuit.bsc"], "the working folder holds only the circuit");
    // the logs went to the temp folder (BSIM3 writes one on this build; BSIM4 one for an out-of-range card)
    let got = if logs.is_dir() { names(&logs) } else { vec![] };
    assert!(got.iter().any(|n| n == "b3v32check.log") || got.iter().any(|n| n == "bsim4.out"), "no log moved: {got:?}");
    let _ = std::fs::remove_dir_all(&work);
}
