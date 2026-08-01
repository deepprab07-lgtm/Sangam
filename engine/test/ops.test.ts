import { describe, expect, it } from 'vitest';
import { activeSequence, emptyDocument, rt, toSeconds, type SangamDocument } from '@sangam/formats';
import { applyEdits, type ApplyResult } from '../src/ops.js';
import { ProjectStore } from '../src/store.js';
import { sequenceDuration, summarizeTimeline } from '../src/timeline.js';

function docWithMedia(options: { autoConform?: boolean } = {}): SangamDocument {
  const doc = emptyDocument(
    'proj_t',
    'T',
    { width: 1080, height: 1920, fps: rt(30, 1), sampleRate: 48000 },
    options,
  );
  doc.media['m_a'] = { id: 'm_a', path: 'a.mp4', kind: 'video', dur: rt(120, 1), hasAudio: true };
  doc.media['m_b'] = { id: 'm_b', path: 'b.mp4', kind: 'video', dur: rt(60, 1), hasAudio: true };
  return doc;
}

function mustApply(doc: SangamDocument, ops: Parameters<typeof applyEdits>[1]): ApplyResult {
  const out = applyEdits(doc, ops);
  if (!out.ok) throw new Error(`apply failed: ${JSON.stringify(out.issues)}`);
  return out;
}

function setupTimeline(): { doc: SangamDocument; track: string; c1: string; c2: string } {
  const base = docWithMedia();
  const r1 = mustApply(base, [{ op: 'add_track', kind: 'video' }]);
  const track = r1.results[0]!.created[0]!;
  const r2 = mustApply(r1.doc, [
    { op: 'add_clip', track, media: 'm_a', start: rt(0, 1), in: rt(10, 1), dur: rt(20, 1) },
    { op: 'add_clip', track, media: 'm_b', start: rt(20, 1), dur: rt(30, 1) },
  ]);
  return {
    doc: r2.doc,
    track,
    c1: r2.results[0]!.created[0]!,
    c2: r2.results[1]!.created[0]!,
  };
}

describe('applyEdits', () => {
  it('adds tracks and clips, and orders video before audio', () => {
    const base = docWithMedia();
    const out = mustApply(base, [
      { op: 'add_track', kind: 'video' },
      { op: 'add_track', kind: 'audio' },
      { op: 'add_track', kind: 'video' },
    ]);
    expect(activeSequence(out.doc).tracks.map((t) => t.kind)).toEqual(['video', 'video', 'audio']);
    expect(activeSequence(out.doc).tracks.map((t) => t.name)).toEqual(['V1', 'V2', 'A1']);
    // Input untouched (transactional copy).
    expect(activeSequence(base).tracks).toHaveLength(0);
  });

  it('rejects overlapping placement with a machine-readable issue', () => {
    const { doc, track } = setupTimeline();
    const out = applyEdits(doc, [
      { op: 'add_clip', track, media: 'm_a', start: rt(10, 1), dur: rt(5, 1) },
    ]);
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.failedOpIndex).toBe(0);
      expect(out.issues[0]?.code).toBe('track.overlap');
    }
  });

  it('rejects the whole batch when a later op fails', () => {
    const { doc, track, c1 } = setupTimeline();
    const out = applyEdits(doc, [
      { op: 'delete_clip', clip: c1 },
      { op: 'add_clip', track, media: 'm_ghost', start: rt(100, 1) },
    ]);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.failedOpIndex).toBe(1);
    // Original doc still has c1.
    expect(doc.clips[c1]).toBeDefined();
  });

  it('moves clips and refuses cross-kind moves', () => {
    const { doc, c1 } = setupTimeline();
    const withAudio = mustApply(doc, [{ op: 'add_track', kind: 'audio' }]);
    const audioTrack = withAudio.results[0]!.created[0]!;
    const moved = mustApply(withAudio.doc, [{ op: 'move_clip', clip: c1, start: rt(60, 1) }]);
    expect(toSeconds(moved.doc.clips[c1]!.start)).toBe(60);

    const bad = applyEdits(moved.doc, [
      { op: 'move_clip', clip: c1, start: rt(0, 1), track: audioTrack },
    ]);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.issues[0]?.code).toBe('move.kind_mismatch');
  });

  it('trims the in edge, keeping source alignment', () => {
    const { doc, c1 } = setupTimeline();
    // c1: start 0, dur 20, in 10. Trim head to start at 5s.
    const out = mustApply(doc, [{ op: 'trim_clip', clip: c1, edge: 'in', to: rt(5, 1) }]);
    const clip = out.doc.clips[c1]!;
    expect(toSeconds(clip.start)).toBe(5);
    expect(toSeconds(clip.dur)).toBe(15);
    expect(toSeconds(clip.in)).toBe(15); // moved forward by the same 5s
  });

  it('trims the out edge with ripple shifting later clips', () => {
    const { doc, c1, c2 } = setupTimeline();
    // c1: 0..20, c2: 20..50. Shorten c1 to end at 12s with ripple.
    const out = mustApply(doc, [
      { op: 'trim_clip', clip: c1, edge: 'out', to: rt(12, 1), ripple: true },
    ]);
    expect(toSeconds(out.doc.clips[c1]!.dur)).toBe(12);
    expect(toSeconds(out.doc.clips[c2]!.start)).toBe(12);
  });

  it('refuses trims that read past the media end', () => {
    const { doc, c2 } = setupTimeline();
    // c2 uses full 60s of m_b starting at timeline 20; extending past 80 overruns source.
    const out = applyEdits(doc, [{ op: 'trim_clip', clip: c2, edge: 'out', to: rt(90, 1) }]);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.issues[0]?.code).toBe('trim.past_media_end');
  });

  it('splits a clip into two, preserving source continuity', () => {
    const { doc, c1 } = setupTimeline();
    const out = mustApply(doc, [{ op: 'split_clip', clip: c1, at: rt(8, 1) }]);
    const tail = out.results[0]!.created[0]!;
    const head = out.doc.clips[c1]!;
    const tailClip = out.doc.clips[tail]!;
    expect(toSeconds(head.dur)).toBe(8);
    expect(toSeconds(tailClip.start)).toBe(8);
    expect(toSeconds(tailClip.dur)).toBe(12);
    // Source continuity: tail reads where head stopped.
    expect(toSeconds(tailClip.in)).toBe(18);
  });

  it('ripple-deletes and closes the gap', () => {
    const { doc, c1, c2 } = setupTimeline();
    const out = mustApply(doc, [{ op: 'delete_clip', clip: c1, ripple: true }]);
    expect(out.doc.clips[c1]).toBeUndefined();
    expect(toSeconds(out.doc.clips[c2]!.start)).toBe(0);
  });

  it('splits at speed !== 1 with correct source math', () => {
    const { doc, c1 } = setupTimeline();
    const spedUp = mustApply(doc, [
      { op: 'set_clip_props', clip: c1, speed: rt(2, 1) },
    ]);
    // c1 at 2x: timeline dur 20 covers 40s of source starting at in=10.
    const out = mustApply(spedUp.doc, [{ op: 'split_clip', clip: c1, at: rt(10, 1) }]);
    const tail = out.doc.clips[out.results[0]!.created[0]!]!;
    expect(toSeconds(tail.in)).toBe(30); // 10 + 10 timeline seconds * 2x
  });

  it('adds caption tracks with generated word ids', () => {
    const { doc } = setupTimeline();
    const out = mustApply(doc, [
      {
        op: 'add_caption_track',
        style: 'karaoke_fill',
        lang: 'hi-Latn',
        items: [
          { text: 'kya', start: rt(0, 1), dur: rt(1, 2), line: 0 },
          { text: 'haal', start: rt(1, 2), dur: rt(1, 2), line: 0 },
          { text: 'hai', start: rt(1, 1), dur: rt(1, 2), line: 0 },
        ],
      },
    ]);
    const cap = activeSequence(out.doc).captionTracks[0]!;
    expect(cap.items).toHaveLength(3);
    expect(cap.items.every((w) => w.id.startsWith('w_'))).toBe(true);
    expect(summarizeTimeline(out.doc).captionTracks[0]?.firstWords).toBe('kya haal hai');
  });
});

describe('effect ops', () => {
  it('updates and removes effects through apply_edits', () => {
    const { doc, c1 } = setupTimeline();
    const added = mustApply(doc, [
      { op: 'add_effect', clip: c1, type: 'color.basic', params: { saturation: -50 } },
    ]);
    const fxId = added.results[0]!.created[0]!;

    const updated = mustApply(added.doc, [
      { op: 'set_effect_params', effect: fxId, params: { saturation: 20, exposure: 1 } },
    ]);
    expect(updated.doc.effects[fxId]!.params).toEqual({ saturation: 20, exposure: 1 });

    const removed = mustApply(updated.doc, [{ op: 'remove_effect', effect: fxId }]);
    expect(removed.doc.effects[fxId]).toBeUndefined();
    expect(removed.doc.clips[c1]!.fx).toEqual([]);
  });

  it('rejects updates to missing effects', () => {
    const { doc } = setupTimeline();
    const out = applyEdits(doc, [{ op: 'set_effect_params', effect: 'fx_ghost', params: {} }]);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.issues[0]?.code).toBe('ref.missing_effect');
  });
});

describe('auto-conform', () => {
  it('first clip on an empty timeline sets the sequence format', () => {
    const base = docWithMedia();
    base.media['m_wide'] = {
      id: 'm_wide', path: 'wide.mp4', kind: 'video', dur: rt(60, 1),
      width: 1920, height: 1080, fps: rt(25, 1), hasAudio: true,
    };
    const r1 = mustApply(base, [{ op: 'add_track', kind: 'video' }]);
    const track = r1.results[0]!.created[0]!;
    // Sequence starts 1080x1920@30; first wide clip conforms it.
    const r2 = mustApply(r1.doc, [
      { op: 'add_clip', track, media: 'm_wide', start: rt(0, 1), dur: rt(10, 1) },
    ]);
    expect(activeSequence(r2.doc).settings.width).toBe(1920);
    expect(activeSequence(r2.doc).settings.height).toBe(1080);
    expect(activeSequence(r2.doc).settings.fps).toEqual({ num: 25, den: 1 });
    expect(r2.results[0]!.warnings.some((w) => w.includes('conformed'))).toBe(true);
    // Second clip does NOT re-conform.
    const r3 = mustApply(r2.doc, [
      { op: 'add_clip', track, media: 'm_a', start: rt(10, 1), dur: rt(10, 1) },
    ]);
    expect(activeSequence(r3.doc).settings.width).toBe(1920);
  });

  /**
   * The wedge case, found by running mcp/scripts/demo-loop.mjs and reading the
   * saved project: create_project asked for 1080x1920 — "a vertical Short" —
   * and importing the 720p source silently made the project 1280x720.
   */
  it('leaves a format the caller NAMED alone', () => {
    const base = docWithMedia({ autoConform: false });
    base.media['m_wide'] = {
      id: 'm_wide', path: 'wide.mp4', kind: 'video', dur: rt(60, 1),
      width: 1920, height: 1080, fps: rt(25, 1), hasAudio: true,
    };
    const r1 = mustApply(base, [{ op: 'add_track', kind: 'video' }]);
    const track = r1.results[0]!.created[0]!;
    const r2 = mustApply(r1.doc, [
      { op: 'add_clip', track, media: 'm_wide', start: rt(0, 1), dur: rt(10, 1) },
    ]);
    expect(activeSequence(r2.doc).settings.width).toBe(1080);
    expect(activeSequence(r2.doc).settings.height).toBe(1920);
    expect(activeSequence(r2.doc).settings.fps).toEqual({ num: 30, den: 1 });
    expect(r2.results[0]!.warnings.some((w) => w.includes('conformed'))).toBe(false);
  });

  it('naming a frame size later also switches conform off', () => {
    const base = docWithMedia();
    base.media['m_wide'] = {
      id: 'm_wide', path: 'wide.mp4', kind: 'video', dur: rt(60, 1),
      width: 1920, height: 1080, fps: rt(25, 1), hasAudio: true,
    };
    const seqId = activeSequence(base).id;
    const r1 = mustApply(base, [
      { op: 'set_sequence_props', sequence: seqId, width: 720, height: 1280 },
      { op: 'add_track', kind: 'video' },
    ]);
    expect(activeSequence(r1.doc).autoConform).toBe(false);
    const track = r1.results[1]!.created[0]!;
    const r2 = mustApply(r1.doc, [
      { op: 'add_clip', track, media: 'm_wide', start: rt(0, 1), dur: rt(10, 1) },
    ]);
    expect(activeSequence(r2.doc).settings.width).toBe(720);
    expect(activeSequence(r2.doc).settings.height).toBe(1280);
  });

  it('renaming a sequence does NOT switch conform off', () => {
    const base = docWithMedia();
    const seqId = activeSequence(base).id;
    const r1 = mustApply(base, [{ op: 'set_sequence_props', sequence: seqId, name: 'Master' }]);
    expect(activeSequence(r1.doc).autoConform).toBeUndefined();
  });
});

describe('slip_clip', () => {
  it('shifts the source window without moving the clip', () => {
    const { doc, c1 } = setupTimeline();
    // c1: start 0, dur 20, in 10.
    const out = mustApply(doc, [{ op: 'slip_clip', clip: c1, delta: rt(5, 1) }]);
    const clip = out.doc.clips[c1]!;
    expect(toSeconds(clip.in)).toBe(15);
    expect(toSeconds(clip.start)).toBe(0);
    expect(toSeconds(clip.dur)).toBe(20);
  });

  it('accounts for speed and rejects out-of-bounds slips', () => {
    const { doc, c1 } = setupTimeline();
    const spedUp = mustApply(doc, [{ op: 'set_clip_props', clip: c1, speed: rt(2, 1) }]);
    // At 2x, timeline delta 5 consumes 10 source seconds: in 10 → 20.
    const out = mustApply(spedUp.doc, [{ op: 'slip_clip', clip: c1, delta: rt(5, 1) }]);
    expect(toSeconds(out.doc.clips[c1]!.in)).toBe(20);

    const tooFar = applyEdits(doc, [{ op: 'slip_clip', clip: c1, delta: rt(-11, 1) }]);
    expect(tooFar.ok).toBe(false);
    if (!tooFar.ok) expect(tooFar.issues[0]?.code).toBe('slip.before_media_start');
  });
});

describe('slide_clip', () => {
  /** A [0,10) in 10 · B [10,20) in 0 · C [20,30) in 20 — all touching, m_a (120s). */
  function threeClips(): { doc: SangamDocument; a: string; b: string; c: string } {
    const base = docWithMedia();
    const r1 = mustApply(base, [{ op: 'add_track', kind: 'video' }]);
    const track = r1.results[0]!.created[0]!;
    const r2 = mustApply(r1.doc, [
      { op: 'add_clip', track, media: 'm_a', start: rt(0, 1), in: rt(10, 1), dur: rt(10, 1) },
      { op: 'add_clip', track, media: 'm_a', start: rt(10, 1), in: rt(0, 1), dur: rt(10, 1) },
      { op: 'add_clip', track, media: 'm_a', start: rt(20, 1), in: rt(20, 1), dur: rt(10, 1) },
    ]);
    return {
      doc: r2.doc,
      a: r2.results[0]!.created[0]!,
      b: r2.results[1]!.created[0]!,
      c: r2.results[2]!.created[0]!,
    };
  }

  it('moves the clip while both touching neighbors\' edges follow (duration unchanged)', () => {
    const { doc, a, b, c } = threeClips();
    const before = toSeconds(sequenceDuration(doc, activeSequence(doc)));
    const out = mustApply(doc, [{ op: 'slide_clip', clip: b, delta: rt(5, 1) }]);
    expect(toSeconds(out.doc.clips[b]!.start)).toBe(15);
    expect(toSeconds(out.doc.clips[b]!.in)).toBe(0); // slid clip's source window untouched
    expect(toSeconds(out.doc.clips[a]!.dur)).toBe(15); // prev out edge extended
    expect(toSeconds(out.doc.clips[c]!.start)).toBe(25); // next in edge follows...
    expect(toSeconds(out.doc.clips[c]!.dur)).toBe(5);
    expect(toSeconds(out.doc.clips[c]!.in)).toBe(25); // ...reading later source
    expect(toSeconds(sequenceDuration(out.doc, activeSequence(out.doc)))).toBe(before);

    const back = mustApply(doc, [{ op: 'slide_clip', clip: b, delta: rt(-5, 1) }]);
    expect(toSeconds(back.doc.clips[a]!.dur)).toBe(5);
    expect(toSeconds(back.doc.clips[c]!.start)).toBe(15);
    expect(toSeconds(back.doc.clips[c]!.dur)).toBe(15);
    expect(toSeconds(back.doc.clips[c]!.in)).toBe(15);
  });

  it('rejects slides that collapse a neighbor or run out of handles', () => {
    const { doc, b, c } = threeClips();
    const tooFarRight = applyEdits(doc, [{ op: 'slide_clip', clip: b, delta: rt(10, 1) }]);
    expect(tooFarRight.ok).toBe(false);
    if (!tooFarRight.ok) expect(tooFarRight.issues[0]?.code).toBe('slide.next_collapsed');

    const tooFarLeft = applyEdits(doc, [{ op: 'slide_clip', clip: b, delta: rt(-10, 1) }]);
    expect(tooFarLeft.ok).toBe(false);
    if (!tooFarLeft.ok) expect(tooFarLeft.issues[0]?.code).toBe('slide.prev_collapsed');

    // Next clip without an in-handle: A [5,15) then B [15,25) reading from 0.
    const base = docWithMedia();
    const r1 = mustApply(base, [{ op: 'add_track', kind: 'video' }]);
    const track = r1.results[0]!.created[0]!;
    const r2 = mustApply(r1.doc, [
      { op: 'add_clip', track, media: 'm_a', start: rt(5, 1), in: rt(10, 1), dur: rt(10, 1) },
      { op: 'add_clip', track, media: 'm_a', start: rt(15, 1), in: rt(0, 1), dur: rt(10, 1) },
    ]);
    const aClip = r2.results[0]!.created[0]!;
    const needsHandle = applyEdits(r2.doc, [{ op: 'slide_clip', clip: aClip, delta: rt(-3, 1) }]);
    expect(needsHandle.ok).toBe(false);
    if (!needsHandle.ok) expect(needsHandle.issues[0]?.code).toBe('slide.no_next_handle');
  });

  it('slides freely when a side has no touching neighbor', () => {
    const base = docWithMedia();
    const r1 = mustApply(base, [{ op: 'add_track', kind: 'video' }]);
    const track = r1.results[0]!.created[0]!;
    const r2 = mustApply(r1.doc, [
      { op: 'add_clip', track, media: 'm_a', start: rt(5, 1), in: rt(10, 1), dur: rt(10, 1) },
    ]);
    const lone = r2.results[0]!.created[0]!;
    const out = mustApply(r2.doc, [{ op: 'slide_clip', clip: lone, delta: rt(-3, 1) }]);
    expect(toSeconds(out.doc.clips[lone]!.start)).toBe(2);
    const past = applyEdits(r2.doc, [{ op: 'slide_clip', clip: lone, delta: rt(-6, 1) }]);
    expect(past.ok).toBe(false);
    if (!past.ok) expect(past.issues[0]?.code).toBe('slide.before_zero');
  });
});

describe('ramp_speed', () => {
  it('splits a clip into continuous-source segments and ripples followers', () => {
    const { doc, c1, c2 } = setupTimeline(); // c1: start 0, dur 20, in 10; c2 starts at 20
    // 100% for 5s, then 50% slow-mo for 10s, then 200% for 2.5s:
    // source consumed = 5*1 + 10*0.5 + 2.5*2 = 15s; timeline 17.5s (was 20 → delta -2.5).
    const out = mustApply(doc, [
      {
        op: 'ramp_speed',
        clip: c1,
        segments: [
          { speed: rt(1, 1), dur: rt(5, 1) },
          { speed: rt(1, 2), dur: rt(10, 1) },
          { speed: rt(2, 1), dur: rt(5, 2) },
        ],
      },
    ]);
    expect(out.results[0]!.created).toHaveLength(2);
    const [s2, s3] = out.results[0]!.created as [string, string];
    const a = out.doc.clips[c1]!;
    const b = out.doc.clips[s2]!;
    const c = out.doc.clips[s3]!;
    expect([toSeconds(a.start), toSeconds(a.dur), toSeconds(a.in), toSeconds(a.speed)]).toEqual([0, 5, 10, 1]);
    expect([toSeconds(b.start), toSeconds(b.dur), toSeconds(b.in), b.speed.num / b.speed.den]).toEqual([5, 10, 15, 0.5]);
    expect([toSeconds(c.start), toSeconds(c.dur), toSeconds(c.in), toSeconds(c.speed)]).toEqual([15, 2.5, 20, 2]);
    // Follower rippled left by 2.5s.
    expect(toSeconds(out.doc.clips[c2]!.start)).toBe(17.5);
  });

  it('ripple: false leaves followers in place (gap opens)', () => {
    const { doc, c1, c2 } = setupTimeline();
    const out = mustApply(doc, [
      {
        op: 'ramp_speed',
        clip: c1,
        ripple: false,
        segments: [{ speed: rt(2, 1), dur: rt(10, 1) }],
      },
    ]);
    expect(toSeconds(out.doc.clips[c1]!.dur)).toBe(10);
    expect(toSeconds(out.doc.clips[c2]!.start)).toBe(20);
  });

  it('rejects ramps that read past the media end and bad segments', () => {
    const { doc, c1 } = setupTimeline(); // c1 in=10, media m_a 120s → 110s of source left
    const tooLong = applyEdits(doc, [
      { op: 'ramp_speed', clip: c1, segments: [{ speed: rt(4, 1), dur: rt(30, 1) }] }, // 120s source
    ]);
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) expect(tooLong.issues[0]?.code).toBe('ramp.past_media_end');

    const badSpeed = applyEdits(doc, [
      { op: 'ramp_speed', clip: c1, segments: [{ speed: rt(0, 1), dur: rt(5, 1) }] },
    ]);
    expect(badSpeed.ok).toBe(false);
    if (!badSpeed.ok) expect(badSpeed.issues[0]?.code).toBe('ramp.bad_speed');

    const empty = applyEdits(doc, [{ op: 'ramp_speed', clip: c1, segments: [] }]);
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.issues[0]?.code).toBe('ramp.no_segments');
  });
});

describe('add_adjustment_clip', () => {
  it('creates a singleton adjustment media and a clip on its own video track', () => {
    const { doc } = setupTimeline();
    // Adjustment layers live on their own (higher) video track, like
    // Premiere — same-track overlap rules still apply to them.
    const t = mustApply(doc, [{ op: 'add_track', kind: 'video' }]);
    const track = t.results[0]!.created[0]!;
    const out = mustApply(t.doc, [
      { op: 'add_adjustment_clip', track, start: rt(2, 1), dur: rt(6, 1) },
      { op: 'add_adjustment_clip', track, start: rt(30, 1) },
    ]);
    // First op creates media + clip; second reuses the media (clip only).
    expect(out.results[0]!.created).toHaveLength(2);
    expect(out.results[1]!.created).toHaveLength(1);
    const adjMedia = Object.values(out.doc.media).filter((m) => m.kind === 'adjustment');
    expect(adjMedia).toHaveLength(1);
    const clipId = out.results[0]!.created[1]!;
    const clip = out.doc.clips[clipId]!;
    expect(toSeconds(clip.start)).toBe(2);
    expect(toSeconds(clip.dur)).toBe(6);
    expect(clip.media).toBe(adjMedia[0]!.id);
    // Default duration on the second layer.
    const clip2 = out.doc.clips[out.results[1]!.created[0]!]!;
    expect(toSeconds(clip2.dur)).toBe(4);
  });

  it('rejects audio tracks', () => {
    const base = docWithMedia();
    const r1 = mustApply(base, [{ op: 'add_track', kind: 'audio' }]);
    const track = r1.results[0]!.created[0]!;
    const out = applyEdits(r1.doc, [{ op: 'add_adjustment_clip', track, start: rt(0, 1) }]);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.issues[0]?.code).toBe('adjustment.not_video_track');
  });
});

describe('blend modes', () => {
  it('sets, clears and validates a clip blend mode', () => {
    const { doc, c1 } = setupTimeline();
    const set = mustApply(doc, [{ op: 'set_clip_props', clip: c1, blend: 'screen' }]);
    expect(set.doc.clips[c1]!.blend).toBe('screen');

    // 'normal' and null both mean "plain overlay" — stored as absent.
    const cleared = mustApply(set.doc, [{ op: 'set_clip_props', clip: c1, blend: 'normal' }]);
    expect(cleared.doc.clips[c1]!.blend).toBeUndefined();
    const nulled = mustApply(set.doc, [{ op: 'set_clip_props', clip: c1, blend: null }]);
    expect(nulled.doc.clips[c1]!.blend).toBeUndefined();

    const bad = applyEdits(doc, [{ op: 'set_clip_props', clip: c1, blend: 'sparkle' as never }]);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.issues[0]?.code).toBe('clip.bad_blend');
  });
});

describe('add_text_clip', () => {
  it('creates the singleton text media, a styled effect and the clip', () => {
    const base = docWithMedia();
    const r1 = mustApply(base, [{ op: 'add_track', kind: 'video' }]);
    const track = r1.results[0]!.created[0]!;
    const out = mustApply(r1.doc, [
      { op: 'add_text_clip', track, start: rt(1, 1), text: 'Namaste', fontSize: 90, color: '0xE5484D' },
      { op: 'add_text_clip', track, start: rt(10, 1), text: 'Doston' },
    ]);
    // First op mints media + effect + clip; the second reuses the media.
    expect(out.results[0]!.created).toHaveLength(3);
    expect(out.results[1]!.created).toHaveLength(2);
    expect(Object.values(out.doc.media).filter((m) => m.kind === 'text')).toHaveLength(1);

    const clipId = out.results[0]!.created[2]!;
    const clip = out.doc.clips[clipId]!;
    expect(toSeconds(clip.start)).toBe(1);
    expect(toSeconds(clip.dur)).toBe(4); // default
    const fx = out.doc.effects[clip.fx[0]!]!;
    expect(fx.type).toBe('text.basic');
    expect(fx.params['text']).toBe('Namaste');
    expect(fx.params['fontSize']).toBe(90);
    expect(fx.params['color']).toBe('0xE5484D');
  });

  it('rejects empty text and audio tracks', () => {
    const base = docWithMedia();
    const r1 = mustApply(base, [{ op: 'add_track', kind: 'video' }, { op: 'add_track', kind: 'audio' }]);
    const videoTrack = r1.results[0]!.created[0]!;
    const audioTrack = r1.results[1]!.created[0]!;

    const empty = applyEdits(r1.doc, [{ op: 'add_text_clip', track: videoTrack, start: rt(0, 1), text: '' }]);
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.issues[0]?.code).toBe('text.empty');

    const onAudio = applyEdits(r1.doc, [{ op: 'add_text_clip', track: audioTrack, start: rt(0, 1), text: 'x' }]);
    expect(onAudio.ok).toBe(false);
    if (!onAudio.ok) expect(onAudio.issues[0]?.code).toBe('text.not_video_track');
  });
});

describe('transition ops', () => {
  function timelineWithCut(): { doc: SangamDocument; c1: string; c2: string } {
    const base = docWithMedia();
    const r1 = mustApply(base, [{ op: 'add_track', kind: 'video' }]);
    const track = r1.results[0]!.created[0]!;
    const r2 = mustApply(r1.doc, [
      // Outgoing 0–10 reading source 0–10 (out-handle: media is 120s).
      { op: 'add_clip', track, media: 'm_a', start: rt(0, 1), in: rt(0, 1), dur: rt(10, 1) },
      // Incoming 10–20 reading source from 30 (pre-handle exists).
      { op: 'add_clip', track, media: 'm_a', start: rt(10, 1), in: rt(30, 1), dur: rt(10, 1) },
    ]);
    return { doc: r2.doc, c1: r2.results[0]!.created[0]!, c2: r2.results[1]!.created[0]! };
  }

  it('adds, retunes, and removes a transition on a cut', () => {
    const { doc, c1 } = timelineWithCut();
    const added = mustApply(doc, [{ op: 'add_transition', fromClip: c1, kind: 'crossfade', dur: rt(1, 1) }]);
    const trId = added.results[0]!.created[0]!;
    expect(added.doc.transitions?.[trId]?.kind).toBe('crossfade');

    const retuned = mustApply(added.doc, [{ op: 'set_transition', transition: trId, kind: 'wipe_left' }]);
    expect(retuned.doc.transitions?.[trId]?.kind).toBe('wipe_left');

    const removed = mustApply(retuned.doc, [{ op: 'remove_transition', transition: trId }]);
    expect(removed.doc.transitions?.[trId]).toBeUndefined();
  });

  it('rejects a transition without source handles', () => {
    const base = docWithMedia();
    const r1 = mustApply(base, [{ op: 'add_track', kind: 'video' }]);
    const track = r1.results[0]!.created[0]!;
    // Incoming clip starts at source 0 — no pre-handle material at all.
    const r2 = mustApply(r1.doc, [
      { op: 'add_clip', track, media: 'm_a', start: rt(0, 1), in: rt(20, 1), dur: rt(10, 1) },
      { op: 'add_clip', track, media: 'm_b', start: rt(10, 1), in: rt(0, 1), dur: rt(10, 1) },
    ]);
    const out = applyEdits(r2.doc, [
      { op: 'add_transition', fromClip: r2.results[0]!.created[0]!, kind: 'crossfade', dur: rt(2, 1) },
    ]);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.issues.some((i) => i.code === 'transition.no_in_handle')).toBe(true);
  });

  it('sweeps orphaned transitions when their cut disappears', () => {
    const { doc, c1, c2 } = timelineWithCut();
    const added = mustApply(doc, [{ op: 'add_transition', fromClip: c1, kind: 'crossfade', dur: rt(1, 1) }]);
    const trId = added.results[0]!.created[0]!;
    // Ripple-deleting the incoming clip destroys the cut → sweep, not reject.
    const out = mustApply(added.doc, [{ op: 'delete_clip', clip: c2, ripple: true }]);
    expect(out.doc.transitions?.[trId]).toBeUndefined();
    expect(out.results[0]!.warnings.some((w) => w.includes(trId))).toBe(true);
  });
});

describe('remapWordsToTimeline', () => {
  it('drops words in removed material and shifts survivors through the cuts', async () => {
    const { remapWordsToTimeline } = await import('../src/timeline.js');
    const { doc } = setupTimeline();
    // Timeline: c1 = source 10..30 at timeline 0..20; c2 = source 0..30 (m_b).
    const words = [
      { text: 'cut', start: rt(5, 1), dur: rt(1, 2), line: 0 }, // before c1's in-point → dropped
      { text: 'kya', start: rt(10, 1), dur: rt(1, 2), line: 0 }, // c1 source start → timeline 0
      { text: 'haal', start: rt(29, 1), dur: rt(2, 1), line: 1 }, // near c1 source end → clamped
      { text: 'gone', start: rt(50, 1), dur: rt(1, 2), line: 2 }, // past c1 source range → dropped
    ];
    const mapped = remapWordsToTimeline(doc, 'm_a', words);
    expect(mapped.map((w) => w.text)).toEqual(['kya', 'haal']);
    expect(toSeconds(mapped[0]!.start)).toBe(0);
    expect(toSeconds(mapped[1]!.start)).toBe(19);
    expect(toSeconds(mapped[1]!.dur)).toBe(1); // clamped to the clip's out-point
  });

  it('accounts for clip speed when mapping', async () => {
    const { remapWordsToTimeline } = await import('../src/timeline.js');
    const base = setupTimeline();
    const spedUp = mustApply(base.doc, [
      { op: 'set_clip_props', clip: base.c1, speed: rt(2, 1) },
    ]);
    // c1 at 2x: timeline 0..20 covers source 10..50.
    const mapped = remapWordsToTimeline(spedUp.doc, 'm_a', [
      { text: 'fast', start: rt(20, 1), dur: rt(1, 1), line: 0 },
    ]);
    expect(toSeconds(mapped[0]!.start)).toBe(5); // (20-10)/2
    expect(toSeconds(mapped[0]!.dur)).toBe(0.5);
  });
});

describe('ProjectStore', () => {
  it('applies, undoes, redoes', () => {
    const store = new ProjectStore(docWithMedia());
    const r1 = store.applyEdits([{ op: 'add_track', kind: 'video' }]);
    expect(r1.ok).toBe(true);
    expect(activeSequence(store.doc).tracks).toHaveLength(1);
    expect(store.undo()).toBe(true);
    expect(activeSequence(store.doc).tracks).toHaveLength(0);
    expect(store.redo()).toBe(true);
    expect(activeSequence(store.doc).tracks).toHaveLength(1);
  });

  it('is idempotent per batchId', () => {
    const store = new ProjectStore(docWithMedia());
    const batch = [{ op: 'add_track', kind: 'video' } as const];
    const first = store.applyEdits(batch, { batchId: 'b1' });
    const second = store.applyEdits(batch, { batchId: 'b1' });
    expect(activeSequence(store.doc).tracks).toHaveLength(1);
    expect(first).toBe(second);
  });

  it('snapshots and restores', () => {
    const store = new ProjectStore(docWithMedia());
    store.applyEdits([{ op: 'add_track', kind: 'video' }]);
    const snap = store.snapshot('before Claude batch');
    store.applyEdits([{ op: 'add_track', kind: 'video' }]);
    expect(activeSequence(store.doc).tracks).toHaveLength(2);
    expect(store.restoreSnapshot(snap)).toBe(true);
    expect(activeSequence(store.doc).tracks).toHaveLength(1);
    // Restore itself is undoable.
    expect(store.undo()).toBe(true);
    expect(activeSequence(store.doc).tracks).toHaveLength(2);
  });

  it('computes sequence duration', () => {
    const { doc } = (() => {
      const base = docWithMedia();
      const r1 = applyEdits(base, [{ op: 'add_track', kind: 'video' }]);
      if (!r1.ok) throw new Error('setup');
      const track = r1.results[0]!.created[0]!;
      const r2 = applyEdits(r1.doc, [
        { op: 'add_clip', track, media: 'm_a', start: rt(5, 1), dur: rt(20, 1) },
      ]);
      if (!r2.ok) throw new Error('setup');
      return { doc: r2.doc };
    })();
    expect(toSeconds(sequenceDuration(doc, activeSequence(doc)))).toBe(25);
  });
});

describe('keyframe animations', () => {
  function docWithEffect(): { doc: SangamDocument; fx: string; clip: string } {
    const base = docWithMedia();
    const r1 = mustApply(base, [{ op: 'add_track', kind: 'video' }]);
    const track = r1.results[0]!.created[0]!;
    const r2 = mustApply(r1.doc, [
      { op: 'add_clip', track, media: 'm_a', start: rt(0, 1), dur: rt(10, 1) },
    ]);
    const clip = r2.results[0]!.created[0]!;
    const r3 = mustApply(r2.doc, [
      {
        op: 'add_effect',
        clip,
        type: 'color.basic',
        params: { temperature: 0, tint: 0, exposure: 0, contrast: 0, saturation: 0 },
      },
    ]);
    return { doc: r3.doc, fx: r3.results[0]!.created[0]!, clip };
  }

  it('creates, replaces and removes an animation on an effect param', () => {
    const { doc, fx } = docWithEffect();
    const created = mustApply(doc, [
      {
        op: 'set_animation',
        effect: fx,
        param: 'saturation',
        keyframes: [
          { t: rt(0, 1), value: -100, ease: 'linear' },
          { t: rt(2, 1), value: 100, ease: 'ease_in_out' },
        ],
      },
    ]);
    const animId = created.results[0]!.created[0]!;
    expect(animId.startsWith('anim_')).toBe(true);
    expect(created.doc.animations![animId]!.keyframes).toHaveLength(2);

    // Setting the same (effect, param) REPLACES rather than stacking.
    const replaced = mustApply(created.doc, [
      {
        op: 'set_animation',
        effect: fx,
        param: 'saturation',
        keyframes: [{ t: rt(0, 1), value: 50, ease: 'hold' }],
      },
    ]);
    expect(Object.keys(replaced.doc.animations!)).toHaveLength(1);
    expect(replaced.doc.animations![animId]!.keyframes).toHaveLength(1);
    expect(replaced.results[0]!.created).toHaveLength(0);

    // An empty keyframe list clears it.
    const cleared = mustApply(replaced.doc, [
      { op: 'set_animation', effect: fx, param: 'saturation', keyframes: [] },
    ]);
    expect(Object.keys(cleared.doc.animations ?? {})).toHaveLength(0);
  });

  it('sorts keyframes, rejects duplicates, unknown params and missing effects', () => {
    const { doc, fx } = docWithEffect();
    const sorted = mustApply(doc, [
      {
        op: 'set_animation',
        effect: fx,
        param: 'contrast',
        keyframes: [
          { t: rt(3, 1), value: 30, ease: 'linear' },
          { t: rt(1, 1), value: 10, ease: 'linear' },
        ],
      },
    ]);
    const anim = Object.values(sorted.doc.animations!)[0]!;
    expect(anim.keyframes.map((k) => toSeconds(k.t))).toEqual([1, 3]);

    const dupe = applyEdits(doc, [
      {
        op: 'set_animation',
        effect: fx,
        param: 'contrast',
        keyframes: [
          { t: rt(1, 1), value: 0, ease: 'linear' },
          { t: rt(1, 1), value: 5, ease: 'linear' },
        ],
      },
    ]);
    expect(dupe.ok).toBe(false);
    if (!dupe.ok) expect(dupe.issues[0]?.code).toBe('animation.duplicate_time');

    const badParam = applyEdits(doc, [
      { op: 'set_animation', effect: fx, param: 'nope', keyframes: [{ t: rt(0, 1), value: 1, ease: 'linear' }] },
    ]);
    expect(badParam.ok).toBe(false);
    if (!badParam.ok) expect(badParam.issues[0]?.code).toBe('animation.unknown_param');

    const badEffect = applyEdits(doc, [
      { op: 'set_animation', effect: 'fx_nope', param: 'contrast', keyframes: [{ t: rt(0, 1), value: 1, ease: 'linear' }] },
    ]);
    expect(badEffect.ok).toBe(false);
    if (!badEffect.ok) expect(badEffect.issues[0]?.code).toBe('ref.missing_effect');
  });

  it('removing the effect sweeps its orphaned animations', () => {
    const { doc, fx } = docWithEffect();
    const withAnim = mustApply(doc, [
      { op: 'set_animation', effect: fx, param: 'contrast', keyframes: [{ t: rt(0, 1), value: 20, ease: 'linear' }] },
    ]);
    expect(Object.keys(withAnim.doc.animations!)).toHaveLength(1);
    const removed = mustApply(withAnim.doc, [{ op: 'remove_effect', effect: fx }]);
    expect(Object.keys(removed.doc.animations ?? {})).toHaveLength(0);
  });

  it('remove_animation deletes one by id and rejects unknown ids', () => {
    const { doc, fx } = docWithEffect();
    const withAnim = mustApply(doc, [
      { op: 'set_animation', effect: fx, param: 'contrast', keyframes: [{ t: rt(0, 1), value: 20, ease: 'linear' }] },
    ]);
    const id = Object.keys(withAnim.doc.animations!)[0]!;
    const gone = mustApply(withAnim.doc, [{ op: 'remove_animation', animation: id }]);
    expect(Object.keys(gone.doc.animations ?? {})).toHaveLength(0);

    const missing = applyEdits(withAnim.doc, [{ op: 'remove_animation', animation: 'anim_nope' }]);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.issues[0]?.code).toBe('ref.missing_animation');
  });
});

/* ------------------------------------------------------------------------ */
/* Motion graphics ops (Doc 01 §4.10 / §4.11)                                */
/* ------------------------------------------------------------------------ */

describe('add_shape_clip', () => {
  function videoTrack(): { doc: SangamDocument; track: string } {
    const r = mustApply(docWithMedia(), [{ op: 'add_track', kind: 'video' }]);
    return { doc: r.doc, track: r.results[0]!.created[0]! };
  }

  it('mints the singleton shape media, a shape.basic effect and the clip', () => {
    const { doc, track } = videoTrack();
    const out = mustApply(doc, [
      { op: 'add_shape_clip', track, start: rt(1, 1), shape: 'star', dur: rt(2, 1), width: 200, height: 150, points: 6, innerRadius: 40 },
      { op: 'add_shape_clip', track, start: rt(10, 1), shape: 'rectangle' },
    ]);
    expect(out.results[0]!.created).toHaveLength(3); // media + effect + clip
    expect(out.results[1]!.created).toHaveLength(2); // media reused
    expect(Object.values(out.doc.media).filter((m) => m.kind === 'shape')).toHaveLength(1);

    const clip = out.doc.clips[out.results[0]!.created[2]!]!;
    expect(toSeconds(clip.dur)).toBe(2);
    const fx = out.doc.effects[clip.fx[0]!]!;
    expect(fx.type).toBe('shape.basic');
    expect(fx.params['shape']).toBe('star');
    expect(fx.params['points']).toBe(6);
    expect(fx.params['innerRadius']).toBe(40);
  });

  it('writes every param up front so set_animation can key any of them', () => {
    const { doc, track } = videoTrack();
    const out = mustApply(doc, [{ op: 'add_shape_clip', track, start: rt(0, 1), shape: 'ellipse' }]);
    const fx = out.doc.effects[out.results[0]!.created[1]!]!;
    for (const key of ['x', 'y', 'rotation', 'opacity', 'width', 'height', 'strokeWidth', 'fillOpacity']) {
      expect(fx.params[key], key).toBeTypeOf('number');
    }
    // Keying a param the effect carries must be accepted.
    const keyed = applyEdits(out.doc, [
      { op: 'set_animation', effect: fx.id, param: 'rotation', keyframes: [{ t: rt(0, 1), value: 0 }, { t: rt(2, 1), value: 90 }] },
    ]);
    expect(keyed.ok).toBe(true);
  });

  it('spreads a uniform radius across all four corners', () => {
    const { doc, track } = videoTrack();
    const out = mustApply(doc, [
      { op: 'add_shape_clip', track, start: rt(0, 1), shape: 'rectangle', radius: 18, radiusTopLeft: 40 },
    ]);
    const fx = out.doc.effects[out.results[0]!.created[1]!]!;
    expect(fx.params['radiusTopLeft']).toBe(40);
    expect(fx.params['radiusTopRight']).toBe(18);
    expect(fx.params['radiusBottomRight']).toBe(18);
  });

  it('rejects an unknown shape, an audio track and a nonsense size', () => {
    const r = mustApply(docWithMedia(), [{ op: 'add_track', kind: 'video' }, { op: 'add_track', kind: 'audio' }]);
    const video = r.results[0]!.created[0]!;
    const audio = r.results[1]!.created[0]!;

    const unknown = applyEdits(r.doc, [{ op: 'add_shape_clip', track: video, start: rt(0, 1), shape: 'blob' as never }]);
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.issues[0]?.code).toBe('shape.unknown_kind');

    const onAudio = applyEdits(r.doc, [{ op: 'add_shape_clip', track: audio, start: rt(0, 1), shape: 'rectangle' }]);
    expect(onAudio.ok).toBe(false);
    if (!onAudio.ok) expect(onAudio.issues[0]?.code).toBe('shape.not_video_track');

    const tiny = applyEdits(r.doc, [{ op: 'add_shape_clip', track: video, start: rt(0, 1), shape: 'rectangle', width: 0 }]);
    expect(tiny.ok).toBe(false);
    if (!tiny.ok) expect(tiny.issues[0]?.code).toBe('shape.bad_size');

    const badPoints = applyEdits(r.doc, [{ op: 'add_shape_clip', track: video, start: rt(0, 1), shape: 'star', points: 2 }]);
    expect(badPoints.ok).toBe(false);
    if (!badPoints.ok) expect(badPoints.issues[0]?.code).toBe('shape.bad_points');
  });
});

describe('add_text_animator', () => {
  function textLayer(): { doc: SangamDocument; clip: string } {
    const r1 = mustApply(docWithMedia(), [{ op: 'add_track', kind: 'video' }]);
    const track = r1.results[0]!.created[0]!;
    const r2 = mustApply(r1.doc, [{ op: 'add_text_clip', track, start: rt(0, 1), text: 'doston' }]);
    return { doc: r2.doc, clip: r2.results[0]!.created[2]! };
  }

  it('adds an animator effect carrying the full selector + property set', () => {
    const { doc, clip } = textLayer();
    const out = mustApply(doc, [
      { op: 'add_text_animator', clip, selectorStart: 0, selectorEnd: 30, selectorShape: 'triangle', scale: 160, y: -20 },
    ]);
    const fx = out.doc.effects[out.results[0]!.created[0]!]!;
    expect(fx.type).toBe('text.animator');
    expect(fx.params['selectorEnd']).toBe(30);
    expect(fx.params['selectorShape']).toBe('triangle');
    expect(fx.params['scale']).toBe(160);
    // Defaults are written so every one is keyframable.
    expect(fx.params['selectorOffset']).toBe(0);
    expect(fx.params['selectorUnits']).toBe('percent');
    expect(fx.params['tracking']).toBe(0);
    expect(out.doc.clips[clip]!.fx).toContain(fx.id);
  });

  it('lets set_animation keyframe the selector — the kinetic-type mechanism', () => {
    const { doc, clip } = textLayer();
    const out = mustApply(doc, [{ op: 'add_text_animator', clip, selectorStart: 0, selectorEnd: 25 }]);
    const fxId = out.results[0]!.created[0]!;
    const keyed = mustApply(out.doc, [
      {
        op: 'set_animation',
        effect: fxId,
        param: 'selectorOffset',
        keyframes: [{ t: rt(0, 1), value: -25 }, { t: rt(2, 1), value: 100 }],
      },
    ]);
    expect(Object.values(keyed.doc.animations!)).toHaveLength(1);
  });

  it('refuses a clip with no text layer to modify, and bad enums', () => {
    const { doc, clip } = textLayer();
    const r1 = mustApply(doc, [{ op: 'add_track', kind: 'video' }]);
    const otherTrack = r1.results[0]!.created[0]!;
    const r2 = mustApply(r1.doc, [{ op: 'add_clip', track: otherTrack, media: 'm_a', start: rt(0, 1), dur: rt(2, 1) }]);
    const plainClip = r2.results[0]!.created[0]!;

    const noText = applyEdits(r2.doc, [{ op: 'add_text_animator', clip: plainClip }]);
    expect(noText.ok).toBe(false);
    if (!noText.ok) expect(noText.issues[0]?.code).toBe('animator.no_text_layer');

    const badShape = applyEdits(doc, [{ op: 'add_text_animator', clip, selectorShape: 'spiral' as never }]);
    expect(badShape.ok).toBe(false);
    if (!badShape.ok) expect(badShape.issues[0]?.code).toBe('animator.bad_shape');
  });
});

describe('add_kinetic_captions', () => {
  function videoTrack(): { doc: SangamDocument; track: string } {
    const r = mustApply(docWithMedia(), [{ op: 'add_track', kind: 'video' }]);
    return { doc: r.doc, track: r.results[0]!.created[0]! };
  }

  const words = [
    { text: 'kya', start: rt(0, 1), dur: rt(1, 2) },
    { text: 'haal', start: rt(1, 2), dur: rt(1, 2) },
    { text: 'hai', start: rt(1, 1), dur: rt(1, 2) },
  ];

  it('expands words into REAL per-word text layers with animators', () => {
    const { doc, track } = videoTrack();
    const out = mustApply(doc, [{ op: 'add_kinetic_captions', track, style: 'kinetic_word_pop', words }]);
    const clips = Object.values(out.doc.clips);
    expect(clips).toHaveLength(3);
    // One text media shared by every word layer.
    expect(Object.values(out.doc.media).filter((m) => m.kind === 'text')).toHaveLength(1);
    for (const clip of clips) {
      const types = clip.fx.map((id) => out.doc.effects[id]!.type);
      expect(types).toContain('text.basic');
      expect(types).toContain('text.animator');
    }
    // The style's selector curve is a real animation on the animator effect.
    const anims = Object.values(out.doc.animations ?? {});
    expect(anims).toHaveLength(3);
    expect(anims[0]!.param).toBe('selectorOffset');
    expect(anims[0]!.keyframes.length).toBeGreaterThan(1);
  });

  it('times style curves as fractions of each word\'s own duration', () => {
    const { doc, track } = videoTrack();
    const out = mustApply(doc, [
      {
        op: 'add_kinetic_captions',
        track,
        style: 'kinetic_typewriter',
        words: [
          { text: 'short', start: rt(0, 1), dur: rt(1, 2) },
          { text: 'looooong', start: rt(2, 1), dur: rt(2, 1) },
        ],
      },
    ]);
    const anims = Object.values(out.doc.animations!).sort(
      (a, b) => toSeconds(a.keyframes.at(-1)!.t) - toSeconds(b.keyframes.at(-1)!.t),
    );
    // Typewriter reveals over 55% of the clip: 0.275s and 1.1s.
    expect(toSeconds(anims[0]!.keyframes.at(-1)!.t)).toBeCloseTo(0.275, 3);
    expect(toSeconds(anims[1]!.keyframes.at(-1)!.t)).toBeCloseTo(1.1, 3);
  });

  it('shortens a word layer rather than overlapping the next one', () => {
    const { doc, track } = videoTrack();
    const out = mustApply(doc, [
      {
        op: 'add_kinetic_captions',
        track,
        style: 'kinetic_rise',
        words: [
          { text: 'one', start: rt(0, 1), dur: rt(5, 1) },
          { text: 'two', start: rt(1, 1), dur: rt(1, 1) },
        ],
      },
    ]);
    const sorted = Object.values(out.doc.clips).sort((a, b) => toSeconds(a.start) - toSeconds(b.start));
    expect(toSeconds(sorted[0]!.dur)).toBe(1);
    expect(out.results[0]!.warnings.join(' ')).toMatch(/shortened/);
  });

  it('applies the caller\'s font size, colour and position over the style', () => {
    const { doc, track } = videoTrack();
    const out = mustApply(doc, [
      { op: 'add_kinetic_captions', track, style: 'kinetic_word_pop', words, fontSize: 42, color: '0xE5484D', y: 200 },
    ]);
    const text = Object.values(out.doc.effects).find((e) => e.type === 'text.basic')!;
    expect(text.params['fontSize']).toBe(42);
    expect(text.params['color']).toBe('0xE5484D');
    expect(text.params['y']).toBe(200);
  });

  it('rejects an unknown style, an audio track and an empty word list', () => {
    const r = mustApply(docWithMedia(), [{ op: 'add_track', kind: 'video' }, { op: 'add_track', kind: 'audio' }]);
    const video = r.results[0]!.created[0]!;
    const audio = r.results[1]!.created[0]!;

    const bad = applyEdits(r.doc, [{ op: 'add_kinetic_captions', track: video, style: 'sparkle' as never, words }]);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.issues[0]?.code).toBe('kinetic.unknown_style');

    const onAudio = applyEdits(r.doc, [{ op: 'add_kinetic_captions', track: audio, style: 'kinetic_rise', words }]);
    expect(onAudio.ok).toBe(false);
    if (!onAudio.ok) expect(onAudio.issues[0]?.code).toBe('kinetic.not_video_track');

    const none = applyEdits(r.doc, [{ op: 'add_kinetic_captions', track: video, style: 'kinetic_rise', words: [] }]);
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.issues[0]?.code).toBe('kinetic.no_words');
  });

  it('leaves the eight ASS caption styles completely untouched', () => {
    const { doc, track } = videoTrack();
    const out = mustApply(doc, [
      { op: 'add_kinetic_captions', track, style: 'kinetic_word_pop', words },
      { op: 'add_caption_track', style: 'karaoke_fill', lang: 'hi-Latn', items: words.map((w) => ({ ...w, line: 0 })) },
    ]);
    expect(activeSequence(out.doc).captionTracks).toHaveLength(1);
    expect(activeSequence(out.doc).captionTracks[0]!.style).toBe('karaoke_fill');
    expect(activeSequence(out.doc).captionTracks[0]!.items).toHaveLength(3);
  });
});
