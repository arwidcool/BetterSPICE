//! Desktop polish: recent files, files opened from the command line / Explorer (file associations, single
//! instance), window size and position across runs, the unsaved-changes prompt on close, About versions.
//!
//! Commands:
//! - `recent_files() -> [{path, name, time}]`, `add_recent({ path })`, `clear_recent()`; open_file / save_file add
//!   to the list themselves. Emits `app://recent` with the list whenever it changes.
//! - `take_open_requests() -> path[]`: files passed on the command line (double-clicked .bsc / .bspart) that the
//!   window has not opened yet. Later launches forward their files to the running window as `app://open-files`
//!   `{ paths }` (single instance).
//! - `set_dirty({ dirty, titles })`: the UI reports unsaved tabs; closing the window then asks Save / Don't save /
//!   Cancel. Save emits `app://save-and-close`; the UI saves and calls `close_now()`.
//! - `app_info() -> {app, version, engine, ngspice, webview, os, configDir, controlApi}`.
use crate::commands::config_dir;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{Emitter, Manager, Runtime};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind, MessageDialogResult};

const MAX_RECENT: usize = 10;

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Recent {
    pub path: String,
    pub name: String,
    /// Unix seconds of the last open / save.
    pub time: u64,
}

#[derive(Default)]
pub struct DesktopState {
    vietnamese: AtomicBool,
    recent: Mutex<Option<Vec<Recent>>>,
    pending: Mutex<Vec<String>>,
    /// The window has collected its startup files (`take_open_requests`): files from later launches go to it as
    /// `app://open-files`. Before that they queue in `pending` (an event sent while the page still loads is lost).
    ui_ready: Mutex<bool>,
    dirty: Mutex<(bool, Vec<String>)>,
    /// Set once the user confirmed closing (or there was nothing to save): the next close goes through.
    closing: Mutex<bool>,
    /// The unsaved-changes question is on screen: a second close click (the box is not modal to the window) must not
    /// stack another one, whose "Save" would start a second save of every tab.
    asking: Mutex<bool>,
}

#[tauri::command]
pub fn set_ui_locale(state: tauri::State<'_, DesktopState>, language: String) {
    state.vietnamese.store(language == "vi", Ordering::Relaxed);
}

pub(crate) fn local_label<'a, R: Runtime>(app: &tauri::AppHandle<R>, en: &'a str, vi: &'a str) -> &'a str {
    match app.try_state::<DesktopState>() {
        Some(state) if state.vietnamese.load(Ordering::Relaxed) => vi,
        _ => en,
    }
}

/// Lock that survives a panic in another holder (a poisoned lock must not take every later command down with it).
fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// The desktop log (`betterspice.log` in the config folder).
pub fn log_path() -> PathBuf {
    config_dir().join("betterspice.log")
}

/// One timestamped line on stderr and in the log; the log is started over (old one kept as .old) past 1 MB.
pub fn log_line(msg: &str) {
    eprintln!("{msg}");
    use std::io::Write as _;
    let p = log_path();
    if std::fs::metadata(&p).map(|m| m.len() > 1 << 20).unwrap_or(false) {
        let _ = std::fs::rename(&p, p.with_extension("log.old"));
    }
    let _ = std::fs::create_dir_all(config_dir());
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&p) {
        let _ = writeln!(f, "{} {msg}", now());
    }
}

/// The last panic's text, for the error the window shows: a crashed worker's own error says only "task 12 panicked".
static LAST_PANIC: Mutex<Option<String>> = Mutex::new(None);

fn panic_text(info: &std::panic::PanicHookInfo<'_>) -> String {
    let msg = info.payload().downcast_ref::<String>().map(|s| s.as_str()).or_else(|| info.payload().downcast_ref::<&str>().copied()).unwrap_or("no message");
    match info.location() {
        Some(l) => format!("{msg} ({}:{})", l.file(), l.line()),
        None => msg.to_string(),
    }
}

/// Panics go to the log as well as to stderr (the release app has none: a panic in any thread left no trace).
pub fn log_panics() {
    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let text = panic_text(info);
        log_line(&format!("BetterSPICE panic on thread {}: {text}", std::thread::current().name().unwrap_or("?")));
        *lock(&LAST_PANIC) = Some(text);
        default(info);
    }));
}

/// `: <text>` of the panic behind a crashed worker, empty when none is known. Taken once.
pub fn last_panic_note() -> String {
    lock(&LAST_PANIC).take().map(|t| format!(": {t}")).unwrap_or_default()
}

fn recent_path() -> PathBuf {
    config_dir().join("recent.json")
}

fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// The saved recent list. A missing file is an empty list; an unreadable or damaged one is reported on stderr and
/// set aside as `recent.json.bad` (so the next save does not silently destroy what may be hand-repairable).
pub fn parse_recent(path: &Path) -> Vec<Recent> {
    let text = match std::fs::read_to_string(path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return vec![],
        Err(e) => {
            log!("BetterSPICE: cannot read the recent files list {}: {e}", path.display());
            return vec![];
        }
    };
    match serde_json::from_str::<Vec<Recent>>(&text) {
        Ok(l) => l,
        Err(e) => {
            log!("BetterSPICE: the recent files list {} is damaged ({e}). Starting a new one. The old one is kept as recent.json.bad", path.display());
            let _ = std::fs::rename(path, path.with_extension("json.bad"));
            vec![]
        }
    }
}

fn load_recent(st: &DesktopState) -> Vec<Recent> {
    let mut g = lock(&st.recent);
    if g.is_none() {
        *g = Some(parse_recent(&recent_path()));
    }
    g.clone().unwrap_or_default()
}

fn store_recent<R: Runtime>(app: &tauri::AppHandle<R>, st: &DesktopState, list: Vec<Recent>) -> Result<(), String> {
    *lock(&st.recent) = Some(list.clone());
    if let Err(e) = app.emit("app://recent", list.clone()) {
        log!("BetterSPICE: cannot send the recent files list to the window: {e}");
    }
    let dir = config_dir();
    std::fs::create_dir_all(&dir)
        .map_err(|e| e.to_string())
        // atomic: a reader (another window state save, a second process) never sees a half-written list, which then
        // looked damaged and was set aside
        .and_then(|_| bs_cli::fsx::write_text(&recent_path(), &serde_json::to_string_pretty(&list).unwrap_or_default()))
        .map_err(|e| format!("Cannot save the recent files list {}: {e}. Check that {} is writable.", recent_path().display(), dir.display()))
}

/// Put `path` at the top of the recent list (open_file / save_file call this). A failure to store the list is only
/// logged: the open or save that triggered it succeeded and must not be reported as failed.
pub fn note_recent<R: Runtime>(app: &tauri::AppHandle<R>, path: &Path) {
    if let Err(e) = try_note_recent(app, path) {
        log!("BetterSPICE: {e}");
    }
}

fn try_note_recent<R: Runtime>(app: &tauri::AppHandle<R>, path: &Path) -> Result<(), String> {
    let Some(st) = app.try_state::<DesktopState>() else { return Ok(()) };
    let p = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let s = crate::commands::plain_path(&p);
    let name = p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| s.clone());
    let mut list = load_recent(&st);
    list.retain(|r| !r.path.eq_ignore_ascii_case(&s));
    list.insert(0, Recent { path: s, name, time: now() });
    list.truncate(MAX_RECENT);
    store_recent(app, &st, list)
}

/// The recent list, files that no longer exist left out. Async (off the main thread): checking a file on a
/// network share that went away can take many seconds and used to freeze the window at startup.
#[tauri::command]
pub async fn recent_files<R: Runtime>(app: tauri::AppHandle<R>) -> Result<Vec<Recent>, String> {
    let st = app.try_state::<DesktopState>().ok_or("the desktop state is not set up")?;
    let list = load_recent(&st);
    Ok(list.into_iter().filter(|r| Path::new(&r.path).is_file()).collect())
}

#[tauri::command]
pub async fn add_recent<R: Runtime>(app: tauri::AppHandle<R>, path: String) -> Result<(), String> {
    if !Path::new(&path).is_file() {
        return Err(format!("{path} is not a file. Only existing files go on the recent list."));
    }
    try_note_recent(&app, Path::new(&path))
}

#[tauri::command]
pub async fn clear_recent<R: Runtime>(app: tauri::AppHandle<R>) -> Result<(), String> {
    let st = app.try_state::<DesktopState>().ok_or("the desktop state is not set up")?;
    store_recent(&app, &st, vec![])
}

/// The keys of `keys` (the app's hotkey form, "Ctrl+Shift+C") another program on this PC holds as a global hotkey, so
/// the window never gets them (hotkeys.rs). Empty on macOS and Linux. Off the main thread: it makes a hidden window.
#[tauri::command]
pub async fn held_hotkeys(keys: Vec<String>) -> Vec<String> {
    tauri::async_runtime::spawn_blocking(move || crate::hotkeys::held(&keys)).await.unwrap_or_default()
}

/* ------------------------------------------------------------ files from the command line */

/// .bsc / .bspart / .bssym paths among process arguments, made absolute against `cwd`.
pub fn file_args(args: &[String], cwd: &Path) -> Vec<String> {
    args.iter()
        .filter(|a| !a.starts_with('-'))
        .map(|a| if Path::new(a).is_absolute() { PathBuf::from(a) } else { cwd.join(a) })
        .filter(|p| p.is_file() && p.extension().map(|e| matches!(e.to_string_lossy().to_ascii_lowercase().as_str(), "bsc" | "bspart" | "bssym" | "json")).unwrap_or(false))
        .map(|p| p.to_string_lossy().to_string())
        .collect()
}

pub fn queue_startup_files<R: Runtime>(app: &tauri::AppHandle<R>) {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let cwd = std::env::current_dir().unwrap_or_default();
    let files = file_args(&args, &cwd);
    if let Some(st) = app.try_state::<DesktopState>() {
        lock(&st.pending).extend(files);
    }
}

/// Second launch (Explorer double-click while the app runs): forward its files and bring the window up.
/// While the window is still loading (it has not called `take_open_requests` yet) the files queue with the startup
/// files: an `app://open-files` event sent before the page listens is dropped, and the double-clicked file
/// silently never opened.
pub fn on_second_instance<R: Runtime>(app: &tauri::AppHandle<R>, argv: Vec<String>, cwd: String) {
    let files = file_args(&argv.into_iter().skip(1).collect::<Vec<_>>(), Path::new(&cwd));
    if let Some(w) = app.get_webview_window("main") {
        // the user double-clicked a file: if the window cannot come to the front, at least leave a trace
        if let Err(e) = w.unminimize().and_then(|_| w.show()).and_then(|_| w.set_focus()) {
            log!("BetterSPICE: cannot bring the window to the front for a second launch: {e}");
        }
    }
    if files.is_empty() {
        return;
    }
    let Some(st) = app.try_state::<DesktopState>() else { return };
    let ready = *lock(&st.ui_ready);
    if !ready {
        lock(&st.pending).extend(files);
        return;
    }
    if let Err(e) = app.emit("app://open-files", json!({ "paths": files })) {
        log!("BetterSPICE: cannot pass {files:?} to the window ({e}); they open when the window asks next");
        lock(&st.pending).extend(files);
    }
}

/// The page is unloading (reload or close): queue Explorer files again until the next `take_open_requests`.
pub fn page_unloading<R: Runtime>(app: &tauri::AppHandle<R>) {
    if let Some(st) = app.try_state::<DesktopState>() {
        *lock(&st.ui_ready) = false;
    }
}

#[tauri::command]
pub fn take_open_requests(state: tauri::State<'_, DesktopState>) -> Vec<String> {
    *lock(&state.ui_ready) = true;
    std::mem::take(&mut *lock(&state.pending))
}

/* ------------------------------------------------------------ window state */

#[derive(Serialize, Deserialize, Default, Debug, Clone, Copy, PartialEq)]
pub struct WinState {
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
    pub maximized: bool,
}

fn win_path() -> PathBuf {
    config_dir().join("window.json")
}

/// Is the saved rectangle still (mostly) on one of the monitors? `monitors`: (x, y, w, h).
pub fn on_screen(s: &WinState, monitors: &[(i32, i32, u32, u32)]) -> bool {
    s.w >= 400 && s.h >= 300 && monitors.iter().any(|&(mx, my, mw, mh)| {
        // the title bar area (top 40 px, middle half) must be visible
        let cx = s.x + s.w as i32 / 2;
        cx >= mx && cx < mx + mw as i32 && s.y >= my - 8 && s.y + 40 <= my + mh as i32
    })
}

pub fn restore_window<R: Runtime>(app: &tauri::AppHandle<R>) {
    let Some(w) = app.get_webview_window("main") else { return };
    // test builds only (feature test-dialogs): BSPICE_TEST_SCALE gives the page a 125 % / 150 % display scale
    crate::testscale::scale_webview(&w);
    let Some(s) = std::fs::read_to_string(win_path()).ok().and_then(|t| serde_json::from_str::<WinState>(&t).ok()) else { return };
    let mons: Vec<(i32, i32, u32, u32)> = w.available_monitors().unwrap_or_default().iter().map(|m| (m.position().x, m.position().y, m.size().width, m.size().height)).collect();
    if !on_screen(&s, &mons) {
        return; // monitor unplugged or resolution changed: keep the centred default
    }
    let placed = w
        .set_size(tauri::PhysicalSize::new(s.w, s.h))
        .and_then(|_| w.set_position(tauri::PhysicalPosition::new(s.x, s.y)))
        .and_then(|_| if s.maximized { w.maximize() } else { Ok(()) });
    if let Err(e) = placed {
        log!("BetterSPICE: cannot restore the window size and position ({e}). Using the default placement");
    }
}

pub fn save_window<R: Runtime>(w: &tauri::Window<R>) {
    let maximized = w.is_maximized().unwrap_or(false);
    let minimized = w.is_minimized().unwrap_or(false);
    let mut s: WinState = std::fs::read_to_string(win_path()).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
    // Windows reports a minimized window as not maximized: closed from the taskbar while minimized, it kept "maximized"
    // false and the next start came up restored. Minimized, the stored state stays as it was.
    if !minimized {
        s.maximized = maximized;
    }
    if !maximized && !minimized {
        if let (Ok(p), Ok(z)) = (w.outer_position(), w.inner_size()) {
            s.x = p.x;
            s.y = p.y;
            s.w = z.width;
            s.h = z.height;
        }
    }
    if let Err(e) = std::fs::create_dir_all(config_dir()).map_err(|e| e.to_string()).and_then(|_| bs_cli::fsx::write_text(&win_path(), &serde_json::to_string(&s).unwrap_or_default())) {
        log!("BetterSPICE: cannot save the window position to {}: {e}", win_path().display());
    }
}

/* ------------------------------------------------------------ close with unsaved changes */

#[tauri::command]
pub fn set_dirty(state: tauri::State<'_, DesktopState>, dirty: bool, titles: Option<Vec<String>>) {
    *lock(&state.dirty) = (dirty, titles.unwrap_or_default());
}

/* ------------------------------------------------------------ autosave after "Don't save" */

/// The UI keeps a copy of unsaved circuits (WebView storage) and reopens it on the next start (crash recovery).
/// After "Don't save" the user discarded them on purpose: this marker tells the next start to drop the copy. A file,
/// not an event: the window is gone before an event could reach the page.
/// The marker holds the time of the discard, and from the first start that reads it also the time of that start: the
/// cutoff. Every copy and stored session written before the cutoff belongs to the run that said Don't save (its page still
/// writes the session as the window closes), everything after it is new work, recovered after a crash as usual. The marker
/// stays until a start finds nothing older than the cutoff left (`autosave_discard_done`): WebView2 writes its storage to
/// disk some time after the page changes it, and a quit soon after the start that dropped the copy brought the discarded
/// circuit back one start later (V5, close-box test).
fn discard_marker(dir: &std::path::Path) -> PathBuf {
    dir.join("autosave-discarded")
}
fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0)
}
pub fn mark_autosave_discarded(dir: &std::path::Path) {
    if let Err(e) = std::fs::create_dir_all(dir).and_then(|_| std::fs::write(discard_marker(dir), format!("{}", now_ms() as u64))) {
        log!("BetterSPICE: cannot note that unsaved changes were discarded ({e}). The next start offers them again");
    }
}
/// The cutoff (ms since 1970) of a "Don't save" still to be honoured, or 0. The first start that reads the marker writes
/// its own start time `now` into it as the cutoff, and later starts get the same one. A marker of an older version ("1")
/// counts the same way.
pub fn autosave_discard_cutoff_in(dir: &std::path::Path, now: f64) -> f64 {
    let p = discard_marker(dir);
    let Ok(text) = std::fs::read_to_string(&p) else { return 0.0 };
    let nums: Vec<f64> = text.split_whitespace().filter_map(|w| w.parse::<f64>().ok()).collect();
    if let [_, cut] = nums[..] {
        return cut;
    }
    let first = nums.first().copied().filter(|t| *t > 1e12).unwrap_or(now);
    let _ = std::fs::write(&p, format!("{} {}", first as u64, now as u64));
    now
}
/// The page's question at its start: the cutoff of a "Don't save" still to be honoured, or 0 (the name is the old one,
/// from when the answer was a boolean taken once).
#[tauri::command]
pub fn take_autosave_discarded() -> f64 {
    autosave_discard_cutoff_in(&config_dir(), now_ms())
}
/// The page found no copy older than the discard left: the marker has done its work.
pub fn autosave_discard_done_in(dir: &std::path::Path) {
    let _ = std::fs::remove_file(discard_marker(dir));
}
#[tauri::command]
pub fn autosave_discard_done() {
    autosave_discard_done_in(&config_dir())
}

/* ------------------------------------------------------------ did the last run end the normal way? */

/// A marker written at every start of the window and removed when the main window closes the normal way (the close
/// button, File > Quit, the update's restart). Found at a start, it means the last run ended without closing: a crash,
/// the process was killed, the power went. The page then asks whether to reopen the unsaved circuits it kept
/// (ui/src/state/autosave.ts) instead of reopening them by itself. A file, as the Don't save marker: nothing else
/// survives a killed process.
fn running_marker(dir: &std::path::Path) -> PathBuf {
    dir.join("running")
}
/// Note that this run has started. True when the marker of an earlier run was still there (it did not end the normal way).
pub fn note_start_in(dir: &std::path::Path) -> bool {
    let p = running_marker(dir);
    let was = p.exists();
    if let Err(e) = std::fs::create_dir_all(dir).and_then(|_| std::fs::write(&p, std::process::id().to_string())) {
        log!("BetterSPICE: cannot note the start ({e}). A crash will not be noticed at the next start");
    }
    was
}
/// The run ends the normal way: the next start is not asked about a crash.
pub fn note_clean_exit_in(dir: &std::path::Path) {
    let _ = std::fs::remove_file(running_marker(dir));
}
/// The last run ended without closing (set once at the start, taken once by the page).
static UNCLEAN_EXIT: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// At the start of the window (not browser mode, not a second launch that hands its files over).
pub fn note_start() {
    UNCLEAN_EXIT.store(note_start_in(&config_dir()), std::sync::atomic::Ordering::SeqCst);
}
/// True once when the last run ended without closing the normal way (crash, killed, power loss).
#[tauri::command]
pub fn take_unclean_exit() -> bool {
    UNCLEAN_EXIT.swap(false, std::sync::atomic::Ordering::SeqCst)
}

/// Close the window without asking again (after the UI saved).
#[tauri::command]
pub fn close_now<R: Runtime>(app: tauri::AppHandle<R>, state: tauri::State<'_, DesktopState>) {
    *lock(&state.closing) = true;
    if let Some(w) = app.get_webview_window("main") {
        if let Err(e) = w.close() {
            log!("BetterSPICE: closing the window failed ({e}). Destroying it");
            let _ = w.destroy();
        }
    }
}

/// File > Quit (UX-8): close the main window the normal way, so unsaved tabs get the same Save / Don't save / Cancel
/// prompt as the window's own close button (`close()` raises CloseRequested; `close_now` skips the prompt on purpose).
#[tauri::command]
pub fn quit_app<R: Runtime>(app: tauri::AppHandle<R>) -> Result<(), String> {
    let w = app.get_webview_window("main").ok_or("The main window is not open.")?;
    w.close().map_err(|e| format!("Closing the window failed: {e}"))
}

/// Help > Open log folder (UX-8): opens the folder that holds `betterspice.log` in the system's file manager, so a user
/// reporting a problem can find the log. Only that folder: the window cannot ask to open anything else through it.
#[tauri::command]
pub fn open_log_folder() -> Result<String, String> {
    let dir = config_dir();
    std::fs::create_dir_all(&dir).map_err(|e| format!("Cannot make the folder {}: {e}", dir.display()))?;
    #[cfg(windows)]
    let mut cmd = std::process::Command::new("explorer");
    #[cfg(target_os = "macos")]
    let mut cmd = std::process::Command::new("open");
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut cmd = std::process::Command::new("xdg-open");
    cmd.arg(&dir).spawn().map_err(|e| format!("Cannot open {}: {e}. The log is {}.", dir.display(), log_path().display()))?;
    Ok(log_path().display().to_string())
}

/// Help > Report a problem: the last `lines` lines (at most 500) of `betterspice.log`, for the diagnostics the user reads
/// and copies. Nothing is sent anywhere; an unreadable or missing log is an empty answer.
#[tauri::command]
pub fn log_tail(lines: Option<usize>) -> String {
    tail_lines(&std::fs::read(log_path()).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default(), lines.unwrap_or(200).min(500))
}

fn tail_lines(text: &str, n: usize) -> String {
    let all: Vec<&str> = text.lines().collect();
    all[all.len().saturating_sub(n)..].join("\n")
}

/// What a close request does: go through (`None`), or ask with this message (unsaved tabs, and the user has not
/// confirmed closing yet).
pub fn close_prompt(st: &DesktopState) -> Option<String> {
    if *lock(&st.closing) {
        return None;
    }
    let (dirty, titles) = lock(&st.dirty).clone();
    if !dirty {
        return None;
    }
    if st.vietnamese.load(Ordering::Relaxed) {
        return Some(match titles.len() {
            0 => "Mạch có thay đổi chưa lưu.".to_string(),
            1 => format!("{} có thay đổi chưa lưu.", titles[0]),
            n => format!("{n} mạch có thay đổi chưa lưu: {}.", titles.join(", ")),
        });
    }
    Some(match titles.len() {
        0 => "The circuit has unsaved changes.".to_string(),
        1 => format!("{} has unsaved changes.", titles[0]),
        n => format!("{n} circuits have unsaved changes: {}.", titles.join(", ")),
    })
}

/// Window event hook: remembers the window rectangle and asks before discarding unsaved work.
pub fn on_window_event<R: Runtime>(w: &tauri::Window<R>, ev: &tauri::WindowEvent) {
    // pop-out windows (detached scopes) close on their own; when the main window goes, they go with it
    if w.label() != "main" {
        return;
    }
    if let tauri::WindowEvent::Destroyed = ev {
        // the normal end of the run (before an update's restart starts the next one)
        note_clean_exit_in(&config_dir());
        for (label, pw) in w.app_handle().webview_windows() {
            if label != "main" {
                let _ = pw.destroy();
            }
        }
        crate::update::on_main_destroyed(&w.app_handle().clone());
        return;
    }
    let tauri::WindowEvent::CloseRequested { api, .. } = ev else { return };
    // browser mode's hidden host window must not overwrite the real window's saved size and place
    if !crate::browser::active() {
        save_window(w);
    }
    let app = w.app_handle().clone();
    let Some(st) = app.try_state::<DesktopState>() else { return };
    let Some(what) = close_prompt(&st) else { return };
    api.prevent_close();
    {
        let mut asking = lock(&st.asking);
        if *asking {
            return;
        }
        *asking = true;
    }
    std::thread::spawn(move || {
        let en = format!("Save before closing {}?", app.package_info().name);
        let vi = format!("Bạn có muốn lưu trước khi đóng {}?", app.package_info().name);
        let question = local_label(&app, &en, &vi);
        let title = local_label(&app, "Unsaved changes", "Thay đổi chưa lưu");
        let save = local_label(&app, "Save", "Lưu");
        let discard = local_label(&app, "Don't save", "Không lưu");
        let cancel = local_label(&app, "Cancel", "Hủy");
        let message = format!("{what}\n\n{question}");
        // test builds (feature test-dialogs) with BSPICE_TEST_MESSAGE_FILE set: a queue file presses the button
        let r = match crate::testdialog::answer(title, &message, &[save, discard, cancel]) {
            Some(button) => MessageDialogResult::Custom(button),
            None => app
                .dialog()
                .message(message)
                .title(title)
                .kind(MessageDialogKind::Warning)
                .buttons(MessageDialogButtons::YesNoCancelCustom(save.into(), discard.into(), cancel.into()))
                .blocking_show_with_result(),
        };
        let st = app.state::<DesktopState>();
        *lock(&st.asking) = false;
        match r {
            MessageDialogResult::Yes => save_and_close(&app),
            MessageDialogResult::Custom(ref s) if s == save => save_and_close(&app),
            MessageDialogResult::No => { mark_autosave_discarded(&config_dir()); close_now(app.clone(), st) }
            MessageDialogResult::Custom(ref s) if s == discard => { mark_autosave_discarded(&config_dir()); close_now(app.clone(), st) }
            // Cancel: also a restart for an update stays off, until it is asked for again
            _ => { app.state::<crate::update::UpdateState>().restart.store(false, std::sync::atomic::Ordering::SeqCst); }
        }
    });
}

/// Ask the window to save its dirty tabs and close. When the window cannot be reached (its page crashed), say
/// so instead of leaving the user with a window that ignores Save.
fn save_and_close<R: Runtime>(app: &tauri::AppHandle<R>) {
    if let Err(e) = app.emit("app://save-and-close", ()) {
        app.dialog()
            .message(format!("BetterSPICE could not ask the window to save ({e}). Your changes were NOT saved. Close again and choose Don't save to quit anyway."))
            .title("Save failed")
            .kind(MessageDialogKind::Error)
            .show(|_| {});
    }
}

/* ------------------------------------------------------------ About */

/// Async so the ngspice lookup and webview query run off the main thread.
#[tauri::command]
pub async fn app_info<R: Runtime>(app: tauri::AppHandle<R>) -> Value {
    let (engine, ngspice) = bs_verify::versions();
    json!({
        "app": app.package_info().name,
        "version": app.package_info().version.to_string(),
        "engine": engine,
        "ngspice": ngspice,
        // the status bar's "ngspice ready / not found" (it used to say ready either way)
        "ngspiceFound": bs_ngspice::find_library().is_some(),
        // PSpice (Cadence-encrypted vendor models only; under Wine on Linux): {found, path, wine, via, steps}
        "pspice": bs_cli::models_cmd::bs_models::pspice::status(),
        "webview": tauri::webview_version().unwrap_or_else(|e| format!("unknown ({e})")),
        "tauri": tauri::VERSION,
        "os": format!("{} {}", std::env::consts::OS, std::env::consts::ARCH),
        "configDir": config_dir().to_string_lossy(),
        "logFile": log_path().to_string_lossy(),
        "controlApi": crate::agent_api::agent_info(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_log_tail_keeps_the_last_lines() {
        assert_eq!(tail_lines("a\nb\nc\nd", 2), "c\nd");
        assert_eq!(tail_lines("a\nb", 5), "a\nb");
        assert_eq!(tail_lines("", 3), "");
    }

    /// The window's error says what panicked and where; "task 12 panicked" alone hid the cause.
    #[test]
    fn a_crashed_worker_names_its_panic() {
        let default = std::panic::take_hook();
        std::panic::set_hook(Box::new(|info| {
            *lock(&LAST_PANIC) = Some(panic_text(info));
        }));
        let _ = std::thread::spawn(|| panic!("index {} out of range", 7)).join();
        std::panic::set_hook(default);
        let n = last_panic_note();
        assert!(n.starts_with(": index 7 out of range") && n.contains("desktop.rs:"), "{n}");
        assert_eq!(last_panic_note(), "", "taken once");
    }

    #[test]
    fn dont_save_marker_keeps_its_time_until_a_start_is_done_with_it() {
        let dir = std::env::temp_dir().join(format!("bs-discard-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(autosave_discard_cutoff_in(&dir, 5e12), 0.0, "no marker before Don't save");
        mark_autosave_discarded(&dir);
        assert_eq!(autosave_discard_cutoff_in(&dir, 2e12), 2e12, "the first start after Don't save: its own start time is the cutoff");
        assert_eq!(autosave_discard_cutoff_in(&dir, 3e12), 2e12, "a later start (the drop was lost): the same cutoff");
        autosave_discard_done_in(&dir);
        assert_eq!(autosave_discard_cutoff_in(&dir, 4e12), 0.0, "done: gone, so a later crash recovers again");
        std::fs::write(discard_marker(&dir), "1").unwrap();
        assert_eq!(autosave_discard_cutoff_in(&dir, 2e12), 2e12, "an older version's marker counts the same way");
        assert_eq!(autosave_discard_cutoff_in(&dir, 3e12), 2e12);
        autosave_discard_done_in(&dir);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_run_that_did_not_close_is_noticed_at_the_next_start() {
        let dir = std::env::temp_dir().join(format!("bs-running-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        assert!(!note_start_in(&dir), "the first start: nothing before it");
        // killed: the marker stays
        assert!(note_start_in(&dir), "the start after a run that never closed");
        note_clean_exit_in(&dir);
        assert!(!note_start_in(&dir), "the start after a normal close");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn window_state_must_be_on_a_monitor() {
        let mons = [(0, 0, 1920, 1080), (1920, 0, 2560, 1440)];
        assert!(on_screen(&WinState { x: 100, y: 50, w: 1600, h: 1000, maximized: false }, &mons));
        assert!(on_screen(&WinState { x: 2000, y: 10, w: 1600, h: 1000, maximized: false }, &mons));
        assert!(!on_screen(&WinState { x: 5000, y: 10, w: 1600, h: 1000, maximized: false }, &mons));
        assert!(!on_screen(&WinState { x: 100, y: 1070, w: 1600, h: 1000, maximized: false }, &mons));
        assert!(!on_screen(&WinState { x: 0, y: 0, w: 100, h: 100, maximized: false }, &mons));
        // a monitor left of / above the primary one has negative coordinates
        let left = [(-2560, -200, 2560, 1440), (0, 0, 1920, 1080)];
        assert!(on_screen(&WinState { x: -2400, y: -150, w: 1600, h: 1000, maximized: false }, &left));
        assert!(!on_screen(&WinState { x: -5000, y: 0, w: 1600, h: 1000, maximized: false }, &left));
        // no monitors reported (headless / remote session start): keep the default placement
        assert!(!on_screen(&WinState { x: 100, y: 50, w: 1600, h: 1000, maximized: false }, &[]));
    }

    #[test]
    fn file_args_keep_circuit_files_only() {
        let dir = std::env::temp_dir().join(format!("bs-args-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("a.bsc"), "{}").unwrap();
        std::fs::write(dir.join("b.bspart"), "{}").unwrap();
        std::fs::write(dir.join("c.txt"), "").unwrap();
        std::fs::write(dir.join("Ω фильтр.BSC"), "{}").unwrap();
        let got = file_args(&["a.bsc".into(), "--flag".into(), "b.bspart".into(), "c.txt".into(), "missing.bsc".into()], &dir);
        assert_eq!(got.len(), 2, "{got:?}");
        assert!(got[0].ends_with("a.bsc") && got[1].ends_with("b.bspart"));
        // Explorer passes absolute paths with spaces, non-ASCII names and any case of the extension
        let abs = dir.join("Ω фильтр.BSC").to_string_lossy().to_string();
        assert_eq!(file_args(&[abs.clone()], Path::new("C:\\Windows\\System32")), vec![abs]);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
