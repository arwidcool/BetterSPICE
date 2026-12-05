// Where the editor reads and writes a module's own file (sheets[].file): relative to the circuit's folder, `..` to a
// folder beside it included (owner, 5 Dec 2026). A path with a drive, share or root is never read, opened or saved,
// the same rule as the engine's sheet loader (crates/bs-engine/tests/sheet_paths.rs).
// Run: node --test ui/tests/sheet-file-paths.test.mjs
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
const here = path.dirname(fileURLToPath(import.meta.url));
const vite = await createServer({ root: path.join(here, '..'), appType: 'custom', logLevel: 'silent', server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true } });
after(() => vite.close());
const C = await vite.ssrLoadModule('/src/state/circuit.ts');

const OUTSIDE = ['C:/other/s.bsc', 'C:\\other\\s.bsc', 'C:s.bsc', '/other/s.bsc', '\\other\\s.bsc', '\\\\host\\share\\s.bsc', '//host/share/s.bsc', '\\\\?\\C:\\other\\s.bsc'];
const INSIDE = ['s.bsc', './s.bsc', 'blocks/s.bsc', '../near/s.bsc', '..\\near\\s.bsc'];
const child = JSON.stringify({ bsc: 1, name: 'child', parts: [], wires: [], labels: [], probes: [] });
const sheet = (id, file) => ({ id, name: id, at: [10, 0], size: [6, 6], pins: [], file });
const withSheets = files => ({ bsc: 1, name: 'top', parts: [], wires: [], labels: [], probes: [], sheets: files.map((f, i) => sheet(`S${i + 1}`, f)) });

test('a module file path is relative to the circuit folder, .. included; drive, share and root paths are refused', () => {
  for (const f of INSIDE) assert.equal(C.sheetFilePath('C:/work/top.bsc', f), 'C:/work/' + f, f);
  assert.equal(C.sheetFilePath('/home/u/top.bsc', '../near/s.bsc'), '/home/u/../near/s.bsc');
  for (const f of OUTSIDE) assert.equal(C.sheetFilePath('C:/work/top.bsc', f), null, f);
});

test('opening a circuit reads only its relative module files', async () => {
  const asked = new Set();
  C.setSheetReader(async f => { asked.add(f); return child; });
  try {
    C.docDiags.value = [];
    C.openDoc(withSheets([...OUTSIDE, ...INSIDE]), 'C:/work/top.bsc');
    await C.loadSheetFiles();
    assert.deepEqual([...asked].sort(), [...INSIDE].sort(), 'the reader was asked for a path with a drive, share or root');
    const left = C.docDiags.peek().filter(d => /drive, share or root/.test(d.message));
    assert.equal(left.length, OUTSIDE.length, JSON.stringify(C.docDiags.peek().map(d => d.message)));
  } finally { C.setSheetReader(null); }
});

test('opening a module by hand does not read a path with a drive, share or root', async () => {
  for (const f of OUTSIDE) {
    let called = false;
    C.setSheetReader(null);
    C.openDoc(withSheets([f]), 'C:/work/top.bsc');
    const ok = await C.openSheet('S1', async () => { called = true; return child; });
    assert.equal(called, false, f);
    assert.equal(ok, false, f);
  }
});

test('a module with a drive, share or root path is never saved to that path', () => {
  const top = withSheets([...OUTSIDE, 'kept.bsc']);
  const doc = JSON.parse(child);
  top.sheets = top.sheets.map(s => ({ ...s, doc }));
  const files = new Map(top.sheets.map(s => [s.file, doc]));
  const out = C.sheetFilesToSave(top, files).map(s => s.file);
  assert.deepEqual(out, ['kept.bsc']);
});
