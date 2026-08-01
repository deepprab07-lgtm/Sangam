/**
 * Where the Python ai-worker is, once the app is packaged.
 *
 * THE BUG THIS CLOSES, reported from a real Windows install:
 *
 *   the Python ai-worker is not installed
 *   (no E:\001\Sangam\resources\app.asar\node_modules\@sangam\ai-worker\src)
 *
 * `mcp/src/transcribe.ts` used to find `sangam_ai` by walking up from its own
 * module URL. In a checkout that lands on `<repo>/ai-worker/src`; packed, the
 * same walk lands INSIDE `app.asar`, which holds compiled JavaScript, no
 * Python at all, and could not be read by an interpreter even if it did. So
 * transcription — the wedge — was unreachable on every installed copy,
 * whether or not the user had run `pip install`.
 *
 * Same shape as `applyFontRuntime()`, `applyFfmpegRuntime()` and
 * `applyModelEnv()`, for the same reason: the worker is a CHILD PROCESS in
 * another language, and an environment variable is the only channel this
 * process and that one already share.
 *
 * WHY THE EXISTENCE CHECK IS THE WHOLE POINT. `process.resourcesPath` is set
 * under a development Electron run too, where it points into
 * `node_modules/electron/dist/resources` and contains no worker. Guessing from
 * it would have fixed the installed app by breaking every developer's. So the
 * candidates are probed for a file that only the real package has, and the
 * first one that answers wins.
 *
 * A variable the user set is left alone: someone who pointed SANGAM_AI_WORKER
 * at their own checkout or a venv's site-packages meant it.
 */

import { access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * `sangam_ai/__init__.py` rather than the directory itself: an empty
 * `ai-worker/src` left behind by a partial copy would otherwise pass, and the
 * failure would move from boot (where this line is printed) to the first
 * transcription (where it is a job error).
 */
async function hasWorker(dir: string): Promise<boolean> {
  try {
    await access(join(dir, 'sangam_ai', '__init__.py'));
    return true;
  } catch {
    return false;
  }
}

/** Candidate worker source roots, most specific first. */
export function aiWorkerCandidates(): string[] {
  const dirs: string[] = [];
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  // extraResources puts ai-worker/src OUTSIDE the asar. Python reads .py files
  // off the filesystem; it cannot see into an archive.
  if (resourcesPath) dirs.push(join(resourcesPath, 'ai-worker', 'src'));
  // Repo checkout: apps/desktop/dist/host/… or apps/desktop/src/host/… → root.
  dirs.push(resolve(fileURLToPath(new URL('../../../..', import.meta.url)), 'ai-worker', 'src'));
  return dirs;
}

export interface AiWorkerRuntime {
  dir: string | null;
  source: 'env' | 'resources' | 'repo' | 'missing';
  summary: string;
}

/** Resolve the worker source root and publish it as SANGAM_AI_WORKER. Idempotent. */
export async function applyAiWorkerRuntime(
  env: NodeJS.ProcessEnv = process.env,
): Promise<AiWorkerRuntime> {
  const existing = env['SANGAM_AI_WORKER'];
  if (existing !== undefined && existing !== '') {
    return {
      dir: existing,
      source: 'env',
      summary: `ai-worker from SANGAM_AI_WORKER (${existing})`,
    };
  }
  const candidates = aiWorkerCandidates();
  for (const [index, dir] of candidates.entries()) {
    if (await hasWorker(dir)) {
      env['SANGAM_AI_WORKER'] = dir;
      const source = index === 0 && candidates.length > 1 ? 'resources' : 'repo';
      return { dir, source, summary: `ai-worker from ${source} (${dir})` };
    }
  }
  // Missing is a normal state, not a crash — every AI module has a mock and
  // every AI command already returns a structured "not installed" error. The
  // variable is deliberately NOT set: leaving it unset lets the resolver in
  // mcp/src/transcribe.ts fall back to its own repo-relative guess, which is
  // the right answer for a `pnpm dev` run started from an odd directory.
  return {
    dir: null,
    source: 'missing',
    summary:
      'no Python ai-worker found — transcription, TTS and the AI jobs will report that they are ' +
      `not installed (looked in: ${candidates.join(', ')})`,
  };
}
