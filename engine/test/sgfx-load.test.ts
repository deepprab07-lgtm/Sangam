/**
 * Loading `.sgfx` from a FOLDER — the step that makes the format a plugin
 * story rather than a build-time list.
 *
 * Two halves. The first is the refusals, because this is the one place the
 * renderer reads a file somebody else wrote: every rejection has to be named,
 * with its file and a code, and a folder with one broken manifest still has to
 * load the other nine. A loader that threw would turn a typo in somebody's
 * effect into an app that will not start.
 *
 * The second half is the only one that proves anything: write a manifest to
 * disk, load the folder, and RENDER with it. A registry entry proves the JSON
 * parsed.
 */

import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activeSequence, emptyDocument, rt, type SangamDocument } from '@sangam/formats';
import { FfmpegRenderer } from '../src/render/ffmpeg.js';
import { readSgfxDir } from '../src/render/sgfx-load.js';
import { installSgfxDir, sgfxById, sgfxSource, sgfxLoadReport } from '../src/render/sgfx-registry.js';
import { applySgfxRuntime, sgfxDir } from '../src/render/sgfx-runtime.js';
import { allEffectSpecs } from '../src/render/catalog.js';

const run = promisify(execFile);
const renderer = new FfmpegRenderer();
let dir: string;
let packDir: string;
let barsMp4: string;

const VALID = {
  id: 'user.halve',
  name: 'Halve Brightness',
  category: 'color',
  purpose: 'A user effect, for the test',
  params: [{ id: 'amount', type: 'number', min: 0, max: 1, default: 0.5, purpose: 'how dark' }],
  ffmpeg: [{ filter: 'eq=brightness=-${amount}' }],
};

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sgfxload-'));
  packDir = join(dir, 'effects');
  await mkdir(packDir, { recursive: true });
  barsMp4 = join(dir, 'bars.mp4');
  await run('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', 'testsrc2=duration=2:size=320x180:rate=30',
    '-pix_fmt', 'yuv420p', barsMp4,
  ]);
}, 60_000);

afterEach(() => {
  delete process.env['SANGAM_SGFX_DIR'];
});

const write = (name: string, body: unknown): Promise<void> =>
  writeFile(join(packDir, name), typeof body === 'string' ? body : JSON.stringify(body), 'utf8');

describe('readSgfxDir', () => {
  it('answers "nothing configured" without inventing a folder', () => {
    expect(readSgfxDir(null)).toEqual({ dir: null, loaded: [], rejected: [] });
    expect(readSgfxDir('')).toEqual({ dir: null, loaded: [], rejected: [] });
    // A folder that is not there is not an error either — the normal state of
    // a fresh install is "you have no effects yet".
    const missing = readSgfxDir(join(dir, 'nope'));
    expect(missing.loaded).toEqual([]);
    expect(missing.rejected).toEqual([]);
  });

  it('loads the good ones and NAMES every refusal, rather than failing the folder', async () => {
    await write('good.sgfx', VALID);
    await write('bad-json.sgfx', '{ not json');
    await write('array.sgfx', [1, 2, 3]);
    await write('shadow.sgfx', { ...VALID, id: 'blur.gaussian' });
    await write('no-params.sgfx', { ...VALID, id: 'user.empty', params: [] });
    await write('bad-ref.sgfx', {
      ...VALID, id: 'user.badref', ffmpeg: [{ filter: 'eq=brightness=${nope}' }],
    });
    await write('bad-shape.sgfx', { ...VALID, id: 'user.shape', params: 'not an array' });
    // Not a manifest file at all: left alone, not reported as broken.
    await write('README.md', 'hello');

    const result = readSgfxDir(packDir);
    expect(result.loaded.map((m) => m.id)).toEqual(['user.halve']);

    const byCode = new Map(result.rejected.map((r) => [r.code, r]));
    expect(byCode.get('sgfx.bad_json')?.file).toContain('bad-json.sgfx');
    expect(byCode.has('sgfx.not_an_object')).toBe(true);
    expect(byCode.has('sgfx.no_params')).toBe(true);
    expect(byCode.has('sgfx.unknown_param')).toBe(true);
    expect(byCode.has('sgfx.bad_field')).toBe(true);
    // README.md is not a manifest and must not appear in either list.
    expect(result.rejected.some((r) => r.file.endsWith('README.md'))).toBe(false);

    // The shadowing refusal explains itself, because the alternative — the
    // same project rendering differently on another machine — is the kind of
    // bug nobody thinks to look for.
    const shadow = byCode.get('sgfx.shadows_builtin');
    expect(shadow?.message).toContain('blur.gaussian');
    expect(shadow?.message).toContain('render differently');
  });

  it('reads one level of subfolder, so a pack can be a directory', async () => {
    const sub = join(packDir, 'my-pack');
    await mkdir(sub, { recursive: true });
    await writeFile(
      join(sub, 'tint.sgfx.json'),
      JSON.stringify({ ...VALID, id: 'user.tint' }),
      'utf8',
    );
    const result = readSgfxDir(packDir);
    expect(result.loaded.map((m) => m.id)).toContain('user.tint');
  });
});

describe('installSgfxDir', () => {
  it('registers what loaded, records WHERE it came from, and reports the rest', async () => {
    const result = installSgfxDir(packDir);
    expect(result.rejected.length).toBeGreaterThan(0);

    expect(sgfxById('user.halve')).toBeDefined();
    expect(sgfxSource('user.halve')).toBe(packDir);
    // A built-in says so, and the catalogue only carries `source` for the
    // ones that are NOT built in — an agent must be able to tell which
    // effects will exist on somebody else's machine.
    expect(sgfxSource('blur.gaussian')).toBe('builtin');
    const specs = allEffectSpecs();
    expect(specs.find((e) => e.type === 'user.halve')?.source).toBe(packDir);
    expect(specs.find((e) => e.type === 'blur.gaussian')?.source).toBeUndefined();

    // …and the refusals survive for describe_capabilities to hand back.
    expect(sgfxLoadReport().rejected.length).toBe(result.rejected.length);
  });

  it('RENDERS with a manifest that was a file on disk a moment ago', async () => {
    // The only assertion that proves the feature. Everything above proves JSON
    // parsed; this proves the picture changed.
    installSgfxDir(packDir);

    const docWith = (amount: number): SangamDocument => {
      const doc = emptyDocument('p', 'load', {
        width: 320, height: 180, fps: rt(30, 1), sampleRate: 48000,
      });
      doc.media['m_b'] = {
        id: 'm_b', path: barsMp4, kind: 'video', dur: rt(2, 1),
        width: 320, height: 180, fps: rt(30, 1), hasAudio: false,
      };
      activeSequence(doc).tracks.push({
        id: 't_v1', kind: 'video', name: 'V1', clips: ['c_1'], muted: false, locked: false,
      });
      doc.clips['c_1'] = {
        id: 'c_1', track: 't_v1', media: 'm_b',
        in: rt(0, 1), dur: rt(2, 1), start: rt(0, 1),
        fx: ['fx'], speed: rt(1, 1), volume: 1,
      };
      doc.effects['fx'] = { id: 'fx', type: 'user.halve', params: { amount } };
      return doc;
    };

    const luma = async (amount: number, label: string): Promise<number> => {
      const { png } = await renderer.renderFrame(docWith(amount), { at: rt(1, 1), width: 320 });
      const p = join(dir, `${label}.png`);
      await writeFile(p, png);
      const raw = join(dir, `${label}.raw`);
      await run('ffmpeg', ['-y', '-loglevel', 'error', '-i', p, '-f', 'rawvideo', '-pix_fmt', 'rgb24', raw]);
      const buf = await readFile(raw);
      let total = 0;
      for (let i = 0; i < buf.length; i++) total += buf[i]!;
      return total / buf.length;
    };

    const bright = await luma(0, 'user-0');
    const dark = await luma(0.4, 'user-04');
    // The manifest darkens, and its declared range is honoured: the param is
    // clamped to 0..1 by TYPE, never interpolated as text.
    expect(bright - dark).toBeGreaterThan(15);
  }, 180_000);
});

describe('an effect this build does not know', () => {
  it('still renders the picture, and the export SAYS what it skipped', async () => {
    /*
     * Forward compatibility and honesty are not in tension here — the rule is
     * "render it anyway AND say so". A project made on a machine with a .sgfx
     * folder, opened on one without, silently loses a grade otherwise, and the
     * first anyone knows is the delivered file.
     */
    const doc = emptyDocument('p', 'unknown', {
      width: 320, height: 180, fps: rt(30, 1), sampleRate: 48000,
    });
    doc.media['m_b'] = {
      id: 'm_b', path: barsMp4, kind: 'video', dur: rt(2, 1),
      width: 320, height: 180, fps: rt(30, 1), hasAudio: false,
    };
    activeSequence(doc).tracks.push({
      id: 't_v1', kind: 'video', name: 'V1', clips: ['c_1'], muted: false, locked: false,
    });
    doc.clips['c_1'] = {
      id: 'c_1', track: 't_v1', media: 'm_b',
      in: rt(0, 1), dur: rt(1, 1), start: rt(0, 1),
      fx: ['fx_a', 'fx_b'], speed: rt(1, 1), volume: 1,
    };
    doc.effects['fx_a'] = { id: 'fx_a', type: 'simulation.shatter', params: { force: 3 } };
    doc.effects['fx_b'] = { id: 'fx_b', type: 'blur.gaussian', params: { radius: 2, steps: 1 } };

    const out = join(dir, 'unknown-export.mp4');
    const result = await renderer.exportSequence(doc, { outputPath: out, crf: 30 });
    // It rendered — the unknown effect did not fail the export.
    expect(result.outputPath).toBe(out);
    const skipped = (result.warnings ?? []).filter((w) => w.includes('simulation.shatter'));
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toContain('SKIPPED');
    expect(skipped[0]).toContain('effectsFolder');
    // …and a KNOWN effect is not accused of anything.
    expect((result.warnings ?? []).some((w) => w.includes('blur.gaussian'))).toBe(false);
  }, 240_000);
});

describe('sgfxDir + applySgfxRuntime', () => {
  it('prefers SANGAM_SGFX_DIR, then <userData>/effects, then nothing', () => {
    expect(sgfxDir(undefined)).toBeNull();
    expect(sgfxDir('/home/x/.config/Sangam')).toBe(join('/home/x/.config/Sangam', 'effects'));
    process.env['SANGAM_SGFX_DIR'] = '/somewhere/else';
    // A variable the user set wins: someone who pointed it at their own pack
    // meant it.
    expect(sgfxDir('/home/x/.config/Sangam')).toBe('/somewhere/else');
  });

  it('summarises out loud, naming the refusals', () => {
    process.env['SANGAM_SGFX_DIR'] = packDir;
    const runtime = applySgfxRuntime(undefined);
    expect(runtime.summary).toContain(packDir);
    expect(runtime.summary).toContain('REFUSED');
    // The reason is in the line, not only a count — "my effect does not
    // appear" has to be answerable from the boot log alone.
    expect(runtime.summary).toContain('sgfx.shadows_builtin');
  });

  it('says nothing is configured rather than pretending a folder exists', () => {
    expect(applySgfxRuntime(undefined).summary).toContain('no effects folder');
  });
});
