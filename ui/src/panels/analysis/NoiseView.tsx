import { uiText, tr } from '@/locales/language';
// Result of a noise analysis: the output (or input-referred) noise density on log-log axes with each part's share stacked
// beneath it, the noise integrated over a band (the sweep, or a band typed here), and a table of what each part adds.
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { eng, parseEng } from '@/shell/format';
import { saveCsv } from './AnalysisView';
import { bandRms, noiseCsv } from './noisePz';
import { hoverTrace } from './state';
import type { AnalysisResult, NoiseData } from './types';
import './noisepz.css';

type NoiseRes = Extract<AnalysisResult, { kind: 'noise' }>;
/** Parts drawn on their own in the stack; the rest are summed as "Other parts". */
const STACK = 6;
const COLOURS = ['--tr1', '--tr2', '--tr4', '--tr5', '--tr6', '--tr3'];

function css(name: string, fallback: string) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback; }
const dens = (v: number, u: string) => (isFinite(v) ? `${eng(v, u, 4)}/√Hz` : '–');

interface Layer { name: string; colour: string; d: Float64Array }

/** The stacked layers (each part's density, the rest summed in power) and the total, in the chosen reference. */
function layersOf(n: NoiseData, input: boolean): { layers: Layer[]; total: Float64Array } {
  const g = (i: number) => (input ? (n.gain[i] > 0 ? 1 / n.gain[i] : NaN) : 1);
  const scale = (a: Float64Array) => a.map((v, i) => v * g(i));
  // (one part left over is drawn on its own, not as "Other parts (1)")
  const k = n.parts.length === STACK + 1 ? STACK + 1 : STACK;
  const top = n.parts.slice(0, k), rest = n.parts.slice(k);
  const layers: Layer[] = top.map((p, k) => ({ name: p.name, colour: k < COLOURS.length ? css(COLOURS[k], '#888') : css('--muted', '#888'), d: scale(p.density) }));
  if (rest.length) {
    const d = new Float64Array(n.f.length);
    for (const p of rest) for (let i = 0; i < d.length; i++) d[i] += p.density[i] ** 2;
    layers.push({ name: `Other parts (${rest.length})`, colour: css('--muted', '#888'), d: scale(d.map(Math.sqrt)) });
  }
  return { layers, total: scale(n.onoise) };
}

/** Plot geometry shared by the drawing and the hover: left margin, right margin, density panel height, gap. */
const PL = 74, PR = 12, PT = 10, SHARE_H = 120, GAP = 38;

function draw(cv: HTMLCanvasElement, n: NoiseData, input: boolean, band: [number, number], hover: number | null) {
  const dpr = window.devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight;
  if (!w || !h) return;
  cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
  const g = cv.getContext('2d')!;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.fillStyle = css('--scope-bg', '#0D0D0D'); g.fillRect(0, 0, w, h);
  const { layers, total } = layersOf(n, input);
  const f = n.f, N = f.length;
  if (N < 2) return;
  const pw = w - PL - PR, ph = h - PT - SHARE_H - GAP - 18, sT = PT + ph + GAP;
  // the density axis: the total's range and the parts down to 1/1000 of the smallest total
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < N; i++) { const v = total[i]; if (v > 0 && isFinite(v)) { lo = Math.min(lo, v); hi = Math.max(hi, v); } }
  if (!isFinite(lo)) return;
  const floor = lo * 1e-3;
  for (const l of layers) for (let i = 0; i < N; i++) { const v = l.d[i]; if (v > floor && isFinite(v)) lo = Math.min(lo, v); }
  let y0 = Math.floor(Math.log10(lo)), y1 = Math.ceil(Math.log10(hi));
  if (y1 - y0 < 1) { y0 -= 1; y1 += 1; }
  const x0 = Math.log10(f[0]), x1 = Math.log10(f[N - 1]);
  const px = (v: number) => PL + ((Math.log10(v) - x0) / ((x1 - x0) || 1)) * pw;
  const py = (v: number) => PT + (1 - (Math.log10(Math.max(v, 10 ** (y0 - 0.2))) - y0) / (y1 - y0)) * ph;
  const muted = css('--muted', '#888'), rule = css('--rule', '#2A2A2A'), text = css('--text', '#ddd');
  const unit = input ? n.inputUnit : 'V';
  g.font = '10px Barlow, sans-serif'; g.lineWidth = 1;
  // the band integrated: a light wash behind both panels
  const b0 = Math.max(band[0], f[0]), b1 = Math.min(band[1], f[N - 1]);
  if (b1 > b0 && (b0 > f[0] || b1 < f[N - 1])) { g.fillStyle = css('--raised', '#222'); g.fillRect(px(b0), PT, px(b1) - px(b0), sT + SHARE_H - PT); }
  g.save(); g.beginPath(); g.rect(PL, PT, pw, ph); g.clip(); g.restore();
  g.textAlign = 'right'; g.textBaseline = 'middle';
  const ystep = Math.max(1, Math.ceil((y1 - y0) / 7));
  for (let e = y0; e <= y1; e += ystep) { const y = py(10 ** e); g.strokeStyle = rule; g.beginPath(); g.moveTo(PL, y); g.lineTo(PL + pw, y); g.stroke(); g.fillStyle = muted; g.fillText(dens(10 ** e, unit), PL - 4, y); }
  for (const pct of [0, 50, 100]) { const y = sT + (1 - pct / 100) * SHARE_H; g.strokeStyle = rule; g.beginPath(); g.moveTo(PL, y); g.lineTo(PL + pw, y); g.stroke(); g.fillStyle = muted; g.fillText(`${pct} %`, PL - 4, y); }
  g.textAlign = 'center'; g.textBaseline = 'top';
  const xstep = Math.max(1, Math.ceil((Math.ceil(x1) - Math.floor(x0)) / 10));
  for (let e = Math.ceil(x0); e <= x1 + 1e-9; e += xstep) {
    const x = px(10 ** e); g.strokeStyle = rule;
    g.beginPath(); g.moveTo(x, PT); g.lineTo(x, PT + ph); g.moveTo(x, sT); g.lineTo(x, sT + SHARE_H); g.stroke();
    g.fillStyle = muted; g.fillText(eng(10 ** e, 'Hz', 3), x, PT + ph + 4); g.fillText(eng(10 ** e, 'Hz', 3), x, sT + SHARE_H + 4);
  }
  g.textAlign = 'left'; g.fillStyle = muted; g.fillText('Share of the noise power', PL, sT - 14);
  // each part's own density, then the total on top
  const line = (d: Float64Array) => { g.beginPath(); let pen = false; for (let i = 0; i < N; i++) { const v = d[i]; if (!(v > floor) || !isFinite(v)) { pen = false; continue; } const X = px(f[i]), Y = py(v); if (pen) g.lineTo(X, Y); else { g.moveTo(X, Y); pen = true; } } g.stroke(); };
  g.lineWidth = 1.5;
  for (const l of layers) { g.strokeStyle = l.colour; line(l.d); }
  g.lineWidth = 2.5; g.strokeStyle = text; line(total);
  // stacked shares of the noise power (they add up to the total's)
  const below = new Float64Array(N);
  const tot2 = total.map(v => v * v);
  for (const l of layers) {
    const upper = below.map((b, i) => b + (isFinite(l.d[i]) && tot2[i] > 0 ? (l.d[i] * l.d[i]) / tot2[i] : 0));
    g.beginPath();
    for (let i = 0; i < N; i++) { const X = px(f[i]), Y = sT + (1 - Math.min(1, upper[i])) * SHARE_H; if (i) g.lineTo(X, Y); else g.moveTo(X, Y); }
    for (let i = N - 1; i >= 0; i--) g.lineTo(px(f[i]), sT + (1 - Math.min(1, below[i])) * SHARE_H);
    g.closePath(); g.fillStyle = l.colour; g.globalAlpha = 0.8; g.fill(); g.globalAlpha = 1;
    below.set(upper);
  }
  if (hover !== null) {
    const x = px(f[hover]);
    g.lineWidth = 1; g.strokeStyle = css('--accent', '#FF6B00'); g.setLineDash([3, 3]);
    g.beginPath(); g.moveTo(x, PT); g.lineTo(x, PT + ph); g.moveTo(x, sT); g.lineTo(x, sT + SHARE_H); g.stroke(); g.setLineDash([]);
  }
}

export function NoiseView({ r }: { r: NoiseRes }) {
  const n = r.noise;
  const [input, setInput] = useState(false);
  const [f1t, setF1] = useState(''), [f2t, setF2] = useState('');
  const [hover, setHover] = useState<number | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const cv = useRef<HTMLCanvasElement>(null);
  const N = n.f.length;
  const fmin = N ? n.f[0] : 0, fmax = N ? n.f[N - 1] : 0;
  const pf = (t: string, d: number) => { const v = parseEng(t); return t.trim() && isFinite(v) && v > 0 ? v : d; };
  const band: [number, number] = [pf(f1t, fmin), pf(f2t, fmax)];
  const badBand = !(band[1] > band[0]);
  const whole = band[0] <= fmin && band[1] >= fmax;
  const { layers } = useMemo(() => layersOf(n, input), [n, input]);
  // totals over the band: the engine's own over the whole sweep, else integrated here with the same rule
  const tot = useMemo(() => {
    if (badBand) return null;
    const out = whole ? n.onoiseTotal : bandRms(n.f, n.onoise, band[0], band[1]);
    const inp = whole ? n.inoiseTotal : bandRms(n.f, n.inoise, band[0], band[1]);
    const parts = n.parts.map(p => ({ p, rms: whole ? p.total : bandRms(n.f, p.density, band[0], band[1]) }));
    return { out, inp, parts };
  }, [n, band[0], band[1]]);
  useEffect(() => {
    const c = cv.current;
    if (!c) return;
    const paint = () => draw(c, n, input, band, hover);
    paint();
    const ro = new ResizeObserver(paint);
    ro.observe(c);
    return () => ro.disconnect();
  }, [n, input, band[0], band[1], hover]);
  const onMove = (e: MouseEvent) => {
    const c = cv.current; if (!c || N < 2) return;
    const b = c.getBoundingClientRect(), x = e.clientX - b.left;
    const t = (x - PL) / (b.width - PL - PR);
    if (t < 0 || t > 1) { setHover(null); return; }
    const fx = Math.pow(10, Math.log10(fmin) + t * (Math.log10(fmax) - Math.log10(fmin)));
    let k = 0; for (let i = 1; i < N; i++) if (Math.abs(Math.log(n.f[i] / fx)) < Math.abs(Math.log(n.f[k] / fx))) k = i;
    setHover(k);
  };
  const unit = input ? n.inputUnit : 'V';
  const g = (i: number) => (input ? 1 / n.gain[i] : 1);
  const totalPow = tot ? tot.out ** 2 : 0;
  const bandWords = whole ? `${eng(fmin, 'Hz')} to ${eng(fmax, 'Hz')}` : `${eng(band[0], 'Hz')} to ${eng(band[1], 'Hz')}`;
  return (
    <div class="nz" aria-label={tr("Noise analysis result")}>
      <div class="nz-sum">
        <span>{tr("Noise at")} <b>{n.output}</b>{uiText(", input-referred to") + " "}<b>{n.source}</b>{n.engine === 'ngspice' ? " " + uiText("(ngspice, vendor models)") : ''}</span>
        {tot && <span>{tr("Total output noise")} <b class="nz-big">{eng(tot.out, 'V', 4)} rms</b></span>}
        {tot && <span>{tr("Input-referred")} <b>{eng(tot.inp, n.inputUnit, 4)} rms</b></span>}
        <span>{uiText("over") + " "}<b>{bandWords}</b></span>
        <span class="grow" />
        <button class="btn2 sm" onClick={() => saveCsv('noise.csv', noiseCsv(n))}>{tr("Export CSV")}</button>
      </div>
      <div class="nz-tools">
        <span class="sp-seg" role="radiogroup" aria-label={tr("Noise referred to")}>
          <button role="radio" aria-checked={!input} onClick={() => setInput(false)}>{tr("Output")}</button>
          <button role="radio" aria-checked={input} onClick={() => setInput(true)}>{tr("Input-referred")}</button>
        </span>
        <label class="nz-band">{uiText("Integrate from")}<input class={'input' + (badBand ? ' bad' : '')} aria-label={tr("Band start frequency")} placeholder={eng(fmin, 'Hz')} value={f1t} onInput={e => setF1((e.currentTarget as HTMLInputElement).value)} />{uiText("to") + " "}<input class={'input' + (badBand ? ' bad' : '')} aria-label={uiText("Band stop frequency")} placeholder={eng(fmax, 'Hz')} value={f2t} onInput={e => setF2((e.currentTarget as HTMLInputElement).value)} />
          {!whole && !badBand && <button class="linkbtn" onClick={() => { setF1(''); setF2(''); }}>{tr("Whole sweep")}</button>}
          {badBand && <b class="badtxt">{tr("The stop must be above the start.")}</b>}
        </label>
        {hover !== null && <span class="nz-read" role="status">{uiText("At") + " "}<b>{eng(n.f[hover], 'Hz', 4)}</b>{uiText(": total") + " "}<b>{dens(n.onoise[hover] * g(hover), unit)}</b>{uiText(", gain") + " "}<b>{eng(n.gain[hover], '', 4)}</b></span>}
      </div>
      <div class="nz-plot">
        <canvas ref={cv} class="nz-cv" aria-label={tr("Noise density plot")} onMouseMove={onMove} onMouseLeave={() => setHover(null)} />
        <div class="nz-leg">
          <span><i class="nz-tot" />{tr("Total")}</span>
          {layers.map(l => <span key={l.name} onMouseEnter={() => hoverTrace(`I(${l.name})`)} onMouseLeave={() => hoverTrace(null)}><i style={{ background: l.colour }} />{l.name}{hover !== null ? ` ${dens(l.d[hover], unit)}, ${(100 * (l.d[hover] / (n.onoise[hover] * g(hover))) ** 2).toFixed(1)} %` : ''}</span>)}
        </div>
      </div>
      <div class="nz-card">
        <h3>{tr("What each part adds")}{whole ? '' : uiText(" from {1}", bandWords)}</h3>
        <table class="nz-tab">
          <thead><tr><th>{tr("Part")}</th><th>{tr("Type")}</th><th>{tr("Output noise rms")}</th><th>{tr("Share of the noise power")}</th><th>{tr("Sources")}</th></tr></thead>
          <tbody>
            {tot?.parts.map(({ p, rms }) => (
              <tr key={p.name} class={open === p.name ? 'on' : ''} title={tr("Click for its noise sources. Hover marks the part on the schematic")}
                onMouseEnter={() => hoverTrace(`I(${p.name})`)} onMouseLeave={() => hoverTrace(null)} onClick={() => setOpen(open === p.name ? null : p.name)}>
                <td>{p.name}</td><td>{p.type}</td><td>{eng(rms, 'V', 4)}</td>
                <td><span class="nz-bar"><i style={{ width: `${totalPow > 0 ? Math.min(100, (100 * rms * rms) / totalPow) : 0}%` }} /></span>{totalPow > 0 ? `${((100 * rms * rms) / totalPow).toFixed(1)} %` : '–'}</td>
                <td class="nz-src">{open === p.name || p.sources.length <= 1
                  ? p.sources.map(s => `${s.name} ${eng(whole ? s.total : bandRms(n.f, s.density, band[0], band[1]), 'V', 3)}`).join(', ')
                  : uiText("{1} sources, click to list", p.sources.length)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {n.noiseless.length > 0 && <p class="nz-note">{tr("No noise model, left out:")} {n.noiseless.join(', ')}.</p>}
        {r.note && <p class="nz-note">{r.note}</p>}
      </div>
    </div>
  );
}
