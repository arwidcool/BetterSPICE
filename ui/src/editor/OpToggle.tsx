import { uiText } from '@/locales/language';
// The operating point result's "Show on schematic" switch (editor/oplabels.ts); View > Operating point on the
// schematic is the same switch.
import { opOnSchematic } from './oplabels';

export function OpOnSchematicToggle() {
  const on = opOnSchematic.value;
  return (
    <label class="op-show" title={uiText("Write each net's DC voltage and each two-pin part's current on the schematic (View > Operating point on the schematic). They go away when the circuit changes.")}
      style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12px', fontWeight: 500, color: on ? 'var(--text)' : 'var(--muted)', whiteSpace: 'nowrap', cursor: 'pointer' }}>
      <input type="checkbox" checked={on} style={{ accentColor: 'var(--accent)', margin: 0 }} onChange={e => { opOnSchematic.value = (e.currentTarget as HTMLInputElement).checked; }} />{uiText("Show on schematic")}</label>
  );
}
