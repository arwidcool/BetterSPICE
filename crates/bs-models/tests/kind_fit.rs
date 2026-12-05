//! Parts that used to be retired as "Runs (works), but no pin order tried ... / does not behave like a nmos" although
//! they are what their kind says (agent KIND2): the bench was too narrow. Op-amps and comparators whose pins the
//! conventional orders and the names do not settle (electrical pin search), channel-named pins, depletion-mode and
//! SiC-class MOSFETs, PDK cells rated for 1.8 V, bipolar subcircuits whose pin names disagree with the transistor
//! inside, bias-resistor transistors. One test (ngspice is one global simulator).
use bs_models::validate::{Job, Worker};
use std::path::PathBuf;

fn job(mpn: &str, kind: &str) -> Job {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests").join("fixtures").join("bench").join("kinds.lib");
    let text = std::fs::read_to_string(&path).unwrap();
    let line = text.lines().position(|l| l.to_ascii_lowercase().starts_with(&format!(".subckt {}", mpn.to_ascii_lowercase()))).expect("subckt in fixture") + 1;
    Job { id: mpn.to_ascii_lowercase(), mpn: mpn.into(), kind: kind.into(), ty: "subckt".into(), path, line, pins: vec![], raw_failed: None, relax: 0, skip: vec![] }
}

fn passes(o: &bs_models::validate::Outcome) -> bool {
    o.status == "works" || o.status == "converted"
}

#[test]
fn parts_the_benches_used_to_reject() {
    bs_ngspice::require_ngspice!();
    let mut w = Worker::new(vec![]);

    // dual op-amp with numbered pins in no conventional order: the supplies are found from the quiescent current,
    // the output and inputs from the follower check; the live-view pin map follows
    let o = w.validate(&job("DUALOP", "opamp"));
    assert!(passes(&o), "{o:?}");
    assert!((o.m["gbw"] / 1e6 - 1.0).abs() < 0.1, "{:?}", o.m);
    let fit = o.fit.as_ref().expect("fit");
    // engine pins (in+, in-, out, v+, v-) -> subcircuit pins 7, 2, 6, 8, 1 (zero-based: 6, 1, 5, 7, 0)
    assert_eq!(fit.pinmap, vec![6, 1, 5, 7, 0], "{fit:?}");

    // TL072-style names: two channels, outputs vout1 / vout2, input polarity not in the names
    let o = w.validate(&job("DUALNAMED", "opamp"));
    assert!(passes(&o), "{o:?}");
    let fit = o.fit.as_ref().expect("fit");
    // channel 1: in+ = vin12 (pin 2), in- = vin11 (pin 1), out = vout1 (0), v+ = vcc (7), v- = vee (3)
    assert_eq!(fit.pinmap, vec![2, 1, 0, 7, 3], "{fit:?}");

    // +INA / -INA / OUTA
    let o = w.validate(&job("OPCHAN", "opamp"));
    assert!(passes(&o), "{o:?}");
    assert_eq!(o.fit.as_ref().map(|f| f.pinmap.clone()), Some(vec![2, 1, 0, 4, 3]), "{o:?}");

    // comparator with numbered pins
    let o = w.validate(&job("CMPNUM", "comparator"));
    assert!(passes(&o), "{o:?}");
    assert!((o.m["vth"] - 2.5).abs() < 0.05, "{:?}", o.m);

    // depletion-mode N-channel MOSFET: on at Vgs = 0, threshold below zero
    let o = w.validate(&job("DEPMOS", "nmos"));
    assert!(passes(&o), "{o:?}");
    assert!(o.m["vth_250u"] < 0.0, "{:?}", o.m);

    // SiC-class MOSFET: 0.4 mA at 10 V, passes with the 15 V gate drive
    let o = w.validate(&job("SICMOS", "nmos"));
    assert!(passes(&o), "{o:?}");
    assert!(o.reason.contains("V gate drive"), "{}", o.reason);

    // a PDK cell rated for 1.8 V whose model collapses at 10 V
    let o = w.validate(&job("sky_fd_pr__nfet_01v8", "nmos"));
    assert!(passes(&o), "{o:?}");
    assert!(o.reason.contains("rated gate drive"), "{}", o.reason);

    // PNP whose pin names disagree with the transistor inside: found with the pins reordered
    let o = w.validate(&job("PNPSWAP", "pnp"));
    assert!(passes(&o), "{o:?}");
    assert!(o.reason.contains("pins reordered"), "{}", o.reason);

    // bias-resistor transistor: In / Out / Gnd are base / collector / emitter
    let o = w.validate(&job("BRT", "pnp"));
    assert!(passes(&o), "{o:?}");
    assert!(!o.reason.contains("reordered"), "{}", o.reason);

    // dual MOSFET with two drains: the first drain is the drain
    let o = w.validate(&job("DUALFET", "nmos"));
    assert!(passes(&o), "{o:?}");
}

#[test]
fn rated_gate_drive_from_the_name() {
    use bs_models::bench::rated_drive;
    let d = rated_drive("sky130_fd_pr__nfet_01v8").unwrap();
    assert_eq!((d.vg, d.vd), (1.8, 1.8));
    let d = rated_drive("sky130_fd_pr__nfet_g5v0d10v5").unwrap();
    assert_eq!((d.vg, d.vd), (5.0, 10.5));
    let d = rated_drive("sky130_fd_pr__rf_pfet_01v8_bM02W1p65L0p15").unwrap();
    assert_eq!(d.vg, 1.8);
    let d = rated_drive("sky130_fd_pr__nfet_20v0").unwrap();
    assert_eq!(d.vg, 20.0);
    assert!(rated_drive("IRF540").is_none());
    assert!(rated_drive("BSS159N").is_none());
}
