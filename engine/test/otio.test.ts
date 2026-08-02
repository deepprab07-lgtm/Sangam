/**
 * OpenTimelineIO export. Two things are being pinned here:
 *
 *  1. the JSON really is OTIO's shape — schema strings, nesting and field
 *     names, checked against what the reference implementation writes
 *     (engine/scripts/verify-otio.mjs re-parses a sample with the real
 *     `opentimelineio` when one is installed);
 *  2. the DROP REPORT. Everything OTIO cannot carry is named and counted. A
 *     silent loss here is the failure mode this feature exists to avoid, so
 *     the warnings are asserted as carefully as the file is.
 */

import { describe, expect, it } from 'vitest';
import { emptyDocument, rt, type SangamDocument } from '@sangam/formats';
import { applyEdits, type ApplyResult, type EditOp } from '../src/ops.js';
import { toOtio } from '../src/interchange/otio.js';

/**
 * Assert a `target_url` is the file:// URL for a POSIX-shaped absolute path.
 *
 * The fixtures use `/media/a.mp4`, which is absolute on every platform — but
 * on Windows it is absolute on the CURRENT DRIVE, so Node's `pathToFileURL`
 * quite correctly returns `file:///C:/media/a.mp4`. Pinning the Unix string
 * made two of these cases a Windows-only failure in an exporter that was
 * doing exactly the right thing. The drive letter is the platform's business;
 * the rest of the URL is the exporter's.
 */
function expectFileUrl(url: string | undefined, posixPath: string): void {
  const tail = posixPath.replace(/^\//, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  expect(url).toMatch(new RegExp(`^file:///(?:[A-Za-z]:/)?${tail}$`));
}

function mustApply(doc: SangamDocument, ops: EditOp[]): ApplyResult {
  const out = applyEdits(doc, ops);
  if (!out.ok) throw new Error(`apply failed: ${JSON.stringify(out.issues)}`);
  return out;
}

function baseDoc(): SangamDocument {
  const doc = emptyDocument('proj_o', 'Handoff', {
    width: 1920,
    height: 1080,
    fps: rt(30, 1),
    sampleRate: 48000,
  });
  doc.media['m_a'] = {
    id: 'm_a',
    path: '/media/a.mp4',
    kind: 'video',
    dur: rt(60, 1),
    width: 1920,
    height: 1080,
    fps: rt(30, 1),
    hasAudio: true,
  };
  doc.media['m_song'] = { id: 'm_song', path: '/media/bed.wav', kind: 'audio', dur: rt(60, 1), hasAudio: true };
  return doc;
}

/** Three touching clips on V1 with a dissolve and a wipe, a gap, then audio. */
function cutDoc(): { doc: SangamDocument; clips: string[]; v1: string; a1: string } {
  const r1 = mustApply(baseDoc(), [
    { op: 'add_track', kind: 'video' },
    { op: 'add_track', kind: 'audio' },
  ]);
  const v1 = r1.results[0]!.created[0]!;
  const a1 = r1.results[1]!.created[0]!;
  const r2 = mustApply(r1.doc, [
    { op: 'add_clip', track: v1, media: 'm_a', start: rt(0, 1), in: rt(2, 1), dur: rt(4, 1) },
    { op: 'add_clip', track: v1, media: 'm_a', start: rt(4, 1), in: rt(10, 1), dur: rt(4, 1) },
    { op: 'add_clip', track: v1, media: 'm_a', start: rt(8, 1), in: rt(20, 1), dur: rt(2, 1) },
    // …gap 10–12…
    { op: 'add_clip', track: v1, media: 'm_a', start: rt(12, 1), in: rt(30, 1), dur: rt(3, 1) },
    { op: 'add_clip', track: a1, media: 'm_song', start: rt(0, 1), in: rt(0, 1), dur: rt(15, 1) },
  ]);
  const clips = r2.results.map((r) => r.created[0]!);
  const r3 = mustApply(r2.doc, [
    { op: 'add_transition', fromClip: clips[0]!, kind: 'crossfade', dur: rt(1, 1) },
    { op: 'add_transition', fromClip: clips[1]!, kind: 'wipe_left', dur: rt(1, 1) },
  ]);
  return { doc: r3.doc, clips, v1, a1 };
}

describe('OTIO shape', () => {
  it('emits a versioned Timeline / Stack / Track nest with OTIO_SCHEMA strings', () => {
    const { doc } = cutDoc();
    const { timeline, json } = toOtio(doc);
    expect(timeline.OTIO_SCHEMA).toBe('Timeline.1');
    expect(timeline.tracks.OTIO_SCHEMA).toBe('Stack.1');
    expect(timeline.tracks.name).toBe('tracks');
    expect(timeline.tracks.children.map((t) => t.OTIO_SCHEMA)).toEqual(['Track.1', 'Track.1']);
    expect(timeline.tracks.children.map((t) => t.kind)).toEqual(['Video', 'Audio']);
    // Parsable, and the file ends in a newline like every other text we write.
    expect(() => JSON.parse(json)).not.toThrow();
    expect(json.endsWith('\n')).toBe(true);
  });

  it('writes rational time as {rate, value} at the sequence frame rate', () => {
    const { doc } = cutDoc();
    const clip = toOtio(doc).timeline.tracks.children[0]!.children.find(
      (c) => c.OTIO_SCHEMA === 'Clip.2',
    )!;
    expect(clip.OTIO_SCHEMA).toBe('Clip.2');
    if (clip.OTIO_SCHEMA !== 'Clip.2') throw new Error('unreachable');
    expect(clip.source_range.OTIO_SCHEMA).toBe('TimeRange.1');
    expect(clip.source_range.start_time).toEqual({ OTIO_SCHEMA: 'RationalTime.1', rate: 30, value: 60 });
    expect(clip.source_range.duration).toEqual({ OTIO_SCHEMA: 'RationalTime.1', rate: 30, value: 120 });
  });

  it('honours an explicit rate, which is how a millisecond time stays exact', () => {
    const { doc } = cutDoc();
    const clip = toOtio(doc, { rate: 1000 }).timeline.tracks.children[0]!.children.find(
      (c) => c.OTIO_SCHEMA === 'Clip.2',
    )!;
    if (clip.OTIO_SCHEMA !== 'Clip.2') throw new Error('unreachable');
    expect(clip.source_range.start_time.rate).toBe(1000);
    expect(clip.source_range.start_time.value).toBe(2000);
  });

  it('fills holes with explicit Gaps — OTIO tracks are contiguous', () => {
    const { doc } = cutDoc();
    const kinds = toOtio(doc).timeline.tracks.children[0]!.children.map((c) => c.OTIO_SCHEMA);
    expect(kinds).toEqual([
      'Clip.2',
      'Transition.1',
      'Clip.2',
      'Transition.1',
      'Clip.2',
      'Gap.1',
      'Clip.2',
    ]);
    const gap = toOtio(doc).timeline.tracks.children[0]!.children[5]!;
    if (gap.OTIO_SCHEMA !== 'Gap.1') throw new Error('unreachable');
    expect(gap.source_range.duration.value).toBe(60); // 2s at 30 fps
  });

  it('puts a transition BETWEEN the two items with half its duration each side', () => {
    const { doc } = cutDoc();
    const children = toOtio(doc).timeline.tracks.children[0]!.children;
    const dissolve = children[1]!;
    if (dissolve.OTIO_SCHEMA !== 'Transition.1') throw new Error('unreachable');
    expect(dissolve.transition_type).toBe('SMPTE_Dissolve');
    expect(dissolve.in_offset.value).toBe(15); // 0.5s at 30fps
    expect(dissolve.out_offset.value).toBe(15);
  });

  it('sends a non-dissolve transition as Custom, keeping its kind in metadata', () => {
    const { doc } = cutDoc();
    const wipe = toOtio(doc).timeline.tracks.children[0]!.children[3]!;
    if (wipe.OTIO_SCHEMA !== 'Transition.1') throw new Error('unreachable');
    expect(wipe.transition_type).toBe('Custom');
    expect((wipe.metadata as { sangam: { kind: string } }).sangam.kind).toBe('wipe_left');
    expect(toOtio(doc).dropped.map((d) => d.kind)).toContain('custom_transitions');
  });

  it('links media as a file:// ExternalReference with its available range', () => {
    const { doc } = cutDoc();
    const clip = toOtio(doc).timeline.tracks.children[0]!.children[0]!;
    if (clip.OTIO_SCHEMA !== 'Clip.2') throw new Error('unreachable');
    const ref = clip.media_references.DEFAULT_MEDIA;
    expect(ref.OTIO_SCHEMA).toBe('ExternalReference.1');
    expectFileUrl(ref.target_url, '/media/a.mp4');
    expect(ref.available_range!.duration.value).toBe(1800); // 60s at 30fps
    expect(clip.active_media_reference_key).toBe('DEFAULT_MEDIA');
  });

  it('resolves a relative media path against baseDir, and reports it when it cannot', () => {
    const doc = cutDoc().doc;
    doc.media['m_a']!.path = 'media/a.mp4';
    const withBase = toOtio(doc, { baseDir: '/projects/p1' });
    const clip = withBase.timeline.tracks.children[0]!.children[0]!;
    if (clip.OTIO_SCHEMA !== 'Clip.2') throw new Error('unreachable');
    expectFileUrl(clip.media_references.DEFAULT_MEDIA.target_url, '/projects/p1/media/a.mp4');
    expect(withBase.dropped.map((d) => d.kind)).not.toContain('relative_paths');

    const without = toOtio(doc);
    expect(without.dropped.find((d) => d.kind === 'relative_paths')!.count).toBe(4);
  });

  it('carries speed as a LinearTimeWarp', () => {
    const { doc, clips } = cutDoc();
    const fast = mustApply(doc, [{ op: 'set_clip_props', clip: clips[3]!, speed: rt(2, 1) }]);
    const children = toOtio(fast.doc).timeline.tracks.children[0]!.children;
    const last = children[children.length - 1]!;
    if (last.OTIO_SCHEMA !== 'Clip.2') throw new Error('unreachable');
    expect(last.effects).toEqual([
      {
        OTIO_SCHEMA: 'LinearTimeWarp.1',
        metadata: {},
        name: 'speed',
        effect_name: 'LinearTimeWarp',
        enabled: true,
        time_scalar: 2,
      },
    ]);
  });

  it('carries sequence markers, colours and comments onto the stack', () => {
    const { doc } = cutDoc();
    const marked = mustApply(doc, [
      { op: 'add_marker', time: rt(5, 1), name: 'hook', color: 'cyan', comment: 'punch in' },
      { op: 'add_marker', time: rt(9, 1), name: 'chorus', color: 'orange', dur: rt(2, 1) },
    ]);
    const markers = toOtio(marked.doc).timeline.tracks.markers;
    expect(markers.map((m) => m.OTIO_SCHEMA)).toEqual(['Marker.2', 'Marker.2']);
    expect(markers[0]).toMatchObject({ name: 'hook', color: 'CYAN', comment: 'punch in' });
    expect(markers[0]!.marked_range.start_time.value).toBe(150);
    expect(markers[0]!.marked_range.duration.value).toBe(0);
    expect(markers[1]!.color).toBe('ORANGE');
    expect(markers[1]!.marked_range.duration.value).toBe(60);
  });

  it('maps a muted track onto Track.enabled = false', () => {
    const { doc, v1 } = cutDoc();
    const muted = mustApply(doc, [{ op: 'set_track_props', track: v1, muted: true, locked: true }]);
    const track = toOtio(muted.doc).timeline.tracks.children[0]!;
    expect(track.enabled).toBe(false);
    expect((track.metadata as { sangam: { locked: boolean } }).sangam.locked).toBe(true);
  });

  it('keeps a text layer as a named MissingReference placeholder, not a hole', () => {
    const { doc } = cutDoc();
    const r = mustApply(doc, [{ op: 'add_track', kind: 'video' }]);
    const v2 = r.results[0]!.created[0]!;
    const withText = mustApply(r.doc, [
      { op: 'add_text_clip', track: v2, start: rt(1, 1), text: 'Namaste', dur: rt(3, 1) },
    ]);
    const lane = toOtio(withText.doc).timeline.tracks.children[1]!;
    const clip = lane.children.find((c) => c.OTIO_SCHEMA === 'Clip.2')!;
    if (clip.OTIO_SCHEMA !== 'Clip.2') throw new Error('unreachable');
    expect(clip.name).toBe('Text: Namaste');
    expect(clip.media_references.DEFAULT_MEDIA.OTIO_SCHEMA).toBe('MissingReference.1');
    expect(clip.source_range.duration.value).toBe(90);
  });
});

describe('OTIO drop report', () => {
  it('is never a round trip, and says so in the file itself', () => {
    const { doc } = cutDoc();
    const result = toOtio(doc);
    expect(result.roundTrip).toBe(false);
    expect((result.timeline.metadata as { sangam: { roundTrip: boolean } }).sangam.roundTrip).toBe(false);
  });

  it('names every effect it dropped, by type and count', () => {
    const { doc, clips } = cutDoc();
    const graded = mustApply(doc, [
      { op: 'add_effect', clip: clips[0]!, type: 'color.basic', params: { saturation: 20 } },
      { op: 'add_effect', clip: clips[0]!, type: 'key.ultra', params: { tolerance: 40 } },
      { op: 'add_effect', clip: clips[1]!, type: 'color.basic', params: { contrast: 10 } },
    ]);
    const drop = toOtio(graded.doc).dropped.find((d) => d.kind === 'effects')!;
    expect(drop.count).toBe(3);
    expect(drop.detail).toContain('color.basic');
    expect(drop.detail).toContain('key.ultra');
    // …and the clip carries them in metadata anyway, so nothing is destroyed.
    const clip = toOtio(graded.doc).timeline.tracks.children[0]!.children[0]!;
    if (clip.OTIO_SCHEMA !== 'Clip.2') throw new Error('unreachable');
    expect((clip.metadata as { sangam: { effects: string[] } }).sangam.effects).toEqual([
      'color.basic',
      'key.ultra',
    ]);
  });

  it('names captions and points at the SRT sidecar instead', () => {
    const { doc } = cutDoc();
    const captioned = mustApply(doc, [
      {
        op: 'add_caption_track',
        style: 'karaoke_fill',
        lang: 'hi-Latn',
        items: [
          { text: 'namaste', start: rt(1, 1), dur: rt(1, 2), line: 0 },
          { text: 'dosto', start: rt(3, 2), dur: rt(1, 2), line: 0 },
        ],
      },
    ]);
    const drop = toOtio(captioned.doc).dropped.find((d) => d.kind === 'captions')!;
    expect(drop.count).toBe(1);
    expect(drop.detail).toContain('2 words');
    expect(drop.detail).toContain('SRT');
  });

  it('names crop, mask, blend, volume and animations', () => {
    const { doc, clips } = cutDoc();
    const dressed = mustApply(doc, [
      {
        op: 'set_clip_props',
        clip: clips[0]!,
        crop: { left: 0.1, top: 0, right: 0.1, bottom: 0, radius: 24 },
        blend: 'screen',
        volume: 0.5,
        mask: { shape: 'ellipse', x: 0.5, y: 0.5, width: 0.6, height: 0.6 },
      },
      { op: 'add_effect', clip: clips[1]!, type: 'color.basic', params: { contrast: 0 } },
    ]);
    const fx = dressed.results[1]!.created[0]!;
    const animated = mustApply(dressed.doc, [
      {
        op: 'set_animation',
        effect: fx,
        param: 'contrast',
        keyframes: [
          { t: rt(0, 1), value: 0, ease: 'linear' },
          { t: rt(1, 1), value: 50, ease: 'linear' },
        ],
      },
    ]);
    const kinds = toOtio(animated.doc).dropped.map((d) => d.kind);
    for (const kind of ['crop', 'mask', 'blend', 'volume', 'animations']) {
      expect(kinds).toContain(kind);
    }
    // The geometry itself still travels as metadata, for a future importer.
    const clip = toOtio(animated.doc).timeline.tracks.children[0]!.children[0]!;
    if (clip.OTIO_SCHEMA !== 'Clip.2') throw new Error('unreachable');
    const meta = (clip.metadata as { sangam: { crop: { radius: number }; volume: number } }).sangam;
    expect(meta.crop.radius).toBe(24);
    expect(meta.volume).toBe(0.5);
  });

  it('reports edit points that are off the frame grid instead of moving them silently', () => {
    const { doc } = cutDoc();
    // 1/1000 s is not a whole frame at 30 fps.
    const nudged = mustApply(doc, [{ op: 'move_clip', clip: Object.keys(doc.clips)[3]!, start: rt(12001, 1000) }]);
    const warnings = toOtio(nudged.doc).warnings.join(' ');
    expect(warnings).toContain('frame grid');
    expect(toOtio(doc).warnings.join(' ')).not.toContain('frame grid');
  });

  it('says nothing about what it did carry — a clean cut exports without drops', () => {
    const r1 = mustApply(baseDoc(), [{ op: 'add_track', kind: 'video' }]);
    const r2 = mustApply(r1.doc, [
      {
        op: 'add_clip',
        track: r1.results[0]!.created[0]!,
        media: 'm_a',
        start: rt(0, 1),
        in: rt(0, 1),
        dur: rt(4, 1),
      },
    ]);
    const result = toOtio(r2.doc);
    expect(result.dropped).toEqual([]);
    expect(result.warnings).toEqual([]);
  });
});
