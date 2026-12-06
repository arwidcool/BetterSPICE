import { tr } from '@/locales/language';
// The first-run note about the update check (privacy, docs/PRIVACY.md): what the app asks, and the switch to turn it off,
// and the one other thing that can leave the PC: a bug report the user sends from Help > Report a problem.
// Shown on the Welcome card of the desktop window only; the same switch is Help > Check for updates automatically.
import { isDesktop } from '@/agent/desktop';
import { isBrowserMode } from '@/shell/browserMode';
import { autoCheck, setAutoCheck } from './Updates';

export function UpdateNote() {
  if (!isDesktop() || isBrowserMode()) return null;
  return (
    <div class="tut-privacy" data-testid="update-note">
      <label><input type="checkbox" checked={autoCheck.value} onChange={e => setAutoCheck((e.currentTarget as HTMLInputElement).checked)} /> {tr("Check for updates automatically")}</label>
      <span class="muted"> At most once a day, BetterSPICE reads a signed file on bspicesim.com that names the newest version. If that site does not answer, it asks GitHub instead. The request carries no circuit, file or personal data, only the program name BetterSPICE-Update. Change it any time in Help. Nothing else leaves this PC, except a bug report you send yourself: Help &gt; Report a problem shows everything in it first and sends it to report.bspicesim.com only when you press Send.</span>
    </div>
  );
}
