//! `bspice mcp`: Model Context Protocol server over stdio (newline-delimited JSON-RPC 2.0).
//!
//! Every tool mirrors a control-API method (docs/AGENT_API.md). When the BetterSPICE app (or the
//! `bspice serve` relay with a browser tab) is reachable on 127.0.0.1:47800, calls are forwarded so the
//! user sees every change live; otherwise the server edits `.bsc` files and runs the engine headlessly.
use crate::diag::DiagJson;
use crate::hub::{self, DEFAULT_PORT};
use base64::Engine as _;
use serde_json::{json, Value};
use std::io::{BufRead, ErrorKind, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::{Duration, Instant};
use tungstenite::{stream::MaybeTlsStream, Message, WebSocket};

const PROTOCOL: &str = "2025-06-18";

fn tool(name: &str, desc: &str, props: Value, required: &[&str]) -> Value {
    json!({ "name": name, "description": desc, "inputSchema": { "type": "object", "properties": props, "required": required } })
}

fn pt_schema(desc: &str) -> Value {
    json!({ "type": "array", "items": { "type": "integer" }, "minItems": 2, "maxItems": 2, "description": desc })
}

fn measurements_schema() -> Value {
    json!({"type": "array", "description": "Measurement definitions. Each: name, kind, signal (a series name such as V(OUT)), and per kind signal2, from, to, at, band, low, high, level, edge, min, max.", "items": {"type": "object", "properties": {"name": {"type": "string"}, "kind": {"type": "string"}, "signal": {"type": "string"}, "signal2": {"type": "string"}, "from": {"type": "number"}, "to": {"type": "number"}, "at": {"type": "number"}, "band": {"type": "number"}, "low": {"type": "number"}, "high": {"type": "number"}, "level": {"type": "number"}, "edge": {"type": "string"}, "min": {"type": "number"}, "max": {"type": "number"}}, "required": ["name", "kind"]}})
}

fn ids_schema() -> Value {
    json!({ "type": "array", "items": { "type": "string" }, "description": "Element ids: part ids (R1), wires w:x1,y1,x2,y2, labels l:name@x,y, probes p:label." })
}

pub fn tools() -> Vec<Value> {
    crate::drawing::with_gate(vec![
        tool("open_circuit", "Open a .bsc circuit file, or pass `json` with a document ({bsc:1, name, parts:[], wires:[], labels:[], probes:[]} starts a new circuit). In the app it opens in a new tab: the empty start circuit is replaced, the user's work never is (`newTab` forces either).", json!({"path": {"type": "string"}, "json": {"type": ["object", "string"]}, "newTab": {"type": "boolean"}}), &[]),
        tool("get_circuit", "The open circuit: parts with pins, wires and labels with their ids, probes, sim settings, and the modules (sheet boxes: id, place, size, every pin with its side, point and direction in/out/io, what is inside).", json!({}), &[]),
        tool("save_circuit", "Save the open circuit (to `path`, or its current file).", json!({"path": {"type": "string"}}), &[]),
        tool(
            "apply",
            "Apply a batch of document ops as one undo step. Ops: {op:'add',part}, {op:'wire',a,b}, {op:'move',ids,dx,dy}, {op:'rotate',ids}, {op:'mirror',ids}, {op:'set',id,key,value}, {op:'del',ids}, {op:'bypass',ids,mode:'open'|'short'|null} (leaves parts out of the simulation without deleting them: open as if not fitted, short as a wire between the two pins of a two-pin part, null puts them back; get_circuit shows each part's bypass), {op:'label',name,at}, {op:'probe',probe:{label,kind:'v'|'i'|'vd',at?,part?,pin?,quantity?:'v'|'i'|'vi'}} (quantity 'vi' shows the voltage at `at` and the current of two-pin `part` as one probe; get_circuit lists each probe's quantity; `pin` is the index, in docs/DEVICES.md order, of the pin of a multi-pin part whose current an 'i' probe reads, 0 when left out); {op:'doc',key,value} sets name, description, category, sim.<key> or logic (the Logic tab's saved decoders: {decoders:[...]}, docs/ARCHITECTURE.md); {op:'pindir',sheet:'S1',pin:'IN1',dir:'in'|'out'|'io'|null} sets a module pin's direction (also headless; 'S1/S2' for a module inside one); modules (sheet boxes) with the app open: {op:'subcircuit',ids,name,pins?:[{net,name,dir:'in'|'out'|'io',side:'l'|'r'|'t'|'b'}]} and {op:'modpins',sheet:'S1',pins:[{from?,name,dir?,side?,tie?:[x,y]}]} (the whole pin list: add, remove, rename, direction, side, tie to a net inside). A pin's dir is a label for drawing, sorting and monitoring; it never changes the solved circuit. Grid units; pins in docs/DEVICES.md order.",
            json!({"ops": {"type": "array", "items": {"type": "object"}}}),
            &["ops"],
        ),
        tool(
            "add_part",
            "Add a part. `type` from docs/DEVICES.md (res, cap, vdc, npn, opamp, ...). Give `at` (+ `rot` quarter turns) to let the editor place the symbol, or explicit `pins`.",
            json!({"type": {"type": "string"}, "id": {"type": "string"}, "at": pt_schema("grid point"), "rot": {"type": "integer"}, "mirror": {"type": "boolean"}, "variant": {"type": "string"}, "pins": {"type": "array", "items": pt_schema("pin")}, "p": {"type": "object", "description": "parameters in SI units"}}),
            &["type"],
        ),
        tool("add_wire", "Add a wire from a to b (grid points). In the app it joins only its two ends: a bent wire is routed around other nets' pins, never through them (`avoid: false` for the plain one-bend L, `via` 'hv' or 'vh').", json!({"a": pt_schema("start"), "b": pt_schema("end"), "via": {"type": "string", "enum": ["hv", "vh"]}, "avoid": {"type": "boolean"}}), &["a", "b"]),
        tool("set_param", "Set a part parameter (SI units), or `variant`, `id` (rename), `pins`.", json!({"id": {"type": "string"}, "key": {"type": "string"}, "value": {}}), &["id", "key", "value"]),
        tool("delete", "Delete elements by id.", json!({"ids": ids_schema()}), &["ids"]),
        tool("move", "Move elements by (dx, dy) grid units. Attached wires follow.", json!({"ids": ids_schema(), "dx": {"type": "integer"}, "dy": {"type": "integer"}}), &["ids"]),
        tool("select", "Select elements in the user's view (app only).", json!({"ids": ids_schema()}), &["ids"]),
        tool("view_focus", "Pan/zoom the user's view to parts (`ids`) or grid `points` (app only).", json!({"ids": ids_schema(), "points": {"type": "array", "items": pt_schema("point")}}), &[]),
        tool("view_set", "Set zoom (1 = 20 px per grid unit) and center (grid) of the user's view (app only).", json!({"zoom": {"type": "number"}, "center": pt_schema("center")}), &[]),
        tool("open_panel", "Open a panel: inspector, diagnostics, activity, library, scope, bode, fft (app only).", json!({"name": {"type": "string"}}), &["name"]),
        tool("set_mode", "View mode: schematic, analysis or split (app only).", json!({"mode": {"type": "string", "enum": ["schematic", "analysis", "split"]}}), &["mode"]),
        tool("show_trace", "Show a probe's trace in the scope (app only).", json!({"probe": {"type": "string"}}), &["probe"]),
        tool("annotate", "Pin a note on the canvas at a grid point (app only).", json!({"at": pt_schema("grid point"), "text": {"type": "string"}}), &["at", "text"]),
        tool("run_live", "Start (resume) the live simulation (app only).", json!({"speed": {"type": "number", "description": "simulated seconds per wall second"}}), &[]),
        tool("pause", "Pause the live simulation (app only).", json!({}), &[]),
        tool(
            "simulate",
            "Run an analysis on the open circuit: op, tran {stop, maxStep}, ac {source, fStart, fStop, ptsPerDec}, dc {source, start, stop, step}, noise {out, source, fStart, fStop, ptsPerDec} (output noise density at the net `out`, input-referred noise, each part's share, rms totals over the sweep), pz {out, source} (poles and zeros of V(out)/source in rad/s with Hz and Q), loopgain {at, fStart, fStop, ptsPerDec} (loop gain T(f) of a feedback loop broken at `at` by double injection: crossover, phase margin, gain margin). Numbers may be SI strings ('10m'). tran {predictor: true}: the Newton predictor (off by default), faster, results differ slightly from the exact run. Returns a summary; use get_waveform / get_measurements for data.",
            json!({"analysis": {"type": "string", "enum": ["op", "tran", "ac", "dc", "noise", "pz", "loopgain"]}, "stop": {}, "maxStep": {}, "predictor": {"type": "boolean", "description": "tran: start each step's Newton solve from a point extrapolated from the last two steps (off by default)"}, "source": {"type": "string"}, "out": {"type": "string", "description": "noise / pz: the output net, e.g. OUT or V(OUT,REF)"}, "at": {"type": "string", "description": "loopgain: the break point in the loop: a 0 V source in series (VINJ), a pin (U1.in-), a net joining two pins, or wire:x,y"}, "fStart": {}, "fStop": {}, "ptsPerDec": {}, "start": {}, "step": {}, "maxMemory": {"description": "headless tran: the memory limit in bytes, a number or text with k, meg, G or T ('8G', '500meg', a bare 'm' is refused). Default 80 % of the free memory. A run estimated over it is refused, one that grows past it is stopped (every step is kept)"}, "timeout": {"description": "headless tran: stop the run after this many seconds (a number, or text with s, min or h: '90s', '5min', '2h'. A bare 'm' is refused, it is milli in SPICE values)"}, "probes": {"type": "array", "items": {"type": "string"}, "description": "headless tran: keep only these signals (V(OUT), I(L1)), every step of them"}}),
            &["analysis"],
        ),
        tool(
            "tolerance",
            "Tolerance analysis of the open circuit: repeat an analysis with the part values varied inside their tolerances. mode mc (Monte Carlo, `runs` runs, reproducible `seed`) or worst (every part at its extremes: all corners up to 8 parts, else sensitivity-ordered corners). Parts: p.tol in percent and p.tolDist gauss (3-sigma, default) or uniform. Resistors default to 1 %, capacitors 10 %, inductors 20 %, other parts are exact unless they set tol. Returns per measurement the nominal value, mean, sigma, min, max, yield against its min/max limits, the overall yield and a sensitivity share per part. Measurements come from `measurements` or the circuit's saved ones.",
            json!({"analysis": {"type": "string", "enum": ["op", "tran", "ac", "dc"], "description": "the analysis to repeat, default tran"}, "mode": {"type": "string", "enum": ["mc", "worst"]}, "runs": {"type": "integer", "description": "Monte Carlo runs, 1 to 20000, default 200"}, "seed": {"type": "integer", "description": "default 1"}, "measurements": measurements_schema(), "metric": {"type": "string", "description": "name of the measurement that orders the worst-case corners, default the first"}, "stop": {}, "maxStep": {}, "source": {"type": "string"}, "fStart": {}, "fStop": {}, "ptsPerDec": {}, "start": {}, "step": {}}),
            &[],
        ),
        tool(
            "temp_sweep",
            "Run an analysis of the open circuit once per circuit temperature (degC), or once per corner of supply value and temperature: op, tran, ac, dc or noise, with that analysis' own arguments (stop, maxStep, source, fStart, fStop, ptsPerDec, start, step, out). `temps`: a list [-40, 25, 85] or text \"-40, 25, 85\" or \"-40 to 125 step 25\" (default -40, 25, 85; at most 12 runs). `corners`: {supply: 'VIN', values: [10.8, 12, 13.2]} crosses the supply values with the temperatures (values left out: the source's value and 10 % either side; supply left out: the first DC source). Every part whose model depends on temperature runs at it (diodes, transistors, resistors with tc1/tc2, references, regulators, thermistors); vendor models run in ngspice at .temp. The runs go side by side on the Threads setting. Returns each run's label ('85 °C', 'VIN 10.8 V, -40 °C'), temperature, supply, summary and named measurements (`measurements`, or the circuit's saved ones), one table per run. Afterwards get_waveform reads every signal once per run ('V(OUT) · 85 °C'). In the app the run shows as a parameter step in the Analysis view, curves overlaid in one colour shade per run.",
            json!({"analysis": {"type": "string", "enum": ["op", "tran", "ac", "dc", "noise"], "description": "default tran"}, "temps": {"description": "list of degC or text: '-40, 25, 85' or '-40 to 125 step 25'"}, "corners": {"type": "object", "properties": {"supply": {"type": "string"}, "values": {}}, "description": "supply id and its min, nominal, max"}, "measurements": measurements_schema(), "stop": {}, "maxStep": {}, "source": {"type": "string"}, "out": {"type": "string", "description": "noise: the output net, e.g. OUT or V(OUT,REF)"}, "fStart": {}, "fStop": {}, "ptsPerDec": {}, "start": {}, "step": {}}),
            &[],
        ),
        tool(
            "measure",
            "Evaluate named measurements with optional pass/fail limits on the last simulate result: rise, fall, overshoot, settling, ripple, delay, freq, duty, min, max, mean, rms, pp, final, at, efficiency, and for an AC result gain, phase, bw3db, ugf, phase_margin, gain_margin. Uses `measurements` or the ones saved in the circuit (`save: true` stores the given ones as the circuit's `measurements`). Returns results [{name, kind, value, unit, pass, min, max, note}] and allPass.",
            json!({"measurements": measurements_schema(), "save": {"type": "boolean"}}),
            &[],
        ),
        tool("get_measurements", "Min, max, mean, RMS, peak-peak and final value of each signal of the last run (or the live probes in the app).", json!({"names": {"type": "array", "items": {"type": "string"}}}), &[]),
        tool(
            "get_energy",
            "Where the power of the live simulation goes (the app's Energy view): input from the sources, output in the loads, losses, rate of change of stored energy, the residual (zero when every pin current is accounted for), efficiency, and per part the power it takes (negative: it gives), its loss and its stored energy. `mode` average (default, over `windowMs`, 800 ms) or instant. Name the load resistor RL or set its parameter `load` to true to get an efficiency. `measurable` false (with `reason`, no figures) means the average cannot be trusted at this timebase: slow it or use `mode` instant. App only.",
            json!({"mode": {"type": "string", "enum": ["average", "instant"]}, "windowMs": {"type": "integer", "minimum": 0, "maximum": 5000}, "limit": {"type": "integer", "minimum": 1, "maximum": 500}}),
            &[],
        ),
        tool("get_waveform", "Samples of one signal of the last run, e.g. V(OUT) or I(R1), or a probe by its own name or its automatic one (\"Output ripple\", \"V OUT\"), decimated to maxPoints.", json!({"name": {"type": "string"}, "maxPoints": {"type": "integer"}, "from": {"type": "number"}, "to": {"type": "number"}}), &["name"]),
        tool("get_diags", "Diagnostics (errors and warnings) for the open circuit, each with code, message, fix and the parts/points involved. Includes the rating and stress warnings (W_OVER_POWER, W_OVER_VOLTAGE, W_OVER_CURRENT, W_DIODE_ACROSS_SOURCE) and the convergence doctor's note (W_CONVERGENCE_AIDS, with `apply`, the setup change that fixes it).", json!({}), &[]),
        tool("screenshot", "PNG of the schematic: the user's exact pixels when the app is running, else a headless render.", json!({}), &[]),
        tool("list_parts", "Parts in the library (.bspart): mpn, manufacturer, kind, description. Optional text query.", json!({"query": {"type": "string"}}), &[]),
        tool(
            "create_part",
            "Define a custom part. `bspart` (docs/BSPART.md, may carry a `symbol` section): stored in the document (partDefs) and saved to the user parts library (%APPDATA%/BetterSPICE/parts), ready for place_part. Legacy form: `path` + `part` writes a .bspart file.",
            json!({"bspart": {"type": "object"}, "replace": {"type": "boolean"}, "path": {"type": "string"}, "part": {"type": "object"}}),
            &[],
        ),
        tool(
            "create_symbol",
            "Define a custom schematic symbol (docs/SYMBOL_FORMAT.md: id, pins [{name, number, at, side, role}], body, graphics). Stored in the document (symbols) and the user library. A part uses it with part.symbol + symPins, or through a bspart's symbol section.",
            json!({"symbol": {"type": "object"}, "replace": {"type": "boolean"}}),
            &["symbol"],
        ),
        tool(
            "place_part",
            "Place a library / user / document part by part number or file name (`partRef`) at grid point `at`, with `rot` quarter turns (or 90/180/270), `mirror`, optional `id` and parameter overrides `p`. Its custom symbol and definition travel with the document. Needs the app (symbol geometry lives in the editor).",
            json!({"partRef": {"type": "string"}, "at": pt_schema("grid point"), "rot": {"type": "integer"}, "mirror": {"type": "boolean"}, "id": {"type": "string"}, "p": {"type": "object"}}),
            &["partRef"],
        ),
        tool("parts_list", "User parts library + parts/library (.bspart and .bssym): id, kind, source (user / library), file, name, type, symbol. `query` filters, `kind`: part (default), symbol or all.", json!({"query": {"type": "string"}, "kind": {"type": "string", "enum": ["part", "symbol", "all"]}, "source": {"type": "string", "enum": ["user", "library"]}}), &[]),
        tool("parts_get", "One library item with its full .bspart / .bssym data, by id (user:<file>, lib:<file>), file name or part number.", json!({"id": {"type": "string"}}), &["id"]),
        tool("model_info", "Key figures of a vendor SPICE model, each marked with where the number comes from (bench: measured on the model by BetterSPICE's test circuits and stored with the catalog; fit; card: a model-card parameter; datasheet: the maker's figure, shown beside the model's own). Op-amp: gain-bandwidth, slew rate, open-loop gain, offset, supply current, swing to each rail, phase margin. Regulator: output, dropout, quiescent current, regulation. MOSFET: Vth, Rds(on). BJT: hFE, Vce(sat). Diode and Zener: Vf, leakage, breakdown. Comparator, reference, JFET, timer and logic too. `id` is a catalog model id (a part's `modelId` in get_circuit) or a part number; `kind` narrows a part number. Reads the catalog, so it works without the app. Each model has `lines` (one text line per figure), `keyFigures.figures` (value in SI units, text, unit, source, condition, sheet) and `notMeasured`.", json!({"id": {"type": "string", "description": "catalog model id or part number"}, "kind": {"type": "string"}, "part": {"type": "string", "description": "app only: id of a part in the open circuit instead of `id`"}, "measure": {"type": "boolean", "description": "app only: run the bench now when the catalog stores no result (can take a minute)"}}), &[]),
        tool("symbols_list", "Custom symbols: in the open document, the user library and parts/library. `builtin: true` adds the built-in device symbols (app).", json!({"builtin": {"type": "boolean"}}), &[]),
        tool(
            "list_examples",
            "Example circuits (path, file, name, category, description). Filter with `query` (words in the name, category or description) and / or `category`, and page with `offset` / `limit`.",
            json!({"query": {"type": "string"}, "category": {"type": "string"}, "offset": {"type": "integer", "minimum": 0}, "limit": {"type": "integer", "minimum": 1}}),
            &[],
        ),
        tool("open_example", "Open an example circuit by `path` (from list_examples), file name (rc_lowpass.bsc) or name.", json!({"path": {"type": "string"}, "name": {"type": "string"}, "newTab": {"type": "boolean"}}), &[]),
        tool(
            "import_file",
            "Import a KiCad (.kicad_sch / .kicad_pro / .zip), EasyEDA Pro (.epro / .epro2 / .eprj), LTspice (.asc) or Multisim (.ms11 to .ms14) schematic, or a SPICE netlist (.cir / .net / .sp), and open it. `path` on disk (or `name` + `base64`). Returns the import report (matched / unmatched parts, warnings) and diags.",
            json!({"path": {"type": "string"}, "name": {"type": "string"}, "base64": {"type": "string"}, "flat": {"type": "boolean"}, "addSupplies": {"type": "boolean"}, "open": {"type": "boolean"}, "newTab": {"type": "boolean"}}),
            &[],
        ),
        tool(
            "run_analysis",
            "Run op / tran {stop, maxStep, start} / ac {source, fStart, fStop, ptsPerDec, out} / dc {source, start, stop, step} / noise {out, source, fStart, fStop, ptsPerDec} / pz {out, source} / loopgain {at, fStart, fStop, ptsPerDec} in the Analysis view the user sees (plots, cursors, the noise density with each part's share, the s-plane, the loop-gain Bode plot with its margins). Returns measurements like simulate (noise: totals and the largest shares, pz: the roots, loopgain: crossover and margins). Headless: same as simulate.",
            json!({"analysis": {"type": "string", "enum": ["op", "tran", "ac", "dc", "noise", "pz", "loopgain"]}, "stop": {}, "maxStep": {}, "start": {}, "source": {"type": "string"}, "fStart": {}, "fStop": {}, "ptsPerDec": {}, "step": {}, "out": {"type": "string", "description": "ac: also plot this net. noise and pz: the output net, e.g. OUT or V(OUT,REF)"}, "at": {"type": "string", "description": "loopgain: the break point (VINJ, U1.in-, a net joining two pins, wire:x,y)"}, "all": {"type": "boolean", "description": "true: return every signal of the run, probed or not"}}),
            &["analysis"],
        ),
        tool(
            "get_report",
            "Build the circuit report as one self-contained HTML file that prints cleanly to PDF, written to `out` (default: next to the circuit, or the temp folder). Sections, in page order: summary (named measurements with PASS or FAIL, verdicts for measurements, tolerance yield, overstress and convergence), parts (schematic, part list with values, tolerances, models and ratings, operating point against ratings), tran (plots, statistics, named measurements), ac (Bode with -3 dB points, phase and gain margin of a loop gain, gain at chosen frequencies), dc (operating point tables, DC sweep), step (overlaid curves, measurements per step), tol (cloud, histograms, yield, sensitivity, statistics, seed), spectrum (FFT with window, harmonics, THD, SNR, SINAD, SFDR), diagnostics (every warning with its fix, the convergence doctor's notes, integration method and settings) and appendix (SPICE netlist, simulation settings, verification status of the models). `sections` picks some of them. An analysis is included when the circuit file has a setup for it (sim.simulate, sim.ac, sim.dc, sim.step, sim.tol, sim.fft) or when `runMissing` is true, which runs it with defaults. Returns its path and the report as text.",
            json!({"out": {"type": "string"}, "sections": {"type": "array", "items": {"type": "string", "enum": ["summary", "parts", "tran", "ac", "dc", "step", "tol", "spectrum", "diagnostics", "appendix"]}, "description": "sections to include, default all"}, "runMissing": {"type": "boolean", "description": "also run the analyses the circuit has no setup for, with default settings"}, "theme": {"type": "string", "enum": ["auto", "dark", "light"], "description": "screen colours, default auto (the viewer's own). Printing always uses paper colours"}, "fftProbe": {"type": "string"}, "fftWindow": {"type": "string", "enum": ["hann", "hamming", "blackman", "blackmanharris", "flattop", "rect"]}, "maxChars": {"type": "integer"}, "html": {"type": "boolean", "description": "true: the result also holds the whole HTML"}}),
            &[],
        ),
        tool(
            "export_faust",
            "Write the open circuit as a Faust program (.dsp, for plugins, the web, embedded targets). Method sos: the small-signal transfer as second-order sections. Method dk: the circuit with the distortion of its diodes, BJTs, JFETs and multipliers, and its pots and resistor sliders as live sliders. Method wdf: a wave digital filter written with wdmodels.lib, for series-parallel circuits at rest with one input source and at most one diode port. Options as `bspice export-faust` (docs/FAUST_EXPORT.md): `source` and `outputs` (default: the AC source or the sine sources, the voltage probes), `method` (auto, sos, dk, wdf), `sr` (dk sample rates), `iters` (dk Newton iterations), `controls` (dk live controls, part ids, or \"none\"), `oversample` (dk: K sub-steps per sample between an interpolation and a decimation filter, against aliasing in clippers, latency 24 samples), `opamps` (dk: \"linear\" keeps the op-amps' small-signal model, \"rails\" their clipping at the rails), `solver` (dk port solver: \"newton\" from the last sample, \"table\" a table of the port voltage for one port voltage, \"omega\" the Wright omega function for one diode port; both refined by Newton steps), `fmax` (sos). `out` writes the file. Returns `text` (the program), `method`, `notes` (W_FAUST: linearized parts, frozen controls, dropped poles), `controls` (the live sliders) and `out` when written.",
            json!({"source": {"type": "array", "items": {"type": "string"}, "description": "input source ids, in the order of the Faust inputs"}, "outputs": {"type": "array", "items": {"type": "string"}, "description": "output nets (OUT, or OUT,REF for a difference)"}, "method": {"type": "string", "enum": ["auto", "sos", "dk", "wdf"]}, "sr": {"description": "dk sample rates in Hz: a number or a list"}, "iters": {"type": "integer"}, "controls": {"type": "array", "items": {"type": "string"}, "description": "part ids of the dk live controls; [\"none\"] freezes them all"}, "oversample": {"type": "integer", "description": "dk oversampling factor, 1 to 16 (2 to 4 for clippers)"}, "opamps": {"type": "string", "enum": ["linear", "rails"], "description": "dk op-amps: small-signal (linear, the default) or clipping at the rails"}, "solver": {"type": "string", "enum": ["newton", "table", "omega"], "description": "dk port solver: newton (the default), table (one port voltage) or omega (one diode port)"}, "fmax": {}, "out": {"type": "string", "description": "a .dsp path to write"}}),
            &[],
        ),
        tool("verify_circuit", "Run the open circuit in BetterSPICE and in ngspice and compare (op, transient, AC; the .verify.json next to the file, else automatic settings). Per analysis and signal: error, tolerance, pass.", json!({}), &[]),
        tool("get_events", "Events since the last call (what the user did in the app: circuit.changed with ops, selection.changed, view.changed, sim.state, sim.diags). Empty in headless mode.", json!({}), &[]),
    ])
}

/// What `run_analysis` takes. Anything else is an error: the analysis is named by `analysis`, and a call that said
/// `kind: "ac"` used to run the default analysis without a word.
const RUN_ANALYSIS_ARGS: &[&str] = &["analysis", "all", "stop", "maxStep", "start", "step", "source", "fStart", "fStop", "ptsPerDec", "out", "output", "at", "author"];

fn check_run_analysis_args(a: &Value) -> Result<(), hub::RpcError> {
    let Some(o) = a.as_object() else { return Ok(()) };
    for k in o.keys() {
        if !RUN_ANALYSIS_ARGS.contains(&k.as_str()) {
            let hint = if matches!(k.as_str(), "kind" | "type" | "mode" | "analysisType" | "sim") { " The analysis is named by `analysis` (op, tran, ac, dc, noise, pz or loopgain)." } else { "" };
            return Err(tool_err(format!("run_analysis has no parameter `{k}`.{hint} It takes: {}.", RUN_ANALYSIS_ARGS.iter().filter(|x| **x != "author").cloned().collect::<Vec<_>>().join(", "))));
        }
    }
    Ok(())
}

/// Tools that act on the user's view: they need the window and have no headless form.
pub const APP_ONLY: &[&str] = &["select", "view_focus", "view_set", "open_panel", "set_mode", "show_trace", "annotate", "run_live", "pause", "place_part", "get_energy"];

/// Tools the MCP server always computes itself (bs-verify, ngspice), on the app's engine-input document when the
/// app is connected so the result matches what the user sees.
const LOCAL_WITH_DOC: &[&str] = &["get_report", "verify_circuit", "export_faust"];

// ---------------------------------------------------------------- app connection

/// `ws://127.0.0.1:<port>/?token=..&agent=..` with the agent name percent-encoded (a name with `&`, `#`, `%` or a
/// non-ASCII letter used to break the URL, so the connection silently fell back to headless mode).
fn agent_url(port: u16, token: &str, agent: &str) -> String {
    format!("ws://127.0.0.1:{port}/?token={token}&agent={}", hub::pct_encode(agent))
}

struct AppConn {
    ws: WebSocket<MaybeTlsStream<TcpStream>>,
    next: u64,
    events: Vec<Value>,
    /// The hub's `hello` answer (app name, version, author).
    hello: Value,
}

/// BSPICE_HEADLESS=1: work on files only, never on a running app's window (scripts, tests).
fn headless_env() -> bool {
    std::env::var("BSPICE_HEADLESS").as_deref() == Ok("1")
}

/// Error code of an edit refused because the app runs but its window cannot be reached (`bspice app` exit 4).
pub const E_REFUSED: i64 = -32011;
/// Error code of a view tool called without a reachable window (`bspice app` exit 3).
pub const E_APP_ONLY: i64 = -32012;

/// Why the MCP server works headless although something answers on the control-API port.
#[derive(Debug, PartialEq)]
enum ConnectFail {
    /// Nothing listens on the port: the app is not running. Headless is the expected mode, nothing to report.
    NotRunning,
    /// Something listens but the connection failed (no token file, token rejected, not a BetterSPICE server,
    /// no window connected to the relay): the agent would otherwise edit files while the user watches the app.
    Problem(String),
}

impl AppConn {
    fn connect(port: u16, agent: &str) -> Result<AppConn, ConnectFail> {
        let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
        // a refused connect on Windows only fails after its timeout (no RST for a closed localhost port): 300 ms here
        // cost every headless tool call (re-tried every 2 s) that long; a listening port answers in well under 1 ms
        let tcp = TcpStream::connect_timeout(&addr, Duration::from_millis(60)).map_err(|_| ConnectFail::NotRunning)?;
        let token = hub::read_token().ok_or_else(|| {
            ConnectFail::Problem(format!("something listens on 127.0.0.1:{port} but there is no agent token at {} (start the BetterSPICE app once to create it)", hub::token_path().display()))
        })?;
        let _ = tcp.set_nodelay(true);
        let url = agent_url(port, &token, agent);
        let (ws, _) = tungstenite::client(url.as_str(), MaybeTlsStream::Plain(tcp))
            .map_err(|e| ConnectFail::Problem(format!("127.0.0.1:{port} is not a BetterSPICE control API ({e}). Another program may own the port, set BSPICE_PORT")))?;
        let mut c = AppConn { ws, next: 1, events: vec![], hello: Value::Null };
        let hello = c.call("hello", json!({"agent": agent}), Duration::from_secs(3)).map_err(|e| {
            ConnectFail::Problem(format!("BetterSPICE on 127.0.0.1:{port} refused the connection: {} (the token in {} may be stale, restart the app)", e.message, hub::token_path().display()))
        })?;
        c.hello = hello.clone();
        if !hello.get("ui").and_then(|v| v.as_bool()).unwrap_or(false) {
            let app = hello.get("app").and_then(|v| v.as_str()).unwrap_or("BetterSPICE");
            return Err(ConnectFail::Problem(format!("{app} answers on 127.0.0.1:{port} but no window is connected to it (open or reload the BetterSPICE window)")));
        }
        if let Err(e) = c.call("subscribe", json!({"events": ["circuit.changed", "selection.changed", "view.changed", "sim.state", "sim.diags", "file.changed"]}), Duration::from_secs(3)) {
            eprintln!("bspice mcp: event subscription failed ({}). get_events will stay empty", e.message);
        }
        Ok(c)
    }

    fn set_timeout(&mut self, d: Option<Duration>) {
        if let MaybeTlsStream::Plain(s) = self.ws.get_mut() {
            // without the timeout a read blocks for good and the tool call never returns: say so
            if let Err(e) = s.set_read_timeout(d) {
                eprintln!("bspice mcp: cannot set the read timeout on the app connection ({e}). Calls may block");
            }
        }
    }

    fn call(&mut self, method: &str, params: Value, timeout: Duration) -> Result<Value, hub::RpcError> {
        let id = self.next;
        self.next += 1;
        let msg = json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params});
        self.ws.send(Message::text(msg.to_string())).map_err(|e| hub::RpcError::new(hub::E_NO_UI, format!("Lost the connection to BetterSPICE: {e}.")))?;
        let t0 = Instant::now();
        self.set_timeout(Some(Duration::from_millis(100)));
        loop {
            if t0.elapsed() > timeout {
                return Err(hub::RpcError::new(hub::E_TIMEOUT, format!("BetterSPICE did not answer `{method}` within {} s.", timeout.as_secs())));
            }
            match self.ws.read() {
                Ok(Message::Text(t)) => {
                    let Ok(v) = serde_json::from_str::<Value>(&t) else { continue };
                    if v.get("id").and_then(|x| x.as_u64()) == Some(id) {
                        if let Some(e) = v.get("error") {
                            return Err(hub::RpcError::from_value(e));
                        }
                        return Ok(v.get("result").cloned().unwrap_or(Value::Null));
                    }
                    if v.get("method").is_some() && v.get("id").is_none() {
                        if self.events.len() > 2000 {
                            self.events.drain(..1000);
                        }
                        self.events.push(json!({"event": v["method"], "data": v["params"]}));
                    }
                }
                Ok(Message::Close(_)) => return Err(hub::RpcError::new(hub::E_NO_UI, "BetterSPICE closed the connection.")),
                Ok(_) => {}
                Err(tungstenite::Error::Io(e)) if e.kind() == ErrorKind::WouldBlock || e.kind() == ErrorKind::TimedOut => {}
                Err(e) => return Err(hub::RpcError::new(hub::E_NO_UI, format!("Lost the connection to BetterSPICE: {e}."))),
            }
        }
    }

    /// Collect pending events without a request. Err when the connection is gone: a closed window otherwise left
    /// `get_events` answering an empty list in mode "app" for good.
    fn poll_events(&mut self) -> Result<(), String> {
        self.set_timeout(Some(Duration::from_millis(20)));
        for _ in 0..1000 {
            match self.ws.read() {
                Ok(Message::Text(t)) => {
                    if let Ok(v) = serde_json::from_str::<Value>(&t) {
                        if v.get("method").is_some() && v.get("id").is_none() {
                            self.events.push(json!({"event": v["method"], "data": v["params"]}));
                        }
                    }
                }
                Ok(Message::Close(_)) => return Err("BetterSPICE closed the connection".into()),
                Ok(_) => {}
                Err(tungstenite::Error::Io(e)) if e.kind() == ErrorKind::WouldBlock || e.kind() == ErrorKind::TimedOut => break,
                Err(e) => return Err(format!("lost the connection to BetterSPICE: {e}")),
            }
        }
        Ok(())
    }
}

// ---------------------------------------------------------------- headless state

#[derive(Default)]
pub struct Headless {
    pub path: Option<PathBuf>,
    pub doc: Option<Value>,
    pub last: Option<Last>,
    /// The document came from a shipped example: `path` is only used to resolve sheet / model files, edits are
    /// not written back to it (they used to overwrite the example in the repository). `save_circuit` with a
    /// `path` writes a copy and clears this.
    pub no_save: bool,
    /// Opened with `purpose: "scratch"`: a quick run nobody sees, so the drawing gate (drawing.rs) leaves it alone.
    pub scratch: bool,
    /// The file text this session last read or wrote, with its path. An edit is saved only while the file still holds
    /// it: two `bspice mcp` sessions on one file each saved their own copy, and the second silently removed the first
    /// one's edits although both had answered "applied" (HO5; `bspice app --file` takes a lock, D02, a session holds its
    /// document between calls, so a lock alone cannot help).
    pub disk: std::cell::RefCell<Option<(PathBuf, String)>>,
}

/// The last `simulate` result of a headless session: `v` is the result object with each long number column (the time
/// axis, every signal) as a `{"$col": k}` marker (bs_cols) and `cols[k]` its numbers, 8 bytes each. As a plain
/// `serde_json::Value` every number took about 32 and the readers copied them again: a 578-part transient (786 signals,
/// 456 k steps) grew the process to 18 GB and failed to allocate. In `cols` NaN stands for what the plain result had
/// as null (a non-finite number), so every reader answers as it did on the plain result.
#[derive(Debug, Clone, Default)]
pub struct Last {
    pub v: Value,
    pub cols: Vec<Vec<f64>>,
}

impl From<Value> for Last {
    /// A plain result (number arrays, no markers).
    fn from(v: Value) -> Last {
        Last { v, cols: vec![] }
    }
}

impl Last {
    /// `v` with markers into `store` (a `bs_cols::Scope`'s columns). Keeps only the columns `v` names, each under its
    /// own index (the ngspice path leaves the deck's first copies in the store), non-finite numbers as NaN.
    pub fn new(mut v: Value, store: Vec<Vec<f64>>) -> Last {
        let mut store: Vec<Option<Vec<f64>>> = store.into_iter().map(Some).collect();
        let mut cols: Vec<Vec<f64>> = vec![];
        fn walk(v: &mut Value, f: &mut dyn FnMut(usize) -> usize) {
            if let Some(k) = bs_cols::marker_of(v) {
                *v = bs_cols::marker(f(k));
                return;
            }
            match v {
                Value::Array(a) => a.iter_mut().for_each(|x| walk(x, f)),
                Value::Object(m) => m.values_mut().for_each(|x| walk(x, f)),
                _ => {}
            }
        }
        let mut seen: std::collections::HashMap<usize, usize> = Default::default();
        walk(&mut v, &mut |k| {
            // a marker met twice (a copied part of the result) gets its own copy of the column
            let c = match seen.get(&k) {
                Some(&n) => cols[n].clone(),
                None => store.get_mut(k).and_then(|c| c.take()).unwrap_or_default(),
            };
            seen.entry(k).or_insert(cols.len());
            cols.push(c);
            cols.len() - 1
        });
        for c in &mut cols {
            for x in c.iter_mut() {
                if !x.is_finite() {
                    *x = f64::NAN;
                }
            }
            c.shrink_to_fit();
        }
        Last { v, cols }
    }

    /// The numbers of a column: a marker's, or a plain array's (null = NaN).
    fn col<'a>(&'a self, x: Option<&'a Value>) -> std::borrow::Cow<'a, [f64]> {
        if let Some(k) = x.and_then(bs_cols::marker_of) {
            return std::borrow::Cow::Borrowed(self.cols.get(k).map(|c| c.as_slice()).unwrap_or_default());
        }
        std::borrow::Cow::Owned(x.and_then(|v| v.as_array()).map(|a| a.iter().map(|x| x.as_f64().unwrap_or(f64::NAN)).collect()).unwrap_or_default())
    }

    /// The numbers of a column without its missing ones (null in the plain result), as the statistics read them.
    fn present<'a>(&'a self, x: Option<&'a Value>) -> std::borrow::Cow<'a, [f64]> {
        let c = self.col(x);
        if c.iter().any(|v| v.is_nan()) {
            std::borrow::Cow::Owned(c.iter().copied().filter(|v| !v.is_nan()).collect())
        } else {
            c
        }
    }

    /// Points in a column (missing ones counted), None when `x` is not a column.
    fn len(&self, x: Option<&Value>) -> Option<usize> {
        match x.and_then(bs_cols::marker_of) {
            Some(k) => Some(self.cols.get(k).map(|c| c.len()).unwrap_or(0)),
            None => x.and_then(|v| v.as_array()).map(|a| a.len()),
        }
    }
}

fn tool_err(msg: impl Into<String>) -> hub::RpcError {
    hub::RpcError::new(-32010, msg)
}

fn diags_err(d: Vec<DiagJson>) -> hub::RpcError {
    let first = d.iter().find(|x| x.is_error()).or(d.first()).map(|x| format!("{} {}", x.message, x.fix)).unwrap_or_else(|| "Failed.".into());
    hub::RpcError { code: -32010, message: first, data: Some(json!({"diags": d})) }
}

/// Series stats for get_measurements. With the time axis of a transient, the mean and RMS are time-weighted (trapezoids
/// between samples): the engine's steps are uneven, crowded at edges, and a plain mean of the samples reads a 30 % duty
/// square as 4 V instead of 3 V (the report and the Analysis view fixed the same thing).
fn stats(values: &[f64], times: Option<&[f64]>) -> Value {
    if values.is_empty() {
        return json!(null);
    }
    let n = values.len() as f64;
    let (mut mn, mut mx, mut sum, mut sq) = (f64::INFINITY, f64::NEG_INFINITY, 0.0, 0.0);
    for v in values {
        mn = mn.min(*v);
        mx = mx.max(*v);
        sum += v;
        sq += v * v;
    }
    let (mut mean, mut rms) = (sum / n, (sq / n).sqrt());
    if let Some(t) = times.filter(|t| t.len() == values.len() && t.len() > 1) {
        let (mut span, mut ws, mut wq) = (0.0, 0.0, 0.0);
        for k in 1..values.len() {
            let dt = t[k] - t[k - 1];
            if dt > 0.0 && values[k].is_finite() && values[k - 1].is_finite() {
                span += dt;
                ws += dt * (values[k] + values[k - 1]) / 2.0;
                wq += dt * (values[k] * values[k] + values[k - 1] * values[k - 1]) / 2.0;
            }
        }
        if span > 0.0 {
            mean = ws / span;
            rms = (wq / span).sqrt();
        }
    }
    json!({"min": mn, "max": mx, "mean": mean, "rms": rms, "pp": mx - mn, "final": values[values.len() - 1], "points": values.len()})
}

fn decimate(x: &[f64], y: &[f64], max: usize, from: Option<f64>, to: Option<f64>) -> (Vec<f64>, Vec<f64>) {
    let idx: Vec<usize> = (0..y.len()).filter(|&i| x.get(i).map(|t| from.map(|f| *t >= f).unwrap_or(true) && to.map(|e| *t <= e).unwrap_or(true)).unwrap_or(true)).collect();
    // at most `max` samples, the first and the last of the window always among them
    let max = max.max(2);
    let picks: Vec<usize> = if idx.len() <= max {
        idx
    } else {
        let last = idx.len() - 1;
        (0..max).map(|j| idx[j * last / (max - 1)]).collect()
    };
    (picks.iter().map(|&i| x.get(i).copied().unwrap_or(i as f64)).collect(), picks.iter().map(|&i| y[i]).collect())
}

impl Headless {
    fn doc_mut(&mut self) -> Result<&mut Value, hub::RpcError> {
        if self.doc.is_none() {
            self.doc = Some(crate::doc::empty_doc("untitled"));
        }
        Ok(self.doc.as_mut().unwrap())
    }

    fn persist(&self) -> Result<Option<String>, hub::RpcError> {
        let (Some(p), Some(d)) = (&self.path, &self.doc) else { return Ok(None) };
        if self.no_save {
            return Ok(None);
        }
        let text = serde_json::to_string_pretty(d).map_err(|e| tool_err(format!("Cannot serialise the circuit: {e}.")))?;
        if let Some((dp, was)) = self.disk.borrow().as_ref() {
            // a file that is gone or unreadable now is written as before; one with other contents is someone else's save
            // the same file in another spelling counts (RV3-3: open_circuit "t.bsc", then save_circuit with its full path
            // wrote this session's stale copy over another session's edits)
            if (dp == p || crate::fsx::same_file(dp, p)) && crate::fsx::read_text(p).is_ok_and(|now| now != *was) {
                // E_FILE in data.diags, as docs/AGENT_API.md names it (RV3-1: the answer had no code at all)
                return Err(diags_err(vec![DiagJson::error(
                    "E_FILE",
                    format!("{} was changed on disk by another program or agent after this session read it, so this edit was not saved (saving would have removed their changes).", p.display()),
                    "Call open_circuit on the file again, then repeat the edit.",
                )]));
            }
        }
        crate::fsx::write_text(p, &text).map_err(tool_err)?;
        *self.disk.borrow_mut() = Some((p.clone(), text));
        Ok(Some(p.to_string_lossy().to_string()))
    }

    fn apply(&mut self, ops: Vec<Value>) -> Result<Value, hub::RpcError> {
        let backup = self.doc.clone();
        let d = self.doc_mut()?;
        let outs = crate::doc::apply_ops(d, &ops).map_err(tool_err)?;
        let saved = match self.persist() {
            Ok(s) => s,
            Err(e) => {
                // the error says the edit failed, so it must not stay in the document: the agent's retry
                // would otherwise add the part (or move it) a second time
                self.doc = backup;
                return Err(e);
            }
        };
        // the app's shape (docs/AGENT_API.md): {applied: true, summary, added}; `applied` used to be the list of
        // summaries here, which `if (r.applied)`-style checks read as true even for an empty batch
        let steps: Vec<String> = outs.iter().map(|o| o.summary.clone()).collect();
        let summary = if steps.len() > 3 { format!("{} (+{})", steps[..3].join("; "), steps.len() - 3) } else { steps.join("; ") };
        Ok(json!({
            "applied": !steps.is_empty(),
            "summary": if steps.is_empty() { "No change (the ops left the circuit as it was).".to_string() } else { summary },
            "added": outs.iter().flat_map(|o| o.added.clone()).collect::<Vec<_>>(),
            "steps": steps,
            "savedTo": saved,
        }))
    }

    pub fn call(&mut self, name: &str, a: &Value) -> Result<Value, hub::RpcError> {
        let s = |k: &str| a.get(k).and_then(|v| v.as_str()).map(|s| s.to_string());
        match name {
            "open_circuit" => {
                let mut read = None;
                let (mut doc, path) = if let Some(p) = s("path") {
                    let text = crate::fsx::read_text(std::path::Path::new(&p)).map_err(|e| tool_err(format!("{e} Pass an absolute path or one relative to {}.", std::env::current_dir().map(|d| d.display().to_string()).unwrap_or_default())))?;
                    let v: Value = serde_json::from_str(&text).map_err(|e| tool_err(format!("{p} is not valid JSON: {e}.")))?;
                    read = Some((PathBuf::from(&p), text));
                    (v, Some(PathBuf::from(p)))
                } else if let Some(j) = a.get("json") {
                    let v = if let Some(t) = j.as_str() { serde_json::from_str(t).map_err(|e| tool_err(format!("`json` is not valid JSON: {e}.")))? } else { j.clone() };
                    (v, None)
                } else {
                    return Err(tool_err("open_circuit needs `path` (a .bsc file) or `json` (a .bsc document)."));
                };
                crate::doc::normalize(&mut doc).map_err(tool_err)?;
                self.doc = Some(doc);
                self.path = path;
                self.last = None;
                self.no_save = false;
                *self.disk.borrow_mut() = read;
                Ok(json!({"opened": self.path.as_ref().map(|p| p.to_string_lossy().to_string()), "circuit": crate::doc::summary(self.doc.as_ref().unwrap()), "mode": "headless"}))
            }
            "get_circuit" => {
                let d = self.doc_mut()?.clone();
                Ok(json!({"path": self.path.as_ref().map(|p| p.to_string_lossy().to_string()), "circuit": crate::doc::summary(&d), "mode": "headless"}))
            }
            "save_circuit" => {
                // a save to a path that fails (missing folder, read-only file) must not become the document's path:
                // every later edit then failed with the same "Cannot write" although the circuit file was fine
                let (old_path, old_no_save) = (self.path.clone(), self.no_save);
                if let Some(p) = s("path") {
                    self.path = Some(PathBuf::from(p));
                    self.no_save = false;
                }
                if self.path.is_none() || self.no_save {
                    return Err(tool_err("save_circuit needs `path`: this circuit has never been saved (an opened example is an unsaved copy, pass `path` to save it)."));
                }
                self.doc_mut()?;
                match self.persist() {
                    Ok(saved) => Ok(json!({"saved": saved.is_some(), "path": saved, "savedTo": saved})),
                    Err(e) => {
                        self.path = old_path;
                        self.no_save = old_no_save;
                        Err(e)
                    }
                }
            }
            "apply" => {
                let ops = a.get("ops").and_then(|v| v.as_array()).cloned().ok_or_else(|| tool_err("apply needs `ops`: an array of op objects."))?;
                self.apply(ops)
            }
            "add_part" => {
                let mut part = a.clone();
                if let Some(o) = part.as_object_mut() {
                    o.remove("author");
                }
                // a catalog model comes with what placing it in the app gives it (fitted values, pin map, variant, IC box)
                if part.pointer("/p/modelId").is_some() {
                    if let Some(cat) = bs_models::catalog::Catalog::find_default().and_then(|d| bs_models::catalog::Catalog::open(&d).ok()) {
                        crate::placement::complete_part(&mut part, &cat);
                    }
                }
                self.apply(vec![json!({"op": "add", "part": part})])
            }
            "add_wire" => self.apply(vec![json!({"op": "wire", "a": a.get("a"), "b": a.get("b"), "via": a.get("via")})]),
            "set_param" => self.apply(vec![json!({"op": "set", "id": a.get("id"), "key": a.get("key"), "value": a.get("value")})]),
            "delete" => self.apply(vec![json!({"op": "del", "ids": a.get("ids")})]),
            "move" => self.apply(vec![json!({"op": "move", "ids": a.get("ids"), "dx": a.get("dx"), "dy": a.get("dy")})]),
            "simulate" => {
                let analysis = s("analysis").unwrap_or_else(|| "op".into());
                no_parts_refused(self.doc_mut()?)?;
                let d = self.doc_mut()?.to_string();
                // the result's number columns go to a store, not into the Value (see Last)
                let scope = bs_cols::Scope::open();
                let r = if accurate_needed(&d) {
                    let base = self.path.as_ref().and_then(|p| p.parent()).map(|p| p.to_path_buf()).unwrap_or_else(|| std::env::current_dir().unwrap_or_default());
                    // the D03 memory limit on ngspice's transient too (bs_ngspice::budget): stopped once its projected
                    // size passes the limit, E_MEMORY
                    let budget = crate::sim::budget::ngspice_budget(a, crate::sim::budget::MCP_FACTOR).map_err(diags_err)?;
                    // `timeout` on the ngspice run too (HO4): the run is cancelled when it is up, and says why
                    let timeout = crate::sim::budget::timeout_secs(a).map_err(diags_err)?;
                    let fired = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
                    let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
                    if let Some(secs) = timeout {
                        let fired = fired.clone();
                        std::thread::spawn(move || {
                            if let Err(std::sync::mpsc::RecvTimeoutError::Timeout) = done_rx.recv_timeout(std::time::Duration::from_secs_f64(secs)) {
                                fired.store(true, std::sync::atomic::Ordering::SeqCst);
                                bs_ngspice::cancel();
                            }
                        });
                    }
                    let run = bs_ngspice::scoped(None, || bs_ngspice::budget::with(budget, || accurate_simulate(&d, &analysis, a, &base)));
                    drop(done_tx);
                    let run = match run {
                        Err(_) if fired.load(std::sync::atomic::Ordering::SeqCst) => {
                            let secs = timeout.unwrap_or(0.0);
                            return Err(hub::RpcError {
                                code: -32010,
                                message: format!("The ngspice run (vendor models) was stopped after {} (timeout).", bs_engine::diag::eng(secs, "s")),
                                data: Some(json!({"diags": [{"code": "E_TIMEOUT", "severity": "Error", "message": format!("The ngspice run (vendor models) was stopped after {} (timeout).", bs_engine::diag::eng(secs, "s")), "fix": "Give it a larger timeout, raise the maximum step or shorten the stop time."}]})),
                            });
                        }
                        r => r,
                    };
                    match run {
                        Ok(r) => r,
                        // Cadence-encrypted models and no PSpice here: the built-in engine with the parts' fitted
                        // models, the reason kept as a warning (as the app's Simulate does)
                        Err(e) if e.as_array().is_some_and(|v| v.iter().any(|x| x["code"] == "E_PSPICE_MISSING")) => {
                            let mut r = crate::sim::simulate_in(&d, self.path.as_deref(), &analysis, a).map_err(diags_err)?;
                            let warn: Vec<Value> = e.as_array().into_iter().flatten().filter(|x| x["code"] == "E_PSPICE_MISSING").map(|x| {
                                let mut w = x.clone();
                                w["severity"] = json!("Warning");
                                w
                            }).collect();
                            if let Some(o) = r.as_object_mut() {
                                let mut ds = o.get("diags").and_then(|v| v.as_array()).cloned().unwrap_or_default();
                                ds.extend(warn);
                                o.insert("diags".into(), Value::Array(ds));
                                o.insert("engine".into(), json!("bs-engine (fitted models: PSpice not available)"));
                            }
                            r
                        }
                        Err(e) => {
                            let first = e.get(0).map(|x| format!("{} {}", x["message"].as_str().unwrap_or(""), x["fix"].as_str().unwrap_or(""))).unwrap_or_else(|| "The accurate (ngspice) run failed.".into());
                            return Err(hub::RpcError { code: -32010, message: first, data: Some(json!({ "diags": e })) });
                        }
                    }
                } else {
                    // a transient that will not fit in memory is refused before it starts, one that grows past the limit
                    // is stopped (D03); every step is kept
                    crate::sim::budget::budgeted(crate::sim::budget::MCP_FACTOR, || crate::sim::simulate_in(&d, self.path.as_deref(), &analysis, a)).map_err(diags_err)?
                };
                let cols = scope.take();
                drop(scope);
                let last = Last::new(r, cols);
                let summary = sim_summary(&last);
                self.last = Some(last);
                Ok(summary)
            }
            "temp_sweep" => {
                let analysis = s("analysis").unwrap_or_else(|| "tran".into()).to_ascii_lowercase();
                if !matches!(analysis.as_str(), "op" | "tran" | "ac" | "dc" | "noise") {
                    return Err(tool_err(format!("temp_sweep runs op, tran, ac, dc or noise, not \"{analysis}\".")));
                }
                let doc = self.doc_mut()?.clone();
                no_parts_refused(&doc)?;
                let temps = crate::tempsweep::spec_text(a.get("temps")).unwrap_or_else(|| crate::tempsweep::DEFAULT_TEMPS.to_string());
                let corners = crate::tempsweep::corners_spec(a.get("corners"));
                let runs = crate::tempsweep::plan(&doc, &temps, corners.as_deref()).map_err(tool_err)?;
                let lanes = bs_engine::threads::for_jobs(runs.len()).max(1) as f64;
                let text = doc.to_string();
                let r = crate::sim::budget::budgeted(crate::sim::budget::MCP_FACTOR * lanes, || crate::tempsweep::run_all(&text, self.path.as_deref(), &analysis, a, &runs, corners.is_some()));
                let r = r.map_err(|e| {
                    let first = e.get(0).map(|x| format!("{} {}", x["message"].as_str().unwrap_or(""), x["fix"].as_str().unwrap_or(""))).unwrap_or_else(|| "A run of the sweep failed.".into());
                    hub::RpcError { code: -32010, message: first, data: Some(json!({ "diags": e })) }
                })?;
                // each run: its summary and the named measurements (the call's, or the circuit's saved ones)
                let defs = crate::tol_cmd::defs_of(a, &doc)?;
                let mut out_runs = vec![];
                for run in r["runs"].as_array().into_iter().flatten() {
                    let mut last = Last::from(run["result"].clone());
                    let mut summary = sim_summary(&last);
                    if !defs.is_empty() && analysis != "op" && analysis != "noise" {
                        match crate::tol_cmd::evaluate(&defs, &last.v.clone(), &mut last.cols) {
                            Ok(m) => summary["named"] = m["results"].clone(),
                            Err(e) => summary["named"] = json!({"error": e.message}),
                        }
                    }
                    let mut o = json!({"label": run["label"], "temp": run["temp"], "summary": summary});
                    if let Some(sp) = run.get("supply") {
                        o["supply"] = sp.clone();
                    }
                    out_runs.push(o);
                }
                // get_waveform and measure read the runs as one result, every signal once per run ("V(OUT) · 85 °C")
                if let Some(mut m) = crate::tempsweep::merged(&r).filter(|m| m.get("op_table").is_none()) {
                    m["analysis"] = json!(analysis);
                    self.last = Some(Last::from(m));
                }
                Ok(json!({"analysis": analysis, "sweep": r["sweep"], "threads": r["threads"], "runs": out_runs, "mode": "headless"}))
            }
            "tolerance" => {
                let d = self.doc_mut()?.clone();
                no_parts_refused(&d)?;
                let accurate = accurate_needed(&d.to_string());
                let r = crate::tol_cmd::tolerance(&d, self.path.as_deref(), a, accurate)?;
                Ok(r)
            }
            "measure" => {
                let defs = crate::tol_cmd::defs_of(a, self.doc_mut()?)?;
                if defs.is_empty() {
                    return Err(tool_err("No measurements: pass `measurements` or save some first (save: true)."));
                }
                // a signal named by a probe's own or automatic name reads that probe's engine signal (the saved
                // definitions keep the name as written)
                let have = self.last.as_ref().map(|l| crate::probenames::series_names(&l.v)).unwrap_or_default();
                let run: Vec<_> = defs.iter().map(|d| {
                    let mut d = d.clone();
                    if let Some(x) = crate::probenames::resolve(self.doc.as_ref(), &have, &d.signal) { d.signal = x; }
                    if let Some(x) = crate::probenames::resolve(self.doc.as_ref(), &have, &d.signal2) { d.signal2 = x; }
                    d
                }).collect();
                let last = self.last.as_mut().ok_or_else(|| tool_err("No simulation results yet: call simulate first."))?;
                let mut out = crate::tol_cmd::evaluate(&run, &last.v, &mut last.cols)?;
                if a.get("save").and_then(|v| v.as_bool()) == Some(true) {
                    let list = serde_json::to_value(&defs).unwrap_or(json!([]));
                    self.doc_mut()?["measurements"] = list;
                    out["savedTo"] = json!(self.persist()?);
                }
                out["mode"] = json!("headless");
                Ok(out)
            }
            "get_measurements" => {
                let last = self.last.as_mut().ok_or_else(|| tool_err("No simulation results yet: call simulate first."))?;
                // same shape as the app (docs/AGENT_API.md): {live, last: {analysis, measurements}}; the flat
                // `analysis` / `measurements` keys stay for callers written against the headless-only form
                let m = measurements(last, a.get("names"));
                let mut out = json!({"live": null, "last": {"analysis": m["analysis"], "measurements": m["measurements"]}, "analysis": m["analysis"], "measurements": m["measurements"]});
                // the circuit's saved named measurements with PASS / FAIL
                if let Some(doc) = self.doc.as_ref() {
                    if let Ok(defs) = crate::tol_cmd::defs_of(&json!({}), doc) {
                        if !defs.is_empty() {
                            if let Ok(n) = crate::tol_cmd::evaluate(&defs, &last.v, &mut last.cols) {
                                out["named"] = n["results"].clone();
                                out["allPass"] = n["allPass"].clone();
                            }
                        }
                    }
                }
                if m.get("missing").is_some() {
                    out["missing"] = m["missing"].clone();
                    out["note"] = m["note"].clone();
                }
                Ok(out)
            }
            "get_waveform" => {
                let last = self.last.as_ref().ok_or_else(|| tool_err("No simulation results yet: call simulate first."))?;
                let name = s("name").ok_or_else(|| tool_err("get_waveform needs `name`, e.g. V(OUT)."))?;
                // a probe's own name ("Output ripple") or its automatic one ("V OUT") reads the signal that probe reads
                match crate::probenames::resolve(self.doc.as_ref(), &crate::probenames::series_names(&last.v), &name) {
                    Some(sig) => {
                        let mut out = waveform(last, &sig, a)?;
                        out["probe"] = json!(name);
                        Ok(out)
                    }
                    None => waveform(last, &name, a),
                }
            }
            "get_diags" => {
                let d = self.doc_mut()?.to_string();
                let mut diags = crate::sim::validate_in(&d, self.path.as_deref());
                // the pre-solve checks, then the operating point: its run-time warnings (a diode across a source, a part over a
                // rating it carries) and the convergence doctor's note, as the window lists them
                if !diags.iter().any(|x| x.is_error()) {
                    diags.extend(crate::sim::op_diags(&d, self.path.as_deref()));
                }
                Ok(json!({"diags": diags}))
            }
            "screenshot" => {
                let d = self.doc_mut()?.clone();
                let png = crate::render::render_png(&d, &Default::default()).map_err(tool_err)?;
                Ok(json!({"png": base64::engine::general_purpose::STANDARD.encode(png), "source": "headless render"}))
            }
            "create_part" if a.get("bspart").is_some() => {
                let bs = a["bspart"].clone();
                let text = serde_json::to_string_pretty(&bs).unwrap_or_default();
                let diags = crate::parts_cmd::validate_text(&text);
                if diags.iter().any(|d| d.is_error()) {
                    return Err(diags_err(diags));
                }
                let mpn = bs.pointer("/identity/mpn").and_then(|v| v.as_str()).ok_or_else(|| tool_err("create_part: bspart.identity.mpn is missing. Every part needs its part number."))?.to_string();
                let replace = a.get("replace").and_then(|v| v.as_bool()).unwrap_or(false);
                let d = self.doc_mut()?;
                if !d["partDefs"].is_object() {
                    d["partDefs"] = json!({});
                }
                if let Some(cur) = d["partDefs"].get(&mpn) {
                    if !replace && cur != &bs {
                        return Err(tool_err(format!("create_part: part \"{mpn}\" already exists in this document with different data. Pass \"replace\": true to overwrite it.")));
                    }
                }
                d["partDefs"][&mpn] = bs.clone();
                if let Some(sym) = bs.get("symbol").filter(|v| v.is_object()) {
                    if let Some(id) = sym.get("id").and_then(|v| v.as_str()) {
                        if !d["symbols"].is_object() {
                            d["symbols"] = json!({});
                        }
                        let mut sv = sym.clone();
                        sv["bssym"] = json!(1);
                        d["symbols"][id] = sv;
                    }
                }
                let file = save_user_file(&format!("{}.bspart", slug(&mpn)), &(text + "\n"))?;
                let saved = self.persist()?;
                Ok(json!({"applied": true, "summary": format!("Part {mpn}"), "userLibrary": file, "savedTo": saved, "diags": diags}))
            }
            "list_parts" => {
                let dir = crate::parts_cmd::find_parts_dir().ok_or_else(|| tool_err("No parts/ folder found above the working directory. Set BSPICE_PARTS."))?;
                Ok(json!({"parts": crate::parts_cmd::list(&dir, s("query").as_deref())}))
            }
            "create_part" => {
                let p = s("path").ok_or_else(|| tool_err("create_part needs `path` (where to write the .bspart file)."))?;
                // a part file only, written atomically like every other save (it could overwrite any file in place)
                if !p.to_ascii_lowercase().ends_with(".bspart") {
                    return Err(tool_err(format!("create_part writes .bspart files only. `path` {p} does not end in .bspart.")));
                }
                let part = a.get("part").cloned().ok_or_else(|| tool_err("create_part needs `part` (the .bspart object)."))?;
                let text = serde_json::to_string_pretty(&part).unwrap_or_default();
                let diags = crate::parts_cmd::validate_text(&text);
                if diags.iter().any(|d| d.is_error()) {
                    return Err(diags_err(diags));
                }
                crate::fsx::write_text(std::path::Path::new(&p), &text).map_err(tool_err)?;
                Ok(json!({"written": p, "diags": diags}))
            }
            "create_symbol" => {
                let sym = a.get("symbol").filter(|v| v.is_object()).cloned().ok_or_else(|| tool_err("create_symbol needs `symbol`: an object with id, pins and body (docs/SYMBOL_FORMAT.md)."))?;
                let id = check_symbol(&sym)?;
                let replace = a.get("replace").and_then(|v| v.as_bool()).unwrap_or(false);
                let mut sv = sym.clone();
                sv["bssym"] = json!(1);
                let d = self.doc_mut()?;
                if !d["symbols"].is_object() {
                    d["symbols"] = json!({});
                }
                if let Some(cur) = d["symbols"].get(&id) {
                    if !replace && cur != &sv {
                        return Err(tool_err(format!("create_symbol: symbol \"{id}\" already exists in this document with a different drawing. Pass \"replace\": true to overwrite it.")));
                    }
                }
                d["symbols"][&id] = sv.clone();
                let file = save_user_file(&format!("{}.bssym", slug(&id)), &(serde_json::to_string_pretty(&sv).unwrap_or_default() + "\n"))?;
                let saved = self.persist()?;
                let n = sym["pins"].as_array().map(|p| p.len()).unwrap_or(0);
                Ok(json!({"applied": true, "summary": format!("Symbol {id} ({n} pins)"), "userLibrary": file, "savedTo": saved}))
            }
            "parts_list" => {
                let doc_parts: Vec<String> = self.doc.as_ref().and_then(|d| d["partDefs"].as_object()).map(|o| o.keys().cloned().collect()).unwrap_or_default();
                Ok(json!({
                    "location": user_parts_dir().map(|p| p.to_string_lossy().to_string()).ok(),
                    "parts": library_items(s("kind").as_deref().unwrap_or("part"), s("query").as_deref(), s("source").as_deref(), false),
                    "docParts": doc_parts,
                }))
            }
            "parts_get" => {
                let id = s("id").or(s("ref")).or(s("partRef")).ok_or_else(|| tool_err("parts_get needs `id` (from parts_list), a file name or a part number."))?;
                let k = id.to_ascii_lowercase();
                let k2 = k.trim_start_matches("user:").trim_start_matches("lib:").to_string();
                let items = library_items("all", None, None, true);
                let hit = items.iter().find(|it| it["id"].as_str().map(|x| x.eq_ignore_ascii_case(&id)).unwrap_or(false)).or_else(|| {
                    items.iter().find(|it| {
                        let f = it["file"].as_str().unwrap_or("").to_ascii_lowercase();
                        f == k2 || f.rsplit_once('.').map(|(a, _)| a == k2).unwrap_or(false) || it["name"].as_str().map(|n| n.to_ascii_lowercase() == k2).unwrap_or(false)
                    })
                });
                if let Some(h) = hit {
                    return Ok(h.clone());
                }
                if let Some(def) = self.doc.as_ref().and_then(|d| d["partDefs"].as_object()).and_then(|o| o.iter().find(|(m, _)| m.eq_ignore_ascii_case(&k2))) {
                    return Ok(json!({"id": format!("doc:{}", def.0), "kind": "part", "source": "document", "name": def.0, "data": def.1}));
                }
                Err(tool_err(format!("No part \"{id}\" in the user library, parts/library or this document. Call parts_list to see the ids.")))
            }
            "model_info" => {
                let q = s("id").or(s("mpn")).or(s("query")).or(s("modelId")).ok_or_else(|| tool_err("model_info needs `id`: a catalog model id (the `modelId` of a part in get_circuit) or a part number. `part` (a part id of the open circuit) needs the BetterSPICE window."))?;
                let dir = crate::models_cmd::bs_models::catalog::Catalog::find_default().ok_or_else(|| tool_err("No model catalog found (ui/public/catalog or the installed model library). Set BETTERSPICE_CATALOG to its folder."))?;
                let cat = crate::models_cmd::bs_models::catalog::Catalog::open(&dir).map_err(tool_err)?;
                crate::models_cmd::bs_models::info::model_info(&cat, &q, s("kind").as_deref()).map_err(tool_err)
            }
            "symbols_list" => {
                let mut out: Vec<Value> = self
                    .doc
                    .as_ref()
                    .and_then(|d| d["symbols"].as_object())
                    .map(|o| o.values().map(|v| json!({"id": v["id"], "name": v["name"], "pins": v["pins"].as_array().map(|p| p.len()).unwrap_or(0), "source": "document"})).collect())
                    .unwrap_or_default();
                for it in library_items("all", None, None, false) {
                    if it["symbol"].is_string() {
                        out.push(json!({"id": it["symbol"], "name": it["name"], "file": it["file"], "source": it["source"]}));
                    }
                }
                Ok(json!({"symbols": out}))
            }
            "open_example" => {
                let want = s("path").or(s("name")).ok_or_else(|| tool_err("open_example needs `path` (from list_examples) or `name`."))?;
                let dir = crate::examples::find_examples_dir().ok_or_else(|| tool_err("No examples folder found. Set BSPICE_EXAMPLES to the folder holding the .bsc examples."))?;
                let list = crate::examples::list_examples(&dir);
                let w = want.replace('\\', "/").to_ascii_lowercase();
                let norm = |p: &str| p.replace('\\', "/").to_ascii_lowercase();
                let e = list
                    .iter()
                    .find(|e| norm(&e.path) == w)
                    .or_else(|| list.iter().find(|e| norm(&e.path).ends_with(&format!("/{w}"))))
                    .or_else(|| list.iter().find(|e| e.name.to_ascii_lowercase() == w || e.file.to_ascii_lowercase() == w || e.file.to_ascii_lowercase() == format!("{w}.bsc")))
                    .ok_or_else(|| tool_err(format!("No example \"{want}\" among the {} in {}. Call list_examples for the names and paths.", list.len(), dir.display())))?;
                let p = e.path.clone();
                let r = self.call("open_circuit", &json!({ "path": p }));
                // edits go to the in-memory copy; the example file itself stays as shipped
                self.no_save = r.is_ok();
                r
            }
            "import_file" => {
                let o = bs_import::Options { add_supplies: a.get("addSupplies").and_then(|v| v.as_bool()).unwrap_or(true), flat: a.get("flat").and_then(|v| v.as_bool()).unwrap_or(false), schematic: a.get("schematic").and_then(|v| v.as_str()).map(String::from) };
                let res = if let Some(p) = s("path") {
                    let pb = PathBuf::from(&p);
                    let data = std::fs::read(&pb).map_err(|e| tool_err(format!("Cannot read {p}: {e}. Pass an absolute path to a .kicad_sch, .kicad_pro, .zip or .epro file.")))?;
                    let files = bs_import::DirFiles { root: pb.parent().map(|x| x.to_path_buf()).unwrap_or_default() };
                    let nm = pb.file_name().map(|x| x.to_string_lossy().into_owned()).unwrap_or(p.clone());
                    bs_import::import(&nm, &data, &files, &o)
                } else if let (Some(n), Some(b)) = (s("name"), s("base64")) {
                    let bytes = base64::engine::general_purpose::STANDARD.decode(b.trim()).map_err(|e| tool_err(format!("import_file: `base64` is not valid base64: {e}.")))?;
                    bs_import::import(&n, &bytes, &bs_import::MemFiles::default(), &o)
                } else {
                    return Err(tool_err("import_file needs `path` (a .kicad_sch / .kicad_pro / .zip / .epro file) or `name` + `base64`."));
                };
                let r = res.map_err(|d| hub::RpcError { code: -32010, message: "The schematic could not be imported (see diags).".into(), data: Some(json!({ "diags": d })) })?;
                let doc = serde_json::to_value(&r.doc).unwrap_or(Value::Null);
                let counts = json!({"parts": doc["parts"].as_array().map(|x| x.len()).unwrap_or(0), "wires": doc["wires"].as_array().map(|x| x.len()).unwrap_or(0)});
                let open = a.get("open").and_then(|v| v.as_bool()).unwrap_or(true);
                if open {
                    let mut d = doc.clone();
                    crate::doc::normalize(&mut d).map_err(tool_err)?;
                    self.doc = Some(d);
                    self.path = None;
                    self.last = None;
                }
                Ok(json!({"opened": open, "report": r.report, "diags": r.diags, "counts": counts, "mode": "headless"}))
            }
            "run_analysis" => self.call("simulate", a),
            "get_engine_input" => {
                let d = self.doc_mut()?.clone();
                Ok(json!({"path": self.path.as_ref().map(|p| p.to_string_lossy().to_string()), "doc": d}))
            }
            "get_report" | "verify_circuit" | "export_faust" => {
                let d = self.doc_mut()?.to_string();
                let p = self.path.clone();
                match name {
                    "get_report" => report_doc(&d, p.as_deref(), a).map_err(tool_err),
                    "export_faust" => faust_doc(&d, p.as_deref(), a),
                    _ => Ok(verify_doc(&d, p.as_deref())),
                }
            }
            "list_examples" => hub::native("list_examples", a).unwrap(),
            "get_events" => Ok(json!({"events": [], "mode": "headless"})),
            n if APP_ONLY.contains(&n) => Err(hub::RpcError::new(
                E_APP_ONLY,
                format!("`{n}` acts on the user's view, which needs the BetterSPICE app (or `bspice serve` with a browser tab) running. None is reachable on 127.0.0.1:{DEFAULT_PORT}. Start the app and call it again."),
            )),
            other => Err(hub::RpcError::new(hub::E_METHOD, format!("Unknown tool `{other}`."))),
        }
    }
}

// ---------------------------------------------------------------- user library, report, verification

/// `%APPDATA%/BetterSPICE/parts` (the desktop app's user parts library), created on demand.
pub fn user_parts_dir() -> Result<PathBuf, hub::RpcError> {
    let d = hub::config_dir().join("parts");
    std::fs::create_dir_all(&d).map_err(|e| tool_err(format!("Cannot create the user parts folder {}: {e}. Check that %APPDATA% is writable.", d.display())))?;
    Ok(d)
}

fn save_user_file(file: &str, text: &str) -> Result<String, hub::RpcError> {
    let p = user_parts_dir()?.join(file);
    crate::fsx::write_text(&p, text).map_err(tool_err)?;
    Ok(p.to_string_lossy().to_string())
}

/// Same file-name rule as the editor (ui/src/editor/userlib.ts `slug`).
fn slug(s: &str) -> String {
    let mut out = String::new();
    let mut dash = false;
    for c in s.trim().to_lowercase().chars() {
        if c.is_ascii_alphanumeric() || matches!(c, '.' | '+' | '_' | '-') {
            out.push(c);
            dash = false;
        } else if !dash {
            out.push('-');
            dash = true;
        }
    }
    let t = out.trim_matches('-').to_string();
    if t.is_empty() {
        "part".into()
    } else {
        t
    }
}

/// Structural check of a symbol (the editor runs the full audit when it loads it). Returns its id.
fn check_symbol(sym: &Value) -> Result<String, hub::RpcError> {
    let id = sym
        .get("id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| tool_err("create_symbol: `symbol.id` is missing. Give the symbol a unique id such as \"ap2112\"."))?;
    let pins = sym
        .get("pins")
        .and_then(|v| v.as_array())
        .filter(|p| !p.is_empty())
        .ok_or_else(|| tool_err(format!("create_symbol: symbol \"{id}\" has no pins. Add pins [{{name, number, at: [x, y], side, role}}].")))?;
    let mut seen = std::collections::HashSet::new();
    for (i, p) in pins.iter().enumerate() {
        let nm = p.get("name").and_then(|v| v.as_str()).unwrap_or("?");
        let at = p
            .get("at")
            .and_then(|v| v.as_array())
            .filter(|a| a.len() == 2)
            .ok_or_else(|| tool_err(format!("create_symbol: pins[{i}] \"{nm}\" needs `at`: [x, y] in whole grid units.")))?;
        let atv = Value::Array(at.clone());
        if at.iter().any(|v| v.as_f64().map(|x| x.fract() != 0.0).unwrap_or(true)) {
            return Err(tool_err(format!("create_symbol: pins[{i}] \"{nm}\".at {atv} is off the 20 px grid. Pin positions must be whole grid units.")));
        }
        if at.iter().any(|v| v.as_f64().map(|x| x.abs() > crate::doc::MAX_GRID as f64).unwrap_or(false)) {
            return Err(tool_err(format!("create_symbol: pins[{i}] \"{nm}\".at {atv} is out of range. E_PARAM: grid coordinates are whole numbers from -{0} to {0}.", crate::doc::MAX_GRID)));
        }
        if p.get("number").map(|v| v.is_null()).unwrap_or(true) {
            return Err(tool_err(format!("create_symbol: pins[{i}] \"{nm}\" needs `number` (the package pin number, e.g. \"1\").")));
        }
        if p.get("role").and_then(|v| v.as_str()) != Some("nc") && !seen.insert(atv.to_string()) {
            return Err(tool_err(format!("create_symbol: pins[{i}] \"{nm}\" shares point {atv} with another pin. Two pins may not share a point.")));
        }
    }
    Ok(id.to_string())
}

/// .bspart / .bssym items of the user folder and parts/library (same ids as the editor: user:<file>, lib:<file>).
pub(crate) fn library_items(kind: &str, query: Option<&str>, source: Option<&str>, with_data: bool) -> Vec<Value> {
    let mut dirs: Vec<(&str, PathBuf)> = vec![];
    if let Ok(d) = user_parts_dir() {
        dirs.push(("user", d));
    }
    if let Some(d) = crate::parts_cmd::find_parts_dir() {
        let lib = d.join("library");
        dirs.push(("library", if lib.is_dir() { lib } else { d }));
    }
    let q = query.map(|s| s.to_ascii_lowercase());
    let mut out = vec![];
    for (src, dir) in dirs {
        if source.map(|s| s != src).unwrap_or(false) {
            continue;
        }
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        let mut files: Vec<PathBuf> = rd.filter_map(|e| e.ok()).map(|e| e.path()).filter(|p| p.extension().map(|x| x == "bspart" || x == "bssym").unwrap_or(false)).collect();
        files.sort();
        for p in files {
            let file = p.file_name().map(|x| x.to_string_lossy().to_string()).unwrap_or_default();
            let is_sym = file.ends_with(".bssym");
            if (kind == "part" && is_sym) || (kind == "symbol" && !is_sym) {
                continue;
            }
            // an unreadable file (locked, not UTF-8) is named as such, not as "not valid JSON"
            let (text, read_err) = match crate::fsx::read_text(&p) {
                Ok(t) => (t, None),
                Err(e) => (String::new(), Some(e)),
            };
            let v: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
            let (name, desc, ty, sym) = if is_sym {
                (v["name"].as_str().or(v["id"].as_str()).unwrap_or(&file).to_string(), v["description"].clone(), json!("subckt"), v["id"].clone())
            } else {
                (
                    v.pointer("/identity/mpn").and_then(|x| x.as_str()).unwrap_or(&file).to_string(),
                    v.pointer("/identity/description").cloned().unwrap_or(Value::Null),
                    v.pointer("/kind").cloned().unwrap_or(Value::Null),
                    v.pointer("/symbol/id").cloned().unwrap_or(Value::Null),
                )
            };
            if let Some(q) = &q {
                let hay = format!("{name} {file} {} {}", desc.as_str().unwrap_or(""), ty.as_str().unwrap_or("")).to_ascii_lowercase();
                if !hay.contains(q.as_str()) {
                    continue;
                }
            }
            let id = format!("{}:{file}", if src == "user" { "user" } else { "lib" });
            let mut it = json!({"id": id, "kind": if is_sym { "symbol" } else { "part" }, "source": src, "file": file, "path": p.to_string_lossy(), "name": name, "description": desc, "type": ty, "symbol": sym});
            if let Some(e) = read_err {
                it["error"] = json!(e);
            } else if v.is_null() {
                it["error"] = json!(format!("{file} is not valid JSON."));
            }
            if with_data {
                it["data"] = v;
            }
            out.push(it);
        }
    }
    out
}

/// Readable text of the HTML report (styles, scripts and pictures dropped), at most `max` bytes.
pub fn html_text(html: &str, max: usize) -> String {
    let lower = html.to_ascii_lowercase();
    let mut out = String::with_capacity(html.len() / 4);
    let mut i = 0;
    'outer: while i < html.len() {
        if html.as_bytes()[i] == b'<' {
            for skip in ["style", "script", "svg"] {
                if lower[i + 1..].starts_with(skip) {
                    let end = format!("</{skip}>");
                    if let Some(j) = lower[i..].find(&end) {
                        if skip == "svg" {
                            out.push_str(" [schematic] ");
                        }
                        i += j + end.len();
                        continue 'outer;
                    }
                }
            }
            let close = lower[i..].find('>').map(|j| i + j + 1).unwrap_or(html.len());
            let tag = &lower[i..close];
            if tag.starts_with("<img") {
                out.push_str(" [image] ");
            } else if ["</p", "</h", "</tr", "<br", "</li", "</div", "</table"].iter().any(|t| tag.starts_with(t)) {
                out.push('\n');
            } else {
                out.push(' ');
            }
            i = close;
        } else {
            let next = html[i..].find('<').map(|j| i + j).unwrap_or(html.len());
            out.push_str(&html[i..next]);
            i = next;
        }
    }
    let out = out.replace("&nbsp;", " ").replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&#39;", "'").replace("&amp;", "&");
    let mut t = String::new();
    for line in out.lines() {
        let l = line.split_whitespace().collect::<Vec<_>>().join(" ");
        if !l.is_empty() {
            t.push_str(&l);
            t.push('\n');
        }
    }
    if t.len() > max {
        let mut cut = max;
        while !t.is_char_boundary(cut) {
            cut -= 1;
        }
        t.truncate(cut);
        t.push_str(" ...(truncated, open the HTML file for the rest)");
    }
    t
}

/// `get_report`: the circuit report (`bspice report`) of a document. `a`: {out?, sections?, runMissing?, theme?, fftProbe?, fftWindow?, maxChars?, html?}.
pub fn report_doc(json: &str, path: Option<&std::path::Path>, a: &Value) -> Result<Value, String> {
    let opts = crate::report::ReportOptions::from_json(a)?;
    let html = match path.filter(|p| p.is_file()) {
        Some(p) => crate::report::generate_path(json, p, &opts)?,
        None => crate::report::generate(json, "untitled.bsc", &opts)?,
    };
    let out = match a.get("out").and_then(|v| v.as_str()) {
        Some(o) => PathBuf::from(o),
        None => match path {
            Some(p) => p.with_extension("report.html"),
            None => {
                let d: Value = serde_json::from_str(json).unwrap_or(Value::Null);
                std::env::temp_dir().join(format!("{}-report.html", slug(d["name"].as_str().unwrap_or("circuit"))))
            }
        },
    };
    // RV3-2: `out` naming the circuit file wrote the HTML over the circuit
    if path.is_some_and(|p| crate::fsx::same_file(p, &out)) {
        return Err(format!("The report output {} is the circuit file itself, so it was not written (it would replace the circuit). Pass another `out`.", out.display()));
    }
    std::fs::write(&out, &html).map_err(|e| format!("Cannot write the report to {}: {e}. Pass `out` with a folder you can write to.", out.display()))?;
    let max = a.get("maxChars").and_then(|v| v.as_u64()).unwrap_or(12000) as usize;
    let mut r = json!({"out": out.to_string_lossy(), "bytes": html.len(), "text": html_text(&html, max)});
    if a.get("html").and_then(|v| v.as_bool()).unwrap_or(false) {
        r["html"] = json!(html);
    }
    Ok(r)
}

/// `export_faust`: the Faust program of a document saved at `path` (sheet files resolve next to it), written to `out`
/// when given. The options are `bspice export-faust`'s, as JSON (bs_engine::export_faust::FaustOpts::from_json).
pub fn faust_doc(json: &str, path: Option<&std::path::Path>, a: &Value) -> Result<Value, hub::RpcError> {
    let mut r = crate::sim::export_faust_doc(json, path, a).map_err(diags_err)?;
    if let Some(o) = a.get("out").and_then(|v| v.as_str()) {
        let out = PathBuf::from(o);
        if path.is_some_and(|p| crate::fsx::same_file(p, &out)) {
            return Err(tool_err(format!("The Faust output {} is the circuit file itself, so it was not written (it would replace the circuit). Pass another `out`, such as a .dsp file.", out.display())));
        }
        crate::fsx::write_text(&out, r["text"].as_str().unwrap_or_default()).map_err(tool_err)?;
        r["out"] = json!(out.to_string_lossy());
    }
    Ok(r)
}

/// `verify_circuit`: BetterSPICE vs ngspice on a document (the .verify.json next to `path`, else the automatic
/// spec). Plots and the netlist are left out of the result.
pub fn verify_doc(json: &str, path: Option<&std::path::Path>) -> Value {
    let file = path.map(|p| p.to_string_lossy().replace('\\', "/")).unwrap_or_else(|| "untitled.bsc".into());
    if bs_ngspice::find_library().is_none() {
        return json!({"file": file, "pass": false, "error": "ngspice is not installed, so there is nothing to compare with. Run scripts/fetch-ngspice.ps1 (or set BSPICE_NGSPICE to the ngspice shared library)."});
    }
    let base = path.and_then(|p| p.parent()).unwrap_or(std::path::Path::new("."));
    let circuit = match bs_engine::circuit::parse_file(json) {
        Ok(mut f) => {
            let d = bs_engine::hier::resolve_sheet_files(&mut f, base, 0);
            if bs_engine::diag::has_errors(&d) {
                return json!({"file": file, "pass": false, "error": format!("The circuit's sheet files do not load: {}", first_message(&d)), "diags": diag_values(&d)});
            }
            bs_engine::circuit::netlist(f)
        }
        Err(d) => return json!({"file": file, "pass": false, "error": format!("The circuit does not load in bs-engine: {}", first_message(&d)), "diags": diag_values(&d)}),
    };
    let sidecar = path.map(bs_verify::spec_path).filter(|p| p.is_file());
    let spec = match &sidecar {
        Some(sp) => match std::fs::read_to_string(sp).ok().and_then(|t| serde_json::from_str::<bs_verify::Spec>(&t).ok()) {
            Some(mut s) => {
                // a hand-written reference netlist next to the sidecar
                if let Err(e) = path.map(|p| bs_verify::read_reference(p, &mut s)).unwrap_or(Ok(())) {
                    return json!({"file": file, "pass": false, "error": e});
                }
                s
            }
            None => return json!({"file": file, "pass": false, "error": format!("{} is not a valid verify spec (docs/VERIFICATION.md).", sp.display())}),
        },
        None => match bs_verify::auto_spec(&circuit) {
            Ok(s) => s,
            Err(why) => return json!({"file": file, "pass": false, "skipped": why}),
        },
    };
    let r = bs_verify::verify_circuit(circuit, &spec, &file);
    let mut v = serde_json::to_value(&r).unwrap_or(Value::Null);
    if let Some(o) = v.as_object_mut() {
        o.remove("netlist");
        o.insert("spec".into(), json!(if sidecar.is_some() { "sidecar .verify.json" } else { "automatic: op, transient from sim.simulate, AC on the first sine source" }));
    }
    if let Some(an) = v["analyses"].as_array_mut() {
        for a in an {
            if let Some(sg) = a["signals"].as_array_mut() {
                for s in sg {
                    if let Some(o) = s.as_object_mut() {
                        o.remove("plot");
                    }
                }
            }
        }
    }
    v
}

// ---------------------------------------------------------------- vendor models (accurate mode)
// Circuits with vendor / accurate-only models run AG11's accurate deck in ngspice; the result is converted to the
// native engine's shape (tran/dc {t, series}, ac {f, series mag_db/phase_deg}, op {net_names, node_v}) with
// `engine: "ngspice"` and the deck in `netlist`. Used by headless MCP `simulate` and the desktop `simulate` command.


/// What the run tools answer on an empty schematic (no part, no module): the same words as the window's (agent/bridge.ts
/// EMPTY_TOOL), where Run and Simulate are off until a part is placed.
pub const EMPTY_TOOL: &str = "The schematic is empty, so there is nothing to run. Add a part first (add_part or place_part), then run it.";

/// Refuses a run of a document with no part and no module (sheet) on it, with EMPTY_TOOL.
fn no_parts_refused(d: &Value) -> Result<(), hub::RpcError> {
    let none = |k: &str| d.get(k).and_then(|v| v.as_array()).map_or(true, |a| a.is_empty());
    if none("parts") && none("sheets") {
        return Err(tool_err(EMPTY_TOOL.to_string()));
    }
    Ok(())
}

/// True when the document needs the ngspice path. A document the engine cannot parse is left to the native
/// path, which reports the parse error with its usual Diag.
pub fn accurate_needed(json: &str) -> bool {
    crate::models_cmd::bs_models::accurate::needs_accurate_json(json).unwrap_or(false)
}

fn diag_values(d: &[bs_engine::Diag]) -> Value {
    serde_json::to_value(d).unwrap_or(Value::Array(vec![]))
}

/// The first error's message and fix (verify_circuit used to return the diags as Rust debug text).
fn first_message(d: &[bs_engine::Diag]) -> String {
    let v = diag_values(d);
    let first = v.as_array().and_then(|a| a.iter().find(|x| x["severity"] == "Error").or(a.first()).cloned()).unwrap_or(Value::Null);
    format!("{} {}", first["message"].as_str().unwrap_or("see diags"), first["fix"].as_str().unwrap_or("")).trim().to_string()
}

/// Run `analysis` on the vendor-model deck. Err = Diag[] as JSON (the shape the native path rejects with).
pub fn accurate_simulate(json: &str, analysis: &str, params: &Value, base_dir: &std::path::Path) -> Result<Value, Value> {
    if matches!(analysis.to_ascii_lowercase().as_str(), "noise" | "pz") {
        return accurate_noise_pz(json, analysis, params, base_dir).map_err(|d| serde_json::to_value(d).unwrap_or(Value::Null));
    }
    if matches!(analysis.to_ascii_lowercase().as_str(), "loopgain" | "loop" | "loop_gain") {
        return accurate_loopgain(json, params, base_dir).map_err(|d| serde_json::to_value(d).unwrap_or(Value::Null));
    }
    let mut r = crate::models_cmd::bs_models::accurate::simulate_accurate(json, analysis, params, base_dir).map_err(|d| diag_values(&d))?;
    // the columns move out of an open bs_cols scope (Headless simulate, the desktop app's packed results), not copied
    let waves = crate::ngspice::NgWaves::from_value_moving(r.get_mut("waves").map(Value::take).unwrap_or(Value::Null)).map_err(|e| {
        json!([{ "severity": "Error", "code": "E_INTERNAL", "message": format!("The accurate-mode result could not be read: {e}."), "fix": "Report the circuit file. Use the live engine meanwhile.", "parts": [], "at": [], "time": null }])
    })?;
    let mut v = accurate_engine_shape_owned(analysis, waves, r.get("diags").cloned().unwrap_or(json!([])), r.get("netlist").cloned().unwrap_or(Value::Null));
    // "pspice" when the circuit has Cadence-encrypted vendor models (bs_models::pspice), else "ngspice"
    if let (Some(e), Some(o)) = (r.get("engine").and_then(|e| e.as_str()), v.as_object_mut()) {
        o.insert("engine".into(), json!(e));
    }
    Ok(v)
}

/// Noise / pole-zero of a vendor-model circuit: the noise generators of a vendor subcircuit exist only in ngspice
/// (bs_cli::ngnoise). Parameters as the engine's (`output`, `source`, `fStart`, `fStop`, `ptsPerDec`).
fn accurate_noise_pz(json: &str, analysis: &str, params: &Value, base_dir: &std::path::Path) -> Result<Value, Vec<crate::diag::DiagJson>> {
    use crate::diag::DiagJson;
    let c = bs_engine::load(json).map_err(crate::sim::conv_diags)?;
    let pick = |k: &[&str]| k.iter().find_map(|x| params.get(*x)).cloned();
    let txt = |k: &[&str]| pick(k).and_then(|v| v.as_str().map(|s| s.to_string())).filter(|s| !s.trim().is_empty());
    let first = c.parts.iter().find(|p| matches!(p.kind.as_str(), "vsin" | "vdc" | "vpulse" | "isin" | "idc")).map(|p| p.id.clone());
    let source = txt(&["source", "src"]).or(first).ok_or_else(|| vec![DiagJson::error("E_PARAM", "The analysis needs an input source.", "Name the input source id, for example V1.")])?;
    let output = txt(&["output", "out", "node"]).ok_or_else(|| vec![DiagJson::error("E_PARAM", "The analysis needs an output net.", "Name the output net, for example OUT.")])?;
    if analysis.eq_ignore_ascii_case("pz") {
        return crate::ngnoise::accurate_pz(&c, base_dir, &output, &source);
    }
    let n = |k: &[&str], d: f64| crate::sim::num(params, k).unwrap_or(d);
    let (f1, f2, ppd) = (n(&["fStart", "fstart"], 1.0), n(&["fStop", "fstop"], 1e6), n(&["ptsPerDec", "ppd", "points"], 20.0));
    if !(f1 > 0.0 && f2 > f1 && f2.is_finite() && ppd >= 1.0) {
        return Err(vec![DiagJson::error("E_PARAM", format!("A noise sweep needs 0 < fStart < fStop and at least 1 point per decade (got {f1} to {f2} Hz, {ppd})."), "Use for example fStart 1, fStop 1meg, ptsPerDec 20.")]);
    }
    crate::ngnoise::accurate_noise(&c, base_dir, &output, &source, f1, f2, ppd.min(1e4) as u32)
}

/// Loop gain of a vendor-model circuit: the double injection in ngspice (bs_cli::ngloop). Parameters as the engine's
/// (`at`, `fStart`, `fStop`, `ptsPerDec`), else the file's `sim.loopgain`.
fn accurate_loopgain(json: &str, params: &Value, base_dir: &std::path::Path) -> Result<Value, Vec<crate::diag::DiagJson>> {
    use crate::diag::DiagJson;
    let c = bs_engine::load(json).map_err(crate::sim::conv_diags)?;
    let saved = c.file.sim.extra.get("loopgain").cloned().unwrap_or(Value::Null);
    let pick = |k: &[&str]| k.iter().find_map(|x| params.get(*x).filter(|v| !v.is_null())).or_else(|| k.iter().find_map(|x| saved.get(*x))).cloned().unwrap_or(Value::Null);
    let at = pick(&["at", "break"]).as_str().map(|s| s.to_string()).filter(|s| !s.trim().is_empty()).ok_or_else(|| {
        vec![DiagJson::error("E_PARAM", "The loop-gain analysis needs a break point in the loop.", "Name a 0 V source in series (VINJ), a pin (U1.in-), a net joining two pins, or a wire (wire:x,y).")]
    })?;
    let n = |k: &[&str], d: f64| crate::sim::num(&json!({"v": pick(k)}), &["v"]).unwrap_or(d);
    let (f1, f2, ppd) = (n(&["fStart", "fstart"], 10.0), n(&["fStop", "fstop"], 1e7), n(&["ptsPerDec", "ppd", "points"], 20.0));
    if !(ppd >= 1.0) {
        return Err(vec![DiagJson::error("E_PARAM", format!("Loop-gain points per decade must be at least 1, got {ppd}."), "Use for example 20.")]);
    }
    crate::ngloop::accurate_loopgain(&c, base_dir, &at, f1, f2, ppd.min(1e4) as u32)
}

/// ngspice vectors -> the native engine's result object.
pub fn accurate_engine_shape(analysis: &str, w: &crate::ngspice::NgWaves, diags: Value, netlist: Value) -> Value {
    accurate_engine_shape_owned(analysis, w.clone(), diags, netlist)
}

/// [`accurate_engine_shape`] that moves a transient's or DC sweep's columns (into an open bs_cols scope, if any).
fn accurate_engine_shape_owned(analysis: &str, w: crate::ngspice::NgWaves, diags: Value, netlist: Value) -> Value {
    let a = analysis.to_ascii_lowercase();
    let mut diags = diags.as_array().cloned().unwrap_or_default();
    for line in &w.warnings {
        diags.push(json!({ "severity": "Warning", "code": "W_NGSPICE", "message": format!("ngspice: {line}"), "fix": "See the ngspice message. The result may be less accurate.", "parts": [], "at": [], "time": null }));
    }
    let mut v = match a.as_str() {
        "ac" => serde_json::to_value(crate::ngspice::to_ac(&w)).unwrap_or(Value::Null),
        "op" | "dc_op" => {
            let mut names = vec![json!("0")];
            let mut vals = vec![json!(0.0)];
            let mut currents = serde_json::Map::new();
            for s in &w.series {
                let x = s.values.first().copied().unwrap_or(f64::NAN);
                if s.unit == "A" {
                    currents.insert(s.name.clone(), json!(x));
                } else if let Some(n) = s.name.strip_prefix("V(").and_then(|n| n.strip_suffix(')')) {
                    names.push(json!(n));
                    vals.push(json!(x));
                }
            }
            json!({ "net_names": names, "node_v": vals, "part_ids": [], "pin_i": [], "power": [], "currents": currents, "iters": 0, "method": "ngspice" })
        }
        _ => crate::sim::waves_value(crate::ngspice::into_waves(w)),
    };
    if let Some(o) = v.as_object_mut() {
        o.insert("analysis".into(), json!(if a == "dc_op" { "op".to_string() } else { a.clone() }));
        o.insert("engine".into(), json!("ngspice"));
        o.insert("netlist".into(), netlist);
        o.insert("diags".into(), Value::Array(diags));
    }
    v
}

fn sim_summary(last: &Last) -> Value {
    let r = &last.v;
    let analysis = r.get("analysis").cloned().unwrap_or(Value::Null);
    let mut out = json!({"analysis": analysis});
    if let (Some(names), Some(v)) = (r.get("net_names").and_then(|x| x.as_array()), r.get("node_v").and_then(|x| x.as_array())) {
        let m: serde_json::Map<String, Value> = names.iter().zip(v.iter()).map(|(n, v)| (format!("V({})", n.as_str().unwrap_or("?")), v.clone())).collect();
        out["nodeVoltages"] = Value::Object(m);
    }
    if let Some(series) = r.get("series").and_then(|x| x.as_array()) {
        out["signals"] = json!(series.iter().map(|s| s["name"].clone()).collect::<Vec<_>>());
        let n = last.len(r.get("t").or(r.get("f"))).unwrap_or(0);
        out["points"] = json!(n);
        out["measurements"] = measurements(last, None)["measurements"].clone();
    }
    // noise: the totals and the largest shares; pole-zero: the roots (no waveform series)
    if let Some(on) = r.get("onoise").and_then(|x| x.as_array()) {
        let f = r.get("f").and_then(|x| x.as_array()).cloned().unwrap_or_default();
        let k = f.len();
        let pick: Vec<usize> = if k == 0 { vec![] } else { let mut v = vec![0, k / 2, k - 1]; v.dedup(); v };
        out["output"] = r["output"].clone();
        out["source"] = r["source"].clone();
        out["band"] = json!([f.first(), f.last()]);
        out["onoiseTotal"] = r["onoise_total"].clone();
        out["inoiseTotal"] = r["inoise_total"].clone();
        out["inputUnit"] = r["input_unit"].clone();
        out["density"] = json!(pick.iter().map(|&i| json!({"f": f[i], "onoise": on.get(i), "inoise": r["inoise"].get(i), "gain": r["gain"].get(i)})).collect::<Vec<_>>());
        out["contributors"] = json!(r.get("contribs").and_then(|x| x.as_array()).map(|a| a.iter().take(8).map(|c| json!({"part": c["part"], "type": c["type"], "total": c["total"], "sources": c["sources"].as_array().map(|g| g.iter().map(|g| json!({"name": g["name"], "total": g["total"]})).collect::<Vec<_>>())})).collect::<Vec<_>>()));
        out["noiseless"] = r.get("noiseless").cloned().unwrap_or(json!([]));
        out["unit"] = json!("densities V/sqrt(Hz) (input in inputUnit/sqrt(Hz)), totals rms over the band");
    }
    if r.get("phase_margin").is_some() && r.get("crossings").is_some() {
        for k in ["at", "break_desc", "source", "added_source", "enters", "returns", "crossover", "phase_margin", "gain_margin", "gain_margin_f", "low_gain_db", "crossings", "method"] {
            out[k] = r.get(k).cloned().unwrap_or(Value::Null);
        }
        out["unit"] = json!("crossover and gain_margin_f in Hz, phase_margin in degrees, gain_margin and low_gain_db in dB");
    }
    if r.get("poles").is_some() {
        for k in ["transfer", "poles", "zeros", "gain", "dc_gain", "check"] {
            out[k] = r.get(k).cloned().unwrap_or(Value::Null);
        }
        out["unit"] = json!("re, im in rad/s, f in Hz, q of complex pairs");
    }
    if let Some(d) = r.get("diags") {
        out["diags"] = d.clone();
    }
    out
}

fn measurements(last: &Last, names: Option<&Value>) -> Value {
    let r = &last.v;
    let want: Option<Vec<String>> = names.and_then(|n| n.as_array()).map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_ascii_lowercase())).collect());
    let mut m = serde_json::Map::new();
    if let Some(series) = r.get("series").and_then(|x| x.as_array()) {
        for s in series {
            let name = s["name"].as_str().unwrap_or("?").to_string();
            if let Some(w) = &want {
                if !w.contains(&name.to_ascii_lowercase()) {
                    continue;
                }
            }
            let key = if s.get("values").is_some() { "values" } else { "mag_db" };
            let vals = last.present(s.get(key));
            // a transient carries its time axis ("t"); an AC or DC sweep is averaged by point as before
            let ts = if key == "values" && r.get("analysis").and_then(|a| a.as_str()) == Some("tran") && last.len(r.get("t")).is_some() { Some(last.present(r.get("t"))) } else { None };
            m.insert(name, stats(&vals, ts.as_deref()));
        }
    } else if let (Some(names), Some(v)) = (r.get("net_names").and_then(|x| x.as_array()), r.get("node_v").and_then(|x| x.as_array())) {
        for (n, v) in names.iter().zip(v.iter()) {
            m.insert(format!("V({})", n.as_str().unwrap_or("?")), v.clone());
        }
    }
    let mut out = json!({"analysis": r.get("analysis"), "measurements": m});
    // names asked for that the run does not have used to come back as an empty object without a word
    if want.is_some() {
        let asked: Vec<String> = names.and_then(|n| n.as_array()).map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect()).unwrap_or_default();
        let missing: Vec<&String> = asked.iter().filter(|n| !m.keys().any(|k| k.eq_ignore_ascii_case(n))).collect();
        if !missing.is_empty() {
            out["missing"] = json!(missing);
            out["note"] = json!(format!("No signal named {} in the last run. Signals: {}.", missing.iter().map(|s| s.as_str()).collect::<Vec<_>>().join(", "), signal_names(r).join(", ")));
        }
    }
    out
}

fn signal_names(r: &Value) -> Vec<String> {
    match r.get("series").and_then(|x| x.as_array()) {
        Some(s) => s.iter().filter_map(|s| s["name"].as_str().map(|n| n.to_string())).collect(),
        None => r.get("net_names").and_then(|x| x.as_array()).map(|a| a.iter().map(|n| format!("V({})", n.as_str().unwrap_or("?"))).collect()).unwrap_or_default(),
    }
}

fn waveform(last: &Last, name: &str, a: &Value) -> Result<Value, hub::RpcError> {
    let r = &last.v;
    let series = r.get("series").and_then(|x| x.as_array()).ok_or_else(|| tool_err("The last run (operating point) has no waveforms. Run tran, ac or dc."))?;
    let s = series
        .iter()
        .find(|s| s["name"].as_str().map(|n| n.eq_ignore_ascii_case(name)).unwrap_or(false))
        .ok_or_else(|| tool_err(format!("No signal `{name}` in the last run. Signals: {}.", series.iter().filter_map(|s| s["name"].as_str()).collect::<Vec<_>>().join(", "))))?;
    let x = last.present(r.get("t").or(r.get("f")));
    let max = a.get("maxPoints").and_then(|v| v.as_u64()).unwrap_or(500) as usize;
    let from = a.get("from").and_then(|v| v.as_f64());
    let to = a.get("to").and_then(|v| v.as_f64());
    let (x0, x1) = (x.first().copied().unwrap_or(0.0), x.last().copied().unwrap_or(0.0));
    if let (Some(f), Some(t)) = (from, to) {
        if f >= t {
            return Err(tool_err(format!("get_waveform: `from` ({f}) must be below `to` ({t}).")));
        }
    }
    if from.is_some_and(|f| f > x1) || to.is_some_and(|t| t < x0) {
        return Err(tool_err(format!("get_waveform: the window from {} to {} lies outside the run, which spans {x0} to {x1}.", from.map_or("start".into(), |f| f.to_string()), to.map_or("end".into(), |t| t.to_string()))));
    }
    // null = NaN in the result: dropping it would slide every later sample to the wrong time
    let num = |k: &str| last.col(s.get(k));
    if s.get("values").is_some() {
        let (ox, oy) = decimate(&x, &num("values"), max, from, to);
        Ok(json!({"name": s["name"], "unit": s.get("unit"), "x": ox, "y": oy, "xName": r.get("x_name")}))
    } else {
        let (ox, mag) = decimate(&x, &num("mag_db"), max, from, to);
        let (_, ph) = decimate(&x, &num("phase_deg"), max, from, to);
        Ok(json!({"name": s["name"], "f": ox, "magDb": mag, "phaseDeg": ph}))
    }
}

// ---------------------------------------------------------------- server loop

/// What the agent is told on connecting. The user watches the window: the circuit is built there, step by step.
pub const INSTRUCTIONS: &str = "BetterSPICE circuit simulator. When the BetterSPICE app is running, every tool works on the circuit in the user's window and the user watches each change as you make it (results say mode: app). Build the circuit there, as you go, so the user sees it grow.
Draw it the way an engineer would, every time the user sees it (the window, a file you save or open for them): library symbols only (no create_symbol unless no library symbol fits), real catalog parts where they fit (p.modelId, e.g. a 2N3904 rather than a generic npn), wires between neighbouring parts (net labels only for long runs across the sheet, buses and supply rails or ground), no shorts, no wire through a part or over a pin, no dangling wire ends, no open pins; signal flow left to right, supplies at the top, ground at the bottom, readable spacing. Every drawing call is checked: a call that breaks a rule is refused with the parts, points and fix; fix it, or pass justify with the reason when it really must be drawn that way. Call check_drawing before you show or save a circuit. Quick headless runs only you read may skip this: open_circuit with purpose: \"scratch\".
1. get_circuit to see what is open. To start a new circuit call open_circuit with json {bsc:1, name, parts:[], wires:[], labels:[], probes:[]}: it opens in a new tab and never replaces the user's work.
2. Build in small steps: a few parts with add_part or apply, then their wires, then view_focus on what you just placed so the user's view follows your work. Call screenshot after each stage to check the drawing the user sees.
3. Read get_diags after each stage and fix what it reports before going on.
4. Once the circuit is complete, add probes on the signals that matter, run_live so the user sees it working (set the speed so the behaviour is visible: about one period of the slowest signal per second), and show_trace the key signals. Use simulate or run_analysis for numbers.
Never build a circuit in a file and hand it over while the app is running. If a tool says it cannot reach the BetterSPICE window, stop and tell the user what it says. When the app is not running, tools edit .bsc files headlessly (open_circuit first).
Coordinates are integer grid units, and pins follow docs/DEVICES.md order. Errors are full sentences with a fix.
This server also serves the skill betterspice (skill://betterspice/SKILL.md): the rules for the user's window and headless runs, the circuit model, pin order and tested steps from an empty circuit to measured numbers. Load it before your first build.";

/// Tools that only read the catalog or the parts library: they work the same without the window.
pub const READ_ONLY: [&str; 6] = ["list_parts", "parts_list", "parts_get", "symbols_list", "list_examples", "model_info"];

/// One agent's connection state and the one tool dispatch shared by `bspice mcp` and `bspice app`: forward to the
/// window when it is reachable (mode "app"), refuse edits when the app runs but cannot be reached, else work on
/// files (mode "headless"). The two front ends only parse arguments and print results, so they cannot drift.
pub struct Session {
    agent: String,
    port: u16,
    app: Option<AppConn>,
    last_try: Option<Instant>,
    headless: Headless,
    /// The app seems to run but the connection failed: said once on stderr and with every headless result, so
    /// the agent does not believe its edits reach the window the user is watching.
    app_problem: Option<String>,
    /// `bspice app --headless` / `--file`: files only, as BSPICE_HEADLESS=1.
    force_headless: bool,
    /// Prefix of the stderr notes ("bspice mcp", "bspice app").
    who: &'static str,
    /// `bspice app --scratch`: headless quick runs nobody sees skip the drawing gate (drawing.rs).
    scratch: bool,
}

#[cfg(test)]
type Server = Session;

impl Session {
    pub fn new(agent: String, port: u16) -> Session {
        Session { agent, port, app: None, last_try: None, headless: Headless::default(), app_problem: None, force_headless: false, who: "bspice mcp", scratch: false }
    }

    /// Headless edits are scratch (no drawing gate); the window is always user-facing.
    pub fn set_scratch(&mut self, on: bool) {
        self.scratch = on;
    }

    /// The headless document or the session is scratch.
    pub(crate) fn is_scratch(&self) -> bool {
        self.scratch || self.headless.scratch
    }

    pub(crate) fn set_doc_scratch(&mut self, on: bool) {
        self.headless.scratch = on;
    }

    /// Tools would run in the user's window.
    pub(crate) fn window_reachable(&mut self) -> bool {
        self.app().is_some()
    }

    /// The open circuit document: the window's when it is reachable, else the headless one.
    pub(crate) fn doc_now(&mut self) -> Option<Value> {
        if let Some(app) = self.app() {
            return app.call("get_circuit", json!({}), Duration::from_secs(30)).ok().and_then(|v| v.get("doc").cloned()).filter(|d| d.is_object());
        }
        self.headless.doc.clone()
    }

    /// The file the open circuit saves to (headless; the window's from get_circuit).
    pub(crate) fn doc_path(&mut self) -> Option<String> {
        if let Some(app) = self.app() {
            return app.call("get_circuit", json!({}), Duration::from_secs(30)).ok().and_then(|v| v.get("path").and_then(|p| p.as_str()).map(String::from));
        }
        self.headless.path.as_ref().filter(|_| !self.headless.no_save).map(|p| p.to_string_lossy().to_string())
    }

    /// Files only, never the window (as BSPICE_HEADLESS=1).
    pub fn set_headless(&mut self, on: bool) {
        self.force_headless = on;
    }

    /// The name used in stderr notes.
    pub fn set_name(&mut self, who: &'static str) {
        self.who = who;
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    /// Why the app runs but cannot be used, if it does.
    pub fn app_problem(&self) -> Option<&str> {
        self.app_problem.as_deref()
    }

    /// The headless document state (`bspice app --file` opens its file here).
    pub fn headless_mut(&mut self) -> &mut Headless {
        &mut self.headless
    }

    fn headless_forced(&self) -> bool {
        self.force_headless || headless_env()
    }

    /// Connect if possible and say where tools would run: mode, the app's name and version, the open circuit.
    pub fn status(&mut self) -> Value {
        let forced = self.headless_forced();
        let connected = self.app().is_some();
        let mut v = json!({
            "mode": if connected { "app" } else { "headless" },
            "reachable": connected,
            "running": connected || self.app_problem.is_some(),
            "port": self.port,
            "headlessForced": forced,
            "cliVersion": env!("CARGO_PKG_VERSION"),
            "tokenPath": hub::token_path().to_string_lossy(),
        });
        if let Some(p) = &self.app_problem {
            v["problem"] = json!(p);
        }
        let circuit = |doc: &Value, path: Value, dirty: Value| {
            json!({
                "name": doc.get("name"),
                "path": path,
                "dirty": dirty,
                "parts": doc.get("parts").and_then(|p| p.as_array()).map(|p| p.len()).unwrap_or(0),
                "wires": doc.get("wires").and_then(|p| p.as_array()).map(|p| p.len()).unwrap_or(0),
            })
        };
        if let Some(app) = self.app.as_mut() {
            v["app"] = app.hello.get("app").cloned().unwrap_or(Value::Null);
            v["appVersion"] = app.hello.get("version").cloned().unwrap_or(Value::Null);
            v["author"] = app.hello.get("author").cloned().unwrap_or(Value::Null);
            match app.call("get_circuit", json!({}), Duration::from_secs(10)) {
                Ok(c) => v["circuit"] = circuit(c.get("doc").unwrap_or(&Value::Null), c.get("path").cloned().unwrap_or(Value::Null), c.get("dirty").cloned().unwrap_or(Value::Null)),
                Err(e) => v["circuitError"] = json!(e.message),
            }
        } else {
            let path = self.headless.path.as_ref().map(|p| json!(p.to_string_lossy())).unwrap_or(Value::Null);
            v["circuit"] = match &self.headless.doc {
                Some(d) => circuit(d, path, Value::Null),
                None => Value::Null,
            };
        }
        v
    }

    fn app(&mut self) -> Option<&mut AppConn> {
        if self.headless_forced() {
            return None;
        }
        if self.app.is_none() && self.last_try.map(|t| t.elapsed() > Duration::from_secs(2)).unwrap_or(true) {
            self.last_try = Some(Instant::now());
            match AppConn::connect(self.port, &self.agent) {
                Ok(c) => {
                    eprintln!("{}: connected to BetterSPICE on 127.0.0.1:{} as ai:{}", self.who, self.port, self.agent);
                    self.app = Some(c);
                    self.app_problem = None;
                }
                Err(ConnectFail::NotRunning) => self.app_problem = None,
                Err(ConnectFail::Problem(why)) => {
                    if self.app_problem.as_deref() != Some(why.as_str()) {
                        eprintln!("{}: working headless: {why}", self.who);
                    }
                    self.app_problem = Some(why);
                }
            }
        }
        self.app.as_mut()
    }

    /// The error for a tool that only exists in the app's window.
    fn app_only_err(&self, name: &str) -> hub::RpcError {
        let why = match &self.app_problem {
            // each starts a sentence of the message (HX4-10: "...a browser tab). none is running ...")
            Some(p) => format!("The app could not be reached: {p}"),
            None if self.headless_forced() => "This run is headless (--headless, --file or BSPICE_HEADLESS=1), so the window is not used".to_string(),
            None => format!("None is running on 127.0.0.1:{}", self.port),
        };
        hub::RpcError::new(E_APP_ONLY, format!("`{name}` acts on the user's view, which needs the BetterSPICE app (or `bspice serve` with a browser tab). {why}. Start the app and call it again."))
    }

    /// The app runs but cannot be reached: an edit made headless would go to a file the user does not see, so it is
    /// refused with the reason and the fix (BSPICE_HEADLESS=1 asks for files on purpose).
    fn refuse_headless(&self, name: &str) -> Result<(), hub::RpcError> {
        match &self.app_problem {
            Some(p) if !READ_ONLY.contains(&name) && !self.headless_forced() => Err(hub::RpcError::new(
                E_REFUSED,
                format!(
                    "BetterSPICE is running, but {} cannot reach its window: {p}. Nothing was done, because the user would not see it. Tell the user. Restarting the BetterSPICE app usually fixes it (the agent token is {}). Then call `{name}` again. To work on files the user does not see, start {} with BSPICE_HEADLESS=1{}.",
                    if self.who == "bspice mcp" { "this MCP server" } else { self.who },
                    hub::token_path().display(),
                    self.who,
                    if self.who == "bspice app" { " (or --headless)" } else { "" }
                ),
            )),
            _ => Ok(()),
        }
    }

    /// Run one tool (a name from [`tools`]) through the drawing gate (drawing.rs: what the user sees is drawn with
    /// library symbols, wires and no faults). Ok: the result and where it ran ("app" or "headless").
    pub fn call_tool(&mut self, name: &str, args: &Value) -> Result<(Value, &'static str), hub::RpcError> {
        crate::drawing::gate(self, name, args)
    }

    /// [`Session::call_tool`] without the drawing gate.
    pub(crate) fn call_tool_raw(&mut self, name: &str, args: &Value) -> Result<(Value, &'static str), hub::RpcError> {
        if name == "run_analysis" {
            check_run_analysis_args(args)?;
        }
        if name == "get_events" {
            let who = self.who;
            if let Some(app) = self.app() {
                let alive = app.poll_events();
                let ev = std::mem::take(&mut app.events);
                if let Err(why) = alive {
                    eprintln!("{who}: {why}; working headless");
                    self.app = None;
                    self.app_problem = Some(format!("the connection to the app was lost ({why})"));
                }
                return Ok((json!({"events": ev, "mode": "app"}), "app"));
            }
        }
        if LOCAL_WITH_DOC.contains(&name) {
            if let Some(app) = self.app() {
                let got = match app.call("get_engine_input", json!({}), Duration::from_secs(30)) {
                    Err(e) if e.code == hub::E_METHOD => app.call("get_circuit", json!({}), Duration::from_secs(30)),
                    r => r,
                };
                match got {
                    Ok(v) => {
                        let doc = v.get("doc").cloned().unwrap_or(Value::Null);
                        if !doc.is_object() {
                            return Err(tool_err("The app returned no circuit document. Open a circuit first."));
                        }
                        let path = v.get("path").and_then(|p| p.as_str()).map(PathBuf::from);
                        let text = doc.to_string();
                        let r = match name {
                            "get_report" => report_doc(&text, path.as_deref(), args).map_err(tool_err)?,
                            "export_faust" => faust_doc(&text, path.as_deref(), args)?,
                            _ => verify_doc(&text, path.as_deref()),
                        };
                        return Ok((r, "app"));
                    }
                    Err(e) if e.code == hub::E_NO_UI => self.app = None,
                    Err(e) => return Err(e),
                }
            }
            self.refuse_headless(name)?;
            return self.headless.call(name, args).map(|v| (v, "headless"));
        }
        let forward = !matches!(name, "get_events");
        if forward {
            if let Some(app) = self.app() {
                let timeout = if matches!(name, "simulate" | "tolerance" | "temp_sweep") { Duration::from_secs(600) } else { Duration::from_secs(60) };
                match app.call(name, args.clone(), timeout) {
                    Ok(v) => return Ok((v, "app")),
                    Err(e) if e.code == hub::E_NO_UI => {
                        self.app = None; // app went away: fall back to headless below
                        self.app_problem = Some(format!("the connection to the app was lost ({})", e.message));
                        eprintln!("{}: {}; working headless", self.who, e.message);
                    }
                    Err(e) => return Err(e),
                }
            }
        }
        if APP_ONLY.contains(&name) {
            return Err(self.app_only_err(name));
        }
        self.refuse_headless(name)?;
        self.headless.call(name, args).map(|v| (v, "headless"))
    }
}

/// Every object result says where it ran: "app" (the user's window, they watch it) or "headless" (a file).
pub fn tag_mode(v: &Value, mode: &str) -> Value {
    let mut tagged = v.clone();
    if let Some(o) = tagged.as_object_mut() {
        o.entry("mode").or_insert_with(|| json!(mode));
    }
    tagged
}

/// The PNG bytes of a `screenshot` result (`png` is base64, or a data URL).
pub fn screenshot_png(v: &Value) -> Option<Vec<u8>> {
    let s = v.get("png").and_then(|p| p.as_str())?;
    let b = s.split_once("base64,").map(|(_, b)| b).unwrap_or(s);
    base64::engine::general_purpose::STANDARD.decode(b.trim()).ok()
}

fn content_for(name: &str, v: &Value, mode: &str) -> Value {
    let tagged = tag_mode(v, mode);
    let v = &tagged;
    if name == "screenshot" {
        let b64 = v
            .get("png")
            .and_then(|p| p.as_str())
            .map(|s| s.split_once("base64,").map(|(_, b)| b).unwrap_or(s).to_string());
        if let Some(b) = b64 {
            return json!({"content": [{"type": "image", "data": b, "mimeType": "image/png"}, {"type": "text", "text": format!("screenshot ({mode})")}]});
        }
    }
    const MAX: usize = 200_000;
    let mut text = serde_json::to_string(v).unwrap_or_default();
    if text.len() <= MAX {
        return json!({"content": [{"type": "text", "text": text}]});
    }
    // Too big for one result. A cut through the JSON text left the agent with JSON it cannot parse (list_examples
    // with 500+ examples did): a list keeps as many whole items as fit, anything else becomes a valid object.
    if let Some(items) = v.as_array() {
        let (mut lo, mut hi) = (0usize, items.len());
        while lo < hi {
            let mid = (lo + hi + 1) / 2;
            if serde_json::to_string(&items[..mid]).map(|t| t.len()).unwrap_or(usize::MAX) <= MAX {
                lo = mid;
            } else {
                hi = mid - 1;
            }
        }
        let shown = serde_json::to_string(&items[..lo]).unwrap_or_default();
        let note = format!("Showing the first {lo} of {} items (the full list is too large for one result). Narrow it with the tool's filters (query, category) or page with offset / limit.", items.len());
        return json!({"content": [{"type": "text", "text": shown}, {"type": "text", "text": note}]});
    }
    // never cut inside a multi-byte character (part names, units like "Ω" or "µ" are not ASCII)
    let mut cut = MAX;
    while !text.is_char_boundary(cut) {
        cut -= 1;
    }
    let size = text.len();
    text.truncate(cut);
    let wrapped = json!({
        "truncated": true,
        "bytes": size,
        "note": format!("The {name} result is {size} bytes, more than one result holds. `partial` is its first {cut} bytes of JSON text. Use get_waveform with maxPoints / from / to, or narrower arguments."),
        "partial": text,
    });
    json!({"content": [{"type": "text", "text": wrapped.to_string()}]})
}

/// `handle`, but a panic in a tool answers that request with an error and the server goes on: it used to end the server,
/// and the agent lost the open document and every later call.
fn handle_guarded(srv: &mut Session, msg: &Value) -> Option<Value> {
    guarded(msg, || handle(srv, msg))
}

fn guarded(msg: &Value, f: impl FnOnce() -> Option<Value>) -> Option<Value> {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)) {
        Ok(r) => r,
        Err(p) => {
            let what = p.downcast_ref::<String>().map(|s| s.as_str()).or_else(|| p.downcast_ref::<&str>().copied()).unwrap_or("no message");
            let name = msg.pointer("/params/name").and_then(|v| v.as_str()).or_else(|| msg.get("method").and_then(|v| v.as_str())).unwrap_or("?");
            let text = format!("Internal error in bspice mcp while handling `{name}`: {what}. The server is still running. Report this with the arguments of the call.");
            eprintln!("bspice mcp: {text}");
            msg.get("id").map(|id| hub::rpc_response(id, Err(hub::RpcError::new(-32603, text))))
        }
    }
}

/// The reply to one parsed line: a message, or a batch (an empty batch and a message that is not an object are
/// Invalid Request errors with id null, as JSON-RPC 2.0 says: a client waiting for them would wait for good).
fn reply_to(srv: &mut Session, parsed: &Value) -> Option<Value> {
    match parsed {
        Value::Array(batch) if batch.is_empty() => Some(hub::rpc_response(&Value::Null, Err(hub::RpcError::new(-32600, "Invalid Request: an empty batch.")))),
        Value::Array(batch) => {
            let r: Vec<Value> = batch.iter().filter_map(|m| handle_guarded(srv, m)).collect();
            if r.is_empty() {
                None
            } else {
                Some(Value::Array(r))
            }
        }
        msg => handle_guarded(srv, msg),
    }
}

fn handle(srv: &mut Session, msg: &Value) -> Option<Value> {
    if !msg.is_object() {
        return Some(hub::rpc_response(&Value::Null, Err(hub::RpcError::new(-32600, "Invalid Request: a JSON-RPC message is an object."))));
    }
    let id = msg.get("id").cloned();
    let Some(method) = msg.get("method").and_then(|m| m.as_str()) else {
        // a JSON-RPC response from the client (we send no requests) or a malformed message: never answer a response
        return if msg.get("result").is_some() || msg.get("error").is_some() { None } else { id.map(|id| hub::rpc_response(&id, Err(hub::RpcError::new(-32600, "Invalid Request: the message has no `method`.")))) };
    };
    let params = msg.get("params").cloned().unwrap_or(Value::Null);
    // MCP revision 2026-07-28 ("modern"): no initialize, every request names its version and the client's capabilities
    // in _meta, and every result says resultType. A request without that _meta is served as before (2025-06-18 and
    // older, after initialize). Both eras work in one process (dual-era server, basic/versioning).
    let meta = params.get("_meta");
    let requested = meta.and_then(|m| m.get(META_VERSION)).and_then(|v| v.as_str());
    let modern = requested.is_some() || method == "server/discover";
    if let Some(v) = requested {
        if v != MODERN {
            let e = hub::RpcError { code: E_UNSUPPORTED_VERSION, message: "Unsupported protocol version".into(), data: Some(json!({"supported": [MODERN], "requested": v})) };
            return id.map(|id| hub::rpc_response(&id, Err(e)));
        }
        if meta.and_then(|m| m.get(META_CAPS)).map(|c| !c.is_object()).unwrap_or(true) {
            let e = hub::RpcError::new(hub::E_PARAMS, format!("Invalid params: a {MODERN} request carries _meta[\"{META_CAPS}\"]."));
            return id.map(|id| hub::rpc_response(&id, Err(e)));
        }
        if let Some(n) = meta.and_then(|m| m.pointer(&format!("/{}/name", META_CLIENT.replace('/', "~1")))).and_then(|v| v.as_str()) {
            if std::env::var("BSPICE_AGENT_NAME").is_err() {
                srv.agent = hub::sanitize_agent(n);
            }
        }
    }
    let uri_param = || params.get("uri").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let result: Result<Value, hub::RpcError> = match method {
        "server/discover" => Ok(json!({
            "supportedVersions": [MODERN],
            "capabilities": server_capabilities(true),
            "instructions": instructions()
        })),
        "initialize" => {
            if let Some(n) = params.pointer("/clientInfo/name").and_then(|v| v.as_str()) {
                if std::env::var("BSPICE_AGENT_NAME").is_err() {
                    srv.agent = hub::sanitize_agent(n);
                }
            }
            let pv = params.get("protocolVersion").and_then(|v| v.as_str()).unwrap_or(PROTOCOL).to_string();
            Ok(json!({
                "protocolVersion": pv,
                "capabilities": server_capabilities(false),
                "serverInfo": {"name": "bspice", "title": "BetterSPICE", "version": env!("CARGO_PKG_VERSION")},
                "instructions": instructions()
            }))
        }
        "notifications/initialized" | "initialized" | "notifications/cancelled" => return None,
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({"tools": tools()})),
        "tools/call" => {
            let name = params.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            if !tools().iter().any(|t| t["name"] == name.as_str()) {
                Err(hub::RpcError::new(hub::E_PARAMS, format!("Unknown tool `{name}`. Call tools/list for the available tools.")))
            } else {
                match srv.call_tool(&name, &args) {
                    Ok((v, mode)) => {
                        let mut c = content_for(&name, &v, mode);
                        if let (Some(p), "headless", Some(items)) = (&srv.app_problem, mode, c["content"].as_array_mut()) {
                            items.push(json!({"type": "text", "text": format!("Note: this ran headless on files, NOT in the BetterSPICE window: {p}.")}));
                        }
                        Ok(c)
                    }
                    // Tool errors are results with isError so the model sees the message.
                    Err(e) => {
                        let e = clip_error(&e);
                        let mut text = e.message.clone();
                        if let Some(d) = &e.data {
                            text.push_str(&format!("\n{d}"));
                        }
                        Ok(json!({"content": [{"type": "text", "text": text}], "isError": true}))
                    }
                }
            }
        }
        // the skill files (crates/bs-cli/skills), as resources for every client and through the Skills extension
        "resources/list" => Ok(crate::mcp_skills::resources()),
        "resources/templates/list" => Ok(json!({"resourceTemplates": []})),
        "resources/read" => {
            let u = uri_param();
            crate::mcp_skills::read(&u).ok_or_else(|| hub::RpcError::new(hub::E_PARAMS, format!("Unknown resource `{u}`. resources/list names them.")))
        }
        "skills/list" => Ok(crate::mcp_skills::list()),
        "skills/get" => {
            let u = uri_param();
            crate::mcp_skills::get(&u).ok_or_else(|| hub::RpcError::new(hub::E_PARAMS, format!("Unknown skill `{u}`. skills/list names them.")))
        }
        "prompts/list" => Ok(json!({"prompts": []})),
        _ => Err(hub::RpcError::new(hub::E_METHOD, format!("Method `{method}` is not supported by bspice mcp."))),
    };
    let id = id?; // notifications get no reply
    let result = if modern { result.map(|v| modern_result(method, v)) } else { result };
    Some(hub::rpc_response(&id, result.map_err(|e| clip_error(&e))))
}

/// The MCP revision with per-request metadata (server/discover, the Skills extension in Claude Code).
pub const MODERN: &str = "2026-07-28";
const META_VERSION: &str = "io.modelcontextprotocol/protocolVersion";
const META_CAPS: &str = "io.modelcontextprotocol/clientCapabilities";
const META_CLIENT: &str = "io.modelcontextprotocol/clientInfo";
const META_SERVER: &str = "io.modelcontextprotocol/serverInfo";
/// UnsupportedProtocolVersionError (basic/versioning).
pub const E_UNSUPPORTED_VERSION: i64 = -32022;
/// The extension that serves skills (SEP-2640).
pub const SKILLS_EXTENSION: &str = "io.modelcontextprotocol/skills";

/// What the server offers: tools, the skill files as resources, and the Skills extension (no directory reads). With
/// BSPICE_MCP_SKILLS=0 (mcp_skills::enabled) neither the extension nor the resources.
fn server_capabilities(modern: bool) -> Value {
    let tools = if modern { json!({}) } else { json!({"listChanged": false}) };
    if !crate::mcp_skills::enabled() {
        return json!({"tools": tools});
    }
    json!({"tools": tools, "resources": {}, "extensions": {SKILLS_EXTENSION: {}}})
}

/// The instructions, without the sentence about the skill when the skill is switched off.
fn instructions() -> String {
    if crate::mcp_skills::enabled() {
        INSTRUCTIONS.to_string()
    } else {
        INSTRUCTIONS.split("\nThis server also serves the skill betterspice").next().unwrap_or(INSTRUCTIONS).to_string()
    }
}

/// A modern result: resultType, the caching hints the cacheable operations must carry, and the server's name.
fn modern_result(method: &str, mut v: Value) -> Value {
    if let Some(o) = v.as_object_mut() {
        o.insert("resultType".into(), json!("complete"));
        if matches!(method, "server/discover" | "tools/list" | "prompts/list" | "resources/list" | "resources/templates/list" | "resources/read" | "skills/list" | "skills/get") {
            o.insert("ttlMs".into(), json!(crate::mcp_skills::TTL_MS));
            o.insert("cacheScope".into(), json!("public"));
        }
        let meta = o.entry("_meta").or_insert_with(|| json!({}));
        if let Some(m) = meta.as_object_mut() {
            m.insert(META_SERVER.into(), json!({"name": "bspice", "title": "BetterSPICE", "version": env!("CARGO_PKG_VERSION")}));
        }
    }
    v
}

/// Longest text an error answer carries in one string (its message, each string of its data).
pub const ERROR_TEXT_MAX: usize = 1000;

/// `s` cut to about `max` bytes: its start and its end, with how much was left out between them.
pub fn clip_text(s: &str, max: usize) -> String {
    if s.len() <= max {
        return s.to_string();
    }
    let cut = |at: usize, fwd: bool| {
        let mut i = at.min(s.len());
        while !s.is_char_boundary(i) {
            if fwd {
                i += 1
            } else {
                i -= 1
            }
        }
        i
    };
    let head = cut(max * 2 / 3, false);
    let tail = cut(s.len() - max / 4, true);
    format!("{} [... {} characters left out ...] {}", &s[..head], s[head..tail].chars().count(), &s[tail..])
}

fn clip_value(v: &mut Value) {
    match v {
        Value::String(t) if t.len() > ERROR_TEXT_MAX => *t = clip_text(t, ERROR_TEXT_MAX),
        Value::Array(a) => a.iter_mut().for_each(clip_value),
        Value::Object(o) => o.values_mut().for_each(clip_value),
        _ => {}
    }
}

/// An error with every long text in it cut short (W4-01 / D52: an argument of 1 MB came back twice, in the message
/// and in the diagnostics of the data). What the caller sent is not worth echoing past its first words.
pub fn clip_error(e: &hub::RpcError) -> hub::RpcError {
    let mut data = e.data.clone();
    if let Some(d) = data.as_mut() {
        clip_value(d);
    }
    hub::RpcError { code: e.code, message: clip_text(&e.message, ERROR_TEXT_MAX), data }
}

/// `BSPICE_PORT`, or the default port; a value that is not a port is reported instead of silently ignored.
pub fn env_port() -> u16 {
    match std::env::var("BSPICE_PORT") {
        Ok(s) => match s.trim().parse::<u16>() {
            Ok(p) if p > 0 => p,
            _ => {
                eprintln!("bspice: BSPICE_PORT={s} is not a TCP port (1 to 65535). Using {DEFAULT_PORT}");
                DEFAULT_PORT
            }
        },
        Err(_) => DEFAULT_PORT,
    }
}

pub fn run_stdio() -> ExitCode {
    let port = env_port();
    let agent = std::env::var("BSPICE_AGENT_NAME").map(|s| hub::sanitize_agent(&s)).unwrap_or_else(|_| "agent".into());
    let mut srv = Session::new(agent, port);
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();
    let mut input = stdin.lock();
    let mut raw = Vec::new();
    loop {
        // bytes, not `lines()`: one line that is not UTF-8 used to end the server (exit 0) without a word
        raw.clear();
        match input.read_until(b'\n', &mut raw) {
            Ok(0) => break,
            Ok(_) => {}
            Err(e) => {
                eprintln!("bspice mcp: cannot read stdin: {e}");
                return ExitCode::from(1);
            }
        }
        let text = String::from_utf8_lossy(&raw);
        // a client that writes a UTF-8 byte-order mark first (PowerShell pipes) got a parse error for its first request
        let line = text.trim().trim_start_matches('\u{feff}');
        if line.is_empty() {
            continue;
        }
        let reply = match serde_json::from_str::<Value>(line) {
            Ok(parsed) => reply_to(&mut srv, &parsed),
            Err(e) => Some(json!({"jsonrpc": "2.0", "id": null, "error": {"code": -32700, "message": format!("Parse error: {e}")}})),
        };
        if let Some(r) = reply {
            // the client closed its end: nothing more can be answered
            if writeln!(stdout, "{r}").and_then(|_| stdout.flush()).is_err() {
                break;
            }
        }
    }
    ExitCode::SUCCESS
}

#[cfg(test)]
mod platform_tests {
    use super::*;

    /// A NaN point (null in the result) keeps its place: dropping it slid every later sample to the wrong time.
    #[test]
    fn a_waveform_keeps_its_nan_points_in_place() {
        let r = json!({"t": [0.0, 1.0, 2.0, 3.0], "series": [{"name": "V(A)", "values": [1.0, null, 3.0, 4.0]}]});
        let w = waveform(&r.into(), "V(A)", &json!({})).unwrap();
        assert_eq!(w["x"], json!([0.0, 1.0, 2.0, 3.0]));
        assert_eq!(w["y"], json!([1.0, null, 3.0, 4.0]));
    }

    /// V1 (owner, 28 Nov): an empty schematic has nothing to run. simulate, tolerance and temp_sweep said "The circuit has
    /// no ground", which sent an agent looking for a ground. Now they say the schematic is empty, and run again once a
    /// part is on it.
    #[test]
    fn an_empty_schematic_is_not_run() {
        let mut h = Headless::default();
        h.call("open_circuit", &json!({"json": {"bsc": 1, "name": "e", "parts": [], "wires": [], "labels": [], "probes": []}})).unwrap();
        for (name, args) in [("simulate", json!({"analysis": "op"})), ("simulate", json!({"analysis": "tran", "stop": "1m"})), ("tolerance", json!({"analysis": "op", "runs": 2})), ("temp_sweep", json!({"analysis": "op"}))] {
            let e = h.call(name, &args).expect_err(name);
            assert_eq!(e.message, EMPTY_TOOL, "{name}");
        }
        h.call("apply", &json!({"ops": [
            {"op": "add", "part": {"type": "vdc", "id": "V1", "pins": [[0, 0], [0, 4]], "p": {"v": 5}}},
            {"op": "add", "part": {"type": "res", "id": "R1", "pins": [[0, 0], [0, 4]], "p": {"r": 1000}}},
            {"op": "add", "part": {"type": "gnd", "id": "G1", "pins": [[0, 4]]}}
        ]})).unwrap();
        h.call("simulate", &json!({"analysis": "op"})).expect("a circuit with parts runs");
    }

    /// export_faust works on the open document: the Baxandall tone control comes out as a dk program with its two
    /// potentiometers as live sliders; `out` writes the text, and an unknown option is refused with its name.
    #[test]
    fn export_faust_writes_a_dk_program_with_live_controls() {
        let mut h = Headless::default();
        let bsc = format!("{}/../../examples/audio/baxandall-bass-treble-tone-control-op-amp.bsc", env!("CARGO_MANIFEST_DIR"));
        h.call("open_circuit", &json!({"path": bsc})).unwrap();
        let out = std::env::temp_dir().join(format!("bs-mcp-faust-{}.dsp", std::process::id()));
        let r = h.call("export_faust", &json!({"method": "dk", "sr": [48000], "out": out.to_string_lossy()})).unwrap();
        assert_eq!(r["method"], "dk", "{r}");
        assert_eq!(r["controls"], json!(["P1", "P2"]), "{r}");
        let text = r["text"].as_str().unwrap();
        assert!(text.contains("hslider(\"P1\""), "{text}");
        assert_eq!(std::fs::read_to_string(&out).unwrap(), text);
        let _ = std::fs::remove_file(&out);
        let e = h.call("export_faust", &json!({"metod": "dk"})).expect_err("unknown option");
        assert!(e.message.contains("metod"), "{}", e.message);
    }

    /// A run held as columns (bs_cols markers, 8 bytes a number) answers simulate, get_waveform, get_measurements and
    /// measure exactly as the same run held as a plain Value; measure gives the columns back.
    #[test]
    fn a_run_held_as_columns_answers_as_the_plain_value() {
        let mut h = Headless::default();
        h.call("open_circuit", &json!({"json": {"bsc": 1, "name": "rc", "parts": [], "wires": [], "labels": [], "probes": [], "sim": {}}})).unwrap();
        h.call("apply", &json!({"ops": [
            {"op": "add", "part": {"type": "vsin", "id": "V1", "pins": [[0, 0], [0, 4]], "p": {"amp": 1, "freq": 1000}}},
            {"op": "add", "part": {"type": "res", "id": "R1", "pins": [[0, 0], [8, 0]], "p": {"r": 1000}}},
            {"op": "add", "part": {"type": "cap", "id": "C1", "pins": [[8, 0], [8, 4]], "p": {"c": 1e-7}}},
            {"op": "add", "part": {"type": "gnd", "id": "G1", "pins": [[0, 4]]}},
            {"op": "wire", "a": [0, 4], "b": [8, 4]},
            {"op": "label", "name": "OUT", "at": [8, 0]}
        ]})).unwrap();
        let args = json!({"analysis": "tran", "stop": 0.002, "maxStep": 1e-5});
        let summary = h.call("simulate", &args).unwrap();
        let held = h.last.clone().unwrap();
        assert!(held.v["t"].get(bs_cols::KEY).is_some() && !held.cols.is_empty(), "the run is held as columns");
        assert!(held.v["series"].as_array().unwrap().iter().all(|s| s["values"].get(bs_cols::KEY).is_some()), "every signal is a column");
        let doc = h.doc.as_ref().unwrap().to_string();
        let mut plain: Last = crate::sim::simulate_in(&doc, None, "tran", &args).unwrap().into();
        assert!(plain.v["t"].is_array(), "no scope, a plain result");
        assert_eq!(summary, sim_summary(&plain));
        for w in [json!({"name": "V(OUT)", "maxPoints": 50}), json!({"name": "I(R1)", "from": 5e-4, "to": 1.5e-3}), json!({"name": "v(out)", "maxPoints": 100000})] {
            let mut got = h.call("get_waveform", &w).unwrap();
            got.as_object_mut().unwrap().remove("mode");
            assert_eq!(got, waveform(&plain, w["name"].as_str().unwrap(), &w).unwrap(), "{w}");
        }
        let defs = json!({"measurements": [{"name": "pp", "kind": "pp", "signal": "V(OUT)"}, {"name": "rms", "kind": "rms", "signal": "I(R1)"}, {"name": "f", "kind": "freq", "signal": "V(OUT)"}]});
        let mut m = h.call("measure", &defs).unwrap();
        m.as_object_mut().unwrap().remove("mode");
        let d = crate::tol_cmd::defs_of(&defs, &json!({})).unwrap();
        assert_eq!(m, crate::tol_cmd::evaluate(&d, &plain.v, &mut plain.cols).unwrap());
        let g = h.call("get_measurements", &json!({"names": ["V(OUT)", "V(NOPE)"]})).unwrap();
        assert_eq!(g["measurements"], measurements(&plain, Some(&json!(["V(OUT)", "V(NOPE)"])))["measurements"]);
        assert_eq!(h.last.as_ref().unwrap().cols, held.cols, "measure gave every column back");
    }

    /// Only the columns the result names are kept (each once), and a NaN reads as the null of a plain result.
    #[test]
    fn held_columns_keep_only_what_the_result_names() {
        let n = 70;
        let t: Vec<f64> = (0..n).map(|i| i as f64).collect();
        let mut y: Vec<f64> = (0..n).map(|i| (i * i) as f64).collect();
        y[3] = f64::NAN;
        y[9] = f64::INFINITY;
        let held = Last::new(json!({"analysis": "tran", "t": {"$col": 2}, "series": [{"name": "V(A)", "unit": "V", "values": {"$col": 0}}]}), vec![y.clone(), vec![5.0; 99], t.clone()]);
        assert_eq!(held.cols.len(), 2, "the stale column 1 is dropped");
        assert_eq!(held.cols[bs_cols::marker_of(&held.v["t"]).unwrap()], t, "renumbered markers point at their own columns");
        let plain: Last = json!({"analysis": "tran", "t": t, "series": [{"name": "V(A)", "unit": "V", "values": y}]}).into();
        assert!(plain.v["series"][0]["values"][9].is_null(), "inf is null in a plain result");
        assert_eq!(sim_summary(&held), sim_summary(&plain));
        let a = json!({"maxPoints": 20});
        assert_eq!(waveform(&held, "V(A)", &a).unwrap(), waveform(&plain, "V(A)", &a).unwrap());
    }

    #[test]
    fn a_panicking_tool_answers_with_an_error() {
        let hook = std::panic::take_hook();
        std::panic::set_hook(Box::new(|_| {}));
        let msg = json!({"jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": {"name": "apply"}});
        let r = guarded(&msg, || panic!("boom {}", 1)).expect("a reply");
        std::panic::set_hook(hook);
        assert_eq!(r["id"], 7);
        let m = r["error"]["message"].as_str().unwrap();
        assert!(m.contains("`apply`") && m.contains("boom 1"), "{m}");
        assert_eq!(guarded(&json!({"method": "x"}), || panic!("notification")), None, "no id, no reply");
        assert_eq!(guarded(&msg, || Some(json!(1))), Some(json!(1)));
    }

    #[test]
    fn transient_mean_and_rms_follow_time_not_the_sample_count() {
        // 0 / 10 V square, 30 % high, sampled densely on the edges and sparsely on the flats (an adaptive engine's steps)
        let (mut t, mut v) = (vec![], vec![]);
        for k in 0..10 {
            let t0 = k as f64 * 1e-3;
            for (dt, y) in [(0.0, 0.0), (1e-6, 10.0), (150e-6, 10.0), (299e-6, 10.0), (300e-6, 10.0), (301e-6, 0.0), (700e-6, 0.0)] {
                t.push(t0 + dt);
                v.push(y);
            }
        }
        t.push(10e-3);
        v.push(0.0);
        let s = stats(&v, Some(&t));
        assert!((s["mean"].as_f64().unwrap() - 3.0).abs() < 0.05, "{s}");
        assert!((s["rms"].as_f64().unwrap() - 0.3f64.sqrt() * 10.0).abs() < 0.1, "{s}");
        // without a time axis (an AC or DC sweep) the plain mean is kept
        let p = stats(&v, None);
        assert!((p["mean"].as_f64().unwrap() - v.iter().sum::<f64>() / v.len() as f64).abs() < 1e-12);
    }

    #[test]
    fn run_analysis_refuses_a_misnamed_argument() {
        assert!(check_run_analysis_args(&json!({"analysis": "ac", "fStart": "10", "fStop": "1meg", "ptsPerDec": 20})).is_ok());
        assert!(check_run_analysis_args(&json!({})).is_ok());
        let e = check_run_analysis_args(&json!({"kind": "ac"})).unwrap_err();
        assert!(e.message.contains("no parameter `kind`") && e.message.contains("named by `analysis`"), "{}", e.message);
        let e = check_run_analysis_args(&json!({"analysis": "tran", "stopp": "1m"})).unwrap_err();
        assert!(e.message.contains("`stopp`") && e.message.contains("It takes: analysis, all, stop"), "{}", e.message);
    }

    #[test]
    fn slug_matches_the_editor() {
        assert_eq!(slug("AP2112K-3.3TRG1"), "ap2112k-3.3trg1");
        assert_eq!(slug("  My Part / v2 "), "my-part-v2");
        assert_eq!(slug("///"), "part");
    }

    #[test]
    fn symbol_check_names_the_pin() {
        let ok = json!({"id": "x", "pins": [{"name": "A", "number": "1", "at": [-2, 0]}, {"name": "B", "number": "2", "at": [2, 0]}]});
        assert_eq!(check_symbol(&ok).unwrap(), "x");
        let off = json!({"id": "x", "pins": [{"name": "EN", "number": "1", "at": [3.5, 1]}]});
        assert!(check_symbol(&off).unwrap_err().message.contains("\"EN\".at [3.5,1] is off the 20 px grid"));
        let huge = json!({"id": "x", "pins": [{"name": "A", "number": "1", "at": [3000000000i64, 0]}]});
        assert!(check_symbol(&huge).is_err());
        let dup = json!({"id": "x", "pins": [{"name": "A", "number": "1", "at": [0, 0]}, {"name": "B", "number": "2", "at": [0, 0]}]});
        assert!(check_symbol(&dup).unwrap_err().message.contains("shares point"));
        assert!(check_symbol(&json!({"pins": []})).unwrap_err().message.contains("symbol.id"));
    }

    #[test]
    fn report_text_drops_markup() {
        let t = html_text("<html><style>p{}</style><h1>LDO</h1><p>V(OUT) &amp; 3.3&nbsp;V</p><img src='data:x'><svg><g/></svg></html>", 1000);
        assert!(t.contains("LDO\n"), "{t}");
        assert!(t.contains("V(OUT) & 3.3 V"), "{t}");
        assert!(t.contains("[image]") && t.contains("[schematic]") && !t.contains("p{}"), "{t}");
        assert!(html_text(&"x".repeat(50), 10).starts_with("xxxxxxxxxx ...(truncated"));
    }

    #[test]
    fn big_results_are_cut_on_a_char_boundary() {
        // the euro sign is 3 bytes: byte 200000 of the JSON text falls inside a character
        let v = json!({"s": "\u{20ac}".repeat(90_000)});
        let c = content_for("get_waveform", &v, "app");
        let t = c["content"][0]["text"].as_str().unwrap();
        // still JSON the agent can parse, saying what happened
        let w: Value = serde_json::from_str(t).expect("valid JSON");
        assert_eq!(w["truncated"], true);
        assert!(w["note"].as_str().unwrap().contains("maxPoints"));
        assert!(t.len() < 260_000);
        // a long list keeps whole items
        let list: Vec<Value> = (0..5000).map(|i| json!({"name": format!("example {i}"), "description": "x".repeat(60)})).collect();
        let c = content_for("list_examples", &Value::Array(list), "headless");
        let items: Vec<Value> = serde_json::from_str(c["content"][0]["text"].as_str().unwrap()).expect("valid JSON list");
        assert!(items.len() > 1000 && items.len() < 5000, "{}", items.len());
        assert!(c["content"][1]["text"].as_str().unwrap().contains("of 5000 items"));
    }

    #[test]
    fn agent_names_survive_the_connect_url() {
        use tungstenite::client::IntoClientRequest;
        for raw in ["Claude Code", "Claud\u{e9}", "\u{65e5}\u{672c}\u{8a9e} agent", "a&b=c#d%e", "x.y_z-1"] {
            let name = hub::sanitize_agent(raw); // what `initialize` stores
            let u = agent_url(47800, "tok", &name);
            let req = u.as_str().into_client_request().unwrap_or_else(|e| panic!("{u} is not a valid URL: {e}"));
            let q = req.uri().query().unwrap().to_string();
            let back = hub::pct_decode(q.split_once("agent=").unwrap().1);
            assert_eq!(back, name, "{u}");
        }
    }

    fn modern(id: i64, method: &str, mut params: Value) -> Value {
        params["_meta"] = json!({"io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientInfo": {"name": "claude-code", "version": "2.1.331"}, "io.modelcontextprotocol/clientCapabilities": {}});
        json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params})
    }

    /// MCP 2026-07-28 (dual-era): server/discover answers with the version, the capabilities and the Skills extension;
    /// every modern result carries resultType and, for the cacheable ones, ttlMs and cacheScope; another version is
    /// UnsupportedProtocolVersionError with the supported list; a modern request without client capabilities is refused.
    #[test]
    fn the_2026_revision_is_served_beside_the_old_handshake() {
        let mut srv = Server::new("t".into(), 1);
        let d = handle(&mut srv, &modern(1, "server/discover", json!({}))).unwrap()["result"].clone();
        assert_eq!(d["supportedVersions"], json!([MODERN]));
        assert_eq!(d["capabilities"]["extensions"][SKILLS_EXTENSION], json!({}), "skills, no directory reads");
        assert!(d["capabilities"]["tools"].is_object() && d["capabilities"]["resources"].is_object());
        assert_eq!((d["resultType"].as_str(), d["cacheScope"].as_str()), (Some("complete"), Some("public")));
        assert!(d["ttlMs"].as_u64().unwrap() > 0);
        assert_eq!(d["_meta"]["io.modelcontextprotocol/serverInfo"]["name"], "bspice");
        assert!(d["instructions"].as_str().unwrap().contains("skill://betterspice/SKILL.md"));
        assert_eq!(srv.agent, "claude-code", "the client's name from _meta, as initialize takes it");

        let t = handle(&mut srv, &modern(2, "tools/list", json!({}))).unwrap()["result"].clone();
        assert!(t["tools"].as_array().unwrap().len() > 30);
        assert_eq!((t["resultType"].as_str(), t["cacheScope"].as_str()), (Some("complete"), Some("public")));
        let p = handle(&mut srv, &modern(3, "ping", json!({}))).unwrap()["result"].clone();
        assert_eq!(p["resultType"], "complete");
        assert!(p.get("ttlMs").is_none(), "ping is not cacheable");

        let mut old = modern(4, "tools/list", json!({}));
        old["params"]["_meta"]["io.modelcontextprotocol/protocolVersion"] = json!("1900-01-01");
        let e = handle(&mut srv, &old).unwrap()["error"].clone();
        assert_eq!(e["code"], E_UNSUPPORTED_VERSION);
        assert_eq!(e["data"], json!({"supported": [MODERN], "requested": "1900-01-01"}));
        let mut nocaps = modern(5, "tools/list", json!({}));
        nocaps["params"]["_meta"].as_object_mut().unwrap().remove("io.modelcontextprotocol/clientCapabilities");
        assert_eq!(handle(&mut srv, &nocaps).unwrap()["error"]["code"], -32602);

        // the old handshake is unchanged, plus the resources capability; its results carry no modern fields
        let i = handle(&mut srv, &json!({"jsonrpc": "2.0", "id": 6, "method": "initialize", "params": {"protocolVersion": "2025-06-18", "clientInfo": {"name": "x"}}})).unwrap()["result"].clone();
        assert_eq!(i["protocolVersion"], "2025-06-18");
        assert_eq!(i["capabilities"]["tools"], json!({"listChanged": false}));
        assert!(i["capabilities"]["resources"].is_object());
        let lt = handle(&mut srv, &json!({"jsonrpc": "2.0", "id": 7, "method": "tools/list"})).unwrap()["result"].clone();
        assert!(lt.get("resultType").is_none() && lt.get("ttlMs").is_none());
    }

    /// The Skills extension (SEP-2640): skills/list with the frontmatter and the manifest, skills/get by the SKILL.md uri,
    /// resources/read of every file in the manifest with the digest and size it names; unknown uris are Invalid params.
    #[test]
    fn the_betterspice_skill_is_listed_got_and_read() {
        use sha2::Digest;
        let mut srv = Server::new("t".into(), 1);
        let l = handle(&mut srv, &modern(1, "skills/list", json!({}))).unwrap()["result"].clone();
        assert_eq!(l["resultType"], "complete");
        assert!(l["ttlMs"].as_u64().is_some() && l["cacheScope"] == "public");
        let s = l["skills"][0].clone();
        assert_eq!(s["uri"], "skill://betterspice/SKILL.md");
        assert_eq!(s["frontmatter"]["name"], "betterspice");
        let g = handle(&mut srv, &modern(2, "skills/get", json!({"uri": "skill://betterspice/SKILL.md"}))).unwrap()["result"].clone();
        assert_eq!(g["skill"], s);
        assert_eq!(g["resultType"], "complete");
        for f in s["resources"].as_array().unwrap() {
            let r = handle(&mut srv, &modern(3, "resources/read", json!({"uri": f["uri"]}))).unwrap()["result"].clone();
            let text = r["contents"][0]["text"].as_str().unwrap();
            assert_eq!(text.len() as u64, f["size"].as_u64().unwrap());
            let hex: String = sha2::Sha256::digest(text.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
            assert_eq!(f["digest"].as_str().unwrap(), format!("sha256:{hex}"));
            assert_eq!(r["cacheScope"], "public");
        }
        let skill_md = handle(&mut srv, &modern(4, "resources/read", json!({"uri": "skill://betterspice/SKILL.md"}))).unwrap()["result"]["contents"][0]["text"].as_str().unwrap().to_string();
        assert_eq!(crate::mcp_skills::frontmatter(&skill_md), s["frontmatter"], "the frontmatter in the list is the file's");
        for (m, u) in [("skills/get", "skill://nope/SKILL.md"), ("resources/read", "skill://betterspice/nope.md"), ("resources/read", "file:///etc/passwd")] {
            assert_eq!(handle(&mut srv, &modern(5, m, json!({"uri": u}))).unwrap()["error"]["code"], -32602, "{m} {u}");
        }
        // a client without the extension sees the files as plain resources (the old handshake too)
        let r = handle(&mut srv, &json!({"jsonrpc": "2.0", "id": 6, "method": "resources/list"})).unwrap()["result"].clone();
        let uris: Vec<&str> = r["resources"].as_array().unwrap().iter().map(|x| x["uri"].as_str().unwrap()).collect();
        assert_eq!(uris, ["skill://betterspice/SKILL.md", "skill://betterspice/references/circuits.md", "skill://betterspice/references/analysis.md", "skill://betterspice/references/drawing.md"]);
    }

    /// Owner rule (28 Nov): a circuit the user will see is drawn, not tied together with net labels. Through the MCP
    /// server itself (tools/call, both protocol eras): a near label tie (LABEL_TIE) and a circuit routed by labels with
    /// its parts far apart (LABEL_ROUTED) are refused as tool errors naming the rule and changing nothing; the same ops
    /// pass in a circuit opened with purpose "scratch", and pass with an explicit justify, which is recorded.
    #[test]
    fn label_tied_circuits_are_refused_unless_scratch_or_justified() {
        let call = |srv: &mut Server, id: i64, name: &str, args: Value, modern_era: bool| -> Value {
            let msg = if modern_era { modern(id, "tools/call", json!({"name": name, "arguments": args})) } else { json!({"jsonrpc": "2.0", "id": id, "method": "tools/call", "params": {"name": name, "arguments": args}}) };
            handle(srv, &msg).unwrap()["result"].clone()
        };
        let empty = json!({"bsc": 1, "name": "t", "parts": [], "wires": [], "labels": [], "probes": []});
        let near = json!({"ops": [
            {"op": "add", "part": {"type": "vdc", "id": "V1", "pins": [[0, 4], [0, 8]], "p": {"v": 5}}},
            {"op": "add", "part": {"type": "res", "id": "R1", "pins": [[4, 2], [8, 2]]}},
            {"op": "add", "part": {"type": "cap", "id": "C1", "pins": [[12, 4], [12, 8]]}},
            {"op": "add", "part": {"type": "gnd", "id": "G1", "pins": [[6, 10]]}},
            {"op": "wire", "a": [0, 4], "b": [0, 2]}, {"op": "wire", "a": [0, 2], "b": [4, 2]},
            {"op": "wire", "a": [0, 8], "b": [0, 10]}, {"op": "wire", "a": [0, 10], "b": [6, 10]}, {"op": "wire", "a": [6, 10], "b": [12, 10]}, {"op": "wire", "a": [12, 8], "b": [12, 10]},
            {"op": "label", "name": "OUT", "at": [8, 2]}, {"op": "label", "name": "OUT", "at": [12, 4]}
        ]});
        let far = json!({"ops": [
            {"op": "add", "part": {"type": "vsin", "id": "V1", "pins": [[0, 0], [0, 4]], "p": {"amp": 1, "freq": 1000}}},
            {"op": "add", "part": {"type": "gnd", "id": "G1", "pins": [[0, 4]]}},
            {"op": "label", "name": "IN", "at": [0, 0]},
            {"op": "add", "part": {"type": "res", "id": "R1", "pins": [[30, 0], [34, 0]], "p": {"r": 1000}}},
            {"op": "label", "name": "IN", "at": [30, 0]}, {"op": "label", "name": "OUT", "at": [34, 0]},
            {"op": "add", "part": {"type": "cap", "id": "C1", "pins": [[60, 0], [60, 4]], "p": {"c": 1e-7}}},
            {"op": "add", "part": {"type": "gnd", "id": "G2", "pins": [[60, 4]]}},
            {"op": "label", "name": "OUT", "at": [60, 0]}
        ]});
        for (k, (ops, rule)) in [(near.clone(), "LABEL_TIE"), (far.clone(), "LABEL_ROUTED")].into_iter().enumerate() {
            for modern_era in [false, true] {
                let mut srv = Server::new("t".into(), 1);
                srv.set_headless(true);
                let id = 10 * k as i64;
                assert!(call(&mut srv, id, "open_circuit", json!({"json": empty}), modern_era)["isError"].is_null());
                let r = call(&mut srv, id + 1, "apply", ops.clone(), modern_era);
                let text = r["content"][0]["text"].as_str().unwrap_or("").to_string();
                assert_eq!(r["isError"], true, "{rule}: refused for the user: {r}");
                assert!(text.contains(rule) && text.contains("justify") && text.contains("scratch"), "{rule}: {text}");
                assert!(srv.doc_now().unwrap()["parts"].as_array().unwrap().is_empty(), "{rule}: nothing changed");
                // the same ops in a scratch circuit
                let mut sc = Server::new("t".into(), 1);
                sc.set_headless(true);
                call(&mut sc, id + 2, "open_circuit", json!({"json": empty, "purpose": "scratch"}), modern_era);
                let r = call(&mut sc, id + 3, "apply", ops.clone(), modern_era);
                assert!(r["isError"].is_null(), "{rule}: scratch passes: {r}");
                let added = ops["ops"].as_array().unwrap().iter().filter(|o| o["op"] == "add").count();
                assert_eq!(sc.doc_now().unwrap()["parts"].as_array().unwrap().len(), added, "{rule}");
                // and with a reason, which is kept in the circuit
                let mut why = ops.clone();
                why["justify"] = json!("the user asked for a net-label drawing");
                let r = call(&mut srv, id + 4, "apply", why, modern_era);
                assert!(r["isError"].is_null(), "{rule}: justified passes: {r}");
                let d = srv.doc_now().unwrap();
                assert!(d["drawingJustified"].as_array().is_some_and(|j| j.iter().any(|x| x["rule"] == rule && x["reason"] == "the user asked for a net-label drawing")), "{rule}: {}", d["drawingJustified"]);
            }
        }
    }

    /// BSPICE_MCP_SKILLS=0 (the bench's "noskill" arm): no extension, no skill files, the instructions do not name the
    /// skill; the tools are the same. Switched off for this test's thread only (OFF_HERE): the environment is shared.
    #[test]
    fn the_skill_can_be_switched_off() {
        assert!(!crate::mcp_skills::enabled_by(Some("0")) && crate::mcp_skills::enabled_by(Some("1")) && crate::mcp_skills::enabled_by(None));
        crate::mcp_skills::OFF_HERE.with(|c| c.set(true));
        let mut srv = Server::new("t".into(), 1);
        let d = handle(&mut srv, &modern(1, "server/discover", json!({}))).unwrap()["result"].clone();
        let l = handle(&mut srv, &modern(2, "skills/list", json!({}))).unwrap()["result"].clone();
        let g = handle(&mut srv, &modern(3, "skills/get", json!({"uri": "skill://betterspice/SKILL.md"}))).unwrap();
        let r = handle(&mut srv, &modern(4, "resources/read", json!({"uri": "skill://betterspice/SKILL.md"}))).unwrap();
        let rl = handle(&mut srv, &modern(5, "resources/list", json!({}))).unwrap()["result"].clone();
        let t = handle(&mut srv, &modern(6, "tools/list", json!({}))).unwrap()["result"]["tools"].as_array().unwrap().len();
        crate::mcp_skills::OFF_HERE.with(|c| c.set(false));
        assert!(d["capabilities"].get("extensions").is_none() && d["capabilities"].get("resources").is_none(), "{d}");
        assert!(!d["instructions"].as_str().unwrap().contains("skill"), "{}", d["instructions"]);
        assert_eq!(l["skills"], json!([]));
        assert_eq!((g["error"]["code"].as_i64(), r["error"]["code"].as_i64()), (Some(-32602), Some(-32602)));
        assert_eq!(rl["resources"], json!([]));
        assert!(t > 30, "the tools stay");
    }

    #[test]
    fn json_rpc_responses_from_the_client_get_no_reply() {
        let mut srv = Server::new("t".into(), 1);
        assert!(handle(&mut srv, &json!({"jsonrpc": "2.0", "id": 7, "result": {}})).is_none());
        assert!(handle(&mut srv, &json!({"jsonrpc": "2.0", "id": 7, "error": {"code": -1, "message": "x"}})).is_none());
        let bad = handle(&mut srv, &json!({"jsonrpc": "2.0", "id": 8})).unwrap();
        assert_eq!(bad["error"]["code"], -32600);
        assert_eq!(handle(&mut srv, &json!({"jsonrpc": "2.0", "id": 9, "method": "nope"})).unwrap()["error"]["code"], -32601);
    }

    /// 2026-11-08: the window refused the token, and the server went on editing a headless file the user never saw. Now
    /// an edit is refused with the reason while the app runs but cannot be reached; catalog lookups still answer.
    #[test]
    fn an_unreachable_window_refuses_edits_instead_of_editing_files() {
        let mut srv = Server::new("t".into(), 1);
        srv.last_try = Some(Instant::now()); // no new connection attempt during the test
        srv.app_problem = Some("BetterSPICE on 127.0.0.1:47800 refused the connection: Not authenticated".into());
        for (name, args) in [("add_part", json!({"type": "res", "at": [0, 0]})), ("get_circuit", json!({})), ("open_circuit", json!({"json": {"bsc": 1, "parts": []}})), ("simulate", json!({"analysis": "op"}))] {
            let e = srv.call_tool(name, &args).expect_err(name);
            assert!(e.message.contains("cannot reach its window") && e.message.contains("Not authenticated") && e.message.contains("Nothing was done"), "{name}: {}", e.message);
        }
        for name in READ_ONLY {
            // never refused for the window (parts_get still wants its id, and says so)
            if let Err(e) = srv.call_tool(name, &json!({})) {
                assert!(!e.message.contains("cannot reach its window"), "{name} was refused: {}", e.message);
            }
        }
        // nothing reported about the app: headless as before
        srv.app_problem = None;
        assert!(srv.call_tool("open_circuit", &json!({"json": {"bsc": 1, "name": "x", "parts": [], "wires": [], "labels": [], "probes": []}})).is_ok());
    }

    #[test]
    fn every_result_says_whether_it_ran_in_the_window() {
        let t = |v: Value, m: &str| content_for("get_circuit", &v, m)["content"][0]["text"].as_str().unwrap().to_string();
        assert!(t(json!({"doc": {}}), "app").contains("\"mode\":\"app\""));
        assert!(t(json!({"circuit": {}, "mode": "headless"}), "headless").contains("\"mode\":\"headless\""));
        assert_eq!(t(json!([1, 2]), "app"), "[1,2]");
    }

    #[test]
    fn the_instructions_tell_the_agent_to_build_in_the_window() {
        for must in ["user watches each change", "small steps", "view_focus", "screenshot", "get_diags", "run_live", "show_trace", "Never build a circuit in a file", "new tab"] {
            assert!(INSTRUCTIONS.contains(must), "{must}");
        }
    }

    /// BF-04: a line that is not a request (a number, null, an empty batch, a batch of numbers) used to get no
    /// reply at all.
    #[test]
    fn lines_that_are_not_requests_get_invalid_request() {
        let mut srv = Server::new("t".into(), 1);
        for line in ["5", "null", "\"x\"", "[]", "true"] {
            let r = reply_to(&mut srv, &serde_json::from_str(line).unwrap()).unwrap_or_else(|| panic!("no reply to {line}"));
            assert_eq!(r["error"]["code"], -32600, "{line}: {r}");
            assert!(r["id"].is_null());
        }
        let r = reply_to(&mut srv, &json!([1, {"jsonrpc": "2.0", "id": 3, "method": "ping"}])).unwrap();
        assert_eq!(r[0]["error"]["code"], -32600);
        assert_eq!(r[1]["id"], 3);
        // a notification alone still gets nothing
        assert!(reply_to(&mut srv, &json!({"jsonrpc": "2.0", "method": "notifications/initialized"})).is_none());
    }

    /// `open_example` used to bind the shipped example as the document's file, so the next edit overwrote it.
    #[test]
    fn open_example_edits_never_overwrite_the_shipped_file() {
        let dir = std::env::temp_dir().join(format!("bs-open-example-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let original = include_str!("../tests/fixtures/rc.bsc");
        let ex = dir.join("ex.bsc");
        std::fs::write(&ex, original).unwrap();
        std::env::set_var("BSPICE_EXAMPLES", &dir);
        let mut h = Headless::default();
        h.call("open_example", &json!({"name": "ex"})).unwrap();
        let r = h.call("add_part", &json!({"type": "res", "at": [20, 0], "p": {"r": 47}})).unwrap();
        assert!(r["added"].as_array().unwrap().iter().any(|x| x == "R2"), "{r}");
        assert!(r["savedTo"].is_null(), "an example must not be written back: {r}");
        assert_eq!(std::fs::read_to_string(&ex).unwrap(), original);
        // saving a copy works and rebinds the document to the copy
        let copy = dir.join("copy.bsc");
        h.call("save_circuit", &json!({"path": copy.to_string_lossy()})).unwrap();
        assert!(std::fs::read_to_string(&copy).unwrap().contains("\"R2\""));
        h.call("add_part", &json!({"type": "res", "at": [30, 0]})).unwrap();
        assert!(std::fs::read_to_string(&copy).unwrap().contains("\"R3\""), "after save_circuit(path) edits are saved again");
        assert_eq!(std::fs::read_to_string(&ex).unwrap(), original);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// HO5: two sessions (two `bspice mcp` processes) edit one file. Before, both answered "applied" and the second save
    /// removed the first one's part. Now the second edit is refused and names the cause, the file keeps the first part,
    /// and after open_circuit again the second session's edit goes in beside it.
    #[test]
    fn a_session_never_saves_over_a_file_another_session_changed() {
        let dir = std::env::temp_dir().join(format!("bs-two-sessions-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("t.bsc");
        std::fs::write(&f, "\u{feff}{\"bsc\":1,\"name\":\"t\",\"parts\":[],\"wires\":[],\"labels\":[],\"probes\":[]}").unwrap();
        let open = json!({"path": f.to_string_lossy()});
        let (mut a, mut b) = (Headless::default(), Headless::default());
        a.call("open_circuit", &open).unwrap();
        b.call("open_circuit", &open).unwrap();
        let add = |id: &str, x: i64| json!({"ops": [{"op": "add", "part": {"type": "res", "id": id, "pins": [[x, 0], [x, 4]]}}]});
        a.call("apply", &add("RA", 0)).unwrap();
        // a's own next edit is not a conflict (it wrote the file itself; the BOM of the first read does not count either)
        a.call("apply", &add("RC", 20)).unwrap();
        let e = b.call("apply", &add("RB", 10)).err().expect("b's copy is stale");
        assert!(e.message.contains("changed on disk") && e.message.contains("open_circuit"), "{}", e.message);
        // RV3-1: the code AGENT_API.md names, in data.diags as every -32010
        assert_eq!(e.code, -32010);
        assert_eq!(e.data.as_ref().and_then(|d| d["diags"][0]["code"].as_str()), Some("E_FILE"), "{:?}", e.data);
        let ids = |p: &std::path::Path| -> Vec<String> {
            let v: Value = serde_json::from_str(&crate::fsx::read_text(p).unwrap()).unwrap();
            v["parts"].as_array().unwrap().iter().map(|x| x["id"].as_str().unwrap().to_string()).collect()
        };
        assert_eq!(ids(&f), ["RA", "RC"]);
        // RV3-3: the same file in another spelling (save_circuit with another path to it) is the same conflict
        std::fs::create_dir_all(dir.join("x")).unwrap();
        let other = dir.join("x").join("..").join("t.bsc");
        let e = b.call("save_circuit", &json!({"path": other.to_string_lossy()})).err().expect("b's stale copy is not saved through another spelling");
        assert!(e.message.contains("changed on disk"), "{}", e.message);
        assert_eq!(ids(&f), ["RA", "RC"]);
        b.call("open_circuit", &open).unwrap();
        b.call("apply", &add("RB", 10)).unwrap();
        assert_eq!(ids(&f), ["RA", "RC", "RB"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `add_part` of a part with more than two pins used to need explicit `pins`. It now gets the symbol catalog's layout
    /// (docs/SYMBOLS.md): fixed symbols by type and variant, turned by `rot` / `mirror`, a vendor `subckt` from its pinout.
    #[test]
    fn add_part_of_a_multi_pin_part_gets_the_symbol_layout() {
        let mut h = Headless::default();
        let r = h.call("add_part", &json!({"type": "npn", "at": [10, 10]})).unwrap();
        assert!(r["added"].as_array().unwrap().iter().any(|x| x == "Q1"), "{r}");
        h.call("add_part", &json!({"type": "nmos", "variant": "4pin", "at": [0, 0], "rot": 1})).unwrap();
        h.call("add_part", &json!({"type": "opamp", "variant": "5pin", "at": [40, 0]})).unwrap();
        h.call("add_part", &json!({"type": "subckt", "at": [60, 0], "p": {"title": "LM358", "pinout": "1:l 2:l 3:l 4:l 5:r"}})).unwrap();
        let d = h.doc_mut().unwrap().clone();
        let pins = |id: &str| d["parts"].as_array().unwrap().iter().find(|p| p["id"] == id).unwrap()["pins"].clone();
        assert_eq!(pins("Q1"), json!([[11, 8], [8, 10], [11, 12]]));
        // d (1,-2) g (-2,0) s (1,2) b (2,0) turned one quarter clockwise: (x, y) -> (-y, x)
        assert_eq!(pins("M1"), json!([[2, 1], [0, -2], [-2, 1], [0, 2]]));
        assert_eq!(pins("U1").as_array().unwrap().len(), 5);
        assert_eq!(pins("SU1"), json!([[57, -3], [57, -1], [57, 1], [57, 3], [63, 0]]));
        // a type or variant the table does not have still asks for pins, with the reason
        let e = h.call("add_part", &json!({"type": "nosuchpart"})).unwrap_err();
        assert!(e.message.contains("SYMBOLS.md"), "{}", e.message);
    }

    /// Headless `get_measurements` has the shape the app returns (and docs/AGENT_API.md documents): `{live, last: {...}}`.
    #[test]
    fn get_measurements_has_the_same_shape_headless_and_in_the_app() {
        let mut h = Headless::default();
        h.last = Some(json!({"analysis": "tran", "t": [0.0, 1.0], "series": [{"name": "V(OUT)", "unit": "V", "values": [0.0, 2.0]}]}).into());
        let r = h.call("get_measurements", &json!({})).unwrap();
        assert_eq!(r["last"]["analysis"], "tran");
        assert_eq!(r["last"]["measurements"]["V(OUT)"]["max"], 2.0);
        assert!(r["live"].is_null());
        assert_eq!(r["measurements"]["V(OUT)"]["final"], 2.0, "flat keys kept for existing callers");
    }

    /// `apply` and `save_circuit` answer with the fields docs/AGENT_API.md lists for the app: `applied` is a boolean
    /// (it was the array of summaries) and `save_circuit` returns `{saved, path}`.
    #[test]
    fn apply_and_save_circuit_have_the_apps_shape() {
        let dir = std::env::temp_dir().join(format!("bs-shape-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut h = Headless::default();
        h.call("open_circuit", &json!({"json": {"bsc": 1, "name": "t", "parts": [], "wires": [], "labels": [], "probes": [], "sim": {}}})).unwrap();
        let r = h.call("add_part", &json!({"type": "res", "at": [0, 0]})).unwrap();
        assert_eq!(r["applied"], true, "{r}");
        assert_eq!(r["summary"], "Added R1");
        assert_eq!(r["added"], json!(["R1"]));
        let none = h.call("apply", &json!({"ops": []})).unwrap();
        assert_eq!(none["applied"], false, "{none}");
        assert!(h.call("save_circuit", &json!({})).unwrap_err().message.contains("needs `path`"));
        let f = dir.join("c.bsc");
        let s = h.call("save_circuit", &json!({"path": f.to_string_lossy()})).unwrap();
        assert_eq!(s["saved"], true, "{s}");
        assert_eq!(s["path"], json!(f.to_string_lossy()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// get_waveform and measure take a probe's own name (probe.name) or its automatic one (label) as well as the engine's
    /// signal name: a headless run names its series V(net) / I(part).
    #[test]
    fn get_waveform_and_measure_by_a_probes_name() {
        let mut h = Headless::default();
        h.call("open_circuit", &json!({"json": {"bsc": 1, "name": "rc", "sim": {}, "parts": [
            {"id": "V1", "type": "vdc", "pins": [[0, 0], [0, 4]], "p": {"v": 5.0}},
            {"id": "R1", "type": "res", "pins": [[0, 0], [8, 0]], "p": {"r": 1000.0}},
            {"id": "C1", "type": "cap", "pins": [[8, 0], [8, 4]], "p": {"c": 1e-6}},
            {"id": "G1", "type": "gnd", "pins": [[0, 4]]}],
            "wires": [[0, 4, 8, 4]], "labels": [{"name": "OUT", "at": [8, 0]}],
            "probes": [{"label": "V OUT", "kind": "v", "at": [8, 0], "name": "Output ripple"}, {"label": "I R1", "kind": "i", "part": "R1", "name": "Charge current"}]}})).unwrap();
        h.call("simulate", &json!({"analysis": "tran", "stop": "5m", "maxStep": "10u"})).unwrap();
        let by_engine = h.call("get_waveform", &json!({"name": "V(OUT)", "maxPoints": 20})).unwrap();
        for n in ["Output ripple", "V OUT", "output ripple"] {
            let w = h.call("get_waveform", &json!({"name": n, "maxPoints": 20})).unwrap();
            assert_eq!(w["name"], "V(OUT)", "{n}: {w}");
            assert_eq!(w["probe"], n);
            assert_eq!(w["y"], by_engine["y"], "{n}");
        }
        let i = h.call("get_waveform", &json!({"name": "Charge current", "maxPoints": 5})).unwrap();
        assert_eq!(i["name"], "I(R1)", "{i}");
        assert!(h.call("get_waveform", &json!({"name": "Nothing"})).is_err());
        let m = h.call("measure", &json!({"measurements": [{"name": "a", "kind": "max", "signal": "Output ripple"}, {"name": "b", "kind": "max", "signal": "V(OUT)"}]})).unwrap();
        let r = m["results"].as_array().unwrap();
        assert!(r[0]["value"].as_f64().is_some_and(|v| v > 4.0), "{m}");
        assert_eq!(r[0]["value"], r[1]["value"], "{m}");
    }

    /// An edit that could not be saved is reported as failed AND not kept in memory (a retry used to add the part twice).
    #[test]
    fn a_failed_save_as_keeps_the_documents_own_path() {
        let dir = std::env::temp_dir().join(format!("bs-saveas-fail-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let mut h = Headless::default();
        h.call("open_circuit", &json!({"json": {"bsc": 1, "name": "t", "parts": [], "wires": [], "labels": [], "probes": [], "sim": {}}})).unwrap();
        h.call("save_circuit", &json!({"path": dir.join("a.bsc").to_string_lossy()})).unwrap();
        let e = h.call("save_circuit", &json!({"path": dir.join("no/dir/b.bsc").to_string_lossy()})).unwrap_err();
        assert!(e.message.contains("does not exist"), "{}", e.message);
        // edits still save to a.bsc
        h.call("add_part", &json!({"type": "res", "at": [0, 0]})).unwrap();
        assert!(std::fs::read_to_string(dir.join("a.bsc")).unwrap().contains("\"R1\""));
        // asked-for signals that do not exist are named; a window outside the run is an error
        h.call("simulate", &json!({"analysis": "op"})).ok();
        h.last = Some(json!({"analysis": "tran", "t": [0.0, 1.0], "series": [{"name": "V(OUT)", "unit": "V", "values": [0.0, 2.0]}]}).into());
        let m = h.call("get_measurements", &json!({"names": ["V(OUT)", "V(NOPE)"]})).unwrap();
        assert_eq!(m["missing"], json!(["V(NOPE)"]), "{m}");
        assert!(h.call("get_waveform", &json!({"name": "V(OUT)", "from": 0.8, "to": 0.2})).unwrap_err().message.contains("below"));
        assert!(h.call("get_waveform", &json!({"name": "V(OUT)", "from": 5.0})).unwrap_err().message.contains("outside the run"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_failed_save_rolls_the_edit_back() {
        let dir = std::env::temp_dir().join(format!("bs-save-fail-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut h = Headless::default();
        h.call("open_circuit", &json!({"json": {"bsc": 1, "name": "t", "parts": [], "wires": [], "labels": [], "probes": [], "sim": {}}})).unwrap();
        h.path = Some(dir.clone()); // a folder: writing the "file" fails
        let e = h.call("add_part", &json!({"type": "res", "at": [0, 0]})).unwrap_err();
        assert!(e.message.contains("Cannot write"), "{}", e.message);
        assert_eq!(h.doc.as_ref().unwrap()["parts"].as_array().unwrap().len(), 0, "the failed edit stayed in memory");
        h.path = Some(dir.join("ok.bsc"));
        let r = h.call("add_part", &json!({"type": "res", "at": [0, 0]})).unwrap();
        assert_eq!(r["added"], json!(["R1"]));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn headless_symbol_and_part_land_in_the_document() {
        let mut h = Headless::default();
        h.call("open_circuit", &json!({"json": {"bsc": 1, "name": "t", "parts": [], "wires": [], "labels": [], "probes": [], "sim": {}}})).unwrap();
        let sym = json!({"id": "platform-test-sym", "body": [-2, -2, 2, 2], "pins": [{"name": "A", "number": "1", "at": [-4, 0], "side": "l", "role": "in"}]});
        let r = h.call("create_symbol", &json!({ "symbol": sym })).unwrap();
        assert_eq!(r["summary"], "Symbol platform-test-sym (1 pins)");
        assert!(h.doc.as_ref().unwrap()["symbols"]["platform-test-sym"]["bssym"] == 1);
        let again = h.call("create_symbol", &json!({"symbol": {"id": "platform-test-sym", "pins": [{"name": "A", "number": "1", "at": [-6, 0]}]}}));
        assert!(again.unwrap_err().message.contains("already exists"));
        let _ = std::fs::remove_file(user_parts_dir().unwrap().join("platform-test-sym.bssym"));
        assert!(h.call("place_part", &json!({"partRef": "X"})).unwrap_err().message.contains("needs the BetterSPICE app"));
    }

    /// HD-4: get_waveform returns at most maxPoints samples (it returned maxPoints + 1), first and last included.
    #[test]
    fn an_error_answer_does_not_echo_a_huge_argument() {
        // W4-01 / D52: run_analysis with a 1 MB analysis name answered 2,000,346 bytes
        let mut h = Headless::default();
        let big = "x".repeat(1_000_000);
        let e = h.call("run_analysis", &json!({"analysis": big})).unwrap_err();
        let n = clip_error(&e).to_value().to_string().len();
        assert!(n < 4096, "{n} bytes");
        assert_eq!(clip_text("short", 10), "short");
        let t = clip_text(&"\u{e9}".repeat(5000), 100);
        assert!(t.len() < 200 && t.contains("left out"), "{t}");
    }

    #[test]
    fn decimate_keeps_to_max_points() {
        let x: Vec<f64> = (0..1011).map(|i| i as f64).collect();
        for max in [1usize, 2, 3, 5, 10, 100, 500, 1010, 1011, 1012, 5000] {
            let (ox, oy) = decimate(&x, &x, max, None, None);
            assert!(ox.len() <= max.max(2), "max {max}: {} points", ox.len());
            assert_eq!(ox.len(), oy.len());
            assert_eq!((ox[0], *ox.last().unwrap()), (0.0, 1010.0), "max {max}");
            assert!(ox.windows(2).all(|w| w[0] < w[1]), "max {max}: strictly increasing");
        }
        assert_eq!(decimate(&x, &x, 500, None, None).0.len(), 500);
        let (wx, _) = decimate(&x, &x, 7, Some(100.0), Some(200.0));
        assert_eq!((wx.len(), wx[0], *wx.last().unwrap()), (7, 100.0, 200.0));
    }
}
