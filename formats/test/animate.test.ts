import { describe, expect, it } from 'vitest';
import {
  applyEase,
  bezierEase,
  evaluateKeyframes,
  evaluateParamsAt,
  animationsForEffect,
  rt,
  type Animation,
  type Keyframe,
} from '../src/index.js';

const kf = (t: number, value: number, ease: Keyframe['ease'] = 'linear'): Keyframe => ({
  t: rt(Math.round(t * 1000), 1000),
  value,
  ease,
});

describe('easing', () => {
  it('linear is the identity; hold never advances', () => {
    expect(applyEase(0.25, 'linear')).toBeCloseTo(0.25, 9);
    expect(applyEase(0.99, 'hold')).toBe(0);
  });

  it('bezier is monotone, pinned at both ends, and symmetric for ease_in_out', () => {
    expect(bezierEase(0, [0.42, 0, 0.58, 1])).toBe(0);
    expect(bezierEase(1, [0.42, 0, 0.58, 1])).toBe(1);
    let prev = -1;
    for (let i = 0; i <= 20; i++) {
      const v = applyEase(i / 20, 'ease_in_out');
      expect(v).toBeGreaterThanOrEqual(prev);
      prev = v;
    }
    // Symmetric curve: f(0.5) is the midpoint, f(x) + f(1-x) == 1.
    expect(applyEase(0.5, 'ease_in_out')).toBeCloseTo(0.5, 3);
    expect(applyEase(0.3, 'ease_in_out') + applyEase(0.7, 'ease_in_out')).toBeCloseTo(1, 3);
  });

  it('ease_in starts slower than linear; ease_out starts faster', () => {
    expect(applyEase(0.25, 'ease_in')).toBeLessThan(0.25);
    expect(applyEase(0.25, 'ease_out')).toBeGreaterThan(0.25);
  });
});

describe('evaluateKeyframes', () => {
  const keys = [kf(0, 0), kf(2, 100)];

  it('interpolates linearly between keys and holds outside the range', () => {
    expect(evaluateKeyframes(keys, -1)).toBe(0);
    expect(evaluateKeyframes(keys, 0)).toBe(0);
    expect(evaluateKeyframes(keys, 1)).toBeCloseTo(50, 6);
    expect(evaluateKeyframes(keys, 2)).toBe(100);
    expect(evaluateKeyframes(keys, 99)).toBe(100);
  });

  it('hold keyframes step instead of ramping', () => {
    const held = [kf(0, 10, 'hold'), kf(2, 90)];
    expect(evaluateKeyframes(held, 1.99)).toBe(10);
    expect(evaluateKeyframes(held, 2)).toBe(90);
  });

  it('walks multi-segment curves and respects per-segment easing', () => {
    const multi = [kf(0, 0), kf(1, 10, 'hold'), kf(2, 20)];
    expect(evaluateKeyframes(multi, 0.5)).toBeCloseTo(5, 6);
    expect(evaluateKeyframes(multi, 1.5)).toBe(10); // held through the segment
    expect(evaluateKeyframes(multi, 2)).toBe(20);
  });

  it('a single keyframe is a constant', () => {
    expect(evaluateKeyframes([kf(1, 42)], 0)).toBe(42);
    expect(evaluateKeyframes([kf(1, 42)], 5)).toBe(42);
  });
});

describe('evaluateParamsAt', () => {
  const anim: Animation = {
    id: 'anim_1',
    effect: 'fx_1',
    param: 'saturation',
    keyframes: [kf(0, -100), kf(4, 100)],
  };

  it('substitutes animated params and leaves the rest untouched', () => {
    const params = { saturation: 0, contrast: 25, label: 'keep' };
    const out = evaluateParamsAt(params, [anim], 2);
    expect(out['saturation']).toBeCloseTo(0, 6);
    expect(out['contrast']).toBe(25);
    expect(out['label']).toBe('keep');
    // Pure: the input object is not mutated.
    expect(params.saturation).toBe(0);
  });

  it('returns the same object when nothing is animated', () => {
    const params = { saturation: 5 };
    expect(evaluateParamsAt(params, [], 1)).toBe(params);
  });

  it('animationsForEffect filters by effect id', () => {
    const other: Animation = { ...anim, id: 'anim_2', effect: 'fx_other' };
    const found = animationsForEffect({ anim_1: anim, anim_2: other }, 'fx_1');
    expect(found.map((a) => a.id)).toEqual(['anim_1']);
  });
});
