import { uiText } from '@/locales/language';
// The Inspector's Name field of a probe: the user's own name, shown instead of the automatic one wherever the probe
// appears (schematic tag, scopes, Analysis view, measurements, exports, agent tools: engine/probeName.ts). Empty = the
// automatic name, which stays as the placeholder and the tooltip.
import type { BscProbe } from '@/engine/types';
import { doc } from '@/state/circuit';
import { customName, nameClash } from '@/engine/probeName';
import { renameProbe } from '@/state/probeNames';

export function ProbeNameField({ probe }: { probe: BscProbe }) {
  const pair = typeof probe.pair === 'string' && probe.pair ? doc.value.probes.filter(q => q.pair === probe.pair) : [];
  const auto = pair.length > 1 ? probe.label.replace(/^[VI] (?=\S)/, '') : probe.label;
  const own = customName(probe);
  const cur = own === null ? '' : pair.length > 1 ? own.replace(/^[VI] (?=\S)/, '') : own;
  const clash = own ? nameClash(doc.value.probes, probe, own) : null;
  const done = (t: HTMLInputElement) => { if (t.value.trim() !== cur) renameProbe(probe, t.value); };
  return (
    <div class="insp-field">
      <label class="insp-lab" for="f-probe-name" title={uiText("Automatic name: {1}", auto)}>{uiText("Name")}</label>
      {/* uncontrolled: the Inspector redraws with every live frame and a controlled value would undo the typing */}
      <input key={probe.label + '|' + cur} id="f-probe-name" class="input insp-in" defaultValue={cur} placeholder={auto} title={uiText("Your name for this probe, shown in the scope, the Analysis view, measurements and exports. Empty: the automatic name {1}", auto)}
        onKeyDown={e => { const t = e.currentTarget as HTMLInputElement; if (e.key === 'Enter') t.blur(); else if (e.key === 'Escape') { t.value = cur; t.blur(); } e.stopPropagation(); }}
        onBlur={e => done(e.currentTarget as HTMLInputElement)} />
      <span class={'insp-note' + (clash ? ' bad' : '')}>{clash ? `${clash}. Pick another name to tell them apart.` : own ? uiText("Automatic name: {1}", auto) : uiText("Empty: the automatic name")}</span>
    </div>
  );
}
