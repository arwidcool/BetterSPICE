# The `.bspart` part standard, version 1.1

A `.bspart` file describes one real component: who makes it, its package and pins, its datasheet numbers (with min / typ / max and test conditions), its thermal limits, a fast behavioural model for the live view and, optionally, a vendor SPICE model for **Simulate**. Every number can point back to the page of the datasheet it came from.

- Format: JSON (UTF-8, no BOM), one part per file, file name `<mpn-lowercase>.bspart`.
- Schema: [`docs/schema/bspart.schema.json`](schema/bspart.schema.json) (JSON Schema 2020-12).
- Field definitions per kind: [`parts/templates/<kind>.json`](../parts/templates/). Templates are the single source of truth for keys, units, ranges and which fields are required; the Part Wizard and `crates/bs-parts` both read them.
- Reference implementation: `crates/bs-parts` (`load`, `validate`, `to_bsc_part`).
- Example parts: `parts/library/*.bspart`.

Humans and AI agents write these files the same way: with any editor, then `bspice parts validate <file>` (or `bs_parts::validate`).

## 1. Versioning

`"bspart": "1.1"`. The major number changes only when an existing field changes meaning or a reader would misread an old file. Readers reject an unknown major version with `bspart: version "2.0" is not supported. This reader handles 1.x`. Minor versions only add optional fields; readers accept any `1.x` and keep unknown keys (they are preserved on save and reported as warnings, never errors).

| version | what it added |
|---|---|
| 1.0 | the first release: identity, package, quantities, thermal, curves, model, provenance, symbol |
| 1.1 | optional curve keys `x_scale`, `y_scale`, `digitized`, `note` (section 8). The Part Wizard writes 1.1 only when a curve uses one of them, so a part without them stays `1.0` |

Every `1.0` file loads unchanged by a `1.1` reader and gives the same part. A `1.0` file that already carries one of the new curve keys is read, and the validator says in a warning that they are new in 1.1.

## 2. Top-level layout

```json
{
  "bspart": "1.0",
  "kind": "regulator.ldo",
  "identity":   { ... },
  "package":    { ... },
  "electrical": { "<key>": <quantity>, ... },
  "noise":      { "<key>": <quantity>, ... },
  "thermal":    { "<key>": <quantity>, ... },
  "curves":     { "<key>": <curve>, ... },
  "model":      { "live": { ... }, "spice": { ... } },
  "provenance": { ... },
  "symbol":     { ... }
}
```

Required: `bspart`, `kind`, `identity.mpn`, and every field the template marks `required` (these are the ones the live model needs). Everything else improves accuracy.

## 3. Kinds

| kind | template | live device (DEVICES.md) |
|---|---|---|
| `passive.resistor` | `resistor.json` | `res` |
| `passive.capacitor` | `capacitor.json` | `cap` (with `esr`) |
| `passive.inductor` | `inductor.json` | `ind` (with `dcr`) |
| `timing.xtal` | `crystal.json` (= `ext/xtal.json`) | `xtal` (Butterworth–Van Dyke, DEVICES_EXT.md A14) |
| `passive.transformer` | `transformer.json` | `xfmr` |
| `protection.fuse` | `fuse.json` (= `ext/fuse.json`) | `fuse` (very fast / fast / slow / breaker, DEVICES_EXT.md A8; the library holds five catalog fuse parts, one of them a PPTC with a `ttt` time-to-trip curve) |
| `electromech.relay` | `relay.json` (= `ext/relay.json`) | `relay` (coil + contacts, DEVICES_EXT.md A1) |
| `diode.rectifier` | `diode.json` | `diode` variant `rectifier` / `signal` |
| `diode.schottky` | `schottky.json` | `diode` variant `schottky` |
| `diode.zener` | `zener.json` | `diode` variant `zener` |
| `diode.tvs` | `tvs.json` | `diode` variant `tvs` |
| `diode.led` | `led.json` | `led` |
| `transistor.npn` / `transistor.pnp` | `npn.json` / `pnp.json` | `npn` / `pnp` |
| `transistor.nmos` / `transistor.pmos` | `nmos.json` / `pmos.json` | `nmos` / `pmos` |
| `transistor.jfet` | `jfet.json` | `njf` / `pjf` (from `identity.polarity`) |
| `transistor.igbt` | `igbt.json` | `igbt` |
| `analog.opamp` | `opamp.json` | `opamp` variant `5pin` |
| `analog.comparator` | `comparator.json` | `comparator` |
| `analog.reference` | `vref.json` | `vref` (variant `shunt` when `identity.topology` = `shunt`) |
| `analog.timer555` | `timer555.json` | `timer555` |
| `regulator.ldo` | `ldo.json` | `reg` kind `ldo` |
| `regulator.buck` | `buck.json` | `reg` kind `buck` |
| `regulator.boost` | `boost.json` | `reg` kind `boost` |
| `regulator.chargepump` | `chargepump.json` | `reg` kind `chargepump` |
| `logic.gate` | `logic.json` | `not` / `and` / `or` / `nand` / `nor` / `xor` (from `identity.function`) |
| `digital.mcu` | `mcu.json` | `ctrl` (bits, fs, vref, vhi, rout, tr; you write the code) |
| `controller.pwm` | `pwm-controller.json` | `pwmctl`, variant from `identity.variant` (vmode, cmode, hyst, cot, pfc_tm, llc, qr) |
| `driver.gate` | `gate-driver.json` | `gatedrv`, variant from `identity.variant` (low, high_boot, half_bridge, isolated) |
| `controller.led` | `led-driver.json` | `ledctl` (buck_cc, boost_cc) |
| `controller.charger` | `charger.json` | `chgctl` (cccv, float) |
| `converter.adc` | `adc.json` | `adc` |
| `converter.dac` | `dac.json` | `dac` |
| `timing.pll` | `pll.json` | `vco` (the PFD and divider are separate blocks) |
| every other extended kind | `ext/<type>.json` (one per DEVICES_EXT.md type) | the template's `device`; each field's `param` names the device parameter it fills; variant from `identity.variant` |
| `generic.device` | `generic.json` (hand-written) | any device type the engine simulates, named by `model.live.device` (the template's `devices` list); its parameters are `model.live.p`, its variant `identity.variant` |

`parts/templates/index.json` lists every template (top level and `ext/`) with its `file`, and for the extended kinds `params` (field key → device parameter) and `percent` (fields stored in percent), so the editor's loader maps a part without reading every template. The relay, fuse and crystal templates at the top level are copies of their extended versions (`parts/templates/_src/build_templates.py` copies them), so the old stand-in kinds `passive.crystal` / `passive.fuse` and the `vswitch` relay mapping are gone. Extended templates also use the groups *Mechanical* and *Optical* (both stored in `electrical`).

## 4. `identity`

| key | type | notes |
|---|---|---|
| `mpn` | string, required | full orderable part number, e.g. `AP2112K-3.3TRG1` |
| `manufacturer` | string | `Diodes Incorporated` |
| `family` | string | `AP2112` |
| `description` | string | one line |
| `aliases` | string[] | other MPNs with the same electrical data (reels, second sources) |
| `polarity` | `"n"` / `"p"` | JFET only |
| `topology` | `"series"` / `"shunt"` | references only |
| `function` | `"not"`, `"and"`, `"or"`, `"nand"`, `"nor"`, `"xor"` | logic gates only |
| `variant` | string | device variant: controllers and drivers (see §3), every extended kind and `generic.device` (relay contact form, sensor kind, ...) |
| `color` | string | LEDs: the colour drawn in the live view (`red`, `green`, `blue`, `yellow`, `white`, ...) |
| `lifecycle` | `"active"`, `"nrnd"`, `"obsolete"` | |
| `tags` | string[] | free search keywords |

## 5. `package`

```json
"package": {
  "name": "SOT-23-5",
  "pins": [
    { "number": "1", "name": "IN",  "function": "in" },
    { "number": "2", "name": "GND", "function": "gnd" },
    { "number": "3", "name": "EN",  "function": "en" },
    { "number": "4", "name": "NC",  "function": "nc" },
    { "number": "5", "name": "OUT", "function": "out" }
  ],
  "mounting": "smd"
}
```

`mounting` is `smd`, `tht`, `chassis` or `module`. Pin `number` is a string (BGA balls are `A1`). Numbers must be unique and not empty. `function` is one of the device-pin names of the live device (`a`, `b`, `anode`, `cathode`, `c`, `b`, `e`, `d`, `g`, `s`, `in+`, `in-`, `out`, `v+`, `v-`, `in`, `gnd`, `en`, `ref`, `trig`, `thr`, `dis`, `reset`, `ctrl`, `vcc`, `p1`, `p2`, `s1`, `s2`, `coil+`, `coil-`, `com`, `no`, `nc_contact`, `tab`) or `nc` (not connected) / `other`. Several physical pins may share a function (e.g. four `s` pins on an SO-8 MOSFET; they are tied together in the live model).

## 6. Quantities

Every number in `electrical`, `noise` and `thermal` is a **quantity**:

```json
"vdo": {
  "typ": 0.25, "max": 0.4, "unit": "V",
  "conditions": { "iout": 0.6, "ta": 25 },
  "source": { "page": 4, "table": "Electrical Characteristics", "row": "Dropout Voltage" },
  "unverified": false,
  "note": "Measured at V_OUT = 0.98 × V_OUT(nom)"
}
```

Rules:

1. **SI base units, plain numbers.** `0.25` with `"unit": "V"`, never `250` with `mV`. The UI shows engineering prefixes. `unit` must equal the template's unit for that key (so files stay self-describing and a wrong unit is caught: `electrical.vdo.unit: "mV" does not match the template unit "V"; store 0.25 V, not 250 mV`).
2. At least one of `min`, `typ`, `max`. When more than one is given, `min ≤ typ ≤ max`.
3. Every given value must lie inside the template's `range` for that key. Ranges are sanity limits (a 10 kV LDO dropout is a typo), not product limits.
4. A bare number is shorthand for `{ "typ": <n>, "unit": <template unit> }`.
5. `conditions` is a flat map of test conditions in SI units. Condition keys used by templates: `ta`, `tj` (°C), `vin`, `vout`, `vcc`, `vs`, `vce`, `vds`, `vgs`, `vr`, `vz` (V), `if`, `ir`, `ic`, `ib`, `id`, `iz`, `iout`, `il` (A), `f` (Hz), `rl` (Ω), `cl` (F), `bw` (Hz, noise bandwidth), `t` (s, pulse width), `duty` (0..1).
6. `source.page` (integer ≥ 1) plus optional `table`, `row`, `figure` point to where the value was read. `source.datasheet` overrides the part-level datasheet when a value comes from a different document (an application note).
7. `unverified: true` marks a value the author is not sure of (estimated, read from a curve by eye, taken from a similar part). The UI shows it with a dashed outline; the validator counts them.

Temperatures are in °C (`"unit": "C"`), thermal resistance in `"C/W"`, gains in `"V/V"` or `"dB"` as the template says, percentages in `"%"`.

## 7. Thermal

Standard keys (every active template has them, group *Thermal*):

| key | symbol | unit | meaning |
|---|---|---|---|
| `theta_ja` | θ_JA | C/W | junction to ambient, on the board stated in `conditions` / `note` |
| `theta_jc` | θ_JC | C/W | junction to case (top or tab, say which in `note`) |
| `tj_max` | T_J(max) | C | maximum junction temperature |
| `pd_max` | P_D | W | maximum dissipation at `conditions.ta` (usually 25 °C) |

The live engine reports dissipated power per part; with `theta_ja` and `tj_max` the UI shows the junction temperature and warns above `tj_max`.

## 8. Curves

Curves hold datasheet graphs as point lists, e.g. PSRR or CMRR vs frequency, V_F vs I_F, R_DS(on) vs V_GS or temperature, C_oss vs V_DS, dropout vs load current, inductance vs current. Each template names the curves its kind has (`curves` in the template, section 12). The Part Wizard's *Curves* step has an editor for each.

```json
"curves": {
  "psrr": {
    "x": "f", "x_unit": "Hz", "y_unit": "dB",
    "points": [[100, 70], [1000, 65], [10000, 55], [100000, 40]],
    "conditions": { "vin": 4.3, "iout": 0.1 },
    "source": { "page": 8, "figure": "PSRR vs Frequency" },
    "unverified": true
  }
}
```

Points are `[x, y]` in SI units, sorted by strictly increasing `x`, at least one point. `x_unit` / `y_unit` must match the template's curve definition. One point is valid and means "flat" (the wizard previews this).

Optional keys (new in 1.1):

| key | meaning |
|---|---|
| `x_scale`, `y_scale` | `"lin"` or `"log"`: the axis scale of the graph the points came from, which is how a reader should interpolate between them. Without `x_scale`, frequency curves (`x_unit` `Hz`) are log in x and every other curve is linear. Without `y_scale` the y axis is linear. A log axis needs every point above zero on that axis. |
| `digitized` | `true` when the points were read off an image of the graph (the Part Wizard's digitizer) and not typed from a table. A digitized curve should also carry `"unverified": true`. |
| `note` | one line: the figure, the line of a family, the condition that is not a number |

`conditions` (flat map in SI units, as for quantities in section 6) holds the test conditions printed under the graph, for example `{ "vgs": 10, "tj": 25 }`. `source.page` and `source.figure` say where the graph is. A family of lines in one figure (I_D vs V_DS at several V_GS) is stored as one curve per line, with the line's condition in `conditions`.

Whether a curve feeds the live model depends on the kind. The Part Wizard's *Fit to the model* reads these curves and writes the fitted device parameters into `model.live.p` (section 9), so the file stays self-contained and every reader gives the same part.

- `vf_vs_if` (diode, LED, Schottky) gives `is`, `n`, `rs`.
- `vbe_vs_ic` (BJT) gives `is`, `nf`.
- `id_vs_vgs` and `rds_vs_vgs` (MOSFET) give `vto`, `kp`.
- `ic_vs_vge` (IGBT) gives `vth`, `kp`.
- `id_vs_vgs` (JFET) gives `vto`, `beta`.
- `cj_vs_vr` (diode) gives `cj0`, `vj`, `m`.
- `coss_vs_vds` (MOSFET) gives `cbd`, `pb`, `mj` (or `cjo`, `vj`, `m` for a VDMOS model).
- `crss_vs_vds` gives `cgdmin`, `cgdmax` (VDMOS).
- `aol_vs_f` (op-amp) gives `gain`, `gbw`.
- `vdo_vs_iout` (LDO) gives `vdo` at the rated current.
- `iz_vs_vz` (Zener) gives `bv`, `ibv`, `rs`.

Every other curve is stored with the part and shown in its data, and the live model does not read it.

## 9. Model

```json
"model": {
  "live": {
    "device": "reg",
    "variant": null,
    "p": { "kind": "ldo", "vset": 3.3, "vdo": 0.25 },
    "pins": { "in": "1", "out": "5", "gnd": "2" }
  },
  "spice": {
    "file": "vendor/AP2112.lib",
    "sha256": "…64 hex…",
    "name": "AP2112K-3.3",
    "type": "subckt",
    "dialect": "pspice",
    "pins": ["1", "2", "3", "5"],
    "encrypted": false
  }
}
```

- `live` is optional. When absent, `to_bsc_part()` derives the device and its parameters from the quantities (rules in §10). When present, `live.p` **overrides** derived values key by key (use it to tune a model to match a curve; the Part Wizard's *Model parameters* table writes it). `live.device` must be the template's device (or one of its allowed devices; `generic.device` requires it). `live.variant` overrides the variant. `live.pins` maps each device pin name (DEVICES.md order) to a package pin number.
- `spice` is optional and used only by **Simulate** (through ngspice). `file` is relative to the `.bspart` file. `name` is the `.SUBCKT` name (Part Wizard drafts before 2026-10-29 wrote it as `subckt`; the wizard reads both and writes `name`). `pins` lists, in `.subckt` node order, the package pin number each subckt node connects to. `dialect` is `spice3`, `pspice`, `ltspice` or `hspice` (see [MODELS.md](MODELS.md)). `encrypted: true` means the file cannot be converted; Simulate falls back to the live model and reports the file as encrypted.
- Kinds with no live device (a template with no `device`, or one whose fields name no `param`) make `to_bsc_part()` return an error that names the missing device; they still validate and can be simulated through `model.spice`. Extended templates map generically: device = template `device`, `p[field.param]` = the field's nominal value (a field in `%` is divided by 100: devices take fractions), a missing required field is reported by key.
- The editor's loader (`ui/src/editor/bspart.ts`, used by My parts, `place_part` and the Part Wizard's last check) applies the same rules as `to_bsc_part()`, so a part simulates alike in the app and from the command line.

## 10. Mapping to a `.bsc` part (`to_bsc_part`)

Rules used when `model.live.p` does not set a key (typ value used; if only min/max exist, their midpoint):

| kind | mapping |
|---|---|
| resistor | `r` = `resistance` |
| capacitor | `c` = `capacitance`, `esr` = `esr` |
| inductor | `l` = `inductance`, `dcr` = `dcr` |
| diode, schottky | `n` = `n_ideality` or 1.0 (schottky), 1.8 (rectifier); `is` = `if_test / (exp(vf / (n·Vt)) − 1)` from `vf` at `conditions.if`; `rs` = `rs`; `bv` = `vrrm`; `cj0` = `cj`; `tt` = `trr` / 1.5 |
| zener | as diode with `n` = 1.5, plus `bv` = `vz` − `iz`·`zzt` (V_Z is quoted across the whole part at I_ZT), `ibv` = `vz.conditions.iz` (default 5 mA), `rs` = `zzt` |
| tvs | as diode, `bv` = `vbr`, `rs` = (`vc` − `vbr`) / `ipp` |
| led | `is` from `vf` at `if` with `n` = 1.9 (or `n_ideality`), `rs` = `rs` (default 2), `color` from `identity.color` / `color` field |
| npn / pnp | `bf` = `hfe`, `vaf` = `vaf`, `is` from `vbe` at `ic`, `cjc` = `cob`, `cje` = `cib` |
| nmos / pmos | `vto` = `vgs_th` (sign by polarity), `kp` = 1 / (`rds_on` · (\|`rds_on.conditions.vgs`\| − \|`vto`\|)), `cgs` = `ciss` − `crss`, `cgd` = `crss`, `bodyDiode` = 1 when the package has 3 pins |
| jfet | `vto` = `vgs_off`, `beta` = `idss` / `vgs_off`² |
| igbt | `vth` = `vge_th`, `vce_sat` = `vce_sat`, `kp` = `ic_test` / (`vge_test` − `vth`)² / 2 |
| opamp | variant `5pin`; `gain` = 10^(`avol`/20), `gbw`, `slew`, `vos`, `iq`, `rout`; `rail` = `vout_swing_headroom` |
| comparator | `tpd`, `hyst`, `opendrain` = 1 when `output_type` field says open drain/collector |
| reference | `v` = `vref`, `rout` = `zout` |
| timer555 | no parameters (behavioural) |
| ldo | `reg`, `kind` `ldo`: `vset` = `vout`, `vdo`, `iq`, `ilim`, `psrr_db` = `psrr`, `noise_vrms` = `noise` |
| buck / boost | `reg`, `kind` `buck` / `boost`: `vset` = `vout`, `eff`, `fsw`, `ilim` = `iout_max`, `ripple` = `vripple` / `vout` |
| chargepump | `reg`, `kind` `chargepump`: `rout`, `iq`, `ilim` |
| transformer | `lp`, `ratio` = `turns_ratio`, `k` = `coupling` |
| fuse, relay, crystal | the extended templates' generic mapping (§9): `fuse` field `i_rated` fills the device parameter `irated`, `r_cold` fills `r`, ...; `relay` `v_coil` fills `vcoil`, `r_coil` fills `rcoil`, `v_pickup` fills `vpick`, ... |
| logic | gate from `identity.function`, `vdd` = `vcc`, `tpd` |
| mcu | `ctrl` with 1 input / 1 output: `bits` = `adc_bits`, `fs` = `adc_rate`, `vref`, `vhi` = `vdd`, `rout` = `io_rout`, `tr` = `t_rise`, empty `code` |
| pwm controller | `pwmctl`: `vref`, `fsw`, `dmax`, `dmin`, `ea_gain` = 10^(dB/20), `ea_gm`, `ea_gbw`, `cs_limit`, `cs_gain`, `slope`, `ss_time`, `uvlo_on`, `uvlo_off` (default `uvlo_on` − 0.5 V when only `uvlo_on` is given), `deadtime`, `gate_drive` = `gate_source`, `ton`, `blanking` |
| gate driver | `gatedrv`: `src_a`, `snk_a`, `tpd`, `vdd_uvlo`, `deadtime` |
| led driver / charger | `ledctl`: `vcs`, `fsw`; `chgctl`: `vfloat`, `ichg`, `iterm`, `precharge` |
| adc / dac / pll | `adc`: `bits`, `fs`, `vref`, `arch` (sar / sigma_delta from `arch_sd`); `dac`: `bits`, `vref`, `tsettle`; `vco`: `f0`, `kvco`, `vhi` |

## 11. Provenance

```json
"provenance": {
  "datasheet": { "file": "datasheets/AP2112.pdf", "sha256": "…", "url": "https://…", "revision": "Rev. 2-2", "date": "2021-04" },
  "author": "user@example.com",
  "created": "2026-10-18T05:30:00Z",
  "tool": "BetterSPICE Part Wizard 0.1",
  "verified_by": [],
  "notes": "Values from the 3.3 V option table."
}
```

`sha256` (64 lowercase hex characters) pins the exact datasheet the numbers were read from, so a later datasheet revision is detectable. Per-value page references live in each quantity's `source`.

## 11a. Symbol

Optional top-level `symbol`: the part's own schematic drawing, exactly the object of a `.bssym` file (docs/SYMBOL_FORMAT.md; `bssym` optional, `id` defaults to the MPN in lowercase). Without it the part is drawn with the built-in symbol of its device.

```json
"symbol": {
  "body": [-3, -2, 3, 2], "title": "AP2112",
  "pins": [
    { "name": "VIN",  "number": "1", "at": [-5, -1], "side": "l", "role": "power_in" },
    { "name": "EN",   "number": "3", "at": [-5,  1], "side": "l", "role": "in" },
    { "name": "GND",  "number": "2", "at": [ 0,  4], "side": "b", "role": "power_in" },
    { "name": "NC",   "number": "4", "at": [ 5,  1], "side": "r", "role": "nc" },
    { "name": "VOUT", "number": "5", "at": [ 5, -1], "side": "r", "role": "power_out" }
  ]
}
```

- Every symbol pin `number` must be a `package.pins[].number` (when the package lists pins) and appear once; pin positions are whole grid units; graphics are outline only.
- Placing the part: device and variant come from `kind` / `model.live` (§3, §9), parameters from `model.live.p` or the §10 mappings, `p.model` = MPN; the circuit part gets `symbol` = the symbol id and `symPins` from `model.live.pins` (device pin → package number), else from `package.pins[].function`.
- Every device pin must reach a symbol pin, else `to_bsc_part()` fails with `symbol: device pin "gnd" of reg (ldo) is not on the symbol. Give a package pin the function "gnd" or map it in model.live.pins`.
- `bs-parts` parses the section into `Symbol` / `SymPin` and validates it with the messages of SYMBOL_FORMAT.md §9, prefixed `symbol.` (e.g. `symbol.pins[2] "EN".number: duplicate pin number "2" (also pins[0])`, `symbol.pins[2] "EN".at: [3.5, 1] is off the 20 px grid. Pin positions must be whole grid units`, `symbol.pins: missing. A symbol needs at least one pin`).

## 12. Templates

`parts/templates/<name>.json`:

```json
{
  "template": 1,
  "kind": "regulator.ldo",
  "label": "Regulator · LDO",
  "device": "reg",
  "groups": ["Electrical", "Noise and ripple", "Stability", "Thermal", "Package"],
  "pins": ["in", "out", "gnd", "en"],
  "fields": [
    { "key": "vout", "label": "Output voltage", "symbol": "V_OUT", "unit": "V",
      "columns": ["min", "typ", "max"], "required": true, "group": "Electrical",
      "range": [0, 60], "conditions": ["iout", "vin"],
      "datasheet_hint": "Electrical Characteristics table, row \"Output Voltage\", at the nominal load current." }
  ],
  "curves": [
    { "key": "psrr", "label": "PSRR vs frequency", "x": "f", "x_unit": "Hz", "y_unit": "dB", "group": "Noise and ripple",
      "datasheet_hint": "Typical Characteristics graph \"PSRR vs Frequency\"; read 100 Hz, 1 kHz, 10 kHz, 100 kHz." }
  ]
}
```

The templates are generated: `parts/templates/_src/build_templates.py` (top level) and `parts/templates/ext/_src/build_ext_templates.py` (extended kinds) write the JSON, and both call `parts/templates/_src/extend_templates.py`, which adds the datasheet fields and curves beyond the first set (MOSFET gate charge and switching times, op-amp noise and drift, LDO shutdown current and accuracy, diode leakage at temperature, capacitor and inductor impedance curves, and more). Edit the scripts and run the extended generator first, then the top-level one, rather than editing the JSON.

- `columns`: which of min / typ / max the wizard shows for the field.
- `required`: true only if the live model cannot run without it.
- `group` → section: *Thermal* → `thermal`, *Noise and ripple* → `noise`, *Package* → `package.fields`, everything else (*Electrical*, *Stability*) → `electrical`.
- `range`: `[lo, hi]` inclusive sanity range in the field's unit.
- `datasheet_hint`: one sentence that tells the user exactly where in a typical datasheet the value is (table, row, conditions, graph).

## 13. Validation messages

Every message names the JSON path, the value and what is allowed. Examples (exact text produced by `bs-parts`):

- `kind: "regulator.ld0" is not a known kind. Expected one of passive.resistor, passive.capacitor, …`
- `identity.mpn: missing. Every part needs its manufacturer part number`
- `electrical.vout: missing. Required by regulator.ldo for simulation (Output voltage, V_OUT)`
- `electrical.vdo.typ: 25 V is outside the allowed range 0 V to 10 V`
- `electrical.vout: min 3.35 V is greater than typ 3.3 V; expected min ≤ typ ≤ max`
- `electrical.vdo.unit: "mV" does not match the template unit "V"; store values in SI base units`
- `curves.psrr.points[2]: x 1000 Hz is not greater than the previous x 1000 Hz; points must be sorted by strictly increasing x`
- `curves.psrr.x_scale: "ln" is not a scale. Use "lin" or "log"`
- `curves.psrr.points[0]: x 0 Hz is not above zero, and the x axis is logarithmic`
- warning `curves.psrr: uses x_scale, y_scale, digitized or note, which are new in bspart 1.1, and the file says 1.0 (kept)`
- `package.pins[3].number: "4" is used twice`
- `model.live.pins.out: package pin "6" does not exist. Package pins are 1, 2, 3, 4, 5`
- `provenance.datasheet.sha256: "abc" is not 64 lowercase hex characters`
- warning `electrical.foo: unknown key for regulator.ldo; kept but ignored`
- `symbol.pins[2] "EN".number: "9" is not a package pin. Package pins are 1, 2, 3, 4, 5` (all symbol messages: docs/SYMBOL_FORMAT.md §9)
