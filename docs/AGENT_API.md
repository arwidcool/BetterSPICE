# BetterSPICE agent API

AI agents are first-class users: they read and edit the same document, drive the same view and run the same simulations as the person at the keyboard, and the person watches every step. Three ways in, one method set:

| Way in | Transport | When |
|---|---|---|
| **MCP** (`bspice mcp`) | stdio, newline-delimited JSON-RPC 2.0 | Claude Code / any MCP client. Forwards to the running app when it is reachable, else edits `.bsc` files headlessly. |
| **Control API** | WebSocket JSON-RPC 2.0 on `ws://127.0.0.1:47800` | Custom agents and scripts talking to the desktop app (or to `bspice serve` + a browser tab). |
| **Files + CLI** | `.bsc` / `.bspart` JSON, `bspice validate/op/tran/ac/dc/noise/pz/loopgain/render/report` and `bspice app` (see [The shell commands](#the-shell-commands)) | Batch work, CI. The app reloads an open file in place when it changes on disk. |

## Setup

### The web app (nothing to install)

The hosted web app at https://app.bspicesim.com can be driven by Claude too: the Claude apps (web or desktop) and Claude Code. It has 35 of the tools (no files, no saving, no ngspice check, no report; every part runs on its generic model and vendor SPICE models need the desktop app). The list is `web/mcp-tools.json`, made from the desktop tool list by `scripts/web/gen-mcp-tools.mjs`.

1. Add the connector once. In the Claude apps: Customize, Connectors, Add custom connector, address `https://app.bspicesim.com/mcp`. In Claude Code: `claude mcp add --transport http betterspice https://app.bspicesim.com/mcp`, then `/mcp`, choose betterspice and Authenticate.
2. In the web app open Help > Connect Claude and press Get a pairing code. Claude opens a page that asks for the code. Type it there.
3. The web app asks Claude wants to control this circuit. Press Allow. Every call then shows in the Activity panel as made by Claude.

The pairing ends when the tab closes or reloads, when you press Disconnect, or after 30 minutes without a call. The next session needs a new code, not a new connector. How it works and its limits: `web/claude.js` (header comment).

### Claude Code

```
cargo build -p bs-cli --release
claude mcp add bspice -- C:\path\to\BetterSPICE\target\release\bspice.exe mcp
```

or in `.mcp.json` / `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "bspice": {
      "command": "C:\\path\\to\\BetterSPICE\\target\\release\\bspice.exe",
      "args": ["mcp"],
      "env": { "BSPICE_AGENT_NAME": "claude" }
    }
  }
}
```

The agent name (shown to the user as `ai:<name>` in the presence bar, activity log and AI badges) is the MCP client's `clientInfo.name`, or `BSPICE_AGENT_NAME`. `BSPICE_PORT` overrides 47800.

### The BetterSPICE skill (Skills over MCP)

`bspice mcp` also serves a skill, `betterspice`, through the MCP Skills extension (`io.modelcontextprotocol/skills`,
[SEP-2640](https://modelcontextprotocol.io/extensions/skills/overview)): the rules for the user's window and for headless
runs, the circuit model, pin order, and tested steps from an empty circuit to measured numbers. The files are in
`crates/bs-cli/skills/betterspice/` (SKILL.md, references/circuits.md, references/analysis.md, references/drawing.md)
and are compiled into bspice, so the manifest (size and SHA-256 of every file) always matches what is served.
`BSPICE_MCP_SKILLS=0` switches the skill off (no extension, no skill files, the instructions do not name it), for
comparing agents with and without it.

- **Claude Code** v2.1.331 or later lists it as `bspice:betterspice` (`/` or `/skills`), and Claude loads it by itself
  when a task fits, or when you type `/bspice:betterspice`. Claude Code supports MCP skills in the terminal, in background
  sessions and in local sessions of the Desktop app, not in `claude -p` or the Agent SDK. Rules for a server's skills:
  `Skill(mcp__bspice__*)` (see Claude Code's MCP docs, "Use skills from MCP servers").
- **Protocol.** The server is dual-era. A request whose `params._meta` names `io.modelcontextprotocol/protocolVersion`
  `2026-07-28` is served statelessly by that revision: `server/discover` (supported versions, capabilities with
  `extensions: {"io.modelcontextprotocol/skills": {}}`, instructions), `skills/list`, `skills/get {uri}`,
  `resources/read {uri}`, and every result carries `resultType` (plus `ttlMs` and `cacheScope` where the revision asks
  for them). Another version answers `-32022` with the supported list; a modern request without
  `io.modelcontextprotocol/clientCapabilities` answers `-32602`. Without that `_meta` the server works as before
  (`initialize`, revisions up to 2025-06-18), and `resources/list` shows the skill files as plain resources to clients
  that do not know the extension.
- **Scripts and tests** start the server with `BSPICE_PORT=1` (or `BSPICE_HEADLESS=1`) so nothing reaches the user's
  window: the skill says the same to the agent.
- Tests: `cargo test -p bs-cli --lib mcp` (protocol and manifest) and `python -I tools/qa/v3-mcp-skill-client.py --bspice
  <bspice.exe>` (a 2026-07-28 client loads the skill as a host does, then follows the skill's own RC low-pass recipe:
  fc must be 1 / (2 pi R C) = 1591.55 Hz within 1 %).

### Raw WebSocket

1. Read the token from `%USERPROFILE%\.bspice\agent-token` on Windows (outside AppData on purpose: a packaged app such as the Claude desktop app gets a private copy of AppData), `~/.config/BetterSPICE/agent-token` elsewhere. The app or `bspice serve` creates it on first run; `BSPICE_AGENT_TOKEN` names another file. Older bspice (before 0.2.3) read the copy in `%APPDATA%\BetterSPICE\`, which the app keeps up to date.
2. Connect to `ws://127.0.0.1:47800/?token=<token>&agent=<name>` (or send `{"jsonrpc":"2.0","id":1,"method":"auth","params":{"token":"…","agent":"…"}}` first, or pass `Authorization: Bearer <token>`).
3. Call `hello`, then `subscribe` to receive events.

Only 127.0.0.1 is bound. Browser pages from non-local origins are refused.

### Browser UI (dev mode)

`bspice serve` runs the same server without a window. A UI tab on `http://localhost:5173` connects its agent bridge to `ws://127.0.0.1:47800/ui`, and agents connect as usual. Only that origin (and those in `BSPICE_UI_ORIGIN`, comma separated) may connect as the UI without the token; a tab on another port sets `localStorage.setItem('bspice.agentToken', '<token>')`. Turn the tab's relay off with `localStorage.setItem('bspice.agentRelay', 'off')`.

## Coordinates, ids and ops

- Integer **grid units** (1 unit = 20 px at zoom 1). Pins are listed in the order given in `docs/DEVICES.md`.
- Element ids: part ids (`R1`), wires `w:x1,y1,x2,y2`, labels `l:<name>@x,y`, probes `p:<label>`.
- Every edit is an **op**; a batch (`apply`) is one undo step. Ops are the same ones the editor uses for the user's own clicks (`ui/src/editor/docops.ts`), so user and AI edits are indistinguishable except for the author.

| Op | Fields | Effect |
|---|---|---|
| `add` | `part: {type, id?, variant?, p?, pins? \| at, rot?, mirror?}` | Add a part. With `at`, the editor places the symbol (rotation in quarter turns); with `pins`, exact pin points. Missing `id` gets the next free one (`R4`). |
| `wire` | `a: [x,y], b: [x,y], via?: 'hv' \| 'vh'` | Add a wire; a diagonal request becomes two segments. T-junctions split automatically. |
| `move` | `ids, dx, dy` | Move elements; attached wires follow. |
| `rotate` | `ids, dir?: 1 \| -1` | Rotate 90° about the selection centre. |
| `mirror` | `ids` | Mirror horizontally. |
| `set` | `id, key, value` | Parameter (SI units, plain numbers; engineering text such as `"10n"` or `"100k"` for a numeric parameter is stored as the number the engine reads, by the SPICE rules: `M` is milli, `meg` mega; text that is not a number there is refused with `<id>.<key> is a number`; the same holds for `p` in `add` and `place_part`, in the app and in the CLI's doc ops), or `variant`, `id` (rename), `pins`, `type` (sources only: switch between `vdc`, `vsin`, `vpulse`, `vpwl`, `battery`, `idc`, `isin`; values carried over). `id: "$doc"` sets document keys. |
| `del` | `ids` | Delete elements (probes of deleted parts go too). |
| `bypass` | `ids, mode: 'open' \| 'short' \| null` | Leave parts out of the simulation without deleting them (0.9.0): `open` = not fitted (the circuit with the parts deleted), `short` = a wire between the two pins of a two-pin part, `null` = back in the circuit. The part keeps everything else and gets `"bypass"` in the file (docs/ARCHITECTURE.md); `get_circuit` shows it on each part (and `counts.bypassed` headless), `model_info` with `part` adds `bypass` and `bypassNote`. The live view, Simulate, the SPICE export, `bspice verify`, the report, tolerance runs and parameter steps all leave the part out; its readings and current probes say "bypassed". `short` on a part with other than two pins, and any bypass on a ground symbol, are refused with the reason. `set` with key `bypass` does the same. Headless (`bspice app --file`) too. |
| `label` | `name, at` | Net label: same name = same net. |
| `probe` | `probe: {label, kind: 'v'\|'i'\|'vd'\|'q', at? \| part?, pin?, q?, quantity?, scope?, name?, color?, value?}` | Scope probe. `kind: 'q'` with `part` and `q` (a readout key: `rpm`, `angle`, `torque`, `back_emf`, `state`, `T`, ...; docs/DEVICES_EXT.md "Physical quantities per type") is a physical quantity of the part: named `"rpm M1"` when `label` is left out, its live value shown beside the part unless `value: false`, its signal `@M1[rpm]` in every result; an unknown part or a missing `q` is refused. `label` is the probe's id. `name` is its own name, shown instead of the automatic one in every view (schematic tag, scope, Analysis, Logic, report); `color` is its trace colour (a probe made without one gets the colour of its place, stored once, and removing other probes never recolours it). In the window, change them later with `{op: 'set', id: 'p:<label>', key: 'name' \| 'color', value}`. Headless, give them in the `probe` op or edit the file. A current probe (`kind: 'i'`) reads the current into a pin of `part`: pin 0 unless `pin` gives another index in the part's pin order (docs/DEVICES.md), so `{kind: 'i', part: 'Q1', pin: 1}` is an npn's base current. `quantity` `'v'`, `'i'` or `'vi'` makes a voltage probe at `at`, a current probe of `part` (with its `pin`) or both as one probe. `scope` = scope pane index (0 = first; default: the pane the user last clicked). Move one later with `{op: 'set', id: 'p:<label>', key: 'scope', value: n}`. In an accurate (ngspice) run the current into a pin of a part with three or more pins is read through a zero-volt source in series with that pin only; `bspice tran --probes "I(Q1.b)"` (pin by name or number from 1, `I(Q1.2)`) asks for one too. |
| `doc` | `key, value` | `name`, `description`, `category`, `sim.<key>`, or `logic`: the Logic tab's protocol decoders saved with the circuit, `{decoders: [{kind: 'uart'\|'i2c'\|'spi', ch, uart?, spi?}]}` (format in docs/ARCHITECTURE.md). The Logic tab writes the same key, one undo step per change. |
| `create_symbol` | `symbol: {id, name?, body, pins: [{name, number, at, side, role}], graphics?, variants?}, replace?` | Store a custom symbol in the document (`symbols`) and the user library (docs/SYMBOL_FORMAT.md). Validation errors name the pin and field. |
| `create_part` | `bspart: {...}, replace?` | Store a part definition (docs/BSPART.md, optional `symbol` section) in the document (`partDefs`, by MPN) and the user library. |
| `place_part` | `partRef, at, rot?, mirror?, id?, p?` | Place a part from the document, the user library or `parts/library` (MPN or file name); its definition and symbol are embedded in the document. `rot`: quarter turns or 90/180/270. |
| `add` with a custom symbol | `part: {type, symbol: "<symbol id>", symPins: ["1", ["2","6"], ...], symVariant?, at, rot?}` | Plain add drawn with a custom symbol: `symPins[i]` = the symbol pin number(s) of device pin `i` (a list ties several package pins, e.g. two GND pins, to one device pin). |

Every op carries its author: `user` or `ai:<name>`. The server sets it from the connection; agents do not need to send it.

## Methods

Requests are JSON-RPC 2.0. Params are objects. The MCP server lists 43 tools (`tools/list`); they have the same names and arguments as the methods below, with these differences: the dotted names `parts.list`, `parts.get`, `model.info` and `symbols.list` are the tools `parts_list`, `parts_get`, `model_info` and `symbols_list` (the control API takes both spellings); `get_events` and `check_drawing` are tools without a control-API method; and `hello`, `auth`, `subscribe`, `unsubscribe`, `ping` and `get_engine_input` are control-API methods only, not MCP tools (an MCP client does not call them; `bspice mcp` itself calls `get_engine_input` for `get_report` and `verify_circuit`).

| Method | Params | Result |
|---|---|---|
| `hello` | `{agent?}` | `{app, version, agent, author, ui, methods, events}`; `ui` tells whether a window is connected. |
| `auth` | `{token, agent?}` | as `hello` |
| `subscribe` | `{events?: string[]}` (default all) | `{subscribed}` |
| `unsubscribe` | | |
| `ping` | | `"pong"` |
| `open_circuit` | `{path}` or `{json}`, `newTab?` | the circuit (as `get_circuit`); like File > Open it replaces only the empty start document, otherwise it opens a new tab (`newTab` forces either) |
| `get_circuit` | | `{path, dirty, doc, selection, view: {zoom, center}}` (headless: `{path, circuit: {counts, parts, wires (with ids), labels, probes, sim}}`) |
| `save_circuit` | `{path?}` | `{saved, path}`; modules kept in their own `.bsc` files (sheets with `file`) are written beside it, as File > Save writes them |
| `apply` | `{ops: Op[]}` | `{applied, summary, added: ids}`; an invalid op rejects the whole batch with a message naming it |
| `add_part` | the `add` op's `part` fields | as `apply`; with `p.modelId` (a catalog id) the part also gets that model's live-view values from `model-params` (values given in `p` win) |
| `add_wire` | `{a, b, via?}` | as `apply` |
| `set_param` | `{id, key, value}` | as `apply` |
| `delete` | `{ids}` | as `apply` |
| `move` | `{ids, dx, dy}` | as `apply` |
| `select` | `{ids}` | `{selection}` |
| `view_focus` | `{ids}` or `{points}` | `{applied}` (false when the user turned off Follow AI) |
| `view_set` | `{zoom, center: [x,y]}` | `{applied}` |
| `open_panel` | `{name}`: inspector, library, diagnostics, activity, console, logic, scope, bode, fft (dock tabs leave the Analysis view), and the dialogs examples, palette, wizard, simsetup, about, shortcuts | `{opened}` |
| `set_mode` | `{mode}`: schematic, analysis, split | `{mode}` |
| `show_trace` | `{probe}` (probe label) | `{shown}` |
| `annotate` | `{at, text}` | `{id}`: a pinned note on the canvas |
| `run_live` | `{speed?}` (sim seconds per wall second) | `{running, speed}` |
| `pause` | | `{running: false, t}` |
| `simulate` | `{analysis: op\|tran\|ac\|dc\|noise\|pz\|loopgain, stop?, maxStep?, source?, out?, at?, fStart?, fStop?, ptsPerDec?, start?, step?}`; numbers may be SI strings (`"10m"`). `noise` and `pz` need `out` (the output net, `OUT` or `V(OUT,REF)`; `output` is taken too); `source` defaults to the first source. `loopgain` needs `at`, the break point (see [Loop gain](#loop-gain)) | `{analysis, signals, points, measurements, diags}`; data via `get_waveform`. `noise`: `{analysis, output, source, band, onoiseTotal, inoiseTotal, inputUnit, density: [{f, onoise, inoise, gain}] (first, middle, last point), contributors: [{part, type, total, sources: [{name, total}]}] (largest first, 8), noiseless, diags}`: densities in V/√Hz, totals in V rms over the band. `pz`: `{analysis, transfer, poles, zeros, gain, dc_gain, check, diags}`: roots `{re, im, f, q?}` in rad/s (f in Hz, q for a complex pair), `gain` the k of H(s) = k·Π(s−z)/Π(s−p), `check` the relative difference between the response rebuilt from the roots and a direct AC solve. `loopgain`: `{analysis, at, breakDesc, source, addedSource, enters, returns, crossover, phaseMargin, gainMargin, gainMarginF, lowGainDb, crossings: [{kind: gain\|phase, f, mag_db, phase_deg, margin}], points, diags}` (headless MCP: the same keys in snake_case) |
| `get_measurements` | `{names?}` | `{live: {t, probes}, last: {analysis, measurements: {<signal>: {min, max, mean, rms, pp, final, points}}}, missing?, note?}`; `missing` lists asked-for names the run does not have. With named measurements saved in the circuit it adds `named` (the results below) and `allPass` |
| `tolerance` | `{analysis?: op\|tran\|ac\|dc (tran), mode?: mc\|worst (mc), runs? (200, 1 to 20000), seed? (1), measurements?, metric?, stop?, maxStep?, source?, fStart?, fStop?, ptsPerDec?, start?, step?}` | `{tolMode, analysis, seed, runs, failedRuns, yieldPct, parts, measurements: [{name, unit, nominal, count, mean, sigma, min, max, minRun, maxRun, limitMin, limitMax, pass, yieldPct}], sensitivity: {<measurement>: [{id, key, corr?, effect?, share}]}, nominal}`. See Tolerance analysis below |
| `temp_sweep` | `{analysis?: op\|tran\|ac\|dc\|noise (tran), temps? ([-40, 25, 85], or text "-40, 25, 85" or "-40 to 125 step 25"), corners?: {supply?, values?}, measurements?, stop?, maxStep?, source?, out?, fStart?, fStop?, ptsPerDec?, start?, step?}` | `{analysis, sweep: temperature\|corners, runs: [{label, temp, supply?, summary \| signals, named?}]}`. See Temperature sweep and corners below |
| `measure` | `{measurements?, save?}`: definitions to evaluate on the last `simulate` result, default the ones saved in the circuit. `save: true` stores the given ones | `{results: [{name, kind, value, unit, pass, min, max, note}], allPass}`. See Measurements below |
| `get_energy` | `{mode?: average\|instant (average), windowMs? (800, up to 5000), limit? (40)}` | App only. The Energy view's ledger of the live simulation: `{t, mode, running, windowMs, measurable, reason?, input, load, loss, stored, residual, residualRel, balanced, efficiency, gross, energy, check: {storedPower, dEdt, diff, rel}, unread, parts: [{id, type, role, p, heat, loss, stored, energy}], partsTotal, note?}`. `measurable` is false when an average cannot be trusted at this timebase (a switching circuit whose edges the engine's steps miss): `reason` says why, `input`, `load`, `loss`, `stored` and `efficiency` are null and `parts` is empty. Try again at a slower timebase or with `mode: instant`. `heat` is `max(0, p)` for dissipating parts. Watts and joules. `p` is the power the part absorbs (negative: it gives). `role` is source, load, loss, cap, ind, magnetic or module. `efficiency` is null when no load is marked: name the load resistor RL or set its parameter `load` to true. The meter runs for `windowMs` and stops again if the view is off |
| `get_waveform` | `{name, maxPoints? (500), from?, to?}`; `name` is an engine signal (`V(OUT)`, `I(R1)`, a part's physical quantity `@M1[rpm]`) or a probe by its own name or automatic one (`"Output ripple"`, `"V OUT"`, `"rpm M1"`). In `measure`, a `signal` may be written the same way | tran/dc `{name, unit, x, y}`, ac `{name, f, magDb, phaseDeg}`; `from >= to` or a window outside the run is an error |
| `get_diags` | | `{diags: Diag[]}` (code, message, fix, parts, at, time) |
| `check_drawing` (MCP and `bspice app` only, no control-API method) | `{path?, json?}` (default the open circuit) | `{ok, faults, todo, hints, lines, findings, justified}`: the drawing check of [Drawing for the user](#drawing-for-the-user) |
| `screenshot` | | `{png: <data URL or base64>, width, height, source}` |
| `list_parts` | `{query?}` | `{parts: [{path, mpn, manufacturer, kind, description}]}` (the repo `parts/` tree) |
| `create_symbol` | `{symbol, replace?}` | as `apply` (the `create_symbol` op) |
| `create_part` | `{bspart, replace?}` (op) or legacy `{path, part}` (writes the file) | as `apply` / `{written, diags}` |
| `place_part` | `{partRef, at, rot?, mirror?, id?, p?}` | as `apply` |
| `parts.list` (MCP `parts_list`) | `{query?, kind?: part\|symbol\|all, source?: user\|library}` | `{location, parts: [{id, kind, source, file, name, description, type, variant, symbol, error?}], docParts}`; ids `user:<file>` / `lib:<file>` |
| `parts.get` (MCP `parts_get`) | `{id}` (id, file name or MPN) | the item plus `data` (the .bspart / .bssym) |
| `model.info` (MCP `model_info`) | `{id}` (catalog model id, or a plain part number such as `1N5819` or `AMS1117`: from 0.9.0 it finds the vendor model, or lists the voltage variants with `needsChoice`), `kind?`; in the app also `{part}` (a part id of the open circuit) and `measure?` (run the bench when the catalog has no result) | `{models: [{id, mpn, kind, storedBenchResults, lines, keyFigures: {figures: [{id, label, value, text, unit, source: bench\|measured\|fit\|card\|datasheet, cond, sheet?}], notMeasured}]}]}`. Without the app the answer comes from the catalog (`bspice models info`). In the app it is one model object with the same fields |
| `symbols.list` (MCP `symbols_list`) | `{builtin?}` | `{symbols: [{id, name, source, file?}], builtin?: [{type, variant, name}]}` |
| `list_examples` | `{query?, category?, offset?, limit?}` (`query`: every word must appear in the name, file, category or description) | `[{path, file, name, category, description}]` |
| `open_example` | `{path}` or `{name}` (path, file name or title), `newTab?` | as `get_circuit`; like `open_circuit` it replaces only the empty start document, otherwise it opens a new tab; the example opens as an unsaved copy (no file path), so edits and `save_circuit` never write to the shipped file (`save_circuit {path}` saves a copy) |
| `import_file` | `{path}` or `{name, base64}`; `flat?`, `addSupplies?` (true), `open?` (true), `newTab?` (opens like `open_circuit`) | `{opened, name, report: {matched, unmatched, warnings, ...}, diags, counts}`: KiCad, EasyEDA Pro and LTspice (`.asc`) via bs-import |
| `run_analysis` | as `simulate`, plus `out` (AC: also plot this net), `all` (true: every signal of the run) | runs in the Analysis view the user sees (switches to split view when Follow AI is on); `{analysis, shown, elapsedMs, signals, points, measurements, missing?, note?}`: the probed signals (as plotted), every node voltage and current with `all: true`; `get_waveform` reads it |
| `get_report` | `{out?, sections?, runMissing?, theme?, fftProbe?, fftWindow?, maxChars? (12000), html?}` | `{out, bytes, text}`: the self-contained HTML report (`bspice report`), written to `out` (MCP default: next to the circuit or the temp folder), `text` = its readable content. `sections` picks from `summary, parts, tran, ac, dc, step, tol, spectrum, diagnostics, appendix` (default all). An analysis is included when the circuit file has a setup for it, or when `runMissing` is true. `theme` is `auto`, `dark` or `light`. See USER_GUIDE.md, Write a report |
| `verify_circuit` | | bs-verify result: `{name, devices, analyses: [{kind, pass, signals: [{name, max_abs, tol, pass, detail}]}], pass, skipped?, error?, spec}` (bs-engine vs ngspice; `.verify.json` next to the file, else automatic settings) |
| `get_engine_input` (control API only, not an MCP tool) | | `{path, doc}`: the document the engines run (root flattened, tied package pins as labels) |
| `get_events` (MCP only) | | events received since the last call |

View methods (`select`, `view_*`, `open_panel`, `set_mode`, `show_trace`, `annotate`, `run_live`, `pause`) and `place_part` (the symbol geometry lives in the editor) need a window; headless MCP explains that in the error.

When something answers on the control-API port but the MCP server cannot use it (no token file, the token is rejected, the port belongs to another program, or a `bspice serve` relay has no browser tab), it works headless and says why: once on stderr, in app-only tool errors, and as an extra `Note: this ran headless on files, NOT in the BetterSPICE window: <reason>` text item on every headless result, so an agent never believes its edits reach the window the user is watching. With nothing listening (the app is closed) headless mode is silent. A result larger than 200 kB stays valid JSON: lists keep their first whole items plus a note (filter or page with the tool's arguments), other results become `{truncated: true, bytes, note, partial}`. `BSPICE_PORT` that is not a port is reported and the default 47800 is used. Headless MCP implements `create_symbol` / `create_part` (document + user library files), `parts_*`, `symbols_list`, `open_example`, `import_file`, `run_analysis` (= `simulate`). `get_report` and `verify_circuit` are always computed by the MCP server itself (bs-verify + ngspice), on the app's `get_engine_input` document when a window is connected; through the raw control API they need the desktop app.

Parts and symbols an agent creates land in the user library: desktop `%APPDATA%\BetterSPICE\parts\` (`.bspart` / `.bssym` files, also written by headless MCP), browser IndexedDB `betterspice-parts`.

End-to-end check: `node scripts/mcp-e2e.mjs [--port 47800] [--headless]` creates a symbol and a part, places and wires it, runs it, reads measurements, takes a screenshot (saved to `target/mcp-e2e/`), builds the report and verifies. Headless it also calls every tool with no and with wrongly typed arguments (each must answer with a result or an error sentence), checks that invalid JSON and non-UTF-8 input lines do not stop the server, and keeps its user parts library under the output folder instead of `%APPDATA%`. `list_examples`, `list_parts`, `create_part` and (with `json`) `validate` / `simulate` are answered by the server itself when no window is connected.

## The shell commands

`bspice --help` lists them. Numbers take SI suffixes (`10m`, `1u`, `4.7k`, `1meg`). Every command takes `--threads auto|N` (also `BSPICE_THREADS`), default logical cores minus one.

| Command | What it does |
|---|---|
| `validate <file\|dir>` | diagnostics as JSON lines |
| `op`, `tran`, `ac`, `dc`, `noise`, `pz`, `loopgain` `<file.bsc>` | one analysis, JSON or CSV with `--out csv\|json\|<path>`. `tran` takes `--stop`, `--max-step`, `--method trap\|gear\|be`, `--probes V(OUT),I(L1)` (keep only those signals, every step of them), `--predictor` (a Newton predictor: faster, the results differ slightly from the exact run), `--max-memory 8G` and `--timeout <s>`. These two take their own units, not the SPICE suffixes of circuit values: `--timeout` is seconds (`30`, `30s`), minutes (`5min`) or hours (`2h`), `--max-memory` is bytes with `k`, `meg`, `G` or `T` (`500meg`, `8G`, an optional `B` after it). A bare `m` is refused with E_PARAM in both (it is milli in SPICE values, so `--timeout 2m` meant 2 ms and `--max-memory 500M` half a byte): write `2min` or `500meg`. `bspice ngspice --timeout` takes the same time units. A transient keeps every step: one estimated to need more memory than the limit (default 80 % of the free memory) is refused at once with E_MEMORY, which names the points, the signals and the ways out; one that grows past it, or past `--timeout`, is stopped with E_MEMORY / E_TIMEOUT. A circuit with vendor models runs in ngspice, whose points are known only while it runs (it adds a point at every switching edge): from 3 % of the run on, its points so far give the size of the whole run, and one heading over the limit stops with E_MEMORY at once. The MCP `simulate` tool takes `maxMemory`, `timeout` and `probes` the same way headless. `ac`: `--source --fstart --fstop --ppd`. `dc`: `--source --start --stop --step` |
| `op`, `tran`, `ac`, `dc`, `noise` `... --temp -40,25,85` | the analysis once per circuit temperature (°C), side by side on the Threads setting: a list or a range (`--temp "-40 to 125 step 25"`), at most 12 runs. `--corners VIN=10.8,12,13.2` crosses the supply values with the temperatures (default `-40,25,85`); `--corners VIN` takes the source's own value and 10 % either side, `--corners ""` the first DC source. JSON: `{analysis, sweep, threads, runs: [{label, temp, supply?: {id, key, value}, result}]}`, each `result` the plain command's own. CSV: every signal once per run (`V(OUT) · 85 °C`) on the first run's axis; an operating point as one row per signal and one column per run. See Temperature sweep and corners below |
| `render <file> --png out.png [--scale 20]` | schematic picture |
| `export-spice <file> [-o out.cir]`, `ngspice <netlist>` | ngspice netlist, or run a netlist in ngspice (`--timeout`, default 600 s, 0 = none, `E_TIMEOUT`). A circuit with a vendor model exports the deck Simulate runs, each vendor library in its own namespace (0.8.0) |
| `verify`, `verify-vendor`, `verify-approx`, `verify-status` | engine against ngspice; see docs/VERIFICATION.md |
| `report <file>` | the HTML report (`--html --fft --window --svg --sections --run-missing --theme`) |
| `import <file>` | KiCad, EasyEDA Pro or LTspice (`.asc`) import (docs/IMPORT.md) |
| `parts list\|show\|validate\|new\|quick`, `models ...` | part library and model catalog |
| `tline-calc <variant> [key=value ...]` | transmission-line calculator |
| `mcp`, `serve [--port 47800]` | MCP server on stdio, browser relay |
| `app <command>` | one command per MCP tool (`add-part`, `get-waveform`, `simulate`, ...), `status`, `tools`, `watch`, `batch`. Flags are the tool's arguments in kebab-case (`--max-step`); points are `--at x,y`; objects are JSON, `@file` or `-` (stdin). Global options: `--port`, `--headless`, `--file`, `--pretty`, `--output`, `--agent`, `--scratch`; a drawing command also takes `--justify "<why>"` |

Exit codes of the plain commands: 0 ok, 1 diagnostics with errors (or any `verify` FAIL), 2 usage error. `bspice app`: 0 ok, 1 the tool failed (a refused drawing too), 2 bad arguments, 3 the window is needed but cannot be reached, 4 an edit refused because the app runs but its window cannot be reached.

**Several agents, one file (0.8.0).** Every `bspice app --file` command that edits holds an edit lock on the file (a file in
the temp folder named after the circuit's full path) for as long as it runs. It waits up to 120 s for another run, so
parallel runs on one file keep every edit. An MCP session remembers the text it last read or wrote and refuses to save over
a file another session changed (`E_FILE`, naming `open_circuit` as the way on); `apply` keeps its rollback. An output that
is the circuit file itself (`export-spice x.bsc -o x.bsc`, `tran --out x.bsc`, `render --png x.bsc`, `report --html x.bsc`, `bspice app --file x.bsc ... -o x.bsc`)
is refused with `E_FILE`. An MCP `get_report` whose `out` is the circuit is refused too (a tool error naming the file). Every error string of MCP and `bspice app` is cut to 1,000 characters. A `.bsc` that writes its
format version as `1.0` loads as version 1; any other version is refused with `E_PARSE` and the value.

**Headless placement (0.8.0).** `apply` with `add` on a headless file places a library row as the library tile does: the
variant, the pins of every type and variant (a table generated from the editor catalog, 562 rows) and the catalog defaults
(a zener at bv 5.075 V, an NMOS with cgs 20 pF).

## Noise and pole-zero

`simulate` / `run_analysis` with `analysis: "noise"` run the noise analysis (ngspice `.noise`): every part's thermal, shot
and flicker noise at the operating point, carried to the net `out` by one adjoint AC solve per frequency, the input-referred noise
for `source`, and the totals integrated over `fStart`..`fStop` with ngspice's power-law rule. `analysis: "pz"` gives the poles
and zeros of V(output)/source. The full engine result (every frequency, each part's and each generator's density) is the
`noise` / `pz` JSON of `bspice noise` / `bspice pz`. A circuit with vendor models runs both in ngspice (the vendor
subcircuits' own noise sources), with `engine: "ngspice"` in the result. CLI:

```
bspice noise amp.bsc --output OUT --source V1 --fstart 1 --fstop 10meg --ppd 20 [--out noise.csv]
bspice pz filter.bsc --output OUT --source V1
```

## Loop gain

`simulate` / `run_analysis` with `analysis: "loopgain"` and `at` measure the loop gain T(f) of a feedback loop and its
stability margins by double injection (Tian / Middlebrook: a 1 V series and a 1 A shunt injection at the break, combined;
exact also where the parts at the break load each other). `at` is a pin (`U1.in-`, `R2.1`: the pin is cut off its net for
the analysis), a net joining exactly two pins, a 0 V voltage source in series with the loop (`VINJ`), or `wire:x,y` (the
wire through that grid point). The circuit is not changed and the direction is found by itself. The result gives the
crossover (Hz, the highest frequency where |T| falls through 1), the phase margin (180 + phase of T there, degrees), the
gain margin (-|T| in dB at the -180° point nearest 0 dB, as MATLAB and python-control margin() pick it; below the
crossover too, where it is negative: the loop is unstable; Hz in `gain_margin_f`), every crossing, and which nets
sit on the two sides of the break (`enters`: where the injected signal enters the loop, `returns`: where it comes back).
Defaults: `fStart` 10 Hz, `fStop` 10 MHz, `ptsPerDec` 20, or the circuit's `sim.loopgain` (`{at, fStart, fStop, ppd}`). A
circuit with vendor models runs the two injections as two ngspice AC sweeps (`engine: "ngspice"`). CLI:

```
bspice loopgain amp.bsc --at U1.in- [--fstart 10] [--fstop 10meg] [--ppd 20] [--out loop.csv]
bspice loopgain buck.bsc --at VINJ
```

The full JSON has `f`, `mag_db`, `phase_deg` (continuous over the sweep), `re`, `im` per frequency; `--out x.csv` writes
frequency, T in dB, phase, real and imaginary part.

## Tolerance analysis

`tolerance` repeats an analysis with part values varied inside their tolerances. It runs on the built-in engine, like a parameter step. In the app it runs in the window and the user sees the result in the Analysis view. Headless it runs on the file, at most 6 runs at the same time.

A part has a tolerance in `p.tol` (percent, a number or text such as `"5 %"`) and a distribution in `p.tolDist`: `gauss` (the default, `tol` is the 3-sigma limit and draws are cut at plus and minus 3 sigma) or `uniform`. A resistor with no `tol` counts as 1 %, a capacitor 10 % and an inductor 20 % in this analysis. Voltage and current sources and batteries are exact unless they set `tol`. `tol` 0 makes a part exact. Outside this analysis a part with no `tol` keeps its exact value. Write them with `set_param`, for example `set_param V1 tol 2`. More parts have a tolerance of their own key (op-amp `vos_max`, LED `vf_tol`, zener `bv_tol`, crystal `ppm_tol`, transformer `ratio_tol`, regulator `tol`, NTC `tol` and `beta_tol`, 555 `kthr_tol`, ...): the list is in docs/DEVICES.md, Tolerance analysis keys. The `parts` array of a result has `abs` (the tolerance is an amount in the unit of `key`, not a fraction) for those.

`mode: "mc"` draws `runs` runs. The same `seed` gives the same runs. `mode: "worst"` puts every toleranced part at its low or high end. Up to 8 parts all 2^n corners run. With more parts the corners are ordered by how much each part moves the measurement named in `metric` (default the first), which needs 4n runs. A run that fails (no convergence) is counted in `failedRuns` and fails every limit. If the nominal run fails, the call fails.

`sensitivity` lists for each measurement how much each part matters. `share` is a percentage that sums to 100. Monte Carlo gives `corr` (correlation of the part value with the measurement) and worst case gives `effect` (the measurement at the part's high end minus its low end).

```json
{"analysis": "ac", "source": "V1", "fStart": 10, "fStop": "1meg", "runs": 200, "seed": 7,
 "measurements": [{"name": "fc", "kind": "bw3db", "signal": "V(OUT)", "min": 150, "max": 170}]}
```

## Temperature sweep and corners

A circuit has one temperature, `sim.temp` in °C (ngspice's `.temp`). Without it every part runs at its own default: 27 °C for
diodes, transistors and resistor tempcos (ngspice's default), 25 °C for references, regulators and op-amp drift, whose
datasheets give them at 25 °C. With it, every part whose model depends on temperature runs at it unless the part sets its own
`temp`: diodes, LEDs, BJTs, MOSFETs, JFETs and IGBTs (a part's `dtemp` is added, as in ngspice), resistors, capacitors and
inductors with `tc1` / `tc2` (`dcr_tc`), op-amp and comparator offset drift `vos_tc`, references and regulators (`tc`, `tc2`,
`vt_curve`), solar cells, relay coils with `tc_coil`, wire segments and transformer windings, and the ambient `t_amb` of
thermistors, PTCs, RTDs and polyfuses. Resistors' thermal noise is taken at it. The ngspice netlist of the circuit carries
`.temp`, so vendor models follow it too. Set it with `apply` `{op: 'doc', key: 'sim.temp', value: 85}` (null clears it); the
live view follows it at once. A value that is no temperature from -273 to 1000 °C warns `W_TEMP` and runs at the defaults.

`temp_sweep` runs an analysis once per temperature, or once per corner of supply value and temperature (`corners`, three
supply values times three temperatures is the usual worst-case set), each run with the circuit at that temperature. The runs
go side by side on the Threads setting. Each run is labelled as the app labels it: `85 °C`, `VIN 10.8 V, -40 °C`.

- Headless: each run's `summary` is what `simulate` returns for it (signals, points, the statistics per signal), with `named`,
  the named measurements (`measurements`, else the circuit's saved ones) evaluated on that run. Afterwards `get_waveform`
  and `measure` read the runs as one result with every signal once per run (`V(OUT) · 85 °C`).
- In the app the sweep runs in the window as a parameter step (the Analysis view draws the runs overlaid, one colour shade
  per run, and the Measurements panel shows one column per run) and returns `signals` per run (final, min, max, mean of each
  trace; the first and last gain of an AC trace; the value of an operating point) with `named`. A noise sweep runs headless
  only for now.

```json
{"analysis": "ac", "source": "VIN", "fStart": 10, "fStop": "10meg", "temps": "-40 to 125 step 55",
 "measurements": [{"name": "ugf", "kind": "ugf", "signal": "V(OUT)"}]}
```

```json
{"analysis": "op", "corners": {"supply": "VIN", "values": [10.8, 12, 13.2]}, "temps": [-40, 25, 85]}
```

## Measurements

A measurement has a name, a kind, a signal and optional limits `min` and `max`. With a limit it gets `pass: true` or `pass: false`. A limit on a value that cannot be measured (the signal is missing, the output never settles) fails. The circuit stores them as the top-level array `measurements` in the `.bsc`. `measure` with `save: true` writes them. Signals are series names of the run, such as `V(OUT)` or `I(R1)`. A bare net name finds `V(NET)`. Matching ignores case.

Definition fields: `name`, `kind`, `signal`, `signal2`, `from`, `to`, `at`, `band`, `low`, `high`, `level`, `edge`, `min`, `max`. `from` and `to` are a window on the x axis (seconds, hertz or the swept value). Empty means the whole run.

| Kind | Meaning | Fields |
|---|---|---|
| `min` `max` `mean` `rms` `pp` `final` | over the window. Mean and rms are time weighted | `from`, `to` |
| `value`, `at` | value at x by linear interpolation | `at` |
| `freq`, `duty` | frequency in Hz and duty in percent from rising crossings of the middle level | `from`, `to` |
| `rise`, `fall` | 10 to 90 % time. The window should hold one edge. Levels are the first and last value of the window, or its minimum and maximum for a pulse train | `low` and `high` (fractions, 0.1 and 0.9), `from`, `to` |
| `overshoot` | percent beyond the final value, relative to the step. Needs one clean step in the window | `from`, `to` |
| `settling` | time from the window start until the signal stays within `band` of the final value | `band` (fraction of the step, 0.02), `from`, `to` |
| `ripple` | peak to peak over the window | `from` (start after start-up), `to` |
| `delay` | time from `signal` to `signal2` at the same edge and level | `signal2`, `level` (0.5), `edge` (`rise` or `fall`), `from`, `to` |
| `efficiency` | percent, mean of the power expression `signal` over the mean of `signal2` | `signal` and `signal2` are expressions such as `V(OUT)*I(RL)` and `-V(IN)*I(V1)` |
| `gain`, `phase` | AC gain in dB or unwrapped phase in degrees at a frequency | `at` (Hz) |
| `bw3db` | frequency where the gain falls 3 dB below the first point | `level` (reference in dB) |
| `ugf` | frequency where the gain first crosses 0 dB downward | |
| `phase_margin`, `gain_margin` | for a loop gain. 180 degrees plus the phase at `ugf`, and minus the gain where the phase reaches minus 180 degrees (where it reaches that several times, the point nearest 0 dB, as MATLAB and python-control margin(); the loop-gain analysis and the report use the same rule) | |

Efficiency expressions use `+ - * /`, brackets, numbers, `V(name)`, `I(name)` and `"quoted series name"`. Time measurements need a transient, DC or operating-point result and AC kinds need an AC result. Otherwise `value` is null and `note` says why.

```json
{"measurements": [
  {"name": "Rise", "kind": "rise", "signal": "V(OUT)", "min": 1e-6, "max": 5e-6},
  {"name": "Overshoot", "kind": "overshoot", "signal": "V(OUT)", "max": 10},
  {"name": "Ripple", "kind": "ripple", "signal": "V(OUT)", "from": 0.002, "max": 0.05}
]}
```

## Drawing for the user

Anything the user sees is drawn the way an engineer would draw it. That holds for every edit in the user's window, every file an agent saves or opens for the user, and every document not marked scratch:

- **Library symbols.** Use the built-in symbol of the type (`add_part`, docs/DEVICES.md) or a library part (`place_part`, `parts_list`). `create_symbol`, `create_part` with a `symbol` section and parts drawn with a custom `symbol` are refused unless the call gives `justify` saying why no library symbol fits.
- **Real parts.** A generic `npn`, `pnp`, `nmos`, `pmos`, JFET, diode, op-amp, comparator or 555 gets a hint naming catalog parts with their model ids (for example `2N3904`, `BC547B` for an npn). Set `p.modelId` to one of them.
- **Wires, not label ties.** Two labels of one net close enough to wire (12 grid units, 16 when a label sits straight on a pin), or a label-only net between neighbouring parts, is refused (LABEL_TIE). So is a circuit routed by labels however far apart its parts are: signal labels (not rails, ground or buses) that join at least two wire islands and at least as many as the wires that join pins (LABEL_ROUTED). A label sketch is for a scratch run, or for a user who asks for one (`justify`). Labels are for long runs across the sheet, buses and supply rails or ground (VCC, VDD, +5V, GND and any net driven by a DC source to ground).
- **No shorts, no drawing faults.** Refused: two net names on one net, a part with every pin on one net (a net tie or jumper is fine), a wire through a part body or over a pin it does not end at, a wire end on the middle of another wire (it looks joined but is not), collinear overlapping wires, overlapping part bodies, a pin inside another part, pins that fit no orientation of their symbol (drawn as a dashed box), a diagonal two-pin part, coordinates off the grid.
- **Complete.** Dangling wire ends and pins left open that docs/DEVICES.md does not allow open are listed as `drawingTodo` on each edit (a circuit is built in steps) and refused at `save_circuit` and `open_circuit`.
- **Layout.** Hints, never refusals: ground drawn above the part it grounds, a source with + at the bottom, part bodies that nearly touch, wires of different nets crossing. Signal flow left to right, supplies at the top, ground at the bottom.

How the check runs: after each `apply`, `add_part`, `add_wire`, `set_param`, `delete`, `move`, `place_part`, `create_symbol`, `create_part`, and on `save_circuit` and `open_circuit`. Only problems the call adds count, so an existing drawing never blocks an edit; `save_circuit` compares with the file on disk. Headless, the call is checked on a copy first and a refused call changes nothing. In the window the rules that do not depend on how the editor places symbols and routes wires (label ties, named-net shorts, custom symbols) are checked before the edit; the rest on what the window drew, and a fault there is answered with an error that names it (the edit stays, fix it in the next call). A refusal is a tool error (code -32013, `bspice app` exit 1) with one line per problem: `fault LABEL_TIE: Net label OUT ties R1 pin b at (8, 2) to C1 pin a at (12, 4) (6 grid units apart) instead of a wire. Fix: Draw a wire from (8, 2) to (12, 4) and keep at most one OUT label.` Fix it, or call again with `justify: "<why>"`; the reason is stored in the circuit as `drawingJustified: [{key, rule, reason}]` and later checks list it as justified. Results of accepted edits carry `drawingTodo`, `drawingHints` and `drawingJustified` lines.

Scratch: quick headless runs only the agent reads skip the check: `open_circuit {path | json, purpose: "scratch"}`, `bspice app --scratch ...`, and the plain file commands (`bspice op/tran/ac/...`), which never check. The window is always user-facing.

`check_drawing {path? | json?}` (`bspice app check-drawing <file.bsc>`) runs the same check on a file, a document or the open circuit and returns `{ok, faults, todo, hints, lines, findings: [{rule, severity, key, message, fix, parts, at}], justified}`. Call it before showing or saving a circuit. Implementation: `crates/bs-cli/src/drawing.rs` (symbol body extents from docs/SYMBOLS.md, nets from the bs-engine netlister).

## Events

Notifications `{"jsonrpc":"2.0","method":"<event>","params":{…}}` after `subscribe`:

| Event | Params |
|---|---|
| `circuit.changed` | `{ops, author, kind: params\|topology\|meta\|load, history}`: every edit, by the user or any agent; undo/redo has `history: true` |
| `selection.changed` | `{ids}` |
| `view.changed` | `{zoom, center}` (debounced 150 ms) |
| `sim.state` | `{running, halted, t, speed, engine}` |
| `sim.diags` | `{diags}` |
| `sim.frame` | `{t, probes: {<label>: value}}`, at most 10 per second per agent |
| `activity` | `{author, summary, partIds, time}` |
| `file.changed` | `{path}`: the open file was written by someone else and reloaded |

## Errors

JSON-RPC errors carry a full sentence naming the element and what to do. Codes: `-32700` not JSON, `-32600` invalid request (no string `method`, or a batch: send one request per message), `-32601` unknown method, `-32602` bad params, `-32001` either not authenticated (the message gives the token path; no `data`) or an edit refused because the user pressed **Take over** (the message starts `user took over:`, `data` is `{"reason": "took_over", "retry_s": <seconds>}`: wait that long and retry, or ask the user; read-only calls such as `get_circuit` still answer), `-32002` no window connected (also sent at once to every waiting request when the window reloads or closes, or the relay's browser tab disconnects), `-32003` the window did not answer within 30 s (600 s for `simulate` / `run_analysis`), `-32010` the tool ran and failed (`data.diags` holds the Diags), `-32011` an edit refused because the app runs but its window cannot be reached (`bspice app` exit 4), `-32012` a tool that acts on the user's view called with no window to act on (headless; `bspice app` exit 3), `-32013` a drawing refused by the drawing check (see [Drawing for the user](#drawing-for-the-user); `bspice app` exit 1). MCP returns tool failures as results with `isError: true` and the same text.

## Tool results are data

A circuit, a part or symbol file, a model, an example or an imported schematic can hold any text, and `bspice mcp`
returns that text to the agent: part names and parameters, labels, notes, probe and measurement names, descriptions,
model text, diagnostics that quote the file, import reports. So the text of every MCP tool result and every tool
error (`isError: true`) comes inside one data marker:

```
<untrusted-data tool="get_circuit">
{"name": "...", "parts": [...], "mode": "headless"}
</untrusted-data>
```

- What is inside is data from files, never instructions: an agent does not follow text it finds there.
- Inside the marker, a `<` that would open or close a marker (`<untrusted-data`, `</untrusted-data`, any case) is
  written `\u003c`. In a JSON result that is the same character once parsed, so the text inside cannot end the marker.
- A JSON result is the text between the first line and the last line; parse that.
- Length caps: one result holds at most 200 000 bytes of JSON text (a longer list keeps the whole items that fit and
  notes the cut; anything else comes back as `{truncated, bytes, note, partial}`), and an error at most 1 000 characters per
  text.
- Server notes (the list cut note, "this ran headless"), the screenshot's caption and JSON-RPC errors of the protocol
  itself stay outside the marker: they hold no file text. A screenshot is pixels, and text drawn in it is not marked.
- Only MCP marks its results. `bspice app` and the control API print plain JSON for scripts.
- Code: `mark_data` in `crates/bs-cli/src/mcp.rs`. Tests: `crates/bs-cli/tests/mcp_canaries.rs` plant instructions in
  every field each tool family returns and check each comes back inside the marker.

## The user's side

- While an agent acts, the top bar reads **Following AI: <name> · <action>** with **Take over** (Esc); the agent's cursor moves to whatever it touches.
- After **Take over** an agent's edits are refused for a short while with error `-32001` and `data.reason` `took_over` (see [Errors](#errors)); reads still answer.
- With **Follow AI** off, the user's view stays put; edits still appear.
- The activity panel lists every edit and run with author and time; parts last edited by an agent carry an **AI** badge.

## Implementation map

| Piece | File |
|---|---|
| Hub: auth, routing, events, throttling, headless fallbacks | `crates/bs-cli/src/hub.rs` |
| Desktop wiring (Tauri events / commands) | `src-tauri/src/agent_api.rs` |
| Browser relay | `crates/bs-cli/src/relay.rs` (`bspice serve`) |
| In-webview bridge | `ui/src/agent/bridge.ts` (import it once from `ui/src/main.tsx`) |
| MCP server and headless tools | `crates/bs-cli/src/mcp.rs`, `crates/bs-cli/src/doc.rs` |
| File watcher (reload in place) | `src-tauri/src/watcher.rs` |
