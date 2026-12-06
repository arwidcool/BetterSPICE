import { uiText, tr } from '@/locales/language';
// "What's new" after an update (whatsnew.ts has the notes): once on the first start after the version changed, closable,
// and from Help > What's new. The version is the desktop app's own (app_info) or, in the browser, the UI's package.
import { effect } from '@preact/signals';
import { dialog, openDialog, closeDialog, freshView } from '@/state/ui';
import { appInfo } from '@/agent/desktop-shell';
import { isDesktop } from '@/agent/desktop';
import { register } from './commands';
import { Wordmark } from './icons';
import { WHATS_NEW, notesFor, plainVersion, toShowAtStart, type Release } from './whatsnew';
import { version as uiVersion } from '../../package.json';
import './whatsnew.css';

const SEEN_KEY = 'bs.whatsnew.seen';
const automated = typeof navigator !== 'undefined' && (navigator.webdriver || (typeof location !== 'undefined' && /[?&]e2e/.test(location.search)));
/** `?whatsnew` in the address: show it at this start even in an automated run (for tests); `?whatsnew=0.4.0` also
 *  takes that as the running version. */
const forcedArg = typeof location !== 'undefined' ? /[?&]whatsnew(?:=([^&]*))?/.exec(location.search) : null;
const forced = !!forcedArg;

let shown: Release | null = null;

/** The running version: the desktop app's (once app_info answered), else the UI package's. */
function currentVersion(): string | null {
  if (forcedArg?.[1] && plainVersion(decodeURIComponent(forcedArg[1]))) return plainVersion(decodeURIComponent(forcedArg[1]));
  if (isDesktop()) return appInfo.value.mode === 'desktop' ? plainVersion(appInfo.value.version) || null : null;
  return plainVersion(uiVersion) || null;
}

/** Help > What's new: the notes of this version, else the newest there are. */
export function openWhatsNew() {
  shown = notesFor(currentVersion() ?? '') ?? WHATS_NEW[0] ?? null;
  if (shown) openDialog('whatsnew');
}

let started = false;
/** Once per start: show the notes when the version changed since the last start, and remember this version. */
export function startWhatsNew() {
  if (started) return;
  started = true;
  let done = false;
  const stop = effect(() => {
    const v = currentVersion();
    if (!v || done) return; // the desktop app has not said its version yet
    done = true;
    queueMicrotask(() => stop());
    let seen: string | null = null;
    try { seen = localStorage.getItem(SEEN_KEY); } catch { /* storage blocked: shown every start, like a first one */ }
    // a new install (no view settings saved before this start) has nothing to compare with: it only remembers the version
    const notes = (automated || (freshView && seen === null)) && !forced ? null : toShowAtStart(forced ? null : seen, v);
    const remember = () => { if (!automated || forced) { try { localStorage.setItem(SEEN_KEY, v); } catch { /* as above */ } } };
    if (!notes) { remember(); return; }
    // after the window has settled, and never over another dialog: it waits for that one to close (up to a minute)
    let tries = 0;
    const show = () => {
      if (dialog.peek() !== null) { if (++tries < 30) setTimeout(show, 2000); return; }
      shown = notes;
      remember();
      openDialog('whatsnew');
    };
    setTimeout(show, 1200);
  });
}
startWhatsNew();

register('help.whatsnew', "What's new", undefined, openWhatsNew, "Help/What's new", { group: 1, after: 'help.patch' });

export function WhatsNew() {
  if (dialog.value !== 'whatsnew') return null;
  const r = shown ?? WHATS_NEW[0];
  if (!r) return null;
  return (
    <div class="backdrop" onMouseDown={e => { if (e.target === e.currentTarget) closeDialog(); }}>
      <div class="dlg whatsnew" role="dialog" aria-label={`What's new in BetterSPICE ${r.version}`} data-testid="whatsnew">
        <div class="wn-h">
          <Wordmark height={18} />
          <span class="wn-ver">{r.version}</span>
          <span class="x">{uiText("Esc to close")}</span>
        </div>
        <h2 class="wn-title">{tr("What's new")}</h2>
        <ul class="wn-list">
          {r.items.map(it => <li key={it.title}><b>{it.title}</b><span>{it.text}</span></li>)}
        </ul>
        <div class="dlg-f">
          <span>Help &gt; What's new shows this again.</span>
          <span class="grow" />
          <button class="btn2 pri" data-testid="whatsnew-close" onClick={closeDialog}>{tr("Close")}</button>
        </div>
      </div>
    </div>
  );
}
