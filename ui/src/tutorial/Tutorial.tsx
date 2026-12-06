import { uiText, tr } from '@/locales/language';
// The tour on screen: the dimmed window with the target cut out, the step card, the first-open welcome and the chapter
// list. Everything reads the step data (steps-*.ts) and the real elements' positions at every frame.
import { focusBack } from '@/shell/focusBack';
import { render } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import * as C from '@/state/circuit';
import { dialog, openMenu } from '@/state/ui';
import { totalModels } from '@/panels/library/catalog';
import { examples } from '@/panels/examples/data';
import { hotkeyOf } from '@/shell/commands';
import type { Cue, Sel, Step } from './types';
import { place, type Place, type R } from './layout';
import { askLeave, back, chaptersOf, chooser, ctx, curStep, dismissWelcome, exit, hintText, last, next, nudge, openChapters, pos, saved, startFull, startQuick, stepsOf, tryState, totalSteps } from './store';
import { enterPractice, practiceTab } from './practice';
import { Wordmark } from '@/shell/icons';
import { UpdateNote } from '@/shell/UpdateNote';

const nf = new Intl.NumberFormat('en-US');
/** {models} and {examples} come from the app, so a count is never typed into a step */
/** {key:command.id} is that command's key as the user has it now (Keyboard shortcuts), drawn as keycaps */
const keycaps = (id: string) => { const k = hotkeyOf(id); return k ? k.split('+').map(p => `<kbd>${p}</kbd>`).join(' ') : 'its menu entry'; };
const fill = (t: string) => t.replace(/\{models\}/g, nf.format(totalModels.value)).replace(/\{examples\}/g, nf.format(examples.value.length)).replace(/\{key:([\w.]+)\}/g, (_, id: string) => keycaps(id));

const IC = {
  check: <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="square"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>,
  checkSm: <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="square"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>,
  bolt: <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" stroke-width="2" stroke-linecap="square"><path d="M13 3L5 13.5h6L10 21l9-11.5h-6.5z" /></svg>,
  grid: <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" stroke-width="2" stroke-linecap="square"><path d="M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z" /></svg>,
  clock: <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="square"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>,
};

/* ------------------------------------------------------------------ geometry from the live window */
interface TRect extends R { live: boolean }
const visible = (r: DOMRect) => r.width > 0 && r.height > 0;

/** The rectangle of a target now: the union of its matches, padded, kept inside the window. null: not on screen. */
function resolve(t: Sel, forceLive = false): TRect | null {
  let els = [...document.querySelectorAll<HTMLElement>(t.sel)].filter(e => !e.closest('#tut-host'));
  if (t.text) els = els.filter(e => (e.textContent || '').includes(t.text!));
  if (t.first) els = els.slice(0, 1);
  if (t.up) els = els.map(e => { let x: HTMLElement = e; for (let i = 0; i < t.up!; i++) x = x.parentElement ?? x; return x; });
  // an element scrolled out of the window (a library category below the fold) is not a target until it is scrolled back
  const rs = els.map(e => e.getBoundingClientRect()).filter(r => visible(r) && r.bottom > 2 && r.top < innerHeight - 2 && r.right > 2 && r.left < innerWidth - 2);
  if (!rs.length) { revealOffscreen(els); return null; }
  const x0 = Math.min(...rs.map(r => r.left)), y0 = Math.min(...rs.map(r => r.top)), x1 = Math.max(...rs.map(r => r.right)), y1 = Math.max(...rs.map(r => r.bottom));
  const p = t.pad ?? 4, VW = innerWidth, VH = innerHeight;
  const x = Math.max(0, x0 - p), y = Math.max(0, y0 - p);
  return { x, y, w: Math.min(x1 + p, VW) - x, h: Math.min(y1 + p, VH) - y, live: forceLive || !!t.live };
}

let lastReveal = 0;
/** Something the step points at exists but is scrolled out of sight: bring it back (at most twice a second). */
function revealOffscreen(els: HTMLElement[]) {
  const now = performance.now();
  if (now - lastReveal < 500) return;
  const e = els.find(x => visible(x.getBoundingClientRect()));
  if (!e) return;
  lastReveal = now;
  e.scrollIntoView({ block: 'center', inline: 'nearest' });
}

/** grid point -> window pixels, from the canvas element and the shared view (follows pan, zoom and resize) */
function gridToScreen(gx: number, gy: number): [number, number] | null {
  const el = document.querySelector<HTMLElement>('.bs-editor');
  if (!el) return null;
  const r = el.getBoundingClientRect(), v = C.view.peek();
  return [r.left + r.width / 2 + (gx - v.cx) * 20 * v.zoom, r.top + r.height / 2 + (gy - v.cy) * 20 * v.zoom];
}
type CueGeo = { type: 'spot'; x: number; y: number; w: number; h: number; label: string } | { type: 'path'; a: [number, number]; b: [number, number]; labels: [string, string]; sides: ['t' | 'b', 't' | 'b'] } | { type: 'pin'; at: [number, number]; label: string };
function cueGeo(cues: Cue[]): CueGeo[] {
  const out: CueGeo[] = [];
  for (const c of cues) {
    if (c.type === 'spot') { const a = gridToScreen(c.grid[0], c.grid[1]), b = gridToScreen(c.grid[0] + c.grid[2], c.grid[1] + c.grid[3]); if (a && b) out.push({ type: 'spot', x: a[0], y: a[1], w: b[0] - a[0], h: b[1] - a[1], label: c.label }); }
    else if (c.type === 'path') { const a = gridToScreen(...c.from), b = gridToScreen(...c.to); if (a && b) out.push({ type: 'path', a, b, labels: c.labels, sides: c.sides ?? ['t', 'b'] }); }
    else { const a = gridToScreen(...c.at); if (a) out.push({ type: 'pin', at: a, label: c.label }); }
  }
  return out;
}
const cueBoxes = (g: CueGeo[]): R[] => g.flatMap((c): R[] => c.type === 'spot' ? [{ x: c.x, y: c.y - 28, w: c.w, h: c.h + 28 }] : c.type === 'path' ? [{ x: Math.min(c.a[0], c.b[0]) - 14, y: Math.min(c.a[1], c.b[1]) - 40, w: Math.abs(c.a[0] - c.b[0]) + 28, h: Math.abs(c.a[1] - c.b[1]) + 80 }] : [{ x: c.at[0] - 70, y: c.at[1] - 40, w: 140, h: 54 }]);

interface Frame { VW: number; VH: number; targets: TRect[]; cues: CueGeo[]; pl: Place; key: string }

/* ------------------------------------------------------------------ the keys */
const typing = (t: EventTarget | null) => t instanceof HTMLElement && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable);
const isWaiting = (s: Step | null) => !!s?.tryIt && tryState.value === 'waiting';

/** Everything except the live targets (and the card) cannot be clicked, focused or tabbed to while a step is up */
function setInert(live: HTMLElement[], inerted: Set<HTMLElement>) {
  const app = document.querySelector<HTMLElement>('.app');
  if (!app) return;
  const want = new Set<HTMLElement>();
  const walk = (node: HTMLElement) => {
    for (const c of [...node.children] as HTMLElement[]) {
      if (live.some(l => c === l || c.contains(l))) { if (!live.some(l => c === l || l.contains(c))) walk(c); }
      // dialogs the step asked for come and go by themselves: never lock their backdrop (the poll closes any other one)
      else if (!live.some(l => l.contains(c)) && !/\b(backdrop|ex-back)\b/.test(c.className)) want.add(c);
    }
  };
  if (live.length) walk(app); else for (const c of [...app.children] as HTMLElement[]) want.add(c);
  for (const el of [...inerted]) if (!want.has(el)) { el.inert = false; inerted.delete(el); }
  for (const el of want) if (!inerted.has(el)) { el.inert = true; inerted.add(el); }
}

/* ------------------------------------------------------------------ the card of a step */
function Tour() {
  const p = pos.value!;
  const s = curStep()!;
  const steps = stepsOf(p);
  const ch = p.kind === 'full' ? chaptersOf()[p.ch] : null;
  const [frame, setFrame] = useState<Frame | null>(null);
  const [shake, setShake] = useState(false);
  const cardRef = useRef<HTMLDivElement>(null);
  const waiting = isWaiting(s);
  const done = !!s.tryIt && tryState.value === 'done';
  const asking = askLeave.value;
  const hint = hintText.value;
  const dirKey = `${p.kind}${p.ch}.${p.i}|${tryState.value}|${hint ?? ''}|${asking}`;

  // frame loop: where the targets are now, and where the card goes
  useEffect(() => {
    let raf = 0, lastKey = '';
    const inerted = new Set<HTMLElement>();
    let lastInert = 0;
    const tick = () => {
      raf = requestAnimationFrame(tick);
      const card = cardRef.current;
      if (!card) return;
      const VW = innerWidth, VH = innerHeight;
      const targets = (s.targets ?? []).map(t => resolve(t)).filter((r): r is TRect => !!r);
      const cues = waiting ? cueGeo(s.tryIt!.cues?.(ctx) ?? []) : [];
      const mm = document.querySelector<HTMLElement>('.bs-maptoggle')?.getBoundingClientRect();
      const clear = [...cueBoxes(cues), ...(mm && visible(mm) ? [{ x: mm.left, y: mm.top, w: mm.width, h: mm.height }] : [])];
      const an = s.anchor ? resolve({ ...s.anchor, pad: 0 }) : null;
      const key = JSON.stringify([VW, VH, targets, cues, an, dirKey, card.offsetHeight, card.offsetWidth]);
      if (key !== lastKey) {
        lastKey = key;
        const prim = targets[s.primary ?? 0] ?? targets[0] ?? null;
        const heightAt = (w: number) => { const old = card.style.width; card.style.width = w + 'px'; const h = card.offsetHeight; card.style.width = old; return h; };
        const pl = place({ VW, VH, targets, clear, primary: prim, anchor: an ? [an.x + an.w / 2, an.y + an.h / 2] : null, side: s.side, heightAt, widths: VW < 1100 || VH < 720 ? [300, 280, 260, 244] : [344, 320, 296, 280, 260, 244] });
        setFrame({ VW, VH, targets, cues, pl, key });
      }
      // what may be touched: the live targets (and what they hold) and the card
      const now = performance.now();
      if (now - lastInert > 200) {
        lastInert = now;
        const live = (s.targets ?? []).filter(t => t.live).flatMap(t => [...document.querySelectorAll<HTMLElement>(t.sel)].filter(e => !t.text || (e.textContent || '').includes(t.text)).map(e => { let x = e; for (let i = 0; i < (t.up ?? 0); i++) x = x.parentElement ?? x; return x; }));
        for (const l of s.allow?.live ?? []) live.push(...document.querySelectorAll<HTMLElement>(l));
        setInert(live, inerted);
      }
    };
    raf = requestAnimationFrame(tick);
    return () => { cancelAnimationFrame(raf); for (const el of inerted) el.inert = false; inerted.clear(); };
  }, [s.id, dirKey]);

  // Try it: completion from the real app state, a gentle hint when something else was done, and the guard rails
  useEffect(() => {
    let lastHint: string | null = null;
    const say = (t: string) => { hintText.value = t; setTimeout(() => { if (hintText.peek() === t) hintText.value = null; }, 7000); };
    const id = setInterval(() => {
      if (pos.peek() !== p && (pos.peek()?.i !== p.i || pos.peek()?.ch !== p.ch || pos.peek()?.kind !== p.kind)) return;
      // the tour lives on the practice tab: come back to it if the user left (Ctrl+Tab, Ctrl+W, a new circuit)
      if (practiceTab() === null || !ctx.onPractice()) {
        const was = practiceTab();
        const closed = was === null || !C.docs.peek().some(t => t.id === was);
        if (enterPractice()) say(closed ? 'The practice circuit was closed, so the tour opened it again.' : 'The tour works in the Practice circuit tab, so it brought you back to it.');
      }
      // menus and dialogs the step did not ask for are closed (they would sit behind the dimmed window)
      if (openMenu.peek() && s.allow?.menu !== openMenu.peek()) { openMenu.value = null; }
      if (dialog.peek() && s.allow?.dialog !== dialog.peek()) { dialog.value = null; say('That window was closed to keep the tour on track.'); }
      if (!s.tryIt || tryState.peek() === 'done') return;
      try {
        if (s.tryIt.check(ctx)) { tryState.value = 'done'; hintText.value = null; return; }
        const h = s.tryIt.hint?.(ctx) ?? null;
        if (h !== null) { if (hintText.peek() !== h) hintText.value = h; lastHint = h; }
        else if (lastHint !== null && hintText.peek() === lastHint) { hintText.value = null; lastHint = null; }
      } catch (e) { console.error('tutorial: check failed', s.id, e); }
    }, 100);
    return () => clearInterval(id);
  }, [s.id, p.kind, p.ch, p.i]);

  // keys: Esc asks (or leaves what the app has open first), arrows and Enter move, everything else stays with the app
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.altKey || e.metaKey) { if (!waiting && !asking && e.key !== 'Tab') { e.stopImmediatePropagation(); e.preventDefault(); } return; }
      const k = e.key, t = e.target;
      if (k === 'Escape') {
        if (asking) { askLeave.value = false; e.preventDefault(); e.stopImmediatePropagation(); return; }
        // the app's own Esc first: a menu, a dialog, a tool being placed, a text field being edited
        // (a menu or dialog the step itself opened for reading is not the app's business: Esc asks)
        const mine = !s.tryIt && ((openMenu.peek() === s.allow?.menu && !!s.allow?.menu && !dialog.peek()) || (dialog.peek() === s.allow?.dialog && !!s.allow?.dialog && !openMenu.peek()));
        if (!mine && (openMenu.peek() || dialog.peek())) return;
        if (C.tool.peek().kind !== 'select' || typing(t)) return;
        askLeave.value = true; e.preventDefault(); e.stopImmediatePropagation();
        return;
      }
      const onCard = t instanceof HTMLElement && !!t.closest('.tut-card');
      const onButton = t instanceof HTMLElement && t.tagName === 'BUTTON';
      const move = (d: 1 | -1) => { e.preventDefault(); e.stopImmediatePropagation(); if (d === 1) { if (!waiting && !asking) void next(); } else if (!asking) void back(); };
      if (k === 'ArrowRight' && !typing(t) && !waiting) return move(1);
      if (k === 'ArrowLeft' && !typing(t) && !waiting) return move(-1);
      if (k === 'Enter' && !typing(t) && !(onButton && onCard) && !waiting && !asking) return move(1);
      // a step that is only read: the app's other keys stay quiet behind the dimmed window
      if (!waiting && k !== 'Tab' && !onCard && !s.allow?.keys) { e.stopImmediatePropagation(); if (k.length === 1 || /^F\d+/.test(k)) e.preventDefault(); }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [s.id, waiting, asking]);

  // focus: a read step puts it on Next (Enter moves on); a Try-it leaves it with the app so the keys work
  useEffect(() => {
    const a = document.activeElement;
    if (asking) { cardRef.current?.querySelector<HTMLElement>('[data-keep]')?.focus({ preventScroll: true }); return; }
    if (s.tryIt) { if (a instanceof HTMLElement && a.closest('.tut-card')) { a.blur(); document.querySelector<HTMLElement>('.bs-editor canvas[tabindex]')?.focus({ preventScroll: true }); } }
    else requestAnimationFrame(() => cardRef.current?.querySelector<HTMLElement>('[data-next]')?.focus({ preventScroll: true }));
  }, [s.id, asking]);

  // a click on a locked area: the card shakes
  useEffect(() => { if (nudge.value) { setShake(true); const t = setTimeout(() => setShake(false), 320); return () => clearTimeout(t); } }, [nudge.value]);

  // the steps finished: the ones before this one, and this one once its try-it is done (a read step counts when the next is reached, so the last never shows 100 % before the tour ends)
  const pct = Math.floor(100 * (p.i + (s.tryIt && done ? 1 : 0)) / steps.length);
  const eyebrow = p.kind === 'quick' ? 'Quick intro' : `Chapter ${p.ch + 1} · ${ch!.short}`;
  const count = p.kind === 'quick' ? `Step ${p.i + 1} of ${steps.length}` : `Full tour · Step ${p.i + 1} of ${steps.length}`;
  const fr = frame, pl = fr?.pl;
  const block = (e: Event) => { e.preventDefault(); e.stopPropagation(); if (e.type === 'pointerdown' || e.type === 'mousedown') nudge.value = nudge.peek() + 1; };
  const D = fr ? (() => {
    let d = `M0 0H${fr.VW}V${fr.VH}H0Z`;
    for (const r of fr.targets) d += `M${r.x} ${r.y}h${r.w}v${r.h}h${-r.w}Z`;
    return d;
  })() : '';
  return (
    <div class="tut-root">
      {/* dimmed and grayed window; the targets are cut out of it, so a live target is the only part the pointer reaches */}
      <div class="tut-dim" aria-hidden="true" style={fr ? { clipPath: `path(evenodd,"${D}")` } : undefined}
        onPointerDown={block} onMouseDown={block} onClick={block} onContextMenu={block} onWheel={block as never} onDblClick={block} />
      {fr?.targets.map((r, i) => <div key={'s' + i} class={'tut-shield'} hidden={r.live} style={{ left: r.x, top: r.y, width: r.w, height: r.h }}
        onPointerDown={block} onMouseDown={block} onClick={block} onContextMenu={block} onWheel={block as never} />)}
      {fr?.targets.map((r, i) => <div key={'r' + i} class={'tut-ring' + (done ? ' ok' : '')} style={{ left: r.x, top: r.y, width: r.w, height: r.h }} />)}
      {fr && <Cues geo={fr.cues} />}
      <div ref={cardRef} class={'tut-card' + (shake ? ' shake' : '')} role="dialog" aria-modal="false" aria-labelledby="tut-title" aria-describedby="tut-body" tabIndex={-1}
        style={{ left: pl?.x ?? 0, top: pl?.y ?? 0, width: pl?.w ?? 344, visibility: pl ? 'visible' : 'hidden' }}>
        {pl && pl.side && pl.clean && <Notch pl={pl} />}
        {asking ? (
          <>
            <div class="tut-h"><span class="eyebrow">{tr(eyebrow)}</span></div>
            <h2 class="tut-t" id="tut-title">{tr("Leave the tour?")}</h2>
            <p class="tut-ask" id="tut-body">{p.kind === 'full' ? uiText("Your place is saved: Help > Full tour carries on from here.") + " " : ''}{tr("Your own circuits and settings are put back exactly as they were, and the practice circuit closes.")}</p>
            <div class="tut-f"><div class="tut-row"><button class="btn2 sm" onClick={() => exit()}>{tr("Leave the tour")}</button><span class="grow" /><button class="btn2 pri sm" data-keep onClick={() => { askLeave.value = false; }}>{tr("Keep going")}</button></div></div>
          </>
        ) : (
          <>
            <div class="tut-h"><span class="eyebrow">{tr(eyebrow)}</span>{s.tryIt && <span class={'tut-pill' + (done ? ' ok' : '')}>{done ? uiText("Done") : uiText("Try it")}</span>}</div>
            <h2 class="tut-t" id="tut-title">{tr(s.title)}</h2>
            <p class="tut-b" id="tut-body" dangerouslySetInnerHTML={{ __html: fill(tr(s.body)) }} />
            {s.points && <ul class="tut-pts">{s.points.map((t, i) => <li key={i}><span class="n">{i + 1}</span><span dangerouslySetInnerHTML={{ __html: fill(tr(t)) }} /></li>)}</ul>}
            <div aria-live="polite">
              {s.tryIt && (done
                ? <div class="tut-st done"><span style={{ color: 'var(--ok)' }}>{IC.check}</span><div><b class="h">{tr("Done")}</b><span class="s" dangerouslySetInnerHTML={{ __html: fill(tr(s.tryIt.done)) }} /></div></div>
                : <div class={'tut-st' + (hint ? ' hint' : '')}><i class="tut-dot" /><div><b class="h">{hint ? uiText("Not quite") : uiText("Waiting for you")}</b><span class="s" dangerouslySetInnerHTML={{ __html: fill(tr(hint ?? s.tryIt.wait)) }} />
                  <div class="acts">{s.tryIt.doIt && <button class="btn2 sm" onClick={() => { try { s.tryIt!.doIt!(ctx); } catch (e) { console.error('tutorial: do it failed', e); } }}>{tr("Do it for me")}</button>}<button class="tut-quiet" onClick={() => void next()}>{tr("Skip step")}</button></div></div></div>)}
            </div>
            <div class="tut-f">
              <div class="tut-prog" role="progressbar" aria-label={tr("Tour progress")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}><i style={{ width: pct + '%' }} /></div>
              <div class="tut-row"><span class="tut-count">{count}</span></div>
              <div class="tut-row">
                <button class="tut-quiet" onClick={() => { askLeave.value = true; }}>{tr("Skip tutorial")}</button><span class="grow" />
                {p.i > 0 && <button class="btn2 sm" onClick={() => void back()}>{tr("Back")}</button>}
                {!waiting && <button class="btn2 pri sm" data-next onClick={() => void next()}>{s.next ?? (last(p) && p.kind === 'full' ? uiText("Finish chapter") : uiText("Next"))}</button>}
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function Notch({ pl }: { pl: Place }) {
  const cw = pl.w - 2, chh = pl.h - 3;
  const along = (v: number, len: number) => Math.max(24, Math.min(len - 24, v));
  let cx = 0, cy = 0, rot = 0;
  if (pl.side === 'r') { cx = -4.5; cy = along(pl.ay - pl.y, chh); rot = -90; }
  else if (pl.side === 'l') { cx = cw + 4.5; cy = along(pl.ay - pl.y, chh); rot = 90; }
  else if (pl.side === 'b') { cx = along(pl.ax - pl.x, cw); cy = -4.5; rot = 0; }
  else { cx = along(pl.ax - pl.x, cw); cy = chh + 4.5; rot = 180; }
  return (
    <svg class="tut-notch" width="16" height="11" viewBox="0 0 16 11" style={{ left: cx - 8, top: cy - 5.5, transform: `rotate(${rot}deg)` }} aria-hidden="true">
      <path d="M0 11L8 0.5L16 11Z" fill="var(--surface)" stroke="none" />
      <path d="M0.5 11L8 1.2L15.5 11" fill="none" stroke="var(--accent)" />
    </svg>
  );
}

function Cues({ geo }: { geo: CueGeo[] }) {
  return (
    <>
      <svg class="tut-cues" viewBox={`0 0 ${innerWidth} ${innerHeight}`} aria-hidden="true">
        {geo.map((c, i) => {
          if (c.type === 'spot') return <rect key={i} x={c.x} y={c.y} width={c.w} height={c.h} rx="2" class="tut-spot" />;
          if (c.type === 'pin') return <circle key={i} cx={c.at[0]} cy={c.at[1]} r="11" class="tut-pinring" />;
          const [x1, y1] = c.a, [x2, y2] = c.b, ang = Math.atan2(y2 - y1, x2 - x1), R = 11, ah = 9;
          const sx = x1 + Math.cos(ang) * R, sy = y1 + Math.sin(ang) * R, ex = x2 - Math.cos(ang) * (R + ah - 2), ey = y2 - Math.sin(ang) * (R + ah - 2);
          const tx = x2 - Math.cos(ang) * R, ty = y2 - Math.sin(ang) * R, nx = -Math.sin(ang), ny = Math.cos(ang);
          return <g key={i}><path d={`M${sx} ${sy}L${ex} ${ey}`} class="tut-flow" /><path d={`M${tx} ${ty}L${tx - Math.cos(ang) * ah + nx * 6} ${ty - Math.sin(ang) * ah + ny * 6}L${tx - Math.cos(ang) * ah - nx * 6} ${ty - Math.sin(ang) * ah - ny * 6}Z`} fill="var(--accent)" /><circle cx={x1} cy={y1} r={R} class="tut-pinring" /><circle cx={x2} cy={y2} r={R} class="tut-pinring" /></g>;
        })}
      </svg>
      {geo.map((c, i) => c.type === 'spot' ? <div key={i} class="tut-tag" style={{ left: c.x + c.w / 2, top: c.y - 26 }}>{c.label}</div>
        : c.type === 'pin' ? <div key={i} class="tut-tag" style={{ left: c.at[0], top: c.at[1] - 38 }}>{c.label}</div>
        : <><div key={i + 'a'} class="tut-tag" style={{ left: c.a[0], top: c.a[1] + (c.sides[0] === 't' ? -36 : 20) }}>{c.labels[0]}</div><div key={i + 'b'} class="tut-tag" style={{ left: c.b[0], top: c.b[1] + (c.sides[1] === 't' ? -36 : 20) }}>{c.labels[1]}</div></>)}
    </>
  );
}

/* ------------------------------------------------------------------ the chooser cards */
/** Focus in, Tab kept inside, Esc closes, the window behind locked while the card is up */
function useCard(onEsc: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const app = document.querySelector<HTMLElement>('.app'); const kids = app ? ([...app.children] as HTMLElement[]).filter(c => !c.inert) : [];
    for (const k of kids) k.inert = true;
    const first = ref.current?.querySelector<HTMLElement>('[data-first]') ?? ref.current;
    first?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); onEsc(); return; }
      if (e.key === 'Tab') {
        const list = [...ref.current!.querySelectorAll<HTMLElement>('button:not(:disabled)')];
        if (!list.length) return;
        const i = list.indexOf(document.activeElement as HTMLElement);
        if (e.shiftKey && i <= 0) { e.preventDefault(); list[list.length - 1].focus(); } else if (!e.shiftKey && (i === -1 || i === list.length - 1)) { e.preventDefault(); list[0].focus(); }
        return;
      }
      // the window behind does not hear the app's keys while the card is up
      if (!(e.target instanceof HTMLElement && e.target.closest('.tut-card'))) { e.stopImmediatePropagation(); }
      else if (e.key.length === 1 || /^F\d+/.test(e.key) || e.ctrlKey || e.altKey) e.stopImmediatePropagation();
    };
    window.addEventListener('keydown', onKey, true);
    return () => { window.removeEventListener('keydown', onKey, true); for (const k of kids) k.inert = false; focusBack(before); };
  }, []);
  return ref;
}

function Welcome() {
  const ref = useCard(dismissWelcome);
  return (
    <div class="tut-root">
      <div class="tut-dim plain" />
      <div ref={ref} class="tut-card tut-wel tut-ctr" role="dialog" aria-modal="true" aria-labelledby="tut-wt" tabIndex={-1}>
        <div class="tut-h"><Wordmark height={26} /><span class="eyebrow">{tr("Welcome")}</span></div>
        <h1 id="tut-wt">{tr("Learn it by using it")}</h1>
        <p class="lead">{tr("Two ways in. Both run on a practice circuit in its own tab, so nothing of yours is touched. You can leave at any step.")}</p>
        <div class="tut-opts">
          <div class="tut-opt rec"><div class="top">{IC.bolt}<h3>{tr("Quick intro")}</h3></div>
            <div class="meta"><span class="tut-chip acc">{IC.clock}{tr("about 2 minutes")}</span><span class="tut-chip">{stepsOf({ kind: 'quick', ch: 0, i: 0 }).length} {tr("steps")}</span></div>
            <p>{uiText("Pick a part, place it, wire it, run it and read the scope. The shortest path to a circuit that works.")}</p>
            <button class="btn2 pri" data-first onClick={() => void startQuick()}>{tr("Start Quick intro")}</button></div>
          <div class="tut-opt"><div class="top">{IC.grid}<h3>{tr("Full tour")}</h3></div>
            <div class="meta"><span class="tut-chip">{IC.clock}{tr("about")} {chaptersOf().reduce((a, c) => a + parseFloat(c.min), 0)} {tr("minutes")}</span><span class="tut-chip">{chaptersOf().length} {tr("chapters")}</span></div>
            <p>{uiText("Every part of the app, one chapter at a time: editing, models, simulation, analysis, modules, reports. Stop at any chapter and pick up later.")}</p>
            <button class="btn2" onClick={() => openChapters()}>{tr("Start Full tour")}</button></div>
        </div>
        <UpdateNote />
        <div class="tut-wf"><button class="tut-quiet" onClick={dismissWelcome}>{tr("Not now")}</button><span class="grow" /><span>{tr("You can start either one again any time from")} <b>{tr("Help")}</b>.</span></div>
      </div>
    </div>
  );
}

function Chapters() {
  const ref = useCard(() => exit());
  const sv = saved.value, done = new Set(sv.full?.done ?? []);
  const list = chaptersOf(), cur = Math.max(0, Math.min(list.length - 1, sv.full?.ch ?? 0));
  const all = totalSteps();
  const doneSteps = list.reduce((a, c, i) => a + (done.has(i) ? c.steps.length : 0), 0);
  const left = list.filter((_, i) => !done.has(i)).length;
  const resume = sv.full && !done.has(cur) ? sv.full : null;
  const go = (i: number) => void startFull(i, resume && resume.ch === i ? resume.i : 0);
  // the chapter the big button starts: the one left half done, else the first not done, else the first again
  const target = resume ? cur : list.findIndex((_, i) => !done.has(i));
  const bigLabel = left === 0 ? 'Start again' : `${resume ? 'Continue' : done.size ? 'Next' : 'Start'}: ${target + 1}. ${list[target].title}`;
  return (
    <div class="tut-root">
      <div class="tut-dim plain" />
      <div ref={ref} class="tut-card tut-chap tut-ctr" role="dialog" aria-modal="true" aria-labelledby="tut-ct" tabIndex={-1}>
        <div>
          <div class="tut-h"><span class="eyebrow">{tr("Full tour")}</span></div>
          <h2 class="tut-t" id="tut-ct">{tr("Chapters")}</h2>
          <ol>
            {list.map((c, i) => {
              const st = done.has(i) ? 'done' : i === cur ? 'cur' : 'todo';
              return (
                <li key={c.id} class={st}>
                  <button class="row" data-first={i === cur ? '' : undefined} onClick={() => go(i)} aria-label={`${i + 1}. ${c.title}, ${c.steps.length} steps${st === 'done' ? ', done' : ''}`}>
                    <span class={'tut-tick ' + st}>{st === 'done' ? IC.checkSm : null}</span>
                    <span><b>{i + 1}. {tr(c.title)}</b><small>{tr(c.sub)}</small></span>
                    <span class="m">{c.steps.length} {tr("steps")}<br />{c.min}</span>
                  </button>
                </li>
              );
            })}
          </ol>
        </div>
        <div class="tut-side">
          <div class="blk" style={{ paddingTop: 44 }}><h4 class="eyebrow" style={{ margin: 0 }}>{tr("What it covers")}</h4>
            <p>{uiText("Every area of the app, in the order you meet it: drawing, parts and models, live simulation, the scope, every analysis, sheets and modules, reports and import.")}</p>
            <ul>{['Short chapters. Pick any one from the list', 'Hands-on: most steps ask you to do the thing', 'Runs on a practice circuit. Your circuits are never touched', 'Leave at any step and come back to the same place'].map(b => <li key={b}><span style={{ color: 'var(--accent)' }}>{IC.checkSm}</span><span>{b}</span></li>)}</ul></div>
          <div class="blk"><h4 class="eyebrow" style={{ margin: 0 }}>{tr("Your progress")}</h4>
            <div class="tut-stat"><div><b>{done.size} / {list.length}</b>{tr("chapters")}</div><div><b>{doneSteps} / {all}</b>{tr("steps")}</div><div><b>{left}</b>{tr("left")}</div></div></div>
          <div class="tut-f"><div class="tut-prog" role="progressbar" aria-label={tr("Full tour progress")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(100 * doneSteps / all)}><i style={{ width: Math.round(100 * doneSteps / all) + '%' }} /></div>
            <div class="tut-row"><span class="tut-count">{doneSteps} {tr("of")} {all} {tr("steps done")}</span></div>
            <div class="tut-row"><button class="tut-quiet" onClick={() => exit()}>{tr("Close")}</button><span class="grow" />
              <button class="btn2 pri sm" onClick={() => go(left === 0 ? 0 : target)}>{tr(bigLabel)}</button></div></div>
        </div>
      </div>
    </div>
  );
}

export function TutorialRoot() {
  if (pos.value) return <Tour />;
  if (chooser.value === 'welcome') return <Welcome />;
  if (chooser.value === 'chapters') return <Chapters />;
  return null;
}

/** Mounts the tutorial outside the app's own tree (it must not be inert with the rest of the window). */
export function mountTutorial() {
  if (document.getElementById('tut-host')) return;
  const host = document.createElement('div');
  host.id = 'tut-host';
  document.body.appendChild(host);
  render(<TutorialRoot />, host);
}
