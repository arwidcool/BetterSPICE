import { language, tr } from '@/locales/language';
import type { Command } from './commands';

export function commandLabel(command: Command, label = command.label): string {
  if (language.value === 'en' || command.id.startsWith('place.')) return label;
  const translated = tr(label);
  if (translated !== label || label !== command.label) return translated;
  const leaf = command.menuPath?.split('/').at(-1) ?? label;
  const translatedLeaf = tr(leaf);
  return translatedLeaf === leaf ? label : translatedLeaf;
}
