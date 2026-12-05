//! The app's own updates (crates/bs-update): ask the BetterSPICE repo's releases for a newer version, download and check it,
//! install it; or install a patch file by hand. The UI side is ui/src/shell/Updates.tsx.
//!
//! - `update_status() -> {version, platform, root, access, how, recovered}`; `how` says what this kind of install can do
//! - `update_check({quiet}) -> CheckResult`; quiet: at most one request a day (bs_update::schedule), else always asks
//! - `update_install()`: the found update: download (`update://progress`), check, install. `{restart: bool, message}`
//! - `update_cancel()`
//! - `patch_pick() -> path | null`, `patch_info({path}) -> {manifest, refusal}`, `patch_apply({path}) -> Applied`
//! - `update_restart()`: close as usual (unsaved work is asked about), then start the new version
//! - going back (REL-12): a patch only goes forward, so the way back is the earlier version's full setup. An update that went
//!   in through this app is noted (`update-history.json` in the settings folder: from, to); `update_status` then names the
//!   version this copy came from (`previous`), and `open_release_page({version})` opens that release's page (its setups) in
//!   the user's browser. Nothing is downloaded or run by the app itself.
//!
//! Where an install can't be written by the user (a .deb or Arch package under /usr), the patch runs through
//! `pkexec betterspice --apply-patch <file> --from <version>`, handled in `apply_patch_cli` before any window exists.
use bs_update::net::{self, Access, CheckResult, Update};
use bs_update::{patch, sign};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use tauri::{Emitter, Manager, Runtime};
use tauri_plugin_dialog::DialogExt;

use crate::commands::config_dir;

/// The exe's own path, taken at the start: once a patch has moved the running file aside, `current_exe` says the new place.
static EXE: OnceLock<PathBuf> = OnceLock::new();
/// This process was started by an update's restart.
static RESTARTED: AtomicBool = AtomicBool::new(false);

#[derive(Default)]
pub struct UpdateState {
    found: Mutex<Option<Update>>,
    cancel: AtomicBool,
    recovered: Mutex<Option<patch::Recovered>>,
    recovery_done: AtomicBool,
    pub restart: AtomicBool,
}

fn exe() -> PathBuf {
    EXE.get().cloned().or_else(|| std::env::current_exe().ok()).unwrap_or_default()
}

fn appimage() -> Option<PathBuf> {
    std::env::var_os("APPIMAGE").map(PathBuf::from)
}

/// What this copy is, as releases name it.
fn platform() -> String {
    if appimage().is_some() {
        let full = std::env::var_os("APPDIR").map(PathBuf::from).is_some_and(|d| d.join("usr/lib/BetterSPICE/models").is_dir());
        return if full { "linux-appimage-full-x86_64".into() } else { "linux-appimage-x86_64".into() };
    }
    patch::platform_of(&exe())
}

fn root() -> PathBuf {
    patch::root_of(&exe())
}

/// Where update.json may be: beside the app (the installers put it there), then the settings folder.
fn token_dirs() -> Vec<PathBuf> {
    let r = root();
    let mut v = vec![r.clone()];
    for sub in ["lib/BetterSPICE", "lib/betterspice", "lib/better-spice"] {
        v.push(r.join(sub));
    }
    // the Mac app: Contents/MacOS/betterspice + Contents/Resources/update.json (sealed, so a token goes in the settings folder)
    v.push(r.join("..").join("Resources"));
    v.push(config_dir());
    v
}

/// The keys an update or a patch must carry a signature of: the release key (test builds may add one, see testdialog.rs).
fn trusted_keys() -> String {
    crate::testdialog::update_keys(sign::PUBLIC_KEY)
}

fn downloads() -> PathBuf {
    config_dir().join("updates")
}

/* ---------- going back to the version before the last update (REL-12) ---------- */

fn history_file() -> PathBuf {
    config_dir().join("update-history.json")
}

/// Note that this copy went from `from` to `to` through the app (an update or a patch file).
fn note_update(file: &Path, from: &str, to: &str) {
    if from == to {
        return;
    }
    let at = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let body = json!({ "from": from, "to": to, "at": at }).to_string();
    if let Err(e) = std::fs::create_dir_all(file.parent().unwrap_or(Path::new("."))).and_then(|_| std::fs::write(file, body)) {
        log!("BetterSPICE: cannot note the update ({e}). The Updates dialog will not offer the way back to {from}");
    }
}

/// The version this copy had before its last update, when that update is the version running now (`current`). None when
/// nothing was noted, the note is about another version (a full setup was run since), or it would not be a step back.
pub fn previous_version(history: &str, current: &str) -> Option<String> {
    let v: Value = serde_json::from_str(history).ok()?;
    let (from, to) = (v.get("from")?.as_str()?, v.get("to")?.as_str()?);
    (to == current && is_version(from) && bs_update::version::newer(current, from)).then(|| from.to_string())
}

/// 1.2.3, 1.0.0-rc.1: what a release tag may carry (nothing that could change the address).
fn is_version(v: &str) -> bool {
    let (core, pre) = v.split_once('-').unwrap_or((v, ""));
    let parts: Vec<&str> = core.split('.').collect();
    parts.len() == 3
        && parts.iter().all(|p| !p.is_empty() && p.len() <= 6 && p.bytes().all(|b| b.is_ascii_digit()))
        && pre.len() <= 20
        && pre.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.')
        && !(v.contains('-') && pre.is_empty())
}

/// The page of release `version` (its full setups for every system), or the list of every release.
pub fn release_page(version: Option<&str>) -> Result<String, String> {
    let base = format!("https://github.com/{}/releases", net::REPO);
    match version {
        None | Some("") => Ok(base),
        Some(v) if is_version(v) => Ok(format!("{base}/tag/betterspice-v{v}")),
        Some(v) => Err(format!("{v} is not a version number")),
    }
}

/// Updates > Go back: open the release page of `version` (or every release) in the user's own browser.
#[tauri::command]
pub fn open_release_page(version: Option<String>) -> Result<String, String> {
    let url = release_page(version.as_deref())?;
    crate::browser::open_url(&url);
    Ok(url)
}

/// What this kind of install does with an update, for the dialog.
fn how(platform: &str) -> &'static str {
    match platform {
        "windows-x64" | "linux-deb-x86_64" | "linux-arch-x86_64" => "patch",
        "linux-appimage-x86_64" | "linux-appimage-full-x86_64" => "appimage",
        "linux-nix-x86_64" => "nix",
        "macos-arm64" | "macos-x64" => "app",
        _ => "none",
    }
}

/// First thing in `run()`: remember the exe, and for a restart wait until the old process has really gone (else this one
/// would find it through the single-instance check, hand it nothing and quit).
pub fn at_start() {
    let _ = EXE.set(std::env::current_exe().unwrap_or_default());
    if let Some(pid) = std::env::var("BS_RESTART_WAIT_PID").ok().and_then(|s| s.parse::<u32>().ok()) {
        wait_for_exit(pid);
        std::env::remove_var("BS_RESTART_WAIT_PID");
        RESTARTED.store(true, Ordering::SeqCst);
    }
}

#[cfg(windows)]
fn wait_for_exit(pid: u32) {
    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> isize;
        fn WaitForSingleObject(h: isize, ms: u32) -> u32;
        fn CloseHandle(h: isize) -> i32;
    }
    const SYNCHRONIZE: u32 = 0x0010_0000;
    // SAFETY: plain Win32 calls with a handle checked for null and closed here
    unsafe {
        let h = OpenProcess(SYNCHRONIZE, 0, pid);
        if h != 0 {
            WaitForSingleObject(h, 20_000);
            CloseHandle(h);
        }
    }
}
#[cfg(not(windows))]
fn wait_for_exit(pid: u32) {
    for _ in 0..200 {
        if !Path::new(&format!("/proc/{pid}")).exists() {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
}

/// `betterspice --apply-patch <file> --from <version>`: the patch step, run as root by pkexec. No window. 0 when it took.
pub fn apply_patch_cli(args: &[String]) -> i32 {
    let _ = EXE.set(std::env::current_exe().unwrap_or_default());
    let file = args.get(2).map(PathBuf::from).unwrap_or_default();
    let from = args.iter().position(|a| a == "--from").and_then(|i| args.get(i + 1)).cloned().unwrap_or_default();
    match apply_here(&file, &from) {
        Ok(a) => {
            println!("{}", serde_json::to_string(&a).unwrap_or_default());
            0
        }
        Err(e) => {
            eprintln!("{e}");
            1
        }
    }
}

fn apply_here(file: &Path, from: &str) -> Result<patch::Applied, String> {
    let m = patch::read(file, &trusted_keys())?;
    if let Some(why) = patch::refusal(&m, &patch::platform_of(&exe()), from) {
        return Err(why);
    }
    patch::apply(file, &root(), from, &trusted_keys(), |_, _| {})
}

/// A patch into an install this user can't write goes through pkexec, which asks for the password itself.
fn apply_any(file: &Path, from: &str, on_progress: &mut impl FnMut(u64, u64)) -> Result<patch::Applied, String> {
    if !cfg!(unix) || is_writable(&root()) {
        let m = patch::read(file, &trusted_keys())?;
        if let Some(why) = patch::refusal(&m, &patch::platform_of(&exe()), from) {
            return Err(why);
        }
        return patch::apply(file, &root(), from, &trusted_keys(), on_progress);
    }
    let out = std::process::Command::new("pkexec").arg(exe()).arg("--apply-patch").arg(file).arg("--from").arg(from).output();
    match out {
        Ok(o) if o.status.success() => serde_json::from_slice(&o.stdout).map_err(|e| format!("the patch ran, its answer can't be read: {e}")),
        Ok(o) if o.status.code() == Some(126) => Err("the password was declined. Nothing was changed".into()),
        Ok(o) => Err(String::from_utf8_lossy(&o.stderr).trim().to_string()),
        Err(_) => Err(format!("pkexec is not here to ask for the password: run  sudo {} --apply-patch {} --from {from}  in a terminal", exe().display(), file.display())),
    }
}

fn is_writable(dir: &Path) -> bool {
    let probe = patch::work_dir(dir).with_extension("probe");
    let ok = std::fs::write(&probe, b"").is_ok();
    let _ = std::fs::remove_file(&probe);
    ok
}

/// Once per start, off the main thread: finish what the last patch left (see patch::recover). Unix: root's files, skipped
/// when this user can't write them (the patch cleaned up after itself there).
pub fn recover_at_start<R: Runtime>(app: &tauri::AppHandle<R>) {
    let rec = patch::recover(&root());
    if let Some(a) = &rec.finished {
        log!("BetterSPICE: updated from {} to {} ({} files)", a.from, a.version, a.changed);
    }
    if let Some(v) = &rec.rolled_back {
        log!("BetterSPICE: a patch to {v} was cut off and was put back{}", if rec.start_again { " (this run is the new exe: the earlier version runs from the next start)" } else { "" });
    }
    if let Some(n) = &rec.not_put_back {
        log!("BetterSPICE: a patch to {} was cut off and these files could not be put back yet: {}. The next start tries again", n.version, n.files.join(", "));
    }
    let _ = std::fs::remove_dir_all(downloads());
    if let Some(st) = app.try_state::<UpdateState>() {
        *st.recovered.lock().unwrap_or_else(|e| e.into_inner()) = Some(rec.clone());
        st.recovery_done.store(true, Ordering::SeqCst);
    }
    autotest(app, &rec);
}

#[tauri::command]
pub async fn update_status<R: Runtime>(app: tauri::AppHandle<R>) -> Value {
    let plat = platform();
    let st = app.state::<UpdateState>();
    // the page can ask before the start's clean-up has finished, and what it found is said only once
    for _ in 0..50 {
        if st.recovery_done.load(Ordering::SeqCst) {
            break;
        }
        tauri::async_runtime::spawn_blocking(|| std::thread::sleep(std::time::Duration::from_millis(100))).await.ok();
    }
    let rec = st.recovered.lock().unwrap_or_else(|e| e.into_inner()).take();
    json!({
        "version": app.package_info().version.to_string(),
        "platform": plat,
        "how": how(&plat),
        "root": root(),
        "access": !net::access(&token_dirs()).token.is_empty(),
        "repo": net::REPO,
        "recovered": rec,
        "previous": std::fs::read_to_string(history_file()).ok().and_then(|h| previous_version(&h, &app.package_info().version.to_string())),
    })
}

#[tauri::command]
pub async fn update_check<R: Runtime>(app: tauri::AppHandle<R>, quiet: Option<bool>) -> Result<CheckResult, String> {
    let current = app.package_info().version.to_string();
    let plat = platform();
    let acc: Access = net::access(&token_dirs());
    // the start's quiet check asks at most once a day (the saved answer is shown in between); "Check now" always asks.
    // The off switch is the page's: with it off the page never calls this quietly
    let file = config_dir().join("update-check.json");
    let quiet = quiet.unwrap_or(false);
    let r = tauri::async_runtime::spawn_blocking(move || {
        let now = bs_update::schedule::now_secs();
        let ask = || net::check(&acc, &current, &plat, &trusted_keys());
        if quiet { bs_update::schedule::quiet(&file, &current, now, ask) } else { bs_update::schedule::forced(&file, &current, now, ask) }
    })
    .await
    .map_err(|e| e.to_string())?;
    *app.state::<UpdateState>().found.lock().unwrap_or_else(|e| e.into_inner()) = r.update.clone();
    Ok(r)
}

#[tauri::command]
pub fn update_cancel<R: Runtime>(app: tauri::AppHandle<R>) {
    app.state::<UpdateState>().cancel.store(true, Ordering::Relaxed);
}

fn emit_progress<R: Runtime>(app: &tauri::AppHandle<R>, stage: &str, done: u64, total: u64) {
    let _ = app.emit("update://progress", json!({ "stage": stage, "done": done, "total": total }));
}

#[tauri::command]
pub async fn update_install<R: Runtime>(app: tauri::AppHandle<R>) -> Result<Value, String> {
    let found = app.state::<UpdateState>().found.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let update = found.ok_or("no update was found: check again")?;
    app.state::<UpdateState>().cancel.store(false, Ordering::Relaxed);
    let h = app.clone();
    tauri::async_runtime::spawn_blocking(move || install_found(&h, &update)).await.map_err(|e| e.to_string())?
}

fn install_found<R: Runtime>(h: &tauri::AppHandle<R>, update: &Update) -> Result<Value, String> {
    let pkg = update.package.clone().ok_or("this version has no package for this kind of install")?;
    let current = h.package_info().version.to_string();
    let acc = net::access(&token_dirs());
    let cancel_state = h.clone();
    let progress_h = h.clone();
    let file = net::download(&acc, &pkg, &downloads(), move |d, t| emit_progress(&progress_h, "download", d, t), move || cancel_state.state::<UpdateState>().cancel.load(Ordering::Relaxed))?;
    let bad = net::verified(&file, &pkg);
    if !bad.is_empty() {
        let _ = std::fs::remove_file(&file);
        return Err(format!("the downloaded file changed since it was checked ({}): it was deleted", bad.join(", ")));
    }
    emit_progress(h, "install", 0, 0);
    match pkg.kind.as_str() {
        "patch" => {
            let p2 = h.clone();
            let mut on = move |d: u64, t: u64| emit_progress(&p2, "install", d, t);
            let a = apply_any(&file, &current, &mut on)?;
            let _ = std::fs::remove_file(&file);
            note_update(&history_file(), &current, &a.version);
            Ok(json!({ "restart": true, "message": format!("Patched to {}: {} files replaced or added", a.version, a.changed) }))
        }
        "appimage" => {
            let target = appimage().ok_or("this copy is no AppImage")?;
            replace_appimage(&file, &target)?;
            note_update(&history_file(), &current, &update.version);
            Ok(json!({ "restart": true, "message": format!("{} replaced", target.display()) }))
        }
        "app" => {
            let target = patch::app_bundle_of(&exe()).ok_or("this copy is not an installed Mac app")?;
            patch::replace_app_bundle(&file, &target)?;
            let _ = std::fs::remove_file(&file);
            note_update(&history_file(), &current, &update.version);
            Ok(json!({ "restart": true, "message": format!("{} replaced", target.display()) }))
        }
        // a copy too old for the patch: the whole setup, on screen, as the user knows it
        "setup" => {
            std::process::Command::new(&file).spawn().map_err(|e| format!("the setup did not start: {e}"))?;
            Ok(json!({ "restart": false, "message": "The setup is open: go through it, then start BetterSPICE again" }))
        }
        k => Err(format!("this package kind is not known here ({k})")),
    }
}

/// The unattended end-to-end test (BS_UPDATE_AUTOTEST=<file>; unset, always, outside that test): a real
/// release is checked, downloaded, installed and started again, each step written to the file; the new version says
/// who it is and closes. Linux has no way to drive the window from outside, so this is how its update path gets run.
fn autotest<R: Runtime>(h: &tauri::AppHandle<R>, rec: &patch::Recovered) {
    let Some(path) = std::env::var_os("BS_UPDATE_AUTOTEST") else { return };
    let say = |text: String| {
        use std::io::Write;
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
            let _ = writeln!(f, "{text}");
        }
    };
    let current = h.package_info().version.to_string();
    say(format!("started {current} platform={} root={} finished={:?} rolled_back={:?}", platform(), root().display(), rec.finished.as_ref().map(|a| a.version.clone()), rec.rolled_back));
    if RESTARTED.load(Ordering::SeqCst) {
        say(format!("restarted as {current}"));
        h.exit(0);
        return;
    }
    let r = net::check(&net::access(&token_dirs()), &current, &platform(), &trusted_keys());
    say(format!("check ok={} latest={} error={:?} warning={:?} update={:?}", r.ok, r.latest, r.error, r.warning, r.update.as_ref().map(|u| (u.version.clone(), u.package.as_ref().map(|p| (p.asset.clone(), p.kind.clone(), p.size))))));
    let Some(u) = r.update else {
        h.exit(1);
        return;
    };
    match install_found(h, &u) {
        Ok(v) => {
            say(format!("installed {v}"));
            h.state::<UpdateState>().restart.store(true, Ordering::SeqCst);
            if let Some(w) = h.get_webview_window("main") {
                let _ = w.close();
            }
        }
        Err(e) => {
            say(format!("failed {e}"));
            h.exit(1);
        }
    }
}

/// An AppImage in use can be replaced by renaming over it; the old one stays beside it until the next start of the new one.
fn replace_appimage(file: &Path, target: &Path) -> Result<(), String> {
    let staged = target.with_extension("new");
    let result = (|| -> std::io::Result<()> {
        std::fs::copy(file, &staged)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&staged, std::fs::Permissions::from_mode(0o755))?;
        }
        std::fs::rename(&staged, target)
    })();
    if let Err(e) = result {
        let _ = std::fs::remove_file(&staged);
        return Err(format!("{}: {e}. Nothing was changed", target.display()));
    }
    let _ = std::fs::remove_file(file);
    Ok(())
}

#[tauri::command]
pub async fn patch_pick<R: Runtime>(app: tauri::AppHandle<R>) -> Option<String> {
    let (tx, rx) = std::sync::mpsc::channel();
    app.dialog().file().set_title("Install a BetterSPICE patch").add_filter("BetterSPICE patch", &["exe", "bspatch", "patch"]).add_filter("All files", &["*"]).pick_file(move |f| {
        let _ = tx.send(f.and_then(|p| p.into_path().ok()).map(|p| p.to_string_lossy().into_owned()));
    });
    tauri::async_runtime::spawn_blocking(move || rx.recv().ok().flatten()).await.ok().flatten()
}

#[tauri::command]
pub async fn patch_info<R: Runtime>(app: tauri::AppHandle<R>, path: String) -> Result<Value, String> {
    let current = app.package_info().version.to_string();
    let plat = patch::platform_of(&exe());
    tauri::async_runtime::spawn_blocking(move || -> Result<Value, String> {
        let m = patch::read(Path::new(&path), &trusted_keys())?;
        let same = !bs_update::version::newer(&m.version, &current);
        let refusal = patch::refusal(&m, &plat, &current);
        let size: u64 = m.files.iter().map(|f| f.size).sum();
        Ok(json!({ "version": m.version, "date": m.date, "commit": m.commit, "notes": m.notes, "files": m.files.len(), "removed": m.remove.len(), "size": size, "refusal": refusal, "same": same }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn patch_apply<R: Runtime>(app: tauri::AppHandle<R>, path: String) -> Result<Value, String> {
    let current = app.package_info().version.to_string();
    let h = app.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<Value, String> {
        let mut on = move |d: u64, t: u64| emit_progress(&h, "install", d, t);
        let a = apply_any(Path::new(&path), &current, &mut on)?;
        note_update(&history_file(), &current, &a.version);
        Ok(json!({ "restart": a.changed + a.removed > 0, "message": format!("Patched to {}: {} files replaced or added", a.version, a.changed) }))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Close through the normal path (the unsaved-changes question), then `on_main_destroyed` starts the new version.
#[tauri::command]
pub fn update_restart<R: Runtime>(app: tauri::AppHandle<R>) {
    app.state::<UpdateState>().restart.store(true, Ordering::SeqCst);
    if let Some(w) = app.get_webview_window("main") {
        if let Err(e) = w.close() {
            log!("BetterSPICE: restart: closing the window failed ({e})");
        }
    }
}

/// The main window has gone: start the new version when a restart was asked for.
pub fn on_main_destroyed<R: Runtime>(app: &tauri::AppHandle<R>) {
    let Some(st) = app.try_state::<UpdateState>() else { return };
    if !st.restart.swap(false, Ordering::SeqCst) {
        return;
    }
    let target = appimage().unwrap_or_else(exe);
    let mut c = std::process::Command::new(&target);
    c.env("BS_RESTART_WAIT_PID", std::process::id().to_string());
    if let Err(e) = c.spawn() {
        log!("BetterSPICE: the new version did not start ({e}): start it by hand");
    }
}

/// U09: the app's side of an update on Tauri's mock runtime and a mock server on this PC (never GitHub): the check says why it
/// failed, an install downloads, checks and replaces, a download that is not the release is refused, a cancel stops it.
/// The patch kind (it would patch the test's own folder) and the restart (it would start a second test process) are not run.
#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use tauri::test::{mock_builder, mock_context, noop_assets, MockRuntime};

    static LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn the_way_back_names_the_version_before_the_last_update() {
        let d = std::env::temp_dir().join(format!("bs-history-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        let f = d.join("update-history.json");
        note_update(&f, "0.9.0", "1.0.0");
        let h = std::fs::read_to_string(&f).unwrap();
        assert_eq!(previous_version(&h, "1.0.0").as_deref(), Some("0.9.0"), "after the update: back to 0.9.0");
        assert_eq!(previous_version(&h, "1.0.1"), None, "a later full setup: the note is about another version");
        assert_eq!(previous_version(&h, "0.9.0"), None, "running the older one again");
        assert_eq!(previous_version(r#"{"from":"1.1.0","to":"1.0.0"}"#, "1.0.0"), None, "not a step back");
        assert_eq!(previous_version(r#"{"from":"0.9.0/../x","to":"1.0.0"}"#, "1.0.0"), None, "not a version");
        assert_eq!(previous_version("{oops", "1.0.0"), None);
        note_update(&f, "1.0.0", "1.0.0");
        assert_eq!(std::fs::read_to_string(&f).unwrap(), h, "the same version is no update");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn the_release_page_takes_only_a_version() {
        assert_eq!(release_page(None).unwrap(), "https://github.com/arwidcool/BetterSPICE/releases");
        assert_eq!(release_page(Some("0.9.0")).unwrap(), "https://github.com/arwidcool/BetterSPICE/releases/tag/betterspice-v0.9.0");
        assert_eq!(release_page(Some("1.0.0-rc.1")).unwrap(), "https://github.com/arwidcool/BetterSPICE/releases/tag/betterspice-v1.0.0-rc.1");
        for bad in ["0.9", "0.9.0/../../x", "0.9.0?x=1", "0.9.0#x", "a.b.c", "0.9.0-", "1.2.3 4"] {
            assert!(release_page(Some(bad)).is_err(), "{bad}");
        }
    }

    fn setup() {
        static ONCE: std::sync::Once = std::sync::Once::new();
        ONCE.call_once(|| {
            // the same folder as tests.rs: the config folder is the test binary's, never the owner's
            let cfg = std::env::temp_dir().join(format!("bs-tauri-cfg-{}", std::process::id()));
            std::fs::create_dir_all(&cfg).unwrap();
            std::env::set_var("APPDATA", &cfg);
            std::env::set_var("USERPROFILE", &cfg);
            std::env::set_var("XDG_CONFIG_HOME", &cfg);
        });
    }

    fn app() -> tauri::App<MockRuntime> {
        setup();
        mock_builder().manage(UpdateState::default()).build(mock_context(noop_assets())).expect("mock app")
    }

    /// A server that answers every path with `status` and `body`; returns its port and the number of requests it got.
    fn serve(status: u16, body: Vec<u8>) -> (u16, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let n = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let n2 = n.clone();
        std::thread::spawn(move || {
            for mut c in l.incoming().flatten() {
                let mut buf = [0u8; 4096];
                let mut got = vec![];
                while !got.windows(4).any(|w| w == b"\r\n\r\n") {
                    match c.read(&mut buf) {
                        Ok(0) | Err(_) => break,
                        Ok(k) => got.extend_from_slice(&buf[..k]),
                    }
                }
                n2.fetch_add(1, Ordering::SeqCst);
                let _ = write!(c, "HTTP/1.1 {status} X\r\nConnection: close\r\nContent-Length: {}\r\n\r\n", body.len());
                let _ = c.write_all(&body);
            }
        });
        (port, n)
    }

    fn sha_hex(bytes: &[u8]) -> String {
        let f = std::env::temp_dir().join(format!("bs-u09-sha-{}-{}", std::process::id(), bytes.len()));
        std::fs::write(&f, bytes).unwrap();
        let h = patch::sha256_file(&f).unwrap();
        let _ = std::fs::remove_file(&f);
        h
    }

    fn pkg(port: u16, kind: &str, body: &[u8], sha_of: &[u8]) -> Update {
        Update {
            version: "9.9.9".into(),
            tag: "betterspice-v9.9.9".into(),
            date: String::new(),
            commit: String::new(),
            notes: String::new(),
            prerelease: false,
            package: Some(net::Package {
                asset: "BS-test-package".into(),
                platform: "test".into(),
                kind: kind.into(),
                size: body.len() as u64,
                sha256: sha_hex(sha_of),
                url: format!("http://127.0.0.1:{port}/asset"),
                digest: String::new(),
            }),
        }
    }

    fn body() -> Vec<u8> {
        (0..200_000u32).map(|i| (i % 253) as u8).collect()
    }

    #[test]
    fn a_failed_check_says_why_and_install_has_nothing_to_install() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let a = app();
        let (port, n) = serve(401, br#"{"message":"Bad credentials"}"#.to_vec());
        std::env::set_var("BS_UPDATE_API", format!("http://127.0.0.1:{port}"));
        // the check asks the project's site first (M3): the test's own server stands in for it too, so the test never
        // reaches the real site, whose latest.json answers (live since 1.0.0) and made this check succeed (item 2.10)
        std::env::set_var("BS_UPDATE_SITE", format!("http://127.0.0.1:{port}/site"));
        std::env::set_var("BS_UPDATE_TOKEN", "ghp_APPSIDE_TOKEN_do_not_print");
        let r = tauri::async_runtime::block_on(update_check(a.handle().clone(), None)).unwrap();
        assert!(!r.ok && r.error.contains("token expired or was deleted"), "{}", r.error);
        assert!(!serde_json::to_string(&r).unwrap().contains("ghp_APPSIDE"), "the token is in the answer");
        assert!(!r.error.contains("ghp_APPSIDE"), "the token is in the error");
        // the site's latest.json, then one GitHub request
        assert_eq!(n.load(Ordering::SeqCst), 2);
        assert!(a.state::<UpdateState>().found.lock().unwrap().is_none());
        let e = tauri::async_runtime::block_on(update_install(a.handle().clone())).unwrap_err();
        assert!(e.contains("no update was found"), "{e}");
        std::env::remove_var("BS_UPDATE_API");
        std::env::remove_var("BS_UPDATE_SITE");
        std::env::remove_var("BS_UPDATE_TOKEN");
    }

    #[test]
    fn an_appimage_update_downloads_checks_and_replaces_the_file() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let a = app();
        let b = body();
        let (port, _) = serve(200, b.clone());
        let dir = std::env::temp_dir().join(format!("bs-u09-appimage-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let target = dir.join("BetterSPICE.AppImage");
        std::fs::write(&target, b"old version").unwrap();
        std::env::set_var("APPIMAGE", &target);
        std::env::set_var("BS_UPDATE_TOKEN", "t");
        let r = install_found(a.handle(), &pkg(port, "appimage", &b, &b));
        std::env::remove_var("APPIMAGE");
        std::env::remove_var("BS_UPDATE_TOKEN");
        let v = r.unwrap();
        assert_eq!(v["restart"], true, "{v}");
        assert_eq!(std::fs::read(&target).unwrap(), b, "the file was replaced by the download");
        assert!(!dir.join("BetterSPICE.new").exists(), "no staging file is left");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_download_that_is_not_the_release_is_refused_and_deleted() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let a = app();
        let b = body();
        let mut other = b.clone();
        other[10] ^= 1;
        let (port, n) = serve(200, other);
        std::env::set_var("BS_UPDATE_TOKEN", "t");
        let e = install_found(a.handle(), &pkg(port, "appimage", &b, &b)).unwrap_err();
        std::env::remove_var("BS_UPDATE_TOKEN");
        assert!(e.contains("not the release") && e.contains("SHA-256"), "{e}");
        assert_eq!(n.load(Ordering::SeqCst), 2, "once more from the start, then refused");
        assert!(!downloads().join("BS-test-package").exists() && !downloads().join("BS-test-package.part").exists());
    }

    #[test]
    fn a_cancel_stops_the_download_and_an_unknown_kind_or_no_package_is_named() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let a = app();
        let b = body();
        let (port, _) = serve(200, b.clone());
        std::env::set_var("BS_UPDATE_TOKEN", "t");
        update_cancel(a.handle().clone());
        let e = install_found(a.handle(), &pkg(port, "appimage", &b, &b)).unwrap_err();
        assert_eq!(e, "cancelled");
        assert!(!downloads().join("BS-test-package.part").exists());
        a.state::<UpdateState>().cancel.store(false, Ordering::Relaxed);
        let e = install_found(a.handle(), &pkg(port, "zip", &b, &b)).unwrap_err();
        assert!(e.contains("package kind is not known"), "{e}");
        let mut none = pkg(port, "appimage", &b, &b);
        none.package = None;
        let e = install_found(a.handle(), &none).unwrap_err();
        assert!(e.contains("no package for this kind of install"), "{e}");
        std::env::remove_var("BS_UPDATE_TOKEN");
        let _ = std::fs::remove_dir_all(downloads());
    }
}
