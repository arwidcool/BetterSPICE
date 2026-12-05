//! Exported ngspice netlists of every shipped example are well formed: unique element and model
//! names (ngspice is case-insensitive), no NaN / inf values, nodes written as plain tokens.
use bs_engine::*;
use std::collections::HashSet;

fn collect(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
    if let Ok(rd) = std::fs::read_dir(dir) {
        for e in rd.flatten() {
            let p = e.path();
            if p.is_dir() {
                if !p.ends_with("_src") {
                    collect(&p, out);
                }
            } else if p.extension().is_some_and(|x| x == "bsc") {
                out.push(p);
            }
        }
    }
}

const FLOOR_EXPORT: usize = 500;

#[test]
fn exported_examples_are_well_formed() {
    let mut files = Vec::new();
    collect(&std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples"), &mut files);
    files.sort();
    // floor: an empty or missing examples folder compared nothing and passed
    assert!(files.len() >= 500, "only {} examples found: the folder is missing or empty", files.len());
    let mut bad = Vec::new();
    let mut checked = 0usize;
    for f in &files {
        let Ok(c) = load_path(f) else { continue };
        checked += 1;
        let net = export::to_spice_deck(&c, &[".op"]);
        let mut names = HashSet::new();
        let mut models = HashSet::new();
        let mut nodes_used: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
        for line in net.lines() {
            let l = line.trim();
            if l.is_empty() || l.starts_with('*') {
                continue;
            }
            let low = l.to_ascii_lowercase();
            // whole tokens: a NAND gate or a net named "nand1" has "nan" in it and is no bad number
            if low.split(|c: char| c.is_whitespace() || "=(),{}".contains(c)).any(|t| matches!(t, "nan" | "+nan" | "-nan" | "inf" | "+inf" | "-inf")) {
                bad.push(format!("{}: non-finite value in `{l}`", f.display()));
            }
            if low.starts_with(".model") {
                let m = low.split_whitespace().nth(1).unwrap_or("").to_string();
                if !models.insert(m.clone()) {
                    bad.push(format!("{}: duplicate model {m}", f.display()));
                }
                continue;
            }
            if low.starts_with('.') {
                continue;
            }
            let first = low.split_whitespace().next().unwrap().to_string();
            if !names.insert(first.clone()) {
                bad.push(format!("{}: duplicate element {first}", f.display()));
            }
            // node tokens: 2 for two-terminal R/C/L/V/I/D, 3 BJT, 4 MOS...
            let toks: Vec<&str> = l.split_whitespace().collect();
            let nn = match first.chars().next().unwrap() {
                'r' | 'c' | 'l' | 'v' | 'i' | 'd' => 2,
                'q' | 'j' => 3,
                'm' => 4,
                'e' | 'g' => 4,
                'k' => 0,
                _ => 0,
            };
            for t in toks.iter().skip(1).take(nn) {
                *nodes_used.entry(t.to_ascii_lowercase()).or_insert(0) += 1;
            }
        }
        // a node name must not collide with 0 / gnd spelled differently
        for (n, _) in nodes_used.iter() {
            if n == "gnd" {
                bad.push(format!("{}: node named gnd", f.display()));
            }
        }
    }
    assert!(checked >= FLOOR_EXPORT, "only {checked} of {} examples loaded and were checked", files.len());
    assert!(bad.is_empty(), "{} problems:\n{}", bad.len(), bad.iter().take(40).cloned().collect::<Vec<_>>().join("\n"));
}
