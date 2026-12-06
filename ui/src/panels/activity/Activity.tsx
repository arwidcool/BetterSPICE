import { tr } from '@/locales/language';
// Activity panel: every edit and run with author (user / ai:<name>), time and summary. Click highlights parts.
import { activity } from '@/state/ui';
import { selection, editor, doc } from '@/shell/adapters';
import { VirtualList } from '@/panels/library/VirtualList';

const fmt = (t: number) => new Date(t).toLocaleTimeString('en-GB', { hour12: false });

export function Activity() {
  const list = activity.value;
  if (!list.length) return <div class="empty pad">Nothing yet. Every edit and run, by you or an AI agent, is listed here.</div>;
  // virtualised, following the end while scrolled to the bottom (a scroll keyed on the length stopped at the 2000 cap)
  return (
    <VirtualList items={list} rowHeight={31} class="act-list" label={tr("Activity")} stickToEnd render={e => {
      const ai = e.author.startsWith('ai:');
      return (
        <button class="act-row" onClick={() => { const here = e.partIds.filter(id => doc.value.parts.some(p => p.id === id)); editor.highlight(here); if (here.length) { selection.value = here.slice(0, 1); editor.focus(here); } }}>
          <span class="atime">{fmt(e.time)}</span>
          <span class={'awho' + (ai ? ' ai' : '')}>{ai ? e.author.slice(3) : e.author === 'notice' ? 'notice' : 'you'}</span>
          <span class="asum">{e.summary}</span>
          {e.partIds.length > 0 && <span class="aparts">{e.partIds.join(', ')}</span>}
        </button>
      );
    }} />
  );
}
