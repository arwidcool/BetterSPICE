import { uiText, tr } from '@/locales/language';
// A part's package and ratings in the inspector (the table is editor/rating.ts): choosing a package sets its rating, a
// rating typed or picked from the list (the same drop-down as the part's own value) that no package has reads Custom, and
// while the part runs over a rating the line under the fields says so. The values are notes on the part; the simulation
// never reads them.
import { readingOf, type Part } from '@/shell/adapters';
import { applyOps } from '@/state/circuit';
import { eng } from '@/shell/format';
import { floored } from '@/state/sim';
import { CUSTOM_PKG, kindOf, ratingOf, isRated, overOf, pkgAfterRating, type Kind, type Limit } from '@/editor/rating';
import { ParamInput } from './ParamInput';
import type { ParamDef } from './params';

const defOf = (l: Limit): ParamDef => ({ key: l.key, label: l.label, unit: l.unit, def: 0, presets: l.presets, limit: { gt: 0 }, unset: 'no rating' });

/** Package and rating fields for one part, or for several selected together (one undo step). */
export function PartRating({ parts }: { parts: Part[] }) {
  const part = parts[0], kind = kindOf(part);
  if (!kind) return null;
  const pkg = typeof part.pkg === 'string' ? part.pkg : '';
  const same = (f: (p: Part) => string) => parts.every(p => f(p) === f(part));
  const mixedPkg = !same(p => String(p.pkg ?? ''));
  const ids = parts.map(p => p.id).join(', ');
  const set = (pairs: Array<[string, unknown]>, summary: string) =>
    applyOps(parts.flatMap(p => pairs.map(([key, value]) => ({ op: 'set' as const, id: p.id, key, value }))), 'user', { summary: `${summary} of ${ids}` });
  const pick = (id: string) => {
    const k = kind.pkgs.find(q => q.id === id);
    // a package sets the rating; Custom keeps the one the part has; none clears both (the part is then never warned about)
    if (k) set([['pkg', k.id], [kind.pkgKey, k.val]], 'Package');
    else if (id === CUSTOM_PKG) set([['pkg', CUSTOM_PKG]], 'Package');
    else set([['pkg', undefined], [kind.pkgKey, undefined]], 'Package');
  };
  return (
    <>
      <div class="insp-field wide">
        <label class="insp-lab" for="f-pkg">{tr("Package")}</label>
        <select id="f-pkg" class="input" value={mixedPkg ? '' : pkg || 'none'} onChange={e => { const v = (e.currentTarget as HTMLSelectElement).value; if (v !== '') pick(v); }}>
          {mixedPkg && <option value="">{tr("mixed")}</option>}
          <option value="none">{tr("None")}{kind.limits.length === 1 ? " " + uiText("· no rating") : ''}</option>
          {kind.groups.map(g => (
            <optgroup key={g} label={g}>{kind.pkgs.filter(k => k.group === g).map(k => <option key={k.id} value={k.id}>{k.label}</option>)}</optgroup>
          ))}
          <option value={CUSTOM_PKG}>{tr("Custom")}</option>
          {/* a package the list does not name (a file from elsewhere, or the part's variant changed) is shown as it is */}
          {!mixedPkg && pkg !== '' && pkg !== CUSTOM_PKG && !kind.pkgs.some(k => k.id === pkg) && <option value={pkg}>{pkg}</option>}
        </select>
        <span class="insp-note">{kind.note ? kind.note + ' ' : ''}{tr("Notes only: the simulation does not use them.")}</span>
      </div>
      {kind.limits.map((l, n) => <LimitField key={l.key} parts={parts} kind={kind} l={l} set={set} pkg={pkg} last={n === kind.limits.length - 1} />)}
    </>
  );
}

function LimitField({ parts, kind, l, set, pkg, last }: { parts: Part[]; kind: Kind; l: Limit; set: (pairs: Array<[string, unknown]>, summary: string) => void; pkg: string; last: boolean }) {
  const part = parts[0], w = ratingOf(part, l.key);
  const mixed = !parts.every(p => String(ratingOf(p, l.key) ?? '') === String(w ?? ''));
  const sets = l.key === kind.pkgKey;   // the limit a package sets: typing it re-reads the package, clearing it clears the package too
  return (
    <div class="insp-field">
      <div class="insp-lc"><label class="insp-lab" for={'f-' + l.key}>{l.label}</label></div>
      <ParamInput id={'f-' + l.key} label={l.label} def={defOf(l)} value={mixed ? 'mixed' : w === undefined ? '' : String(w)}
        onChange={x => set(sets ? [['pkg', pkgAfterRating(pkg, x, kind)], [l.key, x]] : [[l.key, x]], l.label)}
        onUnset={() => set(sets ? [['pkg', undefined], [l.key, undefined]] : [[l.key, undefined]], l.label)} />
      {last && <OverLimit part={part} />}
    </div>
  );
}

/** "1.2 W: over the 1/4 W rating", live (its own component, so only it re-renders with the readings). */
function OverLimit({ part }: { part: Part }) {
  const r = isRated(part) ? readingOf(part.id) : null;
  const o = r ? overOf(part, r) : null;
  if (!o) return null;
  const unit = o.unit;
  return <div class="insp-over" role="alert" title={uiText("{1} against {2}", eng(o.value, unit, 6), o.limit ? 'a rating of ' + eng(o.rating, unit, 6) : 'a margin of ' + eng(o.rating, unit, 6))}>{o.text((x, u) => eng(Math.abs(floored(x, u)), u))}</div>;
}
