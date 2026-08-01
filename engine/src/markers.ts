/**
 * Beat markers (Doc 01 §6, "detect music beats; snap cuts/transitions to
 * beats"): the pure bridge between a `detect_beats` job result and the
 * document.
 *
 * This is deliberately a PURE function returning ONE `add_markers` op, not a
 * job-queue integration and not a loop of `add_marker`s:
 *
 *  - one op, one transaction. A 180 bpm track over three minutes is ~540
 *    beats; 540 separate ops would be 540 chances for the batch to fail
 *    halfway and 540 entries in the op log for a single user action.
 *  - re-running is safe. `add_markers` skips a time that already carries a
 *    marker, so detecting beats twice leaves one grid, not two.
 *  - pure means testable. The job plumbing (run_ai_job → get_job_status →
 *    result) lives in the host and the MCP server; all that has to cross the
 *    boundary is a list of times.
 */

import { fromSeconds, type MarkerColor, type RationalTime } from '@sangam/formats';
import type { EditOp } from './ops.js';

/**
 * What `python -m sangam_ai.beats` puts on stdout (ai-worker/src/sangam_ai/
 * beats.py): rational beat times plus the estimated tempo. Accepts plain
 * seconds too, because a caller reading a older/other detector should not have
 * to convert first.
 */
export interface BeatDetectionResult {
  beats: Array<RationalTime | number>;
  bpm?: number;
  backend?: string;
}

export interface BeatMarkerOptions {
  /** Marker colour for the grid; blue by default, to read apart from hand-placed cyan ones. */
  color?: MarkerColor;
  /** Name prefix; markers come out "Beat 1", "Beat 2", … */
  namePrefix?: string;
  /** Only keep every Nth beat (4 = downbeats of a 4/4 bar). Default 1. */
  everyNth?: number;
  /** Ignore beats past this time (seconds), e.g. the sequence duration. */
  untilSeconds?: number;
  /** Ignore beats before this time (seconds). */
  fromSeconds?: number;
}

function asRational(t: RationalTime | number): RationalTime {
  return typeof t === 'number' ? fromSeconds(t) : t;
}

/**
 * Turn a beat-detection result into ONE `add_markers` op ready for
 * `applyEdits`. Returns null when nothing survives the filters, so the caller
 * can say "no beats found" instead of sending an op the engine would reject.
 */
export function planBeatMarkers(
  result: BeatDetectionResult | Array<RationalTime | number>,
  options: BeatMarkerOptions = {},
): Extract<EditOp, { op: 'add_markers' }> | null {
  const beats = Array.isArray(result) ? result : result.beats;
  const everyNth = Math.max(1, Math.round(options.everyNth ?? 1));
  const from = options.fromSeconds ?? 0;
  const until = options.untilSeconds ?? Infinity;

  const seen = new Set<number>();
  const markers: Array<{ time: RationalTime; name: string }> = [];
  let kept = 0;
  beats.forEach((raw, i) => {
    if (i % everyNth !== 0) return;
    const time = asRational(raw);
    if (time.num < 0 || time.den <= 0) return;
    const seconds = time.num / time.den;
    if (seconds < from || seconds > until) return;
    // Two detected beats can round onto the same instant; the document allows
    // one marker per time, so collapse them here rather than lose the op.
    if (seen.has(seconds)) return;
    seen.add(seconds);
    kept++;
    markers.push({ time, name: `${options.namePrefix ?? 'Beat'} ${kept}` });
  });

  if (markers.length === 0) return null;
  return {
    op: 'add_markers',
    markers,
    color: options.color ?? 'blue',
    ...(options.namePrefix !== undefined ? { namePrefix: options.namePrefix } : {}),
  };
}
