import { tr } from '@/locales/language';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import './notes-chip.css';

/** One note per sentence of a joined note string ("A. B (and 3 more warnings)" gives two). */
export function noteLines(note: string | undefined): string[] {
  if (!note) return [];
  return note.split(/(?<=[.!?])\s+(?=[A-Z(])/).map(s => s.trim()).filter(Boolean);
}

export interface NoteItem { key: string; text: string; body?: ComponentChildren }

/** Notes about a result as one compact chip ("4 notes") that opens them in a panel and closes again. One short note shows
 *  as it is; anything longer than about a line never sits over the plot. */
export function NotesChip({ items, label = 'notes' }: { items: NoteItem[]; label?: string }) {
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const btn = useRef<HTMLButtonElement>(null), pane = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { setOpen(false); btn.current?.focus(); } };
    const down = (e: MouseEvent) => { const t = e.target as Node; if (!pane.current?.contains(t) && !btn.current?.contains(t)) setOpen(false); };
    window.addEventListener('keydown', key); window.addEventListener('mousedown', down);
    return () => { window.removeEventListener('keydown', key); window.removeEventListener('mousedown', down); };
  }, [open]);
  if (!items.length) return null;
  const total = items.reduce((n, i) => n + i.text.length, 0);
  if (items.length === 1 && total <= 60) return <span class="an-missing" role="note" data-testid="an-note-inline">{items[0].body ?? items[0].text}</span>;
  const toggle = () => {
    if (!open && btn.current) { const r = btn.current.getBoundingClientRect(); setAt({ x: r.right, y: r.bottom + 4 }); }
    setOpen(o => !o);
  };
  const n = items.length;
  return (
    <span class="an-notes">
      <button ref={btn} class="an-notes-chip" aria-expanded={open} aria-haspopup="dialog" data-testid="an-notes-chip" data-text={items.map(i => i.text).join(' ')} title={tr("Show the notes about this result")} onClick={toggle}>
        {n} {n === 1 ? label.replace(/s$/, '') : label}
      </button>
      {open && at && (
        <div ref={pane} class="an-notes-pane" role="dialog" aria-label={tr("Notes about this result")} data-testid="an-notes-pane" style={{ right: Math.max(8, window.innerWidth - at.x) + 'px', top: at.y + 'px' }}>
          <div class="an-notes-head"><b>{tr("Notes about this result")}</b><button class="btn2 sm" aria-label={tr("Close the notes")} onClick={() => { setOpen(false); btn.current?.focus(); }}>{tr("Close")}</button></div>
          <ul>{items.map(i => <li key={i.key}>{i.body ?? i.text}</li>)}</ul>
        </div>
      )}
    </span>
  );
}
