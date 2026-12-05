# Source of the mutation driver (`tools/mutation/src/`)

The driver is one file with no dependencies, so it builds in seconds.

## Files

| File | What it does |
|---|---|
| `main.rs` | The whole driver. `prepare` makes the scratch worktree, `patches` writes one patch per mutation from `verification/mutations/set.txt`, `run` builds and verifies each mutation against the unpatched baseline and writes the kill table, `table` prints the table again, and `selftest` checks the table parsing and the kill rule on fixed text. |
