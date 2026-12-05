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
  assert.equal(plain(L.runSpeedShort(162 * us, ms)), '162 µs/s, 0.16× the timebase');
  assert.match(plain(L.runSpeedLong(162 * us, ms)), /^162 µs of circuit time per real second, 0\.16× the 1 ms\/s timebase$/);
});
test('toolbar, tooltip and banner all read the one function, none builds its own rate text', () => {
  for (const f of ['Timebase.tsx', 'LiveQualityBanner.tsx']) {
    const src = readFileSync(new URL('../src/shell/' + f, import.meta.url), 'utf8');
    assert.match(src, /runSpeed(Long|Short)\(s\.rate, s\.sp\)/, f);
    assert.doesNotMatch(src, /eng\(s\.rate/, f + ' still formats the rate by itself');
  }
});
