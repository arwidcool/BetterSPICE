#![no_main]
//! Target 3: the native .bsc circuit file (bs-engine): parse, build, validate.
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    let Ok(text) = std::str::from_utf8(data) else { return };
    if let Ok(c) = bs_engine::load(text) {
        let _ = bs_engine::validate(&c);
    }
});
