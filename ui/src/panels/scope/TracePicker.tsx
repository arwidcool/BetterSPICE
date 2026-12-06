import { tr } from '@/locales/language';
// The "+" list of nets and parts: every net (voltage) and every two-pin part (current) of the circuit, searchable. Used by
// the live scope's header and by the Analysis plot; what a click does, and what an entry shows, is up to the caller.
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import * as C from '@/state/circuit';
import { netProbe } from '@/editor/menu';
import { netShortName } from '@/editor/netname';
import type { BscProbe } from '@/engine/types';

export interface PickItem { key: string; kind: 'V' | 'A'; probe: BscProbe; name: string }

/** The circuit's nets (named ones first, then "R1 pin 2" kind) and two-pin parts, each in natural order. */
export function pickerItems(d = C.doc.value, t = C.topology.value): PickItem[] {
  const out: PickItem[] = [];
  const seen = new Set<number>();
  d.parts.forEach((part, i) => part.pins.forEach((pt, j) => {
    const n = t.pinNets[i]?.[j];
    if (n === undefined || seen.has(n) || (t.hasGround && n === 0)) return;
    seen.add(n);
    out.push({ key: 'n' + n, kind: 'V', probe: netProbe(pt), name: netShortName(t, n) });
  }));
  for (const part of d.parts) if (part.pins.length === 2 && part.type !== 'gnd') out.push({ key: 'p' + part.id, kind: 'A', probe: { label: `I ${part.id}`, kind: 'i', part: part.id }, name: part.id });
  const auto = (s: string) => (/ pin \d+$/.test(s) ? 1 : 0);
  return out.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'V' ? -1 : 1) || auto(a.name) - auto(b.name) || a.name.localeCompare(b.name, undefined, { numeric: true }));
}

/** How one entry reads: ticked when the plot shows it; `label` the name it goes by (an existing probe's), `hint` the grey
 *  text at the right ("scope 2", "removed"), `title` its tooltip. */
export interface PickRow { on: boolean; label: string; hint?: string; title: string }

interface Props {
  /** the list's heading and its aria-label */
  heading: string; label: string;
  at: { x: number; y: number }; doc: Document;
  row(it: PickItem): PickRow;
  onToggle(it: PickItem): void;
  /** a line under the heading (why entries do what they do) */
  note?: string;
  onClose(): void;
}

export function TracePicker({ heading, label, at, doc, row, onToggle, note, onClose }: Props) {
  const [q, setQ] = useState('');
  const ref = useRef<HTMLDivElement>(null);
  const view = doc.defaultView ?? window;
  useEffect(() => {
    const down = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) onClose(); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); onClose(); } };
    view.addEventListener('mousedown', down, true); view.addEventListener('keydown', key, true);
    return () => { view.removeEventListener('mousedown', down, true); view.removeEventListener('keydown', key, true); };
  }, []);
  useEffect(() => {
    const el = ref.current; if (!el) return;
    const r = el.getBoundingClientRect();
    if (r.right > view.innerWidth - 8) el.style.left = Math.max(8, view.innerWidth - 8 - r.width) + 'px';
    if (r.bottom > view.innerHeight - 8) el.style.top = Math.max(8, view.innerHeight - 8 - r.height) + 'px';
  });
  const d = C.doc.value, t = C.topology.value;
  const items = useMemo(() => pickerItems(d, t), [d, t]);
  const ql = q.trim().toLowerCase();
  const shown = items.filter(it => !ql || it.name.toLowerCase().includes(ql) || it.probe.label.toLowerCase().includes(ql));
  const line = (it: PickItem) => {
    const r = row(it);
    return (
      <button key={it.key} role="menuitemcheckbox" aria-checked={r.on} title={r.title} onClick={() => onToggle(it)}>
        <span class="ck">{r.on ? '✓' : ''}</span><span>{r.label}</span><span class="ctx-hint">{r.hint ?? ''}</span>
      </button>
    );
  };
  const volts = shown.filter(it => it.kind === 'V'), amps = shown.filter(it => it.kind === 'A');
  return createPortal(
    <div ref={ref} class="drop ctx-menu trace-picker" role="menu" aria-label={label} style={{ left: at.x + 'px', top: at.y + 'px' }}>
      <div class="ctx-h">{heading}</div>
      {note && <div class="ctx-note tp-note">{note}</div>}
      <input class="input" placeholder={tr("Search nets and parts")} aria-label={tr("Search nets and parts")} value={q} ref={el => el?.focus()} onInput={e => setQ((e.currentTarget as HTMLInputElement).value)}
        onKeyDown={e => { if (e.key === 'Enter' && shown.length) onToggle(shown[0]); }} />
      <div class="tp-list">
        {volts.length > 0 && <div class="ctx-note">{tr("Voltage of a net")}</div>}
        {volts.map(line)}
        {amps.length > 0 && <div class="ctx-note">{tr("Current through a part")}</div>}
        {amps.map(line)}
        {!shown.length && <div class="ctx-note">{tr("Nothing matches \"")}{q}".</div>}
      </div>
    </div>,
    doc.body,
  );
}
