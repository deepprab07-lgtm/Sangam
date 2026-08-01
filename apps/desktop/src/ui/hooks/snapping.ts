/**
 * Pure snapping math for timeline drags (Doc 04 §5: snapping magnetizes to
 * edit points, markers and the playhead but never force-closes gaps).
 *
 * All inputs are seconds; the snap radius is expressed in PIXELS so that the
 * magnet feel is constant across zoom levels. Kept free of React and DOM so
 * the tests can drive it directly.
 */

export type SnapKind = 'clip-edge' | 'marker' | 'playhead' | 'second';

export interface SnapContext {
  /** Candidate times from other clips' edges (starts and ends), seconds. */
  edges: number[];
  /**
   * Sequence marker times, seconds. Markers are why the magnet earns its
   * keep: a beat grid is a hundred candidates you want cuts to land on, and
   * hitting them by eye at 80 px/sec is not possible.
   */
  markers?: number[];
  /** Current playhead in seconds; null excludes it from the candidates. */
  playhead: number | null;
  /** Zoom, pixels per second — converts the pixel threshold into seconds. */
  pxPerSec: number;
  /** Snap radius in pixels; defaults to 8. */
  thresholdPx?: number;
}

export interface SnapResult {
  /** The (possibly) adjusted time, seconds. */
  time: number;
  snapped: boolean;
  kind: SnapKind | null;
  /** Distance to the winning candidate in pixels (Infinity when not snapped). */
  distancePx: number;
}

const DEFAULT_THRESHOLD_PX = 8;
const KIND_PRIORITY: Record<SnapKind, number> = { 'clip-edge': 0, marker: 1, playhead: 2, second: 3 };
const EPS = 1e-9;

function noSnap(time: number): SnapResult {
  return { time, snapped: false, kind: null, distancePx: Infinity };
}

/**
 * Snap a single point in time to the nearest candidate within the pixel
 * threshold. Candidates: other clips' edges, sequence markers, the playhead,
 * and the nearest whole second. Nearest wins; on a tie, clip edges beat
 * markers beat the playhead beat whole seconds.
 */
export function snapPoint(t: number, ctx: SnapContext): SnapResult {
  const thresholdPx = ctx.thresholdPx ?? DEFAULT_THRESHOLD_PX;
  const candidates: Array<{ time: number; kind: SnapKind }> = ctx.edges.map((time) => ({
    time,
    kind: 'clip-edge' as const,
  }));
  for (const time of ctx.markers ?? []) candidates.push({ time, kind: 'marker' });
  if (ctx.playhead !== null) candidates.push({ time: ctx.playhead, kind: 'playhead' });
  const wholeSecond = Math.round(t);
  if (wholeSecond >= 0) candidates.push({ time: wholeSecond, kind: 'second' });

  let best: { time: number; kind: SnapKind; distancePx: number } | null = null;
  for (const candidate of candidates) {
    const distancePx = Math.abs(candidate.time - t) * ctx.pxPerSec;
    if (distancePx > thresholdPx) continue;
    const beatsBest =
      best === null ||
      distancePx < best.distancePx - EPS ||
      (Math.abs(distancePx - best.distancePx) <= EPS && KIND_PRIORITY[candidate.kind] < KIND_PRIORITY[best.kind]);
    if (beatsBest) best = { time: candidate.time, kind: candidate.kind, distancePx };
  }
  if (best === null) return noSnap(t);
  return { time: best.time, snapped: true, kind: best.kind, distancePx: best.distancePx };
}

/**
 * Snap a whole clip being moved: BOTH its edges are magnetic. Returns the
 * adjusted START. The edge that lands closer to a candidate wins; when only
 * one edge finds a candidate, that edge decides.
 */
export function snapClipStart(start: number, dur: number, ctx: SnapContext): SnapResult {
  const byStart = snapPoint(start, ctx);
  const endResult = snapPoint(start + dur, ctx);
  const byEnd: SnapResult = endResult.snapped
    ? { time: endResult.time - dur, snapped: true, kind: endResult.kind, distancePx: endResult.distancePx }
    : noSnap(start);
  if (!byStart.snapped && !byEnd.snapped) return noSnap(start);
  if (byEnd.snapped && (!byStart.snapped || byEnd.distancePx < byStart.distancePx - EPS)) return byEnd;
  return byStart;
}
