//! Device-class benches fit the part (agent BENCH): power-MOSFET subcircuits with thermal pins and a
//! zero-divisor charge model, polarity detection, runs-but-not-a-transistor is broken, BV=0 diodes,
//! regulators by pin name (EN / SENSE / PG / NR, nominal Vout from the name, negative regulators),
//! single-supply op-amps, open-drain comparators. One test (ngspice is one global simulator).
use bs_models::validate::{Job, Worker};
use std::path::PathBuf;

fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests").join("fixtures").join("bench").join(name)
}

fn job(file: &str, mpn: &str, kind: &str) -> Job {
    let path = fixture(file);
    let text = std::fs::read_to_string(&path).unwrap();
    let line = text.lines().position(|l| l.to_ascii_lowercase().starts_with(&format!(".subckt {}", mpn.to_ascii_lowercase()))).expect("subckt in fixture") + 1;
    Job { id: mpn.to_ascii_lowercase(), mpn: mpn.into(), kind: kind.into(), ty: "subckt".into(), path, line, pins: vec![], raw_failed: None, relax: 0, skip: Vec::new() }
}

#[test]
fn benches_fit_the_part() {
    bs_ngspice::require_ngspice!();
    let mut w = Worker::new(vec![]);

    // power MOSFET: Tcase held at 25 C, drain fed through 10 ohm, zero divisor repaired
    let o = w.validate(&job("power_mos.lib", "PWRN5", "nmos"));
    assert!(o.status == "works" || o.status == "converted", "{o:?}");
    let vth = o.m["vth_250u"];
    assert!((2.7..3.0).contains(&vth), "vth {vth} {:?}", o.m);
    assert!(o.m["id_max_vgs"] > 0.5 && o.m["id_max_vgs"] <= 1.0, "{:?}", o.m);
    assert!(o.m["rds_on"] > 0.0 && o.m["rds_on"] < 1.0, "{:?}", o.m);

    // a P-channel part filed under nmos: found as P-channel, sane threshold
    let o = w.validate(&job("power_mos.lib", "PWRP3", "nmos"));
    assert!(o.status == "works" || o.status == "converted", "{o:?}");
    assert!((1.7..2.2).contains(&o.m["vth_250u"]), "{:?}", o.m);
    assert_eq!(o.fit.as_ref().map(|f| f.ty.as_str()), Some("pmos"), "{o:?}");

    // runs, but is no transistor: broken, with the reason
    let o = w.validate(&job("power_mos.lib", "NOTFET", "nmos"));
    assert_eq!(o.status, "broken", "{o:?}");
    assert!(o.reason.starts_with("Runs (") && o.reason.contains("does not behave like a nmos"), "{}", o.reason);

    // numbered diode macro with the cathode first: found in the other orientation
    let o = w.validate(&job("power_mos.lib", "DREV", "diode"));
    assert!(o.status == "works" || o.status == "converted", "{o:?}");
    assert!((0.4..0.9).contains(&o.m["vf_10m"]), "{:?}", o.m);
    assert_eq!(o.fit.as_ref().map(|f| f.pinmap.clone()), Some(vec![1, 0]), "{o:?}");

    // BV=0 varactor: the raw text hangs ngspice's reverse bench (the pool reruns it with the converted
    // deck in a fresh worker); the converted card has no BV=0
    {
        use bs_models::parse::{DefRef, Library};
        let mut lib = Library::with_search(vec![]);
        let fid = lib.load_file(&fixture("power_mos.lib")).unwrap();
        let def = DefRef::Subckt(lib.find_subckt("VARAC", Some(fid)).unwrap());
        let deck = bs_models::deck::closure_full(&mut lib, def);
        let conv = bs_models::convert::convert(&lib, &deck, "pspice");
        let card = conv.deck.lines.iter().find(|l| l.to_ascii_lowercase().starts_with(".model dvar")).unwrap().to_ascii_lowercase();
        assert!(!card.contains(" bv=") && card.contains("ibv=1m"), "{card}");
        assert!(conv.rules.keys().any(|r| r.contains("BV=0")), "{:?}", conv.rules);
    }

    // LDO with EN / SENSE / PG / NR: regulates at the 3.3 V its name says
    let o = w.validate(&job("ic.lib", "LDO_3P3", "regulator"));
    assert!(o.status == "works" || o.status == "converted", "{o:?}");
    assert!((o.m["vout"] - 3.3).abs() < 0.05, "{:?}", o.m);
    assert_eq!(o.m.get("vnom"), Some(&3.3));

    // negative regulator
    let o = w.validate(&job("ic.lib", "NEGREG", "regulator"));
    assert!(o.status == "works" || o.status == "converted", "{o:?}");
    assert!((o.m["vout"] - 5.0).abs() < 0.05 && o.m.get("negative") == Some(&1.0), "{:?}", o.m);

    // op-amp that only works on a single supply (input stage referred to ground)
    let o = w.validate(&job("ic.lib", "OPGND", "opamp"));
    assert!(o.status == "works" || o.status == "converted", "{o:?}");
    // since the input-range scan (483ec167d) the split +-5 V supply passes first, with the input biased inside the
    // ground-referred range; either way the swing is the fixture's by hand: Bclamp holds the gain node at 0.05 V to
    // V(VCC) - 0.05 V (above ground, whatever VEE is), Ro 50 ohm into the bench's 10 kohm load
    if o.m.get("single_supply").is_none() {
        let ib = o.m.get("input_bias").copied().unwrap_or(f64::NAN);
        assert!(ib > 0.05 && ib < 4.95, "{:?}", o.m);
        let k = 10e3 / (10e3 + 50.0);
        assert!((o.m["vout_min"] - 0.05 * k).abs() < 2e-3 && (o.m["vout_max"] - 4.95 * k).abs() < 2e-3, "{:?}", o.m);
    } else {
        assert_eq!(o.m.get("single_supply"), Some(&5.0), "{:?}", o.m);
    }

    // nested subcircuit definitions are emitted with their cards (TI RNOISE_FREE inside the op-amp)
    let o = w.validate(&job("ic.lib", "OPNEST", "opamp"));
    assert!(o.status == "works" || o.status == "converted", "{o:?}");
    assert!(o.m["a0_db"] > 90.0 && (o.m["gbw"] / 1e6 - 1.0).abs() < 0.1, "{:?}", o.m);

    // open-drain comparator: switches at the reference with the pull-up
    let o = w.validate(&job("ic.lib", "CMPOD", "comparator"));
    assert!(o.status == "works" || o.status == "converted", "{o:?}");
    assert!((o.m["vth"] - 2.5).abs() < 0.05, "{:?}", o.m);
}

#[test]
fn bench_helpers() {
    use bs_models::bench::{relaxed, vdmos_vg_limit, Ana, Bench};
    assert_eq!(vdmos_vg_limit(2.52, 0.01), Some(9.0));
    assert_eq!(vdmos_vg_limit(2.5, 0.1), None);
    let b = Bench { name: "t".into(), els: vec![], ana: Ana::Dc { src: "V1".into(), start: -5.5, stop: 5.5, step: 0.11 }, reltol: 1e-4 };
    let (b2, opts, rev, _) = relaxed(&b, 2).unwrap();
    assert!(rev && opts.contains("method=gear") && opts.contains("rshunt=1e9"), "{opts}");
    assert!(matches!(b2.ana, Ana::Dc { start, stop, step, .. } if start == 5.5 && stop == -5.5 && step < 0.0));
    assert!(relaxed(&b, 0).is_none());
    // split sweep from the source's DC value (0) out to both ends, joined in the original order
    let mut bs = b.clone();
    bs.els.push(bs_models::bench::El::V { name: "V1".into(), p: "a".into(), n: "0".into(), src: bs_models::bench::Src::Dc(0.0) });
    let (lo, hi, _) = bs_models::bench::split_sweep(&bs).unwrap();
    assert!(matches!(lo.ana, Ana::Dc { start, stop, step, .. } if start == 0.0 && stop == -5.5 && step < 0.0));
    assert!(matches!(hi.ana, Ana::Dc { start, stop, step, .. } if start == 0.0 && stop == 5.5 && step > 0.0));
    let mk = |x: Vec<f64>| {
        let mut p = bs_models::ng::Plot::default();
        p.v.insert("v(a)".into(), x.clone());
        p.x = x;
        p
    };
    let j = bs_models::bench::join_split(mk(vec![0.0, -1.0, -2.0]), mk(vec![0.0, 1.0, 2.0]));
    assert_eq!(j.x, vec![-2.0, -1.0, 0.0, 1.0, 2.0]);
    assert_eq!(j.v["v(a)"], vec![-2.0, -1.0, 0.0, 1.0, 2.0]);
    assert_eq!(bs_models::ic::nominal_vout("LP5907_3P8_TRANS"), Some(3.8));
    assert_eq!(bs_models::ic::nominal_vout("LT1963-1.5"), Some(1.5));
    assert_eq!(bs_models::ic::nominal_vout("LP2985-33"), Some(3.3));
    assert_eq!(bs_models::ic::nominal_vout("LP2985-18"), None);
    assert_eq!(bs_models::ic::nominal_vout("TPS72715"), None);
    assert_eq!(bs_models::ic::regulator_role("vin0"), Some("in"));
    assert_eq!(bs_models::ic::regulator_role("onoffn"), Some("enl"));
    assert_eq!(bs_models::ic::regulator_role("sense"), Some("sense"));
    assert!(bs_models::validate::is_thermal_boundary_pin("Tsolder_joint") && !bs_models::validate::is_thermal_boundary_pin("Tj"));
}
