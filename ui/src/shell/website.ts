import { uiText } from '@/locales/language';
// Help > BetterSPICE website and the link in About: https://bspicesim.com (the live demo, the online manual and the
// calculators).
import { isDesktop } from '@/agent/desktop';
import { isBrowserMode } from '@/shell/browserMode';
import { showToast } from '@/state/ui';

/** The BetterSPICE website. */
export const WEBSITE_URL = 'https://bspicesim.com';
/** The address as it is written for people. */
export const WEBSITE_NAME = 'bspicesim.com';

/** Opens the website. The window asks the app to open it in the default browser (browser.rs `open_website`, that one
 *  address only); the app in a browser tab, or any other browser, opens it in a new tab. */
export async function openWebsite() {
  if (isDesktop() && !isBrowserMode()) {
    try {
      await (await import('@/agent/desktop')).tauriInvoke('open_website');
      showToast(uiText("Opening {1} in your web browser.", WEBSITE_URL), 5000);
    } catch (e) {
      showToast(uiText("Could not open the browser: {1}. The website is {2}.", e, WEBSITE_URL), 10000);
    }
    return;
  }
  // with noopener window.open returns null even when the tab opened, so there is nothing to check
  window.open(WEBSITE_URL, '_blank', 'noopener');
}
