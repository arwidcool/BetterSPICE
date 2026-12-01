// B2 (1.0.1): Simulate's "All signals" transient of a long run on a large circuit. The web app's Simulate failed with
// "Cannot read properties of null (reading 't')": the run keeps every net and part current at every step when that fits
// the 30 M value budget (ALL_BUDGET), and the WASM `tran` handed it over as one JSON text. Past about 512 M characters
// (some 25 M values) the browser cannot make that text a string, so `tran` gave null and tranCore read `.t` of null.
// The circuit here is a 30-section RC ladder driven by a 1 kHz sine, 0.3 s at a 1 us maximum step: about 28 M values,
// inside the budget and past the JSON limit. Now the run hands its signals over as typed arrays (WASM tranArrays) and
// gives every signal at every step. A short run checks that tranArrays gives the same numbers, bit for bit, as `tran`.
// Heavy (about 2 s and 0.5 GB, 1.5 GB at its peak before the fix): tools/test/ui-tests.json lists it with the heavy files.
// Run: node --test ui/tests/tran-all-big.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { readFileSync, existsSync } from 'node:fs';
register('./ts-hooks.mjs', import.meta.url);
register('./tol-band-hooks.mjs', import.meta.url);
const wasmFile = new URL('../src/engine/wasm/pkg/bs_wasm_bg.wasm', import.meta.url);
const have = existsSync(wasmFile);
if (have) { const bytes = readFileSync(wasmFile); globalThis.__bsWasm = async () => bytes; }
const W = have ? await import('../src/engine/wasm.ts') : null;
const T = have ? await import('../src/panels/analysis/tranCore.ts') : null;
const m = have ? await W.loadWasmModule() : null;

/** An N-section RC ladder (1 kOhm, 10 nF) from a 1 V, 1 kHz sine, one ground part, a probe on the last node. */
function ladder(n) {
  const parts = [{ id: 'V1', type: 'vsin', pins: [[0, 0], [0, 8]], p: { amp: 1, freq: 1000 } }, { id: 'G1', type: 'gnd', pins: [[0, 8]] }];
  const wires = [];
  for (let k = 1; k <= n; k++) {
    parts.push({ id: `R${k}`, type: 'res', pins: [[4 * k - 4, 0], [4 * k, 0]], p: { r: 1000 } });
    parts.push({ id: `C${k}`, type: 'cap', pins: [[4 * k, 0], [4 * k, 8]], p: { c: 1e-8 } });
    wires.push([4 * k - 4, 8, 4 * k, 8]);
  }
  return { bsc: 1, name: 'ladder', parts, wires, labels: [], probes: [{ kind: 'v', label: 'V end', at: [4 * n, 0] }], sim: {} };
}

test('a full transient past the JSON text limit gives every signal at every step', { skip: !have && 'no WASM package' }, async () => {
  const d = ladder(30), maxStep = 1e-6;
  const map = m.netMap(JSON.stringify(d));
  const signals = map.netNames.length + d.parts.length;
  // 95 % of the budget: the run takes the "every signal" path (not the thinned copy)
  const steps = Math.floor(0.95 * T.ALL_BUDGET / signals), stop = steps * maxStep;
  assert.ok(Math.ceil(stop / maxStep) * signals <= T.ALL_BUDGET);
  let r;
  try { r = await T.runTran({ doc: d, stop, maxStep, start: 0, extra: [], only: false, all: true }); }
  catch (e) { assert.fail(`the run failed: ${e?.message ?? e}`); }
  assert.ok(r.t.length >= steps, `points ${r.t.length} >= ${steps}`);
  assert.equal(r.allT, undefined, 'every signal at every step, not a thinned copy');
  // every net voltage and every part current (31 nets, the source and the 60 R and C)
  assert.equal(r.all.length, 31 + 1 + 60, r.all.map(s => s.name).slice(0, 5).join(', '));
  const values = r.all.reduce((a, s) => a + s.values.length, 0);
  assert.ok(values > 2.5e7, `${values} values`);
  for (const s of r.all) assert.equal(s.values.length, r.t.length, s.name);
  // the probe reads the last node: a sine filtered by the ladder, within the source's 1 V
  const end = r.series.find(s => s.name === 'V end');
  assert.ok(end && end.values.length === r.t.length);
  const peak = end.values.reduce((a, v) => Math.max(a, Math.abs(v)), 0);
  assert.ok(peak > 0.01 && peak < 1, `V end peak ${peak}`);
  assert.equal(r.t[r.t.length - 1] >= stop * (1 - 1e-9), true);
});

test('tranArrays gives the numbers of tran, bit for bit', { skip: !have && 'no WASM package' }, () => {
  const json = JSON.stringify(ladder(5));
  const a = m.tranArrays(json, 2e-3, 1e-6), b = m.tran(json, 2e-3, 1e-6);
  assert.ok(a.t instanceof Float64Array);
  assert.deepEqual(Array.from(a.t), b.t);
  assert.deepEqual(a.series.map(s => [s.name, s.unit]), b.series.map(s => [s.name, s.unit]));
  a.series.forEach((s, k) => assert.deepEqual(Array.from(s.values), b.series[k].values, s.name));
  assert.equal(a.x_name, b.x_name);
  assert.deepEqual(a.diags, b.diags);
});
