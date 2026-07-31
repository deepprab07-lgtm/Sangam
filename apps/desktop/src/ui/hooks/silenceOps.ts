/**
 * Pure mapping from sangam_ai.silence's detected silences (SOURCE-media
 * seconds) onto the timeline clips that play that media — the split points
 * and which resulting segments are silent. No I/O here: the AI Tools
 * workspace turns a plan into split_clip / delete_clip apply_edits batches
 * (split results mint new clip ids at apply time, so that part cannot be
 * pure — see AiToolsWorkspace.tsx's SilenceModule).
 *
 * Engine remap semantics (mirrors engine/src/timeline.ts remapWordsToTimeline):
 *   - a clip reads source range [in, in + dur*speed) of its media;
 *   - source silence [s, e) overlaps a clip when s < in + dur*speed && e > in;
 *   - a source time t maps to timeline position start + (t - in) / speed,
 *     clamped to the clip's own [start, start+dur) bounds.
 */

export interface SilenceInterval {
  /** Source-media seconds. */
  start: number;
  /** Source-media seconds. */
  dur: number;
}

export interface TimelineClipLite {
  id: string;
  media: string;
  /** Timeline seconds. */
  start: number;
  /** Timeline seconds. */
  dur: number;
  /** Source in-point, seconds. */
  in: number;
  /** Playback speed multiplier (1 = normal). */
  speed: number;
}

export interface SilenceRemovalClipPlan {
  clipId: string;
  clipStartSeconds: number;
  clipEndSeconds: number;
  /** Timeline seconds, strictly inside the clip, ascending — split_clip targets in order. */
  splitPoints: number[];
  /**
   * Indices into the (splitPoints.length + 1) segments produced by applying
   * those splits in order, left to right, that are silent and should be
   * deleted (with ripple) once the splits have landed.
   */
  deleteSegments: number[];
}

export interface SilenceRemovalPlan {
  /** Sum of silent seconds actually removable across every plan entry. */
  totalSilentSeconds: number;
  clips: SilenceRemovalClipPlan[];
}

const EPS = 1e-6;

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

/**
 * Maps detected silences onto every timeline clip of `mediaId`, producing a
 * per-clip split/delete plan. Clips that don't overlap any silence are
 * omitted from the result entirely.
 */
export function planSilenceRemoval(
  mediaId: string,
  silences: readonly SilenceInterval[],
  clips: readonly TimelineClipLite[],
): SilenceRemovalPlan {
  const plans: SilenceRemovalClipPlan[] = [];
  let totalSilentSeconds = 0;

  for (const clip of clips) {
    if (clip.media !== mediaId) continue;
    if (!(clip.speed > 0) || !(clip.dur > 0)) continue;

    const clipStart = clip.start;
    const clipEnd = clip.start + clip.dur;
    const sourceEnd = clip.in + clip.dur * clip.speed;

    // Map every overlapping silence into timeline space, clamped to the clip.
    const mapped: Array<[number, number]> = [];
    for (const sil of silences) {
      const s = sil.start;
      const e = sil.start + sil.dur;
      if (!(s < sourceEnd - EPS && e > clip.in + EPS)) continue; // no overlap
      const overlapStart = Math.max(s, clip.in);
      const overlapEnd = Math.min(e, sourceEnd);
      if (overlapEnd <= overlapStart + EPS) continue;
      let tlStart = clipStart + (overlapStart - clip.in) / clip.speed;
      let tlEnd = clipStart + (overlapEnd - clip.in) / clip.speed;
      tlStart = Math.min(Math.max(tlStart, clipStart), clipEnd);
      tlEnd = Math.min(Math.max(tlEnd, clipStart), clipEnd);
      if (tlEnd - tlStart > EPS) mapped.push([tlStart, tlEnd]);
    }
    if (mapped.length === 0) continue;

    // Merge overlapping/adjacent mapped intervals so segments come out disjoint.
    mapped.sort((a, b) => a[0] - b[0]);
    const merged: Array<[number, number]> = [];
    for (const [s, e] of mapped) {
      const last = merged[merged.length - 1];
      if (last !== undefined && s <= last[1] + EPS) {
        last[1] = Math.max(last[1], e);
      } else {
        merged.push([s, e]);
      }
    }

    // Split points: interval boundaries strictly inside the clip.
    const pointSet = new Set<number>();
    for (const [s, e] of merged) {
      if (s > clipStart + EPS && s < clipEnd - EPS) pointSet.add(round6(s));
      if (e > clipStart + EPS && e < clipEnd - EPS) pointSet.add(round6(e));
    }
    const splitPoints = [...pointSet].sort((a, b) => a - b);

    // Segments from [clipStart, ...splitPoints, clipEnd]; classify each by
    // whether its midpoint falls inside a merged silent interval.
    const bounds = [clipStart, ...splitPoints, clipEnd];
    const deleteSegments: number[] = [];
    let silentSecondsThisClip = 0;
    for (let i = 0; i < bounds.length - 1; i++) {
      const segStart = bounds[i]!;
      const segEnd = bounds[i + 1]!;
      const mid = (segStart + segEnd) / 2;
      const isSilent = merged.some(([s, e]) => mid > s - EPS && mid < e + EPS);
      if (isSilent) {
        deleteSegments.push(i);
        silentSecondsThisClip += segEnd - segStart;
      }
    }
    if (deleteSegments.length === 0) continue;

    totalSilentSeconds += silentSecondsThisClip;
    plans.push({
      clipId: clip.id,
      clipStartSeconds: clipStart,
      clipEndSeconds: clipEnd,
      splitPoints,
      deleteSegments,
    });
  }

  return { totalSilentSeconds: round6(totalSilentSeconds), clips: plans };
}

/** Accepts a plain number of seconds or an engine {num,den} rational. */
export function asSeconds(v: number | { num: number; den: number }): number {
  return typeof v === 'number' ? v : v.den !== 0 ? v.num / v.den : 0;
}
