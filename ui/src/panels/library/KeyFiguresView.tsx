import { uiText, tr } from '@/locales/language';
// "Key figures" of a vendor model: the characteristics that matter for its kind (gain-bandwidth and slew rate of an op-amp,
// Rds(on) of a MOSFET, dropout of a regulator), each with its unit and a mark for where the number comes from. Used in the
// Inspector (a placed part), the model dialog (the picked model) and, as a card, on library rows.
import { LEGEND, summaryLine, type KeyFigure, type Source } from './keyfigures';
import { useFigures, measureNow, descOfModel, descOfPart, type Desc } from './figureStore';
import { useEffect, useState } from 'preact/hooks';
import { isDesktop } from '@/agent/desktop';
import type { Model } from './catalog';

const MARK: Record<Source, string> = { bench: 'bench', measured: 'measured', fit: 'fit', card: 'card', datasheet: 'sheet' };
const READ_TEXT = { fetched: 'read from the maker PDF', audit: 'read from the maker PDF in the model audit', remembered: 'typical value from memory of the datasheet, not re-read' } as const;

function Row({ f }: { f: KeyFigure }) {
  const sheetTip = f.sheet ? `Datasheet: ${f.sheet.doc} (${READ_TEXT[f.sheet.read]})${f.sheet.cond ? '. ' + f.sheet.cond : ''}` : '';
  return (
    <div class="kf-row" data-kf-row={f.id}>
      <div class="kf-l" title={f.label}>{f.label}</div>
      <div class="kf-v" data-source={f.source}><span class="kf-n">{f.text}</span><i class={'kf-s ' + f.source} title={LEGEND[f.source]}>{MARK[f.source]}</i></div>
      {(f.cond || f.sheet) && (
        <div class="kf-c">
          {f.cond && <span class="kf-cond">{f.cond}</span>}
          {f.sheet && <span class="kf-sheet" title={sheetTip}>{tr("datasheet")} {f.sheet.label ? f.sheet.label + ' ' : ''}{f.sheet.text}{f.sheet.cond && <span class="kf-sc">({f.sheet.cond})</span>}</span>}
        </div>
      )}
    </div>
  );
}

/** The section body for a model descriptor. `auto`: start the bench when the catalog has no stored result (desktop app). */
export function KeyFiguresBody({ d, auto = true, hover = false, limit }: { d: Desc | null; auto?: boolean; hover?: boolean; limit?: number }) {
  const st = useFigures(d);
  const [more, setMore] = useState(false);
  useEffect(() => { if (auto && d && st.phase !== 'loading' && st.canMeasure && !st.measuring && !st.failure) void measureNow(d); }, [auto, d?.id, st.phase, st.canMeasure, st.measuring, st.failure]);
  if (!d) return <div class="insp-note kf-none">{tr("No key figures for this part.")}</div>;
  if (st.phase === 'loading') return <div class="insp-note kf-none" data-kf-state="loading">{tr("Loading the figures…")}</div>;
  const set = st.set;
  return (
    <div class="kf" data-kf data-kf-kind={d.kind} data-kf-id={d.id}>
      {st.encrypted && <div class="insp-note kf-enc" data-kf-enc>This model is encrypted. It runs only in the vendor’s simulator (PSpice for TI), so BetterSPICE cannot measure it. {set?.figures.length ? uiText("The figures below are from the maker’s datasheet.") : uiText("No datasheet figures are stored for this part.")}</div>}
      {st.measuring && <div class="insp-note kf-meas" data-kf-state="measuring" role="status">{tr("Measuring on the vendor model… this runs once and is kept.")}</div>}
      {st.failure && <div class="insp-note bad kf-fail" data-kf-state="failed">{st.failure}</div>}
      {!hover && !st.measuring && !st.failure && !st.encrypted && st.canMeasure && !auto && d.id && <button class="linkbtn" data-kf-measure onClick={() => void measureNow(d)}>{tr("Measure this model now")}</button>}
      {!st.stored && !st.canMeasure && !st.encrypted && !st.measuring && !isDesktop() && (!set || set.noModelFigures) && <div class="insp-note kf-web" data-kf-state="web">{uiText("No stored result for this model. Measuring it needs the BetterSPICE desktop app.")}</div>}
      {set && set.figures.length > 0 && (
        <>
          <div class="kf-rows">{(hover ? set.figures.slice(0, 9) : limit && !more ? set.figures.slice(0, limit) : set.figures).map(f => <Row key={f.id} f={f} />)}</div>
          {!hover && limit && set.figures.length > limit && <button class="linkbtn kf-more" aria-expanded={more} onClick={() => setMore(!more)}>{more ? uiText("Fewer figures") : uiText("All {1} figures", set.figures.length)}</button>}
          {!hover && <div class="kf-foot">
            {set.sheet && <span>{tr("Datasheet:")} {set.sheet.doc}.</span>}
            {set.notMeasured.length > 0 && <span> {tr("The bench does not measure:")} {set.notMeasured.join(', ')}.</span>}
          </div>}
        </>
      )}
      {(!set || set.figures.length === 0) && !st.measuring && !st.failure && !st.encrypted && st.phase === 'none' && !st.canMeasure && isDesktop() && <div class="insp-note kf-none">{tr("The catalog has no figures for this model. The key-figure bench found nothing to measure on it (a switching regulator, a controller or a gate-level block, for example).")}</div>}
    </div>
  );
}

/** For a placed part. */
export function PartKeyFigures({ part }: { part: { type: string; variant?: string; p?: Record<string, unknown> } }) {
  const [d, setD] = useState<Desc | null | undefined>(undefined);
  const key = `${part.type}|${part.variant ?? ''}|${String(part.p?.modelId ?? '')}|${String(part.p?.model ?? '')}`;
  useEffect(() => { let live = true; setD(undefined); void descOfPart(part).then(x => { if (live) setD(x); }); return () => { live = false; }; }, [key]);
  if (d === undefined) return <div class="insp-note kf-none" data-kf-state="loading">{tr("Loading the figures…")}</div>;
  return <KeyFiguresBody d={d} limit={8} />;
}

/** For a catalog model (the model dialog's preview). */
export function ModelKeyFigures({ m }: { m: Model }) {
  return <KeyFiguresBody d={descOfModel(m)} />;
}

/** One-line text of a model's first figures, for a tooltip (loads the kind's stored results). */
export async function modelSummary(m: Model): Promise<string> {
  const d = descOfModel(m);
  if (!d) return '';
  const { figuresFor } = await import('./figureStore');
  const st = await figuresFor(d);
  return summaryLine(st.set, 5);
}

/** The card shown beside a library row after the pointer rests on it. */
export function ModelHoverCard({ m, x, y }: { m: Model; x: number; y: number }) {
  const left = Math.min(x, window.innerWidth - 340), top = Math.max(8, Math.min(y, window.innerHeight - 320));
  return (
    <div class="kf-card" style={{ left: `${left}px`, top: `${top}px` }} data-kf-card role="tooltip">
      <h4>{m.mpn}</h4>
      <KeyFiguresBody d={descOfModel(m)} auto={false} hover />
    </div>
  );
}
