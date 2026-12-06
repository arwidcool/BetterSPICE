import { uiText, tr } from '@/locales/language';
// The shared curve / table editor for curve-shaped part parameters (a capacitor's DC-bias derating, an inductor's
// saturation, a MOSFET's Rds(on) against temperature, a gate-charge curve ...). One component for every part type.
//
//   <CurveEditor part={part} keyName="cbias" spec={SPEC} compact? />
//
//   part     the part being edited (type Part of '@/shell/adapters')
//   keyName  the key of part.p that holds the curve: an array of [x, y] pairs in SI units, sorted by x
//   spec     CurveSpec (./curve.ts): { title, hint?, example?, x: { label, unit, scale?, log? }, y: { ... } }
//              unit   the SI unit of the stored value ("V", "A", "Ω", "" for a ratio)
//              scale  shown = stored x scale (100 with unit "%" shows a 0.7 factor as 70 %)
//              log    logarithmic axis: preview and interpolation in log, values must be above 0
//   compact  tighter layout (All parameters dialog)
//
// Shows a table (one row per point, add / insert / delete, Tab and Enter move between cells), a live preview plot of the
// interpolated curve, "Edit as text" and a paste handler (a datasheet table or two spreadsheet columns pasted into any
// cell replaces the whole table), and Clear (removes the key: the engine then uses its default). Every change is one
// undo step on the part. Parts store the curve; the engine reads it with `curve(p, key)` in devices/curve.rs and
// interpolates exactly as `evalCurve` in curve.ts does. Parameters declare a curve with `curve: SPEC` on their ParamDef
// (params.ts); Inspector.tsx and the All parameters tab then draw this editor in place of a number field.
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { setParam, doc, type Part } from '@/shell/adapters';
import { eng } from '@/shell/format';
import { curvePoints, parseCurveText, curveText, readCell, shownText, sortPts, pointProblem, plotBox, curvePath, toPx, type CurveSpec, type Pts } from './curve';

function Cell({ k, c, x, ax, label, onCommit, onKey, onPaste }: { k: number; c: 0 | 1; x: number; ax: CurveSpec['x']; label: string; onCommit: (k: number, c: 0 | 1, s: string) => void; onKey: (e: KeyboardEvent, k: number, c: 0 | 1) => void; onPaste: (e: ClipboardEvent) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  const text = shownText(x, ax);
  // the stored value goes back into the cell whenever it changes (an undo, an agent edit) unless it is being typed in
  useLayoutEffect(() => { const el = ref.current; if (el && document.activeElement !== el && el.value !== text) el.value = text; }, [text]);
  return (
    <input ref={ref} class="input" data-cell={`${k}-${c}`} aria-label={uiText("Point {1} {2}", k + 1, label)} defaultValue={text} title={eng(x, ax.unit, 6)} inputMode="decimal"
      onBlur={e => onCommit(k, c, (e.currentTarget as HTMLInputElement).value)} onPaste={onPaste}
      onKeyDown={e => { if (e.key === 'Escape') { (e.currentTarget as HTMLInputElement).value = text; e.stopPropagation(); return; } onKey(e, k, c); }}
      onFocus={e => (e.currentTarget as HTMLInputElement).select()} />
  );
}

const W = 260, H = 96;
/** The preview: the interpolated curve through the entered points, with ticks on both axes. */
export function CurvePlot({ pts, spec }: { pts: Pts; spec: CurveSpec }) {
  if (pts.length < 1) return null;
  const box = plotBox(pts, spec);
  const L = 38, B = 14, T = 4, R = 14, w = W - L - R, h = H - T - B;
  const X = (v: number) => L + toPx(v, box.x0, box.x1, w, !!spec.x.log), Y = (v: number) => T + h - toPx(v, box.y0, box.y1, h, !!spec.y.log);
  const tick = (v: number, ax: CurveSpec['x']) => ax.scale && ax.scale !== 1 ? `${Number((v * ax.scale).toPrecision(3))}${ax.unit}` : eng(v, ax.unit, 2).replace(/\s/g, '');
  return (
    <svg class="curve-plot" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={uiText("{1} against {2}", spec.y.label, spec.x.label.toLowerCase())}>
      {box.xt.map(v => <g key={'x' + v}><line x1={X(v)} x2={X(v)} y1={T} y2={T + h} class="cp-grid" /><text x={X(v)} y={H - 3} class="cp-tick" text-anchor="middle">{tick(v, spec.x)}</text></g>)}
      {box.yt.map(v => <g key={'y' + v}><line x1={L} x2={L + w} y1={Y(v)} y2={Y(v)} class="cp-grid" /><text x={L - 3} y={Y(v) + 3} class="cp-tick" text-anchor="end">{tick(v, spec.y)}</text></g>)}
      <g transform={`translate(${L} ${T})`}><path d={curvePath(pts, spec, box, w, h)} class="cp-line" /></g>
      {pts.map((q, i) => <circle key={i} cx={X(q[0])} cy={Y(q[1])} r="2.4" class="cp-pt" />)}
    </svg>
  );
}

export function CurveEditor({ part, keyName, spec, compact = false }: { part: Part; keyName: string; spec: CurveSpec; compact?: boolean }) {
  const pts = curvePoints(part.p?.[keyName]);
  const [text, setText] = useState<string | null>(null);
  const [bad, setBad] = useState<string | null>(null);
  const save = (next: Pts) => { setBad(null); setParam(part.id, keyName, next.length ? sortPts(next) : undefined); };
  const setCell = (k: number, c: 0 | 1, s: string) => {
    const ax = c ? spec.y : spec.x;
    const v = readCell(s, ax);
    if (!isFinite(v)) { setBad(`Point ${k + 1}: "${s}" is not a number`); return; }
    if (pts[k][c] === v) return;
    const n = pts.map(q => [...q] as [number, number]); n[k][c] = v;
    const why = pointProblem(n[k], spec);
    if (why) { setBad(`Point ${k + 1}: ${why}`); return; }
    save(n);
  };
  // a new point after row k: halfway to the next one (a log axis: the geometric mean), else as far on as the step before it
  const insertAfter = (k: number, from = pts) => {
    if (!from.length) { save([[spec.x.log ? 1 : 0, spec.y.log ? 1 : 0]]); return; }
    const a = from[k], b = from[k + 1], prev = from[k - 1];
    const x = b ? (spec.x.log ? Math.sqrt(a[0] * b[0]) : (a[0] + b[0]) / 2) : spec.x.log ? a[0] * (prev ? a[0] / prev[0] : 10) : a[0] + (prev ? a[0] - prev[0] : a[0] || 1);
    const y = b ? (spec.y.log ? Math.sqrt(a[1] * b[1]) : (a[1] + b[1]) / 2) : a[1];
    const n = [...from]; n.splice(k + 1, 0, [x, y]); save(n);
  };
  const del = (k: number) => save(pts.filter((_, i) => i !== k));
  const applyText = (t: string) => {
    const r = parseCurveText(t, spec);
    if (r.bad || !r.pts.length) { setBad(r.bad ?? 'No points found: one "x y" pair per line'); return false; }
    save(r.pts); return true;
  };
  // a table pasted into any cell (several lines or tab separated) replaces the whole curve
  const onPaste = (e: ClipboardEvent) => {
    const t = e.clipboardData?.getData('text') ?? '';
    if (!/[\n\t]/.test(t.trim())) return;
    e.preventDefault(); e.stopPropagation();
    applyText(t);
  };
  const key = (e: KeyboardEvent, k: number, c: 0 | 1) => {
    e.stopPropagation(); // editor hotkeys (Delete, R, W ...) must not fire while typing
    if (e.key === 'Enter') {
      (e.currentTarget as HTMLInputElement).blur();
      const host = (e.currentTarget as HTMLElement).closest('.pwl-t');
      setTimeout(() => {
        if (k === pts.length - 1 && c === 1) insertAfter(k, curvePoints(doc.peek().parts.find(p => p.id === part.id)?.p?.[keyName]));
        requestAnimationFrame(() => { const nx = host?.querySelector<HTMLInputElement>(`input[data-cell="${k + 1}-${c}"]`); nx?.focus(); nx?.select(); });
      }, 0);
    }
  };
  const xl = `${spec.x.label}${spec.x.unit ? ` (${spec.x.unit})` : ''}`, yl = `${spec.y.label}${spec.y.unit ? ` (${spec.y.unit})` : ''}`;
  if (text !== null) {
    return (
      <div class="insp-field wide-col pwl curve" data-curve={keyName}>
        <label class="insp-lab" for={`cv-ta-${part.id}-${keyName}`}>{spec.title}: {spec.x.label.toLowerCase()} {tr("and")} {spec.y.label.toLowerCase()} {tr("per line")}</label>
        <textarea id={`cv-ta-${part.id}-${keyName}`} class="input pwl-ta" rows={Math.min(24, Math.max(8, pts.length + 3))} spellcheck={false} value={text}
          onInput={e => setText((e.currentTarget as HTMLTextAreaElement).value)} onKeyDown={e => e.stopPropagation()} />
        <span class="insp-note">{spec.example ? <>e.g. <code>{spec.example}</code>. </> : null}{tr("Commas, tabs or spaces between the two columns. A header line is skipped. Values take SI prefixes")}{spec.x.unit || spec.y.unit ? " " + uiText("and units") : ''}.</span>
        {bad && <span class="insp-note bad" role="alert">{bad}</span>}
        <div class="pwl-bar">
          <button class="btn2 sm" onClick={() => { if (applyText(text)) setText(null); }}>{tr("Apply")}</button>
          <button class="btn2 sm ghost" onClick={() => { setText(null); setBad(null); }}>{tr("Cancel")}</button>
        </div>
      </div>
    );
  }
  return (
    <div class={'insp-field wide-col pwl curve' + (compact ? ' compact' : '')} data-curve={keyName} onPaste={onPaste}>
      <div class="pwl-h"><span class="insp-lab">{spec.title} ({pts.length} {tr("point")}{pts.length === 1 ? '' : 's'})</span>
        <span>
          <button class="linkbtn" title={tr("Edit or paste the whole table as text")} onClick={() => setText(curveText(pts, spec))}>{pts.length ? uiText("Edit as text") : uiText("Paste a table")}</button>
          {pts.length > 0 && <button class="linkbtn" title={tr("Remove the curve: the part goes back to its plain value")} onClick={() => save([])}>{tr("Clear")}</button>}
        </span></div>
      {spec.hint && <span class="insp-note">{spec.hint}</span>}
      {pts.length > 0 && (
        <div class="pwl-t" role="table" aria-label={`${part.id} ${spec.title}`}>
          <div class="pwl-r hd" role="row"><span>#</span><span>{xl}</span><span>{yl}</span><span /></div>
          {pts.map((q, k) => (
            <div class="pwl-r" role="row" key={k + ':' + q[0]}>
              <span class="pwl-n">{k + 1}</span>
              <Cell k={k} c={0} x={q[0]} ax={spec.x} label={spec.x.label.toLowerCase()} onCommit={setCell} onKey={key} onPaste={onPaste} />
              <Cell k={k} c={1} x={q[1]} ax={spec.y} label={spec.y.label.toLowerCase()} onCommit={setCell} onKey={key} onPaste={onPaste} />
              <span class="pwl-act">
                <button class="mini" title={tr("Insert a point after this one")} aria-label={uiText("Insert a point after point {1}", k + 1)} onClick={() => insertAfter(k)}>+</button>
                <button class="mini" title={tr("Delete this point")} aria-label={uiText("Delete point {1}", k + 1)} onClick={() => del(k)}>×</button>
              </span>
            </div>
          ))}
        </div>
      )}
      {bad && <span class="insp-note bad" role="alert">{bad}</span>}
      <CurvePlot pts={pts} spec={spec} />
      <div class="pwl-bar"><button class="btn2 sm" onClick={() => insertAfter(pts.length - 1)}>{uiText("+ Add point")}</button>
        <span class="insp-note">{pts.length ? uiText("Tab or Enter moves between cells. Paste a table into any cell. Values take SI prefixes.") : uiText("No curve: the part uses its plain value. Add points or paste a datasheet table.")}</span></div>
    </div>
  );
}
