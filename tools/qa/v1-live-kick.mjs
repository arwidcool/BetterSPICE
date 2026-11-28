// V1 (owner, 28 Nov): the start-up kick in the live view. A 3-stage CMOS ring oscillator with nothing to break its symmetry
// sits exactly balanced in the live view (every node at 2.5 V) on the WASM and on the JS engine. Now the live view offers
// the kick (once per circuit), Kick it starts it with the same 5 µV pulse as Simulate, and its frequency matches Simulate
// with a start-up kick. Always kick oscillators kicks without the offer. A circuit that already oscillates is never
// kicked: its scope record is the same, sample for sample, as the build without the live kick (--before <dir>).
//   web build:  node tools/qa/v1-live-kick.mjs --dir <built ui dir> [--before <HEAD build dir>] [--shots <dir>]
//   real exe:   python tools/qa/real-exe.py ... -- node tools/qa/v1-live-kick.mjs   (the WASM / native engine only)
// Exit 1 on any FAIL.
import path from 'node:path';
import crypto from 'node:crypto';

const argv = process.argv.slice(2);
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const TOL = Number(opt('--tol', '0.02'));
let fails = 0;
const check = (ok, what, extra = '') => { if (!ok) fails++; console.log((ok ? 'PASS ' : 'FAIL ') + what + (extra ? '  ' + extra : '')); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const EXE = !!process.env.BS_CDP;
/** Examples the 1.0.0 live view offered the kick although they are no balanced oscillators (K1's scan of every example):
 *  driven by a source in time (a 100 kHz gate pulse, a sine), or at rest waiting for a touch (the kick dies away). */
const DRIVEN = ['transformers/flyback-three-outputs-multi-winding.bsc', 'audio/all-pass-phase-shifter-op-amp-90-degrees.bsc',
  'audio/linkwitz-riley-4th-order-active-low-pass-subwoofer-80hz.bsc', 'interface/touch-lamp-ttp223-npn-driver.bsc'];

/** A symmetric 3-stage CMOS ring (MOSFET inverters, 1 µF on each node, no initial conditions), from the operating point. */
function ringOps() {
  const ops = [
    { op: 'add', part: { id: 'V1', type: 'vdc', pins: [[0, 0], [0, 4]], p: { v: 5 } } },
    { op: 'label', name: 'VDD', at: [0, 0] },
    { op: 'add', part: { id: 'G0', type: 'gnd', pins: [[0, 4]] } },
  ];
  for (let k = 0; k < 3; k++) {
    const X = 20 + 20 * k, inn = `N${k}`, out = `N${(k + 1) % 3}`;
    ops.push(
      { op: 'add', part: { id: `MP${k}`, type: 'pmos', pins: [[X + 2, 20], [X, 22], [X + 2, 24]], p: {} } },
      { op: 'add', part: { id: `MN${k}`, type: 'nmos', pins: [[X + 2, 30], [X, 32], [X + 2, 34]], p: {} } },
      { op: 'add', part: { id: `C${k}`, type: 'cap', pins: [[X + 6, 40], [X + 6, 44]], p: { c: 1e-6 } } },
      { op: 'add', part: { id: `GA${k}`, type: 'gnd', pins: [[X + 2, 34]] } },
      { op: 'add', part: { id: `GB${k}`, type: 'gnd', pins: [[X + 6, 44]] } },
      { op: 'label', name: out, at: [X + 2, 20] }, { op: 'label', name: 'VDD', at: [X + 2, 24] },
      { op: 'label', name: inn, at: [X, 22] }, { op: 'label', name: out, at: [X + 2, 30] }, { op: 'label', name: inn, at: [X, 32] },
      { op: 'label', name: out, at: [X + 6, 40] });
  }
  ops.push({ op: 'probe', probe: { label: 'N0', kind: 'v', at: [66, 40] } });
  ops.push({ op: 'set', id: '$doc', key: 'sim.start', value: 'op' });
  return ops;
}

/** K1: an op-amp Schmitt relaxation oscillator (in+ on R1/R2 from the output, in- on the timing capacitor, ideal
 *  rails) from its operating point, where every node sits at 0 V: a balanced oscillator that must still be offered. */
function relaxOps() {
  return [
    { op: 'add', part: { id: 'U1', type: 'opamp', pins: [[10, 10], [10, 14], [16, 12]], p: {} } },
    { op: 'label', name: 'P', at: [10, 10] }, { op: 'label', name: 'N', at: [10, 14] }, { op: 'label', name: 'OUT', at: [16, 12] },
    { op: 'add', part: { id: 'R', type: 'res', pins: [[20, 0], [24, 0]], p: { r: 1e4 } } },
    { op: 'label', name: 'N', at: [20, 0] }, { op: 'label', name: 'OUT', at: [24, 0] },
    { op: 'add', part: { id: 'C1', type: 'cap', pins: [[30, 0], [30, 4]], p: { c: 1e-7 } } },
    { op: 'label', name: 'N', at: [30, 0] }, { op: 'add', part: { id: 'G1', type: 'gnd', pins: [[30, 4]] } },
    { op: 'add', part: { id: 'R1', type: 'res', pins: [[40, 0], [44, 0]], p: { r: 1e4 } } },
    { op: 'label', name: 'P', at: [40, 0] }, { op: 'label', name: 'OUT', at: [44, 0] },
    { op: 'add', part: { id: 'R2', type: 'res', pins: [[50, 0], [50, 4]], p: { r: 1e4 } } },
    { op: 'label', name: 'P', at: [50, 0] }, { op: 'add', part: { id: 'G2', type: 'gnd', pins: [[50, 4]] } },
    { op: 'probe', probe: { label: 'OUT', kind: 'v', at: [16, 12] } },
    { op: 'set', id: '$doc', key: 'sim.start', value: 'op' },
  ];
}

async function open(dir) {
  if (EXE) {
    const X = await import('./real-exe-lib.mjs');
    const c = await X.connect();
    await c.page.goto(c.page.url().split('?')[0] + '?e2e=1', { waitUntil: 'load' });
    await c.page.waitForFunction(() => !!window.__bs && !!window.__bsState && !!window.__bsEditor, { timeout: 60000 });
    await sleep(1500);
    return { page: c.page, ev: c.ev, close: async () => c.browser.disconnect(), shotDir: X.SCRATCH };
  }
  const L = await import('./lib.mjs');
  const srv = await L.serveDir(dir);
  const b = await L.launch();
  await b.boot('', srv.url);
  return { page: b.page, ev: b.ev, close: async () => { await b.browser.close(); srv.close(); }, shotDir: L.OUT };
}

/** Rising crossings of `lvl` (linear interpolation) -> mean frequency over the last `n` periods. */
function freqOf(x, v, lvl = 2.5, n = 8) {
  const ups = [];
  for (let i = 1; i < x.length; i++) if (v[i - 1] < lvl && v[i] >= lvl) ups.push(x[i - 1] + (lvl - v[i - 1]) / (v[i] - v[i - 1]) * (x[i] - x[i - 1]));
  if (ups.length < 3) return NaN;
  const u = ups.slice(-Math.min(n + 1, ups.length));
  return (u.length - 1) / (u[u.length - 1] - u[0]);
}

async function liveCase(ev, engine, speed = 1e-5) {
  await ev(() => window.__bs.run('file.new'));
  await sleep(500);
  if (engine) await ev(async e => { await window.__bsState.S.useEngine(e); }, engine);
  await ev(ops => window.__bsState.C.applyOps(ops), ringOps());
  await ev(sp => { const S = window.__bsState.S; S.setSpeed(sp); S.reset(); S.play(); }, speed);
  await ev(() => window.__bs.run('view.fit'));
}
const swing = ev => ev(async () => {
  const S = window.__bsState.S, at = [[26, 40], [46, 40], [66, 40]];
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < 10; i++) { await new Promise(r => setTimeout(r, 100)); for (const p of at) { const v = S.pointV(p); lo = Math.min(lo, v); hi = Math.max(hi, v); } }
  return { swing: hi - lo, t: S.time.value, engine: S.engineName.value };
});
const liveFreq = ev => ev(() => {
  const sl = window.__bsState.S.traceSlice(null, 200000);
  return { x: Array.from(sl.x), v: Array.from(sl.v[0] ?? []) };
});
const kickState = ev => ev(() => (window.__bs.liveKick ? window.__bs.liveKick() : { kicks: 0, phase: 'none (no live kick in this build)' }));

const dir = opt('--dir', 'ui/dist');
const { page, ev, close, shotDir: sd } = await open(dir);
const shotDir = opt('--shots', sd);
const shot = async n => { const p = path.join(shotDir, n + '.png'); await page.screenshot({ path: p }); console.log('shot ' + p); };
const always = () => ev(() => window.__bs.commandObjects().find(c => c.id === 'analysis.kickAlways')?.checked?.() ?? null);
const offer = () => ev(() => !!document.querySelector('[data-testid="live-kick-offer"]'));
let simF = NaN;
try {
  if (await always()) await ev(() => window.__bs.run('analysis.kickAlways'));
  check((await always()) === false, 'Always kick oscillators is off to start with');
  // Simulate with a start-up kick: the reference frequency
  await liveCase(ev, null);
  await ev(async () => {
    const A = window.__bs.A;
    A.setParam('tran', 'stop', '3m'); A.setParam('tran', 'maxStep', '');
    window.__bs.run('analysis.kickRun');
    await new Promise(r => setTimeout(r, 300));
    for (let i = 0; i < 600 && A.analysisBusy.value; i++) await new Promise(r => setTimeout(r, 100));
  });
  const sim = await ev(() => { const r = window.__bs.A.analysisResult.value; const s = r?.waves?.series?.find(q => /N0/.test(q.name)) ?? r?.waves?.all?.find(q => /^V\(N0\)$/.test(q.name)); return s ? { x: Array.from(r.waves.allT && r.waves.all?.includes(s) ? r.waves.allT : r.waves.t), v: Array.from(s.values), note: r.note ?? '' } : { note: 'no V(N0): ' + (r?.waves?.series ?? []).map(q => q.name).join(',') }; });
  simF = sim.x ? freqOf(sim.x, sim.v) : NaN;
  check(isFinite(simF) && /kick/i.test(sim.note), 'Simulate with a start-up kick oscillates (reference)', `${(simF / 1e3).toFixed(3)} kHz · ${sim.note.slice(0, 90)}`);
  await ev(() => window.__bs.run('view.schematic'));

  for (const engine of EXE ? [null] : ['wasm', 'js']) {
    const tag = engine ?? 'app engine';
    await liveCase(ev, engine);
    // it sits balanced: no node moves, and the live view offers the kick
    const s0 = await swing(ev);
    check(s0.swing < 1e-4, `${tag}: the balanced ring sits still in the live view`, `swing ${s0.swing.toExponential(2)} V at t = ${(s0.t * 1e3).toFixed(2)} ms (${s0.engine})`);
    let off = false;
    for (let i = 0; i < 40 && !off; i++) { await sleep(100); off = await offer(); }
    check(off, `${tag}: the live view offers the start-up kick`, JSON.stringify(await kickState(ev)));
    if (!off) continue;
    await shot(`v1-live-kick-offer-${tag.replace(/ /g, '-')}`);
    // with the offer up and not answered, it keeps sitting there: nothing is kicked behind the user's back
    await sleep(1500);
    const s1 = await swing(ev);
    check(s1.swing < 1e-4, `${tag}: still balanced while the offer waits`, `swing ${s1.swing.toExponential(2)} V at t = ${(s1.t * 1e3).toFixed(2)} ms`);
    await ev(() => document.querySelector('[data-testid="live-kick-it"]').click());
    // 100 µs/s from here: the ring grows from the kick in about a second (the watch ran at 10 µs/s, one period in 6 s)
    await sleep(200);
    await ev(() => window.__bsState.S.setSpeed(1e-4));
    await sleep(2500);
    const s2 = await swing(ev);
    check(s2.swing > 2, `${tag}: Kick it starts it`, `swing ${s2.swing.toFixed(2)} V at t = ${(s2.t * 1e3).toFixed(2)} ms`);
    check(!(await offer()), `${tag}: the offer is gone after Kick it`);
    await sleep(6500);   // a full scope window (600 µs) of the oscillation
    const lf = await liveFreq(ev);
    const f = freqOf(lf.x, lf.v);
    if (argv.includes('--debug')) console.log('live', lf.x.length, lf.x.slice(0, 3), lf.x.slice(-3), lf.v.slice(-5));
    const err = Math.abs(f - simF) / simF;
    check(isFinite(f) && err <= TOL, `${tag}: live frequency matches Simulate within ${(TOL * 100).toFixed(0)} %`, `live ${(f / 1e3).toFixed(3)} kHz, Simulate ${(simF / 1e3).toFixed(3)} kHz (${(err * 100).toFixed(2)} %, ${lf.x.length} samples)`);
    await shot(`v1-live-kick-running-${tag.replace(/ /g, '-')}`);
  }

  // the control: Not now, then the same 100 µs/s: without the kick it keeps sitting there
  await liveCase(ev, EXE ? null : 'wasm');
  let offC = false;
  for (let i = 0; i < 40 && !offC; i++) { await sleep(100); offC = await offer(); }
  if (offC) await ev(() => [...document.querySelectorAll('[data-testid="live-kick-offer"] button')].find(b => b.textContent === 'Not now').click());
  await sleep(200);
  await ev(() => window.__bsState.S.setSpeed(1e-4));
  await sleep(2500);
  const sc = await swing(ev);
  check(offC && sc.swing < 0.1 && !(await offer()), 'control: with Not now it is still near the balance at the moment the kicked one swings rail to rail (the kick is what starts it)', `swing ${sc.swing.toExponential(2)} V at t = ${(sc.t * 1e3).toFixed(2)} ms`);

  // 1.0.1 (K1): circuits driven in time, opened right after another circuit (the engine still sends a frame or two of
  // the old one), are never offered the kick: the flyback example was watched on its 24 V supply alone and got the bar
  // "M1 sits exactly balanced" while M1 switched at 100 kHz. A circuit at rest (a touch switch not touched) sits still
  // for real, but its trial kick dies away: no offer either.
  for (const ex of DRIVEN) {
    await ev(async p => { await window.__bs.openExamplePath(p); }, ex);
    await sleep(300);
    await ev(() => { const S = window.__bsState.S; S.reset(); S.play(); });
    const k0d = (await kickState(ev)).kicks;
    let offD = false, kd = null;
    for (let i = 0; (i < 16 || (kd.phase === 'trial' && i < 60)) && !offD; i++) { await sleep(250); offD = await offer(); kd = await kickState(ev); }
    const tD = await ev(() => window.__bsState.S.time.value);
    check(!offD && !kd.offer && kd.kicks === k0d && (kd.phase === 'watch' || kd.phase === 'done'), `${ex}: no balanced oscillator, no kick offered while it runs`, `phase ${kd.phase}, offer ${JSON.stringify(kd.offer)}, t = ${(tD * 1e3).toFixed(3)} ms`);
    if (ex === DRIVEN[0]) await shot('k1-flyback-no-offer');
  }

  // the trial before the offer keeps the real cases: the op-amp relaxation oscillator at its balance is still offered
  {
    await ev(() => window.__bs.run('file.new'));
    await sleep(500);
    await ev(ops => window.__bsState.C.applyOps(ops), relaxOps());
    await ev(() => { const S = window.__bsState.S; S.setSpeed(1e-3); S.reset(); S.play(); });
    let offR = false, kr = null;
    for (let i = 0; i < 60 && !offR; i++) { await sleep(100); offR = await offer(); }
    kr = await kickState(ev);
    check(offR && /U1 sits exactly balanced/.test(kr.offer?.words ?? ''), 'a balanced op-amp relaxation oscillator (from its operating point) is offered the kick', JSON.stringify(kr));
    if (offR) await ev(() => [...document.querySelectorAll('[data-testid="live-kick-offer"] button')].find(b => b.textContent === 'Not now').click());
  }

  // Always kick oscillators: no offer, the kick at once, a note saying so
  await ev(() => window.__bs.run('analysis.kickAlways'));
  check((await always()) === true, 'Always kick oscillators on');
  const k0 = (await kickState(ev)).kicks;
  await liveCase(ev, EXE ? null : 'wasm');
  await sleep(1800);
  await ev(() => window.__bsState.S.setSpeed(1e-4));
  let ts = [];
  for (let i = 0; i < 50; i++) { await sleep(100); ts = ts.concat(await ev(() => [...document.querySelectorAll('.toast')].map(t => t.textContent))); if (ts.some(t => /started it with/.test(t))) break; }
  const s3 = await swing(ev), k = await kickState(ev);
  check(s3.swing > 2 && k.kicks === k0 + 1, 'Always: the ring starts with one kick and no offer', `swing ${s3.swing.toFixed(2)} V, kicks ${k.kicks - k0}, offer ${await offer()}, phase ${k.phase}`);
  check(ts.some(t => /started it with a 5.?µV kick/.test(t)), 'Always: a note says it was kicked', JSON.stringify([...new Set(ts)]).slice(0, 240));
  await ev(() => window.__bs.run('analysis.kickAlways'));
} finally { await close(); }

// a circuit that oscillates on its own is never kicked: its scope record is the same as the build without the live kick
const before = opt('--before', null);
async function movingRecord(d, alwaysOn) {
  const o = await open(d);
  try {
    if (alwaysOn) await o.ev(() => { localStorage.setItem('bs.kick.always', '1'); });
    if (alwaysOn) { await o.page.reload({ waitUntil: 'load' }); await o.page.waitForFunction(() => !!window.__bs && !!window.__bsState, { timeout: 30000 }); await sleep(800); }
    await o.ev(async () => { await window.__bsState.S.useEngine('wasm'); await window.__bs.openExamplePath('oscillators/ring-oscillator.bsc'); });
    await sleep(800);
    await o.ev(() => { const S = window.__bsState.S; S.reset(); S.play(); });
    // run past the stillness watch (1 s and more), then read the record up to a fixed time
    await sleep(4000);
    await o.ev(() => window.__bsState.S.pause());
    await sleep(300);
    return await o.ev(() => {
      const S = window.__bsState.S, sl = S.traceSlice([-1e9, 1e9], 1e7);
      const T = 2e-4, n = sl.x.length, rows = [];
      for (let i = 0; i < n; i++) { const t = sl.x[i] + sl.tEnd; if (t > T) break; rows.push(t.toPrecision(12), ...sl.v.map(c => String(c[i]))); }
      return { rows: rows.join(','), n: rows.length, probes: sl.v.length };
    }).then(async r => ({ ...r, kick: await o.ev(() => (window.__bs.liveKick ? window.__bs.liveKick() : null)) }));
  } finally { await o.close(); }
}
if (!EXE) {
  const a = await movingRecord(dir, true);
  const h = x => crypto.createHash('sha256').update(x.rows).digest('hex').slice(0, 16);
  check(a.n > 50 && a.kick && a.kick.kicks === 0 && !a.kick.offer, 'the ring-oscillator example (it starts on its own) is neither kicked nor offered a kick, Always on', `${a.n} values, ${a.probes} probes, ${JSON.stringify(a.kick)}`);
  if (before) {
    const b = await movingRecord(before, true);
    check(h(a) === h(b) && a.n === b.n, 'an oscillating circuit is unchanged by the live kick (scope record hash, Always on)', `${h(a)} vs ${h(b)} (${a.n} / ${b.n} values to 200 µs)`);
  }
}
console.log(fails ? `${fails} FAIL` : 'ALL PASS');
process.exit(fails ? 1 : 0);
