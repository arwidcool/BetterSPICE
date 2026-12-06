import { exampleText, language, tr } from '@/locales/language';
import { commandLabel } from './commandLabels';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { openMenu, viewMode, docTitle, docSaved, followAI, agentSeen, type ViewMode } from '@/state/ui';
import { commandsVersion, menuCommands, type Command } from './commands';
import { Wordmark } from './icons';
import { UpdatePill } from './Updates';
import { exampleMenuExtras } from '@/panels/examples/menu';
import { filePath, docs as tabs, activeDoc } from '@/state/circuit';

export const MENUS = ['File', 'Edit', 'View', 'Place', 'Simulate', 'Analysis', 'Tools', 'Examples', 'Help'] as const;

/** Fly-out submenu: opens on hover or click, placed with position: fixed beside its row so the scrolling menu panel
 *  cannot clip it; flips to the left near the window edge. */
function SubMenu({ label, kids, item }: { label: string; kids: Command[]; item: (c: Command, label?: string) => preact.JSX.Element }) {
  const [pos, setPos] = useState<{ x: number; y: number; left: boolean } | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const open = () => {
    const r = ref.current!.getBoundingClientRect();
    const left = r.right + 280 > window.innerWidth;
    setPos({ x: left ? r.left : r.right, y: Math.min(r.top - 6, window.innerHeight - 40 * kids.length - 20), left });
  };
  return (
    <div ref={ref} class="msub" role="none" onMouseEnter={open} onMouseLeave={() => setPos(null)}>
      <button role="menuitem" aria-haspopup="menu" aria-expanded={!!pos} class={'msub-btn' + (pos ? ' hi' : '')} onClick={() => (pos ? setPos(null) : open())}>
        <span class="ck" /><span>{tr(label)}</span><span class="msub-arrow">▸</span>
      </button>
      {pos && (
        <div class="drop msub-drop" role="menu" aria-label={tr(label)} style={{ left: pos.left ? 'auto' : pos.x + 'px', right: pos.left ? (window.innerWidth - pos.x) + 'px' : undefined, top: Math.max(8, pos.y) + 'px' }}>
          {kids.map((k, i) => {
            const q = k.menuPath!.split('/');
            const prev = i > 0 ? kids[i - 1].menuPath!.split('/') : null;
            return [prev && q.length > 3 && prev.length <= 3 ? <hr key={'h' + k.id} /> : null, item(k, q.length > 3 ? `${q[2]}: ${q[q.length - 1]}` : q[2])];
          })}
        </div>
      )}
    </div>
  );
}

export function MenuItems({ cmds, onDone }: { cmds: Command[]; onDone: () => void }) {
  const out: preact.JSX.Element[] = [];
  let g: number | undefined;
  const item = (c: Command, label = c.label) => {
    const dis = c.enabled ? !c.enabled() : false;
    return (
      <button key={c.id} role="menuitem" disabled={dis} data-cmd={c.id} onClick={() => { onDone(); c.run(); }}>
        <span class="ck">{c.checked?.() ? '✓' : ''}</span>
        <span>{commandLabel(c, label)}</span>
        {c.hotkey ? <kbd>{c.hotkey.split(' / ')[0]}</kbd> : <span />}
      </button>
    );
  };
  // a menuPath with three parts ("Place/Transmission line/Coax cable") goes into a fly-out submenu
  const done = new Set<string>();
  for (const c of cmds) {
    if (g !== undefined && c.group !== g) out.push(<hr key={'hr' + c.id} />);
    g = c.group;
    const parts = c.menuPath?.split('/') ?? [];
    if (parts.length >= 3) {
      const sub = parts[1];
      if (done.has(sub)) continue;
      done.add(sub);
      const kids = cmds.filter(k => { const q = k.menuPath?.split('/') ?? []; return q.length >= 3 && q[1] === sub; });
      out.push(<SubMenu key={'sub-' + sub} label={sub} kids={kids} item={item} />);
      continue;
    }
    out.push(item(c));
  }
  return <>{out}</>;
}

function Menu({ name }: { name: string }) {
  commandsVersion.value; // re-render when commands change
  const open = openMenu.value === name;
  const locale = language.value;
  const cmds = menuCommands(name);
  const extras = name === 'Examples' ? exampleMenuExtras() : [];
  // a wide menu (Place, 3 columns) opened under its button ran off the right edge at 1024 px: shift it back inside
  const dropRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const d = dropRef.current;
    if (!open || !d) return;
    d.style.left = '';
    const r = d.getBoundingClientRect(), over = r.right - (window.innerWidth - 8);
    if (over > 0) d.style.left = `${-Math.min(over, r.left - 8)}px`;
  }, [open, locale]);
  return (
    <div class="mwrap">
      <button class={'mbtn' + (open ? ' open' : '')} aria-haspopup="menu" aria-expanded={open} data-menu={name}
        onClick={() => { openMenu.value = open ? null : name; }}
        onMouseEnter={() => { if (openMenu.value && openMenu.value !== name) openMenu.value = name; }}>
        {tr(name)}
      </button>
      {open && (
        <div ref={dropRef} class={'drop' + (cmds.length + extras.length > 36 ? ' cols3' : cmds.length + extras.length > 18 ? ' cols2' : '')} role="menu" aria-label={tr(name)}>
          <MenuItems cmds={[...cmds, ...extras]} onDone={() => { openMenu.value = null; }} />
        </div>
      )}
    </div>
  );
}

const MODES: [ViewMode, string][] = [['schematic', 'Schematic'], ['analysis', 'Analysis'], ['split', 'Split']];

export function MenuBar() {
  const isExample = tabs.value.find(t => t.id === activeDoc.value)?.example;
  const title = isExample ? exampleText(docTitle.value) : docTitle.value === 'Untitled' ? tr(docTitle.value) : docTitle.value;
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (!openMenu.value) return;
      const t = e.target as HTMLElement;
      if (!t.closest('.mwrap') && !t.closest('.tool-more')) openMenu.value = null;
    };
    // keyboard: ↑ ↓ move between entries, ← → switch menus, Enter runs (native button click)
    const onKey = (e: KeyboardEvent) => {
      const m = openMenu.value;
      if (!m || !MENUS.includes(m as typeof MENUS[number])) return;
      // fly-outs: → or Enter on a "▸" row opens it and moves in, ← goes back to its row; ↑ ↓ stay inside the open one
      // (the keyboard could open a fly-out but never reach its rows: → switched to the next menu)
      const a = document.activeElement as HTMLElement | null;
      const sub = a?.closest<HTMLElement>('.msub-drop');
      if (a?.classList.contains('msub-btn') && (e.key === 'ArrowRight' || e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault(); e.stopPropagation();
        if (a.getAttribute('aria-expanded') !== 'true') a.click();
        requestAnimationFrame(() => a.parentElement?.querySelector<HTMLButtonElement>('.msub-drop button:not(:disabled)')?.focus());
        return;
      }
      if (sub && e.key === 'ArrowLeft') {
        e.preventDefault(); e.stopPropagation();
        const btn = sub.closest('.msub')?.querySelector<HTMLButtonElement>('.msub-btn');
        btn?.click(); btn?.focus();
        return;
      }
      const items = sub ? [...sub.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
        : [...document.querySelectorAll<HTMLButtonElement>('.menu .drop button:not(:disabled)')].filter(b => !b.closest('.msub-drop'));
      const i = items.indexOf(document.activeElement as HTMLButtonElement);
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault(); e.stopPropagation();
        const n = items.length; if (!n) return;
        items[e.key === 'ArrowDown' ? (i + 1 + n) % n : (i - 1 + n) % n].focus();
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault(); e.stopPropagation();
        const k = MENUS.indexOf(m as typeof MENUS[number]);
        openMenu.value = MENUS[(k + (e.key === 'ArrowRight' ? 1 : MENUS.length - 1)) % MENUS.length];
        requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('.menu .drop button:not(:disabled)')?.focus());
      }
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey, true);
    return () => { window.removeEventListener('mousedown', onDown); window.removeEventListener('keydown', onKey, true); };
  }, []);
  return (
    <nav class="menu" ref={ref} aria-label={tr("Main menu")}>
      <div class="mark"><Wordmark height={20} /></div>
      {MENUS.map(m => <Menu key={m} name={m} />)}
      <div class="right">
        <UpdatePill />
        {agentSeen.value && <button class={'follow-ai' + (followAI.value ? ' on' : '')} aria-pressed={followAI.value} title={tr("Follow AI: your view follows an AI agent while it works (Ctrl+Shift+F)")}
          onClick={() => { followAI.value = !followAI.value; }}><i />{tr("Follow AI")}</button>}
        <span class="docname" title={title}>{title} · {isExample ? tr("example (Save as to keep a copy)") : !filePath.value ? tr("not saved") : docSaved.value ? tr("saved") : tr("edited")}</span>
        <div class="viewsw" role="tablist" aria-label={tr("View mode")}>
          {MODES.map(([m, l]) => (
            <button key={m} role="tab" aria-selected={viewMode.value === m} class={viewMode.value === m ? 'on' : ''} onClick={() => { viewMode.value = m; }}>{tr(l)}</button>
          ))}
        </div>
      </div>
    </nav>
  );
}
