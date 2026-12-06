import { APP_NAME } from '@/appName';
import { uiText, tr } from '@/locales/language';
// Keyboard shortcuts and About dialogs.
import { dialog, closeDialog } from '@/state/ui';
import { commandsVersion } from './commands';
import { Shortcuts } from './KeyBindings';
import { appInfo } from '@/agent/desktop-shell';
import { openWebsite, WEBSITE_NAME } from './website';
import { IS_WEB_APP } from '@/web/mode';

export function HelpDialogs() {
  commandsVersion.value;
  if (dialog.value === 'about') {
    return (
      <div class="backdrop" onMouseDown={e => { if (e.target === e.currentTarget) closeDialog(); }}>
        <div class="dlg about" role="dialog" aria-label={APP_NAME}>
          <div class="dlg-h"><h2>{APP_NAME}</h2><span class="x">{uiText("Esc to close")}</span></div>
          <div class="about-b">
            <p>A live circuit simulator with a real MNA engine, accurate SPICE runs through ngspice, a part standard you can fill from a datasheet, and an AI agent that works in the same view you do.</p>
            <p class="about-web">{tr("Website:")} <a href="https://bspicesim.com" onClick={e => { e.preventDefault(); void openWebsite(); }}>{WEBSITE_NAME}</a>{tr(", with the live demo, the online manual and the calculators.")}</p>
            {IS_WEB_APP && <p class="about-web">{tr("This is the web app: it holds only the open-licensed part of the model library and no encrypted models.")} <a href="/notices.html" target="_blank" rel="noopener" data-about-notices>{tr("Licences and notices")}</a></p>}
            <AboutVersions />
          </div>
          <div class="dlg-f"><span class="grow" /><button class="btn2 pri" onClick={closeDialog}>{tr("Close")}</button></div>
        </div>
      </div>
    );
  }
  if (dialog.value !== 'shortcuts') return null;
  return <Shortcuts />;
}

/** Versions of the app, engines and runtime (desktop: from the Tauri `app_info` command, AG14). */
function AboutVersions() {
  const v = appInfo.value;
  const rows: [string, string | undefined][] = [
    ['Version', `${v.version}${v.mode === 'browser' ? ' (browser)' : ''}`],
    ['Engine', v.engine],
    ['ngspice', v.ngspice],
    ['WebView2', v.webview],
    ['Tauri', v.tauri],
    ['System', v.os],
    ['Settings and parts', v.configDir],
  ];
  return (
    <table class="about-v muted" style={{ fontSize: '12px', borderCollapse: 'collapse', marginTop: '8px' }}>
      <tbody>{rows.filter(r => r[1]).map(([k, val]) => <tr key={k}><td style={{ paddingRight: '14px', whiteSpace: 'nowrap' }}>{k}</td><td style={{ userSelect: 'text', wordBreak: 'break-all' }}>{val}</td></tr>)}</tbody>
    </table>
  );
}
