import { computed } from '@preact/signals';
import { badgeDiags, emptySheet } from './CanvasSlot';
import { dt, liveMeanDt, usPerStep, nodeCount, fps, engineName, halted, running } from './adapters';
import { eng } from './format';
import { statusStep } from './liveSpeed';
import { runCommand, hotkeyOf, hotkeyParen } from './commands';

/** a command key and what it does, as the user has the key now; nothing when the command has no key */
const keyed = (id: string, what: string) => { const k = hotkeyOf(id); return k ? `${k} ${what}` : ''; };
const joinHints = (parts: string[]) => parts.filter(Boolean).join(' · ');
import { tool, probeMeter } from '@/state/circuit';
import { CATALOG } from '@/editor/symbols/index';
import { isDesktop } from '@/agent/desktop';
import { appInfo, type PspiceInfo } from '@/agent/desktop-shell';
import { lastRunThreads, lastRunKind, threadsLabel, parallelLabel, threadsTip } from '@/state/threads';
import { modelDiags } from '@/state/modelDiags';
import { engineNative } from '@/state/sim';
import { noticeSummary } from '@/panels/library/noticeText';

/** The accurate engine as the backend reports it (desktop: ngspice found or not, from app_info). */
const accurate = computed(() => {
  if (!isDesktop()) return { text: 'built-in engine', ok: true, tip: `In the browser Simulate${hotkeyParen('sim.simulate')} runs the built-in engine, ngspice comes with the desktop app` };
  const i = appInfo.value as { mode?: string; ngspiceFound?: boolean; ngspice?: string; ngspiceFix?: string; pspice?: PspiceInfo };
  // PSpice: Cadence-encrypted vendor models only (under Wine on Linux); without it those parts use fitted models
  const ps = i.pspice;
  const psText = !ps ? '' : ps.found ? ' · PSpice found' : ' · no PSpice';
  const psTip = !ps ? '' : ps.found
    ? ` PSpice found (${ps.path ?? 'pspice.exe'}${ps.via === 'wine' ? `, run under Wine ${ps.wine ?? ''}`.trimEnd() : ''}): parts with Cadence-encrypted vendor models run in PSpice.`
    : ` PSpice not found: parts with Cadence-encrypted vendor models (badge "Needs PSpice") use their fitted behavioural models (approximate). ${ps.steps ?? ''}`.trimEnd();
  if (i.mode !== 'desktop') return { text: 'checking…', ok: true, tip: 'Asking the desktop app whether ngspice is installed' };
  if (i.ngspiceFound === false) return { text: 'ngspice not found', ok: false, tip: `${i.ngspice ?? 'ngspice not found'}. Circuits with vendor subcircuit models cannot run in Simulate without it. ${i.ngspiceFix ?? 'Reinstall BetterSPICE, or set BSPICE_NGSPICE to the ngspice library or its folder.'}` };
  return { text: `${i.ngspice?.replace(/^ngspice-?/i, 'ngspice ') ?? 'ngspice'} ready${psText}`, ok: true, tip: `Simulate${hotkeyParen('sim.simulate')} runs ngspice for circuits with vendor models.${psTip}` };
});

/** What the active placing / drawing tool does and how to leave it (null for the select tool). */
const toolHint = computed<string | null>(() => {
  const t = tool.value;
  switch (t.kind) {
    case 'select': return null;
    case 'place': return `Placing ${t.label || CATALOG[t.type]?.name || t.type}: ${joinHints(['click to drop', hotkeyOf('edit.rotate') ? `its key or ${hotkeyOf('edit.rotate')} rotate` : 'its key rotates', keyed('edit.mirror', 'mirror'), "another part's key switches", 'Esc stops'])}`;
    case 'wire': return 'Wire: click to start, click to bend or end · double-click ends · Esc stops';
    case 'pick': return `${t.prompt} · Esc cancels`;
    case 'bus': return 'Bus: click to start, click to bend or end · Esc stops';
    case 'busEntry': return 'Bus entry: click a member wire end next to the bus · Esc stops';
    case 'probe': return probeMeter.value
      ? 'Meter probe: click a net for its voltage, a two-pin part for its current. Its value shows on the schematic · Esc stops'
      : 'Probe: click a net for its voltage, a two-pin part for its current · Esc stops';
    case 'label': return t.name ? `Net label ${t.name}: click a point to place · Esc stops` : 'Net label: click a point, then type the name · Esc stops';
    case 'power': return `Power flag ${t.net}: click a point to place · Esc stops`;
    case 'global': return 'Global label: click a point, then type the name · Esc stops';
    case 'port': return 'Sheet port: click a point, then type the name · Esc stops';
    case 'graphic': return t.g === 'text' ? 'Text: click where the note goes, then type · Esc stops' : `${t.g[0].toUpperCase() + t.g.slice(1)}: drag to draw · Esc stops`;
    default: return null;
  }
});

/** Parts of the open sheet whose model is retired, or has no live-view fit (so the live view runs a generic device). */
const modelNote = computed(() => noticeSummary(modelDiags.value));

const errs = computed(() => badgeDiags.value.filter(d => d.severity === 'error').length);
const warns = computed(() => badgeDiags.value.filter(d => d.severity !== 'error').length);

export function StatusBar() {
  return (
    <footer class={'status' + (toolHint.value ? ' tooling' : '')}>
      <span title="Live engine: real MNA, Newton, companion models">Engine <b>Live MNA · {emptySheet.value ? 'idle' : engineName.value === 'wasm' ? (engineNative.value ? 'native' : 'WASM') : 'JS'}{emptySheet.value ? '' : halted.value ? ' · halted' : running.value ? ' · running' : ' · paused'}</b></span>
      <span title={accurate.value.tip} class={accurate.value.ok ? undefined : 'warn'}>Accurate <b>{accurate.value.text}</b></span>
      {modelNote.value.generic.length > 0 && <span class="warn" title={`The live view has no fitted values for the vendor model of ${modelNote.value.generic.join(', ')}, so it runs a generic device there; ${isDesktop() ? 'Simulate (F5) runs the vendor model' : 'in the browser Simulate (F5) does too, the desktop app runs the vendor model'}. Open Diagnostics for each part.`}>Live view <b>generic model: {modelNote.value.generic.join(', ')}</b></span>}
      {modelNote.value.retired.length > 0 && <span class="warn" title={`The catalog model of ${modelNote.value.retired.join(', ')} was retired because it does not run, so Simulate cannot load it. Open Diagnostics for the reason.`}>Retired model <b>{modelNote.value.retired.join(', ')}</b></span>}
      <span class="opt" title={statusStep(dt.value, running.value ? liveMeanDt.value : 0).title}>Step <b>{statusStep(dt.value, running.value ? liveMeanDt.value : 0).text}</b></span><span class="opt">Cost <b>{usPerStep.value && !emptySheet.value ? usPerStep.value.toFixed(1) + ' µs/step' : '–'}</b></span>
      <span class="opt">Nodes <b>{nodeCount.value}</b></span>
      <span class="opt opt-wide" title={threadsTip()}>
        {lastRunThreads.value != null && <>{threadsLabel(lastRunThreads.value, lastRunKind.value).lead} <b>{threadsLabel(lastRunThreads.value, lastRunKind.value).count}</b> {threadsLabel(lastRunThreads.value, lastRunKind.value).note && `${threadsLabel(lastRunThreads.value, lastRunKind.value).note} `}· </>}
        {parallelLabel().lead} <b>{parallelLabel().count}</b></span>
      {/* paused, the canvas only redraws on demand: a frame count then reads as "2 fps", which looks broken; an empty
          sheet said "Engine … idle" beside "Render 66 fps" and the last circuit's step cost */}
      <span class="opt">Render <b>{fps.value && running.value && !emptySheet.value ? `${fps.value} fps` : '–'}</b></span>
      <button class="diag" title="Show diagnostics (Alt+6)" onClick={() => runCommand('view.diagnostics')}>
        Diagnostics
        {errs.value > 0 && <span class="count" aria-label={`${errs.value} errors`}>{errs.value}</span>}
        {warns.value > 0 && <span class="count warn" aria-label={`${warns.value} warnings`}>{warns.value}</span>}
        {errs.value + warns.value === 0 && <b>none</b>}
      </button>
      <span class="grow" />
      {toolHint.value ? <span class="hint-keys tool-on" role="status">{toolHint.value}</span>
        : <span class="hint-keys">{joinHints([keyed('sim.toggle', 'run'), keyed('sim.step', 'step'), ['place.res', 'place.cap', 'place.ind', 'place.diode'].map(i => hotkeyOf(i)).filter(Boolean).join(' ') + ' place', keyed('palette', 'everything'), keyed('examples.open', 'examples')])}</span>}
      <button class="f1-hint" title="Hover anything and press F1: the user guide opens at the section that explains it" onClick={() => runCommand('help.guide')}><kbd>F1</kbd> help</button>
    </footer>
  );
}
