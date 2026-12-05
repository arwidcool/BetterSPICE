// File -> Export Faust: the circuit as a Faust program (.dsp), from the WASM engine's exportFaust. The options are the
// ones of `bspice export-faust` and of the MCP tool export_faust: method, inputs, outputs, live controls, sample rates.
import { useEffect, useState } from 'preact/hooks';
import { closeDialog, showToast, logActivity } from '@/state/ui';
import { downloadText } from '@/shell/files';
import { flatten, hasSheets, withAuxLabels } from '@/editor/flatten';
import * as C from '@/state/circuit';
import * as D from '@/agent/desktop';
import type { BscDoc } from '@/engine/types';
import type { FaustInterface, FaustOptions, FaustProgram } from '@/engine/wasm';

type Method = 'auto' | 'sos' | 'dk' | 'wdf';
const RATES = [44_100, 48_000, 88_200, 96_000, 192_000];
const DEFAULT_RATES = [44_100, 48_000, 88_200, 96_000];

function Seg<T extends string>({ value, options, onChange, label }: { value: T; options: [T, string][]; onChange: (v: T) => void; label: string }) {
  return (
    <div class="seg" role="group" aria-label={label}>
      {options.map(([v, l]) => <button key={v} aria-pressed={value === v} onClick={() => onChange(v)}>{l}</button>)}
    </div>
  );
}

/** Checkboxes over a list of names; `title` gives each one its tooltip. */
function Checks({ label, names, on, set, title }: { label: string; names: string[]; on: string[]; set: (v: string[]) => void; title?: (n: string) => string }) {
  return (
    <div class="fx-checks" role="group" aria-label={label}>
      {names.map(n => (
        <label key={n} title={title?.(n)}>
          <input type="checkbox" checked={on.includes(n)} onChange={e => set((e.currentTarget as HTMLInputElement).checked ? [...on, n] : on.filter(x => x !== n))} />{n}
        </label>
      ))}
    </div>
  );
}

/** The circuit the export reads: sheets flattened, like the SPICE netlist export. */
function exportDoc(): { doc: BscDoc; missing: string[] } {
  const r = C.root.peek();
  const fl = hasSheets(r) ? flatten(r) : null;
  return { doc: fl ? fl.doc : withAuxLabels(r), missing: fl?.missing ?? [] };
}

const same = (a: string[], b: string[]) => a.length === b.length && a.every(x => b.includes(x));

export function ExportFaust() {
  const [{ doc, missing }] = useState(exportDoc);
  const [iface, setIface] = useState<FaustInterface | null>(null);
  const [method, setMethod] = useState<Method>('auto');
  const [inputs, setInputs] = useState<string[]>([]);
  const [outputs, setOutputs] = useState<string[]>([]);
  const [live, setLive] = useState<string[]>([]);
  const [rates, setRates] = useState<string[]>(DEFAULT_RATES.map(String));
  const [os, setOs] = useState<'1' | '2' | '4' | '8'>('1');
  const [opamps, setOpamps] = useState<'linear' | 'rails'>('linear');
  const [solver, setSolver] = useState<'newton' | 'table' | 'omega'>('newton');
  const [prog, setProg] = useState<FaustProgram | null>(null);
  const [err, setErr] = useState('');
  const base = C.exportBase();

  useEffect(() => {
    void import('@/engine/wasm').then(m => m.faustInterface(doc)).then(i => {
      setIface(i);
      setInputs(i.inputs.filter(p => p.default).map(p => p.name));
      setOutputs(i.outputs.filter(p => p.default).map(p => p.name));
      setLive(i.controls.filter(k => k.live).map(k => k.part));
    }, e => setErr((e as Error).message));
  }, []);

  const liveable = iface?.controls.filter(k => k.live).map(k => k.part) ?? [];
  const hasOpamps = (iface?.opamps?.length ?? 0) > 0;
  // auto takes dk for rail-clipping op-amps, as the engine does
  const effective: 'sos' | 'dk' | 'wdf' = method === 'auto' ? (hasOpamps && opamps === 'rails' ? 'dk' : (iface?.method ?? 'sos')) : method;
  const opts = (): FaustOptions => {
    const o: FaustOptions = { method, sourceName: `${base}.bsc` };
    if (inputs.length) o.source = inputs;
    if (outputs.length) o.outputs = outputs;
    if (effective === 'wdf' && !same(live, liveable)) o.controls = live.length ? live : 'none';
    if (effective === 'dk') {
      if (!same(live, liveable)) o.controls = live.length ? live : 'none';
      if (rates.length && !same(rates, DEFAULT_RATES.map(String))) o.sr = rates.map(Number).sort((a, b) => a - b);
      if (os !== '1') o.oversample = Number(os);
      if (hasOpamps && opamps === 'rails') o.opamps = 'rails';
      if (solver !== 'newton') o.solver = solver;
    }
    return o;
  };

  useEffect(() => {
    if (!iface) return;
    let gone = false;
    void import('@/engine/wasm').then(m => m.exportFaustProgram(doc, opts())).then(
      p => { if (!gone) { setProg(p); setErr(''); } },
      e => { if (!gone) { setProg(null); setErr((e as Error).message); } });
    return () => { gone = true; };
  }, [iface, method, inputs.join(), outputs.join(), live.join(), rates.join(), os, opamps, solver]);

  const save = async () => {
    if (!prog) return;
    const name = base + '.dsp';
    try {
      if (D.isDesktop()) { const p = await D.saveFile(prog.text, null, name, [{ name: 'Faust program', extensions: ['dsp'] }]); if (!p) return; }
      else downloadText(name, prog.text, 'text/plain');
      showToast(`Exported ${name} (method ${prog.method}${prog.controls.length ? `, sliders ${prog.controls.join(', ')}` : ''})`);
      logActivity('user', `Exported Faust program ${name}`);
      closeDialog();
    } catch (e) { showToast(`Export failed: ${(e as Error).message}`); }
  };

  const copy = async () => {
    if (!prog) return;
    try {
      if (!navigator.clipboard?.writeText) throw new Error('this window has no clipboard');
      await navigator.clipboard.writeText(prog.text);
      showToast('Copied the Faust program'); logActivity('user', 'Copied the Faust program');
    } catch (e) { showToast(`Copy failed: ${(e as Error).message}. Use Export .dsp instead.`); }
  };

  const why = (list: { name: string; why: string }[]) => (n: string) => list.find(p => p.name === n)?.why ?? '';
  const ctl = (n: string) => { const k = iface?.controls.find(c => c.part === n); return k ? `${k.kind} ${k.key}, ${k.min} to ${k.max}${k.taper ? `, ${k.taper} taper` : ''}` : ''; };

  return (
    <div class="backdrop" onMouseDown={e => { if (e.target === e.currentTarget) closeDialog(); }}>
      <div class="dlg expimg expfaust" role="dialog" aria-label="Export Faust">
        <div class="dlg-h"><h2>Export Faust</h2><span class="x">Esc to close</span></div>
        <div class="exp-b">
          <div class="exp-opts">
            <label class="exp-row"><span>Method</span><Seg label="Method" value={method} onChange={setMethod} options={[['auto', `Auto (${iface?.method ?? '…'})`], ['sos', 'Linear (sos)'], ['dk', 'Nonlinear (dk)'], ['wdf', 'Wave digital (wdf)']]} /></label>
            {iface && iface.inputs.length > 0 && <div class="exp-row"><span>Inputs</span><Checks label="Inputs" names={iface.inputs.map(p => p.name)} on={inputs} set={setInputs} title={why(iface.inputs)} /></div>}
            {iface && iface.outputs.length > 0 && <div class="exp-row"><span>Outputs</span><Checks label="Outputs" names={iface.outputs.map(p => p.name)} on={outputs} set={setOutputs} title={why(iface.outputs)} /></div>}
            {(effective === 'dk' || effective === 'wdf') && liveable.length > 0 && <div class="exp-row"><span>Sliders (live controls)</span><Checks label="Live controls" names={liveable} on={live} set={setLive} title={ctl} /></div>}
            {effective === 'dk' && <div class="exp-row"><span>Sample rates</span><Checks label="Sample rates" names={RATES.map(String)} on={rates} set={setRates} /></div>}
            {method !== 'sos' && method !== 'wdf' && hasOpamps && <label class="exp-row" title="Linear: the op-amps' small-signal model, no clipping. Rails: the output clips at the rails, as in Simulate (the slew rate is left out)"><span>Op-amps</span><Seg label="Op-amps" value={opamps} onChange={setOpamps} options={[['linear', 'Linear'], ['rails', 'Clip at the rails']]} /></label>}
            {effective === 'dk' && ((iface?.ports.length ?? 0) > 0 || opamps === 'rails') && <label class="exp-row" title="How each sample finds the port voltages. Newton: iterations from the last sample. Table: one port voltage read from a table, then one Newton step. Omega: one diode port in closed form (Wright omega function)"><span>Port solver</span><Seg label="Port solver" value={solver} onChange={setSolver} options={[['newton', 'Newton'], ['table', 'Table'], ['omega', 'Omega']]} /></label>}
            {effective === 'dk' && <label class="exp-row" title="Sub-steps per sample between an interpolation and a decimation filter: fewer aliases from clipping, 24 samples of latency"><span>Oversampling</span><Seg label="Oversampling" value={os} onChange={setOs} options={[['1', 'Off'], ['2', '2×'], ['4', '4×'], ['8', '8×']]} /></label>}
            {effective === 'sos' && iface && iface.linearized.length > 0 && <p class="muted">Linearized at the operating point: {iface.linearized.join(', ')}.</p>}
            {missing.length > 0 && <p class="badtxt">Sheet{missing.length > 1 ? 's' : ''} {missing.join(', ')} not loaded, left out.</p>}
          </div>
          <div class="exp-prev fx-prev">
            {err ? <p class="badtxt">{err}</p> : prog ? <pre aria-label="Faust program">{prog.text}</pre> : <p class="muted">Exporting…</p>}
            {prog && prog.notes.length > 0 && <ul class="fx-notes">{prog.notes.map((d, i) => <li key={i}>{d.message}{d.fix ? ` ${d.fix}` : ''}</li>)}</ul>}
          </div>
        </div>
        <div class="dlg-f"><span>Sos is the small-signal response. Dk keeps diodes, transistors and pots as in the circuit. Wdf writes a wdmodels.lib tree (series-parallel circuits, one diode port).</span><span class="grow" /><button class="btn2" onClick={closeDialog}>Cancel</button><button class="btn2" disabled={!prog} onClick={copy}>Copy</button><button class="btn2 pri" disabled={!prog} onClick={save}>Export .dsp</button></div>
      </div>
    </div>
  );
}
