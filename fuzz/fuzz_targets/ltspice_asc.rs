#![no_main]
//! Target 4: the LTspice .asc schematic importer (also reads .asy symbols and .lib text).
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    let files = bs_import::MemFiles::default();
    let opts = bs_import::Options { add_supplies: true, flat: false, schematic: None };
    let _ = bs_import::import("fuzz.asc", data, &files, &opts);
    let _ = bs_import::ltspice::parse_asy(&bs_import::ltspice::decode(data));
});
