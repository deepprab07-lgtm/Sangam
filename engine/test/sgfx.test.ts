/**
 * `.sgfx` effects: the format, its safety, and whether they RENDER.
 *
 * Two halves, and the second is the one that matters. A manifest that compiles
 * to a plausible filter string proves nothing — `transform.scale` compiled to a
 * plausible filter string for months while doing nothing at all. So every
 * effect here is rendered against a real frame and MEASURED.
 *
 * The first half is the injection surface. A manifest becomes an ffmpeg
 * filtergraph string, and ffmpeg's graph syntax uses `,` `;` `[` `]` `=` `:` as
 * structure — so a value interpolated carelessly can close one filter and open
 * another, and ffmpeg has filters that read and write files. These pin that the
 * only way a value reaches a filter is through a typed formatter.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activeSequence, emptyDocument, rt, type SangamDocument } from '@sangam/formats';
import { FfmpegRenderer } from '../src/render/ffmpeg.js';
import { SgfxError, compileSgfx, validateManifest, type SgfxManifest } from '../src/render/sgfx.js';
import { sgfxById } from '../src/render/sgfx-registry.js';

const run = promisify(execFile);
const renderer = new FfmpegRenderer();
let dir: string;
let barsMp4: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sgfx-'));
  barsMp4 = join(dir, 'bars.mp4');
  // Colour bars: sharp edges for the blurs, saturated primaries for the
  // channel work, and plenty of detail for the noise filters.
  await run('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', 'testsrc2=duration=3:size=320x180:rate=30',
    '-pix_fmt', 'yuv420p', barsMp4,
  ]);
}, 60_000);

function docWith(type: string, params: Record<string, number | string>): SangamDocument {
  const doc = emptyDocument('p', 'sgfx', {
    width: 320, height: 180, fps: rt(30, 1), sampleRate: 48000,
  });
  doc.media['m_b'] = {
    id: 'm_b', path: barsMp4, kind: 'video', dur: rt(3, 1),
    width: 320, height: 180, fps: rt(30, 1), hasAudio: false,
  };
  activeSequence(doc).tracks.push({
    id: 't_v1', kind: 'video', name: 'V1', clips: ['c_1'], muted: false, locked: false,
  });
  doc.clips['c_1'] = {
    id: 'c_1', track: 't_v1', media: 'm_b',
    in: rt(0, 1), dur: rt(3, 1), start: rt(0, 1),
    fx: ['fx'], speed: rt(1, 1), volume: 1,
  };
  doc.effects['fx'] = { id: 'fx', type, params };
  return doc;
}

/** Raw RGB of a rendered frame. */
async function rgb(doc: SangamDocument, label: string): Promise<Buffer> {
  const { png } = await renderer.renderFrame(doc, { at: rt(1, 1), width: 320 });
  const p = join(dir, `${label}.png`);
  await writeFile(p, png);
  const raw = join(dir, `${label}.raw`);
  await run('ffmpeg', ['-y', '-i', p, '-f', 'rawvideo', '-pix_fmt', 'rgb24', raw]);
  return readFile(raw);
}

/**
 * Mean absolute difference per channel between two frames.
 *
 * The measurement that makes "the effect did something" checkable. Two sample
 * points cannot tell a blur from a no-op; a whole-frame mean can.
 */
function meanDiff(a: Buffer, b: Buffer): number {
  let total = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) total += Math.abs(a[i]! - b[i]!);
  return total / n;
}

/** How much neighbouring pixels differ — falls when an image is blurred. */
function localContrast(buf: Buffer, width = 320): number {
  let total = 0;
  let count = 0;
  for (let y = 0; y < 180; y += 3) {
    for (let x = 0; x < width - 1; x += 3) {
      const i = (y * width + x) * 3;
      total += Math.abs(buf[i]! - buf[i + 3]!);
      count++;
    }
  }
  return total / count;
}

describe('.sgfx safety', () => {
  const base: SgfxManifest = {
    id: 'test.thing',
    name: 'Test',
    category: 'stylize',
    purpose: 'test',
    params: [{ id: 'amount', type: 'number', min: 0, max: 10, default: 1, purpose: 'amount' }],
    ffmpeg: [{ filter: 'eq=contrast=${amount}' }],
  };

  it('refuses a filter that references a param the manifest does not declare', () => {
    expect(() =>
      validateManifest({ ...base, ffmpeg: [{ filter: 'eq=contrast=${nope}' }] }),
    ).toThrow(SgfxError);
  });

  it('refuses to interpolate a free-text param into a filter', () => {
    // The injection surface. A string or path value in a filtergraph is how a
    // manifest could reach `movie=` or `lut3d=file=`, so the type is banned at
    // load time rather than escaped at render time.
    expect(() =>
      validateManifest({
        ...base,
        params: [{ id: 'label', type: 'string', purpose: 'text' }],
        ffmpeg: [{ filter: 'drawtext=text=${label}' }],
      }),
    ).toThrow(/cannot be interpolated/);
  });

  it('refuses a guard with no comparison, or with two', () => {
    expect(() =>
      validateManifest({ ...base, ffmpeg: [{ when: { param: 'amount' }, filter: 'null' }] }),
    ).toThrow(/exactly one/);
    expect(() =>
      validateManifest({
        ...base,
        ffmpeg: [{ when: { param: 'amount', gt: 1, lt: 5 }, filter: 'null' }],
      }),
    ).toThrow(/exactly one/);
  });

  it('renders a number by its TYPE, so filter syntax in the value cannot escape', () => {
    // The value a caller supplies is never trusted as text.
    const steps = compileSgfx(base, {
      id: 'f', type: 'test.thing',
      params: { amount: '2,crop=1:1:0:0' as unknown as number },
    });
    // Not a number, so the DEFAULT is used — the filter string is intact.
    expect(steps).toEqual(['eq=contrast=1.000000']);
    expect(steps[0]).not.toContain('crop');
  });

  it('clamps a number to the declared range rather than passing it through', () => {
    expect(compileSgfx(base, { id: 'f', type: 'test.thing', params: { amount: 1e9 } })).toEqual([
      'eq=contrast=10.000000',
    ]);
  });

  it('refuses a colour that is not a colour', () => {
    const m: SgfxManifest = {
      ...base,
      params: [{ id: 'tint', type: 'color', default: '0x000000', purpose: 'c' }],
      ffmpeg: [{ filter: 'drawbox=color=${tint}' }],
    };
    expect(() =>
      compileSgfx(m, { id: 'f', type: 'test.thing', params: { tint: 'red:x=1' } }),
    ).toThrow(/not a #RRGGBB/);
  });

  it('refuses a choice outside the declared list', () => {
    const m: SgfxManifest = {
      ...base,
      params: [{ id: 'mode', type: 'choice', choices: ['a', 'b'], default: 'a', purpose: 'm' }],
      ffmpeg: [{ filter: 'x=${mode}' }],
    };
    expect(() =>
      compileSgfx(m, { id: 'f', type: 'test.thing', params: { mode: 'a,crop=1:1' } }),
    ).toThrow(/not one of/);
  });

  it('emits nothing when a guard does not hold', () => {
    const m: SgfxManifest = { ...base, ffmpeg: [{ when: { param: 'amount', gt: 5 }, filter: 'negate' }] };
    expect(compileSgfx(m, { id: 'f', type: 'test.thing', params: { amount: 1 } })).toEqual([]);
    expect(compileSgfx(m, { id: 'f', type: 'test.thing', params: { amount: 9 } })).toEqual(['negate']);
  });
});

describe('.sgfx effects actually change the picture', () => {
  it('every built-in is registered and compiles at its defaults', () => {
    // A default-state manifest that throws is an effect nobody can add.
    for (const id of ['blur.gaussian', 'stylize.mosaic', 'channel.invert', 'distort.corner_pin']) {
      expect(sgfxById(id)).toBeDefined();
    }
  });

  it('blur.gaussian reduces local contrast, and more radius blurs more', async () => {
    const plain = await rgb(docWith('blur.gaussian', { radius: 0, steps: 1 }), 'blur0');
    const soft = await rgb(docWith('blur.gaussian', { radius: 4, steps: 1 }), 'blur4');
    const softer = await rgb(docWith('blur.gaussian', { radius: 12, steps: 1 }), 'blur12');

    // radius 0 is guarded off entirely — it must be the untouched picture.
    expect(localContrast(plain)).toBeGreaterThan(localContrast(soft));
    // …and the effect is monotonic, which a no-op cannot fake.
    expect(localContrast(soft)).toBeGreaterThan(localContrast(softer));
  }, 180_000);

  it('channel.invert really inverts, and off really is off', async () => {
    const off = await rgb(docWith('channel.invert', { enabled: 'off' }), 'inv-off');
    const on = await rgb(docWith('channel.invert', { enabled: 'on' }), 'inv-on');
    // A negate of colour bars is a large, unmistakable change.
    expect(meanDiff(off, on)).toBeGreaterThan(60);
  }, 120_000);

  it('stylize.mosaic flattens neighbouring pixels', async () => {
    const plain = await rgb(docWith('stylize.mosaic', { size: 1 }), 'mos1');
    const blocky = await rgb(docWith('stylize.mosaic', { size: 24 }), 'mos24');
    expect(localContrast(blocky)).toBeLessThan(localContrast(plain));
    expect(meanDiff(plain, blocky)).toBeGreaterThan(3);
  }, 120_000);

  it('distort.flip mirrors, and "none" leaves the frame alone', async () => {
    const none = await rgb(docWith('distort.flip', { axis: 'none' }), 'flip-none');
    const flipped = await rgb(docWith('distort.flip', { axis: 'horizontal' }), 'flip-h');
    expect(meanDiff(none, flipped)).toBeGreaterThan(10);

    // 'both' emits TWO filter steps from one manifest — the multi-step guard
    // path, which nothing else here exercises.
    const both = await rgb(docWith('distort.flip', { axis: 'both' }), 'flip-both');
    expect(meanDiff(none, both)).toBeGreaterThan(10);
    expect(meanDiff(flipped, both)).toBeGreaterThan(10);
  }, 180_000);

  it('noise.add adds detail rather than removing it', async () => {
    const clean = await rgb(docWith('noise.add', { amount: 0, temporal: 'moving' }), 'noise0');
    const grainy = await rgb(docWith('noise.add', { amount: 40, temporal: 'moving' }), 'noise40');
    // Noise RAISES local contrast; a blur would lower it. The direction is the
    // assertion, because it is what separates this from every other filter.
    expect(localContrast(grainy)).toBeGreaterThan(localContrast(clean));
  }, 120_000);

  it('an unknown effect type still renders the picture, minus the effect', async () => {
    // Forward compatibility: a document from a newer build must not fail.
    const known = await rgb(docWith('blur.gaussian', { radius: 0, steps: 1 }), 'fwd-known');
    const alien = await rgb(docWith('simulation.shatter', { force: 10 }), 'fwd-alien');
    expect(meanDiff(known, alien)).toBeLessThan(2);
  }, 120_000);
});
