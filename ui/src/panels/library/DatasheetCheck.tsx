// The "Checked against datasheet" mark and its details (spec, datasheet value with its page, model value, verdict).
// Shown only for a model that has a stored result (dsCheckStore.ts); otherwise nothing, or the quiet "not checked" line.
import { useState } from 'preact/hooks';
import { checkSentence, isCorrected, isUnverified, UNVERIFIED_TIP, fmtSI, sheetText, SPEC_LABEL, overallText, type Check } from './dsCheckStore';

const VERDICT_TEXT = { PASS: 'Pass', FLAG: 'Flag', NOTE: 'Note' } as const;

/** Small mark for a list row or the inspector header. */
export function CheckMark({ c }: { c: Check }) {
  return <span class={'dsc dsc-' + c.o.toLowerCase()} data-dsc-mark={c.o} title={`${overallText(c)}: ${checkSentence(c)}`}>{c.o === 'FLAG' ? '! datasheet' : '✓ datasheet'}</span>;
}

/** Amber tag for a catalog model with no datasheet-check record. */
export function UnverifiedMark() {
  return <span class="dsc dsc-unv" data-dsc-unverified title={UNVERIFIED_TIP}>Unverified</span>;
}
/** Tag for a catalog model with no record; nothing for a checked one. */
export function UnverifiedFor({ m }: { m: { id?: string } }) {
  return isUnverified(m) ? <UnverifiedMark /> : null;
}
/** Quiet tag for an entry rewritten from its datasheet; the tooltip names the vendor file it came from. */
export function CorrectedMark({ m }: { m: { origin?: string; originalFile?: string } }) {
  if (!isCorrected(m)) return null;
  return <span class="dsc dsc-fix" data-dsc-corrected title={m.originalFile ? `Original vendor file: ${m.originalFile}` : 'Corrected from its datasheet'}>Corrected from datasheet</span>;
}

/** The mark with a click for the details, or the quiet unchecked line (`quiet`) when there is no record. */
export function CheckPanel({ c, quiet }: { c: Check | undefined; quiet?: boolean }) {
  const [open, setOpen] = useState(false);
  if (!c) return quiet ? <div class="dsc-none" data-dsc-none>Not checked against a datasheet yet.</div> : null;
  return (
    <div class={'dsc-box dsc-' + c.o.toLowerCase()} data-dsc-box={c.o}>
      <button type="button" class="dsc-btn" aria-expanded={open} onClick={() => setOpen(!open)} title="Show what was checked">
        <span class="dsc-ic" aria-hidden="true">{c.o === 'FLAG' ? '!' : '✓'}</span>
        <span class="dsc-t"><b>{overallText(c)}</b><span class="dsc-s">{checkSentence(c)}</span></span>
        <span class="dsc-chev" aria-hidden="true">{open ? '▾' : '▸'}</span>
      </button>
      {open && <CheckDetails c={c} />}
    </div>
  );
}

export function CheckDetails({ c }: { c: Check }) {
  return (
    <div class="dsc-det" data-dsc-details>
      <table>
        <thead><tr><th>Spec</th><th>Datasheet</th><th>Model</th><th></th></tr></thead>
        <tbody>
          {c.s.map(s => (
            <tr key={s.i} class={'v-' + s.r.toLowerCase()} title={s.w}>
              <td>{SPEC_LABEL[s.i] ?? s.i}</td>
              <td>{sheetText(s)}<span class="dsc-pg"> · page {s.p}</span></td>
              <td>{fmtSI(s.m, s.u)}</td>
              <td class="dsc-v">{VERDICT_TEXT[s.r]}{s.q ? <span class="dsc-pg" title="The sheet reading was not confirmed by a second reader"> ?</span> : null}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {c.n > 0 && <p class="dsc-p">{c.n} more spec{c.n === 1 ? '' : 's'} of this part could not be read from the sheet and are not marked.</p>}
      <p class="dsc-p">{c.t}{c.u ? <> · <a href={c.u} target="_blank" rel="noopener noreferrer">source</a></> : null} · checked {c.d}</p>
    </div>
  );
}
