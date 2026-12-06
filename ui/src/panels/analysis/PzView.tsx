import { uiText, tr } from '@/locales/language';
// Result of a pole-zero analysis: the roots on the s-plane (poles x, zeros o; log or linear axes) and a table with each
// root's frequency, Q and damping, the transfer function's gain and how well the roots rebuild the AC response.
import { useMemo, useState } from 'preact/hooks';
import { eng } from '@/shell/format';
import { saveCsv } from './AnalysisView';
import { pzCsv } from './noisePz';
import { pow10 } from './decimate';
import type { AnalysisResult, PzRoot } from './types';
import './noisepz.css';

type PzRes = Extract<AnalysisResult, { kind: 'pz' }>;

/** A root, or a conjugate pair as one row (the one with the positive imaginary part). */
interface Row { kind: 'Pole' | 'Zero'; r: PzRoot; pair: boolean; key: string }
function rowsOf(kind: 'Pole' | 'Zero', list: PzRoot[]): Row[] {
  return list.filter(x => x.im >= 0).map((r, i) => ({ kind, r, pair: r.im > 0 && list.some(y => y.im < 0 && Math.abs(y.re - r.re) <= 1e-9 * Math.hypot(r.re, r.im) && Math.abs(y.im + r.im) <= 1e-9 * Math.abs(r.im)), key: `${kind}${i}` }));
}

const sText = (r: PzRoot, pair: boolean) => {
  const re = r.re === 0 ? '0' : eng(r.re, '', 4);
  if (r.im === 0) return re;
  return `${re} ${pair ? '±' : r.im > 0 ? '+' : '−'} j${eng(Math.abs(r.im), '', 4)}`;
};

/** Symmetric log: sign(v) log10(1 + |v| / v0) / log10(1 + vmax / v0) in -1..1. */
function symlog(v: number, v0: number, vmax: number) {
  return Math.sign(v) * Math.log10(1 + Math.abs(v) / v0) / Math.log10(1 + vmax / v0);
}

function SPlane({ poles, zeros, log, hot, setHot }: { poles: PzRoot[]; zeros: PzRoot[]; log: boolean; hot: string | null; setHot: (k: string | null) => void }) {
  const W = 520, H = 340, cx = W / 2, cy = H / 2, R = Math.min(W, H) / 2 - 26;
  const all = [...poles, ...zeros];
  const mags = all.flatMap(r => [Math.abs(r.re), Math.abs(r.im)]).filter(v => v > 0);
  const vmax = mags.length ? Math.max(...mags) * 1.25 : 1;
  const vmin = mags.length ? Math.min(...mags) : 1;
  // the log scale's linear zone: well inside the smallest root
  const v0 = Math.max(vmin / 10, vmax * 1e-12);
  const map = (v: number) => (log ? symlog(v, v0, vmax) : v / vmax);
  const X = (re: number) => cx + map(re) * (W / 2 - 26);
  const Y = (im: number) => cy - map(im) * R;
  // grid: decades on the log scale, quarters on the linear one
  const ticks: number[] = [];
  if (log) { for (let e = Math.ceil(Math.log10(v0 * 10)); pow10(e) <= vmax; e++) ticks.push(pow10(e)); }
  else { for (let k = 1; k <= 4; k++) ticks.push((vmax * k) / 4.0); }
  // labels on every second decade when there are many
  const every = log ? Math.max(1, Math.ceil(ticks.length / 4)) : 1;
  const shown = ticks.filter((_, i) => (ticks.length - 1 - i) % every === 0);
  return (
    <svg class="pz-plane" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={tr("Poles and zeros on the s-plane")}>
      <rect x="0" y="0" width={W} height={H} class="pz-bg" />
      {ticks.flatMap(t => [t, -t]).map(t => <line key={'x' + t} x1={X(t)} x2={X(t)} y1={10} y2={H - 10} class="pz-grid" />)}
      {ticks.flatMap(t => [t, -t]).map(t => <line key={'y' + t} y1={Y(t)} y2={Y(t)} x1={10} x2={W - 10} class="pz-grid" />)}
      {shown.flatMap(t => [t, -t]).map(t => <text key={'tx' + t} x={X(t)} y={cy + 13} class="pz-tick" text-anchor="middle">{t < 0 ? '−' : ''}{eng(Math.abs(t), '', 2)}</text>)}
      {shown.flatMap(t => [t, -t]).map(t => <text key={'ty' + t} x={cx - 4} y={Y(t) + 3} class="pz-tick" text-anchor="end">{t < 0 ? '−' : ''}j{eng(Math.abs(t), '', 2)}</text>)}
      <line x1={10} x2={W - 10} y1={cy} y2={cy} class="pz-axis" />
      <line x1={cx} x2={cx} y1={10} y2={H - 10} class="pz-axis" />
      <text x={W - 12} y={cy - 6} class="pz-ax" text-anchor="end">{uiText("σ (rad/s)")}</text>
      <text x={cx + 6} y={20} class="pz-ax">{uiText("jω (rad/s)")}</text>
      {zeros.map((z, i) => <circle key={'z' + i} cx={X(z.re)} cy={Y(z.im)} r={hot === `Zero${i}` ? 7 : 5.5} class={'pz-zero' + (hot === `Zero${i}` ? ' on' : '')}
        onMouseEnter={() => setHot(`Zero${i}`)} onMouseLeave={() => setHot(null)}><title>{`Zero ${sText(z, false)} rad/s, ${eng(z.f, 'Hz', 4)}`}</title></circle>)}
      {poles.map((p, i) => { const x = X(p.re), y = Y(p.im), d = hot === `Pole${i}` ? 7 : 5.5; return (
        <g key={'p' + i} class={'pz-pole' + (hot === `Pole${i}` ? ' on' : '')} onMouseEnter={() => setHot(`Pole${i}`)} onMouseLeave={() => setHot(null)}>
          <line x1={x - d} y1={y - d} x2={x + d} y2={y + d} /><line x1={x - d} y1={y + d} x2={x + d} y2={y - d} />
          <title>{`Pole ${sText(p, false)} rad/s, ${eng(p.f, 'Hz', 4)}${p.q ? `, Q ${p.q.toPrecision(4)}` : ''}`}</title>
        </g>); })}
    </svg>
  );
}

export function PzView({ r }: { r: PzRes }) {
  const z = r.pz;
  const [log, setLog] = useState(true);
  const [hot, setHot] = useState<string | null>(null);
  const rows = useMemo(() => [...rowsOf('Pole', z.poles), ...rowsOf('Zero', z.zeros)], [z]);
  const unstable = z.poles.some(p => p.re > 0);
  // the index of a row's root in its list, for the plot's highlight
  const idx = (row: Row) => (row.kind === 'Pole' ? z.poles : z.zeros).indexOf(row.r);
  return (
    <div class="nz" aria-label={tr("Pole-zero analysis result")}>
      <div class="nz-sum">
        <span>{tr("Transfer function")} <b>{z.transfer}</b>{z.engine === 'ngspice' ? " " + uiText("(ngspice, vendor models)") : ''}</span>
        <span><b>{z.poles.length}</b> {tr("pole")}{z.poles.length === 1 ? '' : 's'}, <b>{z.zeros.length}</b>{" " + uiText("zero")}{z.zeros.length === 1 ? '' : 's'}</span>
        {z.dcGain !== null && z.dcGain !== undefined && <span>{tr("DC gain")} <b>{eng(z.dcGain, '', 5)}</b></span>}
        {z.gain !== null && <span>H(s) = <b>{eng(z.gain, '', 5)}</b> · Π(s − z) / Π(s − p)</span>}
        {unstable && <span class="pz-unstable">{tr("A pole in the right half plane: the circuit is unstable")}</span>}
        <span class="grow" />
        <span class="sp-seg" role="radiogroup" aria-label={tr("Axes")}>
          <button role="radio" aria-checked={log} onClick={() => setLog(true)}>{tr("Log axes")}</button>
          <button role="radio" aria-checked={!log} onClick={() => setLog(false)}>{tr("Linear axes")}</button>
        </span>
        <button class="btn2 sm" onClick={() => saveCsv('pole-zero.csv', pzCsv(z))}>{tr("Export CSV")}</button>
      </div>
      <div class="pz-grid2">
        <div class="nz-card"><SPlane poles={z.poles} zeros={z.zeros} log={log} hot={hot} setHot={setHot} />
          <div class="nz-leg"><span><i class="pz-k-pole" />{tr("Pole")}</span><span><i class="pz-k-zero" />Zero</span>{log && <span>{tr("Axes: symmetric log (decades), so roots far apart all show")}</span>}</div>
        </div>
        <div class="nz-card">
          <table class="nz-tab">
            <thead><tr><th>{tr("Root")}</th><th>s (rad/s)</th><th>{tr("Frequency")}</th><th>Q</th><th>{uiText("Damping ζ")}</th></tr></thead>
            <tbody>{rows.map(row => {
              const q = row.r.q ?? null, zeta = q && isFinite(q) ? 1 / (2 * q) * Math.sign(-row.r.re || 1) : null;
              const k = `${row.kind}${idx(row)}`;
              return (
                <tr key={row.key} class={hot === k ? 'on' : ''} onMouseEnter={() => setHot(k)} onMouseLeave={() => setHot(null)}>
                  <td>{row.kind}{row.pair ? " " + uiText("pair") : ''}{row.r.re > 0 ? " " + uiText("(right half)") : ''}</td>
                  <td>{sText(row.r, row.pair)}</td>
                  <td>{eng(row.r.f, 'Hz', 4)}</td>
                  <td>{q !== null && isFinite(q) ? q.toPrecision(4) : '–'}</td>
                  <td>{zeta !== null ? zeta.toPrecision(3) : '–'}</td>
                </tr>);
            })}</tbody>
          </table>
          {!rows.length && <p class="nz-note">{tr("No finite poles or zeros: the transfer function is a constant.")}</p>}
          {z.check !== null && <p class="nz-note">{tr("Check: the response rebuilt from these roots matches a direct AC solve to")} {z.check < 1e-12 ? uiText("round-off") : uiText("{1} (relative)", z.check.toPrecision(2))}.</p>}
          {r.note && <p class="nz-note">{r.note}</p>}
        </div>
      </div>
    </div>
  );
}
