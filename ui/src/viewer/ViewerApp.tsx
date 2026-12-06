import { APP_NAME } from '@/appName';
import { uiText, tr } from '@/locales/language';
// The BetterSPICE viewer: the canvas, the live scope, play / pause / speed and the Inspector. No file system, no library,
// no agent hub, no updates. Edits (a slider, a value, a moved part) stay in this window and are never saved back.
import { useEffect } from 'preact/hooks';
import { effect } from '@preact/signals';
import '@/styles/base.css';
import '@/styles/shell.css';
import '@/styles/panels.css';
import './viewer.css';
import { running, simTime, sim, doc } from '@/shell/adapters';
import { EditorCanvas } from '@/shell/editor-slot';
import { Dock } from '@/panels/scope/Dock';
import { Resizer } from '@/shell/Resizer';
import { Timebase } from '@/shell/Timebase';
import { lazyComponent } from '@/shell/lazy';
import { Icon, Wordmark } from '@/shell/icons';
import { eng } from '@/shell/format';
import { theme, themeId, THEMES, nextTheme, voltageColours, toasts, dismissToast, holdToast, hiddenPanes, togglePane, docTitle } from '@/state/ui';
import { viewFit, dirty } from '@/state/circuit';
import { haltReason, emptySheet } from '@/shell/CanvasSlot';
import { pickFile } from '@/shell/files';
import { loaded, vendorNote, loadFromPage, loadFile, revert } from './load';
import { installViewerKeys, runViewerCommand } from './keys';
import { installTouch } from './touch';
import { activeTool } from '@/state/ui';
import { selection, canUndo, canRedo } from '@/state/circuit';

/** In a page of the website (?embed): no wordmark, name or theme button (the page around it shows them). Read when drawn:
 *  the bundle can render before this module's top level has run. */
const isEmbed = () => /[?&]embed/.test(location.search);
const isTouch = () => navigator.maxTouchPoints > 0 || 'ontouchstart' in window;

const Inspector = lazyComponent(() => import('@/panels/inspector/Inspector').then(m => m.Inspector));

effect(() => { const el = document.documentElement; el.dataset.ground = theme.value; el.dataset.theme = themeId.value; el.dataset.vcolor = voltageColours.value; });
effect(() => { const l = loaded.value; document.title = l.state === 'ready' ? `${docTitle.value.replace(/\.bsc$/, '')} - ${APP_NAME} viewer` : `${APP_NAME} viewer`; });

const simTimeText = () => eng(simTime.value, 's', 4);

function Bar() {
  const l = loaded.value;
  const ready = l.state === 'ready';
  return (
    <div class="tool vbar" role="toolbar" aria-label={tr("Viewer")}>
      <div class="tool-row">
        {!isEmbed() && <div class="tg vmark"><Wordmark height={18} /><span>{tr("Viewer")}</span></div>}
        {!isEmbed() && <div class="tg vname" title={ready ? doc.value.name : ''}><span>{ready ? doc.value.name : uiText("No circuit")}</span></div>}
        {ready && <>
          <div class="tg wide vrun">
            {haltReason.value
              ? <button class="run halt" title={tr("The engine stopped on an error: open the Diagnostics tab below")} onClick={() => { sim.reset(); sim.play(); }}><Icon name="close" size={16} />{tr("Halted")}</button>
              : <button class="run" aria-label={tr("Run or pause (Space or Ctrl+R)")} title={tr("Run or pause (Space or Ctrl+R)")} onClick={() => sim.toggle()}><Icon name={running.value ? 'pause' : 'play'} size={16} />{running.value ? uiText("Pause") : uiText("Run")}</button>}
            <button class="tb" title={tr("Step the simulation")} aria-label={uiText("Step")} onClick={() => sim.step()}><Icon name="step" /></button>
            <button class="tb" title={uiText("Restart the simulation from time zero")} aria-label={tr("Restart")} onClick={() => { sim.reset(); }}><Icon name="reset" /></button>
            <div class="read"><small>{tr("Sim time")}</small><span class="figure">{simTimeText()}</span></div>
          </div>
          <div class="tg vedit" role="group" aria-label={tr("Edit")}>
            <button class={'tb' + (activeTool.value === 'select' ? ' on' : '')} title={tr("Select and move (Esc)")} aria-label={tr("Select")} aria-pressed={activeTool.value === 'select'} onClick={() => runViewerCommand('tool.select')}><Icon name="select" /></button>
            <button class={'tb' + (activeTool.value === 'wire' ? ' on' : '')} title={tr("Draw a wire (W): click a pin, click the corners, click the end. Esc stops")} aria-label={uiText("Wire")} aria-pressed={activeTool.value === 'wire'} onClick={() => runViewerCommand('tool.wire')}><Icon name="wire" /></button>
            <button class="tb" title={tr("Delete the selection (Del)")} aria-label={tr("Delete")} disabled={!selection.value.length} onClick={() => runViewerCommand('edit.delete')}><Icon name="trash" /></button>
            <button class="tb" title={tr("Undo (Ctrl+Z)")} aria-label={tr("Undo")} disabled={!canUndo.value} onClick={() => runViewerCommand('edit.undo')}><Icon name="undo" /></button>
            <button class="tb" title={tr("Redo (Ctrl+Y)")} aria-label={tr("Redo")} disabled={!canRedo.value} onClick={() => runViewerCommand('edit.redo')}><Icon name="redo" /></button>
          </div>
          <div class="tg wide vtime"><Timebase /></div>
          <div class="tg">
            <button class="tb" title={tr("Fit the circuit in the window")} aria-label={tr("Fit")} onClick={viewFit}><Icon name="fit" /></button>
            <button class={'tb' + (hiddenPanes.value.includes('side') ? '' : ' on')} title={tr("Show or hide the Inspector")} aria-label={uiText("Inspector")} aria-pressed={!hiddenPanes.value.includes('side')} onClick={() => togglePane('side')}><Icon name="pane" /></button>
          </div>
          {dirty.value && <div class="tg vrevert"><button class="btn2 sm" title={tr("Open the circuit again as it arrived. Your edits are dropped.")} onClick={revert}>{tr("Revert edits")}</button></div>}
        </>}
        <div class="tg last vright">
          {ready && <span class="vnote" title={tr("Edits in this window are never saved or sent anywhere. Reload the page or Revert to start again.")}>{tr("Edits are not saved")}</span>}
          <button class="btn2 sm" title={tr("Open a .bsc circuit file from this computer")} onClick={async () => { const f = await pickFile('.bsc,.json,application/json'); if (f) void loadFile(f); }}>{tr("Open file")}</button>
          {!isEmbed() && <button class="btn2 sm" title={tr("Next theme: Dark, Graphite, Slate, Gray, Light")} aria-label={tr("Theme")} onClick={nextTheme}>{THEMES.find(t => t.id === themeId.value)?.label ?? uiText("Dark")}</button>}
        </div>
      </div>
    </div>
  );
}

function Notice() {
  const l = loaded.value;
  const v = vendorNote.value;
  if (l.state === 'error') return (
    <div class="vmsg err" role="alert"><b>{tr("This circuit did not open")}</b><p>{l.message}</p>
      <p class="vhint">{tr("Ask the sender for the link again, or open the .bsc file with")} <b>{tr("Open file")}</b>.</p></div>
  );
  if (l.state === 'loading') return <div class="vmsg" role="status"><b>{tr("Opening")} {l.what}</b></div>;
  if (l.state === 'empty') return (
    <div class="vmsg" role="note"><b>{tr("Open a circuit")}</b>
      <p>{tr("Open a share link, or a .bsc file from this computer. Drop a file anywhere on this page.")}</p>
      <p><button class="btn2 pri sm" onClick={async () => { const f = await pickFile('.bsc,.json,application/json'); if (f) void loadFile(f); }}>{tr("Open file")}</button></p>
      <p class="vhint">A share link is made in BetterSPICE with File &gt; Share link. Nothing you open here is sent to a server.</p></div>
  );
  if (v && v.names.length) return (
    <div class="vbanner warn" role="note">{uiText("Vendor models in this circuit are not included in the viewer (")}{v.names.slice(0, 4).join(', ')}{v.names.length > 4 ? uiText(" and {1} more", v.names.length - 4) : ''}{uiText("). Those parts run as generic devices, or not at all, so results near them are approximate. The desktop app runs the real vendor models.")}</div>
  );
  return null;
}

export function ViewerApp() {
  useEffect(() => {
    installViewerKeys();
    const rootEl = document.getElementById('app');
    if (rootEl) installTouch(rootEl, isEmbed());
    void loadFromPage();
    const onHash = () => { void loadFromPage(); };
    window.addEventListener('hashchange', onHash);
    // Space (run / pause) and the other canvas keys are the editor's own (the viewer has nothing to rotate); Ctrl+R runs / pauses
    // too, as in the editor, and never reloads the page
    const ctrlR = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== 'r') return;
      e.preventDefault();
      if (!e.repeat && !(e.target as HTMLElement | null)?.closest?.('input, textarea, select, [contenteditable="true"]')) sim.toggle();
    };
    window.addEventListener('keydown', ctrlR);
    const dragOk = (e: DragEvent) => !!e.dataTransfer && [...e.dataTransfer.types].includes('Files');
    const over = (e: DragEvent) => { if (dragOk(e)) { e.preventDefault(); e.dataTransfer!.dropEffect = 'copy'; } };
    const drop = (e: DragEvent) => { if (!dragOk(e)) return; e.preventDefault(); const f = e.dataTransfer?.files?.[0]; if (f) void loadFile(f); };
    window.addEventListener('dragover', over); window.addEventListener('drop', drop);
    return () => { window.removeEventListener('hashchange', onHash); window.removeEventListener('keydown', ctrlR); window.removeEventListener('dragover', over); window.removeEventListener('drop', drop); };
  }, []);
  const hideSide = hiddenPanes.value.includes('side');
  const state = loaded.value.state;
  return (
    <div class={'app viewer' + (hideSide ? ' hide-side' : '') + (state === 'ready' ? '' : ' v-none') + (isEmbed() ? ' embed' : '') + (selection.value.length ? ' has-sel' : '')}>
      <Bar />
      <main class="canvas" aria-label={tr("Schematic")}>
        <EditorCanvas />
        {state === 'ready' && emptySheet.value && <div class="vmsg" role="note"><b>{uiText("Empty sheet")}</b><p>{tr("This circuit has no parts.")}</p></div>}
        <Notice />
      </main>
      <aside class="side" aria-label={uiText("Inspector")}>
        <Resizer v="--side-w" edge="left" min={240} max={() => window.innerWidth * 0.45} label={uiText("the inspector")} />
        <section class="panel insp-panel"><h2>{uiText("Inspector")}<button class="tb vside-x" title={tr("Close (tap an empty spot of the sheet)")} aria-label={tr("Close the Inspector")} onClick={() => { selection.value = []; }}><Icon name="close" size={14} /></button></h2><Inspector /></section>
      </aside>
      <Dock />
      <footer class="status">
        {state === 'ready' && <span>{uiText("Engine") + " "}<b>{running.value ? uiText("running") : uiText("paused")}</b></span>}
        <span class="grow" />
        <span class="hint-keys">{isTouch()
          ? (isEmbed() ? <>{uiText("One finger scrolls the page · two fingers move and zoom the circuit · tap a part for its values · Wire button, then tap a pin, the corners, the end")}</> : <>{uiText("Tap a part for its values · drag a part to move it · Wire tool: tap pin, corners, end · two fingers move and zoom")}</>)
          : <><kbd>W</kbd>{" " + uiText("wire · drag from a pin to wire · drag a part to move ·") + " "}<kbd>Del</kbd>{" " + uiText("delete ·") + " "}<kbd>Ctrl+Z</kbd>{" " + uiText("undo ·") + " "}<kbd>{tr("Space")}</kbd>{" " + uiText("run / pause · wheel zoom · click a part for its values")}</>}</span>
      </footer>
      {toasts.value.length > 0 && (
        <div class="toasts" role="status" aria-live="polite">
          {toasts.value.map((t, i, a) => (
            <div key={t.id} class={'toast ' + t.kind} title={uiText("Click to dismiss")} onClick={() => dismissToast(t.id)} onMouseEnter={() => holdToast(t.id, true)} onMouseLeave={() => holdToast(t.id, false)}>
              <span id={i === a.length - 1 ? 'toast' : undefined}>{t.text}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
