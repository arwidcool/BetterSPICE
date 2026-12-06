// File > Quit and Help > Open log folder exist (UX-8), Quit words its unsaved-work question like the window's own close prompt,
// and in a browser tab both are off with a reason. Run: node --test ui/tests/app-exit.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { register } from 'node:module';
register('./ts-hooks.mjs', import.meta.url);
const src = f => fs.readFileSync(new URL('../src/' + f, import.meta.url), 'utf8');

test('the File menu has Quit and the Help menu has Open log folder, both only in the window', () => {
  const core = src('shell/coreCommands.ts');
  const q = core.split('\n').find(l => l.includes("id: 'file.quit'"));
  const h = core.split('\n').find(l => l.includes("id: 'help.logFolder'"));
  assert.ok(q && q.includes("menuPath: 'File/Quit'") && q.includes('enabled: inWindow') && q.includes('disabledHint'), q);
  assert.ok(h && h.includes("menuPath: 'Help/Open log folder'") && h.includes('enabled: inWindow') && h.includes('disabledHint'), h);
});
test('the unsaved-work question matches the window close prompt in src-tauri', async () => {
  const rust = fs.readFileSync(new URL('../../src-tauri/src/desktop.rs', import.meta.url), 'utf8');
  for (const w of ['The circuit has unsaved changes.', 'has unsaved changes', 'circuits have unsaved changes', 'Save before closing {}?', 'app.package_info().name']) assert.ok(rust.includes(w), w);
  const config = JSON.parse(fs.readFileSync(new URL('../../src-tauri/tauri.conf.json', import.meta.url), 'utf8'));
  const question = `Save before closing ${config.productName}?`;
  const { unsavedMessage } = await import('../src/shell/unsaved.ts');
  assert.equal(unsavedMessage([]), `The circuit has unsaved changes.\n\n${question}`);
  assert.equal(unsavedMessage(['a.bsc']), `a.bsc has unsaved changes.\n\n${question}`);
  assert.equal(unsavedMessage(['a', 'b']), `2 circuits have unsaved changes: a, b.\n\n${question}`);
});
test('Quit goes through the window close path and the log folder has its own command (src-tauri)', () => {
  const lib = fs.readFileSync(new URL('../../src-tauri/src/lib.rs', import.meta.url), 'utf8');
  const desk = fs.readFileSync(new URL('../../src-tauri/src/desktop.rs', import.meta.url), 'utf8');
  for (const c of ['desktop::quit_app', 'desktop::open_log_folder']) assert.ok(lib.includes(c), `${c} is registered`);
  // quit_app must raise CloseRequested (w.close()), not skip the unsaved prompt as close_now does
  const q = desk.slice(desk.indexOf('pub fn quit_app'), desk.indexOf('pub fn open_log_folder'));
  assert.ok(q.includes('w.close()') && !q.includes('closing'), 'quit_app closes the normal way');
  const ex = src('shell/appExit.ts');
  assert.ok(ex.indexOf("invoke('quit_app')") > 0 && ex.indexOf("invoke('quit_app')") < ex.indexOf('plugin:dialog|message'), 'the UI asks the backend first');
  assert.ok(ex.includes("invoke('open_log_folder')"), 'Open log folder uses the backend command');
});
