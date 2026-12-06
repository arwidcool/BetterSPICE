import { uiText, tr } from '@/locales/language';
// FFT tab: live spectrum of a scope trace. Window choice with the right amplitude correction, averaging (linear,
// exponential, max hold), dBV / dBm / V rms / V peak, log or linear frequency axis, peak and harmonic markers, and
// THD, THD+N, SNR, SINAD, SFDR of the strongest tone. The maths lives in spectrum.ts.
import { useRef, useState } from 'preact/hooks';
import { signal } from '@preact/signals';
import { rememberPref } from '@/state/ui';
import { scope } from '@/shell/adapters';
import { WaveView } from '@/panels/analysis/WaveView';
import { eng } from '@/shell/format';
import { parseEng } from '@/engine/format';
import { running, traces, traceSlice } from '@/state/sim';
import { scopeCursors, scopeZoom, scopeReset, scopeLink, scopeLinkedRange, scopePlayhead } from './scope-state';
import { fftTrace } from './scope-options';
import {
  WINDOWS, windowInfo, spectrumOf, uniformGrid, Averager, displayLevels, levelOf, unitLabel, isLinearUnit, findPeaks, distortion, rbw, FFT_UNITS,
  type FftUnit, type AvgMode, type Distortion, type Peak, type Spectrum,
} from './spectrum';

/** Most points the live spectrum transforms. */
const FFT_MAX = 1 << 16;

export interface FftSettings {
  window: string; avg: AvgMode; avgCount: number; unit: FftUnit; load: number; log: boolean;
  peaks: boolean; harmonics: boolean; readouts: boolean;
}
const DEFAULTS: FftSettings = { window: 'hann', avg: 'exp', avgCount: 4, unit: 'dBV', load: 50, log: true, peaks: true, harmonics: false, readouts: true };
/** Kept between sessions (bs.prefs "fft"). */
export const fftSettings = signal<FftSettings>(DEFAULTS);
rememberPref('fft', fftSettings, v => {
  const o = v as Partial<FftSettings> | null;
  return !!o && typeof o === 'object' && WINDOWS.some(w => w.id === o.window) && ['off', 'linear', 'exp', 'max'].includes(o.avg as string) && FFT_UNITS.some(u => u.id === o.unit) && typeof o.load === 'number' && o.load > 0;
});
/** Frozen: the picture stays (Space). Not kept. */
const frozen = signal(false);
const restart = signal(0);
const set = (p: Partial<FftSettings>) => { fftSettings.value = { ...DEFAULTS, ...fftSettings.value, ...p }; };

/** Samples [i0, i1) of a trace for the live spectrum, box-averaged down to at most `max` points (resampling more
 *  samples than FFT points straight onto the FFT grid folds high frequencies down). */
function fftInput(x: ArrayLike<number>, v: ArrayLike<number>, i0: number, i1: number, max = FFT_MAX): [Float64Array, Float64Array] {
  const k = Math.max(1, Math.ceil((i1 - i0) / max)), m = Math.floor((i1 - i0) / k);
  const xo = new Float64Array(m), vo = new Float64Array(m);
  for (let j = 0; j < m; j++) {
    let sx = 0, sv = 0, c = 0;
    for (let q = i0 + j * k; q < i0 + (j + 1) * k; q++) { sx += Number(x[q]); const y = Number(v[q]); if (isFinite(y)) { sv += y; c++; } }
    xo[j] = sx / k; vo[j] = c ? sv / c : NaN;
  }
  return [xo, vo];
}

interface Result {
  f: Float64Array; y: Float64Array; sp: Spectrum; amp: Float64Array;
  peaks: Peak[]; dist: Distortion | null; quantity: 'V' | 'A'; name: string;
  /** spectra averaged so far */
  done: number; cost: number; span: number;
}

const fmtLevel = (v: number, unit: FftUnit, q: 'V' | 'A') => (isLinearUnit(unit) ? eng(v, unitLabel(unit, q)) : `${v.toFixed(Math.abs(v) >= 100 ? 0 : 1)} ${unitLabel(unit, q)}`);
const pct = (r: number) => (r >= 0.1 ? (r * 100).toFixed(1) : r >= 0.001 ? (r * 100).toFixed(2) : (r * 100).toPrecision(2)) + ' %';
// a perfect sine has no harmonics and no noise: say so instead of printing -inf or Infinity
const dbText = (r: number) => (r > 0 && Number.isFinite(r) ? `${(20 * Math.log10(r)).toFixed(1)} dB` : 'below -200 dB');
const dbFig = (v: number) => (Number.isFinite(v) ? `${v.toFixed(1)} dB` : v > 0 ? 'above 200 dB' : '–');

/** The strip of figures under the plot. */
function Readouts({ d, r, s }: { d: Distortion | null; r: Result; s: FftSettings }) {
  if (!d) return <span class="fft-none">{tr("No clear tone, so no distortion figures.")}</span>;
  const q = r.quantity, lv = (rms: number) => fmtLevel(levelOf(rms, s.unit, s.load, q), s.unit, q);
  const cell = (k: string, v: string, tip: string) => <span class="fft-fig" title={tip}><i>{k}</i><b>{v}</b></span>;
  return (
    <>
      {cell('Fundamental', `${eng(d.f0, 'Hz', 4)}  ${lv(d.rms)}`, 'The strongest tone, found automatically, and its level')}
      {cell('THD', `${pct(d.thd)}  ${dbText(d.thd)}`, `Harmonics 2 to ${d.harmonics.length ? d.harmonics[d.harmonics.length - 1].h : 2} against the fundamental (${d.harmonics.length} found)`)}
      {cell('THD+N', `${pct(d.thdn)}  ${dbText(d.thdn)}`, 'Harmonics and noise against the fundamental')}
      {cell('SNR', dbFig(d.snr), 'Fundamental against the noise, harmonics left out')}
      {cell('SINAD', dbFig(d.sinad), 'Fundamental against harmonics and noise')}
      {cell('SFDR', Number.isFinite(d.sfdr) ? `${d.sfdr.toFixed(1)} dB` : '–', d.spur ? `Largest spur at ${eng(d.spur.f, 'Hz', 4)}` : 'No spur found')}
      {cell('ENOB', `${d.enob.toFixed(1)} bits`, 'Effective number of bits from SINAD')}
    </>
  );
}

function Sel<T extends string | number>({ label, value, opts, on, title }: { label: string; value: T; opts: { id: T; label: string }[]; on: (v: T) => void; title?: string }) {
  return (
    <label class="fft-sel" title={title}>
      <span>{label}</span>
      <select class="input sm" aria-label={label} value={String(value)} onChange={e => { const raw = (e.currentTarget as HTMLSelectElement).value; on((typeof value === 'number' ? Number(raw) : raw) as T); }}>
        {opts.map(o => <option key={String(o.id)} value={String(o.id)}>{o.label}</option>)}
      </select>
    </label>
  );
}

/** Live spectrum of a scope trace. Recomputed at most 10 times a second (less often when one transform is slow) and
 *  averaged over time in power (like a spectrum analyser's averaging), with the stable auto scale. */
export function FftPanel({ stable }: { stable: (key: string, now: [number, number] | null, instant?: boolean) => [number, number] | null }) {
  const sc = scope.value;
  const s = { ...DEFAULTS, ...fftSettings.value };
  const st = useRef<{ key: string; out: Result | null; at: number; interval: number; avg: Averager; seen: number; figAt: number; figKey: string; view: { r: Result; sk: string; node: preact.JSX.Element } | null }>({ key: '', out: null, at: 0, interval: 100, avg: new Averager(), seen: 0, figAt: 0, figKey: '', view: null });
  const pick = fftTrace.value;
  const s0 = sc.series.find(t => t.name === pick) ?? sc.series[0];
  const n = sc.x.length;
  const m = st.current;
  const [loadText, setLoadText] = useState(String(s.load));
  const fz = frozen.value, rs = restart.value;
  const quantity: 'V' | 'A' = s0?.unit === 'A' ? 'A' : 'V';
  if (s0 && n >= 64) {
    const now = performance.now();
    // settings that change the picture recompute at once; the running spectrum follows the clock
    const cfg = `${s0.name}|${s.window}|${s.avg}|${s.avgCount}|${s.unit}|${s.load}|${s.harmonics}|${rs}`;
    const changed = cfg !== m.key;
    if (rs !== m.seen) { m.avg.reset(); m.seen = rs; }
    if (fz ? !m.out : (!m.out || changed || now - m.at > m.interval)) {
      const t0 = performance.now();
      // at least as many points as samples (4096 for one live screen), so nothing above the data's Nyquist is folded
      // the recording's own rows, not the plot's: paused, what the linked scopes show, else one screen ending at the playhead
      const lr = scopeLink.peek() ? scopeLinkedRange.peek() : null, ph = scopePlayhead.peek(), win = traces.peek().window;
      const sl = traceSlice(lr ?? (running.peek() ? null : [(ph ?? 0) - win, (ph ?? 0) + 1e-30]), FFT_MAX);
      const j = traces.peek().probes.findIndex(p => p.label === s0.name);
      const [tx, vx] = fftInput(sl.x, j >= 0 ? sl.v[j] : s0.values, 0, sl.x.length);
      if (tx.length >= 8) {
        const g = uniformGrid(tx, vx, Math.min(FFT_MAX, Math.max(4096, tx.length)), FFT_MAX);
        const sp = spectrumOf(g.u, g.dt, s.window);
        m.avg.mode = s.avg; m.avg.count = s.avgCount;
        const amp = m.avg.add(sp.amp, `${s0.name}|${s.window}|${sp.n}|${sp.dt.toPrecision(5)}`);
        const lv = displayLevels({ amp, df: sp.df }, s.unit, s.load, quantity);
        const info = windowInfo(s.window);
        // peaks and distortion figures move slowly: found again every quarter second, at once when a setting changes
        const figKey = `${cfg}|${s.peaks}|${s.readouts}|${sp.n}`;
        const keep = m.out && m.figKey === figKey && now - m.figAt < 250;
        if (!keep) { m.figKey = figKey; m.figAt = now; }
        m.out = {
          f: lv.f, y: lv.y, sp, amp, quantity, name: s0.name,
          peaks: keep ? m.out!.peaks : s.peaks ? findPeaks(amp, sp.df, sp.enbw, info.lobe, 5, 4, 1e-3) : [],
          dist: keep ? m.out!.dist : s.readouts || s.harmonics ? distortion(amp, sp.df, sp.enbw, info.lobe) : null,
          done: m.avg.done, cost: 0, span: sp.n * sp.dt,
        };
        m.out.cost = performance.now() - t0;
        // one slow transform: wait longer before the next, so the page keeps its frame rate
        m.interval = Math.max(100, m.out.cost * 6);
      }
      m.key = cfg; m.at = now;
    }
  }
  const r = s0 && n >= 64 ? m.out : null;
  if (!r) return <div class="empty pad">{tr("No live traces yet. Add a probe to see its spectrum.")}</div>;
  // the scope frame signal wakes this panel every frame, but the picture changes ten times a second: with the same
  // spectrum and the same settings the same elements go back, and nothing below them is drawn again
  const sk = `${JSON.stringify(s)}|${loadText}|${fz}|${scopeCursors.value}|${scopeZoom.value.n}|${scopeReset.value}`;
  if (m.view && m.view.r === r && m.view.sk === sk) return m.view.node;

  // y scale: decibels over at most 120 dB below the top, linear from zero
  let hi = -Infinity, lo = Infinity;
  for (let k = 0; k < r.y.length; k++) { const v = r.y[k]; if (v > hi) hi = v; if (v < lo) lo = v; }
  const lin = isLinearUnit(s.unit);
  const now: [number, number] | null = isFinite(hi) ? (lin ? [0, hi * 1.08 || 1] : [Math.max(lo, hi - 120), hi + 3]) : null;
  const yRange = stable(`fft|${s0!.name}|${s.unit}|${s.window}`, now) ?? undefined;
  const ulab = unitLabel(s.unit, quantity);
  const series = [{ name: `${s0!.name} spectrum`, unit: ulab, values: r.y }];

  const df = r.sp.df;
  const at = (f: number) => Math.max(0, Math.min(r.y.length - 1, Math.round(f / df) - 1));
  const marks: { x: number; y: number; label: string; kind?: 'peak' | 'harm' }[] = [];
  const tagged = s.harmonics && r.dist ? [r.dist.f0, ...r.dist.harmonics.map(h => h.f)] : [];
  if (s.peaks) for (const p of r.peaks) if (!tagged.some(f => Math.abs(f - p.f) < 3 * df)) marks.push({ x: p.f, y: r.y[at(p.f)], label: `${eng(p.f, 'Hz', 4)}  ${fmtLevel(levelOf(p.rms, s.unit, s.load, quantity), s.unit, quantity)}` });
  if (s.harmonics && r.dist) {
    marks.push({ x: r.dist.f0, y: r.y[at(r.dist.f0)], label: `F  ${fmtLevel(levelOf(r.dist.rms, s.unit, s.load, quantity), s.unit, quantity)}`, kind: 'harm' });
    for (const h of r.dist.harmonics) marks.push({ x: h.f, y: r.y[at(h.f)], label: `H${h.h}  ${fmtLevel(levelOf(h.rms, s.unit, s.load, quantity), s.unit, quantity)}`, kind: 'harm' });
  }
  const info = windowInfo(s.window);
  const avgText = s.avg === 'off' ? '' : s.avg === 'max' ? '  ·  max hold' : `  ·  ${s.avg === 'linear' ? 'avg' : 'exp avg'} ${s.avg === 'linear' ? `${Math.min(r.done, s.avgCount)}/${s.avgCount}` : s.avgCount}`;
  const ctl = (k: keyof FftSettings, on: boolean, label: string, title: string) =>
    <button class={'chip' + (on ? ' on' : '')} aria-pressed={on} title={title} onClick={() => set({ [k]: !on } as Partial<FftSettings>)}>{label}</button>;
  const cycle = <T,>(list: T[], cur: T) => list[(list.indexOf(cur) + 1) % list.length];
  const onKey = (e: KeyboardEvent) => {
    const t = e.target as HTMLElement;
    if (t.tagName === 'INPUT' || t.tagName === 'SELECT' || e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key.toLowerCase();
    const eat = () => { e.preventDefault(); e.stopPropagation(); };
    if (k === 'w') { eat(); set({ window: cycle(WINDOWS.map(w => w.id), s.window) }); }
    else if (k === 'a') { eat(); set({ avg: cycle<AvgMode>(['off', 'linear', 'exp', 'max'], s.avg) }); }
    else if (k === 'u') { eat(); set({ unit: cycle(FFT_UNITS.map(u => u.id), s.unit) }); }
    else if (k === 'l') { eat(); set({ log: !s.log }); }
    else if (k === 'p') { eat(); set({ peaks: !s.peaks }); }
    else if (k === 'h') { eat(); set({ harmonics: !s.harmonics }); }
    else if (k === 'd') { eat(); set({ readouts: !s.readouts }); }
    else if (k === 'r') { eat(); restart.value++; }
    else if (k === ' ') { eat(); frozen.value = !frozen.value; }
  };
  const node = (
    <div class="fft-wrap" tabIndex={0} onKeyDown={onKey} aria-label={tr("Spectrum")}>
      <div class="fft-bar" role="toolbar" aria-label={tr("Spectrum settings")}>
        <Sel label={tr("Window")} value={s.window} opts={WINDOWS} on={v => set({ window: v })} title={tr("Window function (W). Flat top reads a level most exactly, Blackman-Harris leaks least, Hann is a good start, rectangular suits a whole number of cycles.")} />
        <Sel label={uiText("Average")} value={s.avg} opts={[{ id: 'off', label: 'Off' }, { id: 'linear', label: 'Linear' }, { id: 'exp', label: 'Exponential' }, { id: 'max', label: 'Max hold' }]} on={v => set({ avg: v as AvgMode })} title={uiText("Averaging in power (A). Max hold keeps the largest value in every bin.")} />
        {(s.avg === 'linear' || s.avg === 'exp') && <Sel label={tr("Count")} value={s.avgCount} opts={[2, 4, 8, 16, 32].map(c => ({ id: c, label: String(c) }))} on={v => set({ avgCount: Number(v) })} />}
        <Sel label={tr("Unit")} value={s.unit} opts={FFT_UNITS} on={v => set({ unit: v as FftUnit })} title={tr("Level of each bin as an RMS value (U). dBV is relative to 1 V rms, dBm to 1 mW in the load.")} />
        {s.unit === 'dBm' && quantity === 'V' && (
          <label class="fft-sel" title={tr("Load the power is read into, in ohms. 50, 75, 600 or a typed value.")}>
            <span>{uiText("Load")}</span>
            <input class="input sm" style="width:70px" aria-label={tr("Load in ohms")} value={loadText} spellcheck={false}
              onInput={e => { const t = (e.currentTarget as HTMLInputElement).value; setLoadText(t); const v = parseEng(t.replace(/\s*(ohms?|Ω)\s*$/i, '')); if (Number.isFinite(v) && v > 0) set({ load: v }); }} />
            <span>Ω</span>
          </label>
        )}
        {ctl('log', s.log, 'Log f', 'Logarithmic frequency axis (L). Off: linear.')}
        {ctl('peaks', s.peaks, 'Peaks', 'Mark the strongest tones with frequency and level (P)')}
        {ctl('harmonics', s.harmonics, 'Harmonics', 'Mark the fundamental and its harmonics (H)')}
        {ctl('readouts', s.readouts, 'Distortion', 'Show THD, THD+N, SNR, SINAD, SFDR of the strongest tone (D)')}
        <button class={'chip' + (fz ? ' on' : '')} aria-pressed={fz} title={tr("Freeze the picture (Space)")} onClick={() => { frozen.value = !fz; }}>{fz ? uiText("Frozen") : uiText("Freeze")}</button>
        <button class="chip" title={tr("Start the averaging and max hold again (R)")} onClick={() => { restart.value++; }}>{tr("Restart")}</button>
      </div>
      <div class="fft-plot">
        <WaveView x={r.f} xUnit="Hz" xLog={s.log} panes={[{ series, yRange }]} marks={marks} cursors={scopeCursors.value} readout={scopeCursors.value} resetKey={scopeReset.value} zoomCmd={scopeZoom.value} />
      </div>
      <div class="fft-read" aria-label={tr("Distortion figures and record")}>
        {s.readouts && <Readouts d={r.dist} r={r} s={s} />}
        <span class="fft-info" title={uiText("{1} window, {2} points over {3}. Bin spacing 1/T. The resolution bandwidth is the window's noise bandwidth times the bin spacing.", info.label, r.sp.n.toLocaleString('en-US'), eng(r.span, 's', 4))}>
          {`${r.name}  ·  ${r.sp.n.toLocaleString('en-US')} pts  ·  ${eng(r.span, 's', 3)}  ·  fs ${eng(1 / r.sp.dt, 'Hz', 3)}  ·  Δf ${eng(df, 'Hz', 3)}  ·  RBW ${eng(rbw(r.sp), 'Hz', 3)}${avgText}`}
        </span>
      </div>
    </div>
  );
  m.view = { r, sk, node };
  return node;
}
