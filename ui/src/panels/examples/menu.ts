import { exampleText } from '@/locales/language';
// Examples menu: one entry per category (opens the Examples dialog on that category).
import type { Command } from '@/shell/commands';
import { openDialog } from '@/state/ui';
import { categories } from './data';
import { exCategory } from './state';

export function exampleMenuExtras(): Command[] {
  return categories.value.map(c => ({
    id: `examples.cat.${c.name}`, label: `${exampleText(c.name)} (${c.count})`, group: 1,
    run: () => { exCategory.value = c.name; openDialog('examples'); },
  }));
}
