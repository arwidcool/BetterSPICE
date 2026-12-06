import { uiText, tr } from '@/locales/language';
// The user guide view: the manual's text in a panel (contents, search, links, back / forward, find, pictures). One
// component for the three places it can be shown (floating panel, dock tab, pop-out window): see guide/state.ts.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import './guide.css';
import { Icon } from '@/shell/icons';
import { getCommand, runCommand } from '@/shell/commands';
import { focusBack } from '@/shell/focusBack';
import { loadGuide, guideBase, plain, search, resolveId, type GuideLib, type GuideUnit, type Hit } from './data';
import { guideNav, guideGo, guideBack, guideForward, canBack, canForward, guideQuery, guidePlace, closeGuide, setGuidePlace, type GuidePlace } from './state';

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const KIND: Record<string, string> = { tutorial: 'Tutorial', howto: 'How-to', explanation: 'Explanation', reference: 'Reference', lookup: 'Look-up' };

function mark(text: string, q: string): string {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return esc(text);
  const re = new RegExp('(' + terms.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')', 'ig');
  return text.split(re).map((p, i) => (i % 2 ? `<mark>${esc(p)}</mark>` : esc(p))).join('');
}

/** text matches of `q` under `root`, as ranges (the CSS Custom Highlight API paints them without touching the text) */
function findRanges(root: HTMLElement, q: string): Range[] {
  const out: Range[] = [];
  if (!q) return out;
  const doc = root.ownerDocument, ql = q.toLowerCase();
  const w = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = w.nextNode() as Text | null; n && out.length < 3000; n = w.nextNode() as Text | null) {
    const p = n.parentElement;
    if (!p || p.closest('caption.m-sr, script, style')) continue;
    const t = n.data.toLowerCase();
    for (let i = t.indexOf(ql); i >= 0 && out.length < 3000; i = t.indexOf(ql, i + ql.length)) {
      const r = doc.createRange(); r.setStart(n, i); r.setEnd(n, i + ql.length); out.push(r);
    }
  }
  return out;
}

export function GuideView({ place, onClose }: { place: GuidePlace; onClose?: () => void }) {
  const [lib, setLib] = useState<GuideLib | null>(null);
  const [err, setErr] = useState('');
  const root = useRef<HTMLElement>(null);
  const main = useRef<HTMLDivElement>(null);
  const art = useRef<HTMLElement>(null);
  const q = guideQuery.value;
  const nav = guideNav.value;
  const [findOpen, setFindOpen] = useState(false);
  const [findQ, setFindQ] = useState('');
  const [cur, setCur] = useState(0);
  const [count, setCount] = useState(0);
  const ranges = useRef<Range[]>([]);

  useEffect(() => { loadGuide().then(setLib, e => setErr(String(e?.message ?? e))); }, []);
  const hits = useMemo<Hit[]>(() => (lib && q.trim() ? search(lib, q.trim()) : []), [lib, q]);
  const rid = lib ? resolveId(lib, nav.id) : nav.id;
  const unit: GuideUnit | null = lib && nav.id !== 'toc' ? lib.unitOfId.get(rid) ?? null : null;
  const contents = nav.id === 'toc';
  const showHits = q.trim().length > 0;
  const base = useMemo(() => guideBase() + 'img/', []);
  const html = useMemo(() => (unit ? unit.html.replace(/src="img\//g, `src="${base}`) : ''), [unit, base]);

  // scroll to the section (or the top of the chapter), and mark the row or heading that was asked for. Pictures above
  // it load late (they are lazy) and push it down: until the reader scrolls, the section is put back in place as they land.
  const align = useRef<(() => void) | null>(null);
  const settling = useRef(false);
  useLayoutEffect(() => {
    const m = main.current;
    align.current = null; settling.current = false;
    if (!m || showHits) return;
    const el = unit && rid !== unit.key ? m.querySelector<HTMLElement>(`[id="${CSS.escape(rid)}"]`) : null;
    if (!el) { m.scrollTop = 0; return; }
    const isRow = !!el.closest('td');
    const tgt = isRow ? el.closest<HTMLElement>('tr') ?? el : el;
    const put = () => { m.scrollTop = Math.max(0, tgt.getBoundingClientRect().top - m.getBoundingClientRect().top + m.scrollTop - (isRow ? m.clientHeight / 3 : 10)); };
    put();
    align.current = put; settling.current = true;
    m.querySelectorAll('.gd-flash').forEach(x => x.classList.remove('gd-flash'));
    void tgt.offsetWidth;
    tgt.classList.add('gd-flash');
    const t = setTimeout(() => tgt.classList.remove('gd-flash'), 2600);
    const t2 = setTimeout(() => { settling.current = false; }, 4000);
    return () => { clearTimeout(t); clearTimeout(t2); };
  }, [unit, nav.n, rid, showHits, lib]);
  const reader = () => { settling.current = false; };

  // the floating panel takes the keyboard when it opens, so Esc closes it (it stayed on BODY, where nothing heard Esc), and gives
  // it back to where it came from when it closes
  useEffect(() => {
    const before = document.activeElement, r = root.current;
    if (place !== 'float' || !r || r.ownerDocument !== document) return; // (a pop-out window has its own focus)
    if (!r.contains(before)) { r.tabIndex = -1; r.focus({ preventScroll: true }); }
    return () => focusBack(before);
  }, []);

  // find in the section on screen
  const win = () => root.current?.ownerDocument.defaultView as (Window & typeof globalThis) | null;
  useEffect(() => {
    const w = win(), a = art.current;
    const reg = (w as any)?.CSS?.highlights as Map<string, unknown> | undefined;
    ranges.current = findOpen && a && findQ ? findRanges(a, findQ) : [];
    setCount(ranges.current.length);
    setCur(0);
    if (!reg || !w) return;
    const H = (w as any).Highlight;
    if (ranges.current.length) reg.set('guide-find', new H(...ranges.current)); else reg.delete('guide-find');
    return () => { reg.delete('guide-find'); reg.delete('guide-find-cur'); };
  }, [findOpen, findQ, unit, showHits, html]);
  useEffect(() => {
    const w = win(), reg = (w as any)?.CSS?.highlights as Map<string, unknown> | undefined;
    const r = ranges.current[cur];
    if (!reg || !w) return;
    if (!r) { reg.delete('guide-find-cur'); return; }
    reg.set('guide-find-cur', new (w as any).Highlight(r));
    const m = main.current;
    const rect = r.getBoundingClientRect();
    if (m && rect.height) { const mr = m.getBoundingClientRect(); if (rect.top < mr.top + 20 || rect.bottom > mr.bottom - 20) m.scrollTop += rect.top - mr.top - m.clientHeight / 3; }
  }, [cur, count, findQ]);
  const step = (d: number) => { if (count) setCur((cur + d + count) % count); };

  const go = (id: string, withFind = '') => {
    guideGo(id);
    if (withFind) { setFindQ(withFind); setFindOpen(true); } else setFindOpen(false);
    guideQuery.value = '';
  };
  const onArt = (e: MouseEvent) => {
    const t = e.target as HTMLElement;
    const a = t.closest('a');
    if (a) {
      const href = a.getAttribute('href') ?? '';
      e.preventDefault();
      if (href.startsWith('#')) { const id = decodeURIComponent(href.slice(1)); if (id && id !== 'index') go(id === 'cover' || id === 'back' ? 'toc' : id); }
      return;
    }
    const img = t.closest('img');
    if (img) img.classList.toggle('gd-zoom');
  };
  const onKey = (e: KeyboardEvent) => {
    const k = e.key;
    if ((e.ctrlKey || e.metaKey) && k.toLowerCase() === 'f') { e.preventDefault(); e.stopPropagation(); setFindOpen(true); requestAnimationFrame(() => root.current?.querySelector<HTMLInputElement>('.gd-find input')?.select()); return; }
    if (e.altKey && k === 'ArrowLeft') { e.preventDefault(); guideBack(); return; }
    if (e.altKey && k === 'ArrowRight') { e.preventDefault(); guideForward(); return; }
    if (k === 'Escape') {
      if (findOpen) { e.preventDefault(); setFindOpen(false); main.current?.focus(); return; }
      if (guideQuery.peek()) { e.preventDefault(); guideQuery.value = ''; return; }
      if (place === 'float') { e.preventDefault(); closeGuide(); }
    }
  };
  // mouse "back" and "forward" buttons
  const onMouseUp = (e: MouseEvent) => { if (e.button === 3) { e.preventDefault(); guideBack(); } else if (e.button === 4) { e.preventDefault(); guideForward(); } };

  const hasPdf = !!getCommand('help.manual');
  return (
    <section class={`guide-root gd-${place}`} ref={root} aria-label={tr("User guide")} data-guide={place} onKeyDown={onKey} onMouseUp={onMouseUp}>
      <header class="gd-bar">
        <button class="tb" title={tr("Back (Alt+Left)")} aria-label={tr("Back")} disabled={!canBack.value} onClick={guideBack}><span class="gd-arrow">←</span></button>
        <button class="tb" title={tr("Forward (Alt+Right)")} aria-label={tr("Forward")} disabled={!canForward.value} onClick={guideForward}><span class="gd-arrow">→</span></button>
        <button class={'gd-btn' + (contents && !showHits ? ' on' : '')} title={tr("The guide's table of contents")} onClick={() => go('toc')}>{tr("Contents")}</button>
        <label class="srch gd-search">
          <Icon name="search" size={14} />
          <input type="search" placeholder={tr("Search the guide")} aria-label={tr("Search the guide")} value={q} onInput={e => { guideQuery.value = (e.currentTarget as HTMLInputElement).value; }}
            onKeyDown={e => { if (e.key === 'Enter' && hits[0]) { e.preventDefault(); go(hits[0].s.id, q.trim()); } else if (e.key === 'ArrowDown') { e.preventDefault(); root.current?.querySelector<HTMLElement>('.gd-hit')?.focus(); } }} />
        </label>
        <span class="gd-grow" />
        <button class={'tb' + (findOpen ? ' on' : '')} title={tr("Find in this section (Ctrl+F)")} aria-label={tr("Find in this section")} aria-pressed={findOpen} onClick={() => { setFindOpen(!findOpen); }}>{tr("Find")}</button>
        {hasPdf && <button class="tb" title={tr("Open the PDF manual")} aria-label={tr("Open the PDF manual")} onClick={() => runCommand('help.manual')}>PDF</button>}
        <span class="gd-places" role="group" aria-label={tr("Where the guide is shown")}>
          <button class={'tb' + (place === 'float' ? ' on' : '')} title={tr("Floating panel over the window")} aria-label={tr("Floating panel")} aria-pressed={place === 'float'} onClick={() => setGuidePlace('float')}><Icon name="pane" size={15} /></button>
          <button class={'tb' + (place === 'dock' ? ' on' : '')} title={tr("Dock it as a tab of the bottom dock")} aria-label={tr("Dock tab")} aria-pressed={place === 'dock'} onClick={() => setGuidePlace('dock')}><Icon name="dockin" size={15} /></button>
          <button class={'tb' + (place === 'popout' ? ' on' : '')} title={tr("Pop it out into its own window")} aria-label={tr("Pop out")} aria-pressed={place === 'popout'} onClick={() => setGuidePlace('popout')}><Icon name="popout" size={15} /></button>
        </span>
        <button class="tb" title={place === 'dock' ? uiText("Close the guide tab") : 'Close the guide (Esc)'} aria-label={tr("Close the guide")} onClick={onClose ?? closeGuide}><Icon name="close" size={14} /></button>
      </header>
      {findOpen && (
        <div class="gd-find" role="search">
          <input type="search" placeholder={tr("Find in this section")} aria-label={tr("Find in this section")} value={findQ} autoFocus
            onInput={e => setFindQ((e.currentTarget as HTMLInputElement).value)}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); step(e.shiftKey ? -1 : 1); } }} />
          <span class="gd-count" aria-live="polite">{findQ ? (count ? uiText("{1} of {2}", cur + 1, count) : uiText("No match")) : ''}</span>
          <button class="tb" title={tr("Previous match (Shift+Enter)")} aria-label={tr("Previous match")} onClick={() => step(-1)}>↑</button>
          <button class="tb" title={tr("Next match (Enter)")} aria-label={tr("Next match")} onClick={() => step(1)}>↓</button>
          <button class="tb" title={tr("Close find (Esc)")} aria-label={tr("Close find")} onClick={() => setFindOpen(false)}><Icon name="close" size={13} /></button>
        </div>
      )}
      <div class="gd-body">
        <nav class="gd-toc" aria-label={tr("Guide contents")}>{lib && <Toc lib={lib} unit={unit} go={go} />}</nav>
        <div class="gd-main" ref={main} tabIndex={0} onWheel={reader} onPointerDown={reader} onKeyDown={reader}>
          {err && <div class="gd-msg">{tr("The guide could not be loaded:")} {err}</div>}
          {!lib && !err && <div class="gd-msg">{tr("Loading the guide…")}</div>}
          {lib && showHits && (
            <div class="gd-hits" aria-label={tr("Search results")}>
              <div class="gd-hits-h">{hits.length ? `${hits.length}${hits.length >= 40 ? '+' : ''} sections match “${q.trim()}”` : uiText("Nothing in the guide matches “{1}”.", q.trim())}</div>
              {hits.map(h => (
                <button key={h.s.id} class="gd-hit" onClick={() => go(h.s.id, q.trim())}
                  onKeyDown={e => { const n = e.key === 'ArrowDown' ? (e.currentTarget as HTMLElement).nextElementSibling : e.key === 'ArrowUp' ? (e.currentTarget as HTMLElement).previousElementSibling : null; if (n instanceof HTMLElement && n.classList.contains('gd-hit')) { e.preventDefault(); n.focus(); } }}>
                  <b>{h.s.title}</b><span class="gd-crumb">{h.s.unit.num ? `${h.s.unit.num}  ` : ''}{h.s.unit.title}</span>
                  <span class="gd-snip" dangerouslySetInnerHTML={{ __html: mark(h.snippet, q) }} />
                </button>
              ))}
            </div>
          )}
          {lib && !showHits && contents && <Contents lib={lib} go={go} />}
          {lib && !showHits && !contents && !unit && <div class="gd-msg">{tr("There is no section called “")}{nav.id}{uiText("” in the guide.") + " "}<button class="linkbtn" onClick={() => go('toc')}>{tr("Open the contents")}</button>.</div>}
          {lib && !showHits && unit && <article class={'gd-article' + (unit.partPage ? ' gd-part' : '')} ref={art} data-unit={unit.key} data-target={rid} onClick={onArt as any} onLoadCapture={() => { if (settling.current) align.current?.(); }} dangerouslySetInnerHTML={{ __html: html }} />}
        </div>
      </div>
    </section>
  );
}

function Toc({ lib, unit, go }: { lib: GuideLib; unit: GuideUnit | null; go: (id: string) => void }) {
  const front = lib.units.filter(u => u.front);
  return (
    <ul class="gd-tree">
      {front.map(u => <li key={u.key}><button class={'gd-t1' + (unit === u ? ' on' : '')} onClick={() => go(u.key)}>{u.title}</button></li>)}
      {lib.parts.map(p => (
        <li key={p.id} class="gd-tp">
          <button class={'gd-tph' + (unit?.key === p.id ? ' on' : '')} onClick={() => go(p.id)}><span class="gd-rn">{p.roman}</span>{p.title}</button>
          <ul>
            {p.chapters.map(k => {
              const c = lib.byKey.get(k);
              if (!c) return null;
              const on = unit === c;
              return (
                <li key={k}>
                  <button class={'gd-t2' + (on ? ' on' : '')} onClick={() => go(c.key)}><span class="gd-cn">{c.num}</span>{c.title}</button>
                  {on && c.subs.length > 1 && <ul class="gd-subs">{c.subs.map(s => <li key={s.id}><button onClick={() => go(s.id)}>{plain(s.title)}</button></li>)}</ul>}
                </li>
              );
            })}
          </ul>
        </li>
      ))}
    </ul>
  );
}

function Contents({ lib, go }: { lib: GuideLib; go: (id: string) => void }) {
  return (
    <div class="gd-contents">
      <h1>{uiText("BetterSPICE user guide")}</h1>
      <p class="gd-lead">{tr("The user manual, in the app. Version")} {lib.version}, {lib.date}{uiText(". Press") + " "}<kbd>F1</kbd> {tr("with the pointer over anything to open the section that explains it.")}</p>
      <ul class="gd-front">{lib.units.filter(u => u.front).map(u => <li key={u.key}><button onClick={() => go(u.key)}>{u.title}</button></li>)}</ul>
      {lib.parts.map(p => (
        <section key={p.id}>
          <h2><button onClick={() => go(p.id)}><span class="gd-rn">{p.roman}</span>{p.title}</button></h2>
          <p>{plain(p.blurb)}</p>
          <ul class="gd-chs">
            {p.chapters.map(k => { const c = lib.byKey.get(k); return c ? <li key={k}><button onClick={() => go(c.key)}><span class="gd-cn">{c.num}</span><span>{c.title}</span>{c.kind && KIND[c.kind] && <i>{KIND[c.kind]}</i>}</button></li> : null; })}
          </ul>
        </section>
      ))}
    </div>
  );
}
