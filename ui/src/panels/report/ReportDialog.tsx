import { uiText, tr } from '@/locales/language';
// File > Generate report: choose the sections and whether to run the analyses that have no result yet.
import { signal } from '@preact/signals';
import { closeDialog } from '@/state/ui';
import { analysisResults } from '@/panels/analysis/state';
import { isDesktop } from '@/agent/desktop';
import { REPORT_SECTIONS, BROWSER_SECTIONS, defaultChoice, choiceFor, sessionRan, missingSections, choiceSummary, type ReportChoice } from './options';
import { generateReport } from './report';
import './report.css';

const choice = signal<ReportChoice>(defaultChoice());

export function ReportDialog() {
  const ch = choice.value;
  const desktop = isDesktop();
  const ran = sessionRan(Object.keys(analysisResults.value));
  const miss = missingSections(ch, ran).map(m => m.id);
  // a plain browser writes the short report: the sections it does not have cannot be ticked
  const can = (id: string) => desktop || BROWSER_SECTIONS.includes(id);
  const count = choiceFor(ch, desktop).sections.length;
  const toggle = (id: string) => {
    const on = ch.sections.includes(id);
    choice.value = { ...ch, sections: on ? ch.sections.filter(x => x !== id) : [...ch.sections, id] };
  };
  const go = () => { if (!count) return; closeDialog(); void generateReport(choiceFor(ch, desktop)); };
  return (
    <div class="backdrop" onMouseDown={e => { if (e.target === e.currentTarget) closeDialog(); }}>
      <div class="dlg report" role="dialog" aria-label={tr("Generate report")}>
        <div class="dlg-h"><h2>{tr("Generate report")}</h2><span class="x">{uiText("Esc to close")}</span></div>
        <div class="report-b">
          <p>{tr("One HTML file with the analyses you have run, each in its own section. It prints cleanly to PDF from the browser.")}</p>
          <div class="report-secs" role="group" aria-label={tr("Sections")}>
            {REPORT_SECTIONS.map(s => (
              <label key={s.id} class="report-sec" title={can(s.id) ? s.help : uiText("Needs the desktop app: a browser writes the short report.")}>
                <input type="checkbox" checked={can(s.id) && ch.sections.includes(s.id)} disabled={!can(s.id)} onChange={() => toggle(s.id)} />
                <span class="nm">{s.label}</span>
                {!can(s.id) ? <span class="rs-st no">{tr("desktop app only")}</span>
                  : desktop && s.needs && <span class={`rs-st ${miss.includes(s.id) ? 'no' : 'ok'}`}>{miss.includes(s.id) ? uiText("not run yet") : uiText("has a result")}</span>}
              </label>
            ))}
          </div>
          {desktop && <label class="report-run"><input type="checkbox" checked={ch.runMissing} onChange={() => { choice.value = { ...ch, runMissing: !ch.runMissing }; }} /><span>{tr("Run what is missing")}</span></label>}
          <p class="report-note" role="status">{choiceSummary(ch, ran, desktop)}</p>
        </div>
        <div class="dlg-f">
          <button class="btn2" onClick={() => { choice.value = { ...ch, sections: REPORT_SECTIONS.map(s => s.id) }; }}>{tr("All sections")}</button>
          <span style="flex:1" />
          <button class="btn2" onClick={closeDialog}>{tr("Cancel")}</button>
          <button class="btn2 pri" disabled={!count} onClick={go}>{tr("Generate")}</button>
        </div>
      </div>
    </div>
  );
}
