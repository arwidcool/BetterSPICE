#![no_main]
//! Target 5: the zip reader (inflate, directory, size limits) and the archive-based importers (.epro, .zip).
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    let _ = bs_import::zip::names(data);
    let _ = bs_import::zip::read_with_limit(data, 1 << 20);
    let files = bs_import::MemFiles::default();
    let opts = bs_import::Options { add_supplies: true, flat: false, schematic: None };
    let _ = bs_import::import("fuzz.epro", data, &files, &opts);
});
