# Example circuits (`examples/`)

The example circuits of BetterSPICE, one `.bsc` file per circuit, in one folder per category (`basics/`, `filters/`,
`op-amp-circuits/`, `switching-converters/` and the rest). Each file is a normal circuit in the format of
[ARCHITECTURE.md](../docs/ARCHITECTURE.md): parts, wires, probes, simulation settings, a name, a description, and canvas
notes that say what the circuit does and what to try.

- `index.json` lists every example with its category, family, slug, name and description, in the order the Examples
  browser shows them.
- `_notes/` holds the canvas notes per category as JSON, which `tools/validate-examples/apply-notes.mjs` writes into the
  circuits.
- `_src/` holds the generators of the examples (see [_src/README.md](_src/README.md)).
- A `<name>.faust.json` next to a circuit changes what `bspice verify-faust` checks of its Faust export (inputs,
  outputs, tolerance, or a reason to skip it); see [FAUST_EXPORT.md](../docs/FAUST_EXPORT.md).

`tools/validate-examples/build-examples.mjs` checks every circuit and copies the result to `ui/public/examples/`, which
is the copy the app loads. Edit the circuits here, not there. The tier runner also runs `bspice verify` on the examples
against ngspice ([tools/test/README.md](../tools/test/README.md)), and the voice lint reads their names, descriptions and
notes (`node tools/voice/check.mjs examples`).
