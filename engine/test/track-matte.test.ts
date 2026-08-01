/**
 * Track mattes: one layer cutting another.
 *
 * The most-used compositing technique in motion graphics, and the one this
 * project had no field for at all. A mask cuts a layer with a SHAPE; a track
 * matte cuts it with another LAYER, so the cut can itself be animated,
 * textured, tracked, or be video. Text filled with footage, a shape-driven
 * reveal, a logo cut from a gradient — all of them are this.
 *
 * The tests measure WHERE THE PICTURE IS, not that a filter appeared. A matte
 * that silently did nothing would leave a full-frame layer and every
 * "the render did not crash" assertion would still pass.
 *
 * A note on the measurement, learned the hard way one commit ago: extent is
 * read against sources chosen to be unambiguous — a bright green target over a
 * red base, cut by a half-white/half-black matte — so "where does the layer
 * end" is never a question about whether a dark pixel is picture or absence.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activeSequence, emptyDocument, rt, type SangamDocument } from '@sangam/formats';
import { applyEdits, type EditOp } from '../src/ops.js';
import { FfmpegRenderer } from '../src/render/ffmpeg.js';
import { summarizeTimeline } from '../src/timeline.js';

const run = promisify(execFile);
const renderer = new FfmpegRenderer();
let dir: string;
let redMp4: string;
let greenMp4: string;
/** Left half white, right half black — an unambiguous luma matte. */
let halvesMp4: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'matte-'));
  redMp4 = join(dir, 'red.mp4');
  greenMp4 = join(dir, 'green.mp4');
  halvesMp4 = join(dir, 'halves.mp4');
  await run('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i',
    'color=c=red:s=320x180:d=4:r=30', '-pix_fmt', 'yuv420p', redMp4]);
  await run('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i',
    'color=c=lime:s=320x180:d=4:r=30', '-pix_fmt', 'yuv420p', greenMp4]);
  await run('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i',
    'color=c=white:s=160x180:d=4:r=30', '-f', 'lavfi', '-i',
    'color=c=black:s=160x180:d=4:r=30',
    '-filter_complex', '[0][1]hstack=inputs=2', '-pix_fmt', 'yuv420p', halvesMp4]);
}, 90_000);

function baseDoc(): SangamDocument {
  const doc = emptyDocument('p', 'matte', {
    width: 320, height: 180, fps: rt(30, 1), sampleRate: 48000,
  });
  for (const [id, path] of [['m_red', redMp4], ['m_green', greenMp4], ['m_halves', halvesMp4]] as const) {
    doc.media[id] = {
      id, path, kind: 'video', dur: rt(4, 1),
      width: 320, height: 180, fps: rt(30, 1), hasAudio: false,
    };
  }
  const seq = activeSequence(doc);
  seq.tracks.push({ id: 't_v1', kind: 'video', name: 'V1', clips: ['c_base'], muted: false, locked: false });
  seq.tracks.push({ id: 't_v2', kind: 'video', name: 'V2', clips: ['c_target'], muted: false, locked: false });
  seq.tracks.push({ id: 't_v3', kind: 'video', name: 'V3', clips: ['c_matte'], muted: false, locked: false });
  const clip = (id: string, track: string, media: string): void => {
    doc.clips[id] = {
      id, track, media, in: rt(0, 1), dur: rt(4, 1), start: rt(0, 1),
      fx: [], speed: rt(1, 1), volume: 1,
    };
  };
  clip('c_base', 't_v1', 'm_red');      // red underneath
  clip('c_target', 't_v2', 'm_green');  // green layer to be cut
  clip('c_matte', 't_v3', 'm_halves');  // white | black
  return doc;
}

function edit(doc: SangamDocument, ops: EditOp[]): SangamDocument {
  const out = applyEdits(doc, ops);
  if (!out.ok) throw new Error(`apply failed: ${JSON.stringify(out.issues)}`);
  return out.doc;
}

/** RGB at a point of the rendered frame. */
async function sample(doc: SangamDocument, label: string): Promise<(x: number) => [number, number, number]> {
  const { png } = await renderer.renderFrame(doc, { at: rt(1, 1), width: 320 });
  const p = join(dir, `${label}.png`);
  await writeFile(p, png);
  const raw = join(dir, `${label}.raw`);
  await run('ffmpeg', ['-y', '-loglevel', 'error', '-i', p, '-f', 'rawvideo', '-pix_fmt', 'rgb24', raw]);
  const buf = await readFile(raw);
  return (x: number) => {
    const i = (90 * 320 + x) * 3;
    return [buf[i]!, buf[i + 1]!, buf[i + 2]!];
  };
}

const isGreen = ([r, g]: [number, number, number]): boolean => g > 140 && r < 120;
const isRed = ([r, g]: [number, number, number]): boolean => r > 140 && g < 120;

describe('track mattes', () => {
  it('a luma matte keeps the layer where the matte is WHITE', async () => {
    const doc = edit(baseDoc(), [
      { op: 'set_clip_props', clip: 'c_target', trackMatte: { source: 'c_matte', mode: 'luma' } },
    ]);
    const at = await sample(doc, 'luma');
    // Left half: matte is white, so the green layer survives.
    expect(isGreen(at(60))).toBe(true);
    // Right half: matte is black, so the green is cut and the red base shows.
    expect(isRed(at(260))).toBe(true);
  }, 120_000);

  it('luma_inverted swaps which side survives', async () => {
    const doc = edit(baseDoc(), [
      { op: 'set_clip_props', clip: 'c_target', trackMatte: { source: 'c_matte', mode: 'luma_inverted' } },
    ]);
    const at = await sample(doc, 'luma-inv');
    expect(isRed(at(60))).toBe(true);
    expect(isGreen(at(260))).toBe(true);
  }, 120_000);

  it('the matte layer itself does NOT composite', async () => {
    // The whole technique fails if it does: the matte sits above its target,
    // so drawing it would cover the thing it is cutting. Without the matte the
    // white/black halves are what you see; with it, neither white nor black.
    const withMatte = await sample(
      edit(baseDoc(), [
        { op: 'set_clip_props', clip: 'c_target', trackMatte: { source: 'c_matte', mode: 'luma' } },
      ]),
      'hidden',
    );
    const [r, g, b] = withMatte(60);
    expect(isGreen([r, g, b])).toBe(true);
    // Not white — which is what the top layer would have painted.
    expect(Math.min(r, g, b)).toBeLessThan(200);

    // And the control: with no matte declared, the top layer DOES paint.
    const noMatte = await sample(baseDoc(), 'shown');
    const [r2, g2, b2] = noMatte(60);
    expect(Math.min(r2, g2, b2)).toBeGreaterThan(200);
  }, 180_000);

  it('an alpha matte cuts by the matte layer’s own transparency', async () => {
    // A shape layer on a transparent canvas: opaque where the shape is drawn,
    // clear everywhere else. The green survives only inside the shape.
    //
    // The halves clip on V3 is dropped from the sequence rather than muted —
    // a muted matte source would be a separate question (does muting a matte
    // remove the cut, or only the layer?) and this test is not asking it.
    const start = baseDoc();
    activeSequence(start).tracks[2]!.clips = [];
    delete start.clips['c_matte'];

    let doc = edit(start, [
      { op: 'add_shape_clip', track: 't_v3', start: rt(0, 1), dur: rt(4, 1), shape: 'rectangle',
        width: 120, height: 120, x: -80, y: 0, fillColor: '0xFFFFFF' },
    ]);
    const shapeClip = Object.values(doc.clips).find((c) => c.track === 't_v3')!;
    doc = edit(doc, [
      { op: 'set_clip_props', clip: 'c_target', trackMatte: { source: shapeClip.id, mode: 'alpha' } },
    ]);

    const at = await sample(doc, 'alpha');
    // Inside the shape (centred at x = 160 - 80 = 80): green survives.
    expect(isGreen(at(80))).toBe(true);
    // Outside it: the matte is transparent, so the green is cut away.
    expect(isGreen(at(280))).toBe(false);
  }, 180_000);

  it('refuses a self-matte, an unknown source and a chain, with coded errors', () => {
    const doc = baseDoc();
    const self = applyEdits(doc, [
      { op: 'set_clip_props', clip: 'c_target', trackMatte: { source: 'c_target', mode: 'luma' } },
    ]);
    expect(self.ok).toBe(false);
    if (!self.ok) expect(self.issues[0]?.code).toBe('matte.self');

    const unknown = applyEdits(doc, [
      { op: 'set_clip_props', clip: 'c_target', trackMatte: { source: 'c_nope', mode: 'luma' } },
    ]);
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.issues[0]?.code).toBe('matte.unknown_source');

    // A -> B -> C is refused rather than half-rendered: the frame server
    // composites ONE matte pass, and quietly ignoring the second would leave a
    // layer that is cut in preview and not in export, or the reverse.
    const chained = applyEdits(
      edit(doc, [
        { op: 'set_clip_props', clip: 'c_matte', trackMatte: { source: 'c_base', mode: 'luma' } },
      ]),
      [{ op: 'set_clip_props', clip: 'c_target', trackMatte: { source: 'c_matte', mode: 'luma' } }],
    );
    expect(chained.ok).toBe(false);
    if (!chained.ok) expect(chained.issues[0]?.code).toBe('matte.chained');
  });

  it('removes cleanly with null, and the layer goes back to full frame', async () => {
    let doc = edit(baseDoc(), [
      { op: 'set_clip_props', clip: 'c_target', trackMatte: { source: 'c_matte', mode: 'luma' } },
    ]);
    doc = edit(doc, [{ op: 'set_clip_props', clip: 'c_target', trackMatte: null }]);
    expect(doc.clips['c_target']!.trackMatte).toBeUndefined();
    // …and the matte clip composites again, so the top of the stack is white.
    const at = await sample(doc, 'removed');
    expect(Math.min(...at(60))).toBeGreaterThan(200);
  }, 120_000);
  it('EXPORTS the same cut it previews', async () => {
    // The one-command-API rule applied to pixels. A matte that cut in preview
    // and not in export (or the reverse) is the two-paths failure, and it is
    // the kind nobody notices until a client does.
    const doc = edit(baseDoc(), [
      { op: 'set_clip_props', clip: 'c_target', trackMatte: { source: 'c_matte', mode: 'luma' } },
    ]);
    const out = join(dir, 'matte-export.mp4');
    const result = await renderer.exportSequence(doc, { outputPath: out, crf: 18 });
    expect(result.outputPath).toBe(out);

    // Pull a frame back OUT of the encoded file and measure it, rather than
    // trusting that the export ran.
    const raw = join(dir, 'export-frame.raw');
    await run('ffmpeg', ['-y', '-loglevel', 'error', '-ss', '1', '-i', out,
      '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', raw]);
    const buf = await readFile(raw);
    const at = (x: number): [number, number, number] => {
      const i = (90 * 320 + x) * 3;
      return [buf[i]!, buf[i + 1]!, buf[i + 2]!];
    };
    expect(isGreen(at(60))).toBe(true);
    expect(isRed(at(260))).toBe(true);
  }, 240_000);

  it('warns when the matte does not cover the layer it cuts', async () => {
    // Half-covered is a real state, not an error: the honest thing is to
    // render it and say so, the way export_otio reports what it dropped.
    let doc = edit(baseDoc(), [
      { op: 'trim_clip', clip: 'c_matte', edge: 'out', to: rt(2, 1) },
    ]);
    doc = edit(doc, [
      { op: 'set_clip_props', clip: 'c_target', trackMatte: { source: 'c_matte', mode: 'luma' } },
    ]);
    const out = join(dir, 'partial.mp4');
    const result = await renderer.exportSequence(doc, { outputPath: out, crf: 28 });
    expect(result.warnings?.some((w) => w.includes('track matte'))).toBe(true);
    expect(result.warnings?.some((w) => w.includes('uncut outside that overlap'))).toBe(true);
  }, 240_000);

  it('the summary reports BOTH halves of the pairing', () => {
    // A capability nothing names does not exist. Without `mattes` on the
    // source clip, a layer that is on top, unmuted and full of picture yet
    // draws nothing reads as a rendering bug — to a person and to an agent.
    const doc = edit(baseDoc(), [
      { op: 'set_clip_props', clip: 'c_target', trackMatte: { source: 'c_matte', mode: 'luma_inverted' } },
    ]);
    const summary = summarizeTimeline(doc);
    const clips = summary.tracks.flatMap((t) => t.clips);
    const target = clips.find((c) => c.id === 'c_target');
    const matte = clips.find((c) => c.id === 'c_matte');
    const base = clips.find((c) => c.id === 'c_base');

    expect(target?.trackMatte).toEqual({ source: 'c_matte', mode: 'luma_inverted' });
    expect(matte?.mattes).toEqual(['c_target']);
    // …and the key is ABSENT on a clip in neither role, so an ordinary
    // timeline does not pay for a feature it is not using.
    expect(target?.mattes).toBeUndefined();
    expect(base?.trackMatte).toBeUndefined();
    expect(base?.mattes).toBeUndefined();
  });
});
