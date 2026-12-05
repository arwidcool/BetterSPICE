// Help > Suggest a feature: works like Report a problem. The user writes what they would like and what it would help them
// do, may add up to 3 pictures and tick the open circuit, a picture of the schematic and an address, sees every field Send
// sends, and presses Send. Nothing is sent by opening the dialog, ticking a box or adding a picture: only Send sends, once.
// The body is the report body with kind "suggestion" (reportSend.ts), sent the same way (ReportProblem.tsx send), and
// carries no diagnostics and no log. docs/PRIVACY.md says what is sent and where.
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { closeDialog, showToast } from '@/state/ui';
import * as C from '@/state/circuit';
import { collectFacts, type DiagFacts } from './diagnostics';
import { circuitFile, schematicPicture, send } from './ReportProblem';
import { LIMITS, SUGGEST_LIMITS, PICTURE_TYPES, checkPictureFile, suggestionBody, suggestionPreview, suggestionProblem, type Picture, type SendResult } from './reportSend';
import { shrinkPicture } from './suggestPictures';

export function SuggestFeatureDialog() {
  const [what, setWhat] = useState('');
  const [why, setWhy] = useState('');
  const [withCircuit, setWithCircuit] = useState(false);
  const [withShot, setWithShot] = useState(false);
  const [withContact, setWithContact] = useState(false);
  const [contact, setContact] = useState('');
  const [shot, setShot] = useState<Picture | null>(null);
  const [shotNote, setShotNote] = useState('');
  const [pictures, setPictures] = useState<Picture[]>([]);
  const [pictureNote, setPictureNote] = useState('');
  const [working, setWorking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SendResult | null>(null);
  const [f, setF] = useState<DiagFacts | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  useEffect(() => { void collectFacts().then(setF); }, []);
  useEffect(() => {
    if (!withShot) { setShot(null); setShotNote(''); return; }
    void schematicPicture().then(p => { setShot(p); setShotNote(p ? '' : 'No schematic is on screen to take a picture of. Switch to the schematic and tick it again.'); });
  }, [withShot]);
  const circuit = useMemo(() => (withCircuit ? circuitFile() : null), [withCircuit]);
  const body = suggestionBody({ what, why, version: f?.version ?? '', build: f?.build ?? '', os: f?.os ?? '', contact: withContact ? contact : null, circuit, screenshot: withShot ? shot : null, pictures });
  const preview = suggestionPreview({ what, why }, body, shot, pictures);
  const problem = !f ? 'Collecting the version…' : working ? 'Reading the picture…' : suggestionProblem({ what }, body);
  const sent = result?.ok === true;
  const parts = C.root.peek().parts.length;

  async function addFiles(list: FileList | null) {
    const files = Array.from(list ?? []);
    if (picker.current) picker.current.value = '';
    if (!files.length) return;
    setPictureNote(''); setWorking(true);
    let have = pictures.length;
    const added: Picture[] = [];
    for (const file of files) {
      const refused = checkPictureFile(file, have);
      if (refused) { setPictureNote(refused); continue; }
      try { added.push(await shrinkPicture(file)); have++; } catch (e) { setPictureNote(String((e as Error).message)); }
    }
    setPictures(p => [...p, ...added].slice(0, LIMITS.pictures));
    setWorking(false);
  }
  async function copy() {
    try { await navigator.clipboard.writeText(preview); showToast('The suggestion text is copied. Nothing was sent.'); }
    catch { showToast('The clipboard is not available here: select the text in the box and copy it by hand.', 6000); }
  }
  async function doSend() {
    if (problem || busy || sent) return;
    setBusy(true); setResult(null);
    const r = await send(body);
    setBusy(false); setResult(r);
  }
  const check = (label: string, tip: string, on: boolean, set: (v: boolean) => void, testid: string) => (
    <label class="update-auto" title={tip}><input type="checkbox" checked={on} disabled={sent} data-testid={testid} onChange={e => set((e.currentTarget as HTMLInputElement).checked)} /> {label}</label>
  );
  return (
    <div class="backdrop" onMouseDown={e => { if (e.target === e.currentTarget) closeDialog(); }}>
      <div class="dlg report-problem" role="dialog" aria-label="Suggest a feature">
        <div class="dlg-h"><h2>Suggest a feature</h2><span class="x">Esc to close</span></div>
        <div class="about-b">
          <p class="muted">Write what you would like. The box below shows everything Send sends to the developer. Nothing is sent until you press Send.</p>
          <input class="rp-desc one" type="text" value={what} maxLength={SUGGEST_LIMITS.wish} disabled={sent} data-testid="sg-what" aria-label="What would you like"
            placeholder="What would you like?" title="One line, for example: a Smith chart for the S-parameter plot." onInput={e => setWhat((e.currentTarget as HTMLInputElement).value)} />
          <textarea class="rp-desc" rows={4} value={why} maxLength={LIMITS.description - SUGGEST_LIMITS.wish - 2} disabled={sent} data-testid="sg-why" aria-label="What it would help you do"
            placeholder="What would it help you do?" title="What you are trying to build or measure, and what is hard today." onInput={e => setWhy((e.currentTarget as HTMLTextAreaElement).value)} />
          <div class="rp-opts">
            {check(`Attach the open circuit file${parts ? ` (${parts} part${parts === 1 ? '' : 's'})` : ''}`, 'The whole .bsc text goes with the suggestion, so the developer sees the circuit you mean.', withCircuit, setWithCircuit, 'sg-circuit')}
            {check('Attach a picture of the schematic', 'A picture of the schematic as you see it on screen. It is shown below before you send.', withShot, setWithShot, 'sg-shot')}
            {check('Add an address so the developer can answer', 'Only used to answer you. Not stored with anything else.', withContact, setWithContact, 'sg-contact-on')}
            {withContact && <input class="rp-contact" type="text" value={contact} maxLength={LIMITS.contact} disabled={sent} data-testid="sg-contact" aria-label="Contact address"
              placeholder="Email address or GitHub name" onInput={e => setContact((e.currentTarget as HTMLInputElement).value)} />}
          </div>
          <div class="sg-pics-h">
            <input ref={picker} type="file" accept={PICTURE_TYPES.join(',')} multiple hidden data-testid="sg-file" onChange={e => { void addFiles((e.currentTarget as HTMLInputElement).files); }} />
            <button class="btn2" type="button" data-testid="sg-add" disabled={sent || working || pictures.length >= LIMITS.pictures} title="PNG, JPEG or WebP, at most 2 MB each. Each is shrunk below 1 MB before it is sent."
              onClick={() => picker.current?.click()}>Add pictures (up to {LIMITS.pictures})</button>
            {pictureNote && <span class="sg-note" role="status" data-testid="sg-note">{pictureNote}</span>}
          </div>
          {pictures.length > 0 && <div class="sg-pics">
            {pictures.map((p, n) => (
              <figure class="sg-pic" key={n}>
                <img src={`data:${p.type};base64,${p.data}`} alt={`Picture ${n + 1}: ${p.name ?? ''}`} data-testid="sg-thumb" />
                <button class="btn2" type="button" aria-label={`Remove picture ${n + 1}`} data-testid="sg-remove" disabled={sent} onClick={() => setPictures(l => l.filter((_, i) => i !== n))}>Remove</button>
              </figure>
            ))}
          </div>}
          <p class="muted rp-label">This is what will be sent</p>
          <textarea class="rp-text" readOnly rows={9} value={preview} aria-label="What will be sent" data-testid="sg-text" onFocus={e => (e.currentTarget as HTMLTextAreaElement).select()} />
          {withShot && shot && <img class="rp-shot" src={`data:${shot.type};base64,${shot.data}`} alt="The picture of the schematic that will be sent" data-testid="sg-shot-img" />}
          {withShot && shotNote && <p class="muted">{shotNote}</p>}
          {circuit && <details class="rp-circuit"><summary>Show the circuit file that will be sent ({circuit.name})</summary><pre>{circuit.text.length > 200000 ? circuit.text.slice(0, 200000) + '\n…' : circuit.text}</pre></details>}
          <p class="muted">Sent to the BetterSPICE report service (report.bspicesim.com), read only by the developer. <span class="sg-tip" title="Run on Cloudflare, and deleted from the service once it is on the developer's PC. docs/PRIVACY.md has the details.">Details</span></p>
        </div>
        {result && (result.ok
          ? <p class="rp-result ok" role="status" data-testid="sg-result">Sent. Thank you. The suggestion number is {result.id}.</p>
          : <p class="rp-result err" role="status" data-testid="sg-result">Could not send the suggestion: {result.message} Press Copy the text and send it by hand.</p>)}
        <div class="dlg-f">
          <button class="btn2" onClick={closeDialog}>{sent ? 'Done' : 'Close'}</button><span class="grow" />
          <button class="btn2" data-testid="sg-copy" title="Copies the same text. Nothing is sent." onClick={() => { void copy(); }}>Copy the text</button>
          <button class="btn2 pri" data-testid="sg-send" disabled={!!problem || busy || sent} title={problem ?? ''} onClick={() => { void doSend(); }}>{busy ? 'Sending…' : sent ? 'Sent' : 'Send'}</button>
        </div>
      </div>
    </div>
  );
}
