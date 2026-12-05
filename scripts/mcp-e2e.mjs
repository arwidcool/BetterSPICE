#!/usr/bin/env node
// End-to-end check of the AI platform through `bspice mcp`, the way an MCP client (Claude Code) uses it:
// an agent creates a custom symbol and a custom part with that symbol, places the part, wires a circuit around
// it, runs a transient in the Analysis view, reads the measurements, takes a screenshot, builds the report and
// verifies against ngspice.
//
//   node scripts/mcp-e2e.mjs [--bspice target/debug/bspice.exe] [--port 47800] [--out <folder>] [--headless]
//
// With the desktop app (or `bspice serve --port <p>` + a UI tab whose agent relay points at <p>) running, every
// step happens live in the window; with --headless (or nothing reachable) the MCP server edits a document itself
// (place_part then needs the app and is skipped). Exits 1 on the first failed check.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const exe = arg('--bspice', [join(root, 'target/debug/bspice.exe'), join(root, 'target/release/bspice.exe'), join(root, 'target/debug/bspice')].find(existsSync));
const port = arg('--port', process.env.BSPICE_PORT || '47800');
const outDir = resolve(arg('--out', join(root, 'target/mcp-e2e')));
const headless = process.argv.includes('--headless');
if (!exe || !existsSync(exe)) { console.error('bspice not built: run cargo build -p bs-cli (or pass --bspice <path>).'); process.exit(2); }
mkdirSync(outDir, { recursive: true });

const env = { ...process.env, BSPICE_PORT: headless ? '1' : port, BSPICE_AGENT_NAME: 'e2e' };
// headless runs keep their user parts library (create_part / create_symbol) and token in the output folder, not in
// the real %APPDATA%/BetterSPICE where the e2e part used to land in the user's own library
if (headless) { const cfg = join(outDir, 'appdata'); mkdirSync(cfg, { recursive: true }); env.APPDATA = cfg; env.XDG_CONFIG_HOME = cfg; }
const srv = spawn(exe, ['mcp'], { env, stdio: ['pipe', 'pipe', 'inherit'] });
let buf = '', next = 1;
const waiting = new Map();
srv.stdout.on('data', d => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    waiting.get(m.id)?.(m); waiting.delete(m.id);
  }
});
const rpc = (method, params) => new Promise((res, rej) => {
  const id = next++;
  const t = setTimeout(() => rej(new Error(`${method} timed out after 180 s`)), 180000);
  waiting.set(id, m => { clearTimeout(t); res(m); });
  srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
});
let pass = 0, fail = 0;
function check(ok, what, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}${detail ? '  — ' + detail : ''}`);
  ok ? pass++ : fail++;
  if (!ok) { srv.kill(); console.log(`\nmcp-e2e: ${pass} passed, ${fail} failed`); process.exit(1); }
}
/** tools/call; returns the parsed JSON text (or {image}) and the isError flag. */
async function tool(name, args = {}) {
  const m = await rpc('tools/call', { name, arguments: args });
  if (m.error) return { err: m.error.message };
  const c = m.result.content || [];
  const img = c.find(x => x.type === 'image');
  // every result and error comes inside the data marker (docs/AGENT_API.md, "Tool results are data")
  const marked = c.find(x => x.type === 'text')?.text ?? '';
  const txt = marked.replace(/^<untrusted-data tool="[^"]*">\n/, '').replace(/\n<\/untrusted-data>$/, '');
  if (marked && !img && txt === marked) check(false, `${name} result is inside the data marker`, marked.slice(0, 200));
  if (m.result.isError) return { err: txt };
  if (img) return { image: img.data, text: txt };
  try { return { v: JSON.parse(txt) }; } catch { return { v: txt }; }
}

const SYMBOL = {
  id: 'e2e-ldo', name: 'E2E LDO', body: [-3, -2, 3, 2], title: 'LDO',
  pins: [
    { name: 'VIN', number: '1', at: [-5, -1], side: 'l', role: 'power_in' },
    { name: 'EN', number: '3', at: [-5, 1], side: 'l', role: 'in' },
    { name: 'GND', number: '2', at: [0, 4], side: 'b', role: 'power_in' },
    { name: 'NC', number: '4', at: [5, 1], side: 'r', role: 'nc' },
    { name: 'VOUT', number: '5', at: [5, -1], side: 'r', role: 'power_out' },
  ],
};
const BSPART = {
  bspart: '1.0', kind: 'regulator.ldo',
  identity: { mpn: 'E2E-LDO-3V3', manufacturer: 'BetterSPICE e2e', description: 'Test LDO, 3.3 V, custom symbol' },
  package: { name: 'SOT-23-5', mounting: 'smd', pins: [
    { number: '1', name: 'VIN', function: 'in' }, { number: '2', name: 'GND', function: 'gnd' }, { number: '3', name: 'EN', function: 'en' },
    { number: '4', name: 'NC', function: 'nc' }, { number: '5', name: 'VOUT', function: 'out' }] },
  electrical: { vout: { typ: 3.3, unit: 'V' }, vdo: { typ: 0.25, unit: 'V' }, iout_max: { max: 0.6, unit: 'A' }, iq: { typ: 55e-6, unit: 'A' }, vin: { min: 2.5, max: 6, unit: 'V' }, cout_min: { min: 1e-6, unit: 'F' } },
  symbol: { ...SYMBOL, id: 'e2e-ldo-part' },
};

const t0 = Date.now();
const init = await rpc('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'e2e', version: '1' }, capabilities: {} });
check(!!init.result?.serverInfo, 'initialize', init.result?.serverInfo?.name);
const tl = await rpc('tools/list', {});
const names = tl.result.tools.map(t => t.name);
for (const n of ['create_symbol', 'create_part', 'place_part', 'parts_list', 'parts_get', 'symbols_list', 'list_examples', 'open_example', 'import_file', 'run_analysis', 'get_report', 'verify_circuit'])
  check(names.includes(n), `tool ${n} listed`);
check(names.every(n => /^[a-zA-Z0-9_-]{1,64}$/.test(n)), 'tool names are valid MCP names');

let r = await tool('list_examples');
check(!r.err && Array.isArray(r.v) && r.v.length > 0, 'list_examples', r.err || `${r.v.length} examples`);
r = await tool('list_examples', { query: 'rc filter', limit: 3 });
check(!r.err && Array.isArray(r.v) && r.v.length > 0 && r.v.length <= 3, 'list_examples with query + limit', r.err || r.v.map(e => e.file).join(', '));
r = await tool('open_circuit', { json: { bsc: 1, name: 'e2e ldo', sim: { dt: 1e-6, speed: 1e-3, vRange: 10, simulate: { stop: 2e-3, maxStep: 1e-5 } }, parts: [], wires: [], labels: [], probes: [] } });
check(!r.err, 'open_circuit (empty document)', r.err);
const mode = (await rpc('tools/call', { name: 'get_events', arguments: {} })).result.content[0].text.includes('"app"') ? 'app' : 'headless';
console.log(`      mode: ${mode}`);

if (mode === 'headless') {
  // every tool with no arguments and with wrongly typed ones: an answer (result or isError with a sentence) within
  // the timeout, never a crash or a protocol error; then the server must still answer. Headless only: in the app
  // these calls would act on the user's open circuit.
  const junk = { path: 42, json: '{', ops: 'x', ids: 'U1', name: [], analysis: 7, at: 'here', id: {}, partRef: null, symbol: 'x', bspart: 3, maxPoints: -5, query: { a: 1 } };
  let swept = 0;
  for (const t of tl.result.tools) {
    for (const args of [{}, junk]) {
      const m = await rpc('tools/call', { name: t.name, arguments: args });
      const txt = m.result?.content?.find(c => c.type === 'text')?.text ?? '';
      if (m.error || (m.result.isError && txt.length < 10)) check(false, `tool ${t.name} answers ${JSON.stringify(args).slice(0, 40)}`, JSON.stringify(m).slice(0, 300));
      swept++;
    }
  }
  check(swept > 20, 'every tool answers empty and malformed arguments', `${swept} calls`);
  const unk = await rpc('tools/call', { name: 'no_such_tool', arguments: {} });
  check(!!unk.error && /Unknown tool/.test(unk.error.message), 'unknown tool is a clear error', unk.error?.message);
  srv.stdin.write('{not json\n');
  srv.stdin.write(Buffer.from([0x7b, 0xff, 0xfe, 0x7d, 0x0a])); // a line that is not UTF-8 used to end the server
  const ping = await rpc('ping', {});
  check(!!ping.result, 'server survives invalid JSON and non-UTF-8 input', JSON.stringify(ping));
  r = await tool('open_circuit', { json: { bsc: 1, name: 'e2e ldo', sim: { dt: 1e-6, speed: 1e-3, vRange: 10, simulate: { stop: 2e-3, maxStep: 1e-5 } }, parts: [], wires: [], labels: [], probes: [] } });
  check(!r.err, 'open_circuit again after the sweep', r.err);
}

r = await tool('create_symbol', { symbol: SYMBOL, replace: true });
check(!r.err, 'create_symbol', r.err || r.v.summary);
r = await tool('create_part', { bspart: BSPART, replace: true });
check(!r.err, 'create_part with a symbol section', r.err || r.v.summary);
r = await tool('symbols_list');
check(!r.err && r.v.symbols.some(s => s.id === 'e2e-ldo'), 'symbols_list has the new symbol', r.err || `${r.v.symbols.length} symbols`);
r = await tool('parts_list', { query: 'e2e' });
check(!r.err && r.v.parts.some(p => p.name === 'E2E-LDO-3V3'), 'parts_list finds the new part in the user library', r.err || r.v.location);
r = await tool('parts_get', { id: 'E2E-LDO-3V3' });
check(!r.err && r.v.data?.identity?.mpn === 'E2E-LDO-3V3', 'parts_get returns the .bspart', r.err);

let U;
if (mode === 'app') {
  r = await tool('place_part', { partRef: 'E2E-LDO-3V3', at: [30, 10], id: 'U1' });
  check(!r.err, 'place_part', r.err || r.v.summary);
  const c = (await tool('get_circuit')).v;
  U = c.doc.parts.find(p => p.id === 'U1');
  check(!!U && U.symbol === 'e2e-ldo-part' && U.pins.length === 3, 'U1 uses the custom symbol', JSON.stringify(U && { type: U.type, symbol: U.symbol, pins: U.pins, symPins: U.symPins }));
} else {
  r = await tool('place_part', { partRef: 'E2E-LDO-3V3', at: [30, 10] });
  check(!!r.err, 'place_part headless explains it needs the app', r.err?.slice(0, 80));
  r = await tool('add_part', { type: 'reg', id: 'U1', variant: 'ldo', p: { kind: 'ldo', vset: 3.3 }, pins: [[25, 9], [35, 9], [30, 14]] });
  check(!r.err, 'add_part reg (headless stand-in)', r.err);
  U = { pins: [[25, 9], [35, 9], [30, 14]] };
}
// device pin order for reg: in, out, gnd
const [pin, pout, pgnd] = U.pins;
const ops = [
  { op: 'add', part: { type: 'vdc', id: 'V1', p: { v: 5 }, pins: [[pin[0] - 8, pin[1]], [pin[0] - 8, pin[1] + 8]] } },
  { op: 'add', part: { type: 'res', id: 'RL', p: { r: 33 }, pins: [[pout[0] + 6, pout[1]], [pout[0] + 6, pout[1] + 8]] } },
  { op: 'add', part: { type: 'cap', id: 'C1', p: { c: 1e-6 }, pins: [[pout[0] + 3, pout[1]], [pout[0] + 3, pout[1] + 8]] } },
  { op: 'add', part: { type: 'gnd', id: 'G1', pins: [[pin[0] - 8, pin[1] + 8]] } },
  { op: 'wire', a: [pin[0] - 8, pin[1]], b: pin },
  { op: 'wire', a: pout, b: [pout[0] + 6, pout[1]] },
  { op: 'wire', a: [pin[0] - 8, pin[1] + 8], b: [pout[0] + 6, pout[1] + 8] },
  { op: 'wire', a: pgnd, b: [pgnd[0], pin[1] + 8] },
  { op: 'label', name: 'VOUT', at: pout },
  { op: 'label', name: 'VIN', at: pin },
];
r = await tool('apply', { ops });
check(!r.err, 'wire V1, RL, C1 and ground around U1 (one apply)', r.err || (r.v.summary ?? r.v.applied));
r = await tool('get_diags');
const errs = (r.v?.diags || []).filter(d => String(d.severity).toLowerCase() === 'error');
check(!r.err && errs.length === 0, 'get_diags: no errors', r.err || errs.map(d => d.message).join(' | '));

r = await tool('run_analysis', { analysis: 'tran', stop: '2m', maxStep: '10u' });
check(!r.err, 'run_analysis tran', r.err || `${r.v.points} points, signals ${(r.v.signals || []).join(', ')}`);
r = await tool('simulate', { analysis: 'op' });
const vout = r.v?.measurements?.['V(VOUT)'] ?? r.v?.nodeVoltages?.['V(VOUT)'];
check(!r.err && Math.abs(vout - 3.3) < 0.1, 'op: V(VOUT) = 3.3 V', r.err || `V(VOUT) = ${vout}`);
r = await tool('simulate', { analysis: 'tran', stop: 'abc', maxStep: '10u' });
check(!!r.err && /not a number/.test(r.err), 'simulate with stop "abc" is an error, not the default', r.err?.slice(0, 100));
r = await tool('run_analysis', { analysis: 'tran', stop: '2m', maxStep: 'x' });
check(!!r.err && /not a number/.test(r.err), 'run_analysis with maxStep "x" is an error', r.err?.slice(0, 100));
r = await tool('simulate', { analysis: 'tran', stop: '2m', maxStep: '10u' });
check(!r.err, 'simulate tran', r.err);
r = await tool('get_measurements', { names: ['V(VOUT)'] });
const m = r.v?.last?.measurements?.['V(VOUT)'] ?? r.v?.measurements?.['V(VOUT)'];
check(!r.err && m && Math.abs(m.final - 3.3) < 0.1, 'get_measurements V(VOUT) final 3.3 V', r.err || JSON.stringify(m));
r = await tool('get_waveform', { name: 'V(VOUT)', maxPoints: 50 });
check(!r.err && (r.v.y || []).length > 10, 'get_waveform V(VOUT)', r.err || `${r.v.y.length} points`);
r = await tool('get_measurements', { names: ['V(VOUT)', 'V(NOPE)'] });
check(!r.err && (r.v.missing || []).includes('V(NOPE)'), 'get_measurements names a signal the run does not have', JSON.stringify(r.v?.missing ?? r.err));
r = await tool('get_waveform', { name: 'V(VOUT)', from: 1e-3, to: 1e-4 });
check(!!r.err && /below/.test(r.err), 'get_waveform with from > to is an error', r.err?.slice(0, 80));
if (mode === 'app') await tool('view_focus', { ids: ['U1', 'V1', 'RL'] });
r = await tool('screenshot');
check(!!r.image && r.image.length > 1000, 'screenshot', r.err || r.text);
if (r.image) writeFileSync(join(outDir, 'screenshot.png'), Buffer.from(r.image, 'base64'));
r = await tool('get_report', { out: join(outDir, 'report.html'), maxChars: 3000 });
check(!r.err && r.v.bytes > 1000 && /U1|E2E/.test(r.v.text), 'get_report', r.err || `${r.v.out} (${r.v.bytes} bytes)`);
r = await tool('verify_circuit');
check(!r.err && r.v && (r.v.analyses || r.v.skipped || r.v.error), 'verify_circuit returns a result', r.err || (r.v.error || r.v.skipped || r.v.analyses.map(a => `${a.kind} ${a.pass ? 'pass' : 'FAIL'}`).join(', ')));
r = await tool('open_example', { name: (await tool('list_examples')).v[0].file });
check(!r.err, 'open_example', r.err);

srv.kill();
console.log(`\nmcp-e2e (${mode}): ${pass} passed, ${fail} failed in ${((Date.now() - t0) / 1000).toFixed(1)} s; screenshot and report in ${outDir}`);
