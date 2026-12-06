//! BetterSPICE desktop shell (Tauri 2).
//!
//! Commands (invoke from the UI with `@tauri-apps/api/core` `invoke`):
//! - `open_file({ title?, filters? }) -> { path, text } | null`
//! - `save_file({ text, path?, suggestedName?, filters? }) -> path | null` (no `path`: shows Save dialog)
//! - `save_bytes({ base64, suggestedName?, filters?, title? }) -> path | null` (binary files such as PNG, always the Save dialog)
//! - `read_text({ path }) -> string`, `write_text({ path, text })`
//! - `simulate({ json | doc, analysis, params, path? }) -> result` (bs-engine, or ngspice with vendor models via
//!   accurate.rs, same result shape; worker thread; rejects with Diag[])
//! - `simulate_progress({ id? })`, `simulate_cancel({ id? })` (`id`: the `params.runId` of one run: only its progress, only it stopped), `simulate_cancel_group({ group })` (the runs with that `params.runGroup`)
//! - packed.rs: `simulate_live({ names?, width?, stop? })` (the transient in flight, thinned, for the plot),
//!   `csv_begin({ text, suggestedName?, directory? })` + `csv_append({ path, text, last? })` (a big CSV in pieces)
//! - `validate({ json }) -> Diag[]`
//! - `list_examples() -> ExampleInfo[]`
//! - `verify_circuit({ json, path? }) -> CircuitResult` (bs-engine vs ngspice, MCP verify_circuit)
//! - `user_parts_dir() -> path` (creates %APPDATA%/BetterSPICE/parts), `list_dir({ path }) -> name[]`, `remove_file({ path })`
//! - `report({ json, path?, out?, fftProbe?, schematicSvg? }) -> html`, `report_progress()`, `report_cancel()`
//! - `verification_status() -> [{device, class, analyses, analyses_pass, worst, approx_pct?}]` (self-contained circuit report, see report.rs)
//! - `watch_file({ path })` / `unwatch_file()`: emits `file://changed` `{ path, text }` on external writes
//! - desktop.rs: `recent_files`, `add_recent`, `clear_recent`, `take_open_requests`, `set_dirty`, `close_now`, `quit_app`, `open_log_folder`, `app_info`,
//!   `held_hotkeys({ keys })` (the keys another program holds as a global hotkey, hotkeys.rs)
//!   (events `app://recent`, `app://open-files`, `app://save-and-close`); window state and single instance
//! - `agent_reply`, `agent_emit`, `agent_info`: the in-webview side of the control API (see agent_api.rs)
//! - `browser_open`: View > Open in browser (browser.rs: `--browser` serves this UI to a browser on 127.0.0.1:47810)
//! - `open_website() -> url`: Help > BetterSPICE website, https://bspicesim.com in the default browser (browser.rs)

/// `eprintln!` plus a line in `%APPDATA%/BetterSPICE/betterspice.log`: the release app has no console (windows
/// subsystem), so everything it reported on stderr used to vanish. The log is the place to look (About shows it).
macro_rules! log {
    ($($t:tt)*) => { $crate::desktop::log_line(&format!($($t)*)) };
}

mod accurate;
mod agent_api;
mod bugreport; // 1.0.0: Help > Report a problem > Send
mod browser; // 0.8.2: the app in a web browser (betterspice --browser, View > Open in browser)
mod commands;
mod desktop;
mod hotkeys; // 0.7.1: keys another program holds as a global hotkey (Keyboard shortcuts marks them)
mod import; // AG8: import_file
mod live_native; // 0.5.0: the live engine of heavy circuits, natively (bslive URI scheme)
mod models;
mod packed;
mod report;
mod testdialog; // test builds only (feature test-dialogs): a queue file answers the native file dialogs
mod testscale; // test builds only (feature test-dialogs): 125 % and 150 % display scaling of the WebView2
mod update;
mod watcher;
#[cfg(test)]
mod tests;

/// The main window is built here (not from tauri.conf.json, where it has `create: false`) so it can allow
/// `window.open("about:blank")`: the UI pops scopes out into such windows and renders into them itself (same
/// origin, same JS state). Any other new-window request (a link with target=_blank, a script) is denied.
fn create_main_window(app: &tauri::AppHandle) -> tauri::Result<()> {
    use std::sync::atomic::{AtomicU32, Ordering};
    use tauri::webview::NewWindowResponse;
    let cfg = app.config().app.windows.iter().find(|w| w.label == "main").cloned().ok_or_else(|| tauri::Error::WindowNotFound)?;
    let app_ = app.clone();
    let next = AtomicU32::new(1);
    tauri::WebviewWindowBuilder::from_config(app, &cfg)?
        .visible(false)
        // the page sets document.title to "<file> • - BetterSPICE": the taskbar tells windows and unsaved work apart
        .on_document_title_changed(|w, title| {
            let _ = w.set_title(&title);
        })
        .on_new_window(move |url, features| {
            if url.as_str() != "about:blank" {
                return NewWindowResponse::Deny;
            }
            let label = format!("popout-{}", next.fetch_add(1, Ordering::Relaxed));
            match tauri::WebviewWindowBuilder::new(&app_, label, tauri::WebviewUrl::External(url))
                .window_features(features)
                .title(&app_.package_info().name)
                .background_color(tauri::window::Color(13, 13, 13, 255))
                .theme(Some(tauri::Theme::Dark))
                .on_document_title_changed(|w, title| {
                    let _ = w.set_title(&title);
                })
                .build()
            {
                Ok(window) => NewWindowResponse::Create { window },
                Err(e) => {
                    log!("BetterSPICE could not open a pop-out window: {e}");
                    NewWindowResponse::Deny
                }
            }
        })
        .build()?;
    Ok(())
}

/// Browser mode: a hidden webview that only carries Tauri's command dispatcher for the page in the browser
/// (browser.rs). It is called "main" so the app's capability and the commands that look for the main window apply.
/// Built from the main window's own config: WebView2 lets a second process share the profile folder of a running
/// window only with the same browser arguments (else "The group or resource is not in the correct state").
fn create_browser_host(app: &tauri::AppHandle) -> tauri::Result<()> {
    let mut cfg = app.config().app.windows.iter().find(|w| w.label == "main").cloned().ok_or_else(|| tauri::Error::WindowNotFound)?;
    cfg.url = tauri::WebviewUrl::App("browser-host.html".into());
    cfg.title = format!("{} (browser mode)", app.package_info().name);
    cfg.visible = false;
    cfg.skip_taskbar = true;
    cfg.center = false;
    tauri::WebviewWindowBuilder::from_config(app, &cfg)?.build()?;
    Ok(())
}

/// Linux only, before any WebView exists: WebKitGTK's DMA-BUF renderer aborts with "Could not create GBM EGL display:
/// EGL_NOT_INITIALIZED" when it cannot open the GPU through the libraries it was given (NixOS running the AppImage,
/// some NVIDIA and VM setups). With it off WebKitGTK still composites and runs WebGL on the GPU; only the zero-copy
/// DMA-BUF path is skipped. A value the user set (e.g. `WEBKIT_DISABLE_DMABUF_RENDERER=0`) is left alone.
#[cfg(target_os = "linux")]
fn linux_webkit_env() {
    if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        // called first thing in run(), before Tauri, GTK or any other thread is started (set_var is not thread-safe)
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }
}

pub fn run() {
    // a worker process for parallel ngspice runs (a parameter step's values side by side): no window, no Tauri
    if std::env::args().nth(1).as_deref() == Some("--ngspice-worker") {
        std::process::exit(bs_ngspice::worker_main());
    }
    // the patch step under pkexec: no window, no Tauri (update.rs)
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("--apply-patch") {
        std::process::exit(update::apply_patch_cli(&args));
    }
    // browser mode while one already runs: only a new tab
    let in_browser = browser::requested();
    if in_browser {
        if let Some(url) = browser::running_url() {
            browser::open_url(&url);
            return;
        }
    }
    update::at_start();
    #[cfg(target_os = "linux")]
    linux_webkit_env();
    desktop::log_panics();
    let mut builder = tauri::Builder::default();
    if !in_browser {
        // first: a second launch (double-clicked .bsc while the app runs) hands its files to this window and exits.
        // Not in browser mode: that process must start beside the window, and opened files stay the window's.
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, cwd| desktop::on_second_instance(app, argv, cwd)));
    }
    builder
        .plugin(tauri_plugin_dialog::init())
        .manage(watcher::WatchState::default())
        .manage(desktop::DesktopState::default())
        .manage(update::UpdateState::default())
        .register_asynchronous_uri_scheme_protocol("bslive", |_ctx, request, responder| live_native::handle(request, responder))
        .setup(move |app| {
            // Everything here runs on the main thread before the event loop starts, i.e. before the window can paint.
            // Timed into betterspice.log so a slow start can be told apart from a slow page.
            use tauri::Manager;
            let t0 = std::time::Instant::now();
            // Threads: Auto (cores - 1, or BSPICE_THREADS) until the UI sends its saved setting (set_threads)
            bs_cli::threads::apply(bs_engine::threads::setting());
            bs_cli::threads::enable_ngspice_workers(&["--ngspice-worker"]);
            if in_browser {
                create_browser_host(app.handle())?;
                let url = browser::start(app.handle().clone()).map_err(|e| {
                    log!("BetterSPICE browser mode cannot start: {e}");
                    e
                })?;
                browser::open_url(&url);
            } else {
                // before the page asks (take_unclean_exit): did the last run end the normal way?
                desktop::note_start();
                create_main_window(app.handle())?;
            }
            let t_window = t0.elapsed();
            // the window is built hidden and shown once it has its saved size and place (it used to appear centred
            // and then jump). Browser mode's host window stays hidden.
            if !in_browser {
                desktop::restore_window(app.handle());
                if let Some(w) = app.get_webview_window("main") {
                    if let Err(e) = w.show() {
                        log!("BetterSPICE: cannot show the main window: {e}");
                    }
                }
            }
            let t_shown = t0.elapsed();
            desktop::queue_startup_files(app.handle());
            // the control API (token file, socket bind) starts off the main thread: nothing in it is needed to paint
            let h = app.handle().clone();
            if let Err(e) = std::thread::Builder::new().name("bs-control-api".into()).spawn(move || agent_api::start(h)) {
                log!("BetterSPICE control API disabled: cannot start its thread: {e}");
            }
            let h = app.handle().clone();
            let _ = std::thread::Builder::new().name("bs-update-recover".into()).spawn(move || update::recover_at_start(&h));
            log!("BetterSPICE startup: window built {t_window:?}, shown {t_shown:?}, setup done {:?} (main thread)", t0.elapsed());
            Ok(())
        })
        .on_window_event(desktop::on_window_event)
        .invoke_handler(tauri::generate_handler![
            commands::open_file,
            commands::pick_file,
            commands::save_file,
            commands::save_bytes,
            commands::read_text,
            commands::write_text,
            commands::simulate,
            commands::simulate_progress,
            commands::simulate_cancel,
            commands::simulate_cancel_group,
            commands::set_threads,
            packed::simulate_packed,
            packed::simulate_chunk,
            packed::memory_available,
            packed::simulate_live,
            packed::csv_begin,
            packed::csv_append,
            models::simulate_accurate, models::needs_accurate, models::export_accurate_deck, models::model_text, models::model_measure,
            commands::validate,
            import::import_file, import::pick_import_file,
            report::report,
            report::report_progress,
            report::report_cancel,
            report::verification_status,
            commands::list_examples,
            commands::manual_path,
            commands::open_manual,
            commands::user_parts_dir,
            commands::list_dir,
            commands::remove_file,
            commands::verify_circuit,
            desktop::recent_files,
            desktop::add_recent,
            desktop::clear_recent,
            desktop::take_open_requests,
            desktop::take_autosave_discarded,
            desktop::autosave_discard_done,
            desktop::take_unclean_exit,
            desktop::set_dirty,
            desktop::set_ui_locale,
            desktop::close_now,
            desktop::quit_app,
            desktop::open_log_folder,
            desktop::log_tail,
            desktop::app_info,
            desktop::held_hotkeys,
            update::update_status,
            update::update_check,
            update::update_install,
            update::update_cancel,
            update::update_restart,
            update::patch_pick,
            update::patch_info,
            update::patch_apply,
            update::open_release_page,
            watcher::watch_file,
            watcher::unwatch_file,
            agent_api::agent_reply,
            agent_api::agent_emit,
            agent_api::agent_info,
            browser::browser_open,
            browser::open_website,
            browser::open_issue_page,
            bugreport::send_report,
        ])
        .run(tauri::generate_context!())
        .unwrap_or_else(|e| {
            log!(
                "BetterSPICE failed to start the desktop window: {e}. Check that WebView2 is installed (https://developer.microsoft.com/microsoft-edge/webview2/)."
            );
            std::process::exit(1);
        });
}
