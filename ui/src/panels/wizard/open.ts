import { uiText } from '@/locales/language';
// Entry points into the Part Wizard that other panels use without loading the dialog itself: edit a saved part, open
// a .bspart file, start a new part. The state is replaced only after the file reads cleanly (a bad file never wipes a draft).
import { openDialog, showToast } from '@/state/ui';
import type { UserPart } from '@/editor/userlib';
import { templates, loadTemplates } from './templates';
import { wiz, empty } from './state';
import { bspartToWiz } from './build';

/** Open a part in the wizard to edit it: My parts items are saved back to their file (a new part number renames it);
 *  library parts open as a copy that saves to My parts. */
export async function editPartInWizard(it: UserPart): Promise<boolean> {
  if (it.kind !== 'part' || !it.data) { showToast(uiText("{1} is not a part", it.name)); return false; }
  await loadTemplates();
  try {
    wiz.value = bspartToWiz(it.data, templates.value, it.source === 'user' ? { id: it.id, file: it.file, mpn: it.name } : null);
  } catch (e) { showToast(uiText("Cannot open {1} in the Part Wizard: {2}", it.file, e instanceof Error ? e.message : e)); return false; }
  openDialog('wizard');
  return true;
}

/** A .bspart file's text into the wizard (as a new part: Save to My parts adds it). Throws with the reason. */
export async function importBspartText(text: string, file = 'part.bspart'): Promise<void> {
  let j: any;
  try { j = JSON.parse(text); } catch (e) { throw new Error(`${file} is not valid JSON: ${e instanceof Error ? e.message : e}`); }
  await loadTemplates();
  wiz.value = bspartToWiz(j, templates.value, null);
}

/** A fresh, empty wizard (the draft in progress is replaced). */
export function newPartInWizard() { wiz.value = empty(); openDialog('wizard'); }

/** "New part…": the unfinished new-part draft where it was left; after editing a saved part, a fresh one. */
export function openNewPart() {
  if (wiz.value.editing || wiz.value.orig) wiz.value = empty();
  openDialog('wizard');
}
