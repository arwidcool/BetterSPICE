// A vendor model through an installed copy: a TI TLV9062 voltage follower, 5 V supply, 1 V in, run by `bspice mcp`.
// Windows, Ubuntu and Arch give V(OUT) final = 1.0001127213485685 (ngspice 47); NixOS 1.0001127213482135 (ngspice 45).
//   node tools/qa/vendor-follower.cjs <bspice> [models dir]
const { spawn } = require('child_process');
function start(bin, env) {
  const p = spawn(bin, ['mcp'], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, ...env } });
  let buf = '', id = 0;
  const pend = new Map();
  p.stdout.on('data', d => {
    buf += d;
    let k;
    while ((k = buf.indexOf('\n')) >= 0) {
      const l = buf.slice(0, k); buf = buf.slice(k + 1);
      if (!l.trim()) continue;
      const m = JSON.parse(l);
      if (pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
    }
  });
  const rpc = (method, params) => new Promise(r => { const i = ++id; pend.set(i, r); p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i, method, params }) + '\n'); });
  const tool = async (name, args) => {
    const m = await rpc('tools/call', { name, arguments: args });
    const c = m.result?.content?.[0]?.text;
    if (m.error || m.result?.isError) throw new Error(name + ': ' + (m.error?.message || c));
    // 1.1.0 on: a tool's text comes between <untrusted-data tool="..."> lines (docs/AGENT_API.md)
    const body = String(c).replace(/^<untrusted-data[^>]*>\r?\n/, '').replace(/\r?\n<\/untrusted-data>\s*$/, '');
    try { return JSON.parse(body); } catch { return body; }
  };
  return { tool, init: () => rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'vendor-follower', version: '1' } }), close: () => p.kill() };
}
(async () => {
  const env = { BSPICE_PORT: '1' };
  if (process.argv[3]) env.BSPICE_MODELS = process.argv[3];
  const c = start(process.argv[2], env);
  await c.init();
  const t = c.tool;
  await t('open_circuit', { purpose: 'scratch', json: { bsc: 1, name: 'vendor-test', parts: [], wires: [], labels: [], probes: [] } }); // a check of its own: scratch, no drawing gate
  for (const a of [{ id: 'V1', type: 'vdc', at: [10, 10], p: { v: 5 } }, { id: 'VIN', type: 'vdc', at: [10, 20], p: { v: 1 } }, { id: 'U1', type: 'opamp', variant: '5pin', at: [30, 15], p: { model: 'TLV9062', modelId: '03f50a185a153652' } }]) await t('add_part', a);
  const g = await t('get_circuit', {});
  const doc = g.circuit || g.doc || g;
  const P = {};
  for (const q of doc.parts || []) P[q.id] = q.pins || q.pinsAt;
  const nets = { VCC: ['V1.0', 'U1.3'], 0: ['V1.1', 'VIN.1', 'U1.4'], IN: ['VIN.0', 'U1.0'], OUT: ['U1.2', 'U1.1'] };
  const ops = [];
  for (const [n, mem] of Object.entries(nets)) for (const m of mem) { const [id, k] = m.split('.'); ops.push({ op: 'label', name: n, at: P[id][+k] }); }
  ops.push({ op: 'probe', probe: { kind: 'v', at: P.U1[2], label: 'OUT' } });
  await t('apply', { ops });
  const sim = await t('simulate', { analysis: 'tran', stop: '1m', maxStep: '10u' });
  for (const d of sim.diags || []) console.log('diag', d.code, String(d.message).slice(0, 160));
  console.log('RESULT V(OUT) final=' + sim.measurements['V(OUT)'].final + ' I(V1) final=' + sim.measurements['I(V1)'].final + ' points=' + sim.measurements['V(OUT)'].points);
  c.close();
  process.exit(0);
})().catch(e => { console.log('FAIL', e.message); process.exit(1); });
