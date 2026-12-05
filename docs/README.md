# Documentation (`docs/`)

The contracts, formats and guides of BetterSPICE. The map of the code is [CODEBASE.md](../CODEBASE.md) at the root of
the repository. The pages below are the reference it links to.

## For users

| Page | What it covers |
|---|---|
| [QUICK_START.md](QUICK_START.md) | The first steps in the app. |
| [INSTALL.md](INSTALL.md) | Install, requirements and uninstall on each system. |
| [USER_GUIDE.md](USER_GUIDE.md) | Every feature of the current build. |
| [HOTKEYS.md](HOTKEYS.md) | The keyboard shortcuts, generated from the command registry. |
| [IMPORT.md](IMPORT.md) | Importing KiCad, EasyEDA Pro, LTspice, Altium and Multisim schematics and SPICE netlists. |
| [WEB_MODELS.md](WEB_MODELS.md) | The user's own model files in the web app. |
| [PRIVACY.md](PRIVACY.md) | What the app sends and what it does not. |
| `manual/` | The PDF manual and its HTML build, written by `tools/manual`. |

## Contracts and formats

| Page | What it covers |
|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | The stack, the `.bsc` circuit format, the engine API, diagnostics, the agent integration, the verification classes. |
| [COMPATIBILITY.md](COMPATIBILITY.md) | What stays working through 1.x and how it is checked. |
| [DEVICES.md](DEVICES.md) | The device types: pin order, parameters and defaults. |
| [DEVICES_EXT.md](DEVICES_EXT.md) | The extended device types. |
| [EXT_MODELS.md](EXT_MODELS.md) | The model class, validation and known approximations of each extended type. |
| [FAUST_EXPORT.md](FAUST_EXPORT.md) | The Faust export of audio circuits: what it takes, what it writes and how close it is. |
| [BSPART.md](BSPART.md) | The `.bspart` part format. |
| [SYMBOL_FORMAT.md](SYMBOL_FORMAT.md) | The `.bssym` symbol format. |
| [SYMBOLS.md](SYMBOLS.md) | The symbols and their pin positions, generated from the editor. |
| [PINOUTS.md](PINOUTS.md) | How importers map library pin numbers and names onto ours. |
| [CATEGORIES.md](CATEGORIES.md) | The shared part taxonomy. |
| [PART_COVERAGE.md](PART_COVERAGE.md) | The LCSC categories and the BetterSPICE types that cover them. |
| [AGENT_API.md](AGENT_API.md) | The MCP tools, the control API and the shell commands for AI agents. |
| [MCU_PERIPHERALS.md](MCU_PERIPHERALS.md) | The `mcu` part and its language. |
| [TRANSFORMER.md](TRANSFORMER.md) | The transformer with windings and taps. |
| [COMMON_MODE_CHOKE.md](COMMON_MODE_CHOKE.md) | The common-mode choke characterised from its curves. |
| `schema/` | JSON Schemas of `.bsc` and `.bspart`. |

## Accuracy and models

| Page | What it covers |
|---|---|
| [VERIFICATION.md](VERIFICATION.md) | How the engine is checked against ngspice, the tolerances and the results. |
| [`ROBUSTNESS.md`](ROBUSTNESS.md) | BetterSPICE, ngspice and LTspice on the same hard circuits. |
| [MODELS.md](MODELS.md) | The vendor model pipeline and every catalog file. |
| `replacements/` | Replacement tables for parts whose vendor model does not run. |

## For developers

| Page | What it covers |
|---|---|
| [GETTING_STARTED.md](GETTING_STARTED.md) | The developer setup: build and run from source. |
| [RELEASING.md](RELEASING.md) | The release steps, patches and the public mirror. |
| [REPORTS.md](REPORTS.md) | The problem-report service and its receiver. |
| `release/` | The change list of a release. |
| `readme/` | The pictures of the root README. |
