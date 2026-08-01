/**
 * Solid layers: a flat colour on its own layer.
 *
 * The thing you apply an effect to — the base of every background, wash,
 * gradient and vignette, and the card behind a title. The workaround without
 * one is a rectangle shape sized to the frame, which carries shape semantics
 * you do not want and cannot be full-bleed by construction.
 *
 * The kind is a VIRTUAL MEDIA (`solid`, a transparent sequence-sized canvas,
 * exactly like `text` and `shape`) and the colour is a `solid.basic` EFFECT on
 * the clip. These tests pin that split, because it is the part that is easy to
 * get wrong: the virtual media are singletons per document, so putting the
 * colour on the media would make every solid in a project the same colour.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emptyDocument, rt, activeSequence, type SangamDocument } from '@sangam/formats';
import { applyEdits, type EditOp } from '../src/ops.js';
import { FfmpegRenderer } from '../src/render/ffmpeg.js';

const run = promisify(execFile);
const renderer = new FfmpegRenderer();
let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'solid-'));
}, 30_000);

function docWithTrack(): SangamDocument {
  const doc = emptyDocument('p', 'solid', {
    width: 320, height: 180, fps: rt(30, 1), sampleRate: 48000,
  });
  activeSequence(doc).tracks.push({
    id: 't_v1', kind: 'video', name: 'V1', clips: [], muted: false, locked: false,
  });
  return doc;
}

/** Apply a batch and hand back the NEW document — applyEdits never mutates. */
function edit(doc: SangamDocument, ops: EditOp[]): SangamDocument {
  const out = applyEdits(doc, ops);
  if (!out.ok) throw new Error(`apply failed: ${JSON.stringify(out.issues)}`);
  return out.doc;
}

/** RGB at the centre of the rendered frame. */
async function centrePixel(doc: SangamDocument, label: string): Promise<[number, number, number]> {
  const { png } = await renderer.renderFrame(doc, { at: rt(1, 1), width: 320 });
  const p = join(dir, `${label}.png`);
  await writeFile(p, png);
  const raw = join(dir, `${label}.raw`);
  await run('ffmpeg', ['-y', '-i', p, '-f', 'rawvideo', '-pix_fmt', 'rgb24', raw]);
  const buf = await readFile(raw);
  const i = (90 * 320 + 160) * 3;
  return [buf[i]!, buf[i + 1]!, buf[i + 2]!];
}

describe('add_solid_clip', () => {
  it('mints a solid media and a solid.basic effect carrying the colour', () => {
    const doc = edit(docWithTrack(), [
      { op: 'add_solid_clip', track: 't_v1', start: rt(0, 1), dur: rt(4, 1), color: '0x2244FF' },
    ]);

    const media = Object.values(doc.media).filter((m) => m.kind === 'solid');
    expect(media).toHaveLength(1);
    // Virtual, so no file behind it and a nominal huge duration.
    expect(media[0]!.path).toBe('solid');

    const fx = Object.values(doc.effects).filter((e) => e.type === 'solid.basic');
    expect(fx).toHaveLength(1);
    // The COLOUR is on the effect, not the media. This is the whole design.
    expect(fx[0]!.params['color']).toBe('0x2244FF');
    // Opacity is written even at its default: set_animation refuses a param
    // the effect does not already carry, so an unwritten one is unkeyframable.
    expect(fx[0]!.params['opacity']).toBe(100);
  });

  it('two solids of different colours SHARE one media item', () => {
    const doc = edit(docWithTrack(), [
      { op: 'add_solid_clip', track: 't_v1', start: rt(0, 1), dur: rt(2, 1), color: '0xFF0000' },
      { op: 'add_solid_clip', track: 't_v1', start: rt(2, 1), dur: rt(2, 1), color: '0x00FF00' },
    ]);
    // One singleton media…
    expect(Object.values(doc.media).filter((m) => m.kind === 'solid')).toHaveLength(1);
    // …and two effects that disagree about the colour, which is the point.
    const colours = Object.values(doc.effects)
      .filter((e) => e.type === 'solid.basic')
      .map((e) => e.params['color']);
    expect(colours.sort()).toEqual(['0x00FF00', '0xFF0000']);
  });

  it('refuses an audio track and a bad opacity, with coded errors', () => {
    const doc = docWithTrack();
    activeSequence(doc).tracks.push({
      id: 't_a1', kind: 'audio', name: 'A1', clips: [], muted: false, locked: false,
    });
    const onAudio = applyEdits(doc, [{ op: 'add_solid_clip', track: 't_a1', start: rt(0, 1) }]);
    expect(onAudio.ok).toBe(false);
    if (!onAudio.ok) expect(onAudio.issues[0]?.code).toBe('solid.not_video_track');

    const badOpacity = applyEdits(doc, [
      { op: 'add_solid_clip', track: 't_v1', start: rt(0, 1), opacity: 140 },
    ]);
    expect(badOpacity.ok).toBe(false);
    if (!badOpacity.ok) expect(badOpacity.issues[0]?.code).toBe('solid.bad_opacity');
  });

  it('renders the colour it was given, full frame', async () => {
    const doc = edit(docWithTrack(), [
      { op: 'add_solid_clip', track: 't_v1', start: rt(0, 1), dur: rt(4, 1), color: '0x2244FF' },
    ]);
    const [r, g, b] = await centrePixel(doc, 'blue');
    // Through a yuv420p round trip, so exact equality would be a lie.
    expect(b).toBeGreaterThan(200);
    expect(r).toBeLessThan(90);
    expect(g).toBeLessThan(110);
  }, 120_000);

  it('honours opacity by letting the layer below through', async () => {
    const base = docWithTrack();
    activeSequence(base).tracks.push({
      id: 't_v2', kind: 'video', name: 'V2', clips: [], muted: false, locked: false,
    });
    const doc = edit(base, [
      // Opaque white underneath…
      { op: 'add_solid_clip', track: 't_v1', start: rt(0, 1), dur: rt(4, 1), color: '0xFFFFFF' },
      // …and half-transparent black over it.
      {
        op: 'add_solid_clip', track: 't_v2', start: rt(0, 1), dur: rt(4, 1),
        color: '0x000000', opacity: 50,
      },
    ]);
    const [r] = await centrePixel(doc, 'half');
    // Neither white nor black: the two really composited.
    expect(r).toBeGreaterThan(60);
    expect(r).toBeLessThan(200);
  }, 120_000);

  it('a fully transparent solid draws nothing at all', async () => {
    const doc = edit(docWithTrack(), [
      {
        op: 'add_solid_clip', track: 't_v1', start: rt(0, 1), dur: rt(4, 1),
        color: '0xFFFFFF', opacity: 0,
      },
    ]);
    // Not "an invisible white rectangle" — no filter, so the base shows.
    const [r, g, b] = await centrePixel(doc, 'clear');
    expect(Math.max(r, g, b)).toBeLessThan(24);
  }, 120_000);
});
