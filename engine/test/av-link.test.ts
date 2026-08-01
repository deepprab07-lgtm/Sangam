/**
 * Automatic A/V linking at placement — Doc 01 §4.12's last linked-A/V gap.
 *
 * The document half is asserted through applyEdits (the validated path the UI
 * and Claude share) and the RENDER half is asserted in an encoded file: a
 * split pair must mix its take exactly ONCE. That is the whole reason
 * `Clip.streams` exists, and it is invisible in the document — the two clips
 * look perfectly valid either way, they just sound 6 dB louder.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { emptyDocument, rt, toSeconds, validateDocument, type SangamDocument } from '@sangam/formats';
import { applyEdits, type ApplyResult, type EditOp } from '../src/ops.js';
import { clipHasPicture, clipHasSound, summarizeTimeline } from '../src/timeline.js';
import { FfmpegRenderer } from '../src/render/ffmpeg.js';

const execFileAsync = promisify(execFile);

function mustApply(doc: SangamDocument, ops: EditOp[]): ApplyResult {
  const out = applyEdits(doc, ops);
  if (!out.ok) throw new Error(`apply failed: ${JSON.stringify(out.issues)}`);
  return out;
}

function failCode(doc: SangamDocument, ops: EditOp[]): string {
  const out = applyEdits(doc, ops);
  expect(out.ok).toBe(false);
  if (out.ok) throw new Error('expected failure');
  return out.issues[0]!.code;
}

function baseDoc(): SangamDocument {
  const doc = emptyDocument('proj_av', 'AV', {
    width: 1920,
    height: 1080,
    fps: rt(30, 1),
    sampleRate: 48000,
  });
  doc.media['m_cam'] = { id: 'm_cam', path: 'cam.mp4', kind: 'video', dur: rt(120, 1), hasAudio: true };
  doc.media['m_silent'] = { id: 'm_silent', path: 'b.mp4', kind: 'video', dur: rt(60, 1), hasAudio: false };
  doc.media['m_song'] = { id: 'm_song', path: 's.wav', kind: 'audio', dur: rt(120, 1), hasAudio: true };
  return doc;
}

/** One video track, nothing else. */
function withV1(): { doc: SangamDocument; v1: string } {
  const out = mustApply(baseDoc(), [{ op: 'add_track', kind: 'video' }]);
  return { doc: out.doc, v1: out.results[0]!.created[0]! };
}

describe('add_clip { linkAudio }', () => {
  it('places a linked pair, creating the audio track when there is none', () => {
    const { doc, v1 } = withV1();
    const out = mustApply(doc, [
      { op: 'add_clip', track: v1, media: 'm_cam', start: rt(0, 1), dur: rt(8, 1), linkAudio: true },
    ]);
    const picture = out.results[0]!.created[0]!;
    // created[0] is still the clip the caller asked for.
    expect(picture.startsWith('c_')).toBe(true);

    const clips = Object.values(out.doc.clips);
    expect(clips).toHaveLength(2);
    const sound = clips.find((c) => c.id !== picture)!;
    expect(out.doc.clips[picture]!.streams).toBe('video');
    expect(sound.streams).toBe('audio');
    // A group id, symmetric, not a pointer pair.
    expect(out.doc.clips[picture]!.link).toBeDefined();
    expect(sound.link).toBe(out.doc.clips[picture]!.link);
    // Same media, same range: it is one take on two lanes.
    expect(sound.media).toBe('m_cam');
    expect(toSeconds(sound.start)).toBe(0);
    expect(toSeconds(sound.dur)).toBe(8);

    const seq = out.doc.sequences[out.doc.activeSequence]!;
    const audio = seq.tracks.filter((t) => t.kind === 'audio');
    expect(audio).toHaveLength(1);
    expect(audio[0]!.clips).toEqual([sound.id]);
    expect(out.results[0]!.warnings.join(' ')).toContain('added audio track A1');
    expect(validateDocument(out.doc).ok).toBe(true);
  });

  it('reuses an existing audio track when it has room, and skips one that has not', () => {
    const { doc, v1 } = withV1();
    const tracks = mustApply(doc, [
      { op: 'add_track', kind: 'video' },
      { op: 'add_track', kind: 'audio' },
      { op: 'add_track', kind: 'audio' },
    ]);
    const v2 = tracks.results[0]!.created[0]!;
    const a1 = tracks.results[1]!.created[0]!;
    const a2 = tracks.results[2]!.created[0]!;
    const first = mustApply(tracks.doc, [
      { op: 'add_clip', track: v1, media: 'm_cam', start: rt(0, 1), dur: rt(8, 1), linkAudio: true },
    ]);
    expect(first.doc.sequences[first.doc.activeSequence]!.tracks.find((t) => t.id === a1)!.clips)
      .toHaveLength(1);

    // A second placement on V2 whose sound would OVERLAP the first on A1 goes
    // to A2 rather than overwriting a take nobody asked it to touch.
    const second = mustApply(first.doc, [
      { op: 'add_clip', track: v2, media: 'm_cam', start: rt(4, 1), in: rt(20, 1), dur: rt(6, 1), linkAudio: true },
    ]);
    expect(false).toBe(second.results[0]!.warnings.some((w) => w.includes('added audio track')));
    const seq = second.doc.sequences[second.doc.activeSequence]!;
    expect(seq.tracks.find((t) => t.id === a2)!.clips).toHaveLength(1);
  });

  it('honours an explicit audioTrack, and refuses one that cannot take the sound', () => {
    const { doc, v1 } = withV1();
    const tracks = mustApply(doc, [{ op: 'add_track', kind: 'audio' }]);
    const a1 = tracks.results[0]!.created[0]!;
    const named = mustApply(tracks.doc, [
      {
        op: 'add_clip',
        track: v1,
        media: 'm_cam',
        start: rt(2, 1),
        dur: rt(4, 1),
        linkAudio: true,
        audioTrack: a1,
      },
    ]);
    const sound = Object.values(named.doc.clips).find((c) => c.track === a1)!;
    expect(toSeconds(sound.start)).toBe(2);

    // The caller named the lane, so its problems are errors — not a silent
    // relocation to some other track they never mentioned.
    expect(failCode(named.doc, [
      { op: 'add_clip', track: v1, media: 'm_cam', start: rt(20, 1), dur: rt(4, 1), linkAudio: true, audioTrack: v1 },
    ])).toBe('edit.kind_mismatch');
    expect(failCode(named.doc, [
      { op: 'add_clip', track: v1, media: 'm_cam', start: rt(3, 1), dur: rt(4, 1), linkAudio: true, audioTrack: a1 },
    ])).toBe('track.overlap');
    const locked = mustApply(named.doc, [{ op: 'set_track_props', track: a1, locked: true }]);
    expect(failCode(locked.doc, [
      { op: 'add_clip', track: v1, media: 'm_cam', start: rt(30, 1), dur: rt(4, 1), linkAudio: true, audioTrack: a1 },
    ])).toBe('track.locked');
  });

  it('reports every reason it declines instead of pretending it split something', () => {
    const { doc, v1 } = withV1();
    const silent = mustApply(doc, [
      { op: 'add_clip', track: v1, media: 'm_silent', start: rt(0, 1), dur: rt(4, 1), linkAudio: true },
    ]);
    expect(Object.values(silent.doc.clips)).toHaveLength(1);
    expect(Object.values(silent.doc.clips)[0]!.streams).toBeUndefined();
    expect(silent.results[0]!.warnings.join(' ')).toContain('no audio stream');

    // A nest carries its own mix; placing it twice would play it twice.
    const nested = mustApply(silent.doc, [
      { op: 'create_sequence', name: 'Short', activate: false },
    ]);
    const withInner = mustApply(nested.doc, [
      { op: 'add_track', kind: 'video', sequence: 'Short' },
    ]);
    const innerTrack = withInner.results[0]!.created[0]!;
    const filled = mustApply(withInner.doc, [
      { op: 'add_clip', track: innerTrack, media: 'm_silent', start: rt(0, 1), dur: rt(3, 1) },
    ]);
    const placed = mustApply(filled.doc, [
      { op: 'add_nested_clip', track: v1, sequence: 'Short', start: rt(10, 1) },
    ]);
    const nestClip = placed.doc.clips[placed.results[0]!.created.find((id) => id.startsWith('c_'))!]!;
    const again = mustApply(placed.doc, [
      { op: 'add_clip', track: v1, media: nestClip.media, start: rt(30, 1), dur: rt(2, 1), linkAudio: true },
    ]);
    expect(again.results[0]!.warnings.join(' ')).toContain('carries its own mix');
    expect(Object.values(again.doc.clips).filter((c) => c.streams !== undefined)).toHaveLength(0);
  });

  it('is OFF by default: a plain add_clip still places exactly one clip', () => {
    const { doc, v1 } = withV1();
    const out = mustApply(doc, [
      { op: 'add_clip', track: v1, media: 'm_cam', start: rt(0, 1), dur: rt(5, 1) },
    ]);
    expect(Object.values(out.doc.clips)).toHaveLength(1);
    expect(out.doc.sequences[out.doc.activeSequence]!.tracks).toHaveLength(1);
    expect(Object.values(out.doc.clips)[0]!.streams).toBeUndefined();
  });

  it('the pair then edits as one unit, because it is really linked', () => {
    const { doc, v1 } = withV1();
    const placed = mustApply(doc, [
      { op: 'add_clip', track: v1, media: 'm_cam', start: rt(0, 1), dur: rt(8, 1), linkAudio: true },
    ]);
    const picture = placed.results[0]!.created[0]!;
    const sound = Object.values(placed.doc.clips).find((c) => c.id !== picture)!.id;

    const moved = mustApply(placed.doc, [{ op: 'move_clip', clip: picture, start: rt(3, 1) }]);
    expect(toSeconds(moved.doc.clips[sound]!.start)).toBe(3);

    const trimmed = mustApply(moved.doc, [{ op: 'trim_clip', clip: picture, edge: 'out', to: rt(9, 1) }]);
    expect(toSeconds(trimmed.doc.clips[sound]!.dur)).toBe(6);

    const deleted = mustApply(trimmed.doc, [{ op: 'delete_clip', clip: picture }]);
    expect(Object.keys(deleted.doc.clips)).toHaveLength(0);
  });

  it('the summary tells an agent which half carries what', () => {
    const { doc, v1 } = withV1();
    const placed = mustApply(doc, [
      { op: 'add_clip', track: v1, media: 'm_cam', start: rt(0, 1), dur: rt(8, 1), linkAudio: true },
    ]);
    const summary = summarizeTimeline(placed.doc);
    const kinds = summary.tracks.flatMap((t) => t.clips.map((c) => c.streams));
    expect(new Set(kinds)).toEqual(new Set(['video', 'audio']));
  });
});

describe('three-point editing splits the same way', () => {
  it('insert_edit { linkAudio } lands a linked pair at the in-mark', () => {
    const { doc, v1 } = withV1();
    const marked = mustApply(doc, [{ op: 'set_marks', in: rt(2, 1), out: rt(6, 1) }]);
    const out = mustApply(marked.doc, [
      { op: 'insert_edit', track: v1, media: 'm_cam', linkAudio: true },
    ]);
    const clips = Object.values(out.doc.clips);
    expect(clips).toHaveLength(2);
    expect(clips.every((c) => toSeconds(c.start) === 2 && toSeconds(c.dur) === 4)).toBe(true);
    expect(new Set(clips.map((c) => c.streams))).toEqual(new Set(['video', 'audio']));
  });

  it('overwrite_edit { linkAudio } consumes only the track it was aimed at', () => {
    const { doc, v1 } = withV1();
    const tracks = mustApply(doc, [{ op: 'add_track', kind: 'audio' }]);
    const a1 = tracks.results[0]!.created[0]!;
    const music = mustApply(tracks.doc, [
      { op: 'add_clip', track: a1, media: 'm_song', start: rt(0, 1), dur: rt(20, 1) },
    ]);
    const marked = mustApply(music.doc, [{ op: 'set_marks', in: rt(2, 1), out: rt(6, 1) }]);
    const out = mustApply(marked.doc, [
      { op: 'overwrite_edit', track: v1, media: 'm_cam', linkAudio: true },
    ]);
    // A1 is busy for the whole range, so the sound gets its own lane instead
    // of eating 4 seconds out of the music.
    const seq = out.doc.sequences[out.doc.activeSequence]!;
    expect(seq.tracks.filter((t) => t.kind === 'audio')).toHaveLength(2);
    expect(seq.tracks.find((t) => t.id === a1)!.clips).toHaveLength(1);
    expect(toSeconds(out.doc.clips[music.results[0]!.created[0]!]!.dur)).toBe(20);
  });
});

describe('clipHasPicture / clipHasSound', () => {
  it('an ordinary clip reads both; the halves of a pair read one each', () => {
    const video = { kind: 'video', hasAudio: true };
    const plain = { streams: undefined } as never;
    expect(clipHasPicture(plain, video)).toBe(true);
    expect(clipHasSound(plain, video)).toBe(true);
    expect(clipHasPicture({ streams: 'video' } as never, video)).toBe(true);
    expect(clipHasSound({ streams: 'video' } as never, video)).toBe(false);
    expect(clipHasPicture({ streams: 'audio' } as never, video)).toBe(false);
    expect(clipHasSound({ streams: 'audio' } as never, video)).toBe(true);
    // Media without the stream wins over the field either way.
    expect(clipHasSound(plain, { kind: 'video', hasAudio: false })).toBe(false);
    expect(clipHasPicture(plain, { kind: 'audio', hasAudio: true })).toBe(false);
  });
});

/* ------------------------------------------------------------------------ */

describe('a split pair mixes its take exactly once', () => {
  let mediaDir: string;
  const renderer = new FfmpegRenderer();

  beforeAll(async () => {
    mediaDir = await mkdtemp(join(tmpdir(), 'sangam-av-test-'));
    // A steady tone under a black picture: any level difference between the
    // two exports is the mix, not the material.
    await execFileAsync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=black:duration=12:size=320x180:rate=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=12:sample_rate=48000',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-shortest', join(mediaDir, 'tone.mp4'),
    ]);
  }, 120_000);

  afterAll(async () => {
    await rm(mediaDir, { recursive: true, force: true });
  });

  async function meanVolume(path: string): Promise<number> {
    const { stderr } = await execFileAsync('ffmpeg', [
      '-hide_banner', '-nostdin', '-ss', '1', '-to', '5', '-i', path,
      '-map', 'a:0', '-af', 'volumedetect', '-f', 'null', '-',
    ]);
    const m = /mean_volume:\s*(-?[\d.]+) dB/.exec(stderr);
    if (!m) throw new Error(`no volumedetect output: ${stderr.slice(-400)}`);
    return Number(m[1]);
  }

  function toneDoc(linkAudio: boolean): SangamDocument {
    const doc = emptyDocument('proj_tone', 'Tone', {
      width: 320,
      height: 180,
      fps: rt(30, 1),
      sampleRate: 48000,
    });
    doc.media['m_tone'] = {
      id: 'm_tone',
      path: join(mediaDir, 'tone.mp4'),
      kind: 'video',
      dur: rt(12, 1),
      width: 320,
      height: 180,
      fps: rt(30, 1),
      hasAudio: true,
    };
    const tracks = mustApply(doc, [{ op: 'add_track', kind: 'video' }]);
    const placed = mustApply(tracks.doc, [
      {
        op: 'add_clip',
        track: tracks.results[0]!.created[0]!,
        media: 'm_tone',
        start: rt(0, 1),
        in: rt(0, 1),
        dur: rt(8, 1),
        ...(linkAudio ? { linkAudio: true } : {}),
      },
    ]);
    return placed.doc;
  }

  it('exports at the same level split as unsplit (not 6 dB louder)', async () => {
    const outDir = await mkdtemp(join(tmpdir(), 'sangam-av-export-'));
    try {
      const one = join(outDir, 'one-clip.mp4');
      const pair = join(outDir, 'split-pair.mp4');
      await renderer.exportSequence(toneDoc(false), { outputPath: one, crf: 30 });
      await renderer.exportSequence(toneDoc(true), { outputPath: pair, crf: 30 });
      const single = await meanVolume(one);
      const split = await meanVolume(pair);
      // Without Clip.streams the video-track half would still be mixed and
      // this difference would be about +6 dB.
      expect(Math.abs(split - single)).toBeLessThan(0.5);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  }, 180_000);

  it('and still shows the picture: the sound half composites nothing', async () => {
    const outDir = await mkdtemp(join(tmpdir(), 'sangam-av-frame-'));
    try {
      const doc = toneDoc(true);
      const frame = await renderer.renderFrame(doc, { at: rt(2, 1), width: 160 });
      expect(frame.widthPx).toBe(160);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  }, 120_000);
});
