// Diagnostics: every Diag with code, message and fix; click highlights parts / points via the editor API. Grouped by
// severity or by part, filtered by severity chips and a text box, with a one-line reason per code, a link to the guide, the
// quick fixes (one undo step each) and the convergence doctor's report on top. Rows are drawn 100 at a time per group, so a
// circuit with thousands of warnings stays fast.
import { useMemo, useState } from 'preact/hooks';
import { doc, editor, selection, type Diag } from '@/shell/adapters';
import { shownDiags as diags } from '@/shell/CanvasSlot';
import { eng } from '@/shell/format';
import { applyOps, root, sheetPath, topology } from '@/state/circuit';
import { crossedAt } from '@/editor/docops';
import { viewDiags } from '@/editor/flatten';
import { pkey, gndDomain, isGroundPower } from '@/engine/types';
import { prettyNetText } from '@/editor/netname';
import { activeTool, showToast } from '@/state/ui';
import { openGuide } from '@/guide/state';
import { codeId } from '@/guide/helpMap';
import { newPartInWizard } from '@/panels/wizard/open';

type Pt = [number, number];
const SOURCES = /^(vdc|vsin|vpulse|vpwl|vsquare|vfunc|battery|idc|isin|ifunc)$/;

/** Wire ids of the shortest wire path from any start point to a target point; null when wires alone do not join them
 *  (a tie through a label or a part). */
function tiePath(wires: number[][], starts: string[], targets: Set<string>): string[] | null {
  if (!targets.size) return null;
  const adj = new Map<string, [string, number][]>();
  wires.forEach((w, i) => {
    const a = pkey(w[0], w[1]), b = pkey(w[2], w[3]);
    (adj.get(a) ?? adj.set(a, []).get(a)!).push([b, i]);
    (adj.get(b) ?? adj.set(b, []).get(b)!).push([a, i]);
  });
  const prev = new Map<string, [string, number] | null>(starts.map(k => [k, null]));
  const queue = [...starts];
  while (queue.length) {
    const k = queue.shift()!;
    if (targets.has(k) && prev.get(k)) {
      const ids: string[] = [];
      for (let c = k, e = prev.get(c); e; c = e[0], e = prev.get(c)) ids.push(`w:${wires[e[1]].join(',')}`);
      return ids;
    }
    for (const [n, i] of adj.get(k) ?? []) if (!prev.has(n)) { prev.set(n, [k, i]); queue.push(n); }
  }
  return null;
}

/** One-click repairs for the frequent codes, each one undo step. Null when there is nothing safe to offer. */
export function quickFixes(d: Diag): { label: string; title: string; run: () => void }[] {
  const parts = doc.value.parts;
  // web app: a vendor model that is not in the web app (web/vendorModels.ts); the Part Wizard is one click away
  if (d.code === 'W_WEB_MODEL') return [{ label: 'Open Part Wizard', title: 'Make a part from the model file or the datasheet', run: () => newPartInWizard() }];
  if (d.code === 'E_NO_GROUND') {
    // ground the negative pin (pin 2) of the first source, else the last pin of the first part
    const src = parts.find(p => SOURCES.test(p.type)) ?? parts.find(p => p.type !== 'gnd');
    const at = src?.pins[src.type.startsWith('v') || src.type === 'battery' ? 1 : src.pins.length - 1] as Pt | undefined;
    if (!src || !at) return [];
    return [{ label: 'Add ground', title: `Place a ground at ${src.id} pin 2`, run: () => applyOps([{ op: 'add', part: { type: 'gnd', pins: [at] } }], 'user', { summary: `Grounded ${src.id} pin 2` }) }];
  }
  if (d.code === 'E_FLOATING_NET' && d.at.length) {
    // from the net's point to a ground 4 grid away, in a direction where the bleeder touches nothing: dropped blindly
    // below the point it could cut a wire it lay on or put the ground on another net. A point that is not on the open
    // sheet (a diagnostic of a child sheet) gets no button. The spot is looked for on click (every row renders this).
    const [x, y] = d.at[0] as Pt;
    if (!topology.value.netOf.has(pkey(x, y))) return [];
    return [{ label: 'Add 1 GΩ to ground', title: 'A 1 GΩ bleeder from this net to ground gives it a DC path without loading it', run: () => {
      const t = topology.peek(), d0 = doc.peek();
      // wires and the bodies of straight two-pin parts (the line between their pins)
      const segs = [...d0.wires, ...d0.parts.filter(p => p.pins.length === 2).map(p => [p.pins[0][0], p.pins[0][1], p.pins[1][0], p.pins[1][1]])];
      const onWire = ([qx, qy]: Pt) => segs.some(w => qx >= Math.min(w[0], w[2]) && qx <= Math.max(w[0], w[2]) && qy >= Math.min(w[1], w[3]) && qy <= Math.max(w[1], w[3])
        && (w[2] - w[0]) * (qy - w[1]) === (w[3] - w[1]) * (qx - w[0]));
      const dir = ([[0, 1], [1, 0], [-1, 0], [0, -1]] as Pt[]).find(([dx, dy]) => [1, 2, 3, 4].every(k => { const q: Pt = [x + dx * k, y + dy * k]; return !t.netOf.has(pkey(q[0], q[1])) && !onWire(q); }));
      if (!dir) { showToast('No free spot next to this net for the bleeder: place a 1 GΩ resistor to ground by hand.', 5000, { kind: 'warn' }); return; }
      const g: Pt = [x + dir[0] * 4, y + dir[1] * 4];
      applyOps([
        { op: 'add', splice: false, part: { type: 'res', pins: [[x, y], g], p: { r: 1e9 } } },
        { op: 'add', splice: false, part: { type: 'gnd', pins: [g] } },
      ], 'user', { summary: 'Added a 1 GΩ bleeder to ground' });
    } }];
  }
  if (d.code === 'W_ISO_TIED') {
    // the isolated ground symbols of the joined net (the diagnostic names them)
    const gs = parts.filter(p => p.type === 'gnd' && d.parts.includes(p.id) && gndDomain(p.p));
    if (!gs.length) return [];
    const names = [...new Set(gs.map(p => gndDomain(p.p)))];
    const toMain = /main ground/.test(d.message);
    const show = { label: 'Show the tie', title: 'Select the wires and labels of the net that joins the grounds', run: () => {
      const t = topology.peek(), d0 = doc.peek(), p0 = gs[0].pins[0];
      const net = t.netOf.get(pkey(p0[0], p0[1]));
      if (net === undefined) return;
      const on = (x: number, y: number) => t.netOf.get(pkey(x, y)) === net;
      // the wires from the isolated symbols to the nearest main ground (or other domain) point: the tie itself
      const at = (p: { pins: number[][] }) => pkey(p.pins[0][0], p.pins[0][1]);
      const first = gs.filter(p => gndDomain(p.p) === names[0]);
      const path = tiePath(d0.wires, first.map(at), new Set(toMain
        ? [...parts.filter(p => p.type === 'gnd' && p.pins.length && !gndDomain(p.p)).map(at), ...(d0.power || []).filter(isGroundPower).map(pw => pkey(pw.at[0], pw.at[1]))]
        : parts.filter(p => p.type === 'gnd' && p.pins.length && gndDomain(p.p) && gndDomain(p.p) !== names[0]).map(at)));
      selection.value = path ?? [...d0.wires.filter(w => on(w[0], w[1])).map(w => `w:${w.join(',')}`), ...d0.labels.filter(l => on(l.at[0], l.at[1])).map(l => `l:${l.name}@${l.at[0]},${l.at[1]}`)];
      editor.focus(gs.map(p => p.id));
    } };
    const ids = gs.map(p => p.id);
    // tied to GND: the symbols become main grounds; two domains tied: one name for both
    const fix = toMain
      ? { label: 'Make it the main ground', title: `Clear the name of ${ids.join(', ')}: they become main grounds`, run: () => applyOps(ids.map(id => ({ op: 'set', id, key: 'net', value: '' })), 'user', { summary: `Made ${ids.join(', ')} main grounds` }) }
      : { label: `Name them all ${names[0]}`, title: `${names.join(' and ')} are one net already: give their symbols one name`, run: () => applyOps(ids.map(id => ({ op: 'set', id, key: 'net', value: names[0] })), 'user', { summary: `Renamed ${ids.join(', ')} to ${names[0]}` }) };
    return [show, fix];
  }
  if (d.code === 'E_UNCONNECTED_PIN' && d.parts.length === 1 && parts.some(p => p.id === d.parts[0])) {
    const id = d.parts[0];
    return [
      { label: 'Wire it', title: `Select ${id} and start the wire tool`, run: () => { selection.value = [id]; editor.focus([id]); activeTool.value = 'wire'; editor.setTool('wire'); } },
      { label: `Delete ${id}`, title: `Remove ${id} from the circuit`, run: () => applyOps([{ op: 'del', ids: [id] }], 'user', { summary: `Deleted ${id}` }) },
    ];
  }
  if (d.code === 'W_DIODE_ACROSS_SOURCE' && parts.some(p => p.id === d.parts[0])) {
    // a 330 Ω resistor in series with the diode, put on the wire that leaves its first pin (a part dropped on a wire splits
    // it), with its pins off any wire that crosses there (a pin on a crossing wire joins that wire's net to the diode's)
    const dio = parts.find(p => p.id === d.parts[0])!;
    const run = () => {
      const d0 = doc.peek();
      const p0 = dio.pins[0] as Pt;
      for (const w of d0.wires) {
        const ends: [Pt, Pt][] = [[[w[0], w[1]], [w[2], w[3]]], [[w[2], w[3]], [w[0], w[1]]]];
        for (const [a0, b0] of ends) {
          if (a0[0] !== p0[0] || a0[1] !== p0[1]) continue;
          const dx = Math.sign(b0[0] - a0[0]), dy = Math.sign(b0[1] - a0[1]);
          if ((dx !== 0 && dy !== 0) || Math.abs(b0[0] - a0[0]) + Math.abs(b0[1] - a0[1]) < 7) continue;
          const at = (k: number): Pt => [a0[0] + dx * k, a0[1] + dy * k];
          const len = Math.abs(b0[0] - a0[0]) + Math.abs(b0[1] - a0[1]);
          let s = 2;
          while (s + 5 <= len && (crossedAt(d0.wires, w, at(s)) || crossedAt(d0.wires, w, at(s + 4)))) s++;
          if (s + 5 > len) continue;
          applyOps([{ op: 'add', part: { type: 'res', pins: [at(s), at(s + 4)], p: { r: 330 } } }], 'user', { summary: `Added 330 Ω in series with ${dio.id}` });
          return;
        }
      }
      showToast(`No straight wire at least 7 grid long and free of crossing wires leaves ${dio.id}: place a resistor in series with it by hand.`, 6000, { kind: 'warn' });
    };
    return [{ label: 'Add 330 Ω in series', title: `Put a 330 Ω resistor between ${dio.id} and the source (one undo step)`, run }];
  }
  if (d.code === 'W_CONVERGENCE_AIDS' && d.apply && (d.apply.method || d.apply.maxStep || d.apply.gmin)) {
    const a = d.apply;
    const said = [a.method ? `integration method ${a.method}` : '', a.maxStep ? `maximum step ${eng(a.maxStep, 's')}` : '', a.gmin ? `gmin ${eng(a.gmin, 'S')}` : ''].filter(Boolean).join(', ');
    return [{ label: 'Fix convergence', title: `Write ${said} into the simulate setup (undo with Ctrl+Z)`, run: () => {
      const cur = { ...(((root.peek().sim as any)?.simulate ?? {}) as Record<string, unknown>) };
      if (a.method) cur.method = a.method;
      if (a.maxStep) cur.maxStep = a.maxStep;
      if (a.gmin) cur.gmin = a.gmin;
      applyOps({ op: 'set', id: '$doc', key: 'sim.simulate', value: cur } as any, 'user', { summary: 'Fix convergence' });
      showToast(`Simulate setup now has ${said}. Undo with Ctrl+Z.`, 6000);
    } }];
  }
  return [];
}


/** A diagnostic told apart from the others: the picked row stays on it when the list changes (an index moved to another). */
const dkey = (d: Diag) => `${d.code}|${d.message}|${d.parts.join(',')}`;

/** One short reason per code: why it appears, in plain words. The guide has the long form. */
const WHY: Record<string, string> = {
  E_NO_GROUND: 'Voltages need a zero point. Without a ground symbol the engine cannot tell which net is 0 V.',
  E_FLOATING_NET: 'A net with no path to ground has no defined voltage, so the equations have no single answer.',
  E_UNCONNECTED_PIN: 'A pin that goes nowhere usually means a wire was missed.',
  E_VSRC_LOOP: 'Voltage sources, inductors and 0 Ω links in a loop force two different voltages onto one net.',
  E_VSRC_SHORT: 'A source with both pins on one net is a short that no value can satisfy.',
  E_ISRC_OPEN: 'A current source needs a path for its current, or its voltage grows without limit.',
  E_SINGULAR: 'The equations are singular. A net is held by nothing, or two parts fix the same voltage.',
  E_NEWTON: 'The solver could not find a steady point. A sharp nonlinear part or an unrealistic value is the usual cause.',
  E_TIMESTEP: 'The time step shrank below what the solver can use. A near-instant edge or an ideal source on a gate is the usual cause.',
  E_PARAM: 'A value is outside what the part accepts.',
  E_MODEL: 'The assigned model could not be used as given.',
  W_CONVERGENCE_AIDS: 'The first run did not converge and a retry with other settings did. The note says which settings worked.',
  W_GMIN_SHUNT: 'A net had no DC path, so a tiny conductance holds it near 0 V. Give it a real path.',
  W_PART_SHORTED: 'Both pins of the part are on one net, so a wire runs across it and it does nothing.',
  W_NETS_JOINED: 'A wire you drew joined two named nets into one.',
  W_ISO_TIED: 'Two grounds meant to be isolated are joined by a net.',
  W_TRAP_RINGING: 'The trapezoidal rule rings on stiff switching nodes. Gear integration removes it.',
  W_TRAP_GEAR: 'The trapezoidal rule rang at a stiff node, so the engine took a few Gear steps there. The result needs nothing from you.',
  W_LEAKAGE_NODE: 'Only leakage sets the voltage of this net at the operating point, so its value is not a result. Add a real leakage path if it matters.',
  W_OVER_POWER: 'The power in the part is above the rating typed for it. Real parts overheat there.',
  W_OVER_VOLTAGE: 'The voltage across the part is above the rating typed for it. Real parts break down or age fast.',
  W_OVER_CURRENT: 'The current through the part is above the rating typed for it. Real parts overheat or saturate.',
  W_DIODE_ACROSS_SOURCE: 'A diode straight across a source has nothing to limit its current. The simulation shows a number no real part survives.',
  W_RATING: 'A part runs over a rating it carries.',
  W_UNPHYSICAL: 'A voltage or current came out far beyond anything a real circuit reaches. Something in a loop has no resistance to limit it, for example a source straight across diodes or a near-zero resistor.',
  W_PARAM_KEY: 'A part carries a setting the part does not know, so it does nothing. It is usually a typing slip, and the note names the setting the part has.',
};
const GUIDE_ROW: Record<string, string> = { W_OVER_POWER: 'W_RATING', W_OVER_VOLTAGE: 'W_RATING', W_OVER_CURRENT: 'W_RATING', W_DIODE_ACROSS_SOURCE: 'W_RATING' };
/** Codes the guide has a row for (the others open the chapter). */
const IN_GUIDE = new Set(['E_NO_GROUND', 'E_FLOATING_NET', 'E_UNCONNECTED_PIN', 'E_VSRC_LOOP', 'E_VSRC_SHORT', 'E_ISRC_OPEN', 'E_SINGULAR', 'E_NEWTON', 'E_TIMESTEP', 'E_PARAM', 'W_CONVERGENCE_AIDS', 'W_GMIN_SHUNT', 'W_PART_SHORTED', 'W_ISO_TIED', 'W_TRAP_RINGING', 'W_RATING']);
const openWhy = (code: string) => { const c = GUIDE_ROW[code] ?? code; openGuide(IN_GUIDE.has(c) ? codeId(c) : 'diagnostics#Where diagnostics appear'); };

const PAGE = 100;
type Mode = 'severity' | 'part' | 'flat';
const rank = (d: Diag) => (d.code === 'W_CONVERGENCE_AIDS' ? 0 : d.severity === 'error' ? 1 : 2);

export function Diagnostics() {
  const [sel, setSel] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>('severity');
  const [query, setQuery] = useState('');
  const [hide, setHide] = useState<{ error: boolean; warning: boolean }>({ error: false, warning: false });
  const [more, setMore] = useState<Record<string, number>>({});
  const list = diags.value;
  // engine diagnostics name the flattened circuit (`S1/R9`, points offset by the sheet's block): inside a sheet, the
  // highlight, the selection and the quick fixes use that sheet's own ids and points (flatten.viewDiags)
  const path = sheetPath.value, rt = root.value;
  const nErr = useMemo(() => list.filter(d => d.severity === 'error').length, [list]);
  const nWarn = list.length - nErr;
  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const shown = list.filter(d => !hide[d.severity] && (!q || `${d.code} ${d.message} ${d.fix} ${d.parts.join(' ')}`.toLowerCase().includes(q)));
    const sorted = [...shown].sort((a, b) => rank(a) - rank(b));
    if (mode === 'flat') return [{ key: 'all', title: '', rows: sorted }];
    const by = new Map<string, Diag[]>();
    for (const d of sorted) {
      const k = mode === 'severity' ? (d.severity === 'error' ? 'Errors' : 'Warnings') : d.parts[0] ?? 'No part';
      (by.get(k) ?? by.set(k, []).get(k)!).push(d);
    }
    const keys = [...by.keys()];
    if (mode === 'severity') keys.sort((a, b) => (a === 'Errors' ? 0 : 1) - (b === 'Errors' ? 0 : 1));
    else {
      // (a loop, not Math.min(...rows): a group of tens of thousands of rows would overflow the argument stack)
      const worst = new Map(keys.map(k => [k, by.get(k)!.reduce((m, d) => Math.min(m, rank(d)), 9)]));
      keys.sort((a, b) => worst.get(a)! - worst.get(b)! || a.localeCompare(b, undefined, { numeric: true }));
    }
    return keys.map(k => ({ key: k, title: k, rows: by.get(k)! }));
  }, [list, mode, query, hide]);
  if (!list.length) return <div class="empty pad">No problems. The circuit passed every pre-solve check.</div>;
  const inView = (d: Diag): Diag | undefined => viewDiags([d], rt, path)[0];
  const pick = (d0: Diag) => {
    setSel(dkey(d0));
    const d = inView(d0);
    if (!d) { editor.highlight([], []); showToast(`${d0.code} is about ${d0.parts.join(', ') || 'a place'} in another sheet: open that sheet to see it.`); return; }
    editor.highlight(d.parts, d.at);
    // ids of an older document may not exist here: select only what does
    const here = d.parts.filter(id => doc.value.parts.some(p => p.id === id));
    if (here.length) { selection.value = [here[0]]; editor.focus(here); }
  };
  const row = (d: Diag, i: number) => {
    const v = inView(d), fixes = v ? quickFixes(v) : [];
    return (
      // a row holds buttons now (quick fixes), so it is no button itself; Tab and Enter still reach it
      <div key={dkey(d) + '#' + i} role="listitem" tabIndex={0} class={'diag-row' + (dkey(d) === sel ? ' on' : '') + (d.severity === 'error' ? ' err' : ' warn') + (d.code === 'W_CONVERGENCE_AIDS' ? ' doctor' : '')} onClick={() => pick(d)}
        onKeyDown={e => { if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) { e.preventDefault(); pick(d); } }}>
        <span class="sev" aria-label={d.severity} />
        <code class="dcode">{d.code.split('_').map((w, k) => <span key={k}>{k > 0 && '_'}{k > 0 && <wbr />}{w}</span>)}</code>
        <span class="dmsg">{d.code === 'W_CONVERGENCE_AIDS' && <b class="dtag">Convergence doctor </b>}{prettyNetText(d.message, root.value)}{d.time != null && <em> at t = {eng(d.time, 's')}</em>}</span>
        <span class="dfix"><b>Fix</b> {prettyNetText(d.fix, root.value)}
          {fixes.map(f => <button key={f.label} class="btn2 sm dqf" title={f.title} onClick={e => { e.stopPropagation(); f.run(); }}>{f.label}</button>)}</span>
        {WHY[d.code] && <span class="dwhy">{WHY[d.code]} <a href="#" onClick={e => { e.preventDefault(); e.stopPropagation(); openWhy(d.code); }}>Guide</a></span>}
        {d.parts.length > 0 && <span class="dparts">{d.parts.join(', ')}</span>}
      </div>
    );
  };
  const nShown = groups.reduce((n, g) => n + g.rows.length, 0);
  return (
    <div class="diag-wrap">
      <div class="diag-bar" role="toolbar" aria-label="Diagnostics filter">
        <button class={'chip' + (hide.error ? '' : ' on')} aria-pressed={!hide.error} title="Show or hide errors" onClick={() => setHide({ ...hide, error: !hide.error })}>Errors {nErr}</button>
        <button class={'chip' + (hide.warning ? '' : ' on')} aria-pressed={!hide.warning} title="Show or hide warnings" onClick={() => setHide({ ...hide, warning: !hide.warning })}>Warnings {nWarn}</button>
        <input class="input diag-q" type="search" placeholder="Filter by code, part or text" aria-label="Filter diagnostics" value={query} onInput={e => setQuery((e.currentTarget as HTMLInputElement).value)} />
        <label class="dock-meta">Group <select class="input" aria-label="Group by" value={mode} onChange={e => setMode((e.currentTarget as HTMLSelectElement).value as Mode)}>
          <option value="severity">by severity</option><option value="part">by part</option><option value="flat">none</option></select></label>
        <span class="dock-meta">{nShown === list.length ? `${list.length} shown` : `${nShown} of ${list.length} shown`}</span>
      </div>
      <div class="diag-list" role="list">
        {nShown === 0 && <div class="empty pad">Nothing matches the filter.</div>}
        {groups.map(g => {
          const cap = PAGE + (more[g.key] ?? 0), rows = g.rows.slice(0, cap);
          return (
            <section key={g.key} class="diag-group" aria-label={g.title || 'Diagnostics'}>
              {g.title && <h4 class="diag-gh">{g.title} <span class="dock-meta">{g.rows.length}</span></h4>}
              {rows.map(row)}
              {g.rows.length > cap && <button class="btn2 sm diag-more" onClick={() => setMore({ ...more, [g.key]: (more[g.key] ?? 0) + PAGE })}>Show {Math.min(PAGE, g.rows.length - cap)} more of {g.rows.length - cap}</button>}
            </section>
          );
        })}
      </div>
    </div>
  );
}
