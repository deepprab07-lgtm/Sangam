/**
 * The keyboard map as data (Doc 04 §5), so the reference card and the
 * bindings cannot drift apart: useEditorKeys implements exactly this list,
 * and any binding added there without a line here is a shortcut nobody can
 * discover.
 *
 * Cmd on macOS, Ctrl elsewhere — written as "Cmd/Ctrl" rather than detected,
 * because a card that shows the wrong modifier is worse than one that shows
 * both.
 */

export interface KeymapGroup {
  title: string;
  /** [combo, what it does] */
  keys: Array<[string, string]>;
}

export const KEYMAP: KeymapGroup[] = [
  {
    title: 'Playback',
    keys: [
      ['Space', 'Play / pause the program monitor'],
      ['Home', 'Playhead to the start of the sequence'],
      ['End', 'Playhead to the end'],
    ],
  },
  {
    title: 'Marks and tools',
    keys: [
      ['I', 'Set the in point at the playhead'],
      ['O', 'Set the out point'],
      ['V', 'Selection tool'],
      ['C', 'Razor tool'],
      ['S', 'Snapping on / off'],
    ],
  },
  {
    title: 'Editing',
    keys: [
      ['Cmd/Ctrl + K', 'Razor the selected clip at the playhead'],
      ['Delete', 'Lift the selected clip (leaves a gap)'],
      ['Shift + Delete', 'Ripple delete (closes the gap)'],
      ['Cmd/Ctrl + Z', 'Undo'],
    ],
  },
  {
    title: 'View',
    keys: [
      ['=', 'Zoom in'],
      ['-', 'Zoom out'],
      ['\\', 'Zoom to fit the sequence'],
      ['Cmd/Ctrl + J', 'Focus the Claude panel'],
    ],
  },
];
