//! P2 (0.7.0): the engine's junction self-heating (devices/selfheat.rs) and per-source AC magnitude against ngspice.
//! Skipped when the ngspice DLL is missing.
#[path = "../../bs-engine/tests/common/mod.rs"]
mod common;
use bs_engine::analysis;
use common::*;

const M: &str = r#""vdmos":1,"vto":3,"kp":2,"lambda":0,"mtriode":1,"tcvth":0.003,"rth_ja":2,"tamb":27"#;

/// A VDMOS with self-heating: the operating point (current, power, so Tj = Ta + P Rth) matches ngspice's thermal VDMOS.
#[test]
fn vdmos_self_heating_op_matches_ngspice() {
    bs_ngspice::require_ngspice!();
    for (vg, vd) in [(6.0, 10.0), (5.0, 20.0), (4.5, 5.0)] {
        let c = net(&[
            ("VD", "vdc", &["d", "0"], &format!(r#"{{"v":{vd}}}"#)),
            ("VG", "vdc", &["g", "0"], &format!(r#"{{"v":{vg}}}"#)),
            ("M1", "nmos", &["d", "g", "0"], &format!("{{{M}}}")),
        ]);
        let o = analysis::op(&c).unwrap_or_else(|d| panic!("{d:#?}"));
        let k = o.part_ids.iter().position(|p| p == "M1").unwrap();
        let p_eng = o.power[k];
        let deck = bs_engine::export::to_spice_deck(&c, &[".op"]);
        let ng = bs_cli::ngspice::run_ngspice(&deck, None).unwrap_or_else(|d| panic!("{d:?}\n{deck}"));
        let id_ng = -ng.get("I(VD)").expect("I(VD)").values[0];
        let tj_ng = ng.get("V(TJ_M1)").unwrap_or_else(|| panic!("no tj node: {:?}\n{deck}", ng.series.iter().map(|s| &s.name).collect::<Vec<_>>())).values[0];
        let p_ng = id_ng * vd;
        let tj_eng = 27.0 + 2.0 * p_eng;
        println!("vg {vg} vd {vd}: P engine {p_eng:.4} W ngspice {p_ng:.4} W; Tj engine {tj_eng:.3} ngspice {tj_ng:.3}");
        assert!((p_eng / p_ng - 1.0).abs() < 2e-3, "power {p_eng} vs {p_ng}");
        assert!((tj_eng - tj_ng).abs() < 0.05 + 2e-3 * (tj_ng - 27.0), "Tj {tj_eng} vs {tj_ng}");
    }
}

/// The thermal time constant: a gate step into a VDMOS, current as it heats, against ngspice's Rthjc / Cthj network.
#[test]
fn vdmos_self_heating_transient_matches_ngspice() {
    bs_ngspice::require_ngspice!();
    let p = r#""vdmos":1,"vto":3,"kp":2,"lambda":0,"mtriode":1,"tcvth":0.004,"rth_ja":3,"cth":0.1,"tamb":27"#;
    let c = net(&[
        ("VD", "vdc", &["d", "0"], r#"{"v":10}"#),
        ("VG", "vpulse", &["g", "0"], r#"{"v1":0,"v2":6,"delay":0.1,"rise":1e-6,"fall":1e-6,"width":100,"period":200}"#),
        ("M1", "nmos", &["d", "g", "0"], &format!("{{{p}}}")),
    ]);
    // tau = 3 * 0.1 = 0.3 s
    let w = analysis::tran(&c, 2.0, 5e-3).unwrap_or_else(|d| panic!("{d:#?}"));
    let deck = bs_engine::export::to_spice_deck(&c, &[".tran 5m 2 0 5m"]);
    let ng = bs_cli::ngspice::run_ngspice(&deck, None).unwrap_or_else(|d| panic!("{d:?}\n{deck}"));
    let idn = ng.get("I(VD)").unwrap();
    let ie = wave(&w, "I(VD)");
    let at = |x: &[f64], v: &[f64], t: f64| {
        let k = x.partition_point(|&a| a < t).clamp(1, x.len() - 1);
        v[k - 1] + (v[k] - v[k - 1]) * (t - x[k - 1]) / (x[k] - x[k - 1])
    };
    let i_start = at(&ng.x, &idn.values, 0.12).abs();
    let i_end = at(&ng.x, &idn.values, 1.95).abs();
    assert!((i_start - i_end).abs() / i_start > 0.02, "self-heating must show: {i_start} -> {i_end}");
    let mut worst = 0.0f64;
    for t in [0.12, 0.2, 0.3, 0.4, 0.5, 0.7, 1.0, 1.5, 1.95] {
        let (a, b) = (at(&w.t, ie, t).abs(), at(&ng.x, &idn.values, t).abs());
        println!("t {t:5}: engine {a:.5} A, ngspice {b:.5} A  ({:+.3} %)", 100.0 * (a / b - 1.0));
        worst = worst.max((a / b - 1.0).abs());
    }
    assert!(worst < 1e-3, "worst relative difference {worst}");
}

// ------------------------------------------------------------------------------------------------ POLY sources

type Pt<'a> = (&'a str, &'a str, &'a [&'a str], &'a str);

/// Engine operating point against ngspice on the exported deck: every named node within `tol` volts.
fn poly_op(parts: &[Pt], nodes: &[&str], tol: f64) {
    let c = net(parts);
    let o = analysis::op(&c).unwrap_or_else(|d| panic!("{d:#?}"));
    let deck = bs_engine::export::to_spice_deck(&c, &[".op"]);
    let ng = bs_cli::ngspice::run_ngspice(&deck, None).unwrap_or_else(|d| panic!("{d:?}\n{deck}"));
    for n in nodes {
        let e = v(&o, n);
        let g = ng.get(&format!("V({n})")).unwrap_or_else(|| panic!("no node {n} in ngspice\n{deck}")).values[0];
        println!("  V({n}): engine {e:.9} ngspice {g:.9}");
        assert!((e - g).abs() < tol, "V({n}): engine {e} ngspice {g}\n{deck}");
    }
}

#[test]
fn poly_sources_match_ngspice_op() {
    bs_ngspice::require_ngspice!();
    // E, one control, cubic
    poly_op(
        &[("V1", "vdc", &["c", "0"], r#"{"v":1.7}"#), ("E1", "vcvs", &["o", "0", "c", "0"], r#"{"poly":"0.3 2 -0.5 0.25"}"#), ("RL", "res", &["o", "0"], r#"{"r":1000}"#)],
        &["o"],
        1e-9,
    );
    // E, two controls, up to the cubic terms
    poly_op(
        &[
            ("V1", "vdc", &["a", "0"], r#"{"v":1.5}"#),
            ("V2", "vdc", &["b", "0"], r#"{"v":-0.5}"#),
            ("E1", "vcvs:poly2", &["o", "0", "a", "0", "b", "0"], r#"{"poly":"1 2 3 4 5 6 7 8 9 10"}"#),
            ("RL", "res", &["o", "0"], r#"{"r":1000}"#),
        ],
        &["o"],
        1e-9,
    );
    // G, three controls (degree 2), into a resistor, controls floating-referenced to ground through other nodes
    poly_op(
        &[
            ("V1", "vdc", &["a", "0"], r#"{"v":2}"#),
            ("V2", "vdc", &["b", "0"], r#"{"v":3}"#),
            ("V3", "vdc", &["c", "0"], r#"{"v":-1}"#),
            ("G1", "vccs:poly3", &["0", "o", "a", "b", "b", "c", "a", "c"], r#"{"poly":"0.001 0.002 -0.001 0.0005 0.0001 0.0002 -0.0003 0.0004 0.0001 0.0002"}"#),
            ("RL", "res", &["o", "0"], r#"{"r":100}"#),
        ],
        &["o"],
        1e-9,
    );
    // H and F: the sense port in series with a resistor
    poly_op(
        &[
            ("V1", "vdc", &["s", "0"], r#"{"v":2}"#),
            ("R1", "res", &["s", "m"], r#"{"r":1000}"#),
            ("H1", "ccvs", &["o", "0", "m", "0"], r#"{"poly":"0.1 1000 50000 -1e6"}"#),
            ("RL", "res", &["o", "0"], r#"{"r":1000}"#),
        ],
        &["o", "m"],
        1e-9,
    );
    poly_op(
        &[
            ("V1", "vdc", &["s", "0"], r#"{"v":2}"#),
            ("R1", "res", &["s", "m"], r#"{"r":1000}"#),
            ("V2", "vdc", &["t", "0"], r#"{"v":1}"#),
            ("R2", "res", &["t", "n"], r#"{"r":500}"#),
            ("F1", "cccs:poly2", &["0", "o", "m", "0", "n", "0"], r#"{"poly":"0 3 2 1000 5000 20000"}"#),
            ("RL", "res", &["o", "0"], r#"{"r":10}"#),
        ],
        &["o"],
        1e-9,
    );
}

/// The AC analysis of a POLY source is the gradient at the operating point.
#[test]
fn poly_ac_matches_ngspice() {
    bs_ngspice::require_ngspice!();
    let c = net(&[
        ("V1", "vsin", &["c", "0"], r#"{"offset":2,"amp":0.1,"freq":1000,"ac_mag":1}"#),
        ("E1", "vcvs", &["o", "0", "c", "0"], r#"{"poly":"0 1 0.5 0.25"}"#),
        ("R1", "res", &["o", "p"], r#"{"r":1000}"#),
        ("C1", "cap", &["p", "0"], r#"{"c":1e-7}"#),
    ]);
    let a = analysis::ac(&c, "V1", 10.0, 1e5, 5).unwrap_or_else(|d| panic!("{d:#?}"));
    let deck = format!("{}.ac dec 5 10 100k
.end
", bs_engine::export::to_spice_ac(&c, Some("V1")));
    let ng = bs_cli::ngspice::run_ngspice(&deck, None).unwrap_or_else(|d| panic!("{d:?}\n{deck}"));
    let e = a.series.iter().find(|s| s.name.eq_ignore_ascii_case("V(p)")).unwrap();
    let g = ng.get("V(p)").unwrap();
    assert_eq!(e.mag_db.len(), g.values.len());
    for k in 0..e.mag_db.len() {
        // ngspice's series for an AC run carries the magnitude of the complex vector
        let im = g.imag.as_ref().map(|v| v[k]).unwrap_or(0.0);
        let gm = 20.0 * g.values[k].hypot(im).log10();
        assert!((e.mag_db[k] - gm).abs() < 1e-6, "f {}: engine {} dB ngspice {gm} dB", a.f[k], e.mag_db[k]);
    }
}

/// ngspice's `.noise` and `.pz` ignore the source's `AC mag phase`: the input-referred density is per unit of the source.
/// The engine does the same, so `ac_mag` / `ac_phase` change nothing in noise and pole-zero (docs/DEVICES.md), and both
/// agree with ngspice with the magnitude set.
#[test]
fn noise_and_pz_per_unit_source_like_ngspice() {
    bs_ngspice::require_ngspice!();
    let mk = |extra: &str| {
        net(&[("V1", "vdc", &["in", "0"], &format!(r#"{{"v":1{extra}}}"#)), ("R1", "res", &["in", "out"], r#"{"r":10000,"tol":0}"#), ("C1", "cap", &["out", "0"], r#"{"c":1e-9,"tol":0}"#)])
    };
    let base = mk("");
    let c = mk(r#","ac_mag":3,"ac_phase":40"#);
    let o = bs_engine::analysis::SimOptions::for_circuit(&c);
    let r = bs_engine::noise::noise(&c, "out", "V1", 100.0, 1e6, 5, &o).unwrap();
    let deck = bs_engine::export::to_spice_ac(&c, Some("V1"));
    assert!(deck.contains("AC 3e0 4e1"), "{deck}");
    let ng = bs_cli::ngnoise::ng_noise(&deck, "out", None, "v1", 100.0, 1e6, 5).unwrap();
    let ng_base = bs_cli::ngnoise::ng_noise(&bs_engine::export::to_spice_ac(&base, Some("V1")), "out", None, "v1", 100.0, 1e6, 5).unwrap();
    for k in 0..r.f.len() {
        assert_eq!(ng.inoise[k].to_bits(), ng_base.inoise[k].to_bits(), "ngspice: the AC magnitude must not enter the noise");
        assert!((r.onoise[k] / ng.onoise[k] - 1.0).abs() < 1e-6, "onoise at {}", r.f[k]);
        assert!((r.inoise[k] / ng.inoise[k] - 1.0).abs() < 1e-6, "inoise at {}", r.f[k]);
    }
    // pole-zero: the pole of the RC at -1/RC in both, with the magnitude set
    let (poles, _z) = bs_cli::ngnoise::ng_pz(&deck, "in", "0", "out", "0", false).unwrap();
    let pe = bs_engine::pz::pz(&c, "out", "V1", &o).unwrap();
    assert_eq!(poles.len(), 1);
    assert!((pe.poles[0].re / poles[0].0 - 1.0).abs() < 1e-6, "{} vs {}", pe.poles[0].re, poles[0].0);
}

/// Loop gain is a ratio of two responses to the one injected test source: a source `ac_mag` cannot enter it.
#[test]
fn loop_gain_ignores_ac_mag() {
    let path = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests").join("fixtures").join("loopgain").join("opamp_cl.bsc");
    let a = bs_engine::load_path(&path).unwrap_or_else(|d| panic!("{d:?}"));
    let mut b = a.clone();
    for p in b.parts.iter_mut().filter(|p| p.kind.starts_with('v') && p.kind != "vcvs") {
        p.p.insert("ac_mag".into(), serde_json::json!(5.0));
        p.p.insert("ac_phase".into(), serde_json::json!(70.0));
    }
    let (oa, ob) = (bs_engine::analysis::SimOptions::for_circuit(&a), bs_engine::analysis::SimOptions::for_circuit(&b));
    let ra = bs_engine::loopgain::loopgain(&a, "U1.in-", 10.0, 1e7, 10, &oa).unwrap_or_else(|d| panic!("{d:?}"));
    let rb = bs_engine::loopgain::loopgain(&b, "U1.in-", 10.0, 1e7, 10, &ob).unwrap();
    assert_eq!(ra.mag_db.len(), rb.mag_db.len());
    for k in 0..ra.mag_db.len() {
        assert_eq!(ra.mag_db[k].to_bits(), rb.mag_db[k].to_bits());
        assert_eq!(ra.phase_deg[k].to_bits(), rb.phase_deg[k].to_bits());
    }
}
