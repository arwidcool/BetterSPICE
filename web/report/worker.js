// report.bspicesim.com Worker: bug reports from Help > Report a problem (desktop app and web app) to the owner's PC.
// Nothing reaches it unless a user presses Send in that dialog, after seeing everything that will be sent.
//
//   POST   /api/report                       a new report (JSON, below). Answers 201 {"id": "..."}
//   OPTIONS /api/report                      CORS preflight: only the web app's own origin (ALLOWED_ORIGINS) is granted
//   GET    /api/owner/reports                the reports not yet fetched, oldest first, at most 50: {"reports": [...]}
//   GET    /api/owner/reports/<id>           one report in full (description, diagnostics, contact, file names)
//   GET    /api/owner/reports/<id>/circuit   the attached circuit: {"name", "text"}
//   GET    /api/owner/reports/<id>/screenshot  the attached picture: {"type", "data"} (base64)
//   GET    /api/owner/reports/<id>/picture1 .. picture3  a picture the user added to a suggestion: {"type", "data"} (base64)
//   DELETE /api/owner/reports/<id>           delete the report and its files (the receiver does it once it has saved them)
//   anything else                            a JSON 404
//   clean-up (daily cron)                    delete reports older than EXPIRE_DAYS and counters of earlier days, recount bytes
//
// The /api/owner/* calls need "Authorization: Bearer <OWNER_TOKEN>" (a Worker secret, 32 characters or more, kept on the
// owner's PC outside git). Without that secret set, the owner API answers 503 and nothing can be read.
//
// A report (POST body, application/json, at most MAX_REPORT_BYTES):
//   {"v": 1, "description": "what happened", "version": "1.0.0", "build": "desktop app", "os": "windows x86_64",
//    "diagnostics": "the text the dialog showed",
//    "contact": "optional address",                                       only when the user typed one
//    "circuit": {"name": "rc.bsc", "text": "{\"bsc\":1,...}"},             only when the user ticked it
//    "screenshot": {"type": "image/png" | "image/jpeg", "data": "<base64>"},  only when the user ticked it
//    "kind": "bug" | "suggestion",                                        "bug" when missing (apps before 1.1.0)
//    "pictures": [{"type": "image/png" | "image/jpeg", "data": "<base64>"}]   at most 3, pictures the user added}
//
// Abuse limits, in the order a POST meets them (the same pattern as the share Worker, web/worker.js):
//   method and path; the x-bspice header and an allowed Origin when a browser sends one (a page on another site cannot
//   send reports from a visitor's browser: application/json needs a preflight, and only ALLOWED_ORIGINS get one)
//   a burst limit per address (Rate Limiting binding RL_REPORT, when the plan has it), content type, size cap, 10 s body deadline
//   field checks (lengths, a circuit that looks like a .bsc file, a picture that starts as a PNG or JPEG)
//   a daily cap per address (IPv6 per /64, counted against a salted hash) and a global daily cap; a ceiling on stored bytes
// Stored: what the report holds and the time. Not stored: the IP address (only the salted daily hash in the counters).

import { ipKeyOf } from '../ip.js';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const ID_RE = /^[A-Za-z0-9]{10}$/;
const BODY_DEADLINE_MS = 10000;
export const LIMITS = {
  description: 20000,
  version: 64,
  build: 80,
  os: 200,
  diagnostics: 200000,
  contact: 200,
  circuitName: 200,
  circuit: 1000000,
  screenshot: 1400000,
  picture: 1400000,
  pictures: 3,
};
const KINDS = ['bug', 'suggestion'];
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const BASE_HEADERS = {
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'strict-transport-security': 'max-age=31536000',
};
const num = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) && n > 0 ? n : d; };

function origins(env) {
  return String(env.ALLOWED_ORIGINS || 'https://app.bspicesim.com').split(',').map(s => s.trim()).filter(Boolean);
}
/** CORS headers for an allowed browser origin; none for a request without an Origin (the desktop app, curl). */
function cors(request, env) {
  const o = request.headers.get('origin');
  return o && origins(env).includes(o) ? { 'access-control-allow-origin': o, vary: 'Origin' } : {};
}
function json(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { ...BASE_HEADERS, 'content-type': 'application/json; charset=utf-8', ...extra } });
}
const fail = (status, code, message, extra) => json({ error: { code, message } }, status, extra);

function newId() {
  let s = '';
  while (s.length < 10) {
    const b = new Uint8Array(16);
    crypto.getRandomValues(b);
    for (const x of b) if (x < 248 && s.length < 10) s += ALPHABET[x % 62];
  }
  return s;
}
async function sha256Hex(text, chars = 32) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map(x => x.toString(16).padStart(2, '0')).join('').slice(0, chars);
}
/** Equal strings, in a time that does not depend on where they differ (both are hashed first: equal lengths). */
async function sameSecret(a, b) {
  const [x, y] = await Promise.all([sha256Hex(String(a), 64), sha256Hex(String(b), 64)]);
  let d = 0;
  for (let i = 0; i < 64; i++) d |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return d === 0;
}

const BIG = Symbol('big'), SLOW = Symbol('slow');
/** The body as text, or BIG past `max` bytes, or SLOW when it has not all arrived within `ms`. */
async function readBody(request, max, ms) {
  const reader = request.body ? request.body.getReader() : null;
  const parts = [];
  let size = 0, timer;
  const stop = new Promise((_, rej) => { timer = setTimeout(() => rej(SLOW), ms); });
  try {
    while (reader) {
      const { done, value } = await Promise.race([reader.read(), stop]);
      if (done) break;
      size += value.length;
      if (size > max) { reader.cancel().catch(() => {}); return BIG; }
      parts.push(value);
    }
  } catch { if (reader) reader.cancel().catch(() => {}); return SLOW; }
  finally { clearTimeout(timer); }
  const bytes = new Uint8Array(size);
  let o = 0;
  for (const p of parts) { bytes.set(p, o); o += p.length; }
  return new TextDecoder().decode(bytes);
}

async function take(db, day, key, cap) {
  const r = await db.prepare(
    'INSERT INTO quota (day, key, n) VALUES (?1, ?2, 1) ON CONFLICT (day, key) DO UPDATE SET n = n + 1 WHERE n < ?3 RETURNING n'
  ).bind(day, key, cap).first();
  return !!r;
}
async function give(db, day, key) {
  await db.prepare('UPDATE quota SET n = n - 1 WHERE day = ?1 AND key = ?2 AND n > 0').bind(day, key).run();
}
async function limited(binding, key) {
  if (!binding) return false;
  try { return !(await binding.limit({ key })).success; } catch { return false; }
}

const str = v => (typeof v === 'string' ? v : null);
/** The report checked field by field: {ok: report} or {error: [code, message]}. */
export function checkReport(r) {
  const bad = message => ({ error: ['bad_report', message] });
  if (!r || typeof r !== 'object' || Array.isArray(r)) return bad('The report is not a JSON object.');
  if (r.v !== 1) return bad('Unknown report format (v must be 1).');
  const out = {};
  const description = str(r.description);
  if (description === null || !description.trim()) return bad('Say what happened: the description is empty.');
  if (description.length > LIMITS.description) return bad(`The description is longer than ${LIMITS.description} characters.`);
  out.description = description;
  for (const k of ['version', 'build', 'os']) {
    const s = str(r[k]);
    if (s === null || !s.trim()) return bad(`The report has no ${k}.`);
    if (s.length > LIMITS[k]) return bad(`The ${k} is longer than ${LIMITS[k]} characters.`);
    out[k] = s;
  }
  const diagnostics = r.diagnostics === undefined ? '' : str(r.diagnostics);
  if (diagnostics === null || diagnostics.length > LIMITS.diagnostics) return bad(`The diagnostics are not text, or longer than ${LIMITS.diagnostics} characters.`);
  out.diagnostics = diagnostics;
  if (r.contact !== undefined && r.contact !== null && r.contact !== '') {
    const c = str(r.contact);
    if (c === null || c.length > LIMITS.contact || /[\r\n]/.test(c)) return bad(`The contact address is not one line of at most ${LIMITS.contact} characters.`);
    out.contact = c.trim();
  }
  if (r.circuit !== undefined && r.circuit !== null) {
    const name = str(r.circuit.name), text = str(r.circuit.text);
    if (name === null || text === null) return bad('The circuit needs a name and its text.');
    if (name.length > LIMITS.circuitName || /[\r\n]/.test(name)) return bad('The circuit file name is too long.');
    if (text.length > LIMITS.circuit) return bad(`The circuit is bigger than ${LIMITS.circuit} bytes. Leave it out, or attach it to a GitHub issue.`);
    // a BetterSPICE circuit: a JSON object with "bsc" near its start (not parsed: that would cost CPU on a big file)
    if (!/^\s*\{/.test(text) || !/"bsc"\s*:/.test(text.slice(0, 2048))) return bad('The attached file is not a BetterSPICE circuit.');
    out.circuit = { name, text };
  }
  if (r.screenshot !== undefined && r.screenshot !== null) {
    const type = str(r.screenshot.type), data = str(r.screenshot.data);
    if (type !== 'image/png' && type !== 'image/jpeg') return bad('The screenshot must be a PNG or JPEG picture.');
    if (data === null || data.length < 16 || data.length > LIMITS.screenshot) return bad(`The screenshot is empty or bigger than ${LIMITS.screenshot} characters of base64.`);
    const magic = type === 'image/png' ? 'iVBORw0KGgo' : '/9j/';
    if (!data.startsWith(magic) || !B64_RE.test(data)) return bad(`The screenshot is not a ${type === 'image/png' ? 'PNG' : 'JPEG'} picture.`);
    out.screenshot = { type, data };
  }
  const kind = r.kind === undefined || r.kind === null ? 'bug' : r.kind;
  if (!KINDS.includes(kind)) return bad('The kind must be "bug" or "suggestion".');
  out.kind = kind;
  out.pictures = [];
  if (r.pictures !== undefined && r.pictures !== null) {
    if (!Array.isArray(r.pictures)) return bad('The pictures must be a list.');
    if (r.pictures.length > LIMITS.pictures) return bad(`At most ${LIMITS.pictures} pictures can be sent.`);
    for (const [i, p] of r.pictures.entries()) {
      const type = p && typeof p === 'object' ? str(p.type) : null, data = p && typeof p === 'object' ? str(p.data) : null;
      if (type !== 'image/png' && type !== 'image/jpeg') return bad(`Picture ${i + 1} must be a PNG or JPEG picture.`);
      if (data === null || data.length < 16 || data.length > LIMITS.picture) return bad(`Picture ${i + 1} is empty or bigger than ${LIMITS.picture} characters of base64.`);
      const magic = type === 'image/png' ? 'iVBORw0KGgo' : '/9j/';
      if (!data.startsWith(magic) || !B64_RE.test(data)) return bad(`Picture ${i + 1} is not a ${type === 'image/png' ? 'PNG' : 'JPEG'} picture.`);
      out.pictures.push({ type, data });
    }
  }
  return { ok: out };
}

/** The pictures of a report from the "pictureN:bytes:first4" list the queries build. */
function picturesOf(list) {
  if (!list) return [];
  return String(list).split(',').map(s => s.split(':')).sort((a, b) => a[0].localeCompare(b[0]))
    .map(([kind, bytes, head]) => ({ name: kind, type: head === '/9j/' ? 'image/jpeg' : 'image/png', bytes: Number(bytes) || 0 }));
}

/** The first line of the description, for the list and the notification. */
export function summaryOf(description) {
  const line = description.trim().split(/\r?\n/)[0].trim();
  return line.length > 120 ? line.slice(0, 117) + '...' : line;
}

async function createReport(request, env, ctx) {
  const extra = cors(request, env);
  if (!env.DB || !env.IP_SALT) return fail(503, 'not_set_up', 'Bug reports are not set up on this server. Copy the report and open a GitHub issue instead.', extra);
  const origin = request.headers.get('origin');
  if (origin && !origins(env).includes(origin)) return fail(403, 'forbidden', 'Reports can only be sent from the BetterSPICE app.');
  const sfs = request.headers.get('sec-fetch-site');
  if (sfs && sfs !== 'same-origin' && sfs !== 'none' && !(origin && origins(env).includes(origin))) return fail(403, 'forbidden', 'Reports can only be sent from the BetterSPICE app.');
  if (request.headers.get('x-bspice') !== '1') return fail(403, 'forbidden', 'Reports can only be sent from the BetterSPICE app.', extra);
  const ip = ipKeyOf(request.headers.get('cf-connecting-ip') || 'unknown');
  if (await limited(env.RL_REPORT, ip)) return fail(429, 'slow_down', 'Too many reports in a short time. Wait a minute and send it again.', { ...extra, 'retry-after': '60' });

  const type = (request.headers.get('content-type') || '').toLowerCase();
  if (!type.startsWith('application/json')) return fail(415, 'bad_type', 'Send the report as application/json.', extra);
  const max = num(env.MAX_REPORT_BYTES, 6000000);
  const declared = parseInt(request.headers.get('content-length') || '', 10);
  if (Number.isFinite(declared) && declared > max) return fail(413, 'too_big', `The report is bigger than ${max} bytes. Leave out a picture or the circuit.`, extra);
  const body = await readBody(request, max, BODY_DEADLINE_MS);
  if (body === BIG) return fail(413, 'too_big', `The report is bigger than ${max} bytes. Leave out a picture or the circuit.`, extra);
  if (body === SLOW) return fail(408, 'too_slow', 'The report took too long to arrive. Send it again.', extra);
  let parsed;
  try { parsed = JSON.parse(body); } catch { return fail(400, 'bad_report', 'The report is not valid JSON.', extra); }
  const checked = checkReport(parsed);
  if (checked.error) return fail(400, checked.error[0], checked.error[1], extra);
  const r = checked.ok;

  const day = new Date().toISOString().slice(0, 10);
  const ipKey = 'ip:' + await sha256Hex(`${day}|${env.IP_SALT}|${ip}`);
  const perIp = num(env.PER_IP_DAILY, 10), global = num(env.GLOBAL_DAILY, 300);
  const secs = String(86400 - (Math.floor(Date.now() / 1000) % 86400));
  if (!await take(env.DB, day, ipKey, perIp)) {
    return fail(429, 'ip_limit', `Only ${perIp} reports a day from one address. Send it tomorrow, or open a GitHub issue.`, { ...extra, 'retry-after': secs });
  }
  if (!await take(env.DB, day, 'all', global)) {
    await give(env.DB, day, ipKey);
    return fail(429, 'daily_limit', 'The report service has taken all the reports it can today. Send it tomorrow, or open a GitHub issue.', { ...extra, 'retry-after': secs });
  }
  const back = async () => { await give(env.DB, day, ipKey); await give(env.DB, day, 'all'); };

  const bytes = r.description.length + r.diagnostics.length + (r.contact?.length ?? 0) + (r.circuit?.text.length ?? 0) + (r.screenshot?.data.length ?? 0) + r.pictures.reduce((n, p) => n + p.data.length, 0) + 200;
  const total = await env.DB.prepare("SELECT n FROM meta WHERE k = 'bytes'").first();
  if ((total?.n ?? 0) + bytes > num(env.MAX_TOTAL_BYTES, 300000000)) {
    await back();
    return fail(507, 'store_full', 'The report service is full right now. Copy the report and open a GitHub issue instead.', extra);
  }
  const now = Date.now();
  for (let tries = 0; tries < 5; tries++) {
    const id = newId();
    const st = [
      env.DB.prepare('INSERT INTO reports (id, created, description, version, build, os, diagnostics, contact, circuit_name, shot_type, bytes, kind) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)')
        .bind(id, now, r.description, r.version, r.build, r.os, r.diagnostics, r.contact ?? null, r.circuit?.name ?? null, r.screenshot?.type ?? null, bytes, r.kind),
      env.DB.prepare("UPDATE meta SET n = n + ?1 WHERE k = 'bytes'").bind(bytes),
    ];
    if (r.circuit) st.push(env.DB.prepare("INSERT INTO report_files (id, kind, data) VALUES (?1, 'circuit', ?2)").bind(id, r.circuit.text));
    if (r.screenshot) st.push(env.DB.prepare("INSERT INTO report_files (id, kind, data) VALUES (?1, 'screenshot', ?2)").bind(id, r.screenshot.data));
    r.pictures.forEach((p, i) => st.push(env.DB.prepare('INSERT INTO report_files (id, kind, data) VALUES (?1, ?2, ?3)').bind(id, `picture${i + 1}`, p.data)));
    try {
      await env.DB.batch(st);
      return json({ id }, 201, extra);
    } catch (e) {
      if (!/UNIQUE|constraint/i.test(String((e && e.message) || e))) break;
    }
  }
  await back();
  return fail(500, 'store_failed', 'The report could not be stored. Send it again in a moment.', extra);
}

async function owner(request, env) {
  if (!env.DB || !env.OWNER_TOKEN || String(env.OWNER_TOKEN).length < 32) return fail(503, 'not_set_up', 'The owner API is not set up (OWNER_TOKEN).');
  const ip = ipKeyOf(request.headers.get('cf-connecting-ip') || 'unknown');
  if (await limited(env.RL_OWNER, ip)) return fail(429, 'slow_down', 'Too many requests. Wait a minute.', { 'retry-after': '60' });
  const auth = request.headers.get('authorization') || '';
  const m = /^Bearer\s+(\S+)$/.exec(auth);
  if (!m || !(await sameSecret(m[1], env.OWNER_TOKEN))) return fail(401, 'unauthorized', 'A valid owner token is needed.', { 'www-authenticate': 'Bearer' });
  return null;
}

async function ownerApi(request, env, path) {
  const refused = await owner(request, env);
  if (refused) return refused;
  const m = request.method;
  if (path === '/api/owner/reports') {
    if (m !== 'GET') return fail(405, 'method', 'Use GET.', { allow: 'GET' });
    const rows = await env.DB.prepare(
      "SELECT r.id, r.created, r.description, r.version, r.build, r.os, r.contact, r.circuit_name, r.shot_type, r.kind, " +
      "(SELECT length(data) FROM report_files f WHERE f.id = r.id AND f.kind = 'circuit') AS circuit_bytes, " +
      "(SELECT length(data) FROM report_files f WHERE f.id = r.id AND f.kind = 'screenshot') AS shot_bytes, " +
      "(SELECT group_concat(f.kind || ':' || length(f.data) || ':' || substr(f.data, 1, 4), ',') FROM report_files f WHERE f.id = r.id AND f.kind LIKE 'picture%') AS pics " +
      'FROM reports r ORDER BY r.created, r.id LIMIT 50'
    ).all();
    return json({ reports: rows.results.map(x => ({
      id: x.id, created: x.created, summary: summaryOf(x.description), version: x.version, build: x.build, os: x.os,
      contact: x.contact ?? null,
      circuit: x.circuit_name ? { name: x.circuit_name, bytes: x.circuit_bytes ?? 0 } : null,
      screenshot: x.shot_type ? { type: x.shot_type, bytes: x.shot_bytes ?? 0 } : null,
      kind: x.kind || 'bug',
      pictures: picturesOf(x.pics),
    })) });
  }
  const r = /^\/api\/owner\/reports\/([^/]+)(?:\/(circuit|screenshot|picture[1-3]))?$/.exec(path);
  if (!r || !ID_RE.test(r[1])) return fail(404, 'not_found', 'No such report.');
  const id = r[1];
  if (m === 'DELETE' && !r[2]) {
    const row = await env.DB.prepare('SELECT bytes FROM reports WHERE id = ?1').bind(id).first();
    if (!row) return fail(404, 'not_found', 'No such report.');
    await env.DB.batch([
      env.DB.prepare("UPDATE meta SET n = MAX(0, n - ?1) WHERE k = 'bytes'").bind(row.bytes || 0),
      env.DB.prepare('DELETE FROM report_files WHERE id = ?1').bind(id),
      env.DB.prepare('DELETE FROM reports WHERE id = ?1').bind(id),
    ]);
    return json({ deleted: id });
  }
  if (m !== 'GET') return fail(405, 'method', 'Use GET or DELETE.', { allow: r[2] ? 'GET' : 'GET, DELETE' });
  const row = await env.DB.prepare('SELECT * FROM reports WHERE id = ?1').bind(id).first();
  if (!row) return fail(404, 'not_found', 'No such report.');
  if (!r[2]) {
    const pics = await env.DB.prepare("SELECT group_concat(kind || ':' || length(data) || ':' || substr(data, 1, 4), ',') AS pics FROM report_files WHERE id = ?1 AND kind LIKE 'picture%'").bind(id).first();
    return json({ id: row.id, created: row.created, summary: summaryOf(row.description), description: row.description, version: row.version,
      build: row.build, os: row.os, diagnostics: row.diagnostics, contact: row.contact ?? null, circuit_name: row.circuit_name ?? null, shot_type: row.shot_type ?? null,
      kind: row.kind || 'bug', pictures: picturesOf(pics?.pics) });
  }
  const f = await env.DB.prepare('SELECT data FROM report_files WHERE id = ?1 AND kind = ?2').bind(id, r[2]).first();
  if (!f) return fail(404, 'not_found', `This report has no ${r[2]}.`);
  if (r[2] === 'circuit') return json({ name: row.circuit_name, text: f.data });
  if (r[2] === 'screenshot') return json({ type: row.shot_type, data: f.data });
  return json({ type: f.data.startsWith('/9j/') ? 'image/jpeg' : 'image/png', data: f.data });
}

/** Delete reports older than EXPIRE_DAYS (ones the owner's PC never fetched), counters of earlier days; recount bytes. */
export async function cleanUp(env) {
  if (!env.DB) return;
  const day = new Date().toISOString().slice(0, 10);
  const cutoff = Date.now() - num(env.EXPIRE_DAYS, 30) * 86400000;
  await env.DB.batch([
    env.DB.prepare('DELETE FROM report_files WHERE id IN (SELECT id FROM reports WHERE created < ?1)').bind(cutoff),
    env.DB.prepare('DELETE FROM reports WHERE created < ?1').bind(cutoff),
    env.DB.prepare('DELETE FROM quota WHERE day < ?1').bind(day),
    env.DB.prepare("UPDATE meta SET n = (SELECT COALESCE(SUM(bytes), 0) FROM reports) WHERE k = 'bytes'"),
  ]);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const p = url.pathname;
    try {
      if (p === '/api/report') {
        if (request.method === 'OPTIONS') {
          const o = request.headers.get('origin');
          if (!o || !origins(env).includes(o)) return new Response(null, { status: 403, headers: BASE_HEADERS });
          return new Response(null, { status: 204, headers: { ...BASE_HEADERS, ...cors(request, env),
            'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'content-type, x-bspice', 'access-control-max-age': '86400' } });
        }
        if (request.method !== 'POST') return fail(405, 'method', 'Use POST to send a report.', { allow: 'POST, OPTIONS' });
        return await createReport(request, env, ctx);
      }
      if (p === '/api/owner/reports' || p.startsWith('/api/owner/reports/')) return await ownerApi(request, env, p);
      return fail(404, 'not_found', 'No such address.');
    } catch {
      return fail(500, 'error', 'Something went wrong on the server.');
    }
  },
  async scheduled(event, env) { await cleanUp(env); },
};
