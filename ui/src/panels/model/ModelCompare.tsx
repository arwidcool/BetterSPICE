import { uiText, tr } from '@/locales/language';
// Compare two or three candidate models in the Assign model dialog: their key curves overlaid (diode I-V, MOSFET Id-Vgs
// and Rds(on), BJT hFE) and their key figures side by side. Lines: the live-view model of each part (its fitted
// parameters). Dots: the catalog's bench results on the vendor model in ngspice. Curves: compareCurves.ts.
import { useEffect, useState } from 'preact/hooks';
import { partDocs, type Model } from '@/panels/library/catalog';
import { loadFit } from '@/panels/library/fits';
import { loadStored, figuresFor, descOfModel } from '@/panels/library/figureStore';
import { fmtValue, type KeyFigureSet } from '@/panels/library/keyfigures';
import { chartsFor, seriesFor, axisRange, ticks, familyOf, type ChartSpec, type Series, type Pt } from './compareCurves';

/** Series colours: the scope's trace tokens (accent first). */
export const COMPARE_COLORS = ['var(--tr3)', 'var(--tr4)', 'var(--tr1)'];
export const MAX_COMPARE = 3;

interface Loaded { m: Model; params?: Record<string, number>; bench?: Record<string, number | string>; set?: KeyFigureSet }

async function loadOne(m: Model): Promise<Loaded> {
  const [fit, stored] = await Promise.all([m.id ? loadFit(m) : undefined, loadStored(m.kind)]);
  const d = descOfModel(m);
  const st = d ? await figuresFor(d) : undefined;
  // a BetterSPICE part (.bspart) carries its live-view values itself
  const own = m.dialect === 'BSPART' ? partDocs.get(m.mpn)?.model?.live?.p : undefined;
  const params = (fit?.params ?? (own && typeof own === 'object' ? own : undefined)) as Record<string, number> | undefined;
  return { m, params, bench: m.id ? stored?.[m.id] : undefined, set: st?.set };
}

const W = 620, H = 210, L = 58, R = 12, T = 10, B = 34;

function Chart({ spec, rows }: { spec: ChartSpec; rows: { color: string; s: Series; mpn: string }[] }) {
  const xs = rows.flatMap(r => [...r.s.line, ...r.s.points].map(p => p.x));
  const ys = rows.flatMap(r => [...r.s.line, ...r.s.points].map(p => p.y));
  const xr = axisRange(xs, spec.x.log), yr = axisRange(ys, spec.y.log);
  const map = (v: number, [a, b]: [number, number], log: boolean, p0: number, p1: number) => {
    const t = log ? (Math.log10(v) - Math.log10(a)) / (Math.log10(b) - Math.log10(a)) : (v - a) / (b - a);
    return p0 + (p1 - p0) * t;
  };
  const X = (v: number) => map(v, xr, spec.x.log, L, W - R);
  const Y = (v: number) => map(v, yr, spec.y.log, H - B, T);
  const inside = (p: Pt) => p.x >= xr[0] && p.x <= xr[1] && p.y >= yr[0] && p.y <= yr[1] && (!spec.y.log || p.y > 0) && (!spec.x.log || p.x > 0);
  const tx = ticks(xr, spec.x.log), ty = ticks(yr, spec.y.log);
  const lab = (v: number, unit: string) => fmtValue(v, unit, undefined, 3).replace(/⁠/g, '');
  const empty = rows.every(r => !r.s.line.length && !r.s.points.length);
  return (
    <figure class="cmp-chart" data-cmp-chart={spec.id}>
      <figcaption><b>{spec.title}</b><span>{spec.cond}</span></figcaption>
      {empty ? <div class="insp-note">{tr("No curve or bench result for these models.")}</div> :
        <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${spec.title}: ${rows.map(r => r.mpn).join(', ')}`}>
          {ty.map(v => <line key={'gy' + v} class="cmp-grid" x1={L} x2={W - R} y1={Y(v)} y2={Y(v)} />)}
          {tx.map(v => <line key={'gx' + v} class="cmp-grid" x1={X(v)} x2={X(v)} y1={T} y2={H - B} />)}
          <rect class="cmp-frame" x={L} y={T} width={W - L - R} height={H - T - B} />
          {ty.map(v => <text key={'ty' + v} class="cmp-tk" x={L - 6} y={Y(v) + 3.5} text-anchor="end">{lab(v, spec.y.unit)}</text>)}
          {tx.map(v => <text key={'tx' + v} class="cmp-tk" x={X(v)} y={H - B + 14} text-anchor="middle">{lab(v, spec.x.unit)}</text>)}
          <text class="cmp-axis" x={(L + W - R) / 2} y={H - 4} text-anchor="middle">{spec.x.label}{spec.x.unit ? ` (${spec.x.unit})` : ''}</text>
          <text class="cmp-axis" x={12} y={(T + H - B) / 2} text-anchor="middle" transform={`rotate(-90 12 ${(T + H - B) / 2})`}>{spec.y.label}{spec.y.unit ? ` (${spec.y.unit})` : ''}</text>
          {rows.map((r, i) => {
            const pts = r.s.line.filter(inside);
            return (
              <g key={i} data-cmp-series={r.mpn}>
                {pts.length > 1 && <polyline class="cmp-line" style={{ stroke: r.color }} stroke-dasharray={i === 2 ? '6 3' : undefined} points={pts.map(p => `${X(p.x).toFixed(1)},${Y(p.y).toFixed(1)}`).join(' ')} />}
                {r.s.points.filter(inside).map((p, j) => <circle key={j} class="cmp-dot" cx={X(p.x)} cy={Y(p.y)} r={3.5} style={{ stroke: r.color }}><title>{`${r.mpn}: ${lab(p.x, spec.x.unit)}, ${lab(p.y, spec.y.unit)} (bench)`}</title></circle>)}
              </g>
            );
          })}
        </svg>}
    </figure>
  );
}

/** Two or three models side by side. `onAssign` assigns one, `onRemove` takes one out of the comparison. */
export function ModelCompare({ list, onAssign, onRemove, onClear }: { list: Model[]; onAssign: (m: Model) => void; onRemove: (m: Model) => void; onClear: () => void }) {
  const [loaded, setLoaded] = useState<Loaded[] | null>(null);
  const key = list.map(m => m.id ?? m.mpn).join('|');
  useEffect(() => {
    let live = true;
    setLoaded(null);
    void Promise.all(list.map(loadOne)).then(r => { if (live) setLoaded(r); });
    return () => { live = false; };
  }, [key]);
  const fam = familyOf(list[0]?.kind ?? '');
  const charts = fam && list.every(m => familyOf(m.kind) === fam) ? chartsFor(list[0].kind) : [];
  // figure rows in the order of the first set that has them, every model's value in its column
  const labels: { id: string; label: string; cond?: string }[] = [];
  for (const l of loaded ?? []) for (const f of l.set?.figures ?? []) if (!labels.some(x => x.id === f.id)) labels.push({ id: f.id, label: f.label, cond: f.source === 'datasheet' ? undefined : f.cond });
  return (
    <div class="cmp" data-cmp>
      <div class="cmp-h">
        <h3>{tr("Compare")} {list.length} {tr("models")}</h3>
        <button class="linkbtn" onClick={onClear}>{tr("Clear")}</button>
      </div>
      <div class="cmp-legend">
        {list.map((m, i) => (
          <div key={m.id ?? m.mpn} class="cmp-key" data-cmp-key={m.mpn}>
            <i class="cmp-sw" style={{ background: COMPARE_COLORS[i] }} />
            <b>{m.mpn}</b><span class="muted">{m.mfr || m.desc}</span>
            <button class="btn2" onClick={() => onAssign(m)}>{tr("Assign")}</button>
            <button class="linkbtn" aria-label={uiText("Remove {1} from the comparison", m.mpn)} title={tr("Remove from the comparison")} onClick={() => onRemove(m)}>{tr("Remove")}</button>
          </div>
        ))}
      </div>
      {!loaded ? <div class="insp-note">{tr("Loading the models…")}</div> : <>
        {charts.map(c => <Chart key={c.id} spec={c} rows={loaded.map((l, i) => ({ color: COMPARE_COLORS[i], mpn: l.m.mpn, s: seriesFor(c, l.m.kind, l.params, l.bench) }))} />)}
        {charts.length > 0 && <p class="cmp-note">{tr("Lines are the live-view model of each part, from its fitted parameters. Dots are bench results measured on the vendor model in ngspice.")}{loaded.map(l => ({ l, n: charts.map(c => seriesFor(c, l.m.kind, l.params, l.bench).note).find(Boolean) })).filter(x => x.n).map(x => ` ${x.l.m.mpn}: ${x.n}.`).join('')}</p>}
        {!charts.length && <p class="cmp-note">{fam ? uiText("These models are of different kinds, so no curves are drawn.") : uiText("No curves for this kind of part.")} {tr("Their key figures are below.")}</p>}
        <table class="cmp-tab">
          <thead><tr><th />{loaded.map((l, i) => <th key={i} style={{ borderTopColor: COMPARE_COLORS[i] }}>{l.m.mpn}</th>)}</tr></thead>
          <tbody>
            {labels.map(r => (
              <tr key={r.id} data-cmp-row={r.id}>
                <td class="cmp-l">{r.label}{r.cond && <small>{r.cond}</small>}</td>
                {loaded.map((l, i) => { const f = l.set?.figures.find(x => x.id === r.id); return <td key={i} class="fig" title={f ? `${f.source}${f.cond ? ', ' + f.cond : ''}` : undefined}>{f ? f.text : '–'}</td>; })}
              </tr>
            ))}
            <tr><td class="cmp-l">{tr("Status")}</td>{loaded.map((l, i) => <td key={i}>{l.m.status === 'ok' ? uiText("works") : l.m.status === 'cv' ? uiText("converted") : l.m.status === 'enc' ? uiText("encrypted") : l.m.status === 'bad' ? uiText("fails") : l.m.dialect}</td>)}</tr>
          </tbody>
        </table>
        {!labels.length && <p class="cmp-note">{tr("The catalog has no key figures for these models.")}</p>}
      </>}
    </div>
  );
}
