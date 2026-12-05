# Transformer with windings and taps (`xfmr_wdg`)

A transformer for switching power supplies: any number of windings (primary, secondary, auxiliary, reset), each with any number of taps, a turns count and a dot per section, the magnetising side given as `Lp`, as `AL` or from the core and its air gap, leakage, winding resistance, capacitance, core loss and a saturating core. It runs in the live view and in Simulate, and the two agree (`bspice verify` on `verification/circuits/xfmr_wdg_*.bsc`).

`xfmr` (four pins, `lp`, `ratio`, `k`) is unchanged and stays the right part for a simple coupled pair. A transformer built from the same numbers in `xfmr_wdg` matches it (test `matches_the_old_xfmr_at_its_values`).

Code: `crates/bs-engine/src/devices/xfmr_wdg.rs` (engine, export), `ui/src/editor/xfmr.ts` (definition, pins, templates, readouts), `ui/src/editor/symbols/xfmr-draw.ts` (symbol), `ui/src/panels/inspector/XfmrEditor.tsx` (inspector).

## The definition

Everything that makes the pins and the symbol is the `windings` parameter, a list:

| key | meaning |
|---|---|
| `name` | label of the winding (`Pri`, `Sec 5 V`) |
| `pins` | terminal names from the start of the winding to its end: sections + 1 names. **The name is the pin's identity.** |
| `turns` | turns of each section between two neighbouring terminals; any number above 0 |
| `rev` | per section: wound the other way round (its dot is at its other end) |
| `flip` | the dot of the winding is at its last terminal instead of its first |
| `side` | `l` or `r`: which edge of the symbol the winding is drawn on (default: the first winding left, the others right) |
| `r` | DC resistance of the whole winding, ohm. Else from the wire: `awg` (or `dwire`, mm), `mlt` (mean length of a turn, m), `par` (strands in parallel). Else the 1 µΩ floor |
| `llk` | leakage inductance referred to this winding's own turns, H. Else from the coupling `k` |
| `cw` | capacitance across the winding, F |
| `cint` | capacitance to winding 1, F, split half and half over the two ends |

Part parameters beside it: `core` (`lp`, `al` or `geom`), `lp`, `k`, `al`, `ae`, `le`, `mur`, `lg`, `fringe`, `sat`, `bsat`, `lsat`, `knee`, `rc`, `pv`, `pv_f`, `pv_b`, `temp`, and the assumed drive of the design check `calc_mode`, `calc_v`, `calc_f`, `calc_d`, `calc_i` (only the inspector's readouts use these, never the simulation).

Pins are numbered winding by winding, start to end. A part without `windings` is the default pair: `Pri` (P1, P2) and `Sec` (S1, S2) of 20 turns each.

### What happens to the wires when the definition changes

The editor keeps pins by name. When `windings` is edited (turns, a new tap, a renamed winding, another template):

* a pin that keeps its name keeps its wires, whatever its new place in the symbol;
* a pin renamed in a winding whose number of terminals did not change keeps its wire (it is the same place in the same winding);
* a **new** pin (a new tap) starts unconnected, and the undo entry says `new <names> (unconnected)`;
* a **removed** pin (a tap removed, a winding removed) leaves its wire where it was, with a free end; the entry says `removed <names> (wires left unconnected where they were)`. Nothing is silently attached to another pin.

The same rule applies to the AI and MCP `set` operation on `windings`. The headless `bspice` document ops store the value but do not re-place pins (they never place multi-pin symbols); the engine then refuses the part with "has N pins but its windings define M".

## Physics

All formulas in SI units. `N` is turns, `Φ` flux (Wb), `B` flux density (T), `Ae` core area (m²), `le` magnetic path length (m), `lg` air gap (m), `μ0 = 4π·10⁻⁷ H/m`, `μr` relative permeability. References: R. W. Erickson, D. Maksimović, *Fundamentals of Power Electronics*, 2nd ed., ch. 13 (magnetic circuit, `ℛ = l/(μ A)`, `L = N²/ℛ`, `B = Φ/Ae`, saturation `Bsat`); W. T. McLyman, *Transformer and Inductor Design Handbook*, 4th ed.; ferrite datasheets (`AL` in nH/N²).

### Windings, turns ratios and polarity

Every section of every winding carries the same volts per turn `u = dΦ/dt`, so across a section of `n` turns

`V(a) − V(b) = ± n · u + R i + L di/dt` (`±` = polarity: dot at `a` is `+`).

The voltage ratio at any tap is the ratio of the turns between the tap and the dotted end. The ampere-turns of all sections add up to the magnetising ampere-turns: `Σ ± n_k i_k = F`, with `i_k` positive into the dotted end. With a stiff core (`F → 0`) the currents divide inversely to the turns.

### Magnetising inductance (winding 1, `N1` turns)

| entered as | formula |
|---|---|
| `core = lp` | `Lm = k · Lp`, or `Lm = Lp − Llk1` when winding 1 has its own leakage. `Lp` is the inductance measured on winding 1 with the others open |
| `core = al` | `Lm = AL · N1²` |
| `core = geom` | `Lm = N1² / (ℛ_core + ℛ_gap)`, `ℛ_core = le / (μ0 μr Ae)`, `ℛ_gap = lg / (μ0 Ae · fringe)` (1/H) |

Seen from winding `j`: `Lm_j = Lm · (N_j / N1)²`. A gap of 1 mm in a 50 mm path of μr = 2000 takes 97.5 % of the reluctance, so `L` is nearly independent of μr.

### Leakage and coupling

Winding `j` has the leakage `Llk_j` in series with its sections (spread over the sections in proportion to their turns). Given directly (`llk`) or from the coupling `k` of the whole core: `Llk_j = Lm_j · (1 − k) / k`. With `Lp = Lm + Llk1` this is exactly the coupled-inductor pair `L1, L2 = L1 (N2/N1)², M = k √(L1 L2)`. Nothing is inverted: `k = 1` (no leakage) is as good as any other value. The short-circuit inductance seen from the primary with a secondary shorted is `Llk1 + Llk2·(N1/N2)²` (the magnetising branch is across the secondary leakage, `Lm ≫ Llk`).

Energy in the leakage at a current `I` in winding 1: `E = ½ Llk1 I²`. This is what a flyback clamp has to absorb.

### Winding resistance

Direct, or `R = ρ · N · mlt / (π d²/4 · par)` with `ρ = 1.724·10⁻⁸ Ω·m · (1 + 0.00393 (T − 20 °C))` (copper) and the AWG diameter `d = 0.127 mm · 92^((36 − AWG)/39)` (ASTM B258). The engine never uses less than 1 µΩ per winding so an ideal winding stays well posed at DC. Skin and proximity effect are an option (`rsk`, `fsk`, below); without it the resistance is the one you give, at every frequency.

### Skin and proximity effect (frequency-dependent winding resistance)

`rsk` (default 0 = off) and `fsk` (Hz). Every section gets a resistance `rs = rsk · R_section` in parallel with an inductance `ls = rs / (2π fsk)`, in series with its resistance and leakage. At low frequency `ls` shorts `rs` and the section has its DC resistance `R`; well above `fsk` it has `R (1 + rsk)`; at `fsk` the extra resistance is half of that (`R_ac(f) = R (1 + rsk (f/fsk)² / (1 + (f/fsk)²))`). One corner for the whole part, so pick the frequency at which your wire's AC/DC resistance ratio is `1 + rsk` halfway (for round copper wire of diameter `d` the skin depth equals the radius at `f = 4ρ / (π μ0 d²)`, about 17 kHz at 0.5 mm... and the ratio then climbs roughly as √f). Exported to ngspice as a parallel R/L in each section, so Simulate and the live view agree. It adds one branch current per section, no effect on the operating point.

### Capacitance

`cw` across a winding's end terminals; `cint` between winding `j` and winding 1, half between the start terminals and half between the end terminals (the usual lumped split, which keeps the common-mode current path balanced).

### Core loss

A resistance `Rc` across winding 1, in parallel with the magnetising branch: `P = Vrms² / Rc` (it carries the loss current `V/Rc` into the ampere-turn balance). From a datasheet loss figure `Pv` (W/m³) at a flux density `B` (peak) and frequency `f`: `Vrms = 2π f N1 Ae B / √2`, `Rc = Vrms² / (Pv · Ae · le)`. The resistance is fixed at that operating point; it does not follow `f` and `B` the way `Pv = k f^α B^β` does. Name the operating point when you read a loss number far from the point you entered.

**Core loss that follows the frequency.** A second path across winding 1, `rce` (Ω) in series with an inductance `le = rce / (2π fce)` (`fce` in Hz), carries the eddy-current part: its loss conductance is `1/rce / (1 + (f/fce)²)`. Together with `Rc` the loss per volt² is `1/Rc + 1/rce / (1 + (f/fce)²)`: below `fce` it behaves like another `Rc` (`P ∝ f²B²`, the classical eddy law), above it the loss stops growing with `V²` (`P ∝ B²` at any frequency), which is how a datasheet `Pv(f)` curve flattens its exponent from 2 toward 1 and below. Fit it from two points: with `Pv1` at `f1` and `Pv2` at `f2` (same `B`), choose `fce` between them and solve `1/Rc + 1/rce / (1 + (f/fce)²)` for the two loss resistances. Exported to ngspice as a series R/L from the magnetising node to ground. Readout `Pcore` includes it.

### Saturation

The core flux cannot pass `Φsat = Bsat · Ae`. In flux linkage of winding 1, `λ = N1 Φ`, as a function of the magnetising current `im` (referred to winding 1):

`λ(im) = L_sat · im + λ_c · x / (1 + |x|ⁿ)^(1/n)`,  `x = im / I0`,  `λ_c = N1 · Bsat · Ae`,  `I0 = λ_c / (Lm − L_sat)`

* the small-signal inductance is `Lm` (`dλ/dim` at 0), falling monotonically to `L_sat = lsat · Lm` (default 2 % of `Lm`: the inductance of a saturated ferrite is a few per cent of its initial value, not the air-core value);
* **`I0 = Bsat · Ae · N1 / L`** is the saturation current of the task statement (`L` = `Lm − L_sat`). At `im = I0` the core flux is `2^(−1/n)` of `λ_c` (0.84 for the default `n = 4`) and the inductance has fallen to `2^(−(n+1)/n)` (0.42) of its small-signal value; the knee sharpness `n` is the `knee` parameter;
* beyond the knee the current runs away at `V / L_sat`: a drive of `V·t` volt-seconds past `N1·Bsat·Ae` gives a magnetising current spike `im ≈ (V t − λ_c) / L_sat`.

The gap is not modelled separately in the time domain: for a gapped core `Lm` already contains it and `Isat = Bsat Ae N / L` is the textbook current at which the gapped core saturates. Remanence and hysteresis are **not** modelled (the curve is single-valued; no history). Core loss is the linear `Rc` above.

The flux density of the core is `B = (λ − L_sat im) / (N1 Ae)` (`B` readout). The volt-seconds relation `B = ∫v dt / (N Ae)` holds exactly in the linear part (test `flux_density_readout_equals_volt_seconds_over_n_ae`).

## How both engines run it

For every section `k` of every winding one branch current `i_k`; for the core the pair `(vm, im)`:

```
V(a_k) − V(b_k) = ratio_k · vm + (R_k + L_k d/dt) i_k          ratio_k = ± n_k / N1
im + vm / Rc = Σ_k ratio_k · i_k                                ampere-turn balance, referred to winding 1
vm = d/dt λ(im)                                                 the magnetising branch
```

This is a magnetising branch, a leakage per section and ideal turns ratios, so there is no inductance matrix to invert: `k = 1`, an open or floating winding, a winding with only a capacitor on it, and hard-switched MOSFETs and fast diodes (flyback, forward, push-pull, bridges) all stay well posed at DC and at the first step. `checks.rs` treats every winding as a DC path of its own (as for `xfmr`), so a floating secondary without a ground reference gets the usual "no DC path to ground" message, an isolated ground domain is a normal reference.

**Newton.** The saturating `λ(im)` is monotone with `dλ/dim ≥ L_sat > 0`, so the Jacobian never turns singular. A steep knee turns a tolerance-sized error in `im` into a flux error that the integration remembers, so the device also tells the solver (`converged`) that the flux it stored must equal the flux of the solution to a tenth of the voltage tolerance. Without it a 1 µs step across the knee was 3 % off; with it every step size from 1 µs down to 1 ns lands within 0.03 % of the exact curve.

**ngspice (Simulate).** `export.rs` writes the same structure: per section a 0 V sense source `V<id>_S<k>` (its current is the section's, and the first pin of a winding reads `I(V<id>_S<k>)`), the resistance, the leakage inductor, a VCVS `E` with `ratio · V(M)`, and a CCCS `F` that feeds `ratio · i` into node `M`; `R<id>_RC` is `Rc`. The magnetising branch is a gyrator: the current `im` is the voltage of node `J` (a CCVS reading `V<id>_MS`), a capacitor with `q = λ(v(J))` draws `dλ/dt`, and a CCVS puts that current back on `M` as the voltage `vm`. A linear core is a plain capacitor (so AC works). Names are `T1_...` style and unique per part id.

## The inspector

* **Template** list (flyback, forward with reset winding, push-pull, half and full bridge, centre-tapped output, multi-output, tapped inductor): replaces the windings and the core values; pins keep their wires by name.
* **Windings**: name, side, dot, per section the turns and the polarity, `+ tap` (split a section), `− tap`, `+ section`, remove; per winding the resistance, wire, leakage and capacitances.
* **Magnetising side**: `Lp`, `AL` or core and gap, with the calculated `Lm` shown.
* **Calculated**, from the definition: turns, `N/N1`, `L open`, leakage and `R` of each winding, the tap voltages as a fraction of winding 1; and the design check for an *assumed* drive (voltage, frequency, duty, unipolar / bipolar / sine, current in winding 1), which is stated and is not taken from the simulation:

| readout | formula |
|---|---|
| volt-seconds | unipolar `V·D/f`; bipolar `V·D/(2f)` per polarity; sine `V/(2π f)` |
| flux swing | `ΔΦ = (volt-seconds) / N1` (Wb) |
| peak flux density | `B = V·t / (N1 Ae)` (T), with the margin to `Bsat` |
| peak magnetising current | `λ/Lm` in the linear part; from the saturating curve otherwise |
| saturation current | `Bsat Ae N1 / L` |
| stored energy | `½ Lm Im²` |
| gap energy | `½ ℛ_gap Φ²` |
| leakage energy | `½ Llk1 I²` for the stated `I` |
| core loss | `Vrms² / Rc` |

* **Live values** (the running simulation): magnetising current `Im`, `Vm`, core flux, core flux density `B`, incremental inductance `Lm`, the fraction of saturation reached, core loss.

## Limits

Single-valued core curve (no remanence, no hysteresis loop); core loss and winding resistance follow the frequency only through the optional `rsk` / `fsk` and `rce` / `fce` first-order branches (no `f^α B^β` law); leakage is spread over a winding's sections in proportion to their turns, not by geometry; the gap enters through `Lm` and `Isat` only; the JavaScript fallback engine does not know this part (the WebAssembly engine does). `bspice` headless ops do not re-place pins when `windings` is set.
