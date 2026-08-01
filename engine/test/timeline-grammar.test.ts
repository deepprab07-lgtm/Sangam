/**
 * Track targeting, solo, clip markers and linked A/V — the second Doc 01
 * §4.12 wave. Everything goes through applyEdits, i.e. the validated path the
 * UI and Claude share, and the rendering-side rules are asserted on the pure
 * helpers the five renderer track walks call.
 */

import { describe, expect, it } from 'vitest';
import { activeSequence, emptyDocument, rt, toSeconds, validateDocument, type SangamDocument } from '@sangam/formats';
import { applyEdits, type ApplyResult, type EditOp } from '../src/ops.js';
import { summarizeTimeline, trackAudible, trackVisible } from '../src/timeline.js';

function docWithMedia(): SangamDocument {
  const doc = emptyDocument('proj_t', 'T', { width: 1920, height: 1080, fps: rt(30, 1), sampleRate: 48000 });
  doc.media['m_a'] = { id: 'm_a', path: 'a.mp4', kind: 'video', dur: rt(120, 1), hasAudio: true };
  doc.media['m_b'] = { id: 'm_b', path: 'b.mp4', kind: 'video', dur: rt(60, 1), hasAudio: true };
  doc.media['m_s'] = { id: 'm_s', path: 's.wav', kind: 'audio', dur: rt(120, 1), hasAudio: true };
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

const startOf = (doc: SangamDocument, id: string): number => toSeconds(doc.clips[id]!.start);
const durOf = (doc: SangamDocument, id: string): number => toSeconds(doc.clips[id]!.dur);

/**
 * V1: picture 0–10s and 10–20s. A1: music 0–20s. The classic sync problem —
 * anything that ripples V1 and not A1 puts the music against the wrong shot.
 */
function setup(): {
  doc: SangamDocument;
  v1: string;
  a1: string;
  c1: string;
  c2: string;
  music: string;
} {
  const base = docWithMedia();
  const tracks = mustApply(base, [
    { op: 'add_track', kind: 'video' },
    { op: 'add_track', kind: 'audio' },
  ]);
  const v1 = tracks.results[0]!.created[0]!;
  const a1 = tracks.results[1]!.created[0]!;
  const clips = mustApply(tracks.doc, [
    { op: 'add_clip', track: v1, media: 'm_a', start: rt(0, 1), in: rt(0, 1), dur: rt(10, 1) },
    { op: 'add_clip', track: v1, media: 'm_b', start: rt(10, 1), in: rt(0, 1), dur: rt(10, 1) },
    { op: 'add_clip', track: a1, media: 'm_s', start: rt(0, 1), in: rt(0, 1), dur: rt(20, 1) },
  ]);
  return {
    doc: clips.doc,
    v1,
    a1,
    c1: clips.results[0]!.created[0]!,
    c2: clips.results[1]!.created[0]!,
    music: clips.results[2]!.created[0]!,
  };
}

describe('track targeting', () => {
  it('is off by default, and an insert then touches only its own track (unchanged behaviour)', () => {
    const { doc, v1, a1, music } = setup();
    const out = mustApply(doc, [
      { op: 'set_marks', in: rt(5, 1) },
      { op: 'insert_edit', track: v1, media: 'm_b', dur: rt(4, 1) },
    ]);
    expect(activeSequence(out.doc).tracks.find((t) => t.id === v1)!.clips.length).toBe(4); // 2 + split tail + insert
    expect(startOf(out.doc, music)).toBe(0);
    expect(durOf(out.doc, music)).toBe(20);
    expect(activeSequence(out.doc).tracks.find((t) => t.id === a1)!.clips.length).toBe(1);
  });

  it('an insert ripples every TARGETED track, splitting what straddles the point', () => {
    const { doc, v1, a1, music } = setup();
    const out = mustApply(doc, [
      { op: 'set_track_props', track: a1, targeted: true },
      { op: 'set_marks', in: rt(5, 1) },
      { op: 'insert_edit', track: v1, media: 'm_b', dur: rt(4, 1) },
    ]);
    // The music was cut at 5s and its tail pushed to 9s: sound still lines up
    // with the picture it was cut against.
    const audio = activeSequence(out.doc).tracks.find((t) => t.id === a1)!;
    expect(audio.clips.length).toBe(2);
    const [head, tail] = audio.clips.map((cid) => out.doc.clips[cid]!);
    expect(toSeconds(head!.start)).toBe(0);
    expect(toSeconds(head!.dur)).toBe(5);
    expect(toSeconds(tail!.start)).toBe(9);
    // The tail keeps source sync: it reads the music from 5s in.
    expect(toSeconds(tail!.in)).toBe(5);
    expect(startOf(out.doc, music)).toBe(0);
    expect(validateDocument(out.doc).ok).toBe(true);
  });

  it('a ripple delete takes the SAME RANGE out of the targeted tracks, not just a shift', () => {
    const { doc, v1, a1, c1 } = setup();
    const out = mustApply(doc, [
      { op: 'set_track_props', track: a1, targeted: true },
      { op: 'delete_clip', clip: c1, ripple: true },
    ]);
    // V1 lost its first shot; A1 lost the same ten seconds of music and the
    // rest slid back to zero, so bar 11 of the song still lands on shot 2.
    const audio = activeSequence(out.doc).tracks.find((t) => t.id === a1)!;
    expect(audio.clips.length).toBe(1);
    const remaining = out.doc.clips[audio.clips[0]!]!;
    expect(toSeconds(remaining.start)).toBe(0);
    expect(toSeconds(remaining.dur)).toBe(10);
    // Source sync kept: it plays the music from 10s in.
    expect(toSeconds(remaining.in)).toBe(10);
    expect(activeSequence(out.doc).tracks.find((t) => t.id === v1)!.clips.length).toBe(1);
    expect(validateDocument(out.doc).ok).toBe(true);
  });

  it('a shift alone would stack a targeted track on itself — it does not', () => {
    const { doc, a1, c1, music } = setup();
    const out = mustApply(doc, [
      { op: 'set_track_props', track: a1, targeted: true },
      { op: 'split_clip', clip: music, at: rt(10, 1) },
      { op: 'delete_clip', clip: c1, ripple: true },
    ]);
    // The music head sat exactly under the deleted shot: it goes with it.
    expect(out.doc.clips[music]).toBeUndefined();
    const audio = activeSequence(out.doc).tracks.find((t) => t.id === a1)!;
    expect(audio.clips.length).toBe(1);
    expect(toSeconds(out.doc.clips[audio.clips[0]!]!.start)).toBe(0);
    expect(validateDocument(out.doc).ok).toBe(true);
  });

  it('a ripple trim carries the targeted tracks with it, both ways', () => {
    const { doc, v1, a1, c1, music } = setup();
    // Shortening: the two seconds the picture gave up come out of the music too.
    const shorter = mustApply(doc, [
      { op: 'set_track_props', track: a1, targeted: true },
      { op: 'trim_clip', clip: c1, edge: 'out', to: rt(8, 1), ripple: true },
    ]);
    // The music is 18s long now, in two pieces: the range came OUT of it and
    // the far side slid back. (Rejoining the halves is a merge the engine
    // does not do — the cut is honest, and nothing is lost or out of sync.)
    const head = shorter.doc.clips[music]!;
    const tail = activeSequence(shorter.doc).tracks
      .find((t) => t.id === a1)!
      .clips.map((cid) => shorter.doc.clips[cid]!)
      .sort((a, b) => toSeconds(a.start) - toSeconds(b.start))[1]!;
    expect(toSeconds(head.dur)).toBe(8);
    expect(toSeconds(tail.start)).toBe(8);
    expect(toSeconds(tail.in)).toBe(10);
    expect(toSeconds(head.dur) + toSeconds(tail.dur)).toBe(18);
    expect(toSeconds(shorter.doc.clips[activeSequence(shorter.doc).tracks.find((t) => t.id === v1)!.clips[1]!]!.start)).toBe(8);

    // Lengthening: the music is cut at the old edit point and its tail slides
    // right, so the second half still starts on the second shot.
    const longer = mustApply(shorter.doc, [{ op: 'trim_clip', clip: c1, edge: 'out', to: rt(10, 1), ripple: true }]);
    const audio = activeSequence(longer.doc).tracks.find((t) => t.id === a1)!;
    expect(audio.clips.length).toBe(2);
    const parts = audio.clips
      .map((cid) => longer.doc.clips[cid]!)
      .sort((a, b) => toSeconds(a.start) - toSeconds(b.start));
    expect(parts.map((c) => toSeconds(c.start))).toEqual([0, 10]);
    expect(toSeconds(parts[1]!.in)).toBe(10);
  });

  it('a targeted but LOCKED track does not ripple, and says so instead of failing', () => {
    const { doc, v1, a1, c1, music } = setup();
    const out = mustApply(doc, [
      { op: 'set_track_props', track: a1, targeted: true },
      { op: 'split_clip', clip: music, at: rt(10, 1) },
      { op: 'set_track_props', track: a1, locked: true },
      { op: 'delete_clip', clip: c1, ripple: true },
    ]);
    const warnings = out.results.at(-1)!.warnings.join(' ');
    expect(warnings).toContain('targeted but locked');
    expect(warnings).toContain('out of sync');
    // Nothing on the locked track moved.
    const audio = activeSequence(out.doc).tracks.find((t) => t.id === a1)!;
    expect(audio.clips.map((cid) => toSeconds(out.doc.clips[cid]!.start)).sort()).toEqual([0, 10]);
  });

  it('survives a round trip and shows up in the summary', () => {
    const { doc, a1 } = setup();
    const out = mustApply(doc, [{ op: 'set_track_props', track: a1, targeted: true }]);
    expect(validateDocument(out.doc).ok).toBe(true);
    const reloaded = JSON.parse(JSON.stringify(out.doc)) as SangamDocument;
    expect(activeSequence(reloaded).tracks.find((t) => t.id === a1)!.targeted).toBe(true);
    expect(summarizeTimeline(reloaded).tracks.find((t) => t.id === a1)!.targeted).toBe(true);
    // Untargeting deletes the flag rather than writing a default.
    const off = mustApply(out.doc, [{ op: 'set_track_props', track: a1, targeted: false }]);
    expect('targeted' in activeSequence(off.doc).tracks.find((t) => t.id === a1)!).toBe(false);
  });
});

describe('solo', () => {
  it('hides the other VIDEO tracks and never touches their mute flags', () => {
    const { doc, v1 } = setup();
    const withV2 = mustApply(doc, [{ op: 'add_track', kind: 'video' }]);
    const v2 = withV2.results[0]!.created[0]!;
    // The user muted V1 by hand BEFORE soloing V2 — the classic bug is a solo
    // implemented by muting everything else, which then un-mutes this on exit.
    const out = mustApply(withV2.doc, [
      { op: 'set_track_props', track: v1, muted: true },
      { op: 'set_track_props', track: v2, solo: true },
    ]);
    const trackV1 = activeSequence(out.doc).tracks.find((t) => t.id === v1)!;
    const trackV2 = activeSequence(out.doc).tracks.find((t) => t.id === v2)!;
    expect(trackV1.muted).toBe(true);
    expect(trackVisible(activeSequence(out.doc), trackV1)).toBe(false);
    expect(trackVisible(activeSequence(out.doc), trackV2)).toBe(true);

    const unsoloed = mustApply(out.doc, [{ op: 'set_track_props', track: v2, solo: false }]);
    // Un-soloing restores exactly the state the user set: V1 still muted.
    expect(activeSequence(unsoloed.doc).tracks.find((t) => t.id === v1)!.muted).toBe(true);
    expect(trackVisible(activeSequence(unsoloed.doc), activeSequence(unsoloed.doc).tracks.find((t) => t.id === v2)!)).toBe(true);
  });

  it('mute wins over solo on the same track', () => {
    const { doc, v1 } = setup();
    const out = mustApply(doc, [{ op: 'set_track_props', track: v1, muted: true, solo: true }]);
    const track = activeSequence(out.doc).tracks.find((t) => t.id === v1)!;
    expect(trackVisible(activeSequence(out.doc), track)).toBe(false);
    expect(trackAudible(activeSequence(out.doc), track)).toBe(false);
  });

  it('soloing an audio track silences video-track audio but never blacks out the picture', () => {
    const { doc, v1, a1 } = setup();
    const out = mustApply(doc, [{ op: 'set_track_props', track: a1, solo: true }]);
    const video = activeSequence(out.doc).tracks.find((t) => t.id === v1)!;
    const audio = activeSequence(out.doc).tracks.find((t) => t.id === a1)!;
    expect(trackAudible(activeSequence(out.doc), video)).toBe(false);
    expect(trackAudible(activeSequence(out.doc), audio)).toBe(true);
    // "Solo the music" must not blank the programme.
    expect(trackVisible(activeSequence(out.doc), video)).toBe(true);
  });

  it('a soloed VIDEO track also owns the mix (isolate the layer, hear the layer)', () => {
    const { doc, v1, a1 } = setup();
    const out = mustApply(doc, [{ op: 'set_track_props', track: v1, solo: true }]);
    expect(trackAudible(activeSequence(out.doc), activeSequence(out.doc).tracks.find((t) => t.id === a1)!)).toBe(false);
    expect(trackAudible(activeSequence(out.doc), activeSequence(out.doc).tracks.find((t) => t.id === v1)!)).toBe(true);
  });

  it('a document with no solo flag anywhere behaves exactly as before', () => {
    const { doc } = setup();
    for (const track of activeSequence(doc).tracks) {
      expect(trackVisible(activeSequence(doc), track)).toBe(true);
      expect(trackAudible(activeSequence(doc), track)).toBe(true);
    }
  });
});

describe('clip markers', () => {
  it('stores clip-relative time and survives a ripple upstream', () => {
    const { doc, v1, c2 } = setup();
    const added = mustApply(doc, [
      { op: 'add_marker', clip: c2, time: rt(3, 1), name: 'Punch in', color: 'orange' },
    ]);
    const id = added.results[0]!.created[0]!;
    expect(added.doc.markers![id]!.clip).toBe(c2);
    expect(toSeconds(added.doc.markers![id]!.time)).toBe(3);

    // Insert 4s before it: the clip slides right, the marker does not move in
    // the document and lands 4s later in the sequence — still on its frame.
    const before = summarizeTimeline(added.doc).markers!.find((m) => m.id === id)!;
    expect(before.sequenceSeconds).toBe(13);
    const rippled = mustApply(added.doc, [
      { op: 'set_marks', in: rt(5, 1) },
      { op: 'insert_edit', track: v1, media: 'm_b', dur: rt(4, 1) },
    ]);
    expect(toSeconds(rippled.doc.markers![id]!.time)).toBe(3);
    const after = summarizeTimeline(rippled.doc).markers!.find((m) => m.id === id)!;
    expect(after.sequenceSeconds).toBe(17);
  });

  it('scopes the one-per-instant rule to the clip, not the sequence', () => {
    const { doc, c1, c2 } = setup();
    // Same relative time on two clips is two different instants: legal.
    const out = mustApply(doc, [
      { op: 'add_marker', clip: c1, time: rt(2, 1), name: 'A' },
      { op: 'add_marker', clip: c2, time: rt(2, 1), name: 'B' },
      { op: 'add_marker', time: rt(2, 1), name: 'Sequence' },
    ]);
    expect(Object.keys(out.doc.markers!).length).toBe(3);
    expect(validateDocument(out.doc).ok).toBe(true);
    // The same clip twice is not.
    expect(failCode(out.doc, [{ op: 'add_marker', clip: c1, time: rt(2, 1), name: 'again' }])).toBe(
      'marker.duplicate_time',
    );
  });

  it('refuses to pin a marker to a clip that does not exist', () => {
    const { doc } = setup();
    expect(failCode(doc, [{ op: 'add_marker', clip: 'c_nope', time: rt(1, 1) }])).toBe('ref.missing_clip');
  });

  it('follows the footage through a head trim and a slip, dropping what is cut away', () => {
    const { doc, c2 } = setup();
    const added = mustApply(doc, [
      { op: 'add_marker', clip: c2, time: rt(1, 1), name: 'early' },
      { op: 'add_marker', clip: c2, time: rt(5, 1), name: 'late' },
    ]);
    const [early, late] = added.results.map((r) => r.created[0]!);
    // Trim 2s off the head: 'late' is now 2s from the new start, 'early' is gone.
    const trimmed = mustApply(added.doc, [{ op: 'trim_clip', clip: c2, edge: 'in', to: rt(12, 1) }]);
    expect(trimmed.doc.markers![early!]).toBeUndefined();
    expect(toSeconds(trimmed.doc.markers![late!]!.time)).toBe(3);
    expect(trimmed.results[0]!.warnings.join(' ')).toContain('clip marker');

    // Slip the source 1s later: the footage moved under the clip, so does the note.
    const slipped = mustApply(trimmed.doc, [{ op: 'slip_clip', clip: c2, delta: rt(1, 1) }]);
    expect(toSeconds(slipped.doc.markers![late!]!.time)).toBe(2);
  });

  it('moves to the tail when its clip is razored, and dies with its clip', () => {
    const { doc, c1 } = setup();
    const added = mustApply(doc, [
      { op: 'add_marker', clip: c1, time: rt(2, 1), name: 'head note' },
      { op: 'add_marker', clip: c1, time: rt(8, 1), name: 'tail note' },
    ]);
    const [head, tail] = added.results.map((r) => r.created[0]!);
    const split = mustApply(added.doc, [{ op: 'split_clip', clip: c1, at: rt(5, 1) }]);
    const tailClip = split.results[0]!.created[0]!;
    expect(split.doc.markers![head!]!.clip).toBe(c1);
    expect(split.doc.markers![tail!]!.clip).toBe(tailClip);
    expect(toSeconds(split.doc.markers![tail!]!.time)).toBe(3);
    expect(validateDocument(split.doc).ok).toBe(true);

    const deleted = mustApply(split.doc, [{ op: 'delete_clip', clip: tailClip }]);
    expect(deleted.doc.markers![tail!]).toBeUndefined();
    expect(deleted.doc.markers![head!]).toBeDefined();
  });

  it('sweeps clip markers whose clip an overwrite consumed', () => {
    const { doc, v1, c1 } = setup();
    const added = mustApply(doc, [{ op: 'add_marker', clip: c1, time: rt(2, 1), name: 'note' }]);
    const id = added.results[0]!.created[0]!;
    const out = mustApply(added.doc, [
      { op: 'set_marks', in: rt(0, 1), out: rt(10, 1) },
      { op: 'overwrite_edit', track: v1, media: 'm_b', dur: rt(10, 1) },
    ]);
    expect(out.doc.markers![id]).toBeUndefined();
    expect(out.results.at(-1)!.warnings.join(' ')).toContain('clip marker');
    expect(validateDocument(out.doc).ok).toBe(true);
  });
});

describe('linked A/V', () => {
  /** Picture on V1 0–10s with its sound on A1 0–10s, linked. */
  function linkedPair(): { doc: SangamDocument; v1: string; a1: string; pic: string; snd: string } {
    const base = docWithMedia();
    const tracks = mustApply(base, [
      { op: 'add_track', kind: 'video' },
      { op: 'add_track', kind: 'audio' },
    ]);
    const v1 = tracks.results[0]!.created[0]!;
    const a1 = tracks.results[1]!.created[0]!;
    const clips = mustApply(tracks.doc, [
      { op: 'add_clip', track: v1, media: 'm_a', start: rt(2, 1), in: rt(0, 1), dur: rt(10, 1) },
      { op: 'add_clip', track: a1, media: 'm_s', start: rt(2, 1), in: rt(0, 1), dur: rt(10, 1) },
    ]);
    const pic = clips.results[0]!.created[0]!;
    const snd = clips.results[1]!.created[0]!;
    const linked = mustApply(clips.doc, [{ op: 'link_clips', clips: [pic, snd] }]);
    return { doc: linked.doc, v1, a1, pic, snd };
  }

  it('links two clips into one group with a stable id', () => {
    const { doc, pic, snd } = linkedPair();
    const group = doc.clips[pic]!.link!;
    expect(group.startsWith('lk_')).toBe(true);
    expect(doc.clips[snd]!.link).toBe(group);
    expect(validateDocument(doc).ok).toBe(true);
    expect(summarizeTimeline(doc).tracks.flatMap((t) => t.clips).every((c) => c.link === group)).toBe(true);
  });

  it('refuses a group of one', () => {
    const { doc, pic } = linkedPair();
    expect(failCode(doc, [{ op: 'link_clips', clips: [pic] }])).toBe('link.too_few');
  });

  it('moves, trims and deletes as one unit', () => {
    const { doc, pic, snd } = linkedPair();
    const moved = mustApply(doc, [{ op: 'move_clip', clip: pic, start: rt(6, 1) }]);
    expect(startOf(moved.doc, snd)).toBe(6);

    const trimmed = mustApply(moved.doc, [{ op: 'trim_clip', clip: pic, edge: 'out', to: rt(12, 1) }]);
    expect(durOf(trimmed.doc, snd)).toBe(6);
    expect(durOf(trimmed.doc, pic)).toBe(6);

    const deleted = mustApply(trimmed.doc, [{ op: 'delete_clip', clip: pic }]);
    expect(deleted.doc.clips[snd]).toBeUndefined();
  });

  it('`unlinked: true` is the Alt-drag escape hatch (one clip only)', () => {
    const { doc, pic, snd } = linkedPair();
    const moved = mustApply(doc, [{ op: 'move_clip', clip: pic, start: rt(6, 1), unlinked: true }]);
    expect(startOf(moved.doc, pic)).toBe(6);
    expect(startOf(moved.doc, snd)).toBe(2);
    // The group is intact — the override is per gesture, not a break.
    expect(moved.doc.clips[pic]!.link).toBe(moved.doc.clips[snd]!.link);
  });

  it('unlink_clips breaks the link for good', () => {
    const { doc, pic, snd } = linkedPair();
    const out = mustApply(doc, [{ op: 'unlink_clips', clips: [pic, snd] }]);
    expect(out.doc.clips[pic]!.link).toBeUndefined();
    expect(out.doc.clips[snd]!.link).toBeUndefined();
    const moved = mustApply(out.doc, [{ op: 'move_clip', clip: pic, start: rt(6, 1) }]);
    expect(startOf(moved.doc, snd)).toBe(2);
  });

  it('a split makes TWO pairs, not one group of four', () => {
    const { doc, pic, snd } = linkedPair();
    const out = mustApply(doc, [{ op: 'split_clip', clip: pic, at: rt(7, 1) }]);
    const picTail = out.results[0]!.created[0]!;
    const sndTail = out.results[0]!.created[1]!;
    expect(out.doc.clips[picTail]!.link).toBe(out.doc.clips[sndTail]!.link);
    expect(out.doc.clips[picTail]!.link).not.toBe(out.doc.clips[pic]!.link);
    expect(out.doc.clips[pic]!.link).toBe(out.doc.clips[snd]!.link);
    // And moving one head still drags only its own partner.
    const moved = mustApply(out.doc, [{ op: 'move_clip', clip: pic, start: rt(0, 1) }]);
    expect(startOf(moved.doc, snd)).toBe(0);
    expect(startOf(moved.doc, picTail)).toBe(7);
  });

  it('sweeps a group left with one member (the partner was deleted alone)', () => {
    const { doc, pic, snd } = linkedPair();
    const out = mustApply(doc, [{ op: 'delete_clip', clip: snd, unlinked: true }]);
    expect(out.doc.clips[pic]!.link).toBeUndefined();
    expect(validateDocument(out.doc).ok).toBe(true);
  });

  it('a locked partner blocks the whole gesture rather than desyncing quietly', () => {
    const { doc, a1, pic } = linkedPair();
    const locked = mustApply(doc, [{ op: 'set_track_props', track: a1, locked: true }]);
    expect(failCode(locked.doc, [{ op: 'move_clip', clip: pic, start: rt(6, 1) }])).toBe('track.locked');
  });
});

describe('older documents', () => {
  it('load and behave identically without any of the new fields', () => {
    const { doc } = setup();
    const json = JSON.stringify(doc);
    expect(json).not.toContain('"solo"');
    expect(json).not.toContain('"targeted"');
    expect(json).not.toContain('"link"');
    expect(json).not.toContain('"clip":"c_');
    expect(validateDocument(JSON.parse(json)).ok).toBe(true);
  });
});
