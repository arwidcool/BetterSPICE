// Audit item 1.8 (W4F): the JS fallback's operating point steps the sources and then runs the pseudo-transient
// continuation when gmin stepping fails, as engine.rs dc_solve_with does. An OTA whose output current runs into its
// 0.8 V compliance knee behind 1 kOhm makes plain Newton cycle across the knee, and gmin stepping stops at a fold of its
// path; before, the JS engine gave up (W_OP), started every node at 0 V and halted on the first step.
// The reference is the exact root of the OTA's own equations (bisection, independent of any Newton solve).
//   node --test ui/tests/js-op-source-step.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JsEngine, P, doc, VT } from './j6/harness.mjs';

const softplus = x => (x > 30 ? x : x < -30 ? Math.exp(x) : Math.log1p(Math.exp(x)));
const smax2 = (a, b, w) => 0.5 * (a + b + Math.sqrt((a - b) * (a - b) + w * w));
/** bisection root of a decreasing f on [lo, hi] */
function root(f, lo, hi) {
  for (let k = 0; k < 200; k++) { const m = 0.5 * (lo + hi); if (f(m) > 0) lo = m; else hi = m; }
  return 0.5 * (lo + hi);
}

test('an OTA in its output compliance knee: the JS operating point is the root of the OTA equations', () => {
  // the parity circuit of ota at t = 0 (ui/tests/parity-devices.test.mjs): pin j driven from its own source through Rj
  const VS = [5, 3.4027225, 3.9418900, 3.9003711, 5.1059834, -0.0174286], RS = [1, 1000, 1000, 1000, 1, 1];
  const parts = [P('X1', 'ota', VS.map((_, j) => [0, 6 * j]))];
  VS.forEach((v, j) => {
    parts.push(P(`R${j}`, 'res', [[0, 6 * j], [20, 6 * j]], { r: RS[j] }));
    parts.push(P(`S${j}`, 'vdc', [[20, 6 * j], [20, 6 * j + 3]], { v }));
    parts.push(P(`G${j}`, 'gnd', [[20, 6 * j + 3]]));
  });
  const d = doc('ota-knee', 1e-6, parts, [], VS.map((_, j) => [`P${j}`, [0, 6 * j]]));
  // the reference: modules.rs ota_i (rout 1e7, the default) solved by bisection, the supply pins' 1 Ohm drops by a
  // fixed-point loop around it (they move the rails by microvolts)
  const room = h => 0.5 * (1 + Math.tanh((h - 0.8) / 0.05));
  const ota = v => {
    const iabc = 0.05 * softplus((v[2] - v[5] - 1.2) / 0.05) / 100, io0 = iabc * Math.tanh((v[0] - v[1]) / (2 * VT));
    const src = smax2(io0, 0, 1e-12), srcC = src * room(v[4] - v[3]), io = srcC + (io0 - src) * room(v[3] - v[5]);
    const ir = (v[3] - 0.5 * (v[4] + v[5])) * iabc / (500e-6 * 1e7), i = [0, 0, iabc, -io + ir, srcC - 0.5 * ir];
    return [...i, -(i[2] + i[3] + i[4])];
  };
  const v = [VS[0], VS[1], 0, 0, VS[4], VS[5]];
  for (let k = 0; k < 100; k++) {
    v[2] = root(x => (VS[2] - x) / RS[2] - ota(Object.assign([...v], { 2: x }))[2], v[5], VS[2]);
    v[3] = root(x => (VS[3] - x) / RS[3] - ota(Object.assign([...v], { 3: x }))[3], v[5], v[4]);
    const i = ota(v);
    v[4] = VS[4] - RS[4] * i[4]; v[5] = VS[5] - RS[5] * i[5];
  }
  assert.ok(v[3] > v[4] - 0.8 && v[3] < v[4] - 0.5, `the reference sits in the knee: ${v[3]}`);

  const e = new JsEngine();
  const diags = e.load(structuredClone(d));
  assert.ok(!diags.some(x => x.code === 'W_OP' || x.severity === 'error'), `operating point found: ${diags.map(x => x.code).join(' ')}`);
  const f = e.frame(), at = j => f.nodeV[f.netOfPoint.get(`0,${6 * j}`)];
  for (let j = 0; j < 6; j++) assert.ok(Math.abs(at(j) - v[j]) < 1e-6, `V(P${j}) ${at(j)} V, root ${v[j]} V`);
  // and it runs on from there (a DC circuit stays at its point)
  e.setDt(1e-6);
  const r = e.advance(20e-6, 60000);
  assert.ok(!r.halted, `runs: ${JSON.stringify(r.diags ?? []).slice(0, 300)}`);
  const f2 = e.frame();
  assert.ok(Math.abs(f2.nodeV[f2.netOfPoint.get('0,18')] - v[3]) < 1e-6, 'OUT stays at its point');
});
