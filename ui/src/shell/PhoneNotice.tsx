import { uiText, tr } from '@/locales/language';
// A phone-wide window (HX4-17): the full editor needs about 1024 pixels (library, canvas and inspector side by side); on a
// phone the canvas had no room at all and the texts ran over each other. The first time the app opens that narrow, this
// says so plainly and offers the read-only viewer (it runs the circuit, made for phones) or the editor anyway.
import { signal } from '@preact/signals';
import { useEffect } from 'preact/hooks';
import { showToast } from '@/state/ui';

/** Narrower than this (CSS pixels) is a phone held upright or a very small window. */
export const PHONE_MAX = 640;
const KEY = 'bspice.phoneEditor';
const show = signal(false);

function wanted(): boolean {
  if (typeof window === 'undefined' || typeof matchMedia !== 'function') return false;
  if (!matchMedia(`(max-width: ${PHONE_MAX}px)`).matches) return false;
  try { return sessionStorage.getItem(KEY) !== 'yes'; } catch { return true; }
}

async function openViewer() {
  try {
    const [{ openCircuit }, { encodeDoc }] = await Promise.all([import('@/share/share'), import('@/share/codec')]);
    const payload = await encodeDoc(openCircuit());
    const base = (import.meta.env.BASE_URL || '/').replace(/\/?$/, '/');
    location.href = new URL(`${base}viewer/single.html#c=${payload}`, document.baseURI).href;
  } catch (e) {
    showToast(uiText("The viewer could not be opened: {1}", e instanceof Error ? e.message : e), 8000, { kind: 'error' });
  }
}

function continueToEditor() {
  try { sessionStorage.setItem(KEY, 'yes'); } catch { /* storage blocked: asked again next time */ }
  show.value = false;
}

export function PhoneNotice() {
  useEffect(() => { show.value = wanted(); }, []);
  // the editor's columns are wider than the phone: while the notice is up the page must not scroll sideways, or the
  // notice centres on the wide page and runs off the screen
  useEffect(() => { document.documentElement.classList.toggle('phone-notice-open', show.value); }, [show.value]);
  if (!show.value) return null;
  return (
    <div class="phone-notice" role="dialog" aria-modal="true" aria-labelledby="phone-notice-t" data-phone-notice>
      <div class="phone-card">
        <h2 id="phone-notice-t">{tr("This screen is too narrow for the editor")}</h2>
        <p>{uiText("The BetterSPICE editor needs a screen about 1024 pixels wide. The viewer fits this phone: it runs the circuit live, and you can change values and move parts, but it has no part library, no analyses and no saving.")}</p>
        <div class="phone-btns">
          <button class="btn2 pri" data-phone-viewer onClick={() => { void openViewer(); }}>{tr("Open the viewer")}</button>
          <button class="btn2" data-phone-editor onClick={continueToEditor}>{tr("Continue to the editor")}</button>
        </div>
      </div>
    </div>
  );
}
