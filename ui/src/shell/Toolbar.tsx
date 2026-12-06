import { uiText, tr } from '@/locales/language';
import { commandLabel } from './commandLabels';
// Toolbar: all groups from the approved design. Low-priority groups fold into a "More" menu when the window is narrow,
// so nothing is ever clipped.
import { computed } from '@preact/signals';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import { activeTool, openMenu } from '@/state/ui';
import { getCommand, runCommand, commandsVersion, hotkeyParen, hotkeyOf, type Command } from './commands';
import { stepValues, analysisProgress } from '@/panels/analysis/engineRun';
import { showPct } from '@/panels/analysis/timeLeft';
import { stepMode, stepCount } from '@/panels/analysis/stepRuns';
import { Icon } from './icons';
import { running, speed, simTime, dt, sim } from './adapters';
import { circuitEmpty, EMPTY_RUN } from '@/state/sim';
import { currentSpeed, setCurrentSpeed, energyView } from '@/editor/signals';
import { fitCurrentSpeed } from './currentSpeed';
import { eng, parseEng } from './format';
import { probeMeter } from '@/state/circuit';
import { EngInput } from './EngInput';
import { Timebase, tbUnit, tbName } from './Timebase';
import { haltReason } from './CanvasSlot';
import { MenuItems } from './MenuBar';
import { analysisParams, setParam, analysisBusy, runStatus, cancelAnalysis, analysisKind, autoStepNow } from '@/panels/analysis/state';
import '@/panels/analysis/autostep.css';
import { openDialog } from '@/state/ui';
/** the toolbar's .ac / .step buttons show their settings: a click edits them (their keys run them) */
const openSetup = (k: 'ac' | 'step') => { analysisKind.value = k; openDialog('simsetup'); };
const SIMBTN_W = { width: '9.6em', justifyContent: 'center' };

function TB({ cmd, icon, on }: { cmd: string; icon: string; on?: boolean }) {
  const c = getCommand(cmd);
  const dis = c?.enabled ? !c.enabled() : false;
  const title = c ? commandLabel(c) + (c.hotkey ? ` (${c.hotkey.split(' / ')[0]})` : '') : cmd;
  return <button class={'tb' + (on ? ' on' : '')} title={title} aria-label={c ? commandLabel(c) : cmd} disabled={dis} onClick={() => runCommand(cmd)}><Icon name={icon} /></button>;
}

/** `compact`: a narrower form the toolbar uses before it folds the group into More (`est`: its width before measured). */
interface Group { id: string; prio: number; cmds: string[]; render: () => ComponentChildren; cls?: string; compact?: { render: () => ComponentChildren; est: number } }

const simTimeText = computed(() => eng(simTime.value, 's', 4));
const dtText = computed(() => eng(dt.value, 's'));
/** Compact timebase: "10 ms/s ▾", the full slider / value / unit in a popover. */
function CompactTimebase() {
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const pop = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!at) return;
    // a value being typed is committed first (its blur): closing removed the field before it ever blurred
    const off = (e: MouseEvent) => {
      if (pop.current?.contains(e.target as Node) || (e.target as HTMLElement).closest?.('.tbc')) return;
      if (pop.current?.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
      setAt(null);
    };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); setAt(null); } };
    window.addEventListener('mousedown', off, true); window.addEventListener('keydown', esc, true);
    return () => { window.removeEventListener('mousedown', off, true); window.removeEventListener('keydown', esc, true); };
  }, [at]);
  const u = tbUnit.value;
  return (
    <>
      <button class="tbc" aria-expanded={!!at} title={tr("Timebase: simulated time per real second (click to change)")}
        onClick={e => { if (at) { setAt(null); return; } const r = (e.currentTarget as HTMLElement).getBoundingClientRect(); setAt({ x: r.left, y: r.bottom + 6 }); }}>
        <small>{uiText("Timebase")}</small><span class="figure">{Number((speed.value / u).toPrecision(4))} {tbName(u)}/s</span><span class="tbc-arrow">▾</span>
      </button>
      {at && <div ref={pop} class="tb-pop" style={{ left: `${at.x}px`, top: `${at.y}px` }}><Timebase /></div>}
    </>
  );
}

function stepLabel(): string {
  const p = analysisParams.value.step;
  const n = stepCount(p, x => stepValues(x).values.length), m = stepMode(p);
  return `${m === 'temp' ? 'Temp' : m === 'corners' ? 'Corners' : (p.param || '').split('.')[0]} ×${n}`;
}
function acLabel(): string {
  const p = analysisParams.value.ac;
  return `${eng(parseEng(p.fStart), 'Hz')}–${eng(parseEng(p.fStop), 'Hz')}`;
}

const GROUPS: Group[] = [
  { id: 'file', prio: 7, cmds: ['file.new', 'file.open', 'file.save', 'file.import'], render: () => <><TB cmd="file.new" icon="new" /><TB cmd="file.open" icon="open" /><TB cmd="file.save" icon="save" /><TB cmd="file.import" icon="import" /></> },
  { id: 'undo', prio: 9.8, cmds: ['edit.undo', 'edit.redo'], render: () => <><TB cmd="edit.undo" icon="undo" /><TB cmd="edit.redo" icon="redo" /></> },
  { id: 'clip', prio: 4, cmds: ['edit.cut', 'edit.copy', 'edit.paste'], render: () => <><TB cmd="edit.cut" icon="cut" /><TB cmd="edit.copy" icon="copy" /><TB cmd="edit.paste" icon="paste" /></> },
  { id: 'xform', prio: 5, cmds: ['edit.rotate', 'edit.mirror', 'edit.delete'], render: () => <><TB cmd="edit.rotate" icon="rotate" /><TB cmd="edit.mirror" icon="mirror" /><TB cmd="edit.delete" icon="del" /></> },
  { id: 'zoom', prio: 3, cmds: ['view.zoomIn', 'view.zoomOut', 'view.fit'], render: () => <><TB cmd="view.zoomIn" icon="zin" /><TB cmd="view.zoomOut" icon="zout" /><TB cmd="view.fit" icon="fit" /></> },
  // Select, Wire and Probe never fold (prio Infinity): without them the canvas cannot be used from the toolbar
  { id: 'draw', prio: Infinity, cmds: ['tool.select', 'tool.wire', 'tool.probe', 'tool.meter'], render: () => <>
    <TB cmd="tool.select" icon="select" on={activeTool.value === 'select'} /><TB cmd="tool.wire" icon="wire" on={activeTool.value === 'wire'} />
    <TB cmd="tool.probe" icon="probe" on={activeTool.value === 'probe' && !probeMeter.value} /><TB cmd="tool.meter" icon="meter" on={activeTool.value === 'probe' && probeMeter.value} /></> },
  { id: 'draw2', prio: 8, cmds: ['tool.bus', 'tool.gnd', 'tool.power'], render: () => <>
    <TB cmd="tool.bus" icon="bus" on={activeTool.value === 'bus'} /><TB cmd="tool.gnd" icon="gnd" />
    <TB cmd="tool.power" icon="power" on={activeTool.value === 'power'} /></> },
  { id: 'nets', prio: 3.5, cmds: ['tool.label', 'tool.global', 'tool.port', 'tool.busEntry'], render: () => <>
    <TB cmd="tool.label" icon="label" on={activeTool.value === 'label'} /><TB cmd="tool.global" icon="global" on={activeTool.value === 'global'} />
    <TB cmd="tool.port" icon="port" on={activeTool.value === 'port'} /><TB cmd="tool.busEntry" icon="busEntry" on={activeTool.value === 'busEntry'} /></> },
  { id: 'graphics', prio: 2.5, cmds: ['tool.text', 'tool.line', 'tool.rect', 'tool.circle'], render: () => <>
    <TB cmd="tool.text" icon="text" /><TB cmd="tool.line" icon="line" /><TB cmd="tool.rect" icon="rect" /><TB cmd="tool.circle" icon="circle" /></> },
  { id: 'run', prio: 11, cls: 'wide', cmds: ['sim.toggle', 'sim.step', 'sim.reset'], render: () => <>
    {haltReason.value
      ? <button class="run halt" aria-label={uiText("Halted on {1}: open Diagnostics", haltReason.value)} title={uiText("The engine stopped on {1}: open Diagnostics", haltReason.value)} onClick={() => runCommand('view.diagnostics')}>
          <Icon name="close" size={16} />{uiText("Halted")}</button>
      : circuitEmpty.value
        // an empty schematic has nothing to run: Run is off (and says why) until a part is placed
        ? <button class="run" disabled aria-label={uiText("Run the live simulation. {1}", EMPTY_RUN)} title={EMPTY_RUN}><Icon name="play" size={16} />{tr("Run")}</button>
        : <button class="run" aria-label={uiText("Run or pause the live simulation{1}", hotkeyParen('sim.toggle'))} title={uiText("Live simulation: runs as you edit. Run or pause{1}", hotkeyParen('sim.toggle'))} onClick={() => runCommand('sim.toggle')}>
          <Icon name={running.value ? 'pause' : 'play'} size={16} />{tr(running.value ? "Pause" : "Run")}</button>}
    <TB cmd="sim.step" icon="step" /><TB cmd="sim.reset" icon="reset" />
    <div class="read"><small>{uiText("Sim time")}</small><span class="figure">{simTimeText}</span></div></> },
  { id: 'speed', prio: 9.5, cls: 'wide', cmds: ['sim.speed1000', 'sim.speed100', 'sim.speed10', 'sim.speed1'], render: () => <Timebase />, compact: { render: () => <CompactTimebase />, est: 120 } },
  // the current-dot speed slider stays with the timebase: it folds only after File and the bus / ground / power tools
  { id: 'dots', prio: 9.4, cls: 'wide', cmds: ['view.currentFaster', 'view.currentSlower', 'view.currentFit', 'view.currentReset'], render: () => (
    <div class="speedgrp" role="group" aria-label={tr("Current dot speed")} title={tr("How fast the current dots move (display only, the simulation is unchanged)")}>
      <small>{uiText("Current")}</small>
      <input type="range" class="speed-range short" aria-label={uiText("Current dot speed slider")} min={-2} max={2} step={0.02}
        value={Math.log10(currentSpeed.value)} onInput={e => { const lg = Number((e.currentTarget as HTMLInputElement).value); setCurrentSpeed(Math.abs(lg) < 0.04 ? 1 : Number(Math.pow(10, lg).toPrecision(2))); }}
        onDblClick={() => setCurrentSpeed(1)} />
      <span class="speed-val">{currentSpeed.value >= 10 ? Math.round(currentSpeed.value) : currentSpeed.value.toPrecision(2)}×</span>
      <button class="mini-btn" title={tr("Fit the dot speed to the selected parts (or the whole circuit): pick a part to study its current")} onClick={fitCurrentSpeed}>{tr("Fit")}</button>
    </div>) },
  { id: 'energy', prio: 9.3, cmds: ['view.energy'], render: () => <TB cmd="view.energy" icon="energy" on={energyView.value} /> },
  { id: 'dt', prio: 2, cmds: [], render: () => <div class="read" style={{ minWidth: '76px' }}><small>{uiText("Timestep")}</small><span class="figure">{dtText}</span></div> },
  { id: 'simulate', prio: 10, cmds: ['sim.simulate', 'sim.setup'], render: () => <SimulateGroup />, compact: { render: () => <SimulateGroup compact />, est: 280 } },
  { id: 'ac', prio: 1, cmds: ['analysis.ac'], render: () => <button class="anbtn" title={uiText("AC sweep setup{1}", hotkeyOf('analysis.ac') ? ` (${hotkeyOf('analysis.ac')} runs it)` : '')} onClick={() => openSetup('ac')}><code>.ac</code>{acLabel()}</button> },
  { id: 'step', prio: 0, cls: 'last', cmds: ['analysis.step'], render: () => <button class="anbtn" title={uiText("Parameter step setup{1}", hotkeyOf('analysis.step') ? ` (${hotkeyOf('analysis.step')} runs it)` : '')} onClick={() => openSetup('step')}><code>.step</code>{stepLabel()}</button> },
];

const abovePos = (x: number) => (x > 0 ? null : 'must be above zero');
/** "Simulate for [200 ms] max step [1 µs] [Simulate F5]"; compact: the fields without their labels (named in the tooltip). */
function SimulateGroup({ compact = false }: { compact?: boolean }) {
    const p = analysisParams.value.tran;
    return <div class="simgrp" title={compact ? uiText("Simulate for (stop time) · maximum step") : undefined}>
      {!compact && <span class="simlab">{tr("Simulate for")}</span>}
      <EngInput class="simfield" label={uiText("Simulate for")} unit="s" value={p.stop} validate={abovePos} onChange={v => setParam('tran', 'stop', v)} />
      {!compact && <span class="simlab">{uiText("max step")}</span>}
      {(() => {
        // empty = Auto: the step the circuit asks for, shown in the field, the reason on hover
        const ms = p.maxStep ?? '', a = autoStepNow(), auto = a && ms.trim() === '' ? `Auto ${eng(a.value, 's').replace(/⁠/g, '')}` : 'Auto';
        return <span title={a && ms.trim() === '' ? uiText("Maximum step: Auto, {1}. Type a value to set your own.", a.reason) : uiText("Maximum step. Empty or auto: chosen from the circuit.")}>
          <EngInput class="simfield" label={uiText("Maximum step")} unit="s" value={ms.trim().toLowerCase() === 'auto' ? '' : ms} validate={abovePos} onChange={v => setParam('tran', 'maxStep', v)} unset={auto} onUnset={() => setParam('tran', 'maxStep', '')} />
        </span>;
      })()}
      {analysisBusy.value
        // one width running or idle (QL-26): the toolbar does not shift when a run starts
        ? <button class="simbtn busy" style={SIMBTN_W} title={uiText("A simulation is running ({1} s): click to cancel it", ((runStatus.value?.elapsedMs ?? 0) / 1000).toFixed(0))} onClick={cancelAnalysis}>
            <span class="simspin" />{(() => { const p = runStatus.value?.percent ?? (analysisProgress.value != null ? analysisProgress.value * 100 : null); return p != null && p < 99.95 && !runStatus.value?.engineDone && !runStatus.value?.poolDone ? `${showPct(p)} %` : `${((runStatus.value?.elapsedMs ?? 0) / 1000).toFixed(0)} s`; })()}{" " + uiText("· Cancel")}</button>
        : <button class="simbtn" style={SIMBTN_W} disabled={circuitEmpty.value} title={circuitEmpty.value ? EMPTY_RUN : uiText("Simulate: an accurate transient run for the Analysis view{1}", hotkeyParen('sim.simulate'))} onClick={() => runCommand('sim.simulate')}><Icon name="simgo" size={16} />{tr("Simulate")}{hotkeyOf('sim.simulate') && <> <kbd>{hotkeyOf('sim.simulate')}</kbd></>}</button>}
    </div>;
}

/** Groups at or above this priority (File and up) are kept by compacting the timebase and Simulate first. */
const COMPACT_BEFORE = 7;
/** When a group with a compact form shrinks: Simulate (its labels) as soon as folding reaches COMPACT_BEFORE; the
 *  timebase slider only when its own turn to fold comes (after File and the bus / ground / power tools), because it
 *  is used all the time. */
const COMPACT_AT: Record<string, number> = { speed: 9.5 };

export function Toolbar() {
  commandsVersion.value;
  const row = useRef<HTMLDivElement>(null);
  const widths = useRef<Record<string, number>>({});
  const compactW = useRef<Record<string, number>>({});
  const [hidden, setHidden] = useState<string[]>([]);
  const [compact, setCompact] = useState<string[]>([]);

  useLayoutEffect(() => {
    const el = row.current!;
    const fit = () => {
      for (const g of el.querySelectorAll<HTMLElement>('[data-group]')) (g.dataset.compact ? compactW : widths).current[g.dataset.group!] = g.offsetWidth;
      const full = (id: string) => widths.current[id] ?? 0;
      const small = (g: Group) => compactW.current[g.id] ?? g.compact!.est;
      const avail = el.clientWidth - 46;
      const total = GROUPS.reduce((s, g) => s + full(g.id), 0);
      let c: string[] = [], h: string[] = [];
      if (total > el.clientWidth) {
        // fold the minor groups first; before File, Undo or the drawing tools would go, Simulate drops its labels; the
        // timebase becomes "10 ms/s ▾" only when its own turn comes (COMPACT_AT), then folding goes on
        let sum = total;
        const byPrio = [...GROUPS].sort((a, b) => a.prio - b.prio);
        const w = (g: Group) => (c.includes(g.id) ? small(g) : full(g.id));
        for (const g of byPrio) {
          if (sum <= avail || g.prio === Infinity) break;
          for (const k of GROUPS) if (k.compact && !c.includes(k.id) && !h.includes(k.id) && g.prio >= (COMPACT_AT[k.id] ?? COMPACT_BEFORE)) { sum -= full(k.id) - small(k); c.push(k.id); }
          if (sum <= avail) break;
          sum -= w(g); h.push(g.id);
        }
        // room left: the full timebase / Simulate first (they outrank what back-fill would bring back), then back-fill:
        // hiding a wide group can leave room for smaller, more important ones hidden before it
        // the timebase slider comes back first
        const restore = [...byPrio].reverse().sort((a, b) => (b.id === 'speed' ? 1 : 0) - (a.id === 'speed' ? 1 : 0));
        for (const g of restore) if (c.includes(g.id) && sum + full(g.id) - small(g) <= avail) { sum += full(g.id) - small(g); c = c.filter(x => x !== g.id); }
        for (const g of [...byPrio].reverse()) if (h.includes(g.id) && sum + w(g) <= avail) { sum += w(g); h = h.filter(x => x !== g.id); }
        h = GROUPS.filter(g => h.includes(g.id)).map(g => g.id);
      }
      if (h.join() !== hidden.join()) setHidden(h);
      if (c.join() !== compact.join()) setCompact(c);
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [hidden, compact]);

  const hiddenCmds: Command[] = GROUPS.filter(g => hidden.includes(g.id)).flatMap((g, gi) =>
    g.cmds.map(id => getCommand(id)).filter((c): c is Command => !!c).map(c => ({ ...c, group: gi })));
  const moreOpen = openMenu.value === '__toolmore';

  return (
    <div class="tool" role="toolbar" aria-label={uiText("Tools")}>
      <div class="tool-row" ref={row}>
        {GROUPS.map(g => hidden.includes(g.id) ? null : compact.includes(g.id)
          ? <div key={g.id + '-c'} class={'tg ' + (g.cls ?? '')} data-group={g.id} data-compact="1">{g.compact!.render()}</div>
          : <div key={g.id} class={'tg ' + (g.cls ?? '')} data-group={g.id}>{g.render()}</div>)}
      </div>
      {hidden.length > 0 && (
        <div class="tool-more">
          <button class="tb" title={tr("More tools")} aria-label={tr("More tools")} aria-expanded={moreOpen} onClick={() => { openMenu.value = moreOpen ? null : '__toolmore'; }}><Icon name="more" /></button>
          {moreOpen && <div class="drop" role="menu"><MenuItems cmds={hiddenCmds} onDone={() => { openMenu.value = null; }} /></div>}
        </div>
      )}
    </div>
  );
}
