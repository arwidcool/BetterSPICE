import { uiText } from '@/locales/language';
// Help > User manual (QL-10): the PDF manual (docs/manual/BetterSPICE-User-Manual.pdf). The desktop app opens it in the
// system's PDF viewer (installed next to the app, or found in the repository); a browser opens it when the server
// serves it. Where there is no manual the item is not offered.
import { register } from './commands';
import { showToast } from '@/state/ui';
import * as D from '@/agent/desktop';
import { IS_WEB_APP } from '@/web/mode';

const FILE = 'BetterSPICE-User-Manual.pdf';

function add(run: () => void) {
  register('help.manual', IS_WEB_APP ? 'User manual' : 'User manual (PDF)', undefined, run, 'Help/User manual', { group: 0 });
}

export async function registerManual() {
  if (D.isDesktop()) {
    const { invoke } = await import('@tauri-apps/api/core');
    const p = await invoke<string | null>('manual_path').catch(() => null);
    if (p) add(() => { invoke<string>('open_manual').catch(e => showToast(uiText("Cannot open the manual: {1}", e), 8000, { kind: 'error' })); });
    return;
  }
  // the hosted web app: the manual is the HTML manual on the website (the PDF is too big for the host)
  if (IS_WEB_APP) { add(() => { window.open('https://bspicesim.com/manual/', '_blank', 'noopener'); }); return; }
  // browser: only a manual the server really has (a dev server or a static host without it answers with the app page)
  const base = (import.meta.env.BASE_URL || '/').replace(/\/?$/, '/');
  for (const url of [`${base}manual/${FILE}`, `${base}docs/manual/${FILE}`]) {
    try {
      const r = await fetch(url, { method: 'HEAD' });
      if (r.ok && (r.headers.get('content-type') ?? '').includes('pdf')) { add(() => { window.open(url, '_blank', 'noopener'); }); return; }
    } catch { /* not served */ }
  }
}
