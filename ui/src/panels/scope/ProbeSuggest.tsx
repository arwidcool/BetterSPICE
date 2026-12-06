import { uiText, tr } from '@/locales/language';
// Suggested probes in the empty scope: for a circuit without any probe (an import, a new circuit), the key nets
// (keyNets.ts) as one-click chips and "Add these N". Shown once per circuit: Not now, or adding any of them, hides it
// for that circuit for good; never a pop-up. View > Suggest probes turns it off everywhere.
import { signal, computed, effect } from '@preact/signals';
import * as C from '@/state/circuit';
import { readoutFrame, pointV, floored } from '@/state/sim';
import { readingOf } from '@/shell/adapters';
import { rememberPref } from '@/state/ui';
import { register } from '@/shell/commands';
import { netProbe } from '@/editor/menu';
import { netShortName } from '@/editor/netname';
import { CATALOG } from '@/editor';
import { eng } from '@/shell/format';
import { pkey, type BscProbe, type Pt } from '@/engine/types';
import { pickKeyNets, type KnCircuit, type KeyNet } from './keyNets';
import { activeScope } from './scope-options';
import './probe-suggest.css';

/** Suggest probes for circuits without any (View menu). */
export const suggestProbes = signal(true);
rememberPref('suggestProbes', suggestProbes, v => typeof v === 'boolean');
/** Saved circuits the suggestion was used or dismissed for (their file paths), newest last; unsaved ones (tab and
 *  circuit name) are kept for this session only. */
const doneFiles = signal<string[]>([]);
rememberPref('probeSuggestDone', doneFiles, v => Array.isArray(v) && v.every(x => typeof x === 'string'));
const doneHere = signal<string[]>([]);

register('view.suggestProbes', 'Suggest probes for circuits without any', undefined, () => { suggestProbes.value = !suggestProbes.peek(); }, 'View/Suggest probes',
  { group: 3, checked: () => suggestProbes.value });

const circuitKey = () => C.filePath.value ?? `tab ${C.activeDoc.value}: ${C.doc.value.name || 'untitled'}`;
const isDone = (key: string) => doneFiles.value.includes(key) || doneHere.value.includes(key);
function markDone(key = circuitKey()) {
  if (isDone(key)) return;
  if (C.filePath.peek() === key) doneFiles.value = [...doneFiles.peek(), key].slice(-300);
  else doneHere.value = [...doneHere.peek(), key];
}
// Save (As) gives the same circuit a new key (its path): an answer given under the old key stays. Same tab and the same
// root document means a save; opening another circuit replaces the root.
let lastSeen = { tab: C.activeDoc.peek(), root: C.root.peek(), key: circuitKey() };
effect(() => {
  const key = circuitKey(), tab = C.activeDoc.value, root = C.root.value;
  const prev = lastSeen;
  lastSeen = { tab, root, key };
  if (key !== prev.key && tab === prev.tab && root === prev.root && C.filePath.peek() === key
    && (doneFiles.peek().includes(prev.key) || doneHere.peek().includes(prev.key)) && !doneFiles.peek().includes(key)) doneFiles.value = [...doneFiles.peek(), key].slice(-300);
});
/** the circuit the suggestion was last shown for: probes added to it any other way also count as an answer */
let shownFor: string | null = null;
effect(() => { if (C.doc.value.probes.length && shownFor !== null && shownFor === circuitKey()) { markDone(shownFor); shownFor = null; } });

interface Suggestion { k: KeyNet; probe: BscProbe; at?: Pt; label: string }

/** The circuit as the picker sees it, and the probe each pick becomes. */
const suggestions = computed<Suggestion[]>(() => {
  const d = C.doc.value, t = C.topology.value;
  const pinAt = new Map<number, Pt>();
  const parts = d.parts.filter(p => p.type !== 'gnd').map(p => {
    const i = d.parts.indexOf(p);
    const nets = (t.pinNets[i] ?? []).map(n => (n === undefined ? -1 : n));
    nets.forEach((n, j) => { if (n >= 0 && !pinAt.has(n) && p.pins[j]) pinAt.set(n, p.pins[j]); });
    let pins: string[] = [];
    try { pins = CATALOG[p.type]?.pinNames(p.variant, p.p) ?? []; } catch { /* a part the catalog cannot name */ }
    return { id: p.id, type: p.type, variant: p.variant, nets, pins };
  });
  // a net with no part pin (a label joining module ports): its label's point
  for (const l of d.labels) { const n = t.netOf.get(pkey(l.at[0], l.at[1])); if (n !== undefined && !pinAt.has(n)) pinAt.set(n, l.at); }
  const c: KnCircuit = { parts, names: t.netNames, ground: t.hasGround ? 0 : null };
  return pickKeyNets(c, 12).flatMap((k): Suggestion[] => {
    if (k.kind === 'i') return [{ k, probe: { label: `I ${k.part}`, kind: 'i', part: k.part }, label: `I(${k.part})` }];
    const at = pinAt.get(k.net!);
    if (!at) return [];
    const probe = netProbe(at);
    return [{ k, probe, at, label: k.name || netShortName(t, k.net) }];
  }).slice(0, 4);
});

const valueOf = (s: Suggestion): string => {
  if (s.k.kind === 'i') { const r = readingOf(s.k.part!); return r && isFinite(r.i) ? eng(floored(r.i, 'A'), 'A') : ''; }
  const f = readoutFrame.value;
  const v = f && s.at ? pointV(s.at, f) : NaN;
  return isFinite(v) ? eng(floored(v, 'V'), 'V') : '';
};

function addProbes(list: Suggestion[], scope: number) {
  if (!list.length) return;
  activeScope.value = scope;
  C.applyOps(list.map(s => ({ op: 'probe' as const, probe: s.probe })), 'user', { summary: `Added the suggested probe${list.length === 1 ? '' : 's'} ${list.map(s => s.label).join(', ')}` });
  markDone();
  C.highlight([]);
}

/** Shown under the empty scope's "No probes yet" line, in the first scope, while the circuit has no probe at all. */
export function ProbeSuggest({ scope }: { scope: number }) {
  const d = C.doc.value;
  const key = circuitKey();
  if (!suggestProbes.value || d.probes.length || C.sheetPath.value.length || isDone(key)) return null;
  const list = suggestions.value;
  if (!list.length) return null;
  shownFor = key;
  const show = (s: Suggestion | null) => { if (!s) C.highlight([]); else if (s.k.kind === 'i') C.highlight([s.k.part!]); else if (s.at) C.highlight([], [s.at]); };
  return (
    <div class="psg" role="group" aria-label={tr("Suggested probes for this circuit")}>
      <span class="psg-h">{tr("Suggested for this circuit:")}</span>
      <span class="psg-chips">
        {list.map((s, k) => {
          // the value sits in a box of its own fixed width, there or not: a reading that changes length while the circuit
          // runs (5 V, 1.46 V, -940 µV) moved every chip of the centred row on each readout, a flicker (V1)
          const val = valueOf(s);
          return (
            <button key={s.probe.label} type="button" class="psg-chip" title={`Add ${s.label} to the scope (${s.k.why})`}
              onMouseEnter={() => show(s)} onMouseLeave={() => show(null)} onFocus={() => show(s)} onBlur={() => show(null)}
              onClick={() => addProbes([s], scope)}>
              <i style={{ background: `var(--tr${(k % 6) + 1})` }} /><span class="psg-name">{s.label}</span><b aria-hidden="true">{val}</b>
            </button>
          );
        })}
      </span>
      <span class="psg-acts">
        {list.length > 1 && <button type="button" class="btn2 sm pri" onClick={() => addProbes(list, scope)}>{tr("Add these")} {list.length}</button>}
        <button type="button" class="btn2 sm" title={uiText("Hide the suggestion for this circuit. View > Suggest probes for circuits without any turns it off for every circuit.")} onClick={() => { markDone(); C.highlight([]); }}>{uiText("Not now")}</button>
      </span>
    </div>
  );
}
