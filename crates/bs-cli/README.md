# Command line, MCP server and agent hub crate (`crates/bs-cli/`)

`bs-cli` builds the `bspice` program and the `bs_cli` library. The program (`src/main.rs`) runs the analyses (`op`, `tran`, `ac`, `dc`, `noise`, `pz`, `loopgain`), `render`, `export-spice`, `export-faust` (a Faust program of an audio circuit), `verify-faust` (each Faust export against the engine), `report`, `import`, `parts`, `models`, `verify`, `mcp` (an MCP server over stdio) and `serve` (a relay for the browser UI). The library holds the pieces that the desktop app (`src-tauri`) shares: the engine adapter `sim.rs`, the agent control API in `hub.rs`, document operations in `doc.rs`, the drawing-quality gate in `drawing.rs` and the schematic renderer in `render.rs`. It depends on `bs-engine`, `bs-ngspice`, `bs-models`, `bs-parts`, `bs-import`, `bs-verify` and `bs-cols`. Only `src-tauri` depends on it. The agent API is described in [AGENT_API.md](../../docs/AGENT_API.md). Run the tests with `cargo test -p bs-cli`.

## Files

| File | What it does |
|---|---|
| `Cargo.toml` | Crate manifest: the `bspice` binary, the `bs_cli` library, features `engine` and `spice-export`. |
| `build.rs` | Links the Visual C++ runtime statically so `bspice.exe` runs on a fresh Windows. |

## Folders

| Folder | What it holds |
|---|---|
| `examples/` | `ipc_bridge.rs`, a stdin and stdout bridge that the browser QA scripts use in place of the desktop app. |
| `skills/` | The `betterspice` agent skill that `bspice mcp` serves (see `src/mcp_skills.rs`). |
| `src/` | The program and library source. |
| `tests/` | End-to-end tests of the binary and reference comparisons against ngspice, with `fixtures/`. |
