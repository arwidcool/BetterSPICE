import { uiText, tr } from '@/locales/language';
// File -> Export image: SVG or PNG of the schematic, light / dark / current theme, with or without live colours.
import { useEffect, useMemo, useState } from 'preact/hooks';
import { closeDialog, showToast, logActivity } from '@/state/ui';
import { exportSvg, exportPng, pngScaleUsed, type ExportOptions } from '@/editor';
import { downloadText, saveUserFile } from '@/shell/files';
import { doc } from '@/shell/adapters';
import * as C from '@/state/circuit';
import * as D from '@/agent/desktop';

type Fmt = 'svg' | 'png';


function Seg<T extends string>({ value, options, onChange, label }: { value: T; options: [T, string][]; onChange: (v: T) => void; label: string }) {
  return (
    <div class="seg" role="group" aria-label={label}>
      {options.map(([v, l]) => <button key={v} aria-pressed={value === v} onClick={() => onChange(v)}>{l}</button>)}
    </div>
  );
}

/** Nothing drawn on the sheet. Sheets, labels, flags, ports and buses count: a top level of sheet boxes joined by labels
 *  was refused as empty ("Nothing to export") while the preview showed it. */
function isEmpty(d: ReturnType<typeof doc.peek>): boolean {
  return ![d.parts, d.wires, d.labels, d.graphics, d.sheets, d.power, d.globals, d.ports, d.buses].some(l => Array.isArray(l) && l.length > 0);
}

export function ExportImage() {
  const [fmt, setFmt] = useState<Fmt>('svg');
  const [theme, setTheme] = useState<'light' | 'dark' | 'current'>('light');
  const [live, setLive] = useState<'on' | 'off'>('off');
  const [bg, setBg] = useState<'theme' | 'transparent'>('theme');
  const [scale, setScale] = useState<'1' | '2' | '4'>('2');
  const [diag, setDiag] = useState<'off' | 'on'>('off');
  const opts: ExportOptions = { theme, live: live === 'on', background: bg, diagnostics: diag === 'on' };
  const [svg, setSvg] = useState('');
  const [err, setErr] = useState('');
  useEffect(() => { try { setSvg(exportSvg(opts)); setErr(''); } catch (e) { setErr((e as Error).message); setSvg(''); } }, [theme, live, bg, diag]);
  const previewUrl = useMemo(() => (svg ? URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' })) : ''), [svg]);
  useEffect(() => () => { if (previewUrl) URL.revokeObjectURL(previewUrl); }, [previewUrl]);
  const base = C.exportBase();

  const save = async () => {
    const d0 = doc.peek();
    if (isEmpty(d0)) { showToast(uiText("Nothing to export: the sheet is empty.")); return; }
    try {
      if (fmt === 'svg') {
        const name = base + '.svg';
        if (D.isDesktop()) { const p = await D.saveFile(svg, null, name, [{ name: 'SVG image', extensions: ['svg'] }]); if (!p) return; }
        else downloadText(name, svg, 'image/svg+xml');
        showToast(uiText("Exported {1}", name)); logActivity('user', `Exported ${name}`);
      } else {
        const name = `${base}@${scale}x.png`;
        if (!(await saveUserFile(name, await exportPng(Number(scale), opts), { name: 'PNG image', extensions: ['png'] }))) return;
        showToast(pngScaleUsed() < Number(scale) ? `Exported ${name} at ${pngScaleUsed()}× (the sheet is too large for ${scale}× as one PNG)` : uiText("Exported {1}", name), pngScaleUsed() < Number(scale) ? 6000 : 2400); logActivity('user', `Exported ${name}`);
      }
      closeDialog();
    } catch (e) { showToast(uiText("Export failed: {1}", (e as Error).message)); }
  };

  /** The picture as a PNG on the clipboard (the usual way into a chat or a slide), at the chosen resolution. */
  const copy = async () => {
    const d0 = doc.peek();
    if (isEmpty(d0)) { showToast(uiText("Nothing to copy: the sheet is empty.")); return; }
    try {
      if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) throw new Error('this window has no image clipboard');
      const png = await exportPng(Number(scale), opts);
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
      showToast(`Copied the schematic as a PNG (${pngScaleUsed()}×)`); logActivity('user', 'Copied the schematic image');
    } catch (e) { showToast(uiText("Copy failed: {1}. Use Export PNG instead.", (e as Error).message)); }
  };

  return (
    <div class="backdrop" onMouseDown={e => { if (e.target === e.currentTarget) closeDialog(); }}>
      <div class="dlg expimg" role="dialog" aria-label={tr("Export image")}>
        <div class="dlg-h"><h2>{tr("Export image")}</h2><span class="x">{uiText("Esc to close")}</span></div>
        <div class="exp-b">
          <div class="exp-opts">
            <label class="exp-row"><span>{tr("Format")}</span><Seg label={tr("Format")} value={fmt} onChange={setFmt} options={[['svg', 'SVG'], ['png', 'PNG']]} /></label>
            <label class="exp-row"><span>{tr("Colours")}</span><Seg label={tr("Theme")} value={theme} onChange={setTheme} options={[['light', 'Light (print)'], ['dark', 'Dark'], ['current', 'As on screen']]} /></label>
            <label class="exp-row"><span>{tr("Live voltage colours")}</span><Seg label={tr("Live colours")} value={live} onChange={setLive} options={[['off', 'Off'], ['on', 'On']]} /></label>
            <label class="exp-row"><span>{tr("Background")}</span><Seg label={tr("Background")} value={bg} onChange={setBg} options={[['theme', 'Filled'], ['transparent', 'Transparent']]} /></label>
            <label class="exp-row"><span>{tr("Diagnostic markers")}</span><Seg label={tr("Diagnostics")} value={diag} onChange={setDiag} options={[['off', 'Hide'], ['on', 'Show']]} /></label>
            {fmt === 'png' && <label class="exp-row"><span>{tr("Resolution")}</span><Seg label={tr("Scale")} value={scale} onChange={setScale} options={[['1', '1×'], ['2', '2×'], ['4', '4×']]} /></label>}
          </div>
          <div class={'exp-prev' + (theme === 'light' ? ' light' : '')}>
            {err ? <p class="badtxt">{tr("Preview failed:")} {err}</p> : previewUrl ? <img src={previewUrl} alt={tr("Export preview")} /> : <p class="muted">{tr("Rendering…")}</p>}
          </div>
        </div>
        <div class="dlg-f"><span>{tr("SVG stays sharp at any size. PNG is for chat and slides.")}</span><span class="grow" /><button class="btn2" onClick={closeDialog}>{tr("Cancel")}</button><button class="btn2" disabled={!!err} onClick={copy} title={tr("PNG on the clipboard, at the resolution set for PNG")}>{tr("Copy PNG")}</button><button class="btn2 pri" disabled={!!err} onClick={save}>{tr("Export")} {fmt.toUpperCase()}</button></div>
      </div>
    </div>
  );
}
