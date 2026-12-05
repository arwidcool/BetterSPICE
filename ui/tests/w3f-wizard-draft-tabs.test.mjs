// Part Wizard draft with two tabs (web app, item 2.8). The draft promises that a reload keeps every field
// (panels/wizard/state.ts). It was kept under one localStorage key shared by every tab: two tabs drafting parts at
// once wrote over each other, and a reload of the first brought back the second tab's part. The draft is now kept
// per tab as well (sessionStorage), and a new tab still starts from the last draft.
// Run: node --test ui/tests/w3f-wizard-draft-tabs.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
register('./ts-hooks.mjs', import.meta.url);

const mem = () => { const m = new Map(); return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); }, removeItem: k => { m.delete(k); } }; };
globalThis.localStorage = mem(); // one per browser profile
const session = { a: mem(), b: mem(), a2: null }; // one per tab
let n = 0;
/** Open (or reload) a tab: a fresh copy of the wizard state module with that tab's session storage. */
async function tab(store) {
  globalThis.sessionStorage = store;
  return import(`../src/panels/wizard/state.ts?tab=${n++}`);
}

test('a reload brings back this tab\'s own draft, not the one another tab wrote last', async () => {
  const A = await tab(session.a);
  A.patch({ identity: { ...A.wiz.value.identity, mpn: 'PART-A' } });
  const B = await tab(session.b);
  globalThis.sessionStorage = session.b;
  B.patch({ identity: { ...B.wiz.value.identity, mpn: 'PART-B' } });
  // tab A is reloaded
  const A2 = await tab(session.a);
  assert.equal(A2.wiz.value.identity.mpn, 'PART-A');
  // a new tab starts from the last draft
  const C = await tab(mem());
  assert.equal(C.wiz.value.identity.mpn, 'PART-B');
});
