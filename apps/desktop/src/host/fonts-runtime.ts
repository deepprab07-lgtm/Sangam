/**
 * Where the bundled fonts are, once the app is packaged.
 *
 * `engine/src/render/fonts.ts` finds `assets/fonts` by walking up three
 * directories from its own compiled location — correct in a repo checkout,
 * wrong the moment the engine is packed into `resources/app.asar/node_modules/
 * @sangam/engine/dist/render/`, where the same walk lands on `@sangam/assets`.
 * The resolver already documents the escape hatch (`SANGAM_FONT_DIR`); this is
 * the piece that sets it.
 *
 * Same shape as `applyFfmpegRuntime()` and `applyModelEnv()` — resolve once at
 * boot, set an env var, and let every package read it at call time — for the
 * same reason: the engine and the Python worker are separate packages, and an
 * env var is the only channel all of them already share.
 *
 * A variable the user set is left alone. Someone who pointed SANGAM_FONT_DIR
 * at their own typeface collection meant it.
 */

import { access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

async function isDir(path: string): Promise<boolean> {
  try {
    await access(join(path, 'NotoSans-Regular.ttf'));
    return true;
  } catch {
    return false;
  }
}

/**
 * Candidate font directories, most specific first. `process.resourcesPath`
 * only exists under Electron; reading it off the plain `process` type is why
 * the cast is here rather than a global declaration.
 */
export function fontDirCandidates(): string[] {
  const dirs: string[] = [];
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  // extraResources places assets/fonts OUTSIDE the asar, because ffmpeg has to
  // read the file by path and cannot see inside an archive.
  if (resourcesPath) dirs.push(join(resourcesPath, 'fonts'));
  // Repo checkout: apps/desktop/dist/host/… or apps/desktop/src/host/… → root.
  dirs.push(resolve(fileURLToPath(new URL('../../../..', import.meta.url)), 'assets', 'fonts'));
  return dirs;
}

export interface FontRuntime {
  dir: string | null;
  source: 'env' | 'resources' | 'repo' | 'missing';
  summary: string;
}

/** Resolve the font bundle and publish it as SANGAM_FONT_DIR. Idempotent. */
export async function applyFontRuntime(env: NodeJS.ProcessEnv = process.env): Promise<FontRuntime> {
  const existing = env['SANGAM_FONT_DIR'];
  if (existing !== undefined && existing !== '') {
    return { dir: existing, source: 'env', summary: `fonts from SANGAM_FONT_DIR (${existing})` };
  }
  const candidates = fontDirCandidates();
  for (const [index, dir] of candidates.entries()) {
    if (await isDir(dir)) {
      env['SANGAM_FONT_DIR'] = dir;
      const source = index === 0 && candidates.length > 1 ? 'resources' : 'repo';
      return { dir, source, summary: `fonts from ${source} (${dir})` };
    }
  }
  // Missing is a normal state, not a crash: the resolver falls back to system
  // faces and reports the substitution. Titles still render; Devanagari may
  // not. Saying so at boot beats discovering it in an export.
  return {
    dir: null,
    source: 'missing',
    summary:
      'no bundled fonts found — titles fall back to a system face and Devanagari may not render ' +
      `(looked in: ${candidates.join(', ')})`,
  };
}
