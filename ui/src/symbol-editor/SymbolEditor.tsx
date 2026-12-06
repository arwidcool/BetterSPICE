import { uiText, tr } from '@/locales/language';
// Symbol editor (docs/SYMBOL_FORMAT.md): grid canvas, pin tool, graphics tools, IC-box generator, auto-place
// from a pin list, 8-orientation preview, live audit, save into a .bspart (symbol section) or a .bssym.
// Opened from the Part Wizard ("Pins and package") and the library ("New symbol" / "Edit symbol") with
// openSymbolEditor(target). Rendering uses the editor's own symbol pipeline (SvgPen / CanvasPen + userSymDef).
import { render } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { SvgPen, CanvasPen, drawSymbol, userSymDef, auditSymbol, symLayout, graphicBox, PIN_ROLES, PIN_SHAPES, type SymbolDoc, type SymPin, type SymGraphic, type PinSide } from '../editor/symbols/index';
import type { SymState } from '../editor/symbols/types';
import { hotkeysEnabled } from '../editor/signals';
import { latinKey } from '../editor/keymap';
import { saveUserPart, saveUserSymbol, userParts, type UserPart } from '../editor/userlib';
import { showToast } from '@/state/ui';
import { saveUserFile, pickFile } from '../shell/files';
import { registeredSymbols } from '../editor/symbols/usersym';
import { blankSymbol, fitBody, hitSymbol, icBox, kicadSymbols, moveGraphic, nextPinNumber, parsePinList, problemIndex, round, sideFor, type PinSpec, type Sel } from './model';
import { SYMED_STYLE } from './style';
import { focusBack } from '@/shell/focusBack';

export type SymbolEditorTarget =
  /** standalone symbol: new (no symbol) or edit; default save = the user library (.bssym) */
  | { kind: 'bssym'; symbol?: SymbolDoc; onSave?: (sym: SymbolDoc) => void }
  /** the `symbol` section of a .bspart; pins start from package.pins; default save = the user library (.bspart) */
  | { kind: 'bspart'; bspart: any; onSave?: (bspart: any) => void }
  /** from the Part Wizard: package pins (number, name, function) and the part number; onSave gets the symbol */
  | { kind: 'pins'; pins: PinSpec[]; mpn?: string; symbol?: SymbolDoc; onSave: (sym: SymbolDoc) => void };

type Tool = 'select' | 'pin' | 'line' | 'rect' | 'circle' | 'arc' | 'polyline' | 'text';
const TOOLS: { id: Tool; label: string; key: string }[] = [
  { id: 'select', label: 'Select', key: 'V' }, { id: 'pin', label: 'Pin', key: 'P' }, { id: 'line', label: 'Line', key: 'L' },
  { id: 'rect', label: 'Rect', key: 'R' }, { id: 'circle', label: 'Circle', key: 'C' }, { id: 'arc', label: 'Arc', key: 'A' },
  { id: 'polyline', label: 'Polyline', key: 'Y' }, { id: 'text', label: 'Text', key: 'T' },
];
const SIDES: { id: PinSide; name: string }[] = [{ id: 'l', name: 'Left' }, { id: 'r', name: 'Right' }, { id: 't', name: 'Top' }, { id: 'b', name: 'Bottom' }];
const G = 20;
/** The pin list of a symbol's pins, sides included so that placing it again keeps them. */
const pinListText = (pins: SymPin[]) => pins.map(p => `${p.number} ${p.name.trim().replace(/\s+/g, '_') || '-'}:${p.side}`).join('\n');
const slugId = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'new-symbol';

function initialSymbol(t: SymbolEditorTarget): { sym: SymbolDoc; pkg?: string[] } {
  if (t.kind === 'bssym') return { sym: t.symbol ? structuredClone(t.symbol) : blankSymbol() };
  if (t.kind === 'bspart') {
    const pk: PinSpec[] = (t.bspart?.package?.pins || []).map((p: any) => ({ number: String(p.number), name: String(p.name ?? ''), function: p.function }));
    const mpn = String(t.bspart?.identity?.mpn || 'part');
    if (t.bspart?.symbol) return { sym: { ...structuredClone(t.bspart.symbol), id: t.bspart.symbol.id || slugId(mpn) }, pkg: pk.map(p => p.number) };
    return { sym: { bssym: 1, id: slugId(mpn), name: mpn, ...(pk.length ? icBox(pk, (t.bspart?.identity?.family || mpn).slice(0, 12)) : { body: [-3, -2, 3, 2], pins: [] }) }, pkg: pk.map(p => p.number) };
  }
  const mpn = t.mpn || 'part';
  if (t.symbol) return { sym: structuredClone(t.symbol), pkg: t.pins.map(p => p.number) };
  return { sym: { bssym: 1, id: slugId(mpn), name: mpn, ...(t.pins.length ? icBox(t.pins, mpn.slice(0, 12)) : { body: [-3, -2, 3, 2], pins: [] }) }, pkg: t.pins.map(p => p.number) };
}

/** Symbol markup (SVG children, local px) through the editor pipeline; every pin mapped so leads use pin colours. */
function symbolMarkup(sym: SymbolDoc): string {
  if (!sym.pins.length && !(sym.graphics || []).length) {
    const [x0, y0, x1, y1] = sym.body.map(v => v * G);
    return `<path d="M${x0} ${y0}H${x1}V${y1}H${x0}Z" stroke-width="1.4"/>`;
  }
  const map = { main: sym.pins.map((_, i) => i).filter(i => sym.pins[i].role !== 'nc'), aux: [] as [number, number][] };
  const def = userSymDef(sym, map);
  const s: SymState = { type: 'sym', p: {}, len: 0, pins: map.main.map(i => [sym.pins[i].at[0] * G, sym.pins[i].at[1] * G]) };
  const pen = new SvgPen(0.7);
  drawSymbol(pen, def, s);
  return pen.out.join('');
}

/** One small canvas per orientation (rotate 0-3 quarter turns, mirrored or not): text stays upright like on the schematic. */
function OrientPreview({ sym }: { sym: SymbolDoc }) {
  const refs = useRef<(HTMLCanvasElement | null)[]>([]);
  useEffect(() => {
    const cs = getComputedStyle(document.documentElement);
    const v = (n: string, d: string) => cs.getPropertyValue(n).trim() || d;
    const th = { pin: () => v('--v-zero', '#7A7A7A'), body: v('--sch-body', '#D0D0D0'), label: v('--label', '#888'), value: v('--label-value', '#fff'), accent: v('--accent', '#FF6B00'), font: v('--font-sans', 'Barlow, sans-serif'), led: () => '255,255,255' };
    const L = symLayout(sym);
    const map = { main: sym.pins.map((_, i) => i).filter(i => sym.pins[i].role !== 'nc'), aux: [] as [number, number][] };
    const def = userSymDef(sym, map);
    const s: SymState = { type: 'sym', p: {}, len: 0, pins: map.main.map(i => [sym.pins[i].at[0] * G, sym.pins[i].at[1] * G]) };
    let [x0, y0, x1, y1] = L.bbox;
    for (const p of sym.pins) { x0 = Math.min(x0, p.at[0] * G); y0 = Math.min(y0, p.at[1] * G); x1 = Math.max(x1, p.at[0] * G); y1 = Math.max(y1, p.at[1] * G); }
    const span = Math.max(x1 - x0, y1 - y0) + 16, cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    refs.current.forEach((cv, k) => {
      if (!cv) return;
      const dpr = window.devicePixelRatio || 1, W = cv.clientWidth || 96, H = cv.clientHeight || 96;
      cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
      const ctx = cv.getContext('2d')!;
      ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, cv.width, cv.height);
      const sc = (Math.min(W, H) / span) * dpr, r = k & 3, m = k >= 4;
      const c = [1, 0, -1, 0][r], sn = [0, 1, 0, -1][r];
      // screen = R(r) * M(m) * (p - centre)
      const a = c * (m ? -1 : 1), b = sn * (m ? -1 : 1);
      ctx.setTransform(a * sc, b * sc, -sn * sc, c * sc, cv.width / 2, cv.height / 2);
      ctx.translate(-cx, -cy);
      ctx.lineCap = 'square'; ctx.lineJoin = 'miter';
      try { drawSymbol(new CanvasPen(ctx, th), def, s); } catch { /* incomplete symbol while editing */ }
    });
  }, [sym]);
  return <div class="se-orient">
    {Array.from({ length: 8 }, (_, k) => <figure key={k}><canvas ref={el => { refs.current[k] = el; }} aria-label={uiText("Rotated {1}°{2}", (k & 3) * 90, k >= 4 ? ', mirrored' : '')} /><figcaption>{(k & 3) * 90}°{k >= 4 ? ' · M' : ''}</figcaption></figure>)}
  </div>;
}

function NumIn({ label, value, step = 1, onChange }: { label: string; value: number | undefined; step?: number; onChange: (v: number) => void }) {
  return <label class="se-f"><span>{label}</span><input class="input" type="number" step={step} value={value ?? ''} onChange={e => { const v = parseFloat((e.currentTarget as HTMLInputElement).value); if (isFinite(v)) onChange(v); }} /></label>;
}
function TextIn({ label, value, onChange, placeholder }: { label: string; value: string | undefined; onChange: (v: string) => void; placeholder?: string }) {
  return <label class="se-f"><span>{label}</span><input class="input" value={value ?? ''} placeholder={placeholder} onInput={e => onChange((e.currentTarget as HTMLInputElement).value)} /></label>;
}

export function SymbolEditor({ target, onClose }: { target: SymbolEditorTarget; onClose: () => void }) {
  const init = useMemo(() => initialSymbol(target), []);
  const [sym, setSymRaw] = useState<SymbolDoc>(init.sym);
  const hist = useRef<{ undo: SymbolDoc[]; redo: SymbolDoc[] }>({ undo: [], redo: [] });
  /** the symbol as last saved (or opened): Esc / a click outside asks once before discarding anything newer */
  const saved = useRef<SymbolDoc>(init.sym);
  const closeArmed = useRef(-Infinity);
  /** Save to My parts was pressed once over another symbol of the same id: the second press within 6 s replaces it */
  const replaceArmed = useRef<{ id: string; t: number }>({ id: '', t: -Infinity });
  /** the id of the My parts symbol this editor opened (saving it again replaces it without asking) */
  const openedId = useRef(target.kind === 'bssym' && target.symbol ? target.symbol.id : '');
  /** Id as typed (null = show sym.id): slugging every keystroke ate a typed "-" and an emptied field */
  const [idText, setIdText] = useState<string | null>(null);
  const [tool, setTool] = useState<Tool>('select');
  const [sel, setSel] = useState<Sel>(null);
  const [view, setView] = useState({ cx: 0, cy: 0, z: 2.2 });
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [draft, setDraft] = useState<{ a: [number, number]; b: [number, number]; pts?: [number, number][] } | null>(null);
  const [listText, setListText] = useState(() => (target.kind === 'pins' ? target.pins : init.sym.pins).map((p: any) => `${p.number} ${p.name || '-'}${p.function ? ' ' + p.function : ''}`).join('\n'));
  /** the list as last written from the pins: while the text is still that, it follows the pins (one added with the pin
   *  tool was missing from it, so "Auto-place pins" removed it again); text the user typed stays until it is placed */
  const listFromPins = useRef(listText);
  const [status, setStatus] = useState('');
  /** symbols read from a .kicad_sym this session (offered under "Start from" with the library's) */
  const [kicad, setKicad] = useState<{ name: string; sym: SymbolDoc }[]>([]);
  /** a Save was tried: the audit's errors read as errors from then on; before, they are the steps still to do (a blank
   *  new symbol greeted the user with a red "1 error") */
  const [tried, setTried] = useState(false);
  const svgRef = useRef<SVGSVGElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ kind: 'move' | 'pan' | 'draw'; sx: number; sy: number; start: [number, number]; orig: SymbolDoc; cx: number; cy: number; moved: boolean } | null>(null);

  const setSym = (next: SymbolDoc, record = true) => {
    if (record) { hist.current.undo.push(sym); if (hist.current.undo.length > 200) hist.current.undo.shift(); hist.current.redo = []; }
    setSymRaw(next);
  };
  const undo = () => { const h = hist.current; const p = h.undo.pop(); if (p) { h.redo.push(sym); setSymRaw(p); setSel(null); } };
  const redo = () => { const h = hist.current; const n = h.redo.pop(); if (n) { h.undo.push(sym); setSymRaw(n); setSel(null); } };

  useEffect(() => {
    if (sym.pins === init.sym.pins || listText !== listFromPins.current) return;
    const t = pinListText(sym.pins);
    listFromPins.current = t;
    setListText(t);
  }, [sym.pins]);
  const audit = useMemo(() => auditSymbol(sym, init.pkg), [sym]);
  const probs = useMemo(() => problemIndex([...audit.errors, ...audit.warnings]), [audit]);
  const errPins = useMemo(() => problemIndex(audit.errors).pins, [audit]);
  const markup = useMemo(() => { try { return symbolMarkup(sym); } catch { return ''; } }, [sym]);

  // hotkeys of the schematic are off while the dialog is open
  useEffect(() => { const prev = hotkeysEnabled.peek(); hotkeysEnabled.value = false; return () => { hotkeysEnabled.value = prev; }; }, []);
  // focus moves into the editor when it opens (it stayed on the app behind, so its tool keys and Tab went there)
  const dlgRef = useRef<HTMLDivElement>(null);
  useEffect(() => { const d = dlgRef.current; if (d && !d.contains(document.activeElement)) d.focus({ preventScroll: true }); }, []);
  useEffect(() => {
    const el = wrapRef.current; if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // fit the view to the symbol once the canvas has its real size
  const fitted = useRef(false);
  useEffect(() => { if (!fitted.current && wrapRef.current && size.w === wrapRef.current.clientWidth && size.w > 0) { fitted.current = true; fitView(); } }, [size]);
  /** Zoom to a symbol (default the shown one). After an edit pass the new symbol: the frame callback of this render
   *  still sees the old one, so IC box, Auto-place and Start from zoomed to what they had just replaced. */
  function fitView(of: SymbolDoc = sym) {
    const L = symLayout(of);
    let [x0, y0, x1, y1] = L.bbox;
    for (const p of of.pins) { x0 = Math.min(x0, p.at[0] * G); y0 = Math.min(y0, p.at[1] * G); x1 = Math.max(x1, p.at[0] * G); y1 = Math.max(y1, p.at[1] * G); }
    const z = Math.max(0.15, Math.min(4, Math.min(size.w / (x1 - x0 + 160), size.h / (y1 - y0 + 160))));
    setView({ cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, z });
  }

  const vb = { x: view.cx - size.w / 2 / view.z, y: view.cy - size.h / 2 / view.z, w: size.w / view.z, h: size.h / view.z };
  const toGrid = (e: { clientX: number; clientY: number }): [number, number] => {
    const r = svgRef.current!.getBoundingClientRect();
    return [(vb.x + ((e.clientX - r.left) / r.width) * vb.w) / G, (vb.y + ((e.clientY - r.top) / r.height) * vb.h) / G];
  };
  const snap = (v: number, fine: boolean) => (fine ? round(Math.round(v * 10) / 10) : Math.round(v * 2) / 2);

  /* ---------------------------------------------------------- edits */
  const updPin = (i: number, p: Partial<SymPin>) => setSym({ ...sym, pins: sym.pins.map((q, k) => (k === i ? { ...q, ...p } : q)) });
  const updG = (i: number, g: Partial<SymGraphic>) => setSym({ ...sym, graphics: (sym.graphics || []).map((q, k) => (k === i ? ({ ...q, ...g } as SymGraphic) : q)) });
  const del = () => {
    if (!sel) return;
    if (sel.kind === 'pin') setSym({ ...sym, pins: sym.pins.filter((_, k) => k !== sel.i) });
    else { const gs = (sym.graphics || []).filter((_, k) => k !== sel.i); setSym({ ...sym, graphics: gs.length ? gs : undefined }); }
    setSel(null);
  };
  const ensureGraphics = (s: SymbolDoc): SymGraphic[] => {
    // the first drawn graphic replaces the implicit body rectangle: keep the outline as an explicit rect
    if (s.graphics) return s.graphics.slice();
    return [{ kind: 'rect', at: [s.body[0], s.body[1]], to: [s.body[2], s.body[3]] }];
  };
  const addGraphic = (g: SymGraphic) => { const gs = ensureGraphics(sym); gs.push(g); setSym({ ...sym, graphics: gs }); setSel({ kind: 'g', i: gs.length - 1 }); };
  const genIcBox = () => {
    const specs: PinSpec[] = sym.pins.length ? sym.pins.map(p => ({ number: p.number, name: p.name, role: p.role, shape: p.shape })) : target.kind === 'pins' ? target.pins : [];
    if (!specs.length) { setStatus('Add pins first (pin tool or the pin list), then generate the IC box.'); return; }
    let g: ReturnType<typeof icBox>;
    try { g = icBox(specs, sym.title || sym.name || ''); } catch (e) { setStatus(`Cannot lay out the IC box: ${e instanceof Error ? e.message : e}`); return; }
    const next: SymbolDoc = { ...sym, ...g, graphics: undefined, titleAt: g.titleAt };
    setSym(next);
    setSel(null); setStatus(`IC box: ${g.pins.length} pins, body ${g.body.join(', ')}`);
    requestAnimationFrame(() => fitView(next));
  };
  /** Start from another symbol: its body, pins and drawing replace this one's (the id and name stay); one undo step. */
  const startFrom = (src: SymbolDoc, what: string) => {
    const { id: _id, name: _name, bssym: _v, ...rest } = structuredClone(src);
    const next = { ...rest, id: sym.id, name: sym.name || src.name || src.id, bssym: 1 } as SymbolDoc;
    setSym(next);
    setSel(null); setStatus(`Started from ${what}: ${src.pins.length} pins. Ctrl+Z goes back.`);
    requestAnimationFrame(() => fitView(next));
  };
  /** a name picked from the list (or typed in full) */
  const pickable = (text: string) => { const t = text.trim().toLowerCase(); return !!t && (kicad.some(x => `kicad: ${x.name}`.toLowerCase() === t) || registeredSymbols().some(x => x.id.toLowerCase() === t)); };
  const fromList = (text: string) => {
    const t = text.trim().toLowerCase();
    if (!t) return;
    const k = kicad.find(x => `kicad: ${x.name}`.toLowerCase() === t);
    if (k) { startFrom(k.sym, `KiCad symbol ${k.name}`); return; }
    const s = registeredSymbols().find(x => x.id.toLowerCase() === t || (x.name || '').toLowerCase() === t);
    if (s) startFrom(s, `symbol ${s.name || s.id}`);
    else setStatus(`No symbol "${text.trim()}": type part of a name and pick one from the list.`);
  };
  const importKicad = async () => {
    const f = await pickFile('.kicad_sym');
    if (!f) return;
    try {
      const list = kicadSymbols(await f.text());
      if (!list.length) { setStatus(`${f.name} has no symbol with pins of its own.`); return; }
      setKicad(list);
      startFrom(list[0].sym, `KiCad symbol ${list[0].name}`);
      if (list.length > 1) setStatus(`Read ${list.length} symbols from ${f.name} and started from ${list[0].name}. Pick another under "Start from" (they read "kicad: …").`);
    } catch (e) { setStatus(`Cannot read ${f.name}: ${e instanceof Error ? e.message : e}`); }
  };
  const placeFromList = () => {
    const specs = parsePinList(listText);
    if (!specs.length) { setStatus('The pin list is empty: one pin per line, "number name function" (e.g. "1 VIN in").'); return; }
    // keep functions from the wizard's package table when the numbers match
    const fn = new Map((target.kind === 'pins' ? target.pins : []).map(p => [p.number, p.function]));
    // a pin that stays keeps the role and shape set for it (a no-connect pin came back as an input, a bubble was lost)
    const old = new Map(sym.pins.map(p => [p.number, p]));
    let g: ReturnType<typeof icBox>;
    try { g = icBox(specs.map(s => ({ ...s, function: s.function || fn.get(s.number), role: s.function ? undefined : old.get(s.number)?.role, shape: old.get(s.number)?.shape })), sym.title || sym.name || '', true); } catch (e) { setStatus(`Cannot place the pins: ${e instanceof Error ? e.message : e}`); return; }
    const next: SymbolDoc = { ...sym, ...g, graphics: undefined, titleAt: g.titleAt };
    listFromPins.current = listText; // what was typed is placed now: the list follows the pins again
    setSym(next);
    setSel(null); setStatus(`Placed ${g.pins.length} pins from the list`);
    requestAnimationFrame(() => fitView(next));
  };

  /* ---------------------------------------------------------- pointer */
  const onDown = (e: PointerEvent) => {
    const [gx, gy] = toGrid(e);
    (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
    if (e.button === 1 || e.button === 2) { drag.current = { kind: 'pan', sx: e.clientX, sy: e.clientY, start: [gx, gy], orig: sym, cx: view.cx, cy: view.cy, moved: false }; return; }
    const fine = e.altKey;
    if (tool === 'select') {
      const h = hitSymbol(sym, gx, gy, Math.max(0.2, 8 / (view.z * G)));
      setSel(h);
      drag.current = h ? { kind: 'move', sx: e.clientX, sy: e.clientY, start: [gx, gy], orig: sym, cx: 0, cy: 0, moved: false } : { kind: 'pan', sx: e.clientX, sy: e.clientY, start: [gx, gy], orig: sym, cx: view.cx, cy: view.cy, moved: false };
      return;
    }
    if (tool === 'pin') {
      const x = Math.round(gx), y = Math.round(gy);
      if (sym.pins.some(p => p.at[0] === x && p.at[1] === y)) { setStatus(`A pin already sits at [${x}, ${y}].`); return; }
      const side = sideFor(sym.body, x, y);
      const n = nextPinNumber(sym);
      setSym({ ...sym, pins: [...sym.pins, { name: 'P' + n, number: n, at: [x, y], side, role: 'passive' }] });
      setSel({ kind: 'pin', i: sym.pins.length });
      return;
    }
    if (tool === 'text') { addGraphic({ kind: 'text', at: [snap(gx, fine), snap(gy, fine)], text: 'Text', size: 0.5 }); setTool('select'); return; }
    const p: [number, number] = [snap(gx, fine), snap(gy, fine)];
    if (tool === 'polyline') {
      if (draft?.pts) {
        const last = draft.pts[draft.pts.length - 1];
        if (e.detail >= 2 || (last[0] === p[0] && last[1] === p[1])) { finishPolyline(); return; }
        setDraft({ ...draft, pts: [...draft.pts, p], b: p });
      } else setDraft({ a: p, b: p, pts: [p] });
      return;
    }
    setDraft({ a: p, b: p });
    drag.current = { kind: 'draw', sx: e.clientX, sy: e.clientY, start: p, orig: sym, cx: 0, cy: 0, moved: false };
  };
  const finishPolyline = () => {
    if (draft?.pts && draft.pts.length >= 2) addGraphic({ kind: 'polyline', pts: draft.pts });
    setDraft(null);
  };
  const onMove = (e: PointerEvent) => {
    const d = drag.current;
    const [gx, gy] = toGrid(e);
    if (draft?.pts && !d) { setDraft({ ...draft, b: [snap(gx, e.altKey), snap(gy, e.altKey)] }); return; }
    if (!d) return;
    if (Math.abs(e.clientX - d.sx) + Math.abs(e.clientY - d.sy) > 3) d.moved = true;
    if (d.kind === 'pan') { setView(v => ({ ...v, cx: d.cx - (e.clientX - d.sx) / v.z, cy: d.cy - (e.clientY - d.sy) / v.z })); return; }
    if (d.kind === 'draw') { setDraft({ a: d.start, b: [snap(gx, e.altKey), snap(gy, e.altKey)] }); return; }
    if (d.kind === 'move' && sel && d.moved) {
      if (sel.kind === 'pin') {
        const dx = Math.round(gx - d.start[0]), dy = Math.round(gy - d.start[1]);
        const p0 = d.orig.pins[sel.i];
        const at: [number, number] = [p0.at[0] + dx, p0.at[1] + dy];
        setSymRaw({ ...d.orig, pins: d.orig.pins.map((q, k) => (k === sel.i ? { ...q, at, side: sideFor(d.orig.body, at[0], at[1]) } : q)) });
      } else {
        const dx = snap(gx - d.start[0], e.altKey), dy = snap(gy - d.start[1], e.altKey);
        setSymRaw({ ...d.orig, graphics: (d.orig.graphics || []).map((q, k) => (k === sel.i ? moveGraphic(q, dx, dy) : q)) });
      }
    }
  };
  const onUp = () => {
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    if (d.kind === 'move' && d.moved) { hist.current.undo.push(d.orig); hist.current.redo = []; }
    if (d.kind === 'draw' && draft) {
      const { a, b } = draft;
      if (a[0] !== b[0] || a[1] !== b[1]) {
        if (tool === 'line') addGraphic({ kind: 'line', at: a, to: b });
        else if (tool === 'rect') addGraphic({ kind: 'rect', at: [Math.min(a[0], b[0]), Math.min(a[1], b[1])], to: [Math.max(a[0], b[0]), Math.max(a[1], b[1])] });
        else if (tool === 'circle') addGraphic({ kind: 'circle', at: a, r: round(Math.hypot(b[0] - a[0], b[1] - a[1])) });
        else if (tool === 'arc') addGraphic({ kind: 'arc', at: a, r: round(Math.hypot(b[0] - a[0], b[1] - a[1])), start: 180, end: 0 });
      }
      setDraft(null);
    }
  };
  const onWheel = (e: WheelEvent) => {
    e.preventDefault();
    const [gx, gy] = toGrid(e);
    const f = Math.exp(-e.deltaY * 0.0015);
    setView(v => { const z = Math.max(0.15, Math.min(8, v.z * f)); const k = v.z / z; return { z, cx: gx * G + (v.cx - gx * G) * k, cy: gy * G + (v.cy - gy * G) * k }; });
  };
  useEffect(() => {
    const el = svgRef.current; if (!el) return;
    const w = (e: WheelEvent) => onWheel(e);
    el.addEventListener('wheel', w, { passive: false });
    return () => el.removeEventListener('wheel', w);
  });

  /* ---------------------------------------------------------- keys */
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      // the user guide panel (F1) reads its own keys: Delete and the tool letters there are not for the drawing
      if ((e.target as Element | null)?.closest?.('.guide-root')) return;
      // Tab stays inside the editor (it walked on into the toolbar and library behind the backdrop)
      if (e.key === 'Tab' && dlgRef.current) {
        const list = [...dlgRef.current.querySelectorAll<HTMLElement>('input:not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])')].filter(el => el.getClientRects().length > 0);
        const i = list.indexOf(document.activeElement as HTMLElement);
        if (!list.length) e.preventDefault();
        else if (e.shiftKey && i <= 0) { e.preventDefault(); list[list.length - 1].focus(); }
        else if (!e.shiftKey && (i === -1 || i === list.length - 1)) { e.preventDefault(); list[0].focus(); }
        return;
      }
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test((e.target as HTMLElement)?.tagName || '');
      if (e.key === 'Escape') { e.stopPropagation(); if (draft) { setDraft(null); return; } if (tool !== 'select') { setTool('select'); return; } requestClose(); return; } // (stopped: it also cleared the selection on the schematic behind)
      if (typing) return;
      const lk = latinKey(e).toLowerCase();
      if ((e.ctrlKey || e.metaKey) && lk === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
      if ((e.ctrlKey || e.metaKey) && lk === 'y') { e.preventDefault(); redo(); return; }
      if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); del(); return; }
      if (e.key === 'Enter' && draft?.pts) { finishPolyline(); return; }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const t = TOOLS.find(x => x.key.toLowerCase() === lk);
      if (t) { setTool(t.id); setDraft(null); e.preventDefault(); }
      if (lk === 'f') fitView();
    };
    window.addEventListener('keydown', k, true);
    return () => window.removeEventListener('keydown', k, true);
  });

  /** Esc / backdrop: closes at once when nothing changed since the last save, else the second request within 4 s does */
  const requestClose = () => {
    if (sym === saved.current || performance.now() - closeArmed.current < 4000) { onClose(); return; }
    closeArmed.current = performance.now();
    setStatus('Unsaved changes: press Esc or click outside again to discard them (Cancel discards at once).');
  };

  /* ---------------------------------------------------------- save */
  const canSave = !audit.errors.length;
  /** the same words as the Part wizard's save: the status line goes with the editor when it closes, so a toast says it was kept (UX-19) */
  const savedToast = (it: UserPart) => showToast(uiText("Saved {1} to My parts", it.name), 6000, { kind: 'ok', action: { label: 'Place now', run: () => { void import('@/panels/library/MyParts').then(m => m.placeLibraryItem(it)); } } });
  const doSave = async (mode: 'target' | 'library' | 'download') => {
    if (!canSave) { setTried(true); setStatus(`Fix ${audit.errors.length} error${audit.errors.length > 1 ? 's' : ''} first: ${audit.errors[0]}`); return; }
    const out: SymbolDoc = { bssym: 1, ...sym };
    try {
      if (mode === 'download') {
        const text = JSON.stringify(out, null, 2) + '\n';
        const p = await saveUserFile(`${out.id}.bssym`, text, { name: 'BetterSPICE symbol', extensions: ['bssym'] });
        if (p) { saved.current = sym; setStatus(`Saved ${p}`); }
        return;
      }
      if (target.kind === 'pins') { target.onSave(out); onClose(); return; }
      if (target.kind === 'bspart') {
        const { bssym: _v, ...section } = out;
        const bs = { ...target.bspart, symbol: section };
        if (target.onSave && mode === 'target') target.onSave(bs);
        else { const it = await saveUserPart(bs); saved.current = sym; setStatus(`Saved ${it.file} to My parts`); savedToast(it); }
        if (mode === 'target') onClose();
        return;
      }
      if (target.onSave && mode === 'target') { target.onSave(out); onClose(); return; }
      // another symbol of My parts with this id (two new symbols both left at "new-symbol"): its file would be overwritten
      // without a word, and parts placed with it would change shape; the second press replaces it, as the Part Wizard asks
      const other = userParts.peek().some(u => u.source === 'user' && u.kind === 'symbol' && u.symbol === out.id) && out.id !== openedId.current;
      if (other && !(replaceArmed.current.id === out.id && performance.now() - replaceArmed.current.t < 6000)) {
        replaceArmed.current = { id: out.id, t: performance.now() };
        setStatus(`My parts already has a symbol "${out.id}". Press Save to My parts again to replace it, or change the Id to keep both.`);
        return;
      }
      const it = await saveUserSymbol(out);
      openedId.current = out.id;
      saved.current = sym;
      setStatus(`Saved ${it.file} to My parts`); savedToast(it);
      if (mode === 'target') onClose();
    } catch (e) { setStatus(`Could not save: ${e instanceof Error ? e.message : String(e)}`); }
  };
  (window as any).__bsSymbolEditor = { sym, setSym: (s: SymbolDoc) => setSym(s), save: doSave, audit, genIcBox, placeFromList, setListText };

  /* ---------------------------------------------------------- render */
  const L = symLayout(sym);
  const selPin = sel?.kind === 'pin' ? sym.pins[sel.i] : undefined;
  const selG = sel?.kind === 'g' ? (sym.graphics || [])[sel.i] : undefined;
  const gridStep = view.z * G >= 14 ? 1 : 5;
  const [bx0, by0, bx1, by1] = sym.body.map(v => v * G);
  const pinMark = (p: SymPin, i: number) => {
    const x = p.at[0] * G, y = p.at[1] * G;
    const bad = errPins.has(i), warn = probs.pins.has(i), on = sel?.kind === 'pin' && sel.i === i;
    return <g key={'pm' + i}>
      {on && <circle cx={x} cy={y} r={7} class="se-selring" />}
      {p.role !== 'nc' && <rect x={x - 3} y={y - 3} width={6} height={6} class={'se-pin' + (bad ? ' bad' : warn ? ' warn' : '')} />}
    </g>;
  };
  const selBox = selG ? graphicBox(selG) : selPin ? (() => { const pl = L.pins[sel!.i]; return pl ? [Math.min(pl.at[0], pl.end[0]) - 4, Math.min(pl.at[1], pl.end[1]) - 4, Math.max(pl.at[0], pl.end[0]) + 4, Math.max(pl.at[1], pl.end[1]) + 4] : null; })() : null;
  const draftEl = draft && (() => {
    const [a, b] = [draft.a.map(v => v * G), draft.b.map(v => v * G)];
    if (draft.pts) return <polyline class="se-draft" points={[...draft.pts.map(q => q.map(v => v * G).join(',')), b.join(',')].join(' ')} />;
    if (tool === 'line') return <line class="se-draft" x1={a[0]} y1={a[1]} x2={b[0]} y2={b[1]} />;
    if (tool === 'rect') return <rect class="se-draft" x={Math.min(a[0], b[0])} y={Math.min(a[1], b[1])} width={Math.abs(b[0] - a[0])} height={Math.abs(b[1] - a[1])} />;
    const r = Math.hypot(b[0] - a[0], b[1] - a[1]);
    return <circle class="se-draft" cx={a[0]} cy={a[1]} r={r} />;
  })();
  const title = target.kind === 'bspart' ? `Symbol of ${target.bspart?.identity?.mpn || 'part'}` : target.kind === 'pins' ? `Symbol for ${target.mpn || 'the new part'}` : target.symbol ? `Edit symbol ${target.symbol.id}` : 'New symbol';
  const saveLabel = target.kind === 'pins' ? 'Use in part' : target.kind === 'bspart' ? (target.onSave ? 'Save to part' : 'Save part to My parts') : (target.onSave ? 'Save' : 'Save to My parts');

  return (
    <div class="backdrop" onMouseDown={e => { if (e.target === e.currentTarget) requestClose(); }}>
      <style>{SYMED_STYLE}</style>
      <div class="dlg symed" role="dialog" aria-modal="true" aria-label={tr("Symbol editor")} tabIndex={-1} ref={dlgRef}>
        <div class="dlg-h">
          <h2>{title}</h2>
          <label class="se-idf"><span>Id</span><input class="input" value={idText ?? sym.id} onInput={e => { const v = (e.currentTarget as HTMLInputElement).value; setIdText(v); setSym({ ...sym, id: slugId(v) }, false); }} onBlur={() => setIdText(null)} /></label>
          <label class="se-idf"><span>{tr("Title")}</span><input class="input" value={sym.title || ''} onInput={e => setSym({ ...sym, title: (e.currentTarget as HTMLInputElement).value }, false)} /></label>
          <span class="pill">{uiText("Pins") + " "}<b>{sym.pins.length}</b></span>
          <span class={'pill'}><i class={audit.errors.length ? (tried ? 'err' : 'off') : audit.warnings.length ? 'off' : ''} />{audit.errors.length ? (tried ? uiText("{1} error{2}", audit.errors.length, audit.errors.length > 1 ? 's' : '') : uiText("{1} to do", audit.errors.length)) : audit.warnings.length ? uiText("{1} warning{2}", audit.warnings.length, audit.warnings.length > 1 ? 's' : '') : uiText("Audit clean")}</span>
          <span class="x">Esc closes · Ctrl+Z undo · wheel zoom · right-drag pan</span>
        </div>
        <div class="se-body">
          <div class="se-tools" role="toolbar" aria-label={tr("Symbol tools")}>
            {TOOLS.map(t => <button key={t.id} class={'se-tool' + (tool === t.id ? ' on' : '')} title={`${t.label} (${t.key})`} onClick={() => { setTool(t.id); setDraft(null); }}><span>{t.label}</span><kbd>{t.key}</kbd></button>)}
            <hr />
            <button class="se-tool" onClick={genIcBox} title={tr("Lay the pins out as an IC box: supplies on top, grounds at the bottom, outputs right, inputs left")}><span>{tr("IC box")}</span></button>
            <button class="se-tool" onClick={() => { setSym({ ...sym, body: fitBody(sym) }); }} title={tr("Shrink / grow the body to the pins")}><span>{tr("Fit body")}</span></button>
            <button class="se-tool" onClick={() => fitView()} title={tr("Zoom to the symbol (F)")}><span>{tr("Zoom fit")}</span><kbd>F</kbd></button>
            <button class="se-tool" disabled={!sel} onClick={del} title={tr("Delete the selection (Del)")}><span>{tr("Delete")}</span><kbd>Del</kbd></button>
            <button class="se-tool" disabled={!hist.current.undo.length} onClick={undo} title={tr("Undo (Ctrl+Z)")}><span>{tr("Undo")}</span></button>
            <button class="se-tool" disabled={!hist.current.redo.length} onClick={redo} title={tr("Redo (Ctrl+Y, Ctrl+Shift+Z)")}><span>{tr("Redo")}</span></button>
          </div>
          <div class="se-canvas" ref={wrapRef}>
            <svg ref={svgRef} viewBox={`${vb.x} ${vb.y} ${vb.w} ${vb.h}`} width={size.w} height={size.h}
              onPointerDown={e => onDown(e as any)} onPointerMove={e => onMove(e as any)} onPointerUp={onUp} onContextMenu={e => e.preventDefault()}
              onDblClick={() => { if (draft?.pts) finishPolyline(); }} class={'tool-' + tool}>
              <defs><pattern id="se-grid" width={G * gridStep} height={G * gridStep} patternUnits="userSpaceOnUse"><circle cx={0} cy={0} r={1.4 / view.z} class="se-dot" /></pattern></defs>
              <rect x={vb.x} y={vb.y} width={vb.w} height={vb.h} fill="url(#se-grid)" />
              <path d={`M${vb.x} 0H${vb.x + vb.w}M0 ${vb.y}V${vb.y + vb.h}`} class="se-axis" />
              <rect x={Math.min(bx0, bx1)} y={Math.min(by0, by1)} width={Math.abs(bx1 - bx0)} height={Math.abs(by1 - by0)} class="se-bodybox" />
              <g class="se-sym" fill="none" stroke="currentColor" stroke-linecap="square" stroke-linejoin="miter" dangerouslySetInnerHTML={{ __html: markup }} />
              {(sym.graphics || []).map((g, i) => probs.graphics.has(i) ? (() => { const b = graphicBox(g); return b ? <rect key={'gw' + i} x={b[0] - 3} y={b[1] - 3} width={b[2] - b[0] + 6} height={b[3] - b[1] + 6} class="se-warnbox" /> : null; })() : null)}
              {sym.pins.map(pinMark)}
              {selBox && <rect x={selBox[0] - 2} y={selBox[1] - 2} width={selBox[2] - selBox[0] + 4} height={selBox[3] - selBox[1] + 4} class="se-selbox" />}
              {draftEl}
            </svg>
            {status && <div class="se-status" role="status">{status}</div>}
          </div>
          <div class="se-side">
            <div class="card"><h5>{uiText("Start from") + " "}<span>{uiText("or IC box from the pins")}</span></h5>
              <div class="se-row se-start">
                <input class="input" list="se-syms" placeholder={tr("Copy a symbol: type to search")} aria-label={tr("Start from a library symbol")}
                  onInput={e => { const el = e.currentTarget as HTMLInputElement; if (pickable(el.value)) { fromList(el.value); el.value = ''; } }}
                  onKeyDown={e => { if (e.key === 'Enter') { const el = e.currentTarget as HTMLInputElement; fromList(el.value); el.value = ''; } }} />
                <datalist id="se-syms">
                  {kicad.map(k => <option key={'k' + k.name} value={`kicad: ${k.name}`} />)}
                  {registeredSymbols().map(s => <option key={s.id} value={s.id}>{s.name && s.name !== s.id ? s.name : ''}</option>)}
                </datalist>
                <button class="btn2 sm" onClick={importKicad} title={tr("Read a KiCad symbol library and start from one of its symbols")}>{tr("Import .kicad_sym…")}</button>
              </div>
            </div>
            <div class="card"><h5>{selPin ? uiText("Pin {1}", selPin.number) : selG ? uiText("Graphic · {1}", selG.kind) : uiText("Body")} <span>{selPin || selG ? uiText("selected") : uiText("grid units")}</span></h5>
              <div class="se-props">
                {selPin && sel?.kind === 'pin' && <>
                  <TextIn label={uiText("Name")} value={selPin.name} onChange={v => updPin(sel.i, { name: v })} />
                  <TextIn label={tr("Number")} value={selPin.number} onChange={v => updPin(sel.i, { number: v.trim() })} />
                  <NumIn label="X" value={selPin.at[0]} onChange={v => updPin(sel.i, { at: [Math.round(v), selPin.at[1]] })} />
                  <NumIn label="Y" value={selPin.at[1]} onChange={v => updPin(sel.i, { at: [selPin.at[0], Math.round(v)] })} />
                  <label class="se-f"><span>{uiText("Side")}</span><select class="input" value={selPin.side} onChange={e => updPin(sel.i, { side: (e.currentTarget as HTMLSelectElement).value as PinSide })}>{SIDES.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label>
                  <label class="se-f"><span>{tr("Role")}</span><select class="input" value={selPin.role || 'unspecified'} onChange={e => updPin(sel.i, { role: (e.currentTarget as HTMLSelectElement).value as any })}>{PIN_ROLES.map(r => <option key={r} value={r}>{r.replace('_', ' ')}</option>)}</select></label>
                  <label class="se-f"><span>{tr("Shape")}</span><select class="input" value={selPin.shape || 'line'} onChange={e => updPin(sel.i, { shape: (e.currentTarget as HTMLSelectElement).value as any })}>{PIN_SHAPES.map(r => <option key={r} value={r}>{r.replace('_', ' ')}</option>)}</select></label>
                  <NumIn label={tr("Length")} value={selPin.length} step={0.5} onChange={v => updPin(sel.i, { length: Math.max(0, v) })} />
                </>}
                {selG && sel?.kind === 'g' && <>
                  {'at' in selG && <><NumIn label="X" step={0.1} value={(selG as any).at[0]} onChange={v => updG(sel.i, { at: [v, (selG as any).at[1]] } as any)} /><NumIn label="Y" step={0.1} value={(selG as any).at[1]} onChange={v => updG(sel.i, { at: [(selG as any).at[0], v] } as any)} /></>}
                  {'to' in selG && <><NumIn label={uiText("To X")} step={0.1} value={(selG as any).to[0]} onChange={v => updG(sel.i, { to: [v, (selG as any).to[1]] } as any)} /><NumIn label="To Y" step={0.1} value={(selG as any).to[1]} onChange={v => updG(sel.i, { to: [(selG as any).to[0], v] } as any)} /></>}
                  {'r' in selG && <NumIn label={tr("Radius")} step={0.1} value={(selG as any).r} onChange={v => updG(sel.i, { r: Math.max(0.05, v) } as any)} />}
                  {selG.kind === 'arc' && <><NumIn label={tr("Start °")} value={selG.start} step={15} onChange={v => updG(sel.i, { start: v } as any)} /><NumIn label={tr("End °")} value={selG.end} step={15} onChange={v => updG(sel.i, { end: v } as any)} /></>}
                  {selG.kind === 'text' && <><TextIn label={tr("Text")} value={selG.text} onChange={v => updG(sel.i, { text: v } as any)} /><NumIn label={tr("Size")} step={0.1} value={selG.size ?? 0.5} onChange={v => updG(sel.i, { size: Math.max(0.2, v) } as any)} /></>}
                  {selG.kind === 'polyline' && <label class="se-f se-check"><input type="checkbox" checked={!!selG.closed} onChange={e => updG(sel.i, { closed: (e.currentTarget as HTMLInputElement).checked } as any)} /><span>{tr("Closed")}</span></label>}
                  {selG.kind !== 'text' && <NumIn label={tr("Width px")} step={0.5} value={(selG as any).width ?? 2} onChange={v => updG(sel.i, { width: Math.max(0.5, Math.min(4, v)) } as any)} />}
                </>}
                {!sel && <>
                  {(['x0', 'y0', 'x1', 'y1'] as const).map((k, j) => <NumIn key={k} label={k} step={0.5} value={sym.body[j]} onChange={v => { const b = sym.body.slice() as [number, number, number, number]; b[j] = v; setSym({ ...sym, body: b }); }} />)}
                  <TextIn label={uiText("Name")} value={sym.name} placeholder={tr("shown in the library")} onChange={v => setSym({ ...sym, name: v }, false)} />
                  <label class="se-f"><span>{tr("Pin names")}</span><select class="input" value={sym.pinNames || 'inside'} onChange={e => setSym({ ...sym, pinNames: (e.currentTarget as HTMLSelectElement).value as any })}><option value="inside">{tr("Inside")}</option><option value="hidden">{tr("Hidden")}</option></select></label>
                  <label class="se-f"><span>{tr("Pin numbers")}</span><select class="input" value={sym.pinNumbers || 'outside'} onChange={e => setSym({ ...sym, pinNumbers: (e.currentTarget as HTMLSelectElement).value as any })}><option value="outside">{tr("Outside")}</option><option value="hidden">{tr("Hidden")}</option></select></label>
                </>}
              </div>
            </div>
            <div class="card"><h5>Audit <span>{uiText("live")}</span></h5>
              <ul class="se-audit">
                {!audit.errors.length && !audit.warnings.length && <li class="ok">{tr("No drawing outside the body, no overlapping names, every pin on the grid.")}</li>}
                {audit.errors.map((m, i) => <li key={'e' + i} class={tried ? 'e' : 'todo'}>{m}</li>)}
                {audit.warnings.map((m, i) => <li key={'w' + i} class="w">{m}</li>)}
              </ul>
            </div>
            <div class="card"><h5>{tr("Orientations")} <span>{tr("as placed on the schematic")}</span></h5><OrientPreview sym={sym} /></div>
            <div class="card"><h5>{uiText("Pin list") + " "}<span>{uiText("number name function · one per line")}</span></h5>
              <textarea class="input se-list" value={listText} spellcheck={false} onInput={e => setListText((e.currentTarget as HTMLTextAreaElement).value)} aria-label={tr("Pin list")} />
              <div class="se-row"><button class="btn2 sm" onClick={placeFromList}>{tr("Auto-place pins")}</button><span>{uiText("\"VIN:t\" forces a side")}</span></div>
            </div>
          </div>
        </div>
        <div class="dlg-f">
          <span class="se-hint">{tool === 'pin' ? uiText("Click a grid point outside the body to add a pin. Its side follows the body.") : tool === 'polyline' ? uiText("Click points. Double-click or Enter finishes.") : tool === 'select' ? 'Click to select, drag to move (Alt: fine steps). Pins snap to whole grid units.' : 'Drag to draw (Alt: fine steps). Symbols are outline only.'}</span>
          <span class="grow" />
          <button class="btn2" onClick={onClose}>{tr("Cancel")}</button>
          <button class="btn2" onClick={() => doSave('download')} disabled={!canSave}>{tr("Download .bssym")}</button>
          {target.kind !== 'pins' && target.onSave && <button class="btn2" onClick={() => doSave('library')} disabled={!canSave}>{tr("Save to My parts")}</button>}
          <button class="btn2 pri" onClick={() => doSave('target')} title={canSave ? '' : audit.errors[0]}>{saveLabel}</button>
        </div>
      </div>
    </div>
  );
}

/** Open the symbol editor as a modal over the app. Returns a function that closes it. */
export function openSymbolEditor(target: SymbolEditorTarget): () => void {
  const host = document.createElement('div');
  host.className = 'bs-symbol-editor-host';
  document.body.appendChild(host);
  let closed = false;
  const before = document.activeElement;
  const close = () => { if (closed) return; closed = true; render(null, host); host.remove(); focusBack(before); };
  render(<SymbolEditor target={target} onClose={close} />, host);
  return close;
}
