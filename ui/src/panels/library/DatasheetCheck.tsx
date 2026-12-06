import { uiText, tr } from '@/locales/language';
// The "Checked against datasheet" mark and its details (spec, datasheet value with its page, model value, verdict).
// Shown only for a model that has a stored result (dsCheckStore.ts); otherwise nothing, or the quiet "not checked" line.
import { useState } from 'preact/hooks';
import { checkSentence, fmtSI, sheetText, SPEC_LABEL, overallText, type Check } from './dsCheckStore';

const VERDICT_TEXT = { PASS: 'Pass', FLAG: 'Flag', NOTE: 'Note' } as const;

/** Small mark for a list row or the inspector header. */
export function CheckMark({ c }: { c: Check }) {
  return <span class={'dsc dsc-' + c.o.toLowerCase()} data-dsc-mark={c.o} title={`${overallText(c)}: ${checkSentence(c)}`}>{c.o === 'FLAG' ? uiText("! datasheet") : uiText("✓ datasheet")}</span>;
}

/** The mark with a click for the details, or the quiet unchecked line (`quiet`) when there is no record. */
export function CheckPanel({ c, quiet }: { c: Check | undefined; quiet?: boolean }) {
  const [open, setOpen] = useState(false);
  if (!c) return quiet ? <div class="dsc-none" data-dsc-none>{tr("Not checked against a datasheet yet.")}</div> : null;
  return (
    <div class={'dsc-box dsc-' + c.o.toLowerCase()} data-dsc-box={c.o}>
      <button type="button" class="dsc-btn" aria-expanded={open} onClick={() => setOpen(!open)} title={tr("Show what was checked")}>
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
        <thead><tr><th>{uiText("Spec")}</th><th>{tr("Datasheet")}</th><th>{tr("Model")}</th><th></th></tr></thead>
        <tbody>
          {c.s.map(s => (
            <tr key={s.i} class={'v-' + s.r.toLowerCase()} title={s.w}>
              <td>{SPEC_LABEL[s.i] ?? s.i}</td>
              <td>{sheetText(s)}<span class="dsc-pg">{" " + uiText("· page") + " "}{s.p}</span></td>
              <td>{fmtSI(s.m, s.u)}</td>
              <td class="dsc-v">{VERDICT_TEXT[s.r]}{s.q ? <span class="dsc-pg" title={tr("The sheet reading was not confirmed by a second reader")}> ?</span> : null}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {c.n > 0 && <p class="dsc-p">{c.n} {tr("more spec")}{c.n === 1 ? '' : 's'} {tr("of this part could not be read from the sheet and are not marked.")}</p>}
      <p class="dsc-p">{c.t}{c.u ? <> · <a href={c.u} target="_blank" rel="noopener noreferrer">{tr("source")}</a></> : null}{" " + uiText("· checked") + " "}{c.d}</p>
    </div>
  );
}
