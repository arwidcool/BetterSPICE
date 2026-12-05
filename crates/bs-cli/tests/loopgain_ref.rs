//! The loop-gain analysis (bs_engine::loopgain, double injection) against references:
//! (a) an op-amp with a single-pole model, a capacitive load and a feedback divider, T(f) worked out by hand;
//! (b) the same circuit in ngspice with Middlebrook's voltage and current injections placed by hand in the netlist
//!     (a break source and a sense source at the op-amp output), Tv and Ti measured and combined by
//!     T = (Tv Ti - 1) / (Tv + Ti + 2);
//! (c) the vendor-model regulator examples whose notes state the crossover and the margins measured by a voltage
//!     injection at VINJ (T = -V(OUT) / V(N)).
//! `cargo test -p bs-cli --test loopgain_ref -- --nocapture` prints the comparisons. The ngspice parts are skipped when
//! the ngspice DLL is missing.
use bs_engine::loopgain::{loopgain, LoopGainResult};
use bs_engine::num::C64;
use std::f64::consts::PI;
use std::path::PathBuf;

fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests").join("fixtures").join("loopgain").join(name)
}

fn repo() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("..")
}

fn load(name: &str) -> bs_engine::Circuit {
    bs_engine::load_path(&fixture(name)).unwrap_or_else(|d| panic!("{name}: {d:?}"))
}

/// Fresh ngspice processes as bspice and the app start them (a vendor deck that failed leaves this one unusable).
fn use_bspice_workers() {
    bs_ngspice::set_worker_command(PathBuf::from(env!("CARGO_BIN_EXE_bspice")), vec!["ngspice-worker".to_string()]);
}

// the fixture's values
const GAIN: f64 = 1e5;
const GBW: f64 = 1e6;
const ROUT: f64 = 50.0;
const RF: f64 = 9000.0;
const RG: f64 = 1000.0;
const CL: f64 = 22e-9;

/// By hand: the op-amp's gain A(s) = gain / (1 + s Cp) (Cp = gain / (2 pi gbw) on its 1 ohm pole node), its output
/// behind rout into CL || (RF + RG), the divider back to in-: T = A(s) * Zl / (Zl + rout) * RG / (RF + RG).
fn hand_t(f: f64) -> C64 {
    let one = C64::new(1.0, 0.0);
    let s = C64::new(0.0, 2.0 * PI * f);
    let cp = GAIN / (2.0 * PI * GBW);
    let a = C64::new(GAIN, 0.0) / (one + s * C64::new(cp, 0.0));
    let rd = C64::new(RF + RG, 0.0);
    let zl = rd / (one + s * C64::new(CL * (RF + RG), 0.0));
    a * zl / (zl + C64::new(ROUT, 0.0)) * C64::new(RG / (RF + RG), 0.0)
}

/// The hand crossover (|T| = 1 by bisection on log f) and its phase margin.
fn hand_margins() -> (f64, f64) {
    let (mut a, mut b): (f64, f64) = (1e3, 1e7);
    for _ in 0..200 {
        let m = (a * b).sqrt();
        if hand_t(m).norm() > 1.0 {
            a = m;
        } else {
            b = m;
        }
    }
    let fc = (a * b).sqrt();
    // T's phase from 0 at DC: the two poles take it below -90, never past -180
    let ph = hand_t(fc).arg().to_degrees();
    (fc, 180.0 + ph)
}

fn run(c: &bs_engine::Circuit, at: &str) -> LoopGainResult {
    let o = bs_engine::analysis::SimOptions::for_circuit(c);
    loopgain(c, at, 10.0, 1e7, 20, &o).unwrap_or_else(|d| panic!("{at}: {d:?}"))
}

/// Worst relative difference of T against `t_ref` over the sweep.
fn worst(r: &LoopGainResult, t_ref: impl Fn(usize, f64) -> C64) -> (f64, f64) {
    let mut w = (0.0, 0.0);
    for i in 0..r.f.len() {
        let t = C64::new(r.re[i], r.im[i]);
        let h = t_ref(i, r.f[i]);
        let e = (t - h).norm() / h.norm();
        if e > w.0 {
            w = (e, r.f[i]);
        }
    }
    w
}

#[test]
fn opamp_loop_against_hand_formula() {
    let c = load("opamp_cl.bsc");
    let (fc, pm) = hand_margins();
    println!("\n== op-amp, 22 nF load: by hand crossover {fc:.6} Hz, phase margin {pm:.6} deg");
    // the same loop broken at three places: the op-amp input (unilateral), the output wire and inside the divider
    // (both bilateral: the break sees a source impedance and a load) give the same T
    for at in ["U1.in-", "wire:9,0", "RF.2"] {
        let r = run(&c, at);
        let (e, ef) = worst(&r, |_, f| hand_t(f));
        let (rfc, rpm) = (r.crossover.unwrap(), r.phase_margin.unwrap());
        println!(
            "  at {at:<9} ({}): crossover {rfc:.6} Hz ({:+.2e}), phase margin {rpm:.6} deg ({:+.2e}), gain margin {:?}, worst |dT|/|T| {e:.2e} at {ef:.3e} Hz; enters {} returns {}",
            r.break_desc,
            rfc / fc - 1.0,
            rpm - pm,
            r.gain_margin,
            r.enters,
            r.returns
        );
        assert!(e < 1e-4, "{at}: T differs from the hand formula by {e} at {ef} Hz");
        assert!((rfc / fc - 1.0).abs() < 1e-4, "{at}: crossover {rfc} against {fc}");
        assert!((rpm - pm).abs() < 0.01, "{at}: phase margin {rpm} against {pm}");
        assert!((r.low_gain_db - 20.0 * hand_t(10.0).norm().log10()).abs() < 1e-3);
        assert!(r.gain_margin.is_none(), "two poles never reach -180 degrees");
    }
}

#[test]
fn three_pole_loop_gain_margin_against_hand_formula() {
    // the fixture with CL = 10 nF and CF = 4.7 nF across RG: a third pole in the divider takes the phase past -180
    let c = load("opamp_cl.bsc");
    let mut f = c.file.clone();
    for p in f.parts.iter_mut().filter(|p| p.id == "CL") {
        p.p.insert("c".into(), serde_json::json!(10e-9));
    }
    let mut cp = serde_json::Map::new();
    cp.insert("c".into(), serde_json::json!(4.7e-9));
    f.parts.push(bs_engine::PartDef { id: "CF".into(), kind: "cap".into(), pins: vec![[5, 5], [5, 9]], p: cp, ..Default::default() });
    let c = bs_engine::from_file(f).unwrap();
    let one = C64::new(1.0, 0.0);
    let t = |f: f64| {
        let s = C64::new(0.0, 2.0 * PI * f);
        let a = C64::new(GAIN, 0.0) / (one + s * C64::new(GAIN / (2.0 * PI * GBW), 0.0));
        let zg = one / (C64::new(1.0 / RG, 0.0) + s * C64::new(4.7e-9, 0.0));
        let zfb = C64::new(RF, 0.0) + zg;
        let zl = one / (one / zfb + s * C64::new(10e-9, 0.0));
        a * zl / (zl + C64::new(ROUT, 0.0)) * zg / zfb
    };
    let bis = |g: &dyn Fn(f64) -> f64, mut a: f64, mut b: f64| {
        for _ in 0..200 {
            let m = (a * b).sqrt();
            if (g(m) > 0.0) == (g(a) > 0.0) {
                a = m;
            } else {
                b = m;
            }
        }
        (a * b).sqrt()
    };
    let fc = bis(&|f| t(f).norm() - 1.0, 1e3, 1e6);
    let pm = 180.0 + t(fc).arg().to_degrees();
    let fp = bis(&|f| t(f).im, 7e4, 1e6);
    let gm = -20.0 * t(fp).norm().log10();
    let r = run(&c, "U1.in-");
    let (e, ef) = worst(&r, |_, f| t(f));
    println!("
== three poles: hand crossover {fc:.4} Hz, phase margin {pm:.5}, gain margin {gm:.5} dB at {fp:.4} Hz");
    println!("   engine crossover {:.4} Hz, phase margin {:.5}, gain margin {:.5} dB at {:.4} Hz, worst |dT|/|T| {e:.2e} at {ef:.3e} Hz", r.crossover.unwrap(), r.phase_margin.unwrap(), r.gain_margin.unwrap(), r.gain_margin_f.unwrap());
    assert!(e < 1e-4);
    assert!((r.crossover.unwrap() / fc - 1.0).abs() < 1e-6 && (r.phase_margin.unwrap() - pm).abs() < 1e-4);
    assert!((r.gain_margin_f.unwrap() / fp - 1.0).abs() < 1e-6 && (r.gain_margin.unwrap() - gm).abs() < 1e-4);
}

#[test]
fn break_points_that_are_refused() {
    let c = load("opamp_cl.bsc");
    let o = bs_engine::analysis::SimOptions::for_circuit(&c);
    let msg = |at: &str| loopgain(&c, at, 10.0, 1e7, 10, &o).err().map(|d| d[0].message.clone()).unwrap_or_default();
    assert!(msg("FB").contains("joins 3 pins"), "{}", msg("FB"));
    assert!(msg("RF").contains("not a voltage source"), "{}", msg("RF"));
    assert!(msg("U1.zz").contains("no pin"), "{}", msg("U1.zz"));
    assert!(msg("wire:3,3").contains("no wire"), "{}", msg("wire:3,3"));
    assert!(msg("NOPE").contains("not a part"), "{}", msg("NOPE"));
    assert!(msg("GND1.1").contains("ground"), "{}", msg("GND1.1"));
    // the direction is found by itself: the source turned round gives the same loop gain
    let mut f = c.file.clone();
    let vb = |p: [[i32; 2]; 2]| bs_engine::PartDef { id: "VINJ".into(), kind: "vdc".into(), pins: p.to_vec(), ..Default::default() };
    f.wires.clear();
    f.parts.push(vb([[8, 0], [10, 0]]));
    let a = bs_engine::from_file(f.clone()).unwrap();
    f.parts.pop();
    f.parts.push(vb([[10, 0], [8, 0]]));
    let b = bs_engine::from_file(f).unwrap();
    let (ra, rb) = (run(&a, "VINJ"), run(&b, "VINJ"));
    println!("turned round: {:?} {:?} / {:?} {:?} / {} {}", ra.crossover, ra.phase_margin, rb.crossover, rb.phase_margin, ra.enters, rb.enters);
    assert!((ra.phase_margin.unwrap() - rb.phase_margin.unwrap()).abs() < 1e-6);
    assert!((ra.crossover.unwrap() / rb.crossover.unwrap() - 1.0).abs() < 1e-6);
    assert_eq!(ra.enters, rb.enters);
}

#[test]
fn opamp_loop_against_ngspice_middlebrook() {
    bs_ngspice::require_ngspice!();
    use_bspice_workers();
    let c = load("opamp_vb.bsc");
    let r = run(&c, "VB");
    // the netlist: VB carries AC 1 (voltage injection); ILB injects 1 A AC into its + node X (current injection, run
    // B minus run A); VS senses the current into the forward side
    let deck = bs_engine::export::to_spice_ac(&c, Some("VB"));
    let names = bs_engine::export::spice_net_names(&c);
    let net = |n: &str| names[bs_engine::noise::net_index(&c, n).unwrap()].clone();
    let br = |id: &str| format!("{}#branch", bs_engine::export::elem(&bs_engine::export::spice_id(&c, id), 'V'));
    let (x, y) = (net("X"), net("Y"));
    let want = vec![x.clone(), y.clone(), br("VB"), br("VS")];
    let inj = |ac: u32| vec![format!("ILB 0 {x} DC 0 AC {ac}")];
    let (f, a) = bs_cli::ngloop::ng_ac(&deck, &inj(0), 10.0, 1e7, 20, &want).unwrap_or_else(|d| panic!("{d:?}\n{deck}"));
    let (_, b) = bs_cli::ngloop::ng_ac(&deck, &inj(1), 10.0, 1e7, 20, &want).unwrap();
    assert_eq!(f.len(), r.f.len());
    let cx = |v: (f64, f64)| C64::new(v.0, v.1);
    let one = C64::new(1.0, 0.0);
    let two = C64::new(2.0, 0.0);
    let t_ng: Vec<C64> = (0..f.len())
        .map(|i| {
            // Middlebrook: Tv = -v(return) / v(forward); Ti = i(into the return side) / i(into the forward side)
            let tv = C64::new(0.0, 0.0) - cx(a[1][i]) / cx(a[0][i]);
            let ir = cx(b[2][i]) - cx(a[2][i]);
            let ifw = cx(b[3][i]) - cx(a[3][i]);
            let ti = ir / ifw;
            (tv * ti - one) / (tv + ti + two)
        })
        .collect();
    let (e, ef) = worst(&r, |i, _| t_ng[i]);
    let (eh, _) = worst(&r, |_, f| hand_t(f));
    // margins of the ngspice curve (interpolated between its points) and by hand
    let s_ng: Vec<C64> = t_ng.iter().map(|&t| one / (one + t)).collect();
    let rn = bs_engine::loopgain::from_samples(&f, &s_ng, false, None);
    let (fc, pm) = hand_margins();
    println!("\n== op-amp loop at VB: engine against ngspice (Middlebrook Tv, Ti by hand in the netlist)");
    println!("  {:>12} {:>12} {:>12} {:>10} {:>10}", "f (Hz)", "engine dB", "ngspice dB", "engine deg", "ngspice deg");
    for i in (0..f.len()).step_by(12) {
        println!("  {:>12.4e} {:>12.6} {:>12.6} {:>10.4} {:>10.4}", f[i], r.mag_db[i], 20.0 * t_ng[i].norm().log10(), r.phase_deg[i], t_ng[i].arg().to_degrees());
    }
    println!(
        "  crossover engine {:.6} Hz, ngspice {:.6} Hz, hand {fc:.6} Hz; phase margin engine {:.5}, ngspice {:.5}, hand {pm:.5} deg",
        r.crossover.unwrap(),
        rn.crossover.unwrap(),
        r.phase_margin.unwrap(),
        rn.phase_margin.unwrap()
    );
    println!("  worst |dT|/|T| against ngspice {e:.2e} at {ef:.3e} Hz, against the hand formula {eh:.2e}");
    assert!(e < 1e-4, "engine against ngspice: {e} at {ef} Hz");
    assert!((r.crossover.unwrap() / rn.crossover.unwrap() - 1.0).abs() < 0.01);
    assert!((r.phase_margin.unwrap() - rn.phase_margin.unwrap()).abs() < 1.0);
    assert!((r.crossover.unwrap() / fc - 1.0).abs() < 1e-4);
    assert!((r.phase_margin.unwrap() - pm).abs() < 0.01);
}

#[test]
fn ngspice_route_matches_the_engine() {
    // the route a vendor-model circuit takes (two runs of the app's accurate AC sweep in ngspice) on the op-amp loop
    bs_ngspice::require_ngspice!();
    use_bspice_workers();
    let c = load("opamp_cl.bsc");
    let dir = fixture("");
    for at in ["U1.in-", "wire:9,0", "RF.2"] {
        let r = run(&c, at);
        let v = bs_cli::ngloop::accurate_loopgain(&c, &dir, at, 10.0, 1e7, 20).unwrap_or_else(|d| panic!("{at}: {d:?}"));
        let (fc, pm) = (v["crossover"].as_f64().unwrap(), v["phase_margin"].as_f64().unwrap());
        let mags: Vec<f64> = serde_json::from_value(v["mag_db"].clone()).unwrap();
        let worst = mags.iter().zip(&r.mag_db).map(|(a, b)| (a - b).abs()).fold(0.0, f64::max);
        println!("  ngspice route at {at:<9}: crossover {fc:.3} Hz (engine {:.3}), phase margin {pm:.4} (engine {:.4}), worst |T| difference {worst:.2e} dB, enters {}", r.crossover.unwrap(), r.phase_margin.unwrap(), v["enters"]);
        assert!((fc / r.crossover.unwrap() - 1.0).abs() < 1e-3, "{at}");
        assert!((pm - r.phase_margin.unwrap()).abs() < 0.05, "{at}");
        assert!(worst < 1e-3, "{at}: {worst} dB");
        assert_eq!(v["enters"], serde_json::json!(r.enters));
    }
}

#[test]
fn the_example_states_its_margins() {
    // examples/op-amp-circuits/opamp-capacitive-load-loop-gain.bsc: its notes say 178 kHz and 20.9 degrees; the
    // ngspice route (Middlebrook in ngspice through the app's AC sweep) gives the same
    let path = repo().join("examples").join("op-amp-circuits").join("opamp-capacitive-load-loop-gain.bsc");
    let c = bs_engine::load_path(&path).unwrap();
    let o = bs_engine::analysis::SimOptions::for_circuit(&c);
    let r = loopgain(&c, "U1.in-", 10.0, 1e7, 40, &o).unwrap();
    let (fc, pm) = (r.crossover.unwrap(), r.phase_margin.unwrap());
    println!("
== example: crossover {fc:.1} Hz, phase margin {pm:.3} deg, gain margin {:?}", r.gain_margin);
    assert!((fc / 178e3 - 1.0).abs() < 0.003, "{fc}");
    assert!((pm - 20.9).abs() < 0.05, "{pm}");
    assert!(r.gain_margin.is_none());
    if bs_ngspice::testing::ngspice_present("loopgain_ref ngspice route") {
        use_bspice_workers();
        let v = bs_cli::ngloop::accurate_loopgain(&c, path.parent().unwrap(), "U1.in-", 10.0, 1e7, 40).unwrap();
        let (nfc, npm) = (v["crossover"].as_f64().unwrap(), v["phase_margin"].as_f64().unwrap());
        println!("   ngspice route: crossover {nfc:.1} Hz, phase margin {npm:.3} deg");
        assert!((nfc / fc - 1.0).abs() < 1e-3 && (npm - pm).abs() < 0.05);
    }
}

/// The vendor regulator examples: (file, crossover Hz, phase margin deg, gain margin dB) as their notes state.
const NOTED: &[(&str, f64, f64, f64)] = &[
    ("buck-tps40195-type3-loop-measured.bsc", 46.4e3, 57.0, 12.7),
    ("boost-tps40210-rhp-zero-loop-measured.bsc", 4.50e3, 54.4, 16.4),
    ("hv-buck-tps54160-48v-5v-loop-measured.bsc", 8.71e3, 61.2, 28.6),
    ("sync-buck-lm5116-48v-5v-loop-measured.bsc", 4.17e3, 59.7, 33.9),
];

#[test]
fn vendor_regulator_examples_against_their_notes() {
    bs_ngspice::require_ngspice!();
    use_bspice_workers();
    let dir = repo().join("examples").join("vendor-chip-regulators");
    println!("
== vendor regulator examples (ngspice, double injection at VINJ) against the crossover and margins in their notes");
    let mut bad = vec![];
    for &(file, fc, pm, gm) in NOTED {
        let path = dir.join(file);
        let json = std::fs::read_to_string(&path).unwrap();
        let ac = serde_json::from_str::<serde_json::Value>(&json).unwrap()["sim"]["ac"].clone();
        let params = serde_json::json!({"at": "VINJ", "fStart": ac["fStart"], "fStop": ac["fStop"], "ptsPerDec": ac["ppd"]});
        let r = match bs_cli::mcp::accurate_simulate(&json, "loopgain", &params, &dir) {
            Ok(r) => r,
            // HJ: the TI model files come with the model library, not the repository; without them this part is skipped
            // like the ngspice one (BSPICE_MODELS=<models folder> points at an installed library)
            Err(e) if e.to_string().contains("not found") && e.to_string().contains("E_MODEL") => {
                eprintln!("skipping {file}: its vendor model file is not installed here (set BSPICE_MODELS to the model library): {e}");
                continue;
            }
            Err(e) => panic!("{file}: {e}"),
        };
        let (rfc, rpm, rgm) = (r["crossover"].as_f64().unwrap(), r["phase_margin"].as_f64().unwrap(), r["gain_margin"].as_f64().unwrap_or(f64::NAN));
        println!(
            "  {file:<46} crossover {rfc:>9.1} Hz (notes {fc:>7.0}, {:+.2} %)  phase margin {rpm:>6.2} (notes {pm}, {:+.2})  gain margin {rgm:>6.2} dB (notes {gm}, {:+.2})",
            100.0 * (rfc / fc - 1.0),
            rpm - pm,
            rgm - gm
        );
        assert_eq!(r["engine"], "ngspice");
        // the notes' own measure today: the app's AC sweep (the same ngspice route) of V(OUT) and V(N) with VINJ as the
        // source, the loop gain taken as Tv = -V(OUT) / V(N) as the notes say
        let acr = bs_ngspice::in_fresh_workers(|| bs_cli::mcp::accurate_simulate(&json, "ac", &serde_json::json!({"source": "VINJ", "fStart": ac["fStart"], "fStop": ac["fStop"], "ptsPerDec": ac["ppd"]}), &dir)).unwrap();
        let fs: Vec<f64> = serde_json::from_value(acr["f"].clone()).unwrap();
        let ser = |n: &str| -> Vec<C64> {
            let s = acr["series"].as_array().unwrap().iter().find(|s| s["name"].as_str().is_some_and(|x| x.eq_ignore_ascii_case(n))).unwrap_or_else(|| panic!("{file}: no {n}"));
            let m: Vec<f64> = serde_json::from_value(s["mag_db"].clone()).unwrap();
            let p: Vec<f64> = serde_json::from_value(s["phase_deg"].clone()).unwrap();
            m.iter().zip(&p).map(|(m, p)| { let a = 10f64.powf(m / 20.0); C64::new(a * p.to_radians().cos(), a * p.to_radians().sin()) }).collect()
        };
        let (vo, vn) = (ser("V(OUT)"), ser("V(N)"));
        let one = C64::new(1.0, 0.0);
        let s_v: Vec<C64> = (0..fs.len()).map(|i| one / (one - vo[i] / vn[i])).collect();
        let rv = bs_engine::loopgain::from_samples(&fs, &s_v, false, None);
        let (vfc, vpm, vgm) = (rv.crossover.unwrap(), rv.phase_margin.unwrap(), rv.gain_margin.unwrap_or(f64::NAN));
        println!("    the app's AC sweep today, Tv = -V(OUT)/V(N): crossover {vfc:.1} Hz ({:+.3} %), phase margin {vpm:.2} ({:+.3}), gain margin {vgm:.2} dB ({:+.3})", 100.0 * (rfc / vfc - 1.0), rpm - vpm, rgm - vgm);
        if (rfc / vfc - 1.0).abs() > 0.01 || (rpm - vpm).abs() > 1.0 || (rgm - vgm).abs() > 1.0 {
            bad.push(format!("{file}: against the AC sweep's Tv"));
        }
        if (rfc / fc - 1.0).abs() > 0.01 || (rpm - pm).abs() > 1.0 || (rgm - gm).abs() > 1.0 {
            println!("    differs from the notes by more than 1 % / 1 degree / 1 dB");
            if (vfc / fc - 1.0).abs() <= 0.01 && (vpm - pm).abs() <= 1.0 {
                bad.push(format!("{file}: against the notes, which the AC sweep reproduces"));
            }
        }
    }
    assert!(bad.is_empty(), "{bad:?}");
}
