# Checks of the Windows setup (`scripts/installer/qa/`)

Small checks of the setup's own steps and texts, run without installing BetterSPICE on the PC. The `.nsi` files build a test exe that runs one step of `src-tauri/installer/installer-hooks.nsh` on its own, silent, and writes its result to a file. Build them with `makensis` and the defines named at the top of each file.

## Files

| File | What it does |
|---|---|
| `check-setup-text.py` | Checks the welcome page texts in `installer-hooks.nsh`: no beta or internal-testing wording, and the title and text are still there. Run `python scripts/installer/qa/check-setup-text.py`. |
| `full-hook-test.nsi` | Runs the Full setup's model-library step in a folder of its own, with no shortcuts, file types or registry keys. |
| `pspice-check-test.nsi` | Runs the setup's PSpice for TI server check alone and writes the result and HTTP code to a file. |
| `pspice-offline-test.nsi` | Runs the Full setup's search for the PSpice for TI install set beside the setup and writes the folder it found. |
