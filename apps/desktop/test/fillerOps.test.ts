// @vitest-environment node
/**
 * planCutRemoval: source-media cut ranges → ONE apply_edits batch.
 *
 * The interesting assertions are not the op shapes — they are the results of
 * REPLAYING the batch through the real engine (`applyEdits` from
 * @sangam/engine, the same code the host runs). A batch that type-checks but
 * trips `assertNoOverlap` halfway through, or leaves a gap where the cut was,
 * is exactly the class of bug that passes a shape test and fails in the app.
 */

import { describe, expect, it } from 'vitest';
import { applyEdits, type EditOp } from '@sangam/engine';
import { activeSequence, emptyDocument, fromSeconds, toSeconds, type SangamDocument } from '@sangam/formats';
import { editOpInput, toEditOp } from '@sangam/mcp/ops-schema';
import { planCutRemoval, type TimelineClipForCuts } from '../src/ui/hooks/fillerOps.ts';

/**
 * The ops leave the UI as WIRE ops (plain seconds); the host parses them with
 * the same zod schema before the engine ever sees them. Going through it here
 * means a plan that the wire would reject fails this test, not the app.
 */
function toEngineOps(ops: readonly unknown[]): EditOp[] {
  return ops.map((op, i) => {
    const parsed = editOpInput.safeParse(op);
    if (!parsed.success) {
      throw new Error(`op ${i} rejected by the wire schema: ${JSON.stringify(parsed.error.issues)}`);
    }
    return toEditOp(parsed.data);
  });
}

// Ids have to satisfy the document schema's patterns (m_/t_/c_) — the batch
// is validated against the real JSON Schema at the end of applyEdits.
const M1 = 'm_aaaa1111' as const;
const M2 = 'm_bbbb2222' as const;
const TRACK_A = 't_aaaa1111' as const;
const TRACK_B = 't_bbbb2222' as const;

function clip(
  overrides: Partial<TimelineClipForCuts> & Pick<TimelineClipForCuts, 'id'>,
): TimelineClipForCuts {
  return { media: M1, track: TRACK_A, start: 0, dur: 10, in: 0, speed: 1, ...overrides };
}

function mediaItem(id: string, dur: number): SangamDocument['media'][string] {
  return {
    id,
    path: '/tmp/does-not-need-to-exist.mp4',
    kind: 'video',
    dur: fromSeconds(dur),
    hasAudio: true,
  } as SangamDocument['media'][string];
}

/** A minimal document mirroring the lite clips, so the ops can be replayed. */
function docFrom(clips: readonly TimelineClipForCuts[], mediaDur = 60): SangamDocument {
  const doc = emptyDocument('proj_aaaa1111', 'filler ops', {
    width: 1920,
    height: 1080,
    fps: { num: 30, den: 1 },
    sampleRate: 48000,
  });
  doc.media[M1] = mediaItem(M1, mediaDur);
  doc.media[M2] = mediaItem(M2, mediaDur);

  for (const c of clips) {
    if (!activeSequence(doc).tracks.some((t) => t.id === c.track)) {
      activeSequence(doc).tracks.push({
        id: c.track as `t_${string}`,
        kind: 'video',
        name: c.track,
        clips: [],
        muted: false,
        locked: false,
      });
    }
    activeSequence(doc).tracks.find((t) => t.id === c.track)!.clips.push(c.id as `c_${string}`);
    doc.clips[c.id] = {
      id: c.id as `c_${string}`,
      track: c.track as `t_${string}`,
      media: c.media as `m_${string}`,
      in: fromSeconds(c.in),
      dur: fromSeconds(c.dur),
      start: fromSeconds(c.start),
      fx: [],
      speed: fromSeconds(c.speed),
      volume: 1,
    };
  }
  return doc;
}

interface Placed {
  id: string;
  start: number;
  dur: number;
  in: number;
}

/** Replay a plan's ops and read back the resulting track, left to right. */
function replay(clips: readonly TimelineClipForCuts[], ops: unknown[], track = TRACK_A): Placed[] {
  const outcome = applyEdits(docFrom(clips), toEngineOps(ops));
  if (!outcome.ok) {
    throw new Error(`batch rejected: ${JSON.stringify(outcome.issues)}`);
  }
  return Object.values(outcome.doc.clips)
    .filter((c) => c.track === track)
    .map((c) => ({
      id: c.id,
      start: Number(toSeconds(c.start).toFixed(6)),
      dur: Number(toSeconds(c.dur).toFixed(6)),
      in: Number(toSeconds(c.in).toFixed(6)),
    }))
    .sort((a, b) => a.start - b.start);
}

describe('planCutRemoval', () => {
  it('cuts a filler out of the middle of a clip and closes the gap, in one batch', () => {
    const c1 = clip({ id: 'c_aaaa1111' }); // timeline [0,10), source [0,10)
    const plan = planCutRemoval(M1, [{ start: 4, dur: 0.5 }], [c1]);

    expect(plan.cutCount).toBe(1);
    expect(plan.removedSeconds).toBeCloseTo(0.5, 6);

    const placed = replay([c1], plan.ops);
    expect(placed).toHaveLength(2);
    // The head keeps the ORIGINAL clip id — effects and speed ride along.
    expect(placed[0]).toEqual({ id: 'c_aaaa1111', start: 0, dur: 4, in: 0 });
    // The tail is a new clip, butted straight onto it: no gap, no overlap.
    expect(placed[1]!.start).toBeCloseTo(4, 6);
    expect(placed[1]!.dur).toBeCloseTo(5.5, 6);
    expect(placed[1]!.in).toBeCloseTo(4.5, 6);
    expect(placed[1]!.id).not.toBe('c_aaaa1111');
  });

  it('cuts several fillers from one clip and keeps the segments contiguous', () => {
    const c1 = clip({ id: 'c_aaaa1111' });
    const cuts = [
      { start: 1, dur: 0.3 },
      { start: 4, dur: 0.4 },
      { start: 7.5, dur: 0.2 },
    ];
    const plan = planCutRemoval(M1, cuts, [c1]);
    expect(plan.cutCount).toBe(3);
    expect(plan.removedSeconds).toBeCloseTo(0.9, 6);

    const placed = replay([c1], plan.ops);
    expect(placed).toHaveLength(4);
    // Contiguous end-to-end, and the total is the original minus the cuts.
    let cursor = 0;
    for (const p of placed) {
      expect(p.start).toBeCloseTo(cursor, 6);
      cursor += p.dur;
    }
    expect(cursor).toBeCloseTo(10 - 0.9, 6);
  });

  it('cuts a filler off the HEAD of a clip (in-trim, then ripple left)', () => {
    const c1 = clip({ id: 'c_aaaa1111', start: 2, dur: 8 });
    const plan = planCutRemoval(M1, [{ start: 0, dur: 0.6 }], [c1]);
    const placed = replay([c1], plan.ops);
    expect(placed).toHaveLength(1);
    // The clip keeps its id and start (nothing before it was removed) but
    // now reads from 0.6s into the source.
    expect(placed[0]).toEqual({ id: 'c_aaaa1111', start: 2, dur: 7.4, in: 0.6 });
  });

  it('ripples every later clip on the same track by the total removed', () => {
    const c1 = clip({ id: 'c_aaaa1111', start: 0, dur: 10 });
    const c2 = clip({ id: 'c_bbbb2222', start: 10, dur: 5, in: 20, media: M2 });
    const plan = planCutRemoval(M1, [{ start: 4, dur: 1 }], [c1, c2]);

    const doc = docFrom([c1]);
    // The second clip plays OTHER media (so it has no cuts of its own) — it
    // exists purely to prove the ripple moves what follows the cut.
    doc.clips['c_bbbb2222'] = {
      id: 'c_bbbb2222',
      track: TRACK_A,
      media: M2,
      in: fromSeconds(20),
      dur: fromSeconds(5),
      start: fromSeconds(10),
      fx: [],
      speed: fromSeconds(1),
      volume: 1,
    };
    activeSequence(doc).tracks[0]!.clips.push('c_bbbb2222');
    const outcome = applyEdits(doc, toEngineOps(plan.ops));
    if (!outcome.ok) throw new Error(`batch rejected: ${JSON.stringify(outcome.issues)}`);
    expect(toSeconds(outcome.doc.clips['c_bbbb2222']!.start)).toBeCloseTo(9, 6);
  });

  it('deletes a clip whose every segment is filler', () => {
    const c1 = clip({ id: 'c_aaaa1111', start: 0, dur: 2 });
    const c2 = clip({ id: 'c_bbbb2222', start: 2, dur: 3, in: 2 });
    const plan = planCutRemoval(M1, [{ start: 0, dur: 2 }], [c1, c2]);
    const placed = replay([c1, c2], plan.ops);
    expect(placed).toHaveLength(1);
    expect(placed[0]!.id).toBe('c_bbbb2222');
    expect(placed[0]!.start).toBeCloseTo(0, 6);
  });

  it('leaves a retimed clip alone rather than silently playing its segments at 1x', () => {
    const c1 = clip({ id: 'c_aaaa1111', speed: 2 }); // reads source [0,20) in 10s
    const plan = planCutRemoval(M1, [{ start: 4, dur: 1 }], [c1]);
    expect(plan.ops).toHaveLength(0);
    expect(plan.cutCount).toBe(0);
    expect(plan.skipped).toHaveLength(1);
    expect(plan.skipped[0]!.clipId).toBe('c_aaaa1111');
    expect(plan.warnings.join(' ')).toMatch(/speed/i);
  });

  it('still trims a retimed clip when only ONE segment survives (no new clip needed)', () => {
    const c1 = clip({ id: 'c_aaaa1111', speed: 2 });
    // A cut covering source [0,4) = the clip's first 2 timeline seconds.
    const plan = planCutRemoval(M1, [{ start: 0, dur: 4 }], [c1]);
    expect(plan.skipped).toHaveLength(0);
    const placed = replay([c1], plan.ops);
    expect(placed).toHaveLength(1);
    expect(placed[0]!.id).toBe('c_aaaa1111');
    expect(placed[0]!.dur).toBeCloseTo(8, 6);
    expect(placed[0]!.in).toBeCloseTo(4, 6);
  });

  it('warns that minted segments do not carry the original clip effects', () => {
    const c1 = clip({ id: 'c_aaaa1111', fxCount: 2 });
    const plan = planCutRemoval(M1, [{ start: 4, dur: 0.5 }], [c1]);
    expect(plan.warnings.join(' ')).toMatch(/effects/i);
  });

  it('is a no-op when nothing overlaps a clip of that media', () => {
    const plan = planCutRemoval(M2, [{ start: 4, dur: 0.5 }], [clip({ id: 'c_aaaa1111' })]);
    expect(plan.ops).toEqual([]);
    expect(plan.removedSeconds).toBe(0);
  });

  it('handles cuts on two separate tracks independently', () => {
    const a = clip({ id: 'c_cccc3333', track: TRACK_A });
    const b = clip({ id: 'c_dddd4444', track: TRACK_B });
    const plan = planCutRemoval(M1, [{ start: 4, dur: 1 }], [a, b]);
    expect(plan.clipCount).toBe(2);
    const outcome = applyEdits(docFrom([a, b]), toEngineOps(plan.ops));
    if (!outcome.ok) throw new Error(`batch rejected: ${JSON.stringify(outcome.issues)}`);
    for (const track of [TRACK_A, TRACK_B]) {
      const onTrack = Object.values(outcome.doc.clips).filter((c) => c.track === track);
      expect(onTrack).toHaveLength(2);
      const total = onTrack.reduce((sum, c) => sum + toSeconds(c.dur), 0);
      expect(total).toBeCloseTo(9, 6);
    }
  });
});
