# Tier entry files

One file per work package. `run_tier.py` reads every `*.json` here next to `../tiers.json`, and each file holds a list of `entries` with the fields described in [../README.md](../README.md).

| File | Entries |
|---|---|
| `compat.json` | `compat-corpus`, `compat-parse-ui`: the import and parse checks over the compatibility corpus. |
| `ia5.json` | `supply-deny` and `supply-audit` (audit item 2.6): `cargo deny check` with `deny.toml`, and `cargo audit` on `Cargo.lock`. Both are in the prerelease tier, so the weekly tier runs them too. A crate with a known advisory, a licence outside the shipped list or a source other than crates.io fails them. Exceptions are dated in `deny.toml` and `.cargo/audit.toml`. |
| `ib3.json` | The entries that run the tests marked ignored. |
| `ib4.json` | `ib4-loud-skips`: the self check of the loud skips. |
| `id10.json` | `live-quality-web`: the browser check of Live quality. |
| `p18-version-sweep.json` | `version-sweep-selftest` and `version-sweep-report` (prerelease tier, item P18): the self test of `tools/release/version_sweep.py` and the sweep itself in report mode. |
| `v100.json` | The real-app scripts of 1.0.0. |
| `v5.json` | `close-box`, `dpi-scale`, `update-local`, `linux-smoke`. |
| `u1.json` | `mac-sign-plan` (item U1): the Mac signing plan and config, `scripts/installer/mac-sign.test.mjs`. |
| `w3c.json` | `netlist-guard` (quick) and `edit-guard` (prerelease), audit item 2.3. `netlist-guard` runs `tools/test/netlist_guard.py`: the ngspice netlist of every circuit in `examples/` against the golden copy in `tools/netlist-golden/*.cir`, and a changed netlist without its golden section in the same commit fails with a diff that names the circuit. `edit-guard` runs `tools/test/netlist_guard_edits.mjs`: rotate, mirror, move and paste on every example, connections compared before and after, against `tools/netlist-golden/edits.txt`. |
| `w3g.json` | `parity-vectors-rust`, `parity-docops-rust` and `parity-vectors-ui` (quick tier, audit item 1.6): both halves of each shared vector file in `tests/fixtures/` (sources, measurements, hierarchy, document ops), the Rust tests and the TypeScript tests reading the same file. The JS and WASM device test `ui/tests/parity-devices.test.mjs` is a heavy file in `../ui-tests.json` and runs with `ui-heavy` in the prerelease tier. |
| `w3h.json` | `fuzz-night` (weekly tier, audit item 2.2): `tools/test/fuzz_night.sh`, the six cargo-fuzz targets of `fuzz/`, 30 minutes each, in WSL. A crash file fails it. |
| `wp1.json` to `wp5.json` | The entries of the work packages: verify and pins, live view, UI, edge suites, identity, performance, real app and WSL. |
