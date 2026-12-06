import { uiText } from '@/locales/language';
// File -> Generate report: a self-contained HTML report (docs/ARCHITECTURE.md "Reports") built in the UI:
// schematic picture, part list with parameters and model sources, operating point, every probe's waveform with
// measurements, diagnostics and engine version. Print to PDF from the browser.
import { diags, runAnalysis, engineName } from '@/shell/adapters';
import { analysisParams, analysisResults, references } from '@/panels/analysis/state';
import { defaultChoice, reportOptions, sessionRan, type ReportChoice } from './options';
import { eng, parseEng } from '@/shell/format';
import { downloadText } from '@/shell/files';
import * as D from '@/agent/desktop';
import * as C from '@/state/circuit';
import { exportSvg } from '@/editor';
import { flatten, hasSheets, withAuxLabels } from '@/editor/flatten';
import { showToast, logActivity, docTitle, theme } from '@/state/ui';
import type { Series } from '@/panels/analysis/types';
import { shownName } from '@/engine/probeName';
import { reportRun, trackReport, reportSaving } from './run';

const esc = (s: string) => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

export { waveStats, type WaveStats } from './wave-stats';
import { waveStats } from './wave-stats';
import { bypassOf } from '@/editor/bypass';
/** The circuit temperature (sim.temp, °C) when the circuit sets one. */
const circuitTemp = (): number | null => { const t = (C.root.peek().sim as { temp?: unknown } | undefined)?.temp; const n = typeof t === 'number' ? t : typeof t === 'string' ? parseFloat(t) : NaN; return isFinite(n) ? n : null; };

function plotSvg(t: ArrayLike<number>, s: Series, colour: string): string {
  const W = 760, H = 180, n = t.length;
  if (n < 2) return '';
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < n; i++) { const x = s.values[i]; if (isFinite(x)) { if (x < lo) lo = x; if (x > hi) hi = x; } }
  if (!(hi > lo)) { hi = lo + 1; lo -= 1; }
  const t0 = t[0], t1 = t[n - 1], step = Math.max(1, Math.floor(n / 1500));
  const X = (x: number) => 50 + ((x - t0) / (t1 - t0 || 1)) * (W - 60), Y = (y: number) => 10 + (1 - (y - lo) / (hi - lo)) * (H - 34);
  let d = '', pen = false;
  // a gap (NaN sample) lifts the pen: "NaN" in a path makes the whole trace invalid
  for (let i = 0; i < n; i += step) {
    const y = s.values[i];
    if (!isFinite(y) || !isFinite(t[i])) { pen = false; continue; }
    d += (pen ? 'L' : 'M') + X(t[i]).toFixed(1) + ' ' + Y(y).toFixed(1); pen = true;
  }
  return `<svg viewBox="0 0 ${W} ${H}" width="100%"><rect x="50" y="10" width="${W - 60}" height="${H - 34}" fill="none" stroke="#ccc"/>`
    + `<text x="44" y="16" text-anchor="end">${esc(eng(hi, s.unit))}</text><text x="44" y="${H - 24}" text-anchor="end">${esc(eng(lo, s.unit))}</text>`
    + `<text x="50" y="${H - 6}">${esc(eng(t0, 's'))}</text><text x="${W - 10}" y="${H - 6}" text-anchor="end">${esc(eng(t1, 's'))}</text>`
    + `<path d="${d}" fill="none" stroke="${colour}" stroke-width="1.5"/></svg>`;
}

/** The picture of the top sheet; '' inside a child sheet (the export draws the open sheet, not the whole circuit). */
function schematicSvg(): string {
  if (C.sheetPath.peek().length) return '';
  try { return exportSvg({ theme: 'light', live: false }); } catch { return ''; }
}
/** The whole circuit as the engines run it (sheets flattened with their unsaved edits, extra symbol pins tied). */
const engineDoc = () => { const r = C.root.peek(); return hasSheets(r) ? flatten(r).doc : withAuxLabels(r); };

/** Desktop: AG6's `report` command (same as `bspice report`). Returns null when the command is not available. */
async function nativeReport(choice: ReportChoice): Promise<string | null> {
  if (!D.isDesktop()) return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    // the editor's own drawing (custom symbols, imported parts), as the browser report embeds it, not the CLI render
    const svg = schematicSvg();
    // the whole circuit with its unsaved sheet edits (C.serialize() leaves out the contents of sheets kept in files, so the
    // report read the old ones from disk), as get_report sends it; the CLI draws the schematic when the editor cannot
    // the sections, whether to run what is missing, what the session has run, the kept reference and the app's theme
    const options = reportOptions(choice, sessionRan(Object.keys(analysisResults.peek())), theme.peek(), { fftWindow: analysisParams.peek().fft?.window, reference: references.peek().filter(x => x.on).slice(-1)[0] ?? null });
    return await invoke<string>('report', { json: JSON.stringify(engineDoc()), path: C.filePath.peek() ?? undefined, schematicSvg: svg || undefined, options });
  } catch (e) {
    const msg = String((e as Error)?.message ?? e);
    // only a missing command falls back: a report error that says "model file not found" is the answer
    if (/command \S+ not found|unknown command|not allowed/i.test(msg)) return null;
    throw new Error(msg);
  }
}

export async function generateReport(choice: ReportChoice = defaultChoice()) {
  // one at a time: a second Generate while one runs would race it for the progress panel
  if (reportRun.peek()) { showToast(uiText("A report is already being made. Cancel it first, or wait for the Save dialog."), 5000); return; }
  const stop = trackReport(D.isDesktop(), D.isDesktop() ? 'Starting' : 'Running the operating point and the transient');
  try { await makeReport(choice); } finally { stop(); }
}

async function makeReport(choice: ReportChoice) {
  // the whole circuit, also when a child sheet is open (the report was named after it and listed only its parts)
  const d = C.root.peek();
  const name = C.exportBase(d) + '-report.html';
  try {
    const native = await nativeReport(choice);
    if (native) {
      reportSaving();
      const p = await D.saveFile(native, null, name, [{ name: 'HTML report', extensions: ['html'] }]);
      if (p) { logActivity('user', `Generated report ${name}`); showToast(uiText("Report saved: {1}", p), 7000); }
      else showToast(uiText("The report was not saved."), 4000);
      return;
    }
  } catch (e) {
    const msg = (e as Error).message;
    if (/cancelled/i.test(msg)) { showToast(uiText("Report cancelled."), 4000); logActivity('user', 'Cancelled the report'); }
    else showToast(uiText("Report failed: {1}", msg), 9000);
    return;
  }
  // a plain browser writes the short report: the sections the dialog offered are the ones that are in it
  const want = (id: string) => choice.sections.includes(id);
  const tran = analysisParams.peek().tran;
  let op: { name: string; value: number; unit: string }[] = [], wave: { t: ArrayLike<number>; series: Series[] } | null = null;
  const errors: string[] = [];
  // operating point and transient side by side (native: two engine threads; browser: the analysis worker pool)
  const none = Promise.resolve(null);
  const [ro, rt] = await Promise.allSettled([want('parts') ? runAnalysis('op', {}, tran) : none, want('tran') ? runAnalysis('tran', tran, tran) : none]);
  if (ro.status === 'fulfilled') { if (ro.value && ro.value.kind === 'op') op = ro.value.op.rows; } else errors.push(`Operating point: ${(ro.reason as Error).message}`);
  if (rt.status === 'fulfilled') { if (rt.value && rt.value.kind === 'tran') wave = { t: rt.value.waves.t, series: rt.value.waves.series }; } else errors.push(`Transient: ${(rt.reason as Error).message}`);
  const colours = ['#C9A400', '#15803D', '#BA4E00', '#1D4ED8', '#6D28D9', '#B91C1C'];
  const svg = schematicSvg();
  const partRows = engineDoc().parts.filter(p => p.type !== 'gnd').map(p => {
    const params = Object.entries(p.p ?? {}).filter(([k, v]) => k !== 'code' && typeof v !== 'object').map(([k, v]) => `${k} = ${typeof v === 'number' ? eng(v, '') : String(v)}`).join(', ');
    const model = typeof p.p?.model === 'string' ? `${p.p.model}${typeof p.p?.lib === 'string' ? ` (${p.p.lib})` : ''}` : 'Generic (no vendor model)';
    // a bypassed part is drawn in the schematic but left out of every result: say so where the parts are listed
    const by = bypassOf(p);
    return `<tr><td>${esc(p.id)}</td><td>${esc(p.type)}${p.variant ? ' · ' + esc(p.variant) : ''}</td><td>${esc(model)}</td><td>${by ? `<b>Bypassed (${by}): left out of the simulation.</b> ` : ''}${esc(params)}</td></tr>`;
  }).join('');
  const waveHtml = wave ? wave.series.map((s, i) => {
    const st = waveStats(wave!.t, s.values);
    const cells = [['min', st.min], ['max', st.max], ['mean', st.mean], ['RMS', st.rms], ['p-p', st.pp], ['ripple (last 20 %)', st.ripple]].map(([k, v]) => `<td>${k}<br><b>${esc(eng(v as number, s.unit))}</b></td>`).join('')
      + `<td>frequency<br><b>${isFinite(st.freq) ? esc(eng(st.freq, 'Hz')) : '–'}</b></td><td>rise 10–90 %<br><b>${isFinite(st.rise) ? esc(eng(st.rise, 's')) : '–'}</b></td>`;
    // the probe's own name and colour (engine/probeName.ts), in the report's printable shade of that trace colour
    const tr = /^var\(--tr(\d)\)$/.exec(s.color ?? ''), col = tr ? colours[(+tr[1] - 1) % colours.length] : s.color && !s.color.startsWith('var(') ? s.color : colours[i % colours.length];
    return `<h3>${esc(shownName(s.name, C.root.peek().probes))}</h3>${plotSvg(wave!.t, s, col)}<table class="m"><tr>${cells}</tr></table>`;
  }).join('') || '<p class="muted">No probes in this circuit: place probes (P) to include their waveforms.</p>' : '<p>No transient result.</p>';
  const dg = diags.peek();
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(d.name)} · BetterSPICE report</title>
<style>body{font-family:Barlow,Arial,sans-serif;margin:32px auto;max-width:900px;color:#1a1a1a}h1{margin:0}h2{border-bottom:1px solid #ddd;padding-bottom:4px;margin-top:28px}
table{border-collapse:collapse;width:100%;font-size:13px}td,th{border-bottom:1px solid #e5e5e5;padding:5px 6px;text-align:left;vertical-align:top}
table.m td{font-size:12px;color:#555}table.m b{color:#111;font-variant-numeric:tabular-nums}svg text{font:10px Barlow,Arial,sans-serif;fill:#666}
.muted{color:#666}.err{color:#B91C1C}img{max-width:100%;border:1px solid #ddd}.sch svg{max-width:100%;height:auto;border:1px solid #ddd}</style></head><body>
<h1>${esc(d.name)}</h1><p class="muted">${esc(d.description ?? '')}</p>
<p class="muted">File ${esc(docTitle.peek())} · generated ${new Date().toLocaleString('en-GB')} · live engine ${engineName.peek().toUpperCase()}${circuitTemp() === null ? '' : ` · circuit temperature ${esc(String(circuitTemp()))} °C`} · transient ${esc(eng(parseEng(tran.stop), 's'))}, max step ${esc(eng(parseEng(tran.maxStep), 's'))}</p>
${errors.map(e => `<p class="err">${esc(e)}</p>`).join('')}
${want('parts') ? `<h2>Schematic</h2>${svg ? `<div class="sch">${svg}</div>` : '<p class="muted">Open the top sheet in the schematic view to include the picture.</p>'}
<h2>Parts</h2><table><tr><th>Part</th><th>Type</th><th>Model and source</th><th>Parameters</th></tr>${partRows}</table>
<h2>Operating point</h2><table>${op.map(r => `<tr><td>${esc(r.name)}</td><td><b>${esc(eng(r.value, r.unit, 4))}</b></td></tr>`).join('') || '<tr><td class="muted">Not available</td></tr>'}</table>` : ''}
${want('tran') ? `<h2>Waveforms</h2>${waveHtml}` : ''}
${want('diagnostics') ? `<h2>Diagnostics</h2>${dg.length ? `<table>${dg.map(x => `<tr><td>${esc(x.code)}</td><td>${esc(x.message)}<br><span class="muted">Fix: ${esc(x.fix)}</span></td></tr>`).join('')}</table>` : '<p>None.</p>'}` : ''}
</body></html>`;
  reportSaving();
  try {
    if (D.isDesktop()) { const p = await D.saveFile(html, null, name, [{ name: 'HTML report', extensions: ['html'] }]); if (!p) return; }
    else downloadText(name, html, 'text/html');
    logActivity('user', `Generated report ${name}`);
    showToast(uiText("Report saved: {1}", name));
  } catch (e) { showToast(uiText("Report failed: {1}", (e as Error).message)); }
}

