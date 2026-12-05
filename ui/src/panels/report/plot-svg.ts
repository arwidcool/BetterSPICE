// One probe's waveform as a small SVG plot for the browser report (report.ts), in the probe's own colour. The colour
// and the unit come from the circuit file: every one of them is escaped as text, as the schematic export does
// (editor/svgctx.ts). No engine imports: the tests load it in plain node (ui/tests/report-plot-svg.test.mjs).
import { eng } from '@/shell/format';
import type { Series } from '@/panels/analysis/types';

const esc = (s: string) => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** The printable trace colours, light paper (tokens.css --tr1 .. --tr6 in a darker shade). */
const COLOURS = ['#C9A400', '#15803D', '#BA4E00', '#1D4ED8', '#6D28D9', '#B91C1C'];

/** The report's colour of the `i`-th trace: the probe's own colour (engine/probeName.ts), a theme token in its printable
 *  shade, or the palette by place. */
export function traceColour(s: Series, i: number): string {
  const tr = /^var\(--tr(\d)\)$/.exec(s.color ?? '');
  return tr ? COLOURS[(+tr[1] - 1) % COLOURS.length] : s.color && !s.color.startsWith('var(') ? s.color : COLOURS[i % COLOURS.length];
}

/** The plot of `s` over `t`, `colour` the trace's colour. '' with fewer than two points. */
export function plotSvg(t: ArrayLike<number>, s: Series, colour: string): string {
  const W = 760, H = 180, n = t.length;
  if (n < 2) return '';
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < n; i++) { const x = s.values[i]; if (isFinite(x)) { if (x < lo) lo = x; if (x > hi) hi = x; } }
  if (!(hi > lo)) { hi = lo + 1; lo -= 1; }
  const t0 = t[0], t1 = t[n - 1], step = Math.max(1, Math.floor(n / 1500));
  const X = (x: number) => 50 + ((x - t0) / (t1 - t0 || 1)) * (W - 60), Y = (y: number) => 10 + (1 - (y - lo) / (hi - lo)) * (H - 34);
  let d = '', pen = false;
  // a gap (NaN sample) lifts the pen: "NaN" in a path makes the whole trace invalid
  for (let i = 0; i < n; i += step) {
    const y = s.values[i];
    if (!isFinite(y) || !isFinite(t[i])) { pen = false; continue; }
    d += (pen ? 'L' : 'M') + X(t[i]).toFixed(1) + ' ' + Y(y).toFixed(1); pen = true;
  }
  return `<svg viewBox="0 0 ${W} ${H}" width="100%"><rect x="50" y="10" width="${W - 60}" height="${H - 34}" fill="none" stroke="#ccc"/>`
    + `<text x="44" y="16" text-anchor="end">${esc(eng(hi, s.unit))}</text><text x="44" y="${H - 24}" text-anchor="end">${esc(eng(lo, s.unit))}</text>`
    + `<text x="50" y="${H - 6}">${esc(eng(t0, 's'))}</text><text x="${W - 10}" y="${H - 6}" text-anchor="end">${esc(eng(t1, 's'))}</text>`
    + `<path d="${d}" fill="none" stroke="${esc(colour)}" stroke-width="1.5"/></svg>`;
}
