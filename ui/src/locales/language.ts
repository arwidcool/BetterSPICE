import { effect, signal } from '@preact/signals';
import vi from './vi.json';
import examplesVi from './examples.vi.json';

export type Language = 'en' | 'vi';
const key = 'bs.language';

function initialLanguage(): Language {
  try { return localStorage.getItem(key) === 'vi' ? 'vi' : 'en'; }
  catch { return 'en'; }
}

export const language = signal<Language>(initialLanguage());
effect(() => {
  const selected = language.value;
  if (typeof document !== 'undefined') document.documentElement.lang = selected;
  try { localStorage.setItem(key, selected); } catch { /* session only */ }
});

const vietnamese: Readonly<Record<string, string>> = vi;
const exampleVietnamese: Readonly<Record<string, string>> = examplesVi;

export function exampleText(source: string): string {
  return language.value === 'vi' && Object.hasOwn(exampleVietnamese, source)
    ? exampleVietnamese[source]
    : source;
}

export function tr(source: string): string {
  return language.value === 'vi' && Object.hasOwn(vietnamese, source) ? vietnamese[source] || source : source;
}

export function uiText(source: string, ...values: unknown[]): string {
  const text = tr(source);
  return values.length ? text.replace(/\{([1-9]\d*)\}/g, (match, index) =>
    Number(index) <= values.length ? String(values[Number(index) - 1]) : match) : text;
}
