import { tr } from '@/locales/language';
// Where the guide is mounted: the floating panel (App), the dock's Guide tab and the pop-out window (panels/scope/Dock.tsx).
// The view itself (guide/Guide.tsx, its text and search) is a separate chunk that loads on first use.
import { createPortal } from 'preact/compat';
import { lazyComponent } from '@/shell/lazy';
import { Resizer } from '@/shell/Resizer';
import { popouts } from '@/panels/scope/popout';
import { guideFloat, guideHost, guideOut, closeGuide, type GuidePlace } from './state';
import './host.css';

export const GuideLazy = lazyComponent<{ place: GuidePlace; onClose?: () => void }>(() => import('./Guide').then(m => m.GuideView));

/** The floating panel: over the window (and over dialogs), on the right, as wide as the reader drags it. */
export function GuideFloat() {
  if (!guideFloat.value || guideOut.value) return null;
  const host = guideHost.value ? popouts.value.find(p => p.id === guideHost.value) : null;
  const panel = (
    <aside class="guide-float" aria-label={tr("User guide panel")}>
      <Resizer v="--guide-w" edge="left" min={360} max={() => window.innerWidth * 0.9} label={tr("the user guide")} />
      <GuideLazy place="float" onClose={closeGuide} />
    </aside>
  );
  return host ? createPortal(panel, host.root) : panel;
}
