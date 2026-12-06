import { uiText, tr } from '@/locales/language';
// Common-mode choke curves in the inspector: paste a table (or import a CSV) of impedance against frequency in common mode,
// optionally in differential mode, and of inductance against DC current. The tables are stored on the part (zcm, zdm, lidc,
// in SI units) and the engine fits them to a passive RLC network that runs in the live view and in Simulate. This shows the
// entered points against the fitted curve on log-log axes, the fit error and what the fit assumed.
import { useRef, useState } from 'preact/hooks';
import { signal } from '@preact/signals';
import { applyOps } from '@/state/circuit';
import { type Part } from '@/shell/adapters';
import { eng } from '@/shell/format';
import { wasmAvailable, loadWasmModule } from '@/engine/wasm';
import { F_UNITS, Z_UNITS, I_UNITS, L_UNITS, parseImpedanceTable, parsePairTable, tableText } from '@/editor/cmc';

const mod = signal<any>(null);
let loading = false;
function wasm(): any {
  if (!mod.value && !loading && wasmAvailable()) { loading = true; loadWasmModule().then(m => { mod.value = m; }).catch(() => { loading = false; }); }
  return mod.value;
}

const setKey = (part: Part, key: string, value: unknown, what: string) =>
  applyOps({ op: 'set', id: part.id, key, value: value === undefined ? null : value } as any, 'user', { summary: `${what} · ${part.id}` });

function Select({ value, opts, onChange, label }: { value: string; opts: string[]; onChange: (v: string) => void; label: string }) {
  return <select class="input cmc-u" aria-label={label} value={value} onChange={e => onChange((e.currentTarget as HTMLSelectElement).value)}>{opts.map(o => <option key={o} value={o}>{o}</option>)}</select>;
}

/** One table box: text area, units, apply / import / clear, and what the text was read as. */
function TableBox({ part, keyName, title, hint, kind }: { part: Part; keyName: 'zcm' | 'zdm' | 'lidc'; title: string; hint: string; kind: 'z' | 'li' }) {
  const stored = part.p?.[keyName];
  const n = Array.isArray(stored) ? stored.length : 0;
  const [text, setText] = useState(tableText(stored));
  const [u1, setU1] = useState(kind === 'z' ? 'MHz' : 'A');
  const [u2, setU2] = useState(kind === 'z' ? 'Ω' : 'µH');
  const [msg, setMsg] = useState<{ ok: boolean; t: string } | null>(null);
  // the stored table changed under the box (Undo, Redo, the AI, another tab's edit): the text and the note follow it
  const shown = useRef(stored);
  if (shown.current !== stored) { shown.current = stored; if (text !== tableText(stored)) { setText(tableText(stored)); setMsg(null); } }
  const apply = (txt = text) => {
    const r = kind === 'z' ? parseImpedanceTable(txt, F_UNITS[u1], Z_UNITS[u2]) : parsePairTable(txt, I_UNITS[u1], L_UNITS[u2], 'A', 'H');
    if (r.error) { setMsg({ ok: false, t: r.error }); return; }
    setKey(part, keyName, r.rows, `${title}: ${r.rows.length} points`);
    setText(tableText(r.rows));
    setMsg({ ok: true, t: `${r.rows.length} points read as ${r.columns}, stored in SI units (Hz, Ω, A, H)` });
  };
  const load = (file: File | undefined) => { if (file) file.text().then(t => { setText(t); apply(t); }); };
  return (
    <div class="cmc-box">
      <div class="cmc-bh"><span class="insp-lab">{title}</span>{n > 0 && <span class="cmc-n">{n} {tr("points stored")}</span>}</div>
      <textarea class="input cmc-ta" rows={5} spellcheck={false} aria-label={title} placeholder={hint} value={text} onInput={e => setText((e.currentTarget as HTMLTextAreaElement).value)} onKeyDown={e => e.stopPropagation()} />
      <div class="cmc-row">
        <span class="xf-lab">{kind === 'z' ? 'f in' : uiText("I in")}</span>
        <Select label={tr("First column unit")} value={u1} opts={Object.keys(kind === 'z' ? F_UNITS : I_UNITS)} onChange={setU1} />
        <span class="xf-lab">{kind === 'z' ? uiText("Z in") : 'L in'}</span>
        <Select label={tr("Second column unit")} value={u2} opts={Object.keys(kind === 'z' ? Z_UNITS : L_UNITS)} onChange={setU2} />
        <button type="button" class="xf-b" onClick={() => apply()}>{tr("Apply")}</button>
        <label class="xf-b cmc-imp">{tr("Import CSV…")}<input type="file" accept=".csv,.txt,.tsv" hidden onChange={e => load((e.currentTarget as HTMLInputElement).files?.[0])} /></label>
        {n > 0 && <button type="button" class="xf-b" onClick={() => { setKey(part, keyName, undefined, `${title} cleared`); setText(''); setMsg(null); }}>{tr("Clear")}</button>}
      </div>
      {msg && <div class={'insp-note' + (msg.ok ? '' : ' xf-err')} role={msg.ok ? undefined : 'alert'}>{msg.t}</div>}
    </div>
  );
}

interface Rep {
  ok: boolean; error?: string; freq: number[]; cm: number[]; dm: number[]; cmPhaseDeg: number[];
  cmFit: { rmsDb: number; maxDb: number; phaseRmsDeg: number; minPhase: boolean; betweenDb?: number; betweenF?: number }; dmFit?: { rmsDb: number; maxDb: number; phaseRmsDeg: number; minPhase: boolean } | null;
  zm: { r: number; l: number; c: number }[]; zo: { r: number; l: number; c: number }[]; rdc: number; llk: number; elements: number;
  li?: { l0: number; ls: number; i0: number; n: number; rmsPct: number } | null;
}

/** Log-log plot: entered points (dots) against the fitted curves (lines). */
function Plot({ part, rep }: { part: Part; rep: Rep }) {
  const W = 330, H = 190, L = 44, R = 8, T = 8, B = 24;
  const pts = (k: 'zcm' | 'zdm') => (Array.isArray(part.p?.[k]) ? (part.p![k] as number[][]).map(r => [r[0], r[1]]) : []);
  const cm = pts('zcm'), dm = pts('zdm');
  const all = [...cm.map(p => p[1]), ...dm.map(p => p[1]), ...rep.cm, ...rep.dm];
  const zmin = Math.pow(10, Math.floor(Math.log10(Math.min(...all)))), zmax = Math.pow(10, Math.ceil(Math.log10(Math.max(...all))));
  const f0 = rep.freq[0], f1 = rep.freq[rep.freq.length - 1];
  const x = (f: number) => L + (Math.log(f / f0) / Math.log(f1 / f0)) * (W - L - R);
  const y = (z: number) => T + (1 - Math.log(z / zmin) / Math.log(zmax / zmin)) * (H - T - B);
  const line = (fs: number[], zs: number[]) => fs.map((f, i) => `${i ? 'L' : 'M'}${x(f).toFixed(1)} ${y(zs[i]).toFixed(1)}`).join(' ');
  const decF: number[] = []; for (let e = Math.ceil(Math.log10(f0)); Math.pow(10, e) <= f1; e++) decF.push(Math.pow(10, e));
  const decZ: number[] = []; for (let e = Math.log10(zmin); e <= Math.log10(zmax) + 1e-9; e++) decZ.push(Math.pow(10, e));
  return (
    <svg class="cmc-plot" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={tr("Impedance against frequency: entered points and the fitted curve")}>
      {decF.map(f => <g key={'f' + f}><line x1={x(f)} x2={x(f)} y1={T} y2={H - B} class="cmc-grid" /><text x={x(f)} y={H - 8} class="cmc-tick" text-anchor="middle">{eng(f, 'Hz', 1).replace(/\s/g, '')}</text></g>)}
      {decZ.map(z => <g key={'z' + z}><line x1={L} x2={W - R} y1={y(z)} y2={y(z)} class="cmc-grid" /><text x={L - 4} y={y(z) + 3} class="cmc-tick" text-anchor="end">{eng(z, 'Ω', 1).replace(/\s/g, '')}</text></g>)}
      {rep.dm.length > 0 && dm.length > 0 && <path d={line(rep.freq, rep.dm)} class="cmc-fit dm" />}
      <path d={line(rep.freq, rep.cm)} class="cmc-fit cm" />
      {dm.map((p, i) => <circle key={'d' + i} cx={x(p[0])} cy={y(p[1])} r="2.6" class="cmc-pt dm" />)}
      {cm.map((p, i) => <circle key={'c' + i} cx={x(p[0])} cy={y(p[1])} r="2.8" class="cmc-pt cm" />)}
    </svg>
  );
}

export function CmcCurves({ part }: { part: Part }) {
  if (part.type !== 'cmc') return null;
  const has = (k: string) => Array.isArray(part.p?.[k]) && (part.p![k] as unknown[]).length > 0;
  const m = wasm();
  let rep: Rep | null = null;
  if (m && typeof m.cmcFit === 'function' && has('zcm')) { try { rep = m.cmcFit(JSON.stringify(part.p ?? {})) as Rep; } catch { rep = null; } }
  return (
    <div class="cmc">
      <div class="insp-note">{tr("Optional: enter the datasheet curves and the choke runs as a network fitted to them (Simulate and the live view). With no table the choke is the simple model above (L, k, DCR) and nothing changes.")}</div>
      <TableBox part={part} keyName="zcm" kind="z" title={uiText("Common-mode impedance")} hint={uiText("Paste f, |Z| (or f, R, X) rows. A header line is skipped.\ne.g.  100k  520\n      1M    2.1k\n      10M   2.4k")} />
      <TableBox part={part} keyName="zdm" kind="z" title={tr("Differential-mode impedance (optional)")} hint={tr("Same columns. Without it the leakage is (1 − k)/(1 + k) of the low-frequency common-mode inductance.")} />
      <TableBox part={part} keyName="lidc" kind="li" title={tr("Inductance against DC current (optional)")} hint={uiText("DC current per winding, inductance.\ne.g.  0  1mH\n      1  0.9mH\n      2  0.5mH")} />
      {has('zcm') && !rep && !m && <div class="insp-note">{tr("The fit loads with the engine.")}</div>}
      {rep && !rep.ok && <div class="insp-note xf-err" role="alert">{rep.error}</div>}
      {rep && rep.ok && (
        <div class="cmc-res" aria-label={tr("Fit result")}>
          <Plot part={part} rep={rep} />
          <div class="cmc-leg"><span class="cm">{uiText("● common mode (entered, fitted)")}</span>{has('zdm') && <span class="dm">{uiText("○ differential")}</span>}</div>
          <table class="xf-tab"><tbody>
            <tr><td>{tr("Common-mode fit error")}</td><td>{rep.cmFit.rmsDb.toFixed(2)} dB rms, {rep.cmFit.maxDb.toFixed(2)} {tr("dB worst")}</td></tr>
            {rep.dmFit && <tr><td>{tr("Differential fit error")}</td><td>{rep.dmFit.rmsDb.toFixed(2)} dB rms, {rep.dmFit.maxDb.toFixed(2)} {tr("dB worst")}</td></tr>}
            <tr><td>{tr("Network")}</td><td>{rep.zm.length} {tr("common-mode and")} {rep.zo.length} {tr("differential cell")}{rep.zo.length === 1 ? '' : 's'} ({rep.elements} {tr("elements, all positive: passive and stable)")}</td></tr>
            {rep.li && <tr><td>{tr("L against current")}</td><td>L0 {eng(rep.li.l0, 'H')} {tr("to")} {eng(rep.li.ls, 'H')}, I0 {eng(rep.li.i0, 'A')}{uiText(", knee") + " "}{rep.li.n.toFixed(1)}{uiText(", fit") + " "}{rep.li.rmsPct.toFixed(1)} % rms</td></tr>}
          </tbody></table>
          {(rep.cmFit.minPhase || rep.dmFit?.minPhase) && <div class="insp-note">{tr("A magnitude-only table has no phase: it is rebuilt from the magnitude as a minimum-phase impedance (Bode’s gain-phase relation), which a passive choke without delay is. Rows with R and X give the phase directly and fit tighter.")}</div>}
          {(rep.cmFit.betweenDb ?? 0) > 6 && <div class="insp-note xf-err">{tr("Between your points the fitted curve leaves the straight line joining them by up to")} {rep.cmFit.betweenDb!.toFixed(0)} {tr("dB near")} {eng(rep.cmFit.betweenF ?? 0, 'Hz')}{uiText(": a fit that is good at the points can swing between them. Add points there (about 8 per decade) before relying on the attenuation near it.")}</div>}
          {rep.cmFit.rmsDb > 1.5 && <div class="insp-note xf-err">{tr("The common-mode fit is loose (")}{rep.cmFit.rmsDb.toFixed(1)} {tr("dB rms): add points near the resonances, or check the units.")}</div>}
        </div>
      )}
    </div>
  );
}
