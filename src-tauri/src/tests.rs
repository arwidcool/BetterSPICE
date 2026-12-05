//! Every Tauri command called from Rust with normal, edge and malformed input, on Tauri's mock runtime (no window,
//! no WebView2): no panics, no hangs, and errors that say what is wrong and what to do.
//!
//! The config folder (`%APPDATA%/BetterSPICE`: recent list, window state, agent token, user parts) is redirected to
//! a temporary folder for the whole test binary, so the tests never touch the owner's real settings.
use crate::{commands, desktop, import, models, report, watcher};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Once};
use std::time::{Duration, Instant};
use tauri::test::{mock_builder, mock_context, noop_assets, MockRuntime};
use tauri::{Listener, Manager};

static SETUP: Once = Once::new();

fn setup() {
    SETUP.call_once(|| {
        let cfg = std::env::temp_dir().join(format!("bs-tauri-cfg-{}", std::process::id()));
        std::fs::create_dir_all(&cfg).unwrap();
        // every test sets the same value before any config path is read, so the race between tests is harmless
        std::env::set_var("APPDATA", &cfg);
        // the agent token lives under the user profile on Windows: never the real one in a test
        std::env::set_var("USERPROFILE", &cfg);
        std::env::set_var("XDG_CONFIG_HOME", &cfg);
    });
}

fn app() -> tauri::App<MockRuntime> {
    setup();
    mock_builder()
        .manage(watcher::WatchState::default())
        .manage(desktop::DesktopState::default())
        .build(mock_context(noop_assets()))
        .expect("mock app")
}

fn block<F: std::future::Future>(f: F) -> F::Output {
    tauri::async_runtime::block_on(f)
}

/// A fresh scratch folder per test.
fn tmp(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("bs-tauri-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn s(p: &Path) -> String {
    p.to_string_lossy().to_string()
}

const RC: &str = r#"{"bsc":1,"name":"rc","parts":[
  {"id":"V1","type":"vdc","pins":[[0,0],[0,4]],"p":{"v":5}},
  {"id":"R1","type":"res","pins":[[0,0],[4,0]],"p":{"r":1000}},
  {"id":"R2","type":"res","pins":[[4,0],[0,4]],"p":{"r":1000}},
  {"id":"G","type":"gnd","pins":[[0,4]]}],"wires":[],"labels":[{"name":"OUT","at":[4,0]}]}"#;

/* ------------------------------------------------------------ read_text / write_text / save_file */

#[test]
fn read_text_normal_bom_and_errors() {
    let d = tmp("read");
    let f = d.join("a.bsc");
    std::fs::write(&f, RC).unwrap();
    assert_eq!(block(commands::read_text(s(&f))).unwrap(), RC);

    // Notepad's UTF-8 byte-order mark is dropped so JSON.parse works
    std::fs::write(&f, [&[0xEF, 0xBB, 0xBF][..], RC.as_bytes()].concat()).unwrap();
    let t = block(commands::read_text(s(&f))).unwrap();
    assert!(t.starts_with('{'), "BOM kept: {:?}", &t[..4]);
    serde_json::from_str::<Value>(&t).unwrap();

    // non-UTF-8 text, UTF-16, binary: say which
    std::fs::write(&f, b"{\"name\":\"caf\xE9\"}").unwrap();
    let e = block(commands::read_text(s(&f))).unwrap_err();
    assert!(e.contains("not UTF-8") && e.contains("offset 12"), "{e}");
    std::fs::write(&f, [0xFF, 0xFE, b'{', 0, b'}', 0]).unwrap();
    assert!(block(commands::read_text(s(&f))).unwrap_err().contains("UTF-16"));
    std::fs::write(&f, [0x89, b'P', b'N', b'G', 0, 0, 0xFF, 0xD8]).unwrap();
    assert!(block(commands::read_text(s(&f))).unwrap_err().contains("binary"));

    // missing file, a folder, an empty path
    let e = block(commands::read_text(s(&d.join("missing.bsc")))).unwrap_err();
    assert!(e.contains("does not exist"), "{e}");
    let e = block(commands::read_text(s(&d))).unwrap_err();
    assert!(e.contains("is a folder"), "{e}");
    assert!(block(commands::read_text(String::new())).is_err());
    // characters Windows forbids in names
    assert!(block(commands::read_text(s(&d.join("a?*.bsc")))).is_err());

    // an empty file is valid text (the UI reports the JSON error)
    std::fs::write(&f, "").unwrap();
    assert_eq!(block(commands::read_text(s(&f))).unwrap(), "");
    let _ = std::fs::remove_dir_all(&d);
}

#[test]
fn read_and_write_text_touch_only_the_apps_own_kinds_of_file() {
    let a = app();
    let h = a.handle().clone();
    let d = tmp("kinds");
    for name in ["notes.txt", "secret", "id_rsa", "x.exe", "x.bsc.txt", "x.bat"] {
        let f = d.join(name);
        std::fs::write(&f, "text").unwrap();
        let e = block(commands::read_text(s(&f))).unwrap_err();
        assert!(e.contains("only reads its own files"), "{name}: {e}");
        let e = block(commands::write_text(h.clone(), s(&f), "x".into())).unwrap_err();
        assert!(e.contains("only writes its own files"), "{name}: {e}");
        assert_eq!(std::fs::read_to_string(&f).unwrap(), "text", "{name} was written");
    }
    // a circuit may be a .json (the Open dialog offers both) and is read, not written, as one; case does not matter
    let j = d.join("c.JSON");
    std::fs::write(&j, RC).unwrap();
    assert_eq!(block(commands::read_text(s(&j))).unwrap(), RC);
    assert!(block(commands::write_text(h.clone(), s(&j), "{}".into())).is_err());
    for ext in ["bsc", "BSC", "bspart", "bssym"] {
        let f = d.join(format!("p.{ext}"));
        block(commands::write_text(h.clone(), s(&f), RC.into())).unwrap();
        assert_eq!(block(commands::read_text(s(&f))).unwrap(), RC);
    }
    let _ = std::fs::remove_dir_all(&d);
}

#[test]
fn read_text_refuses_huge_files_quickly() {
    let d = tmp("huge");
    let f = d.join("disk.bsc");
    // sparse: set_len does not write the bytes
    std::fs::File::create(&f).unwrap().set_len(bs_cli::fsx::MAX_TEXT_BYTES + 1).unwrap();
    let t0 = Instant::now();
    let e = block(commands::read_text(s(&f))).unwrap_err();
    assert!(e.contains("too large") && e.contains("MB"), "{e}");
    assert!(t0.elapsed() < Duration::from_secs(1), "the size check must not read the file");
    let _ = std::fs::remove_dir_all(&d);
}

#[test]
fn write_text_is_atomic_and_explains_failures() {
    let a = app();
    let h = a.handle().clone();
    let d = tmp("write");
    let f = d.join("w.bsc");
    block(commands::write_text(h.clone(), s(&f), RC.into())).unwrap();
    assert_eq!(std::fs::read_to_string(&f).unwrap(), RC);
    // overwrite: no staging file left behind
    block(commands::write_text(h.clone(), s(&f), "{}".into())).unwrap();
    assert_eq!(std::fs::read_to_string(&f).unwrap(), "{}");
    let left: Vec<_> = std::fs::read_dir(&d).unwrap().flatten().map(|e| e.file_name().to_string_lossy().to_string()).collect();
    assert_eq!(left, vec!["w.bsc".to_string()], "staging files left: {left:?}");
    // unicode names and text
    let u = d.join("Ω-фильтр µ.bsc");
    block(commands::write_text(h.clone(), s(&u), "{\"name\":\"Ω\"}".into())).unwrap();
    assert_eq!(block(commands::read_text(s(&u))).unwrap(), "{\"name\":\"Ω\"}");

    let e = block(commands::write_text(h.clone(), s(&d.join("no/such/dir/x.bsc")), "x".into())).unwrap_err();
    assert!(e.contains("does not exist"), "{e}");
    let e = block(commands::write_text(h.clone(), s(&d), "x".into())).unwrap_err();
    assert!(e.contains("is a folder"), "{e}");

    // a read-only file is not replaced behind the user's back
    let ro = d.join("ro.bsc");
    std::fs::write(&ro, "old").unwrap();
    let mut perm = std::fs::metadata(&ro).unwrap().permissions();
    perm.set_readonly(true);
    std::fs::set_permissions(&ro, perm.clone()).unwrap();
    let e = block(commands::write_text(h.clone(), s(&ro), "new".into())).unwrap_err();
    assert!(e.contains("read-only"), "{e}");
    assert_eq!(std::fs::read_to_string(&ro).unwrap(), "old");
    #[allow(clippy::permissions_set_readonly_false)]
    perm.set_readonly(false);
    std::fs::set_permissions(&ro, perm).unwrap();
    let _ = std::fs::remove_dir_all(&d);
}

#[test]
fn write_text_to_a_file_open_in_another_program_still_saves() {
    // Excel-style exclusive handles are rare; editors keep the file open with read sharing. The replace then fails
    // (no delete sharing) and the fallback writes in place.
    let a = app();
    let d = tmp("open");
    let f = d.join("held.bsc");
    std::fs::write(&f, "old").unwrap();
    let _held = std::fs::File::open(&f).unwrap();
    block(commands::write_text(a.handle().clone(), s(&f), "new".into())).unwrap();
    assert_eq!(std::fs::read_to_string(&f).unwrap(), "new");
    drop(_held);
    let _ = std::fs::remove_dir_all(&d);
}

#[test]
fn save_file_with_a_path_writes_and_goes_on_the_recent_list() {
    let a = app();
    let h = a.handle().clone();
    let d = tmp("save");
    let f = d.join("saved.bsc");
    let got = block(commands::save_file(h.clone(), RC.into(), Some(s(&f)), None, None, None)).unwrap();
    assert_eq!(got.as_deref(), Some(s(&f).as_str()));
    let rec = block(desktop::recent_files(h.clone())).unwrap();
    assert!(rec.iter().any(|r| r.name == "saved.bsc"), "{rec:?}");
    // a .bspart is saved but stays off the circuit list
    let p = d.join("x.bspart");
    block(commands::save_file(h.clone(), "{}".into(), Some(s(&p)), None, None, None)).unwrap();
    assert!(!block(desktop::recent_files(h.clone())).unwrap().iter().any(|r| r.name == "x.bspart"));
    let e = block(commands::save_file(h, "x".into(), Some(s(&d.join("nope/x.bsc"))), None, None, None)).unwrap_err();
    assert!(e.contains("does not exist"), "{e}");
    let _ = std::fs::remove_dir_all(&d);
}

/* ------------------------------------------------------------ folders and files */

#[test]
fn list_dir_and_remove_file_edges() {
    // list_dir lists only the user parts folder (the test's APPDATA is a scratch folder), and only parts and symbols
    let d = PathBuf::from(block(commands::user_parts_dir()).unwrap());
    let _ = std::fs::remove_dir_all(&d);
    let d = PathBuf::from(block(commands::user_parts_dir()).unwrap());
    std::fs::write(d.join("b.bspart"), "{}").unwrap();
    std::fs::write(d.join("A.bssym"), "{}").unwrap();
    std::fs::write(d.join("notes.txt"), "x").unwrap();
    std::fs::create_dir(d.join("sub")).unwrap();
    assert_eq!(block(commands::list_dir(s(&d))).unwrap(), vec!["A.bssym", "b.bspart"]);
    // the same folder spelled another way still passes; any other folder, existing or not, does not
    assert_eq!(block(commands::list_dir(s(&d.join("sub").join("..")))).unwrap(), vec!["A.bssym", "b.bspart"]);
    for other in [d.join("sub"), d.parent().unwrap().to_path_buf(), std::env::temp_dir(), d.join("missing")] {
        let e = block(commands::list_dir(s(&other))).unwrap_err();
        assert!(e.contains("not the parts folder"), "{other:?}: {e}");
    }
    assert!(block(commands::list_dir(s(&d.join("b.bspart")))).is_err(), "a file is not a folder");

    block(commands::remove_file(s(&d.join("b.bspart")))).unwrap();
    block(commands::remove_file(s(&d.join("b.bspart")))).unwrap(); // already gone: same result
    assert!(block(commands::remove_file(s(&d.join("sub")))).unwrap_err().contains("folder"));
    assert!(d.join("sub").is_dir());
    std::fs::write(d.join("keep.txt"), "x").unwrap();
    assert!(block(commands::remove_file(s(&d.join("keep.txt")))).unwrap_err().contains("not a .bspart"), "only parts and symbols are deleted");
    assert!(d.join("keep.txt").is_file());
    let _ = std::fs::remove_dir_all(&d);
}

#[test]
fn user_parts_dir_is_created_in_the_config_folder() {
    setup();
    let p = block(commands::user_parts_dir()).unwrap();
    assert!(Path::new(&p).is_dir());
    assert!(p.contains("bs-tauri-cfg-"), "tests must not use the real %APPDATA%: {p}");
}

/* ------------------------------------------------------------ engine-backed commands */

#[test]
fn validate_handles_malformed_documents() {
    setup();
    let ok = block(commands::validate(RC.into())).unwrap();
    assert!(ok.as_array().unwrap().iter().all(|d| d["severity"] != "Error"), "{ok}");
    for bad in ["", "{", "null", "[]", "42", "\"x\"", r#"{"bsc":1}"#, r#"{"parts":"nope"}"#, r#"{"bsc":1,"parts":[{"id":"R1","type":"res","pins":[[0,0]]}]}"#] {
        let d = block(commands::validate(bad.into())).unwrap();
        let arr = d.as_array().unwrap_or_else(|| panic!("{bad}: {d}"));
        assert!(arr.iter().any(|x| x["severity"] == "Error"), "{bad:?} validated clean: {d}");
        assert!(arr.iter().all(|x| x["message"].as_str().is_some_and(|m| !m.is_empty())), "{bad:?}: {d}");
    }
    // a deeply nested document must not overflow the stack
    let deep = format!("{}{}", "[".repeat(100_000), "]".repeat(100_000));
    assert!(block(commands::validate(deep)).is_ok());
}

#[test]
fn concurrent_commands_do_not_block_each_other() {
    setup();
    let t0 = Instant::now();
    let jobs: Vec<_> = (0..32)
        .map(|i| {
            tauri::async_runtime::spawn(async move {
                if i % 2 == 0 {
                    commands::validate(RC.into()).await.map(|_| ())
                } else {
                    commands::read_text("definitely/not/here.bsc".into()).await.map(|_| ()).or(Ok(()))
                }
            })
        })
        .collect();
    for j in jobs {
        block(j).unwrap().unwrap();
    }
    assert!(t0.elapsed() < Duration::from_secs(30));
}

#[test]
fn list_examples_finds_the_repository_examples() {
    setup();
    let ex = block(commands::list_examples()).unwrap();
    assert!(ex.len() > 10, "{}", ex.len());
    assert!(ex.iter().all(|e| e.path.ends_with(".bsc") && !e.name.is_empty()));
}

#[test]
fn verify_circuit_reports_bad_input_as_a_result() {
    setup();
    let v = block(commands::verify_circuit("{".into(), None)).unwrap();
    assert_eq!(v["pass"], false, "{v}");
    assert!(v["error"].as_str().is_some_and(|m| !m.is_empty()), "{v}");
    if bs_ngspice::find_library().is_some() {
        // structured diags, not Rust debug text
        assert!(v["diags"].is_array() && v["diags"][0]["code"].is_string(), "{v}");
        assert!(v["error"].as_str().unwrap().contains("not valid"), "{v}");
    }
    let v = block(commands::verify_circuit(RC.into(), Some("Z:/no/such/dir/x.bsc".into()))).unwrap();
    assert!(v.is_object(), "{v}");
}

/// The report tests one at a time: the progress of the report being built is process-wide (the app builds one at a time).
/// They run simulations, so they also take SIM_TEST_LOCK (after this one): a bs-engine run of theirs beside another test's
/// run answered that test's look at "the only run going" (packed::the_thinned_run_so_far_keeps_every_slices_extremes, LO1).
static REPORT_LOCK: Mutex<()> = Mutex::new(());
/// The agent token file is one per test process (setup's folder): the tests that read or write it take turns (LO1: the
/// token test failed 2 of 7 full runs under load when startup_commands_are_fast made a new token between its steps).
static TOKEN_LOCK: Mutex<()> = Mutex::new(());

#[test]
fn report_errors_and_output() {
    let _one = REPORT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _sim = commands::SIM_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    setup();
    let e = block(report::report("{".into(), None, None, None, None, None)).unwrap_err();
    assert!(!e.is_empty());
    let d = tmp("report");
    let out = d.join("r.html");
    let html = block(report::report(RC.into(), None, Some(s(&out)), None, None, None)).unwrap();
    assert!(html.contains("<html") && out.is_file());
    let e = block(report::report(RC.into(), None, Some(s(&d.join("no/dir/r.html"))), None, None, None)).unwrap_err();
    assert!(e.contains("Cannot write the report"), "{e}");
    assert!(report::verification_status().is_ok());
    // BF-02: `out` is a report file, not any file
    let keep = d.join("keep.txt");
    std::fs::write(&keep, "mine").unwrap();
    let e = block(report::report(RC.into(), None, Some(s(&keep)), None, None, None)).unwrap_err();
    assert!(e.contains(".html"), "{e}");
    assert_eq!(std::fs::read_to_string(&keep).unwrap(), "mine");
    let _ = std::fs::remove_dir_all(&d);
}

/// File > Generate report showed nothing while the report ran its analyses (26 s for the buck example, 100 s for a
/// current-mode boost): `report_progress` follows the build step by step, and `report_cancel` stops it.
#[test]
fn report_progress_follows_the_build_and_cancel_stops_it() {
    let _one = REPORT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _sim = commands::SIM_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    setup();
    // an RC whose 400-run tolerance analysis repeats a 20 ms transient: long enough to watch and cancel
    let doc = r#"{"bsc":1,"name":"slow rc","sim":{"simulate":{"stop":0.02,"maxStep":1e-6},"tol":{"base":"tran","runs":400}},"parts":[
      {"id":"V1","type":"vsin","pins":[[0,0],[0,4]],"p":{"amp":1,"freq":1000}},
      {"id":"R1","type":"res","pins":[[0,0],[4,0]],"p":{"r":1000}},
      {"id":"C1","type":"cap","pins":[[4,0],[4,4]],"p":{"c":1e-7}},
      {"id":"G","type":"gnd","pins":[[0,4]]}],"wires":[[0,4,4,4]],"labels":[],"probes":[{"at":[4,0],"label":"out"}]}"#;
    assert_eq!(report::report_progress()["busy"], json!(false));
    assert!(!report::report_cancel(), "nothing to cancel");
    let opts = json!({"sections": ["summary", "tol"], "runMissing": true});
    let h = std::thread::spawn(move || block(report::report(doc.into(), None, None, None, None, Some(opts))));
    let t0 = Instant::now();
    let mut seen = vec![];
    let mut in_tol = None;
    let mut hi = 0.0f64;
    while t0.elapsed() < Duration::from_secs(120) && !h.is_finished() {
        let p = report::report_progress();
        if p["busy"] == json!(true) {
            let st = p["stage"].as_str().unwrap_or("").to_string();
            if !seen.contains(&st) {
                seen.push(st.clone());
            }
            assert!(p["fraction"].as_f64().is_some_and(|f| (0.0..=1.0).contains(&f)), "{p}");
            // the bar never falls (PB2: steps weighted by measured cost, a high-water mark)
            let f = p["fraction"].as_f64().unwrap();
            assert!(f >= hi - 1e-12, "the fraction fell from {hi} to {f}: {p}");
            hi = hi.max(f);
            if st == "Tolerance analysis" && p["runsDone"].as_u64().unwrap_or(0) > 0 {
                in_tol = Some(p.clone());
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    let p = in_tol.unwrap_or_else(|| panic!("never saw the tolerance runs counted; steps seen: {seen:?}"));
    assert_eq!(p["runs"], json!(400), "{p}");
    assert!(p["steps"].as_u64().unwrap() >= 3 && p["step"].as_u64().unwrap() >= 2, "{p}");
    // D39: the bar moved through the steps before the tolerance runs: the step number and the fraction say so. The
    // polled list of stages cannot: in a release build the operating point and the transient of this RC take a few
    // milliseconds, less than the 20 ms between polls, and the run seen in the 0.7.0 check had only ["Tolerance analysis"]
    let (step, steps) = (p["step"].as_u64().unwrap() as f64, p["steps"].as_u64().unwrap() as f64);
    // the steps are weighted by their measured cost (PB2), so a cheap early step can count for little: what holds is that
    // the fraction is above zero once a step is done
    assert!(step < 2.0 || p["fraction"].as_f64().unwrap() > 0.0, "a finished step moved the bar: {p} (stages polled: {seen:?}, steps {steps})");
    assert!(report::report_cancel(), "a report is being built");
    assert_eq!(report::report_progress()["cancelling"], json!(true));
    let t1 = Instant::now();
    let r = h.join().unwrap();
    assert_eq!(r.unwrap_err(), "The report was cancelled.");
    assert!(t1.elapsed() < Duration::from_secs(20), "Cancel took {:?}", t1.elapsed());
    assert_eq!(report::report_progress()["busy"], json!(false), "the bar goes away");
    // the next report is not cancelled by the old click
    let html = block(report::report(RC.into(), None, None, None, None, None)).unwrap();
    assert!(html.contains("<html"));
}

#[test]
fn save_file_with_a_path_writes_only_the_apps_own_kinds() {
    // BF-01: a path from script is not a way to replace any document
    let a = app();
    let h = a.handle().clone();
    let d = tmp("savekinds");
    let keep = d.join("notes.txt");
    std::fs::write(&keep, "mine").unwrap();
    for name in ["notes.txt", "run.bat", "noext", "x.exe"] {
        let e = block(commands::save_file(h.clone(), "oops".into(), Some(s(&d.join(name))), None, None, None)).unwrap_err();
        assert!(e.contains("only writes its own files"), "{name}: {e}");
        assert!(!d.join(name).exists() || name == "notes.txt");
    }
    assert_eq!(std::fs::read_to_string(&keep).unwrap(), "mine");
    for name in ["a.bsc", "b.JSON", "c.bspart", "d.bssym"] {
        block(commands::save_file(h.clone(), "{}".into(), Some(s(&d.join(name))), None, None, None)).unwrap();
    }
    let _ = std::fs::remove_dir_all(&d);
}

#[test]
fn import_file_bad_input_is_a_diag() {
    setup();
    let diag = |v: Value| -> String {
        let a = v.as_array().unwrap_or_else(|| panic!("not a Diag[]: {v}"));
        a[0]["message"].as_str().unwrap().to_string()
    };
    let m = diag(block(import::import_file(None, None, None, None)).unwrap_err());
    assert!(m.contains("path"), "{m}");
    let m = diag(block(import::import_file(Some("Z:/no/such/board.kicad_sch".into()), None, None, None)).unwrap_err());
    assert!(m.contains("Cannot read"), "{m}");
    // BF-07: an existing file of another kind is not read at all
    let m = diag(block(import::import_file(Some(std::env::current_exe().unwrap().to_string_lossy().into_owned()), None, None, None)).unwrap_err());
    assert!(m.contains("not a schematic file"), "{m}");
    for (name, bytes) in [("x.kicad_sch", vec![]), ("x.zip", b"PK\x03\x04garbage".to_vec()), ("x.epro", vec![0xFF; 1000]), ("x.kicad_sch", b"(kicad_sch (version".to_vec()), ("x.txt", b"hello".to_vec())] {
        let r = block(import::import_file(None, Some(name.into()), Some(bytes), Some(json!({"flat": "yes"}))));
        if let Err(v) = r {
            assert!(!diag(v).is_empty(), "{name}");
        }
    }
}

#[test]
fn accurate_mode_commands_reject_malformed_input() {
    setup();
    assert!(block(models::needs_accurate("{".into())).is_err() || !block(models::needs_accurate("{".into())).unwrap());
    assert!(!block(models::needs_accurate(RC.into())).unwrap());
    let r = block(models::simulate_accurate("{".into(), "op".into(), None, None));
    assert!(r.is_err());
    let r = block(models::simulate_accurate(RC.into(), "bogus".into(), Some(json!({"stop": "x"})), Some("Z:/nope".into())));
    let e = r.expect_err("an unknown analysis is refused");
    assert_eq!(e[0]["code"], "E_PARAM", "{e}");
    assert!(e[0]["message"].as_str().unwrap().contains("Unknown analysis `bogus`"), "{e}");
    // a vendor-model part whose model file is missing: the error names the part and the file
    let missing = r#"{"bsc":1,"name":"m","parts":[
      {"id":"V1","type":"vdc","pins":[[0,0],[0,4]],"p":{"v":1}},
      {"id":"U1","type":"subckt","pins":[[0,0],[8,0],[0,4],[0,4]],"p":{"model":"BUF","lib":"no-such-model.lib","pinmap":[0,1,2,3]}},
      {"id":"G","type":"gnd","pins":[[0,4]]}],"wires":[],"labels":[]}"#;
    assert!(block(models::needs_accurate(missing.into())).unwrap());
    let e = block(models::simulate_accurate(missing.into(), "op".into(), None, Some(s(&std::env::temp_dir())))).unwrap_err();
    assert!(e.to_string().contains("no-such-model.lib"), "{e}");
    // the desktop `simulate` path (accurate.rs) says the same
    let e = crate::accurate::simulate(missing, "op", &json!({}), &std::env::temp_dir()).unwrap_err();
    assert!(e.to_string().contains("no-such-model.lib"), "{e}");
}

/* ------------------------------------------------------------ desktop: recent, open requests, close */

#[test]
fn recent_list_dedupes_caps_and_survives_damage() {
    let a = app();
    let h = a.handle().clone();
    let d = tmp("recent");
    let e = block(desktop::add_recent(h.clone(), s(&d.join("missing.bsc")))).unwrap_err();
    assert!(e.contains("not a file"), "{e}");
    for i in 0..14 {
        let f = d.join(format!("c{i}.bsc"));
        std::fs::write(&f, "{}").unwrap();
        block(desktop::add_recent(h.clone(), s(&f))).unwrap();
    }
    // the same file in another case goes to the top once
    block(desktop::add_recent(h.clone(), s(&d.join("c3.bsc")).to_uppercase().replace(".BSC", ".bsc"))).ok();
    let rec = block(desktop::recent_files(h.clone())).unwrap();
    assert!(rec.len() <= 10, "{}", rec.len());
    assert_eq!(rec.iter().filter(|r| r.name.eq_ignore_ascii_case("c3.bsc")).count(), 1, "{rec:?}");
    // deleted files drop out of the list
    std::fs::remove_file(d.join("c13.bsc")).unwrap();
    assert!(!block(desktop::recent_files(h.clone())).unwrap().iter().any(|r| r.name == "c13.bsc"));
    block(desktop::clear_recent(h.clone())).unwrap();
    assert!(block(desktop::recent_files(h)).unwrap().is_empty());

    // a damaged list file is set aside, not silently overwritten
    let bad = d.join("recent.json");
    std::fs::write(&bad, "[{\"path\": 12").unwrap();
    assert!(desktop::parse_recent(&bad).is_empty());
    assert!(d.join("recent.json.bad").is_file());
    assert!(desktop::parse_recent(&d.join("none.json")).is_empty());
    let _ = std::fs::remove_dir_all(&d);
}

#[test]
fn second_launch_files_wait_until_the_window_is_ready() {
    let a = app();
    let h = a.handle().clone();
    let d = tmp("second");
    std::fs::write(d.join("x.bsc"), "{}").unwrap();
    std::fs::write(d.join("y.BSC"), "{}").unwrap();
    let got = Arc::new(Mutex::new(Vec::<String>::new()));
    let g = got.clone();
    h.listen("app://open-files", move |e| g.lock().unwrap().push(e.payload().to_string()));

    // the window is still loading: the file must not be sent into the void
    desktop::on_second_instance(&h, vec!["betterspice.exe".into(), "x.bsc".into()], s(&d));
    assert!(got.lock().unwrap().is_empty());
    let st = h.state::<desktop::DesktopState>();
    let first = desktop::take_open_requests(st.clone());
    assert_eq!(first.len(), 1, "{first:?}");
    assert!(first[0].ends_with("x.bsc"));

    // now it listens: later launches arrive as an event, upper-case extensions included
    desktop::on_second_instance(&h, vec!["betterspice.exe".into(), s(&d.join("y.BSC")), "--flag".into(), "nope.bsc".into()], s(&d));
    let t0 = Instant::now();
    while got.lock().unwrap().is_empty() && t0.elapsed() < Duration::from_secs(5) {
        std::thread::sleep(Duration::from_millis(10));
    }
    let ev = got.lock().unwrap().clone();
    assert_eq!(ev.len(), 1, "{ev:?}");
    assert!(ev[0].contains("y.BSC") && !ev[0].contains("nope"), "{ev:?}");
    assert!(desktop::take_open_requests(st).is_empty());
    // no files: nothing sent
    desktop::on_second_instance(&h, vec!["betterspice.exe".into()], s(&d));
    // the page reloads: files queue again until the new page collects them
    crate::agent_api::agent_emit(h.clone(), "bridge.closed".into(), json!({}));
    desktop::on_second_instance(&h, vec!["betterspice.exe".into(), "x.bsc".into()], s(&d));
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(got.lock().unwrap().len(), 1, "sent to an unloading page");
    assert_eq!(desktop::take_open_requests(h.state::<desktop::DesktopState>()).len(), 1);
    let _ = std::fs::remove_dir_all(&d);
}

#[test]
fn close_asks_only_with_unsaved_work() {
    let a = app();
    let h = a.handle().clone();
    let st = h.state::<desktop::DesktopState>();
    assert_eq!(desktop::close_prompt(&st), None);
    desktop::set_dirty(st.clone(), true, None);
    assert_eq!(desktop::close_prompt(&st).as_deref(), Some("The circuit has unsaved changes."));
    desktop::set_dirty(st.clone(), true, Some(vec!["a.bsc".into()]));
    assert_eq!(desktop::close_prompt(&st).as_deref(), Some("a.bsc has unsaved changes."));
    desktop::set_dirty(st.clone(), true, Some(vec!["a.bsc".into(), "b.bsc".into()]));
    assert!(desktop::close_prompt(&st).unwrap().starts_with("2 circuits"));
    desktop::set_dirty(st.clone(), false, Some(vec![]));
    assert_eq!(desktop::close_prompt(&st), None);
    // after the user chose Save / Don't save, the close goes through even if a tab is still dirty
    desktop::set_dirty(st.clone(), true, None);
    desktop::close_now(h.clone(), st.clone());
    assert_eq!(desktop::close_prompt(&st), None);
}

/// 2026-11-08: the token now lives outside AppData (a packaged app such as Claude sees a private copy of AppData). The
/// app takes the token an older version left in the settings folder, writes it to the shared place and keeps the old
/// file equal, and a client reads the same token from either.
#[test]
fn the_agent_token_is_shared_outside_appdata_and_kept_in_the_old_place() {
    let _tok = TOKEN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    setup();
    let new = bs_cli::hub::token_path();
    let old = bs_cli::hub::config_dir().join("agent-token");
    assert!(new.to_string_lossy().contains("bs-tauri-cfg-"), "tests must not touch the real token: {}", new.display());
    if cfg!(windows) {
        assert!(new.ends_with(".bspice/agent-token") || new.ends_with(".bspice\\agent-token"), "{}", new.display());
    }
    let _ = std::fs::remove_file(&new);
    std::fs::create_dir_all(old.parent().unwrap()).unwrap();
    std::fs::write(&old, "0123456789abcdef0123456789abcdef").unwrap();
    let (t, p) = bs_cli::hub::load_or_create_token().unwrap();
    assert_eq!(t, "0123456789abcdef0123456789abcdef", "the older version's token is kept");
    assert_eq!(p, new);
    assert_eq!(std::fs::read_to_string(&new).unwrap().trim(), t);
    assert_eq!(bs_cli::hub::read_token().as_deref(), Some(t.as_str()));
    if new != old {
        // the shared file wins over a different old one, which is brought in line for older clients
        std::fs::write(&old, "ffffffffffffffffffffffffffffffff").unwrap();
        let (t2, _) = bs_cli::hub::load_or_create_token().unwrap();
        assert_eq!(t2, t);
        assert_eq!(std::fs::read_to_string(&old).unwrap().trim(), t);
    }
}

/// What the window waits for at startup on the Rust side, timed: the app's setup work (token, control API listen,
/// queued files) and the first commands the page calls (app_info, recent_files, take_open_requests, list_examples).
#[test]
fn startup_commands_are_fast() {
    let _tok = TOKEN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let a = app();
    let h = a.handle().clone();
    let t = Instant::now();
    let (tok, _) = bs_cli::hub::load_or_create_token().unwrap();
    let hub = bs_cli::hub::Hub::new(tok, None, false, "t");
    hub.listen(47997).unwrap();
    let setup = t.elapsed();
    let t = Instant::now();
    let _ = block(desktop::app_info(h.clone()));
    let info = t.elapsed();
    let t = Instant::now();
    let _ = block(desktop::recent_files(h.clone()));
    let _ = desktop::take_open_requests(h.state::<desktop::DesktopState>());
    let small = t.elapsed();
    let t = Instant::now();
    let ex = block(commands::list_examples()).unwrap();
    let examples = t.elapsed();
    eprintln!("startup ({} build): setup {setup:?}, app_info {info:?}, recent+open requests {small:?}, list_examples ({} files) {examples:?}", if cfg!(debug_assertions) { "debug" } else { "release" }, ex.len());
    assert!(setup + info + small < Duration::from_secs(2));
    assert!(examples < Duration::from_secs(10));
}

/// What large IPC payloads cost on the Rust side (serialising the command's return value to the JSON the webview
/// parses): a big board (the `big_board` line of the git-ignored local-tests.txt) through read_text and a long transient result through simulate.
/// `cargo test --release -p betterspice ipc_payload_costs -- --ignored --nocapture`
#[test]
#[ignore]
fn ipc_payload_costs() {
    setup();
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
    let local = std::fs::read_to_string(root.join("local-tests.txt")).unwrap_or_default();
    let board = std::path::PathBuf::from(local.lines().filter_map(|l| l.split_once('=')).find(|(k, _)| k.trim() == "big_board").map(|(_, v)| v.trim()).unwrap_or(""));
    if board.is_file() {
        let t = Instant::now();
        let text = block(commands::read_text(s(&board))).unwrap();
        let read = t.elapsed();
        let t = Instant::now();
        let ipc = serde_json::to_string(&text).unwrap();
        let ser = t.elapsed();
        let t = Instant::now();
        let back: String = serde_json::from_str(&ipc).unwrap();
        let de = t.elapsed();
        assert_eq!(back.len(), text.len());
        eprintln!("big board: {} kB text, read_text {read:?}, IPC serialise {ser:?} ({} kB), parse back {de:?}", text.len() / 1024, ipc.len() / 1024);
    }
    let buck = root.join("examples/switching-converters/buck-12v-to-5v.bsc");
    let json = std::fs::read_to_string(&buck).unwrap();
    let t = Instant::now();
    let r = bs_cli::sim::simulate_in(&json, Some(&buck), "tran", &json!({})).unwrap();
    let sim = t.elapsed();
    let t = Instant::now();
    let ipc = serde_json::to_string(&r).unwrap();
    let ser = t.elapsed();
    let pts = r["t"].as_array().map(|a| a.len()).unwrap_or(0);
    let ns = r["series"].as_array().map(|a| a.len()).unwrap_or(0);
    eprintln!("buck tran: {pts} points x {ns} series, simulate {sim:?}, IPC JSON {:.1} MB serialised in {ser:?} ({:.1} bytes per number; f64 binary would be {:.1} MB)", ipc.len() as f64 / 1048576.0, ipc.len() as f64 / (pts * (ns + 1)) as f64, (pts * (ns + 1) * 8) as f64 / 1048576.0);
    std::fs::write(std::env::temp_dir().join("bs-ipc-buck.json"), &ipc).unwrap();
    let t = Instant::now();
    let packed = crate::packed::pack(&r);
    let pk = t.elapsed();
    eprintln!("buck tran packed (simulate_packed): {:.1} MB in {pk:?} (JSON: {:.1} MB in {ser:?})", packed.len() as f64 / 1048576.0, ipc.len() as f64 / 1048576.0);
    assert_eq!(crate::packed::unpack(&packed).unwrap(), r, "packed result differs");
    std::fs::write(std::env::temp_dir().join("bs-ipc-buck.bsp"), packed).unwrap();
}

#[test]
fn app_info_and_agent_commands_without_a_hub() {
    let a = app();
    let v = block(desktop::app_info(a.handle().clone()));
    for k in ["app", "version", "engine", "ngspice", "os", "configDir", "controlApi"] {
        assert!(!v[k].is_null(), "{k} missing: {v}");
    }
    // the control API never started in tests: replies and events are dropped, status says why
    crate::agent_api::agent_reply(1, Some(json!(1)), None);
    crate::agent_api::agent_emit(a.handle().clone(), "bridge.ready".into(), json!({}));
    // not started in tests: "starting" (null), never reported as listening
    assert_ne!(crate::agent_api::agent_info()["listening"], true);
}

/* ------------------------------------------------------------ file watcher */

#[test]
fn watcher_reports_external_writes_but_not_our_own() {
    let a = app();
    let h = a.handle().clone();
    let d = tmp("watch");
    let f = d.join("w.bsc");
    std::fs::write(&f, "{\"v\":0}").unwrap();
    let got = Arc::new(Mutex::new(Vec::<Value>::new()));
    let g = got.clone();
    h.listen("file://changed", move |e| g.lock().unwrap().push(serde_json::from_str(e.payload()).unwrap()));
    let st = h.state::<watcher::WatchState>();
    assert!(watcher::watch_file(h.clone(), st.clone(), s(&d.join("missing.bsc"))).unwrap_err().contains("does not exist"));
    watcher::watch_file(h.clone(), st.clone(), s(&f)).unwrap();
    std::thread::sleep(Duration::from_millis(200));

    // our own save: no echo
    block(commands::write_text(h.clone(), s(&f), "{\"v\":1}".into())).unwrap();
    std::thread::sleep(Duration::from_millis(600));
    assert!(got.lock().unwrap().is_empty(), "own write echoed: {:?}", got.lock().unwrap());

    // an agent edits the file: one event with the new text and the plain path
    std::fs::write(&f, "{\"v\":2}").unwrap();
    let t0 = Instant::now();
    while got.lock().unwrap().is_empty() && t0.elapsed() < Duration::from_secs(5) {
        std::thread::sleep(Duration::from_millis(20));
    }
    let ev = got.lock().unwrap().clone();
    assert!(!ev.is_empty(), "external write not reported");
    assert_eq!(ev.last().unwrap()["text"], "{\"v\":2}");
    assert!(!ev[0]["path"].as_str().unwrap().starts_with(r"\\?\"), "{ev:?}");
    // an external write the window cannot read back: an error event (and a log line), not silence
    let errs = Arc::new(Mutex::new(Vec::<Value>::new()));
    let e2 = errs.clone();
    h.listen("file://error", move |e| e2.lock().unwrap().push(serde_json::from_str(e.payload()).unwrap()));
    std::fs::write(&f, b"{\"name\":\"caf\xE9\"}").unwrap();
    let t0 = Instant::now();
    while errs.lock().unwrap().is_empty() && t0.elapsed() < Duration::from_secs(6) {
        std::thread::sleep(Duration::from_millis(20));
    }
    let ev = errs.lock().unwrap().clone();
    assert!(!ev.is_empty() && ev[0]["message"].as_str().unwrap().contains("UTF-8"), "{ev:?}");
    assert!(std::fs::read_to_string(desktop::log_path()).unwrap_or_default().contains("cannot be reloaded"));
    assert!(watcher::unwatch_file(st.clone()).is_some());
    assert!(watcher::unwatch_file(st).is_none());
    let _ = std::fs::remove_dir_all(&d);
}
