//! The "jump" step (a state that must jump: Newton fails down to the minimum step, then one backward-Euler step of the
//! full maximum step is taken) with a breakpoint inside it. FR1 found it stepping 6 us past a stop breakpoint placed 4 us
//! ahead (engine state, generic astable, max step 1e-5, jump at t = 3.551049e-2 s).
use bs_engine::{analysis, engine::Engine};

const ASTABLE: &str = r##"{"bsc":1,"name":"generic astable","parts":[{"id":"R1","type":"res","pins":[[-35,49],[-35,54]],"p":{"r":2000.0}},{"id":"R2","type":"res","pins":[[-6,49],[-6,54]],"p":{"r":2000.0}},{"id":"R3","type":"res","pins":[[-30,56],[-30,61]],"p":{"r":101000.0}},{"id":"R4","type":"res","pins":[[-14,56],[-14,61]],"p":{"r":100000.0}},{"id":"C1","type":"cap","pins":[[-23,64],[-27,64]],"p":{"c":1e-08}},{"id":"C2","type":"cap","pins":[[-15,64],[-19,64]],"p":{"c":1e-08}},{"id":"V1","type":"vdc","pins":[[-45,50],[-45,55]],"p":{"v":5.0}},{"id":"Q1","type":"npn","pins":[[-6,61],[-10,64],[-6,67]],"p":{}},{"id":"Q2","type":"npn","pins":[[-35,61],[-31,64],[-35,67]],"p":{}},{"id":"#FLG1","type":"gnd","pins":[[-6,68]],"p":{}},{"id":"#FLG2","type":"gnd","pins":[[-35,68]],"p":{}},{"id":"#FLG3","type":"gnd","pins":[[-45,57]],"p":{}}],"wires":[[-35,48,-45,48],[-6,48,-35,48],[-35,49,-35,48],[-6,49,-6,48],[-45,50,-45,48],[-35,55,-35,54],[-30,55,-35,55],[-23,55,-30,55],[-14,55,-19,55],[-6,55,-6,54],[-6,55,-14,55],[-30,56,-30,55],[-14,56,-14,55],[-45,57,-45,55],[-35,61,-35,55],[-6,61,-6,55],[-30,64,-30,61],[-30,64,-31,64],[-27,64,-30,64],[-23,64,-19,55],[-19,64,-23,55],[-14,64,-14,61],[-14,64,-15,64],[-10,64,-14,64],[-35,68,-35,67],[-6,68,-6,67]],"labels":[]}"##;

fn engine_at_jump(max_step: f64, stop: f64) -> Engine {
    let c = bs_engine::load(ASTABLE).unwrap();
    let o = analysis::SimOptions::for_circuit(&c);
    let mut e = Engine::new(&c).unwrap();
    e.opts.gmin = o.gmin;
    e.gear2 = o.method == analysis::Method::Gear;
    e.force_be = o.method == analysis::Method::Euler;
    e.op().unwrap();
    e.stop_bp = stop;
    e.start_tran_until(max_step, stop);
    e
}

/// The time before the first jump step of the run (a step of the full maximum step right after one of well under a
/// thousandth of it), and the stop time of the run it was found in.
fn find_jump(ms: f64) -> (f64, f64) {
    for stop in [5e-2, 4e-2, 6e-2, 8e-2, 1e-1] {
        let mut e = engine_at_jump(ms, stop);
        let mut prev = 0.0;
        while e.t < stop * (1.0 - 1e-12) {
            let tp = e.t;
            if e.step().is_err() {
                break;
            }
            if e.h_last >= 0.999 * ms && prev > 0.0 && prev < 1e-3 * ms {
                eprintln!("jump at {tp:e} in a run to {stop:e}");
                return (tp, stop);
            }
            prev = e.h_last;
        }
    }
    eprintln!("no jump found");
    panic!("the astable no longer takes a jump step: this test needs another circuit");
}

// the run walks about a million steps to the jump: seconds with `--release`, minutes without
#[test]
#[cfg_attr(debug_assertions, ignore = "slow without --release")]
fn jump_with_a_breakpoint_inside_it_still_completes() {
    // FR1: the astable's flip needs a whole maximum step. A breakpoint 4 us ahead cuts the jump to 4 us, which does not
    // converge (the state cannot flip in so short a step): without a way back that step fell to 3e-14 s and the run went
    // on from there. The full jump is tried after the cut one, so the run does what it always did: one step of the full
    // size, which lands within a maximum step of the breakpoint. The cut itself is `jump_step` (unit tests in engine.rs).
    // The maximum step is 30 us: with the integration states taken at the solution (item 1.8) the 10 us run of FR1 flips
    // without a jump up to 0.1 s, and at 20 us the 4 us cut converges; at 30 us the first jump is at 15.4 ms and its cut
    // does not converge (measured 5 Dec).
    let ms = 3e-5;
    let (tj, stop) = find_jump(ms);
    let mut e = engine_at_jump(ms, stop);
    while e.t < tj {
        e.step().unwrap();
    }
    let t0 = e.t;
    let bp = t0 + 4e-6;
    e.stop_bp = bp;
    e.step().unwrap();
    assert!(e.h_last >= 0.999 * ms, "the jump took a step of {:e} s", e.h_last);
    assert!(e.t >= bp && e.t - bp < ms, "from {t0:e} to {:e}, breakpoint {bp:e}", e.t);
    // and the run goes on from there
    for _ in 0..50 {
        e.step().unwrap();
    }
}
