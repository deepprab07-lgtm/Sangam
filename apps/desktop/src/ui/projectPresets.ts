/**
 * The frame formats "New project" offers, and the one decision behind them.
 *
 * `create_project` takes width/height/fps, and PASSING A FRAME SIZE IS AN ACT:
 * the host sets `Sequence.autoConform = false` when width or height is given
 * (src/host/handlers.ts, and Sequence.autoConform in formats/src/types.ts), so
 * the first imported clip will NOT reshape the sequence. Omitting them leaves
 * `autoConform` true and the first clip decides the format — the ordinary NLE
 * behaviour.
 *
 * That is a real choice, not a default to inherit, so the panel makes it
 * visible:
 *
 *  - VERTICAL SHORT (1080x1920 @ 30) — sizes passed, autoConform OFF.
 *    Choosing "Short" IS naming the format. The wedge user shoots on a phone
 *    in whatever orientation and drops 16:9 b-roll into a 9:16 cut all day;
 *    if the first import silently flipped the sequence to landscape they would
 *    discover it at export. This bug has already shipped once in this project
 *    — "a 'vertical Short' that came back 16:9" is in CLAUDE.md's list of
 *    things green tests did not catch — and `autoConform: false` is the fix.
 *    It is the default here because it is the wedge.
 *
 *  - LANDSCAPE (1920x1080 @ 30) — sizes passed, autoConform OFF, same reason.
 *    Someone who picks 16:9 means 16:9.
 *
 *  - MATCH MY FIRST CLIP — no sizes passed, autoConform ON. This is what
 *    Premiere and Resolve do when you drag footage onto an empty timeline, and
 *    it is the right answer for "I have footage, I do not know its size, just
 *    fit it". Offering it is what keeps the other two honest: a user who wants
 *    the NLE behaviour can have it, by asking, instead of getting it by
 *    accident.
 *
 * `fps` is sent in every case. It does not name the format on its own (the
 * host only checks width/height), so "match my first clip" starts at 30 and
 * still conforms to the footage.
 */

import type { StringKey } from './i18n.ts';

export interface ProjectPreset {
  id: 'short' | 'landscape' | 'auto';
  labelKey: StringKey;
  hintKey: StringKey;
  /** Undefined means "do not name the format" — see the header. */
  width?: number;
  height?: number;
  fps: number;
}

export const PROJECT_PRESETS: ProjectPreset[] = [
  {
    id: 'short',
    labelKey: 'project.preset.short',
    hintKey: 'project.preset.short.hint',
    width: 1080,
    height: 1920,
    fps: 30,
  },
  {
    id: 'landscape',
    labelKey: 'project.preset.landscape',
    hintKey: 'project.preset.landscape.hint',
    width: 1920,
    height: 1080,
    fps: 30,
  },
  {
    id: 'auto',
    labelKey: 'project.preset.auto',
    hintKey: 'project.preset.auto.hint',
    fps: 30,
  },
];

export const DEFAULT_PRESET_ID: ProjectPreset['id'] = 'short';

/** The exact create_project args for a preset — the only place they are built. */
export function createArgsFor(
  preset: ProjectPreset,
  directory: string,
  name: string,
): { directory: string; name: string; width?: number; height?: number; fps: number } {
  return {
    directory,
    name,
    ...(preset.width !== undefined ? { width: preset.width } : {}),
    ...(preset.height !== undefined ? { height: preset.height } : {}),
    fps: preset.fps,
  };
}

/** Last path segment of a Windows or POSIX path — the default project name. */
export function folderName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '');
  const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return cut === -1 ? trimmed : trimmed.slice(cut + 1);
}
