# Faust export (`bspice export-faust`)

`bspice export-faust` writes a [Faust](https://faust.grame.fr) program of an audio circuit: a `.dsp` file that
compiles to a plugin, a web page, a microcontroller or any other Faust target. This page is the contract of the
export as it stands. The plan it belongs to, with the later phases (the product, the extras), is in
[proposals/faust-export/PROPOSAL.md](../proposals/faust-export/PROPOSAL.md).

The export has three methods:

- `sos`: the small-signal transfer from each input to each output at the operating point, as a cascade of
  second-order sections. It is exact for linear circuits (tone controls, filters, crossovers, mixers) and gives the
  small-signal behaviour of the others.
- `dk`: the circuit with its distortion, by the nodal DK method: a state-space system around the diodes, transistors
  and multipliers, solved by Newton's method at each sample.
- `wdf`: a wave digital filter written with the `wdmodels.lib` library of Faust, for the series-parallel circuits of
  resistors, pots, capacitors and inductors with one input source and at most one diode port. It is taken only when
  asked for.

The `dk` program also makes the pots and the resistors with a slider live: sliders of the program. By default a
circuit with a diode, LED, BJT, JFET or analog multiplier, or with a control `dk` can make live, takes `dk`, any other
`sos`.

## Command

```
bspice export-faust <file.bsc> [--method auto|sos|dk|wdf] [--source V1,V2] [--output VOUT] [--fmax 20k]
                   [--sr 44100,48000] [--iters 8] [--controls P1,P2|none] [--oversample 4]
                   [--opamps linear|rails] [--solver newton|table|omega] [--list] [-o out.dsp]
bspice verify-faust <file.bsc|folder>...
```

| Option | What it does |
|---|---|
| `--method` | `sos`, `dk`, `wdf`, or `auto` (the default, above; it never takes `wdf`). |
| `--source` | The input sources, by id, in the order of the Faust inputs. Default: below. |
| `--output` | The output nets (`OUT`, or `OUT,REF` for a difference), in the order of the Faust outputs. Default: below. |
| `--fmax` | `sos`: poles and zeros above this frequency become a constant factor. Default 20 kHz. |
| `--sr` | `dk`: the sample rates the program holds matrices for. Default 44.1, 48, 88.2 and 96 kHz. |
| `--iters` | `dk`: Newton iterations per sample. Default: chosen for the circuit, below. |
| `--controls` | `dk` and `wdf`: the controls the program makes live, by part id. Default: every one it can (below); `none` freezes them all. |
| `--oversample` | `dk`: K sub-steps per sample, 1 to 16, between an interpolation and a decimation filter (Oversampling, below). Default 1. |
| `--opamps` | `dk`: `linear` keeps the op-amps' small-signal model (the default); `rails` makes each op-amp a port that clips at its rails (Op-amps at their rails, below). |
| `--solver` | `dk`: how each sample finds the port voltages: `newton` (the default), `table` or `omega` (Port solvers, below). |
| `--list` | Prints the inputs, outputs and controls the export can take, the default method and the parts it keeps nonlinear, and writes nothing. |
| `-o`, `--out` | The file to write. Without it the program goes to stdout. |

The notes of the export (code `W_FAUST`) go to stderr as JSON lines, so the program on stdout stays clean. An error
goes to stdout as a JSON line and the command exits with 1. `bspice verify-faust` is described below.

## In the app and for agents

- **File > Export Faust program (.dsp)…** opens a dialog that shows the program as the options change: the method
  (Auto names the one it takes), the inputs and outputs (ticked: the defaults), the op-amps (Linear or Clip at the
  rails) when the circuit has some, for `dk` and `wdf` the live sliders, and for `dk` the sample rates, the port solver and the
  oversampling. Its notes show under the program. Export .dsp saves `<name>.dsp` (a download in the browser), Copy
  puts the text on the clipboard. Sheets are flattened first, as for the SPICE netlist. The desktop app and the
  browser both run the export in the WASM engine (`exportFaust`, `faustInterface`).
- The MCP tool **`export_faust`** takes the options of the command as JSON (`source`, `outputs` and `controls` as
  lists (`outputs` is the command's `--output`), `method`, `sr`, `iters`, `controls`, `oversample`, `opamps`, `solver`, `fmax`) and returns `{text, method, notes, controls}`; `out` also writes the file.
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
slew rate, unless `--opamps rails` makes it a port (below). A note lists them.

The ports are the parts whose distortion the program keeps:

| Part | Ports | Model |
|---|---|---|
| Diode, LED | 1 | The junction current `IS (exp(v / N Vt) - 1)`, with breakdown at `BV`, at the device temperature, behind `RS`. Diodes without `RS` between the same two nodes, either way round, share one port (`D1+D2`). |
| BJT | 2 (base-emitter, base-collector) | Gummel-Poon at the device temperature: IS, BF, BR, NF, NR, ISE, NE, ISC, NC, VAF, VAR, IKF, IKR, behind RB, RC and RE. |
| JFET | 2 (gate-source, gate-drain) | The gate diodes and the drain current of ngspice (Shichman-Hodges with the Sydney University `B` parameter, `LAMBDA`), behind RS and RD. |
| Analog multiplier (`mult`) | 2 inputs, 1 output | A voltage source `(X1 - X2)(Y1 - Y2) / scale + Z` behind the engine's 1 Ω. |
| Op-amp, with `--opamps rails` | 1, or 2 with a second pole | The engine's op-amp: the gain stage into its pole node, the anti-windup clamp at the rails, the output clamped softly at the rails behind `rout` (below). |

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
p = D x + E u + c0        v = p + F q(v)  (Newton, or a table, or the omega function)        q~ = q - q_op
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

### Port solvers

Newton from the previous sample needs many iterations where a clipper's port voltage moves fast: 9 for the diode
limiter, 17 for the overdrive stage. With one port voltage, `--solver` gives each sample a start close to the answer,
which fewer Newton steps refine (the export chooses their number as above, from 0):

- `table`: the port voltage against `p`, tabulated in Rust at evenly spaced points for every sample rate, over the
  range of `p` that the circuit's own input reaches, widened by half of it on each side. The program reads it with
  linear interpolation (`tw`, `tv`, extrapolated beyond the ends) and the fewest points (a power of two, 128 to 1024)
  that interpolate within 1 mV, close enough for one Newton step. It takes any port with one port voltage (a diode
  or a diode pair, a rail-clipping op-amp), but not a port whose resistance a live control changes: freeze that
  control. The table makes the program 24 kB (256 points at 4 rates) to 95 kB (1024 points) longer.
- `omega`: one diode port (a diode, or diodes between the same two nodes, those facing each way sharing N and the
  temperature) in closed form. With R = -F the resistance the port sees, `v + R IS (exp(v/(N Vt)) - 1) = p` gives
  `v = P - N Vt ω(ln(R IS/(N Vt)) + P/(N Vt))` with `P = p + R IS` (and GMIN). `ω` is the Wright omega function,
  written in the program as in `wdmodels.lib` (a cubic start, a Newton step, two steps of order 4), and solves
  `w + ln w = x` to rounding. For diodes both ways it takes the diodes that conduct for the sign of `p` and the
  saturation current of the others, an error of the order of R IS. Breakdown is left out: a lone diode that breaks
  down below 30 V is refused. R may follow a live control.

Elsewhere the export refuses the option and says which solvers apply. On 5 December 2026 (48 kHz,
`faustprobe --double --time`, 440 Hz sine):

| Circuit | `newton` | `omega` | `table` |
|---|---|---|---|
| `diode-soft-limiter` | 9 iterations, 53× real time | 0, 352× | 256 points + 1, 2144× |
| `overdrive-diode-clipping-stage` | 17, 28× | 0, 223× | 1024 points + 1, 475× |

The differences with the transient analysis do not change (5.0e-5 and 5.3e-3), and the programs compute what the
Rust model computes within 1.4e-13 (`crates/bs-engine/tests/export_faust_dk.rs`).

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

The header declares `name`, `bspice_version`, `bspice_method "dk"`, `bspice_source` and `bspice_sr`, and
`bspice_oversample` when the program is oversampled, `bspice_opamps "rails"` when its op-amps clip,
`bspice_solver` with the `table` or `omega` solver.

### Oversampling

A clipper makes harmonics above Nyquist, and at the program's rate they fold back as inharmonic aliases.
`--oversample K` computes the matrices at K times each rate and runs K sub-steps of the sample function `dk` per
sample (`dkos` in the program). The inputs reach the sub-steps through a polyphase interpolator and the outputs leave
through the matching decimator. Both are one low-pass filter (`dk::os_filter`), a Kaiser-windowed sinc of
24 K + 1 taps at the high rate:

- flat within 0.004 dB to 0.41 of the program's rate (19.7 kHz at 48 kHz), and at least 68 dB down from 0.59 of it on,
  so what folds back lands above 0.41 of the rate or 68 dB down;
- each polyphase branch sums to exactly 1/K, so DC passes unchanged and a constant input gives a constant at every
  sub-step; branch 0 is a plain delay;
- symmetric, with an odd length: each filter delays by 12 samples, so the program's latency is exactly 24 samples
  (0.5 ms at 48 kHz).

The cost is K sub-steps per sample plus 24 multiplications per input and output and sub-step. The aliases of a
hard clipper fall by about 10 dB per doubling of K: the overdrive stage driven by a 7.01 kHz tone at 0.6 V goes from
-16 dB at K = 1 to -26, -35, -40 and -51 dB at 2, 4, 8 and 16 (energy outside the harmonics, relative to the output),
and to -39, -50 and -71 dB at 4, 8 and 16 with 30 Newton iterations. The iterations are chosen on the circuit's own
input, so a harder drive than the file's can call for more (`--iters`). K = 2 to 4 suits most clippers.

### Op-amps at their rails

By default an op-amp is its small-signal model, which never clips: a gain of 11 on a 3 V input gives 33 V.
`--opamps rails` (`"opamps": "rails"` for the MCP tool and the sidecar, Clip at the rails in the dialog) makes
each op-amp a port with the engine's own model (`Opamp::currents`), the input stage linear:

- the gain stage drives the pole node, 1 Ω and the pole capacitor, which sets the gain-bandwidth; a second pole
  adds a second node and a second port voltage;
- an anti-windup clamp holds the pole node within 0.2 V of the rails, so the op-amp comes out of clipping at once;
- the output follows the pole node, clamped softly at the rails, behind the output resistance `rout`.

The rails are the supplies at the operating point less the headroom (`rail`): ±13.5 V for a 3-pin op-amp, the
supply pins for a 5-pin one. The slew rate, the supply current and the shutdown pin are left out, and a note
says so. With an op-amp port, `auto` takes `dk`. The two clipping examples below need 8 Newton iterations and
run about 80 times faster than real time.

## Method `wdf`

`--method wdf` writes the circuit as a tree of `wdmodels.lib` adaptors, the form in which the Faust libraries write
their own analog models. The program reads like the circuit: one line per resistor, capacitor or inductor, and the
series and parallel connections between them. The diode soft limiter, R1 in series with the input and two diodes to
ground, gives:

```
wdf(u0) = wd.buildtree(tree)
with {
    tree = rt : (n3 : ((n2 : n0), n1));
    rt(i) = dioderoot(i);
    n0(i) = wd.resistor(i, 1.0e3); // R1
    n1(i) = wd.resistor_Vout(i, 1.0e12); // probe OUT
    n2(i) = wd.seriesVoltage(i, (0.0 - u0)); // the input source
    n3(i) = wd.parallel(i);
};

process = wdf;
```

What it takes:

- one ideal input source, and resistors, pots and dual pots, capacitors (without ESR or ESL) and inductors (without
  their series resistance or their parallel capacitance and resistance); any other part is refused with the list;
- a circuit whose DC operating point is zero everywhere, the input at 0 V: a bias would need its own sources;
- a network that reduces to series and parallel steps, seen from the root. A bridge (the twin-T) is refused: it
  would need an R-type adaptor, which the export does not write.

The root is the one nonlinear part: the diodes, when the circuit has some, which must all sit between the same two
nets; else the input source (`wd.u_voltage`). The diodes are a root element of the program's own (`dioderoot`),
solved in closed form by the Wright omega function as the `omega` solver of `dk` solves them (Port solvers, above): a
diode's series resistance becomes a resistor of the tree, diodes both ways make a clipper, and breakdown is left out.
When the diodes are the root, the input source sits in the tree as a `wd.seriesVoltage`; a source in parallel with
other parts is refused.

Each output is the voltage across a leaf: the element already between its two nets (`wd.resistor_Vout`,
`wd.capacitor_Vout`...), or a probe of 1e12 ohms added for it, which loads the net by 1e-12 S. A difference output
(`OUT,REF`) works the same way.

The pots and the resistors with a slider are live as in `dk` (`--controls`), the others frozen. The program runs at
any sample rate (`wdmodels.lib` computes the port resistances of the capacitors and inductors from `ma.SR`), so `--sr`
and `--iters` do not apply, and neither do `--oversample`, `--solver` and `--opamps`: a note says so when they are
given.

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
- Oversampled, the overdrive stage at 48 kHz comes to 1.75e-3 (K = 2) and 4.0e-4 (K = 4), against the transient
  sampled at the high rate and decimated by the program's filter. The oversampled programs compute what the Rust model
  computes through the same filters within 6.4e-16 (the overdrive at K = 4, the limiter at 2, the JFET buffer at 3,
  the Baxandall with its pots moved at 2).
- Op-amps at their rails, the op-amp examples driven at 3 V peak (`crates/bs-engine/tests/export_faust_dk.rs`):
  `non-inverting-amplifier` comes to 3.7e-3 and peaks at 13.2 V (13.5 V less the drop in `rout` and the soft
  knee), `opamp-with-real-supplies` to 2.0e-3 and peaks at 9.80 V, the value of the transient analysis. Linearized,
  the same exports differ from the transient by 1.0 and 1.6, the whole signal. The programs compute what the Rust
  model computes within 2.1e-15, at 1× and oversampled 2×.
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

### `wdf`

Measured on 5 December 2026, `bspice verify-faust` with `"method": "wdf"` on the 12 examples of `examples/audio`,
`examples/filters` and `examples/diode-circuits` the method takes: 9 pass, 2 fail, 1 is refused (a second source).

| Circuit | Difference against tran (48 kHz) | `dk`, same circuit |
|---|---|---|
| `diode-soft-limiter` | 5.0e-5 | 5.0e-5 |
| `diode-clamper` | 3.4e-4 | |
| `half-wave-rectifier`, `-filtered` | 5.7e-6, 4.7e-6 | |
| `guitar-pickup-volume-tone-controls-resonance-sweep` | 1.4e-3 | 1.4e-3 |
| `pot-dual-pan-control-mono-to-stereo` | 6.8e-6 | 6.8e-6 |
| `rc-phase-shift-network-three-section-180-degrees-at-650hz` | 8.9e-3 (OUT) | |
| `rc-high-pass` | 9.5e-3 | |
| `zobel-network-flattens-loudspeaker-impedance` | 9.3e-5 | |
| `speaker-crossover-lc-2way` | 2.2e-2 (fails) | 2.2e-2 |
| `lc-butterworth-5th-order-low-pass-50-ohm-10mhz` | 2.2 (fails) | 2.2 |

- A WDF of a linear circuit is the trapezoidal rule, like `dk`: the two models agree within 1e-6 relative, and with
  the diodes at the root the WDF equals the converged `dk` model (`crates/bs-engine/tests/export_faust_dk.rs`). The
  two failures are the fixed 48 kHz step, the same with `dk`: the Butterworth is a 10 MHz filter, and the crossover
  needs a higher rate.
- The Faust programs compute what the Rust model computes within 2.1e-14 relative RMS (`faustprobe --double`).
- Speed (`faustprobe --double --time`, 440 Hz sine): the limiter runs 490 times faster than real time against 58 for
  `dk` with Newton (350 with `omega`), the half-wave rectifier 250 against 160. A linear circuit with live pots is
  slower than `dk`: the guitar pickup runs 1400 times faster than real time against 4600, as each sample recomputes
  the port resistances of the tree.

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
- `wdf` (`"method": "wdf"` in the sidecar): the model against `analysis::tran`, as for `dk`.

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
- `dk`: oversampling adds 24 samples of latency.
- `dk`: OTAs and MOSFETs are linearized, and so are op-amps unless `--opamps rails` (which leaves out their slew
  rate); the junction capacitances
  are fixed; the Newton iteration has a fixed number of steps and solves its Jacobian without pivoting; the
  `table` and `omega` solvers take one port voltage only; a node that
  only ports touch (two diodes in series with nothing else at their junction) is held to ground by 1e-12 S, and a
  note says so.
- `wdf`: series-parallel circuits only (no R-type adaptor), one ideal input source, one diode port at the root, no
  bias; capacitors, inductors and diodes without their parasitics.

## Code

| File | What it holds |
|---|---|
| `crates/bs-engine/src/export_faust.rs` | `interface` (inputs, outputs, controls), `live_capable`, `to_faust` and the `Method` choice, `sos_of` (the cascade), `fnum` (Faust number literals), the `dk` header |
| `crates/bs-engine/src/export_faust/dk.rs` | The `dk` method: port expressions (`Ex`, `eval`, `der`), `build` (the matrices, the variable resistors and the Woodbury factors `Wb`), `s_exprs` (S), `DkModel::run`, `run_at`, `mats_at`, `response`, `choose_iters`, `DkModel::faust` |
| `crates/bs-engine/src/export_faust/wdf.rs` | The `wdf` method: `build` (the parts, the series-parallel reduction, the root), `WdfModel::run`, `run_at`, `WdfModel::faust` |
| `crates/bs-engine/src/export_faust/verify.rs` | `verify`, `against_ac`, `against_tran`, `against_ac_controls` and the `.faust.json` `Spec` of `bspice verify-faust` |
| `crates/bs-engine/src/devices/semi/{diode,bjt,jfet}.rs` | `dk`, `dk_cap`, `dk_caps`: each device's parameters at its temperature, and its capacitances at a bias |
| `crates/bs-engine/tests/export_faust.rs` | The `sos` tests of the table above, and a compile of every program (either method) when `faust` is on the PATH |
| `crates/bs-engine/tests/export_faust_dk.rs` | `verify-faust` on the audio examples, the Faust programs against the Rust model with `faustprobe` (controls moved too), the Baxandall at 25 pairs of pot positions, resistor sliders, `controls`, and small cases |
| `crates/bs-cli/src/main.rs`, `crates/bs-cli/src/sim.rs` | `bspice export-faust`, `--list` and `bspice verify-faust`; `export_faust_doc`, shared with the MCP tool |
| `crates/bs-cli/src/mcp.rs` | The MCP tool `export_faust` (`faust_doc`) |
| `crates/bs-wasm/src/lib.rs` | `exportFaust` and `faustInterface` for the UI; the options are read by `FaustOpts::from_json` |
| `ui/src/panels/export/ExportFaust.tsx`, `ui/src/engine/wasm.ts` | The File > Export Faust program dialog and its WASM calls |
| `tools/faust/verify.py` | The `sos` faustprobe rows of the table above: each program rendered and compared with its coefficients and with the analog cascade |
