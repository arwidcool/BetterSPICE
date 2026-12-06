import { uiText, tr } from '@/locales/language';
// "All signals" for a run with many traces: a list beside the plot instead of a hundred lines at once. The list is searchable
// and scrolls; a row's box plots or hides its trace; the row under the pointer is drawn thick on the plot and marked on the
// schematic; Shift or Ctrl click picks several rows, and the picked rows drag onto a chart (or the New chart box) together;
// each row shows the signal's value where the pointer is on the plot (else at the playhead, else at the run's end).
import { signal } from '@preact/signals';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { Resizer } from '@/shell/Resizer';
import { readout as readVal } from '@/shell/readDigits';
import { hoverTrace } from './state';
import { onChange } from '@/state/circuit';
import { interpAt } from './decimate';
import { listHover, plotHoverX, selTraces, AN_DRAG, anDragging } from './waveLink';

export interface SigItem { name: string; label: string; unit: string; values: ArrayLike<number> }

/** The signals the user plotted from the list; null until the first choice (then the circuit's probes, else the first few). */
export const allPick = signal<string[] | null>(null);
// another circuit (opened, an example, another tab) starts with its own probes plotted, not the last circuit's choice
onChange(e => { if (e.kind === 'load') allPick.value = null; });
/** Most traces drawn at once (a tick on every row of a board-sized circuit would be thousands of lines). */
export const MAX_PLOT = 150;
// what the list plots (the user's choice, else the probes, else the first few): probeSignals.ts
export { pickedNames, pickList } from './probeSignals';

/** A trace colour by its place in the run's signal list: hues a golden angle apart, so neighbours differ and a signal keeps
 *  its colour whatever else is plotted. */
export function signalColour(i: number, dark: boolean): string {
  const h = Math.round((i * 137.508) % 360), l = (dark ? 64 : 42) + [0, 7, -6][i % 3];
  return `hsl(${h} ${dark ? 72 : 64}% ${l}%)`;
}

/** Terms are ANDed; each matches the label or the engine name. */
export function matches(it: { label: string; name: string }, q: string): boolean {
  if (!q) return true;
  const hay = (it.label + ' ' + it.name).toLowerCase();
  return q.split(/\s+/).every(t => !t || hay.includes(t));
}

const ROW = 22;
type Kind = 'all' | 'v' | 'i' | 'q' | 'on';
/** v a node voltage, i a current, q a part's physical quantity (a readout, "@M1[rpm]", whatever its unit) */
const kindOf = (i: { name: string; unit: string }): 'v' | 'i' | 'q' | 'o' => (i.name.startsWith('@') ? 'q' : i.unit === 'V' ? 'v' : i.unit === 'A' ? 'i' : 'o');

export interface SignalListProps {
  items: SigItem[];
  /** the x axis of `items` */
  x: ArrayLike<number>;
  on: Set<string>;
  colour(name: string): string;
  /** the playhead, null when none */
  playhead: number | null;
  onToggle(name: string): void;
  onSet(names: string[], on: boolean): void;
  /** how many of the plotted traces are left out because of MAX_PLOT */
  cut?: number;
}

export function SignalList(p: SignalListProps) {
  const [q, setQ] = useState('');
  const [kind, setKind] = useState<Kind>('all');
  const [top, setTop] = useState(0);
  const [h, setH] = useState(400);
  const box = useRef<HTMLDivElement>(null);
  const anchor = useRef<string | null>(null);
  const sel = selTraces.value;
  useLayoutEffect(() => {
    const el = box.current!;
    const RO = ((el.ownerDocument.defaultView as any)?.ResizeObserver ?? ResizeObserver) as typeof ResizeObserver;
    const ro = new RO(() => setH(el.clientHeight));
    ro.observe(el); setH(el.clientHeight);
    return () => ro.disconnect();
  }, []);
  useEffect(() => () => { listHover.value = null; hoverTrace(null); }, []);

  const f = q.trim().toLowerCase();
  const nV = p.items.filter(i => kindOf(i) === 'v').length, nI = p.items.filter(i => kindOf(i) === 'i').length, nQ = p.items.filter(i => kindOf(i) === 'q').length;
  const rows = p.items.filter(i => (kind === 'all' || (kind === 'on' ? p.on.has(i.name) : kindOf(i) === kind)) && matches(i, f));
  const first = Math.max(0, Math.floor(top / ROW) - 4), last = Math.min(rows.length, Math.ceil((top + h) / ROW) + 4);

  // the value column: where the pointer is on the plot, else at the playhead, else at the end of the run
  const px = plotHoverX.value;
  const at = px ?? p.playhead ?? (p.x.length ? Number(p.x[p.x.length - 1]) : 0);
  const atWhat = px !== null ? 'at pointer' : p.playhead !== null ? 'at playhead' : 'at end';

  // a plain click plots or hides the signal (and picks it); Shift picks the rows between, Ctrl adds or drops one
  const click = (e: MouseEvent, name: string) => {
    const sel = selTraces.peek();
    if (e.shiftKey && anchor.current) {
      const a = rows.findIndex(r => r.name === anchor.current), b = rows.findIndex(r => r.name === name);
      if (a >= 0 && b >= 0) { const range = rows.slice(Math.min(a, b), Math.max(a, b) + 1).map(r => r.name); selTraces.value = e.ctrlKey || e.metaKey ? [...new Set([...sel, ...range])] : range; return; }
    }
    anchor.current = name;
    if (e.ctrlKey || e.metaKey) { selTraces.value = sel.includes(name) ? sel.filter(n => n !== name) : [...sel, name]; return; }
    selTraces.value = [name];
    p.onToggle(name);
  };
  const dragStart = (e: DragEvent, name: string) => {
    const sel = selTraces.peek();
    const names = sel.includes(name) ? sel : [name];
    if (!sel.includes(name)) selTraces.value = names;
    e.dataTransfer!.setData(AN_DRAG, JSON.stringify(names));
    e.dataTransfer!.setData('text/plain', names.join(', '));
    e.dataTransfer!.effectAllowed = 'move';
    anDragging.value = true;
  };
  const enter = (name: string) => { listHover.value = name; hoverTrace(name); };
  const leave = () => { listHover.value = null; hoverTrace(null); };
  const move = (e: KeyboardEvent) => {
    const dir = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    if (!dir) return;
    e.preventDefault();
    const rowsEl = [...(box.current?.querySelectorAll<HTMLElement>('.sl-row') ?? [])];
    const k = rowsEl.indexOf(e.currentTarget as HTMLElement) + dir;
    if (rowsEl[k]) rowsEl[k].focus();
    else if (dir > 0 && box.current) box.current.scrollTop += ROW * 3;
    else if (box.current) box.current.scrollTop -= ROW * 3;
  };
  const shownOn = rows.filter(r => p.on.has(r.name)).length;
  return (
    <aside class="signal-list" aria-label={tr("Signals")}>
      <Resizer v="--siglist-w" edge="left" min={200} max={() => window.innerWidth * 0.5} label={tr("the signal list")} />
      <div class="sl-head">
        <div class="sl-title"><b>{tr("Signals")}</b><span>{p.on.size} {tr("of")} {p.items.length} {tr("plotted")}</span></div>
        <input class="sl-q" type="search" spellcheck={false} placeholder={uiText("Filter {1} signals (net, part)", p.items.length.toLocaleString('en-US'))} aria-label={tr("Filter the signals")} value={q}
          onInput={e => { setQ((e.currentTarget as HTMLInputElement).value); setTop(0); if (box.current) box.current.scrollTop = 0; }} />
        <div class="sl-bar">
          <span class="sp-seg" role="radiogroup" aria-label={tr("Show")}>
            <button role="radio" aria-checked={kind === 'all'} onClick={() => setKind('all')} title={tr("Every signal of the run")}>{tr("All")}</button>
            {nV > 0 && <button role="radio" aria-checked={kind === 'v'} onClick={() => setKind('v')} title={uiText("{1} node voltages", nV)}>V</button>}
            {nI > 0 && <button role="radio" aria-checked={kind === 'i'} onClick={() => setKind('i')} title={uiText("{1} part and source currents", nI)}>I</button>}
            {nQ > 0 && <button role="radio" aria-checked={kind === 'q'} onClick={() => setKind('q')} title={uiText("{1} physical quantities of parts (speed, angle, temperature, state)", nQ)}>Q</button>}
            <button role="radio" aria-checked={kind === 'on'} onClick={() => setKind('on')} title={tr("Only the signals on the plot")}>{tr("Plotted")}</button>
          </span>
          <span class="grow" />
          <button class="linkbtn" disabled={!rows.length || shownOn === rows.length} onClick={() => p.onSet(rows.map(r => r.name), true)}
            title={`Plot the ${rows.length} signals listed${rows.length > MAX_PLOT ? ` (the plot draws at most ${MAX_PLOT})` : ''}`}>{tr("Plot")} {f || kind !== 'all' ? uiText("these") : uiText("all")}</button>
          <button class="linkbtn" disabled={!shownOn} onClick={() => p.onSet(rows.map(r => r.name), false)} title={tr("Take the signals listed off the plot")}>{tr("Clear")}</button>
        </div>
      </div>
      <div class="sl-scroll" ref={box} onScroll={e => setTop((e.currentTarget as HTMLElement).scrollTop)} role="group" aria-label={tr("Signal list")}>
        <div style={{ height: `${rows.length * ROW}px`, position: 'relative' }}>
          {rows.slice(first, last).map((r, k) => {
            const on = p.on.has(r.name), v = interpAt(p.x, r.values, at);
            return (
              <button key={r.name} class={'lg sl-row' + (on ? ' on' : '') + (sel.includes(r.name) ? ' sel' : '')} role="checkbox" aria-checked={on} style={{ top: `${(first + k) * ROW}px` }}
                draggable title={uiText("{1}: click to {2}. Shift or Ctrl click picks several. Drag onto a chart to plot it there. Delete takes the picked ones off. Hover marks it on the schematic.", r.label, on ? 'take it off the plot' : 'plot it')}
                onClick={e => click(e as unknown as MouseEvent, r.name)} onDragStart={e => dragStart(e as unknown as DragEvent, r.name)} onDragEnd={() => { anDragging.value = false; }} onKeyDown={move} onFocus={() => enter(r.name)} onBlur={leave} onMouseEnter={() => enter(r.name)} onMouseLeave={leave}>
                <i class="sl-box" style={on ? { background: p.colour(r.name), borderColor: p.colour(r.name) } : undefined} />
                <span class="sl-name">{r.label}</span>
                <b class="sl-val">{rows.length && isFinite(v) ? readVal(v, r.unit, 3) : '–'}</b>
              </button>
            );
          })}
        </div>
        {!rows.length && <div class="sl-none">{kind === 'on' && !f ? uiText("Nothing is plotted. Click a signal to plot it.") : uiText("No signal matches{1}.", f ? ` "${q.trim()}"` : '')}</div>}
      </div>
      <div class="sl-foot">{tr("Values")} {atWhat}{p.cut ? uiText(" · {1} plotted signals are over the limit of {2} and not drawn", p.cut, MAX_PLOT) : ''}</div>
    </aside>
  );
}
