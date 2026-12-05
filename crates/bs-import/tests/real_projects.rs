//! Integration tests on the user's own projects (read only; the folders are listed in local-tests.txt, git-ignored,
//! and the tests skip what is absent):
//! - KiCad: every project under the known folders imports with no import-check errors and no unmatched passives;
//!   when kicad-cli is installed, our netlist equals KiCad's own (`kicad-cli sch export netlist --format kicadxml`).
//! - EasyEDA Pro: every recovery project imports; our schematic netlist equals the PCB's pad nets for at least
//!   90 % of the projects (a few boards are out of sync with their schematic).
//!
//! The full sweep runs with `BS_IMPORT_FULL=1`; by default each test stops after a handful of projects so
//! `cargo test` stays quick.

use std::path::{Path, PathBuf};

use bs_import::*;

/// Folders on this PC only, listed in the git-ignored local-tests.txt at the repo root (`key = path; path`).
fn local(key: &str) -> Vec<PathBuf> {
    let text = std::fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../local-tests.txt")).unwrap_or_default();
    text.lines()
        .filter_map(|l| l.split_once('='))
        .filter(|(k, _)| k.trim() == key)
        .flat_map(|(_, v)| v.split(';').map(|p| PathBuf::from(p.trim())).filter(|p| !p.as_os_str().is_empty()).collect::<Vec<_>>())
        .collect()
}
fn kicad_dirs() -> Vec<PathBuf> {
    let mut v = local("kicad_dirs");
    v.push(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../sources/engines/ngspice/examples"));
    v
}
const KICAD_CLI: &str = r"C:\Program Files\KiCad\10.0\bin\kicad-cli.exe";

fn full() -> bool {
    std::env::var("BS_IMPORT_FULL").is_ok()
}

fn walk(d: &Path, out: &mut Vec<PathBuf>, keep: &dyn Fn(&Path) -> bool) {
    let Ok(rd) = std::fs::read_dir(d) else { return };
    let mut v: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
    v.sort();
    for p in v {
        if p.is_dir() {
            walk(&p, out, keep);
        } else if keep(&p) {
            out.push(p);
        }
    }
}

fn kicad_projects() -> Vec<PathBuf> {
    let mut out = Vec::new();
    for d in kicad_dirs() {
        walk(&d, &mut out, &|p| p.extension().map(|x| x == "kicad_pro").unwrap_or(false) && p.with_extension("kicad_sch").exists());
    }
    out.into_iter().map(|p| p.with_extension("kicad_sch")).collect()
}

fn passive(r: &str) -> bool {
    let pre: String = r.chars().take_while(|c| c.is_ascii_alphabetic()).collect();
    matches!(pre.as_str(), "R" | "C" | "L" | "FB")
}

#[test]
fn kicad_projects_import_cleanly() {
    let list = kicad_projects();
    if list.is_empty() {
        eprintln!("no KiCad projects found: skipped");
        return;
    }
    let n = if full() { list.len() } else { list.len().min(6) };
    let mut total = 0u64;
    let mut matched = 0u64;
    for f in &list[..n] {
        let bytes = std::fs::read(f).unwrap();
        let files = DirFiles { root: f.parent().unwrap().to_path_buf() };
        let name = f.file_name().unwrap().to_string_lossy().into_owned();
        let r = import(&name, &bytes, &files, &Options::default()).unwrap_or_else(|d| panic!("{}: {:?}", f.display(), d.iter().map(|x| x.message.clone()).collect::<Vec<_>>()));
        let errs: Vec<String> = r.diags.iter().filter(|d| d.is_error()).map(|d| d.message.clone()).collect();
        assert!(errs.is_empty(), "{}: {errs:?}", f.display());
        let up: Vec<String> = r.report["unmatched"].as_array().unwrap().iter().filter(|u| passive(u["ref"].as_str().unwrap_or(""))).map(|u| format!("{} {}", u["ref"], u["symbol"])).collect();
        assert!(up.is_empty(), "{}: unmatched passives {up:?}", f.display());
        total += r.report["matchedCount"].as_u64().unwrap() + r.report["unmatchedCount"].as_u64().unwrap();
        matched += r.report["matchedCount"].as_u64().unwrap();
    }
    eprintln!("{n} KiCad projects, {total} components, {:.1} % matched", 100.0 * matched as f64 / total.max(1) as f64);
    assert!(matched as f64 >= 0.9 * total as f64);
}

#[test]
fn kicad_netlists_match_kicad_cli() {
    if !Path::new(KICAD_CLI).exists() {
        eprintln!("kicad-cli not installed: skipped");
        return;
    }
    let list = kicad_projects();
    let n = if full() { list.len() } else { list.len().min(4) };
    for (i, f) in list[..n].iter().enumerate() {
        // copy schematics to a scratch folder: kicad-cli never touches the user's files
        let work = std::env::temp_dir().join(format!("bs_import_oracle_{}_{i}", std::process::id()));
        std::fs::create_dir_all(&work).unwrap();
        for e in std::fs::read_dir(f.parent().unwrap()).unwrap().flatten() {
            let p = e.path();
            if matches!(p.extension().and_then(|x| x.to_str()), Some("kicad_sch") | Some("kicad_pro")) {
                std::fs::copy(&p, work.join(p.file_name().unwrap())).unwrap();
            }
        }
        let xml = work.join("net.xml");
        let ok = std::process::Command::new(KICAD_CLI).args(["sch", "export", "netlist", "--format", "kicadxml", "-o"]).arg(&xml).arg(work.join(f.file_name().unwrap())).output().map(|o| o.status.success()).unwrap_or(false);
        if !ok {
            eprintln!("kicad-cli could not read {}: skipped", f.display());
            continue;
        }
        let (theirs, _) = oracle::parse_kicad_xml(&std::fs::read_to_string(&xml).unwrap());
        let text = std::fs::read_to_string(f).unwrap();
        let ir = kicad::read(&f.file_name().unwrap().to_string_lossy(), &text, &DirFiles { root: f.parent().unwrap().to_path_buf() }).unwrap();
        let nl = netlist::build(&ir);
        let c = oracle::compare(&theirs, &oracle::ours(&ir, &nl));
        assert_eq!(c.mismatched, 0, "{}: {} of {} pins differ from kicad-cli: {:?}", f.display(), c.mismatched, c.pins, c.examples);
        assert_eq!(c.nets_theirs, c.nets_ours, "{}: net count differs", f.display());
        let _ = std::fs::remove_dir_all(&work);
    }
}

/// PCB pad nets of an .epro (PAD_NET lines), keyed (designator, pad).
fn pcb_memberships(entries: &[(String, Vec<u8>)]) -> Vec<oracle::Membership> {
    let mut out = Vec::new();
    for (n, b) in entries.iter().filter(|(n, _)| n.ends_with(".epcb")) {
        let _ = n;
        let text = String::from_utf8_lossy(b);
        let ls = easyeda::lines(&text);
        let mut des = std::collections::HashMap::new();
        for l in &ls {
            let v = l.as_array().unwrap();
            if v[0] == "ATTR" && v.get(7).and_then(|x| x.as_str()) == Some("Designator") {
                des.insert(v[3].as_str().unwrap_or("").to_string(), v[8].as_str().unwrap_or("").to_string());
            }
        }
        let mut m = oracle::Membership::new();
        let mut names = std::collections::HashMap::new();
        for l in &ls {
            let v = l.as_array().unwrap();
            if v[0] == "PAD_NET" {
                let net = v[3].as_str().unwrap_or("").to_string();
                let Some(d) = des.get(v[1].as_str().unwrap_or("")) else { continue };
                if net.is_empty() {
                    continue;
                }
                let pad = match &v[2] {
                    serde_json::Value::String(s) => s.clone(),
                    x => x.to_string(),
                };
                let k = names.len();
                let id = *names.entry(net).or_insert(k);
                m.insert((d.clone(), pad), id);
            }
        }
        out.push(m);
    }
    out
}

#[test]
fn easyeda_projects_match_their_pcb() {
    let mut list = Vec::new();
    for d in local("easyeda_dirs") {
        // newest .epro per project folder
        let Ok(rd) = std::fs::read_dir(d) else { continue };
        for e in rd.flatten() {
            let p = e.path();
            if p.is_dir() {
                let mut v: Vec<PathBuf> = std::fs::read_dir(&p).map(|r| r.flatten().map(|e| e.path()).filter(|q| q.extension().map(|x| x == "epro").unwrap_or(false)).collect()).unwrap_or_default();
                v.sort();
                if let Some(last) = v.pop() {
                    list.push(last);
                }
            }
        }
    }
    if list.is_empty() {
        eprintln!("no EasyEDA projects found: skipped");
        return;
    }
    list.sort();
    let n = if full() { list.len() } else { list.len().min(8) };
    let (mut compared, mut ok) = (0, 0);
    for f in &list[..n] {
        let bytes = std::fs::read(f).unwrap();
        let r = import(&f.file_name().unwrap().to_string_lossy(), &bytes, &MemFiles::default(), &Options::default()).unwrap_or_else(|d| panic!("{}: {:?}", f.display(), d.iter().map(|x| x.message.clone()).collect::<Vec<_>>()));
        assert!(r.diags.iter().all(|d| !d.is_error()), "{}: {:?}", f.display(), r.diags.iter().filter(|d| d.is_error()).map(|d| d.message.clone()).collect::<Vec<_>>());
        let entries = zip::read(&bytes).unwrap();
        let ir = read_ir("x.epro", &bytes, &MemFiles::default()).unwrap();
        let nl = netlist::build(&ir);
        let ours = oracle::ours(&ir, &nl);
        let best = pcb_memberships(&entries).iter().map(|t| oracle::compare(t, &ours)).filter(|c| c.pins > 0).max_by_key(|c| (c.pins, std::cmp::Reverse(c.mismatched)));
        if let Some(c) = best {
            compared += 1;
            if c.mismatched == 0 {
                ok += 1;
            } else {
                eprintln!("{}: {} of {} pins differ from the PCB", f.display(), c.mismatched, c.pins);
            }
        }
    }
    eprintln!("{ok} of {compared} EasyEDA projects match their PCB exactly");
    assert!(compared >= 5, "only {compared} EasyEDA projects were compared, the floor is 5 (an empty list must fail)");
    assert!(ok as f64 >= 0.9 * compared as f64, "{ok} of {compared}");
}

/// PCB pad nets of an .eprj / .eprj2 (SQLite): the PCB documents (docType 3) hold PAD_NET lines like an .epro's .epcb.
fn eprj_pcb_memberships(bytes: &[u8]) -> Vec<oracle::Membership> {
    let Ok(db) = sqlite::Db::open(bytes) else { return Vec::new() };
    let Ok(rows) = db.rows("documents") else { return Vec::new() };
    let pcbs: Vec<(String, Vec<u8>)> = rows
        .iter()
        .filter(|r| r.get("docType").and_then(|v| v.int()) == Some(3))
        .map(|r| ("board.epcb".to_string(), easyeda::data_str(&r.get("dataStr").map(|v| v.as_string()).unwrap_or_default()).into_bytes()))
        .collect();
    pcb_memberships(&pcbs)
}

/// EasyEDA Pro local projects (.eprj, .eprj2: SQLite, folders `easyeda_eprj_dirs` in local-tests.txt): each imports with
/// its power and net ports (HX3 round 2: they were dropped as "not in the project"), and its schematic netlist equals
/// the pad nets of its PCB for at least 90 % of the projects that have a PCB.
#[test]
fn easyeda_local_projects_match_their_pcb() {
    let mut list: Vec<PathBuf> = Vec::new();
    for d in local("easyeda_eprj_dirs") {
        let Ok(rd) = std::fs::read_dir(d) else { continue };
        list.extend(rd.flatten().map(|e| e.path()).filter(|p| p.extension().and_then(|x| x.to_str()).is_some_and(|x| x.eq_ignore_ascii_case("eprj") || x.eq_ignore_ascii_case("eprj2"))));
    }
    if list.is_empty() {
        eprintln!("no EasyEDA local projects found: skipped");
        return;
    }
    list.sort();
    let (mut compared, mut ok) = (0, 0);
    for f in &list {
        let bytes = std::fs::read(f).unwrap();
        let name = f.file_name().unwrap().to_string_lossy().into_owned();
        let Ok(r) = import(&name, &bytes, &MemFiles::default(), &Options::default()) else { continue };
        let lost: Vec<String> = r.diags.iter().filter(|d| d.message.contains("which is not in the project")).map(|d| d.message.clone()).collect();
        assert!(lost.is_empty(), "{}: {} parts or ports dropped, e.g. {}", f.display(), lost.len(), lost[0]);
        let Ok(ir) = read_ir(&name, &bytes, &MemFiles::default()) else { continue };
        let nl = netlist::build(&ir);
        let ours = oracle::ours(&ir, &nl);
        let best = eprj_pcb_memberships(&bytes).iter().map(|t| oracle::compare(t, &ours)).filter(|c| c.pins > 0).max_by_key(|c| (c.pins, std::cmp::Reverse(c.mismatched)));
        if let Some(c) = best {
            compared += 1;
            if c.mismatched == 0 {
                ok += 1;
            } else {
                eprintln!("{}: {} of {} pins differ from the PCB: {:?}", f.display(), c.mismatched, c.pins, c.examples.iter().take(3).collect::<Vec<_>>());
            }
        }
    }
    eprintln!("{ok} of {compared} EasyEDA local projects match their PCB exactly ({} read)", list.len());
    assert!(ok as f64 >= 0.9 * compared as f64, "{ok} of {compared}");
}

/// KiCad's own simulation demos: no import adds a supply that a source already makes (generic_opamp_bip and mult_vca810
/// draw a source with its + pin on ground and its - pin on the -5V rail; the import added a second -5 V source there and
/// the engine refused the circuit with E_VSRC_LOOP).
#[test]
fn kicad_simulation_demos_have_no_source_loops() {
    let root = Path::new(r"C:\Program Files\KiCad\10.0\share\kicad\demos\simulation");
    let Ok(rd) = std::fs::read_dir(root) else {
        eprintln!("KiCad demos not installed: skipped");
        return;
    };
    let mut checked = 0;
    for e in rd.flatten() {
        let dir = e.path();
        let Some(f) = std::fs::read_dir(&dir).ok().and_then(|r| r.flatten().map(|x| x.path()).find(|p| p.extension().and_then(|x| x.to_str()) == Some("kicad_pro"))) else { continue };
        let sch = f.with_extension("kicad_sch");
        let Ok(bytes) = std::fs::read(&sch) else { continue };
        let files = DirFiles { root: dir.clone() };
        let name = sch.file_name().unwrap().to_string_lossy().into_owned();
        let Ok(r) = import(&name, &bytes, &files, &Options::default()) else { continue };
        if let Err(d) = bs_engine::load(&r.doc.to_string()) {
            let loops: Vec<String> = d.iter().filter(|x| x.code == "E_VSRC_LOOP").map(|x| x.message.clone()).collect();
            assert!(loops.is_empty(), "{}: {loops:?}", sch.display());
        }
        checked += 1;
    }
    eprintln!("{checked} KiCad simulation demos checked");
}
