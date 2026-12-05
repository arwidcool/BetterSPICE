# Shared state (`ui/src/state/`)

The shared state of the app, built on Preact signals. `circuit.ts` is the editor's state and the one edit API: the open circuit (`.bsc` document), selection, undo and `applyOps`. `ui.ts` is the shell's state. `sim.ts` is the live engine state and its main caller (through `engine/live/client.ts`). The other files are smaller pieces of the same layer: crash recovery and session restore, the tolerance band, the energy meter, probe names and overstress warnings. Files named `*Core.ts` or `bandPlan.ts` are the pure parts, so tests load them in Node. The editor, the panels and the shell all import from here.

Every mutation goes through a function that records `{ author: 'user' | 'ai:<name>', summary, partIds }` into the activity log.

## Files

| File | What it does |
|---|---|
| `autosave.ts` | Autosave and crash recovery: copies unsaved documents to localStorage and offers them at the next start. |
| `band.ts` | Live tolerance band: corner engines in Web Workers give the band each scope trace can take. |
| `bandPlan.ts` | Pure choice of the band corners, as `bs_engine::tolerance` picks them. |
| `circuit.ts` | The open circuit, selection, undo and the one edit API (`applyOps`) used by the UI, hotkeys and agents. |
| `crashAsk.ts` | The start-up question after a run that ended without closing. |
| `crashCore.ts` | Pure part of that recovery: what is set aside and what reopens. |
| `dragRamp.ts` | How a dragged slider value reaches the live engine as a ramp. |
| `energy.ts` | Drives the energy meter and publishes the ledger at 10 Hz. |
| `liveKick.ts` | The start-up kick of the live view for circuits that could oscillate. |
| `modelDiags.ts` | Notices about the models of the open sheet's parts. |
| `overstress.ts` | Standing overstress warnings for the live view. |
| `predictor.ts` | The Newton predictor setting for Simulate transients. |
| `probeNames.ts` | Naming a probe as one undo step. |
| `runPhase.ts` | The wrap-up phase of a Simulate run: receiving, reading and drawing a big result. |
| `session.ts` | Restores the open tabs at start-up. |
| `sessionCore.ts` | Pure part of session restore: what is kept per tab and what a restart does with it. |
| `sim.ts` | Live engine state: running, speed, time, latest frame, traces and diagnostics. |
| `startGate.ts` | The start queue: on the first open of an install the Welcome tutorial goes first and What's new waits until it closes. |
| `tabs.ts` | Which browser tabs of this origin are open now, so tabs do not recover each other's work. |
| `threads.ts` | The Threads setting: how many cores simulations may use. |
| `trace-record.ts` | The live scope recording kept at one rate with min and max levels for zooming. |
| `ui.ts` | UI state: view mode, dialogs, menus, panels, activity log, agent presence. |
