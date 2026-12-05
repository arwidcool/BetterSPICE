# bs-verify examples (`crates/bs-verify/examples/`)

Small command line programs for looking into one circuit when a verification differs. Run them with `cargo run --release -p bs-verify --example <name> -- <arguments>`. The usage line of each is in the first lines of its file.

## Files

| File | What it does |
|---|---|
| `dcprobe.rs` | Which side of a DC sweep mismatch is less converged: `dcprobe <file.bsc> <source> <start> <stop> <step> <signal>`. |
| `decks.rs` | Prints the verify decks of each circuit (or of a folder with `--all`) as JSON, for tools that run them in other simulators. |
| `df_ring.rs` | Classifies a `W_TRAP_RINGING` flag: runs a circuit with trapezoidal, Euler and optional Gear steps at the file's step and finer ones and prints one row of ringing figures per file. |
| `dump.rs` | Raw points of one signal from `bs-engine` and ngspice in a time window, at the suite tolerances. |
| `gminprobe.rs` | Operating-point node voltages against `gmin` in both simulators. |
| `steps.rs` | Accepted steps of the `bs-engine` transient near a time window, with the device that limited the step and the rejection count. |
| `verify_timing.rs` | Wall time of the `bs-engine` and ngspice transients at a given `reltol`. It is named verify_timing so its built file never shares a name with the circuit folder examples/timing. |
