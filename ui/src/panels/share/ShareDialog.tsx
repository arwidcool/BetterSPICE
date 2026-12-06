import { uiText, tr } from '@/locales/language';
// File > Share link: the circuit inside a link to the viewer. Nothing is uploaded: the link is the circuit, compressed.
import { useEffect, useRef, useState } from 'preact/hooks';
import { closeDialog, showToast, logActivity } from '@/state/ui';
import { makeShare, exportInteractiveHtml, TemplateMissing, LINK_MAX, LINK_SHORT, type ShareInfo } from '@/share/share';
import { viewerBaseUrl, DEFAULT_VIEWER_URL } from '@/share/config';
import { normalizeViewerUrl } from '@/share/codec';
import { saveDocJson } from '@/shell/adapters';
import * as C from '@/state/circuit';
import { saveUserFile } from '@/shell/files';
import { IS_WEB_APP } from '@/web/mode';
import { createShortLink, deleteShortLink, shortLinkUrl, ShortLinkError } from '@/web/shortLink';
import { myLinks, rememberLink, forgetLink, type MyLink } from '@/web/myLinks';
import { userModelParts } from '@/web/userModelCards';
import './share.css';

async function copyText(text: string, field: HTMLInputElement | null): Promise<boolean> {
  try { if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; } } catch { /* try the older way */ }
  try { field?.focus(); field?.select(); return document.execCommand('copy'); } catch { return false; }
}

/** File > Export interactive HTML: build the file, offer it for saving, say what happened. */
export async function exportHtmlWithToast() {
  try {
    showToast(uiText("Building the interactive HTML file…"), 1500);
    const r = await exportInteractiveHtml();
    if (!r) return;
    showToast(`Exported ${r.name.split(/[\\/]/).pop()} (${(r.bytes / 1e6).toFixed(1)} MB). Open it in any browser, no install needed.`, 6000, { kind: 'ok' });
    logActivity('user', `Exported interactive HTML ${r.name}`);
  } catch (e) {
    showToast(e instanceof TemplateMissing ? e.message : uiText("Interactive HTML export failed: {1}", (e as Error).message), 9000, { kind: 'error' });
  }
}

// web app: a short link per circuit text, made once (a reopened dialog or a changed address does not spend the daily cap again)
const shortIds = new Map<string, string>();

/** The web app's "Your short links": the links this browser made (web/myLinks.ts), each with Delete. `onGone(id)`: a link
 *  was deleted (or was already gone from the service). */
function MyLinks({ onGone }: { onGone: (id: string) => void }) {
  const [list, setList] = useState<MyLink[]>(() => myLinks());
  const [asking, setAsking] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<Record<string, string>>({});
  // a link made while the dialog is open shows up at once
  useEffect(() => { const t = setInterval(() => setList(l => { const n = myLinks(); return n.length !== l.length || n[0]?.id !== l[0]?.id ? n : l; }), 1000); return () => clearInterval(t); }, []);
  if (!list.length) return null;
  const del = async (l: MyLink) => {
    setBusy(l.id); setAsking(null);
    try {
      const was = await deleteShortLink(l.id, l.key);
      forgetLink(l.id);
      setList(myLinks());
      onGone(l.id);
      showToast(was ? uiText("The short link is deleted. It no longer opens.") : uiText("This short link was already gone from the service."), 5000);
    } catch (e) {
      const msg = e instanceof ShortLinkError ? e.message : String(e);
      setNote(n => ({ ...n, [l.id]: msg }));
    } finally { setBusy(null); }
  };
  const date = (t: number) => new Date(t).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  return (
    <details class="share-mine" data-testid="my-links">
      <summary>{tr("Your short links (")}{list.length})</summary>
      <p class="muted">{tr("Links made in this browser. A deleted link stops opening for everyone who has it. Each link is kept for a year. Clearing this site's data in the browser forgets the list, and the links then stay until they expire.")}</p>
      <ul>
        {list.map(l => (
          <li key={l.id} data-link={l.id}>
            <span class="share-mine-t" title={shortLinkUrl(location.origin, l.id)}><b>{l.title || uiText("circuit")}</b> <span class="muted">{shortLinkUrl(location.origin, l.id).replace(/^https?:\/\//, '')} · {date(l.created)}</span></span>
            {asking === l.id
              ? <span class="share-mine-ask">{tr("Delete it for everyone?")} <button class="btn2 sm danger" data-testid="link-delete-yes" disabled={busy === l.id} onClick={() => { void del(l); }}>{tr("Delete")}</button><button class="btn2 sm" onClick={() => setAsking(null)}>{tr("Keep")}</button></span>
              : <button class="btn2 sm" data-testid="link-delete" disabled={busy === l.id} onClick={() => setAsking(l.id)}>{busy === l.id ? uiText("Deleting…") : uiText("Delete")}</button>}
            {note[l.id] && <p class="share-note bad">{note[l.id]}</p>}
          </li>
        ))}
      </ul>
    </details>
  );
}

export function ShareDialog() {
  const [info, setInfo] = useState<ShareInfo | null>(null);
  const [err, setErr] = useState('');
  // the web app opens links in its own full editor; the desktop app and the plain browser build use the viewer address
  const [base, setBase] = useState(IS_WEB_APP ? location.origin + '/' : viewerBaseUrl());
  // web app: the short link (null while it is made, '' when it could not be, with the reason in shortErr) and the choice of the long one
  const [short, setShort] = useState<string | null>(null);
  const [shortErr, setShortErr] = useState('');
  const [useLong, setUseLong] = useState(false);
  // web app: the short link shown here was deleted (Your short links)
  const [gone, setGone] = useState(false);
  const [copied, setCopied] = useState<boolean | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const first = useRef(true);
  useEffect(() => {
    let live = true;
    makeShare(base).then(i => {
      if (!live) return;
      setInfo(i); setErr('');
      // the first time: copy at once, as the command promises
      if (IS_WEB_APP) {
        const known = shortIds.get(i.payload);
        const done = (url: string, link: string) => {
          if (!live) return;
          setShort(url);
          if (first.current && (url || i.size !== 'toobig')) { first.current = false; copyText(url || link, field.current).then(ok => { if (live) setCopied(ok); }); }
        };
        if (known) done(shortLinkUrl(location.origin, known), i.link);
        else createShortLink(i.payload).then(({ id, key }) => {
          shortIds.set(i.payload, id);
          // its delete key, for "Your short links" (an older service gives none: that link cannot be deleted from here)
          if (key) rememberLink({ id, key, title: i.doc.name || C.exportBase(i.doc), created: Date.now() });
          done(shortLinkUrl(location.origin, id), i.link);
        })
          .catch(e => { if (live) setShortErr((e as Error).message); done('', i.link); });
        return;
      }
      if (first.current && i.size !== 'toobig') { first.current = false; copyText(i.link, field.current).then(ok => { if (live) setCopied(ok); }); }
    }).catch(e => { if (live) setErr((e as Error).message || String(e)); });
    return () => { live = false; };
  }, [base]);
  const setBaseUrl = (v: string) => {
    const t = normalizeViewerUrl(v);
    try { if (t && t !== DEFAULT_VIEWER_URL) localStorage.setItem('bs.viewerUrl', t); else localStorage.removeItem('bs.viewerUrl'); } catch { /* session only */ }
    setCopied(null);
    setBase(t || DEFAULT_VIEWER_URL);
  };
  const saveBsc = async () => {
    const p = await saveUserFile(C.exportBase(info?.doc) + '.bsc', saveDocJson(), { name: 'BetterSPICE circuit', extensions: ['bsc'] });
    if (p) showToast(uiText("Saved {1}", p.split(/[\\/]/).pop()));
  };
  const n = (v: number) => v.toLocaleString('en-US');
  const custom = base !== DEFAULT_VIEWER_URL;
  const miss = info?.missing ?? [];
  // what the link row shows: in the web app the short link, else (no service, or the long one asked for) the circuit-in-the-link
  const webShort = IS_WEB_APP && !!short && !useLong;
  const shownLink = webShort ? short! : info?.link ?? '';
  const waiting = IS_WEB_APP && !!info && short === null;
  const canShow = !!info && !waiting && (webShort || info.size !== 'toobig');
  return (
    <div class="backdrop" onMouseDown={e => { if (e.target === e.currentTarget) closeDialog(); }}>
      <div class="dlg share" role="dialog" aria-label={tr("Share link")}>
        <div class="dlg-h"><h2>{tr("Share link")}</h2><span class="x">{uiText("Esc to close")}</span></div>
        <div class="share-b">
          {IS_WEB_APP
            ? <p>{tr("Anyone who opens the link sees this circuit running in the full app.")} {webShort ? uiText("A short link keeps a copy of the circuit on the BetterSPICE server so the link stays short. Anyone who has the link can open it.") : uiText("Nothing is uploaded: the circuit is inside the link.")}</p>
            : <p>{tr("Anyone who opens the link sees this circuit running in their browser, with sliders. Nothing is uploaded: the circuit is inside the link.")}</p>}
          {waiting && <p class="muted">{tr("Making the short link…")}</p>}
          {IS_WEB_APP && short === '' && !gone && <p class="share-note">{tr("The short link could not be made:")} {shortErr} {tr("This is the long link instead: the circuit is inside it and nothing is uploaded.")}</p>}
          {IS_WEB_APP && gone && <p class="share-note">{tr("The short link is deleted. This is the long link instead: the circuit is inside it and nothing is uploaded.")}</p>}
          {err && <p class="share-note bad">{tr("The link could not be made:")} {err}</p>}
          {canShow && info && <>
            <label for="share-link">{tr("Link")}</label>
            <div class="share-row">
              <input id="share-link" ref={field} readOnly value={shownLink} onFocus={e => (e.currentTarget as HTMLInputElement).select()} />
              <button class="btn2 pri" onClick={async () => { const ok = await copyText(shownLink, field.current); setCopied(ok); showToast(ok ? 'Link copied' : 'Copy failed: select the link and press Ctrl+C'); }}>{tr("Copy link")}</button>
            </div>
            <p class="muted" id="share-state">{copied === true ? uiText("Copied to the clipboard.") + " " : copied === false ? 'Could not copy by itself: select the link and press Ctrl+C. ' : ''}{n(shownLink.length)} {tr("characters")}{webShort || info.compressed ? '' : uiText(", not compressed (this window cannot compress)")}.</p>
            {!webShort && info.size === 'long' && <p class="share-note">{tr("This link is longer than")} {n(LINK_SHORT)} {tr("characters. Some chat apps and forums cut long links. If the reader sees an error, send the interactive HTML file instead.")}</p>}
          </>}
          {info && !waiting && !webShort && info.size === 'toobig' && <>
            <p class="share-note bad">{tr("This circuit is too big for a link: it needs")} {n(info.length)} {tr("characters and the limit is")} {n(LINK_MAX)}{uiText(". Two other ways to share it:")}</p>
            <p><b>{uiText("Interactive HTML")}</b>{uiText(": one file anyone can open in a browser. Attach it to a post or an email.")}</p>
            <p><b>{uiText("The .bsc file")}</b>{uiText(": the viewer opens it with Open file, and the full app opens it too. Put it on any web host and a link of the form viewer-address#u=file-address opens it in the viewer.")}</p>
          </>}
          {info?.vendor && info.vendor.names.length > 0 && <p class="share-note">{info.vendor.names.length} {tr("part")}{info.vendor.names.length === 1 ? '' : 's'} {tr("use vendor models the viewer does not carry (")}{info.vendor.names.slice(0, 4).join(', ')}{info.vendor.names.length > 4 ? ', …' : ''}{uiText("). In the viewer they run as generic devices, or not at all, so results near them are approximate.")}</p>}
          {IS_WEB_APP && userModelParts(C.doc.peek().parts).length > 0 && <p class="share-note" data-share-user-models>{userModelParts(C.doc.peek().parts).length} {tr("part")}{userModelParts(C.doc.peek().parts).length === 1 ? '' : 's'} {tr("came from your own model files. Their parameter values are in the link, so whoever opens it can read them. The model files themselves are not in the link.")}</p>}
          {miss.length > 0 && <p class="share-note bad">{miss.length === 1 ? uiText("The sheet") : uiText("These sheets")} {miss.slice(0, 3).join(', ')} {miss.length === 1 ? uiText("is a file that was never opened") : uiText("are files that were never opened")}{uiText(", so the link does not hold") + " "}{miss.length === 1 ? uiText("it") : uiText("them")}{uiText(". Open") + " "}{miss.length === 1 ? uiText("it") : uiText("them")} {tr("first.")}</p>}
          {webShort && <p class="muted">{tr("Prefer that nothing is uploaded?")} <button class="btn2 sm" onClick={() => { setUseLong(true); setCopied(null); }}>{tr("Use the long link")}</button></p>}
          {IS_WEB_APP && <MyLinks onGone={id => {
            for (const [p, v] of shortIds) if (v === id) shortIds.delete(p);
            if (short && short.endsWith('/s/' + id)) { setShort(''); setGone(true); setCopied(null); }
          }} />}
          {IS_WEB_APP && useLong && !gone && <p class="muted"><button class="btn2 sm" onClick={() => { setUseLong(false); setCopied(null); }}>{tr("Use the short link")}</button></p>}
          {!IS_WEB_APP && <><label for="share-base">{tr("Viewer address")}</label>
          <div class="share-row">
            <input id="share-base" defaultValue={custom ? base : ''} placeholder={DEFAULT_VIEWER_URL} spellcheck={false} onKeyDown={e => { if (e.key !== 'Escape') e.stopPropagation(); if (e.key === 'Enter') { e.preventDefault(); setBaseUrl((e.currentTarget as HTMLInputElement).value); } }} onBlur={e => { const v = (e.currentTarget as HTMLInputElement).value; if (normalizeViewerUrl(v) !== (custom ? base : '')) setBaseUrl(v); }} />
          </div>
          <p class="muted">{tr("Empty means the viewer on bspicesim.com. To use your own copy, type where it is hosted (the ui/dist-viewer folder on any static web host). The links made here start with this address.")}</p></>}
        </div>
        <div class="dlg-f">
          <button class="btn2" onClick={saveBsc}>{tr("Save .bsc")}</button>
          <button class="btn2" onClick={() => { closeDialog(); void exportHtmlWithToast(); }} title={tr("One .html file with the viewer and the circuit inside")}>{tr("Export interactive HTML")}</button>
          <span class="grow" /><button class="btn2" onClick={closeDialog}>{tr("Close")}</button>
        </div>
      </div>
    </div>
  );
}
