import { tr } from '@/locales/language';
// The start-up question after a run that ended without closing: reopen the unsaved circuits, or start fresh (the copies
// are kept for File > Recover unsaved circuits). Asked by state/autosave.ts, desktop and web alike.
import { crashAsk } from '@/state/crashAsk';
import { crashQuestion } from '@/state/crashCore';

export function CrashPrompt() {
  const a = crashAsk.value;
  if (!a) return null;
  const q = crashQuestion(a.titles, a.when);
  return (
    <div class="backdrop">
      <div class="dlg update crash-prompt" role="dialog" aria-label={q.title} data-testid="crash-prompt">
        <div class="dlg-h"><h2>{q.title}</h2></div>
        <div class="about-b">
          <p>{q.what}</p>
          <p class="muted">{q.choice}</p>
        </div>
        <div class="dlg-f">
          <span class="grow" />
          <button class="btn2" data-testid="crash-fresh" onClick={() => a.answer('fresh')}>{tr("Start fresh")}</button>
          <button class="btn2 pri" data-testid="crash-reopen" onClick={() => a.answer('reopen')}>{tr("Reopen")}</button>
        </div>
      </div>
    </div>
  );
}
