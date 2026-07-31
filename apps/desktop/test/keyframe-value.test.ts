/**
 * Unit tests for src/ui/hooks/keyframeValue.ts — the UI's mirror of
 * formats/src/animate.ts (see that file's header for why it is duplicated).
 * These pin the contract the two must share: hold outside the range, ease
 * belongs to the LEFT keyframe, 'hold' is a step.
 */

import { describe, expect, it } from 'vitest';
import {
  easeProgress,
  keyframeValueAt,
  upsertKeyframe,
  type SummaryKeyframe,
} from '../src/ui/hooks/keyframeValue.ts';

const kf = (atSeconds: number, value: number, ease = 'linear'): SummaryKeyframe => ({
  atSeconds,
  value,
  ease,
});

describe('keyframeValueAt', () => {
  it('returns 0 for an empty curve', () => {
    expect(keyframeValueAt([], 1)).toBe(0);
  });

  it('holds the first value before the range and the last value after it', () => {
    const curve = [kf(1, 10), kf(3, 30)];
    expect(keyframeValueAt(curve, 0)).toBe(10);
    expect(keyframeValueAt(curve, -5)).toBe(10);
    expect(keyframeValueAt(curve, 3)).toBe(30);
    expect(keyframeValueAt(curve, 99)).toBe(30);
  });

  it('interpolates linearly between two keyframes', () => {
    const curve = [kf(0, 0), kf(4, 100)];
    expect(keyframeValueAt(curve, 0)).toBe(0);
    expect(keyframeValueAt(curve, 1)).toBeCloseTo(25, 6);
    expect(keyframeValueAt(curve, 2)).toBeCloseTo(50, 6);
    expect(keyframeValueAt(curve, 4)).toBe(100);
  });

  it("'hold' steps: the left value stands until the next keyframe lands", () => {
    const curve = [kf(0, 0, 'hold'), kf(2, 100)];
    expect(keyframeValueAt(curve, 0.5)).toBe(0);
    expect(keyframeValueAt(curve, 1.999)).toBe(0);
    expect(keyframeValueAt(curve, 2)).toBe(100);
  });

  it('walks multi-segment curves, each segment using its own left ease', () => {
    const curve = [kf(0, 0, 'hold'), kf(2, 50, 'linear'), kf(4, 100)];
    expect(keyframeValueAt(curve, 1)).toBe(0); // held
    expect(keyframeValueAt(curve, 3)).toBeCloseTo(75, 6); // linear half-way
  });

  it('eases stay inside the segment and hit both endpoints exactly', () => {
    for (const ease of ['ease_in', 'ease_out', 'ease_in_out', 'bezier']) {
      const curve = [kf(0, 0, ease), kf(1, 100)];
      expect(keyframeValueAt(curve, 0)).toBe(0);
      expect(keyframeValueAt(curve, 1)).toBe(100);
      const mid = keyframeValueAt(curve, 0.5);
      expect(mid).toBeGreaterThan(0);
      expect(mid).toBeLessThan(100);
    }
    // ease_in starts slow, ease_out starts fast — the ordering is the point.
    const inCurve = [kf(0, 0, 'ease_in'), kf(1, 100)];
    const outCurve = [kf(0, 0, 'ease_out'), kf(1, 100)];
    expect(keyframeValueAt(inCurve, 0.25)).toBeLessThan(keyframeValueAt(outCurve, 0.25));
  });

  it('degrades an unknown ease kind to linear rather than throwing', () => {
    expect(keyframeValueAt([kf(0, 0, 'wobble'), kf(2, 100)], 1)).toBeCloseTo(50, 6);
  });

  // The engine rejects duplicate times (animation.duplicate_time), so this is
  // only about never dividing by a zero-length span.
  it('duplicate keyframe times resolve to the first value instead of NaN', () => {
    expect(keyframeValueAt([kf(1, 10), kf(1, 90)], 1)).toBe(10);
    expect(keyframeValueAt([kf(0, 0), kf(1, 10), kf(1, 90), kf(2, 100)], 1)).toBe(10);
  });
});

describe('easeProgress', () => {
  it('clamps progress into 0..1', () => {
    expect(easeProgress(-1, 'linear')).toBe(0);
    expect(easeProgress(2, 'linear')).toBe(1);
  });

  it('hold is always 0 progress', () => {
    expect(easeProgress(0.9, 'hold')).toBe(0);
  });
});

describe('upsertKeyframe', () => {
  it('inserts in time order', () => {
    const out = upsertKeyframe([kf(0, 0), kf(4, 100)], 2, 50);
    expect(out.map((k) => k.atSeconds)).toEqual([0, 2, 4]);
    expect(out[1]?.value).toBe(50);
  });

  it('replaces the value of a keyframe already at that time, keeping its ease', () => {
    const out = upsertKeyframe([kf(0, 0, 'hold'), kf(4, 100)], 0, 25);
    expect(out).toHaveLength(2);
    expect(out[0]).toEqual({ atSeconds: 0, value: 25, ease: 'hold' });
  });

  it('treats sub-millisecond neighbours as the same time (no duplicate_time)', () => {
    const out = upsertKeyframe([kf(1, 10)], 1.0000001, 20);
    expect(out).toHaveLength(1);
    expect(out[0]?.value).toBe(20);
  });

  it('does not mutate the input curve', () => {
    const curve = [kf(0, 0)];
    upsertKeyframe(curve, 1, 5);
    expect(curve).toHaveLength(1);
  });
});
