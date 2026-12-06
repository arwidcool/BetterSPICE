import { uiText, tr } from '@/locales/language';
// Center canvas slot: the editor canvas, the AI presence bar and the engine state pills.
import { computed, effect, signal } from '@preact/signals';
import { halted, diags, doc } from './adapters';
import { AgentPresence } from './AgentPresence';
import { EditorCanvas } from './editor-slot';
import { EnergyLedger } from './EnergyLedger';
import { runCommand, hotkeyOf } from './commands';
import { placeItem, DRAG_MIME } from '@/panels/library/place';
import { tool } from '@/state/circuit';
import { sheetIsBlank } from './sheetBlank';

/** A sheet with no parts yet (and no module box, whose circuit is inside): nothing to diagnose. "No ground" and the JS-engine fallback it triggers made the first
 *  screen of a new circuit look broken. */
export const emptySheet = computed(() => doc.value.parts.length === 0 && !(doc.value.sheets?.length));
/** Diagnostics as the shell shows them (status bar, Diagnostics panel, halt pill): none for an empty sheet. */
export const shownDiags = computed(() => (emptySheet.value ? [] : diags.value));
/** Edits have paused for 1.5 s. A pin left open while drawing is normal: the canvas waits that long before it draws the
 *  open dot, and the badges wait too (they jumped to 6 while an optocoupler and a source were being wired). */
const quiet = signal(true);
let quietTimer: ReturnType<typeof setTimeout> | undefined;
effect(() => { doc.value; quiet.value = false; clearTimeout(quietTimer); quietTimer = setTimeout(() => { quiet.value = true; }, 1500); });
/** Diagnostics the badges count (status bar, dock tab): open pins only once the edits pause. */
export const badgeDiags = computed(() => (quiet.value ? shownDiags.value : shownDiags.value.filter(d => d.code !== 'E_UNCONNECTED_PIN')));
/** The error that stopped the engine (first error diagnostic), or null while it can run. */
export const haltReason = computed(() => (halted.value && !emptySheet.value ? shownDiags.value.find(d => d.severity === 'error')?.code ?? 'error' : null));

/** A library tile or row dropped on the canvas: start placing it and drop it at the pointer (a press there, as a click
 *  would; the tool stays on, as after any placement). */
function onDragOver(e: DragEvent) {
  if (e.dataTransfer?.types.includes(DRAG_MIME)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; }
}
async function onDrop(e: DragEvent) {
  const raw = e.dataTransfer?.getData(DRAG_MIME);
  if (!raw) return;
  e.preventDefault();
  const { clientX, clientY } = e;
  if (!(await placeItem(JSON.parse(raw)))) return;
  const c = document.querySelector<HTMLCanvasElement>('.bs-editor canvas[tabindex]');
  c?.dispatchEvent(new MouseEvent('mousedown', { clientX, clientY, button: 0, bubbles: true }));
  window.dispatchEvent(new MouseEvent('mouseup', { clientX, clientY, button: 0 }));
}

export function CanvasSlot() {
  const why = haltReason.value;
  // the keys as the user has them now (Help > Keyboard shortcuts rebinds them)
  const placeKeys = ['place.res', 'place.cap', 'place.ind', 'place.vdc', 'tool.gnd'].map(hotkeyOf).filter(Boolean);
  const wireKey = hotkeyOf('tool.wire'), paletteKey = hotkeyOf('palette'), exKey = hotkeyOf('examples.open');
  return (
    <main class="canvas" aria-label={tr("Schematic")} onDragOver={onDragOver} onDrop={onDrop}>
      <EditorCanvas />
      {/* not while placing or drawing: its buttons sit at the centre, where the first part is usually dropped */}
      {/* and only while nothing at all is drawn: a sheet of power flags or wires is no longer empty to look at */}
      {emptySheet.value && sheetIsBlank(doc.value) && tool.value.kind === 'select' && (
        <div class="empty-hint" role="note">
          <b>{uiText("Empty sheet")}</b>
          <span>{placeKeys.length > 0 && <>{tr("Press")} {placeKeys.map(k => <><kbd>{k}</kbd>{' '}</>)}{tr("to place a part,")} </>}{wireKey && <><kbd>{wireKey}</kbd> {tr("to wire,")} </>}{placeKeys.length || wireKey ? tr("or click") : tr("Click")} {tr("a part in the library.")}</span>
          {paletteKey && <span>{paletteKey.split('+').map(k => <><kbd>{k}</kbd>{' '}</>)}{tr("finds every command.")}</span>}
          <span class="empty-acts"><button class="btn2 sm" onClick={() => runCommand('examples.open')}>{tr("Open an example")}{exKey && <> <kbd>{exKey}</kbd></>}</button><button class="btn2 sm" onClick={() => runCommand('file.import')}>{tr("Import KiCad / EasyEDA…")}</button></span>
        </div>
      )}
      <AgentPresence />
      <EnergyLedger />
      {/* only a halt is shown on the canvas: the Running / Paused and engine pills covered parts in Split and repeated the
          toolbar's Run button and the status bar, which now says running / paused (QL-17) */}
      {why && <div class="ctag">
        <button class="pill halt" title={tr("The engine stopped on an error: open Diagnostics")} onClick={() => runCommand('view.diagnostics')}><i class="err" />{tr("Halted ·")} {why}</button>
      </div>}
    </main>
  );
}
