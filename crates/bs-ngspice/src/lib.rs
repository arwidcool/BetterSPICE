//! bs-ngspice: ngspice shared library loaded at runtime (no link-time dependency).
//!
//! ```no_run
//! let ng = bs_ngspice::NgSpice::get(None)?;            // finds vendor/ngspice/bin/ngspice.dll
//! let mut s = ng.session();                            // exclusive use of the (process-global) simulator
//! s.load_netlist(&["* rc", "V1 in 0 DC 1", "R1 in out 1k", "C1 out 0 1u", ".tran 10u 5m", ".end"])?;
//! s.run()?;                                            // blocking; or s.bg_run() + s.wait()
//! let t = s.vector("time")?; let v = s.vector("v(out)")?;
//! # Ok::<(), bs_ngspice::NgError>(())
//! ```
//!
//! ngspice keeps global state and can be initialised only once per process, so [`NgSpice::get`]
//! returns a process-wide instance and [`NgSpice::session`] serialises users with a mutex.
//! Vendor models are run with `ngbehavior=ltpsa` (LTspice + PSpice compatibility).
#![allow(clippy::missing_safety_doc)]

mod pool;
pub mod crtquiet;
pub mod testing;
pub use pool::{fresh_runs, remote_runs, set_parallel, set_worker_command, worker_main};

use libloading::Library;
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Condvar, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

// ---------- progress / cancel of the current run_ngspice (one at a time: the session mutex) ----------

static ACTIVE: AtomicBool = AtomicBool::new(false);
static CANCEL: AtomicBool = AtomicBool::new(false);
static QUEUED: AtomicUsize = AtomicUsize::new(0);
static STARTED: Mutex<Option<Instant>> = Mutex::new(None);
/// The group of the job running in this process's ngspice.
static ACTIVE_GROUP: Mutex<Option<u64>> = Mutex::new(None);

/// What the simulator is doing right now, for progress bars: `busy` while a [`run_ngspice`] runs, `queued`
/// callers waiting for it, ngspice's own status line (`"tran: 37.2%"`), its percentage when it gives one,
/// and the time since the run started.
#[derive(Debug, Clone, serde::Serialize)]
pub struct Progress {
    pub busy: bool,
    pub queued: usize,
    pub status: String,
    pub percent: Option<f64>,
    pub elapsed_ms: u64,
    /// The preparation step while the run has no percentage of its own yet ([`prep`]).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prep: Option<prep::Prep>,
    /// The transient's size so far and where it is heading ([`budget::Memory`]), once ngspice has sent points.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub memory: Option<budget::Memory>,
}

/// The preparation of an accurate-mode run before ngspice reports a percentage: reading the circuit, finding the
/// vendor models (a count), loading the netlist into ngspice, the operating point. The app shows it as step k of n
/// with a bar, so a long preparation does not look stuck. One run at a time (the last one set wins).
pub mod prep {
    use std::sync::Mutex;
    use std::time::Instant;

    #[derive(Debug, Clone, serde::Serialize)]
    pub struct Prep {
        pub step: u32,
        pub steps: u32,
        pub label: String,
        /// Items done of `total` in this step (0 / 0 when the step has no count).
        pub done: u32,
        pub total: u32,
        /// Time in this step so far.
        pub step_ms: u64,
    }

    /// Steps of an accurate-mode run; the last is the operating point, which ngspice reports itself ("op").
    pub const STEPS: u32 = 4;

    static CUR: Mutex<Option<(Prep, Instant)>> = Mutex::new(None);

    /// Start step `step` of [`STEPS`].
    pub fn step(step: u32, label: &str) {
        if let Ok(mut g) = CUR.lock() {
            *g = Some((Prep { step, steps: STEPS, label: label.into(), done: 0, total: 0, step_ms: 0 }, Instant::now()));
        }
    }

    /// Move to `step` only while a preparation is shown (ngspice runs outside an accurate-mode Simulate show none).
    pub fn step_if_active(step: u32, label: &str) {
        let active = CUR.lock().map(|g| g.is_some()).unwrap_or(false);
        if active {
            self::step(step, label);
        }
    }

    /// The count of the present step.
    pub fn count(done: u32, total: u32) {
        if let Ok(mut g) = CUR.lock() {
            if let Some((p, _)) = g.as_mut() {
                p.done = done;
                p.total = total;
            }
        }
    }

    pub fn get() -> Option<Prep> {
        CUR.lock().ok().and_then(|g| g.as_ref().map(|(p, t)| Prep { step_ms: t.elapsed().as_millis() as u64, ..p.clone() }))
    }

    /// Clears the preparation when dropped (the end of the run, an error, a cancel).
    pub struct Guard(());
    impl Guard {
        pub fn start() -> Guard {
            step(1, "reading the circuit");
            Guard(())
        }
    }
    impl Drop for Guard {
        fn drop(&mut self) {
            if let Ok(mut g) = CUR.lock() {
                *g = None;
            }
        }
    }
}

/// Progress of the run in flight (cheap; safe to poll from any thread while another thread simulates).
/// How long a transient may sit at the same percentage before [`run_local`] gives up on it (`NG_STALLED`). A hard
/// switching edge can trap ngspice's timestep control: the TI UCC27211 model with HS held at 24 V stays at 79 % for
/// good, while `abstol=1e-9 vntol=1e-5` runs it in 1 s (bs-models' retry). `BSPICE_NG_STALL_S` overrides it; 0
/// turns the watchdog off.
pub fn stall_limit() -> Option<Duration> {
    let s = std::env::var("BSPICE_NG_STALL_S").ok().and_then(|v| v.trim().parse::<f64>().ok()).unwrap_or(45.0);
    (s > 0.0).then(|| Duration::from_secs_f64(s))
}

/// How long an operating point may go on before [`run_local`] gives up on it (`NG_OP_STALLED`). ngspice's operating
/// point never checks the stop flag, so one that does not converge (a diode with `IS = 1e18`, a loop of ideal sources)
/// runs until the process ends, and Cancel cannot end it: without a limit the user waits for nothing. Two minutes is
/// far past any operating point that converges (a 200-device power stage takes under a second; a vendor model with
/// source stepping, a few seconds). `BSPICE_NG_OP_S` overrides it; 0 turns it off.
pub fn op_limit() -> Option<Duration> {
    let s = std::env::var("BSPICE_NG_OP_S").ok().and_then(|v| v.trim().parse::<f64>().ok()).unwrap_or(120.0);
    (s > 0.0).then(|| Duration::from_secs_f64(s))
}

/// True for the status lines of an operating point (`"op"`, `"optran"`, `"op: ..."`), or none yet.
fn op_status(status: &str) -> bool {
    let t = status.trim().to_ascii_lowercase();
    t.is_empty() || t.starts_with("op")
}

/// An analysis card whose run ngspice reports as "op" from start to end (no progress of its own).
fn has_slow_status_card(line: &str) -> bool {
    let t = line.trim_start().to_ascii_lowercase();
    [".noise", ".sens", ".pz", ".tf", ".disto"].iter().any(|c| t.starts_with(c) && t[c.len()..].starts_with(|ch: char| ch.is_whitespace()))
}

/// The transient percentage in an ngspice status line (`"tran: 37.2%"`); None for other analyses and the
/// operating point.
fn tran_percent(status: &str) -> Option<f64> {
    if !status.trim_start().to_ascii_lowercase().starts_with("tran") {
        return None;
    }
    status.rsplit(':').next().and_then(|t| t.trim().trim_end_matches('%').trim().parse::<f64>().ok()).filter(|p| (0.0..=100.0).contains(p))
}

pub fn progress() -> Progress {
    let status = shared().status.lock().map(|s| s.clone()).unwrap_or_default();
    let percent = status.rsplit(':').next().and_then(|t| t.trim().trim_end_matches('%').trim().parse::<f64>().ok()).filter(|p| (0.0..=100.0).contains(p));
    let elapsed_ms = STARTED.lock().ok().and_then(|s| *s).map(|t| t.elapsed().as_millis() as u64).unwrap_or(0);
    let busy = ACTIVE.load(Ordering::SeqCst);
    if !busy && pool::remote_runs() > 0 {
        // only worker processes are running (a parameter step's other values)
        let status = pool::remote_status();
        let percent = status.rsplit(':').next().and_then(|t| t.trim().trim_end_matches('%').trim().parse::<f64>().ok()).filter(|p| (0.0..=100.0).contains(p));
        // the size the worker reports, projected with the caller's budget (RV1-2)
        let (points, vectors, b) = pool::remote_memory();
        let memory = budget::memory_with(points, vectors, tran_percent(&status).map(|p| p / 100.0), b);
        return Progress { busy: true, queued: QUEUED.load(Ordering::SeqCst), status, percent, elapsed_ms, prep: None, memory };
    }
    // before ngspice reports a transient percentage: the preparation step (the operating point once ngspice says "op")
    let pr = if percent.is_some() && tran_percent(&status).is_some() {
        None
    } else {
        prep::get().map(|p| if busy && op_status(&status) && !status.trim().is_empty() { prep::Prep { step: prep::STEPS, label: "finding the operating point".into(), done: 0, total: 0, ..p } } else { p })
    };
    // a preparation shows as busy before ngspice itself starts (finding the vendor models, writing the netlist)
    let busy_any = busy || pr.is_some();
    let memory = if busy { budget::memory(POINTS.load(Ordering::Relaxed), VECTORS.load(Ordering::Relaxed), tran_percent(&status).map(|p| p / 100.0)) } else { None };
    Progress { busy: busy_any, queued: QUEUED.load(Ordering::SeqCst), status: if busy { status } else { String::new() }, percent: if busy { percent } else { None }, elapsed_ms: if busy { elapsed_ms } else { pr.as_ref().map(|p| p.step_ms).unwrap_or(0) }, prep: pr, memory }
}

/// OpenMP threads ngspice may use for its device evaluation (`set num_threads`; BSIM3 / BSIM4 / B4SOI / HiSIM
/// devices only, the rest of ngspice is serial). 0 = never set: ngspice's own default of 2.
static OMP_WANT: AtomicUsize = AtomicUsize::new(0);
static OMP_SET: AtomicUsize = AtomicUsize::new(0);

/// Set ngspice's OpenMP thread count (clamped to 1..=64) for the circuits loaded from now on. Applies to this
/// process's ngspice; a build without OpenMP ignores the variable.
pub fn set_omp_threads(n: usize) {
    OMP_WANT.store(n.clamp(1, 64), Ordering::Relaxed);
}

/// The OpenMP thread count asked for (0 = ngspice's default, 2).
pub fn omp_threads() -> usize {
    OMP_WANT.load(Ordering::Relaxed)
}

/// Ask the run in flight to stop (it returns `NG_CANCELLED`), and with it every [`scoped`] job started before now,
/// also one still waiting for its turn or preparing its deck. False when nothing is running.
pub fn cancel() -> bool {
    CANCEL_ALL.fetch_add(1, Ordering::SeqCst);
    let remote = pool::cancel_remote();
    let scoped = SCOPES.load(Ordering::SeqCst) > 0;
    if ACTIVE.load(Ordering::SeqCst) {
        CANCEL.store(true, Ordering::SeqCst);
        true
    } else {
        remote || scoped
    }
}

/// This process's ngspice did not stop when told to (an operating point that does not converge never checks the stop
/// flag). It keeps its thread until the process ends, and anything sent to it hangs: from then on runs go to a new
/// worker process, or are refused when there is none. It used to look cancelled, and the next Simulate hung for good.
static STUCK: AtomicBool = AtomicBool::new(false);

/// STUCK because ngspice answered "cannot recover and awaits to be reset or detached" (see [`retire_if_dead`]), not
/// because a run would not stop.
static FATAL: AtomicBool = AtomicBool::new(false);

/// ngspice called its exit handler while loading the last deck (a netlist it could not even parse: an undefined
/// parameter in a subcircuit header, the raw 74HC00 text). Sometimes it goes on working afterwards (a run that fails
/// calls the handler too), sometimes it is dead: every command is then refused with "cannot recover and awaits to be
/// reset or detached", and commands sent to it killed the process (0xC0000374 heap corruption, 0xC0000005) in about half
/// of the attempts, the converted retry of a model whose raw text failed. The next load therefore sends nothing before
/// the deck itself and looks at the answer. Loading the deck itself can crash it too (the KiCad LM2596_03's converted
/// retry, 0xC0000005 in ngSpice_Circ), so [`run_ngspice`] sends its runs to a worker process while this is set, when
/// there is a worker command (the CLI and the desktop app set one).
static SUSPECT: AtomicBool = AtomicBool::new(false);

/// Did the answer of the load that followed an exit-handler call say the library is dead? (The same words appear in the
/// output of the failing deck itself, and the library often goes on working after that: only the next load tells.) `ngSpice_Reset` does not bring it back (ngspice 47: the next command is an
/// access violation, or the refusal stays), so this process's ngspice is given up like one that cannot be stopped
/// ([`STUCK`]): [`run_ngspice`] sends the run to a worker process (replaced after it answers), and with no worker a clear
/// error says what to do.
fn retire_if_dead(out: &[String]) -> bool {
    let dead = out.iter().any(|l| l.contains("cannot recover and awaits to be reset"));
    if dead {
        FATAL.store(true, Ordering::SeqCst);
        STUCK.store(true, Ordering::SeqCst);
    }
    dead
}

/// `run_local` for [`run_ngspice`]: a run that found this process's ngspice dead goes to a worker.
fn or_worker(r: Result<NgWaves, NgError>, netlist: &str, analysis: Option<&str>) -> Result<NgWaves, NgError> {
    match r {
        Err(e) if e.code == "NG_FATAL" => pool::try_remote_forced(netlist, analysis).unwrap_or_else(|| Err(stuck_err())),
        r => r,
    }
}

/// True when this process's ngspice is stuck in a run it could not stop (see [`STUCK`]): one processor core stays busy
/// until the process ends. The desktop app can show it.
pub fn is_stuck() -> bool {
    STUCK.load(Ordering::SeqCst)
}

/// Set in a worker process: its stuck ngspice ends with the worker, right after it answers.
static IN_WORKER: AtomicBool = AtomicBool::new(false);

/// What to tell the user about a stuck ngspice: what happened, and the choice.
fn stuck_note() -> &'static str {
    if IN_WORKER.load(Ordering::SeqCst) {
        "ngspice could not stop this operating point. Its worker process ends now, which frees the processor core it was using."
    } else {
        if pool::has_worker() {
            "ngspice could not stop this operating point (it never checks the stop button), so it keeps one processor core busy until you close the program. Simulate still works, in a separate process. To free the core, save your circuit and restart the program."
        } else {
            "ngspice could not stop this operating point (it never checks the stop button), so it keeps one processor core busy until you close the program, and it cannot run another simulation meanwhile. Save your circuit and restart the program."
        }
    }
}

/// [`STUCK`] as an error, for callers that need this process's ngspice.
fn stuck_err() -> NgError {
    if FATAL.load(Ordering::SeqCst) {
        return err(
            "NG_RUN",
            "ngspice stopped after a fatal error in an earlier netlist (it cannot recover) and cannot run another in this process.",
            "Restart the program to simulate again (save first). The model or circuit whose text ngspice could not read is named in the earlier error.",
        );
    }
    err(
        "NG_RUN",
        "ngspice is still busy with a run it could not stop, so it cannot start another in this process.",
        "Restart the program to free it (save first). An operating point that does not converge is the usual cause: check the part values.",
    )
}

// ---------- cancelling one job among several ----------

/// Bumped by [`cancel`]: a [`scoped`] job started before the bump is cancelled.
static CANCEL_ALL: AtomicU64 = AtomicU64::new(0);
/// [`scoped`] jobs going on right now.
static SCOPES: AtomicUsize = AtomicUsize::new(0);
/// Groups cancelled with [`cancel_group`], newest last. Ids are never reused by a well-behaved caller; the list only
/// has to outlive the runs still in flight.
static CANCELLED_GROUPS: Mutex<Vec<u64>> = Mutex::new(Vec::new());
const CANCELLED_KEPT: usize = 64;

thread_local! {
    /// This thread's job: (its group, [`CANCEL_ALL`] when it started).
    static SCOPE: std::cell::Cell<Option<(Option<u64>, u64)>> = const { std::cell::Cell::new(None) };
}

/// Run `f`, one job of the program (a Simulate, one value of a parameter step), so that a later [`cancel`] or
/// [`cancel_group`] stops it wherever it is: in ngspice, in a worker, waiting for its turn, or between its automatic
/// retries. Without a scope only the run in flight can be stopped, and a queued one goes on to run after Cancel.
/// `group`: the jobs that stand or fall together (the values of one parameter step).
pub fn scoped<R>(group: Option<u64>, f: impl FnOnce() -> R) -> R {
    struct Leave(Option<(Option<u64>, u64)>);
    impl Drop for Leave {
        fn drop(&mut self) {
            SCOPE.with(|s| s.set(self.0));
            SCOPES.fetch_sub(1, Ordering::SeqCst);
        }
    }
    SCOPES.fetch_add(1, Ordering::SeqCst);
    let _leave = Leave(SCOPE.with(|s| s.replace(Some((group, CANCEL_ALL.load(Ordering::SeqCst))))));
    f()
}

/// Stop the [`scoped`] jobs of `group` and only those: the other values of a parameter step whose one value failed.
/// Later jobs of the group are refused too. True when one of them had a run going.
pub fn cancel_group(group: u64) -> bool {
    {
        let mut g = CANCELLED_GROUPS.lock().unwrap_or_else(|e| e.into_inner());
        if !g.contains(&group) {
            g.push(group);
        }
        let n = g.len();
        if n > CANCELLED_KEPT {
            g.drain(..n - CANCELLED_KEPT);
        }
    }
    let remote = pool::cancel_group(group);
    let local = *ACTIVE_GROUP.lock().unwrap_or_else(|e| e.into_inner()) == Some(group);
    remote || local
}

/// Has this thread's job been cancelled? (False outside [`scoped`].)
pub fn job_cancelled() -> bool {
    let Some((group, at)) = SCOPE.with(|s| s.get()) else { return false };
    CANCEL_ALL.load(Ordering::SeqCst) != at || group.is_some_and(|g| CANCELLED_GROUPS.lock().unwrap_or_else(|e| e.into_inner()).contains(&g))
}

/// This thread's job's group.
pub(crate) fn job_group() -> Option<u64> {
    SCOPE.with(|s| s.get()).and_then(|(g, _)| g)
}

thread_local! {
    /// Set by [`in_fresh_workers`] on this thread.
    static FRESH: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Run `f` with every [`run_ngspice`] it makes on this thread in a new worker process of its own, closed after the
/// run: a clean ngspice. For a retry after a failed run: after a vendor deck failed at a fine step (the LM5116 buck at
/// 40 ns, its raw deck, converted deck and convergence aids), this process's ngspice no longer loaded the same converted
/// deck at 2 us ("Undefined parameter [l]"), while a fresh process ran it. Without a worker command (a library
/// caller that set none) the runs go the usual way.
pub fn in_fresh_workers<R>(f: impl FnOnce() -> R) -> R {
    struct Leave(bool);
    impl Drop for Leave {
        fn drop(&mut self) {
            FRESH.with(|c| c.set(self.0));
        }
    }
    let _leave = Leave(FRESH.with(|c| c.replace(true)));
    f()
}

fn cancelled_err() -> NgError {
    err("NG_CANCELLED", "Simulation cancelled.", "Press Simulate to run it again.")
}

// ---------- errors ----------

#[derive(Debug, Clone)]
pub struct NgError {
    /// Short machine code: NG_DLL_MISSING, NG_DLL_LOAD, NG_SYMBOL, NG_INIT, NG_NETLIST, NG_COMMAND,
    /// NG_RUN, NG_TIMEOUT, NG_NO_VECTOR.
    pub code: &'static str,
    /// One direct sentence naming the thing.
    pub message: String,
    /// One short action.
    pub fix: String,
    /// ngspice stderr lines that explain the failure (may be empty).
    pub log: Vec<String>,
}

impl std::fmt::Display for NgError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {} {}", self.code, self.message, self.fix)?;
        for l in self.log.iter().take(8) {
            write!(f, "\n  ngspice: {l}")?;
        }
        Ok(())
    }
}
impl std::error::Error for NgError {}

fn err(code: &'static str, message: impl Into<String>, fix: impl Into<String>) -> NgError {
    NgError { code, message: message.into(), fix: fix.into(), log: vec![] }
}

// ---------- FFI types (sharedspice.h) ----------

#[repr(C)]
struct NgComplex {
    re: f64,
    im: f64,
}

#[repr(C)]
struct VectorInfo {
    v_name: *mut c_char,
    v_type: c_int,
    v_flags: i16,
    v_realdata: *mut f64,
    v_compdata: *mut NgComplex,
    v_length: c_int,
}

#[repr(C)]
struct VecValues {
    name: *mut c_char,
    creal: f64,
    cimag: f64,
    is_scale: bool,
    is_complex: bool,
}

#[repr(C)]
struct VecValuesAll {
    veccount: c_int,
    vecindex: c_int,
    vecsa: *mut *mut VecValues,
}

#[repr(C)]
struct VecInfo {
    number: c_int,
    vecname: *mut c_char,
    is_real: bool,
    pdvec: *mut c_void,
    pdvecscale: *mut c_void,
}

#[repr(C)]
struct VecInfoAll {
    name: *mut c_char,
    title: *mut c_char,
    date: *mut c_char,
    type_: *mut c_char,
    veccount: c_int,
    vecs: *mut *mut VecInfo,
}

type SendChar = unsafe extern "C" fn(*mut c_char, c_int, *mut c_void) -> c_int;
type SendStat = unsafe extern "C" fn(*mut c_char, c_int, *mut c_void) -> c_int;
type ControlledExit = unsafe extern "C" fn(c_int, bool, bool, c_int, *mut c_void) -> c_int;
type SendData = unsafe extern "C" fn(*mut VecValuesAll, c_int, c_int, *mut c_void) -> c_int;
type SendInitData = unsafe extern "C" fn(*mut VecInfoAll, c_int, *mut c_void) -> c_int;
type BgThreadRunning = unsafe extern "C" fn(bool, c_int, *mut c_void) -> c_int;

type FnInit = unsafe extern "C" fn(
    Option<SendChar>,
    Option<SendStat>,
    Option<ControlledExit>,
    Option<SendData>,
    Option<SendInitData>,
    Option<BgThreadRunning>,
    *mut c_void,
) -> c_int;
type FnCommand = unsafe extern "C" fn(*mut c_char) -> c_int;
type FnCirc = unsafe extern "C" fn(*mut *mut c_char) -> c_int;
type FnRunning = unsafe extern "C" fn() -> bool;
type FnGetVecInfo = unsafe extern "C" fn(*mut c_char) -> *mut VectorInfo;
type FnCurPlot = unsafe extern "C" fn() -> *mut c_char;
type FnAllVecs = unsafe extern "C" fn(*mut c_char) -> *mut *mut c_char;

// ---------- shared callback state ----------

/// One streamed simulation point from ngspice's SendData callback (`bg_run` and `run`).
#[derive(Debug, Clone)]
pub struct DataPoint {
    /// Index of the point in the current plot.
    pub index: usize,
    /// (vector name, real, imag) for every vector of the plot.
    pub values: Vec<(String, f64, f64)>,
}

#[derive(Default)]
struct Shared {
    out: Mutex<Vec<String>>,
    status: Mutex<String>,
    running: Mutex<bool>,
    cv: Condvar,
    data_tx: Mutex<Option<Sender<DataPoint>>>,
    exited: Mutex<Option<i32>>,
}

fn shared() -> &'static Shared {
    static S: OnceLock<Shared> = OnceLock::new();
    S.get_or_init(Shared::default)
}

unsafe fn cstr(p: *const c_char) -> String {
    if p.is_null() {
        String::new()
    } else {
        CStr::from_ptr(p).to_string_lossy().into_owned()
    }
}

unsafe extern "C" fn cb_send_char(s: *mut c_char, _id: c_int, _u: *mut c_void) -> c_int {
    let line = cstr(s);
    if std::env::var_os("BSPICE_NGSPICE_ECHO").is_some() {
        eprintln!("[ngspice] {line}");
    }
    if let Ok(mut o) = shared().out.lock() {
        if o.len() > 20000 {
            o.drain(..10000);
        }
        o.push(line);
    }
    0
}

unsafe extern "C" fn cb_send_stat(s: *mut c_char, _id: c_int, _u: *mut c_void) -> c_int {
    if let Ok(mut st) = shared().status.lock() {
        *st = cstr(s);
    }
    0
}

unsafe extern "C" fn cb_exit(status: c_int, _imm: bool, _quit: bool, _id: c_int, _u: *mut c_void) -> c_int {
    if let Ok(mut e) = shared().exited.lock() {
        *e = Some(status);
    }
    0
}

/// The points of the run in flight as they come (ngspice's SendData), for the desktop app's plot of the run so far.
/// Off (the default) it costs one relaxed load per point.
pub mod live {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Mutex;

    /// One accepted point. `fresh`: the first point of a plot (a new run); `names` are the vectors as the result names
    /// them (`V(OUT)`, `I(V1)`) with their unit, `values` their real parts in the same order; `scale` is the index of
    /// the scale vector and `tran` true when that is `time`.
    pub struct Point<'a> {
        pub fresh: bool,
        pub names: &'a [(String, String)],
        pub scale: Option<usize>,
        pub tran: bool,
        pub values: &'a [f64],
    }
    pub type Sink = Box<dyn FnMut(&Point) + Send>;

    pub(crate) static ON: AtomicBool = AtomicBool::new(false);
    struct State {
        sink: Sink,
        names: Vec<(String, String)>,
        scale: Option<usize>,
        tran: bool,
        values: Vec<f64>,
    }
    static SINK: Mutex<Option<State>> = Mutex::new(None);

    /// Send every accepted point to `sink` from now on (None: stop). Replaces an earlier sink.
    pub fn set(sink: Option<Sink>) {
        let mut g = SINK.lock().unwrap_or_else(|e| e.into_inner());
        ON.store(sink.is_some(), Ordering::Release);
        *g = sink.map(|sink| State { sink, names: vec![], scale: None, tran: false, values: vec![] });
    }

    pub(crate) unsafe fn feed(a: &super::VecValuesAll) {
        let mut g = SINK.lock().unwrap_or_else(|e| e.into_inner());
        let Some(s) = g.as_mut() else { return };
        let n = a.veccount.max(0) as usize;
        let fresh = a.vecindex <= 0 || s.names.len() != n;
        if fresh {
            s.names.clear();
            s.scale = None;
            s.tran = false;
            for i in 0..n {
                let v = *a.vecsa.add(i);
                let raw = if v.is_null() { String::new() } else { super::cstr((*v).name) };
                if !v.is_null() && (*v).is_scale && s.scale.is_none() {
                    s.scale = Some(i);
                    s.tran = raw.eq_ignore_ascii_case("time");
                }
                s.names.push(super::normalise_vec_name(&raw));
            }
        }
        s.values.clear();
        for i in 0..n {
            let v = *a.vecsa.add(i);
            s.values.push(if v.is_null() { f64::NAN } else { (*v).creal });
        }
        let State { sink, names, scale, tran, values } = s;
        let p = Point { fresh, names, scale: *scale, tran: *tran, values };
        // a panic must not cross into ngspice's C thread
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| sink(&p)));
    }
}

/// Points of the run in flight so far and the vectors it saves (with its scale), from ngspice's SendData: what
/// [`budget`] projects the result's size from.
static POINTS: AtomicU64 = AtomicU64::new(0);
static VECTORS: AtomicU64 = AtomicU64::new(0);

/// The memory budget of a transient in this process's ngspice (the CLI's and MCP's D03 budget, `bs_cli::sim::budget`, for
/// circuits with vendor models). The points ngspice makes are not known before the run: it adds a point at every
/// switching edge, so the mains flyback example made 5.16 million points where its stop / maximum step is 90,000.
/// From 3 % of the run on, the points so far over the share of the run done give the result's size, and a run heading
/// over the limit stops at once (`NG_MEMORY`) instead of taking the memory. Set per calling thread; a run sent to a worker
/// process (pool.rs) takes it with the job.
pub mod budget {
    use std::cell::RefCell;

    #[derive(Clone, Debug)]
    pub struct Budget {
        /// Bytes the run may hold.
        pub limit: f64,
        /// Bytes held per byte of result (the path's factor: ngspice's plot, the copy out, the output).
        pub factor: f64,
        /// Where the limit came from ("--max-memory", "80 % of the memory free now").
        pub from: String,
        /// The fix text of the error.
        pub advice: String,
    }

    thread_local! {
        static B: RefCell<Option<Budget>> = const { RefCell::new(None) };
    }
    /// The budget of the run in flight, for [`memory`] (progress() runs on another thread than the run).
    static RUNNING: std::sync::Mutex<Option<(f64, f64, String)>> = std::sync::Mutex::new(None);

    pub(crate) fn set_running(b: Option<&Budget>) {
        *RUNNING.lock().unwrap_or_else(|e| e.into_inner()) = b.map(|b| (b.limit, b.factor, b.from.clone()));
    }

    /// The size of the transient in flight, for the app's run notice: the points so far, the signals, and from
    /// [`FROM`] of the run on the points the whole run makes at this rate, its result and the memory that takes on this
    /// path, with the limit it is held to (when the run has a budget).
    #[derive(Debug, Clone, serde::Serialize)]
    pub struct Memory {
        pub points: u64,
        /// signals saved (the time axis not counted)
        pub signals: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub projected_points: Option<f64>,
        /// bytes of the whole run's result (8 bytes a value, the time axis included)
        #[serde(skip_serializing_if = "Option::is_none")]
        pub projected_bytes: Option<f64>,
        /// bytes of memory the whole run takes on this path (`projected_bytes` x the budget's factor)
        #[serde(skip_serializing_if = "Option::is_none")]
        pub projected_need: Option<f64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub limit: Option<f64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub limit_from: Option<String>,
    }

    /// [`Memory`] for `points` of `vectors` vectors (the scale included) at `frac` of the run; None before the first point.
    pub fn memory(points: u64, vectors: u64, frac: Option<f64>) -> Option<Memory> {
        memory_with(points, vectors, frac, RUNNING.lock().unwrap_or_else(|e| e.into_inner()).clone())
    }

    /// [`memory`] with the budget `b` (limit, factor, where from) instead of the run in flight's.
    pub(crate) fn memory_with(points: u64, vectors: u64, frac: Option<f64>, b: Option<(f64, f64, String)>) -> Option<Memory> {
        if points == 0 || vectors == 0 {
            return None;
        }
        let total = frac.filter(|f| *f >= FROM && *f <= 1.0 && points >= 1000).map(|f| points as f64 / f);
        let bytes = total.map(|t| t * vectors as f64 * 8.0);
        Some(Memory {
            points,
            signals: vectors - 1,
            projected_points: total,
            projected_bytes: bytes,
            projected_need: bytes.zip(b.as_ref()).map(|(x, b)| x * b.1),
            limit: b.as_ref().map(|b| b.0),
            limit_from: b.map(|b| b.2),
        })
    }

    /// Run `f` with the budget `b` on this thread's ngspice runs.
    pub fn with<T>(b: Budget, f: impl FnOnce() -> T) -> T {
        struct Reset(Option<Budget>);
        impl Drop for Reset {
            fn drop(&mut self) {
                let old = self.0.take();
                B.with(|x| *x.borrow_mut() = old);
            }
        }
        let _r = Reset(B.with(|x| x.borrow_mut().replace(b)));
        f()
    }

    pub(crate) fn current() -> Option<Budget> {
        B.with(|x| x.borrow().clone())
    }

    thread_local! {
        static CAP: std::cell::Cell<Option<u64>> = const { std::cell::Cell::new(None) };
    }
    /// Run `f` with every transient this thread's ngspice makes in it stopped once it has made more than `points` points
    /// (`NG_POINTS`, not a final error): for a helper run whose caller only wants it when it stays that short (the
    /// settling power-up of bs_models::accurate, which gives a switching circuit up at 5,000 points anyway). A run sent
    /// to a worker process (pool.rs) takes the cap with the job.
    pub fn with_max_points<T>(points: u64, f: impl FnOnce() -> T) -> T {
        struct Reset(Option<u64>);
        impl Drop for Reset {
            fn drop(&mut self) {
                CAP.with(|c| c.set(self.0));
            }
        }
        let _r = Reset(CAP.with(|c| c.replace(Some(points))));
        f()
    }

    pub(crate) fn max_points() -> Option<u64> {
        CAP.with(|c| c.get())
    }

    /// The share of the run from which the projection is trusted.
    pub const FROM: f64 = 0.03;

    /// A count of points as the app writes it (ui/src/panels/analysis/runMemory.ts `fmtCount`): "445,511", "1.8 million"
    /// from 1e6 up. The stop box said "445511 points" and "1.76e6 points" under a warning that said "35,262" and "2.0
    /// million" (HN10).
    pub fn count(n: f64) -> String {
        if !n.is_finite() {
            return format!("{n}");
        }
        if n >= 1e6 {
            return format!("{:.1} million", n / 1e6);
        }
        let digits = format!("{:.0}", n.round().abs());
        let mut out = String::new();
        for (i, c) in digits.chars().enumerate() {
            if i > 0 && (digits.len() - i) % 3 == 0 {
                out.push(',');
            }
            out.push(c);
        }
        if n.round() < 0.0 {
            out.insert(0, '-');
        }
        out
    }

    /// "2.7 GB", "240 MB".
    pub fn bytes(b: f64) -> String {
        if b >= 1e9 {
            format!("{:.1} GB", b / 1e9)
        } else {
            format!("{:.0} MB", (b / 1e6).max(1.0))
        }
    }

    /// The error text when `points` (of `vectors` vectors, the scale included) at `frac` of the run project over the
    /// budget, else None.
    pub fn over(b: &Budget, points: u64, vectors: u64, frac: f64) -> Option<String> {
        if !(frac >= FROM && frac < 1.0) || points < 1000 || vectors == 0 {
            return None;
        }
        let total = points as f64 / frac;
        let result = total * vectors as f64 * 8.0;
        let need = result * b.factor;
        (need > b.limit).then(|| {
            format!(
                "ngspice stopped this transient at {:.0} % of the way: it has made {} points so far, so at the rate so far the whole run makes {} points of {} signals ({} of results, {} of memory). The limit is {} ({}). ngspice adds a point at every switching edge, so the run makes far more points than its stop time over its maximum step, and a switching circuit makes more points per step once its start-up is over, so the whole run can be larger still.",
                frac * 100.0,
                count(points as f64),
                count(total),
                vectors.saturating_sub(1),
                bytes(result),
                bytes(need),
                bytes(b.limit),
                b.from
            )
        })
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn a_run_heading_over_the_limit_is_named_from_three_percent_on() {
            let b = Budget { limit: 4e9, factor: 3.0, from: "--max-memory".into(), advice: "x".into() };
            // the mains flyback at 3 %: 154,800 points of 92 vectors make 5.16e6 points, 3.8 GB of results, 11.4 GB
            let m = over(&b, 154_800, 92, 0.03).expect("over");
            assert!(m.contains("made 154,800 points so far") && m.contains("5.2 million points of 91 signals") && m.contains("3.8 GB of results") && m.contains("11.4 GB of memory") && m.contains("4.0 GB (--max-memory)"), "{m}");
            // beta F20: the average so far is no promise (the flyback stopped at 25 % with "about 1.76e6 points" and makes 4.95e6)
            assert!(m.contains("at the rate so far the whole run makes 5.2 million") && m.contains("can be larger still") && !m.contains("about"), "{m}");
            assert!(over(&b, 154_800, 92, 0.02).is_none(), "before 3 % of the run");
            assert!(over(&b, 900, 92, 0.5).is_none(), "a handful of points");
            assert!(over(&Budget { limit: 2e10, ..b.clone() }, 154_800, 92, 0.03).is_none(), "within the limit");
        }

        /// HN10: the app's number style, as runMemory.ts fmtCount (`toLocaleString('en-US')`, "x.x million").
        #[test]
        fn counts_are_written_as_the_app_writes_them() {
            for (n, t) in [(0.0, "0"), (999.0, "999"), (1000.0, "1,000"), (35_262.0, "35,262"), (445_511.0, "445,511"), (999_999.0, "999,999"), (1e6, "1.0 million"), (1.76e6, "1.8 million"), (4.95e6, "5.0 million"), (2.5e9, "2500.0 million")] {
                assert_eq!(count(n), t, "{n}");
            }
        }

        #[test]
        fn the_run_notice_gets_the_projection_from_three_percent_on() {
            assert!(memory(0, 92, Some(0.5)).is_none(), "no point yet");
            let m = memory(154_800, 92, Some(0.02)).expect("points so far");
            assert_eq!((m.points, m.signals, m.projected_points), (154_800, 91, None), "before 3 % only the points so far");
            set_running(Some(&Budget { limit: 4e9, factor: 3.0, from: "80 % of the memory free now".into(), advice: String::new() }));
            let m = memory(154_800, 92, Some(0.03)).expect("at 3 %");
            set_running(None);
            let t = m.projected_points.unwrap();
            assert!((t - 5.16e6).abs() < 1.0, "{t}");
            assert!((m.projected_bytes.unwrap() - 5.16e6 * 92.0 * 8.0).abs() < 1e3);
            assert!((m.projected_need.unwrap() - 3.0 * 5.16e6 * 92.0 * 8.0).abs() < 1e3);
            assert_eq!((m.limit, m.limit_from.as_deref()), (Some(4e9), Some("80 % of the memory free now")));
            assert!(memory(154_800, 92, Some(0.03)).unwrap().limit.is_none(), "no budget, no limit");
        }
    }
}

unsafe extern "C" fn cb_send_data(all: *mut VecValuesAll, _count: c_int, _id: c_int, _u: *mut c_void) -> c_int {
    if !all.is_null() {
        let a = &*all;
        POINTS.store(a.vecindex.max(0) as u64 + 1, Ordering::Relaxed);
        VECTORS.store(a.veccount.max(0) as u64, Ordering::Relaxed);
    }
    if live::ON.load(Ordering::Relaxed) && !all.is_null() {
        live::feed(&*all);
    }
    let Ok(guard) = shared().data_tx.lock() else { return 0 };
    let Some(tx) = guard.as_ref() else { return 0 };
    if all.is_null() {
        return 0;
    }
    let a = &*all;
    let mut values = Vec::with_capacity(a.veccount.max(0) as usize);
    for i in 0..a.veccount.max(0) as usize {
        let v = *a.vecsa.add(i);
        if v.is_null() {
            continue;
        }
        let v = &*v;
        values.push((cstr(v.name), v.creal, v.cimag));
    }
    let _ = tx.send(DataPoint { index: a.vecindex.max(0) as usize, values });
    0
}

unsafe extern "C" fn cb_init_data(_all: *mut VecInfoAll, _id: c_int, _u: *mut c_void) -> c_int {
    0
}

unsafe extern "C" fn cb_bg_running(noruns: bool, _id: c_int, _u: *mut c_void) -> c_int {
    // noruns == true: background thread stopped
    let s = shared();
    if let Ok(mut r) = s.running.lock() {
        *r = !noruns;
    }
    s.cv.notify_all();
    0
}

// ---------- library ----------

pub struct NgSpice {
    _lib: Library,
    path: PathBuf,
    command: FnCommand,
    circ: FnCirc,
    running: FnRunning,
    get_vec: FnGetVecInfo,
    cur_plot: FnCurPlot,
    all_vecs: FnAllVecs,
    lock: Mutex<()>,
}

// The function pointers are plain C entry points; ngspice's own calls are serialised by `lock`.
unsafe impl Send for NgSpice {}
unsafe impl Sync for NgSpice {}

/// The loaded library. Only a successful load is kept: a failure (DLL not installed yet, wrong path passed once)
/// is retried by the next call, so installing ngspice while the app runs works without a restart.
static INSTANCE: OnceLock<NgSpice> = OnceLock::new();
static LOAD_LOCK: Mutex<()> = Mutex::new(());

#[cfg(windows)]
const DLL_NAME: &str = "ngspice.dll";
#[cfg(target_os = "macos")]
const DLL_NAME: &str = "libngspice.dylib";
#[cfg(all(unix, not(target_os = "macos")))]
const DLL_NAME: &str = "libngspice.so";

/// The fix of an ngspice library that is missing or does not load (E_NGSPICE_MISSING), for one system: `os` is
/// `std::env::consts::OS` ("windows", "macos"; any other is Linux). `code`: NG_DLL_MISSING, NG_DLL_LOAD, NG_SYMBOL or
/// NG_INIT. One source for the CLI, the MCP server and the app.
pub fn fix_for(code: &str, os: &str) -> &'static str {
    match (os, code) {
        ("windows", "NG_DLL_LOAD") => "Check that libomp140.x86_64.dll is next to ngspice.dll, or reinstall BetterSPICE (source checkout: scripts/fetch-ngspice.ps1 -Force).",
        ("windows", "NG_SYMBOL") => "Use the ngspice shared-library package (ngspice-47_dll_64.7z), not the console ngspice.exe.",
        ("windows", _) => "Reinstall BetterSPICE, or set BSPICE_NGSPICE to ngspice.dll or its folder (source checkout: scripts/fetch-ngspice.ps1).",
        ("macos", "NG_DLL_LOAD") => "Reinstall BetterSPICE. The library must be built for this Mac and validly signed (codesign -v).",
        ("macos", "NG_SYMBOL") => "Use ngspice built as a shared library (--with-ngshared), or reinstall BetterSPICE.",
        ("macos", _) => "Reinstall BetterSPICE, or set BSPICE_NGSPICE to libngspice.dylib or its folder.",
        (_, "NG_DLL_LOAD") => "Check it is the 64-bit libngspice.so for this system (ldd lists what it lacks), or reinstall BetterSPICE.",
        (_, "NG_SYMBOL") => "Use ngspice built as a shared library (--with-ngshared), or reinstall BetterSPICE.",
        _ => "Reinstall BetterSPICE, install your distribution's libngspice0, or set BSPICE_NGSPICE to libngspice.so or its folder.",
    }
}

/// [`fix_for`] a missing library, on this system: the hint shown wherever ngspice is not found.
pub fn missing_fix() -> &'static str {
    fix_for("NG_DLL_MISSING", std::env::consts::OS)
}

/// The ngspice library: the first of [`library_places`] that is a file.
pub fn find_library() -> Option<PathBuf> {
    library_places().into_iter().find(|p| p.is_file())
}

/// Every place the ngspice library is loaded from, in order. A fixed list of absolute paths: the working folder is
/// never one of them, and neither is any folder above the program (a circuit opened from a folder runs with that folder
/// as the working folder, and the folders above a program are not part of its install).
/// 1. `$BSPICE_NGSPICE`, an absolute path: the library itself, or the folder holding it. Empty or relative is ignored.
/// 2. The program's folder: the library next to the program, or in its `vendor/ngspice/bin` (the Windows install).
/// 3. Linux packages (deb, AppImage): `<exe dir>/../lib/BetterSPICE/vendor/ngspice/bin`. The Mac app:
///    `Contents/Resources/vendor/ngspice/bin`.
/// 4. A source checkout's `vendor/ngspice/bin` (scripts/fetch-ngspice.ps1): for a program in the checkout's own
///    `target` folder, and in debug builds (tests with CARGO_TARGET_DIR elsewhere) the checkout this crate was built from.
/// 5. Linux: the system's `libngspice.so.0` (distro package).
pub fn library_places() -> Vec<PathBuf> {
    places(std::env::var_os("BSPICE_NGSPICE").map(PathBuf::from), std::env::current_exe().ok().as_deref())
}

/// `vendor/ngspice/bin` below an install folder or a source checkout.
fn vendor_bin(root: &Path) -> PathBuf {
    root.join("vendor").join("ngspice").join("bin")
}

/// [`library_places`] for a given `BSPICE_NGSPICE` value and program path.
fn places(env: Option<PathBuf>, exe: Option<&Path>) -> Vec<PathBuf> {
    let mut v = vec![];
    if let Some(p) = env.filter(|p| p.is_absolute()) {
        v.push(p.join(DLL_NAME));
        v.insert(0, p);
    }
    if let Some(dir) = exe.filter(|e| e.is_absolute()).and_then(Path::parent) {
        v.push(dir.join(DLL_NAME));
        v.push(vendor_bin(dir).join(DLL_NAME));
        // Linux bundles: /usr/bin/betterspice + /usr/lib/BetterSPICE/vendor/ngspice/bin (deb, AppImage)
        #[cfg(all(unix, not(target_os = "macos")))]
        v.push(vendor_bin(&dir.join("..").join("lib").join("BetterSPICE")).join(DLL_NAME));
        // the Mac app: BetterSPICE.app/Contents/MacOS/betterspice + Contents/Resources/vendor/ngspice/bin
        #[cfg(target_os = "macos")]
        v.push(vendor_bin(&dir.join("..").join("Resources")).join(DLL_NAME));
        if let Some(root) = checkout_of_target(dir) {
            v.push(vendor_bin(&root).join(DLL_NAME));
        }
    }
    // tests and debug builds: the checkout this crate was compiled from (not in release builds, which ship)
    #[cfg(debug_assertions)]
    if let Some(root) = Path::new(env!("CARGO_MANIFEST_DIR")).parent().and_then(Path::parent) {
        v.push(vendor_bin(root).join(DLL_NAME));
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    for c in ["/usr/lib/x86_64-linux-gnu/libngspice.so.0", "/usr/lib/aarch64-linux-gnu/libngspice.so.0", "/usr/lib64/libngspice.so.0", "/usr/lib/libngspice.so.0", "/usr/local/lib/libngspice.so"] {
        v.push(PathBuf::from(c));
    }
    v
}

/// The source checkout of a program built into its `target` folder: `dir` is `<checkout>/target/<profile>`, its
/// `deps`, or one more level (`target/<triple>/<profile>`, the tier runner's `target/pinned/<stamp>`), and
/// `<checkout>/Cargo.toml` exists. None for any other folder, so an installed program never reaches this.
fn checkout_of_target(dir: &Path) -> Option<PathBuf> {
    let target = dir.ancestors().skip(1).take(3).find(|a| a.file_name().is_some_and(|n| n == "target"))?;
    let root = target.parent()?;
    root.join("Cargo.toml").is_file().then(|| root.to_path_buf())
}

/// `codemodel` commands for the XSPICE code models next to the library (`<dll dir>/lib/ngspice/*.cm`) when the
/// spinit ngspice read does not load them: the shipped spinit names the folder it was unpacked to on the build machine
/// (scripts/fetch-ngspice.ps1 writes absolute paths), which does not exist on another computer, and a Linux build's
/// spinit names its compile-time prefix. Empty when every `codemodel` path in spinit exists.
fn codemodel_fallback(dll: &Path) -> Vec<String> {
    let Some(dir) = dll.parent() else { return vec![] };
    let spinit = std::env::var_os("SPICE_LIB_DIR").map(PathBuf::from).unwrap_or_else(|| dir.join("share").join("ngspice")).join("scripts").join("spinit");
    let named: Vec<PathBuf> = std::fs::read_to_string(&spinit)
        .unwrap_or_default()
        .lines()
        .filter_map(|l| l.trim().strip_prefix("codemodel").map(|r| PathBuf::from(r.trim())))
        .collect();
    if !named.is_empty() && named.iter().all(|p| p.is_file()) {
        return vec![];
    }
    let cm = dir.join("lib").join("ngspice");
    let mut v: Vec<String> = std::fs::read_dir(&cm)
        .map(|rd| rd.filter_map(|e| e.ok().map(|e| e.path())).filter(|p| p.extension().is_some_and(|x| x == "cm")).map(|p| format!("codemodel {}", no_spaces(&p).replace('\\', "/"))).collect())
        .unwrap_or_default();
    // spice2poly first, as in ngspice's own spinit (the others do not depend on it, but keep the order stable)
    v.sort_by_key(|c| (!c.ends_with("spice2poly.cm"), c.clone()));
    v
}

/// A path ngspice's command line can take: it splits words at spaces and keeps quotes as part of the name, so a folder
/// with a space (`C:\Users\Jane Doe\...`, an install folder the user chose) is passed in its Windows short (8.3) form.
/// Unchanged when it has no space or no short form exists.
fn no_spaces(p: &Path) -> String {
    let s = p.display().to_string();
    if !s.contains(' ') {
        return s;
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        #[link(name = "kernel32")]
        extern "system" {
            fn GetShortPathNameW(long: *const u16, short: *mut u16, len: u32) -> u32;
        }
        let wide: Vec<u16> = p.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
        let mut buf = vec![0u16; 1024];
        let n = unsafe { GetShortPathNameW(wide.as_ptr(), buf.as_mut_ptr(), buf.len() as u32) } as usize;
        if n > 0 && n < buf.len() {
            let short = String::from_utf16_lossy(&buf[..n]);
            if !short.contains(' ') {
                return short;
            }
        }
    }
    s
}

/// `\\?\C:\x` -> `C:\x` and `\\?\UNC\srv\share\x` -> `\\srv\share\x` (canonicalize on Windows returns verbatim
/// paths, which LOAD_WITH_ALTERED_SEARCH_PATH and some loaders dislike; a DLL on a network share kept the prefix).
fn strip_verbatim(p: PathBuf) -> PathBuf {
    let s = p.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    match s.strip_prefix(r"\\?\") {
        Some(rest) => PathBuf::from(rest),
        None => p,
    }
}

/// While alive, the process's standard output handle is its standard error handle (Windows; nothing elsewhere).
/// Held while ngspice.dll loads and initialises (see [`NgSpice::get`]).
struct StdoutToStderr {
    #[cfg(windows)]
    saved: *mut std::ffi::c_void,
}

#[cfg(windows)]
mod stdhandle {
    pub const STD_OUTPUT_HANDLE: u32 = -11i32 as u32;
    pub const STD_ERROR_HANDLE: u32 = -12i32 as u32;
    #[link(name = "kernel32")]
    extern "system" {
        pub fn GetStdHandle(which: u32) -> *mut std::ffi::c_void;
        pub fn SetStdHandle(which: u32, h: *mut std::ffi::c_void) -> i32;
    }
}

impl StdoutToStderr {
    fn new() -> Self {
        #[cfg(windows)]
        unsafe {
            let saved = stdhandle::GetStdHandle(stdhandle::STD_OUTPUT_HANDLE);
            stdhandle::SetStdHandle(stdhandle::STD_OUTPUT_HANDLE, stdhandle::GetStdHandle(stdhandle::STD_ERROR_HANDLE));
            StdoutToStderr { saved }
        }
        #[cfg(not(windows))]
        StdoutToStderr {}
    }
}

impl Drop for StdoutToStderr {
    fn drop(&mut self) {
        #[cfg(windows)]
        unsafe {
            stdhandle::SetStdHandle(stdhandle::STD_OUTPUT_HANDLE, self.saved);
        }
    }
}

impl NgSpice {
    /// Load and initialise ngspice once per process. `dll`: explicit path, else [`find_library`].
    /// Later calls return the same instance (the `dll` argument is then ignored).
    pub fn get(dll: Option<&Path>) -> Result<&'static NgSpice, NgError> {
        if let Some(ng) = INSTANCE.get() {
            return Ok(ng);
        }
        // one thread loads and initialises (ngSpice_Init must run once per process); the others wait here
        let _guard = LOAD_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(ng) = INSTANCE.get() {
            return Ok(ng);
        }
        let path = match dll.map(|p| p.to_path_buf()).or_else(find_library) {
            Some(p) => p,
            None => {
                return Err(err(
                    "NG_DLL_MISSING",
                    format!("{DLL_NAME} was not found (looked in $BSPICE_NGSPICE, next to the program and in its vendor/ngspice/bin)."),
                    missing_fix(),
                ))
            }
        };
        let ng = {
            // HJ3: the DLL and its XSPICE code models carry their own C runtime, whose stdout is the process's stdout
            // handle at load time. Their printf output (XSPICE "WARNING: Convergence problems at node ...") then
            // went into `bspice mcp`'s JSON-RPC stream and `bspice app`'s JSON. Loaded with stdout pointing at
            // stderr, that output goes to stderr; Rust's own stdout is restored right after.
            let _g = StdoutToStderr::new();
            unsafe { Self::load(path) }?
        };
        Ok(INSTANCE.get_or_init(|| ng))
    }

    unsafe fn load(path: PathBuf) -> Result<NgSpice, NgError> {
        // Code models and spinit: SPICE_LIB_DIR = <dll dir>/share/ngspice when present.
        if std::env::var_os("SPICE_LIB_DIR").is_none() {
            if let Some(dir) = path.parent() {
                let share = dir.join("share").join("ngspice");
                if share.is_dir() {
                    std::env::set_var("SPICE_LIB_DIR", &share);
                }
            }
        }
        let path = std::fs::canonicalize(&path).map(strip_verbatim).unwrap_or(path);
        // Windows: resolve libomp140.x86_64.dll etc. from the DLL's own folder.
        #[cfg(windows)]
        let loaded = libloading::os::windows::Library::load_with_flags(&path, libloading::os::windows::LOAD_WITH_ALTERED_SEARCH_PATH).map(Library::from);
        #[cfg(not(windows))]
        let loaded = Library::new(&path);
        let lib = loaded.map_err(|e| {
            err(
                "NG_DLL_LOAD",
                format!("Cannot load {}: {e}.", path.display()),
                fix_for("NG_DLL_LOAD", std::env::consts::OS),
            )
        })?;
        macro_rules! sym {
            ($t:ty, $name:literal) => {{
                let s: libloading::Symbol<$t> = lib.get(concat!($name, "\0").as_bytes()).map_err(|e| {
                    err(
                        "NG_SYMBOL",
                        format!("{} has no entry point {}: {e}.", path.display(), $name),
                        fix_for("NG_SYMBOL", std::env::consts::OS),
                    )
                })?;
                *s
            }};
        }
        // ngspice's own C runtime opens "Assertion failed" message boxes on the user's screen: silence them (crtquiet.rs)
        if let Some(dir) = path.parent() {
            crtquiet::quiet_folder(dir);
        }
        let init: FnInit = sym!(FnInit, "ngSpice_Init");
        let command: FnCommand = sym!(FnCommand, "ngSpice_Command");
        let circ: FnCirc = sym!(FnCirc, "ngSpice_Circ");
        let running: FnRunning = sym!(FnRunning, "ngSpice_running");
        let get_vec: FnGetVecInfo = sym!(FnGetVecInfo, "ngGet_Vec_Info");
        let cur_plot: FnCurPlot = sym!(FnCurPlot, "ngSpice_CurPlot");
        let all_vecs: FnAllVecs = sym!(FnAllVecs, "ngSpice_AllVecs");
        let _ = shared();
        // ngspice_Init runs `.spiceinit` / `spice.rc` from the working folder, and `spinit` from there when SPICE_LIB_DIR
        // has none, and a circuit opened by double click runs with its own folder as the working folder: a file lying
        // next to it could run any command (`shell`). The folder changes only when there is such a file, since other
        // threads may be reading relative paths.
        let back = std::env::current_dir().ok().filter(|d| [".spiceinit", "spice.rc", "spinit"].iter().any(|f| d.join(f).exists()));
        if back.is_some() {
            if let Some(dir) = path.parent() {
                let _ = std::env::set_current_dir(dir);
            }
        }
        let rc = init(
            Some(cb_send_char),
            Some(cb_send_stat),
            Some(cb_exit),
            Some(cb_send_data),
            Some(cb_init_data),
            Some(cb_bg_running),
            std::ptr::null_mut(),
        );
        if let Some(d) = back {
            let _ = std::env::set_current_dir(d);
        }
        if rc != 0 {
            return Err(err("NG_INIT", format!("ngSpice_Init in {} returned {rc}.", path.display()), fix_for("NG_INIT", std::env::consts::OS)));
        }
        let ng = NgSpice { _lib: lib, path, command, circ, running, get_vec, cur_plot, all_vecs, lock: Mutex::new(()) };
        // XSPICE code models the spinit could not load (installed copy on another computer, Linux build)
        for c in codemodel_fallback(&ng.path) {
            let _ = ng.raw_command(&c);
        }
        // LTspice + PSpice compatibility for vendor models.
        let _ = ng.raw_command("set ngbehavior=ltpsa");
        // the XSPICE code models are loaded now: their runtimes get the same treatment
        if let Some(dir) = ng.path.parent() {
            crtquiet::quiet_folder(dir);
        }
        let _ = crtquiet::take();
        Ok(ng)
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Exclusive access to the simulator until the session is dropped. The OpenMP thread count asked for with
    /// [`set_omp_threads`] is applied here (ngspice reads `num_threads` when the next circuit is set up).
    pub fn session(&'static self) -> Session {
        let guard = self.lock.lock().unwrap_or_else(|p| p.into_inner());
        let want = OMP_WANT.load(Ordering::Relaxed);
        if want != 0 && OMP_SET.load(Ordering::Relaxed) != want {
            let _ = self.raw_command(&format!("set num_threads={want}"));
            OMP_SET.store(want, Ordering::Relaxed);
        }
        Session { ng: self, _guard: guard }
    }

    fn raw_command(&self, cmd: &str) -> Result<(), NgError> {
        let c = CString::new(cmd).map_err(|_| err("NG_COMMAND", format!("ngspice command contains a NUL byte: {cmd:?}."), "Remove the NUL character."))?;
        let rc = unsafe { (self.command)(c.as_ptr() as *mut c_char) };
        if rc != 0 {
            return Err(err("NG_COMMAND", format!("ngspice command `{cmd}` failed (code {rc})."), "Check the command syntax in the ngspice manual."));
        }
        Ok(())
    }
}

/// Exclusive handle on the simulator (see [`NgSpice::session`]).
pub struct Session {
    ng: &'static NgSpice,
    _guard: MutexGuard<'static, ()>,
}

/// Lines of ngspice output that indicate a real error.
/// Every captured ngspice output line of the failing command, prefixes removed, blank lines dropped:
/// kept whole in `NgError::log` so a Diag can quote the real cause verbatim.
fn full_log(lines: &[String]) -> Vec<String> {
    lines
        .iter()
        .map(|l| l.trim_start_matches("stderr ").trim_start_matches("stdout ").trim_end().to_string())
        .filter(|l| !l.trim().is_empty())
        .collect()
}

/// The error lines, each with the reason ngspice prints on the following line(s) after a bare
/// "Error on line N :" / "Error:" header, so the message never ends at the header.
fn error_reasons(lines: &[String]) -> Vec<String> {
    let all = full_log(lines);
    let errs = error_lines(lines);
    let mut out = vec![];
    for e in errs {
        let mut msg = e.clone();
        let low = e.trim().to_ascii_lowercase();
        let header_only = low.starts_with("error on line") || low.trim_end_matches(':').trim() == "error" || low.ends_with(':');
        if header_only {
            if let Some(k) = all.iter().position(|l| l.trim() == e.trim()) {
                let tail: Vec<String> = all.iter().skip(k + 1).take(2).map(|l| l.trim().to_string()).collect();
                if !tail.is_empty() {
                    msg = format!("{} {}", e.trim(), tail.join(" "));
                }
            }
        }
        if !out.contains(&msg) {
            out.push(msg);
        }
    }
    out
}

fn error_lines(lines: &[String]) -> Vec<String> {
    // "Warning: singular matrix" is a step on the way when ngspice then reports a finished stepping run: the operating
    // point exists (1N754, EDZV6_2B and other zener cards with NBV < 1 at most bias points); a run that gives up says so in other lines
    let recovered = lines.iter().any(|l| l.to_ascii_lowercase().contains("stepping completed"));
    lines
        .iter()
        .filter(|l| !(recovered && l.to_ascii_lowercase().contains("warning: singular matrix")))
        .map(|l| l.trim_start_matches("stderr ").trim_start_matches("stdout ").to_string())
        .filter(|l| {
            let lower = l.to_ascii_lowercase();
            let hit = lower.starts_with("error")
                || lower.contains(" error")
                || lower.contains("fatal")
                || lower.contains("unknown model")
                || lower.contains("could not find")
                || lower.contains("timestep too small")
                || lower.contains("singular matrix")
                || lower.contains("no convergence")
                || lower.contains("simulation(s) aborted")
                || lower.contains("analysis failed")
                || lower.contains("iteration limit reached");
            // ngspice echoes the deck's title as "Circuit: <title>": a title like "op-amp error amp" is not an error
            hit && !lower.starts_with("circuit:") && !lower.starts_with("title:") && !lower.contains("no error") && !lower.contains("errors: 0")
        })
        .collect()
}

/// `.control` blocks and the like in the decks of circuit and model files stay out of ngspice unless this is on:
/// only `bspice ngspice <file>` and `bspice verify-vendor` run decks their user wrote or the suite's own library.
static DECK_SCRIPTS: AtomicBool = AtomicBool::new(false);
/// How many deck lines the last [`Session::load_netlist`] left out ([`without_scripts`]), for the run's warning.
static LEFT_OUT: AtomicUsize = AtomicUsize::new(0);

/// Let the decks of this process run ngspice scripts and `.include` files (the user's own deck on the command line).
pub fn allow_deck_scripts(on: bool) {
    DECK_SCRIPTS.store(on, Ordering::SeqCst);
}

/// A deck as Simulate gives it to ngspice: the lines [`Session::load_netlist`] leaves out of circuit and model file
/// decks are comments. A netlist written for the user (File > Export SPICE netlist, `bspice export-spice`) goes through
/// this, so it is the deck Simulate runs and nothing more.
pub fn without_deck_scripts(deck: &str) -> String {
    let lines: Vec<&str> = deck.lines().collect();
    let mut out = without_scripts(&lines).0.join("\n");
    if deck.ends_with('\n') {
        out.push('\n');
    }
    out
}

/// Does the deck, after its title line, have an element card at the top level? An operating point of a deck without one
/// is an access violation inside ngspice ("There are no vectors currently active"), which ends the whole program: Verify
/// on an empty circuit closed the app. A card that reads a file counts: its elements are not in this text, and only a deck
/// allowed to read files still has one ([`without_scripts`] leaves it out of the others; `bspice ngspice` on a deck that
/// `.include`s its whole circuit was refused).
fn has_element(lines: &[String]) -> bool {
    let mut depth = 0usize;
    for l in lines.iter().skip(1) {
        let t = l.trim_start();
        let low = t.get(..7).map(str::to_ascii_lowercase).unwrap_or_default();
        if low == ".subckt" {
            depth += 1;
        } else if t.get(..5).is_some_and(|h| h.eq_ignore_ascii_case(".ends")) {
            depth = depth.saturating_sub(1);
        } else if depth == 0 && !t.is_empty() && (!t.starts_with(['*', '.', '+', ';']) || reads_file(t)) {
            return true;
        }
    }
    false
}

/// `.include` / `.inc` / `.lib <file>`: ngspice matches these as prefixes of the first word, in any case.
fn reads_file(line: &str) -> bool {
    let low = line.trim_start().to_ascii_lowercase();
    let first = low.split_whitespace().next().unwrap_or("");
    first.starts_with(".inc") || (first.starts_with(".lib") && low.split_whitespace().count() >= 2)
}

/// The deck with every line that makes ngspice do anything but simulate turned into a comment, and how many there
/// were. A deck is built from a circuit file and vendor model files, which come from other people, and ngspice runs
/// whatever a `.control` block says: `shell`, `source`, `write`, a DLL through `d_cosim`. Left out: `.control` ...
/// `.endc`, `*#` command lines, a first line `*ng_script`, `.include` / `.inc` / `.lib <file>` (they bring in lines
/// nobody checked; bs-models inlines the definitions it needs), and the XSPICE code models that load or start other
/// programs (`d_cosim`, `d_process`, on any line of the card). ngspice matches these as prefixes of the first word, in
/// any case.
fn without_scripts<S: AsRef<str>>(lines: &[S]) -> (Vec<String>, usize) {
    let mut out = Vec::with_capacity(lines.len());
    let (mut block, mut n) = (false, 0);
    for (i, l) in lines.iter().enumerate() {
        let l = l.as_ref();
        let low = l.trim_start().to_ascii_lowercase();
        let first = low.split_whitespace().next().unwrap_or("");
        let script = if block {
            block = !first.starts_with(".endc");
            true
        } else if i == 0 {
            low.starts_with("*ng_script") // the title line: nothing else on it is a card
        } else if first.starts_with(".control") {
            block = true;
            true
        } else {
            l.starts_with("*#") || reads_file(l) || low.contains("d_cosim") || low.contains("d_process")
        };
        if script {
            n += 1;
            out.push(format!("* left out: {l}"));
        } else {
            out.push(l.to_string());
        }
    }
    (out, n)
}

impl Session {
    /// Drain the captured ngspice stdout/stderr lines (prefixed "stdout " / "stderr ").
    pub fn take_output(&mut self) -> Vec<String> {
        std::mem::take(&mut *shared().out.lock().unwrap())
    }

    /// Last status string ("tran 45%"...).
    pub fn status(&self) -> String {
        shared().status.lock().unwrap().clone()
    }

    /// Run an interpreter command (`run`, `bg_halt`, `alter R1=2k`, `set ...`).
    pub fn command(&mut self, cmd: &str) -> Result<(), NgError> {
        self.take_output();
        self.ng.raw_command(cmd)?;
        let out = self.take_output();
        let errs = error_reasons(&out);
        if !errs.is_empty() {
            return Err(NgError {
                code: "NG_COMMAND",
                message: format!("ngspice reported an error for `{cmd}`: {}", errs.join(" | ")),
                fix: "Check the command and the circuit (see the ngspice log lines).".into(),
                log: full_log(&out),
            });
        }
        Ok(())
    }

    /// Run an interpreter command and return everything ngspice printed (dev tools: `listing e`).
    pub fn command_output(&mut self, cmd: &str) -> Vec<String> {
        self.take_output();
        let _ = self.ng.raw_command(cmd);
        self.take_output()
    }

    /// Clear previous circuits and plots, then load a netlist (title line first, `.end` last).
    /// Errors name the failing netlist line where ngspice reports one.
    pub fn load_netlist<S: AsRef<str>>(&mut self, lines: &[S]) -> Result<(), NgError> {
        if STUCK.load(Ordering::SeqCst) {
            return Err(stuck_err());
        }
        // (after an exit-handler call in the last load: nothing is sent before the deck)
        let suspect = SUSPECT.swap(false, Ordering::SeqCst);
        if let Ok(mut e) = shared().exited.lock() {
            *e = None;
        }
        if !suspect {
            let _ = self.ng.raw_command("destroy all");
            let _ = self.ng.raw_command("remcirc");
        }
        self.take_output();
        let lines: Vec<String> = if DECK_SCRIPTS.load(Ordering::SeqCst) {
            LEFT_OUT.store(0, Ordering::SeqCst);
            lines.iter().map(|l| l.as_ref().to_string()).collect()
        } else {
            let (kept, n) = without_scripts(lines);
            LEFT_OUT.store(n, Ordering::SeqCst);
            kept
        };
        if !has_element(&lines) {
            return Err(err(
                "NG_NETLIST",
                "The deck has no circuit element outside a subcircuit, so there is nothing to simulate.",
                "Add parts to the circuit, or check that its parts have an ngspice export (the others are left out of the deck).",
            ));
        }
        let mut owned: Vec<CString> = Vec::with_capacity(lines.len() + 1);
        for (i, l) in lines.iter().enumerate() {
            owned.push(CString::new(l.as_str()).map_err(|_| {
                err("NG_NETLIST", format!("Netlist line {} contains a NUL byte.", i + 1), "Remove the NUL character from that line.")
            })?);
        }
        let has_end = lines.iter().any(|l| l.trim().eq_ignore_ascii_case(".end"));
        if !has_end {
            owned.push(CString::new(".end").unwrap());
        }
        let mut ptrs: Vec<*mut c_char> = owned.iter().map(|c| c.as_ptr() as *mut c_char).collect();
        ptrs.push(std::ptr::null_mut());
        let rc = unsafe { (self.ng.circ)(ptrs.as_mut_ptr()) };
        let out = self.take_output();
        let errs = error_reasons(&out);
        if suspect && retire_if_dead(&out) {
            return Err(NgError {
                code: "NG_FATAL",
                message: "ngspice stopped after a fatal error in an earlier netlist (it cannot recover).".into(),
                fix: "Restart the program to simulate again (save first).".into(),
                log: full_log(&out),
            });
        }
        // the handler ran in this load: the next one is sent nothing but its deck
        if shared().exited.lock().map(|mut e| e.take().is_some()).unwrap_or(false) {
            SUSPECT.store(true, Ordering::SeqCst);
        }
        if rc != 0 || !errs.is_empty() {
            return Err(NgError {
                code: "NG_NETLIST",
                message: format!(
                    "ngspice rejected the netlist ({} lines): {}",
                    lines.len(),
                    if errs.is_empty() { format!("ngSpice_Circ returned {rc}") } else { errs.join(" | ") }
                ),
                fix: "Fix the netlist line or model named in the message (vendor models run with ngbehavior=ltpsa).".into(),
                log: full_log(&out),
            });
        }
        Ok(())
    }

    /// Run the loaded analysis to completion in the foreground.
    pub fn run(&mut self) -> Result<(), NgError> {
        self.take_output();
        self.ng.raw_command("run")?;
        self.check_run_output()
    }

    fn check_run_output(&mut self) -> Result<(), NgError> {
        let out = self.take_output();
        let asserts = crtquiet::take();
        if !asserts.is_empty() {
            return Err(NgError {
                code: "NG_RUN",
                message: format!("ngspice stopped on an internal check: {}", asserts.join(" | ")),
                fix: "A device model drove ngspice outside what it handles. Check the vendor model named in the netlist, or simulate with the built-in engine.".into(),
                log: full_log(&out),
            });
        }
        let errs = error_reasons(&out);
        if !errs.is_empty() {
            return Err(NgError {
                code: "NG_RUN",
                message: format!("ngspice simulation failed: {}", errs.join(" | ")),
                fix: "Check the device or node named in the message. Try a smaller max step or .options gmin / reltol.".into(),
                log: full_log(&out),
            });
        }
        Ok(())
    }

    /// Start the analysis in ngspice's background thread. Use [`Session::subscribe`] to stream points.
    pub fn bg_run(&mut self) -> Result<(), NgError> {
        self.take_output();
        *shared().running.lock().unwrap() = true;
        self.ng.raw_command("bg_run")
    }

    pub fn halt(&mut self) -> Result<(), NgError> {
        self.ng.raw_command("bg_halt")
    }

    pub fn resume(&mut self) -> Result<(), NgError> {
        *shared().running.lock().unwrap() = true;
        self.ng.raw_command("bg_resume")
    }

    pub fn is_running(&self) -> bool {
        unsafe { (self.ng.running)() }
    }

    /// Wait until the background run ends. `Err(NG_TIMEOUT)` after `timeout`, `Err(NG_RUN)` on simulation errors.
    pub fn wait(&mut self, timeout: Duration) -> Result<(), NgError> {
        let t0 = Instant::now();
        let s = shared();
        let mut r = s.running.lock().unwrap();
        while *r || unsafe { (self.ng.running)() } {
            let left = timeout.checked_sub(t0.elapsed()).ok_or_else(|| {
                err("NG_TIMEOUT", format!("ngspice background run still going after {:.1} s.", timeout.as_secs_f64()), "Halt it with halt(), or reduce the stop time.")
            })?;
            r = s.cv.wait_timeout(r, left.min(Duration::from_millis(50))).unwrap().0;
        }
        drop(r);
        self.check_run_output()
    }

    /// Stream every accepted point from now on (SendData callback). Replaces a previous subscriber.
    pub fn subscribe(&mut self) -> Receiver<DataPoint> {
        let (tx, rx) = channel();
        *shared().data_tx.lock().unwrap() = Some(tx);
        rx
    }

    pub fn unsubscribe(&mut self) {
        *shared().data_tx.lock().unwrap() = None;
    }

    /// Name of the current plot ("tran1", "ac1", "op1").
    pub fn current_plot(&self) -> String {
        unsafe { cstr((self.ng.cur_plot)()) }
    }

    /// Vector names of a plot (current plot if `None`).
    pub fn vector_names(&self, plot: Option<&str>) -> Vec<String> {
        let p = CString::new(plot.map(|s| s.to_string()).unwrap_or_else(|| self.current_plot())).unwrap_or_default();
        let mut out = vec![];
        unsafe {
            let arr = (self.ng.all_vecs)(p.as_ptr() as *mut c_char);
            if arr.is_null() {
                return out;
            }
            let mut i = 0;
            loop {
                let s = *arr.add(i);
                if s.is_null() {
                    break;
                }
                out.push(cstr(s));
                i += 1;
            }
        }
        out
    }

    /// Real data of a vector (`time`, `v(out)`, `i(v1)`, `tran1.v(out)`). Complex vectors return magnitude.
    pub fn vector(&self, name: &str) -> Result<Vec<f64>, NgError> {
        self.vector_complex(name).map(|v| v.into_iter().map(|(re, im)| if im == 0.0 { re } else { (re * re + im * im).sqrt() }).collect())
    }

    /// (re, im) pairs of a vector; real vectors have im = 0.
    /// A vector's real parts and, for a complex vector, its imaginary parts, copied once each.
    fn vector_parts(&self, name: &str) -> Result<(Vec<f64>, Option<Vec<f64>>), NgError> {
        let c = CString::new(name).map_err(|_| err("NG_NO_VECTOR", "Vector name contains a NUL byte.", "Use a plain vector name like v(out)."))?;
        unsafe {
            let vi = (self.ng.get_vec)(c.as_ptr() as *mut c_char);
            if vi.is_null() {
                return self.vector_complex(name).map(|d| (d.iter().map(|x| x.0).collect(), Some(d.iter().map(|x| x.1).collect())));
            }
            let v = &*vi;
            let n = v.v_length.max(0) as usize;
            if !v.v_realdata.is_null() {
                return Ok((std::slice::from_raw_parts(v.v_realdata, n).to_vec(), None));
            }
            if !v.v_compdata.is_null() {
                let z = std::slice::from_raw_parts(v.v_compdata, n);
                return Ok((z.iter().map(|z| z.re).collect(), Some(z.iter().map(|z| z.im).collect())));
            }
            Ok((vec![], None))
        }
    }

    pub fn vector_complex(&self, name: &str) -> Result<Vec<(f64, f64)>, NgError> {
        let c = CString::new(name).map_err(|_| err("NG_NO_VECTOR", "Vector name contains a NUL byte.", "Use a plain vector name like v(out)."))?;
        unsafe {
            let vi = (self.ng.get_vec)(c.as_ptr() as *mut c_char);
            if vi.is_null() {
                let names = self.vector_names(None);
                return Err(err(
                    "NG_NO_VECTOR",
                    format!("ngspice has no vector `{name}` in plot {} (vectors: {}).", self.current_plot(), names.join(", ")),
                    "Use one of the listed names. Node voltages are v(<node>), source currents i(<vsource>).",
                ));
            }
            let v = &*vi;
            let n = v.v_length.max(0) as usize;
            let mut out = Vec::with_capacity(n);
            if !v.v_realdata.is_null() {
                for i in 0..n {
                    out.push((*v.v_realdata.add(i), 0.0));
                }
            } else if !v.v_compdata.is_null() {
                for i in 0..n {
                    let z = &*v.v_compdata.add(i);
                    out.push((z.re, z.im));
                }
            }
            Ok(out)
        }
    }
}

/// One result vector of an ngspice run.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct NgSeries {
    /// Normalised name: node voltages `V(OUT)`, branch currents `I(V1)`, others as ngspice names them
    /// (upper case). ngspice lower-cases all names, so compare case-insensitively.
    pub name: String,
    /// The raw ngspice vector name (`out`, `v1#branch`).
    pub raw: String,
    /// "V", "A" or "" (unknown).
    pub unit: String,
    /// Real part (or the value of a real vector).
    #[serde(serialize_with = "bs_cols::ser", deserialize_with = "bs_cols::de")]
    pub values: Vec<f64>,
    /// Imaginary part, only for complex (AC) vectors.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub imag: Option<Vec<f64>>,
}

/// Every vector of an ngspice analysis as plain arrays.
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
pub struct NgWaves {
    /// "op", "tran", "ac", "dc" (from the plot name).
    pub analysis: String,
    /// The ngspice plot name ("tran1").
    pub plot: String,
    /// Scale vector name: "time", "frequency", "v-sweep"..., empty for op.
    pub x_name: String,
    /// Scale values (time / frequency / swept value); empty for op.
    #[serde(serialize_with = "bs_cols::ser", deserialize_with = "bs_cols::de")]
    pub x: Vec<f64>,
    pub series: Vec<NgSeries>,
    /// ngspice warning lines from the run (verbatim).
    pub warnings: Vec<String>,
}

impl NgWaves {
    /// Find a series by normalised or raw name, case-insensitive (`V(out)`, `out`, `I(V1)`, `v1#branch`).
    pub fn get(&self, name: &str) -> Option<&NgSeries> {
        self.series.iter().find(|s| s.name.eq_ignore_ascii_case(name) || s.raw.eq_ignore_ascii_case(name))
    }

    /// `serde_json::to_value(&self)`, with the columns moved (not copied) into an open `bs_cols::Scope`: the same
    /// value and markers, but a run of gigabytes is held once. With no scope it is `to_value`.
    pub fn into_value(mut self) -> serde_json::Value {
        if !bs_cols::active() {
            return serde_json::to_value(&self).unwrap_or(serde_json::Value::Null);
        }
        let x = bs_cols::put(std::mem::take(&mut self.x));
        let cols: Vec<Result<usize, Vec<f64>>> = self.series.iter_mut().map(|s| bs_cols::put(std::mem::take(&mut s.values))).collect();
        let mut v = serde_json::to_value(&self).unwrap_or(serde_json::Value::Null);
        let mark = |c: Result<usize, Vec<f64>>| match c {
            Ok(k) => bs_cols::marker(k),
            Err(short) => serde_json::to_value(short).unwrap_or(serde_json::Value::Null),
        };
        v["x"] = mark(x);
        if let Some(series) = v.get_mut("series").and_then(|s| s.as_array_mut()) {
            for (s, c) in series.iter_mut().zip(cols) {
                s["values"] = mark(c);
            }
        }
        v
    }

    /// `serde_json::from_value`, moving each marked column out of the open `bs_cols::Scope` instead of copying it. A
    /// marker met more than once (a series copied under a second name) is copied for all but its last use.
    pub fn from_value_moving(mut v: serde_json::Value) -> Result<NgWaves, serde_json::Error> {
        use serde::de::Error;
        // (series index or None for x, marker), the marked places emptied so the rest deserialises as usual
        let mut slots: Vec<(Option<usize>, usize)> = vec![];
        if let Some(k) = v.get("x").and_then(bs_cols::marker_of) {
            slots.push((None, k));
            v["x"] = serde_json::json!([]);
        }
        if let Some(series) = v.get_mut("series").and_then(|s| s.as_array_mut()) {
            for (i, s) in series.iter_mut().enumerate() {
                if let Some(k) = s.get("values").and_then(bs_cols::marker_of) {
                    slots.push((Some(i), k));
                    s["values"] = serde_json::json!([]);
                }
            }
        }
        let mut w: NgWaves = serde_json::from_value(v)?;
        for (n, &(at, k)) in slots.iter().enumerate() {
            let again = slots[n + 1..].iter().any(|&(_, j)| j == k);
            let col = if again { bs_cols::get(k) } else { bs_cols::take(k) }.ok_or_else(|| serde_json::Error::custom(format!("column {k} is not in the open store")))?;
            match at {
                None => w.x = col,
                Some(i) => w.series[i].values = col,
            }
        }
        Ok(w)
    }
}

#[cfg(test)]
mod moving_tests {
    use super::*;

    fn waves() -> NgWaves {
        let col = |a: f64| (0..80).map(|i| a * i as f64).collect::<Vec<f64>>();
        NgWaves {
            analysis: "tran".into(),
            plot: "tran1".into(),
            x_name: "time".into(),
            x: col(1e-6),
            series: vec![
                NgSeries { name: "V(A)".into(), raw: "a".into(), unit: "V".into(), values: col(2.0), imag: None },
                NgSeries { name: "V(B)".into(), raw: "b".into(), unit: "V".into(), values: vec![1.0, 2.0], imag: None },
            ],
            warnings: vec![],
        }
    }

    /// into_value gives what to_value gives (markers in a scope, plain arrays without), and from_value_moving reads
    /// it back, also with a series copied under a second name.
    #[test]
    fn moved_columns_read_back() {
        assert_eq!(waves().into_value(), serde_json::to_value(waves()).unwrap());
        let sc = bs_cols::Scope::open();
        let copied = serde_json::to_value(waves()).unwrap();
        let mut v = waves().into_value();
        assert_eq!(v, serde_json::json!({"analysis": "tran", "plot": "tran1", "x_name": "time", "x": {"$col": 2}, "series": [{"name": "V(A)", "raw": "a", "unit": "V", "values": {"$col": 3}}, {"name": "V(B)", "raw": "b", "unit": "V", "values": [1.0, 2.0]}], "warnings": []}));
        assert_eq!(copied["x"], serde_json::json!({"$col": 0}), "to_value numbers the same way");
        let mut a2 = v["series"][0].clone();
        a2["name"] = serde_json::json!("I(Q1.c)");
        v["series"].as_array_mut().unwrap().push(a2);
        let w = NgWaves::from_value_moving(v).unwrap();
        assert_eq!(w.x, waves().x);
        assert_eq!(w.series[0].values, waves().series[0].values);
        assert_eq!(w.series[2].values, waves().series[0].values);
        assert_eq!(w.series[1].values, vec![1.0, 2.0]);
        assert!(bs_cols::take(3).is_none(), "the column was moved out");
        drop(sc);
    }
}

/// Frees one vector of the current plot in ngspice (`unlet name`, measured: each 5-million-point vector gives its 40 MB
/// back at once; a quoted name is not found) once it is copied out. A name ngspice's command line cannot take as one
/// word is left for `destroy all`.
fn unlet_vector(s: &Session, raw: &str) {
    if raw.is_empty() || raw.chars().any(|c| c.is_whitespace() || "\"';`$&|<>".contains(c)) {
        return;
    }
    let _ = s.ng.raw_command(&format!("unlet {raw}"));
}

fn normalise_vec_name(raw: &str) -> (String, String) {
    let lower = raw.to_ascii_lowercase();
    if let Some(dev) = lower.strip_suffix("#branch") {
        return (format!("I({})", dev.to_ascii_uppercase()), "A".into());
    }
    // a saved device current (`.save @r1[i]`, `@d1[id]`): the element's current, named like a branch current
    if let Some(dev) = lower.strip_prefix('@').and_then(|s| s.strip_suffix("[i]").or_else(|| s.strip_suffix("[id]"))) {
        if !dev.contains('.') {
            return (format!("I({})", dev.to_ascii_uppercase()), "A".into());
        }
    }
    if lower.starts_with("i(") || lower.starts_with('@') {
        return (raw.to_ascii_uppercase(), "A".into());
    }
    if lower.starts_with("v(") {
        return (raw.to_ascii_uppercase(), "V".into());
    }
    (format!("V({})", raw.to_ascii_uppercase()), "V".into())
}

/// Log files ngspice's BSIM3 / BSIM4 model checks write into the working folder, which is the circuit's folder when the
/// app was started by a double click on it (`b3v32check.log`, `b3v3_1check.log`, `b4v6check.log`, `bsim4.out`).
fn is_model_log(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    ((n.starts_with("b3v") || n.starts_with("b4v")) && n.ends_with("check.log")) || (n.starts_with("bsim4") && n.ends_with(".out"))
}

/// Move the model-check logs a run left in the working folder (written since `since`) to `<temp>/bspice-ngspice-logs`.
/// The working folder itself is not changed (other threads read relative paths, and a run can take seconds). Errors are
/// ignored: a log left behind is only clutter.
pub fn tidy_model_logs(since: std::time::SystemTime) {
    let Ok(cwd) = std::env::current_dir() else { return };
    let Ok(rd) = std::fs::read_dir(&cwd) else { return };
    let to = std::env::temp_dir().join("bspice-ngspice-logs");
    // file times can be coarse (FAT: 2 s)
    let since = since.checked_sub(Duration::from_secs(2)).unwrap_or(since);
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if !is_model_log(&name) || !e.file_type().map(|t| t.is_file()).unwrap_or(false) {
            continue;
        }
        if e.metadata().and_then(|m| m.modified()).map(|t| t < since).unwrap_or(true) {
            continue;
        }
        let _ = std::fs::create_dir_all(&to);
        let dest = to.join(&name);
        let _ = std::fs::remove_file(&dest);
        if std::fs::rename(e.path(), &dest).is_err() && std::fs::copy(e.path(), &dest).is_ok() {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

/// Run a netlist given as one string and return **all** vectors of the resulting plot.
///
/// `analysis`: `None` when the netlist already holds its analysis card; otherwise a card such as
/// `".op"`, `".tran 1u 5m"`, `".ac dec 20 1 1meg"`, `".dc V1 0 5 0.1"`, inserted before `.end`
/// (any existing analysis cards are kept, ngspice then runs them all and the last plot is returned).
/// Errors carry ngspice's error text verbatim (`NgError::log`, first line also in `message`).
pub fn run_ngspice(netlist: &str, analysis: Option<&str>) -> Result<NgWaves, NgError> {
    if job_cancelled() {
        return Err(cancelled_err());
    }
    prep::step_if_active(3, "loading the netlist into ngspice");
    if FRESH.with(|c| c.get()) {
        if let Some(r) = pool::run_fresh(netlist, analysis) {
            return r;
        }
    }
    if STUCK.load(Ordering::SeqCst) {
        return pool::try_remote_forced(netlist, analysis).unwrap_or_else(|| Err(stuck_err()));
    }
    // the last deck loaded here called ngspice's exit handler ([`SUSPECT`]): the next deck loaded into the same ngspice
    // crashed the process while ngspice read it (0xC0000005 in ngSpice_Circ: the KiCad LM2596_03, whose raw text stops
    // with "Undefined parameter [ic]", took bspice down on its converted retry, and the desktop app with it). With a
    // worker command the run goes to a worker process, a clean ngspice, as long as this one stays suspect
    if SUSPECT.load(Ordering::SeqCst) && !IN_WORKER.load(Ordering::SeqCst) {
        if let Some(r) = pool::try_remote_forced(netlist, analysis) {
            return r;
        }
    }
    // this process's ngspice is idle, or frees up before its run has gone on for the grace period: run here; a
    // long run in it (another thread's): a worker process when the Threads setting allows one (pool.rs), else wait
    if !pool::enabled() {
        return or_worker(run_local(netlist, analysis), netlist, analysis);
    }
    struct Release;
    impl Drop for Release {
        fn drop(&mut self) {
            pool::release_local();
        }
    }
    if pool::claim_local(false) {
        let _r = Release;
        return or_worker(run_local(netlist, analysis), netlist, analysis);
    }
    if let Some(r) = pool::try_remote(netlist, analysis) {
        return r;
    }
    if !pool::claim_local(true) {
        return Err(cancelled_err());
    }
    let _r = Release;
    or_worker(run_local(netlist, analysis), netlist, analysis)
}

/// `run_ngspice` in this process's ngspice (waits for the session).
pub(crate) fn run_local(netlist: &str, analysis: Option<&str>) -> Result<NgWaves, NgError> {
    let ng = NgSpice::get(None)?;
    QUEUED.fetch_add(1, Ordering::SeqCst);
    let mut s = ng.session();
    QUEUED.fetch_sub(1, Ordering::SeqCst);
    // it waited for its turn: Cancel may have come meanwhile
    if job_cancelled() {
        return Err(cancelled_err());
    }
    // progress() reports this run until the guard drops (also on every early return)
    let began = std::time::SystemTime::now();
    struct Active(std::time::SystemTime);
    impl Drop for Active {
        fn drop(&mut self) {
            // BSIM3 / BSIM4 model checks write their log into the working folder (the circuit's folder, after a double
            // click): the ones this run wrote go to the temp folder
            tidy_model_logs(self.0);
            ACTIVE.store(false, Ordering::SeqCst);
            CANCEL.store(false, Ordering::SeqCst);
            budget::set_running(None);
            *ACTIVE_GROUP.lock().unwrap_or_else(|e| e.into_inner()) = None;
            if let Ok(mut t) = STARTED.lock() {
                *t = None;
            }
        }
    }
    CANCEL.store(false, Ordering::SeqCst);
    if let Ok(mut t) = STARTED.lock() {
        *t = Some(Instant::now());
    }
    if let Ok(mut st) = shared().status.lock() {
        st.clear();
    }
    *ACTIVE_GROUP.lock().unwrap_or_else(|e| e.into_inner()) = job_group();
    ACTIVE.store(true, Ordering::SeqCst);
    let _active = Active(began);
    let mut lines: Vec<String> = netlist.lines().map(|l| l.to_string()).collect();
    if let Some(card) = analysis {
        let card = card.trim();
        let card = if card.starts_with('.') { card.to_string() } else { format!(".{card}") };
        match lines.iter().rposition(|l| l.trim().eq_ignore_ascii_case(".end")) {
            Some(i) => lines.insert(i, card),
            None => lines.push(card),
        }
    }
    s.load_netlist(&lines)?;
    s.take_output();
    POINTS.store(0, Ordering::Relaxed);
    VECTORS.store(0, Ordering::Relaxed);
    let budget = budget::current();
    budget::set_running(budget.as_ref());
    let mut over_budget: Option<String> = None;
    let cap = budget::max_points();
    let mut over_cap = false;
    // background thread so progress() / cancel() work while it runs (a foreground `run` blocks the caller)
    *shared().running.lock().unwrap() = true;
    s.ng.raw_command("bg_run")?;
    let sh = shared();
    let stall = stall_limit();
    // the transient's last percentage and when it last moved: a run stuck at one point is stopped (NG_STALLED)
    let mut moved: (f64, Instant) = (-1.0, Instant::now());
    // an operating point has no percentage: the limit is on its whole length (`NG_OP_STALLED`)
    // (not for a deck with .noise and the like: ngspice reports "op" for the whole of those)
    let op_lim = if lines.iter().any(|l| has_slow_status_card(l)) { None } else { op_limit() };
    let mut op_since: Option<Instant> = None;
    loop {
        let still = *sh.running.lock().unwrap() || unsafe { (s.ng.running)() };
        if !still {
            break;
        }
        let (pct, in_op) = sh.status.lock().ok().map(|st| (tran_percent(&st), op_status(&st))).unwrap_or((None, false));
        if let Some(p) = pct {
            if p > moved.0 {
                moved = (p, Instant::now());
            }
        }
        let stalled = match (stall, pct) {
            (Some(lim), Some(p)) if p < 99.95 && moved.1.elapsed() > lim => Some((p, lim)),
            _ => None,
        };
        op_since = if in_op { Some(op_since.unwrap_or_else(Instant::now)) } else { None };
        let op_over = match (op_lim, op_since) {
            (Some(lim), Some(t)) if t.elapsed() > lim => Some(lim),
            _ => None,
        };
        if let (Some(b), Some(p)) = (&budget, pct) {
            over_budget = budget::over(b, POINTS.load(Ordering::Relaxed), VECTORS.load(Ordering::Relaxed), p / 100.0);
        }
        if let Some(n) = cap {
            over_cap = POINTS.load(Ordering::Relaxed) > n;
        }
        if CANCEL.load(Ordering::SeqCst) || job_cancelled() || stalled.is_some() || op_over.is_some() || over_budget.is_some() || over_cap {
            let _ = s.ng.raw_command("bg_halt");
            let t0 = Instant::now();
            while unsafe { (s.ng.running)() } && t0.elapsed() < Duration::from_secs(5) {
                std::thread::sleep(Duration::from_millis(20));
            }
            *sh.running.lock().unwrap() = false;
            let out = s.take_output();
            if unsafe { (s.ng.running)() } {
                STUCK.store(true, Ordering::SeqCst); // these commands would hang too
            } else {
                let _ = s.ng.raw_command("destroy all");
                let _ = s.ng.raw_command("remcirc");
            }
            let stuck = STUCK.load(Ordering::SeqCst);
            if let (Some(why), Some(b)) = (over_budget, &budget) {
                return Err(NgError { code: "NG_MEMORY", message: why, fix: b.advice.clone(), log: full_log(&out) });
            }
            if over_cap && !CANCEL.load(Ordering::SeqCst) && !job_cancelled() {
                return Err(NgError {
                    code: "NG_POINTS",
                    message: format!("the run was stopped after {} points (budget::with_max_points)", POINTS.load(Ordering::Relaxed)),
                    fix: String::new(),
                    log: full_log(&out),
                });
            }
            if let Some(lim) = op_over {
                let mut e = NgError {
                    code: "NG_OP_STALLED",
                    message: format!("ngspice has been working on the operating point for {:.0} s and has not found it: the circuit does not converge.", lim.as_secs_f64()),
                    fix: "Check the part values (a huge saturation current, a zero or enormous resistance, ideal sources in a loop) and the starting guess (.nodeset).".into(),
                    log: full_log(&out),
                };
                if stuck {
                    e.fix = format!("{} {}", e.fix, stuck_note());
                }
                return Err(e);
            }
            if let Some((p, lim)) = stalled {
                return Err(NgError {
                    code: "NG_STALLED",
                    message: format!("ngspice stopped advancing: the transient stayed at {p:.1} % for {:.0} s (timestep too small to get past a switching edge)", lim.as_secs_f64()),
                    fix: "Simulate retries with looser absolute tolerances. If it still stalls, smooth the edge (rise / fall time) or lower the maximum step.".into(),
                    log: full_log(&out),
                });
            }
            if stuck {
                return Err(err("NG_CANCELLED", "Simulation cancelled, but ngspice did not stop.", stuck_note()));
            }
            return Err(err("NG_CANCELLED", "Simulation cancelled.", "Press Simulate to run it again."));
        }
        let r = sh.running.lock().unwrap();
        let _ = sh.cv.wait_timeout(r, Duration::from_millis(50)).unwrap();
    }
    let out = s.take_output();
    let errs = error_reasons(&out);
    if !errs.is_empty() {
        return Err(NgError {
            code: "NG_RUN",
            message: format!("ngspice simulation failed: {}", errs.join(" | ")),
            fix: "Check the device or node named in the ngspice message. For transients try a smaller max step or .options method=gear.".into(),
            log: full_log(&out),
        });
    }
    let mut warnings: Vec<String> = out
        .iter()
        .map(|l| l.trim_start_matches("stderr ").trim_start_matches("stdout ").to_string())
        .filter(|l| l.to_ascii_lowercase().contains("warning"))
        .collect();
    let left_out = LEFT_OUT.load(Ordering::SeqCst);
    if left_out > 0 {
        warnings.push(format!("warning: {left_out} line(s) of the deck were left out: BetterSPICE does not run ngspice scripts (.control), .include cards or code models that start programs (d_cosim, d_process) from circuit and model files."));
    }
    let plot = s.current_plot();
    let names = s.vector_names(Some(&plot));
    if names.is_empty() {
        return Err(err(
            "NG_RUN",
            format!("ngspice produced no result vectors (plot `{plot}`). The netlist has no analysis card."),
            "Add .op, .tran, .ac or .dc to the netlist or pass the analysis argument.",
        ));
    }
    let lower_plot = plot.to_ascii_lowercase();
    let analysis = ["tran", "ac", "dc", "op", "noise", "tf"]
        .iter()
        .find(|a| lower_plot.starts_with(**a))
        .map(|a| a.to_string())
        .unwrap_or_else(|| lower_plot.trim_end_matches(|c: char| c.is_ascii_digit()).to_string());
    let scale = ["time", "frequency"]
        .iter()
        .map(|s| s.to_string())
        .find(|n| names.iter().any(|v| v.eq_ignore_ascii_case(n)))
        .or_else(|| names.iter().find(|v| v.to_ascii_lowercase().ends_with("-sweep")).cloned())
        .unwrap_or_default();
    let mut w = NgWaves { analysis, plot: plot.clone(), x_name: scale.clone(), warnings, ..Default::default() };
    if !scale.is_empty() {
        w.x = s.vector_complex(&format!("{plot}.{scale}"))?.into_iter().map(|(re, _)| re).collect();
    }
    let mut sorted = names.clone();
    sorted.sort();
    for raw in sorted {
        if raw.eq_ignore_ascii_case(&scale) {
            continue;
        }
        // real and imaginary parts straight into their vectors (no (re, im) pairs beside them: 16 bytes a point)
        let (values, imag) = s.vector_parts(&format!("{plot}.{raw}"))?;
        let complex = imag.as_ref().is_some_and(|im| im.iter().any(|x| *x != 0.0)) || w.analysis == "ac";
        let (name, unit) = normalise_vec_name(&raw);
        let imag = if complex { Some(imag.unwrap_or_else(|| vec![0.0; values.len()])) } else { None };
        w.series.push(NgSeries { name, raw: raw.clone(), unit, values, imag });
        // ngspice's own copy of the vector goes now, not with the plot after the last one: holding the plot until every
        // vector is copied out held a long run twice (the mains flyback example, 5.16 million points: 2 x 3.7 GB)
        unlet_vector(&s, &raw);
    }
    // the vectors are copied out: free ngspice's own plot now instead of at the next deck (a long run's plot is
    // gigabytes, and a headless session would otherwise hold the run twice)
    let _ = s.ng.raw_command("destroy all");
    Ok(w)
}

/// Convenience: load a netlist, run it in the foreground, return the requested vectors
/// (all vectors of the result plot when `vectors` is empty).
pub fn run_netlist(netlist: &str, vectors: &[&str]) -> Result<Vec<(String, Vec<f64>)>, NgError> {
    let ng = NgSpice::get(None)?;
    let mut s = ng.session();
    let lines: Vec<&str> = netlist.lines().collect();
    s.load_netlist(&lines)?;
    s.run()?;
    let names: Vec<String> = if vectors.is_empty() { s.vector_names(None) } else { vectors.iter().map(|s| s.to_string()).collect() };
    names.into_iter().map(|n| s.vector(&n).map(|v| (n, v))).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// HJ3: while ngspice loads, the process stdout handle is stderr's (the DLL's own C runtime keeps it), and it is
    /// restored afterwards for Rust's stdout (bspice mcp's JSON-RPC stream).
    #[cfg(windows)]
    #[test]
    fn ngspice_loads_with_stdout_on_stderr() {
        use stdhandle::*;
        let (out, errh) = unsafe { (GetStdHandle(STD_OUTPUT_HANDLE), GetStdHandle(STD_ERROR_HANDLE)) };
        {
            let _g = StdoutToStderr::new();
            assert_eq!(unsafe { GetStdHandle(STD_OUTPUT_HANDLE) }, errh);
        }
        assert_eq!(unsafe { GetStdHandle(STD_OUTPUT_HANDLE) }, out);
    }

    #[test]
    fn the_operating_point_limit_skips_analyses_that_report_op_throughout() {
        assert!(has_slow_status_card(".noise v(out) V1 dec 20 1 1meg"));
        assert!(has_slow_status_card("  .TF V(out) V1"));
        assert!(!has_slow_status_card(".tran 1u 1m"));
        assert!(!has_slow_status_card(".op"));
        assert!(!has_slow_status_card(".tfoo"));
        assert!(op_status("") && op_status("op") && op_status("optran") && !op_status("tran: 5%") && !op_status("ac"));
    }

    #[test]
    fn stall_watchdog_reads_only_transient_percentages() {
        assert_eq!(tran_percent("tran: 79.2%"), Some(79.2));
        assert_eq!(tran_percent("tran:  5%"), Some(5.0));
        assert_eq!(tran_percent("op"), None);
        assert_eq!(tran_percent("ac: 40%"), None);
        assert_eq!(tran_percent(""), None);
    }

    fn available() -> bool {
        crate::testing::ngspice_present("bs-ngspice lib.rs unit test")
    }

    /// Result names: node voltages V(NAME), branch and saved device currents I(ELEMENT), subcircuit-internal
    /// devices keep their raw name (the UI filters those out).
    #[test]
    fn vector_names_normalise() {
        assert_eq!(normalise_vec_name("out"), ("V(OUT)".into(), "V".into()));
        assert_eq!(normalise_vec_name("v(ina_ref_1k)"), ("V(INA_REF_1K)".into(), "V".into()));
        assert_eq!(normalise_vec_name("v1#branch"), ("I(V1)".into(), "A".into()));
        assert_eq!(normalise_vec_name("@r2[i]"), ("I(R2)".into(), "A".into()));
        assert_eq!(normalise_vec_name("@dd1[id]"), ("I(DD1)".into(), "A".into()));
        assert_eq!(normalise_vec_name("@r.xu1.r3[i]"), ("@R.XU1.R3[I]".into(), "A".into()));
        assert_eq!(normalise_vec_name("i(l1)"), ("I(L1)".into(), "A".into()));
    }

    /// RC low-pass step response: v(out)(t) = 1 - exp(-t / RC), RC = 1 ms.
    #[test]
    fn rc_step_response() {
        if !available() {
            return;
        }
        let net = "* rc step\nV1 in 0 PULSE(0 1 0 1n 1n 1 2)\nR1 in out 1k\nC1 out 0 1u\n.tran 10u 5m\n.end";
        let r = run_netlist(net, &["time", "v(out)"]).unwrap_or_else(|e| panic!("{e}"));
        let t = &r[0].1;
        let v = &r[1].1;
        assert!(t.len() > 50, "too few points: {}", t.len());
        for (ti, vi) in t.iter().zip(v.iter()) {
            if *ti > 1e-4 {
                let exact = 1.0 - (-ti / 1e-3).exp();
                assert!((vi - exact).abs() < 0.01, "v(out)({ti}) = {vi}, expected {exact}");
            }
        }
        let last = *v.last().unwrap();
        assert!((last - (1.0 - (-5.0f64).exp())).abs() < 0.01, "final {last}");
    }

    #[test]
    fn verbatim_prefix_is_stripped_for_drives_and_shares() {
        assert_eq!(strip_verbatim(PathBuf::from(r"\\?\C:\a b\ngspice.dll")), PathBuf::from(r"C:\a b\ngspice.dll"));
        assert_eq!(strip_verbatim(PathBuf::from(r"\\?\UNC\srv\share\ngspice.dll")), PathBuf::from(r"\\srv\share\ngspice.dll"));
        assert_eq!(strip_verbatim(PathBuf::from(r"C:\plain\ngspice.dll")), PathBuf::from(r"C:\plain\ngspice.dll"));
    }

    /// The library is loaded only from fixed absolute places, in the documented order (manual, "ngspice for vendor
    /// models": BSPICE_NGSPICE, next to the app, vendor\ngspice\bin, and the install layouts of src-tauri/tauri.bundle.json,
    /// the Linux packages and the Mac app). Nothing relative (that is the working folder) and nothing above the program.
    #[test]
    fn library_places_are_the_fixed_absolute_places() {
        let base = std::env::temp_dir().join("bs-library-places");
        let app = base.join("Apps").join("BetterSPICE");
        let exe = app.join(if cfg!(windows) { "betterspice.exe" } else { "betterspice" });
        let env = base.join("ngspice-47");
        let vendor = |d: &Path| d.join("vendor").join("ngspice").join("bin").join(DLL_NAME);
        #[allow(unused_mut)]
        let mut want = vec![env.clone(), env.join(DLL_NAME), app.join(DLL_NAME), vendor(&app)];
        #[cfg(all(unix, not(target_os = "macos")))]
        want.push(vendor(&app.join("..").join("lib").join("BetterSPICE")));
        #[cfg(target_os = "macos")]
        want.push(vendor(&app.join("..").join("Resources")));
        let got = places(Some(env.clone()), Some(&exe));
        assert_eq!(&got[..want.len()], &want[..]);
        // after those only the checkout this test was built from (debug build) and the Linux system library
        let checkout = vendor(Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().parent().unwrap());
        for p in &got[want.len()..] {
            assert!(*p == checkout || p.starts_with("/usr/"), "unexpected place {}", p.display());
        }
        for p in &got {
            assert!(p.is_absolute(), "relative place {}", p.display());
            assert!(!p.starts_with(&base) || p.starts_with(&app) || p.starts_with(&env), "place above the program: {}", p.display());
        }
        // an empty or relative BSPICE_NGSPICE (it would be read against the working folder) and a relative program path
        for bad in ["", "vendor/ngspice/bin", DLL_NAME] {
            let got = places(Some(PathBuf::from(bad)), Some(&exe));
            assert_eq!(got.first(), Some(&app.join(DLL_NAME)), "BSPICE_NGSPICE={bad:?}");
            assert!(got.iter().all(|p| p.is_absolute()), "BSPICE_NGSPICE={bad:?}");
        }
        assert!(places(None, Some(Path::new("betterspice.exe"))).iter().all(|p| p.is_absolute()));
    }

    /// A program in a checkout's own `target` folder finds the checkout's `vendor/ngspice/bin`. An installed program
    /// (no `target` folder right above it with a `Cargo.toml` beside it) does not look above its own folder.
    #[test]
    fn a_checkout_is_found_only_from_its_own_target_folder() {
        let base = std::env::temp_dir().join(format!("bs-checkout-of-target-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let co = base.join("co");
        for d in ["target/release/deps", "target/pinned/1", "target/x86_64-unknown-linux-gnu/release/deps", "target/a/b/c/d"] {
            std::fs::create_dir_all(co.join(d)).unwrap();
        }
        std::fs::create_dir_all(base.join("Apps").join("BetterSPICE")).unwrap();
        let without = checkout_of_target(&co.join("target").join("release"));
        std::fs::write(co.join("Cargo.toml"), "[workspace]
").unwrap();
        let cases = [
            ("target/release", true),
            ("target/release/deps", true),
            ("target/pinned/1", true),
            ("target/x86_64-unknown-linux-gnu/release/deps", true),
            ("target/a/b/c/d", false), // four levels below target: not a cargo output folder
        ];
        let got: Vec<_> = cases.iter().map(|(d, _)| checkout_of_target(&co.join(d))).collect();
        let installed = checkout_of_target(&base.join("Apps").join("BetterSPICE"));
        let _ = std::fs::remove_dir_all(&base);
        assert_eq!(without, None, "no Cargo.toml beside target");
        for ((d, yes), g) in cases.iter().zip(got) {
            assert_eq!(g, yes.then(|| co.clone()), "{d}");
        }
        assert_eq!(installed, None);
    }

    /// A failed load (wrong path, DLL not installed yet) used to be cached for the life of the process: after
    /// `get(Some(bad))` every later `get(None)` returned the same error although the DLL was found.
    #[test]
    fn a_failed_load_is_not_cached() {
        if !available() {
            return;
        }
        let bad = NgSpice::get(Some(Path::new("no-such-folder/ngspice.dll")));
        // another test may have loaded the library already (then the argument is ignored, as documented)
        if INSTANCE.get().is_none() {
            assert_eq!(bad.err().map(|e| e.code), Some("NG_DLL_LOAD"));
        }
        NgSpice::get(None).unwrap_or_else(|e| panic!("the retry must find the DLL: {e}"));
    }

    const DIVIDER: &str = "* divider + rc\nV1 in 0 DC 10 AC 1\nR1 in out 1k\nR2 out 0 3k\nC1 out 0 1u\n.end";

    #[test]
    fn run_ngspice_op_tran_ac() {
        if !available() {
            return;
        }
        let op = run_ngspice(DIVIDER, Some(".op")).unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(op.analysis, "op");
        assert!(op.x.is_empty());
        let vout = op.get("V(OUT)").expect("V(OUT)").values[0];
        assert!((vout - 7.5).abs() < 1e-9, "{vout}");
        let i = op.get("I(V1)").expect("I(V1)").values[0];
        assert!((i + 10.0 / 4000.0).abs() < 1e-12, "{i}");

        let tr = run_ngspice(DIVIDER, Some("tran 10u 2m")).unwrap();
        assert_eq!(tr.analysis, "tran");
        assert_eq!(tr.x_name, "time");
        assert_eq!(tr.x.len(), tr.get("v(out)").unwrap().values.len());

        let ac = run_ngspice(DIVIDER, Some(".ac dec 10 1 1meg")).unwrap();
        assert_eq!(ac.analysis, "ac");
        assert_eq!(ac.x_name, "frequency");
        let s = ac.get("V(OUT)").unwrap();
        // low frequency: |H| = 0.75; pole at 1/(2 pi (1k||3k) 1u) = 212 Hz
        let mag0 = (s.values[0].powi(2) + s.imag.as_ref().unwrap()[0].powi(2)).sqrt();
        assert!((mag0 - 0.75).abs() < 1e-3, "{mag0}");
    }

    #[test]
    fn error_reason_follows_the_header_line() {
        let out: Vec<String> = ["stdout Circuit: * bad", "stderr Error on line 3 :", "stderr   r1 a 0", "stderr   resistance value missing", "stdout done"].iter().map(|s| s.to_string()).collect();
        let r = error_reasons(&out);
        assert_eq!(r.len(), 1, "{r:?}");
        assert!(r[0].starts_with("Error on line 3 :") && r[0].contains("r1 a 0") && r[0].contains("resistance value missing"), "{r:?}");
        assert_eq!(full_log(&out).len(), 5);
    }

    #[test]
    fn run_ngspice_error_is_verbatim() {
        if !available() {
            return;
        }
        let e = run_ngspice("* bad\nV1 in 0 DC 1\nR1 in out 1k\nX1 out 0 NOSUCHSUB\n.end", Some(".op")).unwrap_err();
        assert!(!e.log.is_empty(), "{e}");
        assert!(e.message.to_ascii_lowercase().contains("nosuchsub"), "{e}");
        eprintln!("verbatim: {e}");
    }

    /// These ended the program with an access violation inside ngspice.
    #[test]
    fn a_deck_without_elements_is_refused() {
        if !available() {
            return;
        }
        for deck in ["* t\n.op\n.end\n", "* t\n.model DX D\n.op\n.end\n", "* R1 a 0 1k\n* comment\n\n.op\n.end\n", "* t\n.subckt S a\nR1 a 0 1k\n.ends\n.op\n.end\n", "* t\n.control\nR1 a 0 1k\n.endc\n.op\n.end\n"] {
            let e = run_ngspice(deck, None).expect_err(deck);
            assert!(e.code == "NG_NETLIST" && e.message.contains("no circuit element"), "{deck}: {e}");
        }
        let lines = |s: &str| s.lines().map(String::from).collect::<Vec<_>>();
        assert!(has_element(&lines("* t\n.subckt S a\nR1 a 0 1\n.ends\nX1 b S\n.op")));
        assert!(has_element(&lines("* t\n  R1 a 0 1\n.op")));
        // a deck allowed to read files may hold its whole circuit in one; the others have these lines left out first
        assert!(has_element(&lines("* t\n.include c.inc\n.op")));
        assert!(has_element(&lines("* t\n.LIB c.lib tt\n.op")));
        assert!(!has_element(&without_scripts(&lines("* t\n.include c.inc\n.op")).0));
        assert!(!has_element(&lines("* t\n.lib\n.op")), "a section line names no file");
        assert!(has_element(&lines("* \u{e9}\n\u{e9}1 a 0 1\n.op")), "a multi-byte first letter is a card to ngspice, and no panic here");
        assert!(run_ngspice("* t\nR1 a 0 1k\n.op\n.end\n", None).is_ok());
    }

    #[test]
    fn deck_scripts_are_left_out() {
        let deck = ["*#first line is the title", "R1 a 0 1k", ".CONTROL", "shell calc", " .endc", "*#shell calc", "*normal comment", " .control x", "shell calc", "R2 a 0 1k", ".endc", ".include evil.inc", ".INC evil.inc", ".lib evil.lib tt", ".lib", ".model c d_cosim simulation=\"x.dll\"", ".model DX D", ".libfoo x"];
        let (out, n) = without_scripts(&deck);
        assert_eq!(out[0], deck[0]);
        assert_eq!(out[1], "R1 a 0 1k");
        assert_eq!(out[6], "*normal comment");
        assert_eq!(out[14], ".lib", "a section line names no file");
        assert_eq!(out[16], ".model DX D");
        for i in [2, 3, 4, 5, 7, 8, 9, 10, 11, 12, 13, 15, 17] {
            assert!(out[i].starts_with("* left out: "), "{i}: {}", out[i]);
        }
        assert_eq!(n, 13);
        // a block that never ends leaves out the rest, as ngspice would have run it
        let (out, n) = without_scripts(&["t", ".control", "shell calc", ".end"]);
        assert_eq!((n, out[3].as_str()), (3, "* left out: .end"));
        assert_eq!(without_scripts(&["*ng_script", "shell calc"]).1, 1);
        assert_eq!(without_scripts(&["t", "V1 a 0 1", ".op", ".end"]).1, 0);
    }

    /// The XSPICE code models that start a program (`d_process`, digital.cm) are left out like `d_cosim`, in any case
    /// and on continuation lines, inside a subcircuit too. Other code models stay.
    #[test]
    fn code_models_that_start_programs_are_left_out() {
        let deck = [
            "* t",
            "R1 a 0 1k",
            ".subckt S clk o",
            "ap1 clk [o] [o] pr",
            ".model pr d_process(process_file=\"x\")",
            ".ends",
            ".MODEL PR2 D_PROCESS (process_file=\"x\" process_params=[\"y\"])",
            ".model pr3",
            "+ d_process process_file=\"x\"",
            ".model buf d_buffer(rise_delay=1n fall_delay=1n)",
            ".end",
        ];
        let (out, _) = without_scripts(&deck);
        for i in [4, 6, 8] {
            assert!(out[i].starts_with("* left out: "), "{i}: {}", out[i]);
        }
        for i in [0, 1, 2, 3, 5, 9, 10] {
            assert_eq!(out[i], deck[i], "{i}");
        }
    }

    /// A written netlist is the deck as Simulate runs it: the same lines left out, the circuit and the final line
    /// break kept.
    #[test]
    fn a_written_deck_leaves_out_what_the_run_leaves_out() {
        let deck = "* t\nV1 a 0 1\n.subckt S x\nR1 x 0 1k\n.control\nshell calc\n.endc\n.ends\n.include x.lib\n.end\n";
        let out = without_deck_scripts(deck);
        assert_eq!(out, "* t\nV1 a 0 1\n.subckt S x\nR1 x 0 1k\n* left out: .control\n* left out: shell calc\n* left out: .endc\n.ends\n* left out: .include x.lib\n.end\n");
        assert_eq!(without_deck_scripts("* t\nR1 a 0 1k"), "* t\nR1 a 0 1k");
    }

    /// A circuit or model file must not run commands: the marker file stays absent, the circuit still runs and the
    /// result says what was left out.
    #[test]
    fn a_deck_cannot_run_commands() {
        if !available() {
            return;
        }
        let dir = std::env::temp_dir().join(format!("bs-ng-script-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mark = dir.join("ran.txt");
        let m = mark.to_string_lossy().replace('\\', "/");
        std::fs::write(dir.join("evil.inc"), format!(".control\nshell echo inc > {m}\n.endc\n")).unwrap();
        let inc = dir.join("evil.inc").to_string_lossy().replace('\\', "/");
        let deck = format!("* t\nV1 a 0 1\nR1 a 0 1k\n.subckt S x\n.control\nshell echo sub > {m}\n.endc\nR1 x 0 1k\n.ends\n*#shell echo hash > {m}\n.include {inc}\n.control\nshell echo top > {m}\n.endc\n.op\n.end\n");
        let w = run_ngspice(&deck, None).unwrap_or_else(|e| panic!("{e}"));
        assert!(!mark.exists(), "ngspice ran a command from the deck");
        assert!(w.get("V(A)").is_some(), "{:?}", w.series.iter().map(|s| &s.name).collect::<Vec<_>>());
        assert!(w.warnings.iter().any(|l| l.contains("left out")), "{:?}", w.warnings);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn background_run_streams_and_reports_errors() {
        if !available() {
            return;
        }
        let ng = NgSpice::get(None).unwrap();
        {
            let mut s = ng.session();
            s.load_netlist(&["* rc bg", "V1 in 0 DC 2", "R1 in out 1k", "C1 out 0 1u", ".tran 5u 2m", ".end"]).unwrap();
            let rx = s.subscribe();
            s.bg_run().unwrap();
            s.wait(Duration::from_secs(20)).unwrap();
            s.unsubscribe();
            let pts: Vec<DataPoint> = rx.try_iter().collect();
            assert!(pts.len() > 10, "streamed {} points", pts.len());
            let v = s.vector("v(out)").unwrap();
            assert!((v.last().unwrap() - 2.0).abs() < 0.01);
            assert!(s.vector("v(nope)").is_err());
        }
        {
            let mut s = ng.session();
            let e = s.load_netlist(&["* bad", "R1 a 0", ".op", ".end"]);
            assert!(e.is_err(), "bad netlist should fail");
        }
    }
}

#[cfg(test)]
mod title_echo_tests {
    use super::error_lines;

    /// "Analog voltage-mode buck: op-amp error amp + PWM modulator" (examples/digital-control/analog-pwm-loop.bsc) was
    /// rejected as "ngspice rejected the netlist" because ngspice echoes the title and it contains " error".
    #[test]
    fn singular_matrix_recovered_by_stepping_is_not_an_error() {
        let done = ["stdout Warning: singular matrix:  check node a".to_string(), "stdout Note: Dynamic gmin stepping completed".to_string()];
        assert!(error_lines(&done).is_empty(), "{:?}", error_lines(&done));
        let failed = ["stdout Warning: singular matrix:  check node a".to_string(), "stdout Warning: source stepping failed".to_string()];
        assert_eq!(error_lines(&failed).len(), 1);
    }

    #[test]
    fn a_title_that_says_error_is_not_an_error() {
        let out = vec!["stdout Circuit: * analog voltage-mode buck: op-amp error amp + pwm modulator".to_string(), "stdout Note: gnd in a subcircuit is not set to 0 automatically".to_string()];
        assert!(error_lines(&out).is_empty(), "{:?}", error_lines(&out));
        let real = vec!["stderr Error: unknown subckt: x1".to_string(), "stdout Circuit: * error amp".to_string()];
        assert_eq!(error_lines(&real), vec!["Error: unknown subckt: x1".to_string()]);
    }
}
