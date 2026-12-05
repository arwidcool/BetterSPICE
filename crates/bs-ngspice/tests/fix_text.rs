//! U2 (user report Ma4x2RSQ2X): the fix text of E_NGSPICE_MISSING names the right files and commands for each system.
//! On macOS it gave the Windows advice (libomp140.x86_64.dll, scripts/fetch-ngspice.ps1).
use bs_ngspice::{fix_for, missing_fix, NgSpice};

const CODES: [&str; 4] = ["NG_DLL_MISSING", "NG_DLL_LOAD", "NG_SYMBOL", "NG_INIT"];
/// Words that belong to one system only.
const WINDOWS_ONLY: [&str; 5] = [".dll", ".ps1", "libomp140", "powershell", ".exe"];

fn none_of(os: &str, text: &str, words: &[&str]) {
    for w in words {
        assert!(!text.to_lowercase().contains(&w.to_lowercase()), "{os}: the fix names `{w}`, which is not on this system: {text}");
    }
}

#[test]
fn windows_fix_names_the_windows_library_and_script() {
    for c in CODES {
        let t = fix_for(c, "windows");
        none_of("windows", t, &[".dylib", ".so ", "libngspice", "codesign", "distribution"]);
        assert!(t.len() <= 160, "windows {c}: keep the fix short ({} chars): {t}", t.len());
    }
    assert!(fix_for("NG_DLL_MISSING", "windows").contains("ngspice.dll"));
    assert!(fix_for("NG_DLL_MISSING", "windows").contains("scripts/fetch-ngspice.ps1"));
    assert!(fix_for("NG_DLL_LOAD", "windows").contains("libomp140.x86_64.dll"));
}

#[test]
fn macos_fix_names_the_mac_library_and_no_windows_files() {
    for c in CODES {
        let t = fix_for(c, "macos");
        none_of("macos", t, &WINDOWS_ONLY);
        none_of("macos", t, &["libngspice.so", "distribution"]);
        assert!(t.len() <= 160, "macos {c}: keep the fix short ({} chars): {t}", t.len());
    }
    assert!(fix_for("NG_DLL_MISSING", "macos").contains("libngspice.dylib"));
    assert!(fix_for("NG_DLL_LOAD", "macos").contains("codesign"), "a library that does not load on a Mac is checked with codesign");
}

#[test]
fn linux_fix_names_the_linux_library_and_no_windows_files() {
    for c in CODES {
        let t = fix_for(c, "linux");
        none_of("linux", t, &WINDOWS_ONLY);
        none_of("linux", t, &[".dylib", "codesign"]);
        assert!(t.len() <= 160, "linux {c}: keep the fix short ({} chars): {t}", t.len());
    }
    assert!(fix_for("NG_DLL_MISSING", "linux").contains("libngspice.so"));
    // other Unix systems get the Linux text
    assert_eq!(fix_for("NG_DLL_MISSING", "freebsd"), fix_for("NG_DLL_MISSING", "linux"));
}

#[test]
fn the_error_and_the_shared_hint_use_this_systems_text() {
    assert_eq!(missing_fix(), fix_for("NG_DLL_MISSING", std::env::consts::OS));
    // a library that is not there: the load error carries this system's fix (this test binary loads no other ngspice)
    let bad = std::env::temp_dir().join("bs-ngspice-u2-no-such-dir").join("no-such-library");
    let e = NgSpice::get(Some(&bad)).err().expect("a missing library cannot load");
    assert_eq!(e.code, "NG_DLL_LOAD");
    assert_eq!(e.fix, fix_for("NG_DLL_LOAD", std::env::consts::OS));
}
