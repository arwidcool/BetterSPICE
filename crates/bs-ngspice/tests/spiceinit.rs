//! ngspice reads `.spiceinit` / `spice.rc` from the working folder when it starts. A circuit opened by double click runs
//! with its own folder as the working folder, so a file lying next to it must not run commands. Its own test binary:
//! ngspice starts only once per process, and this test has to be the one that starts it.
use std::path::PathBuf;

#[test]
fn a_spiceinit_in_the_working_folder_is_not_run() {
    bs_ngspice::require_ngspice!();
    // absolute before the folder changes: `find_library` searches above the working folder
    let dll = bs_ngspice::find_library().unwrap();
    let dir: PathBuf = std::env::temp_dir().join(format!("bs-spiceinit-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let mark = dir.join("ran.txt");
    let m = mark.to_string_lossy().replace('\\', "/");
    for f in [".spiceinit", "spice.rc"] {
        std::fs::write(dir.join(f), format!("shell echo {f} > {m}\n")).unwrap();
    }
    let before = std::env::current_dir().unwrap();
    std::env::set_current_dir(&dir).unwrap();
    let here = std::env::current_dir().unwrap();
    let ng = bs_ngspice::NgSpice::get(Some(&dll)).unwrap_or_else(|e| panic!("{e}"));
    assert_eq!(std::env::current_dir().unwrap(), here, "the working folder is put back");
    let _ = ng;
    let w = bs_ngspice::run_ngspice("* t\nV1 a 0 1\nR1 a 0 1k\n.end\n", Some(".op")).unwrap_or_else(|e| panic!("{e}"));
    assert!(w.get("V(A)").is_some());
    assert!(!mark.exists(), "ngspice ran a command from a file in the working folder");
    std::env::set_current_dir(before).unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}
