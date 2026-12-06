import { uiText, tr } from '@/locales/language';
// Transmission lines in the inspector (tline, tline_diff; DEVICES_EXT.md B16): the fields of the chosen cross
// section, a cross-section picker, copper-weight / AWG shortcuts and the live calculator (Z0 or Zdiff / Zodd /
// Zeven, eps_eff, velocity, delay, R / L / C per metre, loss) from bs-wasm `tlineCalc` as the user types.
import { signal } from '@preact/signals';
import { applyOps } from '@/state/circuit';
import { type Part } from '@/shell/adapters';
import { eng } from '@/shell/format';
import { wasmAvailable, loadWasmModule } from '@/engine/wasm';
import type { ParamDef } from './params';

const P = (key: string, label: string, unit: string, def: number, extra: Partial<ParamDef> = {}): ParamDef => ({ key, label, unit, def, ...extra });
const LEN = (def: number) => P('len', 'Length', 'm', def, { main: true });
const T = P('t', 'Copper thickness', 'm', 35e-6);
const ER = (def: number, label = 'Dielectric εr') => P('er', label, '', def);
const TAND = (def: number) => P('tand', 'Loss tangent', '', def);

/** Fields per type:variant. Defaults equal the engine's (tline_geom::defaults). */
const DEFS: Record<string, ParamDef[]> = {
  'tline:ideal': [LEN(1), P('z0', 'Impedance Z₀', 'Ω', 50), P('vf', 'Velocity factor', '', 0.66), P('td', 'Delay (0 = from length)', 's', 0), P('r', 'Series R per m', 'Ω', 0), P('g', 'Shunt G per m', 'S', 0)],
  'tline:microstrip': [LEN(0.1), P('w', 'Trace width', 'm', 3e-3), P('h', 'Dielectric height', 'm', 1.6e-3), T, ER(4.5), TAND(0.02)],
  'tline:stripline': [LEN(0.1), P('w', 'Trace width', 'm', 0.24e-3), P('h', 'Height to each plane', 'm', 0.3e-3), T, ER(4.2), TAND(0.02)],
  'tline:cpwg': [LEN(0.05), P('w', 'Trace width', 'm', 1e-3), P('s', 'Gap to ground', 'm', 0.2e-3), P('h', 'Dielectric height', 'm', 0.8e-3), T, ER(4.5), TAND(0.02)],
  'tline:wire': [LEN(1), P('d', 'Wire diameter', 'm', 1e-3), P('h', 'Height of centre', 'm', 5e-3), P('ins', 'Insulation', 'm', 0), ER(1, 'Insulation εr'), TAND(0)],
  'tline:pair': [LEN(1), P('d', 'Wire diameter', 'm', 1e-3), P('s', 'Centre spacing', 'm', 6e-3), P('ins', 'Insulation', 'm', 0), ER(1, 'Insulation εr'), TAND(0)],
  'tline:coax': [LEN(1), P('d', 'Inner diameter', 'm', 0.81e-3), P('dout', 'Dielectric diameter', 'm', 2.95e-3), ER(2.25), TAND(2e-4), P('tsh', 'Shield thickness', 'm', 0.15e-3)],
  'tline:twisted': [LEN(1), P('d', 'Wire diameter', 'm', 0.511e-3), P('ins', 'Insulation', 'm', 0.2e-3), ER(2.3, 'Insulation εr'), P('ereff', 'Effective εr (0 = estimate)', '', 2), P('twist', 'Twists per m', '', 30), TAND(2e-4)],
  'tline_diff:microstrip': [LEN(0.1), P('w', 'Trace width', 'm', 0.15e-3), P('s', 'Gap (edge to edge)', 'm', 0.2e-3), P('h', 'Dielectric height', 'm', 0.1e-3), T, ER(4.2), TAND(0.02)],
  'tline_diff:stripline': [LEN(0.1), P('w', 'Trace width', 'm', 0.135e-3), P('s', 'Gap (edge to edge)', 'm', 0.2e-3), P('h', 'Height to each plane', 'm', 0.2e-3), P('t', 'Copper thickness', 'm', 18e-6), ER(4.2), TAND(0.02)],
  'tline_diff:twisted': [LEN(1), P('d', 'Wire diameter', 'm', 0.511e-3), P('ins', 'Insulation', 'm', 0.2e-3), ER(2.3, 'Insulation εr'), P('ereff', 'Effective εr (0 = estimate)', '', 2), P('twist', 'Twists per m', '', 30), P('h', 'Height over ground', 'm', 10e-3), TAND(2e-4)],
  'tline_diff:wires': [LEN(1), P('d', 'Wire diameter', 'm', 0.5e-3), P('s', 'Centre spacing', 'm', 2e-3), P('h', 'Height over ground', 'm', 5e-3), P('ins', 'Insulation', 'm', 0), ER(1, 'Insulation εr')],
  'tline_diff:ideal': [LEN(0.2), P('z0o', 'Odd-mode Z₀', 'Ω', 50), P('z0e', 'Even-mode Z₀', 'Ω', 70), P('vf', 'Velocity factor', '', 0.5), P('r', 'Conductor R per m', 'Ω', 0)],
};
const COMMON: ParamDef[] = [P('floss', 'Loss fit frequency', 'Hz', 100e6), P('nseg', 'Sections (0 = auto)', '', 0), P('rref', 'Reference tie', 'Ω', 1e-3)];

const GEOMS: Record<string, [string, string][]> = {
  tline: [['ideal', 'Ideal line (Z₀, delay)'], ['microstrip', 'PCB trace, microstrip'], ['stripline', 'PCB trace, stripline'], ['cpwg', 'PCB coplanar waveguide'], ['wire', 'Wire over ground'], ['pair', 'Wire pair'], ['coax', 'Coax cable'], ['twisted', 'Twisted pair']],
  tline_diff: [['microstrip', 'PCB pair, microstrip'], ['stripline', 'PCB pair, stripline'], ['twisted', 'Twisted pair over ground'], ['wires', 'Parallel wires over ground'], ['ideal', 'Ideal pair (Zodd, Zeven)']],
};

export const isTline = (type: string) => type === 'tline' || type === 'tline_diff';
const variantOf = (part: Part) => part.variant || (part.type === 'tline_diff' ? 'microstrip' : 'ideal');

/** Inspector fields of a transmission line (all shown: the geometry is what the user types), or null for other types. */
export function tlineDefs(part: Part): ParamDef[] | null {
  if (!isTline(part.type)) return null;
  return [...(DEFS[`${part.type}:${variantOf(part)}`] ?? []), ...COMMON];
}

const mod = signal<any>(null);
let loading = false;
function wasm(): any {
  if (!mod.value && !loading && wasmAvailable()) { loading = true; loadWasmModule().then(m => { mod.value = m; }).catch(() => { loading = false; }); }
  return mod.value;
}

interface Calc {
  ok: boolean; error?: string; z0: number; epsEff: number; vf: number; delayPerM: number; td: number; l: number; c: number;
  rDc: number; rF: number; gF: number; fLoss: number; rTotal: number; lossDb: number; warnings: string[];
  z0e?: number; z0o?: number; zdiff?: number; zcm?: number; epsE?: number; epsO?: number; tdE?: number; tdO?: number;
}

function Row({ k, v }: { k: string; v: string }) {
  return <div class="insp-field tl-row"><span class="insp-lab">{k}</span><span class="tl-val">{v}</span></div>;
}

const num = (x: number, d = 3) => (isFinite(x) ? Number(x.toPrecision(d)).toString() : '–');

/** Cross-section picker (the variant): shown above the fields. */
export function TlineGeo({ part }: { part: Part }) {
  if (!isTline(part.type)) return null;
  const m = wasm();
  const v = variantOf(part);
  const setVariant = (nv: string) => {
    // a new cross section starts from that geometry's defaults (length kept)
    const ops: any[] = [{ op: 'set', id: part.id, key: 'variant', value: nv }];
    const keep = new Set(['len', 'floss', 'nseg', 'rref']);
    for (const k of Object.keys(part.p ?? {})) if (!keep.has(k)) ops.push({ op: 'set', id: part.id, key: k, value: undefined });
    const d = m && typeof m.tlineDefaults === 'function' ? (m.tlineDefaults(part.type, nv) as Record<string, number>) : null;
    if (d) for (const [k, x] of Object.entries(d)) if (k !== 'len') ops.push({ op: 'set', id: part.id, key: k, value: x });
    applyOps(ops);
  };
  const c = calcOf(m, part, v);
  const diff = part.type === 'tline_diff';
  const stat = (lab: string, fig: string) => <div class="stat"><div class="stat-lab">{lab}</div><div class="stat-fig">{fig}</div></div>;
  return (
    <>
      <div class="insp-field tl-geo">
        <label class="insp-lab" for="f-tl-geo">{tr("Cross section")}</label>
        <select id="f-tl-geo" class="input" value={v} onChange={e => setVariant((e.currentTarget as HTMLSelectElement).value)}>
          {GEOMS[part.type].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select>
      </div>
      {c?.ok && (
        <div class="insp-read tl-sum" aria-label={tr("Line summary")}>
          {diff ? stat('Zdiff', eng(c.zdiff ?? NaN, 'Ω')) : stat('Z₀', eng(c.z0, 'Ω'))}
          {diff ? stat('Zcm', eng(c.zcm ?? NaN, 'Ω')) : stat('Delay', eng(c.td, 's'))}
          {diff ? stat('Delay', eng(c.tdO ?? NaN, 's')) : stat('Loss', `${num(c.lossDb, 2)} dB`)}
        </div>
      )}
    </>
  );
}

function calcOf(m: any, part: Part, v: string): Calc | null {
  if (!m || typeof m.tlineCalc !== 'function') return null;
  try { return m.tlineCalc(part.type, v, JSON.stringify(part.p ?? {})) as Calc; } catch { return null; }
}

/** Copper / wire shortcuts and the computed results: shown below the fields. */
export function TlineExtra({ part }: { part: Part }) {
  if (!isTline(part.type)) return null;
  const m = wasm();
  const v = variantOf(part);
  const c = calcOf(m, part, v);
  const set = (key: string, value: number) => applyOps({ op: 'set', id: part.id, key, value }, 'user', { merge: `user|${part.id}.${key}` });
  const fields = new Set((DEFS[`${part.type}:${v}`] ?? []).map(d => d.key));
  const diff = part.type === 'tline_diff';
  return (
    <div class="tl">
      {fields.has('t') && (
        <div class="insp-field">
          <label class="insp-lab" for="f-tl-oz">{tr("Copper weight")}</label>
          <select id="f-tl-oz" class="input" value="" onChange={e => { const oz = Number((e.currentTarget as HTMLSelectElement).value); if (oz > 0) set('t', Number((oz * 34.79e-6).toPrecision(4))); }}>
            <option value="">{uiText("Set from oz")}</option>
            {[0.5, 1, 2, 3].map(oz => <option key={oz} value={oz}>{oz} oz ({Math.round(oz * 34.79)} µm)</option>)}
          </select>
        </div>
      )}
      {fields.has('d') && (
        <div class="insp-field">
          <label class="insp-lab" for="f-tl-awg">{tr("Wire gauge")}</label>
          <select id="f-tl-awg" class="input" value="" onChange={e => { const n = Number((e.currentTarget as HTMLSelectElement).value); if (isFinite(n) && (e.currentTarget as HTMLSelectElement).value) set('d', Number((0.127e-3 * Math.pow(92, (36 - n) / 39)).toPrecision(4))); }}>
            <option value="">{uiText("Set from AWG")}</option>
            {[10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30].map(n => <option key={n} value={n}>AWG {n}</option>)}
          </select>
        </div>
      )}
      {fields.has('d') && (
        <div class="insp-field">
          <label class="insp-lab" for="f-tl-mm2">{tr("Wire size")}</label>
          <select id="f-tl-mm2" class="input" value="" onChange={e => { const a = Number((e.currentTarget as HTMLSelectElement).value); if (a > 0) set('d', Number((2 * Math.sqrt(a * 1e-6 / Math.PI)).toPrecision(4))); }}>
            <option value="">Set from mm²</option>
            {[0.14, 0.25, 0.34, 0.5, 0.75, 1, 1.5, 2.5, 4, 6, 10, 16].map(a => <option key={a} value={a}>{a} mm² (⌀ {(2 * Math.sqrt(a / Math.PI)).toFixed(2)} mm)</option>)}
          </select>
        </div>
      )}
      <div class="tl-res" aria-label={tr("Computed line parameters")}>
        <div class="insp-lab tl-head">{tr("Computed")}</div>
        {!m && <div class="insp-note">{tr("Calculator loads with the engine.")}</div>}
        {c && !c.ok && <div class="insp-note tl-err">{c.error}</div>}
        {c && c.ok && (
          <>
            {diff ? (
              <>
                <Row k="Zdiff (2 Zodd)" v={eng(c.zdiff ?? NaN, 'Ω')} />
                <Row k="Zodd / Zeven" v={`${num(c.z0o ?? NaN)} / ${num(c.z0e ?? NaN)} Ω`} />
                <Row k="Zcm (Zeven / 2)" v={eng(c.zcm ?? NaN, 'Ω')} />
                <Row k="εeff odd / even" v={`${num(c.epsO ?? NaN)} / ${num(c.epsE ?? NaN)}`} />
                <Row k="Delay odd" v={eng(c.tdO ?? NaN, 's')} />
                <Row k="Delay even" v={eng(c.tdE ?? NaN, 's')} />
              </>
            ) : (
              <>
                <Row k="Impedance Z₀" v={eng(c.z0, 'Ω')} />
                <Row k="εeff" v={num(c.epsEff)} />
                <Row k="Velocity factor" v={num(c.vf)} />
                <Row k="Delay per m" v={eng(c.delayPerM, 's')} />
                <Row k="Total delay" v={eng(c.td, 's')} />
                <Row k="L per m" v={eng(c.l, 'H')} />
                <Row k="C per m" v={eng(c.c, 'F')} />
              </>
            )}
            <Row k={diff ? 'R per conductor' : 'R (DC, loop)'} v={eng(c.rTotal, 'Ω')} />
            <Row k={`Loss at ${eng(c.fLoss, 'Hz')}`} v={`${num(c.lossDb, 2)} dB`} />
            {c.warnings.map(w => <div key={w} class="insp-note">{w}</div>)}
          </>
        )}
      </div>
    </div>
  );
}
