import { exampleText, uiText, tr } from '@/locales/language';
// Document tabs above the canvas (state in @/state/circuit). Always shown, so the open circuit and its saved state are
// visible; × or a middle click closes a tab, a tab with unsaved changes asks Save / Don't save / Cancel in place.
import { signal } from '@preact/signals';
import { useLayoutEffect } from 'preact/hooks';
import { tabs, activeTab, switchTab, closeTab } from './adapters';
import { saveFile } from '@/editor/file';
import { applyOps, root, sheetPath, sheetTabs, liveSheetTabs, gotoSheetPath, gotoSheetLevel, closeSheetTab, type DocTab } from '@/state/circuit';
import { ScrollTabs } from './ScrollTabs';

/** Tab whose close was asked while it had unsaved changes: it shows Save / Don't save / Cancel. */
const asking = signal<number | null>(null);

/** Close a tab (×, middle click, Ctrl+W): at once when it is saved, else ask in the tab. */
export function requestCloseTab(id: number) {
  if (closeTab(id)) { if (asking.peek() === id) asking.value = null; return; }
  asking.value = id;
}

/** Ctrl+W: closes the tab shown. In a sheet's tab ("↳ X1") that is the sheet's tab: the circuit's whole tab closed
 *  (at once when saved) while the user meant to leave the sheet. */
export function closeActiveTab() {
  const ids = sheetPath.peek().map(r => r.id);
  if (ids.length) closeSheetTab(activeTab.peek(), ids); else requestCloseTab(activeTab.peek());
}

/** Save the tab (it becomes the active one: Save works on the open circuit), then close it; a cancelled Save keeps it. */
async function saveAndClose(id: number) {
  asking.value = null;
  if (activeTab.peek() !== id) switchTab(id);
  if (await saveFile()) closeTab(id, true);
}

/** Switch to the next (+1) or previous (-1) tab, wrapping around (Ctrl+Tab / Ctrl+Shift+Tab). */
export function cycleTab(dir: 1 | -1) {
  const list = tabs.peek();
  if (list.length < 2) return;
  const i = list.findIndex(t => t.id === activeTab.peek());
  switchTab(list[(i + dir + list.length) % list.length].id);
}

/** The tab's name: the file name once saved, else (and for an opened example) the circuit's own name. */
const tabName = (t: DocTab) => (t.example ? exampleText(t.name) : t.path ? t.title : t.name === "Untitled" ? tr(t.name) : t.name);
const tabState = (t: DocTab) => (t.example ? ' · example' : t.path ? '' : ' · not saved');
/** The tab list (▾) is open; the tab being renamed (double-click on a circuit that has no file yet). */
const listOpen = signal(false);
const renaming = signal<number | null>(null);

/** Rename the active circuit (doc.name, one undo step). */
function rename(text: string) {
  const name = text.trim();
  renaming.value = null;
  if (name && name !== root.peek().name) applyOps({ op: 'doc', key: 'name', value: name }, 'user', { summary: `Renamed the circuit to ${name}` });
}

export function DocTabs() {
  // the tab list closes on a click elsewhere or Esc
  useLayoutEffect(() => {
    if (!listOpen.value) return;
    const off = (e: Event) => { if (!(e.target as HTMLElement).closest?.('.dt-menu, .dt-list')) listOpen.value = false; };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); listOpen.value = false; } };
    window.addEventListener('mousedown', off, true); window.addEventListener('keydown', esc, true);
    return () => { window.removeEventListener('mousedown', off, true); window.removeEventListener('keydown', esc, true); };
  }, [listOpen.value]);
  // Esc answers a Save / Don't save / Cancel prompt with Cancel (the prompt stayed on the tab until a button was clicked)
  useLayoutEffect(() => {
    if (asking.value === null) return;
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); asking.value = null; } };
    window.addEventListener('keydown', esc, true);
    return () => window.removeEventListener('keydown', esc, true);
  }, [asking.value]);
  const list = tabs.value;
  // sheets opened for editing get their own tabs after their circuit's tab (same document: edits are the circuit's)
  sheetTabs.value; root.value;
  const here = sheetPath.value.map(r => r.id).join('/');
  return (
    <div class="doctabs">
      {/* many tabs scroll, with ‹ › arrows; the active tab is scrolled into view */}
      <ScrollTabs label={tr("Open circuits")} cls="doctabs-strip">
        {list.flatMap(t => {
          const on = t.id === activeTab.value && !here, name = tabName(t);
          const canRename = on && (!t.path || !!t.example);
          return [
            <div key={t.id} class={'doctab' + (on ? ' on' : '')} role="tab" aria-selected={on}
              onMouseDown={e => { if (e.button === 1) e.preventDefault(); }}
              onMouseUp={e => { if (e.button === 1) { e.preventDefault(); requestCloseTab(t.id); } }}>
              {renaming.value === t.id && on
                ? <input class="input dt-ren" aria-label={tr("Circuit name")} value={t.name} ref={el => { if (el && document.activeElement !== el) { el.focus(); el.select(); } }}
                  onKeyDown={e => { e.stopPropagation(); if (e.key === 'Enter') rename((e.currentTarget as HTMLInputElement).value); if (e.key === 'Escape') renaming.value = null; }}
                  onBlur={e => { if (renaming.value === t.id) rename((e.currentTarget as HTMLInputElement).value); }} />
                : <button class="dt-l" onClick={() => { if (t.id === activeTab.peek()) gotoSheetLevel(0); else switchTab(t.id); }} onDblClick={() => { if (canRename) renaming.value = t.id; }}
                  title={t.example ? uiText("{1} · an example: Save as keeps a copy", name) : t.path ? t.path : uiText("{1} · not saved yet{2}", name, canRename ? ' · double-click to rename' : '')}>{name}{tabState(t)}{t.dirty ? ' •' : ''}</button>}
              {asking.value === t.id
                ? <span class="dt-ask" role="group" aria-label={uiText("{1} has unsaved changes", name)}>
                  <button class="dt-x dt-confirm dt-save" onClick={() => saveAndClose(t.id)}>{tr("Save")}</button>
                  <button class="dt-x dt-confirm" title={tr("Close and lose the unsaved changes")} onClick={() => { asking.value = null; closeTab(t.id, true); }}>{tr("Don't save")}</button>
                  <button class="dt-x dt-confirm dt-cancel" onClick={() => { asking.value = null; }}>{tr("Cancel")}</button>
                </span>
                : <button class="dt-x" aria-label={uiText("Close {1}", name)} title={tr("Close (Ctrl+W, middle click)")} onClick={() => requestCloseTab(t.id)}>×</button>}
            </div>,
            ...liveSheetTabs(t.id).map(sh => {
              const key = sh.ids.join('/'), son = t.id === activeTab.value && here === key;
              const open = async () => { if (t.id !== activeTab.peek()) switchTab(t.id); await gotoSheetPath(sh.ids); };
              return (
                <div key={t.id + ':' + key} class={'doctab dt-sheet' + (son ? ' on' : '')} role="tab" aria-selected={son}
                  onMouseDown={e => { if (e.button === 1) e.preventDefault(); /* no autoscroll on a middle click, as on the circuit's tab */ }}
                  onMouseUp={e => { if (e.button === 1) { e.preventDefault(); closeSheetTab(t.id, sh.ids); } }}>
                  <button class="dt-l" onClick={open} title={uiText("Subcircuit {1} of {2}: its edits are part of {3} (saved and simulated with it)", sh.name, name, name)}>↳ {sh.name}</button>
                  <button class="dt-x" aria-label={uiText("Close subcircuit {1}", sh.name)} title={uiText("Close this sheet's tab")} onClick={() => closeSheetTab(t.id, sh.ids)}>×</button>
                </div>
              );
            }),
          ];
        })}
      </ScrollTabs>
      {list.length > 1 && <button class="dt-list" aria-label={tr("All open circuits")} title={tr("All open circuits")} aria-haspopup="menu" aria-expanded={listOpen.value} onClick={() => { listOpen.value = !listOpen.value; }}>▾</button>}
      {listOpen.value && <div class="dt-menu" role="menu" aria-label={tr("Open circuits")}>
        {list.map(t => <button key={t.id} role="menuitem" class={t.id === activeTab.value ? 'on' : ''} onClick={() => { listOpen.value = false; switchTab(t.id); }}>{tabName(t)}{tabState(t)}{t.dirty ? ' •' : ''}</button>)}
      </div>}
    </div>
  );
}
