import { tr } from '@/locales/language';
// The Min / Max fields of a plot's Scale menu, one row per unit shown.
import { useState } from 'preact/hooks';
import { parseLimit, type Limits } from './scale-limits';

const show = (v: number | null | undefined) => (v === null || v === undefined ? '' : String(v));

function Row({ unit, value, onChange }: { unit: string; value: [number | null, number | null] | undefined; onChange: (v: [number | null, number | null]) => void }) {
  const [lo, setLo] = useState(show(value?.[0]));
  const [hi, setHi] = useState(show(value?.[1]));
  const a = parseLimit(lo), b = parseLimit(hi);
  const badA = a !== null && Number.isNaN(a), badB = b !== null && Number.isNaN(b);
  const crossed = a !== null && b !== null && !badA && !badB && a >= b;
  // applied as typed: the menu can close at any moment (a click outside) and the plot shows the result at once
  const type = (text: string, side: 0 | 1) => {
    const na = side ? a : parseLimit(text), nb = side ? parseLimit(text) : b;
    if (side) setHi(text); else setLo(text);
    if ((na !== null && Number.isNaN(na)) || (nb !== null && Number.isNaN(nb)) || (na !== null && nb !== null && na >= nb)) return;
    onChange([na, nb]);
  };
  const field = (label: string, text: string, bad: boolean, side: 0 | 1) => (
    <label class="ctx-limit">
      <span>{label}</span>
      <input class="input" aria-label={`${label} of the ${unit} axis`} aria-invalid={bad || crossed} placeholder={tr("auto")} spellcheck={false} value={text}
        title={tr("A number, with m, u, k... if you like: -5, 500m, 2.5 V. Empty follows the auto scale.")}
        onInput={e => type((e.target as HTMLInputElement).value, side)}
        onKeyDown={e => { if (e.key !== 'Escape') e.stopPropagation(); }} />
    </label>
  );
  return (
    <>
      <div class="ctx-limits">
        <b>{unit}</b>
        {field('Min', lo, badA, 0)}
        {field('Max', hi, badB, 1)}
      </div>
      {crossed && <div class="ctx-note ctx-limit-note">{tr("Min has to be below max.")}</div>}
    </>
  );
}

export function ScaleLimits({ units, value, onChange }: { units: string[]; value: Limits; onChange: (v: Limits) => void }) {
  return <>{units.map(u => <Row key={u} unit={u} value={value[u]} onChange={v => onChange({ ...value, [u]: v })} />)}</>;
}
