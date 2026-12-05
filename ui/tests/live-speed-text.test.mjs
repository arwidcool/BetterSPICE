// R5: the live view says how fast it really runs: circuit time per real second and the multiple of the timebase,
// from one source (ui/src/shell/liveSpeed.ts) used by the toolbar note, its tooltip and the banner.
// Run: node --test ui/tests/live-speed-text.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
register('./ts-hooks.mjs', import.meta.url);
const L = await import('../src/shell/liveSpeed.ts');
const ms = 1e-3, us = 1e-6;
const plain = t => t.replace(/[⁠   ]+/g, ' ');

test('the speed text is the measured rate over the timebase', () => {
  assert.equal(L.speedRatio(162 * us, ms), '0.16×');
  assert.equal(L.speedRatio(500 * us, ms), '0.5×');
  assert.equal(L.speedRatio(ms, ms), '1×');
  assert.equal(L.speedRatio(4.2 * us, ms), '0.0042×');
  assert.equal(L.speedRatio(799 * us, ms), '0.79×', 'behind never rounds up to a better figure');
  assert.equal(plain(L.runSpeedShort(162 * us, ms)), '0.16× speed');
  assert.match(plain(L.runSpeedLong(162 * us, ms)), /^162 µs of circuit time per real second, 0\.16× the 1 ms\/s timebase$/);
});
test('toolbar, tooltip and banner all read the one function, none builds its own rate text', () => {
  for (const f of ['Timebase.tsx', 'LiveQualityBanner.tsx']) {
    const src = readFileSync(new URL('../src/shell/' + f, import.meta.url), 'utf8');
    assert.match(src, /runSpeed(Long|Short)\(s\.rate, s\.sp\)/, f);
    assert.doesNotMatch(src, /eng\(s\.rate/, f + ' still formats the rate by itself');
  }
});

// R5 follow-up: Balanced raised the max step, but the circuit's switching edges set the real step
const ns = 1e-9;
const facts = o => ({ raised: true, behind: true, d: 50 * us, b: 200 * ns, mean: 40 * ns, rate: 40 * us, sp: 200 * us, ...o });
test('edge-bound circuit: the banner does not claim the raised step; it says the edges set the step', () => {
  const f = facts({});
  assert.equal(L.edgeBound(f), true);
  const t = plain(L.stepClause(f, 'Balanced'));
  assert.equal(t, "switching edges hold the step at 40 ns. Balanced can't go faster");
  assert.doesNotMatch(t, /50 µs/);
});
test('normal Balanced case (steps follow the raised max, or the view keeps up): the raised step is shown', () => {
  for (const f of [facts({ mean: 40 * us }), facts({ mean: 0 }), facts({ behind: false, rate: 200 * us }), facts({ mean: 40 * ns, behind: false, rate: 200 * us })]) {
    assert.equal(L.edgeBound(f), false);
    assert.equal(plain(L.stepClause(f, 'Balanced')), 'step 50 µs, not 200 ns');
  }
  assert.equal(L.stepClause(facts({ raised: false }), 'Exact'), '');
});
test('the banner builds its step text from stepClause, not by itself', () => {
  const src = readFileSync(new URL('../src/shell/LiveQualityBanner.tsx', import.meta.url), 'utf8');
  assert.match(src, /stepClause\(s, /);
  assert.doesNotMatch(src, /, not \$\{eng/);
});

test('status bar step: the mean step taken with the max beside it, one formatter', () => {
  assert.equal(plain(L.statusStep(50 * us, 40 * ns).text), '40 ns (max 50 µs)');
  assert.match(plain(L.statusStep(50 * us, 40 * ns).title), /Mean step really taken/);
  assert.equal(plain(L.statusStep(50 * us, 0).text), '50 µs', 'not measured: the max step alone');
  assert.equal(plain(L.statusStep(50 * us, 49 * us).text), '50 µs', 'steps as long as the max: the max alone');
  const src = readFileSync(new URL('../src/shell/StatusBar.tsx', import.meta.url), 'utf8');
  assert.match(src, /statusStep\(/);
  assert.doesNotMatch(src, /Step <b>\{eng\(dt\.value/, 'the status bar still shows only the max step');
});

test('the banner text holds no JSX left inside a template string', () => {
  const src = readFileSync(new URL('../src/shell/LiveQualityBanner.tsx', import.meta.url), 'utf8');
  for (const m of src.matchAll(/`[^`]*`/g)) assert.doesNotMatch(m[0], /[^$]\{hotkeyParen/, 'a {hotkeyParen(...)} inside a template string prints as text');
});
