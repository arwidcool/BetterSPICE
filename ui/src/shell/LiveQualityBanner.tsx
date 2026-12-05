// The banner over the schematic when the live view does not run the circuit exactly at the set timebase: it falls
// behind (any quality), or keeps the timebase with reduced accuracy (Live quality Balanced or Fast). Owner rule
// (2026-11-09): any trade of accuracy for speed must be very clear, and Exact is the default.
import { eng } from './format';
import { liveState, qualityName } from './Timebase';
import { setLiveQuality } from '@/state/sim';
import { runSpeedLong } from './liveSpeed';
import { hotkeyParen } from './commands';

const hz = (v: number) => eng(v, 'Hz', 3);

export function LiveQualityBanner() {
  const s = liveState();
  if (s.reduced) {
    const what: string[] = [];
    if (s.raised) what.push(`live step ${eng(s.d, 's', 3)} instead of the circuit's ${eng(s.b, 's', 3)}`);
    if (s.held.list.length) {
      const names = s.held.list.map(x => `${x.id} ${hz(x.freq)}`).join(', ');
      what.push(`${names} held at ${s.held.list.length === 1 ? 'its' : 'their'} average (sine sources above ${hz(s.held.above)} at ${eng(s.sp, 's', 3)}/s)`);
    }
    return (
      <div class="lq-banner" role="status" aria-live="polite" data-testid="live-quality-banner">
        <b>Reduced accuracy · Live quality {qualityName(s.q)}</b>
        <span>{what.map(w => w.charAt(0).toUpperCase() + w.slice(1)).join('. ')}. Fast detail in the live view is not exact{s.behind ? `, and it still runs at ${runSpeedLong(s.rate, s.sp)}` : ''}. Simulate{hotkeyParen('sim.simulate')} always runs the full circuit.</span>
        <button class="mini-btn" onClick={() => setLiveQuality('exact')}>Back to Exact</button>
      </div>
    );
  }
  if (s.behind) {
    return (
      <div class="lq-banner" role="status" aria-live="polite" data-testid="live-quality-banner">
        <b>Slower than the timebase</b>
        <span>The live view runs at {runSpeedLong(s.rate, s.sp)}, not the full timebase: this circuit needs more steps a second than this computer can run{s.q === 'exact' ? '' : `, even with Live quality ${qualityName(s.q)}`}.{s.q === 'exact' ? ' To keep the timebase, choose a faster Live quality (reduced accuracy).' : ''}</span>
        {s.q === 'exact' && <><button class="mini-btn" onClick={() => setLiveQuality('balanced')} title="Raise the live step above the circuit's own: edges and ringing drawn coarser">Balanced</button>
          <button class="mini-btn" onClick={() => setLiveQuality('fast')} title="Also hold sine sources too fast for the timebase at their average">Fast</button></>}
      </div>
    );
  }
  return null;
}
