import { uiText, tr as translateLabel } from '@/locales/language';
// Inspector editors for the table-driven blocks, in the PWL table's look (PwlEditor.tsx, .pwl-* styles):
// - filter: coefficients per kind (FIR taps; IIR b and a lists; biquad sections b0 b1 b2 a1 a2)
// - lut: the input -> output table
// - fsm: states (name, outputs), the initial state and the transitions (from, to, after, when)
// Engine formats: crates/bs-engine/src/devices/blocks.rs (Filter, Lut) and fsm.rs. Every change is one undo step.
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { setParam, type Part } from '@/shell/adapters';
import { eng, parseEng } from '@/shell/format';
import { CATALOG } from '@/editor';
import { plain } from './PwlEditor';

/** A parameter that may be stored as JSON text (the old raw editor) or as a value. */
function jsonOf(part: Part, key: string): unknown {
  const v = part.p?.[key] ?? CATALOG[part.type]?.params?.[key];
  if (typeof v === 'string') { try { return JSON.parse(v); } catch { return undefined; } }
  return v;
}
const nums = (v: unknown): number[] | null => (Array.isArray(v) && v.every(x => typeof x === 'number' && isFinite(x)) ? v as number[] : null);
const stop = (e: KeyboardEvent) => e.stopPropagation();

/** A number cell: commits on blur / Enter, shows the stored value again after an undo (as the PWL cells do). */
function NumCell({ x, label, onCommit }: { x: number; label: string; onCommit: (s: string) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  const text = plain(x);
  useLayoutEffect(() => { const el = ref.current; if (el && document.activeElement !== el && el.value !== text) el.value = text; }, [text]);
  return (
    <input ref={ref} class="input" aria-label={label} defaultValue={text} title={eng(x, '', 6)}
      onBlur={e => onCommit((e.currentTarget as HTMLInputElement).value)}
      onKeyDown={e => { stop(e); if (e.key === 'Enter') (e.currentTarget as HTMLInputElement).blur(); if (e.key === 'Escape') (e.currentTarget as HTMLInputElement).value = text; }}
      onFocus={e => (e.currentTarget as HTMLInputElement).select()} />
  );
}

/** Rows of numbers with fixed columns: + inserts a copy after a row, × deletes it (at least `min` rows stay). */
function NumTable({ title, cols, rows, min = 1, onChange, aria, hint }: { title: string; cols: string[]; rows: number[][]; min?: number; onChange: (r: number[][]) => void; aria: string; hint?: string }) {
  const [bad, setBad] = useState<string | null>(null);
  const grid = `22px repeat(${cols.length}, minmax(0, 1fr)) 48px`;
  const set = (k: number, c: number, s: string) => {
    const x = parseEng(s.trim());
    if (!isFinite(x)) { setBad(`Row ${k + 1}, ${cols[c]}: "${s}" is not a number`); return; }
    setBad(null);
    if (rows[k][c] === x) return;
    onChange(rows.map((r, i) => (i === k ? r.map((v, j) => (j === c ? x : v)) : r)));
  };
  const ins = (k: number) => { const n = rows.map(r => [...r]); n.splice(k + 1, 0, [...(rows[k] ?? cols.map(() => 0))]); onChange(n); };
  return (
    <div class="insp-field wide-col pwl">
      <div class="pwl-h"><span class="insp-lab">{title} ({rows.length})</span></div>
      <div class="pwl-t" role="table" aria-label={aria}>
        <div class="pwl-r hd" role="row" style={{ gridTemplateColumns: grid }}><span>#</span>{cols.map(c => <span key={c}>{c}</span>)}<span /></div>
        {rows.map((r, k) => (
          <div class="pwl-r" role="row" key={k + ':' + r.join(',')} style={{ gridTemplateColumns: grid }}>
            <span class="pwl-n">{k + 1}</span>
            {r.map((v, c) => <NumCell key={c} x={v} label={`${aria} row ${k + 1} ${cols[c]}`} onCommit={s => set(k, c, s)} />)}
            <span class="pwl-act">
              <button class="mini" title={translateLabel("Insert a row after this one")} aria-label={uiText("Insert after row {1}", k + 1)} onClick={() => ins(k)}>+</button>
              <button class="mini" title={translateLabel("Delete this row")} aria-label={`Delete row ${k + 1}`} disabled={rows.length <= min} onClick={() => onChange(rows.filter((_, i) => i !== k))}>×</button>
            </span>
          </div>
        ))}
      </div>
      {bad && <span class="insp-note bad">{bad}</span>}
      <div class="pwl-bar"><button class="btn2 sm" onClick={() => ins(rows.length - 1)}>{uiText("+ Add row")}</button>{hint && <span class="insp-note">{hint}</span>}</div>
    </div>
  );
}

/* ------------------------------------------------------------ filter */
export function FilterCoeffs({ part }: { part: Part }) {
  const kind = String(part.p?.kind ?? CATALOG.filter?.params?.kind ?? 'fir');
  const c = jsonOf(part, 'coeffs');
  const save = (v: unknown) => setParam(part.id, 'coeffs', v);
  if (kind === 'iir') {
    const o = c && typeof c === 'object' && !Array.isArray(c) ? c as { b?: unknown; a?: unknown } : Array.isArray(c) ? { b: c[0], a: c[1] } : {};
    const b = nums(o.b) ?? [1], a = nums(o.a) ?? [1];
    const bad = !a.length || a[0] === 0;
    return (
      <>
        <NumTable title={translateLabel("Numerator b")} cols={['b']} rows={b.map(x => [x])} aria={`${part.id} IIR b`} onChange={r => save({ b: r.map(q => q[0]), a })} />
        <NumTable title="Denominator a" cols={['a']} rows={a.map(x => [x])} aria={`${part.id} IIR a`} onChange={r => save({ b, a: r.map(q => q[0]) })}
          hint="y[n] = (Σ b[k] x[n−k] − Σ a[k] y[n−k], k ≥ 1) / a[0]" />
        {bad && <span class="insp-note bad">{translateLabel("a[0] must not be 0.")}</span>}
      </>
    );
  }
  if (kind === 'biquad') {
    const single = nums(c);
    const secs: number[][] = single ? [single] : Array.isArray(c) ? (c as unknown[]).map(nums).filter((s): s is number[] => !!s) : [];
    const rows = (secs.length ? secs : [[1, 0, 0, 0, 0]]).map(s => [0, 1, 2, 3, 4].map(k => s[k] ?? 0));
    return <NumTable title={translateLabel("Sections")} cols={['b0', 'b1', 'b2', 'a1', 'a2']} rows={rows} aria={`${part.id} biquad sections`} onChange={r => save(r)} hint={translateLabel("Sections run in series, with a0 = 1.")} />;
  }
  const taps = nums(c) ?? [1];
  return <NumTable title={translateLabel("Taps")} cols={['h']} rows={taps.map(x => [x])} aria={`${part.id} FIR taps`} onChange={r => save(r.map(q => q[0]))} hint={`Sum ${plain(Number(taps.reduce((s, x) => s + x, 0).toPrecision(6)))} (the DC gain).`} />;
}

/* ------------------------------------------------------------ lut */
export function LutTable({ part }: { part: Part }) {
  const t = jsonOf(part, 'table');
  const rows = (Array.isArray(t) ? t : []).map(q => (Array.isArray(q) ? [Number(q[0]), Number(q[1])] : [NaN, NaN])).filter(q => isFinite(q[0]) && isFinite(q[1]));
  return <NumTable title={translateLabel("Table")} cols={['In (V)', 'Out (V)']} rows={rows.length ? rows : [[0, 0], [1, 1]]} min={2} aria={`${part.id} lookup table`}
    onChange={r => setParam(part.id, 'table', [...r].sort((a, b) => a[0] - b[0]))} hint={translateLabel("Inputs sort themselves. Outside the table the end values hold.")} />;
}

/* ------------------------------------------------------------ fsm */
type FState = { name: string; out: string };
type FTrans = { from: string; to: string; after: number; when: string };
const outBits = (o: unknown, n: number): string => {
  if (typeof o === 'string') return o;
  if (Array.isArray(o)) return o.map(x => (Number(x) ? '1' : '0')).join('');
  if (typeof o === 'number') return Array.from({ length: n }, (_, k) => ((o >> k) & 1 ? '1' : '0')).join('');
  return '0'.repeat(n);
};

export function FsmEditor({ part }: { part: Part }) {
  const nOut = Math.max(0, Math.round(Number(part.p?.outputs ?? 2)) || 0);
  const nIn = Math.max(0, Math.round(Number(part.p?.inputs ?? 2)) || 0);
  const st = jsonOf(part, 'states'), tr = jsonOf(part, 'transitions');
  const states: FState[] = (Array.isArray(st) ? st : []).map((s: any) => ({ name: String(s?.name ?? ''), out: outBits(s?.out, nOut) }));
  const trans: FTrans[] = (Array.isArray(tr) ? tr : []).map((t: any) => ({ from: String(t?.from ?? '*'), to: String(t?.to ?? ''), after: Number(t?.after ?? 0) || 0, when: String(t?.when ?? '') }));
  const initial = String(part.p?.initial ?? states[0]?.name ?? '');
  const saveS = (s: FState[]) => setParam(part.id, 'states', s.map(x => ({ name: x.name, out: x.out })));
  const saveT = (t: FTrans[]) => setParam(part.id, 'transitions', t.map(x => ({ from: x.from, to: x.to, ...(x.after ? { after: x.after } : {}), ...(x.when.trim() ? { when: x.when.trim() } : {}) })));
  const [bad, setBad] = useState<string | null>(null);
  const names = states.map(s => s.name);
  const newName = () => { let k = states.length + 1; while (names.includes('s' + k)) k++; return 's' + k; };
  const rename = (k: number, v: string) => {
    v = v.trim();
    if (!/^[A-Za-z_][\w]*$/.test(v)) { setBad(`State ${k + 1}: "${v}" is not a name (letters, digits, _)`); return; }
    if (names.some((n, i) => n === v && i !== k)) { setBad(`State ${k + 1}: ${v} is already used`); return; }
    setBad(null);
    const old = states[k].name;
    if (old === v) return;
    saveS(states.map((s, i) => (i === k ? { ...s, name: v } : s)));
    // transitions and the initial state follow the new name
    if (trans.some(t => t.from === old || t.to === old)) saveT(trans.map(t => ({ ...t, from: t.from === old ? v : t.from, to: t.to === old ? v : t.to })));
    if (initial === old) setParam(part.id, 'initial', v);
  };
  const setOut = (k: number, v: string) => {
    v = v.trim();
    if (!/^[01]*$/.test(v) || v.length !== nOut) { setBad(`State ${k + 1}: outputs are ${nOut} bits of 0 / 1 (out0 first), e.g. ${'10'.padEnd(nOut, '0').slice(0, nOut)}`); return; }
    setBad(null);
    if (states[k].out !== v) saveS(states.map((s, i) => (i === k ? { ...s, out: v } : s)));
  };
  const setT = (k: number, f: keyof FTrans, v: string) => {
    let val: string | number = v;
    if (f === 'after') { const x = parseEng(v.trim().replace(/s$/i, '') || '0'); if (!isFinite(x) || x < 0) { setBad(`Transition ${k + 1}: after is a time ≥ 0, e.g. 5m`); return; } val = x; }
    if (f === 'when' && /[^\sA-Za-z0-9_!&|()]/.test(v)) { setBad(`Transition ${k + 1}: when uses in0..in${Math.max(0, nIn - 1)}, !, &&, ||, parentheses, true, false`); return; }
    setBad(null);
    if (trans[k][f] !== val) saveT(trans.map((t, i) => (i === k ? { ...t, [f]: val } : t)));
  };
  const sel = (value: string, opts: string[], label: string, on: (v: string) => void) => (
    <select class="input" aria-label={label} value={value} onChange={e => on((e.currentTarget as HTMLSelectElement).value)}>
      {!opts.includes(value) && <option value={value}>{value || '–'}</option>}
      {opts.map(o => <option key={o} value={o}>{o === '*' ? uiText("any") : o}</option>)}
    </select>
  );
  const txt = (value: string, label: string, on: (v: string) => void, ph = '') => (
    <input class="input" aria-label={label} defaultValue={value} key={value} placeholder={ph} spellcheck={false}
      onFocus={e => (e.currentTarget as HTMLInputElement).select()}
      onBlur={e => on((e.currentTarget as HTMLInputElement).value)} onKeyDown={e => { stop(e); if (e.key === 'Enter') (e.currentTarget as HTMLInputElement).blur(); }} />
  );
  const sg = '22px minmax(0, 1fr) minmax(0, 1fr) 48px', tg = '22px minmax(0, 1fr) minmax(0, 1fr) 26px', tg2 = '22px minmax(0, 0.7fr) minmax(0, 1.3fr) 26px';
  return (
    <>
      <div class="insp-field wide-col pwl">
        <div class="pwl-h"><span class="insp-lab">{translateLabel("States (")}{states.length})</span></div>
        <div class="pwl-t" role="table" aria-label={uiText("{1} states", part.id)}>
          <div class="pwl-r hd" role="row" style={{ gridTemplateColumns: sg }}><span>#</span><span>{uiText("Name")}</span><span>{translateLabel("Outputs")}</span><span /></div>
          {states.map((s, k) => (
            <div class="pwl-r" role="row" key={k + s.name + s.out} style={{ gridTemplateColumns: sg }}>
              <span class="pwl-n">{k + 1}</span>
              {txt(s.name, `State ${k + 1} name`, v => rename(k, v))}
              {txt(s.out, `State ${k + 1} outputs`, v => setOut(k, v), 'out0 first')}
              <span class="pwl-act">
                <button class="mini" title={translateLabel("Add a state after this one")} aria-label={uiText("Add a state after state {1}", k + 1)} onClick={() => { const n = [...states]; n.splice(k + 1, 0, { name: newName(), out: '0'.repeat(nOut) }); saveS(n); }}>+</button>
                <button class="mini" title={translateLabel("Delete this state")} aria-label={uiText("Delete state {1}", k + 1)} disabled={states.length < 2}
                  onClick={() => { const gone = s.name; saveS(states.filter((_, i) => i !== k)); if (trans.some(t => t.from === gone || t.to === gone)) saveT(trans.filter(t => t.from !== gone && t.to !== gone)); }}>×</button>
              </span>
            </div>
          ))}
        </div>
        <div class="pwl-bar">
          <button class="btn2 sm" onClick={() => saveS([...states, { name: newName(), out: '0'.repeat(nOut) }])}>{uiText("+ Add state")}</button>
          <label class="insp-note">{translateLabel("Starts in")} {sel(initial, names, 'Initial state', v => setParam(part.id, 'initial', v))}</label>
        </div>
      </div>
      <div class="insp-field wide-col pwl">
        <div class="pwl-h"><span class="insp-lab">{translateLabel("Transitions (")}{trans.length})</span></div>
        <div class="pwl-t" role="table" aria-label={uiText("{1} transitions", part.id)}>
          <div class="pwl-r hd" role="row" style={{ gridTemplateColumns: tg }}><span>#</span><span>{translateLabel("From")}</span><span>{uiText("To")}</span><span /></div>
          <div class="pwl-r hd" role="row" style={{ gridTemplateColumns: tg2 }}><span /><span>{translateLabel("After")}</span><span>{uiText("When")}</span><span /></div>
          {trans.map((t, k) => (
            <div class="fsm-tr" role="row" key={k + t.from + t.to + t.after + t.when}>
              <div class="pwl-r" style={{ gridTemplateColumns: tg }}>
                <span class="pwl-n">{k + 1}</span>
                {sel(t.from, ['*', ...names], `Transition ${k + 1} from`, v => setT(k, 'from', v))}
                {sel(t.to, names, `Transition ${k + 1} to`, v => setT(k, 'to', v))}
                <span class="pwl-act"><button class="mini" title={translateLabel("Delete this transition")} aria-label={uiText("Delete transition {1}", k + 1)} onClick={() => saveT(trans.filter((_, i) => i !== k))}>×</button></span>
              </div>
              <div class="pwl-r" style={{ gridTemplateColumns: tg2 }}>
                <span />
                {txt(t.after ? plain(t.after, 's') : '', `Transition ${k + 1} after`, v => setT(k, 'after', v), '0 s')}
                {txt(t.when, `Transition ${k + 1} when`, v => setT(k, 'when', v), 'always')}
                <span />
              </div>
            </div>
          ))}
        </div>
        {bad && <span class="insp-note bad">{bad}</span>}
        <div class="pwl-bar">
          <button class="btn2 sm" disabled={!names.length} onClick={() => saveT([...trans, { from: names[0] ?? '*', to: names[1] ?? names[0] ?? '', after: 0, when: '' }])}>{uiText("+ Add transition")}</button>
          <span class="insp-note">{translateLabel("The first matching row wins: in From for at least After, and When holds (in0 … in")}{Math.max(0, nIn - 1)}{uiText(", !, &&, ||, ( )). Empty When = always.")}</span>
        </div>
      </div>
    </>
  );
}

/** The table editor of a block type, or null. */
export function BlockTable({ part }: { part: Part }) {
  if (part.type === 'filter') return <FilterCoeffs part={part} />;
  if (part.type === 'lut') return <LutTable part={part} />;
  if (part.type === 'fsm') return <FsmEditor part={part} />;
  return null;
}
export const BLOCK_TABLE_TYPES = new Set(['filter', 'lut', 'fsm']);
