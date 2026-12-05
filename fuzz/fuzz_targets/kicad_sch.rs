#![no_main]
//! Target 6: the KiCad .kicad_sch importer (s-expression reader, v6 to v10 schematics).
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    let files = bs_import::MemFiles::default();
    let opts = bs_import::Options { add_supplies: true, flat: false, schematic: None };
    let _ = bs_import::sexpr::parse(&String::from_utf8_lossy(data));
    let _ = bs_import::import("fuzz.kicad_sch", data, &files, &opts);
});
