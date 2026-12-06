import { uiText, tr } from '@/locales/language';
// Console: log() output of ctrl blocks, MCU print lines, text from USB-UART bridges and script errors. Level filters,
// channels, search, repeated lines grouped with a count, wall and simulated time, click a line to select its part,
// copy, save, clear, and a Follow switch for the autoscroll.
import { consoleLog, showToast } from '@/state/ui';
import { diags, doc, selection } from '@/shell/adapters';
import { VirtualList } from '@/panels/library/VirtualList';
import { sendConsoleText } from '@/state/sim';
import { signal } from '@preact/signals';
import { useMemo, useRef } from 'preact/hooks';
import { runCommand } from '@/shell/commands';
import { saveUserFile } from '@/shell/files';
import {
  CHANNELS, FILTER_ALL, groupRepeats, matches, formatLines, levelCounts, levelOf, parseSearch, partsNamed, simTimeText, wallTime, channelOf,
  type ConsoleFilter, type ConsoleLine, type Group, type Level, type Channel,
} from './console-model';

/** What the Console shows: kept while the app runs, shared with the pop-out dock. */
export const conFilter = signal<ConsoleFilter>(FILTER_ALL);
const conGroup = signal(true);
const conWall = signal(true);
const conSim = signal(true);
const conFollow = signal(true);
const conSel = signal(-1);
const conEndTick = signal(0);

/** USB-UART bridges in the document (chip, variant usb_uart): the Console is their USB side. */
const bridgeIds = () => doc.value.parts.filter(p => p.type === 'chip' && p.variant === 'usb_uart').map(p => p.id);
const target = signal('');
const draft = signal('');

/** Part type per id for the channel of a line: 'usb_uart' for a bridge chip, 'mcu' for an MCU. */
function partKinds(): Map<string, string> {
  const m = new Map<string, string>();
  for (const p of doc.value.parts) m.set(p.id, p.type === 'chip' && p.variant === 'usb_uart' ? 'usb_uart' : p.type);
  return m;
}

/** Input line under the Console: what you type is sent to the bridge, which puts it on its TXD (to the MCU's RX). */
function SendBar({ ids }: { ids: string[] }) {
  const to = ids.includes(target.value) ? target.value : ids[0];
  const send = () => { const t = draft.value; if (!t) return; sendConsoleText(to, t); draft.value = ''; };
  return (
    <form class="con-send" onSubmit={e => { e.preventDefault(); send(); }}>
      {ids.length > 1
        ? <select class="input" aria-label={tr("Send to")} value={to} onChange={e => { target.value = (e.currentTarget as HTMLSelectElement).value; }}>{ids.map(id => <option key={id} value={id}>{id}</option>)}</select>
        : <span class="con-to">{to}</span>}
      <input class="input" aria-label={uiText("Text to send through {1}", to)} placeholder={uiText("Type text for {1} to send on TXD. Enter sends it with its line ending", to)} spellcheck={false}
        value={draft.value} onInput={e => { draft.value = (e.currentTarget as HTMLInputElement).value; }} />
      <button class="btn2" type="submit" disabled={!draft.value}>{tr("Send")}</button>
    </form>
  );
}

/** Every line the Console knows: the log, then the script errors of the current run (shown as "now"). */
function allLines(scriptErrs: ReturnType<typeof diags.peek>): (ConsoleLine & { live?: boolean })[] {
  const logs = consoleLog.value as ConsoleLine[];
  if (!scriptErrs.length) return logs;
  return [...logs, ...scriptErrs.map((d, i) => ({ id: -1 - i, time: 0, simTime: d.time ?? undefined, part: d.parts[0] ?? '', level: (d.severity === 'warning' ? 'warn' : 'error') as 'warn' | 'error', text: d.message, live: true }))];
}

const stamp = () => { const d = new Date(), p = (n: number) => String(n).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`; };

export function Console() {
  const ids = bridgeIds();
  const wrap = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const errs = useMemo(() => diags.value.filter(d => d.code === 'E_SCRIPT'), [diags.value]);
  const lines = allLines(errs);
  const f = conFilter.value;
  const kinds = useMemo(partKinds, [doc.value.parts]);
  const shown = useMemo(() => {
    const terms = parseSearch(f.search);
    return groupRepeats(lines.filter(l => matches(l, f, kinds, terms)), conGroup.value);
  }, [lines, f, kinds, conGroup.value]);
  const counts = levelCounts(lines);
  const chCount = useMemo(() => { const c: Record<Channel, number> = { log: 0, mcu: 0, serial: 0 }; for (const l of lines) c[channelOf(l, kinds)]++; return c; }, [lines, kinds]);

  const setF = (p: Partial<ConsoleFilter>) => { conFilter.value = { ...conFilter.value, ...p }; conSel.value = -1; };
  const toggleLevel = (l: Level) => setF({ levels: { ...f.levels, [l]: !f.levels[l] } });
  const toggleChannel = (c: Channel) => setF({ channels: { ...f.channels, [c]: !f.channels[c] } });
  const partIds = useMemo(() => new Set(doc.value.parts.map(p => p.id)), [doc.value.parts]);

  const text = () => formatLines(shown);
  const copy = () => {
    const n = shown.length, t = text(), ok = () => showToast(`Copied ${n} console line${n === 1 ? '' : 's'}`);
    // the async clipboard needs permission and focus; a hidden text area and the copy command is the fallback
    const fallback = () => {
      const a = document.createElement('textarea');
      a.value = t; a.style.cssText = 'position:fixed;left:-9999px;top:0'; document.body.appendChild(a); a.select();
      let done = false; try { done = document.execCommand('copy'); } catch { /* none */ }
      a.remove();
      if (done) ok(); else showToast(uiText("The clipboard is not available here"), 4000);
    };
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(t).then(ok, fallback); else fallback();
  };
  const save = async () => {
    const head = 'wall time\tsimulated time\tpart\tlevel\tmessage\n';
    try { const p = await saveUserFile(`console-${stamp()}.txt`, head + text() + '\n', { name: 'Text', extensions: ['txt'] }); if (p) showToast(uiText("Saved {1}", p)); }
    catch (e) { showToast(uiText("Could not save the console: {1}", (e as Error).message || e), 6000); }
  };
  const clear = () => { runCommand('tools.clearConsole'); conSel.value = -1; };
  const select = (g: Group, i: number) => {
    conSel.value = i;
    const here = partsNamed(g.first, partIds);
    if (here.length) selection.value = here;
  };
  const onKey = (e: KeyboardEvent) => {
    const t = e.target as HTMLElement, typing = t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA';
    const k = e.key, mod = e.ctrlKey || e.metaKey;
    const eat = () => { e.preventDefault(); e.stopPropagation(); };
    if (k === 'Escape' && typing && t === search.current) { eat(); if (f.search) setF({ search: '' }); else wrap.current?.focus(); return; }
    if (mod && !e.shiftKey && (k === 'f' || k === 'F')) { eat(); search.current?.focus(); search.current?.select(); return; }
    if (typing) return;
    if (k === '/' && !mod) { eat(); search.current?.focus(); return; }
    if (mod && !e.shiftKey && (k === 'l' || k === 'L')) { eat(); clear(); return; }
    if (mod && e.shiftKey && (k === 'c' || k === 'C')) { eat(); copy(); return; }
    if (k === 'End') { eat(); conFollow.value = true; conEndTick.value++; conSel.value = shown.length - 1; return; }
    if (k === 'ArrowDown' || k === 'ArrowUp') { eat(); conFollow.value = false; conSel.value = Math.max(0, Math.min(shown.length - 1, (conSel.value < 0 ? shown.length : conSel.value) + (k === 'ArrowDown' ? 1 : -1))); return; }
    if (k === 'Enter' && conSel.value >= 0 && shown[conSel.value]) { eat(); select(shown[conSel.value], conSel.value); }
  };
  const cols = [conWall.value ? '86px' : '', conSim.value ? '104px' : '', '64px', 'minmax(0, 1fr)', 'auto'].filter(Boolean).join(' ');
  const chip = (on: boolean, label: preact.ComponentChildren, click: () => void, title: string, cls = '') =>
    <button class={'chip ' + cls + (on ? ' on' : '')} aria-pressed={on} title={title} onClick={click}>{label}</button>;

  return (
    <div class="con-wrap" ref={wrap} tabIndex={0} onKeyDown={onKey} style={`--con-cols: ${cols}`} aria-label={tr("Console")}>
      <div class="con-bar" role="toolbar" aria-label={tr("Console filters")}>
        {chip(f.levels.info, <>{uiText("Info") + " "}<b>{counts.info}</b></>, () => toggleLevel('info'), 'Show or hide information lines')}
        {chip(f.levels.warn, <>{tr("Warnings")} <b>{counts.warn}</b></>, () => toggleLevel('warn'), 'Show or hide warnings', 'warn')}
        {chip(f.levels.error, <>{tr("Errors")} <b>{counts.error}</b></>, () => toggleLevel('error'), 'Show or hide errors', 'bad')}
        <span class="con-sep" />
        {CHANNELS.filter(c => chCount[c.id] > 0 || !f.channels[c.id]).map(c =>
          chip(f.channels[c.id], <>{c.label} <b>{chCount[c.id]}</b></>, () => toggleChannel(c.id),
            c.id === 'log' ? 'ctrl log() lines, script errors and notices' : c.id === 'mcu' ? 'print lines of MCU programs' : 'text received by a USB-UART bridge, and what you sent'))}
        <input ref={search} class="input sm con-search" type="search" placeholder={tr("Search  (/ or Ctrl+F)")} aria-label={tr("Search the console")} spellcheck={false}
          title={tr("Words must all appear. \"a phrase\" matches exactly, -word leaves lines out, part:U1 shows one part.")}
          value={f.search} onInput={e => setF({ search: (e.currentTarget as HTMLInputElement).value })} />
        {chip(conGroup.value, 'Group repeats', () => { conGroup.value = !conGroup.value; conSel.value = -1; }, 'Fold identical lines in a row into one line with a count')}
        {chip(conWall.value, 'Clock', () => { conWall.value = !conWall.value; }, 'Show the wall clock time of each line')}
        {chip(conSim.value, 'Sim time', () => { conSim.value = !conSim.value; }, 'Show the simulated time of each line')}
        <span class="con-sep" />
        {chip(conFollow.value, 'Follow', () => { conFollow.value = !conFollow.value; if (conFollow.value) conEndTick.value++; }, 'Scroll to new lines as they arrive (End). Scrolling up turns it off.')}
        <button class="btn2 sm" title={tr("Copy the lines shown, tab separated (Ctrl+Shift+C)")} disabled={!shown.length} onClick={copy}>{tr("Copy")}</button>
        <button class="btn2 sm" title={tr("Save the lines shown as a text file")} disabled={!shown.length} onClick={() => void save()}>{tr("Save")}</button>
        <button class="btn2 sm" title={tr("Empty the console, with Undo (Ctrl+L)")} disabled={!lines.length} onClick={clear}>{tr("Clear")}</button>
      </div>
      <div class="con-body">
        {!lines.length
          ? <div class="empty pad">{ids.length ? 'Console is empty. Text the MCU sends to a USB-UART bridge appears here. Type below to send text to it.' : 'Console is empty. log("…") calls in ctrl block code, MCU print lines, text received by a USB-UART bridge and script errors appear here.'}</div>
          : !shown.length
            ? <div class="empty pad">{tr("No lines match.")} <button class="linkbtn" onClick={() => { conFilter.value = FILTER_ALL; }}>{tr("Show everything")}</button></div>
            : <VirtualList items={shown} rowHeight={22} class="console" label={tr("Console")} stickToEnd={conFollow.value} endTick={conEndTick.value} focusIndex={conSel.value}
                onAtEnd={a => { if (conFollow.value !== a) conFollow.value = a; }} render={(g, i) => {
                const l = g.first as ConsoleLine & { live?: boolean }, lv = levelOf(l);
                return (
                  <div class={'con-row' + (lv === 'error' ? ' err' : lv === 'warn' ? ' warn' : '') + (i === conSel.value ? ' sel' : '')} onClick={() => select(g, i)}
                    title={g.count > 1 ? uiText("{1} times, from {2} to {3}", g.count, wallTime(g.first.time), wallTime(g.last.time)) : undefined}>
                    {conWall.value && <span class="ctime">{l.live ? 'now' : wallTime(l.time)}</span>}
                    {conSim.value && <span class="csim">{simTimeText(l.simTime)}</span>}
                    <span class="cpart">{l.part}</span>
                    <span class="cmsg">{l.text}</span>
                    <span class="ccount">{g.count > 1 ? `×${g.count}` : ''}</span>
                  </div>
                );
              }} />}
      </div>
      {ids.length > 0 && <SendBar ids={ids} />}
    </div>
  );
}
