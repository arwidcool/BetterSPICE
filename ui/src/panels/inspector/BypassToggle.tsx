import { uiText, tr } from '@/locales/language';
// Inspector: Simulation  [In circuit] [Bypassed: open] [Bypassed: short]. Acts on every selected part that can be
// bypassed (one undo step); a short is offered only when all of them have two pins (editor/bypass.ts).
import { selection, doc } from '@/shell/adapters';
import { bypassOf, canBypass, canShort, type BypassMode } from '@/editor/bypass';
import { setBypass } from '@/editor/bypassCmd';
import type { BscPart } from '@/engine/types';
import { hotkeyParen } from '@/shell/commands';

export function BypassToggle({ part }: { part: BscPart }) {
  if (!canBypass(part)) return null;
  const sel = selection.value;
  const parts = sel.map(i => doc.value.parts.find(p => p.id === i)).filter((p): p is BscPart => !!p && canBypass(p));
  const list = parts.some(p => p.id === part.id) ? parts : [part];
  const modes = new Set(list.map(p => bypassOf(p)));
  const now: BypassMode | null | 'mixed' = modes.size === 1 ? [...modes][0] : 'mixed';
  const shortOk = list.every(canShort);
  const ids = list.map(p => p.id);
  const many = list.length > 1;
  const btn = (mode: BypassMode | null, label: string, title: string, ok = true) => (
    <button type="button" aria-pressed={now === mode} disabled={!ok} title={title}
      data-bypass={mode ?? 'in'} onClick={() => { if (now !== mode) setBypass(ids, mode); }}>{label}</button>
  );
  return (
    <div class="insp-field insp-bypass">
      <span class="insp-lab" id="lab-bypass">{tr("Simulation")}</span>
      <div class="seg" role="group" aria-labelledby="lab-bypass">
        {btn(null, 'In circuit', `${many ? 'The selected parts are' : `${part.id} is`} simulated`)}
        {btn('open', 'Bypassed: open', `Leave ${many ? 'them' : part.id} out of the simulation, as if not fitted. The nets only ${many ? 'they' : 'it'} held float${hotkeyParen('part.bypass')}`)}
        {btn('short', 'Bypassed: short', shortOk ? `Replace ${many ? 'them' : part.id} with a wire between ${many ? 'their' : 'its'} two pins in the simulation` : 'Only a two-pin part can be bypassed as a short', shortOk)}
      </div>
      {now !== null && <span class="insp-note" data-bypass-note>{now === 'mixed' ? uiText("The selected parts differ: a choice here sets them all.") : `${many ? 'They stay' : 'It stays'} in the drawing, the file and the parts list, but the live view, Simulate, the SPICE export and the report leave ${many ? 'them' : 'it'} out${now === 'short' ? ' and join the two pins' : ''}.`}</span>}
    </div>
  );
}
