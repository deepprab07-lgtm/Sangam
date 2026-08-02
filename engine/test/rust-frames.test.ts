/**
 * Rust frame-service fast path: the PNG encoder (always), the capabilities
 * handshake (always — the interesting cases are what a service that CANNOT
 * answer it does), and renderFrame parity + routing against the real
 * compose-capable `sangam-frames` binary when one is built (probed at runtime,
 * skipped honestly otherwise).
 *
 * The routing assertions matter as much as the parity ones. A fallback-by-
 * default fast path looks identical to a working one from the outside — both
 * return a picture — so a parity test alone passes just as happily when
 * NOTHING is routed. Every case here says which path served the frame.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { chmodSync, existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { activeSequence, emptyDocument, rt, type Effect, type SangamDocument } from '@sangam/formats';
import { FfmpegRenderer, resetRustPathTrace, rustPathTrace } from '../src/render/ffmpeg.js';
import { encodePngRgb24 } from '../src/render/png.js';
import {
  closeSharedRustFrames,
  MILESTONE_2_CAPABILITIES,
  RUST_FRAMES_BIN,
  RustFrameService,
} from '../src/render/rust-frames.js';

const execFileAsync = promisify(execFile);
// Through the product's own constant, not a second spelling of it. Hard-coding
// `sangam-frames` here meant that on Windows, where cargo writes
// `sangam-frames.exe`, every gate below was false with a built binary sitting
// right there — eleven routing tests skipped themselves and the suite still
// reported green.
const BINARY = join(__dirname, '..', '..', 'engine-rs', 'target', 'release', RUST_FRAMES_BIN);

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

/** Mean absolute channel difference between two same-sized RGB24 buffers. */
function meanAbs(a: Buffer, b: Buffer): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i]! - b[i]!);
  return sum / a.length;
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
  // Close the service FIRST. It holds a decoder open on whatever it was asked
  // to render, and Windows will not unlink an open file — so on the platform
  // that ships, removing the media directory threw EBUSY and failed the whole
  // suite after every test in it had passed.
  await closeSharedRustFrames();
  await rm(mediaDir, { recursive: true, force: true });
});

afterEach(() => {
  delete process.env['SANGAM_RUST_FRAMES'];
  delete process.env['SANGAM_RUST_FRAMES_BIN'];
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

/** One video clip on one track — the shape most of the routing cases want. */
function singleClipDoc(): SangamDocument {
  const doc = emptyDocument('proj_one', 'One', {
    width: 640, height: 360, fps: rt(30, 1), sampleRate: 48000,
  });
  doc.media['m_pat'] = {
    id: 'm_pat', path: patternMp4, kind: 'video', dur: rt(4, 1),
    width: 640, height: 360, fps: rt(30, 1), hasAudio: false,
  };
  activeSequence(doc).tracks.push({
    id: 't_v1', kind: 'video', name: 'V1', clips: ['c1'], muted: false, locked: false,
  });
  doc.clips['c1'] = {
    id: 'c1', track: 't_v1', media: 'm_pat', in: rt(0, 1), dur: rt(4, 1), start: rt(0, 1),
    fx: [], speed: rt(1, 1), volume: 1,
  };
  return doc;
}

function addEffect(doc: SangamDocument, clipId: string, effect: Effect): void {
  doc.effects[effect.id] = effect;
  doc.clips[clipId]!.fx.push(effect.id);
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

/* ------------------------------------------------------------------------ */
/* The capabilities handshake                                                */
/* ------------------------------------------------------------------------ */

/**
 * A stand-in service, so the two cases that matter most can be tested without
 * a Rust toolchain: a build that has never heard of `capabilities`, and a
 * binary that cannot run at all.
 */
async function fakeService(body: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'sangam-fakeframes-'));
  const path = join(dir, 'fake-frames.mjs');
  await writeFile(path, `#!/usr/bin/env node\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

describe('capabilities negotiation', () => {
  it.skipIf(process.platform === 'win32')(
    'reads a service that has never heard of the request as milestone 2',
    async () => {
      // What a milestone-2 binary really does with {"capabilities":true}: it
      // tries to parse the line as a FRAME request, finds no `path`, and says
      // so. The refusal IS the answer — it must not be read as a crash.
      const path = await fakeService(`
        process.stdin.on('data', (chunk) => {
          for (const line of String(chunk).split('\\n')) {
            if (line.trim() === '') continue;
            const id = JSON.parse(line).id ?? 0;
            process.stdout.write(JSON.stringify({ id, ok: false, error: 'bad request: missing field \`path\`' }) + '\\n');
          }
        });
      `);
      const svc = new RustFrameService(path);
      try {
        expect(await svc.capabilities()).toEqual(MILESTONE_2_CAPABILITIES);
        // Cached: a second ask does not re-interrogate the child.
        expect(await svc.capabilities()).toEqual(MILESTONE_2_CAPABILITIES);
        // And milestone 2 renders no effects and composites no stills, which
        // is what makes the assumption safe rather than optimistic.
        expect(MILESTONE_2_CAPABILITIES.effects).toEqual([]);
        expect(MILESTONE_2_CAPABILITIES.layerKinds).toEqual(['video']);
      } finally {
        svc.close();
      }
    },
  );

  it.skipIf(process.platform === 'win32')('returns null — and caches nothing — when the binary cannot run', async () => {
    const path = await fakeService('process.exit(0);');
    chmodSync(path, 0o644); // present, not executable: spawn fails outright
    const svc = new RustFrameService(path);
    try {
      // Unknown is not milestone 2. Caching a transient failure would pin a
      // crash into a permanent downgrade for the rest of the session.
      expect(await svc.capabilities()).toBeNull();
    } finally {
      svc.close();
    }
  }, 20_000);

  it.skipIf(!existsSync(BINARY))('reads the real binary, and it reports what this wiring routes on', async () => {
    const svc = new RustFrameService(BINARY);
    try {
      const caps = await svc.capabilities();
      if (caps === null || caps.protocol < 2) return; // milestone-1/2 build
      expect(caps.requests).toContain('compose');
      expect(caps.effects).toContain('color.basic');
      expect(caps.layerKinds).toContain('still');
      expect(caps.fit).toContain('none');
      // Not a wish list: these are the flags the routing reads to say "no".
      expect(caps.cropReveal).toBe(false);
    } finally {
      svc.close();
    }
  }, 20_000);
});

/* ------------------------------------------------------------------------ */
/* Routing, with the fast path off                                           */
/* ------------------------------------------------------------------------ */

describe('the fast path is off unless asked for', () => {
  it('never consults the service without SANGAM_RUST_FRAMES=1', async () => {
    resetRustPathTrace();
    const frame = await renderer.renderFrame(singleClipDoc(), { at: rt(1, 1), width: 320 });
    expect(frame.widthPx).toBe(320);
    // Not even a decline: the switch is off, so no decision about the
    // document was taken at all.
    expect(rustPathTrace()).toMatchObject({ served: 0, declined: 0, last: null });
  }, 60_000);
});

/* ------------------------------------------------------------------------ */
/* Against the real binary                                                   */
/* ------------------------------------------------------------------------ */

/** True when a compose-capable milestone-3 binary is present. */
async function composeCapable(): Promise<boolean> {
  if (!existsSync(BINARY)) return false;
  const svc = new RustFrameService(BINARY);
  try {
    const caps = await svc.capabilities();
    return caps !== null && caps.effects.includes('color.basic');
  } catch {
    return false;
  } finally {
    svc.close();
  }
}

const hasCompose = await composeCapable();

describe.skipIf(!hasCompose)('Rust compose fast path', () => {
  /** Render once each way; returns raw RGB24 for both and the routing trace. */
  async function bothPaths(doc: SangamDocument, at = rt(1, 1), width = 640) {
    const req = { at, width };
    delete process.env['SANGAM_RUST_FRAMES'];
    const reference = await renderer.renderFrame(doc, req);

    process.env['SANGAM_RUST_FRAMES'] = '1';
    process.env['SANGAM_RUST_FRAMES_BIN'] = BINARY;
    resetRustPathTrace();
    let fast;
    try {
      fast = await renderer.renderFrame(doc, req);
    } finally {
      delete process.env['SANGAM_RUST_FRAMES'];
      delete process.env['SANGAM_RUST_FRAMES_BIN'];
    }
    return {
      trace: rustPathTrace(),
      reference,
      fast,
      a: await pngToRaw(reference.png),
      b: await pngToRaw(fast.png),
    };
  }

  it('matches the ffmpeg reference within tolerance (2 layers, rounded crop)', async () => {
    const { trace, reference, fast, a, b } = await bothPaths(makeDoc());
    expect(trace.last?.served).toBe(true);
    expect(fast.widthPx).toBe(reference.widthPx);
    expect(fast.heightPx).toBe(reference.heightPx);
    expect(b.length).toBe(a.length);
    // The ffmpeg path runs through yuv420p (chroma subsampling); the Rust
    // path stays RGB — identical bytes are impossible, so gate on the mean
    // absolute channel difference (Doc 02 §9's SSIM-tolerance spirit).
    expect(meanAbs(a, b)).toBeLessThan(4);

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

  it('renders color.basic THERE, and the grade is real', async () => {
    const doc = singleClipDoc();
    addEffect(doc, 'c1', {
      id: 'fx_grade',
      type: 'color.basic',
      params: { temperature: 60, tint: -20, exposure: 0.4, contrast: 25, saturation: -35 },
    });
    const { trace, a, b } = await bothPaths(doc);
    expect(trace.last).toEqual({ served: true, layers: 1 });
    expect(meanAbs(a, b)).toBeLessThan(4);

    // The control engine-rs/README.md insists on: compare the graded frame
    // against the UNGRADED one and confirm the distance is an order of
    // magnitude larger. Without it, "parity" is also what a grade that did
    // nothing at all would score.
    const plain = await pngToRaw((await renderer.renderFrame(singleClipDoc(), { at: rt(1, 1), width: 640 })).png);
    expect(meanAbs(plain, b)).toBeGreaterThan(4 * meanAbs(a, b));
  }, 120_000);

  it('animates a graded param to the instant the frame asks for', async () => {
    // effectAt resolves keyframes before the effect goes on the wire, so the
    // service needs no notion of time — and a scrub across a grade ramp must
    // therefore produce DIFFERENT frames.
    const doc = singleClipDoc();
    addEffect(doc, 'c1', { id: 'fx_ramp', type: 'color.basic', params: { saturation: 0 } });
    doc.animations = {
      an_sat: {
        id: 'an_sat',
        effect: 'fx_ramp',
        param: 'saturation',
        keyframes: [
          { t: rt(0, 1), value: 0, ease: 'linear' },
          { t: rt(2, 1), value: -100, ease: 'linear' },
        ],
      },
    };
    process.env['SANGAM_RUST_FRAMES'] = '1';
    process.env['SANGAM_RUST_FRAMES_BIN'] = BINARY;
    resetRustPathTrace();
    const early = await renderer.renderFrame(doc, { at: rt(1, 10), width: 320 });
    const late = await renderer.renderFrame(doc, { at: rt(19, 10), width: 320 });
    const trace = rustPathTrace();
    expect(trace.served).toBe(2);
    expect(trace.declined).toBe(0);
    // Near the end of the ramp the frame is almost greyscale; near the start
    // it is not. A baked param would make these identical.
    expect(meanAbs(await pngToRaw(early.png), await pngToRaw(late.png))).toBeGreaterThan(5);
  }, 120_000);

  it('composites a shape layer as a still, and matches the ffmpeg raster', async () => {
    const doc = singleClipDoc();
    doc.media['m_shape'] = {
      id: 'm_shape', path: 'shape', kind: 'shape', dur: rt(86400, 1), hasAudio: false,
    };
    activeSequence(doc).tracks.push({
      id: 't_v2', kind: 'video', name: 'V2', clips: ['c_shape'], muted: false, locked: false,
    });
    doc.clips['c_shape'] = {
      id: 'c_shape', track: 't_v2', media: 'm_shape', in: rt(0, 1), dur: rt(4, 1), start: rt(0, 1),
      fx: ['fx_shape'], speed: rt(1, 1), volume: 1,
    };
    doc.effects['fx_shape'] = {
      id: 'fx_shape',
      type: 'shape.basic',
      params: {
        shape: 'star', width: 220, height: 220, points: 5, innerRadius: 45,
        fillColor: '0xE5484D', fillOpacity: 100, strokeColor: '0xFFFFFF', strokeWidth: 6,
        x: -120, y: 40, rotation: 18, opacity: 85,
      },
    };

    const full = await bothPaths(doc);
    expect(full.trace.last).toEqual({ served: true, layers: 2 });
    expect(meanAbs(full.a, full.b)).toBeLessThan(4);

    // Half size: a fit:"none" raster is authored in SEQUENCE pixels, so the
    // out ÷ seq factor has to reach transform.scale as well as the crop
    // radius. Without it the star renders at double size here.
    const half = await bothPaths(doc, rt(1, 1), 320);
    expect(half.trace.last?.served).toBe(true);
    expect(half.fast.widthPx).toBe(320);
    expect(meanAbs(half.a, half.b)).toBeLessThan(4);
  }, 180_000);

  /* -- everything that must still fall back, with the reason it gives -- */

  async function declineReason(doc: SangamDocument, at = rt(1, 1)): Promise<string | undefined> {
    process.env['SANGAM_RUST_FRAMES'] = '1';
    process.env['SANGAM_RUST_FRAMES_BIN'] = BINARY;
    resetRustPathTrace();
    try {
      await renderer.renderFrame(doc, { at, width: 320 });
    } finally {
      delete process.env['SANGAM_RUST_FRAMES'];
      delete process.env['SANGAM_RUST_FRAMES_BIN'];
    }
    const trace = rustPathTrace();
    expect(trace.served).toBe(0);
    return trace.last?.reason;
  }

  it('falls back on an effect the service does not render', async () => {
    const doc = singleClipDoc();
    addEffect(doc, 'c1', { id: 'fx_v', type: 'color.vignette', params: { amount: 40 } });
    expect(await declineReason(doc)).toBe('effect color.vignette not rendered by the service');
  }, 60_000);

  it('falls back when a KNOWN effect carries a param the service does not render', async () => {
    // The refusal has to come from the service, not from a filter here:
    // params are sent through untouched precisely so an unknown one is
    // refused rather than quietly dropped (which would render a picture that
    // is subtly not the document).
    const doc = singleClipDoc();
    addEffect(doc, 'c1', {
      id: 'fx_future',
      type: 'color.basic',
      params: { temperature: 20, whites: 15 },
    });
    const reason = await declineReason(doc);
    expect(reason).toMatch(/^service refused: /);
    expect(reason).toContain('whites');
  }, 60_000);

  it('falls back on a shape mask, a blend mode and a revealing crop', async () => {
    const masked = singleClipDoc();
    masked.clips['c1']!.mask = { shape: 'ellipse', x: 0.5, y: 0.5, width: 0.6, height: 0.6 };
    expect(await declineReason(masked)).toBe('shape mask on a clip');

    const blended = makeDoc();
    blended.clips['c_top']!.blend = 'multiply';
    expect(await declineReason(blended)).toBe('blend mode multiply');

    const cropped = makeDoc();
    cropped.clips['c_top']!.crop = { left: 0.1, top: 0.1, right: 0.1, bottom: 0.1, radius: 0 };
    expect(await declineReason(cropped)).toBe('revealing crop (crop.zoom !== true)');
  }, 120_000);

  it('falls back on media kinds it has no way to draw', async () => {
    const doc = singleClipDoc();
    doc.media['m_text'] = { id: 'm_text', path: 'text', kind: 'text', dur: rt(86400, 1), hasAudio: false };
    activeSequence(doc).tracks.push({
      id: 't_v2', kind: 'video', name: 'V2', clips: ['c_text'], muted: false, locked: false,
    });
    doc.clips['c_text'] = {
      id: 'c_text', track: 't_v2', media: 'm_text', in: rt(0, 1), dur: rt(4, 1), start: rt(0, 1),
      fx: ['fx_text'], speed: rt(1, 1), volume: 1,
    };
    doc.effects['fx_text'] = { id: 'fx_text', type: 'text.basic', params: { text: 'Sangam', fontSize: 64 } };
    expect(await declineReason(doc)).toBe('text media');

    // An adjustment layer is the dangerous one: its effects apply to the
    // composite BELOW it, so a fast path that quietly skipped the clip would
    // return a perfectly plausible UNGRADED frame.
    const adj = singleClipDoc();
    adj.media['m_adj'] = { id: 'm_adj', path: 'adjustment', kind: 'adjustment', dur: rt(86400, 1), hasAudio: false };
    activeSequence(adj).tracks.push({
      id: 't_adj', kind: 'video', name: 'V2', clips: ['c_adj'], muted: false, locked: false,
    });
    adj.clips['c_adj'] = {
      id: 'c_adj', track: 't_adj', media: 'm_adj', in: rt(0, 1), dur: rt(4, 1), start: rt(0, 1),
      fx: ['fx_adj'], speed: rt(1, 1), volume: 1,
    };
    adj.effects['fx_adj'] = { id: 'fx_adj', type: 'color.basic', params: { saturation: -100 } };
    expect(await declineReason(adj)).toBe('adjustment media');
  }, 120_000);

  /**
   * The measurement behind docs/engineering/rust-path.md, reproducible with
   *
   *   SANGAM_BENCH=1 pnpm -C engine test rust-frames
   *
   * Off by default: a timing assertion in CI is a flake generator, and the
   * point of a number is to be read, not to gate. It prints and asserts
   * nothing but that the frames were actually routed.
   */
  it.skipIf(process.env['SANGAM_BENCH'] !== '1')('bench: graded scrub, both paths', async () => {
    const graded = singleClipDoc();
    addEffect(graded, 'c1', {
      id: 'fx_grade',
      type: 'color.basic',
      params: { temperature: 60, tint: -20, exposure: 0.4, contrast: 25, saturation: -35 },
    });
    const N = 30;
    const times = Array.from({ length: N }, (_, i) => rt(100 + i, 100));

    const scrub = async (doc: SangamDocument): Promise<number> => {
      const t0 = Date.now();
      for (const at of times) await renderer.renderFrame(doc, { at, width: 640 });
      return (Date.now() - t0) / N;
    };

    process.env['SANGAM_RUST_FRAMES'] = '1';
    process.env['SANGAM_RUST_FRAMES_BIN'] = BINARY;
    await renderer.renderFrame(graded, { at: rt(1, 1), width: 640 }); // warm the service
    resetRustPathTrace();
    const rustGraded = await scrub(graded);
    const rustPlain = await scrub(singleClipDoc());
    const trace = rustPathTrace();
    delete process.env['SANGAM_RUST_FRAMES'];
    delete process.env['SANGAM_RUST_FRAMES_BIN'];

    const ffGraded = await scrub(graded);
    const ffPlain = await scrub(singleClipDoc());

    // compose only, no renderFrame around it: isolates what THIS side's PNG
    // encode costs, which is the largest remaining item on the fast path.
    const svc = new RustFrameService(BINARY);
    const t0 = Date.now();
    for (let i = 0; i < N; i++) {
      await svc.compose({
        width: 640,
        height: 360,
        layers: [
          {
            path: patternMp4,
            at: 1 + i / 100,
            effects: [
              {
                type: 'color.basic',
                params: { temperature: 60, tint: -20, exposure: 0.4, contrast: 25, saturation: -35 },
              },
            ],
          },
        ],
      });
    }
    const composeOnly = (Date.now() - t0) / N;
    svc.close();

    // Every frame of both scrubs must have gone THERE, or the comparison is
    // between ffmpeg and ffmpeg.
    expect(trace).toMatchObject({ served: 2 * N, declined: 0 });
    // eslint-disable-next-line no-console
    console.log(
      `\n  graded   rust ${rustGraded.toFixed(1)} ms/frame vs ffmpeg ${ffGraded.toFixed(1)} ` +
        `(${(ffGraded / rustGraded).toFixed(1)}x)\n` +
        `  ungraded rust ${rustPlain.toFixed(1)} ms/frame vs ffmpeg ${ffPlain.toFixed(1)} ` +
        `(${(ffPlain / rustPlain).toFixed(1)}x)\n` +
        `  of the graded ${rustGraded.toFixed(1)}: ${composeOnly.toFixed(1)} is the compose round trip, ` +
        `${(rustGraded - composeOnly).toFixed(1)} is this side's PNG encode\n`,
    );
  }, 600_000);

  it('falls back on caption burn-in, but not when captions are switched off', async () => {
    const doc = singleClipDoc();
    activeSequence(doc).captionTracks.push({
      id: 'cap1',
      name: 'Captions',
      style: 'karaoke',
      items: [{ id: 'w1', start: rt(0, 1), dur: rt(2, 1), text: 'namaste', line: 0 }],
    });
    expect(await declineReason(doc)).toBe('caption burn-in (libass)');

    process.env['SANGAM_RUST_FRAMES'] = '1';
    process.env['SANGAM_RUST_FRAMES_BIN'] = BINARY;
    resetRustPathTrace();
    try {
      await renderer.renderFrame(doc, { at: rt(1, 1), width: 320, includeCaptions: false });
    } finally {
      delete process.env['SANGAM_RUST_FRAMES'];
      delete process.env['SANGAM_RUST_FRAMES_BIN'];
    }
    expect(rustPathTrace().last?.served).toBe(true);
  }, 60_000);
});
