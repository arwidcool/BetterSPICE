//! mutate-verify: the mutation driver of `bspice verify` (audit plan item 1.4).
//!
//! It reads the mutation set (`verification/mutations/set.txt`), writes each mutation as a patch against a scratch
//! worktree, and for each one: applies the patch, builds `bspice` in its own target folder, runs
//! `bspice verify verification/circuits` and compares every row of the result table with the unpatched build. A
//! mutation is killed when a (circuit, analysis) that passes on the unpatched build fails with the patch.
//!
//! Std only, so it builds in seconds and needs nothing from the network. Run it from the repository root (the main
//! tree): ngspice and the model catalog are found from there, the circuits come from the worktree.
//!
//!     mutate-verify prepare --work D:/BetterSPICE-temp/agents/<name> [--commit <sha>]
//!     mutate-verify patches --work <dir>
//!     mutate-verify run     --work <dir> [--only M01,M05] [--circuits verification/circuits] [--threads 2]
//!                           [--profile quick] [--tests] [--rebaseline] [--timeout-mult 3] [--min-timeout 900]
//!                           [--build-timeout 3600] [--test-timeout 5400]
//!     mutate-verify table   --work <dir>
//!     mutate-verify selftest

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};
use std::time::{Duration, Instant};

const SET: &str = "verification/mutations/set.txt";

// ---------------------------------------------------------------------------------------------------------------
// arguments

struct Args {
    cmd: String,
    opts: BTreeMap<String, String>,
    flags: BTreeSet<String>,
}

const FLAGS: &[&str] = &["tests", "rebaseline"];

fn parse_args() -> Result<Args, String> {
    let mut it = std::env::args().skip(1);
    let cmd = it.next().ok_or_else(|| "a command is needed: prepare, patches, run, table or selftest".to_string())?;
    let mut opts = BTreeMap::new();
    let mut flags = BTreeSet::new();
    while let Some(a) = it.next() {
        let Some(k) = a.strip_prefix("--") else { return Err(format!("unexpected argument {a}")) };
        if FLAGS.contains(&k) {
            flags.insert(k.to_string());
        } else {
            let v = it.next().ok_or_else(|| format!("--{k} needs a value"))?;
            opts.insert(k.to_string(), v);
        }
    }
    Ok(Args { cmd, opts, flags })
}

impl Args {
    fn get(&self, k: &str) -> Option<&str> {
        self.opts.get(k).map(|s| s.as_str())
    }
    fn num(&self, k: &str, d: f64) -> Result<f64, String> {
        match self.get(k) {
            None => Ok(d),
            Some(v) => v.parse::<f64>().map_err(|_| format!("--{k} {v} is not a number")),
        }
    }
    fn work(&self) -> Result<PathBuf, String> {
        self.get("work").map(PathBuf::from).ok_or_else(|| "--work <dir> is needed (a scratch folder on D:, e.g. D:/BetterSPICE-temp/agents/<name>)".to_string())
    }
}

// ---------------------------------------------------------------------------------------------------------------
// the mutation set

#[derive(Clone, Debug, Default)]
struct Mutant {
    id: String,
    fields: BTreeMap<String, String>,
}

impl Mutant {
    fn f(&self, k: &str) -> &str {
        self.fields.get(k).map(|s| s.as_str()).unwrap_or("")
    }
}

fn unescape(s: &str) -> String {
    let mut out = String::new();
    let mut c = s.chars();
    while let Some(ch) = c.next() {
        if ch == '\\' {
            match c.next() {
                Some('n') => out.push('\n'),
                Some('\\') => out.push('\\'),
                Some(o) => {
                    out.push('\\');
                    out.push(o);
                }
                None => out.push('\\'),
            }
        } else {
            out.push(ch);
        }
    }
    out
}

fn parse_set(text: &str) -> Result<Vec<Mutant>, String> {
    let mut v: Vec<Mutant> = vec![];
    for (n, line) in text.lines().enumerate() {
        let t = line.trim_end();
        if t.trim().is_empty() || t.trim_start().starts_with('#') {
            continue;
        }
        if let Some(id) = t.strip_prefix('[').and_then(|r| r.strip_suffix(']')) {
            if v.iter().any(|m| m.id == id) {
                return Err(format!("line {}: {id} appears twice", n + 1));
            }
            v.push(Mutant { id: id.to_string(), ..Default::default() });
            continue;
        }
        let Some((k, val)) = t.split_once(" = ") else { return Err(format!("line {}: expected `key = value`", n + 1)) };
        let m = v.last_mut().ok_or_else(|| format!("line {}: a field before the first [ID]", n + 1))?;
        m.fields.insert(k.trim().to_string(), val.to_string());
    }
    for m in &v {
        for k in ["class", "file", "find", "replace", "bug", "breaks", "expect"] {
            if m.f(k).is_empty() {
                return Err(format!("{} has no {k}", m.id));
            }
        }
        if m.f("find") == m.f("replace") {
            return Err(format!("{}: find and replace are the same", m.id));
        }
    }
    Ok(v)
}

// ---------------------------------------------------------------------------------------------------------------
// processes

struct Run {
    code: Option<i32>,
    timed_out: bool,
    secs: f64,
}

/// Run `cmd` with stdout and stderr to files and stdin closed; kill the whole process tree at `timeout`.
fn run_logged(mut cmd: Command, out: &Path, err: &Path, timeout: Duration) -> Result<Run, String> {
    let fo = fs::File::create(out).map_err(|e| format!("cannot write {}: {e}", out.display()))?;
    let fe = fs::File::create(err).map_err(|e| format!("cannot write {}: {e}", err.display()))?;
    cmd.stdin(Stdio::null()).stdout(Stdio::from(fo)).stderr(Stdio::from(fe));
    let t0 = Instant::now();
    let mut child = cmd.spawn().map_err(|e| format!("cannot start {:?}: {e}", cmd.get_program()))?;
    loop {
        match child.try_wait() {
            Ok(Some(st)) => return Ok(Run { code: st.code(), timed_out: false, secs: t0.elapsed().as_secs_f64() }),
            Ok(None) => {}
            Err(e) => return Err(format!("wait failed: {e}")),
        }
        if t0.elapsed() > timeout {
            kill_tree(&mut child);
            return Ok(Run { code: None, timed_out: true, secs: t0.elapsed().as_secs_f64() });
        }
        std::thread::sleep(Duration::from_millis(500));
    }
}

fn kill_tree(child: &mut std::process::Child) {
    if cfg!(windows) {
        // cargo and bspice start children (rustc, ngspice workers) that a plain kill leaves running
        let _ = Command::new("taskkill").args(["/PID", &child.id().to_string(), "/T", "/F"]).stdout(Stdio::null()).stderr(Stdio::null()).status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn git(dir: &Path, args: &[&str]) -> Result<String, String> {
    let o = Command::new("git").arg("-C").arg(dir).args(args).stdin(Stdio::null()).output().map_err(|e| format!("git: {e}"))?;
    if !o.status.success() {
        return Err(format!("git {} failed in {}: {}", args.join(" "), dir.display(), String::from_utf8_lossy(&o.stderr).trim()));
    }
    Ok(String::from_utf8_lossy(&o.stdout).to_string())
}

fn fnv(bytes: &[u8]) -> String {
    let mut h: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("{h:016x}")
}

fn now() -> String {
    let s = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    format!("unix {s}")
}

fn say(s: &str) {
    println!("{s}");
    let _ = std::io::stdout().flush();
}

// ---------------------------------------------------------------------------------------------------------------
// layout of the work folder

struct Work {
    repo: PathBuf,
    root: PathBuf,
    wt: PathBuf,
    target: PathBuf,
    tmp: PathBuf,
    patches: PathBuf,
    results: PathBuf,
}

impl Work {
    fn new(repo: PathBuf, root: PathBuf) -> Work {
        Work {
            wt: root.join("wt"),
            target: root.join("target"),
            tmp: root.join("tmp"),
            patches: root.join("mutations"),
            results: root.join("mutations").join("results"),
            repo,
            root,
        }
    }
    fn dirs(&self) -> Result<(), String> {
        for d in [&self.root, &self.tmp, &self.patches, &self.results] {
            fs::create_dir_all(d).map_err(|e| format!("cannot create {}: {e}", d.display()))?;
        }
        Ok(())
    }
    fn wt_ok(&self) -> Result<String, String> {
        if !self.wt.join("Cargo.toml").is_file() {
            return Err(format!("no worktree at {}: run `mutate-verify prepare --work {}` first", self.wt.display(), self.root.display()));
        }
        Ok(git(&self.wt, &["rev-parse", "--short=9", "HEAD"])?.trim().to_string())
    }
    fn clean(&self) -> Result<(), String> {
        let s = git(&self.wt, &["status", "--porcelain", "--untracked-files=no"])?;
        if !s.trim().is_empty() {
            return Err(format!("the worktree {} has changes; it must be clean before a patch:\n{s}", self.wt.display()));
        }
        Ok(())
    }
    fn revert(&self) -> Result<(), String> {
        git(&self.wt, &["checkout", "--", "."])?;
        self.clean()
    }
    fn exe(&self, profile: &str) -> PathBuf {
        let dir = if profile == "dev" { "debug" } else { profile };
        self.target.join(dir).join(format!("bspice{}", std::env::consts::EXE_SUFFIX))
    }
    fn env(&self, c: &mut Command) {
        c.env("CARGO_TARGET_DIR", &self.target)
            .env("CARGO_BUILD_JOBS", std::env::var("CARGO_BUILD_JOBS").unwrap_or_else(|_| "3".into()))
            .env("TMP", &self.tmp)
            .env("TEMP", &self.tmp)
            .env("TMPDIR", &self.tmp)
            .env("BSPICE_PORT", "1")
            .env("BSPICE_PSPICE", "off");
    }
}

fn repo_root() -> Result<PathBuf, String> {
    let d = std::env::current_dir().map_err(|e| e.to_string())?;
    if !d.join(SET).is_file() || !d.join("Cargo.toml").is_file() {
        return Err(format!("run from the repository root ({SET} not found in {})", d.display()));
    }
    Ok(d)
}

// ---------------------------------------------------------------------------------------------------------------
// prepare and patches

fn cmd_prepare(a: &Args) -> Result<(), String> {
    let w = Work::new(repo_root()?, a.work()?);
    w.dirs()?;
    let commit = match a.get("commit") {
        Some(c) => c.to_string(),
        None => git(&w.repo, &["rev-parse", "HEAD"])?.trim().to_string(),
    };
    if w.wt.join("Cargo.toml").is_file() {
        w.clean()?;
        git(&w.wt, &["checkout", "--detach", "-q", &commit])?;
    } else {
        git(&w.repo, &["worktree", "add", "--detach", &w.wt.to_string_lossy(), &commit])?;
    }
    say(&format!("worktree {} at {}", w.wt.display(), w.wt_ok()?));
    Ok(())
}

/// Apply mutant `m` to the worktree file in place (the find text must occur exactly once).
fn apply_text(w: &Work, m: &Mutant) -> Result<(), String> {
    let p = w.wt.join(m.f("file"));
    let src = fs::read_to_string(&p).map_err(|e| format!("{}: cannot read {}: {e}", m.id, p.display()))?;
    // a file checked out with CRLF line ends still matches a find with `\n`
    let crlf = src.contains("\r\n");
    let nl = |s: String| if crlf { s.replace('\n', "\r\n") } else { s };
    let (find, rep) = (nl(unescape(m.f("find"))), nl(unescape(m.f("replace"))));
    let n = src.matches(&find).count();
    if n != 1 {
        return Err(format!("{}: the find text occurs {n} times in {} (must be once)", m.id, m.f("file")));
    }
    fs::write(&p, src.replacen(&find, &rep, 1)).map_err(|e| format!("{}: cannot write {}: {e}", m.id, p.display()))
}

fn cmd_patches(a: &Args) -> Result<(), String> {
    let w = Work::new(repo_root()?, a.work()?);
    w.dirs()?;
    let head = w.wt_ok()?;
    w.clean()?;
    let set = parse_set(&fs::read_to_string(w.repo.join(SET)).map_err(|e| e.to_string())?)?;
    for m in &set {
        let r = apply_text(&w, m).and_then(|_| git(&w.wt, &["diff", "--no-color", "--", m.f("file")]));
        let back = w.revert();
        let diff = r?;
        back?;
        if diff.trim().is_empty() {
            return Err(format!("{}: the patch is empty", m.id));
        }
        let p = w.patches.join(format!("{}.patch", m.id));
        let head_line = format!("# {}: {}\n# against {head}; generated from {SET}\n", m.id, m.f("bug"));
        fs::write(&p, format!("{head_line}{diff}")).map_err(|e| format!("cannot write {}: {e}", p.display()))?;
        say(&format!("{}  {:<34} {}", m.id, m.f("class"), p.display()));
    }
    say(&format!("{} patches against {head} in {}", set.len(), w.patches.display()));
    Ok(())
}

// ---------------------------------------------------------------------------------------------------------------
// the verify result table

#[derive(Debug, Default, Clone, PartialEq)]
struct Table {
    /// key (circuit|analysis|signal#n) -> (max err text, result)
    rows: BTreeMap<String, (String, String)>,
    summary: String,
}

fn fields(line: &str) -> Vec<String> {
    let mut v = vec![];
    let mut cur = String::new();
    let mut spaces = 0;
    for ch in line.chars() {
        if ch == ' ' {
            spaces += 1;
            continue;
        }
        if spaces >= 2 && !cur.is_empty() {
            v.push(std::mem::take(&mut cur));
        } else if spaces == 1 && !cur.is_empty() {
            cur.push(' ');
        }
        spaces = 0;
        cur.push(ch);
    }
    if !cur.is_empty() {
        v.push(cur);
    }
    v
}

fn parse_table(out: &str) -> Table {
    let mut t = Table::default();
    let mut on = false;
    let mut seen: BTreeMap<String, usize> = BTreeMap::new();
    for line in out.lines() {
        let f = fields(line);
        if !on {
            if f.len() >= 6 && f[0] == "circuit" && f[1] == "analysis" && f[2] == "signal" {
                on = true;
            }
            continue;
        }
        if line.trim().is_empty() {
            on = false;
            continue;
        }
        if f.len() < 4 {
            continue;
        }
        let base = format!("{}|{}|{}", f[0], f[1], f[2]);
        let n = seen.entry(base.clone()).or_insert(0);
        *n += 1;
        let key = if *n == 1 { base } else { format!("{base}#{n}") };
        let res = f[f.len() - 1].clone();
        t.rows.insert(key, (f[3].clone(), res));
    }
    t.summary = out.lines().rev().find(|l| l.contains(" circuits") || l.starts_with("SKIP:")).unwrap_or("").trim().to_string();
    t
}

fn passes(res: &str) -> bool {
    res.starts_with("PASS")
}
fn neutral(res: &str) -> bool {
    res.starts_with("SKIP") || res.starts_with("APPROX")
}

/// (circuit, analysis) units that fail: a row whose result is neither a pass nor a skip.
fn failing_units(t: &Table) -> BTreeSet<String> {
    t.rows
        .iter()
        .filter(|(_, (_, r))| !passes(r) && !neutral(r))
        .map(|(k, _)| {
            let mut p = k.split('|');
            format!("{}|{}", p.next().unwrap_or(""), p.next().unwrap_or(""))
        })
        .collect()
}

struct Compare {
    kills: Vec<String>,
    moved: usize,
    changed_rows: usize,
    new_skips: usize,
}

fn compare(base: &Table, m: &Table) -> Compare {
    let bf = failing_units(base);
    let kills: Vec<String> = failing_units(m).difference(&bf).cloned().collect();
    let mut moved = 0;
    let mut new_skips = 0;
    for (k, (e, r)) in &m.rows {
        match base.rows.get(k) {
            Some((be, br)) => {
                if be != e || br != r {
                    moved += 1;
                }
                if neutral(r) && !neutral(br) {
                    new_skips += 1;
                }
            }
            None => moved += 1,
        }
    }
    let changed_rows = base.rows.keys().filter(|k| !m.rows.contains_key(*k)).count();
    Compare { kills, moved, changed_rows, new_skips }
}

// ---------------------------------------------------------------------------------------------------------------
// engine tests (optional)

fn failed_tests(out: &str) -> BTreeSet<String> {
    out.lines()
        .filter_map(|l| l.strip_prefix("test ").and_then(|r| r.strip_suffix(" ... FAILED")).map(|n| n.trim().to_string()))
        .collect()
}

// ---------------------------------------------------------------------------------------------------------------
// run

#[derive(Clone, Debug, Default)]
struct Row {
    id: String,
    class: String,
    status: String,
    kills: Vec<String>,
    moved: usize,
    verify_s: f64,
    build_s: f64,
    tests: String,
    exe_hash: String,
    patch_hash: String,
    at: String,
}

const HEADER: &str = "id\tclass\tstatus\tkilled_units\tkills\trows_moved\tverify_s\tbuild_s\ttests\texe_hash\tpatch_hash\tat";

impl Row {
    fn tsv(&self) -> String {
        let clean = |s: &str| s.replace(['\t', '\n'], " ");
        format!(
            "{}\t{}\t{}\t{}\t{}\t{}\t{:.0}\t{:.0}\t{}\t{}\t{}\t{}",
            self.id,
            clean(&self.class),
            clean(&self.status),
            self.kills.len(),
            clean(&self.kills.join(";")),
            self.moved,
            self.verify_s,
            self.build_s,
            clean(&self.tests),
            self.exe_hash,
            self.patch_hash,
            self.at
        )
    }
    fn from_tsv(l: &str) -> Option<Row> {
        let f: Vec<&str> = l.split('\t').collect();
        if f.len() < 12 || f[0] == "id" {
            return None;
        }
        Some(Row {
            id: f[0].into(),
            class: f[1].into(),
            status: f[2].into(),
            kills: f[4].split(';').filter(|s| !s.is_empty()).map(String::from).collect(),
            moved: f[5].parse().unwrap_or(0),
            verify_s: f[6].parse().unwrap_or(0.0),
            build_s: f[7].parse().unwrap_or(0.0),
            tests: f[8].into(),
            exe_hash: f[9].into(),
            patch_hash: f[10].into(),
            at: f[11].into(),
        })
    }
}

fn load_rows(w: &Work) -> Vec<Row> {
    fs::read_to_string(w.results.join("kill-table.tsv")).map(|s| s.lines().filter_map(Row::from_tsv).collect()).unwrap_or_default()
}

fn save_row(w: &Work, r: &Row) -> Result<(), String> {
    let mut rows = load_rows(w);
    rows.retain(|x| x.id != r.id);
    rows.push(r.clone());
    rows.sort_by(|a, b| a.id.cmp(&b.id));
    let mut s = String::from(HEADER);
    s.push('\n');
    for x in &rows {
        s.push_str(&x.tsv());
        s.push('\n');
    }
    fs::write(w.results.join("kill-table.tsv"), s).map_err(|e| e.to_string())
}

struct Opts {
    profile: String,
    circuits: String,
    threads: String,
    tests: bool,
    build_timeout: Duration,
    test_timeout: Duration,
}

fn build(w: &Work, o: &Opts, tag: &str) -> Result<(Run, PathBuf), String> {
    let mut c = Command::new("cargo");
    c.current_dir(&w.wt).args(["build", "--profile", &o.profile, "-p", "bs-cli", "--bin", "bspice"]);
    w.env(&mut c);
    let log = w.results.join(format!("{tag}.build.log"));
    let r = run_logged(c, &log, &w.results.join(format!("{tag}.build.err")), o.build_timeout)?;
    Ok((r, w.exe(&o.profile)))
}

fn verify(w: &Work, o: &Opts, exe: &Path, tag: &str, timeout: Duration) -> Result<(Run, String), String> {
    let mut c = Command::new(exe);
    // the main tree is the working folder: ngspice (vendor/ngspice/bin) and the model catalog are found from there
    c.current_dir(&w.repo).arg("verify").arg(w.wt.join(&o.circuits)).args(["--threads", &o.threads]);
    w.env(&mut c);
    let ng = w.repo.join("vendor").join("ngspice").join("bin");
    if ng.is_dir() {
        c.env("BSPICE_NGSPICE", ng);
    }
    let out = w.results.join(format!("{tag}.verify.txt"));
    let r = run_logged(c, &out, &w.results.join(format!("{tag}.verify.err")), timeout)?;
    let text = fs::read_to_string(&out).unwrap_or_default();
    Ok((r, text))
}

fn engine_tests(w: &Work, o: &Opts, tag: &str) -> Result<(Run, BTreeSet<String>), String> {
    let mut c = Command::new("cargo");
    c.current_dir(&w.wt).args(["test", "--profile", &o.profile, "-p", "bs-engine", "--no-fail-fast"]);
    w.env(&mut c);
    let out = w.results.join(format!("{tag}.tests.txt"));
    let r = run_logged(c, &out, &w.results.join(format!("{tag}.tests.err")), o.test_timeout)?;
    let text = fs::read_to_string(&out).unwrap_or_default() + &fs::read_to_string(w.results.join(format!("{tag}.tests.err"))).unwrap_or_default();
    Ok((r, failed_tests(&text)))
}

struct Baseline {
    table: Table,
    secs: f64,
    exe_hash: String,
    tests: Option<BTreeSet<String>>,
}

fn baseline(w: &Work, o: &Opts, head: &str, fresh: bool) -> Result<Baseline, String> {
    let meta_p = w.results.join("baseline.meta");
    let key = format!("head={head}\tcircuits={}\tprofile={}\ttests={}", o.circuits, o.profile, o.tests);
    if !fresh {
        if let Ok(meta) = fs::read_to_string(&meta_p) {
            let mut lines = meta.lines();
            if lines.next() == Some(key.as_str()) {
                let secs: f64 = lines.next().and_then(|l| l.parse().ok()).unwrap_or(0.0);
                let exe_hash = lines.next().unwrap_or("").to_string();
                let table = parse_table(&fs::read_to_string(w.results.join("baseline.verify.txt")).unwrap_or_default());
                let tests = if o.tests { Some(failed_tests(&fs::read_to_string(w.results.join("baseline.tests.txt")).unwrap_or_default())) } else { None };
                if !table.rows.is_empty() {
                    say(&format!("baseline reused ({} rows, {secs:.0} s): {}", table.rows.len(), table.summary));
                    return Ok(Baseline { table, secs, exe_hash, tests });
                }
            }
        }
    }
    say(&format!("baseline: building {head} unpatched"));
    let (b, exe) = build(w, o, "baseline")?;
    if b.timed_out || b.code != Some(0) {
        return Err(format!("the unpatched build failed (see {})", w.results.join("baseline.build.err").display()));
    }
    let exe_hash = fnv(&fs::read(&exe).map_err(|e| format!("{}: {e}", exe.display()))?);
    say(&format!("baseline: built in {:.0} s; running verify on {}", b.secs, o.circuits));
    let (r, text) = verify(w, o, &exe, "baseline", Duration::from_secs(6 * 3600))?;
    if r.timed_out {
        return Err("the unpatched verify timed out".into());
    }
    let table = parse_table(&text);
    if table.rows.is_empty() {
        return Err(format!("the unpatched verify printed no result table (see {})", w.results.join("baseline.verify.err").display()));
    }
    let bf = failing_units(&table);
    say(&format!("baseline: verify exit {:?} in {:.0} s, {} rows, {}; {} (circuit, analysis) fail unpatched", r.code, r.secs, table.rows.len(), table.summary, bf.len()));
    for u in &bf {
        say(&format!("  fails unpatched: {u}"));
    }
    let tests = if o.tests {
        let (t, failed) = engine_tests(w, o, "baseline")?;
        say(&format!("baseline: engine tests exit {:?} in {:.0} s, {} failed", t.code, t.secs, failed.len()));
        Some(failed)
    } else {
        None
    };
    fs::write(&meta_p, format!("{key}\n{}\n{exe_hash}\n", r.secs)).map_err(|e| e.to_string())?;
    Ok(Baseline { table, secs: r.secs, exe_hash, tests })
}

fn run_one(w: &Work, o: &Opts, m: &Mutant, base: &Baseline, verify_timeout: Duration) -> Result<Row, String> {
    let mut row = Row { id: m.id.clone(), class: m.f("class").to_string(), at: now(), ..Default::default() };
    let patch = w.patches.join(format!("{}.patch", m.id));
    let ptext = fs::read(&patch).map_err(|_| format!("{} not found: run `mutate-verify patches` first", patch.display()))?;
    row.patch_hash = fnv(&ptext);
    w.clean()?;
    let p = patch.to_string_lossy().to_string();
    if let Err(e) = git(&w.wt, &["apply", "--check", &p]).and_then(|_| git(&w.wt, &["apply", &p])) {
        row.status = "patch-failed".into();
        say(&format!("{}: {e}", m.id));
        return Ok(row);
    }
    if git(&w.wt, &["diff", "--name-only"])?.trim().is_empty() {
        w.revert()?;
        return Err(format!("{}: the patch applied but changed nothing", m.id));
    }
    let res = (|| -> Result<(), String> {
        let (b, exe) = build(w, o, &m.id)?;
        row.build_s = b.secs;
        if b.timed_out {
            row.status = "build-timed-out".into();
            return Ok(());
        }
        if b.code != Some(0) {
            row.status = "build-failed".into();
            return Ok(());
        }
        row.exe_hash = fnv(&fs::read(&exe).map_err(|e| format!("{}: {e}", exe.display()))?);
        if row.exe_hash == base.exe_hash {
            row.status = "same-binary".into();
            return Ok(());
        }
        let (r, text) = verify(w, o, &exe, &m.id, verify_timeout)?;
        row.verify_s = r.secs;
        if o.tests {
            let (t, failed) = engine_tests(w, o, &m.id)?;
            let new: Vec<String> = failed.difference(base.tests.as_ref().unwrap_or(&BTreeSet::new())).cloned().collect();
            row.tests = if t.timed_out {
                "timed-out".into()
            } else if new.is_empty() {
                "survived".into()
            } else {
                format!("killed ({}: {})", new.len(), new.iter().take(3).cloned().collect::<Vec<_>>().join(", "))
            };
        }
        if r.timed_out {
            row.status = "timed-out".into();
            return Ok(());
        }
        let t = parse_table(&text);
        if t.rows.is_empty() {
            // no table: bspice crashed or refused the run; that is a detection too, but say so
            row.status = format!("killed (no table, exit {:?})", r.code);
            row.kills = vec!["(whole run)".into()];
            return Ok(());
        }
        let c = compare(&base.table, &t);
        row.kills = c.kills;
        row.moved = c.moved + c.changed_rows;
        row.status = if !row.kills.is_empty() {
            "killed".into()
        } else if row.moved > 0 {
            format!("survived ({} rows moved, within tolerance{})", row.moved, if c.new_skips > 0 { format!(", {} new skips", c.new_skips) } else { String::new() })
        } else {
            "survived (no row moved: not exercised or equivalent)".into()
        };
        Ok(())
    })();
    let back = w.revert();
    res?;
    back?;
    Ok(row)
}

fn cmd_run(a: &Args) -> Result<(), String> {
    let w = Work::new(repo_root()?, a.work()?);
    w.dirs()?;
    let head = w.wt_ok()?;
    w.clean()?;
    let set = parse_set(&fs::read_to_string(w.repo.join(SET)).map_err(|e| e.to_string())?)?;
    let only: Option<BTreeSet<String>> = a.get("only").map(|s| s.split(',').map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect());
    if let Some(o) = &only {
        for id in o {
            if !set.iter().any(|m| &m.id == id) {
                return Err(format!("{id} is not in {SET}"));
            }
        }
    }
    let o = Opts {
        profile: a.get("profile").unwrap_or("quick").to_string(),
        circuits: a.get("circuits").unwrap_or("verification/circuits").to_string(),
        threads: a.get("threads").unwrap_or("2").to_string(),
        tests: a.flags.contains("tests"),
        build_timeout: Duration::from_secs_f64(a.num("build-timeout", 3600.0)?),
        test_timeout: Duration::from_secs_f64(a.num("test-timeout", 5400.0)?),
    };
    if !w.wt.join(&o.circuits).exists() {
        return Err(format!("{} is not in the worktree", o.circuits));
    }
    say(&format!("mutate-verify: worktree {} at {head}, circuits {}, profile {}, {} threads{}", w.wt.display(), o.circuits, o.profile, o.threads, if o.tests { ", engine tests too" } else { "" }));
    let base = baseline(&w, &o, &head, a.flags.contains("rebaseline"))?;
    let tmo = Duration::from_secs_f64((base.secs * a.num("timeout-mult", 3.0)?).max(a.num("min-timeout", 900.0)?));
    for m in set.iter().filter(|m| only.as_ref().is_none_or(|o| o.contains(&m.id))) {
        say(&format!("{}: {} ({})", m.id, m.f("bug"), m.f("file")));
        let row = run_one(&w, &o, m, &base, tmo)?;
        say(&format!(
            "{}: {}{} [build {:.0} s, verify {:.0} s{}]",
            row.id,
            row.status,
            if row.kills.is_empty() { String::new() } else { format!(" by {} unit(s): {}", row.kills.len(), row.kills.iter().take(6).map(|k| k.replace('|', " ")).collect::<Vec<_>>().join(", ")) },
            row.build_s,
            row.verify_s,
            if row.tests.is_empty() { String::new() } else { format!(", engine tests {}", row.tests) }
        ));
        save_row(&w, &row)?;
    }
    cmd_table_w(&w, &set)
}

// ---------------------------------------------------------------------------------------------------------------
// table

fn cmd_table(a: &Args) -> Result<(), String> {
    let w = Work::new(repo_root()?, a.work()?);
    let set = parse_set(&fs::read_to_string(w.repo.join(SET)).map_err(|e| e.to_string())?)?;
    cmd_table_w(&w, &set)
}

fn cmd_table_w(w: &Work, set: &[Mutant]) -> Result<(), String> {
    let rows = load_rows(w);
    let mut md = String::from("| ID | Class | Result | Caught by | Rows moved | Build s | Verify s | Engine tests |\n|---|---|---|---|---|---|---|---|\n");
    let (mut killed, mut valid, mut unexercised, mut invalid, mut not_run) = (0, 0, 0, 0, 0);
    for m in set {
        let Some(r) = rows.iter().find(|r| r.id == m.id) else {
            not_run += 1;
            md.push_str(&format!("| {} | {} | not run | | | | | |\n", m.id, m.f("class")));
            continue;
        };
        let st = r.status.as_str();
        if st.starts_with("killed") {
            killed += 1;
            valid += 1;
        } else if st.starts_with("survived (no row") || st == "same-binary" {
            unexercised += 1;
        } else if st.starts_with("survived") || st == "timed-out" {
            valid += 1;
        } else {
            invalid += 1;
        }
        // a unit is stored as `circuit|analysis`; a `|` would split the Markdown cell
        let units: Vec<String> = r.kills.iter().map(|k| k.replace('|', " ")).collect();
        let by = if units.len() > 4 { format!("{} and {} more", units[..4].join(", "), units.len() - 4) } else { units.join(", ") };
        md.push_str(&format!("| {} | {} | {} | {} | {} | {:.0} | {:.0} | {} |\n", r.id, r.class, r.status, by, r.moved, r.build_s, r.verify_s, r.tests));
    }
    md.push_str(&format!(
        "\nDetection rate over valid, exercised mutations: {killed} of {valid}. Not exercised or equivalent: {unexercised}. Invalid (patch or build failed): {invalid}. Not run: {not_run}.\n"
    ));
    fs::write(w.results.join("kill-table.md"), &md).map_err(|e| e.to_string())?;
    say(&md);
    Ok(())
}

// ---------------------------------------------------------------------------------------------------------------
// selftest: the parsing and the kill rule on fixed text (no build, no run)

fn selftest() -> Result<(), String> {
    let base = "Simulated on 2 threads\ncircuit  analysis  signal  max err                tolerance        result\n\
rc_step  op        V(IN)   0 V (0.0e0 rel)        1.0000 uV        PASS\n\
rc_step  tran      V(OUT)  30.3411 nV (0.0000 %)  981.6941 uV      PASS\n\
xfmr     tran      V(S)    1.0 mV (0.01 %)        2.0 mV           PASS\n\
odd      -         -       ngspice failed         -                SKIP\n\
\n1 / 1 circuits, 3 / 3 analyses, 8 / 8 signals pass\n";
    let moved = base.replace("30.3411 nV", "31.0000 nV");
    let killed = base.replace("1.0 mV (0.01 %)        2.0 mV           PASS", "9.0 mV (0.09 %)        2.0 mV           FAIL");
    let (b, mv, k) = (parse_table(base), parse_table(&moved), parse_table(&killed));
    let check = |c: bool, what: &str| if c { Ok(()) } else { Err(format!("selftest: {what}")) };
    check(b.rows.len() == 4, "four rows parsed")?;
    check(b.rows.get("rc_step|tran|V(OUT)").map(|r| r.0.as_str()) == Some("30.3411 nV (0.0000 %)"), "max err field kept whole")?;
    check(b.summary.starts_with("1 / 1 circuits"), "summary line")?;
    let c0 = compare(&b, &b);
    check(c0.kills.is_empty() && c0.moved == 0, "identical tables: nothing killed, nothing moved")?;
    let c1 = compare(&b, &mv);
    check(c1.kills.is_empty() && c1.moved == 1, "a moved number is not a kill")?;
    let c2 = compare(&b, &k);
    check(c2.kills == vec!["xfmr|tran".to_string()], "a new FAIL is a kill")?;
    // a unit that already fails unpatched is not a kill
    let c3 = compare(&k, &k);
    check(c3.kills.is_empty(), "a failure present unpatched is not a kill")?;
    // a whole circuit that errors with the patch
    let err = base.replace("xfmr     tran      V(S)    1.0 mV (0.01 %)        2.0 mV           PASS", "xfmr     -         -       E_TIMESTEP at 1 ms     -                FAIL");
    check(compare(&b, &parse_table(&err)).kills == vec!["xfmr|-".to_string()], "a circuit error is a kill")?;
    let set = parse_set("[A1]\nclass = c\nfile = f.rs\nfind = a\\nb\nreplace = a\nbug = x\nbreaks = y\nexpect = z\n")?;
    check(unescape(set[0].f("find")) == "a\nb", "\\n in find")?;
    check(parse_set("[A1]\nclass = c\nfile = f\nfind = a\nreplace = a\nbug = x\nbreaks = y\nexpect = z\n").is_err(), "find == replace refused")?;
    check(failed_tests("test a::b ... ok\ntest c::d ... FAILED\n").into_iter().collect::<Vec<_>>() == vec!["c::d".to_string()], "failed test names")?;
    say("selftest: all checks pass");
    Ok(())
}

fn main() -> ExitCode {
    let r = parse_args().and_then(|a| match a.cmd.as_str() {
        "prepare" => cmd_prepare(&a),
        "patches" => cmd_patches(&a),
        "run" => cmd_run(&a),
        "table" => cmd_table(&a),
        "selftest" => selftest(),
        c => Err(format!("unknown command {c}: prepare, patches, run, table or selftest")),
    });
    match r {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("mutate-verify: {e}");
            ExitCode::from(1)
        }
    }
}
