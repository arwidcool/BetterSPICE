import { uiText, tr } from '@/locales/language';
// Measurements: live V / I / P for every part from the sim frame. Click selects the part (and pans to it when it is
// off screen); a filter box and sortable columns find a part, or the hottest one, on a board-sized circuit.
import { bypassOf } from '@/editor/bypass';
import { Resizer } from '@/shell/Resizer';
import { Fragment } from 'preact';
import { doc, readingOf, selection, sheetPrefix } from '@/shell/adapters';
import { VirtualList } from '@/panels/library/VirtualList';
import { useMemo, useState } from 'preact/hooks';
import { view, viewport, viewSet } from '@/state/circuit';
import type { Pt } from '@/engine/types';
import { eng } from '@/shell/format';
import type { BscPart } from '@/engine/types';
import { running } from '@/shell/adapters';
import { floored, readoutHz, READOUT_EVERY_FRAME } from '@/state/sim';
import { rememberPref } from '@/state/ui';
import { isRated, overOf } from '@/editor/rating';
import { valueOf } from './valueOf';

const RATES = [1, 2, 4, 10, 20, 30, 60, READOUT_EVERY_FRAME];
rememberPref('readoutHz', readoutHz, v => RATES.includes(v as number));

function MeasRow({ part, sel, prefix }: { part: { id: string; type: string; variant?: string; p?: Record<string, unknown> }; sel: boolean; prefix: string }) {
  const x = readingOf(part.id); // subscribes this row to the 10 Hz frame only
  const by = bypassOf(part);
  const over = x && isRated(part) ? overOf(part, x) : null;
  return (
    <div class={'mrow2' + (sel ? ' sel' : '') + (over ? ' over over-' + over.unit : '')} onClick={() => { selection.value = [part.id]; panTo((part as BscPart).pins ?? []); }}>
      <span class="m-id">{prefix}{part.id}</span><span class="m-val" title={valueOf(part)}>{valueOf(part).split(' · ').map((t, i, a) => <Fragment key={i}>{i ? ' ' : ''}<span class="m-tok">{t}{i < a.length - 1 ? ' ·' : ''}</span></Fragment>)}</span>
      {/* a bypassed part is not simulated: it says so instead of numbers (editor/bypass.ts) */}
      {by ? <span class="fig m-byp" title={uiText("{1} is bypassed ({2}): the simulation {3}", part.id, by, by === 'short' ? 'has a wire between its two pins instead' : 'leaves it out')}>{uiText("bypassed ·") + " "}{by}</span> : <>
      {/* solver residue reads 0 (the exact value on hover) */}
      <span class="fig" title={x ? eng(x.v, 'V', 6) : undefined}>{x ? eng(floored(x.v, 'V'), 'V') : '–'}</span><span class="fig" title={x ? eng(x.i, 'A', 6) : undefined}>{x ? eng(floored(x.i, 'A'), 'A') : '–'}</span><span class="fig" title={over ? over.text((v, u) => eng(v, u, 6)) : x ? eng(x.p, 'W', 6) : undefined}>{x ? eng(floored(x.p, 'W'), 'W') : '–'}</span></>}
    </div>
  );
}

/** Pan the schematic (same zoom) to points that are not all on screen. */
function panTo(pins: Pt[]) {
  if (!pins.length) return;
  const v = view.peek(), vp = viewport.peek(), s = v.zoom * 20;
  if (!vp.w || !s) return;
  const hw = vp.w / 2 / s, hh = vp.h / 2 / s;
  if (pins.every(([x, y]) => Math.abs(x - v.cx) < hw * 0.9 && Math.abs(y - v.cy) < hh * 0.9)) return;
  const cx = pins.reduce((a, q) => a + q[0], 0) / pins.length, cy = pins.reduce((a, q) => a + q[1], 0) / pins.length;
  viewSet(v.zoom, [cx, cy]);
}

type SortKey = 'id' | 'v' | 'i' | 'p';
const natural = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

export function Measurements() {
  const d = doc.value;
  const [q, setQ] = useState('');
  /** column sort: the order is taken when the header is clicked (live values would reshuffle the rows 10 times a second) */
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean; order: string[] } | null>(null);
  const parts = useMemo(() => {
    const f = q.trim().toLowerCase();
    // every word of the filter has to be in the id, type or value ("res 10k" is the 10 k resistors: the value also counts
    // without spaces and trailing zeros, "10.0 kΩ" as "10kΩ")
    const words = f.split(/\s+/).filter(Boolean);
    const list = d.parts.filter(p => p.type !== 'gnd' && (!words.length || (() => { const v = valueOf(p), t = `${p.id} ${p.type} ${v} ${v.replace(/[\s⁠]+/g, '').replace(/(\d)\.0+(?=\D|$)/g, '$1').replace(/(\.\d*?)0+(?=\D|$)/g, '$1')}`.toLowerCase(); return words.every(w => t.includes(w)); })()));
    if (!sort) return list;
    const rank = new Map(sort.order.map((id, k) => [id, k]));
    return list.sort((a, b) => (rank.get(a.id) ?? 1e9) - (rank.get(b.id) ?? 1e9));
  }, [d, q, sort]);
  const sortBy = (key: SortKey) => {
    const desc = sort?.key === key ? !sort.desc : key !== 'id';
    const all = d.parts.filter(p => p.type !== 'gnd');
    // magnitudes for V / I / P (a large negative current is as hot as a large positive one)
    const val = (id: string) => { const r = readingOf(id), x = r ? Math.abs(r[key as 'v' | 'i' | 'p']) : NaN; return isFinite(x) ? x : -1; };
    const order = key === 'id' ? all.map(p => p.id).sort(natural.compare) : all.map(p => [p.id, val(p.id)] as const).sort((a, b) => a[1] - b[1]).map(x => x[0]);
    setSort({ key, desc, order: desc ? order.reverse() : order });
  };
  const head = (key: SortKey, label: string) => <span role="button" tabIndex={0} class="m-sort" title={uiText("Sort by {1} (click again to reverse)", key === 'id' ? 'part' : label)} onClick={() => sortBy(key)} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); sortBy(key); } }}>{label}{sort?.key === key ? (sort.desc ? ' ↓' : ' ↑') : ''}</span>;
  const sel = new Set(selection.value);
  return (
    <section class="panel meas-panel">
      <Resizer v="--meas-h" edge="top" min={120} max={() => window.innerHeight - 260} label={tr("measurements")} />
      <h2>{tr("Measurements")} <span class="meas-h-r"><span class="pill"><i class={running.value ? '' : 'off'} />{running.value ? uiText("Live") : uiText("Paused")}</span>
        <label class="meas-rate" title={uiText("How often the readouts change: Measurements, the inspector and the values on the probe tags. Max: every frame")}>{uiText("Update")}<select aria-label={tr("Readout updates per second")} value={readoutHz.value} onChange={e => { readoutHz.value = +(e.currentTarget as HTMLSelectElement).value; }}>
            {RATES.map(r => <option key={r} value={r}>{r === READOUT_EVERY_FRAME ? uiText("Max") : `${r}/s`}</option>)}
          </select></label></span></h2>
      {d.parts.length > 12 && <input class="op-filter meas-filter" type="search" placeholder={uiText("Filter {1} parts (id, type, value)", d.parts.length.toLocaleString('en-US'))} aria-label={tr("Filter the measurements")} value={q} onInput={e => setQ((e.currentTarget as HTMLInputElement).value)} />}
      {parts.length === 0 ? <div class="empty">{q.trim() ? uiText("Nothing matches \"{1}\".", q.trim()) : d.sheets?.length ? uiText("No parts on this sheet: its circuit is inside the modules. Double-click a module to open it.") : uiText("No parts yet.")}</div> : <>
        <div class="mrow2 mhd">{head('id', 'Part')}<span>{tr("Value")}</span>{head('v', 'V')}{head('i', 'I')}{head('p', 'P')}</div>
        <VirtualList items={parts} rowHeight={31} label={tr("Measurements")} class="meas-v" render={p => <MeasRow part={p} sel={sel.has(p.id)} prefix={sheetPrefix.value} />} />
      </>}
    </section>
  );
}
