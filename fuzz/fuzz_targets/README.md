# fuzz_targets

The six cargo-fuzz targets (audit item 2.2). Each is a few lines: it feeds the bytes of one input to a reader and lets libFuzzer look for a panic, a hang or a memory blow-up. They are built from `../Cargo.toml`. How to run them is in [../README.md](../README.md).

| File | What it fuzzes |
|---|---|
| `` | The six targets, one `.rs` file each, listed below and in its own README. |
| `model_parse.rs` | Target 1: the model and subckt parser of bs-models (`Library::load_text`, logical lines, model cards, subckt headers, parameters). |
| `spice_netlist.rs` | Target 2: the SPICE netlist importer of bs-import, from the parsed deck to the finished circuit. |
| `bsc_native.rs` | Target 3: the native `.bsc` file (`bs_engine::load` and `validate`). |
| `ltspice_asc.rs` | Target 4: the LTspice `.asc` importer and the `.asy` symbol reader. |
| `zip_archive.rs` | Target 5: the zip reader (names, entry limit) and the archive importers (`.epro`). |
| `kicad_sch.rs` | Target 6: the KiCad s-expression reader and the `.kicad_sch` importer. |
