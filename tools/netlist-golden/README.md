# Netlist goldens (`tools/netlist-golden/`)

The golden copies the netlist-diff guard compares against (audit item 2.3). They hold what the code produced for every circuit in `examples/` when they were last updated, so a change to an exported netlist or to how an edit keeps connections cannot slip in unseen.

| File | What it holds |
|---|---|
| `<folder>.cir` | One file per folder of `examples/`. A section starts with a `*#### <path of the circuit>` line and holds the output of `bspice export-spice` for it, in the order of the paths. The 8 vendor-model circuits are exported with the model library and write its folder as `<models>`. |
| `edits.txt` | One line per example and edit, `path | scenario | result`: rotate, mirror, move and paste of the whole circuit, the odd elements, the first half and every third part. `ok` means every pin kept its net, `refused` that the edit said no, `NETS CHANGED` that it joined or split nets (rotate and mirror never may), `error` that it threw. |

Check (the tier entries `netlist-guard` and `edit-guard` run these):

    python tools/test/netlist_guard.py --bspice target/quick/bspice.exe
    node tools/test/netlist_guard_edits.mjs

A circuit whose netlist or edit result changed is printed with a diff or with the old result. When the change is wanted, rewrite the goldens and commit them with the change:

    python tools/test/netlist_guard.py --bspice target/quick/bspice.exe --update
    node tools/test/netlist_guard_edits.mjs --update

`--update` of the netlists needs the model library (`BSPICE_MODELS` or `bspice_models` in `local-tests.txt`) so the 8 vendor circuits keep their sections. Without one the guard skips them, loudly, and compares the other 992.
