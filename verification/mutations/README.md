# Mutation set of the verification suite (`verification/mutations/`)

Planted engine bugs that `bspice verify` should catch. Each one is a small, realistic mistake in `crates/bs-engine` (a
sign in a stamp, a temperature law, a dropped term, a step off by one). The driver in `tools/mutation/` applies them one
at a time in a scratch worktree, builds `bspice`, runs the suite and compares the result table with the unpatched build.
A mutation that no circuit catches shows a gap in the suite: it gets a witness circuit in `verification/circuits/`
that catches it.

The set is written down before it is run, so the git history shows the list came first. A block is never edited after a
run; a changed mutation gets a new ID.

## Files

| File | What it holds |
|---|---|
| `RESULTS.md` | The kill table of the last run: which circuits caught each mutation, and the detection rate. |
| `set.txt` | The mutations, one block each: the file, the exact text to find (once) and its replacement, the bug, what it should break, and what we expected before the run. |

Run it with the driver (see `tools/mutation/README.md`):

    tools/mutation/target/release/mutate-verify.exe run --work D:/BetterSPICE-temp/agents/<name>
