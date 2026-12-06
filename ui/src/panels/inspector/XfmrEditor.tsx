import { uiText, tr } from '@/locales/language';
// Inspector of the transformer with windings and taps (xfmr_wdg): a template list, the winding editor (turns of every
// section, pin names, dots, taps), the magnetising side, and the calculated readouts. The definition lives in the part's
// `windings` parameter; every edit is one `set` operation, so the symbol, the pins and the wires follow (editor/docops.ts).
import { applyOps } from '@/state/circuit';
import { setParam, type Part } from '@/shell/adapters';
import { showToast } from '@/state/ui';
import { EngInput } from '@/shell/EngInput';
import { eng, parseEng } from '@/shell/format';
import {
  windingsOf, modelOf, designCheck, ratioTable, driveOf, pinProblems, pinContinuity, addWinding, removeWinding, addTap, removeTap, addSection,
  TEMPLATES, templateParams, type Winding,
} from '@/editor/xfmr';

const coreOf = (part: Part) => { const c = String(part.p?.core ?? 'lp').trim().toLowerCase(); return c === 'al' || c === 'geom' ? c : 'lp'; };

const fmt = (v: number, u: string) => (isFinite(v) ? eng(v, u) : '–');

function Num({ value, unit, label, onChange, width = 84 }: { value: number; unit?: string; label: string; onChange: (v: number) => void; width?: number }) {
  return <EngInput class="input xf-in" label={label} unit={unit} width={width} value={String(value)} onChange={s => { const v = parseEng(s); if (isFinite(v)) onChange(v); }} />;
}

export function XfmrEditor({ part }: { part: Part }) {
  const ws = windingsOf(part.p);
  const problems = pinProblems(ws);
  const commit = (next: Winding[], what: string) => {
    applyOps({ op: 'set', id: part.id, key: 'windings', value: next }, 'user', { summary: `${what} · ${part.id}` });
  };
  const mut = (j: number, f: (w: Winding) => void, what: string) => { const c = JSON.parse(JSON.stringify(ws)) as Winding[]; f(c[j]); commit(c, what); };
  // a pin's name is its identity (its wires follow it): the name is taken when the field is left (Enter or a click away); one another pin has, an empty one or one with a space is refused here
  // and the field goes back, instead of the part keeping two pins of one name (the wires of one of them were lost)
  const renamePin = (input: HTMLInputElement, j: number, k: number) => {
    const v = input.value.trim(), was = ws[j].pins[k];
    if (v === was) { input.value = was; return; }
    const probe = JSON.parse(JSON.stringify(ws)) as Winding[]; probe[j].pins[k] = v;
    const known = pinProblems(ws), bad = pinProblems(probe).find(m => !known.includes(m));
    if (bad) { input.value = was; showToast(bad); return; }
    mut(j, x => { x.pins[k] = v; }, 'Renamed pin');
  };
  const applyTemplate = (id: string) => {
    const t = TEMPLATES.find(x => x.id === id);
    if (!t) return;
    const tp = templateParams(t);
    // the template's pins are matched by name to the part's own, so wires on P1, P2, S1, S2 stay
    const c = pinContinuity(ws, tp.windings);
    const ops = Object.entries(tp).map(([key, value]) => ({ op: 'set' as const, id: part.id, key, value }));
    // drop the keys the template does not set but an earlier template had (leakage and wire overrides live in the windings)
    applyOps(ops, 'user', { summary: `${t.name} template · ${part.id}${c.removed.length ? ` · pins removed: ${c.removed.join(', ')}` : ''}` });
  };
  const core = coreOf(part);
  const m = modelOf(part.p);
  return (
    <div class="xf">
      <div class="insp-field">
        <label class="insp-lab" for="f-xf-tpl">{tr("Template")}</label>
        <select id="f-xf-tpl" class="input" value="" onChange={e => { const v = (e.currentTarget as HTMLSelectElement).value; if (v) applyTemplate(v); (e.currentTarget as HTMLSelectElement).value = ''; }}>
          <option value="">{tr("Start from…")}</option>
          {TEMPLATES.map(t => <option key={t.id} value={t.id} title={t.note}>{t.name}</option>)}
        </select>
        <span class="insp-note">{uiText("Replaces the windings and the core values. A pin that keeps its name keeps its wires.")}</span>
      </div>
      <div class="xf-ws">
        {ws.map((w, j) => (
          <div class="xf-w" key={j}>
            <div class="xf-wh">
              <input class="input xf-name" aria-label={uiText("Name of winding {1}", j + 1)} value={w.name} onChange={e => mut(j, x => { x.name = (e.currentTarget as HTMLInputElement).value.trim() || x.name; }, 'Renamed winding')} onKeyDown={e => e.stopPropagation()} />
              <button type="button" class={'xf-b' + ((w.side ?? (j === 0 ? 'l' : 'r')) === 'l' ? ' on' : '')} title={tr("Draw this winding on the left")} onClick={() => mut(j, x => { x.side = 'l'; }, 'Winding on the left')}>L</button>
              <button type="button" class={'xf-b' + ((w.side ?? (j === 0 ? 'l' : 'r')) === 'r' ? ' on' : '')} title={tr("Draw this winding on the right")} onClick={() => mut(j, x => { x.side = 'r'; }, 'Winding on the right')}>R</button>
              <label class="xf-chk" title={tr("The dot is at the last pin of the winding instead of the first")}><input type="checkbox" checked={!!w.flip} onChange={e => mut(j, x => { x.flip = (e.currentTarget as HTMLInputElement).checked; }, 'Dot moved')} />{tr("dot at end")}</label>
              {ws.length > 1 && <button type="button" class="xf-b" title={uiText("Remove {1} and its pins", w.name)} onClick={() => commit(removeWinding(ws, j).ws, `Removed winding ${w.name}`)}>×</button>}
            </div>
            <div class="xf-sec">
              {w.pins.map((pin, k) => (
                <div class="xf-t" key={k}>
                  <div class="xf-row">
                    <span class="xf-dot" aria-hidden="true">●</span>
                    <input class="input xf-pin" key={pin} aria-label={uiText("Pin {1} of {2}", k + 1, w.name)} defaultValue={pin} onBlur={e => renamePin(e.currentTarget as HTMLInputElement, j, k)}
                      onKeyDown={e => { e.stopPropagation(); if (e.key === 'Enter') (e.currentTarget as HTMLInputElement).blur(); else if (e.key === 'Escape') { (e.currentTarget as HTMLInputElement).value = pin; (e.currentTarget as HTMLInputElement).blur(); } }} />
                    {k > 0 && k < w.pins.length - 1 && <button type="button" class="xf-b" title={tr("Remove this tap (its two sections become one)")} onClick={() => commit(removeTap(ws, j, k).ws, `Removed tap ${pin}`)}>{uiText("− tap")}</button>}
                  </div>
                  {k < w.turns.length && (
                    <div class="xf-row xf-sect">
                      <span class="xf-lab">{tr("section")} {k + 1}</span>
                      <Num label={uiText("Turns of section {1} of {2}", k + 1, w.name)} unit="" value={w.turns[k]} width={64} onChange={v => { if (!(v > 0)) { showToast(`${w.name}: section ${k + 1} needs turns above 0`); return; } mut(j, x => { x.turns[k] = v; }, 'Turns changed'); }} />
                      <span class="xf-lab">{uiText("turns")}</span>
                      <label class="xf-chk" title={tr("Wound the other way round: the dot of this section is at its other end")}><input type="checkbox" checked={!!w.rev?.[k]} onChange={e => mut(j, x => { x.rev = x.turns.map((_, q) => (q === k ? (e.currentTarget as HTMLInputElement).checked : !!x.rev?.[q])); }, 'Section polarity')} />{tr("reversed")}</label>
                      <button type="button" class="xf-b" title={tr("Add a tap in the middle of this section")} onClick={() => commit(addTap(ws, j, k).ws, 'Tap added')}>+ tap</button>
                    </div>
                  )}
                </div>
              ))}
              <div class="xf-row">
                <button type="button" class="xf-b" title={tr("Add a section (and a pin) at the end of this winding")} onClick={() => commit(addSection(ws, j, w.turns[w.turns.length - 1] ?? 1).ws, 'Section added')}>{uiText("+ section")}</button>
                <span class="xf-lab">{tr("total")} {w.turns.reduce((a, b) => a + b, 0)}{" " + uiText("turns")}</span>
              </div>
            </div>
            <WindingExtras w={w} onSet={(f, what) => mut(j, f, what)} j={j} />
          </div>
        ))}
        <button type="button" class="insp-btn sm" onClick={() => commit(addWinding(ws), 'Winding added')}>{uiText("+ Add winding")}</button>
        {problems.map(p => <div class="insp-note xf-err" key={p} role="alert">{p}</div>)}
        <span class="insp-note">{uiText("Pins are named by their terminals: changing turns or adding a tap keeps every other pin and its wires, and a removed pin leaves its wire where it was, unconnected. A pin renamed in a winding with the same number of terminals keeps its wire.")}</span>
      </div>
      <div class="insp-field">
        <label class="insp-lab">{tr("Magnetising side")}</label>
        <div class="xf-seg" role="group" aria-label={tr("How the magnetising inductance is given")}>
          {([['lp', 'Lp'], ['al', 'AL'], ['geom', 'Core & gap']] as const).map(([id, t]) => (
            <button type="button" key={id} class={'xf-b' + (core === id ? ' on' : '')} onClick={() => setParam(part.id, 'core', id)} title={id === 'lp' ? uiText("Enter the measured inductance") : id === 'al' ? uiText("L = AL·N²") : uiText("From Ae, le, μr and the air gap")}>{t}</button>
          ))}
        </div>
        <span class="insp-note">{tr("Magnetising inductance of winding 1:")} <b>{fmt(m.lm, 'H')}</b>{core === 'lp' ? '' : core === 'al' ? " " + uiText("= AL·N²") : " " + uiText("= N² / (R_core + R_gap)")}.</span>
      </div>
    </div>
  );
}

/** Per-winding values that override the defaults: resistance (direct or from the wire), leakage, capacitances. */
function WindingExtras({ w, onSet, j }: { w: Winding; onSet: (f: (w: Winding) => void, what: string) => void; j: number }) {
  const set = (key: keyof Winding, v: number | undefined, what: string) => onSet(x => { if (v === undefined || !isFinite(v)) delete (x as any)[key]; else (x as any)[key] = v; }, what);
  const opt = (key: keyof Winding, label: string, unit: string, ph: string) => (
    <label class="xf-ex"><span class="xf-lab">{label}</span>
      <EngInput class="input xf-in" label={uiText("{1} of {2}", label, w.name)} unit={unit} width={84} value={w[key] === undefined ? '' : String(w[key])} unset={ph} onUnset={() => set(key, undefined, `${label} cleared`)}
        onChange={s => { const v = parseEng(s); if (isFinite(v)) set(key, v, `${label} set`); }} /></label>
  );
  return (
    <details class="xf-more" key={j}>
      <summary>{tr("Resistance, leakage, capacitance")}</summary>
      <div class="xf-grid">
        {opt('r', 'DC resistance', 'Ω', 'from wire')}
        {opt('awg', 'Wire AWG', '', 'none')}
        {opt('dwire', 'Wire diameter', 'mm', 'none')}
        {opt('mlt', 'Length per turn', 'm', 'none')}
        {opt('par', 'Strands in parallel', '', '1')}
        {opt('llk', 'Leakage inductance', 'H', 'from k')}
        {opt('cw', 'Winding capacitance', 'F', 'none')}
        {j > 0 && opt('cint', 'Capacitance to winding 1', 'F', 'none')}
      </div>
      <span class="insp-note">{uiText("Resistance: the value, or ρ·N·length / area from the wire (copper at the temperature below). Leakage is referred to this winding’s own turns. Interwinding capacitance is split over the two ends.")}</span>
    </details>
  );
}

/** The calculated tables: turns ratios, inductances, and the design check for the assumed drive. */
export function XfmrCalc({ part }: { part: Part }) {
  const m = modelOf(part.p), rows = ratioTable(part.p), dc = designCheck(part.p), drive = driveOf(part.p);
  if (m.errors.length) return <div class="insp-note xf-err" role="alert">{m.errors.join('. ')}.</div>;
  return (
    <div class="xf-calc" aria-label={tr("Calculated values")}>
      <div class="insp-lab">{tr("Calculated (from the definition above)")}</div>
      <table class="xf-tab">
        <thead><tr><th>{tr("Winding")}</th><th>{uiText("Turns")}</th><th>N/N₁</th><th>L open</th><th>{tr("Leakage")}</th><th>R</th></tr></thead>
        <tbody>
          {rows.map(r => (
            <tr key={r.winding}>
              <td title={r.taps.map(t => `${t.pin}: ${(t.volts * 100).toFixed(1)} % of winding 1 volts per turn × turns`).join('\n')}>{r.winding}</td>
              <td>{r.turns}</td><td>{Number(r.ratio.toPrecision(4))}</td><td>{fmt(r.lOpen, 'H')}</td><td>{fmt(r.llk, 'H')}</td><td>{fmt(r.r, 'Ω')}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.some(r => r.taps.length > 2) && (
        <div class="insp-note">{tr("Tap voltages as fractions of winding 1:")} {rows.filter(r => r.taps.length > 2).map(r => `${r.winding} ${r.taps.map(t => `${t.pin} ${Number(t.volts.toPrecision(3))}`).join(', ')}`).join(' · ')}.</div>
      )}
      <div class="insp-lab">{tr("Design check")} <span class="muted">{uiText("· assumed drive:") + " "}{drive.mode === 'sine' ? uiText("{1} peak sine", eng(drive.v, 'V')) : drive.mode === 'bipolar' ? `±${eng(drive.v, 'V')}, D = ${drive.duty} of each half period` : `${eng(drive.v, 'V')}, D = ${drive.duty}`} {tr("at")} {eng(drive.f, 'Hz')}</span></div>
      <table class="xf-tab">
        <tbody>
          {dc.map(r => <tr key={r.key} class={r.warn ? 'xf-warn' : ''} title={r.note}><td>{r.label}</td><td>{r.unit ? fmt(r.value, r.unit) : `${(r.value * 100).toFixed(1)} %`}</td></tr>)}
        </tbody>
      </table>
      <span class="insp-note">{uiText("These use the assumed drive set below, not the running simulation. The live values of the running simulation (Im, B, Lm, saturation, core loss) are under Live values.")}</span>
    </div>
  );
}
