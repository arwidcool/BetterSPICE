# bs-wasm, the engine as WebAssembly (`crates/bs-wasm/`)

A `wasm-bindgen` wrapper around `bs-engine` for the live view in the webview and the browser. `scripts/build-wasm.ps1` builds it into `ui/src/engine/wasm/pkg`. The JS side gets an `Engine` class (`advance`, `frame`, `sample`, `setParam`, `edit` and the logic and log readers) and the batch functions `op`, `tran`, `tranPick`, `ac`, `noise`, `loopgain`, `pz`, `dcSweep`, `validate`, `exportSpice` and `exportFaust` (with `faustInterface`, the inputs, outputs and controls a Faust program of the circuit can have), plus part helpers such as `quickModel`, `tlineCalc` and `importFile`. Errors are thrown as a JS `Error` named `EngineError` that carries the full `Diag` array. The crate depends on `bs-engine`, `bs-parts` and `bs-import`. The feature `engine` links the real engine (without it the crate is an API-compatible stub that throws `E_ENGINE_MISSING`), `live-steps` turns on the exact step budget, and `script` keeps the Rhai `ctrl` part. [bs-live](../bs-live/) is the native twin that answers the same calls.

## Files

| File | What it does |
|---|---|
| `Cargo.toml` | Package manifest: `cdylib` and `rlib`, the features `engine`, `live-steps` and `script`, and the pinned `wasm-bindgen` version. |

## Folders

| Folder | What it holds |
|---|---|
| `src/` | The crate source, `lib.rs`. |
