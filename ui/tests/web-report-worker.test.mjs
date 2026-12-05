// V3: the bug report Worker (web/report/worker.js) run offline against a real SQLite database built from
// web/report/schema.sql (node:sqlite behind a small stand-in for Cloudflare's D1 API, as web-share-delete.test.mjs does).
// Never the live service. Run: node --test ui/tests/web-report-worker.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker, { checkReport, cleanUp, LIMITS, summaryOf } from '../../web/report/worker.js';

const SCHEMA = fs.readFileSync(new URL('../../web/report/schema.sql', import.meta.url), 'utf8');

function d1() {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  const stmt = (sql, args = []) => ({
    sql, args,
    bind: (...a) => stmt(sql, a),
    first: async () => { const r = db.prepare(sql).get(...args); return r === undefined ? null : { ...r }; },
    all: async () => ({ results: db.prepare(sql).all(...args).map(r => ({ ...r })) }),
    run: async () => { const r = db.prepare(sql).run(...args); return { meta: { changes: r.changes } }; },
    exec1() { return /\bRETURNING\b/i.test(sql) ? db.prepare(sql).all(...args) : db.prepare(sql).run(...args); },
  });
  return {
    db,
    prepare: sql => stmt(sql),
    async batch(list) {
      db.exec('BEGIN');
      try { const out = list.map(s => s.exec1()); db.exec('COMMIT'); return out; } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
  };
}

const HOST = 'https://report.bspicesim.com';
const APP = 'https://app.bspicesim.com';
const TOKEN = 'test-owner-token-0123456789abcdefghij';
const ctx = { waitUntil(p) { Promise.resolve(p).catch(() => {}); } };
const envOf = (db, extra = {}) => ({ DB: db, IP_SALT: 'test-salt', OWNER_TOKEN: TOKEN, ALLOWED_ORIGINS: APP, PER_IP_DAILY: '10', GLOBAL_DAILY: '300', ...extra });
const call = (env, path, init = {}) => worker.fetch(new Request(HOST + path, init), env, ctx);
const desktop = { 'x-bspice': '1', 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.7' };
const owner = { authorization: 'Bearer ' + TOKEN, 'cf-connecting-ip': '198.51.100.1' };
// a 1x1 PNG
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const CIRCUIT = JSON.stringify({ bsc: 1, name: 'rc', parts: [{ id: 'R1', type: 'res', pins: [[0, 0], [4, 0]], p: { r: 1000 } }], wires: [], labels: [], probes: [] });
const base = { v: 1, description: 'The scope froze\nafter I moved R1.', version: '1.0.0', build: 'desktop app', os: 'windows x86_64', diagnostics: '### BetterSPICE diagnostics\n- Version: 1.0.0' };
const send = (env, report, headers = desktop) => call(env, '/api/report', { method: 'POST', headers, body: JSON.stringify(report) });

test('a report with its circuit and screenshot is stored; no IP address is kept with it', async () => {
  const db = d1(), env = envOf(db);
  const r = await send(env, { ...base, contact: 'me@example.com', circuit: { name: 'rc.bsc', text: CIRCUIT }, screenshot: { type: 'image/png', data: PNG } });
  assert.equal(r.status, 201, await r.clone().text());
  const { id } = await r.json();
  assert.match(id, /^[A-Za-z0-9]{10}$/);
  const row = db.db.prepare('SELECT * FROM reports WHERE id = ?').get(id);
  assert.equal(row.description, base.description);
  assert.equal(row.contact, 'me@example.com');
  assert.equal(row.circuit_name, 'rc.bsc');
  assert.equal(row.shot_type, 'image/png');
  const all = JSON.stringify([...db.db.prepare('SELECT * FROM reports').all(), ...db.db.prepare('SELECT * FROM quota').all()]);
  assert.ok(!all.includes('203.0.113.7'), 'the address is not stored');
  assert.equal(db.db.prepare('SELECT count(*) AS n FROM report_files').get().n, 2);
});

test('the optional items stay out unless they are in the report', async () => {
  const db = d1(), env = envOf(db);
  const { id } = await (await send(env, base)).json();
  const row = db.db.prepare('SELECT * FROM reports WHERE id = ?').get(id);
  assert.equal(row.contact, null);
  assert.equal(row.circuit_name, null);
  assert.equal(row.shot_type, null);
  assert.equal(db.db.prepare('SELECT count(*) AS n FROM report_files').get().n, 0);
});

test('the owner API needs the token: none 401, a wrong one 401, a server without OWNER_TOKEN 503', async () => {
  const db = d1(), env = envOf(db);
  assert.equal((await call(env, '/api/owner/reports')).status, 401);
  assert.equal((await call(env, '/api/owner/reports', { headers: { authorization: 'Bearer ' + TOKEN.slice(0, -1) + 'X' } })).status, 401);
  assert.equal((await call(env, '/api/owner/reports', { headers: { authorization: TOKEN } })).status, 401, 'not a Bearer header');
  assert.equal((await call(envOf(db, { OWNER_TOKEN: undefined }), '/api/owner/reports', { headers: owner })).status, 503);
  assert.equal((await call(envOf(db, { OWNER_TOKEN: 'short' }), '/api/owner/reports', { headers: { authorization: 'Bearer short' } })).status, 503, 'a short token is refused as not set up');
  assert.equal((await call(env, '/api/owner/reports', { headers: owner })).status, 200);
});

test('the owner lists, reads, fetches the files and deletes; the bytes are counted back off', async () => {
  const db = d1(), env = envOf(db);
  const { id } = await (await send(env, { ...base, circuit: { name: 'rc.bsc', text: CIRCUIT }, screenshot: { type: 'image/png', data: PNG } })).json();
  const { id: id2 } = await (await send(env, { ...base, description: 'Second one' })).json();
  assert.ok(db.db.prepare("SELECT n FROM meta WHERE k = 'bytes'").get().n > CIRCUIT.length);
  const list = await (await call(env, '/api/owner/reports', { headers: owner })).json();
  assert.deepEqual(list.reports.map(x => x.id), [id, id2], 'oldest first');
  assert.equal(list.reports[0].summary, 'The scope froze');
  assert.deepEqual(list.reports[0].circuit, { name: 'rc.bsc', bytes: CIRCUIT.length });
  assert.deepEqual(list.reports[0].screenshot, { type: 'image/png', bytes: PNG.length });
  assert.equal(list.reports[1].circuit, null);
  const full = await (await call(env, '/api/owner/reports/' + id, { headers: owner })).json();
  assert.equal(full.description, base.description);
  assert.equal(full.diagnostics, base.diagnostics);
  assert.equal((await (await call(env, `/api/owner/reports/${id}/circuit`, { headers: owner })).json()).text, CIRCUIT);
  assert.deepEqual(await (await call(env, `/api/owner/reports/${id}/screenshot`, { headers: owner })).json(), { type: 'image/png', data: PNG });
  assert.equal((await call(env, `/api/owner/reports/${id2}/circuit`, { headers: owner })).status, 404);
  assert.equal((await call(env, `/api/owner/reports/${id}/circuit`, { headers: { authorization: 'Bearer nope' } })).status, 401, 'files need the token too');
  for (const x of [id, id2]) assert.equal((await call(env, '/api/owner/reports/' + x, { method: 'DELETE', headers: owner })).status, 200);
  assert.equal(db.db.prepare('SELECT count(*) AS n FROM reports').get().n, 0);
  assert.equal(db.db.prepare('SELECT count(*) AS n FROM report_files').get().n, 0);
  assert.equal(db.db.prepare("SELECT n FROM meta WHERE k = 'bytes'").get().n, 0);
  assert.equal((await call(env, '/api/owner/reports/' + id, { headers: owner })).status, 404);
});

test('only the app may send: x-bspice header, allowed Origin, preflight for the web app only', async () => {
  const db = d1(), env = envOf(db);
  const { 'x-bspice': _, ...noMark } = desktop;
  assert.equal((await send(env, base, noMark)).status, 403);
  assert.equal((await send(env, base, { ...desktop, origin: 'https://evil.example' })).status, 403);
  const web = await send(env, base, { ...desktop, origin: APP, 'sec-fetch-site': 'same-site' });
  assert.equal(web.status, 201);
  assert.equal(web.headers.get('access-control-allow-origin'), APP);
  const pre = await call(env, '/api/report', { method: 'OPTIONS', headers: { origin: APP, 'access-control-request-method': 'POST' } });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), APP);
  assert.match(pre.headers.get('access-control-allow-headers'), /x-bspice/);
  assert.equal((await call(env, '/api/report', { method: 'OPTIONS', headers: { origin: 'https://evil.example' } })).status, 403);
  assert.equal((await call(env, '/api/report', { method: 'GET' })).status, 405);
  assert.equal((await call(envOf(db, { IP_SALT: undefined }), '/api/report', { method: 'POST', headers: desktop, body: JSON.stringify(base) })).status, 503);
});

test('content type, size and field checks', async () => {
  const db = d1(), env = envOf(db);
  assert.equal((await send(env, base, { ...desktop, 'content-type': 'text/plain' })).status, 415);
  const big = await call(env, '/api/report', { method: 'POST', headers: { ...desktop, 'content-length': '9999999' }, body: JSON.stringify(base) });
  assert.equal(big.status, 413);
  const huge = await call(env, '/api/report', { method: 'POST', headers: desktop, body: JSON.stringify({ ...base, diagnostics: 'x'.repeat(6100000) }) });
  assert.equal(huge.status, 413, 'a body past the cap without a length header');
  assert.equal((await call(env, '/api/report', { method: 'POST', headers: desktop, body: '{not json' })).status, 400);
  for (const [bad, why] of [
    [{ ...base, description: '   ' }, 'empty description'],
    [{ ...base, v: 2 }, 'unknown format'],
    [{ ...base, version: undefined }, 'no version'],
    [{ ...base, description: 'x'.repeat(LIMITS.description + 1) }, 'description too long'],
    [{ ...base, contact: 'a\nb' }, 'contact on two lines'],
    [{ ...base, circuit: { name: 'x.bsc', text: '<html>' } }, 'not a circuit'],
    [{ ...base, circuit: { name: 'x.bsc', text: '{"bsc":1,' + ' '.repeat(LIMITS.circuit) + '}' } }, 'circuit too big'],
    [{ ...base, screenshot: { type: 'image/gif', data: PNG } }, 'gif'],
    [{ ...base, screenshot: { type: 'image/png', data: '/9j/4AAQSkZJRgABAQAAAQABAAD' } }, 'jpeg bytes said to be png'],
    [{ ...base, screenshot: { type: 'image/png', data: 'iVBORw0KGgo<script>alert(1)</script>' } }, 'not base64'],
  ]) {
    const r = await send(env, bad);
    assert.equal(r.status, 400, why);
    assert.equal((await r.json()).error.code, 'bad_report', why);
  }
  assert.equal(db.db.prepare('SELECT count(*) AS n FROM reports').get().n, 0, 'nothing refused was stored');
});

test('a daily cap per address (IPv6 per /64) and a global one; a refused report is not counted', async () => {
  const db = d1(), env = envOf(db, { PER_IP_DAILY: '2', GLOBAL_DAILY: '3' });
  const v6 = n => ({ ...desktop, 'cf-connecting-ip': `2001:db8:1:2::${n}` });
  assert.equal((await send(env, base, v6(1))).status, 201);
  assert.equal((await send(env, base, v6(2))).status, 201);
  const third = await send(env, base, v6(3));
  assert.equal(third.status, 429, 'the same /64');
  assert.equal((await third.json()).error.code, 'ip_limit');
  assert.ok(Number(third.headers.get('retry-after')) > 0);
  assert.equal((await send(env, base, { ...desktop, 'cf-connecting-ip': '192.0.2.1' })).status, 201);
  const g = await send(env, base, { ...desktop, 'cf-connecting-ip': '192.0.2.2' });
  assert.equal(g.status, 429);
  assert.equal((await g.json()).error.code, 'daily_limit');
  const ipRow = db.db.prepare("SELECT n FROM quota WHERE key LIKE 'ip:%' ORDER BY n").all().map(r => r.n);
  assert.deepEqual(ipRow, [0, 1, 2], 'the address refused by the global cap got its count back');
});

test('the burst limit binding answers 429 before any work', async () => {
  const db = d1(), env = envOf(db, { RL_REPORT: { limit: async () => ({ success: false }) } });
  const r = await send(env, base);
  assert.equal(r.status, 429);
  assert.equal(db.db.prepare('SELECT count(*) AS n FROM quota').get().n, 0);
});

test('the ceiling on stored bytes refuses with 507 and gives the counts back', async () => {
  const db = d1(), env = envOf(db, { MAX_TOTAL_BYTES: '300' });
  const r = await send(env, { ...base, circuit: { name: 'rc.bsc', text: CIRCUIT } });
  assert.equal(r.status, 507);
  assert.deepEqual(db.db.prepare('SELECT n FROM quota').all().map(x => x.n), [0, 0]);
});

test('the clean-up deletes reports never fetched after EXPIRE_DAYS and old counters', async () => {
  const db = d1(), env = envOf(db, { EXPIRE_DAYS: '30' });
  const { id } = await (await send(env, { ...base, circuit: { name: 'rc.bsc', text: CIRCUIT } })).json();
  const { id: keep } = await (await send(env, base)).json();
  db.db.prepare('UPDATE reports SET created = ? WHERE id = ?').run(Date.now() - 31 * 86400000, id);
  db.db.prepare("INSERT INTO quota (day, key, n) VALUES ('2000-01-01', 'all', 5)").run();
  await cleanUp(env);
  assert.deepEqual(db.db.prepare('SELECT id FROM reports').all().map(r => r.id), [keep]);
  assert.equal(db.db.prepare('SELECT count(*) AS n FROM report_files').get().n, 0);
  assert.equal(db.db.prepare("SELECT count(*) AS n FROM quota WHERE day = '2000-01-01'").get().n, 0);
  assert.equal(db.db.prepare("SELECT n FROM meta WHERE k = 'bytes'").get().n, db.db.prepare('SELECT bytes FROM reports').get().bytes);
});

test('summary is the first line, cut at 120 characters', () => {
  assert.equal(summaryOf('  First line  \nsecond'), 'First line');
  assert.equal(summaryOf('x'.repeat(200)).length, 120);
});

test('a report of the largest size is parsed and checked in a few milliseconds (the free plan allows 10 ms of CPU)', () => {
  const shot = 'iVBORw0KGgo' + 'A'.repeat(LIMITS.screenshot - 12);
  const body = JSON.stringify({ ...base, diagnostics: 'd'.repeat(50000), circuit: { name: 'big.bsc', text: '{"bsc":1,"x":"' + 'y'.repeat(900000) + '"}' }, screenshot: { type: 'image/png', data: shot } });
  let best = Infinity;
  for (let i = 0; i < 5; i++) { const t = performance.now(); assert.ok(checkReport(JSON.parse(body)).ok); best = Math.min(best, performance.now() - t); }
  console.log(`# ${(body.length / 1e6).toFixed(2)} MB report: parse + check ${best.toFixed(2)} ms (best of 5)`);
  assert.ok(best < 10, `${best} ms`);
});

// P12: Help > Suggest a feature: kind and up to 3 pictures
const JPG = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD';
const pics = n => Array.from({ length: n }, (_, i) => (i % 2 ? { type: 'image/jpeg', data: JPG } : { type: 'image/png', data: PNG }));

test('a suggestion with 3 valid pictures is stored with its kind and listed with the pictures', async () => {
  const db = d1(), env = envOf(db);
  const r = await send(env, { ...base, kind: 'suggestion', description: 'A Smith chart for matching', diagnostics: '', pictures: pics(3) });
  assert.equal(r.status, 201, await r.clone().text());
  const { id } = await r.json();
  assert.equal(db.db.prepare('SELECT kind FROM reports WHERE id = ?').get(id).kind, 'suggestion');
  assert.deepEqual(db.db.prepare("SELECT kind FROM report_files WHERE id = ? ORDER BY kind").all(id).map(x => x.kind), ['picture1', 'picture2', 'picture3']);
  const list = await (await call(env, '/api/owner/reports', { headers: owner })).json();
  assert.equal(list.reports[0].kind, 'suggestion');
  assert.deepEqual(list.reports[0].pictures.map(p => [p.name, p.type]), [['picture1', 'image/png'], ['picture2', 'image/jpeg'], ['picture3', 'image/png']]);
  const one = await (await call(env, `/api/owner/reports/${id}`, { headers: owner })).json();
  assert.equal(one.kind, 'suggestion');
  assert.equal(one.pictures.length, 3);
  const p2 = await call(env, `/api/owner/reports/${id}/picture2`, { headers: owner });
  assert.deepEqual(await p2.json(), { type: 'image/jpeg', data: JPG });
  assert.equal((await call(env, `/api/owner/reports/${id}/picture4`, { headers: owner })).status, 404);
  await call(env, `/api/owner/reports/${id}`, { method: 'DELETE', headers: owner });
  assert.equal(db.db.prepare('SELECT count(*) AS n FROM report_files').get().n, 0, 'the pictures go with the report');
  assert.equal(db.db.prepare("SELECT n FROM meta WHERE k = 'bytes'").get().n, 0, 'their bytes are counted back off');
});

test('a 4th picture, a picture over the cap, a GIF, bad magic bytes, a bad kind and a non-list are refused', async () => {
  const db = d1(), env = envOf(db);
  for (const [bad, why] of [
    [{ ...base, kind: 'suggestion', pictures: pics(4) }, 'a 4th picture'],
    [{ ...base, kind: 'suggestion', pictures: [{ type: 'image/png', data: 'iVBORw0KGgo' + 'A'.repeat(LIMITS.picture) }] }, 'over the cap'],
    [{ ...base, kind: 'suggestion', pictures: [{ type: 'image/gif', data: PNG }] }, 'gif'],
    [{ ...base, kind: 'suggestion', pictures: [{ type: 'image/webp', data: PNG }] }, 'webp is converted by the app first'],
    [{ ...base, kind: 'suggestion', pictures: [{ type: 'image/png', data: JPG }] }, 'jpeg bytes said to be png'],
    [{ ...base, kind: 'suggestion', pictures: [{ type: 'image/png', data: 'R0lGODlhAQABAAAAACw=' }] }, 'gif bytes said to be png'],
    [{ ...base, kind: 'suggestion', pictures: [{ type: 'image/png', data: 'iVBORw0KGgo<script>' }] }, 'not base64'],
    [{ ...base, kind: 'suggestion', pictures: 'x' }, 'not a list'],
    [{ ...base, kind: 'idea' }, 'unknown kind'],
  ]) {
    const r = await send(env, bad);
    assert.equal(r.status, 400, why);
    assert.equal((await r.json()).error.code, 'bad_report', why);
  }
  assert.equal(db.db.prepare('SELECT count(*) AS n FROM reports').get().n, 0, 'nothing refused was stored');
});

test('a body with no kind (an app before 1.1.0) is stored as a bug, and shows no pictures', async () => {
  const db = d1(), env = envOf(db);
  const { id } = await (await send(env, base)).json();
  assert.equal(db.db.prepare('SELECT kind FROM reports WHERE id = ?').get(id).kind, 'bug');
  const list = await (await call(env, '/api/owner/reports', { headers: owner })).json();
  assert.equal(list.reports[0].kind, 'bug');
  assert.deepEqual(list.reports[0].pictures, []);
});

test('3 pictures of 1.4 MB, a screenshot and a circuit fit under MAX_REPORT_BYTES', async () => {
  const db = d1(), env = envOf(db, { MAX_REPORT_BYTES: '6000000' });
  const big = { type: 'image/png', data: 'iVBORw0KGgo' + 'A'.repeat(LIMITS.picture - 11) };
  const r = await send(env, { ...base, kind: 'suggestion', pictures: [big, big, big], screenshot: big, circuit: { name: 'x.bsc', text: '{"bsc":1,"x":"' + 'y'.repeat(300000) + '"}' } });
  assert.equal(r.status, 201, await r.clone().text());
});
