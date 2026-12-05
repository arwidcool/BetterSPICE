#![no_main]
//! Target 2: the SPICE netlist importer (.cir / .sp / .net) up to the finished circuit.
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    let files = bs_import::MemFiles::default();
    let text = String::from_utf8_lossy(data);
    let deck = bs_import::spice::parse("fuzz.cir", &text, &files, true);
    let _ = bs_import::spice::to_circuit(&deck, "fuzz.cir", "spice");
    let opts = bs_import::Options { add_supplies: true, flat: false, schematic: None };
    let _ = bs_import::import("fuzz.cir", data, &files, &opts);
});
