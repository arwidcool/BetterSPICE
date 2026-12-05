//! Every example's ngspice deck (the deck Simulate and Verify run, as `bspice export-spice` writes it) passes the
//! allowlist of cards that may reach ngspice (bs_ngspice::deck_allow) whole: no line of a shipped example is left out.
//! Four worker threads; set BS_ALLOWLIST_REPORT=<file> to write every left-out line with its example.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

fn bsc_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        if p.is_dir() {
            bsc_files(&p, out);
        } else if p.extension().is_some_and(|x| x == "bsc") {
            out.push(p);
        }
    }
}

#[test]
fn every_example_deck_passes_the_allowlist_whole() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples");
    let mut files = Vec::new();
    bsc_files(&root, &mut files);
    files.sort();
    assert!(files.len() > 500, "found only {} examples under {}", files.len(), root.display());
    let next = AtomicUsize::new(0);
    let left: Mutex<Vec<String>> = Mutex::new(Vec::new());
    let (decks, no_deck) = (AtomicUsize::new(0), AtomicUsize::new(0));
    std::thread::scope(|s| {
        for _ in 0..4 {
            s.spawn(|| loop {
                let i = next.fetch_add(1, Ordering::SeqCst);
                let Some(f) = files.get(i) else { break };
                // a circuit with no deck (a sheet that does not load on its own, a part with no ngspice export) is not
                // this test's business: only what reaches ngspice is
                let Ok(deck) = bs_cli::sim::export_spice_path(f) else {
                    no_deck.fetch_add(1, Ordering::SeqCst);
                    continue;
                };
                decks.fetch_add(1, Ordering::SeqCst);
                let rel = f.strip_prefix(&root).unwrap_or(f).display().to_string();
                let mut l = left.lock().unwrap();
                for line in deck.lines().filter(|l| l.starts_with("* left out: ")) {
                    l.push(format!("{rel}: {line}"));
                }
            });
        }
    });
    let left = left.into_inner().unwrap();
    let (decks, no_deck) = (decks.into_inner(), no_deck.into_inner());
    eprintln!("{} examples: {decks} decks, {no_deck} without a deck, {} line(s) left out", files.len(), left.len());
    if let Ok(p) = std::env::var("BS_ALLOWLIST_REPORT") {
        let _ = std::fs::write(p, left.join("\n"));
    }
    assert!(left.is_empty(), "{} line(s) of example decks are left out:\n{}", left.len(), left.iter().take(40).cloned().collect::<Vec<_>>().join("\n"));
}
