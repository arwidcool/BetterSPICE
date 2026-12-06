import { tr } from '@/locales/language';
// The start-up kick offer over the schematic (state/liveKick.ts): once per circuit, when the live view sat still in a
// circuit that could oscillate. The same choices as Simulate's offer in the Analysis view (KickNotice.tsx).
import { liveKickOffer, acceptLiveKick, alwaysLiveKick, dismissLiveKick } from '@/state/liveKick';

export function LiveKickNotice() {
  const o = liveKickOffer.value;
  if (!o) return null;
  return (
    <div class="lq-banner lk-banner" role="status" aria-live="polite" data-testid="live-kick-offer">
      <b>{o.words}</b>
      <span>{tr("The live view sits still, so this oscillator waits for noise. Kick it puts a few microvolts on one input, as noise would start the real circuit.")}</span>
      <button class="mini-btn pri" data-testid="live-kick-it" onClick={acceptLiveKick}>{tr("Kick it")}</button>
      <button class="mini-btn" data-testid="live-kick-always" onClick={alwaysLiveKick}>{tr("Always kick oscillators")}</button>
      <button class="mini-btn" onClick={dismissLiveKick}>{tr("Not now")}</button>
    </div>
  );
}
