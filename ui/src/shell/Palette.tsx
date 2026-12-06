import { language, tr } from '@/locales/language';
import { commandLabel } from './commandLabels';
// Command palette (Ctrl+K): fuzzy search over every registered command plus library models.
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { closeDialog } from '@/state/ui';
import { allCommands, commandsVersion, fuzzyScore, runCommand, type Command } from './commands';
import { MENUS } from './MenuBar';
import { showToast } from '@/state/ui';

/** Why a command without its own hint cannot run (palette: Enter on a dimmed row closed it without a word). */
function whyNot(id: string): string {
  if (id === 'edit.undo') return tr('Nothing to undo.');
  if (id === 'edit.redo') return tr('Nothing to redo.');
  if (id === 'edit.paste') return tr('Nothing to paste: copy or cut parts first.');
  if (/^edit\.|^part\.|^scope\.addSelection/.test(id)) return tr('Select a part first.');
  return tr('Not available now.');
}
import { searchPaletteExtras, type PaletteItem } from '@/panels/library/palette';
import { models } from '@/panels/library/catalog';

/** Ids of the commands last run from the palette (newest first, 5), remembered per viewer. */
const RECENT = 'bs.palRecent';
function recentIds(): string[] { try { const v = JSON.parse(localStorage.getItem(RECENT) || '[]'); return Array.isArray(v) ? v.map(String).slice(0, 5) : []; } catch { return []; } }
function remember(id: string) { try { localStorage.setItem(RECENT, JSON.stringify([id, ...recentIds().filter(x => x !== id)].slice(0, 5))); } catch { /* session only */ } }

export function Palette() {
  commandsVersion.value;
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => { input.current?.focus(); }, []);

  const items = useMemo<PaletteItem[]>(() => {
    const recent = recentIds();
    // commands that cannot run now are listed dimmed; running one says why (disabledHint), as the menus and keys do
    // menu order (File, Edit, ... then group), not registration order: "Next tab" sat between Close tab and Generate report
    const mIdx = (c: Command) => { const m = MENUS.indexOf((c.menuPath?.split('/')[0] ?? '') as typeof MENUS[number]); return m < 0 ? MENUS.length : m; };
    const cmds: PaletteItem[] = allCommands().filter(c => c.id !== 'escape' && c.id !== 'palette')
      .map((c, i) => ({ c, i })).sort((a, b) => mIdx(a.c) - mIdx(b.c) || (a.c.group ?? 0) - (b.c.group ?? 0) || a.i - b.i).map(x => x.c)
      .map(c => ({ id: c.id, label: commandLabel(c), path: tr(c.menuPath?.split('/')[0] ?? ''), hotkey: c.hotkey?.split(' / ')[0], run: () => { if (c.enabled && !c.enabled() && !c.disabledHint) showToast(whyNot(c.id), 3500); else runCommand(c.id); }, disabled: !!c.enabled && !c.enabled() }));
    const all = [...cmds, ...searchPaletteExtras(q)];
    // empty query: the commands last run from here first
    // (commands that cannot run now go after the ones that can: a dimmed "Import report…" headed the list, selected)
    const usable = (c: PaletteItem) => !c.disabled;
    if (!q.trim()) {
      const rest = cmds.filter(c => !recent.includes(c.id));
      return [...recent.map(id => cmds.find(c => c.id === id)).filter((c): c is PaletteItem => !!c).map(c => ({ ...c, path: tr('Recent') })), ...rest.filter(usable), ...rest.filter(c => !usable(c))].slice(0, 60);
    }
    return all.map(i => ({ i, s: Math.max(fuzzyScore(q, i.label), fuzzyScore(q, i.path + ' ' + i.label) - 5) - (i.disabled ? 40 : 0) }))
      .filter(x => x.s >= 0).sort((a, b) => b.s - a.s).slice(0, 60).map(x => x.i);
  // models: the catalog loads while the palette is open (search asks for every shard): its results fill in as it does
  }, [q, commandsVersion.value, models.value, language.value]);

  useEffect(() => { setSel(0); }, [q]);
  useEffect(() => { list.current?.querySelector('.on')?.scrollIntoView({ block: 'nearest' }); }, [sel]);

  const go = (i: number) => { const it = items[i]; closeDialog(); if (it && !it.id.includes(':')) remember(it.id); it?.run(); };
  return (
    <div class="backdrop pal-back" onMouseDown={e => { if (e.target === e.currentTarget) closeDialog(); }}>
      <div class="pal" role="dialog" aria-label={tr("Command palette")}>
        <input ref={input} placeholder={tr("Search commands, parts, models")} value={q} aria-label={tr("Search commands")}
          onInput={e => setQ((e.currentTarget as HTMLInputElement).value)}
          onKeyDown={e => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setSel(s => Math.min(items.length - 1, s + 1)); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setSel(s => Math.max(0, s - 1)); }
            else if (e.key === 'Enter') { e.preventDefault(); go(sel); }
          }} />
        <ul ref={list} role="listbox">
          {items.map((it, i) => (
            <li key={it.id} role="option" aria-selected={i === sel} aria-disabled={it.disabled || undefined} class={(i === sel ? 'on' : '') + (it.disabled ? ' dis' : '')} onMouseMove={() => setSel(i)} onClick={() => go(i)}>
              <span class="lab">{it.label}</span><span class="path">{it.path}</span>{it.hotkey ? <kbd>{it.hotkey}</kbd> : <span />}
            </li>
          ))}
          {items.length === 0 && <li class="none">{tr("Nothing matches “")}{q}”.</li>}
        </ul>
      </div>
    </div>
  );
}
