/**
 * Keyframe evaluation for the UI — a deliberate, tested MIRROR of
 * formats/src/animate.ts (`evaluateKeyframes` / `applyEase` / `bezierEase`).
 *
 * WHY THIS IS DUPLICATED
 * ----------------------
 * The UI may only take TYPES from '@sangam/formats': the package's runtime
 * module chain pulls in id.ts's `node:crypto` import, which is not
 * browser-bundlable (the same note lives at the top of
 * components/TransitionControls.tsx). So `import { evaluateKeyframes }` would
 * break the vite build. Rather than invent different easing math for the
 * Motion workspace's readouts — which would make the number next to a
 * property disagree with the rendered frame — this file mirrors the engine's
 * evaluator exactly, in ~50 lines of dependency-free math.
 *
 * CONTRACT (must stay in sync with formats/src/animate.ts):
 *   - times are CLIP-RELATIVE seconds;
 *   - before the first key and after the last one, the nearest key's value
 *     HOLDS (After Effects' behaviour outside the keyframe range);
 *   - a keyframe's `ease` describes how it interpolates toward the NEXT one;
 *   - 'hold' is a step (the left value until the next key lands).
 *
 * ONE KNOWING DIFFERENCE: the timeline summary carries `ease` but not custom
 * bezier handles, so ease 'bezier' is *displayed* here with the standard
 * ease_in_out handles. The engine still renders the authored handles — this
 * only affects the number shown beside the property row, never the picture.
 */

/** A keyframe exactly as the timeline summary reports it. */
export interface SummaryKeyframe {
  /** Seconds from the CLIP start. */
  atSeconds: number;
  value: number;
  /** hold | linear | ease_in | ease_out | ease_in_out | bezier. */
  ease: string;
}

const EASE_HANDLES: Record<string, [number, number, number, number]> = {
  ease_in: [0.42, 0, 1, 1],
  ease_out: [0, 0, 0.58, 1],
  ease_in_out: [0.42, 0, 0.58, 1],
  bezier: [0.42, 0, 0.58, 1],
};

function cubic(a: number, b: number, u: number): number {
  const v = 1 - u;
  return 3 * v * v * u * a + 3 * v * u * u * b + u * u * u;
}

/** Solve x(u) = targetX by bisection, then read y(u) — as formats does. */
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
export function easeProgress(progress: number, ease: string): number {
  const p = Math.min(1, Math.max(0, progress));
  if (ease === 'hold') return 0;
  if (ease === 'linear') return p;
  const handles = EASE_HANDLES[ease];
  // Unknown ease kinds (a newer document read by an older UI) degrade to
  // linear rather than throwing — forward-compatible, same as the renderer's
  // "unknown effect types are ignored" rule.
  return handles ? bezierEase(p, handles) : p;
}

/**
 * Value of a keyframe curve at `tInClip` seconds from the clip's start.
 * Returns 0 for an empty curve (no animation = nothing to evaluate; callers
 * fall back to the static effect param instead).
 */
export function keyframeValueAt(keyframes: readonly SummaryKeyframe[], tInClip: number): number {
  if (keyframes.length === 0) return 0;
  const first = keyframes[0]!;
  if (tInClip <= first.atSeconds) return first.value;
  const last = keyframes[keyframes.length - 1]!;
  if (tInClip >= last.atSeconds) return last.value;

  for (let i = 0; i < keyframes.length - 1; i++) {
    const a = keyframes[i]!;
    const b = keyframes[i + 1]!;
    if (tInClip < a.atSeconds || tInClip > b.atSeconds) continue;
    const span = b.atSeconds - a.atSeconds;
    if (span <= 0) return b.value;
    return a.value + (b.value - a.value) * easeProgress((tInClip - a.atSeconds) / span, a.ease);
  }
  return last.value;
}

/**
 * Insert (or replace) a keyframe at `atSeconds`, keeping the curve sorted.
 * "Replace" is within EPSILON — the engine rejects two keyframes sharing a
 * time (animation.duplicate_time), so editing a value at a playhead that is
 * already keyed must overwrite, never append.
 */
export const KEYFRAME_EPSILON = 1e-3;

export function upsertKeyframe(
  keyframes: readonly SummaryKeyframe[],
  atSeconds: number,
  value: number,
  ease = 'linear',
): SummaryKeyframe[] {
  const existing = keyframes.findIndex((k) => Math.abs(k.atSeconds - atSeconds) < KEYFRAME_EPSILON);
  const next =
    existing >= 0
      ? keyframes.map((k, i) => (i === existing ? { ...k, value } : k))
      : [...keyframes, { atSeconds, value, ease }];
  return [...next].sort((a, b) => a.atSeconds - b.atSeconds);
}
