// WasmEngine: adapter over the Rust engine compiled with wasm-bindgen (crates/bs-wasm -> ui/src/engine/wasm/pkg,
// built by scripts/build-wasm.ps1 with --target web). API (AG2, crates/bs-wasm/src/lib.rs):
//   new Engine(json)            throws EngineError { message, diags }
//   advance(simSec, maxSteps)   -> { steps, rejected, t, advanced, budget_hit, wall_ms, diags, stopped }
//   frame()                     -> { t, dt, iters, nodeV, pinI (per part), pinIFlat, pinOffsets, power, state, netOfPoint }
//   netOfPoint()                -> { "x,y": net }   (changes only on edit)
//   partIds()                   -> engine part order (order of pinOffsets)
//   setParam(id, key, number)   throws EngineError;  edit(json) throws EngineError;  diags() -> Diag[]
// Every error becomes a Diag with the exact engine message; nothing is swallowed.
import { bypassOf } from '../editor/bypass';
import type { AdvanceReport, BscDoc, Diag, Frame, LiveEngine, Pt } from './types';
import type { DbgCmd, DbgState } from './mcuDebugTypes';

// import.meta.glob returns {} when the pkg folder does not exist, so the build never breaks.
const PKG = import.meta.glob('./wasm/pkg/*.js');
const entryKey = () => Object.keys(PKG).find(k => !k.endsWith('_bg.js') && !k.endsWith('.d.js'));

/** A sampler entry with this bit reads a part's readout (bs-engine types.rs READOUT_ENTRY): index | bit | slot << 24. */
export const READOUT_ENTRY = 1 << 23;

export function wasmAvailable(): boolean { return !!entryKey(); }

function engDiag(message: string, code = 'E_ENGINE', time: number | null = null): Diag {
  return { severity: 'error', code, message, fix: 'See the message; report it if it looks like an engine bug.', parts: [], at: [], time, source: 'wasm' };
}

export function asDiag(x: any): Diag {
  const sev = String(x?.severity || 'error').toLowerCase() === 'warning' ? 'warning' : 'error';
  return {
    severity: sev, code: String(x?.code || 'E_ENGINE'), message: String(x?.message ?? x?.msg ?? JSON.stringify(x)), fix: String(x?.fix || ''),
    parts: Array.isArray(x?.parts) ? x.parts.map(String) : [], at: Array.isArray(x?.at) ? (x.at as Pt[]) : [],
    time: typeof x?.time === 'number' ? x.time : null, source: 'wasm',
  };
}

/** Turn a thrown value (EngineError with .diags, Error, JSON string, Diag object/array) into Diags. */
export function toDiags(e: unknown): Diag[] {
  const anyE = e as any;
  if (anyE && Array.isArray(anyE.diags) && anyE.diags.length) return anyE.diags.map(asDiag);
  let v: any = e;
  if (v instanceof Error) v = v.message;
  if (typeof v === 'string') {
    const s = v.trim();
    if (s.startsWith('[') || s.startsWith('{')) { try { v = JSON.parse(s); } catch { return [engDiag(s)]; } } else return [engDiag(s)];
  }
  if (Array.isArray(v)) return v.map(asDiag);
  if (v && typeof v === 'object') {
    if (Array.isArray(v.diags)) return v.diags.map(asDiag);
    if (v.code || v.message) return [asDiag(v)];
  }
  return [engDiag(String(e))];
}

/** Engine capability list from the WASM pkg: type -> variants with real physics ([] = every variant). null until loaded / when the pkg has no capabilities(). */
export let engineCaps: Record<string, string[]> | null = null;
const capsCbs = new Set<(c: Record<string, string[]>) => void>();
export function onEngineCaps(cb: (c: Record<string, string[]>) => void): () => void { if (engineCaps) cb(engineCaps); capsCbs.add(cb); return () => capsCbs.delete(cb); }
/** True when the engine simulates this type / variant (true while the capability list is unknown). */
export function engineSimulates(type: string, variant?: string): boolean {
  if (!engineCaps) return true;
  const vs = engineCaps[type];
  if (!vs) return false;
  return !vs.length || !variant || variant === 'default' || vs.includes(variant);
}

/** Parts named by load errors that say the engine has no model for their type / variant (symbol-only parts). */
const UNSUPPORTED = /does not (support|simulate)|is unknown|not supported|no (simulation )?model for (type|variant)/i;
function unsupportedParts(doc: BscDoc, diags: Diag[]): Map<string, string> {
  const out = new Map<string, string>();
  const ids = new Set(doc.parts.map(p => p.id));
  for (const d of diags) {
    if (d.severity !== 'error' || !/^E_(MODEL|PARAM)$/.test(d.code) || !UNSUPPORTED.test(d.message)) continue;
    const named = d.parts.length ? d.parts : [/^(?:WASM engine: )?([A-Za-z_][\w.]*)\b/.exec(d.message)?.[1] ?? ''];
    for (const id of named) if (ids.has(id)) out.set(id, d.message);
  }
  return out;
}

let modPromise: Promise<any> | null = null;
let loadedMod: any = null;
const probeCache = new Map<string, boolean>();
/** Does the loaded WASM engine simulate this part? Loads a one-part circuit and checks for an "unsupported type /
 *  variant" error (the capability list does not name every type yet). null while the engine is not loaded. */
export function probeSimulates(type: string, variant: string | undefined, pins: Pt[], p: Record<string, unknown> = {}): boolean | null {
  const k = type + '|' + (variant ?? '');
  const c = probeCache.get(k);
  if (c !== undefined) return c;
  if (!loadedMod) return null;
  if (engineCaps && engineCaps[type] && engineSimulates(type, variant)) { probeCache.set(k, true); return true; }
  const doc = { bsc: 1, name: 'probe', sim: { dt: 1e-6, speed: 1e-3, vRange: 10 }, parts: [{ id: 'X1', type, ...(variant ? { variant } : {}), pins, p }, { id: 'GND1', type: 'gnd', pins: [pins[0] ?? [0, 0]] }], wires: [], labels: [], probes: [] };
  let ok = true;
  try { const e = new loadedMod.Engine(JSON.stringify(doc)); try { e.free?.(); } catch { /* freed */ } }
  catch (err) { ok = !toDiags(err).some(d => d.severity === 'error' && /^E_(MODEL|PARAM)$/.test(d.code) && UNSUPPORTED.test(d.message)); }
  probeCache.set(k, ok);
  return ok;
}
/** Why the engine refuses `value` for this key of this part (its parameter ranges, bs-engine params.rs), in the engine's
 *  words ("allowed > 0"), so a field can refuse it instead of the whole circuit stopping on an error; null when it
 *  takes it, and while the engine is not loaded. */
export function paramRefusal(part: { type: string; variant?: string; pins?: Pt[]; p?: Record<string, unknown> }, key: string, value: number): string | null {
  if (typeof loadedMod?.validate !== 'function') return null;
  const doc = { bsc: 1, name: 'probe', sim: { dt: 1e-6, speed: 1e-3, vRange: 10 }, parts: [{ id: 'X1', type: part.type, ...(part.variant ? { variant: part.variant } : {}), pins: part.pins ?? [], p: { ...part.p, [key]: value } }], wires: [], labels: [], probes: [] };
  try {
    const ds = loadedMod.validate(JSON.stringify(doc));
    const d = (Array.isArray(ds) ? ds.map(asDiag) : []).find((x: Diag) => x.code === 'E_PARAM' && x.message.includes(` parameter ${key} = `));
    // "... is out of range. Allowed values: > 0." -> "allowed > 0"
    const m = d ? /allowed(?: values:)? (.*?)\.?$/i.exec(d.message) : null;
    return d ? (m ? `allowed ${m[1]}` : d.message) : null;
  } catch { return null; }
}

export async function loadWasmModule(): Promise<any> {
  if (!modPromise) {
    const key = entryKey();
    if (!key) throw new Error('WASM package not found in ui/src/engine/wasm/pkg');
    modPromise = (async () => {
      const m: any = await PKG[key]();
      // the single-file export carries the engine inside the page: __bsWasm hands over its bytes (src/viewer/single.ts)
      if (typeof m.default === 'function') { const own = (globalThis as { __bsWasm?: () => Promise<Uint8Array> }).__bsWasm?.(); await (own ? m.default({ module_or_path: own }) : m.default()); }
      if (typeof m.Engine !== 'function') throw new Error(`WASM package ${key} has no Engine class`);
      loadedMod = m;
      if (typeof m.capabilities === 'function') {
        try { const c = m.capabilities(); engineCaps = c instanceof Map ? Object.fromEntries(c) : { ...c }; for (const cb of capsCbs) cb(engineCaps!); } catch { /* older pkg */ }
      }
      return m;
    })();
    modPromise.catch(e => { modPromise = null; loadFailure = String((e as any)?.message ?? e); for (const cb of failCbs) cb(loadFailure); });
  }
  return modPromise;
}

let loadFailure: string | null = null;
const failCbs = new Set<(why: string) => void>();
/** Call `cb` now (when a load already failed) and whenever the WASM engine fails to load. Returns the unsubscribe. */
export function onWasmLoadFailure(cb: (why: string) => void): () => void { if (loadFailure) cb(loadFailure); failCbs.add(cb); return () => { failCbs.delete(cb); }; }
/** Why the WASM engine did not load (null: it loaded, or no load was tried yet). */
export function wasmLoadFailure(): string | null { return loadFailure; }

/** The message for an analysis that has no built-in JavaScript path (AC, DC sweep, noise, pole-zero, loop gain, tolerance,
 *  parameter steps of a sweep) when the WASM engine did not load: the live view and the operating point still run (OR2 A6). */
export function noWasmMessage(what: string, cause?: unknown): string {
  const why = cause !== undefined ? String((cause as any)?.message ?? cause) : loadFailure;
  return `${what} needs the WASM engine, which did not load${why ? ` (${why})` : ''}. The live view and the operating point still run on the built-in JavaScript engine. Reload the page, or rebuild ui/src/engine/wasm/pkg (scripts/build-wasm.ps1).`;
}

/** Load the WASM engine for an analysis that needs it; when it cannot load, throw the honest message instead of the raw load error. */
export async function needWasm(what: string): Promise<any> {
  try { return await loadWasmModule(); } catch (e) { throw new Error(noWasmMessage(what, e)); }
}

/** What the native engine's own run did since the last pull (WasmEngine.autoPull). */
export type AutoReport = AdvanceReport & { lag: boolean; on: boolean; snapSim: number; snaps: { n: number; nv: number; np: number; data: Float64Array; offs: Float64Array }; trows: Float64Array };

export class WasmEngine implements LiveEngine {
  readonly name = 'wasm';
  private eng: any = null;
  private _frame: Frame = { t: 0, nodeV: [], pinI: [], netOfPoint: new Map() };
  private _dt = 1e-6;
  private ok = false;
  private doc: BscDoc | null = null;
  private net = new Map<string, number>();
  /** doc part index -> engine part index (-1 when the engine has no such part) */
  private map: number[] = [];
  private zero: number[][] = [];
  iters = 0;
  private usPerStep = 20;
  /** Lazy mode (the live worker): advance() does not rebuild the JS frame; frame() does when it is stale. */
  lazy = false;
  private stale = false;
  private tNow = 0;

  constructor(private mod: any) {}

  load(doc: BscDoc): Diag[] {
    this.dispose();
    return this.create(doc);
  }

  /** Parts the engine cannot simulate (id -> engine message): left out of the engine, drawn as symbols with no current. */
  private symbolOnly = new Map<string, string>();
  private engineDoc(doc: BscDoc): BscDoc {
    return this.symbolOnly.size ? { ...doc, parts: doc.parts.filter(p => !this.symbolOnly.has(p.id)) } : doc;
  }
  private symbolOnlyDiags(doc: BscDoc): Diag[] {
    const out: Diag[] = [];
    for (const [id, why] of this.symbolOnly) {
      const p = doc.parts.find(x => x.id === id);
      if (!p) continue;
      out.push({ severity: 'warning', code: 'W_SYMBOL_ONLY', source: 'wasm', parts: [id], at: [], time: null,
        message: `${id} (${p.type}${p.variant ? ' ' + p.variant : ''}) is symbol only: the engine has no simulation model for it yet, so it is left unconnected and the rest of the circuit runs. Engine: ${why.replace(/^WASM engine: /, '')}`,
        fix: `Replace ${id} with a simulated part for live results, or keep it for the drawing only.` });
    }
    return out;
  }
  /** Run fn on the engine doc; when it fails only because of unsupported parts, leave those out and retry. */
  private withSymbolOnly(doc: BscDoc, fn: (d: BscDoc) => void): Diag[] | null {
    for (const id of [...this.symbolOnly.keys()]) if (!doc.parts.some(p => p.id === id)) this.symbolOnly.delete(id);
    for (let round = 0; round < 8; round++) {
      try { fn(this.engineDoc(doc)); return null; } catch (e) {
        const ds = toDiags(e);
        const bad = unsupportedParts(doc, ds);
        const fresh = [...bad.keys()].filter(id => !this.symbolOnly.has(id));
        if (!fresh.length || ds.some(d => d.severity === 'error' && !d.parts.some(id => bad.has(id)) && !UNSUPPORTED.test(d.message))) return ds;
        for (const id of fresh) this.symbolOnly.set(id, bad.get(id)!);
      }
    }
    return [engDiag('The WASM engine could not load the circuit after leaving out the parts it does not simulate.')];
  }

  private create(doc: BscDoc): Diag[] {
    this.doc = doc;
    this._dt = doc.sim?.dt || 1e-6;
    this.symbolOnly = new Map();
    const err = this.withSymbolOnly(doc, d => { this.eng = new this.mod.Engine(JSON.stringify(d)); });
    if (err) {
      this.eng = null;
      this.ok = false;
      this._frame = { t: 0, nodeV: [], pinI: doc.parts.map(p => p.pins.map(() => 0)), netOfPoint: new Map() };
      return err;
    }
    const d = [...this.readDiags(), ...this.symbolOnlyDiags(doc)];
    this.ok = !d.some(x => x.severity === 'error');
    this.remap();
    this.pull();
    return d;
  }

  private readDiags(): Diag[] {
    if (!this.eng) return [];
    try { const r = this.eng.diags(); return Array.isArray(r) ? r.map(asDiag) : []; } catch (e) { return toDiags(e); }
  }

  private remap() {
    const d = this.doc!;
    this.net = new Map();
    const nop = this.eng.netOfPoint();
    if (nop instanceof Map) for (const [k, v] of nop) this.net.set(String(k), Number(v));
    else if (nop) for (const k of Object.keys(nop)) this.net.set(k.replace(/\s/g, ''), Number(nop[k]));
    let ids: string[] = [];
    try { ids = Array.from(this.eng.partIds() as any[]).map(String); } catch { ids = d.parts.map(p => p.id); }
    const idx = new Map(ids.map((id, i) => [id, i]));
    this.map = d.parts.map(p => idx.get(p.id) ?? -1);
    this.zero = d.parts.map(p => p.pins.map(() => 0));
  }

  /** frame().extra per part (engine part order or keyed by id) -> keyed by part id */
  private mapExtra(x: any): Record<string, Record<string, number>> | undefined {
    if (!x) return undefined;
    if (Array.isArray(x)) {
      const out: Record<string, Record<string, number>> = {};
      const d = this.doc;
      if (d) d.parts.forEach((p, i) => { const k = this.map[i]; if (k >= 0 && x[k]) out[p.id] = { ...x[k] }; });
      return out;
    }
    return JSON.parse(JSON.stringify(x));
  }

  private pull() {
    if (!this.eng) return;
    const f = this.eng.frame();
    if (!f) return;
    const per: ArrayLike<number>[] | null = Array.isArray(f.pinI) ? f.pinI : null;
    const flat: ArrayLike<number> = per ? (f.pinIFlat || []) : (f.pinI || []);
    const off: ArrayLike<number> = f.pinOffsets || [];
    const pinI = this.map.map((k, i) => {
      if (k < 0) return this.zero[i];
      // the engine refills the same arrays every call: keep copies
      if (per) return per[k] ? Float64Array.from(per[k]) : this.zero[i];
      if (off[k] === undefined) return this.zero[i];
      const a = off[k], b = off[k + 1] ?? a;
      return (flat as any).subarray ? (flat as Float64Array).subarray(a, b) : Array.prototype.slice.call(flat, a, b);
    });
    this._frame = { t: f.t ?? 0, nodeV: f.nodeV ? Float64Array.from(f.nodeV) : [], pinI, netOfPoint: this.net, extra: f.extra ? this.mapExtra(f.extra) : undefined };
    if (typeof f.dt === 'number' && f.dt > 0) this._dt = f.dt;
    if (typeof f.iters === 'number') this.iters = f.iters;
    this.tNow = this._frame.t;
    this.stale = false;
  }

  /** Doc part indexes -> engine part indexes for sample() (0xFFFFFFFF where the engine has no such part). Each entry
   *  may carry a pin in its top 8 bits (`index | pin << 24`: the current into that pin), kept in the result. */
  engineParts(parts: ArrayLike<number>): Uint32Array {
    const out = new Uint32Array(parts.length);
    for (let k = 0; k < parts.length; k++) { const q = parts[k] >>> 0, e = this.map[q & 0xFFFFFF]; out[k] = e === undefined || e < 0 ? 0xFFFFFFFF : (e | ((q >>> 24) << 24)) >>> 0; }
    return out;
  }
  /** Sampler entries for part readouts (SamplerSpec.ro: doc part index and readout key): the engine part index with
   *  READOUT_ENTRY and the key's place among the part's readouts in the top 8 bits (bs-engine types.rs READOUT_ENTRY;
   *  the slot is the order of the frame's extra[id], the engine's readout order); 0xFFFFFFFF when there is no such one. */
  readoutEntries(ro: ReadonlyArray<{ part: number; key: string }>): Uint32Array {
    const out = new Uint32Array(ro.length);
    const ex = ro.length ? this.frame().extra : undefined;
    for (let k = 0; k < ro.length; k++) {
      const { part, key } = ro[k], e = this.map[part], id = this.doc?.parts[part]?.id;
      const slot = id && ex?.[id] ? Object.keys(ex[id]).indexOf(key) : -1;
      out[k] = e === undefined || e < 0 || slot < 0 || slot > 255 || e >= READOUT_ENTRY ? 0xFFFFFFFF : (e | READOUT_ENTRY | (slot << 24)) >>> 0;
    }
    return out;
  }
  /** The engine takes scope rows itself, every step (a pkg older than Engine.setSampler does not). */
  canSample() { return !!this.eng && typeof this.eng.setSampler === 'function'; }
  setSampler(nets: Int32Array, eparts: Uint32Array, bin: number) { this.eng?.setSampler?.(nets, eparts, bin); }
  setSamplerBin(bin: number) { this.eng?.setSamplerBin?.(bin); }
  /** The engine thresholds the logic-analyzer nets on every step (a pkg older than Engine.setLogic does not). */
  canLogic() { return !!this.eng && typeof this.eng.setLogic === 'function' && typeof this.eng.takeLogic === 'function'; }
  setLogic(nets: Int32Array, thr: Float64Array) { this.eng?.setLogic?.(nets, thr); }
  /** Logic edges since the last call: [t, channel, level] triples. */
  takeLogic(): Float64Array { const r = this.eng?.takeLogic?.(); return r instanceof Float64Array ? r : Float64Array.from(r ?? []); }
  sampledLen(): number { return this.eng?.sampledLen?.() ?? 0; }
  takeSamples(out: Float64Array): number { return this.eng?.takeSamples?.(out) ?? 0; }
  private sbuf = new Float64Array(1);
  /** One scope sample without building the JS frame: out[off] = t, then V(nets), then I(pin) of `eparts` (`index | pin << 24`)
   *  (from engineParts). Falls back to the full frame on a pkg without Engine.sample. */
  sample(nets: Int32Array, eparts: Uint32Array, out: Float64Array, off: number) {
    const n = 1 + nets.length + eparts.length;
    if (this.eng && typeof this.eng.sample === 'function') {
      if (this.sbuf.length !== n) this.sbuf = new Float64Array(n);
      this.eng.sample(nets, eparts, this.sbuf);
      out.set(this.sbuf, off);
      return;
    }
    const f = this.frame();
    out[off] = f.t;
    for (let k = 0; k < nets.length; k++) out[off + 1 + k] = nets[k] >= 0 ? f.nodeV[nets[k]] : NaN;
    const back = new Map(this.map.map((e, i) => [e, i]));
    for (let k = 0; k < eparts.length; k++) {
      const q = eparts[k];
      // a readout entry (readoutEntries): the part's readout by its place in the frame's extra
      if (q !== 0xFFFFFFFF && q & READOUT_ENTRY) { const i = back.get(q & (READOUT_ENTRY - 1)), id = i !== undefined ? this.doc?.parts[i]?.id : undefined, o = id ? f.extra?.[id] : undefined; const v = o ? Object.values(o)[q >>> 24] : undefined; out[off + 1 + nets.length + k] = typeof v === 'number' ? v : NaN; continue; }
      const i = back.get(q & 0xFFFFFF); const pi = i !== undefined ? f.pinI[i] : undefined; out[off + 1 + nets.length + k] = pi ? pi[q >>> 24] ?? NaN : NaN;
    }
  }
  /** Copy the latest solution in doc part order (pins[pinOff[i] + j] = current into pin j of doc part i) without
   *  building per-part arrays; nodeV comes from alloc(node count). One engine frame() call per UI frame. */
  fillFrame(alloc: (n: number) => Float64Array, pins: Float64Array, pinOff: Int32Array): { t: number; dt: number; iters: number; nodeV: Float64Array; extra: Record<string, Record<string, number>> | null } {
    if (!this.eng) { pins.fill(0); return { t: this.tNow, dt: this._dt, iters: this.iters, nodeV: alloc(0), extra: null }; }
    const f = this.eng.frame();
    const nv: Float64Array | undefined = f?.nodeV;
    const nodeV = alloc(nv ? nv.length : 0);
    if (nv) nodeV.set(nv);
    this.mapPins(f?.pinIFlat, f?.pinOffsets, pins, pinOff);
    if (f && typeof f.dt === 'number' && f.dt > 0) this._dt = f.dt;
    if (f && typeof f.iters === 'number') this.iters = f.iters;
    let extra: Record<string, Record<string, number>> | null = null;
    if (f && f.extra) { const x = this.mapExtra(f.extra); if (x && Object.keys(x).length) extra = x; }
    return { t: f?.t ?? this.tNow, dt: this._dt, iters: this.iters, nodeV, extra };
  }


  /** Engine-order pin currents (flat + offsets) into doc order (pins[pinOff[i] + j], 0 where the engine has none). */
  mapPins(flat: ArrayLike<number> | undefined, off: ArrayLike<number> | undefined, pins: Float64Array, pinOff: Int32Array, base = 0) {
    for (let i = 0; i < this.map.length; i++) {
      const k = this.map[i], a = pinOff[i], b = pinOff[i + 1];
      if (k < 0 || !flat || !off) { pins.fill(0, a, b); continue; }
      const s = off[k], e = off[k + 1] ?? s;
      for (let j = 0; j < b - a; j++) pins[a + j] = s + j < e ? flat[base + s + j] : 0;
    }
  }

  /** The native engine (engine/live/native.ts) runs a whole slice of the live loop in one call. */
  canRunSlice(): boolean { return !!this.eng && typeof this.eng.runSlice === 'function'; }
  /** One slice on the native engine (see native.ts runSlice); the same bookkeeping as advance(). */
  runSlice(o: { acc: number; chunk: number; maxMs: number; snapSim: number; snapHalf: number; maxSnaps: number; frame: boolean; tRows: boolean }): AdvanceReport & { busy: boolean; snapSim: number; snaps: { n: number; nv: number; np: number; data: Float64Array; offs: Float64Array }; trows: Float64Array } {
    const t0 = performance.now(), t1 = this.tNow;
    const out = { steps: 0, simTime: 0, wallMs: 0, diags: [] as Diag[], halted: false, busy: false, snapSim: o.snapSim, snaps: { n: 0, nv: 0, np: 0, data: new Float64Array(0), offs: new Float64Array(0) }, trows: new Float64Array(0) };
    if (!this.eng || !this.ok) { out.halted = true; return out; }
    try {
      const r = this.eng.runSlice(o);
      out.steps = r.steps; this.tNow = r.t; out.busy = r.busy; out.snapSim = r.snapSim; out.snaps = r.snaps; out.trows = r.trows;
      if (Array.isArray(r.diags)) out.diags.push(...r.diags.map(asDiag));
      if (r.stopped) out.halted = true;
    } catch (e) {
      out.diags.push(...toDiags(e));
      out.halted = true;
    }
    this.stale = true;
    if (!this.lazy) try { this.pull(); } catch (e) { out.diags.push(...toDiags(e)); out.halted = true; }
    out.simTime = this.tNow - t1;
    out.wallMs = performance.now() - t0;
    if (out.steps > 0) this.usPerStep = 0.7 * this.usPerStep + 0.3 * ((out.wallMs * 1000) / out.steps);
    if (out.halted || out.diags.some(d => d.severity === 'error')) { out.halted = true; this.ok = false; }
    return out;
  }

  /** The native engine runs the live loop itself (native.ts go / pull): the session steps on its own thread, paced by
   *  the timebase, and the page fetches what it did. */
  canAuto(): boolean { return !!this.eng && typeof this.eng.go === 'function' && typeof this.eng.pullAsync === 'function'; }
  autoGo(o: { speed: number; chunk: number; snapHalf: number; maxSnaps: number; tRows: boolean; snapSim: number }) { this.eng.go(o); }
  /** What the run did since the last pull (waiting for the answer; `stop` ends the run). */
  autoPull(stop: boolean): AutoReport {
    const t1 = this.tNow;
    try { return this.autoReport(this.eng.pull(stop), t1); } catch (e) { return this.autoFailed(e); }
  }
  /** The same without waiting. */
  autoPullAsync(): Promise<AutoReport> {
    const t1 = this.tNow;
    return (this.eng.pullAsync() as Promise<any>).then(r => this.autoReport(r, t1), e => this.autoFailed(e));
  }
  private autoReport(r: any, t1: number): AutoReport {
    const out: AutoReport = { steps: r.steps, simTime: 0, wallMs: r.wallMs, diags: Array.isArray(r.diags) ? r.diags.map(asDiag) : [], halted: !!r.stopped, lag: r.lag, on: r.on, snapSim: r.snapSim, snaps: r.snaps, trows: r.trows };
    this.tNow = r.t;
    this.stale = true;
    if (!this.lazy) try { this.pull(); } catch (e) { out.diags.push(...toDiags(e)); out.halted = true; }
    out.simTime = this.tNow - t1;
    if (out.steps > 0 && out.wallMs > 0) this.usPerStep = 0.7 * this.usPerStep + 0.3 * ((out.wallMs * 1000) / out.steps);
    if (out.halted || out.diags.some(d => d.severity === 'error')) { out.halted = true; this.ok = false; }
    return out;
  }
  private autoFailed(e: unknown): AutoReport {
    this.ok = false;
    return { steps: 0, simTime: 0, wallMs: 0, diags: toDiags(e), halted: true, lag: false, on: false, snapSim: 0, snaps: { n: 0, nv: 0, np: 0, data: new Float64Array(0), offs: new Float64Array(0) }, trows: new Float64Array(0) };
  }

  /** Advance with a budget of engine steps, not wall time (the paused Step, the refresh after a paused edit): the same
   *  steps on every engine and machine. */
  advanceSteps(simSec: number, maxSteps: number): AdvanceReport { return this.advance(simSec, 0, Math.max(1, Math.floor(maxSteps))); }

  advance(simSec: number, maxMs: number, steps?: number): AdvanceReport {
    const rep: AdvanceReport = { steps: 0, simTime: 0, wallMs: 0, diags: [] };
    if (!this.eng || !this.ok) { rep.halted = true; return rep; }
    const t0 = performance.now(), t1 = this.tNow;
    // the engine takes a step budget: derive it from the measured cost per step
    const maxSteps = steps ?? Math.max(1, Math.floor((maxMs * 1000) / Math.max(0.2, this.usPerStep)));
    try {
      const r = this.eng.advance(simSec, maxSteps);
      if (r && typeof r === 'object') {
        if (typeof r.steps === 'number') rep.steps = r.steps;
        if (typeof r.t === 'number') this.tNow = r.t;
        if (Array.isArray(r.diags)) rep.diags.push(...r.diags.map(asDiag));
        if (r.stopped) rep.halted = true;
      }
    } catch (e) {
      rep.diags.push(...toDiags(e));
      rep.halted = true;
    }
    if (this.lazy) this.stale = true;
    else try { this.pull(); } catch (e) { rep.diags.push(...toDiags(e)); rep.halted = true; }
    rep.simTime = this.tNow - t1;
    rep.wallMs = performance.now() - t0;
    if (rep.steps > 0) this.usPerStep = 0.7 * this.usPerStep + 0.3 * ((rep.wallMs * 1000) / rep.steps);
    if (rep.halted || rep.diags.some(d => d.severity === 'error')) { rep.halted = true; this.ok = false; }
    return rep;
  }

  frame(): Frame { if (this.stale) { try { this.pull(); } catch { this.stale = false; } } return this._frame; }

  setParam(id: string, key: string, value: unknown): Diag | null {
    // no engine because the circuit failed to load (a loop of voltage sources, no ground): the load already said why, and the
    // next load takes the new value from the document. A "not loaded" row per edit used to pile up in Diagnostics.
    if (!this.eng || !this.doc) return null;
    this.doc = { ...this.doc, parts: this.doc.parts.map(p => (p.id === id ? (key === 'variant' ? { ...p, variant: String(value) } : { ...p, p: { ...(p.p || {}), [key]: value } }) : p)) };
    let num: number | null = null;
    if (typeof value === 'number') num = value;
    else if (typeof value === 'boolean') num = value ? 1 : 0;
    if (num === null || key === 'variant') {
      // non-numeric (model name, colour, kind, code): re-load through edit, state kept where nets survive
      const d = this.edit(this.doc);
      return d.find(x => x.severity === 'error') || null;
    }
    // a bypassed part is not in the engine: the value waits in the document until the part is back (editor/bypass.ts)
    if (this.symbolOnly.has(id) || bypassOf(this.doc.parts.find(p => p.id === id))) return null;
    try { this.eng.setParam(id, key, num); return null; } catch (e) { return toDiags(e)[0]; }
  }

  /** A slider dragged while running: the number moves there linearly over the simulated time since the drag's previous
   *  value (Live::ramp_param) instead of jumping. An engine build without it sets the value outright. */
  rampParam(id: string, key: string, value: number, firstSpan: number, maxSpan: number): Diag | null {
    if (!this.eng || !this.doc || typeof this.eng.rampParam !== 'function' || this.symbolOnly.has(id) || key === 'variant' || bypassOf(this.doc.parts.find(p => p.id === id))) return this.setParam(id, key, value);
    this.doc = { ...this.doc, parts: this.doc.parts.map(p => (p.id === id ? { ...p, p: { ...(p.p || {}), [key]: value } } : p)) };
    try { this.eng.rampParam(id, key, value, firstSpan, maxSpan); return null; } catch (e) { return toDiags(e)[0]; }
  }

  sendText(id: string, text: string): Diag | null {
    if (!this.eng) return engDiag('The WASM engine is not loaded.');
    if (typeof this.eng.sendText !== 'function') return engDiag('This WASM build cannot send Console text. Rebuild it (scripts/build-wasm.sh).');
    try { this.eng.sendText(id, text); return null; } catch (e) { return toDiags(e)[0]; }
  }

  edit(doc: BscDoc): Diag[] {
    if (!this.eng) return this.create(doc);
    this.doc = doc;
    const err = this.withSymbolOnly(doc, d => { this.eng.edit(JSON.stringify(d)); });
    if (err) { this.ok = false; return err; }
    const d = [...this.readDiags(), ...this.symbolOnlyDiags(doc)];
    this.ok = !d.some(x => x.severity === 'error');
    this.remap();
    this.pull();
    return d;
  }

  digitalChannels(): { name: string; width: number; part: string }[] {
    if (!this.eng || typeof this.eng.digitalChannels !== 'function') return [];
    try { const r = this.eng.digitalChannels(); return Array.isArray(r) ? r.map((c: any) => ({ name: String(c.name), width: Number(c.width) || 1, part: String(c.part ?? '') })) : []; } catch { return []; }
  }
  takeDigital(): { t: ArrayLike<number>; ch: ArrayLike<number>; value: ArrayLike<number> } {
    if (!this.eng || typeof this.eng.takeDigital !== 'function') return { t: [], ch: [], value: [] };
    const r = this.eng.takeDigital();
    return r && r.t ? r : { t: [], ch: [], value: [] };
  }
  /** Console lines (ctrl log() / print) since the last call, drained. [] when the pkg has no takeLogs. */
  takeLogs(): { t: number; part: string; text: string }[] {
    if (!this.eng || typeof this.eng.takeLogs !== 'function') return [];
    const r = this.eng.takeLogs();
    return Array.isArray(r) ? r.map((x: any) => ({ t: Number(x.t), part: String(x.part ?? ''), text: String(x.text ?? '') })) : [];
  }
  /** The MCU debugger (Live::debug, engine/mcuDebugCore.ts): a command for one MCU and its state. Throws EngineError. */
  debug(id: string, cmd: DbgCmd): DbgState {
    if (!this.eng || typeof this.eng.debug !== 'function') throw new Error('This WASM build has no MCU debugger. Rebuild it (scripts/build-wasm.sh).');
    const r = this.eng.debug(id, JSON.stringify(cmd)) as DbgState;
    // a resumed program may have changed a pin: the frame is refilled
    if (cmd.op !== 'state') { if (this.lazy) this.stale = true; else this.pull(); }
    return r;
  }
  /** The MCU whose program holds the circuit, or "". */
  debugHalted(): string { return this.eng && typeof this.eng.debugHalted === 'function' ? String(this.eng.debugHalted()) : ''; }
  hasDebug() { return !!this.eng && typeof this.eng.debug === 'function'; }
  /** True when the loaded pkg exports the digital channel API. */
  hasDigital() { return !!this.eng && typeof this.eng.digitalChannels === 'function' && typeof this.eng.takeDigital === 'function'; }
  dt() { return this._dt; }
  /** Live max step (older pkg builds without setDt keep the circuit's dt). */
  setDt(dt: number) { if (dt > 0 && this.eng && typeof this.eng.setDt === 'function') this.eng.setDt(dt); }
  runnable() { return this.ok; }
  dispose() { try { this.eng?.free?.(); } catch { /* already freed */ } this.eng = null; }
}

/** Parts a netlist leaves out: the export writes a comment for each ("* X1 (subckt) on N1 N2: approximate-class model, not exported"). */
export function notExported(text: string): string[] {
  return [...text.matchAll(/^\* (\S+) \([^)]*\)[^:\n]*: approximate-class model, not exported$/gm)].map(m => m[1]);
}

/** ngspice netlist of a circuit through the WASM engine's exportSpice (File → Export SPICE netlist). Parts the engine
 *  does not simulate are left out and listed in a comment at the top. Throws Diag[] (as an Error with .diags) on failure. */
export async function exportSpiceNetlist(doc: BscDoc): Promise<{ text: string; left: string[] }> {
  const m = await loadWasmModule();
  if (typeof m.exportSpice !== 'function') throw Object.assign(new Error('This WASM engine build has no exportSpice. Rebuild ui/src/engine/wasm/pkg (scripts/ensure-wasm.mjs).'), { diags: [] });
  const left = new Map<string, string>();
  for (let round = 0; round < 8; round++) {
    const d = left.size ? { ...doc, parts: doc.parts.filter(p => !left.has(p.id)) } : doc;
    try {
      let text = String(m.exportSpice(JSON.stringify(d)));
      const names = [...left.keys()].map(id => { const p = doc.parts.find(x => x.id === id)!; return `${id} (${p.type}${p.variant ? ' ' + p.variant : ''})`; });
      if (names.length) {
        const nl = text.indexOf('\n');
        const note = `* Left out (symbol only, no simulation model): ${names.join(', ')}\n`;
        text = nl >= 0 ? text.slice(0, nl + 1) + note + text.slice(nl + 1) : note + text;
      }
      return { text, left: names };
    } catch (e) {
      const ds = toDiags(e);
      const bad = unsupportedParts(doc, ds);
      const fresh = [...bad.keys()].filter(id => !left.has(id));
      if (!fresh.length) throw Object.assign(new Error(ds.map(x => x.message).join(' ')), { diags: ds });
      for (const id of fresh) left.set(id, bad.get(id)!);
    }
  }
  throw Object.assign(new Error('Netlist export failed after leaving out the parts the engine does not simulate.'), { diags: [] });
}

/** What a Faust program of the circuit can take (File → Export Faust): its possible inputs and outputs, `default` on
 *  the ones the export takes when none is named, the controls (`live` on those the dk program turns into sliders),
 *  the nonlinear parts, and the method taken when none is named. */
export interface FaustPort { name: string; why: string; default: boolean }
export interface FaustControl { part: string; key: string; value: number; min: number; max: number; log: boolean; kind: string; taper?: string; live: boolean }
export interface FaustInterface { inputs: FaustPort[]; outputs: FaustPort[]; controls: FaustControl[]; linearized: string[]; ports: string[]; opamps: string[]; method: 'sos' | 'dk' }
export interface FaustOptions { source?: string[]; outputs?: string[]; method?: 'auto' | 'sos' | 'dk' | 'wdf'; sr?: number[]; controls?: string[] | 'none'; oversample?: number; opamps?: 'linear' | 'rails'; solver?: 'newton' | 'table' | 'omega'; sourceName?: string }
export interface FaustProgram { text: string; method: 'sos' | 'dk' | 'wdf'; notes: Diag[]; controls: string[] }

function faustModule(m: any, fn: 'exportFaust' | 'faustInterface') {
  if (typeof m[fn] !== 'function') throw Object.assign(new Error(`This WASM engine build has no ${fn}. Rebuild ui/src/engine/wasm/pkg (scripts/ensure-wasm.mjs).`), { diags: [] });
  return m[fn] as (...a: string[]) => any;
}

export async function faustInterface(doc: BscDoc): Promise<FaustInterface> {
  const f = faustModule(await loadWasmModule(), 'faustInterface');
  try { return f(JSON.stringify(doc)) as FaustInterface; }
  catch (e) { const ds = toDiags(e); throw Object.assign(new Error(ds.map(x => x.message).join(' ')), { diags: ds }); }
}

/** The Faust program of a circuit (the engine's exportFaust). Throws an Error with .diags when the circuit has no
 *  program (no input source, an option it refuses, a part the dk method does not model). */
export async function exportFaustProgram(doc: BscDoc, opts: FaustOptions): Promise<FaustProgram> {
  const f = faustModule(await loadWasmModule(), 'exportFaust');
  try {
    const r = f(JSON.stringify(doc), JSON.stringify(opts));
    return { text: String(r.text), method: r.method, notes: Array.isArray(r.notes) ? r.notes.map(asDiag) : [], controls: Array.isArray(r.controls) ? r.controls.map(String) : [] };
  } catch (e) { const ds = toDiags(e); throw Object.assign(new Error(ds.map(x => x.message).join(' ')), { diags: ds }); }
}
