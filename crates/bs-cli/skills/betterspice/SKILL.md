---
name: betterspice
description: Build, simulate and measure electronic circuits with BetterSPICE through this MCP server's tools. Use it whenever the user asks to draw, simulate, check, measure, tolerance-test or explain a circuit in BetterSPICE (a .bsc file, the BetterSPICE window, a filter, amplifier, power supply, oscillator), and before your first BetterSPICE tool call of a task. Covers the rules for the user's open window, headless runs, the .bsc circuit model, pin order, and tested steps from an empty circuit to measured numbers.
---

# BetterSPICE

BetterSPICE is a circuit simulator: a desktop app (and web app) where wires show voltage and current live while you
draw, an accurate solver for transient, AC, DC, noise and pole-zero analyses, and this MCP server (`bspice mcp`). The
tools here are the same ones the app's own agent interface has; full reference: `docs/AGENT_API.md` in the BetterSPICE
source, the tool descriptions, and the files under `references/` of this skill.

## Rules

1. **The user's window is theirs.** When the BetterSPICE app is running, every tool acts on the circuit in the user's
   window (results say `mode: "app"`) and the user sees each change. Work there only when the user wants to watch.
   A new circuit opens in a new tab (`open_circuit` with `json`); never load over or edit the user's own circuit
   unless they asked for that change.
2. **Scripts and tests run headless.** When you start `bspice mcp` yourself (a script, a test, a batch job), start it
   with the environment variable `BSPICE_PORT=1` (a port nothing listens on) or `BSPICE_HEADLESS=1`. Then nothing
   reaches the user's window: tools work on files (results say `mode: "headless"`). A result that says it ran headless
   although the app is open names the reason: tell the user, do not carry on silently.
3. **If a tool says it cannot reach the BetterSPICE window, stop** and tell the user what it says.
4. **Numbers come from a simulation, with units, and say which analysis made them** (op, tran, ac, ...). Check them
   against a hand calculation where one exists (an RC corner is 1 / (2 pi R C)). If BetterSPICE and ngspice disagree,
   `verify_circuit` shows both: find out which is right instead of picking one.
5. **Anything the user will look at is a real schematic, drawn first time.** See "Drawing for the user" below. A
   sketch tied together with net labels is only for a quick run nobody sees (`open_circuit` with
   `purpose: "scratch"`), or when the user explicitly asks for a label drawing (then pass `justify` saying so).
6. Errors and diagnostics are full sentences with a fix. Read `get_diags` after each stage and fix what it reports
   before going on. Look at every `screenshot` before you describe it.

## Drawing for the user

The circuit in the user's window, and every file you save or open for them, must read like a schematic an engineer
drew. The server checks every drawing call against these rules and refuses a call that breaks one, naming the parts,
the points and the fix (error -32013). Fix it and call again. `justify: "<why>"` lets a call through only when it
really must be drawn that way, and the reason is stored in the circuit.

- **Real symbols.** Place parts by type (`add_part` / an `add` op with `at` and `rot`, no `symbol` key) or as library
  parts (`parts_list`, `place_part`). Never make up a symbol or a box: `create_symbol` and custom symbols are refused
  unless no library symbol fits.
- **Real parts where they fit.** A generic transistor, op-amp, diode or 555 gets a hint naming catalog parts; set
  `p.modelId` to one of them (for example a 2N3904 for a small npn). Tell the user which parts stayed generic.
- **Wires, not net-label ties.** Connect neighbouring parts with `wire` ops between their pins. Labels are for long runs
  across the sheet, buses, and supply rails and ground (VCC, +5V, GND, a net driven by a DC source). Refused: two
  labels of one net close enough to wire (LABEL_TIE), and a circuit whose signals are joined more by labels than by
  wires (LABEL_ROUTED), however far apart the parts are. Use a `gnd` part, not a GND label, wherever you can.
- **No shorts, nothing through a part.** Refused: two net names on one net, a part with every pin on one net, a wire
  through a part body or over a pin it does not end at, a wire end on the middle of another wire, overlapping wires
  or bodies, pins that fit no orientation of the symbol (drawn as a dashed box).
- **Complete.** Dangling wire ends and open pins are listed as `drawingTodo` while you build and refused at
  `save_circuit` / `open_circuit`.
- **Layout like a real schematic.** Signal flow left to right, supplies at the top, ground at the bottom, series parts
  in a row, readable gaps (at least 1 grid unit between bodies), few crossings. Two-pin parts are 4 grid units pin to
  pin. Place with `at` and `rot`, read the real pin points back with `get_circuit`, then wire to exactly those points.
  More in `references/drawing.md`.
- Before you show or save: `check_drawing` must say `ok: true`, and look at a `screenshot`.

## The circuit model (read before building)

- A circuit is a `.bsc` file: JSON `{bsc: 1, name, parts: [], wires: [], labels: [], probes: []}` plus optional
  `sim`, `measurements`, `power`, `sheets`.
- Coordinates are integer **grid units**. Each part lists its pin points in a fixed order per type:
  `res`, `cap`, `ind`: a, b. `vdc`, `vsin`, `vpulse`: +, -. `diode`, `led`: anode, cathode. `npn`, `pnp`: c, b, e.
  `nmos`, `pmos`: d, g, s. `opamp`: in+, in-, out (and v+, v- for the 5-pin variant). `gnd`: one pin.
  Every other type: `references/circuits.md`, and `docs/DEVICES.md` in the BetterSPICE source for all of them.
- **Connectivity is geometry.** Pins and wire ends on the same grid point are one net. Wires join only at their ends
  (a T-junction splits the wire). Net labels with the same name are one net. A `gnd` part is net 0.
- Parameters are plain SI numbers in `p`: `{"r": 1000}`, `{"c": 1e-7}`, `{"amp": 1, "freq": 1000}`. Defaults matter:
  `vsin` is 5 V amplitude at 50 Hz, `vdc` 5 V.
- Signals: put a net label on every net you want to read (`{"op": "label", "name": "OUT", "at": [x, y]}`) and it is
  `V(OUT)`. An unlabelled net is `V(N@x,y)`. Part currents are `I(R1)`.

## From nothing to measured numbers

1. `get_circuit` (what is open) or start a new one: `open_circuit` with
   `json: {"bsc": 1, "name": "RC low-pass", "parts": [], "wires": [], "labels": [], "probes": []}`.
2. Build with one `apply` per stage (one undo step each). Exact `pins` avoid guessing symbol geometry. An RC low-pass,
   1 kOhm and 100 nF, driven by a 1 V sine:

   ```json
   {"ops": [
     {"op": "add", "part": {"type": "vsin", "id": "V1", "pins": [[0, 0], [0, 4]], "p": {"amp": 1, "freq": 1000}}},
     {"op": "add", "part": {"type": "res", "id": "R1", "pins": [[0, 0], [8, 0]], "p": {"r": 1000}}},
     {"op": "add", "part": {"type": "cap", "id": "C1", "pins": [[8, 0], [8, 4]], "p": {"c": 1e-7}}},
     {"op": "add", "part": {"type": "gnd", "id": "G1", "pins": [[0, 4]]}},
     {"op": "wire", "a": [0, 4], "b": [8, 4]},
     {"op": "label", "name": "IN", "at": [0, 0]},
     {"op": "label", "name": "OUT", "at": [8, 0]}
   ]}
   ```

   Or `add_part` with `at` (and `rot` in quarter turns) to let the editor place the symbol; then read the pins back
   with `get_circuit` before wiring to them.
3. `get_diags`: no errors before you simulate.
4. `simulate`: `{"analysis": "op"}` for the DC point, `{"analysis": "tran", "stop": 0.005, "maxStep": 1e-6}`,
   `{"analysis": "ac", "source": "V1", "fStart": 10, "fStop": 1e6, "ptsPerDec": 50}`. It returns a summary per signal
   (final, min, max, mean, rms, pp).
5. `measure` with named checks on the last result, with optional limits for PASS / FAIL:
   `{"measurements": [{"name": "fc", "kind": "bw3db", "signal": "V(OUT)"}]}` on an AC result (the RC above gives
   1 / (2 pi 1 kOhm 100 nF) = 1.59 kHz), or `{"name": "vpp", "kind": "pp", "signal": "V(OUT)"}` on a transient.
   Kinds and the other analyses: `references/analysis.md`.
6. `get_waveform` for samples (`maxPoints` keeps it small), `screenshot` to see the schematic, `save_circuit` with a
   `path` to keep it. In the app: `run_live` and `show_trace` let the user watch it working.

## Good to know

- `list_examples` / `open_example`: a few hundred working circuits; starting from one is often quickest.
- Vendor models: `list_parts`, `parts_get`, `model_info` (key figures of a SPICE model and where each number comes
  from), `place_part` (needs the app).
- `verify_circuit` runs the open circuit in BetterSPICE and in ngspice and compares them; `tolerance` runs Monte Carlo
  or worst case; `get_report` writes an HTML report; `export_faust` writes an audio circuit as a Faust program
  (`.dsp`): `sos` for the small-signal response, `dk` for the nonlinear circuit with its pots as live sliders
  (`opamps: "rails"` clips the op-amps, `solver` and `oversample` trade speed and aliasing), `wdf` for a
  `wdmodels.lib` tree of a series-parallel circuit with one diode port.
