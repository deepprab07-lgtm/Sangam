/**
 * Multi-clip trimming — the pure half.
 *
 * Dragging an edge with several clips selected trims EVERY selected clip's
 * matching edge, in one transactional `apply_edits` batch. Two decisions are
 * written down here because they are the whole feature:
 *
 * 1. **A set shares a DELTA, not an instant.** Clips at 0s and at 12s cannot
 *    both put their out-edge on one timeline position, so the gesture moves
 *    each edge by the same amount. (Linked A/V is the deliberate exception the
 *    engine already implements the other way: a partner's edge lands on the
 *    same INSTANT, because a pair trimmed to 4.0s is a pair that both end at
 *    4.0s. The two rules do not collide — see the dedupe below.)
 *
 * 2. **The delta is CLAMPED to what every member can take, and the readout
 *    says so.** The alternatives were: trim what fits and skip the rest
 *    (silently different from what the user dragged — the exact thing the
 *    honesty rule forbids), or refuse the whole gesture with a coded error
 *    (correct, and useless: you would drag 200px and get a red message).
 *    Clamping is what the slip and slide gestures already do, for the same
 *    reason, with the same live ±delta readout.
 *
 *    The clamp is NOT a substitute for the engine's checks. The batch is still
 *    all-or-nothing: every op carries an absolute `to`, and if the clamp was
 *    computed from a stale summary (another client edited between the drag and
 *    the drop) the engine refuses the whole batch with `trim.past_media_end`,
 *    `trim.inverted`, `track.overlap` or `track.locked` and nothing is applied.
 *    Nothing here can produce a half-trimmed timeline.
 */

import type { WireEditOp } from '../../shared/commands.ts';

export interface TrimTarget {
  clipId: string;
  trackId: string;
  /** Timeline seconds. */
  startSeconds: number;
  durationSeconds: number;
  /** Source in-point, seconds, and the playback speed it is read at. */
  inSeconds: number;
  speed: number;
  /**
   * Source length in seconds, or null when the source stretches freely
   * (stills, and the virtual text/shape/adjustment layers).
   */
  mediaDurationSeconds: number | null;
  /** The nearest neighbour edges on the same track; null when there is none. */
  prevEndSeconds: number | null;
  nextStartSeconds: number | null;
  /** Link group, when the clip is in one. */
  link?: string;
}

export interface TrimBounds {
  min: number;
  max: number;
}

const round3 = (n: number): number => Math.round(n * 1000) / 1000;

/**
 * How far ONE clip's edge can travel: the source it still has, the room its
 * neighbour leaves, the sequence start, and its own minimum duration.
 *
 * `delta` is signed in TIMELINE seconds and always means "the edge moves
 * right": for the in-edge, positive shortens the clip; for the out-edge,
 * positive lengthens it.
 */
export function trimBoundsFor(target: TrimTarget, edge: 'in' | 'out', minDurSeconds: number): TrimBounds {
  const end = target.startSeconds + target.durationSeconds;
  const speed = target.speed > 0 ? target.speed : 1;
  if (edge === 'in') {
    // Extending the head left needs source before the in-point AND room
    // before the clip: whichever runs out first, and never past 0.
    const sourceRoom = target.inSeconds / speed;
    const neighbourRoom = target.startSeconds - (target.prevEndSeconds ?? 0);
    return {
      min: -Math.min(sourceRoom, neighbourRoom),
      max: target.durationSeconds - minDurSeconds,
    };
  }
  const sourceRoom =
    target.mediaDurationSeconds === null
      ? Infinity
      : (target.mediaDurationSeconds - (target.inSeconds + target.durationSeconds * speed)) / speed;
  const neighbourRoom = target.nextStartSeconds === null ? Infinity : target.nextStartSeconds - end;
  return {
    min: -(target.durationSeconds - minDurSeconds),
    max: Math.max(0, Math.min(sourceRoom, neighbourRoom)),
  };
}

/**
 * The intersection: what EVERY member can take. An empty set is unbounded so
 * the caller's own clamping still applies.
 *
 * Neighbour room is measured against where a neighbour is NOW, which is exact
 * here rather than merely conservative: a trim moves the edge you grabbed and
 * nothing else, so a neighbour — selected or not — does not get out of the way.
 * The consequence, and it is the right one: a contiguous run of selected clips
 * cannot be extended into itself, because the clip next door really is in the
 * way. (A ripple trim is how you make room; see planMultiTrim's `ripple`.)
 */
export function trimDeltaBounds(
  targets: TrimTarget[],
  edge: 'in' | 'out',
  minDurSeconds: number,
): TrimBounds {
  let min = -Infinity;
  let max = Infinity;
  for (const target of targets) {
    const b = trimBoundsFor(target, edge, minDurSeconds);
    min = Math.max(min, b.min);
    max = Math.min(max, b.max);
  }
  // A set with no shared room at all still has to resolve to something: 0.
  if (min > max) return { min: 0, max: 0 };
  return { min, max };
}

export interface MultiTrimPlan {
  ops: WireEditOp[];
  /** The delta actually used, after clamping. */
  deltaSeconds: number;
  /** True when the drag asked for more than the set could take. */
  clamped: boolean;
  /** How many clips the batch trims (link partners follow without an op). */
  clipCount: number;
}

/**
 * One transactional batch of `trim_clip` ops, one per selected clip.
 *
 * Every op carries an ABSOLUTE `to` computed from the pre-drag summary — no op
 * refers to a position an earlier op in the same batch created — so the batch
 * means the same thing whatever order the engine applies it in. The one case
 * where order does matter is a RIPPLE trim, where each op shifts what follows
 * it: right-to-left ordering keeps every remaining op's `to` true, because a
 * ripple starting to the right of a clip cannot move that clip.
 *
 * LINK GROUPS ARE DEDUPED. A marquee over a V/A pair selects both halves, and
 * the engine already trims a linked partner to the same instant; emitting an op
 * for each half would trim the pair twice and let the second op's instant
 * overwrite the first's. One op per group, and the engine's own rule carries
 * the partner. `unlinked` (Alt) turns propagation off, so it also turns the
 * dedupe off — then each selected clip really is trimmed on its own.
 */
export function planMultiTrim(
  targets: TrimTarget[],
  edge: 'in' | 'out',
  requestedDelta: number,
  options: { minDurSeconds: number; ripple?: boolean; unlinked?: boolean } = { minDurSeconds: 1 / 30 },
): MultiTrimPlan {
  const bounds = trimDeltaBounds(targets, edge, options.minDurSeconds);
  const delta = Math.min(Math.max(requestedDelta, bounds.min), bounds.max);
  const clamped = Math.abs(delta - requestedDelta) > 1e-6;

  const unlinked = options.unlinked === true;
  const seenGroups = new Set<string>();
  const emitting: TrimTarget[] = [];
  for (const target of [...targets].sort((a, b) => a.startSeconds - b.startSeconds)) {
    if (!unlinked && target.link !== undefined) {
      if (seenGroups.has(target.link)) continue;
      seenGroups.add(target.link);
    }
    emitting.push(target);
  }
  const ordered = options.ripple === true ? [...emitting].reverse() : emitting;

  const ops: WireEditOp[] = ordered.map((target) => ({
    op: 'trim_clip',
    clip: target.clipId,
    edge,
    to: round3(
      edge === 'in'
        ? target.startSeconds + delta
        : target.startSeconds + target.durationSeconds + delta,
    ),
    ripple: options.ripple === true,
    ...(unlinked ? { unlinked: true } : {}),
  }));

  return { ops, deltaSeconds: round3(delta), clamped, clipCount: ops.length };
}
