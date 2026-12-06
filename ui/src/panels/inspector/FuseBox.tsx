import { uiText } from '@/locales/language';
// Inspector: the state of a fuse, breaker or resettable fuse (PPTC) and the hand that replaces or resets it
// (editor/fuseState.ts). A one-time fuse stays open until Replace fuse, a breaker until Reset breaker; a thermostat
// and a PPTC close again on their own once they cool, so they only say so.
import { readoutFrame } from '@/state/sim';
import { eng } from '@/shell/format';
import type { BscPart } from '@/engine/types';
import { replaceFuse, resetAction, runBlownAt, openWord } from '@/editor/fuseState';

export function FuseBox({ part }: { part: BscPart }) {
  const f = readoutFrame.value;
  const ex = f?.extra?.[part.id] as Record<string, number> | undefined;
  const pptc = part.type === 'pptc';
  const open = (ex?.[pptc ? 'tripped' : 'blown'] ?? 0) >= 0.5;
  const startsBlown = !pptc && Number(part.p?.blown ?? 0) >= 0.5;
  const runAt = runBlownAt(part.id);
  const act = resetAction(part);
  const word = openWord(part).toLowerCase();
  let text: string;
  if (open) {
    text = pptc ? 'Tripped. It resets by itself once the fault is removed and it cools.'
      : part.variant === 'thermostat' ? 'Open. It closes again once it cools below its closing temperature.'
        : part.variant === 'breaker' ? 'Tripped. It stays open until you reset it.' : `${word[0].toUpperCase()}${word.slice(1)}. It stays open until you replace it.`;
  } else if (runAt !== undefined) text = `${pptc ? 'Tripped' : word[0].toUpperCase() + word.slice(1)} in the last Simulate run at ${isFinite(runAt) ? eng(runAt, 's') : 'some time'}.`;
  else if (startsBlown) text = 'Starts blown.';
  else text = f ? (pptc ? 'Conducting.' : 'Intact.') : (pptc ? 'Resets by itself after a trip.' : 'Intact.');
  const hot = open || startsBlown || runAt !== undefined;
  return (
    <div class={`insp-fuse${hot ? ' open' : ''}`} data-fuse-state={open ? 'open' : runAt !== undefined ? 'run' : startsBlown ? 'starts-blown' : 'ok'}>
      <span class="insp-fuse-t" role="status">{text}</span>
      {act && <button type="button" class={`insp-btn sm${hot ? ' insp-fuse-go' : ''}`} onClick={() => replaceFuse(part.id)} title={act === 'Reset breaker' ? uiText("Close the breaker again (cold)") : uiText("Put in a new fuse of the same rating")}>{act}</button>}
    </div>
  );
}
