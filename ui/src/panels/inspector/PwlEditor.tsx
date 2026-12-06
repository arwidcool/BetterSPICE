import { uiText, tr } from '@/locales/language';
// PWL source points as a table: one row per point (time, value), add / insert / delete, Tab and Enter move between
// cells, and "Edit as text" for pasting a list ("1ms 5V" per line, or a pasted spreadsheet column pair). Every change
// is one undo step on the part's `points`. Used by the inspector and the model dialog's All parameters tab.
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { setParam, doc, type Part } from '@/shell/adapters';
import { parseValue } from '@/editor/inline';
import { eng } from '@/shell/format';
import { CATALOG } from '@/editor';

type Pts = [number, number][];
const PRE: Record<number, string> = { 12: 'T', 9: 'G', 6: 'M', 3: 'k', 0: '', [-3]: 'm', [-6]: 'u', [-9]: 'n', [-12]: 'p', [-15]: 'f' };
/** Full precision with an SI prefix ("1.2345m"): eng() rounds to 3 digits, which would change a point on every edit. */
export function plain(x: number, u = '') {
  if (!x || !isFinite(x)) return `${x}${u}`;
  const e = Math.max(-15, Math.min(12, Math.floor(Math.log10(Math.abs(x)) / 3) * 3));
  return `${Number((x / 10 ** e).toPrecision(12))}${PRE[e]}${u}`;
}
/** A cell's text (a typo after the number, "7x", is refused, not read as 7). */
const num = (s: string, unit: string) => parseValue(s.trim().replace(new RegExp(unit + '$', 'i'), ''));
export function pointsOf(part: Part): Pts {
  const raw = Array.isArray(part.p?.points) ? part.p!.points as unknown[] : (CATALOG[part.type]?.params?.points ?? [[0, 0]]) as unknown[];
  return raw.map(q => (Array.isArray(q) ? [Number(q[0]), Number(q[1])] : [NaN, NaN]) as [number, number]).filter(q => isFinite(q[0]) && isFinite(q[1]));
}
/** "time value" per line; commas, semicolons, tabs (a spreadsheet paste) or spaces between them. A line that is neither
 *  empty nor a point is reported (`bad`), as a cell would refuse it; it used to be dropped without a word. */
export function parsePoints(text: string, unit: string): { pts: Pts; bad: string | null } {
  const pts: Pts = [];
  let bad: string | null = null;
  text.split(/\r?\n/).forEach((line, i) => {
    const f = line.trim().split(/[\t,;\s]+/).filter(Boolean);
    if (!f.length) return;
    const t = num(f[0], 's'), v = num(f[1] ?? '', unit);
    if (isFinite(t) && t >= 0 && isFinite(v) && f.length === 2) pts.push([t, v]);
    else bad ??= `Line ${i + 1}: "${line.trim()}" is not a time (0 or later) and a value. Nothing was changed.`;
  });
  return { pts, bad };
}

/** One time or value cell. The stored point is put back into the input whenever it changes (an undo, an agent edit)
 *  and the cell is not being typed in: an uncontrolled input kept the text typed before. Esc puts it back too. */
function Cell({ k, c, x, unit, onCommit, onKey }: { k: number; c: 0 | 1; x: number; unit: string; onCommit: (k: number, c: 0 | 1, s: string) => void; onKey: (e: KeyboardEvent, k: number, c: 0 | 1) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  const text = plain(x, unit);
  useLayoutEffect(() => { const el = ref.current; if (el && document.activeElement !== el && el.value !== text) el.value = text; }, [text]);
  return (
    <input ref={ref} class="input" data-cell={`${k}-${c}`} aria-label={uiText("Point {1} {2}", k + 1, c ? 'value' : 'time')} defaultValue={text} title={eng(x, unit, 6)}
      onBlur={e => onCommit(k, c, (e.currentTarget as HTMLInputElement).value)}
      onKeyDown={e => { if (e.key === 'Escape') { (e.currentTarget as HTMLInputElement).value = text; e.stopPropagation(); return; } onKey(e, k, c); }}
      onFocus={e => (e.currentTarget as HTMLInputElement).select()} />
  );
}

export function PwlEditor({ part, compact = false }: { part: Part; compact?: boolean }) {
  const unit = 'V';
  const pts = pointsOf(part);
  const [text, setText] = useState<string | null>(null);
  const [bad, setBad] = useState<string | null>(null);
  // points stay in time order; a time typed out of order moves its row there
  const save = (next: Pts) => { setBad(null); setParam(part.id, 'points', [...next].sort((a, b) => a[0] - b[0])); };
  const setCell = (k: number, c: 0 | 1, s: string) => {
    const x = num(s, c ? unit : 's');
    if (!isFinite(x)) { setBad(`Point ${k + 1}: "${s}" is not a number`); return; }
    if (c === 0 && x < 0) { setBad(`Point ${k + 1}: time cannot be negative`); return; }
    if (pts[k][c] === x) return;
    const n = pts.map(q => [...q] as [number, number]); n[k][c] = x; save(n);
  };
  // a new point after row k: as far after it as the step before it (1 ms when there is none), same value
  const insertAfter = (k: number, from = pts) => {
    const a = from[k], prev = from[k - 1];
    const step = prev ? a[0] - prev[0] : a[0] > 0 ? a[0] : 1e-3;
    const next = from[k + 1];
    const t = next ? (a[0] + next[0]) / 2 : a[0] + (step || 1e-3);
    const n = [...from]; n.splice(k + 1, 0, [t, a[1]]); save(n);
  };
  const del = (k: number) => { if (pts.length > 1) save(pts.filter((_, i) => i !== k)); };
  const key = (e: KeyboardEvent, k: number, c: 0 | 1) => {
    e.stopPropagation(); // editor hotkeys (Delete, R, W ...) must not fire while typing
    if (e.key === 'Enter') {
      (e.currentTarget as HTMLInputElement).blur();
      // Enter on the last value adds a row, else moves down; the blur above just committed the cell, so the row is added
      // to the points as they are now (this render's copy put the old value back), and is focused once it is drawn
      const host = (e.currentTarget as HTMLElement).closest('.pwl-t');
      setTimeout(() => {
        if (k === pts.length - 1 && c === 1) insertAfter(k, pointsOf(doc.peek().parts.find(p => p.id === part.id) ?? part));
        requestAnimationFrame(() => { const nx = host?.querySelector<HTMLInputElement>(`input[data-cell="${k + 1}-${c}"]`); nx?.focus(); nx?.select(); });
      }, 0);
    }
  };
  if (text !== null) {
    return (
      <div class="insp-field wide-col pwl">
        <label class="insp-lab" for={`pwl-ta-${part.id}`}>{tr("Points as text: time value per line")}</label>
        <textarea id={`pwl-ta-${part.id}`} class="input pwl-ta" rows={Math.min(30, Math.max(12, pts.length + 4))} spellcheck={false} value={text}
          onInput={e => setText((e.currentTarget as HTMLTextAreaElement).value)} onKeyDown={e => e.stopPropagation()} />
        <span class="insp-note">e.g. <code>0 0</code>, <code>1m 5</code>, <code>2m 5</code>, <code>3m 0</code>{uiText(". Commas, tabs or spaces both work, and a two-column paste from a spreadsheet does too.")}</span>
        {bad && <span class="insp-note bad">{bad}</span>}
        <div class="pwl-bar">
          <button class="btn2 sm" onClick={() => { const { pts: p, bad: why } = parsePoints(text, unit); if (why || !p.length) { setBad(why ?? 'No "time value" lines found'); return; } save(p); setText(null); }}>{tr("Apply")}</button>
          <button class="btn2 sm ghost" onClick={() => { setText(null); setBad(null); }}>{tr("Cancel")}</button>
        </div>
      </div>
    );
  }
  return (
    <div class={'insp-field wide-col pwl' + (compact ? ' compact' : '')}>
      <div class="pwl-h"><span class="insp-lab">{tr("Points (")}{pts.length})</span>
        <button class="linkbtn" title={tr("Edit or paste the whole list as text")} onClick={() => setText(pts.map(q => `${plain(q[0], 's')}  ${plain(q[1], unit)}`).join('\n'))}>{tr("Edit as text")}</button></div>
      <div class="pwl-t" role="table" aria-label={uiText("{1} PWL points", part.id)}>
        <div class="pwl-r hd" role="row"><span>#</span><span>{tr("Time")}</span><span>{tr("Value")}</span><span /></div>
        {pts.map((q, k) => (
          <div class="pwl-r" role="row" key={k + ':' + q[0]}>
            <span class="pwl-n">{k + 1}</span>
            <Cell k={k} c={0} x={q[0]} unit="s" onCommit={setCell} onKey={key} />
            <Cell k={k} c={1} x={q[1]} unit={unit} onCommit={setCell} onKey={key} />
            <span class="pwl-act">
              <button class="mini" title={tr("Insert a point after this one")} aria-label={uiText("Insert a point after point {1}", k + 1)} onClick={() => insertAfter(k)}>+</button>
              <button class="mini" title={tr("Delete this point")} aria-label={uiText("Delete point {1}", k + 1)} disabled={pts.length < 2} onClick={() => del(k)}>×</button>
            </span>
          </div>
        ))}
      </div>
      {bad && <span class="insp-note bad">{bad}</span>}
      <div class="pwl-bar"><button class="btn2 sm" onClick={() => insertAfter(pts.length - 1)}>{uiText("+ Add point")}</button>
        <span class="insp-note">{tr("Tab or Enter moves between cells, and Enter on the last value adds a point. Times sort themselves.")}</span></div>
    </div>
  );
}
