import { tr } from '@/locales/language';
// The quiet line under a generic MOSFET's or IGBT's model (text: gateCaps.ts), with a link to the manual, and for an
// N-channel MOSFET a quiet "Set from rating" menu: the values of a real part of that class (mosPresets.ts), one undo step.
import { openGuide } from '@/guide/state';
import { applyOps } from '@/state/circuit';
import { gateCapsHint } from './gateCaps';
import { MOS_PRESETS, presetOps, presetsFor, presetOf } from './mosPresets';

type Part = { id?: string; type: string; variant?: string; p?: Record<string, unknown> };

function SetFromRating({ part }: { part: Part & { id: string } }) {
  // the menu shows the preset the part has now: reset to the first line after each pick, the arrow keys of a closed
  // menu applied the first preset again and again and never reached the others
  const cur = presetOf(part)?.id ?? '';
  return (
    <select class="cap-preset" aria-label={tr("Set from rating")} value={cur} title={tr("Fill the model with the values of a real part of this rating (its datasheet is named in each choice). Ctrl Z undoes it.")}
      onChange={e => {
        const el = e.currentTarget as HTMLSelectElement, pr = MOS_PRESETS.find(x => x.id === el.value);
        if (pr && pr.id !== cur) applyOps(presetOps(part.id, part, pr), 'user', { summary: `${part.id}: values of the ${pr.part} (${pr.label})` });
        else el.value = cur;
      }}>
      <option value="">{tr("Set from rating")}</option>
      {MOS_PRESETS.map(pr => <option key={pr.id} value={pr.id}>{pr.label} ({pr.part})</option>)}
    </select>
  );
}

export function GateCapsHint({ part }: { part: Part }) {
  const text = gateCapsHint(part);
  if (!text) return null;
  const topic = part.type === 'igbt' ? 'dev-semis#IGBT' : 'dev-semis#MOSFET (N, P)';
  return (
    <p class="insp-note cap-hint" data-cap-hint>
      {text} <button class="linkbtn" onClick={() => openGuide(topic)}>{tr("Manual")}</button>
      {part.id && presetsFor(part) && <> <SetFromRating part={part as Part & { id: string }} /></>}
    </p>
  );
}
