//! ngspice reads its start-up file `spinit` from SPICE_LIB_DIR, and from the working folder when it finds none there
//! (a SPICE_LIB_DIR set to another folder, or a library that came without its `share` folder). A circuit opened by
//! double click runs with its own folder as the working folder, so a `spinit` lying next to it must not run commands.
//! Its own test binary: ngspice starts only once per process, and this test has to be the one that starts it.
use std::path::PathBuf;

#[test]
fn a_spinit_in_the_working_folder_is_not_run() {
    let Some(dll) = bs_ngspice::find_library() else {
        eprintln!("skipping: ngspice DLL not found");
        return;
    };
    // absolute before the folder changes: `find_library` searches above the working folder
    let dll = std::fs::canonicalize(&dll).unwrap_or(dll);
    let root: PathBuf = std::env::temp_dir().join(format!("bs-spinit-{}", std::process::id()));
    let (dir, lib) = (root.join("circuit"), root.join("lib-without-spinit"));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::create_dir_all(&lib).unwrap();
    let mark = dir.join("ran.txt");
    let m = mark.to_string_lossy().replace('\\', "/");
    std::fs::write(dir.join("spinit"), format!("shell echo spinit > {m}\n")).unwrap();
    // the library's own spinit is not found: ngspice then looks in the working folder
    std::env::set_var("SPICE_LIB_DIR", &lib);
    let before = std::env::current_dir().unwrap();
    std::env::set_current_dir(&dir).unwrap();
    let ng = bs_ngspice::NgSpice::get(Some(&dll)).unwrap_or_else(|e| panic!("{e}"));
    let _ = ng;
    let here = std::env::current_dir().unwrap();
    std::env::set_current_dir(&before).unwrap();
    assert_eq!(std::fs::canonicalize(&here).unwrap(), std::fs::canonicalize(&dir).unwrap(), "the working folder is put back");
    std::env::set_current_dir(&dir).unwrap();
    let w = bs_ngspice::run_ngspice("* t\nV1 a 0 1\nR1 a 0 1k\n.end\n", Some(".op")).unwrap_or_else(|e| panic!("{e}"));
    std::env::set_current_dir(&before).unwrap();
    assert!(w.get("V(A)").is_some(), "{:?}", w.series.iter().map(|s| &s.name).collect::<Vec<_>>());
    assert!(!mark.exists(), "ngspice ran a command from the spinit file in the working folder");
    let _ = std::fs::remove_dir_all(&root);
}
