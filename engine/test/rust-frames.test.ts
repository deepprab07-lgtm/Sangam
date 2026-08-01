/**
 * Rust frame-service fast path (milestone 3): PNG encoder correctness
 * (always) and renderFrame parity between the Rust compose path and the
 * ffmpeg reference (only when the compose-capable sangam-frames binary is
 * built — probed at runtime, skipped honestly otherwise).
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { activeSequence, emptyDocument, rt, type SangamDocument } from '@sangam/formats';
import { FfmpegRenderer } from '../src/render/ffmpeg.js';
import { encodePngRgb24 } from '../src/render/png.js';
import { RustFrameService } from '../src/render/rust-frames.js';

const execFileAsync = promisify(execFile);
const BINARY = join(__dirname, '..', '..', 'engine-rs', 'target', 'release', 'sangam-frames');

let mediaDir: string;
let redMp4: string;
let patternMp4: string;
const renderer = new FfmpegRenderer();

async function ffmpeg(args: string[]): Promise<void> {
  await execFileAsync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
}

async function pngToRaw(png: Buffer): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'sangam-rustpx-'));
  try {
    const p = join(dir, 'in.png');
    await writeFile(p, png);
    const { stdout } = await execFileAsync(
      'ffmpeg',
      ['-hide_banner', '-loglevel', 'error', '-i', p, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'],
      { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 },
    );
    return stdout;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

beforeAll(async () => {
  mediaDir = await mkdtemp(join(tmpdir(), 'sangam-rustframes-'));
  redMp4 = join(mediaDir, 'red.mp4');
  patternMp4 = join(mediaDir, 'pattern.mp4');
  await ffmpeg([
    '-f', 'lavfi', '-i', 'color=c=red:duration=4:size=640x360:rate=30',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', redMp4,
  ]);
  await ffmpeg([
    '-f', 'lavfi', '-i', 'testsrc2=duration=4:size=640x360:rate=30',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', patternMp4,
  ]);
}, 60_000);

afterAll(async () => {
  await rm(mediaDir, { recursive: true, force: true });
});

function makeDoc(): SangamDocument {
  const doc = emptyDocument('proj_rust', 'Rust', {
    width: 640,
    height: 360,
    fps: rt(30, 1),
    sampleRate: 48000,
  });
  doc.media['m_red'] = {
    id: 'm_red', path: redMp4, kind: 'video', dur: rt(4, 1),
    width: 640, height: 360, fps: rt(30, 1), hasAudio: false,
  };
  doc.media['m_pat'] = {
    id: 'm_pat', path: patternMp4, kind: 'video', dur: rt(4, 1),
    width: 640, height: 360, fps: rt(30, 1), hasAudio: false,
  };
  activeSequence(doc).tracks.push(
    { id: 't_v1', kind: 'video', name: 'V1', clips: ['c_bg'], muted: false, locked: false },
    { id: 't_v2', kind: 'video', name: 'V2', clips: ['c_top'], muted: false, locked: false },
  );
  doc.clips['c_bg'] = {
    id: 'c_bg', track: 't_v1', media: 'm_pat', in: rt(0, 1), dur: rt(4, 1), start: rt(0, 1),
    fx: [], speed: rt(1, 1), volume: 1,
  };
  doc.clips['c_top'] = {
    id: 'c_top', track: 't_v2', media: 'm_red', in: rt(0, 1), dur: rt(4, 1), start: rt(0, 1),
    fx: [], speed: rt(1, 1), volume: 1,
    // zoom: true because the Rust compositor crops BEFORE the fit. That is
    // now the opt-in path on the ffmpeg side too, so this stays a real
    // comparison; a default (revealing) crop makes renderFrame fall back to
    // ffmpeg, which would turn this parity test into a tautology.
    crop: { left: 0.1, top: 0.1, right: 0.1, bottom: 0.1, radius: 60, feather: 6, zoom: true },
  };
  return doc;
}

describe('PNG encoder', () => {
  it('round-trips raw RGB24 byte-for-byte through ffmpeg decode', async () => {
    const w = 5;
    const h = 3;
    const rgb = Buffer.alloc(w * h * 3);
    for (let i = 0; i < w * h; i++) {
      rgb[i * 3] = (i * 17) % 256;
      rgb[i * 3 + 1] = (i * 53) % 256;
      rgb[i * 3 + 2] = (i * 101) % 256;
    }
    const decoded = await pngToRaw(encodePngRgb24(rgb, w, h));
    expect(decoded.equals(rgb)).toBe(true);
  });
});

describe.skipIf(!existsSync(BINARY))('Rust compose fast path', () => {
  it('matches the ffmpeg reference within tolerance (2 layers, rounded crop)', async (ctx) => {
    // Probe: milestone-1 binaries lack compose — skip honestly, never fake.
    const probe = new RustFrameService(BINARY);
    try {
      await probe.compose({ width: 16, height: 16, layers: [{ path: redMp4, at: 0.5 }] });
    } catch {
      probe.close();
      ctx.skip();
      return;
    }

    const doc = makeDoc();
    const req = { at: rt(1, 1), width: 640 };

    delete process.env['SANGAM_RUST_FRAMES'];
    const reference = await renderer.renderFrame(doc, req);

    process.env['SANGAM_RUST_FRAMES'] = '1';
    process.env['SANGAM_RUST_FRAMES_BIN'] = BINARY;
    let fast;
    try {
      fast = await renderer.renderFrame(doc, req);
    } finally {
      delete process.env['SANGAM_RUST_FRAMES'];
      delete process.env['SANGAM_RUST_FRAMES_BIN'];
      probe.close();
    }

    expect(fast.widthPx).toBe(reference.widthPx);
    expect(fast.heightPx).toBe(reference.heightPx);
    const a = await pngToRaw(reference.png);
    const b = await pngToRaw(fast.png);
    expect(b.length).toBe(a.length);
    // The ffmpeg path runs through yuv420p (chroma subsampling); the Rust
    // path stays RGB — identical bytes are impossible, so gate on the mean
    // absolute channel difference (Doc 02 §9's SSIM-tolerance spirit).
    let sum = 0;
    for (let i = 0; i < a.length; i++) sum += Math.abs(a[i]! - b[i]!);
    const meanAbs = sum / a.length;
    expect(meanAbs).toBeLessThan(4);

    // Independent geometry check on the fast path: the rounded top-layer
    // corner shows the pattern below, its center is the red layer.
    const w = fast.widthPx;
    const px = (buf: Buffer, x: number, y: number): [number, number, number] => {
      const o = (y * w + x) * 3;
      return [buf[o]!, buf[o + 1]!, buf[o + 2]!];
    };
    const center = px(b, Math.floor(w / 2), Math.floor(fast.heightPx / 2));
    expect(center[0]).toBeGreaterThan(180);
    expect(center[1]).toBeLessThan(80);
  }, 120_000);
});
