import { uiText, language } from '@/locales/language';
// Shell commands: every action gets a menu entry, a hotkey and a palette entry.
import { checkForUpdates, installPatchFile, autoCheck, setAutoCheck } from './Updates';
import { openWebsite } from './website';
import { isDesktop } from '@/agent/desktop';
import { isBrowserMode } from '@/shell/browserMode';
import { IS_WEB_APP } from '@/web/mode';
import { lastSave } from '@/web/support';
/** The desktop window itself (not the app in a browser tab, which reaches the same app through browser.rs). */
const inWindow = () => isDesktop() && !isBrowserMode();
const UPDATE_HINT = 'Updates install from the BetterSPICE window (in a browser tab the app keeps running underneath).';
import { currentSpeed, setCurrentSpeed, energyView, energyAverage, setEnergyAverage } from '@/editor/signals';
import { fitCurrentSpeed } from './currentSpeed';
import { bandOn, bandEvery, toggleBand, setBandEvery } from '@/state/band';
import { resetLayout } from './Resizer';
import { registerAll, hotkeyParen, type Command } from './commands';
import { registerCalcCommands } from '@/calc/commands';
import {
  viewMode, dialog, openMenu, openDialog, closeDialog, scopeTab, themeId, THEMES, pickTheme, nextTheme, voltageColours, liveLook, pickLiveLook, followAI, agentPresence, takeOver,
  activeTool, showToast, docTitle, logActivity, activity, hiddenPanes, togglePane, showPane, consoleLog,
} from '@/state/ui';
import { applyOps, undo, redo, canUndo, canRedo, newDoc, openDoc, saveDocJson, selection, doc, sim, running, speed, editor, type Doc } from './adapters';
import { analysisKind, runCurrentAnalysis, hasSetup } from '@/panels/analysis/state';
import * as FILE from '@/editor/file';
import { runImport } from '@/panels/import/importer';
import { openModelDialog } from '@/panels/model/ModelDialog';
import { dockExtra } from '@/panels/dock-state';
import { openModuleDialog } from '@/panels/modules/state';
import { select } from '@/state/circuit';
import { circuitEmpty, EMPTY_RUN } from '@/state/sim';
import * as C from '@/state/circuit';
import { restoreOnStart } from '@/state/session';
import { openSymbolEditorFor } from '@/panels/library/MyParts';
import { editPartSymbol, resetPartSymbol } from '@/editor/partSymbolEdit';
import { inlineAsk } from '@/editor/inline';
import { flatten, hasSheets, withAuxLabels } from '@/editor/flatten';
import { elementIds } from '@/editor/docops';
import { bypassTargets, setBypass, toggleBypass } from '@/editor/bypassCmd';
import { bypassOf, canShort } from '@/editor/bypass';
import { downloadText } from './files';
import { closeActiveTab, cycleTab } from './DocTabs';
import * as D from '@/agent/desktop';
import type { Diag } from '@/engine/types';
import { openCats } from '@/panels/library/Library';
import { voltLegend } from '@/editor/legend';
import { opOnSchematic, opNow } from '@/editor/oplabels';
import { addToScope, scopeCursors, scopeLink, scopeReset } from '@/panels/scope/scope-state';
import { addScope } from '@/panels/scope/scopes';
import { placeOrTurn } from '@/panels/library/place';
import { revealResults } from './reveal';
import { threadSetting, threadChoices, cores, autoThreads } from '@/state/threads';
import { predictorOn, predictorNote } from '@/state/predictor';
import { parkedOn } from './parked';

/** File → Export SPICE netlist: the WASM engine's exportSpice on the flattened circuit; saves <name>.cir. */
async function exportNetlist() {
  const r = C.root.peek();
  const fl = hasSheets(r) ? flatten(r) : null;
  const d = fl ? fl.doc : withAuxLabels(r);
  // sheets whose contents are not loaded (a file that was never opened) are missing from the netlist: say so
  const gone = fl?.missing.length ? ` · sheet${fl.missing.length > 1 ? 's' : ''} ${fl.missing.join(', ')} not loaded, left out` : '';
  const name = (docTitle.value || r.name || 'circuit').replace(/\.bsc$/i, '').replace(/[\\/:*?"<>|]+/g, '_') + '.cir';
  try {
    const { exportSpiceNetlist, notExported } = await import('@/engine/wasm');
    // desktop: parts with vendor models go in as Simulate runs them (the deck with their definitions); the engine's own
    // export only writes a comment for them, and the toast said "Exported" over a netlist without those parts
    let deck: string | null = null;
    if (D.isDesktop()) {
      const { invoke } = await import('@tauri-apps/api/core');
      try { deck = await invoke<string | null>('export_accurate_deck', { json: JSON.stringify(d), path: C.filePath.peek() }); }
      catch (e) { throw Object.assign(new Error(typeof e === 'string' ? e : 'The vendor models could not be read.'), { diags: Array.isArray(e) ? e : [] }); }
    }
    const { text, left } = deck !== null ? { text: deck, left: [] as string[] } : await exportSpiceNetlist(d);
    const skipped = notExported(text);
    const out = skipped.length ? ` · not in the netlist: ${skipped.slice(0, 6).join(', ')}${skipped.length > 6 ? ` and ${skipped.length - 6} more` : ''} (${D.isDesktop() ? 'no ngspice form' : 'the desktop app writes vendor models, this browser cannot read them'})` : '';
    const long = gone || out ? 9000 : undefined;
    if (D.isDesktop()) {
      const path = await D.saveFile(text, null, name, [{ name: 'SPICE netlist', extensions: ['cir', 'sp', 'net'] }]);
      if (!path) return;
      showToast(`Exported ${path.split(/[\\/]/).pop()}${left.length ? ` · left out ${left.length} symbol-only part(s)` : ''}${out}${gone}`, long);
    } else {
      downloadText(name, text, 'text/plain');
      showToast(`Exported ${name}${left.length ? ` · left out ${left.length} symbol-only part(s): ${left.join(', ')}` : ''}${out}${gone}`, long);
    }
    logActivity('user', `Exported SPICE netlist ${name}`);
  } catch (e) {
    const ds: Diag[] = (e as any)?.diags || [];
    if (ds.length) C.docDiags.value = [...C.docDiags.peek().filter(x => x.code !== 'E_EXPORT'), ...ds.map(x => ({ ...x, code: x.code || 'E_EXPORT' }))];
    // the reason first: a big board's 60 "has no model" warnings used to fill the toast before the one error
    // the backend may send 'Error' as well as 'error': with the case missed, every such export said only the load error
    const errs = ds.filter(x => String(x.severity ?? '').toLowerCase() === 'error');
    const why = errs.length ? errs.slice(0, 2).map(x => `${x.message}${x.fix ? ' ' + x.fix : ''}`).join(' ') + (errs.length > 2 ? ` (+${errs.length - 2} more)` : '') : e instanceof Error ? e.message : String(e);
    showToast(`Netlist export failed: ${why}${ds.length > errs.length ? ' · details in Diagnostics' : ''}`, 9000);
  }
}

/** Opens the "My parts" family at the top of the library tree and scrolls it into view. */
function showMyParts() {
  showPane('lib');
  const s = new Set(openCats.value); s.add('myparts'); openCats.value = s;
  requestAnimationFrame(() => document.querySelector('.lib .tree')?.scrollTo({ top: 0 }));
}

// the key of the part being placed turns it (QL-04), as in the editor: this command sees the key first once the canvas
// has been mounted again (Analysis view and back), and starting over reset the rotation instead
const place = (type: string, variant?: string) => () => placeOrTurn(type, variant);
const tool = (t: string) => () => { activeTool.value = t; editor.setTool(t); };
/** A dock tab was asked for: leave the Analysis view and show the dock if the user hid it (Ctrl+J). */
const toDock = () => { showPane('dock'); if (viewMode.value === 'analysis') viewMode.value = 'schematic'; };
const setDock = (t: typeof scopeTab.value) => () => { toDock(); scopeTab.value = t; dockExtra.value = 'none'; };
const hasSel = () => selection.value.length > 0;
/** Rotate works on a selection or on the part being placed, not in the Analysis view (where the schematic is hidden) */
const canTurn = () => viewMode.value !== 'analysis' && (hasSel() || C.tool.value.kind === 'place');
/** Run, Step, Simulate and the analyses: off on an empty schematic, with the reason (state/sim.ts circuitEmpty). */
const whenParts = { enabled: () => !circuitEmpty.value, disabledHint: EMPTY_RUN };
const timebase = (v: number, text: string) => () => { sim.setSpeed(v); showToast(uiText("Timebase {1}", text), 1500); };
/** set the current-dot speed and say it: paused, the dots do not move, so the change was invisible */
const dotSpeed = (v: number) => { setCurrentSpeed(v); showToast(uiText("Current dots {1}×", +currentSpeed.peek().toPrecision(2)), 1500); };

/** Ctrl+F6 / Ctrl+Shift+F6: keyboard focus to the next shown pane, its name said to screen readers (QL-22). */
const PANES: { sel: string; name: string; focus: string }[] = [
  { sel: '.lib', name: 'Library', focus: '#lib-search' },
  { sel: '.canvas', name: 'Schematic', focus: '.bs-editor canvas[tabindex]' },
  { sel: '.side', name: 'Inspector', focus: '.insp-fields input, .insp-fields select, .insp button, .meas button' },
  { sel: '.scope, .split-an', name: 'Dock', focus: '[role=tab][aria-selected=true], [role=tab], button' },
];
/** the element that had the keys last: a text field (the library search) is blurred before a Ctrl key's command runs */
let lastFocus: Element | null = null;
if (typeof document !== 'undefined') document.addEventListener('focusin', e => { lastFocus = e.target as Element; });
function cyclePane(d: number) {
  const shown = PANES.filter(p => { const el = document.querySelector<HTMLElement>(p.sel); return !!el && el.offsetParent !== null && el.getClientRects().length > 0; });
  if (!shown.length) return;
  const a = document.activeElement && document.activeElement !== document.body ? document.activeElement : lastFocus;
  const cur = shown.findIndex(p => a?.isConnected && a.closest(p.sel));
  const next = shown[(cur < 0 ? (d > 0 ? 0 : shown.length - 1) : cur + d + shown.length) % shown.length];
  const box = document.querySelector<HTMLElement>(next.sel)!;
  const el = box.querySelector<HTMLElement>(next.focus);
  if (el) el.focus(); else { box.tabIndex = -1; box.focus(); }
  const live = document.getElementById('pane-live');
  if (live) live.textContent = `${next.name} pane`;
}

function escape() {
  // a dialog that waits for an answer (Connect Claude's Allow or Deny) is not closed by Esc, like a click beside it
  if (dialog.value) { if (!document.querySelector('[role="dialog"][data-answer-required]')) closeDialog(); return; }
  if (openMenu.value) { openMenu.value = null; return; }
  if (agentPresence.value) { takeOver(); return; }
  // a placing or drawing tool goes first: after a drop the new part is selected, and Esc only cleared that while the tool
  // kept placing (the next click dropped another part)
  if (C.tool.peek().kind !== 'select') { activeTool.value = 'select'; editor.setTool('select'); return; }
  if (selection.value.length) { selection.value = []; return; }
  activeTool.value = 'select'; editor.setTool('select');
}

/** View > Open in browser: the app's browser mode (src-tauri/src/browser.rs) opens a tab in the default browser. */
async function openInBrowser() {
  try {
    await (await import('@/agent/desktop')).tauriInvoke('browser_open');
    showToast(uiText("Opening BetterSPICE in your web browser (http://127.0.0.1:47810). It keeps running until its last tab has been closed for a minute and a half."), 8000);
  } catch (e) {
    showToast(uiText("Could not open BetterSPICE in the browser: {1}", e), 8000);
  }
}

export function registerCoreCommands() {
  const cmds: Command[] = [
    // File
    { id: 'file.new', label: 'New circuit', hotkey: 'Ctrl+N', menuPath: 'File/New', group: 0, run: newDoc },
    { id: 'file.open', label: 'Open…', hotkey: 'Ctrl+O', scope: 'editor', menuPath: 'File/Open', group: 0, run: () => { FILE.openFile(); } },
    { id: 'file.save', label: 'Save', hotkey: 'Ctrl+S', scope: 'editor', menuPath: 'File/Save', group: 1, run: () => { FILE.saveFile().then(p => { if (p && IS_WEB_APP && lastSave() === 'download') showToast(uiText("Downloaded a copy of {1}. This browser cannot save in place.", p), 4000, { kind: 'info' }); else if (p) showToast(uiText("Saved {1}", p.split(/[\\/]/).pop())); }); } },
    { id: 'file.saveAs', label: 'Save as…', hotkey: 'Ctrl+Shift+S', scope: 'editor', menuPath: 'File/Save as', group: 1, run: () => { FILE.saveFileAs().then(p => { if (p && IS_WEB_APP && lastSave() === 'download') showToast(uiText("Downloaded a copy of {1}. This browser cannot save in place.", p), 4000, { kind: 'info' }); else if (p) showToast(uiText("Saved {1}", p.split(/[\\/]/).pop())); }); } },
    { id: 'file.restoreSession', label: 'Reopen the last session on start', menuPath: 'File/Reopen last session on start', group: 7, run: () => { restoreOnStart.value = !restoreOnStart.peek(); showToast(restoreOnStart.peek() ? uiText("The next start reopens the tabs you have open now.") : uiText("The next start opens a blank sheet.")); }, checked: () => restoreOnStart.value },
    { id: 'file.recoverKept', label: 'Recover unsaved circuits', menuPath: 'File/Recover unsaved circuits', group: 7, run: () => { void import('@/state/autosave').then(m => m.recoverKept()); } },
    { id: 'file.quit', label: 'Quit BetterSPICE', menuPath: 'File/Quit', group: 9, enabled: inWindow, disabledHint: 'Close the browser tab to leave BetterSPICE.', run: () => { void import('./appExit').then(m => m.quitApp()); } },
    { id: 'file.close', label: 'Close tab', hotkey: 'Ctrl+W', menuPath: 'File/Close tab', group: 1, run: () => closeActiveTab() },
    { id: 'tab.next', label: 'Next tab', hotkey: 'Ctrl+Tab', menuPath: 'View/Next tab', group: 4, run: () => cycleTab(1) },
    { id: 'tab.prev', label: 'Previous tab', hotkey: 'Ctrl+Shift+Tab', menuPath: 'View/Previous tab', group: 4, run: () => cycleTab(-1) },
    { id: 'file.report', label: 'Generate report…', hotkey: 'Ctrl+Shift+G', menuPath: 'File/Report', group: 2, run: () => { openDialog('report'); } },
    { id: 'file.reportAll', label: 'Generate report with every section', group: 2, run: () => { void import('@/panels/report/report').then(m => m.generateReport()); } },
    { id: 'file.import', label: 'Import KiCad / EasyEDA / LTspice / Altium / Multisim / SPICE…', hotkey: 'Ctrl+I', menuPath: 'File/Import', group: 2, run: () => { runImport(); } },
    { id: 'file.exportNetlist', label: 'Export SPICE netlist…', hotkey: 'Ctrl+Alt+N', menuPath: 'File/Export', group: 2, run: () => { exportNetlist(); } },
    { id: 'file.share', label: 'Share link…', menuPath: 'File/Share link', group: 2, run: () => openDialog('share') },
    { id: 'file.exportHtml', label: 'Export interactive HTML…', menuPath: 'File/Export interactive HTML', group: 2, run: () => { void import('@/panels/share/ShareDialog').then(m => m.exportHtmlWithToast()); } },
    { id: 'file.exportPng', label: 'Export image (SVG / PNG)…', hotkey: 'Ctrl+Shift+P', menuPath: 'File/Export image', group: 2, run: () => openDialog('export') },
    // Edit
    { id: 'edit.undo', label: 'Undo', hotkey: 'Ctrl+Z', scope: 'editor', menuPath: 'Edit/Undo', group: 0, run: undo, enabled: () => canUndo.value },
    { id: 'edit.redo', label: 'Redo', hotkey: 'Ctrl+Y / Ctrl+Shift+Z', scope: 'editor', menuPath: 'Edit/Redo', group: 0, run: redo, enabled: () => canRedo.value },
    { id: 'edit.cut', label: 'Cut', hotkey: 'Ctrl+X', scope: 'editor', menuPath: 'Edit/Cut', group: 1, enabled: hasSel, run: () => editor.cut() },
    { id: 'edit.copy', label: 'Copy', hotkey: 'Ctrl+C', scope: 'editor', menuPath: 'Edit/Copy', group: 1, enabled: hasSel, run: () => { if (editor.copy()) showToast(uiText("Copied {1} item{2}", selection.value.length, selection.value.length === 1 ? '' : 's')); } },
    { id: 'edit.paste', label: 'Paste', hotkey: 'Ctrl+V', scope: 'editor', menuPath: 'Edit/Paste', group: 1, enabled: () => editor.hasClipboard(), run: () => editor.paste() },
    { id: 'edit.delete', label: 'Delete', hotkey: 'Del / Backspace', scope: 'editor', menuPath: 'Edit/Delete', group: 1, enabled: hasSel, run: () => editor.deleteSelection() },
    { id: 'edit.duplicate', label: 'Duplicate', hotkey: 'Ctrl+D', scope: 'editor', menuPath: 'Edit/Duplicate', group: 1, enabled: hasSel, run: () => { C.duplicateSelection(); } },
    { id: 'part.bypass', label: 'Bypass part (leave it out of the simulation) or put it back', hotkey: 'Ctrl+Shift+D', menuPath: 'Edit/Bypass part', group: 4, disabledHint: 'Select a part first: it stays in the drawing and leaves the simulation.', enabled: () => bypassTargets().length > 0, run: () => { toggleBypass(); }, checked: () => { const t = bypassTargets(); return t.length > 0 && t.every(p => !!bypassOf(p)); } },
    { id: 'part.bypassShort', label: 'Bypass part as a short (a wire between its two pins)', menuPath: 'Edit/Bypass part as a short', group: 4, disabledHint: 'Select two-pin parts first (a resistor, capacitor, inductor, diode...).', enabled: () => { const t = bypassTargets(); return t.length > 0 && t.every(canShort); }, run: () => { setBypass(bypassTargets().map(p => p.id), 'short'); } },
    { id: 'part.unbypass', label: 'Put part back in the circuit (end its bypass)', menuPath: 'Edit/Put part back in the circuit', group: 4, disabledHint: 'Select a bypassed part first.', enabled: () => bypassTargets().some(p => !!bypassOf(p)), run: () => { setBypass(bypassTargets().filter(p => !!bypassOf(p)).map(p => p.id), null); } },
    { id: 'edit.subcircuit', label: 'Create module from selection…', hotkey: 'Ctrl+G', menuPath: 'Edit/Subcircuit', group: 4, enabled: hasSel, disabledHint: 'Select the parts for the module first (drag a box around them).', run: () => { openModuleDialog(); } },
    { id: 'view.language.en', label: 'English', menuPath: 'View/Language/English', group: 2,
      run: () => { language.value = 'en'; }, checked: () => language.value === 'en' },
    { id: 'view.language.vi', label: 'Tiếng Việt', menuPath: 'View/Language/Tiếng Việt', group: 2,
      run: () => { language.value = 'vi'; }, checked: () => language.value === 'vi' },
    { id: 'view.modules', label: 'Modules', hotkey: 'Alt+8', menuPath: 'View/Modules', group: 2, run: () => { toDock(); dockExtra.value = 'modules'; } },
    { id: 'edit.selectAll', label: 'Select all', hotkey: 'Ctrl+A', scope: 'editor', menuPath: 'Edit/Select all', group: 2, run: () => { selection.value = elementIds(doc.value, false); } },
    { id: 'part.assignModel', label: 'Assign model…', hotkey: 'Ctrl+M', menuPath: 'Edit/Assign model', group: 4, disabledHint: 'Select a part first, then assign its model (or double-click the part).', enabled: () => selection.value.some(id => doc.value.parts.some(p => p.id === id)), run: () => { const id = selection.value.find(i => doc.value.parts.some(p => p.id === i)); if (id) openModelDialog(id, 'library'); } },
    { id: 'part.movePins', label: 'Move pins (edit symbol)…', menuPath: 'Edit/Move pins', group: 4, disabledHint: 'Select one part first: its symbol opens in the symbol editor, where its pins drag to new places.', enabled: () => selection.value.length === 1 && doc.value.parts.some(p => p.id === selection.value[0] && !['gnd', 'wireseg', 'label'].includes(p.type)), run: () => { void editPartSymbol(selection.value[0]); } },
    { id: 'part.builtinSymbol', label: 'Use the built-in symbol', menuPath: 'Edit/Use built-in symbol', group: 4, disabledHint: 'Select a part that has a symbol of its own (from Move pins).', enabled: () => selection.value.length === 1 && doc.value.parts.some(p => p.id === selection.value[0] && typeof (p as any).symbol === 'string'), run: () => { resetPartSymbol(selection.value[0]); } },
    { id: 'part.quickModel', label: 'Quick model from datasheet…', hotkey: 'Ctrl+Shift+M', menuPath: 'Edit/Quick model', group: 4, disabledHint: 'Select a part first, then fit a quick model from its datasheet.', enabled: () => selection.value.some(id => doc.value.parts.some(p => p.id === id)), run: () => { const id = selection.value.find(i => doc.value.parts.some(p => p.id === i)); if (id) openModelDialog(id, 'quick'); } },
    // Space turns the selection, the part being placed and the part being dragged (a tap: hold Space and drag pans, the editor tells them apart)
    { id: 'edit.rotate', label: 'Rotate', hotkey: 'Space', scope: 'editor', menuPath: 'Edit/Rotate', group: 3, enabled: canTurn, run: () => editor.rotate() },
    { id: 'edit.rotateCcw', label: 'Rotate counter-clockwise', hotkey: 'Shift+Space', scope: 'editor', menuPath: 'Edit/Rotate counter-clockwise', group: 3, enabled: canTurn, run: () => editor.rotate(-1) },
    { id: 'edit.mirror', label: 'Mirror', hotkey: 'Ctrl+E', scope: 'editor', menuPath: 'Edit/Mirror', group: 3, enabled: () => hasSel() || C.tool.value.kind === 'place', run: () => editor.mirror() },
    { id: 'escape', label: 'Close dialog / menu, take over from the AI', hotkey: 'Esc', scope: 'dialog', run: escape, priority: () => !!(dialog.value || openMenu.value || agentPresence.value) },
    // View
    { id: 'view.schematic', label: 'Schematic view', hotkey: 'Ctrl+1', menuPath: 'View/Schematic', group: 0, run: () => { viewMode.value = 'schematic'; }, checked: () => viewMode.value === 'schematic' },
    { id: 'view.analysis', label: 'Analysis view', hotkey: 'Ctrl+2', menuPath: 'View/Analysis', group: 0, run: () => { viewMode.value = 'analysis'; }, checked: () => viewMode.value === 'analysis' },
    { id: 'view.split', label: 'Split view', hotkey: 'Ctrl+3', menuPath: 'View/Split', group: 0, run: () => { viewMode.value = 'split'; }, checked: () => viewMode.value === 'split' },
    { id: 'view.zoomIn', label: 'Zoom in', hotkey: 'Ctrl+=', menuPath: 'View/Zoom in', group: 1, run: () => editor.zoomIn() },
    { id: 'view.zoomOut', label: 'Zoom out', hotkey: 'Ctrl+-', menuPath: 'View/Zoom out', group: 1, run: () => editor.zoomOut() },
    { id: 'view.fit', label: 'Zoom to fit', hotkey: 'F', scope: 'editor', menuPath: 'View/Fit', group: 1, run: () => editor.zoomFit() },
    { id: 'view.currentFaster', label: 'Current dots faster', hotkey: ']', menuPath: 'View/Current dots faster', group: 1.5, run: () => dotSpeed(currentSpeed.peek() * 1.5) },
    { id: 'view.currentSlower', label: 'Current dots slower', hotkey: '[', menuPath: 'View/Current dots slower', group: 1.5, run: () => dotSpeed(currentSpeed.peek() / 1.5) },
    { id: 'view.currentFit', label: 'Fit current dot speed to selection', hotkey: 'Shift+]', menuPath: 'View/Fit current dots to selection', group: 1.5, run: () => { const before = currentSpeed.peek(); fitCurrentSpeed(); if (currentSpeed.peek() === before) showToast(uiText("Fit current dots: run the circuit first (no currents yet).")); else dotSpeed(currentSpeed.peek()); } },
    { id: 'view.energy', label: 'Energy view', hotkey: 'Alt+E', menuPath: 'View/Energy view', group: 1.6, run: () => { energyView.value = !energyView.value; }, checked: () => energyView.value },
    { id: 'view.tolBand', label: 'Tolerance band in the scope (corner engines beside the live view)', menuPath: 'View/Tolerance band', group: 1.6, run: () => toggleBand(), checked: () => bandOn.value },
    { id: 'view.tolBandEvery', label: 'Tolerance band: every corner, on every free engine (off: at most 8 engines)', menuPath: 'View/Tolerance band, every corner', group: 1.6, run: () => setBandEvery(!bandEvery.peek()), checked: () => bandEvery.value, enabled: () => bandOn.value, disabledHint: 'Turn on View > Tolerance band first.' },
    { id: 'view.energyAverage', label: 'Energy figures as a moving average (off: instant values)', menuPath: 'View/Energy average', group: 1.6, run: () => setEnergyAverage(!energyAverage.peek()), checked: () => energyAverage.value },
    { id: 'view.hideLibrary', label: 'Hide library', hotkey: 'Ctrl+B', menuPath: 'View/Hide library', group: 9, run: () => togglePane('lib'), checked: () => hiddenPanes.value.includes('lib') },
    { id: 'view.hideInspector', label: 'Hide inspector and measurements', hotkey: 'Ctrl+Shift+B', menuPath: 'View/Hide inspector', group: 9, run: () => togglePane('side'), checked: () => hiddenPanes.value.includes('side') },
    { id: 'view.hideDock', label: 'Hide dock (scope and panels)', hotkey: 'Ctrl+J', menuPath: 'View/Hide dock', group: 9, run: () => togglePane('dock'), checked: () => hiddenPanes.value.includes('dock') },
    { id: 'view.nextPane', label: 'Next pane (library, canvas, inspector, dock)', hotkey: 'Ctrl+F6', menuPath: 'View/Next pane', group: 9, run: () => cyclePane(1) },
    { id: 'view.prevPane', label: 'Previous pane', hotkey: 'Ctrl+Shift+F6', menuPath: 'View/Previous pane', group: 9, run: () => cyclePane(-1) },
    { id: 'view.resetLayout', label: 'Reset pane sizes', menuPath: 'View/Reset pane sizes', group: 9, run: () => resetLayout() },
    { id: 'view.currentReset', label: 'Reset current dot speed', menuPath: 'View/Reset current dot speed', group: 1.5, run: () => dotSpeed(1) },
    { id: 'view.scope', label: 'Scope', hotkey: 'Alt+1', menuPath: 'View/Scope', group: 2, run: setDock('scope') },
    { id: 'view.bode', label: 'Bode plot', hotkey: 'Alt+2', menuPath: 'View/Bode', group: 2, run: setDock('bode') },
    { id: 'view.fft', label: 'FFT', hotkey: 'Alt+3', menuPath: 'View/FFT', group: 2, run: setDock('fft') },
    { id: 'view.logic', label: 'Logic analyzer', hotkey: 'Alt+4', menuPath: 'View/Logic', group: 2, run: () => { toDock(); dockExtra.value = 'logic'; } },
    { id: 'view.console', label: 'Console', hotkey: 'Alt+5', menuPath: 'View/Console', group: 2, run: () => { toDock(); dockExtra.value = 'console'; } },
    // Alt+1 ... 7 follow the dock tabs left to right: Scope, Bode, FFT, Logic, Console, Diagnostics, Activity
    { id: 'view.diagnostics', label: 'Diagnostics', hotkey: 'Alt+6', menuPath: 'View/Diagnostics', group: 2, run: () => { toDock(); dockExtra.value = 'diagnostics'; } },
    { id: 'view.activity', label: 'Activity', hotkey: 'Alt+7', menuPath: 'View/Activity', group: 2, run: () => { toDock(); dockExtra.value = 'activity'; } },
    { id: 'view.followAI', label: 'Follow AI', hotkey: 'Ctrl+Shift+F', menuPath: 'View/Follow AI', group: 3, run: () => { followAI.value = !followAI.value; }, checked: () => followAI.value },
    ...THEMES.map(t => ({ id: `view.theme.${t.id}`, label: `Theme: ${t.label} (${t.note})`, menuPath: `View/Theme/${t.label}`, group: 3, run: () => pickTheme(t.id), checked: () => themeId.value === t.id })),
    { id: 'view.theme', label: 'Next theme (Dark, Graphite, Slate, Gray, Light)', hotkey: 'Ctrl+Shift+L', menuPath: 'View/Theme/Next theme', group: 3, run: nextTheme },
    { id: 'view.openBrowser', label: 'Open in browser (the app in a tab of your web browser)', menuPath: 'View/Open in browser', group: 10, enabled: inWindow, disabledHint: 'This tab is BetterSPICE in your browser already.', run: () => { void openInBrowser(); } },
    { id: 'view.vcolor', label: 'Orange and blue voltage colours (off: green and red)', hotkey: 'Ctrl+Shift+K', menuPath: 'View/Voltage colours', group: 3, run: () => { voltageColours.value = voltageColours.value === 'standard' ? 'design' : 'standard'; }, checked: () => voltageColours.value === 'design', enabled: () => liveLook.value === 'classic', disabledHint: 'Voltage colours belong to the Classic live look (View > Live look).' },
    { id: 'view.look.classic', label: 'Live look: Classic (voltage colours scaled to the circuit, even dots)', menuPath: 'View/Live look/Classic', group: 3, run: () => pickLiveLook('classic'), checked: () => liveLook.value === 'classic' },
    { id: 'view.look.new', label: 'Live look: New (one voltage scale from 1 mV to 1 kV, dots sized by current)', menuPath: 'View/Live look/New', group: 3, run: () => pickLiveLook('new'), checked: () => liveLook.value === 'new' },
    { id: 'view.vlegend', label: 'Voltage legend (the colour scale of the New look, in the canvas corner)', menuPath: 'View/Voltage legend', group: 3, run: () => { voltLegend.value = !voltLegend.value; }, checked: () => voltLegend.value, enabled: () => liveLook.value === 'new', disabledHint: 'The voltage legend belongs to the New live look (View > Live look).' },
    { id: 'view.opOnSchematic', label: 'Operating point on the schematic (net voltages and part currents of the last operating-point run)', menuPath: 'View/Operating point on the schematic', group: 3, checked: () => opOnSchematic.value,
      run: () => { opOnSchematic.value = !opOnSchematic.value; if (opOnSchematic.value && !opNow.peek()) showToast(uiText("Run an operating point{1} to see its values on the schematic.", hotkeyParen('analysis.op')), 4000); } },
    { id: 'palette', label: 'Command palette', hotkey: 'Ctrl+K', menuPath: 'View/Command palette', group: 4, priority: true, run: () => { dialog.value === 'palette' ? closeDialog() : openDialog('palette'); } },
    { id: 'view.menuBar', label: 'Open the menu bar', hotkey: 'F10', menuPath: 'View/Menu bar', group: 4, run: () => { openMenu.value = 'File'; requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('.menu .drop button:not(:disabled)')?.focus()); } },
    // Place (part and tool keys are handled by the editor first; these entries give them menus and palette rows)
    { id: 'tool.select', label: 'Select tool', hotkey: 'Esc', scope: 'editor', menuPath: 'Place/Select', group: 0, run: tool('select'), checked: () => activeTool.value === 'select' },
    { id: 'tool.wire', label: 'Wire', hotkey: 'W', scope: 'editor', menuPath: 'Place/Wire', group: 0, run: tool('wire'), checked: () => activeTool.value === 'wire' },
    { id: 'tool.bus', label: 'Bus', hotkey: 'Shift+W', scope: 'editor', menuPath: 'Place/Bus', group: 0, run: () => C.startBus(), checked: () => activeTool.value === 'bus' },
    { id: 'tool.busEntry', label: 'Bus entry', hotkey: 'Shift+E', scope: 'editor', menuPath: 'Place/Bus entry', group: 0, run: () => C.startBusEntry('ne'), checked: () => activeTool.value === 'busEntry' },
    { id: 'tool.label', label: 'Net label', hotkey: 'N', scope: 'editor', menuPath: 'Place/Net label', group: 0, run: () => { activeTool.value = 'label'; C.setTool('label', ''); }, checked: () => activeTool.value === 'label' },
    { id: 'tool.global', label: 'Global label', hotkey: 'Shift+N', scope: 'editor', menuPath: 'Place/Global label', group: 0, run: () => C.startGlobal('') },
    { id: 'tool.port', label: 'Sheet port', hotkey: 'Alt+P', menuPath: 'Place/Port', group: 0, run: () => { C.startPort(''); if (!C.sheetPath.peek().length) showToast(uiText("Sheet ports connect a child sheet to its parent. On the top sheet a net label or global label does that job."), 6000); } },
    { id: 'tool.power', label: 'Power flag', hotkey: 'Shift+G', scope: 'editor', menuPath: 'Place/Power flag', group: 0, run: () => C.startPower('VCC', 'bar') },
    { id: 'tool.power5', label: 'Power: +5V (rail flag, voltage source)', scope: 'editor', menuPath: 'Place/Power: +5V', group: 0, run: () => C.startPower('+5V', 'bar', 5) },
    { id: 'tool.power3v3', label: 'Power: +3.3V (rail flag, voltage source)', scope: 'editor', menuPath: 'Place/Power: +3.3V', group: 0, run: () => C.startPower('+3.3V', 'bar', 3.3) },
    { id: 'tool.power12', label: 'Power: +12V (rail flag, voltage source)', scope: 'editor', menuPath: 'Place/Power: +12V', group: 0, run: () => C.startPower('+12V', 'bar', 12) },
    { id: 'tool.powerm12', label: 'Power: -12V (rail flag, voltage source)', scope: 'editor', menuPath: 'Place/Power: -12V', group: 0, run: () => C.startPower('-12V', 'bar', -12) },
    { id: 'tool.powerm5', label: 'Power: -5V (rail flag, voltage source)', scope: 'editor', menuPath: 'Place/Power: -5V', group: 0, run: () => C.startPower('-5V', 'bar', -5) },
    { id: 'tool.gnd', label: 'Ground', hotkey: 'G', scope: 'editor', menuPath: 'Place/Ground', group: 0, run: place('gnd') },
    { id: 'tool.probe', label: 'Probe', hotkey: 'P', scope: 'editor', menuPath: 'Place/Probe', group: 0, run: () => { C.probeMeter.value = false; tool('probe')(); }, checked: () => activeTool.value === 'probe' && !C.probeMeter.value },
    { id: 'tool.meter', label: 'Meter probe (shows its value on the schematic)', hotkey: 'Shift+P', scope: 'editor', menuPath: 'Place/Meter probe', group: 0, run: () => { C.probeMeter.value = true; tool('probe')(); }, checked: () => activeTool.value === 'probe' && C.probeMeter.value },
    { id: 'tool.text', label: 'Text', hotkey: 'T', scope: 'editor', menuPath: 'Place/Text', group: 1, run: () => C.startGraphic('text') },
    { id: 'tool.line', label: 'Line', hotkey: 'Shift+L', scope: 'editor', menuPath: 'Place/Line', group: 1, run: () => C.startGraphic('line') },
    { id: 'tool.rect', label: 'Rectangle', hotkey: 'Shift+R', scope: 'editor', menuPath: 'Place/Rectangle', group: 1, run: () => C.startGraphic('rect') },
    { id: 'tool.circle', label: 'Circle', hotkey: 'Alt+C', menuPath: 'Place/Circle', group: 1, run: () => C.startGraphic('circle') },
    { id: 'place.res', label: 'Resistor', hotkey: 'R', scope: 'editor', menuPath: 'Place/Resistor', group: 2, run: place('res') },
    { id: 'place.cap', label: 'Capacitor', hotkey: 'C', scope: 'editor', menuPath: 'Place/Capacitor', group: 2, run: place('cap') },
    { id: 'place.ind', label: 'Inductor', hotkey: 'L', scope: 'editor', menuPath: 'Place/Inductor', group: 2, run: place('ind') },
    { id: 'place.diode', label: 'Diode', hotkey: 'D', scope: 'editor', menuPath: 'Place/Diode', group: 2, run: place('diode') },
    { id: 'place.led', label: 'LED', hotkey: 'Shift+D', scope: 'editor', menuPath: 'Place/LED', group: 2, run: place('led') },
    { id: 'place.npn', label: 'NPN transistor', hotkey: 'Q', scope: 'editor', menuPath: 'Place/NPN', group: 3, run: place('npn') },
    { id: 'place.pnp', label: 'PNP transistor', hotkey: 'Shift+Q', scope: 'editor', menuPath: 'Place/PNP', group: 3, run: place('pnp') },
    { id: 'place.nmos', label: 'N-channel MOSFET', hotkey: 'M', scope: 'editor', menuPath: 'Place/NMOS', group: 3, run: place('nmos') },
    { id: 'place.pmos', label: 'P-channel MOSFET', hotkey: 'Shift+M', scope: 'editor', menuPath: 'Place/PMOS', group: 3, run: place('pmos') },
    { id: 'place.njf', label: 'JFET', hotkey: 'J', scope: 'editor', menuPath: 'Place/JFET', group: 3, run: place('njf') },
    { id: 'place.opamp', label: 'Op-amp', hotkey: 'U', scope: 'editor', menuPath: 'Place/Op-amp', group: 3, run: place('opamp') },
    { id: 'place.subckt', label: 'Subcircuit / IC', hotkey: 'X', scope: 'editor', menuPath: 'Place/Subcircuit', group: 3, run: place('subckt') },
    { id: 'place.reg', label: 'Power block', hotkey: 'B', scope: 'editor', menuPath: 'Place/Power block', group: 3, run: place('reg', 'ldo') },
    { id: 'place.relay', label: 'Relay', hotkey: 'K', scope: 'editor', menuPath: 'Place/Relay', group: 4, run: place('relay') },
    { id: 'place.switch', label: 'Switch', hotkey: 'S', scope: 'editor', menuPath: 'Place/Switch', group: 4, run: place('switch') },
    { id: 'place.vdc', label: 'DC voltage source', hotkey: 'V', scope: 'editor', menuPath: 'Place/DC source', group: 4, run: place('vdc') },
    { id: 'place.vsin', label: 'AC (sine) source', hotkey: 'A', scope: 'editor', menuPath: 'Place/Sine source', group: 4, run: place('vsin') },
    { id: 'place.vpulse', label: 'Pulse source', hotkey: 'Alt+A', menuPath: 'Place/Pulse source', group: 4, run: place('vpulse') },
    { id: 'place.wireseg', label: 'Wire (length, gauge): R + L, no ground', menuPath: 'Place/Transmission line/Plain wire (length, mm² or AWG)', group: 0, run: place('wireseg') },
    { id: 'place.tline.ideal', label: 'Transmission line: Ideal line (Z0, delay)', menuPath: 'Place/Transmission line/Ideal line (Z0, delay)', group: 0, run: place('tline', 'ideal') },
    { id: 'place.tline.microstrip', label: 'Transmission line: PCB trace (microstrip)', menuPath: 'Place/Transmission line/PCB trace (microstrip)', group: 0, run: place('tline', 'microstrip') },
    { id: 'place.tline.stripline', label: 'Transmission line: PCB trace (stripline)', menuPath: 'Place/Transmission line/PCB trace (stripline)', group: 0, run: place('tline', 'stripline') },
    { id: 'place.tline.cpwg', label: 'Transmission line: PCB coplanar waveguide', menuPath: 'Place/Transmission line/PCB coplanar waveguide', group: 0, run: place('tline', 'cpwg') },
    { id: 'place.tline.wire', label: 'Transmission line: Wire over ground', menuPath: 'Place/Transmission line/Wire over ground', group: 0, run: place('tline', 'wire') },
    { id: 'place.tline.pair', label: 'Transmission line: Wire pair', menuPath: 'Place/Transmission line/Wire pair', group: 0, run: place('tline', 'pair') },
    { id: 'place.tline.coax', label: 'Transmission line: Coax cable', menuPath: 'Place/Transmission line/Coax cable', group: 0, run: place('tline', 'coax') },
    { id: 'place.tline.twisted', label: 'Transmission line: Twisted pair', menuPath: 'Place/Transmission line/Twisted pair', group: 0, run: place('tline', 'twisted') },
    { id: 'place.tline_diff.microstrip', label: 'Differential pair: PCB microstrip', menuPath: 'Place/Transmission line/Differential pair/PCB microstrip', group: 0, run: place('tline_diff', 'microstrip') },
    { id: 'place.tline_diff.stripline', label: 'Differential pair: PCB stripline', menuPath: 'Place/Transmission line/Differential pair/PCB stripline', group: 0, run: place('tline_diff', 'stripline') },
    { id: 'place.tline_diff.twisted', label: 'Differential pair: Twisted pair', menuPath: 'Place/Transmission line/Differential pair/Twisted pair', group: 0, run: place('tline_diff', 'twisted') },
    { id: 'place.tline_diff.wires', label: 'Differential pair: Wires over ground', menuPath: 'Place/Transmission line/Differential pair/Wires over ground', group: 0, run: place('tline_diff', 'wires') },
    { id: 'place.tline_diff.ideal', label: 'Differential pair: Ideal pair', menuPath: 'Place/Transmission line/Differential pair/Ideal pair', group: 0, run: place('tline_diff', 'ideal') },
    { id: 'place.relayLatch', label: 'Latching relay', hotkey: 'Shift+K', scope: 'editor', menuPath: 'Place/Latching relay', group: 4, run: place('relay_latch') },
    { id: 'place.fuse', label: 'Fuse', hotkey: 'Shift+F', scope: 'editor', menuPath: 'Place/Fuse', group: 4, run: place('fuse') },
    { id: 'place.idc', label: 'Current source', hotkey: 'I', scope: 'editor', menuPath: 'Place/Current source', group: 4, run: place('idc') },
    // Simulate
    { id: 'sim.toggle', label: 'Run / pause live simulation', hotkey: 'Ctrl+R', scope: 'editor', menuPath: 'Simulate/Run', group: 0, ...whenParts, run: () => { sim.toggle(); }, checked: () => running.value && !circuitEmpty.value },
    { id: 'sim.step', label: 'Step one timestep', hotkey: '.', scope: 'editor', menuPath: 'Simulate/Step', group: 0, ...whenParts, run: () => sim.step() },
    { id: 'sim.reset', label: 'Reset to t = 0', hotkey: 'Ctrl+Shift+Backspace', menuPath: 'Simulate/Reset', group: 0, run: () => sim.reset() },
    // the live view starts with everything at rest (power-on: capacitors empty, a first RC charges) or from the DC
    // operating point; saved in the circuit (sim.start), new circuits start at rest. Applies from t = 0 again (QL-06)
    { id: 'sim.startRest', label: 'Start at rest (power-on)', menuPath: 'Simulate/Start at rest', group: 0, checked: () => C.root.value.sim?.start === 'rest',
      run: () => {
        const rest = C.root.peek().sim?.start !== 'rest';
        applyOps({ op: 'set', id: '$doc', key: 'sim.start', value: rest ? 'rest' : 'op' } as any, 'user', rest ? 'Live view starts at rest' : 'Live view starts from the operating point');
        sim.reset();
        showToast(rest ? uiText("Restarted at rest: every capacitor empty, every node at 0 V (power-on).") : uiText("Restarted from the DC operating point."));
      } },
    // named like the toolbar's Timebase (simulated time per real second), and said: a stray digit changed it silently
    { id: 'sim.speed1000', label: 'Timebase 1 ms/s', hotkey: '1', menuPath: 'Simulate/Speed', group: 1, run: timebase(0.001, '1 ms/s'), checked: () => speed.value === 0.001 },
    { id: 'sim.speed100', label: 'Timebase 10 ms/s', hotkey: '2', menuPath: 'Simulate/Speed', group: 1, run: timebase(0.01, '10 ms/s'), checked: () => speed.value === 0.01 },
    { id: 'sim.speed10', label: 'Timebase 100 ms/s', hotkey: '3', menuPath: 'Simulate/Speed', group: 1, run: timebase(0.1, '100 ms/s'), checked: () => speed.value === 0.1 },
    { id: 'sim.speed1', label: 'Timebase 1 s/s (real time)', hotkey: '4', menuPath: 'Simulate/Speed', group: 1, run: timebase(1, '1 s/s (real time)'), checked: () => speed.value === 1 },
    { id: 'sim.simulate', label: 'Simulate (transient, accurate)', hotkey: 'F5', menuPath: 'Simulate/Simulate', group: 2, ...whenParts, run: () => { analysisKind.value = 'tran'; runCurrentAnalysis(); revealResults(); } },
    { id: 'sim.setup', label: 'Simulation setup…', hotkey: 'F6', menuPath: 'Simulate/Setup', group: 2, run: () => openDialog('simsetup') },
    // the Newton predictor (state/predictor.ts): off by default, remembered per viewer; a run made with it says so in its header
    { id: 'sim.predictor', label: 'Newton predictor (faster, not exact)', menuPath: 'Simulate/Newton predictor', group: 2, checked: () => predictorOn.value,
      run: () => { predictorOn.value = !predictorOn.peek(); showToast(predictorOn.peek() ? uiText("{1}. Simulate runs made with it say so.", predictorNote()) : uiText("Newton predictor off. Simulate gives the exact results again.")); } },
    // Threads: cores a parameter step / the desktop app's native engines may use (state/threads.ts); Auto leaves one for the UI
    { id: 'sim.threads.auto', label: `Threads: Auto (${autoThreads()})`, menuPath: `Simulate/Threads/Auto (${autoThreads()})`, group: 3, checked: () => threadSetting.value === 'auto',
      run: () => { threadSetting.value = 'auto'; showToast(`Threads: Auto, ${autoThreads()} of ${cores()} cores (one is left for the UI).`); } },
    ...threadChoices().map((n): Command => ({
      id: `sim.threads.${n}`, label: `Threads: ${n}`, menuPath: `Simulate/Threads/${n}${n === cores() ? ' (every core)' : ''}`, group: 3, checked: () => threadSetting.value === n,
      run: () => { threadSetting.value = n; showToast(uiText("Threads: {1} of {2} cores.", n, cores())); },
    })),
    // Analysis
    ...(['tran', 'ac', 'dc', 'op', 'step', 'fft', 'tol'] as const).map((k, i): Command => ({
      id: `analysis.${k}`, label: ({ tran: 'Transient (.tran)', ac: 'AC sweep (.ac)', dc: 'DC sweep (.dc)', op: 'Operating point (.op)', step: 'Parameter step (.step)', fft: 'FFT', tol: 'Tolerance (Monte Carlo, worst case)' })[k],
      hotkey: ['Shift+F5', 'F7', 'F8', 'F9', 'Shift+F7', 'Shift+F8', 'Shift+F9'][i], menuPath: `Analysis/${k}`, group: 0, ...whenParts,
      // QL-13: the key runs the analysis once the circuit has its setup (saved by the setup dialog); the first time, or with
      // no setup in the file, it opens the setup. F6 opens the setup of the current analysis at any time.
      run: () => { analysisKind.value = k; if (k === 'op' || hasSetup(k)) { runCurrentAnalysis(); revealResults(); } else openDialog('simsetup'); },
    })),
    // noise and pole-zero: no key of their own (the F-keys are taken); the menu and the setup tabs run them
    ...(['noise', 'pz', 'loop'] as const).map((k): Command => ({
      id: `analysis.${k}`, label: k === 'noise' ? 'Noise (.noise)' : k === 'pz' ? 'Pole-zero (.pz)' : 'Loop gain (stability)', menuPath: `Analysis/${k}`, group: 0, ...whenParts,
      run: () => { analysisKind.value = k; if (hasSetup(k)) { runCurrentAnalysis(); revealResults(); } else openDialog('simsetup'); },
    })),
    { id: 'analysis.view', label: 'Show results (Analysis view)', hotkey: 'Ctrl+Shift+W', menuPath: 'Analysis/View', group: 1, run: () => { viewMode.value = 'analysis'; } },
    { id: 'analysis.rerun', label: 'Run last analysis again', hotkey: 'Ctrl+F5', menuPath: 'Analysis/Rerun', group: 1, ...whenParts, run: () => { runCurrentAnalysis(); revealResults(); } },
    // Tools
    { id: 'tools.wizard', label: 'Part Wizard…', hotkey: 'Ctrl+Shift+N', menuPath: 'Tools/Part Wizard', group: 0, run: () => openDialog('wizard') },
    { id: 'tools.symbolEditor', label: 'Symbol editor…', hotkey: 'Ctrl+Alt+B', menuPath: 'Tools/Symbol editor', group: 0, run: () => { openSymbolEditorFor(); } },
    { id: 'tools.myParts', label: 'My parts (library)', hotkey: 'Ctrl+Alt+M', menuPath: 'Tools/My parts', group: 0, run: showMyParts },
    { id: 'tools.search', label: 'Search models and parts', hotkey: '/', menuPath: 'Tools/Search', group: 0, run: () => { showPane('lib'); requestAnimationFrame(() => document.querySelector<HTMLInputElement>('#lib-search')?.focus()); } },
    // PARKED: the demo edits the open circuit (RL, C1) and was never confirmed for the release. Off unless switched on (shell/parked.ts).
    ...(parkedOn('aiDemo') ? [{ id: 'tools.aiDemo', label: 'Simulate an AI agent session (demo)', hotkey: 'Ctrl+Alt+I', menuPath: 'Tools/AI demo', group: 1, run: aiDemo }] : []),
    { id: 'tools.clearActivity', label: 'Clear activity log', hotkey: 'Ctrl+Alt+L', menuPath: 'Tools/Clear activity', group: 1, run: () => {
      // no confirmation: the toast offers Undo instead
      const before = activity.value;
      activity.value = [];
      showToast(uiText("Cleared {1} activity entr{2}", before.length, before.length === 1 ? 'y' : 'ies'), 6000, { action: { label: 'Undo', run: () => { activity.value = [...before, ...activity.peek()]; } } });
    } },
    // the console only grew (log() lines of every circuit opened this session) and had no way to empty it
    { id: 'tools.clearConsole', label: 'Clear console', menuPath: 'Tools/Clear console', group: 1, enabled: () => consoleLog.value.length > 0, disabledHint: 'The console is empty.', run: () => {
      const before = consoleLog.value;
      consoleLog.value = [];
      showToast(uiText("Cleared {1} console line{2}", before.length, before.length === 1 ? '' : 's'), 6000, { action: { label: 'Undo', run: () => { consoleLog.value = [...before, ...consoleLog.peek()]; } } });
    } },
    // scope and Analysis-view actions that lived only in their own menus and tabs: in the palette too (QL-47)
    { id: 'scope.addSelection', label: 'Add the selected parts to the scope', menuPath: 'View/Scope tools/Add selection to scope', group: 2.5, enabled: () => selection.value.some(id => doc.value.parts.some(p => p.id === id)), disabledHint: 'Select the parts to plot first.', run: () => { setDock('scope')(); for (const id of selection.value) if (doc.value.parts.some(p => p.id === id)) addToScope(id, editor.addProbe(id)); } },
    { id: 'scope.new', label: 'New scope pane', menuPath: 'View/Scope tools/New scope', group: 2.5, run: () => { setDock('scope')(); addScope(); } },
    { id: 'scope.cursors', label: 'Scope cursors', menuPath: 'View/Scope tools/Cursors', group: 2.5, run: () => { setDock('scope')(); scopeCursors.value = !scopeCursors.value; }, checked: () => scopeCursors.value },
    { id: 'scope.link', label: 'Link scope time axes', menuPath: 'View/Scope tools/Link time axes', group: 2.5, run: () => { scopeLink.value = !scopeLink.value; }, checked: () => scopeLink.value },
    { id: 'scope.fit', label: 'Scope: reset zoom', menuPath: 'View/Scope tools/Reset zoom', group: 2.5, run: () => { setDock('scope')(); scopeReset.value++; } },
    ...(['tran', 'ac', 'dc', 'op', 'step', 'fft'] as const).map((k): Command => ({
      id: `analysis.show.${k}`, label: `Analysis view: ${({ tran: 'Transient', ac: 'AC sweep', dc: 'DC sweep', op: 'Operating point', step: 'Parameter step', fft: 'FFT' })[k]} tab`,
      menuPath: `Analysis/Show tab/${({ tran: 'Transient', ac: 'AC sweep', dc: 'DC sweep', op: 'Operating point', step: 'Parameter step', fft: 'FFT' })[k]}`, group: 1.5,
      run: () => { analysisKind.value = k; if (viewMode.value === 'schematic') viewMode.value = 'analysis'; }, checked: () => analysisKind.value === k,
    })),
    // Examples
    // priority (before the editor) only when no other dialog is open: E used to swap the Model dialog or the wizard for Examples
    { id: 'examples.open', label: 'Browse examples…', hotkey: 'E', menuPath: 'Examples/Browse', group: 0, priority: () => dialog.value === null || dialog.value === 'examples', run: () => { dialog.value === 'examples' ? closeDialog() : openDialog('examples'); } },
    // Help
    { id: 'help.shortcuts', label: 'Keyboard shortcuts', hotkey: '?', menuPath: 'Help/Shortcuts', group: 0, run: () => openDialog('shortcuts') },
    { id: 'help.website', label: 'BetterSPICE website (bspicesim.com)', menuPath: 'Help/BetterSPICE website', group: 2, run: () => { void openWebsite(); } },
    // the hosted web app lists what it ships from others (fonts, ngspice-derived code, the open model sources): /notices.html
    ...(IS_WEB_APP ? [{ id: 'help.notices', label: 'Licences and notices', menuPath: 'Help/Licences and notices', group: 2, run: () => { window.open('/notices.html', '_blank', 'noopener'); } }] : []),
    // the hosted web app: let Claude (the apps or Claude Code) work in this tab (ui/src/web/claude, web/claude.js)
    ...(IS_WEB_APP ? [{ id: 'help.claude', label: 'Connect Claude…', menuPath: 'Help/Connect Claude', group: 1, run: () => openDialog('claude') }] : []),
    { id: 'help.updates', label: 'Check for updates…', menuPath: 'Help/Check for updates', group: 1, enabled: inWindow, disabledHint: UPDATE_HINT, run: () => checkForUpdates() },
    { id: 'help.autoUpdates', label: 'Check for updates automatically', menuPath: 'Help/Check for updates automatically', group: 1, enabled: inWindow, disabledHint: UPDATE_HINT, run: () => { setAutoCheck(!autoCheck.peek()); showToast(autoCheck.peek() ? uiText("BetterSPICE asks the update server once when it starts.") : uiText("BetterSPICE no longer asks for updates by itself. Help > Check for updates still does."), 6000); }, checked: () => autoCheck.value },
    { id: 'help.report', label: 'Report a problem…', menuPath: 'Help/Report a problem', group: 2, run: () => openDialog('problem') },
    { id: 'help.patch', label: 'Install patch file…', menuPath: 'Help/Install patch file', group: 1, enabled: inWindow, disabledHint: UPDATE_HINT, run: () => { void installPatchFile(); } },
    { id: 'help.logFolder', label: 'Open log folder', menuPath: 'Help/Open log folder', group: 2, enabled: inWindow, disabledHint: 'The log belongs to the BetterSPICE window. In a browser tab the errors are in the browser console (F12).', run: () => { void import('./appExit').then(m => m.openLogFolder()); } },
    { id: 'help.about', label: 'About BetterSPICE', hotkey: 'Ctrl+Alt+H', menuPath: 'Help/About', group: 2, run: () => openDialog('about') },
  ];
  registerAll(cmds);
  registerCalcCommands();
}


/** Plays a short scripted AI session so the presence bar and activity panel can be seen without an agent. */
function aiDemo() {
  const name = 'claude';
  const steps: [string, () => void][] = [
    ['Reading the circuit', () => {}],
    ['Changing RL to 330 Ω', () => applyOps([{ op: 'set', id: 'RL', key: 'r', value: 330 }], `ai:${name}`, 'Set RL to 330 Ω to reduce load current')],
    ['Selecting C1', () => { select(['C1'], `ai:${name}`); editor.focus(['C1']); }],
    ['Raising C1 to 1000 µF', () => applyOps([{ op: 'set', id: 'C1', key: 'c', value: 0.001 }], `ai:${name}`, 'Raised C1 to 1000 µF to cut ripple')],
    ['Running a transient', () => { logActivity(`ai:${name}`, 'Ran transient 200 ms, max step 1 µs'); }],
  ];
  let i = 0;
  const next = () => {
    if (i >= steps.length || (i > 0 && !agentPresence.value)) { agentPresence.value = null; return; }
    const [action, fn] = steps[i++];
    agentPresence.value = { name, action };
    fn();
    setTimeout(next, 1400);
  };
  next();
}
