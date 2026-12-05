// File > Generate report: which sections the report holds and what the app tells the report builder about this session.
// Pure functions (no DOM, no signals) so node can test them. The builder itself is in Rust (crates/bs-verify/src/report.rs):
// the same code makes the report in the app, with `bspice report` and with the get_report agent tool.

export interface ReportSection {
  id: string; label: string; help: string;
  /** the analysis the section is made from; null: always there */
  needs: 'tran' | 'ac' | 'dc' | 'step' | 'tol' | 'fft' | null;
}

/** In page order. The ids are the ones the builder takes (`ReportOptions::sections`). */
export const REPORT_SECTIONS: ReportSection[] = [
  { id: 'summary', label: 'Summary', help: 'Name, date, version, every named measurement with PASS or FAIL, and the verdicts.', needs: null },
  { id: 'parts', label: 'Schematic and parts', help: 'The picture, the part list with values, tolerances, models and ratings, and the operating point against the ratings.', needs: null },
  { id: 'tran', label: 'Transient', help: 'Plots of the probed signals, statistics, measurements and the kept reference run.', needs: 'tran' },
  { id: 'ac', label: 'AC analysis', help: 'Bode plots with the -3 dB points, margins of a loop gain, gain at chosen frequencies.', needs: 'ac' },
  { id: 'dc', label: 'DC sweep and operating point', help: 'The operating point tables and the DC sweep.', needs: 'dc' },
  { id: 'step', label: 'Parameter step', help: 'Overlaid curves and the measurements of each step.', needs: 'step' },
  { id: 'tol', label: 'Tolerance', help: 'Cloud of runs, histograms with limits, yield, sensitivity, seed and run count.', needs: 'tol' },
  { id: 'spectrum', label: 'Spectrum', help: 'FFT with its window, harmonics, THD, SNR, SINAD and SFDR.', needs: 'fft' },
  { id: 'diagnostics', label: 'Diagnostics and run notes', help: 'Every warning with its fix, the convergence doctor notes, and the settings used.', needs: null },
  { id: 'appendix', label: 'Appendix', help: 'The SPICE netlist, the simulation settings and the verification status of the models.', needs: null },
];

export interface ReportChoice { sections: string[]; runMissing: boolean }

/** A plain browser has no native report builder: it writes the short report (schematic, parts and operating point, the
 *  transient, the diagnostics). These are the sections of the dialog it can honour. */
export const BROWSER_SECTIONS = ['parts', 'tran', 'diagnostics'];

/** The choice as this window can carry it out: in a browser only the sections the short report has. */
export function choiceFor(choice: ReportChoice, desktop: boolean): ReportChoice {
  return desktop ? choice : { sections: choice.sections.filter(id => BROWSER_SECTIONS.includes(id)), runMissing: false };
}

export const defaultChoice = (): ReportChoice => ({ sections: REPORT_SECTIONS.map(s => s.id), runMissing: false });

/** The analyses with a result in this session (the Analysis view keeps one per kind). The spectrum comes from a transient. */
export function sessionRan(kinds: string[]): string[] {
  const set = new Set(kinds);
  if (set.has('tran')) set.add('fft');
  return REPORT_SECTIONS.map(s => s.needs).filter((k): k is NonNullable<ReportSection['needs']> => !!k && set.has(k));
}

/** Selected sections whose analysis has not been run in this session: they come out as a note unless "run what is missing". */
export function missingSections(choice: ReportChoice, ran: string[]): ReportSection[] {
  return REPORT_SECTIONS.filter(s => choice.sections.includes(s.id) && s.needs && !ran.includes(s.needs));
}

export interface RefInput { kind: 'tran' | 'dc' | 'ac'; label: string; x: ArrayLike<number>; series: { name: string; values: ArrayLike<number> }[]; bode: { name: string; magDb: ArrayLike<number> }[] }

/** The kept reference as the builder reads it: at most `max` points per trace (an even pick, so the shape holds). */
export function referenceJson(r: RefInput | null, max = 1500) {
  if (!r) return undefined;
  const n = r.x.length;
  if (n < 2) return undefined;
  const idx: number[] = [];
  if (n <= max) for (let i = 0; i < n; i++) idx.push(i); else for (let i = 0; i < max; i++) idx.push(Math.round(i * (n - 1) / (max - 1)));
  const pick = (v: ArrayLike<number>) => idx.map(i => { const x = Number(v[i]); return Number.isFinite(x) ? x : null; });
  const series = r.kind === 'ac' ? r.bode.map(b => ({ name: b.name, values: pick(b.magDb) })) : r.series.map(s => ({ name: s.name, values: pick(s.values) }));
  if (!series.length) return undefined;
  return { kind: r.kind, label: r.label, x: pick(r.x), series };
}

/** The options object the native `report` command takes (docs/USER_GUIDE.md, Write a report). */
export function reportOptions(choice: ReportChoice, ran: string[], theme: 'dark' | 'light', extra: { fftWindow?: string; reference?: RefInput | null } = {}) {
  const all = choice.sections.length === REPORT_SECTIONS.length;
  const o: Record<string, unknown> = { runMissing: choice.runMissing, ran, theme };
  if (!all) o.sections = REPORT_SECTIONS.filter(s => choice.sections.includes(s.id)).map(s => s.id);
  if (extra.fftWindow) o.fftWindow = extra.fftWindow;
  const ref = referenceJson(extra.reference ?? null);
  if (ref) o.reference = ref;
  return o;
}

/** One line for the dialog: what the report will hold and what it will leave as a note. */
export function choiceSummary(choice: ReportChoice, ran: string[], desktop = true): string {
  if (!desktop) {
    const n = choiceFor(choice, false).sections.length;
    return n ? `${n} of ${BROWSER_SECTIONS.length} sections. This page runs in a browser, which writes the short report. The other sections need the desktop app.` : 'Tick at least one section.';
  }
  const n = choice.sections.length;
  if (!n) return 'Tick at least one section.';
  const miss = missingSections(choice, ran);
  const s = `${n} of ${REPORT_SECTIONS.length} sections.`;
  if (!miss.length) return s;
  const names = miss.map(m => m.label).join(', ');
  return choice.runMissing ? `${s} ${names} will be run for the report.` : `${s} ${names} have no result yet and will read "not run" in the report. Tick "run what is missing" to run them.`;
}
