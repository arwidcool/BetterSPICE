// App frame: menu, toolbar, library, canvas, side, dock, status.
import { PhoneNotice } from './PhoneNotice';
import { Popouts } from '@/panels/scope/Dock';
import { dockOut, analysisOut } from '@/panels/scope/popout';
import { Resizer } from '@/shell/Resizer';
import { useEffect } from 'preact/hooks';
import { lazyComponent } from './lazy';
import { effect } from '@preact/signals';
import '@/styles/base.css';
import '@/styles/shell.css';
import '@/styles/panels.css';
import { viewMode, dialog, theme, themeId, voltageColours, toasts, dismissToast, holdToast, openMenu, hiddenPanes, showPane, docTitle, docSaved, busyNote } from '@/state/ui';
import { installHotkeys } from './commands';
import { hotkeysEnabled, uiRequest } from '@/editor';
import { openCats } from '@/panels/library/Library';
import { registerCoreCommands } from './coreCommands';
import { installAutosave } from '@/state/autosave';
import { isBrowserMode } from '@/shell/browserMode';
import { watchModelNotices } from '@/panels/library/modelNotices';
import { watchEquivs } from '@/panels/library/watchEquivs';
import { docDiags } from '@/state/circuit';
import { showToast } from '@/state/ui';
import { isDesktop } from '@/agent/desktop';
import { MenuBar } from './MenuBar';
import { Toolbar } from './Toolbar';
import { LiveQualityBanner } from './LiveQualityBanner';
import { LiveKickNotice } from './LiveKickNotice';
import { installLiveKick } from '@/state/liveKick';
import { StatusBar } from './StatusBar';
import { Palette } from './Palette';
import { CanvasSlot } from './CanvasSlot';
import { DocTabs } from './DocTabs';
import { HelpDialogs } from './HelpDialogs';
import { ReportProblemDialog } from './ReportProblem';
import { UpdateDialog } from './Updates';
import { CrashPrompt } from './CrashPrompt';
import { crashAsk } from '@/state/crashAsk';
import { WhatsNew } from './WhatsNewDialog';
import { Modal } from './Modal';
import { acceptsFiles, openDroppedFiles } from './dropFiles';
import { Library } from '@/panels/library/Library';
import { Inspector } from '@/panels/inspector/Inspector';
import { Measurements } from '@/panels/measurements/Measurements';
import { Dock } from '@/panels/scope/Dock';
import { Examples } from '@/panels/examples/Examples';
import { AnalysisView } from '@/panels/analysis/AnalysisView';
const SimSetup = lazyComponent(() => import('@/panels/analysis/SimSetup').then(m => m.SimSetup));
const ModuleDialog = lazyComponent(() => import('@/panels/modules/ModuleDialog').then(m => m.ModuleDialog));
const PartWizard = lazyComponent(() => import('@/panels/wizard/PartWizard').then(m => m.PartWizard));
import { ModelDialog, openModelDialog } from '@/panels/model/ModelDialog';
const ImportReport = lazyComponent(() => import('@/panels/import/ImportReport').then(m => m.ImportReport));
const ExportImage = lazyComponent(() => import('@/panels/export/ExportImage').then(m => m.ExportImage));
const ExportFaust = lazyComponent(() => import('@/panels/export/ExportFaust').then(m => m.ExportFaust));
const ReportDialog = lazyComponent(() => import('@/panels/report/ReportDialog').then(m => m.ReportDialog));
const CalcWindow = lazyComponent(() => import('@/calc/CalcWindow').then(m => m.CalcWindow));
// Help > Connect Claude: the hosted web app only (ui/src/web/claude)
const ClaudeConnect = lazyComponent(() => import('@/web/claude/ClaudeConnect').then(m => m.ClaudeConnect));
const CalcPicker = lazyComponent(() => import('@/calc/Picker').then(m => m.Picker));
const ShareDialog = lazyComponent(() => import('@/panels/share/ShareDialog').then(m => m.ShareDialog));
import { loadExamples } from '@/panels/examples/data';
import { installTestHooks, loadStressDoc } from './testHooks';
import { registerTaxonomyHotkeys } from '@/panels/library/taxkeys';
import { openDoc } from './adapters';
import { registerManual } from './manual';
import { GuideFloat } from '@/guide/Host';
import { ReportProgress } from '@/panels/report/ReportProgress';
import { installGuideKeys } from '@/guide/context';
import { HeldKeysNotice } from './HeldKeysNotice';
import { checkHeldAtStart } from './heldKeys';
import { PanelBoundary, setPanelErrorSink } from './ErrorBoundary';
import { pushConsole } from '@/state/ui';

registerCoreCommands();
installGuideKeys();
// the live view's start-up kick for oscillators that sit balanced (as Simulate's)
installLiveKick();
// theme attributes change synchronously, before any canvas redraws
effect(() => { const el = document.documentElement; el.dataset.ground = theme.value; el.dataset.theme = themeId.value; el.dataset.vcolor = voltageColours.value; });
// window / taskbar title: the open file and an unsaved-changes dot (the desktop window follows document.title)
effect(() => { document.title = `${docTitle.value}${docSaved.value ? '' : ' •'} - BetterSPICE`; });
installTestHooks();
registerTaxonomyHotkeys();
registerManual().catch(e => console.warn('Help > User manual not offered', e));
loadStressDoc().catch(e => console.error('stress doc failed', e));
// a panel that threw (shell/ErrorBoundary.tsx): its error in the Console panel too
setPanelErrorSink((panel, msg) => pushConsole('BetterSPICE', `The ${panel} panel stopped after an error: ${msg}`, 'error'));

function Side() {
  return (
    <aside class="side" aria-label="Inspector and measurements">
      <Resizer v="--side-w" edge="left" min={260} max={() => window.innerWidth * 0.45} label="the inspector" />
      <section class="panel insp-panel"><h2>Inspector</h2><PanelBoundary name="inspector" label="The Inspector"><Inspector /></PanelBoundary></section>
      <PanelBoundary name="measurements" label="Measurements"><Measurements /></PanelBoundary>
    </aside>
  );
}

function Center() {
  const m = viewMode.value;
  if (m === 'analysis') return <div class="center-an"><PanelBoundary name="analysis" label="The Analysis view"><AnalysisView /></PanelBoundary></div>;
  return <div class="center-sch"><DocTabs /><LiveQualityBanner /><LiveKickNotice /><CanvasSlot /></div>;
}

export function App() {
  useEffect(() => {
    loadExamples();
    const q = new URLSearchParams(location.search);
    // automated runs (puppeteer: navigator.webdriver, ?e2e=1) reload pages with edits on purpose: no recovery or
    // leave prompt unless ?autosave=1
    // the start-up session (reopen last time's tabs, else one blank sheet) is for real users: automated runs keep the built-in
    // example they were written against unless ?session=1
    const auto = navigator.webdriver || q.has('e2e');
    if (!auto || q.has('autosave') || q.has('session')) installAutosave({ desktop: isDesktop() && !isBrowserMode(), session: !auto || q.has('session') });
    const d = q.get('dialog'); if (d) dialog.value = d as typeof dialog.value;
    const m = q.get('mode'); if (m) viewMode.value = m as typeof viewMode.value;
    const mn = q.get('menu'); if (mn) openMenu.value = mn;
    // dev server only: ?open=<url of a .bsc> opens that circuit (e.g. /@fs/C:/path/to/file.bsc)
    const op = q.get('open');
    if (op && import.meta.env.DEV) fetch(op).then(r => (r.ok ? r.json() : Promise.reject(new Error(`${r.status}`)))).then(d => openDoc(d, op.split('/').pop())).catch(e => console.error(`?open=${op}: ${e}`));
    // retired catalog models and vendor models without a live-view fit are flagged on the part (panels/library/modelNotices)
    const stopNotices = watchModelNotices();
    // vendor subcircuits that name a catalog model get its live-view equivalent (capacitor / inductor / diode fit) when opened
    const stopEquivs = watchEquivs();
    // keys another program holds as a global hotkey (Windows): asked once the window is up, never in its way. Automated
    // runs skip it (their screenshots stay as they were) unless ?heldkeys
    const heldT = isDesktop() && (!auto || q.has('heldkeys')) ? setTimeout(() => void checkHeldAtStart(), 2000) : undefined;
    const stopKeys = installHotkeys(() => dialog.value !== null || openMenu.value !== null, () => !hotkeysEnabled.peek() && dialog.value === null && openMenu.value === null);
    return () => { stopNotices(); stopEquivs(); stopKeys?.(); clearTimeout(heldT); };
  }, []);
  // requests from the editor: double-click a part -> inspector; place a power block -> library section
  // a file that cannot be opened / reloaded / saved: say so at once (the diagnostic alone was only a badge count)
  useEffect(() => {
    let seen = new Set<object>();
    return docDiags.subscribe(list => {
      // and an edit of the user's that was rejected (an AI agent gets its rejection back through the API)
      const now = new Set<object>(list.filter(d => d.code === 'E_FILE' || (d.code === 'E_OP' && d.message.startsWith('Edit rejected (user)'))));
      for (const d of now) if (!seen.has(d)) showToast((d as { message: string }).message, 8000);
      seen = now;
    });
  }, []);
  useEffect(() => uiRequest.subscribe(r => {
    if (!r) return;
    if (r.kind === 'edit') showPane('side');
    if (r.kind === 'edit') requestAnimationFrame(() => document.querySelector<HTMLElement>('.insp-fields input, .insp-fields select')?.focus());
    if (r.kind === 'model' && r.id) openModelDialog(r.id, (r.tab as 'library' | 'quick' | 'advanced') ?? 'library');
    // right-click a part > Calculate: the picker with that part selected (its suggestions first)
    if (r.kind === 'calc') import('@/calc/state').then(m => m.openPicker());
    if (r.kind === 'power-blocks') { showPane('lib'); const s = new Set(openCats.value); s.add('power'); openCats.value = s; }
  }), []);
  useEffect(() => { hotkeysEnabled.value = dialog.value === null && openMenu.value === null; }, [dialog.value, openMenu.value]);

  const m = viewMode.value;
  return (
    <div onDragOver={e => { if (acceptsFiles(e)) { e.preventDefault(); e.dataTransfer!.dropEffect = 'copy'; } }}
      onDrop={e => { if (!acceptsFiles(e)) return; e.preventDefault(); void openDroppedFiles([...(e.dataTransfer?.files ?? [])]); }}
      class={`app m-${m === 'split' && analysisOut.value ? 'schematic' : m}` + (dockOut.value && (m !== 'split' || analysisOut.value) ? ' dock-out' : '') + hiddenPanes.value.map(p => ' hide-' + p).join('')}>
      <MenuBar />
      <Toolbar />
      <PanelBoundary name="library" label="The Library" class="lib"><Library /></PanelBoundary>
      <Center />
      <Side />
      {m === 'split' && !analysisOut.value ? <div class="split-an"><Resizer v="--split-h" edge="top" min={120} max={() => window.innerHeight - 260} label="the split view" /><PanelBoundary name="analysis" label="The Analysis view"><AnalysisView /></PanelBoundary></div> : <PanelBoundary name="dock" label="The scope dock" class="scope"><Dock /></PanelBoundary>}
      <StatusBar />
      <Popouts />
      <GuideFloat />
      {/* Ctrl+F6 says which pane has the keys */}
      <span id="pane-live" class="sr-only" aria-live="polite" />
      {/* Modal: focus in, Tab trapped, Enter = primary action, focus back on close */}
      {dialog.value === 'palette' && <Modal><Palette /></Modal>}
      {dialog.value === 'examples' && <Modal><Examples /></Modal>}
      {dialog.value === 'simsetup' && <Modal><SimSetup /></Modal>}
      {dialog.value === 'wizard' && <Modal><PartWizard /></Modal>}
      {dialog.value === 'module' && <Modal><ModuleDialog /></Modal>}
      {dialog.value === 'model' && <Modal><ModelDialog /></Modal>}
      {dialog.value === 'import' && <Modal><ImportReport /></Modal>}
      {dialog.value === 'export' && <Modal><ExportImage /></Modal>}
      {dialog.value === 'faust' && <Modal><ExportFaust /></Modal>}
      {dialog.value === 'share' && <Modal><ShareDialog /></Modal>}
      {dialog.value === 'report' && <Modal><ReportDialog /></Modal>}
      {(dialog.value === 'about' || dialog.value === 'shortcuts') && <Modal key={dialog.value}><HelpDialogs /></Modal>}
      {dialog.value === 'problem' && <Modal key="problem"><ReportProblemDialog /></Modal>}
      {dialog.value === 'update' && <Modal key="update"><UpdateDialog /></Modal>}
      {dialog.value === 'whatsnew' && <Modal key="whatsnew"><WhatsNew /></Modal>}
      {dialog.value === 'calc' && <Modal key="calc"><CalcWindow /></Modal>}
      {dialog.value === 'calcpick' && <Modal key="calcpick"><CalcPicker /></Modal>}
      {dialog.value === 'claude' && <Modal key="claude"><ClaudeConnect /></Modal>}
      {/* the start after a run that ended without closing: over every other dialog */}
      {crashAsk.value && <Modal key="crash"><CrashPrompt /></Modal>}
      <ReportProgress />
      <PhoneNotice />
      <HeldKeysNotice />
      {busyNote.value && <div class="busy-note" role="status" aria-live="polite" data-busy><i class="busy-spin" aria-hidden="true" />{busyNote.value}</div>}
      {toasts.value.length > 0 && (
        <div class="toasts" role="status" aria-live="polite">
          {toasts.value.map((t, i, a) => (
            <div key={t.id} class={'toast ' + t.kind} title="Click to dismiss" onClick={() => dismissToast(t.id)} onMouseEnter={() => holdToast(t.id, true)} onMouseLeave={() => holdToast(t.id, false)}>
              {/* #toast: the newest message's text (tools/e2e and tools/qa read it) */}
              <span id={i === a.length - 1 ? 'toast' : undefined}>{t.text}</span>
              {t.action && <button class="btn2 sm" onClick={e => { e.stopPropagation(); dismissToast(t.id); t.action!.run(); }}>{t.action.label}</button>}
              {t.link && <a class="btn2 sm toast-link" href={t.link.href} target="_blank" rel="noopener noreferrer" onClick={e => e.stopPropagation()}>{t.link.label}</a>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
