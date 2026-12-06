import { uiText, tr } from '@/locales/language';
// Help > Report a problem: the user writes what happened, sees every field Send would send (the description, version,
// system, the diagnostics text, and the circuit file, picture and contact address only when ticked: each is off when the
// dialog opens), and presses Send. Nothing is sent by opening the dialog or by ticking a box: only Send sends, once.
// Copy and Open the issue page stay as the ways that send nothing (the result line offers Copy when Send fails).
// The desktop app sends from its own process (Tauri command send_report, crates/bs-update/src/bugreport.rs); the web
// app with fetch to the report Worker (web/report/worker.js). docs/PRIVACY.md says what is sent and where.
import { signal } from '@preact/signals';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { closeDialog, showToast } from '@/state/ui';
import * as C from '@/state/circuit';
import { isDesktop, tauriInvoke } from '@/agent/desktop';
import { isBrowserMode } from '@/shell/browserMode';
import { buildDiagnostics, collectFacts, issueQuery, partList, plainIssueUrl, type DiagFacts } from './diagnostics';
import { LIMITS, readAnswer, reportBody, reportPreview, reportProblem, reportUrl, sendWithFetch, type Picture, type SendResult } from './reportSend';

const facts = signal<DiagFacts | null>(null);

/** The open circuit as its file text (sheets embedded) and a file name for it. */
function circuitFile(): { name: string; text: string } {
  const path = C.filePath.peek();
  const base = path ? path.split(/[\\/]/).pop() || 'circuit.bsc' : `${(C.root.peek().name || 'circuit').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 80)}.bsc`;
  return { name: /\.bsc$/i.test(base) ? base : base + '.bsc', text: C.serialize(C.root.peek(), true) };
}

/** A picture of the schematic as the user sees it, made small enough to send (PNG, else a smaller PNG, else JPEG). */
async function schematicPicture(): Promise<Picture | null> {
  const { viewCanvas } = await import('../editor/export');
  const v = viewCanvas();
  if (!v || v.width < 16 || v.height < 16) return null;
  const strip = (u: string) => u.slice(u.indexOf(',') + 1);
  let c: HTMLCanvasElement = v;
  for (let i = 0; i < 4; i++) {
    const png = strip(c.toDataURL('image/png'));
    if (png.length <= LIMITS.screenshot) return { type: 'image/png', data: png, width: c.width, height: c.height };
    const jpg = strip(c.toDataURL('image/jpeg', 0.85));
    if (jpg.length <= LIMITS.screenshot) return { type: 'image/jpeg', data: jpg, width: c.width, height: c.height };
    const s = document.createElement('canvas');
    s.width = Math.max(1, Math.round(c.width * 0.7)); s.height = Math.max(1, Math.round(c.height * 0.7));
    s.getContext('2d')!.drawImage(c, 0, 0, s.width, s.height);
    c = s;
  }
  return null;
}

async function send(body: ReturnType<typeof reportBody>): Promise<SendResult> {
  if (isDesktop() && !isBrowserMode()) {
    try {
      const r = await tauriInvoke<{ status: number; answer: string }>('send_report', { body: JSON.stringify(body) });
      return readAnswer(r.status, r.answer);
    } catch (e) {
      return { ok: false, message: String((e as Error)?.message ?? e) };
    }
  }
  let stored: string | null = null;
  try { stored = localStorage.getItem('bs.reportUrl'); } catch { /* no storage */ }
  return sendWithFetch(reportUrl(stored), body);
}

export function ReportProblemDialog() {
  const [description, setDescription] = useState('');
  const [withParts, setWithParts] = useState(false);
  const [withLog, setWithLog] = useState(true);
  const [withCircuit, setWithCircuit] = useState(false);
  const [withShot, setWithShot] = useState(false);
  const [withContact, setWithContact] = useState(false);
  const [contact, setContact] = useState('');
  const [shot, setShot] = useState<Picture | null>(null);
  const [shotNote, setShotNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SendResult | null>(null);
  useEffect(() => { facts.value = null; void collectFacts().then(f => { facts.value = f; }); }, []);
  // the picture is made when the box is ticked, so the one shown is the one sent
  useEffect(() => {
    if (!withShot) { setShot(null); setShotNote(''); return; }
    void schematicPicture().then(p => { setShot(p); setShotNote(p ? '' : 'No schematic is on screen to take a picture of. Switch to the schematic and tick it again.'); });
  }, [withShot]);
  const f = facts.value;
  const diagnostics = f ? buildDiagnostics(f, { withParts, withLog, partsText: withParts ? partList(C.root.peek() as never) : '' }) : 'Collecting…';
  const circuit = useMemo(() => (withCircuit ? circuitFile() : null), [withCircuit]);
  const body = reportBody({ description, version: f?.version ?? '', build: f?.build ?? '', os: f?.os ?? '', diagnostics, contact: withContact ? contact : null, circuit, screenshot: withShot ? shot : null });
  const preview = reportPreview(body, shot);
  const problem = !f ? 'Collecting the diagnostics…' : reportProblem(body);
  const sent = result?.ok === true;
  // the issue page gets what the user wrote and the diagnostics
  const issueText = [body.description, '', diagnostics].join('\n');
  const query = f ? issueQuery(issueText) : null;
  const url = query === null ? null : `${plainIssueUrl()}?${query}`;

  async function copy(quiet = false): Promise<boolean> {
    try { await navigator.clipboard.writeText(preview); if (!quiet) showToast(uiText("The report text is copied. Nothing was sent.")); return true; }
    catch { showToast(uiText("The clipboard is not available here: select the text in the box and copy it by hand."), 6000); return false; }
  }
  async function open() {
    if (!f) return;
    if (query === null) await copy(true);
    try {
      if (isDesktop() && !isBrowserMode()) await tauriInvoke('open_issue_page', { query: query ?? '' });
      else window.open(url ?? plainIssueUrl(), '_blank', 'noopener');
      showToast(url ? uiText("The issue page opens in your browser with the text filled in. You press Submit there.") : uiText("The text is too long for the address, so it is copied: paste it into the issue page."), 7000);
    } catch {
      await copy(true);
      showToast(uiText("Could not open the browser. The text is copied: paste it at {1}.", plainIssueUrl()), 9000);
    }
  }
  async function doSend() {
    if (problem || busy || sent) return;
    setBusy(true); setResult(null);
    const r = await send(body);
    setBusy(false); setResult(r);
  }
  const check = (label: string, on: boolean, set: (v: boolean) => void, testid: string, disabled = false) => (
    <label class="update-auto"><input type="checkbox" checked={on} disabled={disabled || sent} data-testid={testid} onChange={e => set((e.currentTarget as HTMLInputElement).checked)} /> {label}</label>
  );
  const parts = C.root.peek().parts.length;
  return (
    <div class="backdrop" onMouseDown={e => { if (e.target === e.currentTarget) closeDialog(); }}>
      <div class="dlg report-problem" role="dialog" aria-label={tr("Report a problem")}>
        <div class="dlg-h"><h2>{tr("Report a problem")}</h2><span class="x">{uiText("Esc to close")}</span></div>
        <div class="about-b">
          <p class="muted">{uiText("Write what happened. The box below shows everything Send sends to the developer. Nothing is sent until you press Send.")}</p>
          <textarea class="rp-desc" rows={4} value={description} maxLength={LIMITS.description} disabled={sent} data-testid="rp-desc" aria-label={tr("What happened")}
            placeholder={tr("What did you do, what did you expect, and what happened instead?")} onInput={e => setDescription((e.currentTarget as HTMLTextAreaElement).value)} />
          <div class="rp-opts">
            {check(`Attach the open circuit file${parts ? ` (${parts} part${parts === 1 ? '' : 's'})` : ''}`, withCircuit, setWithCircuit, 'rp-circuit')}
            {check('Attach a picture of the schematic', withShot, setWithShot, 'rp-shot')}
            {check("Add the open circuit's part list (names, kinds and values, no wires)", withParts, setWithParts, 'diag-parts')}
            {isDesktop() && check('Add the last lines of the log', withLog, setWithLog, 'rp-log')}
            {check('Add an address so the developer can answer', withContact, setWithContact, 'rp-contact-on')}
            {withContact && <input class="rp-contact" type="text" value={contact} maxLength={LIMITS.contact} disabled={sent} data-testid="rp-contact" aria-label={tr("Contact address")}
              placeholder={tr("Email address or GitHub name")} onInput={e => setContact((e.currentTarget as HTMLInputElement).value)} />}
          </div>
          <p class="muted rp-label">{tr("This is what will be sent")}</p>
          <textarea class="rp-text" readOnly rows={10} value={preview} aria-label={tr("What will be sent")} data-testid="diag-text" onFocus={e => (e.currentTarget as HTMLTextAreaElement).select()} />
          {withShot && shot && <img class="rp-shot" src={`data:${shot.type};base64,${shot.data}`} alt={tr("The picture that will be sent")} data-testid="rp-shot-img" />}
          {withShot && shotNote && <p class="muted">{shotNote}</p>}
          {circuit && <details class="rp-circuit"><summary>{tr("Show the circuit file that will be sent (")}{circuit.name})</summary><pre>{circuit.text.length > 200000 ? circuit.text.slice(0, 200000) + '\n…' : circuit.text}</pre></details>}
          <p class="muted">{uiText("Sent to the BetterSPICE report service (report.bspicesim.com, run on Cloudflare), read only by the developer, and deleted from the service once it is on the developer's PC. docs/PRIVACY.md has the details.")}</p>
        </div>
        {result && (result.ok
          ? <p class="rp-result ok" role="status" data-testid="rp-result">{tr("Sent. Thank you. The report number is")} {result.id}.</p>
          : <p class="rp-result err" role="status" data-testid="rp-result">{tr("Could not send the report:")} {result.message} {tr("Press Copy the report and paste it into an issue on GitHub.")}</p>)}
        <div class="dlg-f">
          <button class="btn2" onClick={closeDialog}>{sent ? uiText("Done") : uiText("Close")}</button><span class="grow" />
          <button class="btn2" data-testid="diag-open" disabled={!f} onClick={() => { void open(); }}>{tr("Open the issue page")}</button>
          <button class="btn2" data-testid="diag-copy" disabled={!f} onClick={() => { void copy(); }}>{tr("Copy the report")}</button>
          <button class="btn2 pri" data-testid="rp-send" disabled={!!problem || busy || sent} title={problem ?? ''} onClick={() => { void doSend(); }}>{busy ? uiText("Sending…") : sent ? uiText("Sent") : uiText("Send")}</button>
        </div>
      </div>
    </div>
  );
}
