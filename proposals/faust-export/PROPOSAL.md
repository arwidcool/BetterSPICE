# Proposal: export BetterSPICE audio circuits as Faust code

Status on 5 December 2026. This is an analysis and a plan. It describes
`github.com/sletz/BetterSPICE` at version 1.0.0 (commit `0d925e03`). Paths in
`code` are relative to the root of the repository unless they name a file of this
folder.

**Progress.** Phases 0 to 5 are done on the `faust` branch, except the triode writer. The contract is
`docs/FAUST_EXPORT.md`.

- Phases 0 and 1: `bspice export-faust` (with `--list`) writes the `sos` method, code in
  `crates/bs-engine/src/export_faust.rs`, tests in
  `crates/bs-engine/tests/export_faust.rs`. 27 of the 28 audio examples export (52
  transfers). Each cascade rebuilds the AC analysis within 1e-5, and the Faust
  programs match their coefficients within 4e-9 (`faustprobe --freqresp`). The one
  difference from the analog response is the bilinear transform near Nyquist on steep
  low-pass responses.
- Phase 2: the `dk` method (`crates/bs-engine/src/export_faust/dk.rs`), the default for
  circuits with a diode, LED, BJT, JFET or multiplier. It also adds `bspice verify-faust`
  with its `.faust.json` sidecars. Every audio example passes it (27 checked, the beeper
  skipped): the overdrive stages within 5.3e-3 of `analysis::tran` at 48 kHz, the diode
  limiter 5e-5, the envelope follower 3.1e-3, the JFET buffer 7e-6. The Faust programs
  compute what the Rust model computes within 3e-14 (`faustprobe`, in
  `crates/bs-engine/tests/export_faust_dk.rs`).
- Phase 2 differs from the plan below in five ways:
  - the linear network comes from the engine's own linearization of each part
    (`Engine::linearize_device`), not from stamps written again;
  - the op-amp is its linearized macro model (gain and gain-bandwidth, no rails), not the
    ideal op-amp; the rail-clipping port came with phase 5;
  - the MOSFET has no port yet and is linearized;
  - the Newton step is limited as ngspice limits a junction voltage, and the states take
    the currents of the last linearization, so too few iterations cost accuracy but
    cannot blow up. The number of iterations is chosen per circuit by running the model,
    not read from a bargraph;
  - the matrices are held for 44.1, 48, 88.2 and 96 kHz, and the nearest set is picked at
    init.

- Phase 3: the pots, dual pots and resistors with a `sliders` range are sliders of the
  `dk` program (`--controls` picks them; a circuit with one takes `dk` by default). Each
  pot is two branches `v = R i` and every matrix is `X + K S L` with
  `S = dR (I - W dR)^-1`, computed at control rate by Gauss-Jordan elimination without
  pivoting. The generated C++ keeps the whole update outside the sample loop. The
  Baxandall follows `analysis::ac` within 1e-9 at the 25 pairs of positions of its two
  pots, and `verify-faust` checks each control of the four examples with pots at 5
  positions (all within 4e-14). The Faust programs with the controls moved compute what
  the Rust model computes within 4e-16.
- Phase 3 differs from the plan in three ways:
  - the Woodbury form is `X + K S L` around the file's values (base resistances R0), not
    `X0 − X1 (R(θ) + W)⁻¹ X2` around zero resistance: every pivot of the elimination is
    then the determinant of a circuit that exists, so it never vanishes;
  - when a pot carries DC the constant terms follow it too (`Kx S i_op`, `Ky S i_op`,
    `c0 + Kv S l0`), so the program's DC follows the circuit's; the outputs keep the DC
    of the file's positions removed;
  - capacitor sliders stay frozen, and so do the other `sliders` parameters.

- Phase 4: the export is in the product. The WASM engine has `exportFaust` and
  `faustInterface` (options read by `FaustOpts::from_json`, shared with the MCP tool).
  File > Export Faust program (.dsp)… opens `ui/src/panels/export/ExportFaust.tsx`, which
  previews the program and picks the method, inputs, outputs, live sliders and sample rates.
  The MCP tool `export_faust` (and `bspice app export-faust`) runs on the window's document
  when the app is open. The manual, the user guide, `AGENT_API.md`, the skill and the
  READMEs describe it.

- Phase 5: four of the five extras, each optional and verified on its own.
  - Oversampling (`--oversample K`, 1 to 16): K sub-steps per sample between an
    interpolation and a decimation filter, 24 samples of latency. The overdrive stage
    comes from 5.3e-3 to 4.0e-4 of the transient at K = 4.
  - The rail-clipping op-amp port (`--opamps rails`): the engine's own op-amp model,
    with an anti-windup clamp and a soft output clamp. The non-inverting amplifier
    driven at 3 V peaks at 13.2 V and follows the transient within 3.7e-3, where the
    linear model is off by the whole signal.
  - The `table` and `omega` port solvers (`--solver`), for one port voltage: a table of
    v(p) per sample rate (at most 1024 points within 1e-3 V) then one Newton step, or
    the closed form of the Wright omega function for a diode port. Accuracy is that of
    Newton; the limiter runs 350 (omega) and 2100 (table) times faster than real time
    against 53.
  - The `wdf` method (`crates/bs-engine/src/export_faust/wdf.rs`): a `wdmodels.lib`
    tree for series-parallel circuits with one input source and the diodes at the
    root, solved by omega. It equals the `dk` model to rounding, and passes
    `verify-faust` on 9 of the 11 examples it takes (the two others fail the same way
    with `dk`: the fixed 48 kHz step).
- Phase 5 differs from the plan in two ways:
  - there is no triode writer: the engine has no triode model, so there is nothing to
    export or to verify against. A triode would first need a part of the engine (a
    Koren model, say);
  - `wdf` refuses what it cannot write as series and parallel adaptors (no R-type
    adaptor), and takes no op-amp and no transistor; it is chosen only with
    `--method wdf`.

Files in this folder:

| file | content |
| :--- | :--- |
| `PROPOSAL.md` | this document |
| `overdrive.dsp` | a hand-written Faust model of `examples/audio/overdrive-diode-clipping-stage.bsc`, the shape the exporter would produce for a circuit with one nonlinear port and no state (section 8) |
| `shape_linear.dsp` | the shape of a generated linear state-space model (2 states, dummy numbers); it compiles |
| `shape_dk.dsp` | the shape of a generated nodal DK model (2 states, 1 diode-pair port, dummy numbers); it compiles and runs |

## 0. In brief

**Recommendation.** Add a generator `to_faust` to `bs-engine`, next to the
existing ngspice export (`export.rs`). It turns a circuit into a discrete-time
state-space model by the **nodal DK method**, with the nonlinear parts solved
per sample in Faust and the potentiometers as sliders. This covers the linear and
the nonlinear audio circuits with one method. A shorter path for linear circuits
(a cascade of `fi.tf2s` sections built from the pole-zero analysis BetterSPICE
already has) comes first, because it is almost free and gives the verification
chain early.

Decisions to take:

1. **Method.** I recommend DK as the core, with the second-order-section (SOS)
   export as the first step. Wave digital filters (`wdmodels.lib`) are the main
   alternative (section 5).
2. **Where the code lives.** I recommend a module `export_faust.rs` in
   `bs-engine`, like `export.rs`, with small public accessors for the device
   model cards. A separate crate is possible but needs the same accessors,
   because the semiconductor model modules are private.
3. **Which parameters become controls.** I recommend every potentiometer, plus
   every parameter that has a `sliders` range in the `.bsc` file, with an
   explicit list in the export dialog to override.
4. **Op-amps.** I recommend the ideal op-amp (a nullor: V+ = V−) by default, with
   the engine's macromodel as an option. The macromodel adds states with poles far
   above Nyquist, and the trapezoidal rule rings on them.
5. **Signal level.** Nonlinear circuits depend on absolute voltages, so the export
   must say how many volts the Faust sample value 1.0 is. I recommend 1 V by
   default, as an option of the export and a `declare` in the generated file.

## 1. What BetterSPICE gives us

BetterSPICE is a circuit simulator with a live view, written in Rust, with a
Preact and TypeScript UI. The parts that matter for a Faust export:

- **The engine**, `crates/bs-engine`: pure Rust, no unsafe code, built natively and
  for `wasm32-unknown-unknown`. Modified nodal analysis (MNA), Newton iteration,
  and an adaptive transient (trapezoidal with backward-Euler restarts, Gear-2 as an
  option, truncation-error control). All transcendental functions go through
  correctly rounded maths (`pxfm-fma`), so the native and WASM builds give the same
  bits. Entry points: `load`, `analysis::{op, tran, ac, dc_sweep}`, `pz::pz`,
  `Live`, `export::to_spice`.
- **Linearization**: `Engine::linearize()` and `Engine::linearize_device(k)`
  (`crates/bs-engine/src/engine.rs:2235`) give the G and C value arrays at the
  operating point, for the whole circuit or for one device, and
  `Engine::pattern()` maps the values to matrix rows and columns.
- **Pole-zero analysis**: `pz::pz` (`crates/bs-engine/src/pz.rs:660`) gives H(s)
  from an input source to an output node as poles, zeros and gain. It checks
  itself: the response rebuilt from the roots is compared with a direct AC solve
  (`PzResult::check`).
- **Linear parts**: `devices::part_is_linear` (`crates/bs-engine/src/devices/mod.rs:31`)
  tells whether a part's stamps never depend on the solution.
- **Potentiometers**: `devices::passive::pot_split`
  (`crates/bs-engine/src/devices/passive.rs:124`) gives the two resistances of a pot
  of total `r` at wiper position `pos`, for the linear, `log` and `rlog` tapers.
- **The ngspice export**, `export.rs` (`to_spice`, line 103): one writer per part
  type, a list of the parts it could not write. It is wired into the WASM package
  (`exportSpice`, `crates/bs-wasm/src/lib.rs:856`), the UI (File → Export → Export
  SPICE netlist, `ui/src/shell/coreCommands.ts:54` and `:180`) and the command line
  (`bspice export-spice`, `cmd_export_spice` in `crates/bs-cli/src/main.rs:745`).
  The Faust export follows the same path.
- **The circuit file** (`.bsc`, JSON) already holds most of a Faust interface:
  - `sim.ac.source` names the input source of the AC analysis: the audio input.
    Not every example sets it (the three-input mixer and the balanced line
    receiver do not), so the sine sources are the fallback candidates;
  - `probes` (`kind: "v"`) name the outputs;
  - `sliders` (`docs/ARCHITECTURE.md:60`) stores, per part and parameter, the
    inspector's slider range `{min, max, log}`: an `hslider` with its range.
- **An audio corpus**: 27 circuits in `examples/audio` plus
  `examples/op-amp-circuits/guitar-overdrive-diode-clipper-in-feedback-loop.bsc`.
  Among them: a Baxandall bass and treble control (one op-amp, two pots), a Twin-T
  50 Hz notch, a guitar pickup with volume and tone, a 4th-order Linkwitz-Riley
  low-pass, a 2-way LC crossover, a Zobel network, an OTA tremolo and VCA, an
  envelope follower, a diode soft limiter, the overdrive stage, a JFET guitar
  buffer, an LM386 amplifier, class-AB and class-D stages.

## 2. The obstacle: devices are stamps, not equations

A device implements the `Device` trait (`crates/bs-engine/src/device.rs`). Its
`load` writes numbers into the Jacobian and the right-hand side at the present
guess. Nothing in the engine is symbolic, so the equations cannot be read off the
devices and translated. Two consequences shape the design:

- **Linear devices need no new code.** `linearize_device(k)` gives the G and C
  entries of any linear device, whatever its type: resistors, capacitors,
  inductors, transformers, controlled sources, and the linearized op-amp
  macromodel. The exporter assembles them numerically.
- **Nonlinear devices need one Faust writer per type**, as `export.rs` has one
  ngspice writer per type. Each writer reads the device's model card and writes its
  current law i = f(v) and the derivative. The semiconductor modules
  (`devices/semi/diode.rs`, `bjt.rs`, `jfet.rs`, `mos.rs`) are private, so each
  needs a small public accessor that returns the parameters the writer uses.

## 3. Level 1: linear circuits as second-order sections

For tone stacks, filters, crossovers and other linear circuits:

1. Load the circuit and solve the operating point.
2. Run `pz::pz` from the input source to the output probe. Refuse the export when
   `PzResult::check` is above about 1e-6 (a root is missing or wrong).
3. Pair complex-conjugate poles, pair the real poles, and give each pole pair its
   nearest zeros.
4. Write each section H(s) = (β2 s² + β1 s + β0) / (s² + α1 s + α0) with its own
   natural frequency ω0 = √α0. Substituting s = ω0 S gives

   ```
   _ : fi.tf2s(β2, β1/ω0, β0/ω0², α1/ω0, 1, ω0) : _
   ```

   `fi.tf2s` maps the analog frequency 1 rad/s to the digital frequency ω0, so each
   section's bilinear transform is prewarped at its own natural frequency. A
   single real pole becomes `fi.tf1s(b1, b0, a0, w1)`. The overall gain is a
   constant factor.
5. The coefficients are analog, and Faust does the bilinear transform with `ma.SR`,
   so the file works at any sample rate.

What it cannot do: the pots are frozen at their position in the file. Tabulating
the coefficients over the pot positions is possible, but pairing the roots into
the same sections at every position is fragile. Level 2 handles controls exactly.

## 4. Level 2: the nodal DK method

The nodal DK method (Yeh; Holters and Zölzer) turns a circuit into a nonlinear
discrete-time state-space model. ACME.jl, Martin Holters' Julia package, is a
complete implementation to learn from.

### 4.1 Splitting the circuit

- **Linear devices**: their G and C entries come from `linearize_device`.
- **Reactive devices** (capacitors, inductors): one state each. They are
  discretized with the trapezoidal rule at T = 1/SR, the scheme the engine uses
  (`ag0 = 2/h`).
- **Inputs**: the source named by `sim.ac.source`, or the sources chosen in the
  export, become the inputs u. Several inputs give several Faust inputs: the
  three-input mixer has three.
- **Bias sources**: the constant sources (`vdc`, `idc`, `battery`) are folded into
  the operating point (4.3) and leave the model.
- **Test sources**: a time-varying source that is not an input, such as the 50 Hz
  hum of the balanced line receiver, is left out of the model, with a note.
- **Nonlinear devices**: each becomes one or more ports with a voltage v and a
  current i = f(v). A diode is one port, and two antiparallel diodes on the same
  nodes merge into one. A BJT, JFET or MOSFET is two ports.
- **Outputs**: each voltage probe, `V(OUT)` or `V(OUT,REF)`, is one Faust output.

### 4.2 The matrices

Eliminating every unknown except the states and the port voltages gives the
canonical form, with one state per reactive element (its companion-model history
source), so a step needs only the present input:

```
x[n] = A·x[n-1] + B·u[n] + C·i[n]
v[n] = D·x[n-1] + E·u[n] + F·i[n]
y[n] = G·x[n-1] + H·u[n] + K·i[n]
i[n] = f(v[n])
```

The exporter computes the matrices in Rust, with a dense LU on the reduced system
(pedal-sized circuits have tens of unknowns). Capacitor loops and inductor
cutsets need the reduction that ACME does.

### 4.3 Deviations from the operating point

The engine solves the operating point first: x_op, v_op, i_op. The model is written
in deviations: δx = x − x_op, δv = v − v_op, and the port law becomes
f̃(δv) = f(v_op + δv) − i_op. A Faust `~` loop starts at zero, so the generated
model starts exactly at the operating point. Without this, a biased stage (a BJT
with coupling capacitors and a bias network) would start with a thump and take
seconds to settle.

### 4.4 Solving the ports in Faust

- **Newton, unrolled.** `seq(k, N, newton(p))` applies N damped Newton steps
  (the step limited to a few V_T, like the engine's junction limiting `pnjlim`).
  The start is the solution of the previous sample, carried by one more feedback
  channel. N is fixed, so the cost per sample is fixed. The exporter picks N by
  measuring the residual on test signals (section 7).
- **Several ports.** The M×M Jacobian of each Newton step is solved with Cramer
  formulas written out by the exporter for M ≤ 3. Above that, refuse with a
  diagnostic, or write `la.inverse(M)`.
- **Faster solvers, as options**:
  - `table`: with one port, the solution v depends only on the scalar
    p = D·x + E·u, so v(p) can be tabulated in Rust and read with interpolation.
    The range comes from a test run.
  - `omega`: a closed form for one diode or a diode pair with a series resistance,
    through the Wright omega function (`wd.omega` in `wdmodels.lib`). It is
    cheaper and approximate.

### 4.5 Potentiometers and other controls

A pot is two resistors whose values depend on the wiper position. Take the r
variable resistors (two per pot) out of the fixed network and treat them as
linear ports with v = R(θ)·i. Each one is a rank-one update of the system matrix,
and by the Woodbury identity every DK matrix takes the form

```
X(θ) = X0 − X1 · (R(θ) + W)⁻¹ · X2
```

with X0, X1, X2 and W constant (the signs depend on the orientation of the ports)
and R(θ) the diagonal of the variable resistances. Only the r×r inverse depends
on the sliders. `pot_split` never returns less than 1 mΩ, so R(θ) is never zero.
Holters and Zölzer used this formulation for a wah-wah pedal (DAFx 2011).

In Faust, an expression that depends only on UI elements is computed once per
block, outside the sample loop. So the r×r inverse and the derived matrix entries
cost nothing per sample. One trap: `si.smoo` turns a slider into a sample-rate
signal, and then all of it is computed per sample. By default the export does not
smooth the pots. Smoothing is an option, cheap for r ≤ 4.

The taper of `pot_split` is written as a Faust expression of the slider: for
`log`, (10^(2·pos) − 1)/99. The other parameters that have a `sliders` range can be
controls by the same rule when they are one resistance. A capacitor's companion
model is a conductance 2C/T, so a variable capacitor can be handled the same way,
with care for its stored charge.

### 4.6 Sample rate

The matrices depend on T. Three options:

- **(a) Precomputed tables** for 44.1, 48, 88.2, 96, 176.4 and 192 kHz, selected
  by `ma.SR` with `ba.selectn`. `ma.SR` is constant, so Faust makes the selection
  at initialization. For another rate, use the nearest one and say so in a
  `declare`.
- **(b) One rate**, given at export time (`--sr`) and declared in the file.
- **(c) T kept symbolic**, for very small circuits only.

I recommend (a). The Woodbury terms of 4.5 also depend on T, so they are part of
each table.

### 4.7 Aliasing

A clipper creates harmonics above Nyquist. An option `--oversample K` computes the
matrices at K·SR and unrolls K steps per output sample in the generated step
function: the input is interpolated, and the output goes through a short
decimation FIR. Where the compiler supports them, the clocked primitives
(`ondemand`, `upsampling`, `downsampling`) are the cleaner way. Default: K = 1 for
linear circuits, and 2 to 4 suggested for clippers.

### 4.8 Devices

| Part types | Export |
| :--- | :--- |
| `res`, `cap`, `ind`, `xfmr`, `vcvs`, `vccs`, `ccvs`, `cccs` (linear forms) | generic, through `linearize_device` |
| `pot` | linear; a slider through the Woodbury term, with the `pot_split` taper |
| `diode`, `led` | 1 port, Shockley law with IS, N and RS from the `DiodeModel`; junction capacitance frozen at the operating point; breakdown optional |
| `npn`, `pnp` | 2 ports, Ebers-Moll with the Early effect (the engine runs Gummel-Poon); capacitances frozen |
| `njf`, `pjf` | 2 ports, square law with `beta`, `vto`, `lambda` |
| `nmos`, `pmos` | 2 ports, level 1 |
| `opamp` | ideal by default; macromodel as an option; rail clipping as 1 port using the formulas of `devices/ics.rs` (the `tanh` drive at line 158, the soft clamp `sclamp` at line 175) |
| `vsin`, `vdc` and the other independent sources | the chosen inputs become Faust inputs, the others are bias |
| logic, `ctrl`, `fsm`, `timer555`, `adc`, `dac`, switching blocks, vendor subcircuits run in ngspice | not exported: listed in `left`, as the SPICE export does |

### 4.9 Shape of the generated code

A linear model (`shape_linear.dsp` in this folder):

```faust
step(x0, x1, u) = x0n, x1n, y
with {
  x0n = a00*x0 + a01*x1 + b0*u;
  x1n = a10*x0 + a11*x1 + b1*u;
  y   = g0*x0 + g1*x1 + h*u;
};
process = step ~ (_, _) : (!, !, _);
```

With one nonlinear port (`shape_dk.dsp`): one more feedback channel carries the
port voltage, the warm start of the next sample's Newton loop.

```faust
newton(p, v) = v - max(-2*VT, min(2*VT, (p + f*id(v) - v)/(f*gd(v) - 1)));
step(x0, x1, vprev, u) = x0n, x1n, v, y
with {
  p   = d0*x0 + d1*x1 + e*u;
  v   = vprev : seq(n, 6, newton(p));
  i   = id(v);
  x0n = a00*x0 + a01*x1 + b0*u + c0*i;
  x1n = a10*x0 + a11*x1 + b1*u + c1*i;
  y   = g0*x0 + g1*x1 + h*u + k*i;
};
process = step ~ (_, _, _) : (!, !, !, _);
```

The exporter knows the sizes, so it writes the expressions out. It also writes
the slider declarations (labels from the part ids, ranges from `sliders`), a
`declare` for the source circuit, the volts at full scale, the sample-rate tables
and the BetterSPICE version, and a comment listing the parts left out.

## 5. Alternatives considered

- **Wave digital filters** with `wdmodels.lib` (Dirk Roosenburg): the netlist must
  be decomposed into a series-parallel tree. Op-amp circuits, bridged-T and
  Baxandall networks need R-type adaptors, whose scattering matrix comes from the
  nodal analysis anyway (Werner et al., DAFx 2015). One nonlinearity sits at the
  root, and several need a multidimensional solver. WDFs are modular and handle
  parameter changes well, but they need more work for less coverage. They could
  come later as a second back end for series-parallel circuits with one
  nonlinearity.
- **A static curve with linear filters** (Wiener-Hammerstein): the DC transfer
  curve from `dc_sweep` in an `rdtable`, between two SOS filters. It is quick to
  build, and wrong whenever the nonlinearity has memory: a bias shift on a coupling
  capacitor, or a fuzz. It is only good for a preview.
- **Tabulated SOS coefficients over the pot positions**: fragile root pairing
  (section 3). The Woodbury form is exact.
- **Symbolic transfer functions in component values**, as `tonestacks.lib` does for
  the tone stacks analysed by D. T. Yeh: exact and compact, but symbolic nodal
  analysis grows too fast beyond about ten nodes, and the engine has no symbolic
  layer.
- **Generating C++ or Rust from the engine**: loses the many targets Faust
  compiles to.

## 6. Where it goes in BetterSPICE

- **`crates/bs-engine/src/export_faust.rs`** (new):
  `pub fn to_faust(c: &Circuit, o: &FaustOpts) -> Result<FaustExport, Vec<Diag>>`,
  with `FaustExport { text, left, notes }`. `FaustOpts` holds the inputs, outputs,
  controls, method (`auto`, `sos`, `dk`), sample rates, oversampling, op-amp mode,
  Newton iterations and volts at full scale. It uses `Engine::new`, `Engine::op`,
  `Engine::linearize_device`, `Engine::pattern`, `devices::part_is_linear`,
  `devices::passive::pot_split` and `pz::pz`. Faust identifiers and slider labels
  are sanitized the way `export::spice_net_names` sanitizes net names.
- **Model card accessors**: a `pub fn` in `crates/bs-engine/src/devices/semi.rs`
  that returns the port model of a diode, BJT, JFET or MOSFET part, since the
  `semi` submodules are private.
- **WASM**: `exportFaust(bsc_json, opts_json)` in `crates/bs-wasm/src/lib.rs`, next
  to `exportSpice`.
- **UI**: a command `file.exportFaust` next to `file.exportNetlist` in
  `ui/src/shell/coreCommands.ts` (menu File → Export), with a dialog to choose the
  inputs, outputs, controls, sample rates, oversampling and level, which saves
  `<name>.dsp`.
- **Command line**: `bspice export-faust f.bsc --in V1 --out VOUT --control P1.pos
  --sr 48000`, next to `cmd_export_spice` in `crates/bs-cli/src/main.rs` and
  `export_spice_path` in `crates/bs-cli/src/sim.rs`.
- **MCP**: an `export_faust` tool (`docs/AGENT_API.md`), so an agent that designs a
  circuit can hand back a playable `.dsp`.
- **Documentation and repository checks**: a contract `docs/FAUST_EXPORT.md`; a line
  for each new file in its folder's `README.md`, which `tools/codedocs/check.mjs`
  requires; `CODEBASE.md`; and the writing lint `tools/voice/check.mjs` on every
  new text.

## 7. Verification

BetterSPICE checks its engine against ngspice signal by signal (`bspice verify`).
The Faust export deserves the same treatment:

- **Linear**: `faustprobe out.dsp --freqresp N` against `analysis::ac` on the same
  frequencies. The digital response the exporter predicts (each section's
  prewarped bilinear map) must match to round-off. The analog response must match
  within the bilinear warping, which is zero at each section's ω0.
- **Nonlinear**: the same input file rendered by Faust (`faustprobe --in file:…
  --out ….npy`) and by `analysis::tran` (the samples as a `vpwl` source, the
  maximum step forced to T/K), compared sample by sample against a tolerance class,
  like the transient class of `bspice verify`. The fixed-step trapezoid and the
  engine's adaptive steps will differ a little: measure the difference, do not
  assume it.
- **Newton convergence**: a debug export writes the last residual to an
  `hbargraph`. `faustprobe` reads its maximum over the test signals, and the
  exporter takes the smallest N that keeps it below about 1e-9.
- **Cost**: `faustprobe --time`, the `compute` time against real time.
- **Corpus**: a `.faust.json` sidecar per audio example (input, output, level,
  tolerance), like `.verify.json`, and `bspice verify-faust examples/audio`.
- **No external compiler in CI**: faust-rs, the Rust Faust compiler behind
  `faustprobe`, could be a dev-dependency of `bs-verify` that compiles and runs the
  `.dsp` in the same process.

## 8. The prototype

`overdrive.dsp` models `examples/audio/overdrive-diode-clipping-stage.bsc` by hand:
a non-inverting stage with a gain of 22 (RF = 100 kΩ, RG = 4.7 kΩ) and two
antiparallel diodes across RF, with the engine's default diode (IS = 1e-14, N = 1)
at 27 °C. With an ideal op-amp, V− = IN, so the current IN/RG flows from OUT
through RF and the diodes. The port voltage v = OUT − IN solves
v/RF + 2·IS·sinh(v/V_T) = IN/RG, with 6 damped Newton steps started from the
previous sample. It compiles with `faust`. Measured with `faustprobe` at 48 kHz:

| input peak | Faust output peak | value written in the example's text |
| :--- | :--- | :--- |
| 0.3 V | 0.881 V | 0.88 V |
| 0.1 V | 0.648 V | 0.65 V |
| 0.02 V | 0.436 V | 0.44 V |

This is the simplest case: the circuit has no capacitor, so the model has no
state. The comparison is against the numbers in the example's own text, which
BetterSPICE computed. `bspice` was not built here, so no new simulation was run.

## 9. Limits

- **Not exportable**: logic, `ctrl` (Rhai scripts), `fsm`, the 555 and other
  event-driven parts, `adc` and `dac`, switching circuits (the class-D stages switch
  at 100 kHz and would need rates in the MHz), vendor subcircuits run in ngspice,
  and PSpice-encrypted models. A vendor subcircuit's live-view equivalent
  (`p.equiv`) is made of engine parts and could be exported when those parts are,
  but it is a fit, not the vendor model.
- **Approximations**: junction capacitances frozen at the operating point,
  op-amp slew limiting dropped, temperature and self-heating fixed at `sim.temp`,
  noise sources dropped.
- **Size**: dense matrices cost O(n²) per sample in the number of states plus
  ports. A pedal has about 10 to 30 states. Circuits with many transistors (the
  LM386, a class-AB stage) have many ports. Above a limit, the export refuses with
  a diagnostic.
- **Stiffness**: the trapezoidal rule is not L-stable, so poles far above Nyquist
  ring at Nyquist. The engine has the same issue and guards against it
  (`TrapRing`, `crates/bs-engine/src/analysis.rs:1110`). Remedies: ideal op-amps,
  dropping tiny parasitic capacitances with a note, or backward Euler for those
  states.
- **Tubes**: the engine has no native tube model. Tube part names are vendor
  subcircuits (`devices/subckt.rs:101`). A Koren triode writer could be added
  later, with `tubes.lib` as a reference.

## 10. Plan

Sizes are relative: S is small, M medium, L large.

| phase | work | done when | size |
| :--- | :--- | :--- | :--- |
| 0. Groundwork | `FaustOpts`; choosing inputs, outputs and controls from the `.bsc` (`sim.ac.source` or else the sine sources, probes, pots, `sliders`); identifier sanitizing; the `left` list; the `docs/FAUST_EXPORT.md` contract | `bspice export-faust --list` prints the inputs, outputs and controls of every audio example | S |
| 1. Linear SOS export | `pz` → `fi.tf2s` / `fi.tf1s` cascade; `bspice export-faust --method sos`; verification against `analysis::ac` with `faustprobe --freqresp` | the linear audio examples (Baxandall with fixed pots, Twin-T, pickup, Linkwitz-Riley, crossover, Zobel) export and match | S–M |
| 2. DK core, fixed parameters | splitting the circuit, canonical states, operating-point deviations, matrices, the Faust writer, Newton ports; device writers for the diode and the ideal op-amp, then BJT, JFET and MOSFET; verification against `analysis::tran` | the overdrive stages, the diode limiter, the envelope follower and the JFET buffer pass | L |
| 3. Controls | Woodbury terms for pots and `sliders` parameters, tapers, per-rate tables | the Baxandall with both pots as sliders matches `analysis::ac` at 5 positions of each pot | M |
| 4. In the product | `exportFaust` in WASM, the UI command and dialog, the MCP tool, documentation, README and voice checks | File → Export → Export Faust works in the desktop and web apps | M |
| 5. Extras | oversampling, the `table` and `omega` port solvers, the rail-clipping port, a triode writer, a WDF back end | each one optional, with its own verification | M each |

## References

- D. T. Yeh, *Digital Implementation of Musical Distortion Circuits by Analysis
  and Simulation*, PhD thesis, Stanford University, 2009.
- D. T. Yeh, J. S. Abel, J. O. Smith, "Automated physical modeling of nonlinear
  audio circuits for real-time audio effects, Part I: theoretical development",
  *IEEE Transactions on Audio, Speech, and Language Processing*, 2010.
- D. T. Yeh, J. O. Smith, "Discretization of the '59 Fender Bassman tone stack",
  DAFx 2006 (the basis of Faust's `tonestacks.lib`).
- M. Holters, U. Zölzer, "Physical modelling of a wah-wah effect pedal as a case
  study for application of the nodal DK method to circuits with variable parts",
  DAFx 2011.
- M. Holters, U. Zölzer, "A generalized method for the derivation of non-linear
  state-space models from circuit schematics", EUSIPCO 2015.
- ACME.jl, analog circuit modeling and emulation in Julia, by Martin Holters.
- K. J. Werner, J. O. Smith, J. S. Abel, "Wave digital filter adaptors for
  arbitrary topologies and multiport linear elements", DAFx 2015.
- Faust libraries: `filters.lib` (`fi.tf2s`, `fi.tf1s`), `wdmodels.lib`
  (`wd.omega`, `wd.u_diodeAntiparallel_omega`), `linearalgebra.lib`
  (`la.inverse`), `tonestacks.lib`, `tubes.lib`.
