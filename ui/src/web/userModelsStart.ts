import { uiText } from '@/locales/language';
// Web app start-up for "My models" (web/userModels.ts): read what the browser kept, check the model folders, add the menu commands.
import { register } from '@/shell/commands';
import { showPane, showToast } from '@/state/ui';
import { openCats } from '@/panels/library/Library';
import { loadUserModels, checkFolders, pickModelFiles, openModelFolder, canPickFolder } from './userModels';
import { addFiles } from './UserModelsUi';

/** Open the library on My models. */
function reveal() {
  showPane('lib');
  if (!openCats.peek().has('mymodels')) openCats.value = new Set([...openCats.peek(), 'mymodels']);
}

export function startUserModels() {
  void loadUserModels().then(checkFolders);
  register('file.importModels', 'Import model files…', undefined, () => { reveal(); void pickModelFiles().then(addFiles); }, 'File/Import model files', { group: 2 });
  if (canPickFolder()) {
    register('file.openModelFolder', 'Open a model folder…', undefined, () => {
      reveal();
      void openModelFolder().then(m => { if (m) showToast(m, 5000, { kind: 'ok' }); }).catch(x => showToast(uiText("The folder could not be opened: {1}", x instanceof Error ? x.message : x), 7000, { kind: 'warn' }));
    }, 'File/Open a model folder', { group: 2 });
  }
}
