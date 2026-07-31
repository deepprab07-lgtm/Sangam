import { describe, expect, it } from 'vitest';
import {
  add,
  cmp,
  eq,
  fromSeconds,
  mul,
  normalize,
  rt,
  snapToFrame,
  sub,
  toSeconds,
} from '../src/time.js';

describe('rational time', () => {
  it('constructs and converts', () => {
    expect(toSeconds(rt(4020, 30))).toBe(134);
    expect(toSeconds(rt(1, 2))).toBe(0.5);
  });

  it('rejects invalid rationals', () => {
    expect(() => rt(1.5, 30)).toThrow();
    expect(() => rt(1, 0)).toThrow();
    expect(() => rt(1, -30)).toThrow();
  });

  it('adds and subtracts exactly', () => {
    expect(eq(add(rt(1, 30), rt(1, 30)), rt(2, 30))).toBe(true);
    expect(eq(add(rt(1, 30), rt(1, 25)), rt(11, 150))).toBe(true);
    expect(eq(sub(rt(1, 2), rt(1, 3)), rt(1, 6))).toBe(true);
  });

  it('normalizes to lowest terms', () => {
    expect(normalize(rt(60, 30))).toEqual({ num: 2, den: 1 });
    expect(normalize(rt(0, 30))).toEqual({ num: 0, den: 1 });
  });

  it('compares without float error', () => {
    // 0.1 + 0.2 !== 0.3 in floats; rationals get it right.
    const a = add(rt(1, 10), rt(2, 10));
    expect(eq(a, rt(3, 10))).toBe(true);
    expect(cmp(rt(1, 3), rt(1, 2))).toBe(-1);
    expect(cmp(rt(2, 4), rt(1, 2))).toBe(0);
  });

  it('multiplies by speed factors', () => {
    // 10s of timeline at 2x speed consumes 20s of source.
    expect(toSeconds(mul(rt(10, 1), rt(2, 1)))).toBe(20);
  });

  it('snaps to frame boundaries', () => {
    const fps = rt(30, 1);
    expect(snapToFrame(rt(1001, 30000), fps)).toEqual({ num: 1, den: 30 });
    expect(toSeconds(snapToFrame(fromSeconds(0.51), fps))).toBeCloseTo(0.5, 10);
  });

  it('parses float seconds at a fixed timebase', () => {
    expect(fromSeconds(1.5)).toEqual({ num: 3, den: 2 });
  });
});
