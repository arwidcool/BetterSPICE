# Faust export (`bspice export-faust`)

`bspice export-faust` writes a [Faust](https://faust.grame.fr) program of an audio circuit: a `.dsp` file that
compiles to a plugin, a web page, a microcontroller or any other Faust target. This page is the contract of the
export as it stands. The plan it belongs to, with the later phases (distortion through the nodal DK method, live
controls), is in [proposals/faust-export/PROPOSAL.md](../proposals/faust-export/PROPOSAL.md).

The export has one method so far, `sos`: the small-signal transfer from each input to each output at the operating
point, as a cascade of second-order sections. It is exact for linear circuits (tone controls, filters, crossovers,
mixers) and gives the small-signal behaviour of the others.

## Command

```
bspice export-faust <file.bsc> [--source V1,V2] [--output VOUT] [--fmax 20k] [--list] [-o out.dsp]
```

| Option | What it does |
|---|---|
| `--source` | The input sources, by id, in the order of the Faust inputs. Default: below. |
| `--output` | The output nets (`OUT`, or `OUT,REF` for a difference), in the order of the Faust outputs. Default: below. |
| `--fmax` | Poles and zeros above this frequency become a constant factor. Default 20 kHz. |
| `--list` | Prints the inputs, outputs and controls the export can take, and writes nothing. |
| `-o`, `--out` | The file to write. Without it the program goes to stdout. |

The notes of the export (code `W_FAUST`) go to stderr as JSON lines, so the program on stdout stays clean. An error
goes to stdout as a JSON line and the command exits with 1.

## What the export takes

- **Inputs**: the AC source of Setup (`sim.ac.source`). When the circuit has none, every sine source (`vsin`). An
  input named with `--source` can be any voltage source (`vsin`, `vdc`, `vpulse`, `vpwl`, `vfunc`, `vsquare`,
  `battery`). A current source is refused.
- **Outputs**: every voltage probe, except a probe on a source's own node (it would only show the input). When the
  circuit has no voltage probe, the labels whose name holds `OUT`.
- **Controls**: every pot and dual pot (`pos`), and every parameter with a `sliders` range in the file. The `sos`
  method freezes them at their value in the file and lists them in the program's header.
- **Nonlinear parts** (diodes, transistors, op-amps, OTAs): the program holds their small-signal model at the
  operating point, so it shows neither clipping nor any other distortion.

## The program

For each input and output, `pz::pz` gives the poles, zeros and gain of the transfer, as `bspice pz` shows them. The
export then:

1. refuses the transfer when the roots rebuild the AC response worse than 1e-4 (`PzResult::check`), or when a pole
   lies in the right half-plane or at DC (an unstable circuit, or an integrator without DC feedback);
2. drops the pole-zero pairs that cancel (closer than 1e-7 of their size): they come from a part of the circuit the
   output does not see;
3. replaces each pole and zero above `fmax` by its low-frequency value, a constant factor, and reports the change
   this makes at `fmax`. The bilinear transform would otherwise squeeze them below Nyquist and bend the top of the
   band. A zero that needs a pole keeps the lowest of the dropped poles;
4. groups the complex pole pairs, then the real poles two by two, and gives each group its nearest zeros;
5. writes each group as `fi.tf2s` (or `fi.tf1s` for a single real pole) with analog coefficients scaled to the
   group's natural frequency, which is also the prewarp frequency (at most 2π `fmax`). Each section has a gain of 1
   at that frequency, and the rest of the gain is a final `*(g)`.

Faust applies the bilinear transform at the running sample rate, so one file runs at any rate from twice `fmax`
upwards. One input and one output give `process = h_V1_VOUT;`. Several give
`process(x_V1, x_V2) = (x_V1 : h_V1_OUT) + (x_V2 : h_V2_OUT), …;`. A transfer that is zero at the operating point
(a switching stage) adds nothing, and a note says so.

The header says where the program comes from, the signal level (1.0 is 1 V), the frozen controls and the linearized
parts, and declares `name`, `bspice_version`, `bspice_method`, `bspice_source` and `bspice_fmax`. Each section line
ends with a comment that names its poles and zeros.

## How close it is

Measured on the 28 audio circuits of `examples/audio` and `examples/op-amp-circuits` on 5 December 2026. 27 export,
with 52 transfers. The beeper driver has no audio input and is refused.

| Comparison | Result |
|---|---|
| The analog cascade against the AC analysis, nothing dropped (`fmax` 1e15) | within 1e-5 relative from 20 Hz to 20 kHz, on every transfer (`crates/bs-engine/tests/export_faust.rs`) |
| The default `fmax` of 20 kHz against the AC analysis | within the change the export reports at 20 kHz, at most 0.79 dB, below 0.01 dB for most transfers |
| The Faust program against the digital response its coefficients predict (`faustprobe --double --freqresp`, 48 kHz) | within 4e-9 relative |
| The Faust program against the analog cascade, at 48 kHz | below 0.06 dB to 20 kHz for flat and band-pass responses. Steep low-pass responses differ by up to 2.6 dB at 10 kHz and 18 dB at 20 kHz, where they are already tens of dB down |
| The same, at 96 kHz | up to 0.6 dB at 10 kHz and 2.7 dB at 20 kHz |

The last two rows are the bilinear transform itself: it is exact at each section's natural frequency and compresses
the response above it towards Nyquist. For a steep low-pass, run the program at 88.2 or 96 kHz.

Compile with `faust -double` when a section sits far below the sample rate (a few Hz at 96 kHz): in single precision
its coefficients lose most of their digits.

## Limits

- No distortion: nonlinear parts are linearized at the operating point.
- Frozen controls: change a pot in the circuit and export again.
- Voltage sources only as inputs, voltage probes only as outputs.
- Stable circuits only: an oscillator or an integrator without DC feedback is refused.
- At most 600 unknowns, the limit of the pole-zero analysis.

## Code

| File | What it holds |
|---|---|
| `crates/bs-engine/src/export_faust.rs` | `interface` (inputs, outputs, controls), `to_faust` and `sos_of` (the cascade), `fnum` (Faust number literals) |
| `crates/bs-engine/tests/export_faust.rs` | The tests named in the table above, and a compile of every program when `faust` is on the PATH |
| `crates/bs-cli/src/main.rs`, `crates/bs-cli/src/sim.rs` | `bspice export-faust` and `--list` |
| `tools/faust/verify.py` | The faustprobe rows of the table above: each program rendered and compared with its coefficients and with the analog cascade |
