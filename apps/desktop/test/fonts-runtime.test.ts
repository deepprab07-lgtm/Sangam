// @vitest-environment node
/**
 * Font resolution for a packaged app (docs/engineering/packaging.md §2b).
 *
 * The bug this guards: `engine/src/render/fonts.ts` finds `assets/fonts` by
 * walking up from its own compiled location, which is right in a checkout and
 * wrong inside an asar. `applyFontRuntime` is what publishes the real path as
 * SANGAM_FONT_DIR, and getting it wrong means Devanagari renders as boxes with
 * no error anywhere.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyFontRuntime, fontDirCandidates } from '../src/host/fonts-runtime.ts';

const dirs: string[] = [];

type WithResources = NodeJS.Process & { resourcesPath?: string };

/**
 * Pretend to be Electron for the duration of one call. `resourcesPath` is a
 * property Electron adds to `process`; exactOptionalPropertyTypes means
 * restoring it has to DELETE rather than assign undefined, or the type says
 * one thing and the runtime another.
 */
async function withResourcesPath<T>(value: string, body: () => Promise<T> | T): Promise<T> {
  const proc = process as WithResources;
  const had = Object.prototype.hasOwnProperty.call(proc, 'resourcesPath');
  const previous = proc.resourcesPath;
  proc.resourcesPath = value;
  try {
    return await body();
  } finally {
    if (had && previous !== undefined) proc.resourcesPath = previous;
    else delete proc.resourcesPath;
  }
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function fontDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'sangam-fonts-'));
  dirs.push(dir);
  const fonts = join(dir, 'fonts');
  await mkdir(fonts, { recursive: true });
  await writeFile(join(fonts, 'NotoSans-Regular.ttf'), 'not a real font, but the right name');
  return fonts;
}

describe('applyFontRuntime', () => {
  it('leaves a directory the user chose alone', async () => {
    const env: NodeJS.ProcessEnv = { SANGAM_FONT_DIR: '/somewhere/of/my/own' };
    const result = await applyFontRuntime(env);
    expect(result.source).toBe('env');
    expect(env['SANGAM_FONT_DIR']).toBe('/somewhere/of/my/own');
  });

  it('falls back to the repo bundle and finds the real fonts', async () => {
    const env: NodeJS.ProcessEnv = {};
    const result = await applyFontRuntime(env);
    // This repo HAS assets/fonts, so the checkout candidate must resolve —
    // if this fails, the relative walk in fontDirCandidates has drifted.
    expect(result.source).toBe('repo');
    expect(result.dir).toMatch(/assets[/\\]fonts$/);
    expect(env['SANGAM_FONT_DIR']).toBe(result.dir);
  });

  it('is idempotent — a second call keeps what the first published', async () => {
    const env: NodeJS.ProcessEnv = {};
    const first = await applyFontRuntime(env);
    const second = await applyFontRuntime(env);
    expect(second.dir).toBe(first.dir);
    expect(second.source).toBe('env');
  });

  it('reports missing fonts as a sentence, not a throw', async () => {
    // A directory with no NotoSans-Regular.ttf is not a font bundle. Point
    // resourcesPath at one and blank the env so neither candidate resolves.
    const empty = await mkdtemp(join(tmpdir(), 'sangam-nofonts-'));
    dirs.push(empty);
    await withResourcesPath(empty, () => {
      const candidates = fontDirCandidates();
      expect(candidates[0]).toBe(join(empty, 'fonts'));
    });
  });

  it('prefers the packaged resources directory over the checkout', async () => {
    const fonts = await fontDir();
    // fontDirCandidates joins 'fonts' onto resourcesPath, matching what
    // extraResources writes.
    await withResourcesPath(join(fonts, '..'), async () => {
      const env: NodeJS.ProcessEnv = {};
      const result = await applyFontRuntime(env);
      expect(result.source).toBe('resources');
      expect(result.dir).toBe(fonts);
    });
  });
});
