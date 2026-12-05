// IC2 (audit item 1.5): the golden file of value texts (tests/fixtures/values.json), read here by the UI's engine-side
// reader (format.ts engineValue and partNum) and by crates/bs-engine/tests/golden_values.rs for the Rust one (params.rs).
// Both must read every text to the same number. The expected numbers are literals worked out by hand from the ngspice
// manual. A text the engine refuses, or reads as inf or nan, is null (the part keeps its default, so NaN here).
// Run: node --test ui/tests/golden-values.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
register('./ts-hooks.mjs', import.meta.url);
const F = await import('../src/engine/format.ts');
const golden = JSON.parse(readFileSync(new URL('../../tests/fixtures/values.json', import.meta.url), 'utf8'));
const COLS = [['general', 'vdc', 'v'], ['res', 'res', 'r'], ['cap', 'cap', 'c'], ['ind', 'ind', 'l']];
const close = (a, b) => a === b || Math.abs(a - b) <= golden.rel_tol * Math.max(Math.abs(a), Math.abs(b));

test('the golden file is not empty and every column is a number or null', () => {
  assert.ok(golden.cases.length >= 60, `the golden file lost cases: ${golden.cases.length}`);
  for (const c of golden.cases) for (const [col] of COLS)
    assert.ok(c[col] === null || typeof c[col] === 'number', `${JSON.stringify(c.text)} column ${col}`);
});

test('engineValue reads every golden text to its number', () => {
  const bad = [];
  let checked = 0;
  for (const c of golden.cases) for (const [col, kind, key] of COLS) {
    const w = c[col], x = F.engineValue(c.text, kind, key);
    checked++;
    if (!(w === null ? !isFinite(x) : close(x, w))) bad.push(`${JSON.stringify(c.text)} as ${col}: golden ${w}, ui ${x}`);
  }
  assert.equal(checked, golden.cases.length * COLS.length);
  assert.deepEqual(bad, []);
});

test('engineValue without a part type reads the general column', () => {
  const bad = [];
  for (const c of golden.cases) {
    const w = c.general, x = F.engineValue(c.text);
    if (!(w === null ? !isFinite(x) : close(x, w))) bad.push(`${JSON.stringify(c.text)}: golden ${w}, ui ${x}`);
  }
  assert.deepEqual(bad, []);
});

test('partNum (the JS fallback engine\'s parameter read) gives the same numbers', () => {
  const bad = [];
  for (const c of golden.cases) for (const [col, kind, key] of COLS) {
    const w = c[col], x = F.partNum(c.text, NaN, kind, key);
    if (!(w === null ? Number.isNaN(x) : close(x, w))) bad.push(`${JSON.stringify(c.text)} as ${col}: golden ${w}, ui ${x}`);
  }
  assert.deepEqual(bad, []);
});
