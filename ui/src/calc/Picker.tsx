import { uiText, tr } from '@/locales/language';
// The calculator picker (Ctrl+Shift+C anywhere, approved mockup): a search over every calculator's title, blurb and
// keywords, "From your selection" (what the selected parts suggest, with their values filled in), the recent ones on
// 1 to 3, the rest by group. Arrows move, Enter opens, Esc closes (back to the calculator window when it came from there).
import { Fragment } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { closeDialog, openDialog } from '@/state/ui';
import { hotkeyOf } from '@/shell/commands';
import * as C from '@/state/circuit';
import { CALCS } from './defs/index';
import type { CalcDef, CalcSuggestion } from './types';
import { byId, openCalc, pickerFrom, recentIds } from './state';
import { currentContext, suggestions } from './run';
import { CalcIcon, GROUPS, matches } from './CalcWindow';
import './calc.css';

interface Row { def: CalcDef; desc: string; sug?: CalcSuggestion; tag?: string; key?: string }
function Mark({ s, q }: { s: string; q: string }) {
  const w = q.trim().toLowerCase().split(/\s+/).filter(Boolean)[0];
  const i = w ? s.toLowerCase().indexOf(w) : -1;
  if (i < 0) return <>{s}</>;
  return <>{s.slice(0, i)}<mark>{s.slice(i, i + w.length)}</mark>{s.slice(i + w.length)}</>;
}
const short = (d: CalcDef) => d.blurb.split(/(?<=\.)\s/)[0].replace(/\.$/, '');
/** search rank: title first, then keywords, then the blurb */
const rank = (d: CalcDef, q: string) => { const w = q.toLowerCase().trim(); return d.title.toLowerCase().includes(w) ? 0 : d.keywords.some(k => k.toLowerCase().includes(w)) ? 1 : 2; };

export function Picker() {
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => { input.current?.focus(); }, []);
  const rows = useMemo(() => {
    const out: { group: string; rows: Row[] }[] = [];
    if (!q.trim()) {
      const ctx = currentContext();
      const sug = suggestions(ctx);
      if (sug.length) out.push({ group: 'From your selection', rows: sug.slice(0, 4).map(x => ({ def: x.def, desc: x.s.why, sug: x.s, tag: (x.s.parts ?? ctx.selection.map(p => p.id)).slice(0, 3).join(', '), key: 'Enter' })) });
      const rec = recentIds().map(byId).filter((d): d is CalcDef => !!d);
      if (rec.length) out.push({ group: 'Recent', rows: rec.map((d, i) => ({ def: d, desc: short(d), key: String(i + 1) })) });
    }
    const found = CALCS.filter(d => !q.trim() || matches(d, q));
    for (const g of GROUPS) {
      const it = found.filter(d => d.group === g).sort((a, b) => (q.trim() ? rank(a, q) - rank(b, q) : 0));
      if (it.length) out.push({ group: g, rows: it.map(d => ({ def: d, desc: short(d) })) });
    }
    return out;
  }, [q, C.selection.value]);
  const flat = rows.flatMap(g => g.rows);
  useEffect(() => { setSel(0); }, [q]);
  useEffect(() => { list.current?.querySelector('.pr.on')?.scrollIntoView({ block: 'nearest' }); }, [sel]);
  const go = (r: Row | undefined) => { if (!r) return; pickerFrom.value = null; openCalc(r.def.id, r.sug ?? null); };
  const back = () => { if (pickerFrom.value === 'calc') { pickerFrom.value = null; openDialog('calc'); } else closeDialog(); };
  let n = -1;
  return (
    <div class="backdrop calc-pal" onMouseDown={e => { if (e.target === e.currentTarget) back(); }}>
      <div class="calc-pbox" role="dialog" aria-label={tr("Find a calculator")}>
        <div class="calc-pin">
          <CalcIcon calc size={20} />
          <input ref={input} placeholder={uiText("Find a calculator: filter, LED, via, impedance, dB...")} aria-label={tr("Find a calculator")} value={q} autocomplete="off" spellcheck={false}
            onInput={e => setQ((e.currentTarget as HTMLInputElement).value)}
            onKeyDown={e => {
              if (e.key === 'ArrowDown') { e.preventDefault(); setSel(x => Math.min(flat.length - 1, x + 1)); }
              else if (e.key === 'ArrowUp') { e.preventDefault(); setSel(x => Math.max(0, x - 1)); }
              else if (e.key === 'Enter') { e.preventDefault(); go(flat[sel]); }
              else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); back(); }
              else if (!q && /^[1-3]$/.test(e.key) && !e.ctrlKey && !e.altKey) { const r = rows.find(g => g.group === 'Recent')?.rows[+e.key - 1]; if (r) { e.preventDefault(); go(r); } }
            }} />
          <kbd>Esc</kbd>
        </div>
        <div class="calc-plist" ref={list} role="listbox" aria-label={tr("Calculators")}>
          {rows.map(g => (
            <Fragment key={g.group}>
              <div class="pg">{g.group}</div>
              {g.rows.map(r => { n++; const i = n; return (
                <div key={g.group + r.def.id} role="option" aria-selected={i === sel} class={'pr' + (i === sel ? ' on' : '')} onMouseMove={() => { if (sel !== i) setSel(i); }} onClick={() => go(r)}>
                  <CalcIcon def={r.def} size={22} />
                  <div class="tx"><div class="t"><Mark s={r.def.title} q={q} />{r.tag && <span class="sug">{r.tag}</span>}</div><div class="d"><Mark s={r.desc} q={q} /></div></div>
                  <span class="k">{r.key === 'Enter' ? (i === sel ? uiText("Enter") : '') : r.key ? <kbd>{r.key}</kbd> : ''}</span>
                </div>
              ); })}
            </Fragment>
          ))}
          {!flat.length && <div class="pr none"><div class="d">{tr("No calculator matches. Try \"filter\", \"led\", \"via\", \"dB\".")}</div></div>}
        </div>
        <div class="calc-pfoot"><span><kbd>↑</kbd><kbd>↓</kbd> {tr("move")}</span><span><kbd>{tr("Enter")}</kbd> {tr("open")}</span><span><kbd>1</kbd>–<kbd>3</kbd> {tr("recent")}</span><span class="r">{hotkeyOf('tools.calc') ? uiText("{1} anywhere in the app", hotkeyOf('tools.calc').replace(/\+/g, ' ')) : uiText("Tools > Calculators")}</span></div>
      </div>
    </div>
  );
}
