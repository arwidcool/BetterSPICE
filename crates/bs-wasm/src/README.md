# bs-wasm source (`crates/bs-wasm/src/`)

`lib.rs` is the whole crate: the `Engine` class over `bs_engine::Live`, the exported analysis functions (`op`, `tran`, `tran_arrays`, `tran_pick`, `ac`, `noise`, `loopgain`, `pz`, `dc_sweep`, `tol_parts`, `tol_plan`, `net_map`), `validate`, `export_spice`, `capabilities`, `version` and the helpers for models, transmission lines and file import. The header comment lists the JS API. It builds for `wasm32-unknown-unknown` with `scripts/build-wasm.ps1`.

## Files

| File | What it does |
|---|---|
| `lib.rs` | All the `wasm-bindgen` exports and the `Engine` class, with the JSON and typed-array conversions to JS values. |
