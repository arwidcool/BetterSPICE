# Faust export tools (`tools/faust/`)

Checks of the Faust programs that `bspice export-faust` writes (`crates/bs-engine/src/export_faust.rs`, contract in
`docs/FAUST_EXPORT.md`). The cargo tests prove that each cascade rebuilds the AC analysis. This folder checks the other
half: what Faust makes of the program. It needs `faustprobe`, the offline probe of faust-rs, on the PATH.

## Files

| File | What it does |
|---|---|
| `verify.py` | Exports each circuit given, renders every transfer of the program with `faustprobe --double --freqresp` and compares it with the digital response its coefficients predict (exactness) and with the analog cascade (what the bilinear transform changes at 10 and 20 kHz). Run `python3 -I tools/faust/verify.py target/debug/bspice <out-dir> examples/audio/*.bsc` from the repository root, with `SR=96000` for 96 kHz. |
