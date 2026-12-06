import { tr } from '@/locales/language';
// Error boundaries (0.8.0 UB): one around the whole window and one around each panel (Library, Inspector, Measurements,
// the Analysis view, the dock). Without one, an exception thrown in a render or an effect left Preact's queues stuck and
// the whole window stopped updating (beta hunt RS1). Now the panel that threw shows a short message with Reload panel,
// the rest of the window keeps working, and the error goes to the browser console (console.error, which the e2e and
// real-app scripts count as a page error) and to the app's Console panel (the sink App sets).
import { Component, Fragment, type ComponentChildren } from 'preact';
import { useEffect } from 'preact/hooks';
import { signal } from '@preact/signals';

type Sink = (panel: string, message: string) => void;
let sink: Sink | null = null;
/** Where caught errors go besides console.error (App: the Console panel). */
export function setPanelErrorSink(f: Sink | null) { sink = f; }

/** Test hook (?e2e=1 only, window.__bsPanelThrow): `<panel>` throws in render, `<panel>:effect` in an effect. */
export const panelThrow = signal<string | null>(null);
const E2E = typeof location !== 'undefined' && /[?&]e2e=1/.test(location.search);
if (E2E && typeof window !== 'undefined') (window as any).__bsPanelThrow = panelThrow;

function TestThrow({ name }: { name: string }) {
  const t = panelThrow.value;
  if (t === name) throw new Error(`test error in ${name} (render)`);
  useEffect(() => { if (t === name + ':effect') throw new Error(`test error in ${name} (effect)`); }, [t]);
  return null;
}

interface Props { name: string; label?: string; class?: string; test?: boolean; children?: ComponentChildren }
interface State { error: Error | null; n: number }

export class PanelBoundary extends Component<Props, State> {
  state: State = { error: null, n: 0 };
  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }
  componentDidCatch(error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`[${this.props.name}] ${msg}`, error);
    try { sink?.(this.props.name, msg); } catch { /* the sink must not throw out of the boundary */ }
  }
  render() {
    const { error, n } = this.state;
    const label = this.props.label ?? this.props.name;
    if (error) {
      return (
        <div class={'panel-error' + (this.props.class ? ' ' + this.props.class : '')} role="alert" data-testid="panel-error" data-panel={this.props.name}>
          <b>{label} {tr("stopped after an error")}</b>
          <span class="panel-error-msg" title={error.message}>{error.message.slice(0, 200)}</span>
          <span>{tr("The rest of the window keeps working.")}</span>
          <button class="btn2 sm" onClick={() => this.setState({ error: null, n: n + 1 })}>{tr("Reload panel")}</button>
        </div>
      );
    }
    // a new key on Reload panel mounts the panel afresh (no state left from the render that threw)
    return <Fragment key={n}>{(E2E || this.props.test) && <TestThrow name={this.props.name} />}{this.props.children}</Fragment>;
  }
}
