// Offline transient (pure: runs in the analysis worker pool, or on the UI thread as a fallback). The Rust engine's
// transient (bs-engine analysis::tran through the WASM pkg, the same code the CLI and the desktop app run) is used
// when the pkg is there; the JS live engine only when it is missing, and then a part it has no model for is an error.
import { probeValue, probePin, probeUnit, isQtyProbe, qtySignal } from '@/engine/probe';
import { pinNames } from '@/editor/symbols/pins';
import { wasmAvailable, loadWasmModule, toDiags } from '@/engine/wasm';
import type { BscDoc, BscProbe } from '@/engine/types';

/** `all`: also return every signal of the run (the "All signals" view), not only the probed ones. */
export interface TranJob { doc: BscDoc; stop: number; maxStep: number; start: number; extra: BscProbe[]; only: boolean; all?: boolean }
export interface TranOut { t: Float64Array; series: { name: string; unit: string; values: Float64Array }[]; all?: { name: string; unit: string; values: Float64Array }[];
  /** time axis of `all` when it is a peak-detect copy (a run too long to keep every signal at every step) */
  allT?: Float64Array; note?: string; /** the engine's run-time diagnostics (warnings) */ diags?: unknown[] }

/** Most values (points x signals) an "All signals" transient may hold: 30 M doubles, 240 MB. */
export const ALL_BUDGET = 3e7;

export class TranError extends Error {}

/** A full transient the engine could not hand over (an older WASM pkg without tranArrays, past the JSON text limit). */
export const TOO_BIG = 'The run finished, but every signal at every step is too much to hand over in one piece. Use a shorter stop time or a larger maximum step (Setup, F6).';

/** What a run plots: the circuit's probes, then the extra (cross-probed) traces not already among them; with `only`,
 *  just the extras. No probes and no extras means nothing to plot (the view says how to add one), never every net. */
export function plotted(d: BscDoc, extra: BscProbe[], only = false): BscProbe[] {
  if (only) return extra;
  const out = [...(d.probes ?? [])];
  for (const x of extra) if (!out.some(p => p.label === x.label)) out.push(x);
  return out;
}

/** The WASM pkg when it has the analysis exports (tranPick, netMap), else null (missing, failed to load, or older). */
async function wasmAnalysis(): Promise<any | null> {
  if (!wasmAvailable()) return null;
  try { const m = await loadWasmModule(); return typeof m.tranPick === 'function' && typeof m.netMap === 'function' ? m : null; }
  catch { return null; }
}

/** bs-engine netMap: probe point "x,y" -> net index, net index -> name (0 = ground). */
export interface NetMap { netOfPoint: Record<string, number>; netNames: string[] }
type SeriesRef = string | 'gnd' | null;

/** The engine series a probe reads (the names bs-engine gives them): V(net) by its point ('gnd' for ground), I(part)
 *  for a two-pin part, for a multi-pin part the prefix "I(part." (its first series: the current into pin 0) or, for the
 *  probe's `pin` k > 0, the reference "I(part.#k)" (pinRef, pinSeriesNames); a vd probe also reads `b`. Null when it
 *  cannot be resolved (no such part, a pin it does not have, point off the netlist, no net map). */
export function probeSeries(p: BscProbe, d: BscDoc, map: NetMap | null): { a: SeriesRef; b: SeriesRef } {
  // a physical quantity: the part's readout, a series of its own (bs-engine readouts.rs: "@M1[rpm]")
  if (p.kind === 'q') return { a: isQtyProbe(p) && d.parts.some(q => q.id === p.part) ? qtySignal(p.part!, p.q!) : null, b: null };
  if (p.kind === 'i') {
    const part = d.parts.find(q => q.id === p.part);
    if (!part) return { a: null, b: null };
    if (part.pins.length === 2) return { a: `I(${part.id})`, b: null };
    const k = probePin(p);
    return { a: k === 0 ? `I(${part.id}.` : k < part.pins.length ? `I(${part.id}.#${k})` : null, b: null };
  }
  const vAt = (at?: [number, number]): SeriesRef => {
    if (!at || !map) return null;
    const n = map.netOfPoint[at[0] + ',' + at[1]];
    return n === undefined ? null : n === 0 ? 'gnd' : `V(${map.netNames[n]})`;
  };
  return { a: vAt(p.at), b: p.kind === 'vd' ? vAt(p.ref) : null };
}

/** "I(part.#k)" (the current into pin k of a multi-pin part) -> { id, k }, else null. */
export function pinRef(r: string): { id: string; k: number } | null {
  const m = /^I\((.+)\.#(\d+)\)$/.exec(r);
  return m ? { id: m[1], k: Number(m[2]) } : null;
}

/** The names bs-engine may give the series of a pin reference: "I(part.name)" with the pin's name as the editor spells
 *  it (the engine's own table may differ in case, as hbridge2 "AIN1"), then the pin number from 1 (parts whose pins come
 *  from their parameters, as an MCU's from its code, are numbered). */
export function pinSeriesNames(d: BscDoc, r: string): string[] {
  const pr = pinRef(r);
  const part = pr ? d.parts.find(q => q.id === pr.id) : undefined;
  if (!pr || !part) return [];
  // the symbols spell a minus sign (opamp "in−", relay "coil−"), the engine's series a hyphen ("I(U1.in-)")
  const n = pinNames(part.type, part.variant, part.p)[pr.k]?.replace(/−/g, '-');
  const names = n && n !== String(pr.k + 1) ? [n, n.toUpperCase(), n.toLowerCase()] : [];
  return [...new Set([...names, String(pr.k + 1)])].map(x => `I(${part.id}.${x})`);
}

/** Looks up a pin reference in a result: one of its pinSeriesNames, else, when `all` (the result's series names) holds
 *  one "I(part.…" series per pin as a full run lists them (in pin order), the k-th of those. */
export function findPinSeries<T>(d: BscDoc, r: string, get: (name: string) => T | null | undefined, all?: readonly string[]): T | null {
  for (const n of pinSeriesNames(d, r)) { const x = get(n); if (x) return x; }
  const pr = pinRef(r);
  const part = pr && d.parts.find(q => q.id === pr.id);
  if (!pr || !part || !all) return null;
  const pre = `I(${pr.id}.`.toUpperCase();
  const own = all.filter(s => s.toUpperCase().startsWith(pre));
  return own.length === part.pins.length ? get(own[pr.k]) ?? null : null;
}

/** The series names to ask the engine for so a probe set can be read (a pin reference asks for each name it may have). */
export function requestNames(probes: BscProbe[], d: BscDoc, map: NetMap | null): string[] {
  const names: string[] = [];
  const add = (x: string) => { if (!names.includes(x)) names.push(x); };
  for (const p of probes) {
    const s = probeSeries(p, d, map);
    for (const x of [s.a, s.b]) if (x && x !== 'gnd') { if (pinRef(x)) pinSeriesNames(d, x).forEach(add); else add(x); }
  }
  return names;
}

/** A probe's waveform from engine series looked up by name (`find`, n points); null when a series it needs is missing. */
export function probeFromSeries(p: BscProbe, d: BscDoc, map: NetMap | null, find: (name: string) => Float64Array | null | undefined, n: number, all?: readonly string[]): Float64Array | null {
  const s = probeSeries(p, d, map);
  const col = (r: SeriesRef) => r === 'gnd' ? new Float64Array(n) : r === null ? null : pinRef(r) ? findPinSeries(d, r, find, all) : find(r) ?? null;
  const a = col(s.a);
  if (!a || p.kind !== 'vd') return a;
  const b = col(s.b);
  return b ? a.map((v, i) => v - b[i]) : null;
}

/** Points (two per time slice) each signal keeps in the peak-detect copy of a run too long for every signal at every step. */
export function thinSlices(signals: number): number { return Math.max(500, Math.floor(ALL_BUDGET / (2 * Math.max(1, signals)))); }

/** Transient on the Rust engine: one netMap (probe point -> net name) and one tranPick for the probed series. `tick` gets
 *  the progress (0..1); a throw from it cancels the run. */
function rustTran(m: any, job: TranJob, tick?: (p: number) => unknown): TranOut {
  const { stop, maxStep, start, extra, only } = job;
  const d = job.doc;
  const json = JSON.stringify(d);
  const fail = (e: unknown): never => { const ds = toDiags(e); const x = ds.find(q => q.severity === 'error') ?? ds[0]; throw new TranError(x ? `${x.message}${x.fix ? ' ' + x.fix : ''}` : String(e)); };
  let map: NetMap;
  try { map = m.netMap(json); } catch (e) { fail(e); }
  const probes = plotted(d, extra, only);
  const progress = tick ? (p: number) => { tick(p); } : undefined;
  // every net and part current at every step when it fits in memory; past the budget a peak-detect copy of every signal
  // (the lowest and highest value of each time slice) and the probes at every step
  let slices = 0;
  if (job.all) {
    const signals = map!.netNames.length + d.parts.length;
    if (Math.ceil(stop / maxStep) * signals <= ALL_BUDGET) return rustTranAll(m, job, json, map!, probes, progress);
    slices = thinSlices(signals);
  }
  // a probe reads one or two series; "I(id." (multi-pin part) makes tranPick return the first series with that prefix,
  // a pin reference "I(id.#k)" asks for each name the pin's series may have
  const names = requestNames(probes, d, map!);
  let r: { t: Float64Array; series: (Float64Array | null)[]; diags?: unknown[]; allT?: Float64Array; all?: { name: string; unit: string; values: Float64Array }[] };
  try { r = m.tranPick(json, stop, maxStep, names, progress, slices || undefined); } catch (e) { fail(e); }
  const t0 = start > 0 ? r!.t.findIndex(x => x + 1e-15 >= start) : 0;
  const from = t0 < 0 ? r!.t.length : t0;
  const t = r!.t.slice(from);
  const find = (name: string) => { const k = names.indexOf(name); return k < 0 ? null : r!.series[k]?.slice(from); };
  let thin: Pick<TranOut, 'all' | 'allT' | 'note'> = {};
  if (r!.allT && r!.all) {
    const a0 = start > 0 ? r!.allT.findIndex(x => x + 1e-15 >= start) : 0;
    const af = a0 < 0 ? r!.allT.length : a0;
    const slice = stop / slices;
    thin = { allT: r!.allT.slice(af), all: r!.all.map(s => ({ ...s, values: s.values.slice(af) })),
      note: `All signals: ${r!.all.length} signals kept as the lowest and highest value in each ${fmtTime(slice)} (memory). The probes at every step.` };
  }
  return {
    t,
    series: probes.map(p => ({ name: p.label, unit: probeUnit(p, d), values: probeFromSeries(p, d, map!, find, t.length) ?? new Float64Array(t.length).fill(NaN) })),
    diags: r!.diags,
    ...thin,
  };
}

/** 2.2 µs, 450 ns: a short time for a note. */
function fmtTime(s: number): string {
  const [k, u] = s >= 1 ? [1, 's'] : s >= 1e-3 ? [1e3, 'ms'] : s >= 1e-6 ? [1e6, 'µs'] : [1e9, 'ns'];
  return `${+(s * k).toPrecision(2)} ${u}`;
}

/** Full transient (every net voltage and part current, bs-engine `tran`) for the "All signals" view; the probes are
 *  read out of it by name. */
function rustTranAll(m: any, job: TranJob, json: string, map: NetMap, probes: BscProbe[], progress?: (p: number) => void): TranOut {
  const fail = (e: unknown): never => { const ds = toDiags(e); const x = ds.find(q => q.severity === 'error') ?? ds[0]; throw new TranError(x ? `${x.message}${x.fix ? ' ' + x.fix : ''}` : String(e)); };
  let r: any;
  // tranArrays hands every signal over as typed arrays. `tran` (an older pkg) goes through one JSON text, which a long
  // run of a large circuit outgrows (some 25 million values): it then came back null and the run failed with "Cannot
  // read properties of null (reading 't')" (B2)
  try { r = typeof m.tranArrays === 'function' ? m.tranArrays(json, job.stop, job.maxStep, progress) : m.tran(json, job.stop, job.maxStep, progress); } catch (e) { fail(e); }
  if (!r || !r.t || !Array.isArray(r.series)) throw new TranError(TOO_BIG);
  const f64 = (v: ArrayLike<number>) => (v instanceof Float64Array ? v : Float64Array.from(v));
  const tt = f64(r.t as ArrayLike<number>);
  const i0 = job.start > 0 ? tt.findIndex(x => x + 1e-15 >= job.start) : 0;
  const from = i0 < 0 ? tt.length : i0;
  const t = tt.slice(from);
  const all = (r.series as { name: string; unit: string; values: ArrayLike<number> }[]).map(s => ({ name: s.name, unit: s.unit, values: from > 0 ? f64(s.values).slice(from) : f64(s.values) }));
  const byName = new Map(all.map(s => [s.name, s.values]));
  const find = (name: string) => name.endsWith('.') ? all.find(s => s.name.startsWith(name))?.values : byName.get(name);
  const allNames = all.map(s => s.name);
  return { t, all, diags: r.diags, series: probes.map(p => ({ name: p.label, unit: probeUnit(p, job.doc), values: probeFromSeries(p, job.doc, map, find, t.length, allNames) ?? new Float64Array(t.length).fill(NaN) })) };
}

/** Runs a transient on a copy of the document. `tick` is called about every 30 ms with the progress (0..1); when it
 *  returns a promise the run waits for it (the UI-thread fallback yields there). Throws TranError with the engine's message. */
export async function runTran(job: TranJob, tick?: (progress: number) => void | Promise<unknown>): Promise<TranOut> {
  const { stop, maxStep, start, extra, only } = job;
  if (!(maxStep > 0)) throw new TranError('The maximum step must be greater than zero (for example 1u).');
  if (!(stop > 0)) throw new TranError('"Simulate for" must be greater than zero (for example 200m).');
  if (!(start < stop)) throw new TranError('"Start saving at" must be earlier than the stop time, or nothing is kept.');
  const m = await wasmAnalysis();
  if (m) return rustTran(m, job, tick);
  const d: BscDoc = structuredClone(job.doc);
  d.sim = { ...d.sim, dt: Math.min(d.sim.dt && d.sim.dt > 0 ? d.sim.dt : 20e-6, maxStep) };
  const { JsEngine } = await import('@/engine/js/JsEngine'); // fallback only: loaded when WASM is not there
  const eng = new JsEngine();
  const ld = eng.load(d);
  const errs = ld.filter(x => x.severity === 'error');
  if (errs.length || !eng.runnable()) throw new TranError(errs[0]?.message ?? 'The circuit cannot be simulated. See Diagnostics.');
  // a part the JS engine has no model for is left open: the waveforms would be silently wrong
  const open = ld.find(x => x.code === 'E_MODEL' && /has no model/.test(x.message));
  if (open) throw new TranError(`${open.message.replace(/, (it is|they are) left open\.?$/, '')}, so this transient would be wrong. The WASM engine is not loaded (ui/src/engine/wasm/pkg missing or out of date). Rebuild it with scripts/build-wasm.ps1.`);
  const probes = plotted(d, extra, only);
  const steps = Math.ceil((stop - start) / eng.dt()) + 2;
  // the sample buffers hold at most 4 M points; running on past that would only burn time with nothing recorded
  if (steps > 4_000_000) throw new TranError(`This run needs ${steps.toLocaleString('en-US')} steps of ${eng.dt().toPrecision(3)} s (the limit is 4,000,000). Shorten "Simulate for" or raise the maximum step.`);
  const n = Math.min(4_000_000, steps);
  const t = new Float64Array(n);
  const vals = probes.map(() => new Float64Array(n));
  let k = 0;
  const rec = () => { const f = eng.frame(); if (f.t + 1e-15 < start || k >= n) return; t[k] = f.t; probes.forEach((p, j) => { vals[j][k] = probeValue(p, f, d); }); k++; };
  rec();
  let last = performance.now();
  while (eng.frame().t < stop - eng.dt() * 0.5) {
    const rep = eng.advance(eng.dt(), 50);
    const bad = rep.diags.find(x => x.severity === 'error');
    if (bad) throw new TranError(bad.message);
    if (rep.halted) throw new TranError('The engine halted. See Diagnostics.');
    rec();
    if (tick && performance.now() - last > 30) { const w = tick(eng.frame().t / stop); if (w) await w; last = performance.now(); }
  }
  return { t: t.slice(0, k), series: probes.map((p, j) => ({ name: p.label, unit: probeUnit(p, d), values: vals[j].slice(0, k) })) };
}
