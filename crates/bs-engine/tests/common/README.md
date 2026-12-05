# bs-engine test helpers (`crates/bs-engine/tests/common/`)

The shared module of the integration tests. Test files include it with `mod common;`.

## Files

| File | What it does |
|---|---|
| `mod.rs` | `read` and `load_file` for `tests/circuits`, `net` and `net_unchecked` to build a circuit from a compact part list, and measurement helpers (`v`, `wave`, `wave_at`, `rising_crossings`, `avg_between`) and the closeness checks: `close` for volt-scale values (about `tol` absolute below 1, so it cannot see a wrong current), `close_rel` (relative) and `close_rel_floor` (relative plus an absolute floor) for currents, millivolts and other small values. |
