/**
 * Global keyboard-shortcut kill switch.
 *
 * Set to false at Prabhdeep's request (2026-07-31) while debugging typing
 * issues on Windows: it turns off the Doc 04 §5 editor keymap (space/I/O/C/V/
 * S/zoom/delete/undo/Cmd+K bound on window by useEditorKeys) and the global
 * Cmd/Ctrl+J focus-Claude binding. Element-scoped keys are unaffected — Enter
 * in text boxes, arrow keys inside focused controls, and Escape while a
 * preview is playing all still work.
 *
 * Flip back to true to restore the full keymap; nothing else needs to change.
 */
export const KEYBOARD_SHORTCUTS_ENABLED = false;
