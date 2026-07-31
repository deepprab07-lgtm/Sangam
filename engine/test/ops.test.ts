import { describe, expect, it } from 'vitest';
import { emptyDocument, rt, toSeconds, type SangamDocument } from '@sangam/formats';
import { applyEdits, type ApplyResult } from '../src/ops.js';
import { ProjectStore } from '../src/store.js';
import { sequenceDuration, summarizeTimeline } from '../src/timeline.js';

function docWithMedia(): SangamDocument {
  const doc = emptyDocument('proj_t', 'T', {
    width: 1080,
    height: 1920,
    fps: rt(30, 1),
    sampleRate: 48000,
  });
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
    expect(out.doc.tracks.map((t) => t.kind)).toEqual(['video', 'video', 'audio']);
    expect(out.doc.tracks.map((t) => t.name)).toEqual(['V1', 'V2', 'A1']);
    // Input untouched (transactional copy).
    expect(base.tracks).toHaveLength(0);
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
    const cap = out.doc.captionTracks[0]!;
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
    expect(r2.doc.settings.width).toBe(1920);
    expect(r2.doc.settings.height).toBe(1080);
    expect(r2.doc.settings.fps).toEqual({ num: 25, den: 1 });
    expect(r2.results[0]!.warnings.some((w) => w.includes('conformed'))).toBe(true);
    // Second clip does NOT re-conform.
    const r3 = mustApply(r2.doc, [
      { op: 'add_clip', track, media: 'm_a', start: rt(10, 1), dur: rt(10, 1) },
    ]);
    expect(r3.doc.settings.width).toBe(1920);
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
    const before = toSeconds(sequenceDuration(doc));
    const out = mustApply(doc, [{ op: 'slide_clip', clip: b, delta: rt(5, 1) }]);
    expect(toSeconds(out.doc.clips[b]!.start)).toBe(15);
    expect(toSeconds(out.doc.clips[b]!.in)).toBe(0); // slid clip's source window untouched
    expect(toSeconds(out.doc.clips[a]!.dur)).toBe(15); // prev out edge extended
    expect(toSeconds(out.doc.clips[c]!.start)).toBe(25); // next in edge follows...
    expect(toSeconds(out.doc.clips[c]!.dur)).toBe(5);
    expect(toSeconds(out.doc.clips[c]!.in)).toBe(25); // ...reading later source
    expect(toSeconds(sequenceDuration(out.doc))).toBe(before);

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
    expect(store.doc.tracks).toHaveLength(1);
    expect(store.undo()).toBe(true);
    expect(store.doc.tracks).toHaveLength(0);
    expect(store.redo()).toBe(true);
    expect(store.doc.tracks).toHaveLength(1);
  });

  it('is idempotent per batchId', () => {
    const store = new ProjectStore(docWithMedia());
    const batch = [{ op: 'add_track', kind: 'video' } as const];
    const first = store.applyEdits(batch, { batchId: 'b1' });
    const second = store.applyEdits(batch, { batchId: 'b1' });
    expect(store.doc.tracks).toHaveLength(1);
    expect(first).toBe(second);
  });

  it('snapshots and restores', () => {
    const store = new ProjectStore(docWithMedia());
    store.applyEdits([{ op: 'add_track', kind: 'video' }]);
    const snap = store.snapshot('before Claude batch');
    store.applyEdits([{ op: 'add_track', kind: 'video' }]);
    expect(store.doc.tracks).toHaveLength(2);
    expect(store.restoreSnapshot(snap)).toBe(true);
    expect(store.doc.tracks).toHaveLength(1);
    // Restore itself is undoable.
    expect(store.undo()).toBe(true);
    expect(store.doc.tracks).toHaveLength(2);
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
    expect(toSeconds(sequenceDuration(doc))).toBe(25);
  });
});
