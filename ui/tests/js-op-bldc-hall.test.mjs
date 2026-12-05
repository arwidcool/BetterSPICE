// Audit item 1.8 (W4F): the bldc Hall sensors and their supply load the DC point (only the rotor is held there), in the
// JS engine as in motors.rs (crates/bs-engine/tests/ext_motors.rs bldc_hall_sensors_load_the_dc_point). The supply draws
// 5 mA tanh(V / 0.2 V): fed from 5 V through 1 kOhm it sits at the root of 5 mA tanh(v / 0.2) = (5 - v) / 1 kOhm, and at
// angle 0 the open-drain outputs a and b are on (50 Ohm against a 10 kOhm pull-up), c off. Before, the DC point had no
// supply current (hs at 5 V) and every output off, and the first step had to jump there.
//   node --test ui/tests/js-op-bldc-hall.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JsEngine, P, doc } from './j6/harness.mjs';

test('bldc hall: the Hall sensors and their supply load the DC point, against the root of the supply equation', () => {
  // pins u v w ha hb hc hs gnd at x = 0; the 5 V rail at x = 40
  const pin = k => [0, 6 * k];
  const parts = [
    P('M1', 'bldc', [0, 1, 2, 3, 4, 5, 6, 7].map(pin), {}, { variant: 'hall' }),
    P('V5', 'vdc', [[60, 0], [60, 3]], { v: 5 }), P('GV', 'gnd', [[60, 3]]),
    P('RS', 'res', [pin(6), [40, 36]], { r: 1000 }),
    ...[3, 4, 5].map(k => P(`RP${k}`, 'res', [pin(k), [40, 6 * k]], { r: 10e3 })),
    ...[0, 1, 2].map(k => P(`RL${k}`, 'res', [pin(k), [20, 6 * k]], { r: 1000 })),
    ...[0, 1, 2].map(k => P(`GL${k}`, 'gnd', [[20, 6 * k]])),
    P('G7', 'gnd', [pin(7)]),
  ];
  const wires = [[60, 0, 40, 0], [40, 0, 40, 18], [40, 18, 40, 24], [40, 24, 40, 30], [40, 30, 40, 36]];
  const d = doc('bldc-hall-dc', 1e-6, parts, wires, [['HA', pin(3)], ['HB', pin(4)], ['HC', pin(5)], ['HS', pin(6)]]);
  let lo = 0, hi = 5e-3;
  for (let k = 0; k < 200; k++) { const i = 0.5 * (lo + hi); if (5e-3 * Math.tanh((5 - 1000 * i) / 0.2) > i) lo = i; else hi = i; }
  const hs = 5 - 1000 * 0.5 * (lo + hi), on = 5 * 50 / (10e3 + 50);

  const e = new JsEngine();
  const diags = e.load(structuredClone(d));
  assert.ok(!diags.some(x => x.code === 'W_OP' || x.severity === 'error'), `operating point found: ${diags.map(x => x.code).join(' ')}`);
  const f = e.frame(), at = p => f.nodeV[f.netOfPoint.get(p.join(','))];
  assert.ok(Math.abs(at(pin(6)) - hs) < 1e-6, `hs ${at(pin(6))} V, want ${hs} V`);
  assert.ok(Math.abs(at(pin(3)) - on) < 1e-6 && Math.abs(at(pin(4)) - on) < 1e-6, `ha ${at(pin(3))} hb ${at(pin(4))} V, want ${on} V`);
  assert.ok(at(pin(5)) > 4.99, `hc ${at(pin(5))} V`);
  e.setDt(1e-6);
  const r = e.advance(1e-3, 600000);
  assert.ok(!r.halted, `runs: ${JSON.stringify(r.diags ?? []).slice(0, 300)}`);
});
