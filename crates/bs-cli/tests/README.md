# Command line tests (`crates/bs-cli/tests/`)

Tests that need ngspice start with `bs_ngspice::require_ngspice!()`: without the library they print SKIPPED, and under `BS_REQUIRE_ALL=1` they fail.

Tests of the `bspice` program and the `bs_cli` library. Tests that compare with ngspice skip themselves when the ngspice library is missing. Run all with `cargo test -p bs-cli`. Add `-- --nocapture` to see the comparison tables.

## Files

| File | What it checks |
|---|---|
| `app_cli.rs` | Every `bspice app` command runs headless and forwards to a fake app, auth failure, a relay without a window, and that each MCP tool has a command and a test. |
| `cli.rs` | The binary end to end: validate, tran, render, MCP handshake and the control API hub. |
| `deck_allowlist_examples.rs` | Every example's ngspice deck (as `bspice export-spice` writes it, the deck Simulate and Verify run) passes the deck allowlist whole: no line is left out. Four worker threads; `BS_ALLOWLIST_REPORT=<file>` writes every left-out line. |
| `fuse_parts_datasheet.rs` | Library fuse and resettable fuse parts reach their datasheet opening-time points within the stated tolerance. |
| `geometry_nets_headless.rs` | Headless move, rotate, mirror and add keep every net, as the editor does: a turned series part is not shorted, a rubber-band wire never runs along another net, a flip never lands a pin on another net, four turns are the identity, a part added onto a wire goes in series. Nets read by the engine's netlister. |
| `hd_cli.rs` | Command line behaviours checked against the docs, such as SI suffixes in `parts quick`. |
| `loopgain_ref.rs` | The loop gain analysis against a hand-derived result and against ngspice with Middlebrook injections. |
| `mcp_canaries.rs` | Text from circuits, part and symbol files, models, examples and imported files comes back from every MCP tool family inside the data marker (`<untrusted-data>`), cannot close it early, is capped in length, and nothing it asks for happens. |
| `noise_pz_ngspice.rs` | The engine's noise and pole-zero analyses against ngspice on the same circuits. |
| `p2_ngspice.rs` | Junction self-heating and per-source AC magnitude against ngspice. |
| `parity_docops.rs` | Audit item 1.6: the headless document ops (`doc.rs`) give every document of `tests/fixtures/parity-docops.json`, the file the editor's `docops.ts` is checked against in `ui/tests/parity-docops.test.mjs`. |
| `probe_colour_headless.rs` | A probe added headless gets the first free trace colour and removing a probe recolours no other. |
| `temp_sweep.rs` | The circuit temperature against ngspice and the `--temp` and `--corners` options. |

## Folders

| Folder | What it holds |
|---|---|
| `fixtures/` | Small `.bsc` circuits used by the tests, including `loopgain/` and `noisepz/` sets. |
