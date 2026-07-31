/**
 * Rational time for .sangam documents.
 *
 * All times are exact rationals {num, den} in SECONDS (e.g. frame 4020 at 30fps
 * is {num: 4020, den: 30}). Never float seconds: floats drift, and the engine
 * and an LLM patching the document must always agree on positions bit-for-bit.
 */

export interface RationalTime {
  num: number;
  den: number;
}

export function rt(num: number, den = 1): RationalTime {
  if (!Number.isInteger(num) || !Number.isInteger(den) || den <= 0) {
    throw new Error(`invalid rational time ${num}/${den}: integers with den > 0 required`);
  }
  return { num, den };
}

export function toSeconds(t: RationalTime): number {
  return t.num / t.den;
}

function gcd(a: number, b: number): number {
  a = Math.abs(a);
  b = Math.abs(b);
  while (b !== 0) {
    [a, b] = [b, a % b];
  }
  return a === 0 ? 1 : a;
}

export function normalize(t: RationalTime): RationalTime {
  const g = gcd(t.num, t.den);
  return { num: t.num / g, den: t.den / g };
}

export function add(a: RationalTime, b: RationalTime): RationalTime {
  return normalize(rt(a.num * b.den + b.num * a.den, a.den * b.den));
}

export function sub(a: RationalTime, b: RationalTime): RationalTime {
  return normalize(rt(a.num * b.den - b.num * a.den, a.den * b.den));
}

/** Scale by an integer rational factor (e.g. speed {num: 2, den: 1}). */
export function mul(a: RationalTime, factor: RationalTime): RationalTime {
  return normalize(rt(a.num * factor.num, a.den * factor.den));
}

export function cmp(a: RationalTime, b: RationalTime): -1 | 0 | 1 {
  const left = a.num * b.den;
  const right = b.num * a.den;
  return left < right ? -1 : left > right ? 1 : 0;
}

export function eq(a: RationalTime, b: RationalTime): boolean {
  return cmp(a, b) === 0;
}

export function lt(a: RationalTime, b: RationalTime): boolean {
  return cmp(a, b) < 0;
}

export function lte(a: RationalTime, b: RationalTime): boolean {
  return cmp(a, b) <= 0;
}

export function min(a: RationalTime, b: RationalTime): RationalTime {
  return lte(a, b) ? a : b;
}

export function max(a: RationalTime, b: RationalTime): RationalTime {
  return lte(a, b) ? b : a;
}

export const ZERO: RationalTime = { num: 0, den: 1 };

export function isNegative(t: RationalTime): boolean {
  return t.num < 0;
}

/** Snap a rational time to the nearest frame boundary of the given fps. */
export function snapToFrame(t: RationalTime, fps: RationalTime): RationalTime {
  const frames = Math.round((t.num * fps.num) / (t.den * fps.den));
  return normalize(rt(frames * fps.den, fps.num));
}

/** Parse float seconds into a rational at the given timebase (default 1/1000). */
export function fromSeconds(seconds: number, den = 1000): RationalTime {
  return normalize(rt(Math.round(seconds * den), den));
}
