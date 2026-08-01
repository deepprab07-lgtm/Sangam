/**
 * Text animators — After Effects' per-character animation model (Doc 01
 * §4.10, "Text animators (1.0)"), and the half of §4.11 that makes kinetic
 * caption styles real per-word layers instead of baked ASS presets.
 *
 * The model, in one sentence: a text layer carries one or more ANIMATORS;
 * each animator has a RANGE SELECTOR that produces an amount in 0..1 for
 * every character, and that amount scales the animator's property deltas for
 * that character.
 *
 * Everything here is pure maths with no DOM and no Node APIs, exactly like
 * animate.ts, so the engine, the renderer and (via a mirror) the UI all agree
 * on what character 3 of "namaste" is doing at 0.4s.
 *
 * The selector's own numbers (`start`, `end`, `offset`) are ordinary effect
 * params, so `set_animation` keyframes them like anything else — animating
 * `offset` is exactly how "the text flies in word by word" is authored.
 */

import { bezierEase } from './animate.js';

/**
 * How the amount falls off across the selected range.
 *
 *   square      1 inside the range, 0 outside (partial at the edges, so a
 *               moving range still animates smoothly)
 *   ramp_up     0 at the range start rising to 1 at its end
 *   ramp_down   1 at the range start falling to 0 at its end
 *   triangle    0 → 1 → 0 across the range
 *   smooth      the triangle with eased shoulders (raised cosine)
 */
export const RANGE_SHAPES = ['square', 'ramp_up', 'ramp_down', 'triangle', 'smooth'] as const;
export type RangeShape = (typeof RANGE_SHAPES)[number];

/**
 * `characters` measures start/end/offset in character indices; `percent`
 * measures them in percent of the layer's character count (After Effects'
 * "Index" and "Percentage" units).
 */
export const RANGE_UNITS = ['characters', 'percent'] as const;
export type RangeUnits = (typeof RANGE_UNITS)[number];

export interface RangeSelector {
  start: number;
  end: number;
  offset: number;
  units: RangeUnits;
  shape: RangeShape;
  /** 0..100 — eases the approach to full amount. */
  easeHigh: number;
  /** 0..100 — eases the departure from zero. */
  easeLow: number;
}

export const DEFAULT_RANGE_SELECTOR: RangeSelector = {
  start: 0,
  end: 100,
  offset: 0,
  units: 'percent',
  shape: 'square',
  easeHigh: 0,
  easeLow: 0,
};

/**
 * The properties an animator can drive. `x`/`y` are output pixels added to
 * the character's laid-out position, `scale` is a percentage the character
 * blends toward (100 = no change), `rotation` degrees, `opacity` a percentage
 * the character's opacity blends toward, `tracking` extra pixels of letter
 * spacing added after the character, `fillColor` a colour the character's
 * fill blends toward.
 */
export const TEXT_ANIMATOR_PROPERTIES = [
  'x',
  'y',
  'scale',
  'rotation',
  'opacity',
  'tracking',
] as const;
export type TextAnimatorProperty = (typeof TEXT_ANIMATOR_PROPERTIES)[number];

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

function shapeAt(shape: RangeShape, u: number): number {
  switch (shape) {
    case 'ramp_up':
      return u;
    case 'ramp_down':
      return 1 - u;
    case 'triangle':
      return 1 - Math.abs(2 * u - 1);
    case 'smooth':
      return (1 - Math.cos(2 * Math.PI * u)) / 2;
    default:
      // 'square' never reaches here — it is handled by the overlap branch.
      return 1;
  }
}

/**
 * Ease High / Ease Low as a cubic bezier on the raw amount. Both at 0 is the
 * identity (a straight ramp); Ease Low slides the lower handle right so the
 * amount leaves zero slowly, Ease High slides the upper handle left so it
 * arrives at one slowly. Reusing `bezierEase` keeps one easing solver in the
 * codebase.
 */
function applySelectorEase(amount: number, easeHigh: number, easeLow: number): number {
  const eh = clamp01(easeHigh / 100);
  const el = clamp01(easeLow / 100);
  if (eh === 0 && el === 0) return amount;
  return bezierEase(clamp01(amount), [el, 0, 1 - eh, 1]);
}

/**
 * The selector's amount for character `index` of a layer with `count`
 * characters, 0..1.
 *
 * A character occupies the half-open span [index, index+1) on the character
 * axis. The selector's range is [start+offset, end+offset] converted to that
 * axis. `square` returns how much of the character the range COVERS (which is
 * why sweeping the offset across a square selector still reads as a smooth
 * per-character animation); every other shape is sampled at the character's
 * centre and returns 0 when that centre is outside the range.
 */
export function selectorAmount(index: number, count: number, selector: RangeSelector): number {
  if (count <= 0 || index < 0 || index >= count) return 0;
  const unit = selector.units === 'percent' ? count / 100 : 1;
  const a = (selector.start + selector.offset) * unit;
  const b = (selector.end + selector.offset) * unit;
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);

  let raw: number;
  if (selector.shape === 'square') {
    raw = clamp01(Math.min(hi, index + 1) - Math.max(lo, index));
  } else {
    const span = hi - lo;
    if (span <= 0) return 0;
    const u = (index + 0.5 - lo) / span;
    if (u < 0 || u > 1) return 0;
    raw = clamp01(shapeAt(selector.shape, u));
  }
  return clamp01(applySelectorEase(raw, selector.easeHigh, selector.easeLow));
}

/** `selectorAmount` for every character, in order. */
export function selectorAmounts(count: number, selector: RangeSelector): number[] {
  return Array.from({ length: Math.max(0, count) }, (_, i) => selectorAmount(i, count, selector));
}

/** Coerce loose effect params into a selector, filling the defaults. */
export function readRangeSelector(
  params: Record<string, number | string | boolean>,
  prefix = 'selector',
): RangeSelector {
  const numOr = (key: string, fallback: number): number => {
    const v = params[`${prefix}${key}`];
    return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  };
  const shape = params[`${prefix}Shape`];
  const units = params[`${prefix}Units`];
  return {
    start: numOr('Start', DEFAULT_RANGE_SELECTOR.start),
    end: numOr('End', DEFAULT_RANGE_SELECTOR.end),
    offset: numOr('Offset', DEFAULT_RANGE_SELECTOR.offset),
    units: (RANGE_UNITS as readonly string[]).includes(units as string)
      ? (units as RangeUnits)
      : DEFAULT_RANGE_SELECTOR.units,
    shape: (RANGE_SHAPES as readonly string[]).includes(shape as string)
      ? (shape as RangeShape)
      : DEFAULT_RANGE_SELECTOR.shape,
    easeHigh: numOr('EaseHigh', 0),
    easeLow: numOr('EaseLow', 0),
  };
}

/**
 * The one-click kinetic caption styles (Doc 01 §4.11). Unlike the eight ASS
 * styles in CAPTION_STYLES — which stay exactly as they are — these expand
 * into real per-word TEXT LAYERS with animators, so every word remains a
 * normal, editable timeline object afterwards.
 */
export const KINETIC_CAPTION_STYLES = ['kinetic_word_pop', 'kinetic_typewriter', 'kinetic_rise'] as const;
export type KineticCaptionStyle = (typeof KINETIC_CAPTION_STYLES)[number];
