//! No shipped example has parts that need a new name in the deck: for them the deck is as it always was.
use std::path::{Path, PathBuf};

fn walk(d: &Path, out: &mut Vec<PathBuf>) {
    for e in std::fs::read_dir(d).unwrap().flatten() {
        let p = e.path();
        if p.is_dir() {
            walk(&p, out);
        } else if p.extension().is_some_and(|x| x == "bsc") {
            out.push(p);
        }
    }
}

const FLOOR_NAMES: usize = 500;

#[test]
fn examples_keep_their_element_names() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples");
    let mut files = vec![];
    walk(&root, &mut files);
    assert!(files.len() > 50, "{root:?}");
    let mut renamed = vec![];
    let (total, mut checked) = (files.len(), 0usize);
    for f in files {
        let Ok(c) = bs_engine::load_path(&f) else { continue };
        checked += 1;
        for (id, p) in bs_engine::export::spice_ids(&c).iter().zip(&c.parts) {
            if *id != p.id {
                renamed.push(format!("{}: {} -> {id}", f.display(), p.id));
            }
        }
    }
    // floor: most examples must load, or the loop compared nothing
    assert!(checked >= FLOOR_NAMES, "only {checked} of {total} examples loaded and were checked");
    assert!(renamed.is_empty(), "{}", renamed.join("\n"));
}
