# Faust export (`bspice export-faust`)

`bspice export-faust` writes a [Faust](https://faust.grame.fr) program of an audio circuit: a `.dsp` file that
compiles to a plugin, a web page, a microcontroller or any other Faust target. This page is the contract of the
export as it stands. The plan it belongs to, with the later phases (the product, the extras), is in
[proposals/faust-export/PROPOSAL.md](../proposals/faust-export/PROPOSAL.md).

The export has two methods:

- `sos`: the small-signal transfer from each input to each output at the operating point, as a cascade of
  second-order sections. It is exact for linear circuits (tone controls, filters, crossovers, mixers) and gives the
  small-signal behaviour of the others.
- `dk`: the circuit with its distortion, by the nodal DK method: a state-space system around the diodes, transistors
  and multipliers, solved by Newton's method at each sample.

The `dk` program also makes the pots and the resistors with a slider live: sliders of the program. By default a
circuit with a diode, LED, BJT, JFET or analog multiplier, or with a control `dk` can make live, takes `dk`, any other
`sos`.

## Command

```
bspice export-faust <file.bsc> [--method auto|sos|dk] [--source V1,V2] [--output VOUT] [--fmax 20k]
                   [--sr 44100,48000] [--iters 8] [--controls P1,P2|none] [--list] [-o out.dsp]
bspice verify-faust <file.bsc|folder>...
```

| Option | What it does |
|---|---|
| `--method` | `sos`, `dk`, or `auto` (the default, above). |
| `--source` | The input sources, by id, in the order of the Faust inputs. Default: below. |
| `--output` | The output nets (`OUT`, or `OUT,REF` for a difference), in the order of the Faust outputs. Default: below. |
| `--fmax` | `sos`: poles and zeros above this frequency become a constant factor. Default 20 kHz. |
| `--sr` | `dk`: the sample rates the program holds matrices for. Default 44.1, 48, 88.2 and 96 kHz. |
| `--iters` | `dk`: Newton iterations per sample. Default: chosen for the circuit, below. |
| `--controls` | `dk`: the controls the program makes live, by part id. Default: every one it can (below); `none` freezes them all. |
| `--list` | Prints the inputs, outputs and controls the export can take, the default method and the parts it keeps nonlinear, and writes nothing. |
| `-o`, `--out` | The file to write. Without it the program goes to stdout. |

The notes of the export (code `W_FAUST`) go to stderr as JSON lines, so the program on stdout stays clean. An error
goes to stdout as a JSON line and the command exits with 1. `bspice verify-faust` is described below.

## In the app and for agents

- **File > Export Faust program (.dsp)…** opens a dialog that shows the program as the options change: the method
  (Auto names the one it takes), the inputs and outputs (ticked: the defaults), and for `dk` the live sliders and the
  sample rates. Its notes show under the program. Export .dsp saves `<name>.dsp` (a download in the browser), Copy
  puts the text on the clipboard. Sheets are flattened first, as for the SPICE netlist. The desktop app and the
  browser both run the export in the WASM engine (`exportFaust`, `faustInterface`).
- The MCP tool **`export_faust`** takes the options of the command as JSON (`source`, `outputs` and `controls` as
  lists (`outputs` is the command's `--output`), `method`, `sr`, `iters`, `fmax`) and returns `{text, method, notes, controls}`; `out` also writes the file.
  `bspice mcp` computes it itself, on the window's document when the app runs (`get_engine_input`), else on the
  headless one. `bspice app export-faust` calls it from a shell.

## What the export takes

- **Inputs**: the AC source of Setup (`sim.ac.source`). When the circuit has none, every sine source (`vsin`). An
  input named with `--source` can be any voltage source (`vsin`, `vdc`, `vpulse`, `vpwl`, `vfunc`, `vsquare`,
  `battery`). A current source is refused.
- **Outputs**: every voltage probe, except a probe on a source's own node (it would only show the input). When the
  circuit has no voltage probe, the labels whose name holds `OUT`.
- **Controls**: every pot and dual pot (`pos`), and every parameter with a `sliders` range in the file. `dk` makes the
  pot positions and the resistances of plain resistors live (`--list` marks them with `*`); `sos` freezes every
  control at its value in the file, and so does `dk` for the others (a capacitor, a source). The program's header lists
  the live and the frozen ones.

## Method `sos`

The program holds the small-signal model of every nonlinear part (diodes, transistors, op-amps, OTAs) at the
operating point, so it shows neither clipping nor any other distortion. For each input and output, `pz::pz` gives the
poles, zeros and gain of the transfer, as `bspice pz` shows them. The export then:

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

## Method `dk`

### The model

The linear part of the circuit is the engine's own: each part that is not one of the ports below gives its G and C
matrices at the operating point (`Engine::linearize_device`). Resistors, capacitors, inductors, transformers and
controlled sources need nothing more. The other nonlinear parts (op-amps, OTAs, MOSFETs, comparators) become their
small-signal model at the operating point: an op-amp keeps its gain and gain-bandwidth, and loses its rails and its
slew rate. A note lists them.

The ports are the parts whose distortion the program keeps:

| Part | Ports | Model |
|---|---|---|
| Diode, LED | 1 | The junction current `IS (exp(v / N Vt) - 1)`, with breakdown at `BV`, at the device temperature, behind `RS`. Diodes without `RS` between the same two nodes, either way round, share one port (`D1+D2`). |
| BJT | 2 (base-emitter, base-collector) | Gummel-Poon at the device temperature: IS, BF, BR, NF, NR, ISE, NE, ISC, NC, VAF, VAR, IKF, IKR, behind RB, RC and RE. |
| JFET | 2 (gate-source, gate-drain) | The gate diodes and the drain current of ngspice (Shichman-Hodges with the Sydney University `B` parameter, `LAMBDA`), behind RS and RD. |
| Analog multiplier (`mult`) | 2 inputs, 1 output | A voltage source `(X1 - X2)(Y1 - Y2) / scale + Z` behind the engine's 1 Ω. |

The junction capacitances (depletion and transit time) are fixed at their operating-point value. A note lists what
the ports leave out where a model card uses it: the diode's recombination (`ISR`), high injection (`IKF`, `IKR`),
tunnelling and soft reverse recovery; the BJT's `NKF`, bias-dependent base resistance, quasi-saturation and substrate
diode; the multiplier's output swing and bandwidth.

Each port's current is one expression of its junction voltages. The same expression is evaluated by the reference
model in Rust (`DkModel::run`), printed as the Faust functions `fq` (the currents) and `fj` (their Jacobian, its
derivative), so the program and the Rust model compute the same numbers.

### The program

The trapezoidal rule at sample period T turns the circuit into, with `x` the states (as many as the rank of C, in
volts for a capacitor), `u` the inputs, `v` the port voltages and `q` the port currents:

```
p = D x + E u + c0        v = p + F q(v)  (Newton)        q~ = q - q_op
x' = A x + B u + C q~     y = G x + H u + K q~
```

- **Deviations**: the inputs are the source voltages less their DC value, the outputs have their DC value removed,
  and the program starts at the operating point, with no start-up transient. The header lists the DC values.
- **Newton**: each sample starts from the previous sample's port voltages and runs a fixed number of iterations
  (`NI`). Each step solves the Jacobian by Gaussian elimination and is limited junction by junction as ngspice limits
  a junction voltage (`DEVpnjlim`, `pnj` in the program). The states and outputs take the currents of the last
  linearization (the Newton model at the last step): they equal `q(v)` once the iteration has converged, and when it
  has not they still satisfy the linear network's equations, so the program cannot blow up.
- **Iterations**: by default the export runs the model on the circuit's own input sources (over its simulation time,
  10 to 50 ms) at every sample rate it writes, and takes the fewest iterations that stay within 1e-6 (relative RMS)
  of the fully converged model, at most 32. The header says how many and why. A louder input than the file's may
  need more: give them with `--iters`.
- **Sample rates**: the matrices depend on T, so the program holds one set per rate in `--sr` and picks the nearest at
  init (`sri`, `rate(…)`). At another rate the nearest set runs, and every frequency of the circuit scales with the
  rate.
- **Precision**: compile with `faust -double`.

### Live controls

The pots and dual pots (their position) and the resistors with a `sliders` range on `r` become sliders of the program
(`hslider`, labelled with the part id; a resistor's slider has the unit `ohm`, and a log scale when its range is log).
Each slider's default is the value in the file. `--controls P1,P2` keeps only those, and `--controls none` freezes them
all.

Each pot is two resistors (a dual pot four), each a branch of the network with `v = R i`, `R` from the engine's own
taper: `(10^(2 pos) - 1)/99` for `log`, its mirror for `rlog`, plus the end resistance `r_end`, at least 1 mΩ. With
`dR` the resistances less their value in the file, the Woodbury identity gives every matrix as

```
X(θ) = X + K S L,     S = dR (I - W dR)^-1
```

where `X`, `K`, `L` and `W` (the variable resistors' block of `M^-1`, `M = G + 2C/T`) are constants of each sample
rate. Only `S` (r×r, r the number of variable resistors) depends on the sliders. The program inverts `I - W dR` by
Gauss-Jordan elimination without pivoting: each pivot is the determinant of the circuit with some of the resistors
moved, over its determinant with them at their value in the file, so none is 0 in a circuit that has a solution at
every position. It then forms each matrix entry the controls reach (`A0_1 = …`). All of this depends only on the sliders
and the sample rate, so Faust computes it once per block, outside the sample loop: the sample loop costs the same as
with fixed matrices. The sliders are not smoothed, since `si.smoo` would move the whole update into the sample loop. A
fast turn of a pot is a step of the matrices.

The constants follow the pots too. When a pot carries DC, the states and outputs get `Kx S i_op` and `Ky S i_op`
(`i_op`: the variable resistors' currents at the operating point) and the port voltages `c0 + Kv S l0`, so the
program's DC follows the circuit's. The outputs still have the DC of the file's positions removed, so a pot that moves
a bias shifts the outputs' DC, and a note says so when the circuit has nonlinear ports.

The header declares `name`, `bspice_version`, `bspice_method "dk"`, `bspice_source` and `bspice_sr`.

## How close it is

### `sos`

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

### `dk`

Measured on 5 December 2026 with `bspice verify-faust` at 48 kHz: the model against `analysis::tran` on the
circuit's own sources, relative RMS difference of each output. Speed is `faustprobe --double --time` on a 440 Hz sine
(JIT, one core).

| Circuit | Ports | States | `NI` | Difference | Speed |
|---|---|---|---|---|---|
| `diode-soft-limiter` | D1+D2 | 0 | 9 | 5.0e-5 | 56× real time |
| `overdrive-diode-clipping-stage` | D1+D2 (op-amp linearized) | 1 | 17 | 5.3e-3 | 30× |
| `guitar-overdrive-diode-clipper-in-feedback-loop` | D1, D2 (with RS) | 3 | 6 | 2.6e-3 | 60× |
| `jfet-guitar-input-buffer` | Q1 | 2 | 2 | 7.1e-6 | 199× |
| `audio-envelope-follower` | U1 (multiplier), D1 | 1 | 5 | 3.1e-3 (ENV), 2.0e-3 (AM) | 121× |
| `class-ab-complementary-emitter-follower-diode-bias` | Q1, Q2, D1, D2 | 5 | 3 | 1.4e-5 | 55× |
| `tremolo-lfo-multiplier` | U1 (multiplier) | 0 | 2 | 1.0e-3 | |
| `p-channel-jfet-voltage-controlled-attenuator-volume` (inputs VIN and VC) | J1 (op-amp linearized) | 1 | 2 | 6.0e-5 | |

- The Faust programs compute what the Rust model computes: within 3e-14 relative RMS, rendered by
  `faustprobe --double` from the same input (`crates/bs-engine/tests/export_faust_dk.rs`), and within 4e-16 for the
  programs with live controls, with the controls moved (`faustprobe --set`).
- Most of the difference with the engine is the fixed-step trapezoidal rule at 48 kHz against the engine's adaptive
  steps. At 192 kHz the overdrive stage comes to 1.6e-3 and the envelope to 1.4e-4.
- The rest is the model: the multiplier's 1 MHz bandwidth, which the program leaves out, is a delay of 0.16 µs, the
  floor of 1e-3 to 2e-3 of the multiplier circuits at every rate.

Live controls, on 5 December 2026: the model with each control at 0, 1/4, 1/2, 3/4 and 1 of its range against the AC
analysis of the circuit with the control moved, 20 Hz to 20 kHz, largest relative difference (`verify-faust`, 48 kHz).
For a linear circuit the trapezoidal rule is the bilinear transform, so the model is exact to rounding.

| Circuit | Controls | Variable resistors | Against AC | Against tran (file positions) |
|---|---|---|---|---|
| `baxandall-bass-treble-tone-control-op-amp` | P1, P2 (op-amp linearized) | 4 | 1.3e-14, 5.9e-15 | 3.6e-4 |
| `guitar-pickup-volume-tone-controls-resonance-sweep` | RT, VR | 4 | 3.8e-14, 2.2e-14 | 1.4e-3 |
| `pot-dual-log-stereo-volume-control` | P1 (dual, log) | 4 | 1.6e-15 | 1.5e-5 |
| `pot-dual-pan-control-mono-to-stereo` | P1 (dual) | 4 | 6.9e-15 | 6.8e-6 |

The Baxandall follows the AC analysis within 1e-9 at all 25 pairs of positions of its two pots. A diode biased through
a live pot, moved from 0.5 to 0.25, matches the circuit exported at 0.25 within 2e-9, its DC included.

## `bspice verify-faust`

`bspice verify-faust` checks each export against the engine, one line per transfer or output, and exits with 1 when a
check fails or a circuit errs. A folder stands for its `.bsc` files.

- `sos`: the cascade, nothing dropped, against the AC analysis from 20 Hz to 20 kHz; largest relative difference,
  tolerance 1e-5.
- `dk`: the model against `analysis::tran` (maximum step a sixteenth of the sample period) on the circuit's own input
  sources, over its simulation time (10 to 50 ms), at 48 kHz; relative RMS difference, tolerance 1e-2. A source that
  moves during the comparison and is not an input is an error: the program would hold it at its DC value.
- `dk` with live controls and no nonlinear port: the model with each control at 0, 1/4, 1/2, 3/4 and 1 of its range
  (geometric steps for a log range), the others at their value in the file, against the AC analysis of the circuit with
  that value, from every input to every output, 20 Hz to 20 kHz; largest relative difference to the largest response,
  tolerance 1e-6. With nonlinear ports the small-signal response would need the operating point at each position, so
  only the transient check runs.

A `<name>.faust.json` file next to the circuit changes the defaults:

```json
{"method": "dk", "source": ["VIN", "VC"], "output": ["OUT"], "sr": 96000, "stop": 0.02, "tol": 0.005, "note": "why"}
```

or `{"skip": "why"}`. Two audio examples have one: the JFET attenuator, whose control voltage `VC` ramps and is a
second input, and the beeper driver, skipped. On 5 December 2026 `bspice verify-faust examples/audio` passes 26
circuits and skips 1.

## Limits

- Live controls are resistances only: a capacitor's or a source's slider stays frozen. They are not smoothed, and the
  operating point of the nonlinear parts stays the one at the file's positions (see Live controls).
- Voltage sources only as inputs (ideal ones for `dk`: a battery with an internal resistance is refused), voltage
  probes only as outputs.
- `sos`: no distortion; stable circuits only (an oscillator or an integrator without DC feedback is refused); at most
  600 unknowns, the limit of the pole-zero analysis.
- `dk`: op-amps, OTAs and MOSFETs are linearized, so an op-amp does not clip at its rails; the junction capacitances
  are fixed; the Newton iteration has a fixed number of steps and solves its Jacobian without pivoting; a node that
  only ports touch (two diodes in series with nothing else at their junction) is held to ground by 1e-12 S, and a
  note says so.

## Code

| File | What it holds |
|---|---|
| `crates/bs-engine/src/export_faust.rs` | `interface` (inputs, outputs, controls), `live_capable`, `to_faust` and the `Method` choice, `sos_of` (the cascade), `fnum` (Faust number literals), the `dk` header |
| `crates/bs-engine/src/export_faust/dk.rs` | The `dk` method: port expressions (`Ex`, `eval`, `der`), `build` (the matrices, the variable resistors and the Woodbury factors `Wb`), `s_exprs` (S), `DkModel::run`, `run_at`, `mats_at`, `response`, `choose_iters`, `DkModel::faust` |
| `crates/bs-engine/src/export_faust/verify.rs` | `verify`, `against_ac`, `against_tran`, `against_ac_controls` and the `.faust.json` `Spec` of `bspice verify-faust` |
| `crates/bs-engine/src/devices/semi/{diode,bjt,jfet}.rs` | `dk`, `dk_cap`, `dk_caps`: each device's parameters at its temperature, and its capacitances at a bias |
| `crates/bs-engine/tests/export_faust.rs` | The `sos` tests of the table above, and a compile of every program (either method) when `faust` is on the PATH |
| `crates/bs-engine/tests/export_faust_dk.rs` | `verify-faust` on the audio examples, the Faust programs against the Rust model with `faustprobe` (controls moved too), the Baxandall at 25 pairs of pot positions, resistor sliders, `controls`, and small cases |
| `crates/bs-cli/src/main.rs`, `crates/bs-cli/src/sim.rs` | `bspice export-faust`, `--list` and `bspice verify-faust`; `export_faust_doc`, shared with the MCP tool |
| `crates/bs-cli/src/mcp.rs` | The MCP tool `export_faust` (`faust_doc`) |
| `crates/bs-wasm/src/lib.rs` | `exportFaust` and `faustInterface` for the UI; the options are read by `FaustOpts::from_json` |
| `ui/src/panels/export/ExportFaust.tsx`, `ui/src/engine/wasm.ts` | The File > Export Faust program dialog and its WASM calls |
| `tools/faust/verify.py` | The `sos` faustprobe rows of the table above: each program rendered and compared with its coefficients and with the analog cascade |
