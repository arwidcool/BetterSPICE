# bs-ngspice source (`crates/bs-ngspice/src/`)

`lib.rs` holds the library loader, the session, `run_ngspice`, the progress and cancel state, the memory budget (`budget`), the preparation steps (`prep`) and the live point feed (`live`). `pool.rs` runs ngspice in worker processes. `testing.rs` holds the loud skips for tests. `crtquiet.rs` is Windows only.

## Files

| File | What it does |
|---|---|
| `testing.rs` | Loud skips for tests (item 1.2): `require_ngspice!()` and `skip_test!()` print a SKIPPED line and return, or fail the test when `BS_REQUIRE_ALL=1`. The helpers are `ngspice_present`, `skip` and `require_all`. |
| `crtquiet.rs` | For Windows: points ngspice's statically linked C runtime at a filter so its `Assertion failed` message boxes are recorded, written to stderr and answered with Ignore instead of stopping the run. |
| `lib.rs` | Loads the library (`find_library` over the fixed list `library_places`, `NgSpice`, `Session`), runs decks (`run_ngspice`, `run_netlist`), reports progress, cancels, enforces the `budget`, and holds the `prep` and `live` modules and unit tests. |
| `pool.rs` | Runs a deck in a worker process when this process's ngspice is busy or unusable: the job protocol on stdin and stdout, `set_parallel`, `set_worker_command`, `worker_main`, idle worker cleanup. |
