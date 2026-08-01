/**
 * Markers, sequence marks, three-point editing and track lock/mute — the four
 * Doc 01 §4.12 gaps. Everything here goes through applyEdits, i.e. the same
 * validated path the UI and Claude use.
 */

import { describe, expect, it } from 'vitest';
import { activeSequence, emptyDocument, rt, toSeconds, validateDocument, type SangamDocument } from '@sangam/formats';
import { applyEdits, type ApplyResult, type EditOp } from '../src/ops.js';
import { planBeatMarkers } from '../src/markers.js';
import { summarizeTimeline } from '../src/timeline.js';

function docWithMedia(): SangamDocument {
  const doc = emptyDocument('proj_t', 'T', { width: 1920, height: 1080, fps: rt(30, 1), sampleRate: 48000 });
  doc.media['m_a'] = { id: 'm_a', path: 'a.mp4', kind: 'video', dur: rt(120, 1), hasAudio: true };
  doc.media['m_b'] = { id: 'm_b', path: 'b.mp4', kind: 'video', dur: rt(60, 1), hasAudio: true };
  doc.media['m_s'] = { id: 'm_s', path: 's.wav', kind: 'audio', dur: rt(60, 1), hasAudio: true };
  return doc;
}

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

/** One video track carrying two touching clips: 0–20s and 20–50s. */
function setupTimeline(): { doc: SangamDocument; track: string; audioTrack: string; c1: string; c2: string } {
  const base = docWithMedia();
  const r1 = mustApply(base, [
    { op: 'add_track', kind: 'video' },
    { op: 'add_track', kind: 'audio' },
  ]);
  const track = r1.results[0]!.created[0]!;
  const audioTrack = r1.results[1]!.created[0]!;
  const r2 = mustApply(r1.doc, [
    { op: 'add_clip', track, media: 'm_a', start: rt(0, 1), in: rt(10, 1), dur: rt(20, 1) },
    { op: 'add_clip', track, media: 'm_b', start: rt(20, 1), in: rt(0, 1), dur: rt(30, 1) },
  ]);
  return {
    doc: r2.doc,
    track,
    audioTrack,
    c1: r2.results[0]!.created[0]!,
    c2: r2.results[1]!.created[0]!,
  };
}

describe('markers', () => {
  it('adds a marker with a stable id, rational time and a non-red colour', () => {
    const out = mustApply(docWithMedia(), [
      { op: 'add_marker', time: rt(5, 2), name: 'Hook', color: 'orange', comment: 'punch in here' },
    ]);
    const id = out.results[0]!.created[0]!;
    expect(id.startsWith('mk_')).toBe(true);
    const marker = out.doc.markers![id]!;
    expect(marker.time).toEqual({ num: 5, den: 2 });
    expect(marker.name).toBe('Hook');
    expect(marker.color).toBe('orange');
    expect(marker.comment).toBe('punch in here');
    expect(marker.dur).toBeUndefined();
    expect(validateDocument(out.doc).ok).toBe(true);
  });

  it('refuses two markers at the same instant', () => {
    const first = mustApply(docWithMedia(), [{ op: 'add_marker', time: rt(3, 1) }]);
    expect(failCode(first.doc, [{ op: 'add_marker', time: rt(6, 2) }])).toBe('marker.duplicate_time');
  });

  it('rejects an unknown colour and a non-positive span', () => {
    const doc = docWithMedia();
    expect(failCode(doc, [{ op: 'add_marker', time: rt(1, 1), color: 'red' as never }])).toBe('marker.bad_color');
    expect(failCode(doc, [{ op: 'add_marker', time: rt(1, 1), dur: rt(0, 1) }])).toBe('marker.bad_duration');
  });

  it('set_marker renames, recolours, moves and clears the span', () => {
    const added = mustApply(docWithMedia(), [{ op: 'add_marker', time: rt(2, 1), dur: rt(3, 1) }]);
    const id = added.results[0]!.created[0]!;
    const out = mustApply(added.doc, [
      { op: 'set_marker', marker: id, name: 'Chorus', color: 'green', time: rt(7, 2), dur: null },
    ]);
    const marker = out.doc.markers![id]!;
    expect(marker.name).toBe('Chorus');
    expect(marker.color).toBe('green');
    expect(toSeconds(marker.time)).toBe(3.5);
    expect(marker.dur).toBeUndefined();
  });

  it('set_marker refuses to move a marker onto another one', () => {
    const two = mustApply(docWithMedia(), [
      { op: 'add_marker', time: rt(1, 1) },
      { op: 'add_marker', time: rt(2, 1) },
    ]);
    const first = two.results[0]!.created[0]!;
    expect(failCode(two.doc, [{ op: 'set_marker', marker: first, time: rt(2, 1) }])).toBe('marker.duplicate_time');
    // Moving a marker onto its OWN time is a no-op, not a clash.
    expect(mustApply(two.doc, [{ op: 'set_marker', marker: first, time: rt(1, 1) }]).ok).toBe(true);
  });

  it('remove_marker reports a missing id', () => {
    expect(failCode(docWithMedia(), [{ op: 'remove_marker', marker: 'mk_nope' }])).toBe('ref.missing_marker');
  });

  it('surfaces markers and marks in the timeline summary, sorted by time', () => {
    const out = mustApply(docWithMedia(), [
      { op: 'add_marker', time: rt(9, 1), name: 'Late' },
      { op: 'add_marker', time: rt(1, 1), name: 'Early', dur: rt(2, 1) },
      { op: 'set_marks', in: rt(2, 1), out: rt(6, 1) },
    ]);
    const summary = summarizeTimeline(out.doc);
    expect(summary.markers!.map((m) => m.name)).toEqual(['Early', 'Late']);
    expect(summary.markers![0]!.atSeconds).toBe(1);
    expect(summary.markers![0]!.durSeconds).toBe(2);
    expect(summary.markers![1]!.durSeconds).toBeUndefined();
    expect(summary.marks).toEqual({ inSeconds: 2, outSeconds: 6 });
  });

  it('a document without markers keeps summarizing (additive format)', () => {
    const summary = summarizeTimeline(docWithMedia());
    expect(summary.markers).toEqual([]);
    expect(summary.marks).toEqual({ inSeconds: null, outSeconds: null });
  });
});

describe('beat markers', () => {
  const beats = [0.5, 1.0, 1.5, 2.0].map((s) => ({ num: Math.round(s * 1000), den: 1000 }));

  it('planBeatMarkers builds ONE add_markers op, not one op per beat', () => {
    const op = planBeatMarkers({ beats, bpm: 120, backend: 'energy-flux' })!;
    expect(op.op).toBe('add_markers');
    expect(op.markers).toHaveLength(4);
    expect(op.markers[0]!.name).toBe('Beat 1');
    expect(op.color).toBe('blue');
  });

  it('honours everyNth, the time window, and collapses duplicate instants', () => {
    const downbeats = planBeatMarkers(beats, { everyNth: 2 })!;
    expect(downbeats.markers.map((m) => toSeconds(m.time))).toEqual([0.5, 1.5]);

    const windowed = planBeatMarkers(beats, { fromSeconds: 1.0, untilSeconds: 1.5 })!;
    expect(windowed.markers.map((m) => toSeconds(m.time))).toEqual([1.0, 1.5]);

    const dupes = planBeatMarkers([1, 1, 2])!;
    expect(dupes.markers).toHaveLength(2);

    expect(planBeatMarkers([])).toBeNull();
  });

  it('applies hundreds of beats as one transactional batch', () => {
    const many = Array.from({ length: 400 }, (_, i) => ({ num: i * 500, den: 1000 }));
    const op = planBeatMarkers({ beats: many })!;
    const out = mustApply(docWithMedia(), [op]);
    expect(Object.keys(out.doc.markers ?? {})).toHaveLength(400);
    expect(validateDocument(out.doc).ok).toBe(true);
  });

  it('re-running a beat pass does not duplicate markers', () => {
    const op = planBeatMarkers({ beats })!;
    const first = mustApply(docWithMedia(), [op]);
    const second = mustApply(first.doc, [op]);
    expect(Object.keys(second.doc.markers ?? {})).toHaveLength(4);
    expect(second.results[0]!.warnings[0]).toContain('4 marker(s) skipped');
  });

  it('add_markers keeps the markers it can when only some clash', () => {
    const seeded = mustApply(docWithMedia(), [{ op: 'add_marker', time: rt(1, 2) }]);
    const out = mustApply(seeded.doc, [planBeatMarkers({ beats })!]);
    expect(Object.keys(out.doc.markers ?? {})).toHaveLength(4);
    expect(out.results[0]!.created).toHaveLength(3);
  });
});

describe('sequence marks', () => {
  it('set_marks stores marks in the document and clears them with null', () => {
    const set = mustApply(docWithMedia(), [{ op: 'set_marks', in: rt(2, 1), out: rt(5, 1) }]);
    expect(activeSequence(set.doc).marks).toEqual({ in: { num: 2, den: 1 }, out: { num: 5, den: 1 } });
    const cleared = mustApply(set.doc, [{ op: 'set_marks', in: null, out: null }]);
    expect(activeSequence(cleared.doc).marks).toBeUndefined();
  });

  it('rejects an out mark that is not after the in mark', () => {
    expect(failCode(docWithMedia(), [{ op: 'set_marks', in: rt(5, 1), out: rt(5, 1) }])).toBe('marks.inverted');
    expect(failCode(docWithMedia(), [{ op: 'set_marks', in: rt(5, 1), out: rt(1, 1) }])).toBe('marks.inverted');
  });
});

describe('three-point editing', () => {
  it('insert_edit ripples the track right and splits what straddles the point', () => {
    const { doc, track } = setupTimeline();
    const marked = mustApply(doc, [{ op: 'set_marks', in: rt(10, 1), out: rt(14, 1) }]);
    const out = mustApply(marked.doc, [{ op: 'insert_edit', track, media: 'm_b', in: rt(5, 1) }]);

    const clips = activeSequence(out.doc).tracks
      .find((t) => t.id === track)!
      .clips.map((id) => out.doc.clips[id]!)
      .sort((a, b) => toSeconds(a.start) - toSeconds(b.start))
      .map((c) => [toSeconds(c.start), toSeconds(c.dur)]);
    // 0–10 head, the inserted 10–14, the split tail 14–24, then the old 24–54.
    expect(clips).toEqual([
      [0, 10],
      [10, 4],
      [14, 10],
      [24, 30],
    ]);
    expect(validateDocument(out.doc).ok).toBe(true);
  });

  it('insert_edit with no out mark uses the whole remaining source', () => {
    const { doc, track } = setupTimeline();
    const marked = mustApply(doc, [{ op: 'set_marks', in: rt(50, 1) }]);
    const out = mustApply(marked.doc, [{ op: 'insert_edit', track, media: 'm_b', in: rt(20, 1) }]);
    const created = out.doc.clips[out.results[0]!.created.at(-1)!]!;
    expect(toSeconds(created.dur)).toBe(40);
    expect(toSeconds(created.in)).toBe(20);
  });

  it('overwrite_edit consumes the target range without moving anything else', () => {
    const { doc, track } = setupTimeline();
    const marked = mustApply(doc, [{ op: 'set_marks', in: rt(15, 1), out: rt(25, 1) }]);
    const out = mustApply(marked.doc, [{ op: 'overwrite_edit', track, media: 'm_b' }]);

    const clips = activeSequence(out.doc).tracks
      .find((t) => t.id === track)!
      .clips.map((id) => out.doc.clips[id]!)
      .sort((a, b) => toSeconds(a.start) - toSeconds(b.start));
    expect(clips.map((c) => [toSeconds(c.start), toSeconds(c.dur)])).toEqual([
      [0, 15],
      [15, 10],
      [25, 25],
    ]);
    // The clip after the range keeps its source sync: it lost its first 5s.
    expect(toSeconds(clips[2]!.in)).toBe(5);
    expect(validateDocument(out.doc).ok).toBe(true);
  });

  it('overwrite_edit punches a hole in the middle of one long clip', () => {
    const base = docWithMedia();
    const r1 = mustApply(base, [{ op: 'add_track', kind: 'video' }]);
    const track = r1.results[0]!.created[0]!;
    const r2 = mustApply(r1.doc, [
      { op: 'add_clip', track, media: 'm_a', start: rt(0, 1), in: rt(0, 1), dur: rt(30, 1) },
      { op: 'set_marks', in: rt(10, 1), out: rt(12, 1) },
    ]);
    const out = mustApply(r2.doc, [{ op: 'overwrite_edit', track, media: 'm_b' }]);
    const clips = activeSequence(out.doc).tracks
      .find((t) => t.id === track)!
      .clips.map((id) => out.doc.clips[id]!)
      .sort((a, b) => toSeconds(a.start) - toSeconds(b.start));
    expect(clips.map((c) => [toSeconds(c.start), toSeconds(c.dur)])).toEqual([
      [0, 10],
      [10, 2],
      [12, 18],
    ]);
    expect(toSeconds(clips[2]!.in)).toBe(12);
  });

  it('reports the coded reasons an edit cannot happen', () => {
    const { doc, track, audioTrack } = setupTimeline();
    expect(failCode(doc, [{ op: 'insert_edit', track, media: 'm_b' }])).toBe('edit.no_marks');

    const marked = mustApply(doc, [{ op: 'set_marks', in: rt(0, 1), out: rt(10, 1) }]).doc;
    expect(failCode(marked, [{ op: 'insert_edit', track, media: 'm_nope' }])).toBe('ref.missing_media');
    expect(failCode(marked, [{ op: 'overwrite_edit', track, media: 'm_s' }])).toBe('edit.kind_mismatch');
    expect(failCode(marked, [{ op: 'insert_edit', track: audioTrack, media: 'm_b' }])).toBe('edit.kind_mismatch');
    expect(failCode(marked, [{ op: 'insert_edit', track, media: 'm_b', in: rt(55, 1) }])).toBe('edit.past_media_end');

    const locked = mustApply(marked, [{ op: 'set_track_props', track, locked: true }]).doc;
    expect(failCode(locked, [{ op: 'insert_edit', track, media: 'm_b' }])).toBe('track.locked');
  });
});

describe('track lock and mute', () => {
  it('set_track_props writes real document state', () => {
    const { doc, track } = setupTimeline();
    const out = mustApply(doc, [{ op: 'set_track_props', track, muted: true, locked: true }]);
    const t = activeSequence(out.doc).tracks.find((x) => x.id === track)!;
    expect(t.muted).toBe(true);
    expect(t.locked).toBe(true);
    expect(summarizeTimeline(out.doc).tracks[0]).toMatchObject({ muted: true, locked: true });
  });

  it('unlocking is never blocked by the lock', () => {
    const { doc, track } = setupTimeline();
    const locked = mustApply(doc, [{ op: 'set_track_props', track, locked: true }]).doc;
    const out = mustApply(locked, [{ op: 'set_track_props', track, locked: false }]);
    expect(activeSequence(out.doc).tracks.find((x) => x.id === track)!.locked).toBe(false);
  });

  it('a locked track rejects every op that would change its clips', () => {
    const { doc, track, c1, c2 } = setupTimeline();
    const withFx = mustApply(doc, [
      { op: 'add_effect', clip: c1, type: 'color.basic', params: { exposure: 0 } },
      // Give the incoming clip an in-handle so the crossfade is legal.
      { op: 'slip_clip', clip: c2, delta: rt(5, 1) },
      { op: 'add_transition', fromClip: c1, kind: 'crossfade', dur: rt(1, 1) },
    ]);
    const fx = withFx.results[0]!.created[0]!;
    const transition = withFx.results[2]!.created[0]!;
    const locked = mustApply(withFx.doc, [{ op: 'set_track_props', track, locked: true }]).doc;

    const blocked: EditOp[] = [
      { op: 'add_clip', track, media: 'm_b', start: rt(100, 1), dur: rt(5, 1) },
      { op: 'move_clip', clip: c1, start: rt(60, 1) },
      { op: 'trim_clip', clip: c1, edge: 'out', to: rt(15, 1) },
      { op: 'split_clip', clip: c1, at: rt(10, 1) },
      { op: 'delete_clip', clip: c1 },
      { op: 'set_clip_props', clip: c1, volume: 0.5 },
      { op: 'slip_clip', clip: c1, delta: rt(1, 1) },
      { op: 'slide_clip', clip: c2, delta: rt(1, 1) },
      { op: 'ramp_speed', clip: c1, segments: [{ speed: rt(2, 1), dur: rt(5, 1) }] },
      { op: 'add_effect', clip: c1, type: 'color.basic', params: {} },
      { op: 'set_effect_params', effect: fx, params: { exposure: 1 } },
      { op: 'remove_effect', effect: fx },
      { op: 'set_transition', transition, dur: rt(2, 1) },
      { op: 'remove_transition', transition },
      { op: 'add_text_clip', track, start: rt(70, 1), text: 'hi' },
    ];
    for (const op of blocked) {
      expect([op.op, failCode(locked, [op])]).toEqual([op.op, 'track.locked']);
    }
  });

  it('a lock on one track does not block edits on another', () => {
    const { doc, track, audioTrack } = setupTimeline();
    const locked = mustApply(doc, [{ op: 'set_track_props', track, locked: true }]).doc;
    expect(mustApply(locked, [{ op: 'add_clip', track: audioTrack, media: 'm_s', start: rt(0, 1), dur: rt(5, 1) }]).ok).toBe(
      true,
    );
  });

  it('markers and marks are sequence state — a locked track does not gate them', () => {
    const { doc, track } = setupTimeline();
    const locked = mustApply(doc, [{ op: 'set_track_props', track, locked: true }]).doc;
    expect(mustApply(locked, [{ op: 'add_marker', time: rt(1, 1) }, { op: 'set_marks', in: rt(1, 1) }]).ok).toBe(true);
  });
});
