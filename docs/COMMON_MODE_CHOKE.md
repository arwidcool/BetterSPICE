# Common-mode choke characterised from its curves (`cmc`)

The `cmc` part (pins a1 b1 a2 b2, dots at a) stays the simple model by default: two coupled inductors, `l` (1 mH), `k` (0.995), `dcr`. With no curve entered nothing changes. New: an optional table of the datasheet curves, stored on the part, that the engine fits to a passive RLC network and runs in the live view and in Simulate.

Code: `crates/bs-engine/src/devices/ext/cmc_curve.rs` (fit, device, ngspice export), `ui/src/editor/cmc.ts` (table reading), `ui/src/panels/inspector/CmcCurves.tsx` (inspector box and plot). Tests: `crates/bs-engine/tests/cmc_curve.rs`, `ui/tests/cmc-curve.test.mjs`, `verification/circuits/cmc_curve_*.bsc`.

## Input

| key | rows | meaning |
|---|---|---|
| `zcm` | `[f, \|Z\|]` or `[f, \|Z\|, R, X]` | impedance of one winding with both windings driven alike (common mode), Hz and ohm |
| `zdm` | same | impedance of the two windings in series, opposed (differential mode); optional |
| `lidc` | `[I, L]` | inductance against DC current per winding, A and H; optional |

The inspector reads a pasted table or a CSV file: tab, comma, semicolon or space separated, a header line is skipped, cells may carry units (`100kHz`, `2.2kΩ`, `47µH`) and the column units are chosen beside the box (Hz to GHz, mΩ to MΩ, mA, A, nH to H). Columns: `f |Z|`, `f R X` (|Z| computed) or `f |Z| R X`. Any number of points on any (log-spaced or not) grid. Refused with a message that names the row: fewer than 5 points, frequency not rising or not above 0, |Z| zero or negative, R negative, R and X that do not match |Z|, less than one decade.

## The network

Per winding: `Rdc`, then the differential-mode network `Zo`, then an ideal 1:1 onto a common node M where the common-mode network `Zm` hangs to ground. Differential current leaves M alone, so each winding sees `Rdc + Zo` (the pair `2 (Rdc + Zo)` = `zdm`). Common-mode current puts `2 i` through `Zm`, so each winding sees `Rdc + Zo + 2 Zm` (= `zcm`). Without `zdm`, `Zo` is the leakage `(1 − k)/(1 + k)` of the low-frequency common-mode inductance. `Zo` and `Zm` are Foster networks: a series of cells, each a resistor, an inductor and a capacitor in parallel, so every element is positive: the network is passive and its poles are in the left half plane for any data. Up to 4 cells (common mode) and 3 (differential mode).

## The fit

The cells are fitted by Levenberg-Marquardt on `ln |Z|` and the phase, with the logarithm of each element as the unknown, one cell at a time (several starting places for each, best kept, then all polished) until the magnitude error is below 0.6 dB rms. The target is the table on a denser log grid (8 per decade, interpolated in log-log). The error reported (rms and worst, dB) is measured at your own points.

**Phase from a magnitude.** A plot gives |Z| only. The phase is rebuilt as the minimum-phase one by Bode's gain-phase relation, `φ(ω0) = (1/π) ∫ (d ln|Z| / d ln ω) ln coth(|ln ω − ln ω0| / 2) d ln ω`, with |Z| piecewise linear in log-log and the end slopes continued; a passive impedance without delay is minimum phase. On a synthetic impedance of two resonances the rebuilt phase is within 2.3° over 10 kHz to 300 MHz (test `the_phase_of_a_minimum_phase_impedance...`). The inspector marks the phase as rebuilt when it was used. Rows with R and X give the phase directly.

**Between the points.** A fit that is good at the points can still swing between them: the report gives the largest distance of the fitted curve from the straight line joining neighbouring points and where; the inspector warns above 6 dB. With a table of 8 to 12 points over 5 decades this is real (the test table gives 17 dB near 270 MHz); add points near the resonances.

## Inductance against DC current

`L(i) = Ls + (L0 − Ls)(1 + (i/I0)^n)^(−(n+1)/n)` (the knee law of the transformer core, `docs/TRANSFORMER.md`), fitted to the table by a grid and then coordinate refinement. It replaces the inductor of the first common-mode cell with a flux function `λ(i)` of its own current, so the choke saturates when common-mode DC flows (the table's current is per winding, the branch carries both). A synthetic curve is recovered to 0.00 % rms; the AC impedance at 100 kHz follows `L(I)/L0` within 0.9 % at 1 A, 1.7 % at 2 A and 2.7 % of the ratio at 4 A per winding.

## Both engines

`export.rs` writes the same network (resistor, capacitor and inductor per cell, 1 µΩ in series with each inductor as the engine has, a VCVS and a CCCS for the 1:1; a gyrator with a `q = λ(v)` capacitor for the saturating inductor), and, with no table, the plain coupled inductors (`cmc` was not exported before). `bspice verify`: `cmc_curve_100k`, `_1m`, `_10m` (a sine through the choke in time at 100 kHz, 1 MHz and 10 MHz, the 1 MHz one also AC) and `_sat` (6 A of common-mode DC with a ripple) all pass, see the report for the numbers.

## Real parts (Bourns SRF4530A-101Y, -220Y, SRF1206A-102Y)

`crates/bs-engine/tests/data/cmc_real_parts.json` holds numbers read off the typical-impedance graphs of three real chokes (no datasheet text or image is stored): 13 to 21 points per curve, common mode and differential mode, with the part number, the datasheet and the rated L, DCR and 10 MHz / 100 MHz impedance beside them. **They are read from the graph and approximate**: the curves were measured against the axis frames (the 10 MHz common-mode value of four SRF4530A parts agrees with the datasheet's table to 0.3, 0.3, 4 and 10 %), good to a few percent in frequency and 5 to 10 % in impedance, and the graphs are "typical" curves without a tolerance. `tests/cmc_real_parts.rs` fits them (with and without the low-frequency rows), prints the figures and asserts them.

**What the datasheets leave open.** They do not say how their impedances are measured. The rated inductance, the rated DCR and the 10 MHz table value of all four SRF4530A parts agree with *one winding, the other winding driven alike (common mode) or shorted (differential)*: `zcm` is entered as read and `zdm` as twice the reading (`zdm` is the pair in series, opposed). The other reading (pair in parallel: `zcm` twice as read) would put the inductance at 1 MHz 7 to 58 % above the rated one and a differential impedance below twice the DCR of the 220Y; the choice moves the low-frequency inductance by 2 and is not settled by the datasheets. Name this choice when you use the tables.

**The low end.** The graphs start at 1 MHz, the rated L is measured at 100 kHz. Extrapolated from 1 MHz the fit gives 61, 12 and 9.4 µH against the rated 100, 22 and 12.5 µH (61, 54 and 79 % of them, the inductance of a ferrite choke falls from 100 kHz to 1 MHz; the 101Y is just outside its -30 % tolerance, the 220Y well outside). So the example and the tests add two rows from the rated inductance (`zcm = 2 · 2π f · L` at 10 kHz and 100 kHz), labelled as not read from the graph; the fitted L at 100 kHz is then 97, 21 and 11.8 µH (3, 4 and 6 % under the rated). DCR is an input of the part, not fitted: it is set to 0.6 of the rated maximum, the largest value the differential curves allow (the 220Y reads 0.395 Ω at 1 MHz, below twice the rated maximum of 0.6 Ω).

**Figures** (anchored, ngspice AC sweep of the exported network against the curve as read, 12 frequencies off the table's own points; live against Simulate in time at 1, 10 and 100 MHz, 0.02 % of the range at worst):

| part | common mode: fit at the points rms / max, AC sweep vs graph rms / max, between points | differential mode: fit rms / max, AC sweep vs graph rms / max |
|---|---|---|
| SRF4530A-101Y | 0.42 / 0.84 dB, 0.52 / 0.96 dB, 0.8 dB at 28 MHz | 0.47 / 0.74 dB, 0.52 / 0.99 dB |
| SRF4530A-220Y | 0.70 / 2.24 dB, 0.86 / 1.96 dB, 3.7 dB at 344 MHz | 0.88 / 1.68 dB, 0.97 / 1.55 dB (follows the notch of 11 ohm at 415 MHz) |
| SRF1206A-102Y | 0.58 / 0.98 dB, 0.62 / 1.12 dB, 1.2 dB at 130 MHz | 0.52 / 1.23 dB at the points, but 6.7 / 18.5 dB at the 150 MHz peak (AC sweep vs graph 5.6 / 16.6 dB): see below |

**A structural limit found on real data, and its fix.** The network puts the differential-mode impedance `Zo` in series in both modes (common mode: `Rdc + Zo + 2 Zm`), so a differential impedance above the common-mode one cannot be built from `Zo` alone. The SRF1206A-102Y has a differential resonance of about 14 kohm per pair (7 kohm per winding) at 130 MHz where its common-mode impedance is 1 kohm. Now a differential-only branch `Zd` exists: a Foster network on its own node that carries the difference of the two winding currents and puts `2 Zd` in series with each winding in differential mode and nothing in common mode (winding 1 gets +V(d), winding 2 -V(d); the engine uses two extra rows and the export a CCCS and a VCVS per winding). `Zo` is fitted to the differential curve limited to 0.8 of the common-mode impedance as before; when that limit was active, `Zd` is fitted to the whole curve on top of it and then `Zd` and the cells of `Zo` (without their capacitors, never above their earlier magnitude) are settled together. Parts that need no `Zd` have none, and their network is unchanged. SRF1206A-102Y: differential fit 0.24 dB rms, 0.74 dB worst (was 6.7 / 18.5), engine AC sweep against the table 0.74 dB worst at 12 frequencies; common-mode fit 0.12 dB rms, 0.23 worst (anchored: 0.40 / 0.97). `verification/circuits/cmc_curve_dm` runs a 130 MHz sine through the windings in series, live against ngspice.

## Limits

Magnitude-only tables: phase is an assumption (minimum phase). The fit can swing between points of a sparse table (reported for common mode only; the differential between-points figure is not computed). No hysteresis, no frequency dependence of the saturation, `L(I)` acts at all frequencies. `lidc` is per-winding common-mode current: a choke saturating from unbalanced differential current is not modelled. The differential-only branch is fitted only when the differential curve passes 0.8 of the common-mode one. The reference tables of the fit tests (`cmc_curve.rs`) are synthetic, generated from a known network so that the fit can be checked against a truth; the real-part tables above are approximate readings.
