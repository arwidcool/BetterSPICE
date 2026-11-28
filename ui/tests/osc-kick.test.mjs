// The start-up kick for balanced oscillators (ui/src/panels/analysis/oscKick.ts). Run: node --test ui/tests/osc-kick.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
register('./ts-hooks.mjs', import.meta.url);
const K = await import('../src/panels/analysis/oscKick.ts');

const part = (id, type, p, nets, pins) => ({ id, type, p, nets, pins: pins ?? nets.map((n, i) => [n * 10, i]) });
// the op-amp relaxation oscillator of examples/oscillators (in+ = threshold, in- = the capacitor, out = VOUT)
const relax = [
  part('U1', 'opamp', {}, [3, 1, 2], [[14, 7], [14, 5], [20, 6]]),
  part('R', 'res', { r: 1e4 }, [1, 2]), part('C1', 'cap', { c: 1e-7 }, [1, 0]),
  part('R1', 'res', { r: 1e4 }, [3, 2]), part('R2', 'res', { r: 1e4 }, [3, 0]), part('GND1', 'gnd', {}, [0]),
];

test('a circuit with gain and storage may oscillate; a filter of passives or a plain divider does not', () => {
  assert.equal(K.mayOscillate(relax), true);
  assert.equal(K.mayOscillate([part('R', 'res', {}, [1, 0]), part('C', 'cap', {}, [1, 0])]), false);
  assert.equal(K.mayOscillate([part('U1', 'opamp', {}, [1, 2, 2]), part('R', 'res', {}, [1, 0])]), false);
  // a ring of three inverters needs no capacitor
  assert.equal(K.mayOscillate([part('N1', 'not', {}, [1, 2]), part('N2', 'not', {}, [2, 3]), part('N3', 'not', {}, [3, 1])]), true);
});

// 1.0.1 (K1): a circuit driven in time is not waiting for noise. The flyback example (M1's gate on a 100 kHz pulse
// source, a transformer, capacitors on the outputs) was offered the live kick while it switched.
test('a circuit driven by a pulse, sine, function generator, MCU or a PWL that still moves may not "oscillate on its own"', () => {
  const flyback = [
    part('V1', 'vdc', { v: 24 }, [1, 0]), part('VG', 'vpulse', { v1: 0, v2: 10, width: 4e-6, period: 1e-5 }, [2, 0]),
    part('M1', 'nmos', {}, [3, 2, 0]), part('T1', 'xfmr_wdg', {}, [1, 3, 4, 0]), part('D1', 'diode', {}, [4, 5]),
    part('C1', 'cap', { c: 4.7e-5 }, [5, 0]), part('R1', 'res', { r: 24 }, [5, 0]), part('GND1', 'gnd', {}, [0]),
  ];
  assert.equal(K.drivenBy(flyback), 'VG');
  assert.equal(K.mayOscillate(flyback), false);
  // the same circuit without its gate drive could (gain and storage)
  assert.equal(K.mayOscillate(flyback.filter(p => p.id !== 'VG')), true);
  // a sine into an amplifier, a function generator, an MCU
  assert.equal(K.mayOscillate([...relax, part('VS', 'vsin', { amp: 0.1, freq: 1e3 }, [3, 0])]), false);
  assert.equal(K.mayOscillate([...relax, part('FG', 'vfunc', {}, [3, 0])]), false);
  assert.equal(K.mayOscillate([...relax, part('U2', 'mcu', {}, [3, 0])]), false);
  // a source that does not move is no drive: a pulse with equal levels, a sine of 0 V, a flat PWL
  assert.equal(K.drivenBy([part('VP', 'vpulse', { v1: 5, v2: 5 }, [1, 0]), part('VS', 'vsin', { amp: 0 }, [1, 0]), part('VW', 'vpwl', { points: [[0, 3], [1e-3, 3]] }, [1, 0])]), null);
  // a PWL power-up ramp drives the circuit until its last point (plus td), for good with a repeat
  const ramp = part('VR', 'vpwl', { points: [[0, 0], [1e-3, 5]], td: 1e-4 }, [1, 0]);
  assert.equal(K.mayOscillate([...relax, ramp], 1e-3), false);
  assert.equal(K.mayOscillate([...relax, ramp], 1.2e-3), true);
  assert.equal(K.mayOscillate([...relax, { ...ramp, p: { ...ramp.p, r: 0 } }], 1), false);
  // the kick's own source is not a drive
  assert.equal(K.drivenBy([part(K.KICK_ID, 'ifunc', { ipp: 1e-9 }, [1, 0])]), null);
});

test('the kick goes on the control input of the first part with gain, sized for a few microvolts', () => {
  const plan = K.planKick(relax, 2e-5);
  assert.equal(plan.part, 'U1');
  assert.deepEqual(plan.at, [14, 7]);
  assert.equal(plan.net, 3);
  assert.equal(plan.width, 2e-5);
  // 5 uV on 1 pF in 20 us, plus 5 uV across the 10 k on the node
  assert.ok(Math.abs(plan.amp - (5e-6 * 1e-12 / 2e-5 + 5e-6 / 1e4)) < 1e-18);
  assert.deepEqual(plan.who, ['U1']);
});

test('an input on ground or on a supply is skipped for the next one (an inverting stage: its - input)', () => {
  const inv = [part('VP', 'vdc', { v: 12 }, [5, 0]), part('U1', 'opamp', {}, [0, 1, 2], [[0, 0], [1, 1], [2, 2]]), part('RF', 'res', { r: 3.3e5 }, [1, 2]), part('C1', 'cap', { c: 1e-8 }, [1, 4])];
  const plan = K.planKick(inv, 5e-6);
  assert.deepEqual(plan.at, [1, 1]);
  // a transistor whose base sits on the supply: its collector
  const q = [part('V1', 'vdc', {}, [1, 0]), part('Q1', 'npn', {}, [2, 1, 0], [[5, 5], [6, 6], [7, 7]]), part('C', 'cap', {}, [2, 0])];
  assert.deepEqual(K.planKick(q, 1e-6).at, [5, 5]);
  // nothing free to move
  assert.equal(K.planKick([part('U1', 'opamp', {}, [0, 0, 0])], 1e-6), null);
});

test('the message names the parts', () => {
  assert.equal(K.balancedWords(['Q1', 'Q2']), 'Q1 and Q2 sit exactly balanced');
  assert.equal(K.balancedWords(['U1']), 'U1 sits exactly balanced');
  assert.equal(K.balancedWords(['N1', 'N2', 'N3']), 'N1, N2 and N3 sit exactly balanced');
});

test('the kicked circuit has one current pulse from a ground of its own into the node, nothing else changes', () => {
  const doc = { bsc: 1, name: 'x', parts: [{ id: 'U1', type: 'opamp', pins: [[14, 7], [14, 5], [20, 6]] }], wires: [[0, 0, 30, 20]], labels: [], probes: [] };
  const plan = { at: [14, 7], net: 3, part: 'U1', amp: 1e-9, width: 2e-5, who: ['U1'] };
  const k = K.kickedDoc(doc, plan, 0.02);
  assert.equal(doc.parts.length, 1, 'the input is not changed');
  assert.equal(k.parts.length, 3);
  const src = k.parts.find(p => p.id === K.KICK_ID), g = k.parts.find(p => p.type === 'gnd');
  assert.equal(src.type, 'ifunc');
  assert.deepEqual(src.pins[0], [14, 7]);
  assert.deepEqual(src.pins[1], g.pins[0]);
  assert.ok(g.pins[0][0] > 30 && g.pins[0][1] > 20, 'its ground is away from the drawing');
  // one pulse: the period is longer than the run, the high time one step
  assert.ok(1 / src.p.freq >= 10 * 0.02);
  assert.ok(Math.abs(src.p.duty / src.p.freq - (2e-5 + src.p.rise)) < 1e-15);
  assert.equal(src.p.ipp, 1e-9);
  assert.equal(src.p.levels, 'from0');
  assert.equal(k.wires, doc.wires);
});

const run = (n, f) => { const t = [], v = []; for (let i = 0; i < n; i++) { t.push(i / (n - 1)); v.push(f(i / (n - 1))); } return { t, s: [{ unit: 'V', values: v }] }; };

test('a run that sat still: under 100 uV of swing over its second half (currents do not count)', () => {
  const still = run(1000, () => 2.5 + 1e-9);
  assert.equal(K.satStill(still.t, still.s), true);
  const settles = run(1000, x => 5 * Math.exp(-x * 40));       // a step that settles in the first half
  assert.equal(K.satStill(settles.t, settles.s), true);
  const moves = run(1000, x => Math.sin(2 * Math.PI * 20 * x));
  assert.equal(K.satStill(moves.t, moves.s), false);
  assert.equal(K.satStill(moves.t, [{ unit: 'A', values: moves.s[0].values }]), true);
});

test('after the kick: an oscillation, a slow growth, or a kick that dies away (a stable circuit)', () => {
  const osc = run(4000, x => 13 * Math.sin(2 * Math.PI * 30 * x) * Math.min(1, x * 8));
  assert.equal(K.leftBalance(osc.t, osc.s), 'oscillates');
  const grow = run(4000, x => 5e-6 * Math.exp(x * 5) * Math.sin(2 * Math.PI * 30 * x));
  assert.equal(K.leftBalance(grow.t, grow.s), 'growing');
  const dies = run(4000, x => 5e-6 * Math.exp(-x * 30) * Math.sin(2 * Math.PI * 30 * x));
  assert.equal(K.leftBalance(dies.t, dies.s), null);
});

// V1: the live view's kick (state/liveKick.ts) is the same pulse at the simulated time it is given, through the same
// function generator code the engines run (engine/funcgen.ts): 0 A before, the plan's current for one live step, 0 A
// after, and never again
test('the live kick: one pulse of the plan at the time asked for, nothing before or after', async () => {
  const F = await import('../src/engine/funcgen.ts');
  const plan = K.planKick(relax, 1e-6);
  const at = 2.345e-3;
  const doc = { parts: relax.map(p => ({ ...p, pins: p.pins })), wires: [], labels: [], probes: [] };
  const d = K.liveKickedDoc(doc, plan, at);
  const src = d.parts.find(p => p.id === K.KICK_ID);
  assert.deepEqual(src.pins[0], plan.at);
  assert.ok(d.parts.some(p => p.id === `${K.KICK_ID}_GND` && p.type === 'gnd'));
  assert.equal(d.parts.length, relax.length + 2);
  const sh = F.funcShape(src.p, undefined, true);
  const i = t => F.shapeValue(sh, t);
  for (const t of [0, 1e-3, at - 1e-9, at]) assert.equal(i(t), 0, `before, t = ${t}`);
  const mid = at + plan.width / 10 + plan.width / 2;
  assert.ok(Math.abs(i(mid) - plan.amp) < 1e-12 * plan.amp, `during: ${i(mid)} vs ${plan.amp}`);
  for (const t of [at + 3 * plan.width, at + 1, at + 1e3, at + 1e8]) assert.equal(i(t), 0, `after, t = ${t}`);
  // the charge it puts in: the plan's current for one step (5 µV on the node's capacitance and resistor)
  let q = 0; const n = 20000, t0 = at, t1 = at + 2 * plan.width;
  for (let k = 0; k < n; k++) q += i(t0 + (k + 0.5) * (t1 - t0) / n) * (t1 - t0) / n;
  assert.ok(Math.abs(q - plan.amp * (plan.width + plan.width / 10)) < 1e-3 * plan.amp * plan.width, `${q}`);
});
