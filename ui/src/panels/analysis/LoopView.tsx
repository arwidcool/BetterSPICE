import { uiText, tr } from '@/locales/language';
// Result of a loop-gain analysis: the Bode plot of the loop gain T (magnitude above, phase below) with the crossover,
// the phase margin and the gain margin marked on it, the numbers in a header, and every crossing in a table.
import { useEffect, useRef, useState } from 'preact/hooks';
import { eng } from '@/shell/format';
import { saveCsv } from './AnalysisView';
import { loopCsv } from './loopGain';
import type { AnalysisResult, LoopData } from './types';
import './noisepz.css';

type LoopRes = Extract<AnalysisResult, { kind: 'loop' }>;

function css(name: string, fallback: string) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback; }
/** A number to `d` decimals, never "-0.00". */
const fix = (v: number, d: number) => (Math.abs(v) < 0.5 * 10 ** -d ? 0 : v).toFixed(d);
const deg = (v: number | null, d = 1) => (v === null || !isFinite(v) ? '–' : `${fix(v, d)}°`);
const dB = (v: number | null, d = 1) => (v === null || !isFinite(v) ? '–' : `${fix(v, d)} dB`);

/** Plot geometry shared by the drawing and the hover: left margin, right margin, top, gap between the panels. */
const PL = 64, PR = 14, PT = 12, GAP = 30, AXIS = 18;
/** |T| below this (dB) is no loop gain at all (bs_engine::loopgain ZERO_DB). */
const ZERO_DB = -250;

/** Round a range outwards to multiples of `step`, at least `min` wide. */
function axis(lo: number, hi: number, step: number, min: number): [number, number] {
  let a = Math.floor(lo / step) * step, b = Math.ceil(hi / step) * step;
  if (b - a < min) { const m = (a + b) / 2; a = Math.floor((m - min / 2) / step) * step; b = a + Math.ceil(min / step) * step; }
  return [a, b];
}

function draw(cv: HTMLCanvasElement, d: LoopData, hover: number | null) {
  const dpr = window.devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight;
  if (!w || !h) return;
  cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
  const g = cv.getContext('2d')!;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.fillStyle = css('--scope-bg', '#0D0D0D'); g.fillRect(0, 0, w, h);
  const f = d.f, N = f.length;
  if (N < 2) return;
  const pw = w - PL - PR, ph = (h - PT - GAP - AXIS) / 2, pT = PT + ph + GAP;
  const fin = (a: Float64Array) => Array.from(a).filter(isFinite);
  // where T is zero (the -300 dB floor) its phase means nothing: not drawn, not in the axis
  const live = (i: number) => d.magDb[i] > ZERO_DB;
  const mags = fin(d.magDb), phs = fin(d.phaseDeg.map((v, i) => (live(i) ? v : NaN)));
  if (!mags.length) return;
  const [m0, m1] = axis(Math.max(Math.min(...mags), Math.max(...mags) - 200), Math.max(...mags, 0), 20, 40);
  const [p0, p1] = phs.length ? axis(Math.min(...phs, -180), Math.max(...phs, 0), 45, 180) : [-180, 0];
  const x0 = Math.log10(f[0]), x1 = Math.log10(f[N - 1]);
  const px = (v: number) => PL + ((Math.log10(v) - x0) / ((x1 - x0) || 1)) * pw;
  const my = (v: number) => PT + (1 - (Math.min(Math.max(v, m0), m1) - m0) / (m1 - m0)) * ph;
  const py = (v: number) => pT + (1 - (Math.min(Math.max(v, p0), p1) - p0) / (p1 - p0)) * ph;
  const muted = css('--muted', '#888'), rule = css('--rule', '#2A2A2A'), text = css('--text', '#ddd'), accent = css('--accent', '#FF6B00');
  g.font = '10px Barlow, sans-serif'; g.lineWidth = 1;
  // grid and labels
  g.textAlign = 'right'; g.textBaseline = 'middle';
  const mstep = (m1 - m0) / 20 > 8 ? 40 : 20;
  for (let v = m0; v <= m1 + 1e-9; v += mstep) { const y = my(v); g.strokeStyle = rule; g.beginPath(); g.moveTo(PL, y); g.lineTo(PL + pw, y); g.stroke(); g.fillStyle = muted; g.fillText(`${v} dB`, PL - 4, y); }
  const pstep = (p1 - p0) / 45 > 8 ? 90 : 45;
  for (let v = p0; v <= p1 + 1e-9; v += pstep) { const y = py(v); g.strokeStyle = rule; g.beginPath(); g.moveTo(PL, y); g.lineTo(PL + pw, y); g.stroke(); g.fillStyle = muted; g.fillText(`${v}°`, PL - 4, y); }
  g.textAlign = 'center'; g.textBaseline = 'top';
  const xstep = Math.max(1, Math.ceil((Math.ceil(x1) - Math.floor(x0)) / 10));
  for (let e = Math.ceil(x0); e <= x1 + 1e-9; e += xstep) {
    const x = px(10 ** e); g.strokeStyle = rule;
    g.beginPath(); g.moveTo(x, PT); g.lineTo(x, PT + ph); g.moveTo(x, pT); g.lineTo(x, pT + ph); g.stroke();
    g.fillStyle = muted; g.fillText(eng(10 ** e, 'Hz', 3), x, pT + ph + 4);
  }
  // panel names in the top right corner (the curves start top left)
  g.textAlign = 'right'; g.textBaseline = 'alphabetic'; g.fillStyle = muted;
  g.fillText('|T|', PL + pw - 4, PT + 11); g.fillText('Phase of T', PL + pw - 4, pT + 11);
  g.textAlign = 'left';
  // the stability references: 0 dB and -180 degrees (and -540 when the phase goes that far)
  g.strokeStyle = muted; g.setLineDash([4, 3]);
  g.beginPath(); g.moveTo(PL, my(0)); g.lineTo(PL + pw, my(0));
  for (let v = -180; v >= p0; v -= 360) { g.moveTo(PL, py(v)); g.lineTo(PL + pw, py(v)); }
  g.stroke(); g.setLineDash([]);
  // the curves
  const line = (a: Float64Array, y: (v: number) => number) => { g.beginPath(); let pen = false; for (let i = 0; i < N; i++) { const v = a[i]; if (!isFinite(v)) { pen = false; continue; } const X = px(f[i]), Y = y(v); if (pen) g.lineTo(X, Y); else { g.moveTo(X, Y); pen = true; } } g.stroke(); };
  g.save(); g.beginPath(); g.rect(PL, PT, pw, ph); g.clip(); g.lineWidth = 2; g.strokeStyle = css('--tr1', '#5AA9FF'); line(d.magDb, my); g.restore();
  g.save(); g.beginPath(); g.rect(PL, pT, pw, ph); g.clip(); g.lineWidth = 2; g.strokeStyle = css('--tr2', '#3FD18B'); line(d.phaseDeg.map((v, i) => (live(i) ? v : NaN)), py); g.restore();
  // the margins
  g.lineWidth = 2; g.strokeStyle = accent; g.fillStyle = accent;
  const dot = (x: number, y: number) => { g.beginPath(); g.arc(x, y, 3.5, 0, 2 * Math.PI); g.fill(); };
  const label = (s: string, x: number, y: number) => { g.font = '600 11px Barlow, sans-serif'; const tw = g.measureText(s).width; const lx = x + 6 + tw > PL + pw ? x - 6 - tw : x + 6; g.fillText(s, lx, y); g.font = '10px Barlow, sans-serif'; };
  const fc = d.crossover;
  if (fc !== null && fc >= f[0] && fc <= f[N - 1]) {
    const x = px(fc), pc = d.phaseMargin !== null ? d.phaseMargin - 180 : NaN;
    g.setLineDash([2, 3]); g.lineWidth = 1; g.beginPath(); g.moveTo(x, PT); g.lineTo(x, pT + ph); g.stroke(); g.setLineDash([]); g.lineWidth = 2;
    dot(x, my(0));
    label(`Crossover ${eng(fc, 'Hz', 3)}`, x, my(0) - 6);
    if (isFinite(pc)) {
      // the phase margin: from the phase at the crossover down (or up) to the -180 degree line nearest it
      const ref = -180 + 360 * Math.round((pc + 180) / 360);
      g.beginPath(); g.moveTo(x, py(pc)); g.lineTo(x, py(ref)); g.stroke();
      dot(x, py(pc));
      label(`Phase margin ${deg(d.phaseMargin)}`, x, (py(pc) + py(ref)) / 2 + 4);
    }
  }
  const fg = d.gainMarginF;
  if (fg !== null && d.gainMargin !== null && fg >= f[0] && fg <= f[N - 1]) {
    const x = px(fg), m = -d.gainMargin;
    g.setLineDash([2, 3]); g.lineWidth = 1; g.beginPath(); g.moveTo(x, PT); g.lineTo(x, pT + ph); g.stroke(); g.setLineDash([]); g.lineWidth = 2;
    g.beginPath(); g.moveTo(x, my(m)); g.lineTo(x, my(0)); g.stroke();
    dot(x, my(m));
    dot(x, py(-180 + 360 * Math.round((d.phaseDeg[Math.max(0, Math.min(N - 1, nearest(f, fg)))] + 180) / 360)));
    label(`Gain margin ${dB(d.gainMargin)}`, x, (my(m) + my(0)) / 2 + 4);
  }
  if (hover !== null) {
    const x = px(f[hover]);
    g.lineWidth = 1; g.strokeStyle = text; g.setLineDash([3, 3]);
    g.beginPath(); g.moveTo(x, PT); g.lineTo(x, PT + ph); g.moveTo(x, pT); g.lineTo(x, pT + ph); g.stroke(); g.setLineDash([]);
  }
}

/** Index of the sweep point nearest `x` (log scale). */
function nearest(f: Float64Array, x: number): number {
  let k = 0;
  for (let i = 1; i < f.length; i++) if (Math.abs(Math.log(f[i] / x)) < Math.abs(Math.log(f[k] / x))) k = i;
  return k;
}

export function LoopView({ r }: { r: LoopRes }) {
  const d = r.loop;
  const [hover, setHover] = useState<number | null>(null);
  const cv = useRef<HTMLCanvasElement>(null);
  const N = d.f.length;
  useEffect(() => {
    const c = cv.current;
    if (!c) return;
    const paint = () => draw(c, d, hover);
    paint();
    const ro = new ResizeObserver(paint);
    ro.observe(c);
    return () => ro.disconnect();
  }, [d, hover]);
  const onMove = (e: MouseEvent) => {
    const c = cv.current; if (!c || N < 2) return;
    const b = c.getBoundingClientRect(), t = (e.clientX - b.left - PL) / (b.width - PL - PR);
    if (t < 0 || t > 1) { setHover(null); return; }
    setHover(nearest(d.f, Math.pow(10, Math.log10(d.f[0]) + t * (Math.log10(d.f[N - 1]) - Math.log10(d.f[0])))));
  };
  const pmLow = d.phaseMargin !== null && d.phaseMargin < 45;
  const unstable = (d.phaseMargin !== null && d.phaseMargin <= 0) || (d.gainMargin !== null && d.gainMargin <= 0);
  const gains = d.crossings.filter(c => c.kind === 'gain').length;
  return (
    <div class="nz" aria-label={tr("Loop gain result")}>
      <div class="nz-sum">
        <span>{tr("Loop gain T, broken at")} <b>{d.breakDesc}</b>{d.engine === 'ngspice' ? " " + uiText("(ngspice, vendor models)") : ''}</span>
        <span>{tr("Crossover")} <b class="nz-big">{d.crossover !== null ? eng(d.crossover, 'Hz', 4) : uiText("none in the sweep")}</b></span>
        <span>{tr("Phase margin")} <b class={'nz-big' + (pmLow ? ' warnfig' : '')}>{deg(d.phaseMargin)}</b></span>
        {/* (a margin at or below zero says so where it is read: the loop is unstable at this gain, HX2-8) */}
        <span>{tr("Gain margin")} <b class={d.gainMargin !== null && d.gainMargin <= 0 ? 'warnfig' : undefined}>{d.gainMargin !== null ? `${dB(d.gainMargin)} at ${eng(d.gainMarginF!, 'Hz', 4)}${d.gainMargin <= 0 ? ': at or below zero, the loop is unstable at this gain' : ''}` : d.crossover !== null ? uiText("none (the phase stays above -180°)") : uiText("none")}</b></span>
        <span>{tr("Gain at")} {eng(d.f[0] ?? 0, 'Hz', 3)} <b>{dB(d.lowGainDb)}</b></span>
        <span class="grow" />
        <button class="btn2 sm" onClick={() => saveCsv('loop-gain.csv', loopCsv(d))}>{tr("Export CSV")}</button>
      </div>
      <div class="nz-tools">
        {unstable && <b class="pz-unstable">{uiText("The loop is unstable: a margin is at or below zero.")}</b>}
        {!unstable && pmLow && <span>{tr("Below 45° of phase margin the step response rings.")}</span>}
        {hover !== null && <span class="nz-read" role="status">{uiText("At") + " "}<b>{eng(d.f[hover], 'Hz', 4)}</b>: |T| <b>{dB(d.magDb[hover], 2)}</b>{uiText(", phase") + " "}<b>{deg(d.phaseDeg[hover], 2)}</b></span>}
      </div>
      <div class="nz-plot">
        <canvas ref={cv} class="nz-cv" aria-label={tr("Loop gain Bode plot")} onMouseMove={onMove} onMouseLeave={() => setHover(null)} />
        <div class="nz-leg">
          <span><i style={{ background: css('--tr1', '#5AA9FF') }} />{uiText("|T| in dB")}</span>
          <span><i style={{ background: css('--tr2', '#3FD18B') }} />{tr("Phase of T")}</span>
          <span><i style={{ background: css('--accent', '#FF6B00') }} />{tr("Margins")}</span>
        </div>
      </div>
      <div class="nz-card">
        <h3>{tr("Crossings")}{gains > 1 ? uiText(" (|T| crosses 1 at {1} frequencies: the margin above is at the highest)", gains) : ''}</h3>
        <table class="nz-tab">
          <thead><tr><th>{tr("Where")}</th><th>{tr("Frequency")}</th><th>|T|</th><th>{uiText("Phase")}</th><th>{tr("Margin")}</th></tr></thead>
          <tbody>
            {d.crossings.map((c, i) => (
              <tr key={i}>
                <td>{c.kind === 'gain' ? uiText("|T| = 1 (0 dB)") : uiText("Phase -180°")}</td><td>{eng(c.f, 'Hz', 4)}</td><td>{dB(c.magDb, 2)}</td><td>{deg(c.phaseDeg, 2)}</td>
                <td>{c.kind === 'gain' ? uiText("phase margin {1}", deg(c.margin, 2)) : uiText("gain margin {1}", dB(c.margin, 2))}</td>
              </tr>
            ))}
            {!d.crossings.length && <tr><td colSpan={5}>{tr("No crossing in the sweep.")}</td></tr>}
          </tbody>
        </table>
        <p class="nz-note">{tr("The loop is opened at")} {d.breakDesc}{d.addedSource ? " " + uiText("for the analysis only (the circuit is not changed)") : ''}{uiText(". The signal leaves the break into") + " "}{d.enters || uiText("the loop")} {tr("and comes back from")} {d.returns || uiText("the loop")}{uiText(". Double injection (Tian, Middlebrook): exact also where the parts at the break load each other.")}</p>
        {r.note && <p class="nz-note">{r.note}</p>}
      </div>
    </div>
  );
}
