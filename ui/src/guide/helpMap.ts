// F1 help map: what the pointer is over -> the guide section that explains it. Plain data (no DOM, no state), so a test
// can check every target against the generated guide (ui/tests/help-map.test.mjs) and the real-app run can hover each
// region (tools/qa/gb-help.mjs). Section ids are the manual's: sNN-K = chapter NN, section K (see tools/manual).
//
// How a rule is chosen (guide/context.ts): from the element under the pointer, walk up; at each ancestor take the first
// rule whose selector it matches. The closest match wins, so specific rules go anywhere in the list and a region's
// own rule is the fallback for everything inside it. A target that starts with "@" is worked out from the state
// (the part selected, the dialog's open tab, a command): see `dynamic` in context.ts.

export interface Rule { sel: string; to: string; what: string }

export const RULES: Rule[] = [
  // ---------------------------------------------------------------- menu bar
  { sel: '.menu .mbtn[data-menu="File"]', to: 'menus#File', what: 'File menu' },
  { sel: '.menu .mbtn[data-menu="Edit"]', to: 'menus#Edit', what: 'Edit menu' },
  { sel: '.menu .mbtn[data-menu="View"]', to: 'menus#View', what: 'View menu' },
  { sel: '.menu .mbtn[data-menu="Place"]', to: 'menus#Place', what: 'Place menu' },
  { sel: '.menu .mbtn[data-menu="Simulate"]', to: 'menus#Simulate', what: 'Simulate menu' },
  { sel: '.menu .mbtn[data-menu="Analysis"]', to: 'menus#Analysis', what: 'Analysis menu' },
  { sel: '.menu .mbtn[data-menu="Tools"]', to: 'menus#Tools', what: 'Tools menu' },
  { sel: '.menu .mbtn[data-menu="Examples"]', to: 'menus#Examples', what: 'Examples menu' },
  { sel: '.menu .mbtn[data-menu="Help"]', to: 'menus#Help', what: 'Help menu' },
  { sel: '.menu [data-cmd]', to: '@command', what: 'a menu entry: its command' },
  { sel: '.menu .drop[aria-label="File"]', to: 'menus#File', what: 'File menu' },
  { sel: '.menu .drop[aria-label="Edit"]', to: 'menus#Edit', what: 'Edit menu' },
  { sel: '.menu .drop[aria-label="View"]', to: 'menus#View', what: 'View menu' },
  { sel: '.menu .drop[aria-label="Place"], .menu .msub-drop', to: 'menus#Place', what: 'Place menu' },
  { sel: '.menu .drop[aria-label="Simulate"]', to: 'menus#Simulate', what: 'Simulate menu' },
  { sel: '.menu .drop[aria-label="Analysis"]', to: 'menus#Analysis', what: 'Analysis menu' },
  { sel: '.menu .drop[aria-label="Tools"]', to: 'menus#Tools', what: 'Tools menu' },
  { sel: '.menu .drop[aria-label="Examples"]', to: 'menus#Examples', what: 'Examples menu' },
  { sel: '.menu .drop[aria-label="Help"]', to: 'menus#Help', what: 'Help menu' },
  { sel: '.menu .viewsw', to: 'window#Views', what: 'Schematic / Analysis / Split view switch' },
  { sel: '.menu .follow-ai', to: 'agents#What you see while an agent works', what: 'Follow AI' },
  { sel: '.menu .docname', to: 'files#Saving', what: 'file name and saved state' },
  { sel: '.menu .mark', to: 'tour', what: 'the logo' },
  { sel: '.menu', to: 'menus#Using the menus', what: 'the menu bar' },

  // ---------------------------------------------------------------- toolbar
  { sel: '.tool .run', to: 'live#Run, pause, step and reset', what: 'Run / Pause / Halted' },
  { sel: '.tool .speedgrp[aria-label="Simulation speed"], .tool .tbc, .tool .speed-unit, .tool .speed-range:not(.short), .tool .speed-in, .tool .speed-unitsel', to: 'live#Timebase and speed', what: 'timebase' },
  { sel: '.tool .speedgrp[aria-label="Current dot speed"]', to: 'live#Current dots', what: 'current dot speed' },
  { sel: '.tool .read', to: 'live#Run, pause, step and reset', what: 'simulated time' },
  { sel: '.tool .simgrp .simbtn', to: 'accurate#Running Simulate', what: 'Simulate button' },
  { sel: '.tool .simgrp', to: 'analyses#Transient', what: 'Simulate for / Maximum step' },
  { sel: '.tool .anbtn', to: 'analyses#The setup dialog', what: '.ac / .step setup buttons' },
  { sel: '.tool button[aria-label="More tools"]', to: 'window#The toolbar in detail', what: 'More tools' },
  { sel: '.tool .tb', to: '@toolbutton', what: 'a toolbar button: its command' },
  { sel: '.tool', to: 'window#The toolbar in detail', what: 'the toolbar' },
  { sel: '.tool-more', to: 'window#The toolbar in detail', what: 'the folded toolbar menu' },

  // ---------------------------------------------------------------- library (left)
  { sel: '.lib .rsz', to: 'window#Resizing panes', what: 'resize handle' },
  { sel: '.lib .srch, .lib #lib-search', to: 'library#Searching', what: 'library search' },
  { sel: '.lib .chips, .lib .chip', to: 'library#Source filters', what: 'source filters' },
  { sel: '.lib .mrow, .lib .mrow-more, .lib .results', to: 'library#Model rows', what: 'model rows' },
  { sel: '.lib .myparts, .lib .urow, .lib .uhead, .lib .uact', to: 'library#My parts', what: 'My parts' },
  { sel: '.lib .var, .lib .variants', to: '@libpart', what: 'a part in the library: its device entry' },
  { sel: '.lib .subc', to: 'library#Families and subcategories', what: 'subcategory / family group' },
  { sel: '.lib .cat', to: 'library#Families and subcategories', what: 'library category' },
  { sel: '.lib .tree', to: 'library#Families and subcategories', what: 'library tree' },
  { sel: '.lib .lib-empty, .lib .lib-h', to: 'library#Searching', what: 'library header' },
  { sel: '.lib', to: 'library', what: 'the library' },

  // ---------------------------------------------------------------- document tabs and canvas furniture
  { sel: '.doctabs', to: 'window#Tabs', what: 'circuit tabs' },
  { sel: '.bs-editor .bs-minimap, .bs-editor .bs-maptoggle', to: 'window#Canvas overlays', what: 'sheet overview' },
  { sel: '.bs-editor .bs-crumbs', to: 'sheets#Opening and leaving a sheet', what: 'sheet breadcrumb' },
  { sel: '.canvas .empty-hint, .canvas .ctag', to: 'window#Canvas overlays', what: 'canvas overlays' },
  { sel: '.canvas .badges, .canvas .halt, .canvas .banner', to: 'window#Canvas overlays', what: 'canvas banner' },

  // ---------------------------------------------------------------- inspector and measurements (right)
  { sel: '.side .rsz', to: 'window#Resizing panes', what: 'resize handle' },
  { sel: '.side', to: 'inspector', what: 'the side column' },
  { sel: '.insp-panel .insp-sec-h.insp-live-h, .insp-panel .insp-read, .insp-panel .stat', to: 'inspector#Live values', what: 'live values' },
  { sel: '.insp-panel [data-sec="model"], .insp-panel .insp-model, .insp-panel .insp-mtag', to: 'inspector#Where parameter values come from', what: 'model section' },
  { sel: '.insp-panel .insp-fuse, .insp-panel .insp-fuse-t', to: 'dev-sensors#Fuses and circuit breakers', what: 'fuse state and Replace fuse' },
  { sel: '.insp-panel [data-curve], .insp-panel .curve-plot', to: 'inspector#Curves from a datasheet', what: 'curve editor' },
  { sel: '.insp-panel .ps, .insp-panel .ps-range, .insp-panel .ps-lim, .insp-panel .ps-lims, .insp-panel .insp-sl, .insp-panel .ps-log', to: 'inspector#Sliders', what: 'sliders' },
  { sel: '.insp-panel input.insp-in', to: '@param', what: 'a parameter: the device entry' },
  { sel: '.insp-panel .pi, .insp-panel .pi-pre, .insp-panel .insp-lab.scrub', to: 'inspector#Typing numbers', what: 'typing numbers' },
  { sel: '.insp-panel .insp-field', to: '@param', what: 'a parameter: the device entry' },
  { sel: '.insp-panel .linkbtn', to: 'inspector#All parameters', what: 'All parameters' },
  { sel: '.insp-panel .insp-tabs', to: 'ctrl#The Code tab', what: 'Parameters / Code tabs' },
  { sel: '.insp-panel .code-quick', to: '@codequick', what: 'code block parameters' },
  { sel: '.insp-panel .code-tab', to: '@codetab', what: 'the Code tab' },
  { sel: '.insp-panel .insp-btn', to: '@inspbtn', what: 'an inspector button' },
  { sel: '.insp-panel .insp-actions', to: 'inspector#Layout', what: 'inspector buttons' },
  { sel: '.insp-panel .insp-head, .insp-panel .insp-title, .insp-panel .insp-type, .insp-panel .insp-id', to: '@selected', what: 'the selected part: its device entry' },
  { sel: '.insp-panel .insp-sec', to: 'inspector#Layout', what: 'inspector section' },
  { sel: '.insp-panel .empty', to: 'inspector#Layout', what: 'empty inspector' },
  { sel: '.insp-panel > h2', to: 'inspector', what: 'inspector title' },
  { sel: '.insp-panel', to: 'inspector', what: 'the inspector' },
  { sel: '.meas-panel', to: 'inspector#Measurements', what: 'Measurements' },

  // ---------------------------------------------------------------- dock: scope, Bode, FFT, logic, console, diagnostics, activity, modules
  { sel: '.scope .rsz', to: 'window#Resizing panes', what: 'resize handle' },
  { sel: '.scope .stabs button', to: '@docktab', what: 'a dock tab' },
  { sel: '.scope .scope-h .pop-r', to: 'window#Pop-out windows', what: 'Pop out the dock' },
  { sel: '.scope .scope-h .r button[aria-label="Cursors"]', to: 'scope#Cursors', what: 'cursors' },
  { sel: '.scope .scope-h .r button[aria-label="Link scope time axes"]', to: 'scope#Several scopes', what: 'link time axes' },
  { sel: '.scope .scope-h .r button[aria-label="Add scope"]', to: 'scope#Several scopes', what: 'add scope' },
  { sel: '.scope .scope-h .r', to: 'scope#The scope', what: 'scope zoom / fit / clear' },
  { sel: '.scope .scope-h .dock-meta', to: 'scope#Activity', what: 'activity count' },
  { sel: '.scope .sp-btn[aria-label^="Pop out"]', to: 'window#Pop-out windows', what: 'pop out a scope' },
  { sel: '.scope .sp-btn, .scope .sp-head', to: 'scope#Several scopes', what: 'scope pane header' },
  { sel: '.scope .lg, .scope .lg-x, .scope .sp-legend, .scope .trace-chip, .scope .tchip', to: 'scope#Probe tags and meter probes', what: 'trace legend' },
  { sel: '.scope .wave-empty .btn2, .scope .wave-hint .btn2', to: 'scope#Adding probes', what: 'add a probe' },
  { sel: '.scope .empty .linkbtn', to: 'analyses#AC sweep', what: 'set up an AC sweep' },
  { sel: '.scope .wave-read, .scope .wave-tip', to: 'scope#Cursors', what: 'scope readout' },
  { sel: '.scope .wave-scrub, .scope .scrub-track', to: 'scope#Scrubbing a paused run', what: 'scrub a paused run' },
  { sel: '.scope .bs-logic', to: 'scope#Logic analyzer', what: 'logic analyzer' },
  { sel: '.scope .logic-host', to: 'scope#Logic analyzer', what: 'logic analyzer' },
  { sel: '.scope .console, .scope .con-wrap', to: 'scope#Console', what: 'console' },
  { sel: '.scope .diag-list, .scope .diag-row', to: '@diagrow', what: 'a diagnostic: its row in the code list' },
  { sel: '.scope .act-list, .scope .act-row', to: 'scope#Activity', what: 'activity' },
  { sel: '.scope .modpins .mp-tabs button:not(.on), .scope .modpins .mp-tabs .on', to: '@modtab', what: 'module pins / monitor tab' },
  { sel: '.scope .modpins', to: 'sheets#The module pin window', what: 'module pin window' },
  { sel: '.scope .bode-body, .scope .bode', to: 'scope#Bode tab', what: 'Bode' },
  { sel: '.scope .fft-body, .scope .fft', to: 'scope#FFT tab', what: 'FFT' },
  { sel: '.scope .wave-plot, .scope .wave-main, .scope .wave-legend, .scope .wave-empty, .scope .wave-hint', to: '@docktabplot', what: 'plot in the dock' },
  { sel: '.scope .scope-stack, .scope .sp', to: 'scope#The scope', what: 'scope' },
  { sel: '.scope .dock-body', to: '@docktabplot', what: 'dock body' },
  { sel: '.scope', to: 'scope#The scope', what: 'the dock' },

  // ---------------------------------------------------------------- status bar
  { sel: '.status .f1-hint', to: 'menus#The user guide', what: 'F1 help hint' },
  { sel: '.status .diag', to: 'diagnostics#Where diagnostics appear', what: 'Diagnostics count' },
  { sel: '.status .hint-keys', to: 'window#The status bar in detail', what: 'key hints' },
  { sel: '.status', to: 'window#The status bar in detail', what: 'status bar' },

  // ---------------------------------------------------------------- Analysis view (centre, Ctrl+2) and its pop-out
  { sel: '.an-tools, .an-stats, .an-margins, .an-readout', to: 'analysis-view#The tools', what: 'Analysis tools' },
  { sel: '.an-run, .an-run-txt', to: 'accurate#Progress, cancel and errors', what: 'run status' },
  { sel: '.an-empty', to: 'accurate#Running Simulate', what: 'Analysis view with no result yet' },
  { sel: '.an-error, .an-missing, .an-noprobe', to: 'accurate#Progress, cancel and errors', what: 'Analysis error' },
  { sel: '.an-pg-x, .an-pg-n, .an-meta, .an-log, .an-livenote, .an-hint', to: 'analysis-view#The bars', what: 'Analysis bars' },
  { sel: '.op-wrap, .op-tools, .op-note, .op-filter, .op-more', to: 'analyses#Operating point', what: 'operating point table' },
  { sel: '.center-an .wave-plot, .center-an .wave-main, .center-an .wave', to: 'analysis-view#Working with the plot', what: 'Analysis plot' },
  { sel: '.an-bar .stabs button', to: '@setuptab', what: 'analysis tab' },
  { sel: '.center-an .btn2, .split-an .btn2, .analysis .btn2', to: '@anbtn', what: 'Analysis view button' },
  { sel: '.center-an, .split-an, .analysis', to: 'analysis-view#The bars', what: 'the Analysis view' },
  { sel: '.ctx-menu', to: 'analysis-view#Working with the plot', what: 'plot context menu' },

  // ---------------------------------------------------------------- dialogs
  { sel: '.dlg.setup .tabs button', to: '@setuptab', what: 'analysis tab of the setup' },
  { sel: '.dlg.setup', to: 'analyses#The setup dialog', what: 'Simulation setup' },
  { sel: '.dlg.wiz .steps .step', to: '@wizstep', what: 'Part Wizard step' },
  { sel: '.dlg.wiz', to: '@wizcurrent', what: 'Part Wizard' },
  { sel: '.dlg.mdl .tabs button', to: '@modeltab', what: 'model dialog tab' },
  { sel: '.dlg.mdl', to: '@modelcurrent', what: 'Model dialog' },
  { sel: '.dlg.moddlg', to: 'sheets#The Create module dialog', what: 'Create module' },
  { sel: '.dlg.imp', to: 'import#The Import report', what: 'Import report' },
  { sel: '.dlg.expimg', to: 'export#Export image', what: 'Export image' },
  { sel: '.dlg.keys', to: 'shortcuts', what: 'Keyboard shortcuts' },
  { sel: '.dlg.about', to: 'menus#About', what: 'About' },
  { sel: '.ex .ex-cats, .ex .ex-cats button', to: 'examples#Every category', what: 'example categories' },
  { sel: '.ex[role="dialog"]', to: 'examples#The example browser', what: 'Examples browser' },
  { sel: '.dlg.pal, .pal', to: 'menus#Command palette', what: 'Command palette' },
  { sel: '.dlg.rep, .dlg.report', to: 'export#Generate report', what: 'Report' },
  { sel: '.dlg.upd', to: 'install#Install the desktop app', what: 'Update' },
  { sel: '.dlg.report-problem[aria-label="Suggest a feature"]', to: 'window#Suggest a feature', what: 'Suggest a feature' },
  { sel: '.dlg.report-problem', to: 'window#Report a problem', what: 'Report a problem' },
  { sel: '#calc-f-divider-vs, #calc-f-divider-r1, #calc-f-divider-r2, #calc-f-divider-vo', to: 'calc-divider#The voltage divider', what: 'Voltage divider calculator' },
  { sel: '.calc-viewsw', to: 'calculators#Simple and Advanced', what: 'the Simple | Advanced switch' },
  { sel: '.calc-fs', to: 'calculators#Full screen', what: 'calculator full screen' },
  { sel: '.calc-main', to: '@calc', what: 'the open calculator: its chapter' },
  { sel: '.calc-pal, .calc-pbox, .calc-bar, .calc-body, .calc-side, .calc-rail', to: 'calculators', what: 'Calculators' },
  { sel: '.dig-ctl', to: 'analysis-view#Axis labels and readout digits', what: 'Readout digits (Digits control)' },
  { sel: '[data-testid="run-memory"], [data-testid="run-memory-stop"]', to: 'accurate#Integration method and long runs', what: 'memory warning of a vendor-model run' },
  { sel: '.dlg', to: 'tour', what: 'a dialog' },

  // ---------------------------------------------------------------- symbol editor (Tools > Symbol editor; it keeps every other key)
  { sel: '.symed .se-tools', to: 'symbols#Tools', what: 'symbol tools' },
  { sel: '.symed .se-audit', to: 'symbols#Audit', what: 'symbol audit' },
  { sel: '.symed .se-props', to: 'symbols#Properties', what: 'symbol properties' },
  { sel: '.symed .se-start, .symed .se-side .card:first-child', to: 'symbols#Start from an existing symbol', what: 'start from an existing symbol' },
  { sel: '.symed .se-side .card', to: 'symbols#Properties', what: 'symbol properties' },
  { sel: '.symed .se-canvas, .symed .se-sym, .symed .se-status, .symed .se-hint', to: 'symbols#The layout', what: 'symbol canvas' },
  { sel: '.symed .dlg-f', to: 'symbols#What Save does', what: 'Save' },
  { sel: '.symed', to: 'symbols', what: 'Symbol editor' },

  // ---------------------------------------------------------------- guided tours (the welcome card on a first start, and a tour's step cards)
  { sel: '.tut-wel, .tut-wel *', to: 'tours#Start a tour', what: 'the tour offer' },
  { sel: '.tut-card', to: 'tours#What a step looks like', what: 'a tour step' },
  { sel: '.tut-root', to: 'tours', what: 'the guided tours' },

  // ---------------------------------------------------------------- toasts
  { sel: '.toasts .toast', to: 'window#Messages', what: 'a message' },
];

// ---------------------------------------------------------------- commands (menu entries, toolbar buttons, palette rows)
// Exact command ids first, then prefixes (longest first).
export const CMD_EXACT: Record<string, string> = {
  'file.new': 'files#Saving', 'file.open': 'files#Saving', 'file.save': 'files#Saving', 'file.saveAs': 'files#Saving', 'file.close': 'window#Tabs', 'tab.next': 'window#Tabs', 'tab.prev': 'window#Tabs',
  'file.importReport': 'import#The Import report', 'file.import': 'import#What the importer does', 'file.report': 'export#Generate report', 'file.exportNetlist': 'export#Export SPICE netlist', 'file.exportPng': 'export#Export image',
  'edit.undo': 'drawing#Editing', 'edit.redo': 'drawing#Editing', 'edit.cut': 'drawing#Editing', 'edit.copy': 'drawing#Editing', 'edit.paste': 'drawing#Editing', 'edit.delete': 'drawing#Editing', 'edit.duplicate': 'drawing#Editing',
  'edit.selectAll': 'drawing#Selecting', 'edit.rotate': 'drawing#Editing', 'edit.mirror': 'drawing#Editing', 'edit.subcircuit': 'sheets#Making a sheet from a selection', 'view.modules': 'sheets#The module pin window',
  'part.assignModel': 'models#Library tab', 'part.quickModel': 'models#Quick model tab', escape: 'menus#Keyboard rules',
  'view.schematic': 'window#Views', 'view.analysis': 'window#Views', 'view.split': 'window#Views',
  'view.zoomIn': 'drawing#Moving around', 'view.zoomOut': 'drawing#Moving around', 'view.fit': 'drawing#Moving around',
  'view.currentFaster': 'live#Current dots', 'view.currentSlower': 'live#Current dots', 'view.currentFit': 'live#Current dots', 'view.currentReset': 'live#Current dots',
  'view.hideLibrary': 'window#Resizing panes', 'view.hideInspector': 'window#Resizing panes', 'view.hideDock': 'window#Resizing panes', 'view.nextPane': 'menus#Keyboard rules', 'view.prevPane': 'menus#Keyboard rules', 'view.resetLayout': 'window#Resizing panes',
  'view.scope': 'scope#The scope', 'view.bode': 'scope#Bode tab', 'view.fft': 'scope#FFT tab', 'view.logic': 'scope#Logic analyzer', 'view.console': 'scope#Console', 'view.diagnostics': 'diagnostics#Where diagnostics appear', 'view.activity': 'scope#Activity',
  'view.followAI': 'agents#What you see while an agent works', 'view.theme': 'window#Themes and colours', 'view.vcolor': 'window#Themes and colours', palette: 'menus#Command palette', 'view.menuBar': 'menus#Using the menus',
  'tool.select': 'drawing#Selecting', 'tool.wire': 'drawing#Wires', 'tool.bus': 'sheets#Buses', 'tool.busEntry': 'sheets#Buses', 'tool.label': 'drawing#Labels, flags and ground', 'tool.global': 'sheets#Ports and global labels', 'tool.port': 'sheets#Ports and global labels',
  'tool.power': 'drawing#Labels, flags and ground', 'tool.gnd': 'drawing#Labels, flags and ground', 'tool.probe': 'scope#Adding probes', 'tool.meter': 'scope#Probe tags and meter probes', 'tool.text': 'drawing#Graphics', 'tool.line': 'drawing#Graphics', 'tool.rect': 'drawing#Graphics', 'tool.circle': 'drawing#Graphics',
  'sim.toggle': 'live#Run, pause, step and reset', 'sim.step': 'live#Run, pause, step and reset', 'sim.reset': 'live#Run, pause, step and reset', 'sim.startRest': 'live#Start at rest or from the operating point', 'sim.simulate': 'accurate#Running Simulate', 'sim.setup': 'analyses#The setup dialog',
  'analysis.tran': 'analyses#Transient', 'view.energy': 'live#Energy view', 'view.energyAverage': 'live#Energy view', 'analysis.ac': 'analyses#AC sweep', 'analysis.dc': 'analyses#DC sweep', 'analysis.op': 'analyses#Operating point', 'analysis.step': 'analyses#Parameter step', 'analysis.fft': 'analyses#FFT', 'analysis.tol': 'howto-sim#Check a circuit across component tolerances',
  'analysis.view': 'analysis-view#The bars', 'analysis.rerun': 'accurate#Running Simulate',
  'tools.wizard': 'wizard', 'tools.calc': 'calculators', 'tools.calcWindow': 'calculators', 'tools.symbolEditor': 'symbols', 'tools.myParts': 'symbols#My parts', 'tools.search': 'library#Searching', 'tools.aiDemo': 'agents#What you see while an agent works', 'tools.clearActivity': 'scope#Activity', 'tools.clearConsole': 'scope#Console',
  'scope.addSelection': 'scope#Adding probes', 'scope.new': 'scope#Several scopes', 'scope.cursors': 'scope#Cursors', 'scope.link': 'scope#Several scopes', 'scope.fit': 'scope#The scope',
  'examples.open': 'examples#The example browser', 'help.shortcuts': 'shortcuts', 'help.about': 'menus#About', 'help.manual': 'menus#The user guide', 'help.guide': 'menus#The user guide',
  'help.tutorial': 'menus#Help', 'help.website': 'menus#The BetterSPICE website',
};
export const CMD_PREFIX: [string, string][] = [
  ['view.theme.', 'window#Themes and colours'],
  ['view.openBrowser', 'install-details#The installed app in your browser'],
  ['sim.speed', 'live#Timebase and speed'], ['sim.threads', 'accurate#Threads'], ['analysis.show', 'analysis-view#The bars'], ['place.tline_diff', 'tline'], ['place.tline', 'tline'], ['place.tax', 'library#Families and subcategories'],
  ['file.', 'files#Saving'], ['edit.', 'drawing#Editing'], ['view.', 'menus#View'], ['tool.', 'drawing#Placing parts'], ['sim.', 'live#Run, pause, step and reset'], ['analysis.', 'analyses#The setup dialog'], ['tools.', 'menus#Tools'], ['scope.', 'scope#The scope'],
  ['help.', 'menus#Help'], ['examples.', 'examples#The example browser'], ['place.', 'drawing#Placing parts'], ['tab.', 'window#Tabs'],
];

// ---------------------------------------------------------------- part types (the canvas, the library, the inspector)
const P = {
  res: 'dev-passive#Resistor', cap: 'dev-passive#Capacitor', ind: 'dev-passive#Inductor', pot: 'dev-passive#Potentiometer', xfmr: 'dev-passive#Transformer', wireseg: 'dev-passive#Wire (length, gauge)',
};
export const TYPE_HELP: Record<string, string> = {
  // passives
  ...P, xfmr_wdg: 'dev-passive#Transformer', xfmr_multi: 'dev-passive#Transformer', pot_dual: 'dev-passive#Potentiometer', ferrite: 'dev-board#Board parts', rnet: 'dev-board#Board parts', cmc: 'dev-board#Board parts', cap3: 'dev-board#Board parts',
  switch: 'dev-other#Switches and buttons', vswitch: 'dev-other#Switches and buttons', sw: 'dev-other#Switches and buttons', fuse: 'dev-sensors#Fuses and circuit breakers', pptc: 'dev-sensors#Resettable fuse (PPTC)',
  // sources
  vdc: 'dev-sources#DC voltage source', vsin: 'dev-sources#Sine source', vpulse: 'dev-sources#Pulse source', vsquare: 'dev-sources#Square wave source', vfunc: 'dev-sources#Function generator', ifunc: 'dev-sources#Function generator', vpwl: 'dev-sources#Piecewise-linear source', idc: 'dev-sources#DC current source', isin: 'dev-sources#Sine current source',
  vcvs: 'dev-sources#Voltage-controlled voltage source (E)', vccs: 'dev-sources#Voltage-controlled current source (G)', ccvs: 'dev-sources#Current-controlled voltage source (H)', cccs: 'dev-sources#Current-controlled current source (F)', gnd: 'dev-sources#Ground and power flags', battery: 'dev-board#Batteries and supercapacitors', solar: 'dev-sensors#Light and field sensors',
  // semiconductors
  diode: 'dev-semis#Diode', led: 'dev-semis#LED', npn: 'dev-semis#Bipolar transistor (NPN, PNP)', pnp: 'dev-semis#Bipolar transistor (NPN, PNP)', nmos: 'dev-semis#MOSFET (N, P)', pmos: 'dev-semis#MOSFET (N, P)', njf: 'dev-semis#JFET (N, P)', pjf: 'dev-semis#JFET (N, P)', igbt: 'dev-semis#IGBT', darr: 'dev-board#Analog building blocks',
  // analog and power blocks
  opamp: 'dev-ics#Op-amp', comparator: 'dev-ics#Comparator', vref: 'dev-ics#Voltage reference', timer555: 'dev-ics#555 timer', timer556: 'dev-ics#555 timer', reg: 'dev-ics#Power block', subckt: 'dev-ics#Generic IC box (subcircuit)', chip: 'dev-ics#Generic IC box (subcircuit)',
  pwmgen: 'dev-ics#Mixed-signal building blocks', adc: 'dev-ics#Mixed-signal building blocks', dac: 'dev-ics#Mixed-signal building blocks', sh: 'dev-ics#Mixed-signal building blocks', vco: 'dev-ics#Mixed-signal building blocks', pfd: 'dev-ics#Mixed-signal building blocks', divider: 'dev-ics#Mixed-signal building blocks', pid: 'dev-ics#Mixed-signal building blocks', deadtime: 'dev-ics#Mixed-signal building blocks', softstart: 'dev-ics#Mixed-signal building blocks', uvlo: 'dev-ics#Mixed-signal building blocks', ocp: 'dev-ics#Mixed-signal building blocks',
  filter: 'dev-ics#Editing the filter, lookup table and state machine', fsm: 'dev-ics#Editing the filter, lookup table and state machine', lut: 'dev-ics#Editing the filter, lookup table and state machine', ctrl: 'ctrl',
  inamp: 'dev-board#Analog building blocks', csa: 'dev-board#Analog building blocks', mult: 'dev-board#Analog building blocks', ota: 'dev-board#Analog building blocks', audioamp: 'dev-other#Buzzers and speakers', digipot: 'dev-board#Analog building blocks', asensor: 'dev-board#Analog building blocks', bridge_sensor: 'dev-board#Analog building blocks', isense_hall: 'dev-board#Analog building blocks',
  // power ICs
  pwmctl: 'dev-power#Controller and driver ICs', gatedrv: 'dev-power#Controller and driver ICs', ledctl: 'dev-power#Controller and driver ICs', chgctl: 'dev-power#Controller and driver ICs', hbridge: 'dev-power#Controller and driver ICs', supervisor: 'dev-power#Controller and driver ICs',
  loadsw: 'dev-power#Power ICs', ldo: 'dev-power#Power ICs', buckic: 'dev-power#Power ICs', boostic: 'dev-power#Power ICs', charger: 'dev-power#Power ICs', batprot: 'dev-power#Power ICs', psu_module: 'dev-power#Power ICs', offline: 'dev-power#Power ICs', hbridge2: 'dev-power#Power ICs', stepdrv: 'dev-power#Power ICs',
  // digital
  not: 'digital#Simple gates, flip-flop and counter', and: 'digital#Simple gates, flip-flop and counter', or: 'digital#Simple gates, flip-flop and counter', nand: 'digital#Simple gates, flip-flop and counter', nor: 'digital#Simple gates, flip-flop and counter', xor: 'digital#Simple gates, flip-flop and counter', dff: 'digital#Simple gates, flip-flop and counter', counter4: 'digital#Simple gates, flip-flop and counter',
  jkff: 'digital#Flip-flops and latches (JK, T, D latch, SR latch)', tff: 'digital#Flip-flops and latches (JK, T, D latch, SR latch)', dlatch: 'digital#Flip-flops and latches (JK, T, D latch, SR latch)', srlatch: 'digital#Flip-flops and latches (JK, T, D latch, SR latch)', gate: 'digital#Single gates', logic: 'digital#74xx and 4000-series packages', lvlshift: 'dev-iface#Level translators',
  // electromechanical and motors
  relay: 'dev-other#Relays', relay_latch: 'dev-other#Latching relays', ssr: 'dev-other#Solid-state relays', encoder: 'dev-other#Solenoids, servos and encoders', dcmotor: 'dev-other#DC motors', stepper: 'dev-other#Stepper motors', bldc: 'dev-other#BLDC motors', solenoid: 'dev-other#Solenoids, servos and encoders', servo: 'dev-other#Solenoids, servos and encoders', peltier: 'dev-board#Sensor modules and RF parts',
  buzzer: 'dev-other#Buzzers and speakers', speaker: 'dev-other#Buzzers and speakers', mic: 'dev-board#Sensor modules and RF parts',
  // interface
  amux: 'dev-iface#Analog switches and multiplexers', rs485: 'dev-iface#RS-485, CAN and RS-232 transceivers', can: 'dev-iface#RS-485, CAN and RS-232 transceivers', rs232: 'dev-iface#RS-485, CAN and RS-232 transceivers', isolator: 'dev-iface#Digital isolators', mcu: 'mcu',
  // opto, sensors, protection, timing
  opto: 'dev-sensors#Optocouplers and opto sensors', photodiode: 'dev-sensors#Light and field sensors', phototr: 'dev-sensors#Light and field sensors', lamp: 'dev-sensors#Lamps', led_rgb: 'dev-sensors#LED assemblies and displays', led_bar: 'dev-sensors#LED assemblies and displays', ws2812: 'dev-sensors#Addressable LEDs', irrx: 'dev-board#Sensor modules and RF parts',
  ntc: 'dev-sensors#Thermistors and RTDs', ptc: 'dev-sensors#Thermistors and RTDs', rtd: 'dev-sensors#Thermistors and RTDs', ldr: 'dev-sensors#Light and field sensors', strain: 'dev-board#Analog building blocks', tcouple: 'dev-sensors#Thermocouple', hall: 'dev-sensors#Light and field sensors', gas: 'dev-board#Sensor modules and RF parts', touch: 'dev-board#Sensor modules and RF parts', pir: 'dev-board#Sensor modules and RF parts', ultrasonic: 'dev-board#Sensor modules and RF parts',
  mov: 'dev-power#Diodes, thyristors and protection', esd: 'dev-power#Diodes, thyristors and protection', gdt: 'dev-power#Diodes, thyristors and protection', diac: 'dev-power#Diodes, thyristors and protection', crd: 'dev-power#Diodes, thyristors and protection', bridge: 'dev-power#Diodes, thyristors and protection', diode2: 'dev-power#Diodes, thyristors and protection', scr: 'dev-power#Diodes, thyristors and protection', triac: 'dev-power#Diodes, thyristors and protection',
  xtal: 'dev-sensors#Crystals and ceramic resonators', resonator: 'dev-sensors#Crystals and ceramic resonators', xo: 'dev-sensors#Oscillator modules',
  // board parts, displays, RF
  jumper: 'dev-board#Board parts', net_tie: 'dev-board#Board parts', conn: 'dev-board#Board parts', tp: 'dev-board#Board parts', mhole: 'dev-board#Board parts', fiducial: 'dev-board#Board parts',
  seg7: 'dev-sensors#LED assemblies and displays', seg7x4: 'dev-sensors#LED assemblies and displays', ledmatrix: 'dev-sensors#LED assemblies and displays', display: 'dev-iface#Chips and displays',
  antenna: 'dev-board#Sensor modules and RF parts', saw: 'dev-board#Sensor modules and RF parts', balun: 'dev-board#Sensor modules and RF parts', rfamp: 'dev-board#Sensor modules and RF parts', attenuator: 'dev-board#Sensor modules and RF parts', tline: 'tline', tline_diff: 'tline',
};
/** a family of the part catalogue, for a type that has no entry above (a part type added after this table) */
export const FAMILY_HELP: Record<string, string> = {
  passive: 'dev-passive', passives: 'dev-passive', source: 'dev-sources', sources: 'dev-sources', semi: 'dev-semis', analog: 'dev-ics', power: 'dev-power', digital: 'digital',
  electromech: 'dev-other', interface: 'dev-iface', opto: 'dev-sensors', protection: 'dev-power', sensors: 'dev-sensors', diodes: 'dev-power', motors: 'dev-other', audio: 'dev-other',
  timing: 'dev-sensors', connectors: 'dev-board', transistors: 'dev-semis', displays: 'dev-sensors', logic: 'digital', mcu: 'mcu', mixed: 'dev-board', rf: 'dev-board',
};

// ---------------------------------------------------------------- the schematic canvas
export const CANVAS_HELP = {
  wire: 'drawing#Wires', label: 'drawing#Labels, flags and ground', power: 'drawing#Labels, flags and ground', global: 'sheets#Ports and global labels', port: 'sheets#Ports and global labels', probe: 'scope#Probe tags and meter probes', sheet: 'sheets#Making a sheet from a selection', bus: 'sheets#Buses', busEntry: 'sheets#Buses', graphic: 'drawing#Graphics',
  /** nothing under the pointer, or the view itself */
  empty: 'window#Canvas overlays',
  /** a diagnostic marker without a code row in the guide */
  diag: 'diagnostics#Where diagnostics appear',
};
/** the row for a diagnostic code is id "code-<CODE>" in the Diagnostics chapter */
export const codeId = (code: string) => `code-${code}`;

// ---------------------------------------------------------------- dock tabs, setup tabs, wizard steps, model tabs
export const DOCKTAB: Record<string, string> = { Scope: 'scope#The scope', Scopes: 'scope#Several scopes', Bode: 'scope#Bode tab', FFT: 'scope#FFT tab', Logic: 'scope#Logic analyzer', Console: 'scope#Console', Diagnostics: 'diagnostics#Where diagnostics appear', Activity: 'scope#Activity', Modules: 'sheets#The module pin window', Guide: 'menus#The user guide' };
export const SETUPTAB: Record<string, string> = { Transient: 'analyses#Transient', 'AC sweep': 'analyses#AC sweep', 'DC sweep': 'analyses#DC sweep', 'Operating point': 'analyses#Operating point', 'Parameter step': 'analyses#Parameter step', FFT: 'analyses#FFT', Tolerance: 'analyses#Tolerance' };
export const WIZSTEP: string[] = ['wizard#Step 1: Part type', 'wizard#Step 2: Identity', 'wizard#Step 3: Electrical', 'wizard#Step 4: Pins and package', 'wizard#Step 5: Thermal', 'wizard#Step 6: Curves', 'wizard#Step 7: Model and verify', 'wizard#Step 8: Save'];
export const MODELTAB: Record<string, string> = { Library: 'models#Library tab', 'Model text': 'models#Model text tab: edit a copy of a vendor model', Quick: 'models#Quick model tab', 'Quick model': 'models#Quick model tab', 'All parameters': 'models#All parameters tab', Advanced: 'models#All parameters tab' };

/** Major regions of the window. Each must have a rule (the test hovers each one and reports any without). */
export const REGIONS: { name: string; sel: string }[] = [
  { name: 'menu bar', sel: '.menu' }, { name: 'menu button File', sel: '.menu .mbtn[data-menu="File"]' }, { name: 'view switch', sel: '.menu .viewsw' },
  { name: 'toolbar', sel: '.tool' }, { name: 'run button', sel: '.tool .run' }, { name: 'timebase', sel: '.tool .speed-range:not(.short)' },
  { name: 'library', sel: '.lib' }, { name: 'library search', sel: '.lib #lib-search' }, { name: 'library chips', sel: '.lib .chips' }, { name: 'library category', sel: '.lib .cat' },
  { name: 'circuit tabs', sel: '.doctabs' }, { name: 'canvas', sel: '.bs-editor canvas:not(.bs-gl)' },
  { name: 'inspector', sel: '.insp-panel' }, { name: 'measurements', sel: '.meas-panel' },
  { name: 'dock', sel: '.scope' }, { name: 'dock tabs', sel: '.scope .stabs' }, { name: 'dock header buttons', sel: '.scope .scope-h .r' },
  { name: 'scope plot', sel: '.scope .wave-plot' }, { name: 'status bar', sel: '.status' },
];

// the calculator open in the calculator window -> its chapter of the manual (Part VII, one chapter per calculator)
export const CALC_CHAPTER: Record<string, string> = {
  'Voltage divider': 'calc-divider', 'Low pass / high pass filter': 'calc-filter', 'LC resonance and Q': 'calc-lc', 'Reactance': 'calc-reactance',
  'Time constant': 'calc-tau', 'Attenuator pads': 'calc-atten', 'LED resistor': 'calc-led', 'Op-amp gain': 'calc-opamp', '555 timer': 'calc-555',
  'Buck and boost stage': 'calc-buck', 'Crystal load capacitors': 'calc-crystal', 'Heatsink and junction': 'calc-thermal',
  'Trace current and width': 'calc-trace', 'Via current and parasitics': 'calc-via', 'Trace impedance': 'calc-impedance',
  'Wire gauge and fusing': 'calc-wire', 'dB and unit converter': 'calc-db',
};
