//! Stored model records must survive runs that did not happen and stores that could not be read (item 2.8).
//!
//! 1. `equiv --force` removed the stored fits of every selected entry before the run. A job the worker never ran
//!    (no worker could start) then left a "no-run" rejection in place of the fit, and with `--limit` the selected
//!    entries outside the sample lost their fits without any run at all.
//! 2. `pool::load_shards` skipped a shard it could not read or parse. `equiv` and `validate` then wrote the kind back
//!    from what they had read, and the write removes the old shards: every record of the unreadable shard was gone.
//!    `reshard` already refuses such a store ("Restore it before resharding").
//!
//! The equiv worker is this test binary unless `BSPICE_EQUIV_WORKER` names another program; test names here must not
//! contain the worker's arguments.

use bs_models::equiv::{self, EquivOut};
use serde_json::json;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

fn fresh(name: &str) -> PathBuf {
    let base = std::env::var_os("CARGO_TARGET_TMPDIR").map(PathBuf::from).unwrap_or_else(std::env::temp_dir);
    let d = base.join(format!("w3f-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

/// A catalog with two-terminal diode subcircuits `ids` (validated `w`), their library in `<dir>/src/d.lib`.
fn catalog(dir: &Path, ids: &[&str]) {
    let src = dir.join("src");
    std::fs::create_dir_all(&src).unwrap();
    let mut lib = String::new();
    let mut entries = vec![];
    for (i, id) in ids.iter().enumerate() {
        entries.push(json!({ "id": id, "mpn": id.to_uppercase(), "kind": "diode", "pins": ["A", "K"], "file": "d.lib", "line": 3 * i + 1, "source": "t", "type": "subckt", "st": "w" }));
        lib.push_str(&format!(".subckt {} A K\nR1 A K 1k\n.ends\n", id.to_uppercase()));
    }
    std::fs::write(src.join("d.lib"), lib).unwrap();
    std::fs::write(dir.join("models-diode.json"), serde_json::to_string(&entries).unwrap()).unwrap();
    let root = src.to_string_lossy().replace('\\', "/");
    std::fs::write(dir.join("categories.json"), serde_json::to_string(&json!({ "sources": { "t": { "root": root } }, "files": { "diode": ["models-diode.json"] } })).unwrap()).unwrap();
}

fn fit(id: &str) -> EquivOut {
    EquivOut { id: id.into(), mpn: id.to_uppercase(), kind: "diode".into(), status: "fit".into(), family: "res".into(), equiv: Some(json!({ "type": "res", "p": { "r": 1000.0 } })), err: 0.001, how: "stored".into(), ..Default::default() }
}

fn opts(dir: &Path) -> Vec<(String, String)> {
    vec![("catalog".into(), dir.to_string_lossy().into()), ("jobs".into(), "1".into()), ("timeout".into(), "20".into())]
}

/// Every run here goes to a worker program that does not exist: no job is ever run.
fn no_worker() {
    std::env::set_var("BSPICE_EQUIV_WORKER", "bs-no-such-equiv-worker-program");
}

#[test]
fn force_keeps_a_stored_fit_when_no_worker_ran_the_job() {
    no_worker();
    let dir = fresh("force");
    catalog(&dir, &["d1"]);
    let out = dir.join("model-equiv");
    equiv::write_outputs(&out, &BTreeMap::from([("d1".to_string(), fit("d1"))])).unwrap();
    equiv::cmd(&opts(&dir), &["force".to_string()]);
    let after = equiv::load_previous(&out);
    let d1 = after.get("d1").expect("d1 is still stored");
    assert_eq!(d1.status, "fit", "the stored fit was replaced by a run that did not happen: {}", d1.reason);
    assert_eq!(d1.how, "stored");
}

#[test]
fn force_with_a_limit_keeps_the_fits_it_does_not_run() {
    no_worker();
    let dir = fresh("limit");
    catalog(&dir, &["d1", "d2", "d3"]);
    let out = dir.join("model-equiv");
    equiv::write_outputs(&out, &["d1", "d2", "d3"].iter().map(|i| (i.to_string(), fit(i))).collect()).unwrap();
    let mut o = opts(&dir);
    o.push(("limit".into(), "1".into()));
    equiv::cmd(&o, &["force".to_string()]);
    let after = equiv::load_previous(&out);
    for id in ["d1", "d2", "d3"] {
        let r = after.get(id).unwrap_or_else(|| panic!("{id}: its stored fit was dropped without a run"));
        assert_eq!(r.status, "fit", "{id}: {}", r.reason);
    }
}

/// `<dir>/<kind>-1.json` readable, `<kind>-2.json` cut off in the middle (a copy interrupted, a sync conflict).
fn two_shards(dir: &Path, kind: &str, first: serde_json::Value) -> String {
    std::fs::create_dir_all(dir).unwrap();
    std::fs::write(dir.join(format!("{kind}-1.json")), serde_json::to_string(&json!({ "kind": kind, "models": first })).unwrap()).unwrap();
    let cut = format!("{{\"kind\": \"{kind}\", \"models\": {{\"d9\": {{\"equiv\": {{\"type\": \"res\"");
    std::fs::write(dir.join(format!("{kind}-2.json")), &cut).unwrap();
    cut
}

#[test]
fn an_unreadable_fit_shard_is_never_written_over() {
    no_worker();
    let dir = fresh("eqshard");
    catalog(&dir, &["d1"]);
    let out = dir.join("model-equiv");
    let cut = two_shards(&out, "diode", json!({ "d1": fit("d1").record() }));
    // nothing to run (d1 is stored): the run used to write the kind back from the readable shard alone
    let rc = equiv::cmd(&opts(&dir), &[]);
    assert_eq!(std::fs::read_to_string(out.join("diode-2.json")).ok().as_deref(), Some(cut.as_str()), "the unreadable shard was removed or rewritten");
    assert_ne!(rc, 0, "a store that cannot be read is refused, not written over");
}

#[test]
fn an_unreadable_status_shard_is_never_written_over() {
    let dir = fresh("vshard");
    catalog(&dir, &["d1"]);
    let sd = dir.join("model-status");
    let cut = two_shards(&sd, "diode", json!({ "d1": { "s": "works" } }));
    // --stamp-fp writes the stored results back without running anything
    let rc = bs_models::cli::run(&["validate".to_string()], &[("catalog".into(), dir.to_string_lossy().into()), ("kind".into(), "diode".into())], &["stamp-fp".to_string()]);
    assert_eq!(std::fs::read_to_string(sd.join("diode-2.json")).ok().as_deref(), Some(cut.as_str()), "the unreadable shard was removed or rewritten");
    assert_ne!(rc, 0, "a store that cannot be read is refused, not written over");
}
