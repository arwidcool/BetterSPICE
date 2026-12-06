import { uiText, tr } from '@/locales/language';
// The notice after start-up when another program on this PC holds keys the app uses (heldKeys.ts): which commands
// cannot get their key, a button to Keyboard shortcuts, Don't show again (for that set of keys) and Close.
import { heldNotice, heldNoticeText, dismissHeldNotice } from './heldKeys';
import { openDialog, dialog, openMenu } from '@/state/ui';
import { pos, chooser } from '@/tutorial/store';

export function HeldKeysNotice() {
  const uses = heldNotice.value;
  // dialogs and menus stay on top: the notice waits while one is open (RV4-2: it covered What's new and the View menu)
  // and the first-start Welcome card / a tour: one thing at a time (UX-10 saw both stacked); the notice comes when the card is gone
  if (!uses || dialog.value !== null || openMenu.value !== null || pos.value || chooser.value) return null;
  return (
    <div class="held-note" role="status" aria-live="polite" data-testid="held-keys-notice">
      <div class="held-note-h"><b>{uses.length === 1 ? uiText("A key does not reach BetterSPICE") : uiText("Some keys do not reach BetterSPICE")}</b>
        <button class="mini-btn" aria-label={tr("Close the notice")} title={tr("Close")} onClick={() => dismissHeldNotice(false)}>×</button></div>
      <span>{heldNoticeText(uses)}</span>
      <div class="held-note-a">
        <button class="btn2 sm pri" onClick={() => { dismissHeldNotice(false); openDialog('shortcuts'); }}>{tr("Keyboard shortcuts")}</button>
        <button class="btn2 sm" title={tr("Not again for these keys (a key taken later is still announced)")} onClick={() => dismissHeldNotice(true)}>{tr("Don't show again")}</button>
      </div>
    </div>
  );
}
