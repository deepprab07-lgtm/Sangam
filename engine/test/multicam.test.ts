/**
 * MULTICAM: angle groups, switching, and the cut.
 *
 * `feature-spec.md` §12.4 calls this "the largest editorial absence". The
 * design is deliberately not a new entity: a multicam clip is a NEST whose
 * inner sequence carries one camera per video track, and the angle is which
 * of those tracks renders. Everything that already understands a nest — trim,
 * speed, crop, fx, transitions, three-point editing — understands this for
 * free, and that is the thing worth checking as much as the pixels.
 *
 * WHAT THESE TESTS MEASURE. Each camera is a flat, unmistakable colour, so
 * "which angle is showing" is one pixel read and cannot be argued with. The
 * dangerous failure here is not a crash, it is the export DEDUPING two clips
 * of the same group down to one rendered file — the angle switch then looks
 * like it did nothing, which is indistinguishable from the feature being
 * broken and is why the export case renders two angles in one file and reads
 * both.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activeSequence, emptyDocument, rt, type SangamDocument } from '@sangam/formats';
import { applyEdits, type EditOp } from '../src/ops.js';
import { FfmpegRenderer } from '../src/render/ffmpeg.js';
import { angleCount, multicamView } from '../src/render/multicam.js';
import { summarizeTimeline } from '../src/timeline.js';

const run = promisify(execFile);
const renderer = new FfmpegRenderer();
let dir: string;
const CAMS = ['red', 'lime', 'blue'] as const;
const paths: Record<string, string> = {};

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sangam-multicam-'));
  for (const colour of CAMS) {
    const p = join(dir, `${colour}.mp4`);
    await run('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', `color=c=${colour}:s=320x180:d=6:r=30`,
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6:sample_rate=48000',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-shortest', p,
    ]);
    paths[colour] = p;
  }
}, 240_000);

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

function edit(doc: SangamDocument, ops: EditOp[]): SangamDocument {
  const out = applyEdits(doc, ops);
  if (!out.ok) throw new Error(`apply failed: ${JSON.stringify(out.issues)}`);
  return out.doc;
}

function baseDoc(): SangamDocument {
  const doc = emptyDocument('p', 'multicam', {
    width: 320, height: 180, fps: rt(30, 1), sampleRate: 48000,
  });
  CAMS.forEach((colour, i) => {
    doc.media[`m_${colour}`] = {
      id: `m_${colour}`, path: paths[colour]!, kind: 'video', dur: rt(6, 1),
      width: 320, height: 180, fps: rt(30, 1), hasAudio: true,
    };
    void i;
  });
  activeSequence(doc).tracks.push({
    id: 't_v1', kind: 'video', name: 'V1', clips: [], muted: false, locked: false,
  });
  return doc;
}

/**
 * The group sequence a multicam clip nests, found STRUCTURALLY rather than by
 * name. Names are made unique on collision, and the fixture project happens to
 * be called "multicam", so the group is really "Multicam 2" — which is the
 * uniqueness rule working and a bad thing for a test to depend on.
 */
function groupOf(doc: SangamDocument, clip: string) {
  const media = doc.media[doc.clips[clip]!.media]!;
  return doc.sequences[media.sequence!]!;
}

/** Group all three cameras onto V1 and hand back the grouped clip's id. */
function grouped(doc: SangamDocument, offsets?: number[]): { doc: SangamDocument; clip: string } {
  const out = applyEdits(doc, [
    {
      op: 'create_multicam',
      angles: ['m_red', 'm_lime', 'm_blue'],
      track: 't_v1',
      start: rt(0, 1),
      ...(offsets !== undefined
        ? { offsets: offsets.map((o) => rt(Math.round(o * 1000), 1000)) }
        : {}),
    },
  ]);
  if (!out.ok) throw new Error(JSON.stringify(out.issues));
  const clip = out.results![0]!.created.find((id) => id.startsWith('c_'))!;
  return { doc: out.doc, clip };
}

/** RGB at the centre of a rendered frame. */
async function centre(doc: SangamDocument, label: string, at = rt(1, 1)): Promise<[number, number, number]> {
  const { png } = await renderer.renderFrame(doc, { at, width: 320 });
  const p = join(dir, `${label}.png`);
  await writeFile(p, png);
  const raw = join(dir, `${label}.raw`);
  await run('ffmpeg', ['-y', '-loglevel', 'error', '-i', p, '-f', 'rawvideo', '-pix_fmt', 'rgb24', raw]);
  const buf = await readFile(raw);
  const i = (90 * 320 + 160) * 3;
  return [buf[i]!, buf[i + 1]!, buf[i + 2]!];
}

const isRed = ([r, g, b]: [number, number, number]): boolean => r > 120 && g < 90 && b < 90;
const isGreen = ([r, g, b]: [number, number, number]): boolean => g > 120 && r < 90 && b < 90;
const isBlue = ([r, g, b]: [number, number, number]): boolean => b > 120 && r < 90 && g < 90;

describe('create_multicam', () => {
  it('builds a group sequence with one lane per camera and ONE unmuted audio', () => {
    const { doc, clip } = grouped(baseDoc());
    const group = groupOf(doc, clip);
    const video = group.tracks.filter((t) => t.kind === 'video');
    const audio = group.tracks.filter((t) => t.kind === 'audio');
    expect(video).toHaveLength(3);
    expect(audio).toHaveLength(3);
    // Which camera is HEARD is an ordinary track mute, so it is visible in the
    // timeline and there is no second field to disagree with it.
    expect(audio.filter((t) => !t.muted)).toHaveLength(1);
    expect(audio[0]!.muted).toBe(false);

    // The picture halves carry no sound and the sound halves no picture, so
    // three cameras of the same room do not mix three copies of it.
    for (const t of video) expect(doc.clips[t.clips[0]!]!.streams).toBe('video');
    for (const t of audio) expect(doc.clips[t.clips[0]!]!.streams).toBe('audio');

    expect(doc.clips[clip]!.multicam).toEqual({ angle: 0 });
    expect(angleCount(doc, doc.clips[clip]!)).toBe(3);
  });

  it('REBASES negative offsets rather than clamping them', () => {
    // Camera 2 was already rolling 1.5s when camera 1 started. Clamping that
    // to zero would silently destroy the sync it was just given; rebasing
    // moves everything so the earliest starts at 0 and the relationship holds.
    const { doc, clip } = grouped(baseDoc(), [0, -1.5, 0.5]);
    const group = groupOf(doc, clip);
    const starts = group.tracks
      .filter((t) => t.kind === 'video')
      .map((t) => doc.clips[t.clips[0]!]!.start)
      .map((s) => s.num / s.den);
    expect(starts[0]).toBeCloseTo(1.5, 6);
    expect(starts[1]).toBeCloseTo(0, 6);
    expect(starts[2]).toBeCloseTo(2.0, 6);
    // …and the gaps between them are exactly what was asked for.
    expect(starts[0]! - starts[1]!).toBeCloseTo(1.5, 6);
    expect(starts[2]! - starts[0]!).toBeCloseTo(0.5, 6);
  });

  it('names the group uniquely so two groups can coexist', () => {
    let doc = grouped(baseDoc()).doc;
    doc = edit(doc, [{ op: 'add_track', kind: 'video' }]);
    const second = activeSequence(doc).tracks.filter((t) => t.kind === 'video').at(-1)!.id;
    const out = applyEdits(doc, [
      { op: 'create_multicam', angles: ['m_red', 'm_lime'], track: second, start: rt(0, 1) },
    ]);
    expect(out.ok).toBe(true);
    const names = Object.values(out.doc.sequences).map((s) => s.name).filter((n) => n.startsWith('Multicam'));
    expect(new Set(names).size).toBe(names.length);
  });

  it('refuses the mistakes, with codes', () => {
    const doc = baseDoc();
    const cases: Array<[EditOp, string]> = [
      [{ op: 'create_multicam', angles: ['m_red'], track: 't_v1' }, 'multicam.too_few'],
      [{ op: 'create_multicam', angles: ['m_red', 'm_red'], track: 't_v1' }, 'multicam.duplicate_angle'],
      [
        { op: 'create_multicam', angles: ['m_red', 'm_lime'], track: 't_v1', offsets: [rt(0, 1)] },
        'multicam.offset_mismatch',
      ],
      [
        { op: 'create_multicam', angles: ['m_red', 'm_lime'], track: 't_v1', audioAngle: 5 },
        'multicam.bad_angle',
      ],
      [{ op: 'create_multicam', angles: ['m_red', 'm_nope'], track: 't_v1' }, 'ref.missing_media'],
    ];
    for (const [op, code] of cases) {
      const out = applyEdits(doc, [op]);
      expect(out.ok, code).toBe(false);
      if (!out.ok) expect(out.issues[0]?.code).toBe(code);
    }
  });
});

describe('switching angles', () => {
  it('changes WHICH CAMERA the frame shows', async () => {
    const { doc, clip } = grouped(baseDoc());
    expect(isRed(await centre(doc, 'angle0'))).toBe(true);

    const two = edit(doc, [{ op: 'set_multicam_angle', clip, angle: 1 }]);
    expect(isGreen(await centre(two, 'angle1'))).toBe(true);

    const three = edit(doc, [{ op: 'set_multicam_angle', clip, angle: 2 }]);
    expect(isBlue(await centre(three, 'angle2'))).toBe(true);
  }, 300_000);

  it('CUTS at a time: the first half keeps its camera, the second changes', async () => {
    // This is what live switching is — one op per cut, and no new machinery.
    const { doc, clip } = grouped(baseDoc());
    const out = applyEdits(doc, [
      { op: 'set_multicam_angle', clip, angle: 2, at: rt(3, 1) },
    ]);
    expect(out.ok).toBe(true);
    const after = out.doc;

    const clips = activeSequence(after).tracks[0]!.clips.map((id) => after.clips[id]!);
    expect(clips).toHaveLength(2);
    expect(after.clips[clip]!.multicam).toEqual({ angle: 0 });
    const tail = clips.find((c) => c.id !== clip)!;
    expect(tail.multicam).toEqual({ angle: 2 });

    // …and the picture agrees on both sides of the cut.
    expect(isRed(await centre(after, 'cut-before', rt(1, 1)))).toBe(true);
    expect(isBlue(await centre(after, 'cut-after', rt(4, 1)))).toBe(true);
  }, 300_000);

  it('refuses an angle that does not exist, and a clip that is not a group', () => {
    const { doc, clip } = grouped(baseDoc());
    const tooHigh = applyEdits(doc, [{ op: 'set_multicam_angle', clip, angle: 3 }]);
    expect(tooHigh.ok).toBe(false);
    if (!tooHigh.ok) expect(tooHigh.issues[0]?.code).toBe('multicam.bad_angle');

    const plain = edit(baseDoc(), [
      { op: 'add_clip', track: 't_v1', media: 'm_red', start: rt(0, 1), dur: rt(2, 1) },
    ]);
    const notGroup = applyEdits(plain, [
      { op: 'set_multicam_angle', clip: Object.keys(plain.clips)[0]!, angle: 1 },
    ]);
    expect(notGroup.ok).toBe(false);
    if (!notGroup.ok) expect(notGroup.issues[0]?.code).toBe('multicam.not_a_group');
  });
});

describe('multicamView', () => {
  it('hides every angle but one, and leaves the document alone', () => {
    const { doc, clip } = grouped(baseDoc());
    const view = multicamView(doc, { ...doc.clips[clip]!, multicam: { angle: 1 } });
    const group = groupOf(view, clip);
    const video = group.tracks.filter((t) => t.kind === 'video');
    expect(video.map((t) => t.muted)).toEqual([true, false, true]);
    // Audio is untouched: switching to the wide shot must not switch you to
    // its worse microphone.
    expect(group.tracks.filter((t) => t.kind === 'audio').map((t) => t.muted)).toEqual([
      false, true, true,
    ]);
    // The caller's document is unchanged — looking at a frame must not edit
    // the project.
    const original = groupOf(doc, clip);
    expect(original.tracks.filter((t) => t.kind === 'video').map((t) => t.muted)).toEqual([
      false, false, false,
    ]);
  });

  it('passes an ordinary clip straight through', () => {
    const doc = edit(baseDoc(), [
      { op: 'add_clip', track: 't_v1', media: 'm_red', start: rt(0, 1), dur: rt(2, 1) },
    ]);
    const clip = Object.values(doc.clips)[0]!;
    expect(multicamView(doc, clip)).toBe(doc);
    expect(angleCount(doc, clip)).toBe(0);
  });
});

describe('the export', () => {
  it('renders TWO angles of one group as two pictures', async () => {
    /*
     * The dangerous bug this exists for: the export pre-renders each nested
     * sequence once and substitutes the file. Two clips of the SAME group
     * showing different cameras are the same sequence, so a dedupe by
     * sequence id renders one of them and shows it twice — which looks
     * exactly like "switching angles does nothing".
     */
    const { doc, clip } = grouped(baseDoc());
    const out = applyEdits(doc, [{ op: 'set_multicam_angle', clip, angle: 2, at: rt(3, 1) }]);
    expect(out.ok).toBe(true);

    const file = join(dir, 'multicam.mp4');
    await renderer.exportSequence(out.doc, { outputPath: file, crf: 26 });

    const sample = async (at: number): Promise<[number, number, number]> => {
      const raw = join(dir, `export-${at}.raw`);
      await run('ffmpeg', ['-y', '-loglevel', 'error', '-ss', String(at), '-i', file,
        '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', raw]);
      const buf = await readFile(raw);
      const i = (90 * 320 + 160) * 3;
      return [buf[i]!, buf[i + 1]!, buf[i + 2]!];
    };
    expect(isRed(await sample(1))).toBe(true);
    expect(isBlue(await sample(4))).toBe(true);
  }, 600_000);
});

describe('the summary', () => {
  it('reports the angle AND the count, and nothing on an ordinary clip', () => {
    const { doc, clip } = grouped(baseDoc());
    const switched = edit(doc, [{ op: 'set_multicam_angle', clip, angle: 1 }]);
    const summary = summarizeTimeline(switched);
    const row = summary.tracks.flatMap((t) => t.clips).find((c) => c.id === clip)!;
    // "angle 1" means nothing without the total, and a clip that is a group at
    // all is invisible to an agent otherwise.
    expect(row.multicam).toEqual({ angle: 1, angles: 3 });

    const plain = edit(baseDoc(), [
      { op: 'add_clip', track: 't_v1', media: 'm_red', start: rt(0, 1), dur: rt(2, 1) },
    ]);
    const plainRow = summarizeTimeline(plain).tracks.flatMap((t) => t.clips)[0]!;
    expect(plainRow.multicam).toBeUndefined();
  });
});
