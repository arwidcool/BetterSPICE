import { APP_NAME } from '@/appName';
// The words of the unsaved-work question, kept as the window's own close prompt has them (src-tauri desktop.rs close_prompt).
/** The window's own close-prompt wording for these unsaved tabs. */
export function unsavedMessage(titles: string[]): string {
  const what = titles.length === 0 ? 'The circuit has unsaved changes.' : titles.length === 1 ? `${titles[0]} has unsaved changes.` : `${titles.length} circuits have unsaved changes: ${titles.join(', ')}.`;
  return `${what}\n\nSave before closing ${APP_NAME}?`;
}
