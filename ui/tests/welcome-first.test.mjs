// Start order: the Welcome tutorial first, What's new after it closes (ui/src/state/startGate.ts, tutorial/store.ts).
// Run: node --test ui/tests/welcome-first.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
register('./ts-hooks.mjs', import.meta.url);
const store = new Map();
globalThis.localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };
globalThis.location = { search: '' };
const gate = await import('../src/state/startGate.ts');
// the tutorial store pulls in the whole editor, so its three calls are stood in by the same gate calls it makes
const screen = { chooser: false, pos: false };
const sync = () => { gate.tourOnScreen.value = screen.chooser || screen.pos; };
const tour = {
  maybeWelcome() { if (seen) { gate.welcomeSkipped(); return false; } seen = true; screen.chooser = true; sync(); gate.welcomeOpened(); return true; },
  dismissWelcome() { screen.chooser = false; sync(); },
  startTour() { screen.chooser = false; screen.pos = true; sync(); },
  endTour() { screen.pos = false; sync(); },
};
let seen = false;
const tick = () => new Promise(r => setTimeout(r, 0));

test('fresh install: the Welcome is coming, and What\'s new waits until it closes', async () => {
  assert.equal(gate.welcomeComing(null, '', false), true);
  assert.equal(gate.welcome.value, 'pending');
  const order = [];
  gate.afterWelcome(() => order.push('whatsnew'));
  await tick();
  assert.deepEqual(order, [], 'waits while the Welcome is still to come');
  assert.equal(tour.maybeWelcome(), true);
  order.push('welcome');
  await tick();
  assert.deepEqual(order, ['welcome'], 'waits while the Welcome is on screen');
  tour.dismissWelcome();
  await tick();
  assert.deepEqual(order, ['welcome', 'whatsnew'], 'runs once the Welcome is closed');
});

test('the Welcome left for a tour: What\'s new waits for the tour too', async () => {
  seen = false;
  gate.welcome.value = 'pending';
  const order = [];
  gate.afterWelcome(() => order.push('whatsnew'));
  assert.equal(tour.maybeWelcome(), true);
  tour.startTour();
  await tick();
  assert.deepEqual(order, []);
  tour.endTour();
  await tick();
  assert.deepEqual(order, ['whatsnew']);
});

test('version update, Welcome already seen: What\'s new at once', async () => {
  assert.equal(gate.welcomeComing(JSON.stringify({ v: 1, seen: true }), '', false), false);
  gate.welcome.value = 'done';
  const order = [];
  gate.afterWelcome(() => order.push('whatsnew'));
  await tick();
  assert.deepEqual(order, ['whatsnew']);
});

test('automated runs have no Welcome unless ?tour=first, and a seen Welcome that is not shown again opens the gate', () => {
  assert.equal(gate.welcomeComing(null, '?e2e', false), false);
  assert.equal(gate.welcomeComing(null, '', true), false);
  assert.equal(gate.welcomeComing(null, '?e2e&tour=first', false), true);
  gate.welcome.value = 'pending';
  seen = true;
  assert.equal(tour.maybeWelcome(), false); // seen already in this install
  assert.equal(gate.welcome.value, 'done');
});
