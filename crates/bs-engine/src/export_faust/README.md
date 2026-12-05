# Faust export, DK method (`crates/bs-engine/src/export_faust/`)

The `dk` method of the Faust export and the checks of `bspice verify-faust`. `export_faust.rs`, one level up, chooses
the method and writes the `sos` one. The contract is in [docs/FAUST_EXPORT.md](../../../../docs/FAUST_EXPORT.md),
the plan in `proposals/faust-export/PROPOSAL.md`.

## Files

| File | What it does |
|---|---|
| `dk.rs` | The nodal DK method. The port expressions (`Ex`, with `eval` and `der`) for diodes, BJTs, JFETs and multipliers; `build`, which takes the linear network from the engine's linearization of every other part and gives the state-space matrices at each sample rate; `DkModel::run`, the reference model in Rust; `choose_iters`, the Newton iterations per sample; `DkModel::faust`, the program. |
| `verify.rs` | `bspice verify-faust`: `verify` runs `against_ac` (sos) or `against_tran` (dk) under a `Spec`, the defaults or a `.faust.json` sidecar. |
