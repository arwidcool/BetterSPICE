// The banner over the schematic when the live view does not run the circuit exactly at the set timebase: it falls
// behind (any quality), or keeps the timebase with reduced accuracy (Live quality Balanced or Fast). Owner rule
// (2026-11-09): any trade of accuracy for speed must be very clear, and Exact is the default.
import { eng } from './format';
import { liveState, qualityName } from './Timebase';
import { setLiveQuality } from '@/state/sim';
import { edgeBound, runSpeedLong, runSpeedShort, stepClause } from './liveSpeed';
import { hotkeyParen } from './commands';

const hz = (v: number) => eng(v, 'Hz', 3);

export function LiveQualityBanner() {
  const s = liveState();
  if (s.reduced) {
    const what: string[] = [];
    const edge = edgeBound(s), sc = stepClause(s, qualityName(s.q));
    if (sc) what.push(sc);
    if (s.held.list.length) {
      const names = s.held.list.map(x => `${x.id} ${hz(x.freq)}`).join(', ');
      what.push(`${names} held at ${s.held.list.length === 1 ? 'its' : 'their'} average`);
    }
    // edge-bound with nothing held: the live step cannot be coarser than the edges, so nothing is drawn less exactly
    const inexact = !edge || s.held.list.length > 0;
    return (
      <div class="lq-banner" role="status" aria-live="polite" data-testid="live-quality-banner">
        <b title={`Runs at ${runSpeedLong(s.rate, s.sp)}.${s.held.list.length ? ` Sine sources above ${hz(s.held.above)} are held at their average.` : ''}`}>{edge && !s.held.list.length ? runSpeedShort(s.rate, s.sp) : 'Reduced accuracy'} · {qualityName(s.q)}</b>
        <span>{what.map(w => w.charAt(0).toUpperCase() + w.slice(1)).join('. ')}.{inexact ? ` Edges drawn rougher${s.behind && !edge ? `, ${runSpeedShort(s.rate, s.sp)}` : ''}. Simulate${hotkeyParen('sim.simulate')} is exact.` : ''}</span>
        <button class="mini-btn" onClick={() => setLiveQuality('exact')}>Back to Exact</button>
      </div>
    );
  }
  if (s.behind) {
    return (
      <div class="lq-banner" role="status" aria-live="polite" data-testid="live-quality-banner">
        <b title={`Runs at ${runSpeedLong(s.rate, s.sp)}.`}>{runSpeedShort(s.rate, s.sp)}</b>
        <span>Too many steps for this computer{s.q === 'exact' ? '. Balanced or Fast keep up, less exact.' : `, even on ${qualityName(s.q)}.`}</span>
        {s.q === 'exact' && <><button class="mini-btn" onClick={() => setLiveQuality('balanced')} title="Raise the live step above the circuit's own: edges and ringing drawn coarser">Balanced</button>
          <button class="mini-btn" onClick={() => setLiveQuality('fast')} title="Also hold sine sources too fast for the timebase at their average">Fast</button></>}
      </div>
    );
  }
  return null;
}
