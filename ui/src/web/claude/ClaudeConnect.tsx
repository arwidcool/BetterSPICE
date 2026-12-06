import { uiText, tr } from '@/locales/language';
// Help > Connect Claude (web app only): the connector address to paste into Claude, the pairing code, and the
// "Claude wants to control this circuit: Allow or Deny" question. See ./link.ts and web/claude.js.
import { useEffect, useState } from 'preact/hooks';
import { closeDialog, showToast } from '@/state/ui';
import { link, startPairing, answerClaim, disconnect, connectorUrl, claudeCodeCommand } from './link';
import '@/panels/share/share.css';
import './claude.css';

async function copyText(text: string): Promise<boolean> {
  try { if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; } } catch { /* nothing to try */ }
  return false;
}
function CopyRow({ label, text }: { label: string; text: string }) {
  return <>
    <label>{label}</label>
    <div class="share-row">
      <input readOnly value={text} onFocus={e => (e.currentTarget as HTMLInputElement).select()} aria-label={label} />
      <button class="btn2" onClick={async () => showToast((await copyText(text)) ? 'Copied' : 'Copy failed: select the text and press Ctrl+C')}>{tr("Copy")}</button>
    </div>
  </>;
}

/** Seconds left of the pairing code. */
function useLeft(since: number, ttl: number, on: boolean) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { if (!on) return; const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, [on]);
  // `now` is from the last tick, which can be before `since` (a new code): never more than the code's own time (10:01 showed)
  return Math.max(0, Math.min(ttl, Math.round(ttl - (now - since) / 1000)));
}

export function ClaudeConnect() {
  const s = link.value;
  const left = useLeft(s.since, s.ttl, s.phase === 'waiting');
  return (
    <div class="backdrop" onMouseDown={e => { if (e.target === e.currentTarget && s.phase !== 'asking') closeDialog(); }}>
      <div class="dlg share claude-dlg" role="dialog" aria-label={tr("Connect Claude")} data-answer-required={s.phase === 'asking' ? '' : undefined}>
        <div class="dlg-h"><h2>{tr("Connect Claude")}</h2><span class="x">{s.phase === 'asking' ? '' : uiText("Esc to close")}</span></div>
        <div class="share-b">
          {s.phase === 'asking' && <>
            <p class="claude-ask"><b>{tr("Claude wants to control this circuit.")}</b></p>
            {s.mismatch && <p class="claude-warn" role="alert" data-claude-mismatch>{tr("This request comes from a different network or country than this tab. Deny it unless you know it is you.")}</p>}
            <p>{tr("The request comes from")} {s.from}{uiText(". If you allow it, Claude can read and change the open circuit and your saved parts and symbols, and run simulations. Every change shows in the Activity panel as made by Claude, and you can undo it. You can disconnect at any time.")}</p>
            <p class="muted">{uiText("Press Deny if you did not start this in Claude.")}</p>
          </>}
          {s.phase === 'allowed' && <p>{tr("Allowed. Claude is finishing the connection.")}</p>}
          {s.phase === 'live' && <>
            <p><b>{tr("Claude is connected.")}</b> {tr("It has made")} {s.calls} {tr("tool call")}{s.calls === 1 ? '' : 's'}{s.last ? uiText(", the last one {1}", s.last) : ''}.</p>
            <p class="muted">{uiText("The connection ends when you press Disconnect, when you close or reload this tab, or after 30 minutes without a call.")}</p>
          </>}
          {(s.phase === 'off' || s.phase === 'connecting' || s.phase === 'waiting' || s.phase === 'ended') && <>
            <p>{tr("Let Claude draw and simulate in this tab, with nothing to install. Anyone with Claude can do it: the Claude apps on the web or desktop, or Claude Code.")}</p>
            <p class="claude-step"><b>1.</b>{" " + uiText("In Claude, add a custom connector (Customize, Connectors, Add custom connector) with this address.")}</p>
            <CopyRow label={tr("Connector address")} text={connectorUrl()} />
            <p class="muted">{uiText("In Claude Code, run this once instead.")}</p>
            <CopyRow label={tr("Claude Code command")} text={claudeCodeCommand()} />
            <p class="claude-step"><b>2.</b>{" " + uiText("Get a pairing code here, then connect in Claude. Claude opens a page that asks for the code.")}</p>
            {s.phase === 'off' && <p><button class="btn2 pri" onClick={startPairing}>{tr("Get a pairing code")}</button></p>}
            {s.phase === 'connecting' && <p class="muted">{tr("Getting a code…")}</p>}
            {s.phase === 'waiting' && <>
              <div class="claude-code" aria-label={tr("Pairing code")} data-claude-code>{s.code}</div>
              <p class="muted">{left > 0 ? uiText("The code works once and expires in {1}:{2}.", Math.floor(left / 60), String(left % 60).padStart(2, '0')) : uiText("The code has expired. Press Disconnect and get a new one.")}</p>
              <p class="claude-step"><b>3.</b>{" " + uiText("Press Allow in this window when Claude asks.")}</p>
            </>}
            {s.phase === 'ended' && <>
              <p class="share-note">{s.reason}</p>
              <p><button class="btn2 pri" onClick={startPairing}>{tr("Get a new pairing code")}</button></p>
            </>}
          </>}
        </div>
        <div class="dlg-f">
          {s.phase === 'asking' && <><button class="btn2 pri" data-claude-allow onClick={() => answerClaim(true)}>{tr("Allow")}</button><button class="btn2" data-claude-deny autoFocus={s.mismatch} onClick={() => answerClaim(false)}>{tr("Deny")}</button></>}
          {(s.phase === 'live' || s.phase === 'waiting' || s.phase === 'allowed') && <button class="btn2" data-claude-disconnect onClick={disconnect}>{tr("Disconnect")}</button>}
          <span class="grow" />
          {s.phase !== 'asking' && <button class="btn2" onClick={closeDialog}>{tr("Close")}</button>}
        </div>
      </div>
    </div>
  );
}
