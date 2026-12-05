//! Every device and code model the loaded ngspice offers (`devhelp`) has been reviewed for the allowlist of
//! bs_ngspice::deck_allow: a code model is on its allowed or its refused list, a built-in device is below. An ngspice
//! update or a spinit that loads one more code model (or OSDI device) fails here until someone reviews it. Its own test
//! binary: one ngspice per process.

use bs_ngspice::deck_allow::{MODEL_TYPES, REFUSED_MODEL_TYPES};

/// The built-in devices, reviewed: each is reached through a model type or element letter on the lists (r, c, l, sw,
/// csw, urc, ltra, txl, cpl, d, npn/pnp with their levels, njf/pjf, nmf/pmf, nhfet/phfet, nmos/pmos with their levels,
/// vdmos; B, E, F, G, H, I, K, T, V sources and couplings). None reads or writes a file or starts a program.
const BUILT_IN: &[&str] = &[
    "urc", "asrc", "bjt", "bsim1", "bsim2", "bsim3", "bsim3v0", "bsim3v1", "bsim3v32", "b4soi", "bsim4", "bsim4v5",
    "bsim4v6", "bsim4v7", "b3soipd", "b3soifd", "b3soidd", "capacitor", "cccs", "ccvs", "cpllines", "cswitch", "diode",
    "hfet1", "hfet2", "hicum2", "hisim2", "hisimhv1", "hisimhv2", "inductor", "mutual", "isource", "jfet", "jfet2", "ltra",
    "mes", "mesa", "mos1", "mos2", "mos3", "mos6", "mos9", "resistor", "soi3", "switch", "tranline", "transline", "vbic",
    "vccs", "vcvs", "vsource", "vdmos",
];

#[test]
fn every_device_ngspice_offers_was_reviewed() {
    bs_ngspice::require_ngspice!();
    let ng = bs_ngspice::NgSpice::get(None).unwrap_or_else(|e| panic!("{e}"));
    let out = ng.session().command_output("devhelp");
    let names: Vec<String> = out
        .iter()
        .filter_map(|l| l.trim_start_matches("stdout ").split_once(':').map(|(n, _)| n.trim().to_ascii_lowercase()))
        .filter(|n| !n.is_empty() && !n.contains(' '))
        .collect();
    assert!(names.len() > 100, "devhelp listed only {} devices: {out:?}", names.len());
    let unreviewed: Vec<&String> = names
        .iter()
        .filter(|n| !MODEL_TYPES.contains(&n.as_str()) && !REFUSED_MODEL_TYPES.iter().any(|(t, _)| t == n) && !BUILT_IN.contains(&n.as_str()))
        .collect();
    assert!(unreviewed.is_empty(), "ngspice offers devices nobody reviewed for the deck allowlist: {unreviewed:?}");
    // the refused code models are really there, so the refusal is not a dead entry
    for t in ["filesource", "d_source", "d_state", "table2d", "table3d", "d_process", "d_cosim", "numd", "nbjt", "numos"] {
        assert!(names.iter().any(|n| n == t), "{t} is not offered by this ngspice");
    }
}
