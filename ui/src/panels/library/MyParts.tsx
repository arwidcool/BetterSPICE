import { uiText, tr } from '@/locales/language';
// "My parts" library family: parts and symbols the user (Part Wizard, Symbol editor) or an AI agent saved, plus the
// repo parts in parts/library. Click places the part; "Edit symbol" opens the symbol editor; user items can be removed.
import { signal } from '@preact/signals';
import { useMemo } from 'preact/hooks';
import { userParts, userLibReady, userLibLocation, placeUserPart, removeUserItem, userPartSvg, type UserPart } from '@/editor/userlib';
import { activeTool, showToast, logActivity } from '@/state/ui';

/** Id of the item whose Remove button was pressed once (second press removes). */
const armed = signal<string | null>(null);

/** Opens the symbol editor: a new standalone symbol (saved to My parts), or the symbol of a library item. */
export async function openSymbolEditorFor(it?: UserPart) {
  const { openSymbolEditor } = await import('@/symbol-editor/index');
  if (!it) { openSymbolEditor({ kind: 'bssym' }); return; }
  if (it.kind === 'symbol') openSymbolEditor({ kind: 'bssym', symbol: it.data });
  else openSymbolEditor({ kind: 'bspart', bspart: it.data });
}

export function placeLibraryItem(it: UserPart) {
  if (it.error) { showToast(it.error); return; }
  activeTool.value = 'place';
  if (!placeUserPart(it.id)) { activeTool.value = 'select'; showToast(uiText("{1} cannot be placed. See Diagnostics", it.name)); }
}

function ItemRow({ it }: { it: UserPart }) {
  const svg = useMemo(() => userPartSvg(it.id, { width: 40, height: 28 }), [it]);
  const isArmed = armed.value === it.id;
  const sub = it.error ? it.error : [it.kind === 'symbol' ? 'Symbol' : (it.type ?? 'part') + (it.variant ? ' · ' + it.variant : ''), it.description].filter(Boolean).join(' · ');
  return (
    <div class={'urow' + (it.source === 'library' ? ' lib' : '') + (it.error ? ' bad' : '')}>
      <button class="mrow vres" title={it.error ? it.error : `Place ${it.name} (${it.file})`} onClick={() => placeLibraryItem(it)}>
        {svg ? <span class="usym" aria-hidden="true" dangerouslySetInnerHTML={{ __html: svg }} /> : <span class="exi">IC</span>}
        <b>{it.name}</b><span class="d">{sub}</span>
      </button>
      <span class="uact">
        {it.kind === 'part' && <button class="btn2 sm" disabled={!it.data} title={it.source === 'user' ? uiText("Edit {1} in the Part Wizard (Save replaces {2})", it.name, it.file) : uiText("Open a copy of {1} in the Part Wizard (saves to My parts)", it.name)}
          onClick={() => { void import('@/panels/wizard/open').then(m => m.editPartInWizard(it)); }}>{tr("Edit part")}</button>}
        <button class="btn2 sm" disabled={!!it.error && !it.data} title={uiText("Edit the symbol of {1}", it.name)} onClick={() => { openSymbolEditorFor(it); }}>{tr("Edit symbol")}</button>
        {it.source === 'user' && <button class={'btn2 sm' + (isArmed ? ' danger' : '')} title={isArmed ? uiText("Press again to remove {1}", it.file) : uiText("Remove {1} from My parts", it.file)}
          onClick={() => {
            if (!isArmed) { armed.value = it.id; setTimeout(() => { if (armed.peek() === it.id) armed.value = null; }, 4000); return; }
            armed.value = null;
            removeUserItem(it.id).then(ok => { if (ok) { logActivity('user', `Removed ${it.file} from My parts`); showToast(`Removed ${it.name}`); } })
              .catch(e => showToast(`Could not remove ${it.file}: ${e instanceof Error ? e.message : e}`));
          }}>{isArmed ? uiText("Confirm") : uiText("Remove")}</button>}
      </span>
    </div>
  );
}

export function MyPartsBody() {
  const items = userParts.value;
  const mine = items.filter(i => i.source === 'user');
  const lib = items.filter(i => i.source === 'library');
  return (
    <div class="sub myparts">
      <div class="uhead">
        <button class="btn2 sm" onClick={() => { openSymbolEditorFor(); }}>{tr("New symbol…")}</button>
        <button class="btn2 sm" title={tr("Part Wizard: a new part (an unfinished new-part draft opens where you left it)")} onClick={() => { void import('@/panels/wizard/open').then(m => m.openNewPart()); }}>{tr("New part…")}</button>
      </div>
      <div class="subc">
        <h5><span>{tr("My parts")}</span><em class="lvl">{mine.length}</em></h5>
        {!userLibReady.value && <div class="note">{tr("Reading the parts folder…")}</div>}
        {userLibReady.value && !mine.length && <div class="note">{tr("Nothing saved yet. Parts from the Part Wizard (Save to My parts), the Symbol editor and AI agents appear here.")}</div>}
        {mine.map(it => <ItemRow key={it.id} it={it} />)}
        {userLibLocation.value && <div class="note">{tr("Stored in")} {userLibLocation.value}</div>}
      </div>
      {lib.length > 0 && <div class="subc">
        <h5><span>{tr("Part library")}</span><em class="lvl">{lib.length}</em></h5>
        {lib.map(it => <ItemRow key={it.id} it={it} />)}
      </div>}
    </div>
  );
}

export const myPartsCount = () => userParts.value.length;
