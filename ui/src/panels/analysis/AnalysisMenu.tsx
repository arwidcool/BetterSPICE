import { uiText, tr } from '@/locales/language';
// Right-click menu of the Analysis plot: the live scope's menu (scope/ScopeMenu.tsx) for a finished run. Same look and
// classes; the entries that only mean something for a scrolling live picture (trigger, hold, faster / slower, clear
// history, scope management) are left out.
import { useEffect, useRef, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import { SWATCHES } from '@/panels/scope/scope-options';
import type { AnScale } from './view-options';
import { ScaleLimits } from '@/panels/scope/ScaleLimits';
import type { Limits } from '@/panels/scope/scale-limits';

export interface MenuTrace { name: string; label: string; unit: string; hidden: boolean; colour: string; fft: boolean; /** why FFT is off for this trace */ fftWhy?: string;
  /** a probe of the circuit: whether its value shows on the schematic (undefined: a trace added to the plot only) */ onSchematic?: boolean;
  /** the pane (0-based) it is in, when the plot has panes to move traces between */ pane?: number }

export interface AnalysisMenuProps {
  at: { x: number; y: number }; doc: Document;
  traces: MenuTrace[];
  /** traces taken off the plot with Remove (Restore brings them back) */
  removed: number;
  scale: AnScale; fitY: boolean; limits: Limits; stacked: boolean; split: boolean; overlay: boolean; canOverlay: boolean; stats: boolean; cursors: boolean; zoomed: boolean;
  /** a plot is shown (zoom and export need one) */
  hasData: boolean;
  /** the menu of one trace (right-click on its name in the legend) instead of the plot's */
  only?: string;
  /** the transient plot's panes (n of them; `custom`: arranged by the user, else the automatic layout): adds the pane entries */
  panes?: { n: number; custom: boolean };
  actions: {
    toggleHidden(name: string): void; rename(name: string, to: string): void; setColour(name: string, c: string): void;
    remove(name: string): void; restore(): void; fft(name: string): void;
    setScale(m: AnScale): void; setFitY(on: boolean): void; setLimits(l: Limits): void; setStacked(on: boolean): void; setSplit(on: boolean): void; setOverlay(on: boolean): void; setStats(on: boolean): void; setCursors(on: boolean): void;
    zoom(dir: 1 | -1): void; resetZoom(): void; csv(): void; png(): void;
    toggleOnSchematic(name: string): void;
    /** with `panes` */
    addPane?(): void; autoPanes?(): void; removePane?(k: number): void; moveToPane?(name: string, k: number): void;
  };
  onClose: () => void;
}

export function AnalysisMenu({ at, doc, traces, removed, scale, fitY, limits, stacked, split, overlay, canOverlay, stats, cursors, zoomed, hasData, only, panes, actions: a, onClose }: AnalysisMenuProps) {
  const view = doc.defaultView ?? window;
  const ref = useRef<HTMLDivElement>(null);
  // groups open one at a time, as in the scope's menu; Traces is open at first
  const [open, setOpen] = useState<string>('traces');
  const [renaming, setRenaming] = useState<string | null>(null);

  // close on outside click / Esc; keep the menu inside the window
  useEffect(() => {
    const down = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) onClose(); };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); onClose(); }
      // a trace's own menu: Delete takes it off the plot (not while renaming it)
      else if (only && e.key === 'Delete' && !(e.target instanceof HTMLInputElement)) { e.preventDefault(); a.remove(only); onClose(); }
    };
    view.addEventListener('mousedown', down, true); view.addEventListener('keydown', key, true);
    return () => { view.removeEventListener('mousedown', down, true); view.removeEventListener('keydown', key, true); };
  }, []);
  useEffect(() => {
    const el = ref.current; if (!el) return;
    const r = el.getBoundingClientRect();
    if (r.right > view.innerWidth - 8) el.style.left = Math.max(8, view.innerWidth - 8 - r.width) + 'px';
    if (r.bottom > view.innerHeight - 8) el.style.top = Math.max(8, view.innerHeight - 8 - r.height) + 'px';
  });

  const act = (f: () => void) => () => { f(); onClose(); };
  const ck = (on: boolean) => <span class="ck">{on ? '✓' : ''}</span>;
  const group = (id: string, label: string, content: () => preact.ComponentChildren) => (
    <>
      <button class="ctx-group" aria-expanded={open === id} onClick={() => setOpen(open === id ? '' : id)}><span class="ck">{open === id ? '▾' : '▸'}</span>{label}<span /></button>
      {open === id && <div class="ctx-sub">{content()}</div>}
    </>
  );

  const one = only ? traces.find(t => t.name === only) : undefined;
  if (one) {
    const t = one;
    return createPortal(
      <div ref={ref} class="drop ctx-menu" role="menu" aria-label={uiText("{1} options", t.label)} style={{ left: at.x + 'px', top: at.y + 'px' }}>
        <div class="ctx-h">{t.label}</div>
        <button role="menuitem" title={tr("Take it off the plot (the circuit and its probe stay)")} onClick={act(() => a.remove(t.name))}><span />{tr("Remove from plot")}<kbd>Del</kbd></button>
        <button role="menuitemcheckbox" aria-checked={t.hidden} onClick={act(() => a.toggleHidden(t.name))}>{ck(t.hidden)}{tr("Hide (keep in the run)")}<span /></button>
        {t.onSchematic !== undefined && <button role="menuitemcheckbox" aria-checked={t.onSchematic} onClick={act(() => a.toggleOnSchematic(t.name))}>{ck(t.onSchematic)}{tr("Show value on the schematic")}<span /></button>}
        {renaming === t.name
          ? <input class="input ctx-rename" aria-label={uiText("New name for {1}", t.label)} value={t.label} ref={el => el?.focus()}
              onKeyDown={e => { if (e.key === 'Enter') { a.rename(t.name, (e.currentTarget as HTMLInputElement).value); onClose(); } else if (e.key === 'Escape') { e.stopPropagation(); setRenaming(null); } }} />
          : <button onClick={() => setRenaming(t.name)}><span />{uiText("Rename…")}<span /></button>}
        <div class="ctx-trace"><span class="ctx-note">{tr("Colour")}</span><span class="ctx-swatches" role="group" aria-label={uiText("Colour of {1}", t.label)}>
          {SWATCHES.map(c => <button key={c} class={'sw' + (t.colour === c ? ' on' : '')} title={c ? uiText("Colour") : uiText("Default colour (by order)")} style={{ background: c || 'transparent' }} onClick={() => a.setColour(t.name, c)}>{c ? '' : '×'}</button>)}
        </span></div>
        {canOverlay && !stacked && <button onClick={act(() => a.setOverlay(!overlay))}>{ck(overlay)}{tr("Currents on the voltage chart (right axis)")}<span /></button>}
        <hr />
        {panes && a.moveToPane && <>
          {Array.from({ length: panes.n }, (_, k) => k).filter(k => k !== t.pane).map(k => <button key={k} onClick={act(() => a.moveToPane!(t.name, k))}><span />{tr("Move to pane")} {k + 1}<span /></button>)}
          <button onClick={act(() => a.moveToPane!(t.name, panes.n))}><span />{tr("Move to a new pane")}<span /></button>
        </>}
        <button disabled={!t.fft} title={t.fft ? uiText("Spectrum of {1}: opens the FFT analysis for it", t.label) : t.fftWhy ?? uiText("A spectrum needs a probe of a transient run")} onClick={act(() => a.fft(t.name))}><span />{uiText("Spectrum (FFT)")}<span /></button>
      </div>,
      doc.body,
    );
  }

  return createPortal(
    <div ref={ref} class="drop ctx-menu" role="menu" aria-label={tr("Plot options")} style={{ left: at.x + 'px', top: at.y + 'px' }}>
      <div class="ctx-h">{tr("Plot")}</div>
      {group('traces', `Traces (${traces.length})`, () => <>
        {traces.length === 0 && <div class="ctx-note">{removed ? uiText("Every trace was removed from the plot.") : uiText("No traces in this plot.")}</div>}
        {traces.map(t => (
          <div class="ctx-trace" key={t.name}>
            {renaming === t.name
              ? <input class="input ctx-rename" aria-label={uiText("New name for {1}", t.label)} value={t.label} ref={el => el?.focus()}
                  onKeyDown={e => { if (e.key === 'Enter') { a.rename(t.name, (e.currentTarget as HTMLInputElement).value); onClose(); } else if (e.key === 'Escape') { e.stopPropagation(); setRenaming(null); } }} />
              : <button role="menuitemcheckbox" aria-checked={!t.hidden} title={t.hidden ? uiText("Show this trace") : uiText("Hide this trace")} onClick={() => a.toggleHidden(t.name)}>{ck(!t.hidden)}<span>{t.label}</span><span /></button>}
            <button class="mini" title={uiText("Rename {1}", t.label)} onClick={() => setRenaming(t.name)}>{uiText("Rename")}</button>
            <span class="ctx-swatches" role="group" aria-label={uiText("Colour of {1}", t.label)}>
              {SWATCHES.map(c => <button key={c} class={'sw' + (t.colour === c ? ' on' : '')} title={c ? uiText("Colour") : uiText("Default colour (by order)")} style={{ background: c || 'transparent' }} onClick={() => a.setColour(t.name, c)}>{c ? '' : '×'}</button>)}
            </span>
            <button class="mini" disabled={!t.fft} title={t.fft ? uiText("Spectrum of {1}: opens the FFT analysis for it", t.label) : t.fftWhy ?? uiText("A spectrum needs a probe of a transient run")} onClick={act(() => a.fft(t.name))}>FFT</button>
            <button class="mini" title={uiText("Take {1} off the plot (the circuit and its probe stay)", t.label)} onClick={() => a.remove(t.name)}>{tr("Remove")}</button>
          </div>
        ))}
        {removed > 0 && <button onClick={act(a.restore)}><span />{tr("Show the")} {removed} {tr("removed trace")}{removed > 1 ? 's' : ''} {tr("again")}<span /></button>}
      </>)}
      {group('scale', 'Scale', () => <>
        <button onClick={act(() => a.setScale('auto'))}>{ck(scale === 'auto')}{tr("Auto fit (the zoomed window)")}<span /></button>
        <button onClick={act(() => a.setFitY(!fitY))}>{ck(fitY)}{tr("Fit Y to the zoomed view")}<span /></button>
        <button onClick={act(() => a.setScale('max'))}>{ck(scale === 'max')}{tr("Max hold (the whole run's range)")}<span /></button>
        <button onClick={act(() => a.setScale('fixed'))}>{ck(scale === 'fixed')}{tr("Fix current scale")}<span /></button>
        <button onClick={() => a.setScale('manual')}>{ck(scale === 'manual')}{tr("Manual min and max")}<span /></button>
        <ScaleLimits units={[...new Set(traces.map(t => t.unit))]} value={limits} onChange={a.setLimits} />
      </>)}
      {group('display', 'Display', () => <>
        <button onClick={act(() => a.setStacked(!stacked))}>{ck(stacked)}{tr("Stack traces (one pane each)")}<span /></button>
        <button onClick={act(() => a.setSplit(!split))} disabled={stacked}>{ck(split)}{tr("One pane per unit")}<span /></button>
        <button onClick={act(() => a.setOverlay(!overlay))} disabled={!canOverlay || stacked} title={canOverlay ? '' : uiText("Needs voltage and current traces")}>{ck(overlay && canOverlay)}{tr("Currents on the voltage chart (right axis)")}<span /></button>
        <button onClick={act(() => a.setStats(!stats))}>{ck(stats)}{tr("Show stats (max, min, RMS, freq, duty)")}<span /></button>
        <button onClick={act(() => a.setCursors(!cursors))}>{ck(cursors)}{tr("Cursors")}<span /></button>
      </>)}
      {panes && a.addPane && group('panes', `Panes${panes.custom ? ` (${panes.n})` : ''}`, () => <>
        <button onClick={act(a.addPane!)}><span />{tr("Add a pane")}<span /></button>
        <button onClick={act(a.autoPanes!)} disabled={!panes.custom}>{ck(!panes.custom)}{tr("Automatic panes (by unit)")}<span /></button>
        {panes.custom && panes.n > 1 && Array.from({ length: panes.n }, (_, k) => <button key={k} onClick={act(() => a.removePane!(k))}><span />{tr("Remove pane")} {k + 1}<span /></button>)}
        <div class="ctx-note">{tr("Drag a trace name onto a pane to move it")}</div>
      </>)}
      {group('zoom', 'Zoom', () => <>
        <button onClick={act(() => a.zoom(1))} disabled={!hasData}><span />{tr("Zoom in")}<span /></button>
        <button onClick={act(() => a.zoom(-1))} disabled={!hasData}><span />{tr("Zoom out")}<span /></button>
        <button onClick={act(a.resetZoom)} disabled={!hasData}><span />{tr("Reset zoom")}{zoomed ? '' : " " + uiText("(not zoomed)")}<span /></button>
      </>)}
      <hr />
      <button onClick={act(a.csv)} disabled={!hasData}><span />{tr("Export CSV")}{zoomed ? " " + uiText("(zoomed window)") : ''}<span /></button>
      <button onClick={act(a.png)} disabled={!hasData}><span />{tr("Save as PNG")}<span /></button>
    </div>,
    doc.body,
  );
}
