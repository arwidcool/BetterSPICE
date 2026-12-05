# fuzz

Coverage-guided fuzzing of the file readers (audit item 2.2): six cargo-fuzz targets, each a few lines that feed the bytes of one input to a reader and let libFuzzer look for a panic, a hang or a memory blow-up. This folder is its own cargo workspace (the repository workspace never builds it) and needs nightly Rust and `cargo install cargo-fuzz`. Run it in WSL or Linux, one job, with the target, corpus and crash folders on D:, never on C:.

    cd fuzz
    CARGO_TARGET_DIR=/mnt/d/BetterSPICE-temp/fuzz/target cargo +nightly fuzz run model_parse /mnt/d/BetterSPICE-temp/fuzz/corpus/model_parse seeds/model_parse -- -max_total_time=120 -max_len=65536 -rss_limit_mb=6144 -timeout=30 -artifact_prefix=/mnt/d/BetterSPICE-temp/fuzz/crash/model_parse/

The night run of all six is `tools/test/fuzz_night.sh` (tier entry `fuzz-night` in `tools/test/tiers.d/w3h.json`). A crash file is minimised with `cargo fuzz tmin <target> <file>` and becomes a `hostile.rs` style test in the crate it hit (see `crates/bs-import/tests/hostile.rs`).

| File or folder | What it holds |
|---|---|
| `Cargo.toml` | The fuzz package: libfuzzer-sys, the three crates under test (bs-engine, bs-import, bs-models) and one `[[bin]]` per target. |
| `Cargo.lock` | Locked versions of the fuzz package, so a night run builds the same code as the smoke run. |
| `fuzz_targets/` | The six targets, one `.rs` file each, listed below and in its own README. |
| `.gitignore` | Keeps `target`, `corpus`, `artifacts` and `coverage` out of git. |
| `fuzz_targets/model_parse.rs` | Target 1: the model and subckt parser of bs-models (`Library::load_text`, logical lines, model cards, subckt headers, parameters). |
| `fuzz_targets/spice_netlist.rs` | Target 2: the SPICE netlist importer of bs-import, from the parsed deck to the finished circuit. |
| `fuzz_targets/bsc_native.rs` | Target 3: the native `.bsc` file (`bs_engine::load` and `validate`). |
| `fuzz_targets/ltspice_asc.rs` | Target 4: the LTspice `.asc` importer and the `.asy` symbol reader. |
| `fuzz_targets/zip_archive.rs` | Target 5: the zip reader (names, entry limit) and the archive importers (`.epro`). |
| `fuzz_targets/kicad_sch.rs` | Target 6: the KiCad s-expression reader and the `.kicad_sch` importer. |
| `seeds/` (one folder per target) | Small starting inputs for each target, copied from `examples/`, `tests/compat`, `tests/fixtures/import`, `crates/bs-import/tests/fixtures`, `crates/bs-models/tests/fixtures/bench` and `library/raw-fix`, plus three hand-written netlists. The fuzzer reads them and writes its own finds to the corpus folder, never here. |
