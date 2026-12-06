import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const vite = await createServer({
  root: fileURLToPath(new URL('../', import.meta.url)),
  server: { middlewareMode: true, hmr: false, ws: false },
  optimizeDeps: { noDiscovery: true },
  logLevel: 'silent',
});
after(() => vite.close());

test('language changes the UI text and document language, with an English fallback', async () => {
  const prefs = new Map([['bs.language', 'invalid']]);
  globalThis.localStorage = { getItem: key => prefs.get(key), setItem: (key, value) => prefs.set(key, value) };
  globalThis.document = { documentElement: {} };

  const { exampleText, language, tr, uiText } = await vite.ssrLoadModule('/src/locales/language.ts');
  const { commandLabel } = await vite.ssrLoadModule('/src/shell/commandLabels.ts');
  const resistor = { id: 'place.res', label: 'Resistor', menuPath: 'Place/Resistor' };
  const example = 'Voltage divider with load';
  assert.equal(language.value, 'en');
  assert.equal(tr('File'), 'File');

  language.value = 'vi';
  assert.equal(tr('File'), 'Tệp');
  assert.equal(commandLabel(resistor), 'Resistor');
  assert.equal(exampleText(example), 'Mạch chia áp có tải');
  assert.equal(uiText('Could not save {1}: {2}', 'R1.bsc', 'E_IO'), 'Không thể lưu R1.bsc: E_IO');
  assert.equal(tr('untranslated message'), 'untranslated message');
  assert.equal(tr('toString'), 'toString');
  assert.equal(document.documentElement.lang, 'vi');
  assert.equal(prefs.get('bs.language'), 'vi');

  language.value = 'en';
  assert.equal(tr('File'), 'File');
  assert.equal(exampleText(example), example);
  assert.equal(uiText('Could not save {1}: {2}', 'R1.bsc', 'E_IO'), 'Could not save R1.bsc: E_IO');
  assert.equal(document.documentElement.lang, 'en');
  assert.equal(prefs.get('bs.language'), 'en');
});
