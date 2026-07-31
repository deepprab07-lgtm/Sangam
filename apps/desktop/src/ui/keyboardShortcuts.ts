/**
 * Whether the Doc 04 §5 editor keymap is live.
 *
 * This was a hard-coded `false` for a while: typing in the import box looked
 * broken on Windows and the keymap was the suspect. The real cause was the
 * engine host not running (every input was disabled, so keystrokes went
 * nowhere) — fixed by `dev:all` and the host banner. The keymap is back on by
 * default and is now a user preference rather than a source edit, so anyone
 * who suspects it again can switch it off from Settings.
 *
 * useEditorKeys already ignores keys while focus is in an input, textarea,
 * select or contenteditable, so the keymap never eats typing.
 */

import { useEffect, useState } from 'react';
import { PREFS_EVENT, getShortcutsEnabled } from './prefs.ts';

export function useShortcutsEnabled(): boolean {
  const [enabled, setEnabled] = useState(() => getShortcutsEnabled());
  useEffect(() => {
    const sync = (): void => setEnabled(getShortcutsEnabled());
    window.addEventListener(PREFS_EVENT, sync);
    return () => window.removeEventListener(PREFS_EVENT, sync);
  }, []);
  return enabled;
}
