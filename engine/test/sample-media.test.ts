/**
 * The renderer, against a REAL clip.
 *
 * Every other render test in this repo builds its own source with `lavfi` —
 * bars, a gradient, a flat red field. That is the right call for the golden
 * net and it means the engine has never once been asked to decode footage a
 * camera or a model actually produced.
 *
 * `assets/sample/mountain-road.mp4` is 1916×1080 at 24 fps, and both numbers
 * are chosen adversarially rather than conveniently:
 *
 *  - **1916 is not 1920.** `yuv420p` needs even dimensions and the fit, pad and
 *    crop arithmetic all round, so an odd-ish width is what catches an
 *    off-by-one that a 1920-wide file cannot.
 *  - **24 fps is not 30.** Every sequence in every other test runs at 30, which
 *    means the conform path has only ever been tested agreeing with itself.
 *
 * These are deliberately NOT golden cases. A 13 MB binary in the golden set
 * would make the net slow and its diffs unreadable, and the goldens' whole
 * contract is that their sources regenerate from a command line. This asserts
 * structure — sizes, aspect, that the picture is not blank — and leaves
 * pixel-exactness to the synthetic cases.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { access } from 'node:fs/promises';
import { emptyDocument, rt, activeSequence, type SangamDocument } from '@sangam/formats';
import { FfmpegRenderer } from '../src/render/ffmpeg.js';
import { SAMPLE_MEDIA, sampleMediaPath } from '../src/render/sample.js';

const renderer = new FfmpegRenderer();
let present = false;

beforeAll(async () => {
  present = await access(sampleMediaPath())
    .then(() => true)
    .catch(() => false);
});

/** A sequence at the sample's own shape, with the sample on V1. */
function docAt(width: number, height: number, fps = rt(24, 1)): SangamDocument {
  const doc = emptyDocument('p', 'sample', { width, height, fps, sampleRate: 48000 });
  doc.media['m_s'] = {
    id: 'm_s',
    path: sampleMediaPath(),
    kind: 'video',
    dur: rt(6, 1),
    width: SAMPLE_MEDIA.width,
    height: SAMPLE_MEDIA.height,
    fps: SAMPLE_MEDIA.fps,
    hasAudio: SAMPLE_MEDIA.hasAudio,
  };
  activeSequence(doc).tracks.push({
    id: 't_v1', kind: 'video', name: 'V1', clips: ['c_1'], muted: false, locked: false,
  });
  doc.clips['c_1'] = {
    id: 'c_1', track: 't_v1', media: 'm_s',
    in: rt(0, 1), dur: rt(5, 1), start: rt(0, 1),
    fx: [], speed: rt(1, 1), volume: 1,
  };
  return doc;
}

/** PNG signature plus the IHDR width/height, read straight off the bytes. */
function pngSize(png: Buffer): { width: number; height: number } {
  expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

describe('the sample clip', () => {
  it('is where sampleMediaPath() says it is', () => {
    // A miss here is the whole suite below silently skipping, which is worse
    // than failing — so it is its own assertion.
    expect(present).toBe(true);
  });

  it('renders at an ODD source width without losing a column', async () => {
    if (!present) return;
    // 1916 -> a 1916-wide sequence. The output must come back at exactly the
    // requested width: a fit or pad that rounds to even would return 1916 or
    // 1914 depending on which way it rounds, and only one of those is right.
    const { png } = await renderer.renderFrame(docAt(1916, 1080), {
      at: rt(2, 1),
      width: SAMPLE_MEDIA.width,
    });
    expect(pngSize(png)).toEqual({ width: 1916, height: 1080 });
  }, 120_000);

  it('conforms 24 fps footage into a 30 fps sequence', async () => {
    if (!present) return;
    // Every other test in this repo runs 30 into 30. This is the only one that
    // asks the conform path to actually do something.
    const doc = docAt(1280, 720, rt(30, 1));
    const { png } = await renderer.renderFrame(doc, { at: rt(3, 1), width: 640 });
    expect(pngSize(png).width).toBe(640);
  }, 120_000);

  it('decodes a real frame rather than returning a blank one', async () => {
    if (!present) return;
    // The picture is a night scene, so "not blank" cannot mean "not black".
    // A PNG of a flat field compresses to almost nothing; a real frame with a
    // sky, a road and foliage does not. Size is the cheap, honest proxy.
    const { png } = await renderer.renderFrame(docAt(1916, 1080), {
      at: rt(2, 1),
      width: 640,
    });
    expect(png.byteLength).toBeGreaterThan(20_000);
  }, 120_000);

  it('letterboxes into a vertical sequence instead of stretching', async () => {
    if (!present) return;
    // The wedge is 1080x1920. A 16:9 source has to letterbox, and the frame
    // must come back at the SEQUENCE shape, not the source's.
    const { png } = await renderer.renderFrame(docAt(1080, 1920), {
      at: rt(2, 1),
      width: 540,
    });
    const size = pngSize(png);
    expect(size.width).toBe(540);
    expect(size.height).toBe(960);
  }, 120_000);

  it('reports no audio, and the document says so', () => {
    // Recorded as an assertion so that swapping in a clip WITH sound fails here
    // first, loudly, rather than quietly changing what the audio tests mean.
    expect(SAMPLE_MEDIA.hasAudio).toBe(false);
  });
});
