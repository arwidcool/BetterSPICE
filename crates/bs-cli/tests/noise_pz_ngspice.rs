//! The engine's noise and pole-zero analyses against ngspice `.noise` / `.pz` on the same circuits exported with
//! `export-spice` (bs_engine::export). Skipped when the ngspice DLL is missing. `cargo test -p bs-cli --test
//! noise_pz_ngspice -- --nocapture` prints the comparison tables.
use bs_engine::noise::NoiseResult;
use std::path::PathBuf;

/// A port nothing listens on right now. "1" was used for this, but the real-app scripts start the app on BSPICE_PORT=1 (D40).
fn free_port() -> String {
    std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port().to_string()
}

fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests").join("fixtures").join("noisepz").join(name)
}

fn load(name: &str) -> bs_engine::Circuit {
    bs_engine::load_path(&fixture(name)).unwrap_or_else(|d| panic!("{name}: {d:?}"))
}

/// Engine and ngspice noise of one circuit; asserts every density point and the totals within `tol` (relative).
fn noise_case(name: &str, out: &str, src: &str, f1: f64, f2: f64, ppd: u32, tol: f64) -> NoiseResult {
    let c = load(name);
    let o = bs_engine::analysis::SimOptions::for_circuit(&c);
    let r = bs_engine::noise::noise(&c, out, src, f1, f2, ppd, &o).unwrap_or_else(|d| panic!("{name}: {d:?}"));
    let deck = bs_engine::export::to_spice_ac(&c, Some(src));
    let names = bs_engine::export::spice_net_names(&c);
    let node = names[bs_engine::noise::net_index(&c, out).unwrap()].clone();
    let elem = bs_engine::export::elem(&bs_engine::export::spice_id(&c, src), 'V');
    let ng = bs_cli::ngnoise::ng_noise(&deck, &node, None, &elem, f1, f2, ppd).unwrap_or_else(|d| panic!("{name}: ngspice {d:?}\n{deck}"));
    assert_eq!(ng.f.len(), r.f.len(), "{name}: frequency points");
    let mut worst = (0.0f64, 0.0);
    for i in 0..r.f.len() {
        let e = (r.onoise[i] - ng.onoise[i]).abs() / ng.onoise[i];
        let ei = (r.inoise[i] - ng.inoise[i]).abs() / ng.inoise[i];
        if e.max(ei) > worst.0 {
            worst = (e.max(ei), r.f[i]);
        }
    }
    let et = (r.onoise_total - ng.onoise_total).abs() / ng.onoise_total;
    // ngspice integrates the input-referred noise with the gain of each interval's upper point held over the whole
    // interval (noisean.c: lnGainInv of the present point on both ends), 11 % high on an RC at 10 points per decade;
    // the engine integrates the input-referred density itself. ngspice converges to the same value on a fine grid.
    let fine = bs_cli::ngnoise::ng_noise(&deck, &node, None, &elem, f1, f2, 2000).unwrap();
    let eti = (r.inoise_total - fine.inoise_total).abs() / fine.inoise_total;
    println!("\n== noise {name}: V({out}) / {src}, {f1} to {f2} Hz, {ppd}/dec");
    println!("  {:>12} {:>14} {:>14} {:>9}", "f (Hz)", "engine V/rtHz", "ngspice", "diff %");
    for i in (0..r.f.len()).step_by((r.f.len() / 8).max(1)) {
        println!("  {:>12.4e} {:>14.6e} {:>14.6e} {:>9.4}", r.f[i], r.onoise[i], ng.onoise[i], 100.0 * (r.onoise[i] / ng.onoise[i] - 1.0));
    }
    println!("  onoise_total engine {:.6e} V  ngspice {:.6e} V  ({:+.4} %)", r.onoise_total, ng.onoise_total, 100.0 * (r.onoise_total / ng.onoise_total - 1.0));
    println!("  inoise_total engine {:.6e}    ngspice {:.6e} at {ppd}/dec ({:+.4} %), {:.6e} at 2000/dec ({:+.4} %)", r.inoise_total, ng.inoise_total, 100.0 * (r.inoise_total / ng.inoise_total - 1.0), fine.inoise_total, 100.0 * (r.inoise_total / fine.inoise_total - 1.0));
    println!("  worst density difference {:.4} % at {:.4e} Hz", 100.0 * worst.0, worst.1);
    // per part: ngspice device totals (a part's devices summed in power)
    for cb in &r.contribs {
        let id = bs_engine::export::spice_id(&c, &cb.part).to_ascii_lowercase();
        let ngt: f64 = ng.device_totals.iter().filter(|(d, _)| d == &id || d.ends_with(&id[1..]) && d.starts_with(&id[..1]) || d.contains(&id)).map(|x| x.1 * x.1).sum::<f64>().sqrt();
        println!("    {:<6} engine {:.5e}  ngspice {:.5e}  {:?}", cb.part, cb.total, ngt, cb.sources.iter().map(|g| (g.name.as_str(), g.total)).collect::<Vec<_>>());
    }
    println!("  ngspice devices: {:?}", ng.device_totals);
    assert!(worst.0 < tol, "{name}: density off by {:.3} % at {} Hz", 100.0 * worst.0, worst.1);
    assert!(et < tol && eti < tol, "{name}: totals off by {:.3} % / {:.3} %", 100.0 * et, 100.0 * eti);
    r
}

#[test]
fn noise_matches_ngspice() {
    bs_ngspice::require_ngspice!();
    // divider: two 10k: 4kT 5k at the output, flat
    let r = noise_case("divider.bsc", "OUT", "V1", 1.0, 1e6, 10, 1e-3);
    let want = (4.0 * bs_engine::noise::K_BOLTZ * 300.15 * 5e3_f64).sqrt();
    assert!((r.onoise[0] / want - 1.0).abs() < 1e-9, "{} vs {want}", r.onoise[0]);
    noise_case("rc.bsc", "OUT", "V1", 1.0, 1e6, 10, 1e-3);
    noise_case("ce.bsc", "OUT", "V1", 1.0, 100e6, 10, 1e-2);
    noise_case("opamp.bsc", "OUT", "V1", 1.0, 10e6, 10, 1e-2);
    noise_case("cs.bsc", "OUT", "V1", 1.0, 100e6, 10, 1e-2);
    // more models: JFET, diode (RS, shot, flicker), MOSFET in the linear region with NLEV 3 / GDSNOI, level 3 with NLEV 0
    // and its body diode
    noise_case("jfet.bsc", "OUT", "V1", 1.0, 100e6, 10, 1e-2);
    noise_case("diode.bsc", "OUT", "V1", 1.0, 100e6, 10, 1e-2);
    noise_case("cslin.bsc", "OUT", "V1", 1.0, 100e6, 10, 1e-2);
    noise_case("cs0.bsc", "OUT", "V1", 1.0, 100e6, 10, 1e-2);
}

fn pz_case(name: &str, out: &str, src: &str) -> (bs_engine::pz::PzResult, Option<(Vec<(f64, f64)>, Vec<(f64, f64)>)>) {
    let c = load(name);
    let o = bs_engine::analysis::SimOptions::for_circuit(&c);
    let r = bs_engine::pz::pz(&c, out, src, &o).unwrap_or_else(|d| panic!("{name}: {d:?}"));
    let deck = bs_engine::export::to_spice_ac(&c, Some(src));
    let names = bs_engine::export::spice_net_names(&c);
    let node = names[bs_engine::noise::net_index(&c, out).unwrap()].clone();
    let si = c.part_index(src).unwrap();
    let (pp, pn) = (names[c.parts[si].nets[0]].clone(), names[c.parts[si].nets[1]].clone());
    let ng = bs_cli::ngnoise::ng_pz(&deck, &pp, &pn, &node, "0", false);
    println!("\n== pz {name}: V({out}) / {src}  gain k {:.6e}  dc gain {:?}  self check {:.2e}", r.gain, r.dc_gain, r.check);
    let show = |what: &str, e: &[bs_engine::pz::PzRoot], n: Option<&Vec<(f64, f64)>>| {
        println!("  {what}: engine (re, im rad/s; f Hz; Q)");
        for p in e {
            println!("    {:>16.9e} {:>16.9e}   f {:>12.6e}  Q {:?}", p.re, p.im, p.f, p.q);
        }
        match n {
            Some(n) => {
                println!("  {what}: ngspice");
                for p in n {
                    println!("    {:>16.9e} {:>16.9e}", p.0, p.1);
                }
            }
            None => println!("  {what}: ngspice failed"),
        }
    };
    let ngv = ng.as_ref().ok().cloned();
    if let Err(d) = &ng {
        println!("  ngspice: {:?}", d.first().map(|x| x.message.clone()));
    }
    show("poles", &r.poles, ngv.as_ref().map(|x| &x.0));
    show("zeros", &r.zeros, ngv.as_ref().map(|x| &x.1));
    (r, ngv)
}

/// Every ngspice root has an engine root within `tol` (relative), and the other way round when `all`.
fn same_roots(name: &str, what: &str, e: &[bs_engine::pz::PzRoot], n: &[(f64, f64)], tol: f64) {
    for &(re, im) in n {
        let m = (re * re + im * im).sqrt();
        let hit = e.iter().any(|p| ((p.re - re).powi(2) + (p.im - im).powi(2)).sqrt() <= tol * m.max(1e-300));
        assert!(hit, "{name}: ngspice {what} ({re}, {im}) has no engine match in {e:?}");
    }
    assert_eq!(e.len(), n.len(), "{name}: {what} count, engine {e:?} ngspice {n:?}");
}

#[test]
fn pole_zero_matches_ngspice() {
    bs_ngspice::require_ngspice!();
    // RC: one pole at -1/RC = -1e4 rad/s, no zero
    let (r, ng) = pz_case("rc.bsc", "OUT", "V1");
    assert_eq!(r.poles.len(), 1);
    assert!((r.poles[0].re + 1e4).abs() < 1e-8 * 1e4 && r.zeros.is_empty() && r.check < 1e-9);
    let ng = ng.expect("ngspice pz of an RC");
    same_roots("rc", "pole", &r.poles, &ng.0, 1e-4);
    // series RLC: s^2 + (R/L) s + 1/LC, poles -5000 +- j 31225 rad/s
    let (r, ng) = pz_case("rlc.bsc", "B", "V1");
    let w0 = 1.0 / (1e-3f64 * 1e-6).sqrt();
    assert!(r.poles.iter().all(|p| (p.re + 5000.0).abs() < 1e-6 * w0 && (p.im.abs() - (w0 * w0 - 25e6).sqrt()).abs() < 1e-6 * w0), "{:?}", r.poles);
    if let Some(ng) = ng {
        same_roots("rlc", "pole", &r.poles, &ng.0, 1e-4);
    }
    for (name, out) in [("rc.bsc", "OUT"), ("rlc.bsc", "B"), ("sallenkey.bsc", "OUT"), ("twostage.bsc", "OUT"), ("ce.bsc", "OUT")] {
        let (r, ng) = pz_case(name, out, "V1");
        assert!(r.check < 1e-6, "{name}: the roots rebuild the engine's AC response only to {:.2e}", r.check);
        // the independent check: H(jw) = k prod(jw - z) / prod(jw - p) against ngspice's own AC analysis
        let d = against_ngspice_ac(name, out, &r);
        println!("  rebuilt from the engine's roots vs ngspice .ac: largest difference {:.3e} (relative)", d);
        assert!(d < 1e-4, "{name}: engine roots vs ngspice AC {d}");
        if let Some(ng) = ng {
            if !ng.0.is_empty() {
                same_roots(name, "pole", &r.poles, &ng.0, 1e-4);
                same_roots(name, "zero", &r.zeros, &ng.1, 1e-4);
            }
        }
    }
}

/// Largest relative difference between the response rebuilt from the engine's poles, zeros and gain and ngspice's
/// .ac of the same deck, 10 points per decade over the roots' range (floored at 1e-6 of the peak).
fn against_ngspice_ac(name: &str, out: &str, r: &bs_engine::pz::PzResult) -> f64 {
    let c = load(name);
    let deck = bs_engine::export::to_spice_ac(&c, Some("V1"));
    let names = bs_engine::export::spice_net_names(&c);
    let node = names[bs_engine::noise::net_index(&c, out).unwrap()].to_ascii_uppercase();
    let mags: Vec<f64> = r.poles.iter().chain(&r.zeros).map(|p| p.f).filter(|f| *f > 0.0).collect();
    let lo = mags.iter().cloned().fold(f64::INFINITY, f64::min) / 100.0;
    let hi = mags.iter().cloned().fold(0.0, f64::max) * 100.0;
    let w = bs_cli::ngspice::run_ngspice(&format!("{deck}.end
"), Some(&format!(".ac dec 10 {lo:e} {hi:e}"))).unwrap_or_else(|d| panic!("{name}: ngspice ac {d:?}"));
    let s = w.series.iter().find(|x| x.name == format!("V({node})")).unwrap_or_else(|| panic!("{name}: no V({node}) in {:?}", w.series.iter().map(|x| &x.name).collect::<Vec<_>>()));
    let im = s.imag.clone().unwrap();
    let peak = s.values.iter().zip(&im).map(|(a, b)| a.hypot(*b)).fold(0.0, f64::max);
    let mut worst = 0.0f64;
    for (i, f) in w.x.iter().enumerate() {
        let sj = (0.0, 2.0 * std::f64::consts::PI * f);
        let (mut hr, mut hi_) = (r.gain, 0.0);
        let mul = |a: (f64, f64), b: (f64, f64)| (a.0 * b.0 - a.1 * b.1, a.0 * b.1 + a.1 * b.0);
        let div = |a: (f64, f64), b: (f64, f64)| { let d = b.0 * b.0 + b.1 * b.1; ((a.0 * b.0 + a.1 * b.1) / d, (a.1 * b.0 - a.0 * b.1) / d) };
        for z in &r.zeros {
            (hr, hi_) = mul((hr, hi_), (sj.0 - z.re, sj.1 - z.im));
        }
        for p in &r.poles {
            (hr, hi_) = div((hr, hi_), (sj.0 - p.re, sj.1 - p.im));
        }
        let (nr, ni) = (s.values[i], im[i]);
        let d = (hr - nr).hypot(hi_ - ni) / nr.hypot(ni).max(1e-6 * peak);
        worst = worst.max(d);
    }
    worst
}

/// `bspice noise` / `bspice pz` on a file: JSON with the totals and roots, CSV with one row per frequency.
#[test]
fn cli_noise_and_pz() {
    let bin = env!("CARGO_BIN_EXE_bspice");
    let run = |args: &[&str]| {
        let o = std::process::Command::new(bin).args(args).env("BSPICE_PORT", free_port()).stdin(std::process::Stdio::null()).output().unwrap();
        assert!(o.status.success(), "{args:?}: {}", String::from_utf8_lossy(&o.stdout));
        String::from_utf8(o.stdout).unwrap()
    };
    let rc = fixture("rc.bsc").to_string_lossy().to_string();
    let v: serde_json::Value = serde_json::from_str(&run(&["noise", &rc, "--output", "OUT", "--fstart", "1", "--fstop", "1meg", "--ppd", "10"])).unwrap();
    assert_eq!(v["analysis"], "noise");
    // kT/C limited: 4kTR over the RC bandwidth, 203 nV rms from 1 Hz to 1 MHz
    assert!((v["onoise_total"].as_f64().unwrap() / 2.032002e-7 - 1.0).abs() < 1e-5, "{}", v["onoise_total"]);
    assert_eq!(v["contribs"][0]["part"], "R1");
    let csv = run(&["noise", &rc, "--output", "OUT", "--ppd", "1", "--out", "csv"]);
    assert!(csv.starts_with("frequency,onoise V/rtHz,inoise V/rtHz,gain,R1 V/rtHz"), "{csv}");
    assert_eq!(csv.lines().filter(|l| l.starts_with(|c: char| c.is_ascii_digit())).count(), 7, "{csv}");
    let v: serde_json::Value = serde_json::from_str(&run(&["pz", &rc, "--output", "OUT"])).unwrap();
    assert_eq!(v["poles"][0]["re"].as_f64().unwrap().round(), -10000.0);
    // a missing output is a usage error with a fix, not a default
    let o = std::process::Command::new(bin).args(["pz", &rc]).env("BSPICE_PORT", free_port()).stdin(std::process::Stdio::null()).output().unwrap();
    assert!(!o.status.success());
    assert!(String::from_utf8_lossy(&o.stdout).contains("output"), "{}", String::from_utf8_lossy(&o.stdout));
}
