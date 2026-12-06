use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri_plugin_dialog::DialogExt;

#[derive(Deserialize, Default)]
pub struct Filter {
    pub name: String,
    pub extensions: Vec<String>,
}

fn default_filters() -> Vec<Filter> {
    vec![
        Filter { name: "BetterSPICE circuit".into(), extensions: vec!["bsc".into()] },
        Filter { name: "BetterSPICE part".into(), extensions: vec!["bspart".into()] },
        Filter { name: "All files".into(), extensions: vec!["*".into()] },
    ]
}

#[derive(Serialize)]
pub struct OpenedFile {
    pub path: String,
    pub text: String,
}

fn norm(p: &std::path::Path) -> String {
    p.to_string_lossy().to_string()
}

/// A canonical path in the form users, agents and `Path::is_file` know: `\\?\C:\x` -> `C:\x` and
/// `\\?\UNC\server\share\x` -> `\\server\share\x` (a plain strip of the `\\?\` prefix turned the latter into the
/// relative path `UNC\server\share\x`, so files opened from a network share vanished from the recent list).
pub fn plain_path(p: &std::path::Path) -> String {
    let s = p.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        s.to_string()
    }
}

#[cfg(test)]
mod path_tests {
    use super::plain_path;
    use std::path::Path;

    #[test]
    fn verbatim_prefixes_are_removed_without_breaking_unc() {
        assert_eq!(plain_path(Path::new(r"\\?\C:\Users\me\a b.bsc")), r"C:\Users\me\a b.bsc");
        assert_eq!(plain_path(Path::new(r"\\?\UNC\srv\share\dir\a.bsc")), r"\\srv\share\dir\a.bsc");
        assert_eq!(plain_path(Path::new(r"C:\x\a.bsc")), r"C:\x\a.bsc");
        assert_eq!(plain_path(Path::new("rel/a.bsc")), "rel/a.bsc");
    }
}

/// Show the native Open dialog and read the chosen file. `null` when the user cancels.
#[tauri::command]
pub async fn open_file<R: tauri::Runtime>(app: tauri::AppHandle<R>, title: Option<String>, filters: Option<Vec<Filter>>, directory: Option<String>) -> Result<Option<OpenedFile>, String> {
    let title = title.unwrap_or_else(|| "Open circuit".into());
    let path = if let Some(t) = crate::testdialog::take("open", &title, None) {
        let Some(p) = t else { return Ok(None) };
        p
    } else {
        let mut d = start_in(app.dialog().file().set_title(title), directory);
        for f in filters.unwrap_or_else(default_filters) {
            let ext: Vec<&str> = f.extensions.iter().map(|s| s.as_str()).collect();
            d = d.add_filter(f.name, &ext);
        }
        let Some(fp) = d.blocking_pick_file() else { return Ok(None) };
        fp.into_path()
            .map_err(|e| format!("The chosen file is not a local path ({e}). Pick a file on a local or mapped drive."))?
    };
    let text = read_text_file(&path)?;
    // not on the recent list yet: the window adds it (add_recent) once the circuit has opened. A file it cannot open
    // (not JSON, another format version, damaged parts) used to go on the list and push real circuits off it (HX4-6)
    let _ = &app;
    Ok(Some(OpenedFile { path: norm(&path), text }))
}

/// The dialog opens in `directory` (the open file's folder or the last one used, sent by the window) when it exists;
/// without it Windows picked its own folder each time.
fn start_in<R: tauri::Runtime>(d: tauri_plugin_dialog::FileDialogBuilder<R>, directory: Option<String>) -> tauri_plugin_dialog::FileDialogBuilder<R> {
    match directory.filter(|p| std::path::Path::new(p).is_dir()) {
        Some(p) => d.set_directory(p),
        None => d,
    }
}

/// `pick_file({ title?, filters?, directory? }) -> path | null`: the Open dialog without reading the file (a datasheet PDF,
/// a vendor model file for the Part Wizard's Browse buttons).
#[tauri::command]
pub async fn pick_file<R: tauri::Runtime>(app: tauri::AppHandle<R>, title: Option<String>, filters: Option<Vec<Filter>>, directory: Option<String>) -> Result<Option<String>, String> {
    let title = title.unwrap_or_else(|| "Choose a file".into());
    if let Some(t) = crate::testdialog::take("pick", &title, None) {
        return Ok(t.map(|p| norm(&p)));
    }
    let mut d = start_in(app.dialog().file().set_title(title), directory);
    for f in filters.unwrap_or_default() {
        let ext: Vec<&str> = f.extensions.iter().map(|s| s.as_str()).collect();
        d = d.add_filter(f.name, &ext);
    }
    let Some(fp) = d.blocking_pick_file() else { return Ok(None) };
    let p = fp.into_path().map_err(|e| format!("The chosen file is not a local path ({e}). Pick a file on a local or mapped drive."))?;
    Ok(Some(norm(&p)))
}

/// Write `text` to `path`, or (no path) show the Save dialog first. Returns the written path, `null` on cancel.
#[tauri::command]
pub async fn save_file<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    text: String,
    path: Option<String>,
    suggested_name: Option<String>,
    filters: Option<Vec<Filter>>,
    directory: Option<String>,
) -> Result<Option<String>, String> {
    let target = match path {
        Some(p) => {
            // a path from script: only the app's own kinds of file (BF-01)
            own_file(&p, &SAVABLE, "writes")?;
            std::path::PathBuf::from(p)
        }
        None => {
            if let Some(t) = crate::testdialog::take("save", "Save circuit", suggested_name.as_deref()) {
                let Some(p) = t else { return Ok(None) };
                return finish_save(&app, p, &text);
            }
            let title = crate::desktop::local_label(&app, "Save circuit", "Lưu mạch");
            let mut d = start_in(app.dialog().file().set_title(title), directory);
            if let Some(n) = suggested_name {
                d = d.set_file_name(n);
            }
            for f in filters.unwrap_or_else(default_filters) {
                let ext: Vec<&str> = f.extensions.iter().map(|s| s.as_str()).collect();
                d = d.add_filter(f.name, &ext);
            }
            let Some(fp) = d.blocking_save_file() else { return Ok(None) };
            fp.into_path()
                .map_err(|e| format!("The chosen location is not a local path ({e}). Save to a local or mapped drive."))?
        }
    };
    finish_save(&app, target, &text)
}

fn finish_save<R: tauri::Runtime>(app: &tauri::AppHandle<R>, target: std::path::PathBuf, text: &str) -> Result<Option<String>, String> {
    crate::watcher::note_own_write(app, &target, text);
    write_text_file(&target, text)?;
    if target.extension().map(|e| e == "bsc").unwrap_or(false) {
        crate::desktop::note_recent(app, &target);
    }
    Ok(Some(norm(&target)))
}

/// Read a UTF-8 text file for the window (bs_cli::fsx::read_text): errors name a folder, a missing file, UTF-16,
/// binary, non-UTF-8 or oversized files; a UTF-8 byte-order mark is dropped so the JSON parses.
pub fn read_text_file(path: &std::path::Path) -> Result<String, String> {
    bs_cli::fsx::read_text(path)
}

/// Atomic write through a staging file (bs_cli::fsx::write_text): a crash or a full disk mid-save no longer
/// truncates the circuit; read-only files and folders are refused with a reason.
/// Save binary data (a PNG picture) through the Save dialog. `base64` is the file content; resolves the path or null
/// on cancel. A webview download has nowhere to go in the desktop app, so pictures are saved like circuits.
#[tauri::command]
pub async fn save_bytes<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    base64: String,
    suggested_name: Option<String>,
    filters: Option<Vec<Filter>>,
    title: Option<String>,
    directory: Option<String>,
) -> Result<Option<String>, String> {
    let bytes = decode_base64(&base64)?;
    let title = title.unwrap_or_else(|| "Save file".into());
    if let Some(t) = crate::testdialog::take("save_bytes", &title, suggested_name.as_deref()) {
        let Some(p) = t else { return Ok(None) };
        bs_cli::fsx::write_bytes(&p, &bytes)?;
        return Ok(Some(norm(&p)));
    }
    let mut d = start_in(app.dialog().file().set_title(title), directory);
    if let Some(n) = suggested_name {
        d = d.set_file_name(n);
    }
    for f in filters.unwrap_or_default() {
        let ext: Vec<&str> = f.extensions.iter().map(|s| s.as_str()).collect();
        d = d.add_filter(f.name, &ext);
    }
    let Some(fp) = d.blocking_save_file() else { return Ok(None) };
    let target = fp.into_path().map_err(|e| format!("The chosen location is not a local path ({e}). Save to a local or mapped drive."))?;
    bs_cli::fsx::write_bytes(&target, &bytes)?;
    Ok(Some(norm(&target)))
}

/// Standard base64 (with or without a `data:...;base64,` prefix and padding).
fn decode_base64(s: &str) -> Result<Vec<u8>, String> {
    let body = s.rsplit_once(',').map(|(_, b)| b).unwrap_or(s);
    let mut out = Vec::with_capacity(body.len() * 3 / 4);
    let (mut acc, mut bits) = (0u32, 0u32);
    for c in body.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' | b'\r' | b'\n' | b' ' => continue,
            _ => return Err("The file data is not valid base64.".into()),
        } as u32;
        acc = (acc << 6) | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    Ok(out)
}

pub fn write_text_file(path: &std::path::Path, text: &str) -> Result<(), String> {
    bs_cli::fsx::write_text(path, text)
}

/// Files the window may read: circuits, parts and symbols (a circuit may be saved as .json; the Open dialog lists both).
const READABLE: [&str; 4] = ["bsc", "json", "bspart", "bssym"];
/// Files the window may write: circuit sheet files next to a circuit (always .bsc) and the user parts library.
const WRITABLE: [&str; 3] = ["bsc", "bspart", "bssym"];
/// What `save_file` may write to a given path: the above and a circuit saved as .json (File > Save on a circuit that was opened as .json).
const SAVABLE: [&str; 4] = ["bsc", "json", "bspart", "bssym"];

/// The window's file commands take a path from script, so they only touch the app's own kinds of file: a script that
/// got into the window could otherwise read or replace any document the user may. (Folders pass: the reader names
/// them in its own error.)
fn own_file(path: &str, allowed: &[&str], what: &str) -> Result<(), String> {
    let p = std::path::Path::new(path);
    if p.is_dir() || p.extension().and_then(|e| e.to_str()).is_some_and(|e| allowed.iter().any(|a| e.eq_ignore_ascii_case(a))) {
        return Ok(());
    }
    Err(format!(
        "BetterSPICE only {what} its own files (.{}); {path} is not one.",
        allowed.join(", .")
    ))
}

#[tauri::command]
pub async fn read_text(path: String) -> Result<String, String> {
    own_file(&path, &READABLE, "reads")?;
    read_text_file(std::path::Path::new(&path))
}

#[tauri::command]
pub async fn write_text<R: tauri::Runtime>(app: tauri::AppHandle<R>, path: String, text: String) -> Result<(), String> {
    own_file(&path, &WRITABLE, "writes")?;
    let p = std::path::PathBuf::from(&path);
    crate::watcher::note_own_write(&app, &p, &text);
    write_text_file(&p, &text)
}

/// Run analysis `analysis` (`op` | `tran` | `ac` | `dc`) on a worker thread.
/// The circuit is `json` (text) or `doc` (the editor's engine-input document as an object: flattened, tied
/// package pins as labels). Circuits with vendor / accurate-only models (`p.model` + `p.lib` | `p.modelId`,
/// `subckt`) run in ngspice through the accurate deck (accurate.rs), other circuits in bs-engine; both return the
/// engine's result shape. `path` (the circuit file) resolves relative model files and sheet files.
/// Rejects with an array of Diags (JSON objects) so the Diagnostics panel can show them.
#[tauri::command]
pub async fn simulate(json: Option<String>, doc: Option<Value>, analysis: String, params: Option<Value>, path: Option<String>) -> Result<Value, Value> {
    let params = params.unwrap_or(Value::Null);
    let json = simulate_input(json, doc)?;
    let res = tauri::async_runtime::spawn_blocking(move || simulate_blocking(&json, &analysis, &params, path.as_deref())).await;
    res.unwrap_or_else(|e| Err(worker_crashed(e)))
}

/// The circuit of a `simulate` call as .bsc text (`json`, or the `doc` object), else the rejection.
pub(crate) fn simulate_input(json: Option<String>, doc: Option<Value>) -> Result<String, Value> {
    match (json, doc) {
        (Some(j), _) => Ok(j),
        (None, Some(d)) => Ok(d.to_string()),
        (None, None) => Err(serde_json::to_value(vec![bs_cli::diag::DiagJson::error(
            "E_PARAM",
            "simulate needs the circuit: pass json (the .bsc text) or doc (the document object).",
            "Call simulate({ json, analysis, params }).",
        )])
        .unwrap_or(Value::Null)),
    }
}

/// One `simulate` run on the calling (worker) thread: ngspice for vendor models, else bs-engine.
pub(crate) fn simulate_blocking(json: &str, analysis: &str, params: &Value, path: Option<&str>) -> Result<Value, Value> {
    // `params.runId`: the caller's run (the window's Simulate): simulate_progress({id}) and simulate_cancel({id}) then
    // read and stop only its bs-engine runs, not another tab's or an agent's run going at the same time (HX2-5)
    match run_id(params) {
        Some(id) => bs_engine::analysis::run_state::owned(id, || simulate_run(json, analysis, params, path)),
        None => simulate_run(json, analysis, params, path),
    }
}

/// `params.runId` (a non-zero integer), if given.
pub(crate) fn run_id(params: &Value) -> Option<u64> {
    params.get("runId").and_then(|v| v.as_u64()).filter(|&n| n != 0)
}

fn simulate_run(json: &str, analysis: &str, params: &Value, path: Option<&str>) -> Result<Value, Value> {
    // `params.runGroup`: the values of one parameter step, cancelled together (simulate_cancel_group)
    let group = params.get("runGroup").and_then(|v| v.as_u64());
    let file = path.map(std::path::Path::new);
    if crate::accurate::needed(json) {
        let base = file.and_then(|p| p.parent()).map(|p| p.to_path_buf()).unwrap_or_else(|| std::env::current_dir().unwrap_or_default());
        // an ngspice transient makes a point at every switching edge, far more than its stop time over its maximum step
        // (the mains flyback example: 4.95 million points where that gives 90,000), so the pre-run notice cannot know
        // its size. It runs with the memory budget (bs_ngspice::budget): the run notice shows where it is heading
        // (simulate_progress `memory`), and one heading over the limit stops with E_MEMORY and the ways out
        let budget = if matches!(analysis.to_ascii_lowercase().as_str(), "tran" | "transient") { Some(app_budget(params)?) } else { None };
        return bs_ngspice::scoped(group, || match budget {
            Some(b) => bs_ngspice::budget::with(b, || crate::accurate::simulate(json, analysis, params, &base)),
            None => crate::accurate::simulate(json, analysis, params, &base),
        });
    }
    bs_cli::sim::simulate_in(json, file, analysis, params).map_err(|d| serde_json::to_value(d).unwrap_or(Value::Null))
}

/// Bytes the app holds per byte of an ngspice result: ngspice's own vectors while it runs, the copy out into the packed
/// columns, and the page's copy. The page's pre-run notice uses the same factor (ui/src/panels/analysis/state.ts
/// MEM_FACTOR). Measured on the mains flyback (F16): 3.05 GB native peak and a 2.81 GB page copy for a 2.81 GB result.
pub(crate) const APP_MEM_FACTOR: f64 = 3.0;

/// The memory budget of an ngspice transient in the app: the limit as on the CLI (`maxMemory`, BSPICE_MAX_MEMORY, else
/// 80 % of the memory free when the run starts), with the app's ways out.
pub(crate) fn app_budget(params: &Value) -> Result<bs_ngspice::budget::Budget, Value> {
    let (limit, from) = bs_cli::sim::budget::limit(params).map_err(|d| serde_json::to_value(d).unwrap_or(Value::Null))?;
    Ok(bs_ngspice::budget::Budget {
        limit,
        factor: APP_MEM_FACTOR,
        from: from.to_string(),
        advice: "Shorten the stop time or raise the maximum step in Setup (F6), or choose Keep less: the probed signals keep every step and the other signals are left out. Nothing is thinned unless you choose Keep less.".into(),
    })
}

pub(crate) fn worker_crashed(e: impl std::fmt::Display) -> Value {
    serde_json::to_value(vec![bs_cli::diag::DiagJson::error(
        "E_INTERNAL",
        format!("The simulation worker thread crashed ({e}){}.", crate::desktop::last_panic_note()),
        "Save the circuit and report it with the file attached. Try a smaller stop time meanwhile.",
    )])
    .unwrap_or(Value::Null)
}

/// Progress of the run in flight: `{busy, queued, status, percent, elapsed_ms, engine}`, `engine` "ngspice"
/// (accurate mode) or "bs-engine" (a plain circuit's transient / DC sweep). Polled by the UI's progress bar; cheap and
/// safe while `simulate` runs on its worker thread. `id`: the `params.runId` of the caller's run: its own bs-engine
/// progress and wrap-up, never another run's going at the same time (HX2-5); without it, every run as before.
#[tauri::command]
pub fn simulate_progress(id: Option<u64>) -> Value {
    // a circuit with Cadence-encrypted vendor models runs in PSpice (bs_models::pspice): percent from its .csd
    if let Some((pct, ms)) = bs_cli::models_cmd::bs_models::pspice::progress() {
        return serde_json::json!({ "busy": true, "queued": 0, "status": "PSpice", "percent": pct, "elapsed_ms": ms, "engine": "pspice" });
    }
    let id = id.filter(|&n| n != 0);
    // the simulator is done and the result is packed for the window (packed.rs): the last step, not a spinner
    if let Some((label, ms)) = crate::packed::wrap_now(id) {
        return serde_json::json!({ "busy": true, "queued": 0, "status": "", "percent": 100.0, "elapsed_ms": ms, "engine": "", "wrap": label });
    }
    if let Some((frac, ms)) = id.and_then(bs_engine::analysis::run_state::progress_of) {
        return serde_json::json!({ "busy": true, "queued": 0, "status": "", "percent": frac * 100.0, "elapsed_ms": ms, "engine": "bs-engine" });
    }
    let ng = bs_ngspice::progress();
    // the caller's run is not a bs-engine run going: its answer is ngspice's (its run, or idle); the bs-engine runs of
    // others are not its progress
    if id.is_some() {
        let mut v = serde_json::to_value(ng).unwrap_or(Value::Null);
        if let Some(o) = v.as_object_mut() {
            o.insert("engine".into(), Value::from("ngspice"));
        }
        return v;
    }
    if !ng.busy {
        if let Some((frac, ms)) = bs_engine::analysis::run_state::progress() {
            return serde_json::json!({ "busy": true, "queued": 0, "status": "", "percent": frac * 100.0, "elapsed_ms": ms, "engine": "bs-engine" });
        }
    }
    let mut v = serde_json::to_value(ng).unwrap_or(Value::Null);
    if let Some(o) = v.as_object_mut() {
        o.insert("engine".into(), Value::from("ngspice"));
    }
    v
}

/// Cancel the run in flight (ngspice, or a plain circuit's bs-engine transient / DC sweep); its `simulate` call then
/// rejects with "Simulation cancelled.". Returns false when nothing was running. `id`: the `params.runId` of the
/// caller's run: only its bs-engine runs stop (another tab's or an agent's run goes on, HX2-5); when it has none going
/// (an ngspice or PSpice run, which run one at a time) those are cancelled as before.
#[tauri::command]
pub fn simulate_cancel(id: Option<u64>) -> bool {
    if let Some(id) = id.filter(|&n| n != 0) {
        if bs_engine::analysis::run_state::cancel_of(id) {
            return true;
        }
        let ng = bs_ngspice::cancel();
        let ps = bs_cli::models_cmd::bs_models::pspice::cancel();
        return ng || ps;
    }
    let ng = bs_ngspice::cancel();
    let be = bs_engine::analysis::run_state::cancel();
    // PSpice: the process (and everything it started) is killed
    let ps = bs_cli::models_cmd::bs_models::pspice::cancel();
    ng || be || ps
}

/// Cancel one group of runs (`params.runGroup` of `simulate`) and nothing else: the other values of a parameter step
/// when one value has failed. Returns true when one of them was running.
#[tauri::command]
pub fn simulate_cancel_group(group: u64) -> bool {
    bs_ngspice::cancel_group(group)
}

/// The Threads setting (Simulate > Threads in the UI): `null` = Auto (logical cores - 1), `n` = n threads, for the
/// native engines of this process (bs-engine parallel jobs, ngspice's OpenMP device evaluation). Returns
/// `{setting, threads, cores, auto, label}` (bs_cli::threads::info).
#[tauri::command]
pub fn set_threads(threads: Option<usize>) -> Value {
    bs_cli::threads::apply(threads.filter(|&n| n > 0));
    bs_cli::threads::info()
}

/// Validate a circuit: every Diag (errors and warnings) as JSON.
#[tauri::command]
pub async fn validate(json: String) -> Result<Value, String> {
    let d = tauri::async_runtime::spawn_blocking(move || bs_cli::sim::validate(&json))
        .await
        .map_err(|e| format!("The validation worker thread crashed ({e}){}.", crate::desktop::last_panic_note()))?;
    Ok(serde_json::to_value(d).unwrap_or(Value::Null))
}

/// The user manual PDF: `docs/manual/BetterSPICE-User-Manual.pdf` next to the executable (the installer's resources) or in
/// any folder above it (the repository), then above the working directory. Found the way the examples are.
pub fn find_manual() -> Option<std::path::PathBuf> {
    let rel = std::path::Path::new("docs").join("manual").join("BetterSPICE-User-Manual.pdf");
    let mut starts = vec![];
    if let Some(d) = std::env::current_exe().ok().and_then(|e| e.parent().map(|p| p.to_path_buf())) {
        // Linux packages: resources in <exe dir>/../lib/BetterSPICE (deb, AppImage)
        #[cfg(all(unix, not(target_os = "macos")))]
        starts.push(d.join("..").join("lib").join("BetterSPICE"));
        #[cfg(target_os = "macos")]
        starts.push(d.join("..").join("Resources"));
        starts.push(d);
    }
    if let Ok(c) = std::env::current_dir() {
        starts.push(c);
    }
    starts.iter().flat_map(|s| s.ancestors().map(|a| a.join(&rel))).find(|p| p.is_file())
}

/// `manual_path() -> path | null`: where the user manual is (Help > User manual is offered only when it is there).
#[tauri::command]
pub async fn manual_path() -> Option<String> {
    find_manual().map(|p| plain_path(&p))
}

/// `open_manual()`: opens the user manual PDF in the system's PDF viewer. Only that file: the window cannot ask to open
/// anything else through it.
#[tauri::command]
pub async fn open_manual() -> Result<String, String> {
    let p = find_manual().ok_or("The user manual (docs/manual/BetterSPICE-User-Manual.pdf) is not installed next to BetterSPICE.")?;
    #[cfg(windows)]
    let mut cmd = std::process::Command::new("explorer");
    #[cfg(target_os = "macos")]
    let mut cmd = std::process::Command::new("open");
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut cmd = std::process::Command::new("xdg-open");
    cmd.arg(&p).spawn().map_err(|e| format!("Cannot open {}: {e}. Open the PDF from that folder yourself.", p.display()))?;
    Ok(plain_path(&p))
}

/// Example circuits from `../examples` (or `$BSPICE_EXAMPLES`).
#[tauri::command]
pub async fn list_examples() -> Result<Vec<bs_cli::examples::ExampleInfo>, String> {
    let dir = bs_cli::examples::find_examples_dir().ok_or_else(|| {
        "No examples folder found next to the app or in any parent of the working directory. Set BSPICE_EXAMPLES to the folder that holds the .bsc examples."
            .to_string()
    })?;
    Ok(bs_cli::examples::list_examples(&dir))
}

/// `%APPDATA%/BetterSPICE` (Windows) / `~/.config/BetterSPICE`: the folder that holds the agent token,
/// the user parts library, recent files and window state.
pub fn config_dir() -> std::path::PathBuf {
    bs_cli::hub::config_dir()
}

/// The user parts library folder (`%APPDATA%/BetterSPICE/parts`), created on first use.
#[tauri::command]
pub async fn user_parts_dir() -> Result<String, String> {
    let d = config_dir().join("parts");
    std::fs::create_dir_all(&d)
        .map_err(|e| format!("Cannot create the parts folder {}: {e}. Check that %APPDATA% is writable.", d.display()))?;
    Ok(norm(&d))
}

/// File names (not paths) of the parts and symbols (.bspart / .bssym) in the user parts folder, sorted: the folder
/// `user_parts_dir` returns is the only one the window may list (the parts library is this command's only caller).
#[tauri::command]
pub async fn list_dir(path: String) -> Result<Vec<String>, String> {
    let parts = config_dir().join("parts");
    let same = match (std::fs::canonicalize(&path), std::fs::canonicalize(&parts)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    };
    if !same {
        return Err(format!("{path} is not the parts folder. list_dir only lists the user parts library ({}).", norm(&parts)));
    }
    let rd = std::fs::read_dir(&path)
        .map_err(|e| format!("Cannot list {path}: {e}. Check the folder exists and you may read it."))?;
    let mut out: Vec<String> = rd
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().map(|t| t.is_file()).unwrap_or(false))
        .map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|n| {
            let l = n.to_ascii_lowercase();
            l.ends_with(".bspart") || l.ends_with(".bssym")
        })
        .collect();
    out.sort_by_key(|s| s.to_lowercase());
    Ok(out)
}

/// Delete one part or symbol file (.bspart / .bssym: the user parts library is its only caller). Missing files are not
/// an error (the result is the same). Refuses folders and every other kind of file, so a script that got into the
/// window cannot delete the user's documents.
#[tauri::command]
pub async fn remove_file(path: String) -> Result<(), String> {
    let p = std::path::Path::new(&path);
    if p.is_dir() {
        return Err(format!("{path} is a folder. remove_file only deletes single files."));
    }
    if !p.extension().map(|e| e.eq_ignore_ascii_case("bspart") || e.eq_ignore_ascii_case("bssym")).unwrap_or(false) {
        return Err(format!("{path} is not a .bspart / .bssym file. remove_file only deletes parts and symbols of the parts library."));
    }
    match std::fs::remove_file(p) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("Cannot delete {path}: {e}. Close any program that has the file open and try again.")),
    }
}

/// `verify_circuit({ json, path? })`: the circuit in bs-engine and in ngspice, compared per analysis and signal
/// (the `.verify.json` next to `path`, else automatic settings). Same result as the MCP tool.
#[tauri::command]
pub async fn verify_circuit(json: String, path: Option<String>) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || bs_cli::mcp::verify_doc(&json, path.as_deref().map(std::path::Path::new)))
        .await
        .map_err(|e| format!("The verification worker stopped unexpectedly ({e}){}.", crate::desktop::last_panic_note()))
}

/// Tests that run simulations take turns: ngspice and bs-engine progress are process-global and simulate_cancel stops
/// every run.
#[cfg(test)]
pub(crate) static SIM_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(test)]
mod simulate_tests {
    use super::*;
    use serde_json::json;

    /// The UI's Simulate path end to end: `simulate` on a vendor-model circuit (ngspice through the accurate deck)
    /// returns the circuit's own nets and currents only, a plain circuit runs in bs-engine, missing input is a Diag
    /// list, and progress / cancel answer while idle.
    #[test]
    fn simulate_command_shapes_and_idle_progress() {
        let _one = super::SIM_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = std::env::temp_dir().join(format!("bs-tauri-sim-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("v.lib"), "* vendor\n.subckt BUF in out vcc vee\nE1 mid 0 in 0 1\nR9 mid out 1\nR1 vcc vee 10k\n.ends\n").unwrap();
        let file = dir.join("c.bsc");
        let vendor = r#"{"bsc":1,"name":"acc","parts":[
          {"id":"V1","type":"vdc","pins":[[0,0],[0,4]],"p":{"v":1}},
          {"id":"U1","type":"subckt","pins":[[0,0],[8,0],[0,4],[0,4]],"p":{"model":"BUF","lib":"v.lib","pinmap":[0,1,2,3]}},
          {"id":"R2","type":"res","pins":[[8,0],[0,4]],"p":{"r":1000}},
          {"id":"G","type":"gnd","pins":[[0,4]]}],"wires":[],"labels":[{"name":"out_1k","at":[8,0]}]}"#;
        let rt = tauri::async_runtime::block_on;
        // (idle checks are only meaningful when no other test runs ngspice at this moment)
        if simulate_progress(None)["busy"] == json!(false) {
            assert!(!simulate_cancel(None), "nothing to cancel while idle");
        }
        if bs_ngspice::find_library().is_some() {
            let r = rt(simulate(Some(vendor.into()), None, "tran".into(), Some(json!({"stop": "1m", "maxStep": "10u"})), Some(file.to_string_lossy().into()))).unwrap_or_else(|e| panic!("{e}"));
            assert_eq!(r["engine"], "ngspice");
            let names: Vec<String> = r["series"].as_array().unwrap().iter().map(|s| s["name"].as_str().unwrap().to_string()).collect();
            assert!(names.iter().all(|n| !n.contains('.')), "subcircuit internals in {names:?}");
            // the lower-case label comes back upper-cased, the resistor current under its element name
            assert!(names.iter().any(|n| n == "V(OUT_1K)") && names.iter().any(|n| n == "I(R2)") && names.iter().any(|n| n == "I(V1)"), "{names:?}");
            // other tests in this binary run ngspice in parallel (one shared ngspice): wait for idle, do not race them
            let t0 = std::time::Instant::now();
            while simulate_progress(None)["busy"] == json!(true) && t0.elapsed() < std::time::Duration::from_secs(20) {
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            assert_eq!(simulate_progress(None)["busy"], json!(false));
        } else {
            eprintln!("ngspice not found: the vendor-model part of this test was skipped");
        }
        let plain = r#"{"bsc":1,"name":"rc","parts":[{"id":"V1","type":"vdc","pins":[[0,0],[0,4]],"p":{"v":1}},{"id":"R1","type":"res","pins":[[0,0],[4,4]],"p":{"r":1000}},{"id":"G","type":"gnd","pins":[[0,4]]}],"wires":[[4,4,0,4]],"labels":[]}"#;
        let r = rt(simulate(Some(plain.into()), None, "op".into(), None, None)).unwrap_or_else(|e| panic!("{e}"));
        assert_ne!(r["engine"], "ngspice");
        assert!(r["node_v"].as_array().is_some_and(|v| !v.is_empty()), "{r}");
        let e = rt(simulate(None, None, "op".into(), None, None)).unwrap_err();
        assert!(e[0]["message"].as_str().unwrap().contains("needs the circuit"), "{e}");
        // a plain circuit's long transient: progress from bs-engine, Cancel stops it, the next run works
        let rc = r#"{"bsc":1,"name":"rc","parts":[{"id":"V1","type":"vpulse","pins":[[0,0],[0,4]],"p":{"v1":0,"v2":1,"period":1e-5}},{"id":"R1","type":"res","pins":[[0,0],[4,0]],"p":{"r":1000}},{"id":"C1","type":"cap","pins":[[4,0],[4,4]],"p":{"c":1e-9}},{"id":"G","type":"gnd","pins":[[0,4]]}],"wires":[[0,4,4,4]],"labels":[]}"#;
        let h = std::thread::spawn(move || tauri::async_runtime::block_on(simulate(Some(rc.into()), None, "tran".into(), Some(json!({"stop": "2", "maxStep": "1u"})), None)));
        let t0 = std::time::Instant::now();
        let p = loop {
            let p = simulate_progress(None);
            if p["busy"] == json!(true) && p["percent"].as_f64().is_some_and(|x| x > 0.0) {
                break p;
            }
            assert!(t0.elapsed() < std::time::Duration::from_secs(20), "no progress");
            std::thread::sleep(std::time::Duration::from_millis(5));
        };
        assert_eq!(p["engine"], "bs-engine", "{p}");
        assert!(simulate_cancel(None));
        let e = h.join().unwrap().expect_err("cancelled");
        assert!(e[0]["message"].as_str().unwrap().contains("cancelled"), "{e}");
        assert_eq!(simulate_progress(None)["busy"], json!(false));
        assert!(rt(simulate(Some(rc.into()), None, "tran".into(), Some(json!({"stop": "100u", "maxStep": "1u"})), None)).is_ok());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Two runs at once with their own `runId` (the window and a second tab, HX2-5): each reads its own progress, Cancel with
    /// an id stops only that run, and a call with no id still sees every run.
    #[test]
    fn simulate_runs_with_ids_keep_their_own_progress_and_cancel() {
        let _one = super::SIM_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let rc = r#"{"bsc":1,"name":"rc","parts":[{"id":"V1","type":"vpulse","pins":[[0,0],[0,4]],"p":{"v1":0,"v2":1,"period":1e-5}},{"id":"R1","type":"res","pins":[[0,0],[4,0]],"p":{"r":1000}},{"id":"C1","type":"cap","pins":[[4,0],[4,4]],"p":{"c":1e-9}},{"id":"G","type":"gnd","pins":[[0,4]]}],"wires":[[0,4,4,4]],"labels":[]}"#;
        let go = |id: u64, stop: &'static str| std::thread::spawn(move || tauri::async_runtime::block_on(simulate(Some(rc.into()), None, "tran".into(), Some(json!({"stop": stop, "maxStep": "1u", "runId": id})), None)));
        let pct = |id: u64| simulate_progress(Some(id))["percent"].as_f64();
        let wait = |what: &str, f: &dyn Fn() -> bool| {
            let t0 = std::time::Instant::now();
            while !f() {
                assert!(t0.elapsed() < std::time::Duration::from_secs(30), "{what}");
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
        };
        let a = go(11, "3");
        wait("run 11 has progress", &|| pct(11).is_some_and(|x| x > 2.0));
        let b = go(22, "3");
        wait("run 22 has progress", &|| pct(22).is_some_and(|x| x > 0.0));
        // run 11 is well ahead: its own share, not the mean with the run that just began
        let (pa, pb) = (pct(11).unwrap(), pct(22).unwrap());
        assert!(pa > pb, "run 11 at {pa} %, run 22 at {pb} %");
        assert_eq!(simulate_progress(Some(11))["engine"], "bs-engine");
        // no id: every run, as before
        assert_eq!(simulate_progress(None)["busy"], json!(true));
        // Cancel of run 22 stops it only
        assert!(simulate_cancel(Some(22)));
        let e = b.join().unwrap().expect_err("22 cancelled");
        assert!(e[0]["message"].as_str().unwrap().contains("cancelled"), "{e}");
        assert_eq!(simulate_progress(Some(22))["busy"], json!(false), "22 is over");
        let p1 = pct(11).expect("11 still running");
        wait("run 11 moves on", &|| pct(11).is_none_or(|x| x > p1));
        assert!(!simulate_cancel(Some(22)), "22 has nothing going");
        assert!(a.join().unwrap().is_ok(), "run 11 finished");
        assert_eq!(simulate_progress(None)["busy"], json!(false));
    }
}
