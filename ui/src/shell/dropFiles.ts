import { uiText } from '@/locales/language';
// Files dropped on the window (desktop and browser): circuits open in a new tab, parts and symbols go to My parts,
// KiCad / EasyEDA Pro / LTspice / Multisim files and SPICE netlists are imported (the same flow as File > Import). The window keeps HTML5 drag and drop
// (tauri.conf.json dragDropEnabled: false) so library drags onto the canvas keep working; a dropped file therefore
// arrives without its path and opens as an unsaved copy.
import { openDoc } from './adapters';
import { logActivity, plainFileError, showToast, whileBusy } from '@/state/ui';
import * as C from '@/state/circuit';

const IMPORTS = /\.(kicad_sch|kicad_pro|schdoc|prjpcb|zip|epro2?|eprj2?|asc|ms1[0-4]|cir|net|sp|spi|spice|ckt|cki)$/i;

export function acceptsFiles(e: DragEvent): boolean {
  return !!e.dataTransfer?.types.includes('Files');
}

export async function openDroppedFiles(files: File[]) {
  for (const f of files) {
    try {
      if (/\.(bsc|json)$/i.test(f.name)) {
        const text = await f.text();
        const j = C.parseDocJson(text);
        // a file of many megabytes takes seconds to open: a busy note with a spinner (HX4-16)
        const open = () => openDoc(j, f.name, { newTab: true });
        const ok = text.length >= 1_500_000 ? await whileBusy(`Opening ${f.name} (${(text.length / 1e6).toFixed(1)} MB)…`, open) : open();
        if (!ok) throw new Error('not a BetterSPICE circuit. See Diagnostics');
        // a dropped file arrives without its folder, so a sheet kept in a file of its own cannot be found (D42)
        if (Array.isArray(j?.sheets) && j.sheets.some((x: { file?: unknown; doc?: unknown }) => x && x.file && !x.doc)) showToast(uiText("{1} uses sheet files, which a drop cannot find. Open it with File > Open to keep them.", f.name), 7000, { kind: 'warn' });
        logActivity('user', `Opened ${f.name} (dropped)`);
      } else if (/\.(bspart|bssym)$/i.test(f.name)) {
        const L = await import('@/editor/userlib');
        const j = JSON.parse(await f.text());
        const it = /\.bssym$/i.test(f.name) ? await L.saveUserSymbol(j) : await L.saveUserPart(j);
        showToast(uiText("Added {1} to My parts", it.name), 2400, { kind: 'ok' });
      } else if (IMPORTS.test(f.name)) {
        const { importFile } = await import('@/import/index');
        // the same flow as File > Import: one import at a time, the report kept for File > Import report…
        const { finishImport, importing } = await import('@/panels/import/importer');
        if (importing.peek()) { showToast(uiText("Still importing {1}…", importing.peek())); continue; }
        importing.value = f.name;
        try { finishImport(f.name, await importFile(f), ' (dropped)'); } finally { importing.value = null; }
      } else {
        showToast(`${f.name}: BetterSPICE opens .bsc circuits, .bspart / .bssym parts, KiCad / EasyEDA Pro / LTspice (.asc) / Altium (.SchDoc, .PrjPcb) / Multisim (.ms14) files and SPICE netlists (.cir, .net, .sp).`, 5000, { kind: 'warn' });
      }
    } catch (e) {
      showToast(uiText("Could not open {1}: {2}", f.name, plainFileError(e)), 6000, { kind: 'error' });
    }
  }
}
