import { uiText } from '@/locales/language';
// "Move pins / edit symbol" of a placed part: the symbol it shows opens in the symbol editor as a symbol of its own
// (editor/symbols/fromBuiltin.ts); Save puts it into the circuit with one undo step (op part_symbol). The part keeps its
// place, orientation, model and parameters; only where its pins sit changes. Wires stay where they are, so a moved pin
// is wired again by hand. "Use the built-in symbol" undoes it.
import { doc, applyOps } from '@/state/circuit';
import { showToast } from '@/state/ui';
import { applyOp } from './docops';
import { partSymbolDraft, ownSymbolId } from './symbols/fromBuiltin';
import type { SymbolDoc } from './symbols/index';

/** Why the part's symbol cannot be edited, or null. */
export function partSymbolBlocker(partId: string): string | null {
  const part = doc.peek().parts.find(p => p.id === partId);
  if (!part) return `No part named ${partId}`;
  if (part.type === 'gnd' || part.type === 'wireseg' || part.type === 'label') return 'This element has no symbol to edit';
  return null;
}

function tryOps(ops: any[], summary: string): boolean {
  try { let d = doc.peek(); for (const o of ops) d = applyOp(d, o).doc; } catch (e) { showToast(e instanceof Error ? e.message : String(e), 6000, { kind: 'error' as any }); return false; }
  return applyOps(ops, 'user', { summary }) !== null;
}

/** Open the symbol editor on the part's symbol (a copy of its own); saving moves the part's pins. */
export async function editPartSymbol(partId: string) {
  const block = partSymbolBlocker(partId);
  if (block) { showToast(block, 4000); return; }
  const d = doc.peek();
  const part = d.parts.find(p => p.id === partId)!;
  const own = typeof (part as any).symbol === 'string' ? String((part as any).symbol) : '';
  const shared = !!own && d.parts.some(p => p.id !== partId && (p as any).symbol === own);
  const taken = new Set<string>([...Object.keys((d.symbols as object) || {}), ...d.parts.map(p => String((p as any).symbol || ''))]);
  // a part with a symbol of its own keeps that id; a shared or library symbol becomes a copy for this part
  const id = own && !shared && (d.symbols as any)?.[own] ? own : ownSymbolId(part.id, taken);
  const draft = partSymbolDraft(part as any, id);
  if (typeof draft === 'string') { showToast(draft, 6000); return; }
  const { openSymbolEditor } = await import('@/symbol-editor/index');
  openSymbolEditor({
    kind: 'bssym', symbol: draft.sym, partId,
    onSave: (sym: SymbolDoc) => {
      // the editor may rename the id; keep it unique in this circuit
      const s = sym.id !== id && taken.has(sym.id) ? { ...sym, id: ownSymbolId(part.id, taken) } : sym;
      const symPins = draft.symPins.filter(n => s.pins.some(p => p.number === n)).length === draft.symPins.length ? draft.symPins : undefined;
      if (tryOps([{ op: 'part_symbol', id: partId, symbol: s, symPins, base: draft.base }], `Symbol of ${partId}`)) showToast(uiText("{1}: pins moved. Wire the moved pins again where needed.", partId), 4000);
    },
  } as any);
}

/** Back to the built-in drawing (pins return to their built-in places around the part). */
export function resetPartSymbol(partId: string) {
  const part = doc.peek().parts.find(p => p.id === partId);
  if (!part || typeof (part as any).symbol !== 'string') return;
  if (tryOps([{ op: 'part_symbol', id: partId, symbol: null }], `Built-in symbol of ${partId}`)) showToast(uiText("{1} uses its built-in symbol again", partId), 3000);
}
