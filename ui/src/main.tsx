import { tr } from '@/locales/language';
// BetterSPICE UI entry. The shell (ui/src/shell) owns layout; the editor (ui/src/editor) owns the canvas.
// first: in browser mode the page reaches the app through the local server (before any module asks isDesktop())
import './shell/browserMode';
import { render } from 'preact';
import { effect } from '@preact/signals';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { language } from './locales/language';
import './styles/tokens.css';
import { App } from './shell/App';
import { PanelBoundary } from './shell/ErrorBoundary';
import './agent/bridge'; // AI control API bridge (AG2): lets agents drive this UI
import { startOverstress } from './state/overstress'; // standing overstress warnings from the live readings
import { IS_WEB_APP } from './web/mode';
import { installTutorial } from './tutorial'; // Help > Quick intro / Full tour and the first-open welcome
import './tutorial/tutorial.css';

// No browser / WebView2 context menu (the white "Back, Reload, Inspect" popup): the app has its own menus. On Windows
// contextmenu fires after mouseup, by which time our menu may already be under the cursor, so this must be global.
// Text fields keep the native menu for cut / copy / paste.
document.addEventListener('contextmenu', e => {
  const t = e.target as HTMLElement | null;
  if (t && (t.closest('input, textarea, [contenteditable="true"]') && !(t as HTMLInputElement).type?.match(/^(range|checkbox|radio|button)$/))) return;
  e.preventDefault();
}, true);

if (isTauri()) effect(() => {
  void invoke('set_ui_locale', { language: language.value }).catch(console.warn);
});
startOverstress();
// the whole window in an error boundary too (shell/ErrorBoundary.tsx): a throw outside every panel's own boundary
render(<PanelBoundary name="window" label={tr("The window")} class="panel-error-window"><App /></PanelBoundary>, document.getElementById('app')!);
// the startup splash (index.html) fades once the first frame of the UI is drawn
requestAnimationFrame(() => requestAnimationFrame(() => {
  const sp = document.getElementById('splash');
  if (!sp) return;
  sp.style.opacity = '0';
  setTimeout(() => sp.remove(), 320);
}));
installTutorial();
// the hosted web app only (npm run build:web): opens share links, tells an open tab about a new build. Never imported elsewhere.
if (IS_WEB_APP) {
  void import('./web/updateNotice').then(m => m.startUpdateWatch());
  void import('./web/openLink').then(m => m.startOpenLinks());
  void import('./web/files').then(m => m.startWebFiles());
  void import('./web/userModelsStart').then(m => m.startUserModels());
}
