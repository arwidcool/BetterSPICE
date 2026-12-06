import { uiText, tr } from '@/locales/language';
// Inspector editor for the function generator sources (vfunc / ifunc): waveform buttons, a live preview drawn from
// the same waveform code the engines use (engine/funcgen.ts), and the fields that apply to the chosen waveform.
import { setParam, type Part } from '@/shell/adapters';
import * as C from '@/state/circuit';
import { eng, engNum, parseEng } from '@/shell/format';
import { EngInput } from '@/shell/EngInput';
import { FUNC_WAVES, FUNC_LEVELS, funcShape, funcWaveOf, type FuncWave } from '@/engine/funcgen';
import { sourceWave, wavePoints, batteryVoc, batCells, batR, BAT_OCV } from '@/engine/sourcewave';
import { CATALOG } from '@/editor';
import { ParamSlider, liveStart, livePush, liveEnd } from './ParamSlider';
import { useState } from 'preact/hooks';
import { ParamInput, ScrubLabel, SliderToggle, sliderShown, ResetBtn, SubHead, NudgeHint } from './ParamInput';
import { differs, groupFields, groupOfKey } from './groups';
import { nudge } from './nudge';
import { hinted } from './paramHints';
import type { ParamDef } from './params';
import { PwlEditor } from './PwlEditor';
import { CurveEditor } from './CurveEditor';
import type { CurveSpec } from './curve';
import { paramRefusal } from '@/engine/wasm';
import { pulseDuty, pulseWidthFor } from '@/engine/duty';

const W = 300, H = 120, PL = 46, PR = 8, PT = 10, PB = 20;

/** Live preview of a source's waveform: the same time function the engines use (engine/sourcewave.ts). */
export function WavePreview({ part }: { part: Part }) {
  const p = { ...(CATALOG[part.type]?.params ?? {}), ...(part.p ?? {}) };
  const w = sourceWave(part.type, part.variant, p);
  if (!w) return null;
  const { pts, span } = wavePoints(w, 500);
  const unit = w.unit;
  let lo = Infinity, hi = -Infinity;
  for (const [, v] of pts) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
  // always show 0 so "from 0" and "centred" read at a glance
  const yLo = Math.min(lo, 0), yHi = Math.max(hi, 0);
  const pad = (yHi - yLo || Math.abs(hi) || 1) * 0.12;
  const y0 = yLo - pad, y1 = yHi + pad;
  const X = (t: number) => PL + (t / span) * (W - PL - PR);
  const Y = (v: number) => PT + (1 - (v - y0) / (y1 - y0)) * (H - PT - PB);
  const d = pts.map(([t, v], k) => `${k ? 'L' : 'M'}${X(t).toFixed(1)} ${Y(v).toFixed(1)}`).join(' ');
  const timed = w.kind !== 'dc';
  return (
    <svg class="fg-prev" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Waveform preview from ${eng(lo, unit)} to ${eng(hi, unit)}${timed ? ` over ${eng(span, 's')}` : ''}`}>
      <rect x={PL} y={PT} width={W - PL - PR} height={H - PT - PB} class="fg-frame" />
      {[1, 2, 3].map(k => <line key={k} x1={X((k * span) / 4)} x2={X((k * span) / 4)} y1={PT} y2={H - PB} class="fg-grid" />)}
      <line x1={PL} x2={W - PR} y1={Y(0)} y2={Y(0)} class="fg-zero" />
      {hi !== lo && <line x1={PL} x2={W - PR} y1={Y(hi)} y2={Y(hi)} class="fg-lvl" />}
      {hi !== lo && <line x1={PL} x2={W - PR} y1={Y(lo)} y2={Y(lo)} class="fg-lvl" />}
      <path d={d} class="fg-wave" />
      <text x={PL - 5} y={Y(hi) + 3} class="fg-t r">{eng(hi, unit)}</text>
      {hi !== lo && Math.abs(Y(lo) - Y(hi)) > 10 && <text x={PL - 5} y={Y(lo) + 3} class="fg-t r">{eng(lo, unit)}</text>}
      {Math.abs(Y(0) - Y(hi)) > 10 && Math.abs(Y(0) - Y(lo)) > 10 && <text x={PL - 5} y={Y(0) + 3} class="fg-t r">0</text>}
      <text x={PL} y={H - 6} class="fg-t">0</text>
      {timed && <text x={X(span / 2)} y={H - 6} class="fg-t c">{eng(span / 2, 's')}</text>}
      <text x={W - PR} y={H - 6} class="fg-t r">{timed ? eng(span, 's') : uiText("time")}</text>
    </svg>
  );
}

/** The value a source's field goes back to: the one the part is placed with (its variant's, else its type's), else `def`. */
function placedDefault(part: Part, k: string, def: number): unknown {
  return CATALOG[part.type]?.variantParams?.[part.variant ?? '']?.[k] ?? CATALOG[part.type]?.params?.[k] ?? def;
}

function Num({ part, k, label, unit, def, scale = 1, main = false }: { part: Part; k: string; label: string; unit: string; def: number; scale?: number; main?: boolean }) {
  const dflt = placedDefault(part, k, def);
  const raw = part.p?.[k] ?? dflt;
  const v = (typeof raw === 'number' ? raw : parseEng(String(raw))) * scale;
  // standard values and refused values are in SI units: only for an unscaled field (duty in % steps by 1 %)
  const d: ParamDef = scale === 1 ? hinted(part.type, { key: k, label, unit, def }) : { key: k, label, unit, def: def * scale, step: 1, limit: { ge: 0, le: 100 } };
  const slider = isFinite(v) && sliderShown(part, k, main);
  const check = (x: number) => paramRefusal(part, k, x / scale);
  const dn = typeof dflt === 'number' ? dflt : parseEng(String(dflt));
  const dfltText = isFinite(dn) ? engNum(Number((dn * scale).toPrecision(6)), unit, 4) : String(dflt);
  const changed = differs(part.p?.[k], dflt);
  return (
    <div class={'insp-field' + (main ? ' main' : '')}>
      <div class="insp-lc">
        <ScrubLabel htmlFor={`fg-${k}`} text={label} def={d} v={v} check={check} onStart={() => liveStart(`${part.id}.${k}`)} onLive={x => livePush(part.id, k, x / scale)} onEnd={liveEnd} />
        {isFinite(v) && !main && <SliderToggle part={part} k={k} label={label} on={slider} />}
        {changed && <ResetBtn label={label} dflt={dfltText} onReset={() => C.applyOps({ op: 'set', id: part.id, key: k, value: dflt }, 'user', { summary: `${label} of ${part.id} back to the default (${dfltText})` })} />}
      </div>
      <ParamInput id={`fg-${k}`} label={label} def={d} value={isFinite(v) ? String(Number(v.toPrecision(6))) : String(def * scale)}
        onChange={x => { if (isFinite(x)) setParam(part.id, k, x / scale); }} check={check} hint={dfltText} />
      {slider && <ParamSlider part={part} k={k} label={label} v={v / scale} unit={unit} scale={scale} def={def} />}
    </div>
  );
}

/** A Levels choice as the generator names its amplitude: the current generator's is Ipp (amperes), not Vpp. */
const levelsLabel = (label: string, current: boolean) => (current ? label.replace(/Vpp/g, 'Ipp') : label);

/** The function generator's DC offset, always there (it was hidden until Levels was set to Custom): typing one switches
 *  Levels to Custom in the same undo step; From 0 and Centred stay as one-click presets that set it. Reset puts the
 *  part's own Levels back. */
function OffsetField({ part, unit, mid, levels, slider }: { part: Part; unit: string; mid: number; levels: string; slider: boolean }) {
  const [editing, setEditing] = useState(false);
  const dfltLevels = String(CATALOG[part.type]?.params?.levels ?? 'from0');
  const dfltName = levelsLabel(FUNC_LEVELS.find(l => l.id === dfltLevels)?.label ?? dfltLevels, part.type === 'ifunc');
  return (
    <div class="insp-field">
      <div class="insp-lc">
        <label class="insp-lab" for="fg-offset">{tr("DC offset (mid level)")}</label>
        <SliderToggle part={part} k="offset" label={tr("DC offset")} on={slider} />
        {levels !== dfltLevels && <ResetBtn label={tr("DC offset")} dflt={`Levels ${dfltName}`} onReset={() => C.applyOps([{ op: 'set', id: part.id, key: 'levels', value: dfltLevels }, { op: 'set', id: part.id, key: 'offset', value: undefined }], 'user', { summary: `${part.id} levels back to ${dfltName}` })} />}
      </div>
      <EngInput id="fg-offset" class="input insp-in" label={tr("DC offset")} unit={unit} value={String(Number(mid.toPrecision(6)))} onEditing={setEditing}
        nudge={(x, dir, keys) => nudge(x, dir, keys)}
        onChange={s => { const x = parseEng(s); if (isFinite(x)) C.applyOps([{ op: 'set', id: part.id, key: 'offset', value: x }, { op: 'set', id: part.id, key: 'levels', value: 'custom' }], 'user', { summary: `${part.id} DC offset ${eng(x, unit)}` }); }} />
      {editing && <NudgeHint dflt={`Levels ${dfltName}`} />}
      {slider && <ParamSlider part={part} k="offset" label={tr("DC offset")} v={mid} unit={unit} def={0} also={{ levels: 'custom' }} />}
    </div>
  );
}

export function FuncGenFields({ part }: { part: Part }) {
  const current = part.type === 'ifunc';
  const p = { ...(CATALOG[part.type]?.params ?? {}), ...(part.p ?? {}) };
  const wave = funcWaveOf(p, part.variant);
  const levels = String(p.levels ?? 'from0');
  const setWave = (w: FuncWave) => {
    // the variant is the waveform (library entries, symbol); an explicit `wave` param would override it, so drop it
    if (part.p?.wave !== undefined) setParam(part.id, 'wave', undefined);
    setParam(part.id, 'variant', w);
  };
  const ppKey = current ? 'ipp' : 'vpp', unit = current ? 'A' : 'V';
  const sh = funcShape(p, part.variant, current);
  const lo = sh.kind === 'sin' ? sh.offset - sh.amp : sh.v1, hi = sh.kind === 'sin' ? sh.offset + sh.amp : sh.v2;
  const mid = (lo + hi) / 2;
  const offsetSlider = isFinite(mid) && sliderShown(part, 'offset', false);
  return (
    <div class="fg">
      <div class="fg-waves" role="radiogroup" aria-label={uiText("Waveform")}>
        {FUNC_WAVES.map(w => <button key={w.id} role="radio" aria-checked={wave === w.id} class={wave === w.id ? 'on' : ''} onClick={() => setWave(w.id)}>{w.label}</button>)}
      </div>
      <WavePreview part={part} />
      <div class="fg-sum">{eng(lo, unit)} … {eng(hi, unit)}{wave === 'square' || wave === 'triangle' ? uiText(" · duty {1} %", Math.round(Number(p.duty ?? 0.5) * 1000) / 10) : ''}</div>
      {/* Timing first: the frequency is the main field, its slider stays at the top */}
      <SubHead title={tr("Timing")} aside={`${eng(Number(p.freq ?? 1e3), 'Hz')}${wave === 'square' ? `, ${Math.round(Number(p.duty ?? 0.5) * 1000) / 10} % duty` : ''}`} />
      <Num part={part} k="freq" label={tr("Frequency")} unit="Hz" def={1e3} main />
      {(wave === 'square' || wave === 'triangle') && <Num part={part} k="duty" label={wave === 'square' ? uiText("Duty cycle (high time)") : uiText("Symmetry (rising part)")} unit="%" def={0.5} scale={100} />}
      <Num part={part} k="phase" label={uiText("Phase")} unit="°" def={0} />
      <Num part={part} k="delay" label={tr("Start delay")} unit="s" def={0} />
      <SubHead title={tr("Levels")} aside={`${eng(lo, unit)} to ${eng(hi, unit)}`} />
      <Num part={part} k={ppKey} label={tr("Amplitude (peak to peak)")} unit={unit} def={current ? 2e-3 : 5} />
      <OffsetField part={part} unit={unit} mid={mid} levels={levels} slider={offsetSlider} />
      <div class="insp-field wide-sel">
        <label class="insp-lab" for="fg-levels">{tr("Levels")}</label>
        <select id="fg-levels" class="input" value={levels} onChange={e => {
          const v = (e.currentTarget as HTMLSelectElement).value;
          // Custom starts from the offset in use, so the waveform does not jump
          if (v === 'custom') C.applyOps([{ op: 'set', id: part.id, key: 'offset', value: mid }, { op: 'set', id: part.id, key: 'levels', value: v }], 'user');
          else setParam(part.id, 'levels', v);
        }}>
          {FUNC_LEVELS.map(l => <option key={l.id} value={l.id}>{levelsLabel(l.label, current)}</option>)}
        </select>
      </div>
      {(wave === 'square' || wave === 'sawtooth') && <SubHead title={tr("Edges")} />}
      {wave === 'square' && <Num part={part} k="rise" label={tr("Rise time")} unit="s" def={1e-9} />}
      {(wave === 'square' || wave === 'sawtooth') && <Num part={part} k="fall" label={tr("Fall time")} unit="s" def={wave === 'sawtooth' ? 1 / Number(p.freq || 1e3) / 1000 : 1e-9} />}
    </div>
  );
}

type Def = [key: string, label: string, unit: string, def: number, scale?: number];
/** the field that gets a slider by default (otherwise the first) */
const MAIN_KEY: Record<string, string> = { vpulse: 'v2', vsquare: 'vhi' };
/** Fields of the other SPICE waveforms of a sine source (`wave` exp | sffm | am): crates/bs-engine/src/devices/sources.rs */
const WAVE_DEFS: Record<string, (cur: boolean) => Def[]> = {
  exp: cur => { const u = cur ? 'A' : 'V'; return [['v1', 'Initial value', u, 0], ['v2', 'Pulsed value', u, cur ? 1e-3 : 5], ['td1', 'Rise delay', 's', 0], ['tau1', 'Rise time constant', 's', 1e-3], ['td2', 'Fall delay', 's', 1e-3], ['tau2', 'Fall time constant', 's', 1e-3]]; },
  sffm: cur => { const u = cur ? 'A' : 'V'; return [['offset', 'DC offset', u, 0], ['amp', 'Amplitude (peak)', u, cur ? 1e-3 : 5], ['freq', 'Carrier frequency', 'Hz', 1e3], ['mdi', 'Modulation index', '', 5], ['fs', 'Signal frequency', 'Hz', 100]]; },
  am: cur => [['amp', 'Amplitude (peak)', cur ? 'A' : 'V', cur ? 1e-3 : 5], ['oc', 'Offset coefficient', '', 0], ['fm', 'Modulating frequency', 'Hz', 100], ['freq', 'Carrier frequency', 'Hz', 1e3], ['delay', 'Start delay', 's', 0]],
};
/** Small-signal drive of the source when it is the one swept in an AC analysis (SPICE AC mag phase) */
const AC_DEFS = (type: string): Def[] => (type === 'vpwl' ? [] : [['ac_mag', 'AC magnitude', type.startsWith('i') ? 'A' : 'V', 1], ['ac_phase', 'AC phase', '°', 0]]);
/** The open-circuit voltage of one cell against the state of charge (board.rs Battery `ocv`); empty: the chemistry's table */
const OCV_CURVE: CurveSpec = {
  title: 'Open-circuit voltage against charge',
  hint: 'Volts per cell at each state of charge (the discharge curve of the datasheet). Empty: the chemistry table above, as before.',
  example: '0  3.0, 50  3.8, 100  4.2',
  x: { label: 'State of charge', unit: '%', scale: 100 },
  y: { label: 'Voltage per cell', unit: 'V' },
};
const SOURCE_DEFS: Record<string, Def[]> = {
  vdc: [['v', 'Voltage', 'V', 5], ['rs', 'Series resistance', 'Ω', 0]],
  idc: [['i', 'Current', 'A', 1e-3], ['rp', 'Parallel resistance', 'Ω', 0]],
  vsin: [['amp', 'Amplitude (peak)', 'V', 5], ['freq', 'Frequency', 'Hz', 50], ['offset', 'DC offset', 'V', 0], ['phase', 'Phase', '°', 0], ['delay', 'Start delay', 's', 0], ['theta', 'Damping', '1/s', 0], ['rs', 'Series resistance', 'Ω', 0]],
  isin: [['amp', 'Amplitude (peak)', 'A', 1e-3], ['freq', 'Frequency', 'Hz', 50], ['offset', 'DC offset', 'A', 0], ['phase', 'Phase', '°', 0], ['delay', 'Start delay', 's', 0], ['theta', 'Damping', '1/s', 0], ['rp', 'Parallel resistance', 'Ω', 0]],
  vsquare: [['vlo', 'Low level', 'V', 0], ['vhi', 'High level', 'V', 5], ['freq', 'Frequency', 'Hz', 1e3], ['duty', 'Duty cycle', '%', 0.5, 100], ['rise', 'Rise time', 's', 1e-9], ['fall', 'Fall time', 's', 1e-9], ['delay', 'Start delay', 's', 0], ['rs', 'Series resistance', 'Ω', 0]],
  vpulse: [['v1', 'Low (initial)', 'V', 0], ['v2', 'High (pulsed)', 'V', 5], ['period', 'Period', 's', 1e-5], ['width', 'Pulse width', 's', 5e-6],
    ['rise', 'Rise time', 's', 1e-9], ['fall', 'Fall time', 's', 1e-9], ['delay', 'Start delay', 's', 0], ['rs', 'Series resistance', 'Ω', 0]],
};

/** Battery: the chemistry (variant) sets the open-circuit curve over the state of charge; without one, or with `v`
 *  set, the voltage is fixed (crates/bs-engine/src/devices/ext/board.rs Battery, sources.rs VSource). */
function BatteryFields({ part }: { part: Part }) {
  const p = { ...(CATALOG.battery?.params ?? {}), ...(part.p ?? {}) };
  const chem = part.variant;
  const voc = batteryVoc(chem, p);
  const chems = CATALOG.battery?.variants ?? [];
  const chemName = chems.find(c => c.id === chem)?.name ?? chem;
  return (
    <div class="fg">
      <div class="insp-field wide">
        <label class="insp-lab" for="fg-chem">{tr("Chemistry")}</label>
        <select id="fg-chem" class="input" value={chem ?? ''} onChange={e => setParam(part.id, 'variant', (e.currentTarget as HTMLSelectElement).value)}>
          {!chem && <option value="" disabled>{tr("None (fixed voltage)")}</option>}
          {chems.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
      </div>
      <WavePreview part={part} />
      <div class="fg-sum">{voc.curve
        ? uiText("Open circuit {1}: {2} at {3} % charge. It falls as the battery discharges (Live values: soc)", eng(voc.v, 'V'), Array.isArray(p.ocv) && p.ocv.length ? 'the curve below' : `${chemName} curve`, Math.round(Math.min(1, Math.max(0, Number(p.soc ?? 0.8))) * 100))
        : uiText("Fixed {1}{2}", eng(voc.v, 'V'), chem ? ': the charge does not change it' : '')}</div>
      {(!chem || !voc.curve) && <Num part={part} k="v" label={chem ? uiText("Fixed voltage") : uiText("Voltage")} unit="V" def={3.7} main />}
      {chem && !voc.curve && <button class="linkbtn" onClick={() => setParam(part.id, 'v', undefined)}>{tr("Use the")} {chemName} {tr("curve instead")}</button>}
      {chem && voc.curve && <Num part={part} k="soc" label={uiText("Charge at start")} unit="%" def={0.8} scale={100} main />}
      {chem && voc.curve && (
        <>
          <CurveEditor part={part} keyName="ocv" spec={OCV_CURVE} />
          {!Array.isArray(part.p?.ocv) && BAT_OCV[chem ?? 'liion'] && (
            <button class="linkbtn" title={tr("Copy the chemistry's table into the editor to change it point by point")} onClick={() => setParam(part.id, 'ocv', BAT_OCV[chem ?? 'liion'].map((v, k) => [k / 10, v]))}>{tr("Start from the")} {chemName} {tr("curve")}</button>
          )}
        </>
      )}
      {chem && <Num part={part} k="cells" label={tr("Cells in series")} unit="" def={batCells(chem)} />}
      {chem && <Num part={part} k="capacity_ah" label={tr("Capacity")} unit="Ah" def={2} />}
      <Num part={part} k="r" label={tr("Internal resistance")} unit="Ω" def={batR(chem)} />
    </div>
  );
}

/** PWL time offset (SPICE td=) and repeat (r=: the points from that time to the last one repeat forever). */
function PwlTiming({ part }: { part: Part }) {
  const pts: [number, number][] = Array.isArray(part.p?.points) ? (part.p!.points as [number, number][]).filter(q => Array.isArray(q)) : [];
  const times = pts.map(q => Number(q[0])).filter(isFinite).sort((a, b) => a - b);
  const r = part.p?.r;
  const on = typeof r === 'number' && isFinite(r);
  const bad = on && times.length > 1 && !(r >= times[0] && r < times[times.length - 1]);
  return (
    <>
      <Num part={part} k="td" label={tr("Time offset")} unit="s" def={0} />
      <Num part={part} k="rs" label={tr("Series resistance")} unit="Ω" def={0} />
      <label class="insp-check">
        <input type="checkbox" checked={on} disabled={times.length < 2}
          onChange={e => setParam(part.id, 'r', (e.currentTarget as HTMLInputElement).checked ? (times[0] ?? 0) : undefined)} />{uiText("Repeat the points")}</label>
      {on && <Num part={part} k="r" label={tr("Repeat from (a time in the list)")} unit="s" def={0} />}
      {on && <div class="fg-sum">{bad ? uiText("Repeat from must be a time before the last point ({1}). The points play once.", eng(times[times.length - 1], 's')) : uiText("After the last point the points from {1} on repeat, every {2}.", eng(r as number, 's'), eng(times[times.length - 1] - (r as number), 's'))}</div>}
    </>
  );
}

/** Every independent source: live preview plus all of its parameters (no "All parameters" dialog needed). */
export function SourceFields({ part }: { part: Part }) {
  if (part.type === 'vfunc' || part.type === 'ifunc') return <FuncGenFields part={part} />;
  if (part.type === 'battery') return <BatteryFields part={part} />;
  const wave = part.type === 'vsin' || part.type === 'isin' ? String(part.p?.wave ?? 'sin') : 'sin';
  const defs = (WAVE_DEFS[wave]?.(part.type === 'isin') ?? SOURCE_DEFS[part.type])?.concat(AC_DEFS(part.type));
  // Levels, Timing and Edges headings (groups.ts: only where there are enough fields to need them)
  const groups = defs ? groupFields(defs, ([k]) => groupOfKey(part.type, part.variant, k)) : [];
  return (
    <div class="fg">
      <WavePreview part={part} />
      {(part.type === 'vsin' || part.type === 'isin') && (
        <div class="insp-field wide">
          <label class="insp-lab" for="f-wave">{uiText("Waveform")}</label>
          <select id="f-wave" class="input" value={wave} onChange={e => { const v = (e.currentTarget as HTMLSelectElement).value; setParam(part.id, 'wave', v === 'sin' ? undefined : v); }}>
            <option value="sin">Sine (SIN)</option><option value="exp">{tr("Exponential (EXP)")}</option><option value="sffm">{tr("Frequency modulated (SFFM)")}</option><option value="am">{tr("Amplitude modulated (AM)")}</option>
          </select>
        </div>
      )}
      {part.type === 'vpwl' ? <><PwlEditor part={part} /><PwlTiming part={part} /></> : groups.map(g => [
        g.group ? <SubHead key={'h:' + g.group} title={g.group} aside={sourceAside(part, g.group)} /> : null,
        ...g.items.flatMap(([k, label, unit, def, scale]) => [<Num key={k} part={part} k={k} label={label} unit={unit} def={def} scale={scale} main={k === (MAIN_KEY[part.type] ?? defs[0][0])} />,
          // a pulse's duty cycle in %, right under its width (V1): set either, the other follows
          ...(part.type === 'vpulse' && k === 'width' ? [<PulseDuty key="duty" part={part} />] : [])])])}
    </div>
  );
}

/** A pulse source's duty cycle (vpulse has period and width): the high time at the 50 % level over the period, in %, as
 *  vsquare, the function generator and the duty measurement read it (engine/duty.ts). Typing a duty, scrubbing the label
 *  or dragging the slider sets the width (period and edges stay, one undo step per drag); a new width, period or edge
 *  moves the duty. Its range runs from width 0 to the width that leaves only the edges in the period. */
function PulseDuty({ part }: { part: Part }) {
  const p = { ...(CATALOG.vpulse?.params ?? {}), ...(part.p ?? {}) } as Record<string, unknown>;
  const { duty, min, max } = pulseDuty(p);
  const pct = (x: number) => Number((x * 100).toPrecision(6));
  const d: ParamDef = { key: 'duty', label: 'Duty cycle', unit: '%', def: 50, step: 1, limit: { ge: pct(min), le: pct(max) } };
  const width = (x: number) => Number(pulseWidthFor(p, x / 100).toPrecision(6));
  const lo = pct(min), hi = pct(max), v = pct(duty);
  return (
    <div class="insp-field" data-testid="pulse-duty">
      <div class="insp-lc">
        <ScrubLabel htmlFor="fg-duty" text={uiText("Duty cycle")} def={d} v={v} onStart={() => liveStart(`${part.id}.duty`)} onLive={x => livePush(part.id, 'width', width(x))} onEnd={liveEnd} />
      </div>
      <ParamInput id="fg-duty" label={tr("Duty cycle")} def={d} value={String(v)} onChange={x => { if (isFinite(x)) setParam(part.id, 'width', width(Math.min(hi, Math.max(lo, x)))); }} hint="" />
      <div class="ps">
        <input type="range" class="ps-range" min={lo} max={hi} step={Math.max(1e-6, (hi - lo) / 1000)} value={v} aria-label={tr("Duty cycle slider")}
          title={uiText("Duty cycle {1} % to {2} %: sets the pulse width", lo, hi)}
          onPointerDown={() => { liveStart(`${part.id}.duty`); window.addEventListener('pointerup', liveEnd, { once: true }); }}
          onInput={e => livePush(part.id, 'width', width(Number((e.currentTarget as HTMLInputElement).value)))}
          onChange={() => liveEnd()} onKeyDown={e => e.stopPropagation()} />
      </div>
    </div>
  );
}

/** What a source's heading sums up at its right: Levels "0 V to 5 V", Timing "82 kHz, 81.9 % duty". */
function sourceAside(part: Part, group: string): string | undefined {
  const p = { ...(CATALOG[part.type]?.params ?? {}), ...(part.p ?? {}) } as Record<string, unknown>;
  const n = (k: string, d: number) => { const x = p[k]; const v = typeof x === 'number' ? x : x === undefined || x === '' ? d : parseEng(String(x)); return isFinite(v) ? v : d; };
  const unit = part.type.startsWith('i') ? 'A' : 'V';
  const pct = (x: number) => `${Math.round(x * 1000) / 10} % duty`;
  if (group === 'Levels') {
    const [lo, hi] = part.type === 'vsquare' ? [n('vlo', 0), n('vhi', 5)] : part.type === 'vpulse' ? [n('v1', 0), n('v2', 5)]
      : [n('offset', 0) - Math.abs(n('amp', part.type === 'isin' ? 1e-3 : 5)), n('offset', 0) + Math.abs(n('amp', part.type === 'isin' ? 1e-3 : 5))];
    return `${eng(Math.min(lo, hi), unit)} to ${eng(Math.max(lo, hi), unit)}`;
  }
  if (group === 'Timing') {
    if (part.type === 'vpulse') { const per = n('period', 1e-5); return per > 0 ? `${eng(1 / per, 'Hz')}, ${pct(pulseDuty(p).duty)}` : undefined; }
    return `${eng(n('freq', part.type === 'vsquare' ? 1e3 : 50), 'Hz')}${part.type === 'vsquare' ? `, ${pct(n('duty', 0.5))}` : ''}`;
  }
  return undefined;
}
