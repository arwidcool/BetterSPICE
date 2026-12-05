//! Where `find_library` loads the ngspice library from: `BSPICE_NGSPICE`, next to the program, the program's own
//! `vendor/ngspice/bin` and the bundle folders of the Linux and Mac packages, or a source checkout's `vendor/ngspice/bin`
//! (manual, "ngspice for vendor models": "BSPICE_NGSPICE, next to betterspice.exe, vendor\ngspice\bin of a source
//! checkout"). The working folder and the folders above it or above the program are not among them.
//! The tests plant a file with the library's name in those other folders and check it is never the one returned.
//! A plain file is enough: `find_library` only looks for the path, nothing is loaded.

use std::path::{Path, PathBuf};
use std::process::Command;

const NAME: &str = if cfg!(windows) {
    "ngspice.dll"
} else if cfg!(target_os = "macos") {
    "libngspice.dylib"
} else {
    "libngspice.so"
};

fn plant(dir: &Path) {
    std::fs::create_dir_all(dir).unwrap();
    std::fs::write(dir.join(NAME), b"not a library").unwrap();
}

/// The full path with forward slashes, without the Windows verbatim prefix and in lower case on Windows. Called while
/// the files still exist: a path that cannot be resolved is kept as given.
fn norm(p: &Path) -> String {
    let s = p.canonicalize().unwrap_or_else(|_| p.to_path_buf()).display().to_string().replace('\\', "/");
    let s = s.strip_prefix("//?/").map(str::to_string).unwrap_or(s);
    if cfg!(windows) {
        s.to_lowercase()
    } else {
        s
    }
}

/// `p` lies in the folder `root` (both from [`norm`]).
fn under(p: &str, root: &str) -> bool {
    p.starts_with(&format!("{}/", root.trim_end_matches('/')))
}

#[test]
fn norm_and_under_compare_full_paths() {
    let root = std::env::temp_dir().join(format!("bs-lib-search-norm-{}", std::process::id()));
    plant(&root.join("x"));
    let (r, f) = (norm(&root), norm(&root.join("x").join(NAME)));
    let _ = std::fs::remove_dir_all(&root);
    assert!(under(&f, &r), "{f} in {r}");
    assert!(!under(&r, &f));
    assert!(!under(&format!("{r}-other/{NAME}"), &r));
}

/// Not from the working folder, nor from any folder above it, nor through an empty or relative `BSPICE_NGSPICE`.
/// This is the only test in this file that changes the working folder and the environment of the process.
#[test]
fn ngspice_is_loaded_only_from_its_fixed_places() {
    let root = std::env::temp_dir().join(format!("bs-lib-search-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let work = root.join("circuits").join("project");
    plant(&root.join("vendor").join("ngspice").join("bin"));
    plant(&root.join("circuits").join("vendor").join("ngspice").join("bin"));
    plant(&work);
    plant(&work.join("vendor").join("ngspice").join("bin"));
    let root_n = norm(&root);
    let was = std::env::current_dir().unwrap();
    let saved = std::env::var_os("BSPICE_NGSPICE");
    std::env::set_current_dir(&work).unwrap();
    let mut got = vec![];
    for env in [None, Some(""), Some("vendor/ngspice/bin"), Some(NAME)] {
        match env {
            None => std::env::remove_var("BSPICE_NGSPICE"),
            Some(v) => std::env::set_var("BSPICE_NGSPICE", v),
        }
        let found = bs_ngspice::find_library();
        // resolved while the working folder is still `work`: a relative answer is read against it
        let resolved = found.as_deref().map(norm);
        got.push((env, found, resolved));
    }
    std::env::set_current_dir(was).unwrap();
    match saved {
        Some(v) => std::env::set_var("BSPICE_NGSPICE", v),
        None => std::env::remove_var("BSPICE_NGSPICE"),
    }
    let _ = std::fs::remove_dir_all(&root);
    for (env, found, resolved) in got {
        if let (Some(f), Some(r)) = (&found, &resolved) {
            assert!(!under(r, &root_n), "BSPICE_NGSPICE={env:?}: the library was taken from {r} in the working folder's tree");
            assert!(f.is_absolute(), "BSPICE_NGSPICE={env:?}: relative answer {}, read against the working folder", f.display());
        }
    }
}

/// A program copied into a folder with a library planted in the folders above it: it reports what `find_library`
/// returns there. Only the copy runs this (the variable is set for the copy), the normal test run returns at once.
#[test]
fn child_reports_library() {
    if std::env::var_os("BS_LIBRARY_SEARCH_CHILD").is_none() {
        return;
    }
    let found = bs_ngspice::find_library().map(|p| p.display().to_string()).unwrap_or_default();
    println!("LIBRARY=[{found}]");
}

/// Not from the folders above the program: a copy of this test program in `<root>/a/b/c` with libraries planted in
/// `<root>`, `<root>/a` and `<root>/a/b` (each as `vendor/ngspice/bin`) finds none of them.
#[test]
fn the_folders_above_the_program_are_not_searched() {
    let root = std::env::temp_dir().join(format!("bs-lib-search-exe-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let bin = root.join("a").join("b").join("c");
    std::fs::create_dir_all(&bin).unwrap();
    for d in [root.clone(), root.join("a"), root.join("a").join("b")] {
        plant(&d.join("vendor").join("ngspice").join("bin"));
    }
    let root_n = norm(&root);
    let me = std::env::current_exe().unwrap();
    let copy = bin.join(me.file_name().unwrap());
    std::fs::copy(&me, &copy).unwrap();
    // a working folder of its own, outside the planted tree
    let work = std::env::temp_dir().join(format!("bs-lib-search-work-{}", std::process::id()));
    std::fs::create_dir_all(&work).unwrap();
    let out = Command::new(&copy)
        .args(["child_reports_library", "--exact", "--nocapture", "--test-threads=1"])
        .current_dir(&work)
        .env("BS_LIBRARY_SEARCH_CHILD", "1")
        .env_remove("BSPICE_NGSPICE")
        .output();
    let out = out.expect("the copied test program must start");
    let text = String::from_utf8_lossy(&out.stdout).to_string();
    let line = text.lines().find_map(|l| l.split_once("LIBRARY=[").map(|(_, r)| r.trim_end_matches(']').to_string()));
    let found = line.map(|f| if f.is_empty() { f } else { norm(&PathBuf::from(f)) });
    let _ = std::fs::remove_dir_all(&root);
    let _ = std::fs::remove_dir_all(&work);
    let found = found.unwrap_or_else(|| panic!("the copy printed no LIBRARY line: {text}\n{}", String::from_utf8_lossy(&out.stderr)));
    assert!(found.is_empty() || !under(&found, &root_n), "the library was taken from {found}, a folder above the program");
}
