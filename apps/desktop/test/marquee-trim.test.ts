/**
 * The pure halves of the last two §4.12 multi-clip gestures: which clips a
 * rubber band catches, and what a multi-clip trim compiles into.
 *
 * Geometry and arithmetic are tested without a DOM on purpose — the panel's
 * job is to measure rows once and hand them over, and everything that decides
 * WHAT the gesture does lives in these two files. The gestures themselves are
 * driven in timeline-grammar-ui.test.tsx and in the real browser.
 */

import { describe, expect, it } from 'vitest';
import {
  clipsInMarquee,
  marqueeRect,
  marqueeSelection,
  type MarqueeRow,
} from '../src/ui/hooks/marquee.ts';
import {
  planMultiTrim,
  trimBoundsFor,
  trimDeltaBounds,
  type TrimTarget,
} from '../src/ui/hooks/trimOps.ts';

/** V1 rows 0–60px, A1 rows 60–120px. */
function rows(over: Partial<MarqueeRow> = {}): MarqueeRow[] {
  return [
    {
      trackId: 't_v1',
      top: 0,
      bottom: 60,
      locked: false,
      clips: [
        { id: 'c1', startSeconds: 0, durationSeconds: 4 },
        { id: 'c2', startSeconds: 4, durationSeconds: 4 },
      ],
      ...over,
    },
    {
      trackId: 't_a1',
      top: 60,
      bottom: 120,
      locked: false,
      clips: [{ id: 'a1', startSeconds: 0, durationSeconds: 8 }],
    },
  ];
}

describe('marquee', () => {
  it('catches every clip it TOUCHES, in timeline order', () => {
    const rect = marqueeRect({ seconds: 3, y: 10 }, { seconds: 5, y: 100 });
    expect(clipsInMarquee(rect, rows()).ids).toEqual(['c1', 'a1', 'c2']);
  });

  it('is a rectangle in both axes: a band over one row leaves the other alone', () => {
    const rect = marqueeRect({ seconds: 0, y: 5 }, { seconds: 9, y: 40 });
    expect(clipsInMarquee(rect, rows()).ids).toEqual(['c1', 'c2']);
  });

  it('touching is enough — a box clipping one end still catches the clip', () => {
    const rect = marqueeRect({ seconds: 3.9, y: 10 }, { seconds: 4.1, y: 20 });
    expect(clipsInMarquee(rect, rows()).ids).toEqual(['c1', 'c2']);
    // ...but a box entirely in the gap after everything catches nothing.
    expect(clipsInMarquee(marqueeRect({ seconds: 9, y: 10 }, { seconds: 11, y: 20 }), rows()).ids)
      .toEqual([]);
  });

  it('leaves a LOCKED track out of the set and counts what it left', () => {
    const rect = marqueeRect({ seconds: 0, y: 0 }, { seconds: 9, y: 120 });
    const caught = clipsInMarquee(rect, rows({ locked: true }));
    // Every batch op a selection feeds is rejected wholesale by track.locked,
    // so a marquee over a locked lane must not build a set that cannot edit.
    expect(caught.ids).toEqual(['a1']);
    expect(caught.skippedLocked).toBe(2);
  });

  it('shift is additive and keeps the previous PRIMARY primary', () => {
    expect(marqueeSelection(['x'], ['c1', 'c2'], false)).toEqual(['c1', 'c2']);
    // The primary is the last id; the base's stays last so the Color panel
    // does not jump to a clip the box merely brushed.
    expect(marqueeSelection(['x'], ['c1', 'c2'], true)).toEqual(['c1', 'c2', 'x']);
    // Already-selected members are not duplicated.
    expect(marqueeSelection(['c1', 'x'], ['c1', 'c2'], true)).toEqual(['c2', 'c1', 'x']);
  });
});

/* ------------------------------------------------------------------------ */

const MIN_DUR = 1 / 30;

function target(over: Partial<TrimTarget> = {}): TrimTarget {
  return {
    clipId: 'c1',
    trackId: 't_v1',
    startSeconds: 0,
    durationSeconds: 4,
    inSeconds: 2,
    speed: 1,
    mediaDurationSeconds: 30,
    prevEndSeconds: null,
    nextStartSeconds: null,
    ...over,
  };
}

describe('trim bounds', () => {
  it('the head is limited by the source before the in-point and by the clip length', () => {
    const b = trimBoundsFor(target({ startSeconds: 5 }), 'in', MIN_DUR);
    expect(b.min).toBeCloseTo(-2); // only 2s of source before the in-point
    expect(b.max).toBeCloseTo(4 - MIN_DUR);
  });

  it('the head is limited by the clip in front of it before the source runs out', () => {
    const b = trimBoundsFor(target({ startSeconds: 5, prevEndSeconds: 4 }), 'in', MIN_DUR);
    expect(b.min).toBeCloseTo(-1);
  });

  it('the tail is limited by the source that is left and by the next clip', () => {
    const b = trimBoundsFor(target({ inSeconds: 25, mediaDurationSeconds: 30 }), 'out', MIN_DUR);
    expect(b.max).toBeCloseTo(1); // 25 + 4 used of 30
    const blocked = trimBoundsFor(target({ nextStartSeconds: 4.5 }), 'out', MIN_DUR);
    expect(blocked.max).toBeCloseTo(0.5);
  });

  it('speed scales the source room into timeline seconds', () => {
    // At 2x, one timeline second eats two source seconds.
    const b = trimBoundsFor(target({ inSeconds: 20, speed: 2, mediaDurationSeconds: 30 }), 'out', MIN_DUR);
    expect(b.max).toBeCloseTo((30 - (20 + 8)) / 2);
  });

  it('a source that stretches freely (a still, a title) is unbounded outward', () => {
    expect(trimBoundsFor(target({ mediaDurationSeconds: null }), 'out', MIN_DUR).max).toBe(Infinity);
  });

  it('the SET gets the intersection — what every member can take', () => {
    const b = trimDeltaBounds(
      [
        target({ clipId: 'c1', inSeconds: 25 }), //   +1s of source left
        target({ clipId: 'c2', startSeconds: 10, inSeconds: 0 }), // +26s
      ],
      'out',
      MIN_DUR,
    );
    expect(b.max).toBeCloseTo(1);
  });
});

describe('planMultiTrim', () => {
  const pair = [
    target({ clipId: 'c1', startSeconds: 0, durationSeconds: 4, nextStartSeconds: 4 }),
    target({ clipId: 'c2', startSeconds: 4, durationSeconds: 4, inSeconds: 4 }),
  ];

  it('moves every selected clip by the SAME DELTA, in one batch of absolute ops', () => {
    const plan = planMultiTrim(pair, 'out', -1, { minDurSeconds: MIN_DUR });
    expect(plan.ops).toEqual([
      { op: 'trim_clip', clip: 'c1', edge: 'out', to: 3, ripple: false },
      { op: 'trim_clip', clip: 'c2', edge: 'out', to: 7, ripple: false },
    ]);
    expect(plan.clamped).toBe(false);
  });

  it('clamps to what the set can take and SAYS SO', () => {
    // c1's next-door neighbour is c2, which does not move: the run cannot be
    // extended into itself, so the whole set is pinned at 0.
    const plan = planMultiTrim(pair, 'out', 2, { minDurSeconds: MIN_DUR });
    expect(plan.deltaSeconds).toBe(0);
    expect(plan.clamped).toBe(true);
  });

  it('emits ONE op per link group, letting the engine carry the partner', () => {
    const linked = [
      target({ clipId: 'c_pic', link: 'lk_1' }),
      target({ clipId: 'c_snd', trackId: 't_a1', link: 'lk_1' }),
      target({ clipId: 'c_solo', startSeconds: 20 }),
    ];
    const plan = planMultiTrim(linked, 'out', -1, { minDurSeconds: MIN_DUR });
    expect(plan.ops.map((o) => o['clip'])).toEqual(['c_pic', 'c_solo']);
    // Alt (unlinked) turns propagation off, so it turns the dedupe off too.
    const alt = planMultiTrim(linked, 'out', -1, { minDurSeconds: MIN_DUR, unlinked: true });
    expect(alt.ops.map((o) => o['clip'])).toEqual(['c_pic', 'c_snd', 'c_solo']);
    expect(alt.ops.every((o) => o['unlinked'] === true)).toBe(true);
  });

  it('orders a RIPPLE trim right to left, so no op names a stale position', () => {
    const plan = planMultiTrim(pair, 'out', -1, { minDurSeconds: MIN_DUR, ripple: true });
    expect(plan.ops.map((o) => o['clip'])).toEqual(['c2', 'c1']);
    expect(plan.ops.every((o) => o['ripple'] === true)).toBe(true);
  });

  it('trims the head by the same delta, not to the same instant', () => {
    const plan = planMultiTrim(
      [target({ clipId: 'c1' }), target({ clipId: 'c2', startSeconds: 10, inSeconds: 4 })],
      'in',
      0.5,
      { minDurSeconds: MIN_DUR },
    );
    expect(plan.ops.map((o) => o['to'])).toEqual([0.5, 10.5]);
  });
});
