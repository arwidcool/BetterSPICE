# Mutation driver of the verification suite (`tools/mutation/`)

`mutate-verify` checks that `bspice verify` can fail. It plants the engine bugs of `verification/mutations/set.txt` one at
a time in a scratch worktree, builds `bspice` with each, runs `bspice verify verification/circuits` and compares every
row of the result table with the unpatched build. A mutation is killed when a (circuit, analysis) that passes unpatched
fails with the bug in. It is Rust with the standard library only, so it builds in seconds.

## Files

| File | What it does |
|---|---|
| `Cargo.toml` | The package, its own workspace (the repository's workspace does not list it), no dependencies. |
| `Cargo.lock` | The lock file of the package (no dependencies). |
| `src/main.rs` | The driver: `prepare` makes the worktree, `patches` writes one patch per mutation, `run` builds and verifies each and writes the kill table, `table` prints it again, `selftest` checks the table parsing and the kill rule on fixed text. |

## Folders

| Folder | What it holds |
|---|---|
| `src/` | The source of the driver, one file. |

## Use

Run from the repository root (ngspice and the model catalog are found from there, and the circuits come from the worktree).
Everything else goes in the work folder on D:: the worktree `wt/`, the target folder `target/`, the patches
`mutations/M01.patch ...` and the results `mutations/results/`.

    CARGO_TARGET_DIR=D:/BetterSPICE-temp/agents/<name>/tool cargo build --release --manifest-path tools/mutation/Cargo.toml
    M=D:/BetterSPICE-temp/agents/<name>/tool/release/mutate-verify.exe
    $M selftest
    $M prepare --work D:/BetterSPICE-temp/agents/<name> [--commit <sha>]
    $M patches --work D:/BetterSPICE-temp/agents/<name>
    $M run     --work D:/BetterSPICE-temp/agents/<name> [--only M01,M05] [--tests]

`run` first builds the unpatched worktree and runs verify once (the baseline, reused while the worktree commit, the
circuit folder and the options stay the same, and `--rebaseline` forces a new one). Then for each mutation: apply the
patch, build (`--profile quick`, `CARGO_BUILD_JOBS` 3 unless set), run verify at 2 threads, put the worktree back.
`--tests` also runs the bs-engine tests for the baseline and each mutation. Each verify gets three times the
baseline's time (at least 15 minutes). A build gets an hour.

Results per mutation, in `mutations/results/kill-table.tsv` and `kill-table.md`:

| Result | Meaning |
|---|---|
| killed | at least one (circuit, analysis) that passes unpatched fails. "Caught by" names them |
| survived (N rows moved, within tolerance) | the numbers changed but every comparison still passed: the tolerance is too loose for this bug, or the circuits that see it are too few |
| survived (no row moved) | not one number changed: no circuit runs the mutated code, or the mutation is equivalent |
| same-binary | the build came out identical to the unpatched one (the compiler removed the change) |
| timed-out, build-failed, patch-failed | the run says why in `mutations/results/<ID>.*` |

The detection rate is killed over valid, exercised mutations (killed plus survived with moved rows plus timed-out),
with the other counts beside it, as the audit's AC-03 asks.
