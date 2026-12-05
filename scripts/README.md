# Build and release scripts (`scripts/`)

Scripts that build the engine for the browser, fetch ngspice, prepare the installer bundle and publish releases. The top level holds the build helpers that a developer runs by hand: `build-latest.bat` and `build-latest.sh` (build only what changed), `build-wasm.sh` and `build-wasm.ps1` (the WebAssembly engine, also run by `ensure-wasm.mjs` before `npm run dev` and `npm run build` in `ui/`), and `prepare-bundle.mjs` (run by the Tauri bundle config in `src-tauri/tauri.bundle.json`). The subfolders hold the brand images, the installers, the release chain and the web deploy. The release flow is described in [RELEASING.md](../docs/RELEASING.md).

## Files

| File | What it does |
|---|---|
| `build-latest.bat` | One click: finds Git Bash and runs `build-latest.sh`, then installs into `target\release`, even while the app is open. |
| `build-latest.sh` | Builds only what changed since the last build (WASM engine, UI, then the app and `bspice` through cargo) and installs the executables and examples into `target/release`. |
| `build-wasm.ps1` | Builds `crates/bs-wasm` as WebAssembly into `ui/src/engine/wasm/pkg` on Windows PowerShell. Options `-Debug` and `-NoEngine`. |
| `build-wasm.sh` | The same build for bash, with `--debug`, `--no-engine` and `--out DIR`. |
| `ensure-wasm.mjs` | Builds the WASM package only when it is missing or older than the engine sources. |
| `fetch-ngspice.ps1` | Downloads the ngspice 47 shared library package for Windows and unpacks it into `vendor/ngspice/bin`. Its spinit keeps no `codemodel` or `osdi` line: bs-ngspice loads the code models from the library's own folder. |
| `mcp-e2e.mjs` | End-to-end check of the agent platform through `bspice mcp`: creates a symbol and part, wires a circuit, runs a transient, reads measurements, takes a screenshot, builds the report and verifies against ngspice. |
| `prepare-bundle.mjs` | Builds `bspice` in release, copies it to `src-tauri/binaries/` for Tauri's `externalBin`, and checks that ngspice is present. On a Mac, signs ngspice's libraries and code models with the app's identity (`installer/mac-sign.mjs`). Drops the `codemodel` and `osdi` lines (absolute paths) from the bundled spinit. Stops the build with the reason when bspice or ngspice is missing. |

## Folders

| Folder | What it holds |
|---|---|
| `branding/` | Renders and packs the brand images and icons from the logo. |
| `installer/` | Setup helpers: the model library setup, ngspice builds for Linux and macOS, the install guide, checksums. |
| `release/` | The release chain: per-platform builds, tests, publishing and the public mirror. |
| `web/` | Deploy of the hosted web app and generation of its MCP tool list. |
