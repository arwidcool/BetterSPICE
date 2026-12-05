//! Where a sheet file may be read from. A sheet `file` names a circuit relative to its parent's folder
//! (docs/ARCHITECTURE.md, the "Put the file next to the parent file" fix text): a plain name, or a path through `..`
//! to a folder beside it. A path with a root, a drive or a share prefix is refused with an error and never read, and
//! a sheet file larger than the 64 MB circuit-file limit is not read either.

use bs_engine::*;

fn fixture(name: &str) -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/circuits/hier").join(name)
}

/// A scratch folder of this test with the parent circuit's folder `top/` and a folder `elsewhere/` beside it. The
/// sheet file `stage.bsc` is copied into the folders named in `with_stage`.
fn scratch(tag: &str, with_stage: &[&str]) -> (std::path::PathBuf, std::path::PathBuf, std::path::PathBuf) {
    let root = std::env::temp_dir().join(format!("bs-sheet-paths-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let (top, other) = (root.join("top"), root.join("elsewhere"));
    std::fs::create_dir_all(&top).unwrap();
    std::fs::create_dir_all(&other).unwrap();
    for d in with_stage {
        std::fs::copy(fixture("stage.bsc"), root.join(d).join("stage.bsc")).unwrap();
    }
    (root, top, other)
}

/// The parent circuit with its sheet S2 pointing at `file` (JSON-escaped here).
fn parent_with(file: &str) -> BscFile {
    let txt = std::fs::read_to_string(fixture("hier_flags.bsc")).unwrap();
    assert!(txt.contains("\"file\": \"stage.bsc\""), "the fixture no longer names stage.bsc");
    let txt = txt.replace("\"file\": \"stage.bsc\"", &format!("\"file\": {}", serde_json::to_string(file).unwrap()));
    circuit::parse_file(&txt).unwrap_or_else(|d| panic!("{d:#?}"))
}

fn sheet<'a>(f: &'a BscFile, id: &str) -> Option<&'a circuit::SheetDef> {
    f.sheets.iter().find(|s| s.id == id)
}

fn s2_loaded(f: &BscFile) -> bool {
    sheet(f, "S2").map(|s| s.doc.is_some()).unwrap_or(false)
}

fn s2_error(d: &[Diag]) -> Option<&Diag> {
    d.iter().find(|d| d.severity == Severity::Error && d.message.contains("S2"))
}

#[test]
fn a_sheet_file_next_to_the_parent_is_read() {
    let (root, top, _) = scratch("ok", &["top"]);
    let mut f = parent_with("stage.bsc");
    let d = hier::resolve_sheet_files(&mut f, &top, 0);
    assert!(!diag::has_errors(&d), "{d:#?}");
    assert!(s2_loaded(&f), "the sheet next to the parent was not loaded");
    let _ = std::fs::remove_dir_all(&root);
}

/// Owner decision of 5 Dec 2026: a sheet in a folder beside the parent's (`../elsewhere/stage.bsc`) stays allowed.
#[test]
fn a_sheet_file_in_a_folder_beside_the_parent_is_read() {
    let (root, top, _) = scratch("up", &["elsewhere"]);
    for file in ["../elsewhere/stage.bsc", "..\\elsewhere\\stage.bsc", "./../elsewhere/stage.bsc"] {
        if cfg!(not(windows)) && file.contains('\\') {
            continue; // a backslash is a plain name character outside Windows
        }
        let mut f = parent_with(file);
        let d = hier::resolve_sheet_files(&mut f, &top, 0);
        assert!(!diag::has_errors(&d), "{file}: {d:#?}");
        assert!(s2_loaded(&f), "the sheet {file} beside the parent folder was not loaded");
    }
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn a_sheet_file_with_a_root_drive_or_share_prefix_is_refused() {
    let (root, top, other) = scratch("abs", &["top", "elsewhere"]);
    let abs = other.join("stage.bsc");
    let mut cases = vec![abs.to_string_lossy().to_string(), abs.to_string_lossy().replace('\\', "/")];
    // Windows: rooted without a drive (the current drive), drive-relative, and the two local prefix forms of a
    // share-style path (no network name is used here)
    #[cfg(windows)]
    {
        let s = abs.to_string_lossy().to_string();
        if s.as_bytes().get(1) == Some(&b':') {
            cases.push(s[2..].to_string());
            cases.push(format!("{}stage.bsc", &s[..2]));
            cases.push(format!("\\\\?\\{s}"));
            cases.push(format!("\\\\.\\{s}"));
            cases.push(format!("//?/{}", s.replace('\\', "/")));
        }
    }
    for file in cases {
        let mut f = parent_with(&file);
        let d = hier::resolve_sheet_files(&mut f, &top, 0);
        assert!(!s2_loaded(&f), "sheet file {file} with a root, drive or share prefix was read");
        assert!(s2_error(&d).is_some(), "no error for sheet file {file}: {d:#?}");
    }
    let _ = std::fs::remove_dir_all(&root);
}

/// An embedded sheet that still carries a path with a drive or root does not move where its own sheets are read from:
/// they are read relative to the parent's folder, not from the folder that path names.
#[test]
fn an_embedded_sheet_with_an_absolute_file_does_not_move_its_sheets() {
    let (root, top, other) = scratch("emb", &["elsewhere"]);
    let abs = other.join("hier_flags.bsc").to_string_lossy().to_string();
    let mut f = parent_with(&abs);
    // S2 embedded: a copy of the parent circuit whose own S2 names stage.bsc, which exists only in elsewhere/
    let inner = parent_with("stage.bsc");
    f.sheets.iter_mut().find(|s| s.id == "S2").unwrap().doc = Some(Box::new(inner));
    let d = hier::resolve_sheet_files(&mut f, &top, 0);
    let nested = sheet(&f, "S2").and_then(|s| s.doc.as_deref()).map(s2_loaded).unwrap_or(false);
    assert!(!nested, "a sheet inside the embedded S2 was read from the folder of S2's absolute path: {d:#?}");
    let _ = std::fs::remove_dir_all(&root);
}

/// The circuit-file limit of the app and `bspice` (64 MB, docs and `fsx::MAX_TEXT_BYTES`).
const LIMIT: u64 = 64 * 1024 * 1024;

/// A sheet file over 64 MB is not read, even when the extra bytes are valid JSON whitespace.
#[test]
fn a_sheet_file_over_the_size_limit_is_not_read() {
    use std::io::Write;
    let (root, top, _) = scratch("big", &[]);
    let mut w = std::io::BufWriter::new(std::fs::File::create(top.join("stage.bsc")).unwrap());
    w.write_all(&std::fs::read(fixture("stage.bsc")).unwrap()).unwrap();
    let pad = vec![b' '; 1 << 20];
    for _ in 0..=LIMIT >> 20 {
        w.write_all(&pad).unwrap();
    }
    w.flush().unwrap();
    drop(w);
    assert!(std::fs::metadata(top.join("stage.bsc")).unwrap().len() > LIMIT);
    let mut f = parent_with("stage.bsc");
    let d = hier::resolve_sheet_files(&mut f, &top, 0);
    let _ = std::fs::remove_dir_all(&root);
    assert!(!s2_loaded(&f), "a sheet file over the size limit was read");
    let e = s2_error(&d).unwrap_or_else(|| panic!("no error for the oversized sheet file: {d:#?}"));
    assert!(e.message.contains("larger than 64 MB"), "{}", e.message);
}
