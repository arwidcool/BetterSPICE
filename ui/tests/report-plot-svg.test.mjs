// The browser report's waveform plot (ui/src/panels/report/plot-svg.ts): the probe's colour and unit come from the
// circuit file and stay text inside their own attribute and element, whatever they hold (an XML attribute value in
// double quotes ends at the next `"`, an element at the next `<`).
// Run: node --test ui/tests/report-plot-svg.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
register('./ts-hooks.mjs', import.meta.url);
const { plotSvg, traceColour } = await import('../src/panels/report/plot-svg.ts');

const t = [0, 1e-3, 2e-3, 3e-3];
const tags = svg => [...svg.matchAll(/<([a-z]+)\b/g)].map(m => m[1]);
const attr = (svg, el, name) => new RegExp(`<${el}\\b[^>]*\\s${name}="([^"]*)"`).exec(svg)?.[1];
const unesc = s => s.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

test('a probe colour from the file stays inside the stroke attribute of the trace', () => {
  const colour = '#123456" stroke-width="9"/><g id="extra"></g><path d="M0 0';
  const s = { name: 'V(OUT)', unit: 'V', values: [0, 1, 2, 3], color: colour };
  const c = traceColour(s, 0);
  assert.equal(c, colour, 'the probe keeps its own colour');
  const svg = plotSvg(t, s, c);
  assert.deepEqual(tags(svg), ['svg', 'rect', 'text', 'text', 'text', 'text', 'path'], svg);
  assert.equal(unesc(attr(svg, 'path', 'stroke')), colour, svg);
  assert.equal(attr(svg, 'path', 'stroke-width'), '1.5', svg);
});

test('a unit from the file stays text in the axis labels', () => {
  const s = { name: 'V(OUT)', unit: 'V</text><g id="extra"></g><text>', values: [0, 1, 2, 3] };
  const svg = plotSvg(t, s, traceColour(s, 2));
  assert.deepEqual(tags(svg), ['svg', 'rect', 'text', 'text', 'text', 'text', 'path'], svg);
  assert.equal(attr(svg, 'path', 'stroke'), '#BA4E00', 'the third palette colour by place');
});

test('theme tokens print in their paper shade', () => {
  assert.equal(traceColour({ name: 'a', unit: 'V', values: [], color: 'var(--tr4)' }, 0), '#1D4ED8');
  assert.equal(traceColour({ name: 'a', unit: 'V', values: [], color: 'var(--accent)' }, 1), '#15803D');
});
