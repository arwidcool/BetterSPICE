# App shell (`ui/src/shell/`)

The window around the editor. `App.tsx` assembles it: menu bar (`MenuBar.tsx`), toolbar, document tabs, library, the editor canvas (`CanvasSlot.tsx`, which mounts `EditorCanvas`), Inspector, measurements, dock, status bar and the dialogs, most of them loaded lazily with `lazy.tsx`. `commands.ts` is the command registry that menus, toolbar, palette and global hotkeys share, and `coreCommands.ts` registers the shell commands. `adapters.ts` is the one place the panels import the editor, state and engine through, so an API change there is a one-file edit. The rest are small components and helpers: dialogs (update, report a problem, what's new, shortcuts), engineering value input, error boundaries, resizers and file helpers. Shared state is in `../state/ui.ts`. Tests: the `ui/tests` files named for the helpers (for example `timebase-roll`, `report-send`, `keybindings`, `whatsnew`).

## Files

| File | What it does |
|---|---|
| `AgentPresence.tsx` | The "Following AI" bar with Take over, shown while an agent acts on the shared view. |
| `App.tsx` | The app frame: menus, toolbar, library, canvas, side panel, dock, status bar and dialogs. |
| `CanvasSlot.tsx` | The centre slot: the editor canvas, the agent presence bar and the engine state pills. |
| `CrashPrompt.tsx` | The start-up question after a run that ended without closing. |
| `DigitsControl.tsx` | The Digits control of the plots: significant digits of the readouts from 3 to 9. |
| `DocTabs.tsx` | Document tabs above the canvas, with close and the unsaved-changes question. |
| `EnergyLedger.tsx` | The Energy view panel: input, output, losses, stored change and parts by power. |
| `EngInput.tsx` | Text input for engineering values such as "4k7" or "1meg". |
| `ErrorBoundary.tsx` | Error boundaries around the whole window and around each panel (`PanelBoundary`). |
| `HeldKeysNotice.tsx` | Notice that another program holds keys the app uses. |
| `HelpDialogs.tsx` | The Keyboard shortcuts and About dialogs. |
| `KeyBindings.tsx` | Help > Keyboard shortcuts: every command with its key, search, edit and reset. |
| `LiveKickNotice.tsx` | The start-up kick offer over the schematic for circuits that could oscillate. |
| `LiveQualityBanner.tsx` | Banner shown when the live view does not run exactly at the set timebase. |
| `liveSpeed.ts` | The one source of the live view's speed and step texts: circuit time per second, the multiple of the timebase, the edge-bound wording and the status-bar step. Used by the toolbar note, its tooltip, the banner and the status bar. |
| `MenuBar.tsx` | The menu bar and its fly-out submenus (`MENUS`, `MenuItems`). |
| `Modal.tsx` | Modal behaviour for dialogs: focus, Tab trap, Enter and Esc. |
| `Palette.tsx` | The command palette (Ctrl+K): search over commands and library models. |
| `PhoneNotice.tsx` | Notice on a phone-wide window, where the full editor does not fit. |
| `ReportProblem.tsx` | Help > Report a problem: shows every field that would be sent. |
| `SuggestFeature.tsx` | Help > Suggest a feature: the same send path with kind suggestion and up to 3 pictures. |
| `suggestPictures.ts` | Shrinks a chosen picture below 1 MB (longest side 1920 px, JPEG or small PNG) in the browser. |
| `Resizer.tsx` | Drag handles between panes, each driving a CSS variable. |
| `ScrollTabs.tsx` | A tab strip that scrolls with arrows when it is wider than its room. |
| `StatusBar.tsx` | The status bar with key hints. |
| `Timebase.tsx` | The timebase control: slider, value field and unit. |
| `Toolbar.tsx` | The toolbar, with low-priority groups folding into a More menu. |
| `UpdateNote.tsx` | The first-run note about the update check and the switch to turn it off. |
| `Updates.tsx` | The app's own updates: quiet check, menu pill and the update dialog. |
| `WhatsNewDialog.tsx` | The What's new dialog after an update and from the Help menu. |
| `adapters.ts` | The adapter between the shell and the editor, state and engine modules. Panels import from here. |
| `appExit.ts` | File > Quit and Help > Open log folder, desktop only. |
| `browserMode.ts` | Browser mode: the installed app served in a browser tab and how the page reaches the app. |
| `commands.ts` | The command registry (`register`, `runCommand`) used by menus, toolbar, palette and hotkeys. |
| `coreCommands.ts` | Registers the shell commands with menu entries, hotkeys and palette entries. |
| `currentSpeed.ts` | "Fit" for the current-dot speed so the chosen current moves at a readable pace. |
| `diagnostics.ts` | Collects the facts for Help > Report a problem and builds the report text. |
| `diagnosticsText.ts` | The text of the report, with no imports so a test can load it alone. |
| `digits.css` | Styles of the Digits control. |
| `dropFiles.ts` | Files dropped on the window: circuits, parts, symbols and importable files. |
| `editor-slot.tsx` | Re-exports the editor canvas as the shell's slot component. |
| `files.ts` | File helpers: a download in the browser, the native Save dialog on the desktop. |
| `focusBack.ts` | Returns keyboard focus to what had it, or to the canvas, when a panel closes. |
| `format.ts` | Engineering number formatting and parsing for the shell. |
| `heldKeys.ts` | Finds keys that another program holds as a global hotkey. |
| `icons.tsx` | Toolbar and UI icons, plus the wordmark and logo. |
| `index.ts` | Public shell API for the editor and the agent bridge. |
| `lazy.tsx` | `lazyComponent`: loads a dialog's code the first time it is shown. |
| `manual.ts` | Help > User manual: opens the PDF manual. |
| `parked.ts` | Parked features: code kept in the tree and off unless switched on on purpose. |
| `readDigits.ts` | The one readout digits setting shared by the plots. |
| `reportSend.ts` | Builds and sends the report JSON to the report worker. |
| `reveal.ts` | Where a run's results appear, the same way for every way of starting an analysis. |
| `sheetBlank.ts` | Whether the canvas shows its "Empty sheet" hint. |
| `testHooks.ts` | `window.__bs` hooks for the UI audit tools and the dev console. |
| `timebaseRoll.ts` | Timebase arithmetic: a drag past either slider end rolls into the next unit. |
| `unsaved.ts` | The wording of the unsaved-work question. |
| `website.ts` | Opens the BetterSPICE website from Help and About. |
| `whatsnew.css` | Styles of the What's new dialog. |
| `whatsnew.ts` | The new features of each version, newest first. |
| `wordmark.ts` | The BetterSPICE wordmark as generated data that follows the theme colours. |

## Folders

| Folder | What it holds |
|---|---|
| `samples/` | Bundled JSON data: example list, sample models, a default circuit and part wizard templates. |
