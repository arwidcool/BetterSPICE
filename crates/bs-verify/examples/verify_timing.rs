//! Debug helper: wall time of bs-engine and ngspice transients at a reltol.
//! usage: verify_timing <file.bsc> <stop> <max_step> [reltol]
use bs_engine::analysis::{self, SimOptions};
use std::time::Instant;

fn main() {
    let a: Vec<String> = std::env::args().collect();
    let c = bs_engine::load_path(std::path::Path::new(&a[1])).unwrap_or_else(|d| panic!("{d:#?}"));
    let f = |i: usize, d: f64| a.get(i).map(|s| s.parse::<f64>().unwrap()).unwrap_or(d);
    let (stop, ms, rt) = (f(2, 0.0), f(3, 0.0), f(4, 1e-6));
    let t0 = Instant::now();
    let w = analysis::tran_with(&c, stop, ms, &SimOptions { reltol: rt, ..SimOptions::default() });
    let ours = t0.elapsed().as_secs_f64();
    let pts = w.as_ref().map(|w| w.t.len()).unwrap_or(0);
    let deck = bs_engine::export::to_spice_deck(&c, &[&format!(".options reltol={rt:e}"), &format!(".tran {ms:e} {stop:e} 0 {ms:e}")]);
    let t1 = Instant::now();
    let ng = bs_ngspice::run_ngspice(&deck, None);
    let ngt = t1.elapsed().as_secs_f64();
    println!("ours {ours:.2} s, {pts} points ({}); ngspice {ngt:.2} s, {} points", if w.is_ok() { "ok" } else { "error" }, ng.map(|n| n.x.len()).unwrap_or(0));
}
