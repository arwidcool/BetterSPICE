# Tier entry files

One file per work package. `run_tier.py` reads every `*.json` here next to `../tiers.json`, and each file holds a list of `entries` with the fields described in [../README.md](../README.md).

| File | Entries |
|---|---|
| `compat.json` | `compat-corpus`, `compat-parse-ui`: the import and parse checks over the compatibility corpus. |
| `ia5.json` | `supply-deny` and `supply-audit` (audit item 2.6): `cargo deny check` with `deny.toml`, and `cargo audit` on `Cargo.lock`. Both are in the prerelease tier, so the weekly tier runs them too. A crate with a known advisory, a licence outside the shipped list or a source other than crates.io fails them. Exceptions are dated in `deny.toml` and `.cargo/audit.toml`. |
| `ib3.json` | The entries that run the tests marked ignored. |
| `ib4.json` | `ib4-loud-skips`: the self check of the loud skips. |
| `id10.json` | `live-quality-web`: the browser check of Live quality. |
| `v100.json` | The real-app scripts of 1.0.0. |
| `v5.json` | `close-box`, `dpi-scale`, `update-local`, `linux-smoke`. |
| `wp1.json` to `wp5.json` | The entries of the work packages: verify and pins, live view, UI, edge suites, identity, performance, real app and WSL. |
