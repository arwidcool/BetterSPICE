// P12: Help > Suggest a feature. The body is kind "suggestion" with only the ticked parts and at most 3 pictures, a file over
// 2 MB or of a wrong type is refused, the preview names every field, the dialog's boxes start off and only Send sends, and
// a suggestion made by this code is taken by the report Worker (web/report/worker.js, run here offline).
// Shrinking needs a browser canvas, so only its pure parts are tested here (type and size checks, the target size, the name).
// Run: node --test ui/tests/suggest-feature.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { register } from 'node:module';
register('./ts-hooks.mjs', import.meta.url);
const R = await import('../src/shell/reportSend.ts');
const W = await import('../../web/report/worker.js');
const src = f => fs.readFileSync(new URL('../src/' + f, import.meta.url), 'utf8');

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const JPG = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD';
const pic = (n, type = 'image/png', data = PNG) => ({ type, data, width: 640, height: 480, name: `p${n}.png` });
const base = { what: '  A Smith chart for the S-parameter plot ', why: ' I tune matching networks.\nThe dB plot is slow to read. ', version: '1.1.0', build: 'desktop app', os: 'windows x86_64' };

test('the body is a suggestion: the two texts, no diagnostics, and optional items only when given', () => {
  const b = R.suggestionBody(base);
  assert.equal(b.kind, 'suggestion');
  assert.equal(b.description, 'A Smith chart for the S-parameter plot\n\nI tune matching networks.\nThe dB plot is slow to read.');
  assert.equal(b.diagnostics, '');
  assert.deepEqual(Object.keys(b).sort(), ['build', 'description', 'diagnostics', 'kind', 'os', 'v', 'version']);
  assert.equal(R.suggestionBody({ ...base, why: '  ' }).description, 'A Smith chart for the S-parameter plot', 'no second paragraph without the why');
  const all = R.suggestionBody({ ...base, contact: ' me@example.com ', circuit: { name: 'rc.bsc', text: '{"bsc":1}' }, screenshot: { type: 'image/png', data: PNG, width: 1, height: 1 }, pictures: [pic(1), pic(2, 'image/jpeg', JPG)] });
  assert.equal(all.contact, 'me@example.com');
  assert.deepEqual(all.circuit, { name: 'rc.bsc', text: '{"bsc":1}' });
  assert.deepEqual(all.pictures, [{ type: 'image/png', data: PNG }, { type: 'image/jpeg', data: JPG }], 'type and data only: no name, width or height');
  assert.equal(R.suggestionBody({ ...base, pictures: [] }).pictures, undefined, 'no list without pictures');
});

test('a report from Report a problem still has no kind and no pictures', () => {
  const b = R.reportBody({ description: 'x', version: '1', build: 'b', os: 'o', diagnostics: 'd' });
  assert.equal(b.kind, undefined);
  assert.equal(b.pictures, undefined);
});

test('a file over 2 MB, a wrong type, an empty file and a 4th picture are refused with a short message', () => {
  const ok = { name: 'a.png', type: 'image/png', size: 100000 };
  assert.equal(R.checkPictureFile(ok, 0), null);
  assert.equal(R.checkPictureFile({ name: 'a.jpg', type: 'image/jpeg', size: 2 * 1024 * 1024 }, 2), null, 'exactly 2 MB is allowed');
  assert.equal(R.checkPictureFile({ name: 'a.webp', type: 'image/webp', size: 5 }, 0), null);
  assert.equal(R.checkPictureFile({ name: 'a.png', type: 'image/png', size: 2 * 1024 * 1024 + 1 }, 0), 'Pictures can be at most 2 MB each.');
  assert.equal(R.checkPictureFile({ name: 'a.gif', type: 'image/gif', size: 100 }, 0), 'Only PNG, JPEG and WebP pictures can be added.');
  assert.equal(R.checkPictureFile({ name: 'a.pdf', type: 'application/pdf', size: 100 }, 0), 'Only PNG, JPEG and WebP pictures can be added.');
  assert.equal(R.checkPictureFile({ name: 'a.svg', type: 'image/svg+xml', size: 100 }, 0), 'Only PNG, JPEG and WebP pictures can be added.');
  assert.equal(R.checkPictureFile({ name: 'noType.PNG', type: '', size: 100 }, 0), null, 'a missing type falls back to the extension');
  assert.equal(R.checkPictureFile({ name: 'noType.exe', type: '', size: 100 }, 0), 'Only PNG, JPEG and WebP pictures can be added.');
  assert.equal(R.checkPictureFile({ ...ok, size: 0 }, 0), 'The picture file is empty.');
  assert.equal(R.checkPictureFile(ok, 3), 'Up to 3 pictures can be added.');
});

test('the shrink target: longest side at most 1920 px, shape kept, a small picture left alone; a converted name ends in .jpg', () => {
  assert.deepEqual(R.fitSize(4000, 3000), { width: 1920, height: 1440 });
  assert.deepEqual(R.fitSize(1000, 4000), { width: 480, height: 1920 });
  assert.deepEqual(R.fitSize(800, 600), { width: 800, height: 600 });
  assert.deepEqual(R.fitSize(1920, 1080), { width: 1920, height: 1080 });
  assert.equal(R.jpegName('shot.final.PNG'), 'shot.final.jpg');
  assert.equal(R.jpegName('noext'), 'noext.jpg');
  assert.ok(R.SUGGEST_LIMITS.pictureShrunk * 4 / 3 <= R.LIMITS.picture, 'a picture under 1 MB is under the Worker cap once base64');
});

test('Send is off until the one-line wish is written; more than 3 pictures or a too-big picture or body are problems', () => {
  const p = (extra = {}) => { const i = { ...base, ...extra }; return R.suggestionProblem({ what: i.what }, R.suggestionBody(i)); };
  assert.equal(p(), null);
  assert.equal(p({ what: '   ' }), 'Write what you would like first.');
  assert.match(p({ what: 'x'.repeat(201) }), /first line is longer than 200/);
  assert.match(p({ what: 'a\nb' }), /first line/);
  assert.match(p({ pictures: [pic(1), pic(2), pic(3), pic(4)] }), /Up to 3 pictures/);
  assert.match(p({ pictures: [pic(1, 'image/png', 'iVBORw0KGgo' + 'A'.repeat(R.LIMITS.picture))] }), /too big/);
  assert.match(p({ why: 'y'.repeat(R.LIMITS.description) }), /longer than 20000/);
  assert.match(p({ circuit: { name: 'x.bsc', text: '{"bsc":1,"x":"' + 'y'.repeat(R.LIMITS.circuit) + '"}' } }), /circuit is bigger/);
  const big = 'iVBORw0KGgo' + 'A'.repeat(R.LIMITS.picture - 11);
  assert.equal(p({ pictures: [pic(1, 'image/png', big), pic(2, 'image/png', big), pic(3, 'image/png', big)], screenshot: { type: 'image/png', data: big, width: 1, height: 1 } }), null, '3 pictures at the cap and a screenshot fit');
});

test('the preview names every field of the body, each picture and says no diagnostics go', () => {
  const none = R.suggestionPreview(base, R.suggestionBody(base));
  for (const w of ['What would you like:', 'A Smith chart', 'What it would help you do:', 'I tune matching', 'Version: 1.1.0', 'Build: desktop app', 'System: windows x86_64', 'Contact address: none', 'Circuit file: not attached', 'Screenshot: not attached', 'Pictures: none added', 'No diagnostics or log are sent with a suggestion.']) assert.ok(none.includes(w), w);
  assert.ok(!none.includes('Diagnostics:'));
  const pics = [pic(1), pic(2, 'image/jpeg', JPG)];
  const b = R.suggestionBody({ ...base, contact: 'me@example.com', circuit: { name: 'rc.bsc', text: '{"bsc":1}' }, pictures: pics });
  const t = R.suggestionPreview(base, b, null, pics);
  assert.ok(t.includes('Contact address: me@example.com') && t.includes('Circuit file: rc.bsc (9 bytes)'));
  assert.ok(t.includes('Pictures: 2 (shown below)') && t.includes('1. p1.png: PNG 640 x 480 px') && t.includes('2. p2.png: JPEG 640 x 480 px'));
  assert.equal(R.suggestionPreview({ what: '', why: '' }, R.suggestionBody({ ...base, what: '', why: '' })).split('\n')[1], '(not written yet)');
});

test('the dialog: opened from Help under Report a problem, boxes off, only Send sends, no diagnostics', () => {
  const core = src('shell/coreCommands.ts');
  const i = core.indexOf("id: 'help.report'"), j = core.indexOf("id: 'help.suggest'");
  assert.ok(i > 0 && j > i && core.indexOf('\n', i) === core.lastIndexOf("\n", j) , 'Suggest a feature is the line after Report a problem');
  assert.match(core, /help\.suggest.*label: 'Suggest a feature…'.*menuPath: 'Help\/Suggest a feature'.*group: 2.*openDialog\('suggest'\)/);
  assert.match(src('shell/App.tsx'), /dialog\.value === 'suggest'.*SuggestFeatureDialog/);
  const d = src('shell/SuggestFeature.tsx');
  for (const s of ['withCircuit, setWithCircuit] = useState(false)', 'withShot, setWithShot] = useState(false)', 'withContact, setWithContact] = useState(false)']) assert.ok(d.includes(s), s);
  assert.equal((d.match(/await send\(/g) || []).length, 1, 'one call sends, in doSend');
  assert.match(d, /async function doSend\(\) \{\s*if \(problem \|\| busy \|\| sent\) return;/);
  assert.match(d, /accept=\{PICTURE_TYPES\.join/);
  assert.ok(!/useEffect\([^)]*send\(/.test(d), 'no effect sends');
  assert.ok(!/withLog|withParts|buildDiagnostics/.test(d), 'no diagnostics, log or part list');
});

test('a suggestion with 3 pictures made by this code is taken by the Worker as kind suggestion', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('../../web/report/schema.sql', import.meta.url), 'utf8'));
  const stmt = (sql, args = []) => ({ bind: (...a) => stmt(sql, a), first: async () => db.prepare(sql).get(...args) ?? null, all: async () => ({ results: db.prepare(sql).all(...args) }), run: async () => db.prepare(sql).run(...args),
    exec1() { return /\bRETURNING\b/i.test(sql) ? db.prepare(sql).all(...args) : db.prepare(sql).run(...args); } });
  const env = { DB: { prepare: s => stmt(s), async batch(l) { return l.map(s => s.exec1()); } }, IP_SALT: 's', ALLOWED_ORIGINS: 'https://app.bspicesim.com' };
  const body = R.suggestionBody({ ...base, pictures: [pic(1), pic(2, 'image/jpeg', JPG), pic(3)] });
  const r = await W.default.fetch(new Request('https://report.bspicesim.com/api/report', { method: 'POST', headers: { 'x-bspice': '1', 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.9' }, body: JSON.stringify(body) }), env, {});
  assert.equal(r.status, 201, await r.clone().text());
  const { id } = await r.json();
  assert.equal(db.prepare('SELECT kind FROM reports WHERE id = ?').get(id).kind, 'suggestion');
  assert.equal(db.prepare("SELECT count(*) AS n FROM report_files WHERE id = ? AND kind LIKE 'picture%'").get(id).n, 3);
});
