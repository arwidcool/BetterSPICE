import { uiText, tr } from '@/locales/language';
// The Advanced views' building blocks (0.8.1), the look of the approved mockups (the design mockup*.html) in the
// app's tokens: the shell (section tabs with a pass / warn / fail dot in the window, every panel at once in full screen),
// cards, input groups, number fields with units, pills, result tiles, check rows, a parts list, warnings, tables,
// legends, plots, stacked bars, source tags, buttons and the library-picker layout. Every Advanced view is built from
// these, so the 18 calculators look and behave the same.
import type { ComponentChildren, VNode } from 'preact';
import { useRef, useState } from 'preact/hooks';
import { parseEng } from '@/shell/format';
import { usableValue } from '../lib/num';
import { eng, plotSvg, type PlotOpts } from './plot';
import './adv.css';

export type St = 'ok' | 'warn' | 'bad' | 'info';
/** A label shown in capitals: µ and Greek letters keep their case (capitalised, "εr" reads "ER" and "µH" "MH"). */
export function Caps({ s }: { s: string }) {
  const parts = String(s).split(/([µα-ωϑϕϵ]+)/);
  return <>{parts.map((t, i) => (i % 2 ? <span key={i} class="nocap">{t}</span> : t))}</>;
}
const cx = (...c: (string | false | undefined | null)[]) => c.filter(Boolean).join(' ');

/* ---------------------------------------------------------------- shell */
export interface AdvTab { id: string; label: string; status?: St | '' }
/** The body of an Advanced view under the window's title row. In the window: the section tabs (each with its status
 *  dot), the inputs of the shown tab on the left and its panels on the right (two columns, scrolls). In full screen: no
 *  tabs, all inputs on the left, every panel in a grid that fills the screen (no page scroll; cards scroll inside).
 *  `overlay` (a library picker) covers the body when given. */
export function AdvShell(p: {
  full: boolean; tabs: AdvTab[]; tab: string; setTab: (t: string) => void;
  inputs: ComponentChildren; panels: ComponentChildren;
  /** full-screen grid: CSS grid-template-columns / -rows (default 3 columns, rows 1.4fr 1fr 1fr). `overlay` (a library
   *  picker) is shown in place of the tabs, inputs and panels while it is given. */
  cols?: string; rows?: string;
  overlay?: ComponentChildren;
}) {
  return (
    <div class={cx('adv', p.full ? 'adv-full' : 'adv-win')}>
      {p.overlay ? p.overlay : <>
      {!p.full && (
        <div class="adv-tabs" role="tablist">
          {p.tabs.map(t => (
            <button key={t.id} role="tab" aria-selected={p.tab === t.id} class={p.tab === t.id ? 'on' : ''} onClick={() => p.setTab(t.id)}>
              {t.status ? <i class={`adv-dot ${t.status}`} aria-label={{ ok: 'passes', warn: 'marginal', bad: 'fails', info: '' }[t.status]} /> : null}{t.label}
            </button>
          ))}
        </div>
      )}
      <div class="adv-content">
        <div class="adv-inputs">{p.inputs}</div>
        <div class="adv-panels" style={p.full ? { gridTemplateColumns: p.cols ?? 'repeat(3, minmax(0, 1fr))', gridTemplateRows: p.rows ?? 'minmax(0, 1.4fr) minmax(0, 1fr) minmax(0, 1fr)' } : p.cols ? { gridTemplateColumns: p.cols } : undefined}>{p.panels}</div>
      </div>
      </>}
    </div>
  );
}

/** Pills in the title row (stage, rectifier, ...): label and options. */
export function HeadPills({ groups }: { groups: { label: string; value: string; options: [string, string][]; onChange: (v: string) => void }[] }) {
  return <div class="adv-headpills">{groups.map(g => <span key={g.label} class="adv-hp"><span class="l">{g.label}</span><Pills value={g.value} options={g.options} onChange={g.onChange} /></span>)}</div>;
}

/* ---------------------------------------------------------------- cards and groups */
/** A panel. `span` takes 2 or 3 grid columns; `fit` lets a plot fill the card's height in full screen; `scroll` scrolls
 *  the body inside the card. `right`: status text or small buttons in the title line. */
export function Card(p: { title: ComponentChildren; right?: ComponentChildren; span?: 2 | 3; row?: string; fit?: boolean; scroll?: boolean; cls?: string; children?: ComponentChildren }) {
  return (
    <section class={cx('adv-card', p.span && `span${p.span}`, p.fit && 'fit', p.cls)} style={p.row ? { gridRow: p.row } : undefined}>
      <div class="adv-ct">{typeof p.title === 'string' ? <Caps s={p.title} /> : p.title}{p.right !== undefined && <span class="r">{p.right}</span>}</div>
      {p.scroll ? <div class="adv-scroll">{p.children}</div> : p.children}
    </section>
  );
}
/** A collapsible group of inputs. */
export function Group(p: { title: string; badge?: ComponentChildren; badgeState?: St; closed?: boolean; children?: ComponentChildren }) {
  const [closed, setClosed] = useState(!!p.closed);
  return (
    <div class={cx('adv-grp', closed && 'closed')}>
      <button class="adv-gh" aria-expanded={!closed} onClick={() => setClosed(!closed)}><Caps s={p.title} />{p.badge !== undefined && <span class={cx('badge', p.badgeState)}>{p.badge}</span>}</button>
      {!closed && <div class="adv-gb">{p.children}</div>}
    </div>
  );
}
export const F2 = ({ children }: { children?: ComponentChildren }) => <div class="adv-f2">{children}</div>;
export const F3 = ({ children }: { children?: ComponentChildren }) => <div class="adv-f3">{children}</div>;
/** a small heading inside a group */
export const Sub = ({ children }: { children?: ComponentChildren }) => <div class="adv-sub">{children}</div>;

/* ---------------------------------------------------------------- inputs */
/** A number field. The value is SI; `scale` is the unit's multiplier (1e-6 for µH) and `unit` its label. Text like
 *  "4.7k" or "470n" is read with its own prefix (in the base unit), a plain number in the field's unit. `solved` and
 *  `part` (a value from a library part) make it read-only with a chip. */
export function Num(p: { label: string; value: number; unit?: string; scale?: number; onChange?: (si: number) => void; solved?: boolean; part?: boolean; min?: number; max?: number; title?: string; digits?: number; signed?: boolean }) {
  const scale = p.scale ?? 1;
  const [draft, setDraft] = useState<string | null>(null);
  const [msg, setMsg] = useState('');
  const start = useRef('');
  const ro = p.solved || p.part || !p.onChange;
  const shown = isFinite(p.value) ? String(+(p.value / scale).toPrecision(p.digits ?? 4)) : '';
  const signed = mayBeNegative(p);
  const bad = isFinite(p.value) && ((p.min !== undefined && p.value < p.min) || (p.max !== undefined && p.value > p.max) || (!signed && p.value < 0));
  const kept = () => (shown ? `Kept ${shown}${p.unit ? ' ' + p.unit : ''}.` : 'Kept the field empty.');
  const commit = (t: string) => {
    setDraft(null);
    const s = t.trim();
    if (ro || !s || s === start.current) return;
    // a plain number is in the field's unit; text with its own SI prefix ("4.7k", "470n", "10uH") is in the base unit
    const plain = Number(s.replace(',', '.'));
    const si = isFinite(plain) ? plain * scale : parseEng(s);
    if (!usableValue(si)) { setMsg(`"${s.length > 24 ? s.slice(0, 24) + '…' : s}" is not a value: try 4k7, 10u, 1meg. ${kept()}`); return; }
    if (si < 0 && !signed) { setMsg(`${p.label} cannot be negative. ${kept()}`); return; }
    setMsg('');
    if (si !== p.value) p.onChange!(si);
  };
  return (
    <div class={cx('adv-fld', p.solved && 'solved', p.part && 'frompart', (bad || msg) && 'bad')} title={p.title}>
      <label>{p.solved && <span class="chip">SOLVED</span>}{p.part && <span class="chip">PART</span>}<Caps s={p.label} /></label>
      <div class="row">
        <input inputMode="decimal" spellcheck={false} readOnly={ro} aria-label={p.label} aria-invalid={bad || !!msg || undefined} value={draft ?? shown}
          onFocus={e => { if (!ro) { start.current = shown; setDraft(shown); (e.currentTarget as HTMLInputElement).select(); } }}
          onInput={e => { setDraft((e.currentTarget as HTMLInputElement).value); if (msg) setMsg(''); }}
          onBlur={e => commit((e.currentTarget as HTMLInputElement).value)}
          onKeyDown={e => { if (e.key === 'Enter') { commit((e.currentTarget as HTMLInputElement).value); (e.currentTarget as HTMLInputElement).blur(); } if (e.key === 'Escape') { setDraft(null); setMsg(''); (e.currentTarget as HTMLInputElement).blur(); } }} />
        <span class="u">{p.unit ?? ''}</span>
      </div>
      {msg ? <div class="msg" role="alert">{msg}</div> : !ro && bad && !signed && p.value < 0 && <div class="msg" role="alert">{p.label} {tr("cannot be negative.")}</div>}
    </div>
  );
}
/** Whether a field may hold a negative number: temperatures (°C), levels and gains in dB (dB, dBm, dBi, dBFS), tempcos
 *  (ppm, per °C), a reactance, the negative rail and a reference, or a field whose own min is below 0. Everything else
 *  (resistances, lengths, currents, times, tolerances) refuses a negative with a message on the field. */
export function mayBeNegative(p: { label: string; unit?: string; min?: number; signed?: boolean }): boolean {
  if (p.signed !== undefined) return p.signed;
  if (p.min !== undefined && p.min < 0) return true;
  const u = (p.unit ?? '').trim(), l = p.label;
  // a rise, an attenuation, a loss, a ripple, a rejection or a noise figure is a size, never below 0
  if (/rise|attenuation|\baol\b|loss|ripple|cmrr|psrr|^nf\b|snr|margin|budget/i.test(l)) return false;
  return u === '°C' || /^dB/.test(u) || /\/°C$/.test(u) || /^ppm/.test(u) || /\bdBm?\b|\bdB\b/.test(l) || /^V[−-]$|\bX\b|^Reference$|^Value$/.test(l);
}
/** A text field (part numbers, names). */
export function Text(p: { label: string; value: string; onChange: (s: string) => void; placeholder?: string }) {
  return <div class="adv-fld"><label>{p.label}</label><div class="row"><input value={p.value} placeholder={p.placeholder} aria-label={p.label} onChange={e => p.onChange((e.currentTarget as HTMLInputElement).value)} /></div></div>;
}
/** A row of pill choices. */
export function Pills<T extends string>(p: { value: T; options: [T, string][]; onChange: (v: T) => void; small?: boolean; label?: string }) {
  return (
    <span class="adv-pills" role="radiogroup" aria-label={p.label}>
      {p.options.map(([v, t]) => <button key={v} role="radio" aria-checked={p.value === v} class={cx('adv-pill', p.small && 'sm', p.value === v && 'on')} onClick={() => p.value !== v && p.onChange(v)}>{t}</button>)}
    </span>
  );
}
/** A labelled pill row inside a group. */
export const Choice = <T extends string>(p: { label: string; value: T; options: [T, string][]; onChange: (v: T) => void }) => <><Sub>{p.label}</Sub><Pills small value={p.value} options={p.options} onChange={p.onChange} label={p.label} /></>;
/** A checkbox row. */
export function Check(p: { label: string; on: boolean; onChange: (on: boolean) => void }) {
  return <button class={cx('adv-ck', p.on && 'on')} role="checkbox" aria-checked={p.on} onClick={() => p.onChange(!p.on)}><i>{p.on ? '✓' : ''}</i>{p.label}</button>;
}

/* ---------------------------------------------------------------- results */
export interface Tile { k: string; v: ComponentChildren; s?: ComponentChildren; accent?: boolean; state?: St }
/** Result tiles, 4 per row (or `cols`). */
export function Tiles({ items, cols = 4 }: { items: Tile[]; cols?: number }) {
  return (
    <div class="adv-tiles" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
      {items.map((t, i) => <div key={i}><div class="k" title={t.k}><Caps s={t.k} /></div><div class={cx('v', t.accent && 'a', t.state)}>{t.v}</div>{t.s !== undefined && <div class="s">{t.s}</div>}</div>)}
      {Array.from({ length: (cols - (items.length % cols)) % cols }, (_, i) => <div key={'f' + i} aria-hidden="true" />)}
    </div>
  );
}
export function Icon({ st }: { st: St }) {
  if (st === 'ok') return <svg class="adv-ic ok" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" aria-label={uiText("passes")}><path d="M3 8.5l3 3 7-7" /></svg>;
  if (st === 'warn') return <svg class="adv-ic warn" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" aria-label={tr("marginal")}><path d="M8 2l6.5 12h-13zM8 7v3M8 12v.5" /></svg>;
  if (st === 'bad') return <svg class="adv-ic bad" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" aria-label={tr("fails")}><path d="M3 3l10 10M13 3L3 13" /></svg>;
  return <svg class="adv-ic info" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-label={tr("note")}><circle cx="8" cy="8" r="6" /><path d="M8 7v4M8 4.6v.4" /></svg>;
}
export interface CheckRow { label: ComponentChildren; value: ComponentChildren; limit?: ComponentChildren; st: St; margin: ComponentChildren }
/** Check rows: icon, what is checked, value against the limit, and the margin in the state's colour. */
export function Checks({ rows }: { rows: CheckRow[] }) {
  return (
    <div class="adv-chk">
      {rows.map((r, i) => [
        <div key={i + 'i'}><Icon st={r.st} /></div>,
        <div key={i + 'l'}>{r.label}</div>,
        <div key={i + 'm'} class="m">{r.value}{r.limit !== undefined && <> · {r.limit}</>}</div>,
        <div key={i + 'r'} class={cx('r', r.st)}>{r.margin}</div>,
      ])}
    </div>
  );
}
/** The overall state of check rows and its word (Passes / Marginal / Fails) for a card title. */
export function overall(rows: { st: St }[]): { st: 'ok' | 'warn' | 'bad'; word: string } {
  const st = rows.some(r => r.st === 'bad') ? 'bad' : rows.some(r => r.st === 'warn') ? 'warn' : 'ok';
  return { st, word: { ok: 'Passes', warn: 'Marginal', bad: 'Fails' }[st] };
}
export const StateWord = ({ rows }: { rows: { st: St }[] }) => { const o = overall(rows); return <span class={o.st}>{o.word}</span>; };

/** A parts list or spec sheet: label on the left, value on the right (orange <b> for the figure to order), an optional
 *  source tag; `sub` rows are indented. */
export function Spec({ rows }: { rows: { k: ComponentChildren; v: ComponentChildren; src?: SrcTag; sub?: boolean }[] }) {
  return <div class="adv-spec">{rows.map((r, i) => <div key={i} class={cx('row', r.sub && 'sub')}><span>{r.k}</span><span>{r.v}{r.src && <Tag src={r.src} />}</span></div>)}</div>;
}
/** Warnings: the fact, the number and the fix, one box each. */
export const Warn = ({ items }: { items: (string | VNode)[] }) => <>{items.map((w, i) => <div key={i} class="adv-warn">{w}</div>)}</>;
export const Note = ({ children }: { children?: ComponentChildren }) => <p class="adv-note">{children}</p>;

/** A table. Numbers are right-aligned (every column but the first); `hl` highlights a row; `onRow` makes rows
 *  clickable (picker); `rowCls` adds classes (fail, sel). */
export function Table(p: { head: ComponentChildren[]; rows: ComponentChildren[][]; hl?: number; onRow?: (i: number) => void; rowCls?: (i: number) => string; left?: number[]; cls?: string; title?: (i: number) => string }) {
  return (
    <table class={cx('adv-t', p.onRow && 'click', p.cls)}>
      <thead><tr>{p.head.map((h, i) => <th key={i} class={p.left?.includes(i) ? 'l' : ''}>{typeof h === 'string' ? <Caps s={h} /> : h}</th>)}</tr></thead>
      <tbody>{p.rows.map((r, i) => <tr key={i} class={cx(i === p.hl && 'hl', p.rowCls?.(i))} title={p.title?.(i)} onClick={p.onRow ? () => p.onRow!(i) : undefined}>{r.map((c, k) => <td key={k} class={p.left?.includes(k) ? 'l' : ''}>{c}</td>)}</tr>)}</tbody>
    </table>
  );
}
/** A plot legend: colour (dashed), text. */
export function Legend({ items }: { items: [string, string, boolean?][] }) {
  return <div class="adv-leg">{items.map(([c, t, dash], i) => <span key={i}><i style={{ background: dash ? `repeating-linear-gradient(90deg, ${tokc(c)} 0 4px, transparent 4px 7px)` : tokc(c) }} />{t}</span>)}</div>;
}
/** A plot. `fill`: the plot takes the free height of its card (full screen), else its own aspect ratio. */
export function Plot({ o, fill }: { o: PlotOpts; fill?: boolean }) {
  const svg = plotSvg({ ...o, fill });
  return fill ? <div class="adv-plotbox" dangerouslySetInnerHTML={{ __html: svg }} /> : <div class="adv-plotwrap" dangerouslySetInnerHTML={{ __html: svg }} />;
}
/** A horizontal stacked bar (losses, error budget, thermal chain) with an optional list under it. */
export function StackBar({ parts, list }: { parts: { v: number; c: string; t: string; s?: string }[]; list?: boolean }) {
  const tot = parts.reduce((a, p) => a + Math.max(0, p.v), 0) || 1;
  return (
    <>
      <div class="adv-stack">{parts.map((p, i) => <div key={i} title={`${p.t}: ${p.s ?? ''}`} style={{ width: `${(Math.max(0, p.v) / tot) * 100}%`, background: tokc(p.c) }} />)}</div>
      {list && <div class="adv-lossl">{parts.map((p, i) => [<i key={i + 'c'} style={{ background: tokc(p.c) }} />, <span key={i + 't'}>{p.t}</span>, <span key={i + 's'} class="m">{p.s ?? ''}</span>, <span key={i + 'p'} class="m">{((p.v / tot) * 100).toFixed(0)} %</span>])}</div>}
    </>
  );
}
/** Where a figure comes from: model (read from the vendor SPICE model), datasheet, header, est. (estimate), or own text. */
export type SrcTag = 'm' | 'd' | 'h' | 'a' | { c: 'm' | 'd' | 'h' | 'a'; t: string };
const TAGT: Record<string, [string, string]> = { m: ['model', 'Read from the vendor SPICE model'], d: ['datasheet', 'Datasheet value'], h: ['header', 'From the model file header, its description or the case code'], a: ['est.', 'Estimate'] };
export function Tag({ src }: { src: SrcTag }) {
  const c = typeof src === 'string' ? src : src.c, t = typeof src === 'string' ? TAGT[src][0] : src.t;
  return <span class={`adv-tag ${c}`} title={TAGT[c][1]}>{t}</span>;
}
export function Btn(p: { pri?: boolean; onClick?: () => void; disabled?: boolean; small?: boolean; title?: string; children?: ComponentChildren }) {
  return <button class={cx('adv-btn', p.pri && 'pri', p.small && 'sm')} disabled={p.disabled} title={p.title} onClick={p.onClick}>{p.children}</button>;
}
export const Acts = ({ children }: { children?: ComponentChildren }) => <div class="adv-acts">{children}</div>;
/** monospaced text block (what a button places) */
export const Pre = ({ children }: { children?: ComponentChildren }) => <pre class="adv-pre">{children}</pre>;

/* ---------------------------------------------------------------- library picker */
/** The layout every library picker uses (inductor, regulator, op-amp): a header with Back, the title, what the design
 *  needs and the rank pills; filters on the left over the whole height, the ranked table and the detail sheet on top,
 *  two cards under them. It covers the Advanced body. */
export function PickerShell(p: { title: string; need: ComponentChildren; right?: ComponentChildren; onBack: () => void; filters: ComponentChildren; table: ComponentChildren; detail: ComponentChildren; bottomLeft?: ComponentChildren; bottomRight?: ComponentChildren }) {
  return (
    <div class="adv-picker" role="dialog" aria-label={p.title}>
      <div class="ph"><button class="adv-btn" onClick={p.onBack}>{uiText("‹ Back")}</button><h3>{p.title}</h3><span class="need">{p.need}</span>{p.right && <span class="r">{p.right}</span>}</div>
      <div class="pb">
        <div class="pf">{p.filters}</div>
        {p.table}
        {p.detail}
        {p.bottomLeft}
        {p.bottomRight}
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- helpers */
/** a mockup colour as a theme token (for inline styles; plots map their own) */
const MAP: Record<string, string> = { '#ff6b00': 'var(--accent)', '#ff8800': 'var(--accent-hi)', '#888': 'var(--muted)', '#888888': 'var(--muted)', '#6e6e6e': 'var(--faint)', '#ffe14d': 'var(--tr1)', '#22c55e': 'var(--ok)', '#3b82f6': 'var(--info)', '#ef4444': 'var(--danger)', '#f59e0b': 'var(--warn)', '#a783e3': 'var(--ai)', '#8b5cf6': 'var(--ai)', '#fff': 'var(--text)', '#ffffff': 'var(--text)', '#2a2a2a': 'var(--rule)', '#555': 'var(--faint)' };
export const tokc = (c: string) => MAP[c.toLowerCase()] ?? c;
export { eng };
/** Close the calculator window and show the library searched for `q` (the "Find …" buttons). */
export async function findInLibrary(q: string) {
  const [{ searchLibrary }, { closeDialog }] = await Promise.all([import('@/panels/library/Library'), import('@/state/ui')]);
  closeDialog();
  searchLibrary(q);
}
