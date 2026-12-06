import { uiText, tr } from '@/locales/language';
// The start-up kick offer in the Analysis view (oscKickRun.ts): once per circuit, after a transient that sat balanced.
import { kickOffer, acceptKick, dismissKick, setAlwaysKick, kickNextRun } from './oscKickRun';
import { analysisKind, analysisResult, runCurrentAnalysis } from './state';
import { showToast } from '@/state/ui';

export function KickNotice() {
  const o = kickOffer.value;
  if (!o) return null;
  // the kicked run is a transient: it goes to the Transient tab (the offer stays on screen when another tab is picked)
  // an offer made without the kicked run (the first run was long) runs it now
  const kick = () => {
    const ran = !!o.result, r = acceptKick();
    analysisKind.value = 'tran';
    if (r) analysisResult.value = r;
    else if (!ran) { kickNextRun(); void runCurrentAnalysis(); }
  };
  const always = () => { setAlwaysKick(true); kick(); showToast(uiText("Oscillators that sit balanced get the kick from now on. Simulate > Always kick oscillators turns it off."), 6000); };
  return (
    <div class="an-notice" role="status" aria-live="polite" data-testid="kick-offer">
      {o.result
        ? <div><b>{o.words}{uiText(", so the oscillator would wait for noise.")}</b>{' '}
          <span class="dock-meta">{tr("A few microvolts on one input at t = 0 start it, as noise would in the real circuit. The run without the kick stays on screen until you choose.")}{o.growing ? " " + uiText("With the kick it starts slowly: the swing still grows at the stop time.") : ''}</span></div>
        : <div><b>{o.words}</b>{' '}
          <span class="dock-meta">{tr("Kick it runs the transient again with a few microvolts on one input at t = 0, as noise would start the real circuit. This run stays on screen until then.")}</span></div>}
      <div class="an-notice-btns">
        <button class="btn2 sm pri" data-testid="kick-it" onClick={kick}>{tr("Kick it")}</button>
        <button class="btn2 sm" data-testid="kick-always" onClick={always}>{tr("Always kick oscillators")}</button>
        <button class="btn2 sm" onClick={dismissKick}>{tr("Not now")}</button>
      </div>
    </div>
  );
}
