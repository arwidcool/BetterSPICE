# bs-engine source (`crates/bs-engine/src/`)

`lib.rs` declares the modules and the loading functions (`parse`, `from_file`, `load`, `load_path`, `validate`). The flow for a run is: `circuit.rs` parses the file and builds nets, `hier.rs` flattens sheets and global names, `checks.rs` finds problems before a matrix exists, `devices/` builds the device models, `engine.rs` solves, and `analysis.rs` runs the batch analyses on top. The live view uses `live.rs` over the same `Engine`. Everything numeric goes through `math.rs`, and `matrix.rs` holds the sparse solver.

## Files

| File | What it does |
|---|---|
| `analysis.rs` | The batch analyses of Simulate: `op`, `tran`, `ac`, `dc_sweep`, the options (`SimOptions`, `Method`), progress and cancel state, the trapezoidal ringing guard and result recording. |
| `autostep.rs` | Chooses the transient's maximum step from the circuit when a run gives none, by the same rule as the app's Auto step. |
| `checks.rs` | Pre-solve checks that give exact diagnostics (no ground, floating nets, voltage source loops, bad parameters) before any matrix is built. |
| `circuit.rs` | The `.bsc` file model (`BscFile`, `Part`, `Circuit`) and the geometric net list: pins and wire ends on the same grid point form one net. |
| `device.rs` | The `Device` trait: stamps, states, breakpoints, events, pin currents, readouts and the life cycle of a model. |
| `diag.rs` | `Diag`: one problem with a code, a direct message and a fix, and the code list. |
| `doctor.rs` | The convergence doctor: retries a run that failed with a fixed ladder of settings and reports the one that worked. |
| `engine.rs` | The MNA core: unknowns, Newton iteration, the operating point (gmin and source stepping) and the adaptive transient with LTE control, breakpoints and event location. |
| `export.rs` | ngspice netlist export (`to_spice`) with every parameter written explicitly, used by verification. |
| `export_faust.rs` | Faust export of an audio circuit (`to_faust`, `bspice export-faust`): the inputs, outputs and controls it takes, the choice of method, and the `sos` method (the small-signal transfer from each input to each output as second-order sections), contract in `docs/FAUST_EXPORT.md`. |
| `export_faust/` | The `dk` method of the Faust export (the circuit with its distortion, live pots and resistors) and `bspice verify-faust`. |
| `export_ext.rs` | ngspice export of the extension parts that are plain networks: supercapacitor, feed-through capacitor, ferrite bead, crystals and resonators, varistor. |
| `export_ics.rs` | ngspice export of the comparator, the 555 and 556 timers and the `reg` power block. |
| `export_logic.rs` | ngspice export of the behavioural logic parts as XSPICE digital primitives between bridges. |
| `hier.rs` | Hierarchy and global names: flattens sheets, ports, power flags and labels into one flat circuit. |
| `lib.rs` | Crate root: module list, public re-exports and the load functions. |
| `live.rs` | `Live`, the stepping engine of the live view: advance, edits that keep state, parameter changes and ramps, the sampler and the logic analyzer feed. |
| `loopgain.rs` | Loop gain and stability margins by Tian double injection: loop gain, crossover, phase margin and gain margin. |
| `math.rs` | One math library for every build: the `CrMath` methods call correctly rounded functions so all platforms give the same bits. |
| `matrix.rs` | The MNA matrix pattern with handles into a flat value array, and the dense and sparse LU solvers. |
| `measure.rs` | Named measurements with pass and fail limits (rise time, overshoot, settling, ripple, efficiency, phase margin) evaluated on a finished run. |
| `noise.rs` | Small-signal noise analysis like ngspice `.noise`: output and input-referred noise and each part's share. |
| `num.rs` | Numeric helpers: a scalar trait for the real and complex solvers, a small complex type and smooth functions so Newton never sees a kink. |
| `par.rs` | Parallel device loading inside one Newton iteration with the same bits as the serial load. |
| `params.rs` | The device type table: pin names (`pin_names`), parameter ranges (`specs`), and the ngspice source parameter aliases. |
| `pz.rs` | Pole-zero analysis like ngspice `.pz`, by shift and invert on the pencil G + sC. |
| `readouts.rs` | A part's readouts (motor speed, relay armature, thermistor temperature) as signals named `@ID[key]`, with their units. |
| `spice_aliases.json` | The table of ngspice source parameter names (`PULSE`, `SIN`, `SFFM`, `AM`) read as BetterSPICE keys, the same table as in `params.rs` and the UI. |
| `stress.rs` | Overstress warnings computed from a finished solution: a part over its rating, and a diode straight across a voltage source. |
| `temperature.rs` | The circuit temperature `sim.temp`: applies one temperature to every part whose model depends on it. |
| `threads.rs` | The thread count for independent work (verify suites, folder runs, parameter steps): the Threads setting, `BSPICE_THREADS` and Auto. |
| `tolerance.rs` | Tolerance analysis: Monte Carlo and worst case on part tolerances. |
| `types.rs` | Result types shared by the live view and the analyses (`Frame`, `Report`, `Waves`, `Series`, `OpResult`, `AcResult`). |

## Folders

| Folder | What it holds |
|---|---|
| `devices/` | The device models and the factory that builds them. |
