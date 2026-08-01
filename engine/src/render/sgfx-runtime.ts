/**
 * Where a user's `.sgfx` effects live, resolved at CALL time.
 *
 * Same shape as the font, ffmpeg and ai-worker resolvers, and here for the
 * same reason: a path computed at module load from `import.meta.url` is right
 * in a checkout and wrong inside an asar. This one is read at boot instead.
 *
 * Two places, in order:
 *
 *  1. `SANGAM_SGFX_DIR` — set it and that folder is the one. A developer
 *     pointing at a working copy of a pack means it, and a test needs it.
 *  2. `<userData>/effects` — the folder the app tells a user about. The caller
 *     supplies `userData` because only it knows: Electron has
 *     `app.getPath('userData')`, the standalone MCP server does not, and
 *     guessing an OS-specific path in the engine would be a fourth place that
 *     has to agree with the other three.
 *
 * PROJECT-LOCAL EFFECT FOLDERS ARE DELIBERATELY ABSENT. A `.sangam` arriving
 * from somebody else must not bring effects with it that the person opening it
 * never chose to install. Both sources above are a deliberate act by the
 * person running the app.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import { installSgfxDir } from './sgfx-registry.js';
import type { SgfxLoadResult } from './sgfx-load.js';

/**
 * The effects folder to load, or null when there is none to look at.
 *
 * Null rather than a path that does not exist, so a caller can tell "nothing
 * configured" from "configured and empty" — the first is the normal case and
 * the second is worth reporting to somebody who expected their pack to load.
 */
export function sgfxDir(userData?: string | undefined): string | null {
  const fromEnv = process.env['SANGAM_SGFX_DIR'];
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  if (userData !== undefined && userData !== '') return join(userData, 'effects');
  return null;
}

/**
 * Where to TELL a user to put effects when nothing is configured.
 *
 * Only used for the message; nothing is read from it. A path in an error is
 * worth more than a correct refusal, which is why `check_health.aiWorkerPath`
 * exists in the same spirit.
 */
export function suggestedSgfxDir(userData?: string | undefined): string {
  return sgfxDir(userData) ?? join(homedir(), '.sangam', 'effects');
}

export interface SgfxRuntime extends SgfxLoadResult {
  /** One line for the boot log, in the shape the other resolvers print. */
  summary: string;
}

/**
 * Load the user's effects at boot and say what happened, out loud.
 *
 * Every caller prints the summary, because "my effect does not appear" has to
 * be answerable without a debugger. A rejected manifest is named with its file
 * and its reason — the `export_otio` drop-list pattern, applied to a folder.
 */
export function applySgfxRuntime(userData?: string | undefined): SgfxRuntime {
  const dir = sgfxDir(userData);
  const result = installSgfxDir(dir);
  if (result.dir === null) {
    return { ...result, summary: 'no effects folder configured (built-in effects only)' };
  }
  const parts = [`${result.loaded.length} .sgfx effect(s) from ${result.dir}`];
  if (result.rejected.length > 0) {
    parts.push(
      `${result.rejected.length} REFUSED: ` +
        result.rejected.map((r) => `${r.file} (${r.code}: ${r.message})`).join('; '),
    );
  }
  return { ...result, summary: parts.join(' — ') };
}
