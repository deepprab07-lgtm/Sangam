/**
 * Keyframe evaluation — the animation core (Doc 01 §4.10, AE capability set).
 *
 * Pure math, no DOM and no Node APIs, so the engine, the renderer and the UI
 * graph editor all evaluate curves identically. Keyframe times are CLIP-
 * RELATIVE (seconds from the clip's start), so moving or rippling a clip
 * carries its animation with it and trimming never re-times the motion.
 *
 * Interpolation between keyframe i and i+1 is controlled by keyframe i's
 * `ease`; the value after the last keyframe (and before the first) is held,
 * matching After Effects' default behaviour outside the keyframe range.
 */

import { toSeconds, type RationalTime } from './time.js';

export type AnimationId = `anim_${string}`;

/**
 * 'hold' = step (no interpolation until the next key), 'linear' = constant
 * rate, ease_* = the standard smooth pairs, 'bezier' = author-controlled
 * cubic handles (the graph editor's general case).
 */
export type EaseKind = 'hold' | 'linear' | 'ease_in' | 'ease_out' | 'ease_in_out' | 'bezier';

export const EASE_KINDS = ['hold', 'linear', 'ease_in', 'ease_out', 'ease_in_out', 'bezier'] as const;

export interface Keyframe {
  /** Seconds from the clip's start (never absolute timeline time). */
  t: RationalTime;
  value: number;
  /** How this keyframe interpolates toward the NEXT one. */
  ease: EaseKind;
  /** Cubic-bezier control points [x1, y1, x2, y2] in normalized 0..1 space (ease 'bezier'). */
  bezier?: [number, number, number, number];
}

export interface Animation {
  id: AnimationId;
  /** The effect whose parameter this drives. */
  effect: string;
  /** Parameter name within that effect's params. */
  param: string;
  /** At least one keyframe, sorted by t (the engine keeps them sorted). */
  keyframes: Keyframe[];
}

/** Standard easing curves as cubic-bezier handles (CSS-equivalent). */
const EASE_HANDLES: Record<Exclude<EaseKind, 'hold' | 'linear' | 'bezier'>, [number, number, number, number]> = {
  ease_in: [0.42, 0, 1, 1],
  ease_out: [0, 0, 0.58, 1],
  ease_in_out: [0.42, 0, 0.58, 1],
};

function cubic(a: number, b: number, u: number): number {
  // Cubic bezier with endpoints fixed at 0 and 1: 3(1-u)²u·a + 3(1-u)u²·b + u³
  const v = 1 - u;
  return 3 * v * v * u * a + 3 * v * u * u * b + u * u * u;
}

/**
 * Solve the bezier for the parameter u where x(u) = targetX, then read y(u).
 * Bisection: monotone in x for valid handles (x1,x2 in 0..1), 32 iterations
 * puts the error well under a display pixel and stays branch-predictable.
 */
export function bezierEase(targetX: number, handles: [number, number, number, number]): number {
  const [x1, y1, x2, y2] = handles;
  if (targetX <= 0) return 0;
  if (targetX >= 1) return 1;
  let lo = 0;
  let hi = 1;
  let u = targetX;
  for (let i = 0; i < 32; i++) {
    const x = cubic(x1, x2, u);
    if (Math.abs(x - targetX) < 1e-6) break;
    if (x < targetX) lo = u;
    else hi = u;
    u = (lo + hi) / 2;
  }
  return cubic(y1, y2, u);
}

/** Normalized progress 0..1 mapped through a keyframe's easing. */
export function applyEase(progress: number, ease: EaseKind, bezier?: [number, number, number, number]): number {
  const p = Math.min(1, Math.max(0, progress));
  switch (ease) {
    case 'hold':
      return 0;
    case 'linear':
      return p;
    case 'bezier':
      return bezierEase(p, bezier ?? [0.42, 0, 0.58, 1]);
    default:
      return bezierEase(p, EASE_HANDLES[ease]);
  }
}

/**
 * Value of an animation at `tInClip` seconds from the clip start. Before the
 * first key and after the last, the nearest key's value holds.
 */
export function evaluateKeyframes(keyframes: readonly Keyframe[], tInClip: number): number {
  if (keyframes.length === 0) return 0;
  const first = keyframes[0]!;
  if (tInClip <= toSeconds(first.t)) return first.value;
  const last = keyframes[keyframes.length - 1]!;
  if (tInClip >= toSeconds(last.t)) return last.value;

  for (let i = 0; i < keyframes.length - 1; i++) {
    const a = keyframes[i]!;
    const b = keyframes[i + 1]!;
    const ta = toSeconds(a.t);
    const tb = toSeconds(b.t);
    if (tInClip < ta || tInClip > tb) continue;
    const span = tb - ta;
    if (span <= 0) return b.value;
    const eased = applyEase((tInClip - ta) / span, a.ease, a.bezier);
    return a.value + (b.value - a.value) * eased;
  }
  return last.value;
}

/** All animations driving a given effect, in document order. */
export function animationsForEffect(
  animations: Record<string, Animation> | undefined,
  effectId: string,
): Animation[] {
  if (!animations) return [];
  return Object.values(animations).filter((a) => a.effect === effectId);
}

/**
 * Effect params with every animated parameter replaced by its value at
 * `tInClip`. Params without an animation pass through untouched.
 */
export function evaluateParamsAt(
  params: Record<string, number | string | boolean>,
  animations: readonly Animation[],
  tInClip: number,
): Record<string, number | string | boolean> {
  if (animations.length === 0) return params;
  const out = { ...params };
  for (const anim of animations) {
    out[anim.param] = evaluateKeyframes(anim.keyframes, tInClip);
  }
  return out;
}
