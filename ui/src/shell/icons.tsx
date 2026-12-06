import { APP_NAME } from '@/appName';
import { WORDMARK } from './wordmark';
// Toolbar / UI icons, 20x20 line drawings.
const ICONS: Record<string, string> = {
  popout: 'M11 3 L17 3 L17 9 M17 3 L9 11 M14 12 L14 17 L3 17 L3 6 L8 6',
  dockin: 'M3 3 L17 3 L17 17 L3 17 Z M14 6 L7 13 M7 8 L7 13 L12 13',
  new: 'M5 2 L12 2 L16 6 L16 18 L5 18 Z M12 2 L12 6 L16 6',
  plus: 'M10 4 L10 16 M4 10 L16 10',
  open: 'M2 6 L8 6 L10 8 L18 8 L18 17 L2 17 Z',
  save: 'M3 3 L14 3 L17 6 L17 17 L3 17 Z M6 3 L6 8 L13 8 L13 3 M6 17 L6 12 L14 12 L14 17',
  import: 'M10 2 L10 12 M6 8 L10 12 L14 8 M3 14 L3 18 L17 18 L17 14',
  undo: 'M7 5 L3 9 L7 13 M3 9 L13 9 A4 4 0 0 1 13 17 L9 17',
  redo: 'M13 5 L17 9 L13 13 M17 9 L7 9 A4 4 0 0 0 7 17 L11 17',
  cut: 'M6 14 A2.5 2.5 0 1 0 6 19 A2.5 2.5 0 1 0 6 14 M14 14 A2.5 2.5 0 1 0 14 19 A2.5 2.5 0 1 0 14 14 M7.5 14.5 L14 3 M12.5 14.5 L6 3',
  copy: 'M7 7 L17 7 L17 17 L7 17 Z M4 13 L4 3 L13 3',
  paste: 'M5 4 L15 4 L15 18 L5 18 Z M8 2 L12 2 L12 6 L8 6 Z',
  rotate: 'M15 5 A7 7 0 1 0 17 11 M15 1 L15 5 L11 5',
  mirror: 'M10 2 L10 18 M7 5 L2 10 L7 15 Z M13 5 L18 10 L13 15 Z',
  del: 'M4 5 L16 5 M8 5 L8 2 L12 2 L12 5 M6 5 L7 18 L13 18 L14 5',
  erase: 'M11 3 L17 9 L9 17 L3 11 Z M7 7 L13 13 M9 17 L17 17',
  zin: 'M8.5 3 A5.5 5.5 0 1 0 8.5 14 A5.5 5.5 0 1 0 8.5 3 M12.5 12.5 L17 17 M6 8.5 L11 8.5 M8.5 6 L8.5 11',
  zout: 'M8.5 3 A5.5 5.5 0 1 0 8.5 14 A5.5 5.5 0 1 0 8.5 3 M12.5 12.5 L17 17 M6 8.5 L11 8.5',
  fit: 'M2 7 L2 2 L7 2 M13 2 L18 2 L18 7 M18 13 L18 18 L13 18 M7 18 L2 18 L2 13',
  link: 'M8 12 L12 8 M9.5 5.5 L11 4 A3.6 3.6 0 0 1 16 9 L14.5 10.5 M10.5 14.5 L9 16 A3.6 3.6 0 0 1 4 11 L5.5 9.5',
  select: 'M4 2 L4 16 L8 12 L11 18 L13 17 L10 11 L16 11 Z',
  wire: 'M3 16 L3 10 L17 10 L17 4',
  trash: 'M3 5 L17 5 M8 5 L8 3 L12 3 L12 5 M5 5 L6 17 L14 17 L15 5 M8.5 8 L8.5 14 M11.5 8 L11.5 14',
  label: 'M2 7 L13 7 L18 10 L13 13 L2 13 Z',
  gnd: 'M10 2 L10 10 M3 10 L17 10 M6 13.5 L14 13.5 M8.5 17 L11.5 17',
  probe: 'M3 17 L9 11 M8 6 L14 12 M11 3 L17 9 L14 12 L8 6 Z',
  meter: 'M3 4 H17 V13 H3 Z M6 10 L9 7 L11 9 L14 6 M7 13 L5 17 M13 13 L15 17',
  text: 'M4 4 L16 4 M10 4 L10 17',
  power: 'M10 18 L10 6 M4 6 L16 6 M7 3 L13 3',
  bus: 'M3 16 L3 10 L17 10 L17 4 M3 12 L17 12',
  busEntry: 'M3 16 L9 10 L17 10 M9 10 L9 4',
  global: 'M2 7 L12 7 L17 10 L12 13 L2 13 Z M5 7 L5 13',
  port: 'M2 6 L12 6 L17 10 L12 14 L2 14 L6 10 Z',
  line: 'M3 17 L17 3',
  rect: 'M3 5 L17 5 L17 15 L3 15 Z',
  circle: 'M10 3 A7 7 0 1 0 10.01 3',
  play: 'M5 3 L16 10 L5 17 Z',
  pause: 'M6 3 L6 17 M14 3 L14 17',
  step: 'M4 3 L13 10 L4 17 Z M16 3 L16 17',
  reset: 'M4 10 A6 6 0 1 0 6 5.5 M3 2 L3 7 L8 7',
  simgo: 'M3 3 L3 17 M7 4 L16 10 L7 16 Z',
  setup: 'M3 6 L17 6 M3 14 L17 14 M7 3 L7 9 M13 11 L13 17',
  cursor: 'M7 2 L7 18 M13 2 L13 18 M3 10 L7 10 M13 10 L17 10',
  search: 'M8.5 3 A5.5 5.5 0 1 0 8.5 14 A5.5 5.5 0 1 0 8.5 3 M12.5 12.5 L17 17',
  energy: 'M11.5 2 L5 11 L10 11 L8.5 18 L15 8.5 L10 8.5 Z',
  more: 'M4 10 L4.5 10 M10 10 L10.5 10 M16 10 L16.5 10',
  close: 'M5 5 L15 15 M15 5 L5 15',
  check: 'M4 10 L8 14 L16 6',
  chevron: 'M7 4 L13 10 L7 16',
  pan: 'M10 2 L10 18 M2 10 L18 10 M7 5 L10 2 L13 5 M7 15 L10 18 L13 15 M5 7 L2 10 L5 13 M15 7 L18 10 L15 13',
  pane: 'M2 3 L18 3 L18 17 L2 17 Z M2 10 L18 10',
  download: 'M10 2 L10 13 M6 9 L10 13 L14 9 M3 17 L17 17',
  ai: 'M10 2 L12 8 L18 10 L12 12 L10 18 L8 12 L2 10 L8 8 Z',
};

export type IconName = keyof typeof ICONS;

export function Icon({ name, size = 19 }: { name: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="square" stroke-linejoin="miter" aria-hidden="true">
      <path d={ICONS[name] ?? ''} />
    </svg>
  );
}

/** The BetterSPICE wordmark (the GitHub banner's lockup, Barlow outlines): BETTER in the text colour, SPICE and the
 *  trace in the accent, so it follows the theme. `height` in px; the width follows. The plain Logo stays for small spots. */
export function Wordmark({ height = 20, title = APP_NAME }: { height?: number; title?: string }) {
  const w = (WORDMARK.w / WORDMARK.h) * height;
  return (
    <><svg class="wordmark" width={w.toFixed(1)} height={height} viewBox={`0 0 ${WORDMARK.w} ${WORDMARK.h}`} role="img" aria-label={title}>
      <path d={WORDMARK.trace} stroke="var(--accent)" stroke-width={WORDMARK.rule} fill="none" stroke-linejoin="round" />
      <path d={WORDMARK.better} fill="currentColor" />
      <path d={WORDMARK.spice} fill="var(--accent-text, var(--accent))" />
    </svg><span aria-hidden="true">Việt hóa</span></>
  );
}

export function Logo() {
  return (
    <svg width="20" height="20" viewBox="0 0 26 26" fill="none" stroke="var(--accent)" stroke-width="2.4" stroke-linecap="square" aria-hidden="true">
      <path d="M2 13 L7 13 L9 7 L13 19 L17 7 L19 13 L24 13" />
    </svg>
  );
}
