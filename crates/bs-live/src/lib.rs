#![forbid(unsafe_code)]
//! The live engine run natively, for the desktop app's heavy circuits (0.5.0 item 4).
//!
//! [`Session`] holds one `bs_engine::Live` and answers the same calls as the WASM `Engine` of crates/bs-wasm (the live
//! worker's `WasmEngine` drives either one through the same methods), so the live view behaves the same on both; the
//! math is the same correctly rounded library on both sides, so the frames are the same bits. src-tauri runs one
//! session per live engine on its own thread and carries the calls over the `bslive` URI scheme
//! (src-tauri/src/live_native.rs); ui/src/engine/live/native.ts is the page side.
//!
//! A call is an operation name and a body (the document's JSON for `new` / `edit`, else a JSON array of arguments). The
//! reply is one binary buffer:
//!
//!   u32 LE length of the header | header JSON (UTF-8) | zero padding to 8 bytes | f64 LE numbers
//!
//! The header always carries `ok`; a failed call `diags` (the engine's Diags) and `msg`. The numbers are, in order: the
//! scope rows the engine took (`smp` floats), the logic-analyzer edges (`lg` floats), the digital edges (`dg` triples
//! t, channel, value) and then the operation's own numbers (`n` floats). Every reply drains the rows, edges and console
//! lines (`logs`) that the call produced, so the page keeps them and `sampledLen` / `takeSamples` / `takeLogic` /
//! `takeDigital` / `takeLogs` cost no call of their own (the engine only adds to them while it steps).
//!
//! Running on its own (0.6.0): a call to the app costs about 5 ms in the real exe however little it carries, so the
//! live view's run loop is here, not in the page. `go` starts it: [`Session::tick`], called by the session's thread
//! whenever no call is waiting, adds speed x wall time from its own clock to an allowance (never more than 0.1 s of
//! wall time per tick, the backlog dropped past 0.1 s, as ui/src/engine/live/core.ts does) and advances at most that
//! far, in slices of a few ms so a call waits little. So it never runs ahead of real time x timebase and steps nothing
//! speculatively. The page fetches what built up with `pull` once per screen frame without waiting for it (the round
//! trip overlaps the stepping); `pull` with `stop` ends the run. A call in between (a parameter, a button) is applied
//! between two slices, at the engine time the thread reached; the page stops the run before anything that changes the
//! circuit's layout (load, edit, sampler, Step, the MCU debugger). With no `pull` for `AUTO_STALE_MS` (the page is
//! not drawing) it stops stepping, as the page's loop does. The steps are the engine's own steps whatever the slices
//! (advance never shortens a step to land on its target), so the frames and rows are the bits WASM gives.
use bs_engine as e;
use serde_json::{json, Map, Value};
use std::time::{Duration, Instant};

/// Longest advance while running on its own (ms of wall time): a call from the page waits at most this long.
const AUTO_SLICE_MS: f64 = 4.0;
/// No `pull` for this long: the page is not drawing (hidden window); stop stepping (LiveCore STALE_MS).
const AUTO_STALE_MS: f64 = 600.0;
/// Wait while keeping up (ms), as the page loop's idle poll (LiveCore IDLE_MS).
const AUTO_IDLE_MS: f64 = 2.0;
/// More than this much wall time behind (s): drop the backlog and say so (LiveCore's lag rule).
const AUTO_LAG_S: f64 = 0.1;
/// Most wall time one tick may add to the allowance (s), as LiveCore caps its loop's wall step.
const AUTO_MAX_DTW: f64 = 0.1;

/// What the session's thread does next (see [`Session::tick`]).
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Tick {
    /// nothing to do until a call comes
    Idle,
    /// keeping up: look again after this long, or at the next call
    Wait(Duration),
    /// stepped: look for calls, then tick again
    Worked,
}

/// The run on the session's own thread and what it did since the last `pull`.
#[derive(Default)]
struct Auto {
    on: bool,
    speed: f64,
    /// sim seconds per advance while whole-frame copies or time-only rows are due (at least the last step)
    chunk: f64,
    snap_half: f64,
    max_snaps: usize,
    t_rows: bool,
    acc: f64,
    last: Option<Instant>,
    last_pull: Option<Instant>,
    steps: u64,
    rejected: u64,
    wall_ms: f64,
    sim: f64,
    lag: bool,
    stopped: bool,
    diags: Vec<e::Diag>,
    snaps: Vec<f64>,
    nsnap: usize,
    snap_sim: f64,
    trows: Vec<f64>,
    /// a panic in a tick: the next call answers it (the engine is gone)
    panicked: bool,
}

/// One live engine and what it reported at load.
#[derive(Default)]
pub struct Session {
    live: Option<e::Live>,
    load_diags: Vec<e::Diag>,
    last_diags: Vec<e::Diag>,
    /// `{ "x,y": netId }`, rebuilt on load / edit
    nop: Value,
    /// wall us per accepted step in `run` (moving average; 0 = not measured yet)
    us_step: f64,
    auto: Auto,
}

/// A reply under construction: header fields and the operation's own numbers.
struct Reply {
    head: Map<String, Value>,
    nums: Vec<f64>,
}

impl Reply {
    fn ok() -> Reply {
        let mut head = Map::new();
        head.insert("ok".into(), Value::Bool(true));
        Reply { head, nums: Vec::new() }
    }
    fn set(mut self, k: &str, v: Value) -> Reply {
        self.head.insert(k.into(), v);
        self
    }
}

/// The message of the first error of a list (what the WASM build puts in its EngineError).
fn first_message(d: &[e::Diag]) -> String {
    d.iter()
        .find(|x| x.severity == e::Severity::Error)
        .or(d.first())
        .map(|x| format!("{} {}", x.message, x.fix))
        .unwrap_or_else(|| "The engine reported an error without details.".into())
}

fn failed(d: &[e::Diag]) -> Reply {
    let mut r = Reply::ok();
    r.head.insert("ok".into(), Value::Bool(false));
    r.head.insert("diags".into(), serde_json::to_value(d).unwrap_or(Value::Array(vec![])));
    r.head.insert("msg".into(), Value::String(first_message(d)));
    r
}

fn io_error(msg: &str) -> Reply {
    let d = e::Diag::error(
        "E_ENGINE",
        format!("The native live engine: {msg}."),
        "Restart the simulation. The live view uses the WASM engine when this repeats.",
    );
    failed(&[d])
}

/// The engine as the WASM build makes it: no clock, so `advance`'s second argument is an exact step budget (the
/// `live-steps` feature of crates/bs-wasm). The same budget gives the same steps on both engines. Natively the engine
/// would read the system clock and also stop after `budget` ms of wall time (checked every 16 steps), which cuts a
/// step budget short on a machine slower than 1 ms per step: a clock that stands still keeps it a pure step count.
fn make_live(c: &e::Circuit) -> Result<e::Live, Vec<e::Diag>> {
    let mut live = e::Live::new(c)?;
    live.set_steps_per_ms(1.0);
    live.set_clock(Box::new(|| 0.0));
    Ok(live)
}

/// A number argument. The page sends every float as the hex string of its bits ("x3ff0000000000000"): serde_json's
/// default float parser is not correctly rounded (it can land one unit in the last place off), and a time or a value
/// one bit off would make the native run differ from the WASM one. Integers may come as plain JSON numbers.
fn num(v: &Value) -> f64 {
    match v {
        Value::String(s) => s.strip_prefix('x').and_then(|h| u64::from_str_radix(h, 16).ok()).map(f64::from_bits).unwrap_or(f64::NAN),
        Value::Number(n) if n.is_i64() || n.is_u64() => n.as_f64().unwrap_or(f64::NAN),
        // a non-integer plain number: exact only through the standard library's (correctly rounded) parser
        Value::Number(n) => n.to_string().parse().unwrap_or(f64::NAN),
        _ => f64::NAN,
    }
}
fn arg_f64(a: &[Value], k: usize) -> f64 {
    a.get(k).map(num).unwrap_or(f64::NAN)
}
fn arg_str(a: &[Value], k: usize) -> &str {
    a.get(k).and_then(Value::as_str).unwrap_or("")
}
fn arg_i32s(a: &[Value], k: usize) -> Vec<i32> {
    a.get(k).and_then(Value::as_array).map(|v| v.iter().map(|x| x.as_i64().unwrap_or(-1) as i32).collect()).unwrap_or_default()
}
fn arg_u32s(a: &[Value], k: usize) -> Vec<u32> {
    a.get(k).and_then(Value::as_array).map(|v| v.iter().map(|x| x.as_u64().unwrap_or(u32::MAX as u64) as u32).collect()).unwrap_or_default()
}
fn arg_f64s(a: &[Value], k: usize) -> Vec<f64> {
    a.get(k).and_then(Value::as_array).map(|v| v.iter().map(num).collect()).unwrap_or_default()
}

impl Session {
    pub fn new() -> Session {
        Session::default()
    }

    /// Answer one call (see the module documentation for the format). Never panics on bad input: a panic inside the
    /// engine is caught by the caller (src-tauri) and reported as a failed call.
    pub fn call(&mut self, op: &str, body: &[u8]) -> Vec<u8> {
        let t0 = std::time::Instant::now();
        let text = std::str::from_utf8(body).unwrap_or("");
        if self.auto.panicked && op != "new" {
            // the engine panicked while running on its own: it is gone (the page reloads, on WASM when it repeats)
            return self.encode(io_error("the engine stopped while running"));
        }
        let r = match op {
            "new" => self.open(text),
            "edit" => {
                // a new layout: the page stopped the run first; never step the old sampler on the new circuit
                self.auto.on = false;
                self.edit(text)
            }
            _ => {
                let args: Vec<Value> = if text.trim().is_empty() { vec![] } else { serde_json::from_str(text).unwrap_or_default() };
                if self.live.is_none() {
                    io_error("no engine is loaded")
                } else {
                    self.op(op, &args)
                }
            }
        };
        // the time the call took in the engine (us), so the page can tell the round trip from the work
        let r = r.set("us", json!((t0.elapsed().as_secs_f64() * 1e6).round()));
        self.encode(r)
    }

    /// Running on its own (`go`): one slice of stepping when the allowance has room, else how long to wait. The
    /// session's thread calls it whenever no call is waiting.
    pub fn tick(&mut self) -> Tick {
        let idle = Tick::Wait(Duration::from_secs_f64(AUTO_IDLE_MS / 1000.0));
        let Some(live) = self.live.as_mut() else { return Tick::Idle };
        let x = &mut self.auto;
        if !x.on || x.stopped || x.panicked {
            return Tick::Idle;
        }
        let now = Instant::now();
        // the page stopped fetching (not drawing): stop until it fetches again, then go on from that moment
        if x.last_pull.is_none_or(|p| now.duration_since(p).as_secs_f64() * 1e3 > AUTO_STALE_MS) {
            x.last = None;
            return Tick::Idle;
        }
        // a program holds the circuit at a breakpoint: nothing advances until the debugger resumes it
        if live.debug_halted().is_some() {
            x.last = None;
            return Tick::Idle;
        }
        let dtw = x.last.map_or(0.0, |l| now.duration_since(l).as_secs_f64().min(AUTO_MAX_DTW));
        x.last = Some(now);
        x.acc += x.speed * dtw;
        if !(x.acc > 0.0) {
            return idle;
        }
        // a whole-frame copy or a time-only row is due after each chunk; else the whole allowance in one advance
        let chunked = x.t_rows || x.nsnap < x.max_snaps;
        let want = if chunked { x.acc.min(x.chunk.max(live.frame().dt)) } else { x.acc };
        let us = if self.us_step > 0.0 { self.us_step } else { 50.0 };
        let budget = ((AUTO_SLICE_MS * 1000.0) / us.max(0.2)).floor().max(1.0);
        let tc = Instant::now();
        let r = live.advance(want, budget);
        let wall = tc.elapsed().as_secs_f64();
        if r.steps > 0 {
            let per = wall * 1e6 / r.steps as f64;
            self.us_step = if self.us_step > 0.0 { 0.7 * self.us_step + 0.3 * per } else { per };
        }
        let adv = r.advanced;
        x.acc -= adv;
        x.sim += adv;
        x.steps += r.steps as u64;
        x.rejected += r.rejected as u64;
        x.wall_ms += wall * 1e3;
        let bad = r.stopped || r.diags.iter().any(|d| d.severity == e::Severity::Error);
        x.diags.extend(r.diags);
        if r.steps > 0 || adv > 0.0 {
            if x.t_rows {
                x.trows.push(live.frame().t);
            }
            x.snap_sim += adv;
            if x.snap_sim >= x.snap_half && x.nsnap < x.max_snaps {
                x.snap_sim = 0.0;
                x.nsnap += 1;
                let f = live.frame();
                x.snaps.push(f.t);
                x.snaps.extend_from_slice(&f.node_v);
                for p in &f.pin_i {
                    x.snaps.extend_from_slice(p);
                }
            }
        }
        if bad {
            x.stopped = true;
            x.on = false;
            return Tick::Idle;
        }
        // more than AUTO_LAG_S of wall time behind: drop the backlog instead of spiralling (the page says so)
        if x.acc > x.speed * AUTO_LAG_S {
            x.acc = 0.0;
            x.lag = true;
        }
        if !(adv > 0.0) && r.steps == 0 {
            return idle;
        }
        Tick::Worked
    }

    /// The thread caught a panic in [`Session::tick`]: the engine is gone; the next call says so.
    pub fn tick_panicked(&mut self) {
        self.live = None;
        self.auto = Auto { panicked: true, ..Auto::default() };
    }

    fn open(&mut self, doc: &str) -> Reply {
        self.live = None;
        self.auto = Auto::default();
        let c = match e::load(doc) {
            Ok(c) => c,
            Err(d) => return failed(&d),
        };
        let live = match make_live(&c) {
            Ok(l) => l,
            Err(d) => return failed(&d),
        };
        self.load_diags = c.diags.clone();
        self.load_diags.extend(e::Live::setup_note(&c));
        self.last_diags.clear();
        self.nop = serde_json::to_value(&c.net_of_point).unwrap_or(Value::Null);
        self.live = Some(live);
        Reply::ok()
    }

    fn edit(&mut self, doc: &str) -> Reply {
        let c = match e::load(doc) {
            Ok(c) => c,
            Err(d) => return failed(&d),
        };
        let Some(live) = self.live.as_mut() else { return io_error("no engine is loaded") };
        self.load_diags = c.diags.clone();
        self.load_diags.extend(e::Live::setup_note(&c));
        self.nop = serde_json::to_value(&c.net_of_point).unwrap_or(Value::Null);
        match live.edit(&c) {
            Ok(()) => Reply::ok(),
            Err(d) => failed(&d),
        }
    }

    fn op(&mut self, op: &str, a: &[Value]) -> Reply {
        let live = self.live.as_mut().expect("checked by call");
        match op {
            "advance" => {
                let r = live.advance(arg_f64(a, 0), arg_f64(a, 1).max(1.0));
                let out = Reply::ok()
                    .set("steps", json!(r.steps))
                    .set("rejected", json!(r.rejected))
                    .set("t", json!(r.t))
                    .set("advanced", json!(r.advanced))
                    .set("budget_hit", json!(r.budget_hit))
                    .set("wall_ms", json!(r.wall_ms))
                    .set("stopped", json!(r.stopped))
                    .set("diags", serde_json::to_value(&r.diags).unwrap_or(Value::Array(vec![])));
                self.last_diags = r.diags;
                out
            }
            "setDt" => {
                live.set_dt(arg_f64(a, 0));
                Reply::ok()
            }
            "frame" => {
                // the same numbers as the WASM frame object: t, dt, iters, nodeV, pinIFlat + pinOffsets, extra by id
                let mut r = Reply::ok();
                frame_into(live, &mut r);
                r
            }
            "run" => {
                // One slice of the live loop (ui/src/engine/live/core.ts loopOnce, the engine taking the rows) in one
                // call: advance in chunks of `chunk` until `acc` simulated seconds are covered or `max_ms` of wall time
                // is used, keeping a whole frame for the paused playhead after a chunk once `snap_half` has run since
                // the last one (at most `max_snaps`, as the page's own budget allows); then the frame to show. The
                // same advance calls as the page makes on WASM, so the same steps; it only saves the round trips.
                let (acc, chunk, max_ms) = (arg_f64(a, 0), arg_f64(a, 1), arg_f64(a, 2));
                let (mut snap_sim, snap_half, max_snaps) = (arg_f64(a, 3), arg_f64(a, 4), arg_f64(a, 5).max(0.0) as usize);
                let want_frame = a.get(6).and_then(Value::as_bool).unwrap_or(true);
                // no scope probes (no sampler): a time-only row after each chunk, as the page's record() keeps then
                let t_rows = a.get(7).and_then(Value::as_bool).unwrap_or(false);
                let mut trows: Vec<f64> = Vec::new();
                let start = std::time::Instant::now();
                let (mut covered, mut steps, mut rejected) = (0.0f64, 0u64, 0u64);
                let (mut stopped, mut busy) = (false, false);
                let mut diags: Vec<e::Diag> = Vec::new();
                let mut snaps: Vec<f64> = Vec::new();
                let mut nsnap = 0usize;
                let mut tnow = live.frame().t;
                loop {
                    let left = acc - covered;
                    if !(left > 0.0) {
                        break;
                    }
                    let rem_ms = max_ms - start.elapsed().as_secs_f64() * 1e3;
                    if !(rem_ms > 0.25) {
                        busy = true;
                        break;
                    }
                    let us = if self.us_step > 0.0 { self.us_step } else { 50.0 };
                    let budget = ((rem_ms * 1000.0) / us.max(0.2)).floor().max(1.0);
                    let tc = std::time::Instant::now();
                    let r = live.advance(left.min(chunk), budget);
                    if r.steps > 0 {
                        let per = tc.elapsed().as_secs_f64() * 1e6 / r.steps as f64;
                        self.us_step = if self.us_step > 0.0 { 0.7 * self.us_step + 0.3 * per } else { per };
                    }
                    let adv = r.t - tnow;
                    tnow = r.t;
                    steps += r.steps as u64;
                    rejected += r.rejected as u64;
                    covered += adv;
                    let bad = r.stopped || r.diags.iter().any(|d| d.severity == e::Severity::Error);
                    diags.extend(r.diags);
                    if r.steps > 0 || adv > 0.0 {
                        if t_rows {
                            trows.push(live.frame().t);
                        }
                        snap_sim += adv;
                        if snap_sim >= snap_half && nsnap < max_snaps {
                            snap_sim = 0.0;
                            nsnap += 1;
                            let f = live.frame();
                            snaps.push(f.t);
                            snaps.extend_from_slice(&f.node_v);
                            for p in &f.pin_i {
                                snaps.extend_from_slice(p);
                            }
                        }
                    }
                    if bad {
                        stopped = true;
                        break;
                    }
                    if !(adv > 0.0) {
                        break;
                    }
                }
                self.last_diags = diags.clone();
                let mut r = Reply::ok()
                    .set("steps", json!(steps))
                    .set("rejected", json!(rejected))
                    .set("tr", json!(tnow))
                    .set("covered", json!(covered))
                    .set("busy", json!(busy))
                    .set("stopped", json!(stopped))
                    .set("snaps", json!(nsnap))
                    .set("snap_sim", json!(snap_sim))
                    .set("trows", json!(trows.len()))
                    .set("diags", serde_json::to_value(&diags).unwrap_or(Value::Array(vec![])));
                r.nums = snaps;
                r.nums.extend_from_slice(&trows);
                if want_frame {
                    frame_into(live, &mut r);
                    r.head.insert("frame".into(), Value::Bool(true));
                } else {
                    // the pin offsets (the snapshots are in the engine's part order)
                    let f = live.frame();
                    let mut acc = 0usize;
                    for p in &f.pin_i {
                        r.nums.push(acc as f64);
                        acc += p.len();
                    }
                    r.nums.push(acc as f64);
                    r = r.set("nv", json!(f.node_v.len())).set("np", json!(acc)).set("nparts", json!(f.pin_i.len()));
                }
                r
            }
            "go" => {
                // run on this thread (see the module documentation): [speed, chunk, snapHalf, maxSnaps, tRows,
                // snapSim]. Called again while running it only changes the settings (the allowance is kept).
                let x = &mut self.auto;
                x.speed = arg_f64(a, 0);
                x.chunk = arg_f64(a, 1);
                x.snap_half = arg_f64(a, 2);
                x.max_snaps = arg_f64(a, 3).max(0.0) as usize;
                x.t_rows = a.get(4).and_then(Value::as_bool).unwrap_or(false);
                if !x.on {
                    x.on = true;
                    x.acc = 0.0;
                    x.last = None;
                    x.snap_sim = arg_f64(a, 5);
                    x.stopped = false;
                }
                x.last_pull = Some(Instant::now());
                Reply::ok().set("t", json!(live.frame().t))
            }
            "pull" => {
                // what the run did since the last pull: [stop, frame]. Steps, engine wall ms, sim seconds covered,
                // lag, stop, diags; the numbers: whole-frame copies (t, nodeV, pins in engine order), time-only
                // rows, then the frame to show (or only the pin offsets)
                let stop = a.first().and_then(Value::as_bool).unwrap_or(false);
                let want_frame = a.get(1).and_then(Value::as_bool).unwrap_or(true);
                let x = &mut self.auto;
                if stop {
                    x.on = false;
                }
                x.last_pull = Some(Instant::now());
                let diags = std::mem::take(&mut x.diags);
                self.last_diags = diags.clone();
                let mut r = Reply::ok()
                    .set("steps", json!(x.steps))
                    .set("rejected", json!(x.rejected))
                    .set("tr", json!(live.frame().t))
                    .set("sim", json!(x.sim))
                    .set("wall_ms", json!(x.wall_ms))
                    .set("lag", json!(x.lag))
                    .set("stopped", json!(x.stopped))
                    .set("on", json!(x.on))
                    .set("snaps", json!(x.nsnap))
                    .set("snap_sim", json!(x.snap_sim))
                    .set("trows", json!(x.trows.len()))
                    .set("diags", serde_json::to_value(&diags).unwrap_or(Value::Array(vec![])));
                r.nums = std::mem::take(&mut x.snaps);
                r.nums.extend_from_slice(&x.trows);
                x.trows.clear();
                x.steps = 0;
                x.rejected = 0;
                x.wall_ms = 0.0;
                x.sim = 0.0;
                x.lag = false;
                x.nsnap = 0;
                if want_frame {
                    frame_into(live, &mut r);
                    r.head.insert("frame".into(), Value::Bool(true));
                } else {
                    let f = live.frame();
                    let mut acc = 0usize;
                    for p in &f.pin_i {
                        r.nums.push(acc as f64);
                        acc += p.len();
                    }
                    r.nums.push(acc as f64);
                    r = r.set("nv", json!(f.node_v.len())).set("np", json!(acc)).set("nparts", json!(f.pin_i.len()));
                }
                r
            }
            "sample" => {
                let (nets, parts) = (arg_i32s(a, 0), arg_u32s(a, 1));
                let f = live.frame();
                let mut out = Vec::with_capacity(1 + nets.len() + parts.len());
                out.push(f.t);
                for &n in &nets {
                    out.push(if n >= 0 { f.node_v.get(n as usize).copied().unwrap_or(f64::NAN) } else { f64::NAN });
                }
                // `index | pin << 24` a pin current, with READOUT_ENTRY a part's readout (Frame::sample_entry)
                for &p in &parts {
                    out.push(f.sample_entry(p));
                }
                let mut r = Reply::ok();
                r.nums = out;
                r
            }
            "setSampler" => {
                live.set_sampler(&arg_i32s(a, 0), &arg_u32s(a, 1), arg_f64(a, 2));
                Reply::ok()
            }
            "setSamplerBin" => {
                live.set_sampler_bin(arg_f64(a, 0));
                Reply::ok()
            }
            "setLogic" => {
                live.set_logic(&arg_i32s(a, 0), &arg_f64s(a, 1));
                Reply::ok()
            }
            "digitalChannels" => {
                let ch: Vec<Value> = live.digital_channels().into_iter().map(|(n, w, p)| json!({ "name": n, "width": w, "part": p })).collect();
                Reply::ok().set("v", Value::Array(ch))
            }
            "netOfPoint" => Reply::ok().set("v", self.nop.clone()),
            "netNames" => Reply::ok().set("v", json!(live.circuit().nets.iter().map(|n| n.name.clone()).collect::<Vec<_>>())),
            "partIds" => Reply::ok().set("v", json!(live.circuit().parts.iter().map(|p| p.id.clone()).collect::<Vec<_>>())),
            "setParam" => match live.set_param(arg_str(a, 0), arg_str(a, 1), arg_f64(a, 2)) {
                Ok(()) => Reply::ok(),
                Err(d) => failed(&[d]),
            },
            // a slider dragged while running (Live::ramp_param); with the run on this thread it is applied between two
            // slices, at the engine time reached, as setParam is
            "rampParam" => match live.ramp_param(arg_str(a, 0), arg_str(a, 1), arg_f64(a, 2), arg_f64(a, 3), arg_f64(a, 4)) {
                Ok(()) => Reply::ok(),
                Err(d) => failed(&[d]),
            },
            "sendText" => match live.send_text(arg_str(a, 0), arg_str(a, 1)) {
                Ok(()) => Reply::ok(),
                Err(d) => failed(&[d]),
            },
            "debug" => {
                let cmd: Value = serde_json::from_str(arg_str(a, 1)).unwrap_or(Value::Null);
                match live.debug(arg_str(a, 0), &cmd) {
                    Ok(v) => Reply::ok().set("v", v),
                    Err(d) => failed(&[d]),
                }
            }
            "debugHalted" => Reply::ok().set("v", json!(live.debug_halted().unwrap_or(""))),
            "diags" => {
                let mut all = self.load_diags.clone();
                all.extend(self.last_diags.iter().cloned());
                Reply::ok().set("v", serde_json::to_value(&all).unwrap_or(Value::Array(vec![])))
            }
            "free" => {
                self.live = None;
                self.auto = Auto::default();
                Reply::ok()
            }
            _ => io_error(&format!("unknown call {op}")),
        }
    }

    /// The reply buffer, with what the engine collected since the last call drained into it.
    fn encode(&mut self, mut r: Reply) -> Vec<u8> {
        let (mut smp, mut lg, mut dg) = (Vec::new(), Vec::new(), Vec::new());
        let mut logs = Vec::new();
        if let Some(live) = self.live.as_mut() {
            let n = live.sampled_len();
            if n > 0 {
                smp = vec![0.0; n];
                let got = live.take_samples(&mut smp);
                smp.truncate(got);
            }
            lg = live.take_logic();
            for (t, ch, v) in live.take_digital() {
                dg.extend_from_slice(&[t, ch as f64, if v == u64::MAX { f64::NAN } else { v as f64 }]);
            }
            for (t, part, text) in live.take_logs() {
                logs.push(json!({ "t": t, "part": part, "text": text }));
            }
        }
        r.head.insert("smp".into(), json!(smp.len()));
        r.head.insert("lg".into(), json!(lg.len()));
        r.head.insert("dg".into(), json!(dg.len() / 3));
        r.head.insert("n".into(), json!(r.nums.len()));
        if !logs.is_empty() {
            r.head.insert("logs".into(), Value::Array(logs));
        }
        let head = serde_json::to_vec(&Value::Object(r.head)).unwrap_or_else(|_| b"{\"ok\":false}".to_vec());
        let pad = (8 - (4 + head.len()) % 8) % 8;
        let total = smp.len() + lg.len() + dg.len() + r.nums.len();
        let mut out = Vec::with_capacity(4 + head.len() + pad + total * 8);
        out.extend_from_slice(&(head.len() as u32).to_le_bytes());
        out.extend_from_slice(&head);
        out.resize(out.len() + pad, 0);
        for part in [&smp, &lg, &dg, &r.nums] {
            for &x in part.iter() {
                out.extend_from_slice(&x.to_le_bytes());
            }
        }
        out
    }
}

/// The frame's numbers appended to a reply (after what it already holds): nodeV, pinIFlat, pinOffsets; and in the
/// header t, dt, iters, nv, np, nparts and the extra values by part id (the WASM frame object's fields).
fn frame_into(live: &e::Live, r: &mut Reply) {
    let f = live.frame();
    let ids: Vec<&str> = live.circuit().parts.iter().map(|p| p.id.as_str()).collect();
    let mut extra = Map::new();
    for (k, names) in f.extra_names.iter().enumerate() {
        if names.is_empty() {
            continue;
        }
        let (Some(id), Some(vals)) = (ids.get(k), f.extra.get(k)) else { continue };
        let mut o = Map::new();
        for (n, &v) in names.iter().zip(vals) {
            o.insert(n.clone(), json!(v));
        }
        extra.insert((*id).to_string(), Value::Object(o));
    }
    r.nums.reserve(f.node_v.len() + f.pin_i.len() * 3 + 1);
    r.nums.extend_from_slice(&f.node_v);
    let mut offs = Vec::with_capacity(f.pin_i.len() + 1);
    let mut acc = 0usize;
    for p in &f.pin_i {
        offs.push(acc as f64);
        acc += p.len();
        r.nums.extend_from_slice(p);
    }
    offs.push(acc as f64);
    r.nums.extend_from_slice(&offs);
    for (k, v) in [
        ("t", json!(f.t)),
        ("dt", json!(f.dt)),
        ("iters", json!(f.iters)),
        ("nv", json!(f.node_v.len())),
        ("np", json!(acc)),
        ("nparts", json!(f.pin_i.len())),
        ("extra", Value::Object(extra)),
    ] {
        r.head.insert(k.into(), v);
    }
}

/// Decode a reply (tests, the QA tools): the header and the four number blocks (rows, logic, digital, own).
/// A float of the header read exactly (the standard library's parser; serde_json's default one may be one unit off).
pub fn head_f64(buf: &[u8], key: &str) -> f64 {
    let hl = u32::from_le_bytes([buf[0], buf[1], buf[2], buf[3]]) as usize;
    let h = std::str::from_utf8(&buf[4..4 + hl]).unwrap_or("");
    let pat = format!("\"{key}\":");
    // the key of the header object itself, not one inside a nested value: a console line in `logs` has a "t" of its own,
    // and the first "t": of the text was taken for the advance's time on every call in which an MCU or ctrl part printed
    // (D45: the native and WASM hashes of the live identity check parted on exactly the circuits with a script part)
    let (mut depth, mut in_str, mut esc) = (0i32, false, false);
    let mut at = None;
    for (k, c) in h.char_indices() {
        if in_str {
            if esc {
                esc = false;
            } else if c == '\\' {
                esc = true;
            } else if c == '"' {
                in_str = false;
            }
            continue;
        }
        match c {
            '{' | '[' => depth += 1,
            '}' | ']' => depth -= 1,
            '"' => {
                if depth == 1 && h[k..].starts_with(&pat) {
                    at = Some(k);
                    break;
                }
                in_str = true;
            }
            _ => {}
        }
    }
    let Some(i) = at else { return f64::NAN };
    let rest = &h[i + pat.len()..];
    let end = rest.find([',', '}']).unwrap_or(rest.len());
    rest[..end].parse().unwrap_or(f64::NAN)
}

pub fn decode(buf: &[u8]) -> (Value, [Vec<f64>; 4]) {
    let hl = u32::from_le_bytes([buf[0], buf[1], buf[2], buf[3]]) as usize;
    let head: Value = serde_json::from_slice(&buf[4..4 + hl]).unwrap_or(Value::Null);
    let start = 4 + hl + (8 - (4 + hl) % 8) % 8;
    let nums: Vec<f64> = buf[start..].chunks_exact(8).map(|c| f64::from_le_bytes(c.try_into().unwrap())).collect();
    let g = |k: &str| head.get(k).and_then(Value::as_u64).unwrap_or(0) as usize;
    let (a, b, c) = (g("smp"), g("lg"), 3 * g("dg"));
    let blocks = [nums[..a].to_vec(), nums[a..a + b].to_vec(), nums[a + b..a + b + c].to_vec(), nums[a + b + c..].to_vec()];
    (head, blocks)
}

#[cfg(test)]
mod tests {
    use super::*;

    const RC: &str = r#"{"bsc":1,"name":"rc","sim":{"dt":1e-6,"speed":1e-3},"parts":[
      {"id":"V1","type":"vsin","pins":[[0,0],[0,4]],"p":{"amp":1,"freq":1000}},
      {"id":"R1","type":"res","pins":[[0,0],[4,0]],"p":{"r":1000}},
      {"id":"C1","type":"cap","pins":[[4,0],[4,4]],"p":{"c":1e-7}},
      {"id":"G1","type":"gnd","pins":[[0,4]]}],"wires":[[4,4,0,4]],"labels":[],"probes":[]}"#;

    #[test]
    fn rows_and_frames_match_the_engine_called_directly() {
        let mut s = Session::new();
        let (h, _) = decode(&s.call("new", RC.as_bytes()));
        assert_eq!(h["ok"], json!(true), "{h}");
        let (h, _) = decode(&s.call("netOfPoint", b"[]"));
        let net = h["v"]["4,0"].as_i64().unwrap();
        s.call("setSampler", format!("[[{net}],[],\"x{:x}\"]", 2e-6f64.to_bits()).as_bytes());
        // the same engine driven directly
        let c = e::load(RC).unwrap();
        let mut l = make_live(&c).unwrap();
        l.set_sampler(&[net as i32], &[], 2e-6);
        for _ in 0..20 {
            let buf = s.call("advance", format!("[\"x{:x}\", 1000]", 5e-5f64.to_bits()).as_bytes());
            let (_, b) = decode(&buf);
            let r = l.advance(5e-5, 1000.0);
            assert_eq!(head_f64(&buf, "t").to_bits(), r.t.to_bits());
            let mut rows = vec![0.0; l.sampled_len()];
            l.take_samples(&mut rows);
            assert_eq!(b[0].iter().map(|x| x.to_bits()).collect::<Vec<_>>(), rows.iter().map(|x| x.to_bits()).collect::<Vec<_>>());
            let (fh, fb) = decode(&s.call("frame", b"[]"));
            let f = l.frame();
            assert_eq!(fh["nv"].as_u64().unwrap() as usize, f.node_v.len());
            for (a, b) in fb[3][..f.node_v.len()].iter().zip(&f.node_v) {
                assert_eq!(a.to_bits(), b.to_bits());
            }
        }
        let (h, _) = decode(&s.call("setParam", br#"["R1","r",2000]"#));
        assert_eq!(h["ok"], json!(true));
        let (h, _) = decode(&s.call("setParam", br#"["NOPE","r",1]"#));
        assert_eq!(h["ok"], json!(false), "{h}");
        assert!(h["msg"].as_str().unwrap().len() > 3);
        // a dragged slider ramps here as on WASM: the same rows and frames bit for bit
        l.set_param("R1", "r", 2000.0).unwrap();
        let arg = |x: f64| format!("\"x{:x}\"", x.to_bits());
        let (h, _) = decode(&s.call("rampParam", format!("[\"R1\",\"r\",{},{},{}]", arg(500.0), arg(1e-4), arg(1e-3)).as_bytes()));
        assert_eq!(h["ok"], json!(true), "{h}");
        l.ramp_param("R1", "r", 500.0, 1e-4, 1e-3).unwrap();
        for _ in 0..6 {
            let buf = s.call("advance", format!("[\"x{:x}\", 1000]", 5e-5f64.to_bits()).as_bytes());
            let (_, b) = decode(&buf);
            l.advance(5e-5, 1000.0);
            let mut rows = vec![0.0; l.sampled_len()];
            l.take_samples(&mut rows);
            assert_eq!(b[0].iter().map(|x| x.to_bits()).collect::<Vec<_>>(), rows.iter().map(|x| x.to_bits()).collect::<Vec<_>>());
        }
        assert_eq!(l.ramping(), 0);
        let (h, _) = decode(&s.call("rampParam", br#"["R1","r",-5,1e-4,1e-3]"#));
        assert_eq!(h["ok"], json!(false), "{h}");
    }

    /// `run` (one slice in one call) takes the same steps as the page's advance calls on WASM, in the same chunks: the
    /// same rows, the same snapshots and the same final frame, bit for bit.
    #[test]
    fn a_run_slice_is_the_same_as_its_advance_calls() {
        let hx = |x: f64| format!("\"x{:x}\"", x.to_bits());
        let mut s = Session::new();
        s.call("new", RC.as_bytes());
        let (h, _) = decode(&s.call("netOfPoint", b"[]"));
        let net = h["v"]["4,0"].as_i64().unwrap();
        s.call("setSampler", format!("[[{net}],[],{}]", hx(2e-6)).as_bytes());
        let c = e::load(RC).unwrap();
        let mut l = make_live(&c).unwrap();
        l.set_sampler(&[net as i32], &[], 2e-6);
        let (chunk, half) = (3e-6, 1.5e-6);
        let mut snap_sim = 0.0f64;
        for _ in 0..10 {
            // a slice of 40 us, no wall-time limit in practice (1 s), every snapshot allowed
            let acc = 4e-5;
            let body = format!("[{},{},1000,{},{},1000,true]", hx(acc), hx(chunk), hx(snap_sim), hx(half));
            let buf = s.call("run", body.as_bytes());
            let (h, b) = decode(&buf);
            assert_eq!(h["ok"], json!(true), "{h}");
            // the same calls on the engine directly
            let (mut covered, mut snaps) = (0.0f64, Vec::new());
            let mut tnow = l.frame().t;
            let mut ss = snap_sim;
            while acc - covered > 0.0 {
                let r = l.advance((acc - covered).min(chunk), 1e9);
                let adv = r.t - tnow;
                tnow = r.t;
                covered += adv;
                ss += adv;
                if ss >= half {
                    ss = 0.0;
                    let f = l.frame();
                    snaps.push(f.t);
                    snaps.extend_from_slice(&f.node_v);
                    for p in &f.pin_i {
                        snaps.extend_from_slice(p);
                    }
                }
                if !(adv > 0.0) {
                    break;
                }
            }
            snap_sim = ss;
            assert_eq!(head_f64(&buf, "snap_sim").to_bits(), ss.to_bits());
            assert_eq!(head_f64(&buf, "tr").to_bits(), tnow.to_bits());
            let mut rows = vec![0.0; l.sampled_len()];
            l.take_samples(&mut rows);
            let bits = |v: &[f64]| v.iter().map(|x| x.to_bits()).collect::<Vec<_>>();
            assert_eq!(bits(&b[0]), bits(&rows));
            assert!(!snaps.is_empty());
            assert_eq!(bits(&b[3][..snaps.len()]), bits(&snaps));
            let f = l.frame();
            assert_eq!(bits(&b[3][snaps.len()..snaps.len() + f.node_v.len()]), bits(&f.node_v));
        }
    }

    /// Running on its own (go, tick, pull) takes the engine's own steps: the rows it took and the frame where it stopped
    /// are the bits of the engine advanced straight to that time; it never covers more than the timebase allows.
    #[test]
    fn running_on_its_own_is_the_same_as_advancing() {
        let hx = |x: f64| format!("\"x{:x}\"", x.to_bits());
        let mut s = Session::new();
        s.call("new", RC.as_bytes());
        let (h, _) = decode(&s.call("netOfPoint", b"[]"));
        let net = h["v"]["4,0"].as_i64().unwrap();
        s.call("setSampler", format!("[[{net}],[],{}]", hx(2e-6)).as_bytes());
        // 1 ms of circuit time per second, copies every 5 us, 4 per pull
        let speed = 1e-3;
        s.call("go", format!("[{},{},{},4,false,0]", hx(speed), hx(1e-5), hx(5e-6)).as_bytes());
        let start = Instant::now();
        let (mut steps, mut sim, mut rows, mut snaps) = (0u64, 0.0f64, Vec::new(), 0usize);
        let mut pulls = 0;
        while start.elapsed().as_millis() < 300 {
            match s.tick() {
                Tick::Worked => {}
                Tick::Wait(d) => std::thread::sleep(d),
                Tick::Idle => panic!("idle while running"),
            }
            if start.elapsed().as_millis() > 20 * (pulls + 1) {
                pulls += 1;
                let (h, b) = decode(&s.call("pull", b"[false,true]"));
                assert_eq!(h["ok"], json!(true), "{h}");
                steps += h["steps"].as_u64().unwrap();
                sim += h["sim"].as_f64().unwrap();
                rows.extend_from_slice(&b[0]);
                snaps += h["snaps"].as_u64().unwrap() as usize;
            }
        }
        let buf = s.call("pull", b"[true,true]");
        let (h, b) = decode(&buf);
        assert_eq!(h["on"], json!(false));
        steps += h["steps"].as_u64().unwrap();
        rows.extend_from_slice(&b[0]);
        snaps += h["snaps"].as_u64().unwrap() as usize;
        let t_end = head_f64(&buf, "tr");
        let wall = start.elapsed().as_secs_f64();
        assert!(steps > 10, "{steps} steps");
        assert!(snaps > 0);
        // never ahead of real time x timebase (one step of overshoot at most)
        assert!(t_end <= speed * wall + 1e-6 + 1e-12, "t {t_end} after {wall} s");
        assert!(sim <= t_end + 1e-12);
        // stopped: ticks do nothing
        assert_eq!(s.tick(), Tick::Idle);
        // the same engine advanced straight to that time
        let c = e::load(RC).unwrap();
        let mut l = make_live(&c).unwrap();
        l.set_sampler(&[net as i32], &[], 2e-6);
        let r = l.advance(t_end, 1e9);
        assert_eq!(r.t.to_bits(), t_end.to_bits());
        assert_eq!(r.steps as u64, steps);
        let mut want = vec![0.0; l.sampled_len()];
        l.take_samples(&mut want);
        let bits = |v: &[f64]| v.iter().map(|x| x.to_bits()).collect::<Vec<_>>();
        assert_eq!(bits(&rows), bits(&want));
        let f = l.frame();
        let g = |k: &str| h[k].as_u64().unwrap() as usize;
        let at = g("snaps") * (1 + g("nv") + g("np")) + g("trows");
        assert_eq!(bits(&b[3][at..at + f.node_v.len()]), bits(&f.node_v));
    }

    /// The page stops fetching (hidden window): the run stops stepping after AUTO_STALE_MS and goes on at the next pull
    /// from that moment (no burst for the time it stood).
    #[test]
    fn no_pull_stops_the_run() {
        let hx = |x: f64| format!("\"x{:x}\"", x.to_bits());
        let mut s = Session::new();
        s.call("new", RC.as_bytes());
        s.call("go", format!("[{},{},{},0,true,0]", hx(1e-3), hx(1e-5), hx(5e-6)).as_bytes());
        s.auto.last_pull = Some(Instant::now() - Duration::from_millis(AUTO_STALE_MS as u64 + 50));
        assert_eq!(s.tick(), Tick::Idle);
        let (h, _) = decode(&s.call("pull", b"[false,false]"));
        assert_eq!(h["steps"], json!(0));
        assert!(s.auto.last.is_none());
        assert_ne!(s.tick(), Tick::Idle);
    }

    #[test]
    fn a_bad_document_fails_with_diags() {
        let mut s = Session::new();
        let (h, _) = decode(&s.call("new", br#"{"bsc":1,"parts":[{"id":"R1","type":"res","pins":[[0,0],[1,0]],"p":{"r":1}}]}"#));
        assert_eq!(h["ok"], json!(false));
        assert!(h["diags"].as_array().is_some_and(|d| !d.is_empty()));
        let (h, _) = decode(&s.call("advance", b"[1e-3, 10]"));
        assert_eq!(h["ok"], json!(false));
    }
}
