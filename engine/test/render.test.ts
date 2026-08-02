import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  emptyDocument,
  rt,
  type CaptionTrack,
  type ClipId,
  type MediaId,
  type RationalTime,
  type SangamDocument,
  activeSequence,
} from '@sangam/formats';
import { FfmpegRenderer } from '../src/render/ffmpeg.js';
import { bundledFontDir } from '../src/render/fonts.js';
import { effectFilters } from '../src/render/effects.js';
import { BUILTIN_SGFX } from '../src/render/sgfx-builtin.js';
import { allEffectSpecs } from '../src/render/catalog.js';
import { applyFilterCaps, declinedEffects, setFilterCaps } from '../src/render/filter-caps.js';

const execFileAsync = promisify(execFile);

/**
 * The Devanagari face these cases draw with.
 *
 * It used to be `/usr/share/fonts/truetype/freefont/FreeSerif.ttf`, which is a
 * Debian path: on Windows the file is absent, `resolveFont` substitutes, and
 * the case was no longer testing what it said. Worse, a font the renderer
 * cannot open is exactly how a drawtext ends up asking FONTCONFIG for a
 * default — and on Windows fontconfig has no config file to load, so the
 * render dies with `Cannot load default config file` instead of a font error.
 * The bundle exists on every platform; use it.
 */
const DEV_FONT = join(bundledFontDir(), 'NotoSansDevanagari-Regular.ttf');

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let mediaDir: string;
let testMp4: string;
let redMp4: string;
let greyMp4: string;
let stillPng: string;
const renderer = new FfmpegRenderer();

async function ffmpeg(args: string[]): Promise<void> {
  await execFileAsync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
}

beforeAll(async () => {
  mediaDir = await mkdtemp(join(tmpdir(), 'sangam-render-test-'));
  testMp4 = join(mediaDir, 'test.mp4');
  redMp4 = join(mediaDir, 'red.mp4');
  greyMp4 = join(mediaDir, 'grey.mp4');
  stillPng = join(mediaDir, 'still.png');
  // Moving test pattern with a sine tone (the "real footage" stand-in).
  await ffmpeg([
    '-f', 'lavfi', '-i', 'testsrc2=duration=10:size=640x360:rate=30',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=10:sample_rate=48000',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-shortest', testMp4,
  ]);
  // Solid red clip, no audio.
  await ffmpeg([
    '-f', 'lavfi', '-i', 'color=c=red:duration=10:size=640x360:rate=30',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p', redMp4,
  ]);
  // Solid green-screen clip for the keyer tests.
  await ffmpeg([
    '-f', 'lavfi', '-i', 'color=c=0x00FF00:duration=10:size=640x360:rate=30',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p',
    join(mediaDir, 'green.mp4'),
  ]);
  // Mid-grey clip: the base layer for blend-mode tests.
  await ffmpeg([
    '-f', 'lavfi', '-i', 'color=c=0x808080:duration=10:size=640x360:rate=30',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p',
    join(mediaDir, 'grey.mp4'),
  ]);
  // Two more flat greys, chosen so a blend of them can be computed by hand:
  // see the "blend operand order" test.
  for (const [level, name] of [[0xc0, 'grey192.mp4'], [0x60, 'grey96.mp4']] as const) {
    const hex = level.toString(16).padStart(2, '0').repeat(3);
    await ffmpeg([
      '-f', 'lavfi', '-i', `color=c=0x${hex}:duration=10:size=640x360:rate=30`,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p',
      join(mediaDir, name),
    ]);
  }
  // Two flat, saturated halves — red on the left, green on the right. The
  // §4.5 secondaries need a picture where one hue can be isolated and the
  // other must stay untouched.
  await ffmpeg([
    '-f', 'lavfi', '-i', 'color=c=red:duration=10:size=320x360:rate=30',
    '-f', 'lavfi', '-i', 'color=c=0x00C000:duration=10:size=320x360:rate=30',
    '-filter_complex', '[0:v][1:v]hstack,format=yuv420p',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18',
    join(mediaDir, 'halves.mp4'),
  ]);
  // A PNG still from one testsrc2 frame.
  await ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30', '-frames:v', '1', stillPng]);
}, 120_000);

afterAll(async () => {
  await rm(mediaDir, { recursive: true, force: true });
});

interface ClipSpec {
  id: ClipId;
  media: MediaId;
  start: RationalTime;
  dur: RationalTime;
  in?: RationalTime;
  speed?: RationalTime;
  volume?: number;
  crop?: {
    left: number;
    top: number;
    right: number;
    bottom: number;
    radius: number;
    feather?: number;
    zoom?: boolean;
  };
}

function makeDoc(opts: {
  width: number;
  height: number;
  clips: ClipSpec[];
  captions?: CaptionTrack[];
}): SangamDocument {
  const doc = emptyDocument('proj_render', 'Render', {
    width: opts.width,
    height: opts.height,
    fps: rt(30, 1),
    sampleRate: 48000,
  });
  doc.media['m_test'] = {
    id: 'm_test', path: testMp4, kind: 'video', dur: rt(10, 1),
    width: 640, height: 360, fps: rt(30, 1), hasAudio: true,
  };
  doc.media['m_red'] = {
    id: 'm_red', path: redMp4, kind: 'video', dur: rt(10, 1),
    width: 640, height: 360, fps: rt(30, 1), hasAudio: false,
  };
  doc.media['m_halves'] = {
    id: 'm_halves', path: join(mediaDir, 'halves.mp4'), kind: 'video', dur: rt(10, 1),
    width: 640, height: 360, fps: rt(30, 1), hasAudio: false,
  };
  doc.media['m_still'] = {
    id: 'm_still', path: stillPng, kind: 'image', dur: rt(1, 1),
    width: 640, height: 360, hasAudio: false,
  };
  activeSequence(doc).tracks.push({
    id: 't_v1', kind: 'video', name: 'V1',
    clips: opts.clips.map((c) => c.id), muted: false, locked: false,
  });
  for (const c of opts.clips) {
    doc.clips[c.id] = {
      id: c.id, track: 't_v1', media: c.media,
      in: c.in ?? rt(0, 1), dur: c.dur, start: c.start,
      fx: [], speed: c.speed ?? rt(1, 1), volume: c.volume ?? 1,
      ...(c.crop !== undefined ? { crop: c.crop } : {}),
    };
  }
  if (opts.captions) activeSequence(doc).captionTracks = opts.captions;
  return doc;
}

function hinglishCaptions(): CaptionTrack {
  return {
    id: 'cap_1',
    style: 'karaoke_fill',
    lang: 'hi-Latn',
    verticalPosition: 0.82,
    items: [
      { id: 'w_1', text: 'kya', start: rt(1, 2), dur: rt(2, 3), line: 0 },
      { id: 'w_2', text: 'haal', start: rt(7, 6), dur: rt(2, 3), line: 0 },
      { id: 'w_3', text: 'hai', start: rt(11, 6), dur: rt(2, 3), line: 0 },
      { id: 'w_4', text: 'dusri', start: rt(13, 5), dur: rt(2, 5), line: 1 },
      { id: 'w_5', text: 'line', start: rt(3, 1), dur: rt(2, 5), line: 1 },
    ],
  };
}

/**
 * The blended stack used by the operand-order tests: a flat 0x606060 base
 * with a flat 0xC0C0C0 layer above it, both 640x360 into a 320x180
 * sequence, so every pixel of the result is the same hand-computable value.
 */
const grainStack = (): SangamDocument => {
  const doc = makeDoc({
    width: 320,
    height: 180,
    clips: [{ id: 'c_1', media: 'm_g96', start: rt(0, 1), dur: rt(4, 1) }],
  });
  doc.media['m_g96'] = {
    id: 'm_g96', path: join(mediaDir, 'grey96.mp4'), kind: 'video', dur: rt(10, 1),
    width: 640, height: 360, fps: rt(30, 1), hasAudio: false,
  };
  doc.media['m_g192'] = {
    id: 'm_g192', path: join(mediaDir, 'grey192.mp4'), kind: 'video', dur: rt(10, 1),
    width: 640, height: 360, fps: rt(30, 1), hasAudio: false,
  };
  activeSequence(doc).tracks.push({ id: 't_v2', kind: 'video', name: 'V2', clips: ['c_top'], muted: false, locked: false });
  doc.clips['c_top'] = {
    id: 'c_top', track: 't_v2', media: 'm_g192', in: rt(0, 1), dur: rt(4, 1), start: rt(0, 1),
    fx: [], speed: rt(1, 1), volume: 1, blend: 'grain_extract' as never,
  };
  return doc;
};

/**
 * The hand computation both operand-order tests assert, in one place.
 *
 * ffmpeg's `blend` takes the TOP layer as its FIRST input; vf_blend writes
 * every formula as f(A, B) with A = top and B = bottom. `grainextract` is
 *
 *     out = clip(A - B + 128)
 *
 * (verified against ffmpeg 6.1: blend(192, 96) = 224 = 192 - 96 + 128, and
 * blend(96, 192) = 32).
 *
 * The composite is yuv420p, so the blend runs per plane on limited-range
 * BT.601 luma, Y = 16 + 219 * V / 255:
 *
 *     layer  RGB 192  ->  Y = 16 + 219*192/255 = 180.9  ->  181
 *     base   RGB  96  ->  Y = 16 + 219* 96/255 =  98.4  ->   98
 *
 * Layer on top (correct):   181 - 98 + 128 = 211  ->  RGB (211-16)*255/219 = 227.0
 * Operands swapped (bug):    98 - 181 + 128 =  45  ->  RGB  (45-16)*255/219 =  33.8
 *
 * Chroma is why this uses grain extract and not colour burn: both inputs
 * are neutral (U = V = 128), and grain extract maps 128,128 -> 128, so the
 * result stays grey and the luma arithmetic above is the whole story.
 * BURN(128,128) = 255 - (127<<8)/128 = 1, which clips hard in RGB and
 * cannot be checked by hand at all.
 */
const GRAIN_TOP_ON_TOP = 227;
const GRAIN_OPERANDS_SWAPPED = 34;

function pngSize(png: Buffer): { width: number; height: number } {
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

/** Decode a PNG to raw rgb24 bytes via ffmpeg (row-major, 3 bytes per pixel). */
async function pngToRaw(png: Buffer): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'sangam-testpx-'));
  try {
    const p = join(dir, 'in.png');
    await writeFile(p, png);
    const { stdout } = await execFileAsync(
      'ffmpeg',
      ['-hide_banner', '-loglevel', 'error', '-i', p, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'],
      { encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 },
    );
    return stdout;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function px(raw: Buffer, width: number, x: number, y: number): [number, number, number] {
  const o = (y * width + x) * 3;
  return [raw[o]!, raw[o + 1]!, raw[o + 2]!];
}

/** Pull one decoded frame from an exported file at `atSeconds` as a PNG. */
async function extractFrame(path: string, atSeconds: number): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'sangam-exportframe-'));
  try {
    const outPath = join(dir, 'frame.png');
    // Output-side seek (after -i): decode-accurate, fine for these short clips.
    await ffmpeg([
      '-i', path,
      '-ss', atSeconds.toFixed(6),
      '-frames:v', '1',
      '-f', 'image2',
      '-c:v', 'png',
      outPath,
    ]);
    return await readFile(outPath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('FfmpegRenderer.renderFrame', () => {
  it('returns a PNG with expected dimensions and the clip color at center', async () => {
    const doc = makeDoc({
      width: 640,
      height: 360,
      clips: [{ id: 'c_1', media: 'm_red', start: rt(0, 1), dur: rt(5, 1) }],
    });
    const frame = await renderer.renderFrame(doc, { at: rt(1, 1), width: 320 });
    expect(frame.png.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
    expect(pngSize(frame.png)).toEqual({ width: 320, height: 180 });
    expect(frame.widthPx).toBe(320);
    expect(frame.heightPx).toBe(180);
    expect(frame.atSeconds).toBe(1);

    const raw = await pngToRaw(frame.png);
    const [r, g, b] = px(raw, 320, 160, 90);
    expect(r).toBeGreaterThan(200);
    expect(g).toBeLessThan(60);
    expect(b).toBeLessThan(60);
  }, 60_000);

  it('letterboxes a 16:9 source centered in a 9:16 sequence', async () => {
    const doc = makeDoc({
      width: 1080,
      height: 1920,
      clips: [{ id: 'c_1', media: 'm_red', start: rt(0, 1), dur: rt(5, 1) }],
    });
    const frame = await renderer.renderFrame(doc, { at: rt(1, 1), width: 540 });
    expect(pngSize(frame.png)).toEqual({ width: 540, height: 960 });

    const raw = await pngToRaw(frame.png);
    // Black strip above the centered source.
    const top = px(raw, 540, 270, 8);
    expect(Math.max(...top)).toBeLessThanOrEqual(20);
    // Source pixels (red) in the middle.
    const [r, g, b] = px(raw, 540, 270, 480);
    expect(r).toBeGreaterThan(200);
    expect(g).toBeLessThan(60);
    expect(b).toBeLessThan(60);
  }, 60_000);

  it('composes the clip even when the time falls between source frames', async () => {
    // 0.95s at 30fps is frame 28.5 — the -ss seek lands off the frame grid,
    // the first decoded frame carries a small positive PTS, and without PTS
    // rebasing the overlay emits the bare black base (the contact-sheet
    // black-tile bug caught by visual verification).
    const doc = makeDoc({
      width: 640,
      height: 360,
      clips: [{ id: 'c_1', media: 'm_red', start: rt(0, 1), dur: rt(5, 1) }],
    });
    const frame = await renderer.renderFrame(doc, { at: rt(19, 20), width: 320 });
    const raw = await pngToRaw(frame.png);
    const [r, g, b] = px(raw, 320, 160, 90);
    expect(r).toBeGreaterThan(200);
    expect(g).toBeLessThan(60);
    expect(b).toBeLessThan(60);
  }, 60_000);

  it('applies color.basic effects (Lumetri Basic v1)', async () => {
    const doc = makeDoc({
      width: 640,
      height: 360,
      clips: [{ id: 'c_1', media: 'm_red', start: rt(0, 1), dur: rt(5, 1) }],
    });
    doc.effects['fx_desat'] = {
      id: 'fx_desat',
      type: 'color.basic',
      params: { saturation: -100 },
    };
    doc.clips['c_1']!.fx = ['fx_desat'];
    const frame = await renderer.renderFrame(doc, { at: rt(1, 1), width: 320 });
    const raw = await pngToRaw(frame.png);
    const [r, g, b] = px(raw, 320, 160, 90);
    // Fully desaturated red becomes gray: channels converge.
    expect(Math.abs(r - g)).toBeLessThan(12);
    expect(Math.abs(g - b)).toBeLessThan(12);
    expect(r).toBeGreaterThan(30); // not black — luminance survives

    // Unknown effect types are ignored, not fatal.
    doc.effects['fx_future'] = { id: 'fx_future', type: 'wormhole.warp', params: {} };
    doc.clips['c_1']!.fx = ['fx_future'];
    const frame2 = await renderer.renderFrame(doc, { at: rt(1, 1), width: 320 });
    const raw2 = await pngToRaw(frame2.png);
    const [r2, g2] = px(raw2, 320, 160, 90);
    expect(r2).toBeGreaterThan(200);
    expect(g2).toBeLessThan(60);
  }, 60_000);

  it('applies a .cube LUT via color.lut (inverse LUT turns red into cyan)', async () => {
    // A 2-point 3D LUT that inverts every channel: output = 1 - input.
    const lines = ['LUT_3D_SIZE 2'];
    for (const b of [0, 1]) for (const g of [0, 1]) for (const r of [0, 1]) {
      lines.push(`${1 - r} ${1 - g} ${1 - b}`);
    }
    const lutPath = join(mediaDir, 'invert.cube');
    await writeFile(lutPath, lines.join('\n') + '\n', 'utf8');

    const doc = makeDoc({
      width: 640,
      height: 360,
      clips: [{ id: 'c_1', media: 'm_red', start: rt(0, 1), dur: rt(5, 1) }],
    });
    doc.effects['fx_lut'] = { id: 'fx_lut', type: 'color.lut', params: { path: lutPath } };
    doc.clips['c_1']!.fx = ['fx_lut'];
    const frame = await renderer.renderFrame(doc, { at: rt(1, 1), width: 320 });
    const raw = await pngToRaw(frame.png);
    const [r, g, b] = px(raw, 320, 160, 90);
    // Inverted red = cyan.
    expect(r).toBeLessThan(70);
    expect(g).toBeGreaterThan(180);
    expect(b).toBeGreaterThan(180);
  }, 60_000);

  it('applies color.wheels and color.vignette (blue midtone push, darkened corner)', async () => {
    const doc = makeDoc({
      width: 640,
      height: 360,
      clips: [{ id: 'c_1', media: 'm_test', start: rt(0, 1), dur: rt(5, 1) }],
    });
    doc.effects['fx_wheels'] = {
      id: 'fx_wheels',
      type: 'color.wheels',
      params: { midB: 80 },
    };
    doc.effects['fx_vig'] = { id: 'fx_vig', type: 'color.vignette', params: { amount: 100 } };
    doc.clips['c_1']!.fx = ['fx_wheels', 'fx_vig'];

    const graded = await renderer.renderFrame(doc, { at: rt(1, 1), width: 320 });
    doc.clips['c_1']!.fx = [];
    const plain = await renderer.renderFrame(doc, { at: rt(1, 1), width: 320 });
    const rawGraded = await pngToRaw(graded.png);
    const rawPlain = await pngToRaw(plain.png);
    // Corner pixel darkens under the vignette.
    const cornerG = px(rawGraded, 320, 6, 6);
    const cornerP = px(rawPlain, 320, 6, 6);
    const lum = ([r, g, b]: number[]): number => r + g + b;
    expect(lum(cornerG as unknown as number[])).toBeLessThan(lum(cornerP as unknown as number[]) * 0.7 + 30);
  }, 60_000);

  it('composes transitions on cuts (dip-to-black at the cut midpoint)', async () => {
    const doc = makeDoc({
      width: 640,
      height: 360,
      clips: [
        // Outgoing red clip 0–4 (source 0–4 of 10s media: out-handle exists).
        { id: 'c_a', media: 'm_red', start: rt(0, 1), dur: rt(4, 1) },
        // Incoming testsrc clip 4–8 reading source from 5s (pre-handle exists).
        { id: 'c_b', media: 'm_test', start: rt(4, 1), dur: rt(4, 1), in: rt(5, 1) },
      ],
    });
    doc.transitions = {
      tr_1: { id: 'tr_1', track: 't_v1', fromClip: 'c_a', kind: 'dip_black', dur: rt(1, 1) },
    };

    // Outside the window: pure outgoing clip.
    const before = await renderer.renderFrame(doc, { at: rt(3, 1), width: 320 });
    const rawBefore = await pngToRaw(before.png);
    const [rB] = px(rawBefore, 320, 160, 90);
    expect(rB).toBeGreaterThan(200);

    // At the cut (progress 0.5 of dip-to-black): heavily darkened toward
    // black (xfade's fadeblack curve is not exactly 0 at p=0.5).
    const mid = await renderer.renderFrame(doc, { at: rt(4, 1), width: 320 });
    const rawMid = await pngToRaw(mid.png);
    const [rM, gM, bM] = px(rawMid, 320, 160, 90);
    expect(Math.max(rM, gM, bM)).toBeLessThan(100);
    expect(rM).toBeLessThan(rB - 100);

    // Determinism through the transition path.
    const midAgain = await renderer.renderFrame(doc, { at: rt(4, 1), width: 320 });
    expect(midAgain.png.equals(mid.png)).toBe(true);
  }, 60_000);

  it('keys out green with key.ultra so the layer below shows through', async () => {
    const doc = makeDoc({
      width: 640,
      height: 360,
      clips: [{ id: 'c_bg', media: 'm_red', start: rt(0, 1), dur: rt(5, 1) }],
    });
    // Second video track above, fully green, keyed.
    doc.media['m_green'] = {
      id: 'm_green',
      path: doc.media['m_red']!.path.replace('red', 'green'),
      kind: 'video',
      dur: rt(5, 1),
      hasAudio: false,
    };
    activeSequence(doc).tracks.push({ id: 't_v2', kind: 'video', name: 'V2', clips: ['c_fg'], muted: false, locked: false });
    doc.clips['c_fg'] = {
      id: 'c_fg',
      track: 't_v2',
      media: 'm_green',
      in: rt(0, 1),
      dur: rt(5, 1),
      start: rt(0, 1),
      fx: ['fx_key'],
      speed: rt(1, 1),
      volume: 1,
    };
    doc.effects['fx_key'] = {
      id: 'fx_key',
      type: 'key.ultra',
      params: { keyColor: '#00FF00', tolerance: 40, softness: 10, spill: 50 },
    };
    const frame = await renderer.renderFrame(doc, { at: rt(1, 1), width: 320 });
    const raw = await pngToRaw(frame.png);
    const [r, g, b] = px(raw, 320, 160, 90);
    // Green keyed out: the red background shows through.
    expect(r).toBeGreaterThan(180);
    expect(g).toBeLessThan(80);
    expect(b).toBeLessThan(80);
  }, 60_000);

  it('applies color.hsl_secondary to the keyed hue only (green desaturates, red stays)', async () => {
    const doc = makeDoc({
      width: 640,
      height: 360,
      clips: [{ id: 'c_1', media: 'm_halves', start: rt(0, 1), dur: rt(5, 1) }],
    });
    doc.effects['fx_hsl'] = {
      id: 'fx_hsl',
      type: 'color.hsl_secondary',
      // Key the green band and strip its saturation.
      params: { hue: 120, hueRange: 40, satMin: 20, satMax: 100, lumaMin: 0, lumaMax: 100, softness: 10, saturation: -100 },
    };
    doc.clips['c_1']!.fx = ['fx_hsl'];

    const frame = await renderer.renderFrame(doc, { at: rt(1, 1), width: 640 });
    const raw = await pngToRaw(frame.png);
    // Left half (red) is untouched by a green key.
    const [rL, gL, bL] = px(raw, 640, 100, 180);
    expect(rL).toBeGreaterThan(200);
    expect(Math.max(gL, bL)).toBeLessThan(60);
    // Right half (green) collapses to grey: the three channels converge.
    const [rR, gR, bR] = px(raw, 640, 540, 180);
    expect(Math.max(rR, gR, bR) - Math.min(rR, gR, bR)).toBeLessThan(20);

    // Deterministic through the branch + generated LUT.
    const again = await renderer.renderFrame(doc, { at: rt(1, 1), width: 640 });
    expect(again.png.equals(frame.png)).toBe(true);
  }, 60_000);

  it('shows the HSL Secondary matte itself when showMask is set', async () => {
    const doc = makeDoc({
      width: 640,
      height: 360,
      clips: [{ id: 'c_1', media: 'm_halves', start: rt(0, 1), dur: rt(5, 1) }],
    });
    doc.effects['fx_hsl'] = {
      id: 'fx_hsl',
      type: 'color.hsl_secondary',
      params: { hue: 120, hueRange: 40, satMin: 20, softness: 10, showMask: true },
    };
    doc.clips['c_1']!.fx = ['fx_hsl'];
    const raw = await pngToRaw((await renderer.renderFrame(doc, { at: rt(1, 1), width: 640 })).png);
    expect(px(raw, 640, 100, 180)[0]).toBeLessThan(30); // red: outside the key
    expect(px(raw, 640, 540, 180)[0]).toBeGreaterThan(225); // green: inside it
  }, 60_000);

  it('rotates one hue with color.hue_curves and leaves the others alone', async () => {
    const doc = makeDoc({
      width: 640,
      height: 360,
      clips: [{ id: 'c_1', media: 'm_halves', start: rt(0, 1), dur: rt(5, 1) }],
    });
    // Hue vs Hue at the green node, +100 = +60 degrees → green becomes cyan.
    doc.effects['fx_hc'] = { id: 'fx_hc', type: 'color.hue_curves', params: { hueG: 100 } };
    doc.clips['c_1']!.fx = ['fx_hc'];
    const raw = await pngToRaw((await renderer.renderFrame(doc, { at: rt(1, 1), width: 640 })).png);
    const [rL, gL, bL] = px(raw, 640, 100, 180);
    expect(rL).toBeGreaterThan(200);
    expect(Math.max(gL, bL)).toBeLessThan(60);
    const [rR, gR, bR] = px(raw, 640, 540, 180);
    expect(rR).toBeLessThan(60);
    expect(gR).toBeGreaterThan(90);
    expect(bR).toBeGreaterThan(90);
  }, 60_000);

  it('keys with the full Ultra Key v2 model and can show the alpha matte', async () => {
    const doc = makeDoc({
      width: 640,
      height: 360,
      clips: [{ id: 'c_bg', media: 'm_red', start: rt(0, 1), dur: rt(5, 1) }],
    });
    doc.media['m_green'] = {
      id: 'm_green',
      path: doc.media['m_red']!.path.replace('red', 'green'),
      kind: 'video',
      dur: rt(5, 1),
      hasAudio: false,
    };
    activeSequence(doc).tracks.push({ id: 't_v2', kind: 'video', name: 'V2', clips: ['c_fg'], muted: false, locked: false });
    doc.clips['c_fg'] = {
      id: 'c_fg', track: 't_v2', media: 'm_green', in: rt(0, 1), dur: rt(5, 1),
      start: rt(0, 1), fx: ['fx_key'], speed: rt(1, 1), volume: 1,
    };
    // Every v2 group at once: matte generation, cleanup and spill suppression.
    doc.effects['fx_key'] = {
      id: 'fx_key',
      type: 'key.ultra',
      params: {
        keyColor: '#00FF00', tolerance: 50, transparency: 50, pedestal: 10,
        choke: 30, soften: 20, contrast: 40, midPoint: 50,
        spill: 60, range: 40, luma: 20, desaturate: 80,
      },
    };
    const raw = await pngToRaw((await renderer.renderFrame(doc, { at: rt(1, 1), width: 320 })).png);
    const [r, g, b] = px(raw, 320, 160, 90);
    expect(r).toBeGreaterThan(180);
    expect(Math.max(g, b)).toBeLessThan(80);

    // Transparency at 100 makes the whole matte transparent — the background
    // is all that is left, which proves the alpha lut is really driving alpha.
    doc.effects['fx_key']!.params['transparency'] = 100;
    const clear = await pngToRaw((await renderer.renderFrame(doc, { at: rt(1, 1), width: 320 })).png);
    expect(px(clear, 320, 160, 90)[0]).toBeGreaterThan(180);

    // Alpha view: black where the key removed pixels, white where it kept them.
    doc.effects['fx_key']!.params['transparency'] = 50;
    doc.effects['fx_key']!.params['output'] = 'alpha';
    const matte = await pngToRaw((await renderer.renderFrame(doc, { at: rt(1, 1), width: 320 })).png);
    expect(px(matte, 320, 160, 90)[0]).toBeLessThan(30);
  }, 90_000);

  it('leaves a v1 Ultra Key document rendering exactly as before', async () => {
    const doc = makeDoc({
      width: 640,
      height: 360,
      clips: [{ id: 'c_bg', media: 'm_red', start: rt(0, 1), dur: rt(5, 1) }],
    });
    doc.media['m_green'] = {
      id: 'm_green', path: doc.media['m_red']!.path.replace('red', 'green'),
      kind: 'video', dur: rt(5, 1), hasAudio: false,
    };
    activeSequence(doc).tracks.push({ id: 't_v2', kind: 'video', name: 'V2', clips: ['c_fg'], muted: false, locked: false });
    doc.clips['c_fg'] = {
      id: 'c_fg', track: 't_v2', media: 'm_green', in: rt(0, 1), dur: rt(5, 1),
      start: rt(0, 1), fx: ['fx_key'], speed: rt(1, 1), volume: 1,
    };
    doc.effects['fx_key'] = {
      id: 'fx_key', type: 'key.ultra',
      params: { keyColor: '#00FF00', tolerance: 40, softness: 10, spill: 50 },
    };
    const v1 = await renderer.renderFrame(doc, { at: rt(1, 1), width: 320 });
    // Adding the v2 defaults must not change a single pixel.
    Object.assign(doc.effects['fx_key']!.params, { transparency: 50, midPoint: 50, pedestal: 0, choke: 0, soften: 0, contrast: 0 });
    const v2 = await renderer.renderFrame(doc, { at: rt(1, 1), width: 320 });
    expect(v2.png.equals(v1.png)).toBe(true);
  }, 90_000);

  it('renders Lumetri-class scopes from the composed frame', async () => {
    const doc = makeDoc({
      width: 640,
      height: 360,
      clips: [{ id: 'c_1', media: 'm_red', start: rt(0, 1), dur: rt(5, 1) }],
    });
    for (const kind of ['waveform', 'vectorscope', 'histogram'] as const) {
      const scope = await renderer.renderScope(doc, { at: rt(1, 1), kind, width: 320 });
      expect(scope.png.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
      expect(scope.widthPx).toBe(320);
      expect(scope.heightPx).toBeGreaterThan(10);
    }
  }, 60_000);

  it('renders rounded crop corners as transparent (base shows through)', async () => {
    const crop = { left: 0, top: 0, right: 0, bottom: 0, radius: 80 };
    const doc = makeDoc({
      width: 640,
      height: 360,
      clips: [{ id: 'c_1', media: 'm_red', start: rt(0, 1), dur: rt(5, 1), crop }],
    });
    const frame = await renderer.renderFrame(doc, { at: rt(1, 1), width: 640 });
    const raw = await pngToRaw(frame.png);
    // Corner clipped by the radius → the black base canvas shows through.
    const corner = px(raw, 640, 3, 3);
    expect(Math.max(...corner)).toBeLessThanOrEqual(20);
    // Center untouched.
    const [r, g, b] = px(raw, 640, 320, 180);
    expect(r).toBeGreaterThan(200);
    expect(g).toBeLessThan(60);
    expect(b).toBeLessThan(60);
    // Mid-edge (left, vertically centered) is outside the corner arcs → red.
    const [er] = px(raw, 640, 3, 180);
    expect(er).toBeGreaterThan(200);

    // Control: radius 0 keeps hard square corners.
    const square = makeDoc({
      width: 640,
      height: 360,
      clips: [{ id: 'c_1', media: 'm_red', start: rt(0, 1), dur: rt(5, 1), crop: { ...crop, radius: 0 } }],
    });
    const squareFrame = await renderer.renderFrame(square, { at: rt(1, 1), width: 640 });
    const squareRaw = await pngToRaw(squareFrame.png);
    expect(px(squareRaw, 640, 3, 3)[0]).toBeGreaterThan(200);
  }, 60_000);

  it('feathers crop edges (soft alpha roll-off at the boundary)', async () => {
    // NOTE: this test used to assert that the feathered boundary sat at the
    // OUTPUT edge, i.e. that the cropped region had been scaled back up to
    // fill the frame. That was asserting the zoom bug. A crop now cuts the
    // layer in place, so the boundary sits where the crop is: 10% of 640 =
    // x 64 on a 640-wide render, with the feather rolling off around it.
    const doc = makeDoc({
      width: 640,
      height: 360,
      clips: [
        {
          id: 'c_1',
          media: 'm_red',
          start: rt(0, 1),
          dur: rt(5, 1),
          crop: { left: 0.1, top: 0.1, right: 0.1, bottom: 0.1, radius: 40, feather: 12 },
        },
      ],
    });
    const frame = await renderer.renderFrame(doc, { at: rt(1, 1), width: 640 });
    const raw = await pngToRaw(frame.png);
    // Far outside the crop: the base canvas, not a scaled-up clip.
    expect(px(raw, 640, 2, 180)[0]).toBeLessThanOrEqual(20);
    // Across the boundary the alpha rolls off instead of stepping.
    const band = [58, 62, 64, 66, 70].map((x) => px(raw, 640, x, 180)[0]);
    expect(band.some((v) => v > 20 && v < 220), `no partial alpha in ${band.join(',')}`).toBe(true);
    // Monotonic-ish: deeper inside is more opaque than further outside.
    expect(band[band.length - 1]!).toBeGreaterThan(band[0]!);
    // Well inside: full red.
    expect(px(raw, 640, 320, 180)[0]).toBeGreaterThan(200);

    // Control: same crop without feather steps hard from base to red.
    const hard = makeDoc({
      width: 640,
      height: 360,
      clips: [
        {
          id: 'c_1',
          media: 'm_red',
          start: rt(0, 1),
          dur: rt(5, 1),
          crop: { left: 0.1, top: 0.1, right: 0.1, bottom: 0.1, radius: 0 },
        },
      ],
    });
    const hardRaw = await pngToRaw((await renderer.renderFrame(hard, { at: rt(1, 1), width: 640 })).png);
    expect(px(hardRaw, 640, 58, 180)[0]).toBeLessThanOrEqual(20);
    expect(px(hardRaw, 640, 70, 180)[0]).toBeGreaterThan(200);
  }, 60_000);

  it('crop reveals what is behind it; crop.zoom restores the fill', async () => {
    // Premiere's Crop cuts a hole in the layer. The old renderer fitted the
    // clip AFTER cropping, so the remainder was scaled back up and the crop
    // acted as an always-on zoom — golden case 02-crop caught it.
    const build = (zoom: boolean): SangamDocument => {
      const doc = makeDoc({
        width: 320,
        height: 180,
        clips: [{ id: 'c_1', media: 'm_grey', start: rt(0, 1), dur: rt(4, 1) }],
      });
      doc.media['m_grey'] = {
        id: 'm_grey', path: greyMp4, kind: 'video', dur: rt(10, 1),
        width: 640, height: 360, fps: rt(30, 1), hasAudio: false,
      };
      activeSequence(doc).tracks.push({ id: 't_v2', kind: 'video', name: 'V2', clips: ['c_top'], muted: false, locked: false });
      doc.clips['c_top'] = {
        id: 'c_top', track: 't_v2', media: 'm_red', in: rt(0, 1), dur: rt(4, 1), start: rt(0, 1),
        fx: [], speed: rt(1, 1), volume: 1,
        crop: { left: 0.25, top: 0.25, right: 0.25, bottom: 0.25, radius: 0, ...(zoom ? { zoom: true } : {}) },
      };
      return doc;
    };

    const reveal = await pngToRaw((await renderer.renderFrame(build(false), { at: rt(1, 1), width: 320 })).png);
    // Inside the kept rectangle (x 80..240, y 45..135): the red layer.
    const [cr, cg] = px(reveal, 320, 160, 90);
    expect(cr).toBeGreaterThan(180);
    expect(cg).toBeLessThan(70);
    // Outside it: the grey clip on the track below shows through.
    const [or_, og] = px(reveal, 320, 20, 90);
    expect(Math.abs(or_ - og), `expected grey at the cropped edge, got ${or_},${og}`).toBeLessThan(30);
    expect(or_).toBeGreaterThan(80);

    // zoom: true is the opt-in old behaviour — the crop fills the frame again.
    const zoomed = await pngToRaw((await renderer.renderFrame(build(true), { at: rt(1, 1), width: 320 })).png);
    const [zr, zg] = px(zoomed, 320, 20, 90);
    expect(zr).toBeGreaterThan(180);
    expect(zg).toBeLessThan(70);
  }, 90_000);

  it('applies adjustment-layer fx to lower tracks only within its range', async () => {
    const doc = makeDoc({
      width: 320,
      height: 180,
      clips: [{ id: 'c_1', media: 'm_red', start: rt(0, 1), dur: rt(6, 1) }],
    });
    // Adjustment layer 2s–4s on a higher track, fully desaturating.
    doc.media['m_adj'] = { id: 'm_adj', path: 'adjustment', kind: 'adjustment', dur: rt(86400, 1), hasAudio: false };
    activeSequence(doc).tracks.push({ id: 't_v2', kind: 'video', name: 'ADJ', clips: ['c_adj'], muted: false, locked: false });
    doc.clips['c_adj'] = {
      id: 'c_adj', track: 't_v2', media: 'm_adj', in: rt(0, 1), dur: rt(2, 1), start: rt(2, 1),
      fx: ['fx_desat'], speed: rt(1, 1), volume: 1,
    };
    doc.effects['fx_desat'] = {
      id: 'fx_desat', type: 'color.basic',
      params: { temperature: 0, tint: 0, exposure: 0, contrast: 0, saturation: -100 },
    };

    // Inside the layer's range: red fully desaturated → grey (r≈g≈b).
    const inside = await pngToRaw((await renderer.renderFrame(doc, { at: rt(3, 1), width: 320 })).png);
    const [ir, ig, ib] = px(inside, 320, 160, 90);
    expect(Math.abs(ir - ig)).toBeLessThan(12);
    expect(Math.abs(ig - ib)).toBeLessThan(12);
    // Outside the range: still red.
    const outside = await pngToRaw((await renderer.renderFrame(doc, { at: rt(1, 1), width: 320 })).png);
    const [or_, og] = px(outside, 320, 160, 90);
    expect(or_).toBeGreaterThan(200);
    expect(og).toBeLessThan(60);
  }, 60_000);

  it('composes a video track ABOVE an adjustment layer (input-index regression)', async () => {
    // Regression: the adjustment branch used to consume an ffmpeg input
    // index without adding an input, so any clip on a HIGHER track
    // referenced a non-existent [N:v] ("Invalid file index"). Layout:
    // V1 red full-frame · V2 adjustment (desat) · V3 test pattern on top.
    const doc = makeDoc({
      width: 320,
      height: 180,
      clips: [{ id: 'c_1', media: 'm_red', start: rt(0, 1), dur: rt(6, 1) }],
    });
    doc.media['m_adj'] = { id: 'm_adj', path: 'adjustment', kind: 'adjustment', dur: rt(86400, 1), hasAudio: false };
    activeSequence(doc).tracks.push({ id: 't_v2', kind: 'video', name: 'ADJ', clips: ['c_adj'], muted: false, locked: false });
    doc.clips['c_adj'] = {
      id: 'c_adj', track: 't_v2', media: 'm_adj', in: rt(0, 1), dur: rt(6, 1), start: rt(0, 1),
      fx: ['fx_desat'], speed: rt(1, 1), volume: 1,
    };
    doc.effects['fx_desat'] = {
      id: 'fx_desat', type: 'color.basic',
      params: { temperature: 0, tint: 0, exposure: 0, contrast: 0, saturation: -100 },
    };
    activeSequence(doc).tracks.push({ id: 't_v3', kind: 'video', name: 'V3', clips: ['c_top'], muted: false, locked: false });
    doc.clips['c_top'] = {
      id: 'c_top', track: 't_v3', media: 'm_test', in: rt(0, 1), dur: rt(6, 1), start: rt(0, 1),
      fx: [], speed: rt(1, 1), volume: 1,
    };
    // Must not throw — and the top clip (colored test pattern) must be
    // visible, unaffected by the adjustment layer beneath it.
    const frame = await renderer.renderFrame(doc, { at: rt(1, 1), width: 320 });
    const raw = await pngToRaw(frame.png);
    const [r, g, b] = px(raw, 320, 160, 90);
    expect(Math.max(r, g, b) - Math.min(r, g, b)).toBeGreaterThan(20); // not greyscale
  }, 60_000);

  it('animates an effect param over time in the frame server', async () => {
    // Saturation ramps -100 (greyscale) -> 0 (full red) across 4s.
    const doc = makeDoc({
      width: 320,
      height: 180,
      clips: [{ id: 'c_1', media: 'm_red', start: rt(0, 1), dur: rt(4, 1) }],
    });
    doc.effects['fx_sat'] = {
      id: 'fx_sat', type: 'color.basic',
      params: { temperature: 0, tint: 0, exposure: 0, contrast: 0, saturation: -100 },
    };
    doc.clips['c_1']!.fx = ['fx_sat'];
    doc.animations = {
      anim_sat: {
        id: 'anim_sat', effect: 'fx_sat', param: 'saturation',
        keyframes: [
          { t: rt(0, 1), value: -100, ease: 'linear' },
          { t: rt(4, 1), value: 0, ease: 'linear' },
        ],
      },
    };

    const early = await pngToRaw((await renderer.renderFrame(doc, { at: rt(1, 10), width: 320 })).png);
    const [er, eg, eb] = px(early, 320, 160, 90);
    expect(Math.max(er, eg, eb) - Math.min(er, eg, eb)).toBeLessThan(30); // ~grey

    const late = await pngToRaw((await renderer.renderFrame(doc, { at: rt(39, 10), width: 320 })).png);
    const [lr, lg] = px(late, 320, 160, 90);
    expect(lr).toBeGreaterThan(150);
    expect(lr - lg).toBeGreaterThan(80); // strongly red again
  }, 60_000);

  /**
   * MEASURE the layer instead of sampling two points.
   *
   * The version of this test that shipped first asserted "red at 240, black at
   * 20" with scale 50 and x +80 — and those two assertions hold whether or not
   * `scale` does ANYTHING, because a full-width layer shifted +80px also
   * leaves x=20 black. It passed for months while `transform.scale` was
   * completely dead: the filters ran in the clip's own chain and `fitFilter`
   * (`force_original_aspect_ratio=decrease`) rescaled the layer straight back
   * to the sequence box afterwards. Counting the run of layer pixels is what
   * makes the test able to fail.
   */
  const redRunAcrossMiddle = (raw: Buffer): number => {
    let count = 0;
    for (let x = 0; x < 320; x++) {
      const [r, g] = px(raw, 320, x, 90);
      if (r! > 120 && g! < 100) count++;
    }
    return count;
  };

  it('transform scale really changes the rendered size of the layer', async () => {
    const widthAt = async (scale: number): Promise<number> => {
      const doc = makeDoc({
        width: 320,
        height: 180,
        clips: [{ id: 'c_1', media: 'm_red', start: rt(0, 1), dur: rt(4, 1) }],
      });
      doc.effects['fx_tr'] = {
        id: 'fx_tr', type: 'transform',
        params: { scale, x: 0, y: 0, rotation: 0, opacity: 100 },
      };
      doc.clips['c_1']!.fx = ['fx_tr'];
      return redRunAcrossMiddle(
        await pngToRaw((await renderer.renderFrame(doc, { at: rt(1, 1), width: 320 })).png),
      );
    };

    // A full-frame layer fills the row; half and quarter scale halve and
    // quarter it. Exact numbers, with a pixel of slack for the resampler.
    expect(await widthAt(100)).toBeGreaterThan(316);
    expect(await widthAt(50)).toBeGreaterThan(156);
    expect(await widthAt(50)).toBeLessThan(166);
    expect(await widthAt(25)).toBeGreaterThan(76);
    expect(await widthAt(25)).toBeLessThan(86);
    // Above 100% the layer is larger than the frame and simply fills it —
    // the fit must NOT pull it back down.
    expect(await widthAt(200)).toBeGreaterThan(316);
  }, 180_000);

  it('transform rotation turns the layer without shrinking it', async () => {
    const doc = makeDoc({
      width: 320,
      height: 180,
      clips: [{ id: 'c_1', media: 'm_red', start: rt(0, 1), dur: rt(4, 1) }],
    });
    doc.effects['fx_tr'] = {
      id: 'fx_tr', type: 'transform',
      params: { scale: 100, x: 0, y: 0, rotation: 45, opacity: 100 },
    };
    doc.clips['c_1']!.fx = ['fx_tr'];
    const run = redRunAcrossMiddle(
      await pngToRaw((await renderer.renderFrame(doc, { at: rt(1, 1), width: 320 })).png),
    );
    // Geometry, not a recorded number: the horizontal chord through the centre
    // of a 320x180 rectangle turned 45 degrees is min(320/cos45, 180/sin45)
    // = 254.6px. Before the fix this measured 130 — the fit had shrunk the
    // rotated bounding box, so rotating a layer made it SMALLER.
    expect(run).toBeGreaterThan(244);
    expect(run).toBeLessThan(266);
  }, 60_000);

  /**
   * ANCHOR POINT. The rule these pin is After Effects': position moves the
   * ANCHOR, and scale and rotation are measured from it. So a layer anchored on
   * its left edge with x at 0 puts that EDGE at the frame centre — the layer
   * appears to jump when you move the anchor, which is correct and is why the
   * viewer offers a modifier-drag that compensates.
   *
   * Measured as a SPAN, not sampled at points: the whole reason the previous
   * transform test was worthless is that two sample points cannot tell you
   * where a layer starts and ends.
   */
  const redSpan = (raw: Buffer, row: number): [number, number] | null => {
    let first = -1;
    let last = -1;
    for (let x = 0; x < 320; x++) {
      const [r, g] = px(raw, 320, x, row);
      if (r! > 120 && g! < 100) {
        if (first < 0) first = x;
        last = x;
      }
    }
    return first < 0 ? null : [first, last];
  };

  const anchoredSpan = async (
    params: Record<string, number>,
    row = 90,
  ): Promise<[number, number] | null> => {
    const doc = makeDoc({
      width: 320,
      height: 180,
      clips: [{ id: 'c_1', media: 'm_red', start: rt(0, 1), dur: rt(4, 1) }],
    });
    doc.effects['fx_tr'] = {
      id: 'fx_tr', type: 'transform',
      params: { x: 0, y: 0, rotation: 0, opacity: 100, ...params },
    };
    doc.clips['c_1']!.fx = ['fx_tr'];
    return redSpan(
      await pngToRaw((await renderer.renderFrame(doc, { at: rt(1, 1), width: 320 })).png),
      row,
    );
  };

  it('scales about the anchor, not always the centre', async () => {
    // Centred anchor: a 50% layer sits in the middle of a 320px frame.
    expect(await anchoredSpan({ scale: 50 })).toEqual([80, 239]);
    // Anchor on the LEFT edge: that edge goes to the frame centre and the
    // layer extends right from it.
    expect(await anchoredSpan({ scale: 50, anchorX: 0 })).toEqual([160, 319]);
    // Anchor on the RIGHT edge: mirror image.
    expect(await anchoredSpan({ scale: 50, anchorX: 1 })).toEqual([0, 159]);
  }, 180_000);

  it('scaleX and scaleY stretch one axis while the other holds', async () => {
    // Squash and stretch. scaleX 50 with scale at 100 must halve the WIDTH and
    // leave the height alone — a uniform scale would move both.
    expect(await anchoredSpan({ scaleX: 50 })).toEqual([80, 239]);
    // The full width is still there when only Y is squashed...
    expect(await anchoredSpan({ scaleY: 50 })).toEqual([0, 319]);
    // ...and the squashed axis really moved: at 1/4 height the layer is gone.
    expect(await anchoredSpan({ scaleY: 50 }, 20)).toBe(null);
  }, 180_000);

  it('scale stays live when the per-axis multipliers are present', async () => {
    // The trap this pins: if scaleX/scaleY OVERRODE scale, a freshly created
    // transform (which carries every param) would leave the Scale slider dead.
    // They multiply instead, so 50 x 50 is a quarter.
    expect(await anchoredSpan({ scale: 50, scaleX: 100, scaleY: 100 })).toEqual([80, 239]);
    expect(await anchoredSpan({ scale: 50, scaleX: 50, scaleY: 100 })).toEqual([120, 199]);
  }, 120_000);

  it('a bottom anchor grows the layer upward from a fixed edge', async () => {
    // The classic bar-chart move. Anchored at the bottom, a 50% layer occupies
    // the UPPER half: its bottom edge is pinned at the frame centre.
    const upper = await anchoredSpan({ scale: 50, anchorY: 1 }, 45);
    expect(upper).toEqual([80, 239]);
    // ...and nothing is left below that edge.
    expect(await anchoredSpan({ scale: 50, anchorY: 1 }, 135)).toBe(null);
  }, 120_000);

  it('a centred anchor is byte-for-byte the old behaviour', async () => {
    // The default must cost nothing and change nothing: every project written
    // before the anchor existed means "centre", and the renderer skips the
    // filter entirely there.
    const withOut = await anchoredSpan({ scale: 50 });
    const withDefault = await anchoredSpan({ scale: 50, anchorX: 0.5, anchorY: 0.5 });
    expect(withDefault).toEqual(withOut);
  }, 120_000);

  it('transform offsets and fades a layer', async () => {
    const doc = makeDoc({
      width: 320,
      height: 180,
      clips: [{ id: 'c_1', media: 'm_red', start: rt(0, 1), dur: rt(4, 1) }],
    });
    doc.effects['fx_tr'] = {
      id: 'fx_tr', type: 'transform',
      params: { scale: 50, x: 80, y: 0, rotation: 0, opacity: 100 },
    };
    doc.clips['c_1']!.fx = ['fx_tr'];

    const raw = await pngToRaw((await renderer.renderFrame(doc, { at: rt(1, 1), width: 320 })).png);
    // Scaled to 50% and pushed +80px right: red sits right of centre...
    expect(px(raw, 320, 160 + 80, 90)[0]).toBeGreaterThan(180);
    // ...and the left half is the black base again.
    expect(Math.max(...px(raw, 320, 20, 90))).toBeLessThanOrEqual(24);
  }, 60_000);

  it('transform opacity blends the layer toward what is below it', async () => {
    const doc = makeDoc({
      width: 320,
      height: 180,
      clips: [{ id: 'c_1', media: 'm_red', start: rt(0, 1), dur: rt(4, 1) }],
    });
    doc.effects['fx_tr'] = { id: 'fx_tr', type: 'transform', params: { opacity: 50 } };
    doc.clips['c_1']!.fx = ['fx_tr'];
    const raw = await pngToRaw((await renderer.renderFrame(doc, { at: rt(1, 1), width: 320 })).png);
    const [r] = px(raw, 320, 160, 90);
    // Half-opacity red over the black base lands mid-way, not full red.
    expect(r).toBeGreaterThan(70);
    expect(r).toBeLessThan(190);
  }, 60_000);

  it('animates transform position over the clip', async () => {
    const doc = makeDoc({
      width: 320,
      height: 180,
      clips: [{ id: 'c_1', media: 'm_red', start: rt(0, 1), dur: rt(4, 1) }],
    });
    doc.effects['fx_tr'] = {
      id: 'fx_tr', type: 'transform',
      params: { scale: 40, x: 0, y: 0, rotation: 0, opacity: 100 },
    };
    doc.clips['c_1']!.fx = ['fx_tr'];
    doc.animations = {
      anim_x: {
        id: 'anim_x', effect: 'fx_tr', param: 'x',
        keyframes: [
          { t: rt(0, 1), value: -90, ease: 'linear' },
          { t: rt(4, 1), value: 90, ease: 'linear' },
        ],
      },
    };
    // Early: the block is left of centre. Late: right of centre.
    const early = await pngToRaw((await renderer.renderFrame(doc, { at: rt(1, 10), width: 320 })).png);
    expect(px(early, 320, 160 - 85, 90)[0]).toBeGreaterThan(180);
    expect(Math.max(...px(early, 320, 160 + 85, 90))).toBeLessThanOrEqual(24);

    const late = await pngToRaw((await renderer.renderFrame(doc, { at: rt(39, 10), width: 320 })).png);
    expect(px(late, 320, 160 + 85, 90)[0]).toBeGreaterThan(180);
    expect(Math.max(...px(late, 320, 160 - 85, 90))).toBeLessThanOrEqual(24);
  }, 90_000);

  it('draws a text layer over the video below it', async () => {
    const doc = makeDoc({
      width: 320,
      height: 180,
      clips: [{ id: 'c_1', media: 'm_red', start: rt(0, 1), dur: rt(4, 1) }],
    });
    doc.media['m_text'] = { id: 'm_text', path: 'text', kind: 'text', dur: rt(86400, 1), hasAudio: false };
    doc.effects['fx_txt'] = {
      id: 'fx_txt', type: 'text.basic',
      params: { text: 'HELLO', fontSize: 48, color: '0xFFFFFF', x: 0, y: 0, opacity: 100, borderWidth: 0 },
    };
    activeSequence(doc).tracks.push({ id: 't_v2', kind: 'video', name: 'TXT', clips: ['c_txt'], muted: false, locked: false });
    doc.clips['c_txt'] = {
      id: 'c_txt', track: 't_v2', media: 'm_text', in: rt(0, 1), dur: rt(4, 1), start: rt(0, 1),
      fx: ['fx_txt'], speed: rt(1, 1), volume: 1,
    };

    const raw = await pngToRaw((await renderer.renderFrame(doc, { at: rt(1, 1), width: 320 })).png);
    let white = 0;
    for (let i = 0; i < raw.length; i += 3) {
      if (raw[i]! > 200 && raw[i + 1]! > 200 && raw[i + 2]! > 200) white++;
    }
    expect(white).toBeGreaterThan(300); // glyphs are on screen
    // The layer is transparent outside the glyphs: the red clip shows through.
    expect(px(raw, 320, 8, 170)[0]).toBeGreaterThan(180);
  }, 60_000);

  it('animates text opacity (fade-in) in the frame server', async () => {
    const doc = makeDoc({
      width: 320,
      height: 180,
      clips: [{ id: 'c_1', media: 'm_red', start: rt(0, 1), dur: rt(4, 1) }],
    });
    doc.media['m_text'] = { id: 'm_text', path: 'text', kind: 'text', dur: rt(86400, 1), hasAudio: false };
    doc.effects['fx_txt'] = {
      id: 'fx_txt', type: 'text.basic',
      params: { text: 'FADE', fontSize: 60, color: '0xFFFFFF', x: 0, y: 0, opacity: 0, borderWidth: 0 },
    };
    activeSequence(doc).tracks.push({ id: 't_v2', kind: 'video', name: 'TXT', clips: ['c_txt'], muted: false, locked: false });
    doc.clips['c_txt'] = {
      id: 'c_txt', track: 't_v2', media: 'm_text', in: rt(0, 1), dur: rt(4, 1), start: rt(0, 1),
      fx: ['fx_txt'], speed: rt(1, 1), volume: 1,
    };
    doc.animations = {
      anim_op: {
        id: 'anim_op', effect: 'fx_txt', param: 'opacity',
        keyframes: [
          { t: rt(0, 1), value: 0, ease: 'linear' },
          { t: rt(4, 1), value: 100, ease: 'linear' },
        ],
      },
    };
    const countWhite = (raw: Buffer): number => {
      let n = 0;
      for (let i = 0; i < raw.length; i += 3) {
        if (raw[i]! > 200 && raw[i + 1]! > 200 && raw[i + 2]! > 200) n++;
      }
      return n;
    };
    const early = await pngToRaw((await renderer.renderFrame(doc, { at: rt(1, 20), width: 320 })).png);
    const late = await pngToRaw((await renderer.renderFrame(doc, { at: rt(39, 10), width: 320 })).png);
    expect(countWhite(early)).toBe(0); // fully transparent at the head
    expect(countWhite(late)).toBeGreaterThan(300); // opaque at the tail
  }, 90_000);

  it('composites a layer with a blend mode instead of a plain overlay', async () => {
    // Red over a mid-grey base: 'screen' brightens, 'multiply' darkens.
    const build = (blend: string): SangamDocument => {
      const doc = makeDoc({
        width: 320,
        height: 180,
        clips: [{ id: 'c_1', media: 'm_grey', start: rt(0, 1), dur: rt(4, 1) }],
      });
      doc.media['m_grey'] = {
        id: 'm_grey', path: greyMp4, kind: 'video', dur: rt(10, 1),
        width: 640, height: 360, fps: rt(30, 1), hasAudio: false,
      };
      activeSequence(doc).tracks.push({ id: 't_v2', kind: 'video', name: 'V2', clips: ['c_top'], muted: false, locked: false });
      doc.clips['c_top'] = {
        id: 'c_top', track: 't_v2', media: 'm_red', in: rt(0, 1), dur: rt(4, 1), start: rt(0, 1),
        fx: [], speed: rt(1, 1), volume: 1, blend: blend as never,
      };
      return doc;
    };

    const normal = await pngToRaw((await renderer.renderFrame(build('normal'), { at: rt(1, 1), width: 320 })).png);
    const screen = await pngToRaw((await renderer.renderFrame(build('screen'), { at: rt(1, 1), width: 320 })).png);
    const multiply = await pngToRaw((await renderer.renderFrame(build('multiply'), { at: rt(1, 1), width: 320 })).png);

    const green = (raw: Buffer): number => px(raw, 320, 160, 90)[1];
    // Plain overlay hides the base entirely (pure red: no green).
    expect(green(normal)).toBeLessThan(60);
    // screen(red, grey) lifts the other channels above pure red...
    expect(green(screen)).toBeGreaterThan(green(normal) + 40);
    // ...while multiply(red, grey) darkens red rather than brightening.
    expect(px(multiply, 320, 160, 90)[0]).toBeLessThan(px(normal, 320, 160, 90)[0] - 30);
  }, 90_000);

  it('blends the LAYER as the top operand, not the composite (frame server)', async () => {
    const raw = await pngToRaw((await renderer.renderFrame(grainStack(), { at: rt(1, 1), width: 320 })).png);
    const [r, g, b] = px(raw, 320, 160, 90);
    expect(r).toBeGreaterThan(GRAIN_TOP_ON_TOP - 6);
    expect(r).toBeLessThan(GRAIN_TOP_ON_TOP + 6);
    // Explicitly NOT the inverted result — the assertion the old wiring failed.
    expect(Math.abs(r - GRAIN_OPERANDS_SWAPPED)).toBeGreaterThan(20);
    // Neutral chroma in, neutral chroma out.
    expect(Math.abs(r - g)).toBeLessThan(8);
    expect(Math.abs(g - b)).toBeLessThan(8);
  }, 90_000);

  it('masks a layer to an ellipse, and inverts it', async () => {
    const build = (inverted: boolean): SangamDocument => {
      const doc = makeDoc({
        width: 320,
        height: 180,
        clips: [{ id: 'c_1', media: 'm_grey', start: rt(0, 1), dur: rt(4, 1) }],
      });
      doc.media['m_grey'] = {
        id: 'm_grey', path: greyMp4, kind: 'video', dur: rt(10, 1),
        width: 640, height: 360, fps: rt(30, 1), hasAudio: false,
      };
      activeSequence(doc).tracks.push({ id: 't_v2', kind: 'video', name: 'V2', clips: ['c_top'], muted: false, locked: false });
      doc.clips['c_top'] = {
        id: 'c_top', track: 't_v2', media: 'm_red', in: rt(0, 1), dur: rt(4, 1), start: rt(0, 1),
        fx: [], speed: rt(1, 1), volume: 1,
        mask: { shape: 'ellipse', x: 0.5, y: 0.5, width: 0.5, height: 0.5, inverted },
      };
      return doc;
    };

    const normal = await pngToRaw((await renderer.renderFrame(build(false), { at: rt(1, 1), width: 320 })).png);
    // Inside the ellipse: the red layer. Outside: the grey clip below.
    expect(px(normal, 320, 160, 90)[0]).toBeGreaterThan(180);
    expect(px(normal, 320, 160, 90)[1]).toBeLessThan(70);
    const corner = px(normal, 320, 6, 6);
    expect(Math.abs(corner[0] - corner[1])).toBeLessThan(30); // grey, not red

    const inverted = await pngToRaw((await renderer.renderFrame(build(true), { at: rt(1, 1), width: 320 })).png);
    // Inversion swaps them.
    const centre = px(inverted, 320, 160, 90);
    expect(Math.abs(centre[0] - centre[1])).toBeLessThan(30);
    expect(px(inverted, 320, 6, 6)[0]).toBeGreaterThan(150);
  }, 90_000);

  it('burns every caption style without error and draws pixels', async () => {
    // All eight Doc 01 §4.11 styles must survive libass and put ink on the
    // frame — a style that generates malformed ASS fails the render outright.
    const styles = [
      'karaoke_fill', 'word_pop', 'bold_chunk', 'minimal',
      'bounce', 'neon_glow', 'typewriter', 'lyric',
    ] as const;
    for (const style of styles) {
      const captions = hinglishCaptions();
      const doc = makeDoc({
        width: 320,
        height: 180,
        clips: [{ id: 'c_1', media: 'm_red', start: rt(0, 1), dur: rt(5, 1) }],
        captions: [{ ...captions, style }],
      });
      const frame = await renderer.renderFrame(doc, { at: rt(3, 2), width: 320 });
      const raw = await pngToRaw(frame.png);
      let nonRed = 0;
      for (let i = 0; i < raw.length; i += 3) {
        // Caption ink is anything that is not the plain red backdrop.
        if (raw[i + 1]! > 90 || raw[i + 2]! > 90) nonRed++;
      }
      expect(nonRed, `style ${style} drew nothing`).toBeGreaterThan(40);
    }
  }, 180_000);

  it('composes a blend mode together with a feathered mask (pad regression)', async () => {
    // Regression: a feathered mask pads the layer BEYOND the frame, and the
    // blend path then tried to pad it back DOWN — ffmpeg rejects that
    // ("Padded dimensions cannot be smaller than input"). Caught live.
    const doc = makeDoc({
      width: 320,
      height: 180,
      clips: [{ id: 'c_1', media: 'm_grey', start: rt(0, 1), dur: rt(4, 1) }],
    });
    doc.media['m_grey'] = {
      id: 'm_grey', path: greyMp4, kind: 'video', dur: rt(10, 1),
      width: 640, height: 360, fps: rt(30, 1), hasAudio: false,
    };
    activeSequence(doc).tracks.push({ id: 't_v2', kind: 'video', name: 'V2', clips: ['c_top'], muted: false, locked: false });
    doc.clips['c_top'] = {
      id: 'c_top', track: 't_v2', media: 'm_red', in: rt(0, 1), dur: rt(4, 1), start: rt(0, 1),
      fx: [], speed: rt(1, 1), volume: 1,
      blend: 'screen',
      mask: { shape: 'ellipse', x: 0.5, y: 0.5, width: 0.8, height: 0.7, feather: 8 },
    };
    // Must render at all, and the masked centre must be brightened by screen.
    const frame = await renderer.renderFrame(doc, { at: rt(1, 1), width: 320 });
    expect(pngSize(frame.png)).toEqual({ width: 320, height: 180 });
    const raw = await pngToRaw(frame.png);
    expect(px(raw, 320, 160, 90)[0]).toBeGreaterThan(180);
  }, 90_000);

  it('respects clip.in and renders deterministically', async () => {
    const clipAtIn = (inPoint: RationalTime): SangamDocument =>
      makeDoc({
        width: 640,
        height: 360,
        clips: [{ id: 'c_1', media: 'm_test', start: rt(0, 1), dur: rt(4, 1), in: inPoint }],
      });
    const req = { at: rt(1, 1), width: 320 };
    const a1 = await renderer.renderFrame(clipAtIn(rt(0, 1)), req);
    const b = await renderer.renderFrame(clipAtIn(rt(5, 1)), req);
    // Different source offsets show different testsrc2 frames.
    expect(a1.png.equals(b.png)).toBe(false);
    // Same doc + same request is byte-identical (determinism).
    const a2 = await renderer.renderFrame(clipAtIn(rt(0, 1)), req);
    expect(a1.png.equals(a2.png)).toBe(true);
  }, 60_000);

  it('burns captions unless includeCaptions is false', async () => {
    const doc = makeDoc({
      width: 640,
      height: 360,
      clips: [{ id: 'c_1', media: 'm_red', start: rt(0, 1), dur: rt(5, 1) }],
      captions: [hinglishCaptions()],
    });
    const withCaps = await renderer.renderFrame(doc, { at: rt(3, 2), width: 320 });
    const withoutCaps = await renderer.renderFrame(doc, {
      at: rt(3, 2),
      width: 320,
      includeCaptions: false,
    });
    const rawWith = await pngToRaw(withCaps.png);
    const rawWithout = await pngToRaw(withoutCaps.png);
    const rowBytes = 320 * 3;
    // Upper half untouched by the bottom-anchored captions.
    const upperEnd = rowBytes * 90;
    expect(rawWith.subarray(0, upperEnd).equals(rawWithout.subarray(0, upperEnd))).toBe(true);
    // Lower region differs where the caption is drawn.
    const lowerStart = rowBytes * 108;
    expect(rawWith.subarray(lowerStart).equals(rawWithout.subarray(lowerStart))).toBe(false);
  }, 60_000);
});

/**
 * Every filter string the effect library can emit, handed to a real ffmpeg.
 *
 * `effects.test.ts` checks the TRANSLATION — params in, filter string out — and
 * cannot see whether ffmpeg accepts the result. That gap shipped a bug the day
 * this test was written: `distort.stabilize` offered a 0-64 slider for a
 * `deshake` option that rejects anything not a multiple of 16, so a valid-
 * looking string was a hard graph failure at 60 of its 65 stops. Every
 * assertion about it passed.
 *
 * So this walks the manifests, builds each declared param combination, and
 * makes ffmpeg parse it. A filter that does not exist, an option that does not
 * exist, and a value outside what the filter accepts all fail here.
 */
describe('every .sgfx manifest emits a filter ffmpeg accepts', () => {
  /** Values worth trying for one param: the extremes and the default. */
  function probeValues(p: { type: string; min?: number; max?: number; default?: unknown; choices?: readonly string[] }): unknown[] {
    if (p.type === 'choice') return [...(p.choices ?? [])];
    if (p.type === 'color') return ['0x112233'];
    const vals = new Set<unknown>();
    if (p.default !== undefined) vals.add(p.default);
    if (p.min !== undefined) vals.add(p.min);
    if (p.max !== undefined) vals.add(p.max);
    // A mid value, where an off-by-a-step constraint tends to bite.
    if (p.min !== undefined && p.max !== undefined) vals.add(Math.round((p.min + p.max) / 2));
    return [...vals];
  }

  it('accepts every manifest at its extremes, defaults and midpoints', async () => {
    // Point SANGAM_FFMPEG at an LGPL build to make this catch the OTHER class:
    // a filter that exists only under --enable-gpl. `perspective` and `eq` are
    // both GPL-only, and both are named by shipped effects, so on the build
    // that actually ships they are "No such filter" and the whole graph dies.
    // A developer's PATH ffmpeg is usually GPL, so this sweep is green for them
    // and would be red for every user — the same false green as the
    // windows-latest coreutils trap in CLAUDE.md.
    const bin = process.env['SANGAM_FFMPEG'] ?? 'ffmpeg';
    // Probe the SAME binary the sweep will run, so an effect that declares a
    // filter this build lacks declines instead of emitting a name ffmpeg
    // refuses. That makes this test "every effect either renders or declines
    // cleanly", and it still catches a NEW filter nobody declared.
    await applyFilterCaps();
    const failures: string[] = [];
    for (const manifest of BUILTIN_SGFX) {
      // One param swept at a time, the others left at their defaults: a full
      // cross product is thousands of ffmpeg runs for no extra signal.
      for (const param of manifest.params) {
        for (const value of probeValues(param)) {
          const params: Record<string, unknown> = {};
          for (const p of manifest.params) if (p.default !== undefined) params[p.id] = p.default;
          params[param.id] = value;
          const steps = effectFilters({ id: 'fx', type: manifest.id, params } as never);
          if (steps.length === 0) continue;
          try {
            await execFileAsync(bin, [
              '-hide_banner', '-loglevel', 'error', '-y',
              // 640x360, the size the rest of this file uses. A tiny source
              // makes size-dependent filters (boxblur's radius) fail for a
              // reason the product does not have.
              '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=0.2',
              '-vf', steps.join(','), '-frames:v', '2', '-f', 'null', '-',
            ]);
          } catch (err) {
            const msg = err instanceof Error ? (err as Error & { stderr?: string }).stderr ?? err.message : String(err);
            failures.push(`${manifest.id} ${param.id}=${String(value)} → ${msg.trim().split('\n').slice(-1)[0]}`);
          }
        }
      }
    }
    expect(failures, `filters ffmpeg refused:\n${failures.join('\n')}`).toEqual([]);
  }, 300_000);

  /**
   * The same sweep over the HAND-WRITTEN effects, which the manifest loop above
   * cannot see — and which is where the worst instance of this actually lived.
   * `color.basic` emitted `eq`, a GPL-only filter, so the product's most-used
   * effect could not render for any user; a manifest-only sweep was blind to it.
   *
   * Effects that build a COMPLEX graph (labelled pads, `;`) are skipped here
   * with their names reported, because `-vf` cannot run one — they need a
   * renderer-level test, and silently passing over them would be the kind of
   * hole this file exists to prevent.
   */
  it('accepts every hand-written effect too, and names the ones it cannot try', async () => {
    const bin = process.env['SANGAM_FFMPEG'] ?? 'ffmpeg';
    // Probe the SAME binary the sweep will run, so an effect that declares a
    // filter this build lacks declines instead of emitting a name ffmpeg
    // refuses. That makes this test "every effect either renders or declines
    // cleanly", and it still catches a NEW filter nobody declared.
    await applyFilterCaps();
    const failures: string[] = [];
    const skippedComplex: string[] = [];
    const skippedGenerated: string[] = [];
    for (const spec of allEffectSpecs()) {
      if (BUILTIN_SGFX.some((m) => m.id === spec.type)) continue;
      // ONE param at a time off the defaults, like the manifest sweep. Maxing
      // every param at once is not a harder test, it is a different and wrong
      // one: `transform`'s scale and scaleX COMPOSE, so both at 1000% asks for
      // a 100x enlargement no user requested.
      for (const param of spec.params) {
        for (const value of probeValues(param)) {
          const params: Record<string, unknown> = {};
          for (const p of spec.params) if (p.default !== undefined) params[p.id] = p.default;
          params[param.id] = value;
          let steps: string[];
          try {
            steps = effectFilters({ id: 'fx', type: spec.type, params } as never);
          } catch {
            continue; // Needs a layer or context this loop has no business inventing.
          }
          if (steps.length === 0) continue;
          const chain = steps.join(',');
          if (/[;[\]]/.test(chain)) {
            if (!skippedComplex.includes(spec.type)) skippedComplex.push(spec.type);
            continue;
          }
          // Effects that generate a LUT on disk at render time (hue curves)
          // cannot be exercised from here — the file is written by the renderer,
          // not by effectFilters.
          if (/file='[^']*'/.test(chain)) {
            if (!skippedGenerated.includes(spec.type)) skippedGenerated.push(spec.type);
            continue;
          }
          try {
            await execFileAsync(bin, [
              '-hide_banner', '-loglevel', 'error', '-y',
              '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=0.2',
              '-vf', chain, '-frames:v', '2', '-f', 'null', '-',
            ]);
          } catch (err) {
            const msg = err instanceof Error ? (err as Error & { stderr?: string }).stderr ?? err.message : String(err);
            failures.push(`${spec.type} ${param.id}=${String(value)} → ${msg.trim().split('\n').slice(-1)[0]}`);
          }
        }
      }
    }
    if (skippedGenerated.length > 0) {
      console.info(`  (effects writing a LUT at render time, not coverable here: ${skippedGenerated.join(', ')})`);
    }
    expect(failures, `filters ffmpeg refused:\n${failures.join('\n')}`).toEqual([]);
    // Not an assertion — a printed inventory, so the gap stays visible.
    if (skippedComplex.length > 0) {
      console.info(`  (complex-graph effects not coverable by -vf: ${skippedComplex.join(', ')})`);
    }
  }, 300_000);
});

describe('FfmpegRenderer.renderContactSheet', () => {
  it('tiles 4 frames into a 2x2 grid', async () => {
    const doc = makeDoc({
      width: 640,
      height: 360,
      clips: [{ id: 'c_1', media: 'm_red', start: rt(0, 1), dur: rt(8, 1) }],
    });
    const sheet = await renderer.renderContactSheet(doc, {
      times: [rt(1, 1), rt(3, 1), rt(5, 1), rt(7, 1)],
      columns: 2,
      tileWidth: 160,
    });
    expect(sheet.png.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
    // 160x90 tiles in a 2x2 grid.
    expect(pngSize(sheet.png)).toEqual({ width: 320, height: 180 });
    expect(sheet.widthPx).toBe(320);
    expect(sheet.heightPx).toBe(180);
    expect(sheet.atSeconds).toBe(1);
  }, 60_000);
});

// exportSequence + transitions: video crosses over per the run's xfade chain;
// audio is still a hard, per-clip cut across the transition in this v0 (no
// acrossfade) — noted here rather than as a contract field.
describe('FfmpegRenderer.exportSequence', () => {
  it('encodes two clips back to back with captions and an SRT sidecar', async () => {
    const doc = makeDoc({
      width: 640,
      height: 360,
      clips: [
        { id: 'c_1', media: 'm_red', start: rt(0, 1), dur: rt(2, 1), in: rt(1, 2) },
        { id: 'c_2', media: 'm_test', start: rt(2, 1), dur: rt(2, 1), in: rt(1, 1) },
      ],
      captions: [hinglishCaptions()],
    });
    const outDir = await mkdtemp(join(tmpdir(), 'sangam-export-test-'));
    try {
      const outputPath = join(outDir, 'out.mp4');
      const result = await renderer.exportSequence(doc, { outputPath, writeSrt: true });
      expect(result.outputPath).toBe(outputPath);
      expect(result.durationSeconds).toBe(4);
      expect(result.wallTimeSeconds).toBeGreaterThan(0);

      const { stdout } = await execFileAsync('ffprobe', [
        '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', outputPath,
      ]);
      const probed = JSON.parse(stdout) as {
        format?: { duration?: string };
        streams?: Array<{ codec_type?: string; codec_name?: string }>;
      };
      expect(Math.abs(Number(probed.format?.duration) - 4)).toBeLessThanOrEqual(0.15);
      const video = probed.streams?.find((s) => s.codec_type === 'video');
      const audio = probed.streams?.find((s) => s.codec_type === 'audio');
      expect(video?.codec_name).toBe('h264');
      expect(audio?.codec_name).toBe('aac');

      // SRT sidecar: one caption track -> out.srt with line texts and cue arrows.
      expect(result.srtPaths).toEqual([join(outDir, 'out.srt')]);
      await access(result.srtPaths[0]!);
      const srt = await readFile(result.srtPaths[0]!, 'utf8');
      expect(srt).toContain('kya haal hai');
      expect(srt).toContain('dusri line');
      expect(srt).toContain('-->');
      expect(srt.startsWith('1\n')).toBe(true);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  }, 120_000);

  it('exports rounded crop with transparent corners (mask survives encode)', async () => {
    const doc = makeDoc({
      width: 320,
      height: 180,
      clips: [
        {
          id: 'c_1',
          media: 'm_red',
          start: rt(0, 1),
          dur: rt(2, 1),
          crop: { left: 0, top: 0, right: 0, bottom: 0, radius: 40 },
        },
      ],
    });
    const outDir = await mkdtemp(join(tmpdir(), 'sangam-export-crop-test-'));
    try {
      const outputPath = join(outDir, 'out.mp4');
      await renderer.exportSequence(doc, { outputPath });
      const raw = await pngToRaw(await extractFrame(outputPath, 1));
      expect(Math.max(...px(raw, 320, 2, 2))).toBeLessThanOrEqual(24);
      expect(px(raw, 320, 160, 90)[0]).toBeGreaterThan(190);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  }, 120_000);

  it('exports a crop that reveals the track below it', async () => {
    const doc = makeDoc({
      width: 320,
      height: 180,
      clips: [{ id: 'c_1', media: 'm_grey', start: rt(0, 1), dur: rt(2, 1) }],
    });
    doc.media['m_grey'] = {
      id: 'm_grey', path: greyMp4, kind: 'video', dur: rt(10, 1),
      width: 640, height: 360, fps: rt(30, 1), hasAudio: false,
    };
    activeSequence(doc).tracks.push({ id: 't_v2', kind: 'video', name: 'V2', clips: ['c_top'], muted: false, locked: false });
    doc.clips['c_top'] = {
      id: 'c_top', track: 't_v2', media: 'm_red', in: rt(0, 1), dur: rt(2, 1), start: rt(0, 1),
      fx: [], speed: rt(1, 1), volume: 1,
      crop: { left: 0.25, top: 0.25, right: 0.25, bottom: 0.25, radius: 0 },
    };
    const outDir = await mkdtemp(join(tmpdir(), 'sangam-export-cropreveal-'));
    try {
      const outputPath = join(outDir, 'out.mp4');
      await renderer.exportSequence(doc, { outputPath });
      const raw = await pngToRaw(await extractFrame(outputPath, 1));
      // Kept rectangle: red. Cropped-out edge: the grey clip below, not a
      // scaled-up red one.
      expect(px(raw, 320, 160, 90)[0]).toBeGreaterThan(180);
      const [er, eg] = px(raw, 320, 20, 90);
      expect(Math.abs(er - eg), `expected grey at the cropped edge, got ${er},${eg}`).toBeLessThan(30);
      expect(er).toBeGreaterThan(80);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  }, 120_000);

  it('blends the LAYER as the top operand through the encode', async () => {
    // Same hand computation as the frame-server test (see GRAIN_TOP_ON_TOP).
    // The export path cannot gate this with blend's own `enable` — a
    // disabled filter passes its FIRST input, which is now the layer — so it
    // splits the composite and gates an overlay of the blended result.
    const doc = grainStack();
    const outDir = await mkdtemp(join(tmpdir(), 'sangam-export-blend-'));
    try {
      const outputPath = join(outDir, 'out.mp4');
      await renderer.exportSequence(doc, { outputPath });
      const raw = await pngToRaw(await extractFrame(outputPath, 1));
      const [r] = px(raw, 320, 160, 90);
      expect(Math.abs(r - GRAIN_TOP_ON_TOP), `got ${r}, expected ~${GRAIN_TOP_ON_TOP}`).toBeLessThan(8);
      expect(Math.abs(r - GRAIN_OPERANDS_SWAPPED)).toBeGreaterThan(20);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  }, 120_000);

  it('exports adjustment layers enable-gated (desaturated mid-range, red outside)', async () => {
    const doc = makeDoc({
      width: 320,
      height: 180,
      clips: [{ id: 'c_1', media: 'm_red', start: rt(0, 1), dur: rt(4, 1) }],
    });
    doc.media['m_adj'] = { id: 'm_adj', path: 'adjustment', kind: 'adjustment', dur: rt(86400, 1), hasAudio: false };
    activeSequence(doc).tracks.push({ id: 't_v2', kind: 'video', name: 'ADJ', clips: ['c_adj'], muted: false, locked: false });
    doc.clips['c_adj'] = {
      id: 'c_adj', track: 't_v2', media: 'm_adj', in: rt(0, 1), dur: rt(2, 1), start: rt(1, 1),
      fx: ['fx_desat'], speed: rt(1, 1), volume: 1,
    };
    doc.effects['fx_desat'] = {
      id: 'fx_desat', type: 'color.basic',
      params: { temperature: 0, tint: 0, exposure: 0, contrast: 0, saturation: -100 },
    };
    const outDir = await mkdtemp(join(tmpdir(), 'sangam-export-adj-test-'));
    try {
      const outputPath = join(outDir, 'out.mp4');
      await renderer.exportSequence(doc, { outputPath });
      const mid = await pngToRaw(await extractFrame(outputPath, 2));
      const [mr, mg, mb] = px(mid, 320, 160, 90);
      expect(Math.abs(mr - mg)).toBeLessThan(16);
      expect(Math.abs(mg - mb)).toBeLessThan(16);
      const tail = await pngToRaw(await extractFrame(outputPath, 3.5));
      expect(px(tail, 320, 160, 90)[0]).toBeGreaterThan(190);
      expect(px(tail, 320, 160, 90)[1]).toBeLessThan(70);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  }, 120_000);

  it('exports color.hsl_secondary through the encode (keyed hue only)', async () => {
    const doc = makeDoc({
      width: 320,
      height: 180,
      clips: [{ id: 'c_1', media: 'm_halves', start: rt(0, 1), dur: rt(2, 1) }],
    });
    doc.effects['fx_hsl'] = {
      id: 'fx_hsl',
      type: 'color.hsl_secondary',
      params: { hue: 120, hueRange: 40, satMin: 20, satMax: 100, lumaMin: 0, lumaMax: 100, softness: 10, saturation: -100 },
    };
    doc.clips['c_1']!.fx = ['fx_hsl'];
    const out = join(mediaDir, 'hsl-secondary.mp4');
    const result = await renderer.exportSequence(doc, { outputPath: out, crf: 18 });
    // Nothing baked, nothing warned: this is a static grade.
    expect(result.warnings).toBeUndefined();
    const raw = await pngToRaw(await extractFrame(out, 1));
    const [rL, gL, bL] = px(raw, 320, 50, 90);
    expect(rL).toBeGreaterThan(180);
    expect(Math.max(gL, bL)).toBeLessThan(80);
    const [rR, gR, bR] = px(raw, 320, 270, 90);
    expect(Math.max(rR, gR, bR) - Math.min(rR, gR, bR)).toBeLessThan(25);
  }, 120_000);

  it('exports the full Ultra Key v2 model (green keyed, background shows through)', async () => {
    const doc = makeDoc({
      width: 320,
      height: 180,
      clips: [{ id: 'c_bg', media: 'm_red', start: rt(0, 1), dur: rt(2, 1) }],
    });
    doc.media['m_green'] = {
      id: 'm_green', path: doc.media['m_red']!.path.replace('red', 'green'),
      kind: 'video', dur: rt(5, 1), hasAudio: false,
    };
    activeSequence(doc).tracks.push({ id: 't_v2', kind: 'video', name: 'V2', clips: ['c_fg'], muted: false, locked: false });
    doc.clips['c_fg'] = {
      id: 'c_fg', track: 't_v2', media: 'm_green', in: rt(0, 1), dur: rt(2, 1),
      start: rt(0, 1), fx: ['fx_key'], speed: rt(1, 1), volume: 1,
    };
    doc.effects['fx_key'] = {
      id: 'fx_key', type: 'key.ultra',
      params: {
        keyColor: '#00FF00', tolerance: 50, transparency: 50, pedestal: 10,
        choke: 20, soften: 15, contrast: 30, midPoint: 50,
        spill: 60, range: 40, luma: 20, desaturate: 80,
      },
    };
    const out = join(mediaDir, 'ultrakey-v2.mp4');
    await renderer.exportSequence(doc, { outputPath: out, crf: 18 });
    const raw = await pngToRaw(await extractFrame(out, 1));
    const [r, g, b] = px(raw, 320, 160, 90);
    expect(r).toBeGreaterThan(170);
    expect(Math.max(g, b)).toBeLessThan(90);
  }, 120_000);

  it('animates a param through export via sendcmd (grey at the head, red at the tail)', async () => {
    const doc = makeDoc({
      width: 320,
      height: 180,
      clips: [{ id: 'c_1', media: 'm_red', start: rt(0, 1), dur: rt(4, 1) }],
    });
    doc.effects['fx_sat'] = {
      id: 'fx_sat', type: 'color.basic',
      params: { temperature: 0, tint: 0, exposure: 0, contrast: 0, saturation: -100 },
    };
    doc.clips['c_1']!.fx = ['fx_sat'];
    doc.animations = {
      anim_sat: {
        id: 'anim_sat', effect: 'fx_sat', param: 'saturation',
        keyframes: [
          { t: rt(0, 1), value: -100, ease: 'linear' },
          { t: rt(4, 1), value: 0, ease: 'linear' },
        ],
      },
    };
    const outDir = await mkdtemp(join(tmpdir(), 'sangam-export-anim-'));
    try {
      const outputPath = join(outDir, 'anim.mp4');
      const result = await renderer.exportSequence(doc, { outputPath });
      // saturation IS runtime-commandable, so nothing should be baked.
      expect(result.warnings ?? []).toHaveLength(0);

      const head = await pngToRaw(await extractFrame(outputPath, 0.1));
      const [hr, hg, hb] = px(head, 320, 160, 90);
      expect(Math.max(hr, hg, hb) - Math.min(hr, hg, hb)).toBeLessThan(40); // ~grey

      const tail = await pngToRaw(await extractFrame(outputPath, 3.8));
      const [tr, tg] = px(tail, 320, 160, 90);
      expect(tr).toBeGreaterThan(140);
      expect(tr - tg).toBeGreaterThan(70); // red returned
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  }, 120_000);

  it('reports animated params it could not drive through ffmpeg', async () => {
    const doc = makeDoc({
      width: 320,
      height: 180,
      clips: [{ id: 'c_1', media: 'm_red', start: rt(0, 1), dur: rt(2, 1) }],
    });
    // color.vignette maps to the vignette filter, which has no commandable
    // options — the export must SAY it baked the value, never fake it.
    doc.effects['fx_vig'] = { id: 'fx_vig', type: 'color.vignette', params: { amount: 0 } };
    doc.clips['c_1']!.fx = ['fx_vig'];
    doc.animations = {
      anim_vig: {
        id: 'anim_vig', effect: 'fx_vig', param: 'amount',
        keyframes: [
          { t: rt(0, 1), value: 0, ease: 'linear' },
          { t: rt(2, 1), value: 100, ease: 'linear' },
        ],
      },
    };
    const outDir = await mkdtemp(join(tmpdir(), 'sangam-export-baked-'));
    try {
      const result = await renderer.exportSequence(doc, { outputPath: join(outDir, 'baked.mp4') });
      expect(result.warnings?.join(' ')).toContain('color.vignette.amount');
      expect(result.warnings?.join(' ')).toContain('baked');
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  }, 120_000);

  it('animates transform position through export (overlay expression)', async () => {
    const doc = makeDoc({
      width: 320,
      height: 180,
      clips: [{ id: 'c_1', media: 'm_red', start: rt(0, 1), dur: rt(4, 1) }],
    });
    doc.effects['fx_tr'] = {
      id: 'fx_tr', type: 'transform',
      params: { scale: 40, x: 0, y: 0, rotation: 0, opacity: 100 },
    };
    doc.clips['c_1']!.fx = ['fx_tr'];
    doc.animations = {
      anim_x: {
        id: 'anim_x', effect: 'fx_tr', param: 'x',
        keyframes: [
          { t: rt(0, 1), value: -90, ease: 'linear' },
          { t: rt(4, 1), value: 90, ease: 'linear' },
        ],
      },
    };
    const outDir = await mkdtemp(join(tmpdir(), 'sangam-export-motion-'));
    try {
      const outputPath = join(outDir, 'motion.mp4');
      const result = await renderer.exportSequence(doc, { outputPath });
      // Position rides an overlay expression, so nothing is baked.
      expect(result.warnings ?? []).toHaveLength(0);

      const head = await pngToRaw(await extractFrame(outputPath, 0.1));
      expect(px(head, 320, 160 - 85, 90)[0]).toBeGreaterThan(150);
      const tail = await pngToRaw(await extractFrame(outputPath, 3.8));
      expect(px(tail, 320, 160 + 85, 90)[0]).toBeGreaterThan(150);
      // ...and the block really moved: the left edge is empty at the end.
      expect(Math.max(...px(tail, 320, 160 - 85, 90))).toBeLessThanOrEqual(40);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  }, 120_000);

  it('exports an animated title exactly (drawtext expressions, nothing baked)', async () => {
    const doc = makeDoc({
      width: 320,
      height: 180,
      clips: [{ id: 'c_1', media: 'm_red', start: rt(0, 1), dur: rt(4, 1) }],
    });
    doc.media['m_text'] = { id: 'm_text', path: 'text', kind: 'text', dur: rt(86400, 1), hasAudio: false };
    doc.effects['fx_txt'] = {
      id: 'fx_txt', type: 'text.basic',
      params: { text: 'FADE', fontSize: 56, color: '0xFFFFFF', x: 0, y: 0, opacity: 0, borderWidth: 0 },
    };
    activeSequence(doc).tracks.push({ id: 't_v2', kind: 'video', name: 'TXT', clips: ['c_txt'], muted: false, locked: false });
    doc.clips['c_txt'] = {
      id: 'c_txt', track: 't_v2', media: 'm_text', in: rt(0, 1), dur: rt(4, 1), start: rt(0, 1),
      fx: ['fx_txt'], speed: rt(1, 1), volume: 1,
    };
    doc.animations = {
      anim_op: {
        id: 'anim_op', effect: 'fx_txt', param: 'opacity',
        keyframes: [
          { t: rt(0, 1), value: 0, ease: 'linear' },
          { t: rt(4, 1), value: 100, ease: 'linear' },
        ],
      },
    };
    const outDir = await mkdtemp(join(tmpdir(), 'sangam-export-title-'));
    try {
      const outputPath = join(outDir, 'title.mp4');
      const result = await renderer.exportSequence(doc, { outputPath });
      // drawtext evaluates alpha per frame, so nothing needs baking.
      expect(result.warnings ?? []).toHaveLength(0);

      const countWhite = (raw: Buffer): number => {
        let n = 0;
        for (let i = 0; i < raw.length; i += 3) {
          if (raw[i]! > 200 && raw[i + 1]! > 200 && raw[i + 2]! > 200) n++;
        }
        return n;
      };
      const head = await pngToRaw(await extractFrame(outputPath, 0.05));
      const tail = await pngToRaw(await extractFrame(outputPath, 3.8));
      expect(countWhite(head)).toBeLessThan(40); // invisible at the head
      expect(countWhite(tail)).toBeGreaterThan(200); // drawn at the tail
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  }, 120_000);

  it('honors export options: mkv container, 60 fps duplicate, bitrate mode, mono 44.1k audio', async () => {
    const doc = makeDoc({
      width: 320,
      height: 180,
      clips: [{ id: 'c_1', media: 'm_test', start: rt(0, 1), dur: rt(2, 1) }],
    });
    const outDir = await mkdtemp(join(tmpdir(), 'sangam-export-options-test-'));
    try {
      const outputPath = join(outDir, 'out.mkv');
      await renderer.exportSequence(doc, {
        outputPath,
        format: 'mkv',
        fps: 60,
        videoBitrateKbps: 800,
        audioBitrateKbps: 128,
        audioSampleRate: 44100,
        audioChannels: 1,
      });
      const { stdout } = await execFileAsync('ffprobe', [
        '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', outputPath,
      ]);
      const probed = JSON.parse(stdout) as {
        format?: { format_name?: string };
        streams?: Array<{
          codec_type?: string;
          codec_name?: string;
          r_frame_rate?: string;
          sample_rate?: string;
          channels?: number;
        }>;
      };
      expect(probed.format?.format_name).toContain('matroska');
      const video = probed.streams?.find((s) => s.codec_type === 'video');
      const audio = probed.streams?.find((s) => s.codec_type === 'audio');
      expect(video?.r_frame_rate).toBe('60/1');
      expect(audio?.sample_rate).toBe('44100');
      expect(audio?.channels).toBe(1);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  }, 120_000);

  it('exports a dip-to-black transition on the cut (dark at the cut, normal either side)', async () => {
    const doc = makeDoc({
      width: 320,
      height: 180,
      clips: [
        // Outgoing red clip 0-4 (source 0-4 of 10s media: out-handle exists).
        { id: 'c_a', media: 'm_red', start: rt(0, 1), dur: rt(4, 1) },
        // Incoming testsrc clip 4-8 reading source from 5s (pre-handle exists).
        { id: 'c_b', media: 'm_test', start: rt(4, 1), dur: rt(4, 1), in: rt(5, 1) },
      ],
    });
    doc.transitions = {
      tr_1: { id: 'tr_1', track: 't_v1', fromClip: 'c_a', kind: 'dip_black', dur: rt(1, 1) },
    };
    const outDir = await mkdtemp(join(tmpdir(), 'sangam-export-transition-test-'));
    try {
      const outputPath = join(outDir, 'out.mp4');
      const result = await renderer.exportSequence(doc, { outputPath, crf: 28 });
      expect(Math.abs(result.durationSeconds - 8)).toBeLessThanOrEqual(0.15);

      const { stdout } = await execFileAsync('ffprobe', [
        '-v', 'error', '-print_format', 'json', '-show_format', outputPath,
      ]);
      const probed = JSON.parse(stdout) as { format?: { duration?: string } };
      expect(Math.abs(Number(probed.format?.duration) - 8)).toBeLessThanOrEqual(0.15);

      const rawRed = await pngToRaw(await extractFrame(outputPath, 2.0));
      const [rRed] = px(rawRed, 320, 160, 90);
      expect(rRed).toBeGreaterThan(200);

      const rawMid = await pngToRaw(await extractFrame(outputPath, 4.0));
      const [rMid, gMid, bMid] = px(rawMid, 320, 160, 90);
      expect(Math.max(rMid, gMid, bMid)).toBeLessThan(100);

      const rawTest = await pngToRaw(await extractFrame(outputPath, 6.0));
      const [rTest, gTest, bTest] = px(rawTest, 320, 160, 90);
      expect(rTest > 200 && gTest < 60 && bTest < 60).toBe(false);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  }, 120_000);

  it('exports the same cut WITHOUT a transition unchanged (no-transition path regression)', async () => {
    const doc = makeDoc({
      width: 320,
      height: 180,
      clips: [
        { id: 'c_a', media: 'm_red', start: rt(0, 1), dur: rt(4, 1) },
        { id: 'c_b', media: 'm_test', start: rt(4, 1), dur: rt(4, 1), in: rt(5, 1) },
      ],
    });
    const outDir = await mkdtemp(join(tmpdir(), 'sangam-export-notransition-test-'));
    try {
      const outputPath = join(outDir, 'out.mp4');
      const result = await renderer.exportSequence(doc, { outputPath, crf: 28 });
      expect(Math.abs(result.durationSeconds - 8)).toBeLessThanOrEqual(0.15);

      const { stdout } = await execFileAsync('ffprobe', [
        '-v', 'error', '-print_format', 'json', '-show_format', outputPath,
      ]);
      const probed = JSON.parse(stdout) as { format?: { duration?: string } };
      expect(Math.abs(Number(probed.format?.duration) - 8)).toBeLessThanOrEqual(0.15);

      const rawRed = await pngToRaw(await extractFrame(outputPath, 2.0));
      const [rRed, gRed, bRed] = px(rawRed, 320, 160, 90);
      expect(rRed).toBeGreaterThan(200);
      expect(gRed).toBeLessThan(60);
      expect(bRed).toBeLessThan(60);

      const rawTest = await pngToRaw(await extractFrame(outputPath, 6.0));
      const [rTest, gTest, bTest] = px(rawTest, 320, 160, 90);
      expect(rTest > 200 && gTest < 60 && bTest < 60).toBe(false);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  }, 120_000);

  it('exports a crossfade so the cut frame is a genuine red/testsrc mix', async () => {
    const doc = makeDoc({
      width: 320,
      height: 180,
      clips: [
        { id: 'c_a', media: 'm_red', start: rt(0, 1), dur: rt(4, 1) },
        { id: 'c_b', media: 'm_test', start: rt(4, 1), dur: rt(4, 1), in: rt(5, 1) },
      ],
    });
    doc.transitions = {
      tr_1: { id: 'tr_1', track: 't_v1', fromClip: 'c_a', kind: 'crossfade', dur: rt(1, 1) },
    };
    const outDir = await mkdtemp(join(tmpdir(), 'sangam-export-crossfade-test-'));
    try {
      const outputPath = join(outDir, 'out.mp4');
      await renderer.exportSequence(doc, { outputPath, crf: 28 });

      const rawMid = await pngToRaw(await extractFrame(outputPath, 4.0));
      const [rMid, gMid, bMid] = px(rawMid, 320, 160, 90);
      // Neither pure red (outgoing clip alone) nor near-black: a real blend.
      expect(rMid).toBeLessThan(200);
      expect(Math.max(rMid, gMid, bMid)).toBeGreaterThan(60);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  }, 120_000);

  it('crossfades audio under a transition (no dead air at the cut)', async () => {
    // Both sides carry the sine tone; with the audio crossfade the cut window
    // must stay audible (a hard cut with extended handles would also pass a
    // naive silence check, so assert level continuity: the cut-window level
    // is within a few dB of the mid-clip level).
    const doc = makeDoc({
      width: 320,
      height: 180,
      clips: [
        { id: 'c_a', media: 'm_test', start: rt(0, 1), dur: rt(4, 1), in: rt(0, 1) },
        { id: 'c_b', media: 'm_test', start: rt(4, 1), dur: rt(4, 1), in: rt(5, 1) },
      ],
    });
    doc.transitions = {
      tr_1: { id: 'tr_1', track: 't_v1', fromClip: 'c_a', kind: 'crossfade', dur: rt(1, 1) },
    };
    const outDir = await mkdtemp(join(tmpdir(), 'sangam-export-audiofade-test-'));
    try {
      const outputPath = join(outDir, 'out.mp4');
      await renderer.exportSequence(doc, { outputPath, crf: 28 });

      const meanVolume = async (from: number, to: number): Promise<number> => {
        const { stderr } = await execFileAsync('ffmpeg', [
          '-hide_banner', '-nostdin',
          '-ss', from.toFixed(3), '-to', to.toFixed(3), '-i', outputPath,
          '-map', 'a:0', '-af', 'volumedetect', '-f', 'null', '-',
        ]);
        const m = /mean_volume:\s*(-?[\d.]+) dB/.exec(stderr);
        if (!m) throw new Error(`no volumedetect output: ${stderr.slice(-400)}`);
        return Number(m[1]);
      };

      const midClip = await meanVolume(1.5, 2.5); // steady-state reference
      const cutWindow = await meanVolume(3.6, 4.4); // spans the transition
      expect(cutWindow).toBeGreaterThan(-45); // audible, not dead air
      expect(Math.abs(cutWindow - midClip)).toBeLessThan(6); // level continuity
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  }, 120_000);

  it('exports a mixed run: transition on one cut, hard cut on the other', async () => {
    // Three touching clips A|B|C with a dip_black only on the A|B cut.
    const doc = makeDoc({
      width: 320,
      height: 180,
      clips: [
        { id: 'c_a', media: 'm_red', start: rt(0, 1), dur: rt(3, 1) },
        { id: 'c_b', media: 'm_test', start: rt(3, 1), dur: rt(3, 1), in: rt(4, 1) },
        { id: 'c_c', media: 'm_red', start: rt(6, 1), dur: rt(2, 1), in: rt(7, 1) },
      ],
    });
    doc.transitions = {
      tr_1: { id: 'tr_1', track: 't_v1', fromClip: 'c_a', kind: 'dip_black', dur: rt(1, 1) },
    };
    const outDir = await mkdtemp(join(tmpdir(), 'sangam-export-mixedrun-test-'));
    try {
      const outputPath = join(outDir, 'out.mp4');
      const result = await renderer.exportSequence(doc, { outputPath, crf: 28 });
      expect(Math.abs(result.durationSeconds - 8)).toBeLessThan(0.15);

      // Transitioned cut: dark at 3.0.
      const rawT = await pngToRaw(await extractFrame(outputPath, 3.0));
      expect(Math.max(...px(rawT, 320, 160, 90))).toBeLessThan(100);
      // Hard cut at 6.0: just after it, C is pure red (no blend).
      const rawC = await pngToRaw(await extractFrame(outputPath, 6.3));
      const [rC, gC] = px(rawC, 320, 160, 90);
      expect(rC).toBeGreaterThan(200);
      expect(gC).toBeLessThan(60);
      // Mid-B is testsrc content, not red-dominated solid.
      const rawB = await pngToRaw(await extractFrame(outputPath, 4.8));
      const pixels = [px(rawB, 320, 100, 90), px(rawB, 320, 220, 90)];
      expect(pixels.some(([r, g, b]) => g > 100 || b > 100)).toBe(true);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  }, 120_000);
});

/* ------------------------------------------------------------------------ */
/* Motion graphics: shape layers and per-character text (Doc 01 §4.10)       */
/* ------------------------------------------------------------------------ */

/** A document with a red video bed and one virtual layer clip above it. */
function docWithLayer(
  kind: 'text' | 'shape',
  fx: Record<string, SangamDocument['effects'][string]>,
  fxOrder: string[],
  dur = rt(4, 1),
): SangamDocument {
  const doc = makeDoc({
    width: 320,
    height: 180,
    clips: [{ id: 'c_1', media: 'm_red', start: rt(0, 1), dur }],
  });
  const mediaId = `m_${kind}` as MediaId;
  doc.media[mediaId] = { id: mediaId, path: kind, kind, dur: rt(86400, 1), hasAudio: false };
  Object.assign(doc.effects, fx);
  activeSequence(doc).tracks.push({ id: 't_v2', kind: 'video', name: 'LAYER', clips: ['c_layer'], muted: false, locked: false });
  doc.clips['c_layer' as ClipId] = {
    id: 'c_layer' as ClipId, track: 't_v2', media: mediaId,
    in: rt(0, 1), dur, start: rt(0, 1),
    fx: fxOrder as Array<`fx_${string}`>, speed: rt(1, 1), volume: 1,
  };
  return doc;
}

function countWhitish(raw: Buffer): number {
  let n = 0;
  for (let i = 0; i < raw.length; i += 3) {
    if (raw[i]! > 200 && raw[i + 1]! > 200 && raw[i + 2]! > 200) n++;
  }
  return n;
}

describe('FfmpegRenderer — shape layers', () => {
  it('draws a filled, stroked rounded rectangle over the layer below it', async () => {
    const doc = docWithLayer(
      'shape',
      {
        fx_shape: {
          id: 'fx_shape', type: 'shape.basic',
          params: {
            shape: 'rectangle', width: 160, height: 80, x: 0, y: 0, rotation: 0, opacity: 100,
            fillColor: '0x0000FF', fillOpacity: 100, strokeColor: '0xFFFFFF', strokeWidth: 6,
            radiusTopLeft: 24, radiusTopRight: 24, radiusBottomRight: 24, radiusBottomLeft: 24,
            points: 5, innerRadius: 45,
          },
        },
      },
      ['fx_shape'],
    );
    const raw = await pngToRaw((await renderer.renderFrame(doc, { at: rt(1, 1), width: 320 })).png);
    // Centre is the blue fill.
    const [r, g, b] = px(raw, 320, 160, 90);
    expect(b).toBeGreaterThan(180);
    expect(r).toBeLessThan(80);
    expect(g).toBeLessThan(80);
    // The white stroke exists somewhere along the top edge of the box.
    expect(countWhitish(raw)).toBeGreaterThan(100);
    // Outside the shape the red bed shows through — the layer is transparent.
    expect(px(raw, 320, 6, 6)[0]).toBeGreaterThan(180);
    expect(px(raw, 320, 6, 6)[2]).toBeLessThan(80);
    // A rounded corner of the box is NOT painted (radius 24 at 160x80 centred
    // in a 320x180 frame puts the box's top-left corner at 80,50).
    const corner = px(raw, 320, 81, 51);
    expect(corner[0]).toBeGreaterThan(180);
    expect(corner[2]).toBeLessThan(80);
    // …while the middle of the top edge IS painted (stroke, then fill below).
    expect(px(raw, 320, 160, 53)[2]).toBeGreaterThan(120);
  }, 60_000);

  it('positions and rotates a star, and honours layer opacity', async () => {
    const shape = (over: Record<string, number | string>): SangamDocument =>
      docWithLayer(
        'shape',
        {
          fx_shape: {
            id: 'fx_shape', type: 'shape.basic',
            params: {
              shape: 'star', width: 80, height: 80, x: 0, y: 0, rotation: 0, opacity: 100,
              fillColor: '0x00FF00', fillOpacity: 100, strokeColor: '0x000000', strokeWidth: 0,
              radiusTopLeft: 0, radiusTopRight: 0, radiusBottomRight: 0, radiusBottomLeft: 0,
              points: 5, innerRadius: 40, ...over,
            },
          },
        },
        ['fx_shape'],
      );

    const centred = await pngToRaw((await renderer.renderFrame(shape({}), { at: rt(1, 1), width: 320 })).png);
    expect(px(centred, 320, 160, 90)[1]).toBeGreaterThan(180);

    // x = -100 moves it left: the centre is red again, the left has green.
    const moved = await pngToRaw((await renderer.renderFrame(shape({ x: -100 }), { at: rt(1, 1), width: 320 })).png);
    expect(px(moved, 320, 160, 90)[0]).toBeGreaterThan(180);
    expect(px(moved, 320, 60, 90)[1]).toBeGreaterThan(180);

    // Half opacity blends the green toward the red bed underneath.
    const faded = await pngToRaw((await renderer.renderFrame(shape({ opacity: 50 }), { at: rt(1, 1), width: 320 })).png);
    const [fr, fg] = px(faded, 320, 160, 90);
    expect(fg).toBeGreaterThan(60);
    expect(fg).toBeLessThan(200);
    expect(fr).toBeGreaterThan(60);

    // Rotating by 36 degrees turns a 5-point star's tip into a notch.
    const upright = await pngToRaw((await renderer.renderFrame(shape({}), { at: rt(1, 1), width: 320 })).png);
    const turned = await pngToRaw((await renderer.renderFrame(shape({ rotation: 36 }), { at: rt(1, 1), width: 320 })).png);
    const tipY = 90 - 36;
    expect(px(upright, 320, 160, tipY)[1]).toBeGreaterThan(150);
    expect(px(turned, 320, 160, tipY)[1]).toBeLessThan(120);
  }, 120_000);

  it('animates shape position in the frame server', async () => {
    const doc = docWithLayer(
      'shape',
      {
        fx_shape: {
          id: 'fx_shape', type: 'shape.basic',
          params: {
            shape: 'ellipse', width: 60, height: 60, x: -100, y: 0, rotation: 0, opacity: 100,
            fillColor: '0x00FF00', fillOpacity: 100, strokeColor: '0x000000', strokeWidth: 0,
            radiusTopLeft: 0, radiusTopRight: 0, radiusBottomRight: 0, radiusBottomLeft: 0,
            points: 5, innerRadius: 45,
          },
        },
      },
      ['fx_shape'],
    );
    doc.animations = {
      anim_x: {
        id: 'anim_x', effect: 'fx_shape', param: 'x',
        keyframes: [
          { t: rt(0, 1), value: -100, ease: 'linear' },
          { t: rt(4, 1), value: 100, ease: 'linear' },
        ],
      },
    };
    const head = await pngToRaw((await renderer.renderFrame(doc, { at: rt(1, 30), width: 320 })).png);
    const tail = await pngToRaw((await renderer.renderFrame(doc, { at: rt(119, 30), width: 320 })).png);
    expect(px(head, 320, 60, 90)[1]).toBeGreaterThan(180);
    expect(px(head, 320, 260, 90)[1]).toBeLessThan(80);
    expect(px(tail, 320, 260, 90)[1]).toBeGreaterThan(180);
    expect(px(tail, 320, 60, 90)[1]).toBeLessThan(80);
  }, 90_000);
});

describe('FfmpegRenderer — text animators', () => {
  /** 'HHH' with an animator that hides the characters inside its range. */
  function animatedTextDoc(selectorParams: Record<string, number | string>): SangamDocument {
    return docWithLayer(
      'text',
      {
        fx_txt: {
          id: 'fx_txt', type: 'text.basic',
          params: { text: 'HHHH', fontSize: 48, color: '0xFFFFFF', x: 0, y: 0, opacity: 100, borderWidth: 0 },
        },
        fx_anim: {
          id: 'fx_anim', type: 'text.animator',
          params: {
            selectorStart: 0, selectorEnd: 100, selectorOffset: 0, selectorUnits: 'percent',
            selectorShape: 'square', selectorEaseHigh: 0, selectorEaseLow: 0,
            x: 0, y: 0, scale: 100, rotation: 0, opacity: 100, tracking: 0,
            ...selectorParams,
          },
        },
      },
      ['fx_txt', 'fx_anim'],
    );
  }

  it('applies the animator to the selected characters ONLY', async () => {
    const all = await pngToRaw(
      (await renderer.renderFrame(animatedTextDoc({ opacity: 100 }), { at: rt(1, 1), width: 320 })).png,
    );
    const half = await pngToRaw(
      (await renderer.renderFrame(
        animatedTextDoc({ opacity: 0, selectorUnits: 'characters', selectorStart: 0, selectorEnd: 2 }),
        { at: rt(1, 1), width: 320 },
      )).png,
    );
    const none = await pngToRaw(
      (await renderer.renderFrame(animatedTextDoc({ opacity: 0 }), { at: rt(1, 1), width: 320 })).png,
    );
    const allWhite = countWhitish(all);
    expect(allWhite).toBeGreaterThan(300);
    // Hiding two of four identical glyphs leaves about half the ink.
    expect(countWhitish(half)).toBeGreaterThan(allWhite * 0.3);
    expect(countWhitish(half)).toBeLessThan(allWhite * 0.7);
    expect(countWhitish(none)).toBe(0);
  }, 120_000);

  it('keeps every character on ONE baseline (drawtext aligns ink tops, we do not)', async () => {
    // 'A' and 'o' have very different ink tops; if the baseline were wrong
    // their ink BOTTOMS would not line up.
    const doc = docWithLayer(
      'text',
      {
        fx_txt: {
          id: 'fx_txt', type: 'text.basic',
          params: { text: 'AoAo', fontSize: 64, color: '0xFFFFFF', x: 0, y: 0, opacity: 100, borderWidth: 0 },
        },
        fx_anim: {
          id: 'fx_anim', type: 'text.animator',
          params: {
            selectorStart: 0, selectorEnd: 0, selectorOffset: 0, selectorUnits: 'percent',
            selectorShape: 'square', selectorEaseHigh: 0, selectorEaseLow: 0,
            x: 0, y: 0, scale: 100, rotation: 0, opacity: 100, tracking: 0,
          },
        },
      },
      ['fx_txt', 'fx_anim'],
    );
    const raw = await pngToRaw((await renderer.renderFrame(doc, { at: rt(1, 1), width: 320 })).png);
    // Group inked columns into glyph bands, and take the LOWEST ink in each —
    // a single column through the middle of an 'A' bottoms out at the
    // crossbar, not the baseline, so per-column readings would lie.
    const bottoms: number[] = [];
    let band: number | null = null;
    for (let x = 0; x <= 320; x++) {
      let bottom = -1;
      if (x < 320) {
        for (let y = 0; y < 180; y++) {
          const [r, g, b] = px(raw, 320, x, y);
          if (r > 200 && g > 200 && b > 200) bottom = y;
        }
      }
      if (bottom >= 0) band = band === null ? bottom : Math.max(band, bottom);
      else if (band !== null) {
        bottoms.push(band);
        band = null;
      }
    }
    expect(bottoms.length).toBeGreaterThanOrEqual(2);
    // 'A' sits on the baseline, 'o' overshoots it by a pixel or two at most.
    expect(Math.max(...bottoms) - Math.min(...bottoms)).toBeLessThanOrEqual(3);
  }, 60_000);

  it('renders Devanagari as one shaped run instead of splitting it', async () => {
    const doc = docWithLayer(
      'text',
      {
        fx_txt: {
          id: 'fx_txt', type: 'text.basic',
          params: {
            text: 'नमस्ते', fontSize: 56, color: '0xFFFFFF', x: 0, y: 0, opacity: 100, borderWidth: 0,
            fontFile: DEV_FONT,
          },
        },
        fx_anim: {
          id: 'fx_anim', type: 'text.animator',
          params: {
            selectorStart: 0, selectorEnd: 100, selectorOffset: 0, selectorUnits: 'percent',
            selectorShape: 'square', selectorEaseHigh: 0, selectorEaseLow: 0,
            x: 0, y: 0, scale: 100, rotation: 0, opacity: 0, tracking: 0,
          },
        },
      },
      ['fx_txt', 'fx_anim'],
    );
    // The animator still applies (opacity 0 over the whole range hides it)…
    expect(countWhitish(await pngToRaw((await renderer.renderFrame(doc, { at: rt(1, 1), width: 320 })).png))).toBe(0);
    // …and with the animator neutral the shaped run draws normally.
    doc.effects['fx_anim']!.params['opacity'] = 100;
    expect(
      countWhitish(await pngToRaw((await renderer.renderFrame(doc, { at: rt(1, 1), width: 320 })).png)),
    ).toBeGreaterThan(200);
  }, 90_000);
});

describe('FfmpegRenderer.exportSequence — motion graphics', () => {
  it('exports a shape layer, driving position by expression and opacity by sendcmd', async () => {
    const doc = docWithLayer(
      'shape',
      {
        fx_shape: {
          id: 'fx_shape', type: 'shape.basic',
          params: {
            shape: 'ellipse', width: 60, height: 60, x: -90, y: 0, rotation: 0, opacity: 10,
            fillColor: '0x00FF00', fillOpacity: 100, strokeColor: '0x000000', strokeWidth: 0,
            radiusTopLeft: 0, radiusTopRight: 0, radiusBottomRight: 0, radiusBottomLeft: 0,
            points: 5, innerRadius: 45,
          },
        },
      },
      ['fx_shape'],
      rt(2, 1),
    );
    doc.animations = {
      anim_x: {
        id: 'anim_x', effect: 'fx_shape', param: 'x',
        keyframes: [
          { t: rt(0, 1), value: -90, ease: 'linear' },
          { t: rt(2, 1), value: 90, ease: 'linear' },
        ],
      },
      anim_op: {
        id: 'anim_op', effect: 'fx_shape', param: 'opacity',
        keyframes: [
          { t: rt(0, 1), value: 10, ease: 'linear' },
          { t: rt(2, 1), value: 100, ease: 'linear' },
        ],
      },
      anim_w: {
        id: 'anim_w', effect: 'fx_shape', param: 'width',
        keyframes: [
          { t: rt(0, 1), value: 60, ease: 'linear' },
          { t: rt(2, 1), value: 160, ease: 'linear' },
        ],
      },
    };
    const dir = await mkdtemp(join(tmpdir(), 'sangam-shape-export-'));
    try {
      const out = join(dir, 'shape.mp4');
      const result = await renderer.exportSequence(doc, { outputPath: out, crf: 20 });
      await access(out);

      const head = await pngToRaw(await extractFrame(out, 0.1));
      const tail = await pngToRaw(await extractFrame(out, 1.85));
      // Position moved left → right.
      expect(px(head, 320, 70, 90)[1]).toBeGreaterThan(px(head, 320, 250, 90)[1]);
      expect(px(tail, 320, 250, 90)[1]).toBeGreaterThan(px(tail, 320, 70, 90)[1]);
      // Opacity ramped: the shape is far more solid at the tail.
      expect(px(tail, 320, 250, 90)[1]).toBeGreaterThan(px(head, 320, 70, 90)[1] + 60);
      // Width lives in the raster, so it is baked — and SAID SO.
      expect(result.warnings?.join(' ')).toMatch(/shape\.basic\.width \(baked/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('exports per-character text animation through a keyframed range selector', async () => {
    const doc = docWithLayer(
      'text',
      {
        fx_txt: {
          id: 'fx_txt', type: 'text.basic',
          params: { text: 'HHHH', fontSize: 48, color: '0xFFFFFF', x: 0, y: 0, opacity: 100, borderWidth: 0 },
        },
        fx_anim: {
          id: 'fx_anim', type: 'text.animator',
          params: {
            selectorStart: 0, selectorEnd: 100, selectorOffset: 0, selectorUnits: 'percent',
            selectorShape: 'square', selectorEaseHigh: 0, selectorEaseLow: 0,
            x: 0, y: 0, scale: 100, rotation: 0, opacity: 0, tracking: 0,
          },
        },
      },
      ['fx_txt', 'fx_anim'],
      rt(2, 1),
    );
    // Typewriter: the hidden range's START slides right, revealing characters.
    doc.animations = {
      anim_sel: {
        id: 'anim_sel', effect: 'fx_anim', param: 'selectorStart',
        keyframes: [
          { t: rt(0, 1), value: 0, ease: 'linear' },
          { t: rt(2, 1), value: 100, ease: 'linear' },
        ],
      },
    };
    const dir = await mkdtemp(join(tmpdir(), 'sangam-kinetic-export-'));
    try {
      const out = join(dir, 'kinetic.mp4');
      await renderer.exportSequence(doc, { outputPath: out, crf: 18 });
      const head = countWhitish(await pngToRaw(await extractFrame(out, 0.05)));
      const mid = countWhitish(await pngToRaw(await extractFrame(out, 1.0)));
      const tail = countWhitish(await pngToRaw(await extractFrame(out, 1.9)));
      // Nothing, then half the word, then all of it — in the ENCODED file.
      expect(head).toBe(0);
      expect(mid).toBeGreaterThan(0);
      expect(tail).toBeGreaterThan(mid + 100);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 150_000);

  it('reports the CONJUNCT approximation in export warnings for Devanagari', async () => {
    const doc = docWithLayer(
      'text',
      {
        fx_txt: {
          id: 'fx_txt', type: 'text.basic',
          params: {
            text: 'नमस्ते', fontSize: 48, color: '0xFFFFFF', x: 0, y: 0, opacity: 100, borderWidth: 0,
            fontFile: DEV_FONT,
          },
        },
        fx_anim: {
          id: 'fx_anim', type: 'text.animator',
          params: {
            selectorStart: 0, selectorEnd: 100, selectorOffset: 0, selectorUnits: 'percent',
            selectorShape: 'square', selectorEaseHigh: 0, selectorEaseLow: 0,
            x: 0, y: 0, scale: 100, rotation: 20, opacity: 60, tracking: 0,
          },
        },
      },
      ['fx_txt', 'fx_anim'],
      rt(1, 1),
    );
    const dir = await mkdtemp(join(tmpdir(), 'sangam-dev-export-'));
    try {
      const out = join(dir, 'dev.mp4');
      const result = await renderer.exportSequence(doc, { outputPath: out, crf: 24 });
      const warnings = result.warnings?.join(' ') ?? '';
      // Devanagari no longer falls back to one run — it animates per akshara.
      // What IS still approximate is the width of a conjunct, and the export
      // says so by count rather than leaving the caption quietly mis-spaced.
      expect(warnings).toMatch(/conjunct cluster/);
      expect(warnings).not.toMatch(/shaped as one run/);
      expect(warnings).toMatch(/rotation is not rendered/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

/**
 * Bad input and wedged processes. Both failure modes used to be SILENT: a
 * plain number where a rational time belongs formatted as the literal string
 * "NaN" inside `setpts=PTS+NaN/TB`, which composed a black frame from an
 * ffmpeg process that then never exited — in the app, a frozen viewer with
 * no error at all.
 */
describe('FfmpegRenderer input validation and timeouts', () => {
  const simpleDoc = (): SangamDocument =>
    makeDoc({
      width: 320,
      height: 180,
      clips: [{ id: 'c_1', media: 'm_red', start: rt(0, 1), dur: rt(4, 1) }],
    });

  it('rejects a numeric time with a coded error instead of rendering black', async () => {
    const doc = simpleDoc();
    await expect(renderer.renderFrame(doc, { at: 1.5 as never })).rejects.toMatchObject({
      code: 'render.bad_time',
    });
    // The message has to name the field and what it got, or it is not a fix.
    await expect(renderer.renderFrame(doc, { at: 1.5 as never })).rejects.toThrow(
      /renderFrame: req\.at.*1\.5 \(number\)/s,
    );
    await expect(
      renderer.renderScope(doc, { at: 2 as never, kind: 'waveform' }),
    ).rejects.toMatchObject({ code: 'render.bad_time' });
    await expect(
      renderer.renderContactSheet(doc, { times: [rt(1, 1), 2.5 as never] }),
    ).rejects.toThrow(/req\.times\[1\]/);
    await expect(renderer.renderContactSheet(doc, { times: [{ num: 1, den: 0 } as never] })).rejects.toMatchObject(
      { code: 'render.bad_time' },
    );

    const badExport = simpleDoc();
    badExport.clips['c_1']!.start = 0 as never;
    await expect(renderer.exportSequence(badExport, { outputPath: '/tmp/never-written.mp4' })).rejects.toMatchObject(
      { code: 'render.bad_time' },
    );
  }, 60_000);

  it('refuses to run ffmpeg when a built filter carries NaN', async () => {
    const doc = simpleDoc();
    // A NaN that survives the entry-point check but poisons the graph: an
    // effect param reaches the overlay's position expression directly.
    doc.effects['fx_t'] = { id: 'fx_t', type: 'transform', params: { x: Number.NaN, y: 0 } };
    doc.clips['c_1']!.fx = ['fx_t'];
    await expect(renderer.renderFrame(doc, { at: rt(1, 1), width: 320 })).rejects.toMatchObject({
      code: 'render.bad_filter',
    });

    // A NaN crop value would otherwise slip through every `> 0` comparison
    // and quietly render nothing at all.
    const cropDoc = simpleDoc();
    cropDoc.clips['c_1']!.crop = { left: 0, top: 0, right: 0, bottom: 0, radius: Number.NaN };
    await expect(renderer.renderFrame(cropDoc, { at: rt(1, 1), width: 320 })).rejects.toMatchObject({
      code: 'render.bad_params',
    });
  }, 60_000);

  it.runIf(process.platform !== 'win32')(
    'kills an ffmpeg that never exits instead of waiting forever',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'sangam-hang-'));
      try {
        // A stand-in ffmpeg that hangs. Far more honest than mocking the
        // renderer: the real execFile call is what has to time out.
        const fake = join(dir, 'ffmpeg');
        await writeFile(fake, '#!/bin/sh\nsleep 600\n', { mode: 0o755 });
        process.env['SANGAM_FFMPEG'] = fake;
        process.env['SANGAM_FFMPEG_TIMEOUT_MS'] = '600';
        const started = Date.now();
        await expect(renderer.renderFrame(simpleDoc(), { at: rt(1, 1), width: 320 })).rejects.toMatchObject({
          code: 'render.timeout',
        });
        // It returned because it was killed, not because `sleep 600` ended.
        expect(Date.now() - started).toBeLessThan(20_000);
        // And the error names the command it killed.
        process.env['SANGAM_FFMPEG_TIMEOUT_MS'] = '400';
        await expect(renderer.renderFrame(simpleDoc(), { at: rt(1, 1), width: 320 })).rejects.toThrow(
          /Command tail:.*frame\.png/s,
        );
      } finally {
        delete process.env['SANGAM_FFMPEG'];
        delete process.env['SANGAM_FFMPEG_TIMEOUT_MS'];
        await rm(dir, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
