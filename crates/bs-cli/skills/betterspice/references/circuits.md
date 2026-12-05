# Circuits: the .bsc format, edit ops and pin order

From the BetterSPICE docs (docs/ARCHITECTURE.md, docs/AGENT_API.md, docs/DEVICES.md in the source; DEVICES.md is the
complete list of part types, this page has the common ones).

## Circuit file: `.bsc` (JSON, version 1)

```json
{
  "bsc": 1,
  "name": "Buck, 12 V to 5 V",
  "category": "Switching converters",
  "description": "One line: what to watch.",
  "sim": { "dt": 1e-7, "speed": 1e-4, "vRange": 15, "simulate": { "stop": 0.01, "maxStep": 1e-7 } },
  "parts": [
    { "id": "R1", "type": "res", "pins": [[10, 4], [10, 8]], "p": { "r": 1000 } },
    { "id": "M1", "type": "nmos", "variant": "power", "pins": [[20, 4], [16, 6], [20, 8]], "p": { "vto": 2, "kp": 5, "bodyDiode": true } }
  ],
  "wires": [[10, 4, 20, 4]],
  "labels": [{ "name": "VOUT", "at": [30, 4] }],
  "probes": [{ "label": "V out", "kind": "v", "at": [30, 4] }, { "label": "I L1", "kind": "i", "part": "L1" }]
}
```

- Optional top-level keys (v1 additions):
  - `"power": [{ "net": "VCC", "at": [x, y], "style": "bar|arrow|gnd|chassis" }]`: power flags; same net name = same net, globally.
  - `"globals": [{ "name": "SDA", "at": [x, y] }]`: global labels (across sheets). Plain `labels` stay local to their sheet.
  - `"graphics": [{ "kind": "text|line|rect|circle|arc|polyline", "at": [x, y], "to"?: [x, y], "pts"?: [[x, y]...], "text"?: "...", "size"?: 1 }]`: no electrical meaning (notes, frames, imported decorations). Coordinates may be fractional.
  - `"sheets": [{ "id": "S1", "name": "Power", "file": "power.bsc" | "doc": {…embedded .bsc…}, "at": [x, y], "size": [w, h], "pins": [{ "name": "VIN", "side": "l", "offset": 2 }] }]`: hierarchical sheets; inside the child, `"ports": [{ "name": "VIN", "at": [x, y] }]` connect to the parent sheet pin of the same name. The engine flattens with instance prefixes (`S1/R3`).
- Coordinates are integer **grid units** (1 unit = 20 world px at zoom 1).
- `pins` lists each terminal's grid point **in the order given in `docs/DEVICES.md`** for that type. Connectivity comes from geometry: pins and wire endpoints on the same grid point are one net; labels with the same name join nets; `gnd` parts join net 0. Wires join only at endpoints (the editor splits wires at T-junctions).
- `sim.simulate` sets the transient defaults the Analysis panel opens with: `stop`, `maxStep`, and optionally `method` (`trap` | `gear` | `be`) and `uic` (`true`: start from initial conditions, no operating point, like a power-up from 0 V).
- `p` holds parameters in SI units, plain numbers. Unknown keys are kept and ignored.
- `sliders` (optional, UI only, the engines ignore it) remembers the inspector slider range per parameter key: `"sliders": { "v": { "min": -12, "max": 12, "log": false } }`. `log` applies only when `min` and `max` are on the same side of zero.
- `variant` selects the symbol drawing (and for op-amps the pin count). It never changes physics unless DEVICES.md lists the change.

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
| `set` | `id, key, value` | Parameter (SI units, plain numbers), or `variant`, `id` (rename), `pins`, `type` (sources only: switch between `vdc`, `vsin`, `vpulse`, `vpwl`, `battery`, `idc`, `isin`; values carried over). `id: "$doc"` sets document keys. |
| `del` | `ids` | Delete elements (probes of deleted parts go too). |
| `label` | `name, at` | Net label: same name = same net. |
| `probe` | `probe: {label, kind: 'v'\|'i'\|'vd', at? \| part?, scope?}` | Scope probe. `scope` = scope pane index (0 = first; default: the pane the user last clicked). Move one later with `{op: 'set', id: 'p:<label>', key: 'scope', value: n}`. |
| `doc` | `key, value` | `name`, `description`, `category`, `sim.<key>`. |
| `create_symbol` | `symbol: {id, name?, body, pins: [{name, number, at, side, role}], graphics?, variants?}, replace?` | Store a custom symbol in the document (`symbols`) and the user library (docs/SYMBOL_FORMAT.md). Validation errors name the pin and field. |
| `create_part` | `bspart: {...}, replace?` | Store a part definition (docs/BSPART.md, optional `symbol` section) in the document (`partDefs`, by MPN) and the user library. |
| `place_part` | `partRef, at, rot?, mirror?, id?, p?` | Place a part from the document, the user library or `parts/library` (MPN or file name); its definition and symbol are embedded in the document. `rot`: quarter turns or 90/180/270. |
| `add` with a custom symbol | `part: {type, symbol: "<symbol id>", symPins: ["1", ["2","6"], ...], symVariant?, at, rot?}` | Plain add drawn with a custom symbol: `symPins[i]` = the symbol pin number(s) of device pin `i` (a list ties several package pins, e.g. two GND pins, to one device pin). |

Every op carries its author: `user` or `ai:<name>`. The server sets it from the connection; agents do not need to send it.

## Device types (contract for `.bsc`, engine, editor symbols)

Pin order is fixed per type. Pin currents are reported **into** the part. Defaults apply when a key is missing.

## Passive and sources

| type | pins | params (default) | notes |
|---|---|---|---|
| `res` | a, b | `r` (1000) | |
| `cap` | a, b | `c` (1e-6), `ic` (none), `esr` (0) | |
| `ind` | a, b | `l` (1e-3), `ic` (none), `dcr` (0) | |
| `wireseg` | a, b | `len` (1 m), size: `mm2` (0.5) or `awg` or `d` (m), `material` cu / al, `temp` (20 °C) | plain wire: R = ρ(T)·len/A, L = 2e-7·len·(ln(2 len/r) − 0.75); simulates and exports as L + series R |
| `pot` | a, b, wiper | `r` (10000), `pos` (0.5), `r_end` (0.005·r, at each end) | variant sets the taper: `log` (audio), `rlog` (reverse log), else linear (`lin`, `trimmer`, `slide`, `rheostat`) |
| `xfmr` | p1, p2, s1, s2 | `lp` (1e-3), `ratio` (1), `k` (0.999) | coupled inductors |
| `xfmr_wdg` | one pin per terminal of every winding (named in `windings`) | `windings` (list), `core` (`lp`, `al`, `geom`), `lp` (1e-3), `k` (0.999), `al`, `ae`, `le`, `mur`, `lg`, `bsat`, `lsat`, `knee`, `rc`, ... | transformer with any windings and taps, saturating core, leakage, DCR, capacitance, core loss: docs/TRANSFORMER.md |
| `switch` | a, b | `closed` (1), `ron` (0.01), `roff` (1e9) | clicking toggles |
| `vswitch` | a, b, c+, c− | `von` (1), `voff` (0), `ron` (0.01), `roff` (1e9) | smooth transition between voff and von |
| `fuse` | a, b | `irated` (1), `itrip` (1.5·irated), `i2t` (0.7·irated² fast, 20·irated² slow / breaker), `r` (0.1/irated^1.3 cold), `r_hot` (4), `vrated` (250), `imag` (10·irated, breaker), `t_open` (98 °C; 70 thermostat), `t_close` (t_open − 15), `t_amb` (25), `rth` (50 °C/W), `tau_th` (10 s), `roff` (1e9), `blown` (0) | variant `fast` \| `slow` \| `breaker` (I²t melting, breaker also trips at once above `imag`), `thermal` (open when `t_amb` ≥ `t_open`), `thermostat` (self-heating, recloses at `t_close`); no variant: `r` (0.01), opens at once above `itrip` (1) |
| `vdc` | +, − | `v` (5) | |
| `vsin` | +, − | `amp` (5), `freq` (50), `offset` (0), `phase` (0, degrees), `delay` (0, s) | before `delay` the value holds where the sine starts (offset + amp·sin(phase)); exports as SPICE SIN with TD |
| `vpulse` | +, − | `v1` (0), `v2` (5), `delay` (0), `rise` (1e-9), `fall` (1e-9), `width` (5e-6), `period` (1e-5) | PWM / clock; times must be ≥ 0 (E_PARAM names the key); rise + width + fall longer than the period warns `W_PARAM` with the largest width or the smallest period that fits |
| `vpwl` | +, − | `points` ([[0,0]]), `td` (0, s), `r` (unset, s) | array of [t, v]; `td` starts the list that much later (the first value holds until then); `r` (SPICE `r=`) repeats the section from time `r` to the last point forever after the last point (`r` = 0 repeats the whole list); an `r` outside the list warns `W_PARAM` and the list plays once. SPICE export `PWL(...) r= td=` |
| `vfunc` | +, − | variant / `wave` square \| sine \| triangle \| sawtooth; `freq` (1e3), `vpp` (5), `levels` from0 (0…vpp) \| centred (±vpp/2) \| custom (`offset` = mid level), `duty` (0.5: square high time at the 50 % level, triangle rising part), `rise`, `fall` (1e-9; sawtooth fall), `phase` (deg, advances), `delay` (s: every wave holds its start-of-period level until then; the sine holds the mid level) | function generator; square/triangle/sawtooth are exact PWL pulses (SPICE PULSE on export) |
| `vsquare` | +, − | `vlo` (0), `vhi` (5), `freq` (1e3), `duty` (0.5, high time at the 50 % level), `delay` (0, s: low until then) | simple square wave, 1 ns edges |
| `ifunc` | +, − | as `vfunc` with `ipp` (2e-3) | current function generator; current leaves the + pin |
| `idc` | +, − | `i` (1e-3) | current leaves the + pin into the circuit |
| `isin` | +, − | `amp` (1e-3), `freq` (50), `offset` (0), `phase` (0), `delay` (0) | as `vsin`; current leaves the + pin |
| `vcvs` | +, −, c+, c− | `gain` (1) | E |
| `vccs` | +, −, c+, c− | `gm` (1e-3) | G |
| `ccvs` | +, −, s+, s− | `rt` (1000, Ω) | H: V(+, −) = rt · I(sense). The sense port s+ to s− is a 0 V branch (an ideal ammeter): wire it in series with the branch to sense; the current into s+ is positive. Readout `i_sense`. SPICE export: `V<id>_SENSE s+ s− 0` plus `H<id> + − V<id>_SENSE rt` |
| `cccs` | +, −, s+, s− | `gain` (1) | F: gain · I(sense) flows into + and out of − through the source (as `vccs`); sense port as `ccvs`. Readout `i_sense`. SPICE export: `V<id>_SENSE` plus `F<id> + − V<id>_SENSE gain` |
| `gnd` | a | `net` (""), `r_iso` (1e9), `c_iso` (1e-11) | no name (or `GND` / `0`): joins net 0. A name (`ISO1`) makes an isolated ground domain, tied to net 0 only through `r_iso` ∥ `c_iso` (docs/SYMBOLS.md rule 3a); variant `iso` is the library's isolated-ground symbol |
| `battery` | +, − | `v` (3.7), `r` (0.05), `capacity_ah` (2); with a chemistry variant also `soc` (0.8), `cells` (1; 3 for `lipo_pack`), `r1` (0.02), `c1` (2000 F) | variant `liion` \| `lifepo4` \| `nimh` \| `alkaline` \| `coin` \| `leadacid` \| `lipo_pack`: open-circuit voltage = cells × the chemistry's curve at `soc`, `soc` falls with the charge drawn (`capacity_ah`), polarisation `r1` ∥ `c1` in series with `r` (coin `r` 15 Ω). Setting `v` pins the voltage (no discharge). No variant: a fixed `v` behind `r` |

## Semiconductors

| type | pins | params (default) | variants |
|---|---|---|---|
| `diode` | anode, cathode | `is` (1e-14), `n` (1), `rs` (0), `bv` (inf), `ibv` (1e-3), `cj0` (0), `tt` (0); plus every ngspice level-1 diode parameter (see "Full SPICE device models" below) | `rectifier`, `signal`, `schottky`, `zener`, `tvs`, `varactor` (symbol only; physics from params) |
| `led` | anode, cathode | `color` ("red"; orange, yellow, green, blue, white, uv, ir); `is`, `n`, `rs` default by colour: red 1e-18 / 1.9 / 2, orange / yellow 1e-19 / 1.9 / 2, green 1e-20 / 2.0 / 2, blue / white / uv 1e-22 / 2.6 / 2, ir 1e-16 / 1.6 / 1; plus the diode parameters | glow ∝ current |
| `npn`, `pnp` | c, b, e | `is` (1e-14), `bf` (100), `br` (1), `vaf` (inf), `rb` (0), `cje` (0), `cjc` (0); plus the full ngspice Gummel-Poon set | `darlington` (symbol) |
| `nmos`, `pmos` | d, g, s [, b] | `vto` (2 / −2), `kp` (0.1), `lambda` (0.01), `bodyDiode` (1 for power), `cgs` (0), `cgd` (0), `rds_on` (derived); `level` 1/2/3 with all ngspice MOS1/2/3 parameters, or `vdmos` (variant or param) for the ngspice VDMOS | `enh` (default), `dep` (depletion: vto sign flipped), `4pin` (adds bulk pin b), `power` (3-pin, body diode drawn), `gan`, `sic` (symbols) |
| `njf`, `pjf` | d, g, s | `vto` (−2 / 2), `beta` (1e-3), `lambda` (0); plus every ngspice JFET (level 1) parameter | |
| `igbt` | c, g, e | `vth` (5), `kp` (1), `vce_sat` (1.5), `cgs` (0), `cgd` (0) | |

## Analog ICs

| type | pins | params (default) | variants |
|---|---|---|---|
| `opamp` | in+, in−, out [, v+, v− [, null1, null2 / en]] | `gain` (1e5), `gbw` (1e6), `slew` (1e6 V/s), `vos` (0), `rail` (0 for rail-to-rail, else headroom V), `iq` (1e-3), `rout` (50) | `3pin` (ideal rails ±15 V internal), `5pin` (rails from v+/v−), `8pin` (offset null, physics: null pins unloaded), `sd` (6 pins: en pin, output off when en < v− + 0.8 V) |
| `comparator` | in+, in−, out, v+, v− | `hyst` (0), `tpd` (1e-7), `opendrain` (0) | |
| `vref` | out, gnd | `v` (2.5), `rout` (0.1) | TL431 style uses `shunt` variant (cathode, anode, ref) |
| `timer555` | gnd, trig, out, reset, ctrl, thr, dis, vcc | | behavioural: comparators at vcc/3, 2vcc/3, SR latch, discharge switch |

## Power blocks (fast behavioural, live-view friendly)

| type | pins | params (default) | physics |
|---|---|---|---|
| `reg` | in, out, gnd | `kind` ("ldo"), `vset` (5), `vdo` (0.3), `rout` (0.05), `iq` (1e-3), `ilim` (1), `psrr_db` (60), `eff` (0.9), `fsw` (5e5), `ripple` (0.02), `tau` (2e-5), `uvlo` (1, input voltage where the block turns on), `mult` (−1; charge pump out / in: −1 inverter, 2 doubler) | `ldo`: out = min(vset, vin − vdo) + PSRR-scaled input ripple; `buck`/`boost`/`buckboost`: averaged out with first-order response `tau`, triangle ripple at fsw, input current = Pout / (eff · vin); `chargepump`: out = −vin or 2·vin with rout; `iso`: isolated (gnd = output return); `ref`: precision source |


## Generic subcircuit / IC

| type | pins | params | physics |
|---|---|---|---|
| `subckt` | from `pinout` ("name:side name:side …", sides l/r/t/b), drawn as the generic IC box | `title`, `model` (vendor `.subckt` name), `lib` (file), `pinmap` (our pin index to subckt node order), `pinout` | with a vendor model: runs in ngspice (accurate mode; the live view uses the behavioural equivalent if one exists for the model's kind, otherwise shows "accurate-only" and is excluded from live with a clear Diag `E_MODEL` naming the part). Without a model: no physics, pins left open, warning Diag "X3 has no model: assign one". Importers use it for unrecognised symbols. |

## Measurement (no physics)

`probe` (kind v / i / vd), `label` (net name). Both live in `.bsc` under `probes` / `labels`, not `parts`.

