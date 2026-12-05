#![no_main]
//! Target 1: the model and subckt parser (bs-models), as the library loader reads vendor .lib / .mod text.
use libfuzzer_sys::fuzz_target;
use std::path::Path;

fuzz_target!(|data: &[u8]| {
    let text = String::from_utf8_lossy(data);
    let mut lib = bs_models::Library::new();
    lib.load_text(Path::new("fuzz.lib"), &text);
    let _ = bs_models::parse::logical_lines(&text);
    let _ = bs_models::parse::parse_model_card(&text);
    let _ = bs_models::parse::parse_subckt_header(&text);
    let toks = bs_models::parse::split_tokens(&text);
    let _ = bs_models::parse::parse_params(&toks);
});
