import { uiText, tr } from '@/locales/language';
// Code tab for the `ctrl` block (Rhai) and the `mcu` part (the MCU language, or an old Rhai program):
// editor (JetBrains Mono), line numbers, colouring, E_SCRIPT errors underlined at their column; for the MCU language also
// autocomplete from the part's pins and the language, a hover that shows a pin's live value, the pin map, templates, the
// cheat sheet and the pin / bus warnings (what to fix in the circuit).
import { useEffect, useRef, useState } from 'preact/hooks';
import { applyOps, setParam, diags, doc, type Part } from '@/shell/adapters';
import { parseEng } from '@/shell/format';
import { EngInput } from '@/shell/EngInput';
import { isRhai } from '@/editor/symbols/ext-pins';
import { mcuSpecs, boardAlias, blank, type McuRole } from '@/editor/symbols/mcu-code';
import { readoutFrame, partReading, addProbe, addLogicProbe } from '@/state/sim';
import { tokenize, DEFAULT_CODE, parseScriptPos } from './rhai';
import { tokenizeMcu, SYNTAX, TEMPLATES, DEFAULT_MCU_CODE, COMPLETIONS, WORD_HELP, CHEAT, type Completion } from './mculang';
import { pinRows, pinTip, roleWord, chipPinNames, type PinRow } from './mcuPinInfo';
import { exportFirmware, type ExportKind } from './mcuExport';
import { downloadText } from '@/shell/files';
import { hinted, limitReason } from './paramHints';
import { paramRefusal } from '@/engine/wasm';
import { McuDebugBar, McuVars, breakpointsOf, toggleBreakpoint, shiftBreakpoints } from './McuDebug';
import { dbgHalt, dbgStates } from '@/engine/mcuDebug';
import { enginePartId } from '@/state/sim';

const QUICK: [string, string, string][] = [['fs', 'Update rate', 'Hz'], ['bits', 'ADC bits', ''], ['vref', 'ADC ref', 'V'], ['inputs', 'Inputs', ''], ['outputs', 'Outputs', '']];
const QDEF: Record<string, number> = { fs: 1e5, bits: 12, vref: 3.3, inputs: 2, outputs: 2 };
const QUICK_MCU: [string, string, string][] = [['vdd', 'DAC full scale', 'V'], ['tick', 'Loop tick', 's'], ['rout', 'Pin resistance', 'Ω']];
const QDEF_MCU: Record<string, number> = { vdd: 3.3, tick: 1e-3, rout: 25 };

/** Replace [from, to) of the editor's text with `repl` the way typing does (the browser's own undo keeps working). */
function editRange(el: HTMLTextAreaElement, from: number, to: number, repl: string) {
  el.setSelectionRange(from, to);
  if (!document.execCommand('insertText', false, repl)) {
    el.value = el.value.slice(0, from) + repl + el.value.slice(to);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
}

/** Tab / Shift+Tab in the code editor. A caret: Tab inserts the indent, Shift+Tab takes one indent off the line. A selection:
 *  every line it touches is indented (or outdented) and stays selected (Tab used to replace the selected code with spaces, and
 *  Shift+Tab indented as well). */
function tabKey(el: HTMLTextAreaElement, ind: string, back: boolean) {
  const v = el.value, s = el.selectionStart, e = el.selectionEnd;
  if (!back && s === e) { editRange(el, s, e, ind); return; }
  const a = v.lastIndexOf('\n', s - 1) + 1;
  // a selection that ends at the start of a line leaves that line alone
  const end = e > s && v[e - 1] === '\n' ? e - 1 : e;
  const nl = v.indexOf('\n', end), b = nl < 0 ? v.length : nl;
  const lines = v.slice(a, b).split('\n');
  const strip = new RegExp('^(?: {1,' + ind.length + '}|\\t)');
  const out = lines.map(l => (back ? l.replace(strip, '') : l.length ? ind + l : l));
  const repl = out.join('\n');
  if (repl === v.slice(a, b)) return;
  editRange(el, a, b, repl);
  // a caret stays a caret (it moves back with the removed indent); a selection stays selected
  if (s === e) { const c = Math.max(a, s - (v.slice(a, b).length - repl.length)); el.setSelectionRange(c, c); }
  else el.setSelectionRange(a, a + repl.length);
}

/** The editor's frame of mind: padding and line height of `.code-ed` (panels.css). */
const PAD = 8, LH = 18;

/** Inside a comment or a string at the caret of this line? */
function inCommentOrString(before: string): boolean {
  let q = false;
  for (let k = 0; k < before.length; k++) {
    const c = before[k];
    if (c === '"') q = !q; else if (c === '\\' && q) k++;
    else if (!q && (c === '#' || (c === '/' && before[k + 1] === '/'))) return true;
  }
  return q;
}

/** The call the caret is inside, `analogRead(` for `x = analogRead(`: its name and the argument index. */
function enclosingCall(before: string): { name: string; arg: number } | null {
  let depth = 0, arg = 0;
  for (let k = before.length - 1; k >= 0; k--) {
    const c = before[k];
    if (c === ')') depth++;
    else if (c === '(') {
      if (depth === 0) { const m = /([A-Za-z_][A-Za-z0-9_.]*)\s*$/.exec(before.slice(0, k)); return m ? { name: m[1], arg } : null; }
      depth--;
    } else if (c === ',' && depth === 0) arg++;
    else if (c === '\n' || c === '{' || c === '}' || c === ';') return null;
  }
  return null;
}

const CALL_ROLES: Record<string, McuRole[]> = {
  analogRead: ['analog'], volts: ['analog'], digitalWrite: ['out'], toggle: ['out'], digitalRead: ['in', 'out'],
  duty: ['pwm'], pwm: ['pwm'], analogWrite: ['pwm'], dac: ['dac'], on: ['in'], attachInterrupt: ['in'],
};

interface Comp { items: Completion[]; sel: number; from: number; to: number; x: number; y: number }
interface Hover { word: string; line: number; col: number; x: number; y: number }

export function CodeTab({ part }: { part: Part }) {
  const pp = part.p ?? {};
  const isMcu = part.type === 'mcu';
  const saved = typeof pp.code === 'string' && pp.code ? (pp.code as string) : isMcu ? DEFAULT_MCU_CODE : DEFAULT_CODE;
  const [text, setText] = useState(saved);
  const [lastPart, setLastPart] = useState(part.id);
  const [lastSaved, setLastSaved] = useState(saved);
  const [comp, setComp] = useState<Comp | null>(null);
  const [hover, setHover] = useState<Hover | null>(null);
  const [exportErr, setExportErr] = useState('');
  if (lastPart !== part.id) { setLastPart(part.id); setLastSaved(saved); setText(saved); setComp(null); setHover(null); }
  // the code changed behind the editor (undo, redo, an AI edit, a reload): show it, unless there are unsaved edits here
  else if (lastSaved !== saved) { setLastSaved(saved); if (text === lastSaved) setText(saved); }
  const hl = useRef<HTMLPreElement>(null);
  const gut = useRef<HTMLDivElement>(null);
  const ta = useRef<HTMLTextAreaElement>(null);
  const meas = useRef<HTMLSpanElement>(null);
  const tag = typeof pp.lang === 'string' ? pp.lang : 'auto';
  const lang = isMcu && !isRhai(text, tag) ? 'mcu' : 'rhai';
  const tok = lang === 'mcu' ? tokenizeMcu : tokenize;
  const errs = diags.value.filter(d => d.code === 'E_SCRIPT' && d.parts.includes(part.id))
    .map(d => ({ d, pos: parseScriptPos(d.message) }));
  const warns = isMcu ? diags.value.filter(d => (d.code === 'W_MCU_PIN' || d.code === 'W_MCU_BUS') && d.parts.includes(part.id)) : [];
  const errLines = new Set(errs.map(e => e.pos?.line).filter(Boolean) as number[]);
  const errCol = new Map<number, number>();
  for (const e of errs) if (e.pos && !errCol.has(e.pos.line)) errCol.set(e.pos.line, e.pos.col);
  const lines = text.split('\n');
  const dirty = text !== saved;
  // live values of the pins: the frame the readouts show (4 Hz live, or the scope's playhead while paused)
  const frame = lang === 'mcu' ? readoutFrame.value : null;
  const reading = frame ? partReading(part.id, frame) : null;
  const rows: PinRow[] = lang === 'mcu' ? pinRows(part, text, reading?.pinV ?? null, frame?.extra?.[part.id]) : [];
  const probes = doc.value.probes;
  // unsaved code by part id: committed once, by blur, Ctrl+S or the unmount when another part is selected
  const pending = useRef<{ id: string; text: string } | null>(null);
  pending.current = dirty ? { id: part.id, text } : null;
  // breakpoints move with the lines they are on when lines are added or taken out above them
  const bpRef = useRef<{ id: string; saved: string; bps: number[] }>({ id: part.id, saved, bps: breakpointsOf(part) });
  bpRef.current = { id: part.id, saved, bps: breakpointsOf(part) };
  const commit = () => {
    const p = pending.current;
    pending.current = null;
    if (!p) return;
    const b = bpRef.current;
    const moved = b.id === p.id ? shiftBreakpoints(b.saved, p.text, b.bps) : null;
    applyOps([{ op: 'set', id: p.id, key: 'code', value: p.text }, ...(moved && moved.join() !== b.bps.join() ? [{ op: 'set' as const, id: p.id, key: 'breakpoints', value: moved }] : [])], 'user', `Edited ${p.id} code`);
  };
  useEffect(() => () => commit(), []);
  const pickTemplate = (k: number) => {
    const t = TEMPLATES[k];
    if (!t) return;
    pending.current = null;
    setText(t.code);
    applyOps([{ op: 'set', id: part.id, key: 'code', value: t.code }], 'user', `${part.id} code: ${t.name} template`);
  };
  const quick = isMcu ? QUICK_MCU : QUICK, qdef = isMcu ? QDEF_MCU : QDEF;

  /** Character width of the editor font, measured on a hidden run of 20 characters. */
  const charW = () => (meas.current ? meas.current.getBoundingClientRect().width / 20 : 7.2) || 7.2;

  /** Jump to a line and column (1-based): the caret goes there and the line scrolls into view. */
  const jump = (line: number, col = 1) => {
    const el = ta.current;
    if (!el) return;
    const ls = text.split('\n');
    let off = 0;
    for (let k = 0; k < line - 1 && k < ls.length; k++) off += ls[k].length + 1;
    off += Math.min(Math.max(col - 1, 0), (ls[line - 1] ?? '').length);
    el.focus();
    el.setSelectionRange(off, off);
    const y = (line - 1) * LH;
    if (y < el.scrollTop || y + LH * 2 > el.scrollTop + el.clientHeight) el.scrollTop = Math.max(0, y - el.clientHeight / 3);
  };

  // ---------------------------------------------------------------- autocomplete
  const candidates = (el: HTMLTextAreaElement, force: boolean): Comp | null => {
    if (lang !== 'mcu') return null;
    const pos = el.selectionStart, v = el.value;
    if (el.selectionEnd !== pos) return null;
    const ls = v.lastIndexOf('\n', pos - 1) + 1;
    const before = v.slice(ls, pos);
    if (inCommentOrString(before)) return null;
    const m = /[A-Za-z_][A-Za-z0-9_.]*$/.exec(before);
    const word = m ? m[0] : '';
    if (!word && !force) return null;
    if (/\d$/.test(before) && !m) return null;
    const call = enclosingCall(v.slice(0, pos).slice(Math.max(0, v.slice(0, pos).lastIndexOf('\n'))));
    const specs = mcuSpecs(v);
    const items: Completion[] = [];
    const roles = call && call.arg === 0 ? CALL_ROLES[call.name] : undefined;
    const pinItems: Completion[] = [];
    const seen = new Set<string>();
    const addPin = (label: string, detail: string, role?: McuRole) => {
      if (seen.has(label)) return;
      if (roles && role && !roles.includes(role)) return;
      seen.add(label);
      pinItems.push({ label, detail, insert: label, kind: 'pin' });
    };
    for (const s of specs) addPin(s.name, `${s.name}${s.phys ? ` (${s.phys})` : ''}: ${roleWord(s.role)}`, s.role);
    const chip = chipPinNames(part).filter(n => !/^(VDD|VCC|GND|VSS|AVCC|AREF|VBAT|VDDA|VSSA|NRST|BOOT0)/.test(n));
    const variant = part.variant ?? '';
    if (['atmega328p_tqfp32', 'attiny85_dip8', 'stm32f103c8_lqfp48'].includes(variant)) {
      for (const n of chip) addPin(n, `${n}: chip pin`);
      for (const n of [...Array.from({ length: 14 }, (_, k) => 'D' + k), ...Array.from({ length: 10 }, (_, k) => 'A' + k), 'LED_BUILTIN']) {
        const c = boardAlias(variant, n);
        if (c && chip.includes(c)) addPin(n, `${n}: the board name of ${c}`);
      }
    }
    let pool: Completion[];
    if (call && call.name === 'pinMode' && call.arg === 1) pool = COMPLETIONS.filter(c => ['OUTPUT', 'INPUT', 'INPUT_PULLUP', 'INPUT_PULLDOWN'].includes(c.label));
    else if ((call?.name === 'on' || call?.name === 'attachInterrupt') && call.arg >= 1) pool = COMPLETIONS.filter(c => ['RISING', 'FALLING', 'CHANGE'].includes(c.label));
    else if (call && call.arg === 0 && CALL_ROLES[call.name]) pool = pinItems;
    else if (call && call.arg >= 1 && call.name === 'digitalWrite') pool = COMPLETIONS.filter(c => ['HIGH', 'LOW'].includes(c.label));
    else if (/^\s*pin\s+\S+\s+(=\s+\S+\s+)?\w*$/.test(before) && word) pool = ['out', 'in', 'analog', 'dac', 'pwm', 'complement'].map(l => ({ label: l, detail: 'pin kind', insert: l, kind: 'kw' as const }));
    else if (/^\s*pin\s+\w*$/.test(before)) pool = chip.length && variant ? pinItems : [];
    else pool = [...pinItems, ...COMPLETIONS];
    const lw = word.toLowerCase();
    for (const c of pool) if (c.label.toLowerCase().startsWith(lw) && c.label !== word) items.push(c);
    if (!items.length) return null;
    items.sort((a, b) => (a.kind === 'pin' ? 0 : 1) - (b.kind === 'pin' ? 0 : 1));
    const cw = charW();
    const line = (v.slice(0, pos).match(/\n/g) ?? []).length;
    const col = pos - ls - word.length;
    return { items: items.slice(0, 9), sel: 0, from: pos - word.length, to: pos, x: PAD + col * cw - el.scrollLeft, y: PAD + (line + 1) * LH - el.scrollTop };
  };
  const accept = (c: Comp, k: number) => {
    const el = ta.current, it = c.items[k];
    if (!el || !it) return;
    const next = el.value[c.to];
    // a call whose bracket is already there only gets its name
    const ins = (it.kind === 'fn' || it.kind === 'kw') && next === '(' ? it.label : it.insert;
    editRange(el, c.from, c.to, ins);
    // put the caret where the first argument or the body starts
    const a = ins.indexOf('(');
    const sel = ins.indexOf('\n  \n');
    if (sel >= 0) el.setSelectionRange(c.from + sel + 3, c.from + sel + 3);
    else if (a >= 0 && ins.length > a + 1 && ins[a + 1] !== ')') {
      const end = ins.indexOf(',', a) > 0 ? ins.indexOf(',', a) : ins.lastIndexOf(')');
      el.setSelectionRange(c.from + a + 1, c.from + end);
    }
    setComp(null);
  };

  // ---------------------------------------------------------------- hover
  const onMove = (e: MouseEvent) => {
    const el = e.currentTarget as HTMLTextAreaElement;
    const r = el.getBoundingClientRect();
    const x = e.clientX - r.left + el.scrollLeft - PAD, y = e.clientY - r.top + el.scrollTop - PAD;
    const line = Math.floor(y / LH), col = Math.floor(x / charW());
    const ln = lines[line];
    if (ln === undefined || col < 0 || y < 0) { if (hover) setHover(null); return; }
    let w: RegExpExecArray | null, word = '';
    const re = /[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?/g;
    while ((w = re.exec(ln))) if (col >= w.index && col < w.index + w[0].length) { word = w[0]; break; }
    const ec = errCol.get(line + 1);
    const onErr = ec !== undefined && (word ? true : false) && col >= ec - 1;
    if (!word && ec === undefined) { if (hover) setHover(null); return; }
    if (hover && hover.word === word && hover.line === line && Math.abs(hover.x - (e.clientX - r.left)) < 4) return;
    setHover({ word: onErr || word ? word : '', line, col, x: e.clientX - r.left, y: e.clientY - r.top });
  };
  const tipText = (): string | null => {
    if (!hover) return null;
    // an error under the pointer: its sentence
    const ec = errCol.get(hover.line + 1);
    if (ec !== undefined) {
      const ln = lines[hover.line] ?? '';
      const m = /^[\s]*/.exec(ln);
      const first = hover.col >= Math.min(ec - 1, ln.length) || hover.col >= (m ? m[0].length : 0) && ec === 1;
      const e = errs.find(q => q.pos?.line === hover.line + 1);
      if (e && first && hover.word) return e.d.message.replace(/^.*?line \d+(?: col \d+)?: /, '').replace(/ Using the JS live engine.*$/, '');
    }
    if (!hover.word) return null;
    const w = hover.word;
    const row = rows.find(r => r.name === w || r.chip === w);
    if (row) return pinTip(row);
    const base = w.split('.')[0];
    const row2 = rows.find(r => r.name === base);
    if (row2 && w.endsWith('.counts')) return pinTip(row2);
    return WORD_HELP[w] ?? null;
  };
  const tip = lang === 'mcu' ? tipText() : null;

  // ---------------------------------------------------------------- debugger
  const dbg = lang === 'mcu' && isMcu;
  const bps = dbg ? new Set(breakpointsOf(part)) : new Set<number>();
  const eid = enginePartId(part.id);
  const halt = dbg ? dbgHalt.value : null;
  const curLine = halt && halt.part === eid ? halt.line : 0;
  const stmtLines = dbg ? dbgStates.value[eid]?.lines : undefined;
  const hasStmt = (n: number) => !stmtLines || stmtLines.includes(n);
  // the stopped line comes into view (the caret stays where it is)
  useEffect(() => {
    const el = ta.current;
    if (!curLine || !el) return;
    const y = (curLine - 1) * LH;
    if (y < el.scrollTop || y + LH * 2 > el.scrollTop + el.clientHeight) {
      el.scrollTop = Math.max(0, y - el.clientHeight / 3);
      if (hl.current) hl.current.scrollTop = el.scrollTop;
      if (gut.current) gut.current.scrollTop = el.scrollTop;
    }
  }, [curLine, halt?.t]);

  const onInput = (e: Event) => {
    const el = e.currentTarget as HTMLTextAreaElement;
    setText(el.value);
    setComp(candidates(el, false));
  };

  return (
    <div class="code-tab">
      {(!isMcu || lang === 'mcu') && (
        <div class="code-quick">
          {quick.map(([k, l, u]) => (
            <label key={k} class="cq"><span>{l}</span>
              <EngInput class="input" label={l} unit={u} value={String(pp[k] ?? qdef[k])} validate={x => limitReason(hinted(part.type, { key: k, label: l, def: qdef[k] }).limit, x, u) ?? paramRefusal(part, k, x)} onChange={s => setParam(part.id, k, parseEng(s))} />
            </label>
          ))}
        </div>
      )}
      {isMcu && (
        <div class="code-tools">
          <select class="input" aria-label={tr("Start from a template")} value="" onChange={e => { const v = (e.currentTarget as HTMLSelectElement).value; if (v !== '') pickTemplate(Number(v)); (e.currentTarget as HTMLSelectElement).value = ''; }}>
            <option value="">{uiText("Template…")}</option>
            {TEMPLATES.map((t, k) => <option key={t.name} value={String(k)}>{t.name}</option>)}
          </select>
          <select class="input" aria-label={tr("Language of the code")} title={tr("Auto picks the language from the code. Choose one to fix it.")} value={tag === 'mcu' || tag === 'rhai' ? tag : 'auto'}
            onChange={e => setParam(part.id, 'lang', (e.currentTarget as HTMLSelectElement).value)}>
            <option value="auto">{tr("Auto:")} {lang === 'mcu' ? 'MCU' : 'Rhai'}</option>
            <option value="mcu">{tr("MCU language")}</option>
            <option value="rhai">Rhai (ctrl API)</option>
          </select>
          {lang === 'mcu' && (
            <select class="input" aria-label={tr("Export the program as firmware source")} title={tr("Save the program as an Arduino sketch or an STM32 HAL file with the same pin names")} value=""
              onChange={e => {
                const el = e.currentTarget as HTMLSelectElement, kind = el.value as ExportKind;
                el.value = '';
                if (!kind) return;
                const r = exportFirmware(text, kind, { variant: part.variant, vdd: Number(pp.vdd ?? 3.3) || 3.3, title: part.id });
                if (r.ok) { setExportErr(''); downloadText(r.file, r.text, 'text/plain'); } else setExportErr(r.error);
              }}>
              <option value="">{uiText("Export…")}</option>
              <option value="arduino">{tr("Arduino sketch (.ino)")}</option>
              <option value="stm32">STM32 HAL (.c)</option>
            </select>
          )}
          <span class="code-hint">{lang === 'mcu' ? uiText("Pins are the names in your code. Type to complete, point at a name to see its value.") : uiText("Rhai program (old ctrl API, pins from pinmap).")}</span>
        </div>
      )}
      {dbg && <McuDebugBar part={part} />}
      <div class={'code-ed' + (dbg ? ' dbg' : '')}>
        <div class="code-gutter" ref={gut} aria-hidden="true">
          {lines.map((_, i) => {
            const n = i + 1;
            if (!dbg) return <div key={i} class={errLines.has(n) ? 'err' : ''}>{n}</div>;
            const cls = [errLines.has(n) ? 'err' : '', bps.has(n) ? 'bp' : '', bps.has(n) && !hasStmt(n) ? 'none' : '', curLine === n ? 'cur' : ''].filter(Boolean).join(' ');
            const title = bps.has(n) ? (hasStmt(n) ? `Breakpoint at line ${n}. Click to remove it.` : `Line ${n} holds no statement, so the program never stops here. Click to remove it.`) : `Click to stop the program at line ${n}`;
            return <div key={i} class={cls} title={title} onMouseDown={e => e.preventDefault()} onClick={() => toggleBreakpoint(part, n)}>{n}</div>;
          })}
        </div>
        <div class="code-area">
          <span class="code-meas" ref={meas} aria-hidden="true">MMMMMMMMMMMMMMMMMMMM</span>
          <pre class="code-hl" ref={hl} aria-hidden="true">
            {lines.map((ln, i) => {
              const ec = errCol.get(i + 1);
              const toks = tok(ln);
              let off = 0, done = ec === undefined;
              const spans = toks.map((t, j) => {
                const len = t.s.length;
                const bad = !done && t.t !== 'ws' && off + len > (ec as number) - 1;
                if (bad) done = true;
                off += len;
                return <span key={j} class={'tk-' + t.t + (bad ? ' tk-ul' : '')}>{t.s}</span>;
              });
              if (!done) spans.push(<span key="e" class="tk-ul tk-ws">{' '}</span>);
              return <div key={i} class={[errLines.has(i + 1) ? 'err' : '', curLine === i + 1 ? 'dbg-cur' : ''].filter(Boolean).join(' ')}>{spans}{'\n'}</div>;
            })}
          </pre>
          <textarea class="code-in" ref={ta} spellcheck={false} value={text} aria-label={`${part.id} ${lang === 'mcu' ? 'MCU' : 'Rhai'} code`} wrap="off"
            onInput={onInput}
            onBlur={() => { commit(); setComp(null); setHover(null); }}
            onMouseMove={onMove}
            onMouseLeave={() => setHover(null)}
            onClick={() => setComp(null)}
            onScroll={e => { const el = e.currentTarget as HTMLTextAreaElement; if (hl.current) { hl.current.scrollTop = el.scrollTop; hl.current.scrollLeft = el.scrollLeft; } if (gut.current) gut.current.scrollTop = el.scrollTop; if (comp) setComp(null); if (hover) setHover(null); }}
            onKeyDown={e => {
              e.stopPropagation();
              const el = e.currentTarget as HTMLTextAreaElement;
              const ind = lang === 'mcu' ? '  ' : '    ';
              if (comp) {
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setComp({ ...comp, sel: (comp.sel + (e.key === 'ArrowDown' ? 1 : comp.items.length - 1)) % comp.items.length }); return; }
                if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); accept(comp, comp.sel); return; }
                if (e.key === 'Escape') { e.preventDefault(); setComp(null); return; }
              }
              if (e.key === ' ' && e.ctrlKey && lang === 'mcu') { e.preventDefault(); setComp(candidates(el, true)); return; }
              if (e.key === 'Tab') { e.preventDefault(); tabKey(el, ind, e.shiftKey); }
              // Enter keeps the indent of the line, and one more after an opening brace
              else if (e.key === 'Enter' && lang === 'mcu' && el.selectionStart === el.selectionEnd) {
                const v = el.value, p = el.selectionStart, ls = v.lastIndexOf('\n', p - 1) + 1;
                const cur = v.slice(ls, p);
                const lead = /^[ ]*/.exec(cur)![0];
                const open = /\{\s*$/.test(cur);
                if (lead || open) {
                  e.preventDefault();
                  const nx = v[p];
                  if (open && nx === '}') { editRange(el, p, p, '\n' + lead + ind + '\n' + lead); const c = p + 1 + lead.length + ind.length; el.setSelectionRange(c, c); }
                  else editRange(el, p, p, '\n' + lead + (open ? ind : ''));
                }
              }
              // Esc leaves the editor (Tab is the indent key here, so the keyboard had no other way out); the edit is applied by the blur
              else if (e.key === 'Escape') el.blur();
              else if (e.key === 's' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); commit(); }
            }} />
          {comp && (
            <ul class="code-comp" role="listbox" aria-label={tr("Completions")} style={{ left: Math.max(0, Math.min(comp.x, (ta.current?.clientWidth ?? 300) - 236)) + 'px', top: comp.y + 'px' }}>
              {comp.items.map((it, k) => (
                <li key={it.label} role="option" aria-selected={k === comp.sel} class={(k === comp.sel ? 'sel ' : '') + 'k-' + it.kind}
                  onMouseDown={e => { e.preventDefault(); accept(comp, k); }}>
                  <b>{it.label}</b><span>{it.detail}</span>
                </li>
              ))}
            </ul>
          )}
          {tip && hover && !comp && <div class="code-tip" role="tooltip" style={{ left: Math.max(0, Math.min(hover.x + 12, (ta.current?.clientWidth ?? 300) - 236)) + 'px', top: hover.y + 16 + 'px' }}>{tip}</div>}
        </div>
      </div>
      <div class="code-status">
        {errs.length === 0 ? <span class="ok">{dirty ? uiText("Edited · applies when you leave the editor or press Ctrl+S") : uiText("No script errors")}</span> :
          errs.map(({ d, pos }, i) => (
            <button type="button" key={i} class="bad code-err" title={tr("Go to the line")} onClick={() => pos && jump(pos.line, pos.col)}>
              {pos ? uiText("Line {1}: ", pos.line) : ''}{pos ? d.message.replace(/^.*?line \d+(?: col \d+)?: /, '').replace(/ Using the JS live engine.*$/, '') : d.message}
              {pos && lang === 'mcu' ? " " + uiText("The program did not start.") : ''}
            </button>
          ))}
        {exportErr && <span class="bad">{exportErr}</span>}
        {warns.map((d, i) => <span key={'w' + i} class="warn">{d.message} {d.fix}</span>)}
      </div>
      {dbg && <McuVars part={part} code={text} />}
      {lang === 'mcu' && rows.length > 0 && (
        <details class="code-pins" open>
          <summary>{uiText("Pin map")}</summary>
          <table>
            <thead><tr><th>{uiText("Pin")}</th><th>Chip</th><th>{tr("Role")}</th><th>{tr("Now")}</th><th></th></tr></thead>
            <tbody>
              {rows.map(r => {
                const lbl = `${part.id}.${r.name}`;
                const onScope = probes.some(p => p.label === lbl), onLogic = probes.some(p => p.label === lbl + ' (logic)');
                const at = r.idx >= 0 ? part.pins[r.idx] : null;
                return (
                  <tr key={r.name}>
                    <td><button type="button" class="linklike" title={uiText("Go to line {1}", r.line)} onClick={() => jump(r.line)}>{r.name}</button></td>
                    <td>{r.chip && r.chip !== r.name ? r.chip : ''}</td>
                    <td>{roleWord(r.role)}</td>
                    <td class={'st-' + (r.state || 'none')}>{r.text || '–'}</td>
                    <td class="acts">
                      <button type="button" class="mini" disabled={!at || onScope} title={tr("Plot the pin voltage in the scope")} onClick={() => at && addProbe({ label: lbl, kind: 'v', at: [at[0], at[1]] })}>{onScope ? uiText("On scope") : uiText("Scope")}</button>
                      <button type="button" class="mini" disabled={!at || onLogic} title={tr("Show the pin as a digital trace in the logic analyzer")} onClick={() => at && addLogicProbe([at[0], at[1]], lbl + ' (logic)', (frame?.extra?.[part.id]?.vdd ?? 3.3) / 2)}>{onLogic ? uiText("On analyzer") : uiText("Logic")}</button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </details>
      )}
      {lang === 'mcu' && (
        <details class="code-ref">
          <summary>{uiText("Reference")}</summary>
          <table class="cheat">
            <thead><tr><th>{tr("Arduino")}</th><th>MicroPython</th><th>BetterSPICE</th></tr></thead>
            <tbody>
              {CHEAT.map(([a, m, b]) => <tr key={a}><td><code>{a}</code></td><td><code>{m}</code></td><td><code>{b}</code></td></tr>)}
            </tbody>
          </table>
          <p>{tr("Pins are the names in your code:")} <code>pin VOUT = PA0 analog 12bit</code> names the chip pin PA0 for the code and draws VOUT next to it. On a preset chip you can also write the board names (D13, A0). A pin gets its role from how you use it or from <code>pin</code> {tr("and")} <code>pinMode</code>.</p>
          <p>{tr("Numbers take units: 10ms, 100us, 25kHz, 3.3V, 4k7, 50%. A bare number in")} <code>{tr("delay")}</code> {tr("is milliseconds. Comments start with // or #.")} <code>fn</code> {tr("helpers are copied in place at each call.")}</p>
          <details>
            <summary>{uiText("Line style")}</summary>
            <table>
              <tbody>
                {SYNTAX.map(([c, m]) => <tr key={c}><td><code>{c}</code></td><td>{m}</td></tr>)}
              </tbody>
            </table>
            <p>{tr("The line style stays valid: close every block with end.")}</p>
          </details>
        </details>
      )}
    </div>
  );
}
