/**
 * Pure mapping from detected cut ranges (SOURCE-media seconds) onto ONE
 * transactional apply_edits batch that removes them from the timeline.
 *
 * This is the filler-removal counterpart to silenceOps.ts, and it deliberately
 * reuses `planSilenceRemoval` for the hard part — mapping source ranges
 * through in-points, speed and cuts onto the clips that actually play that
 * media. What differs is how the plan is APPLIED:
 *
 *   Silence removal walks the plan with one apply_edits per split, because
 *   `split_clip` mints its new clip id at apply time and the next op has to
 *   name it (the documented "apply_edits cannot forward-reference ids created
 *   in the same batch" wart). That is N+1 round trips and N+1 undo entries.
 *
 *   Filler removal cannot work that way: a pass over someone's speech is a
 *   hundred small cuts, and a hundred half-applied edits is not something a
 *   creator can undo. So the plan is compiled into ops that name NO new ids:
 *
 *     trim_clip   the original clip becomes its FIRST kept segment (keeping
 *                 its id, effects, crop, speed, blend — nothing is recreated)
 *     add_clip    each LATER kept segment, at its final rippled position
 *     move_clip   every following clip on that track, to its final position
 *     delete_clip a clip whose every segment is filler
 *
 *   Ops are emitted left to right per track and every position is the FINAL
 *   one, so no intermediate state overlaps (`assertNoOverlap` runs per op,
 *   document validation runs once at the end of the batch).
 *
 * Two honest limits, reported rather than hidden (see CutRemovalPlan.skipped
 * and .warnings):
 *   - `add_clip` cannot set speed, so a clip that is speed-ramped AND needs
 *     more than one surviving segment is left alone instead of silently
 *     played back at 1x.
 *   - the minted segments are new clips: effects on the original stay with
 *     the first kept segment. Splitting (the silence path) copies them.
 */

import type { WireEditOp } from '../../shared/commands.ts';
import { tNow } from '../i18n.ts';
import { planSilenceRemoval, type SilenceInterval, type TimelineClipLite } from './silenceOps.ts';

export interface TimelineClipForCuts extends TimelineClipLite {
  /** Track the clip lives on — ripple and ordering are per track. */
  track: string;
  /** Effects on the clip; used only to warn that minted segments lose them. */
  fxCount?: number;
}

export interface CutRemovalPlan {
  /** One transactional apply_edits batch. Empty when there is nothing to cut. */
  ops: WireEditOp[];
  /** Timeline seconds actually removed. */
  removedSeconds: number;
  /** How many separate cuts land on the timeline. */
  cutCount: number;
  /** How many clips are touched. */
  clipCount: number;
  /** Clips deliberately left alone, with the reason. */
  skipped: Array<{ clipId: string; reason: string }>;
  /** Things the user should know before pressing apply. */
  warnings: string[];
}

const EPS = 1e-6;

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

/**
 * Compile detected source-media ranges into one edit batch.
 *
 * `cuts` are SOURCE-media seconds (what sangam_ai.fillers and
 * sangam_ai.silence both emit); `clips` is the whole timeline, not just the
 * clips of this media — the ripple has to move the ones after a cut too.
 */
export function planCutRemoval(
  mediaId: string,
  cuts: readonly SilenceInterval[],
  clips: readonly TimelineClipForCuts[],
): CutRemovalPlan {
  const mapped = planSilenceRemoval(mediaId, cuts, clips);
  const planByClip = new Map(mapped.clips.map((p) => [p.clipId, p]));

  const byTrack = new Map<string, TimelineClipForCuts[]>();
  for (const clip of clips) {
    const list = byTrack.get(clip.track);
    if (list === undefined) byTrack.set(clip.track, [clip]);
    else list.push(clip);
  }

  const ops: WireEditOp[] = [];
  const skipped: CutRemovalPlan['skipped'] = [];
  const warnings: string[] = [];
  let removedSeconds = 0;
  let cutCount = 0;
  let clipCount = 0;
  let lostEffects = 0;

  for (const list of byTrack.values()) {
    const ordered = [...list].sort((a, b) => a.start - b.start);
    // Seconds already removed to the LEFT of the cursor on this track.
    let shift = 0;

    for (const clip of ordered) {
      const plan = planByClip.get(clip.id);
      if (plan === undefined) {
        if (shift > EPS) ops.push({ op: 'move_clip', clip: clip.id, start: round6(clip.start - shift) });
        continue;
      }

      const bounds = [plan.clipStartSeconds, ...plan.splitPoints, plan.clipEndSeconds];
      const deleted = new Set(plan.deleteSegments);
      const kept: Array<[number, number]> = [];
      let removedHere = 0;
      for (let i = 0; i < bounds.length - 1; i++) {
        const segment: [number, number] = [bounds[i]!, bounds[i + 1]!];
        if (deleted.has(i)) {
          removedHere += segment[1] - segment[0];
          cutCount++;
        } else if (segment[1] - segment[0] > EPS) {
          kept.push(segment);
        }
      }

      // A speed-ramped clip whose cuts would need new segments: add_clip has
      // no speed field and ids cannot be forward-referenced inside a batch,
      // so the segments would silently play at 1x. Leave it, say so.
      if (kept.length > 1 && clip.speed !== 1) {
        skipped.push({
          clipId: clip.id,
          reason: tNow('fillers.skip.speed', { speed: clip.speed }),
        });
        cutCount -= plan.deleteSegments.length;
        if (shift > EPS) ops.push({ op: 'move_clip', clip: clip.id, start: round6(clip.start - shift) });
        continue;
      }

      clipCount++;
      removedSeconds += removedHere;

      if (kept.length === 0) {
        // Every segment is filler: the clip goes, and the ripple closes it.
        ops.push({ op: 'delete_clip', clip: clip.id, ripple: false });
        shift += removedHere;
        continue;
      }

      const [firstStart, firstEnd] = kept[0]!;
      // Trim the ORIGINAL clip down to the first kept segment — it keeps its
      // id, so effects/crop/blend/animation survive on it.
      let currentStart = clip.start;
      if (firstStart > plan.clipStartSeconds + EPS) {
        // An in-trim also MOVES the clip to the new in-edge (it is the same
        // timeline position), which is why the move below compares against
        // this, not against where the clip started the batch.
        ops.push({ op: 'trim_clip', clip: clip.id, edge: 'in', to: round6(firstStart) });
        currentStart = firstStart;
      }
      if (firstEnd < plan.clipEndSeconds - EPS) {
        ops.push({ op: 'trim_clip', clip: clip.id, edge: 'out', to: round6(firstEnd) });
      }
      // Its final position: everything removed before it on this track, plus
      // whatever was removed from its own head.
      let cursor = round6(clip.start - shift);
      if (Math.abs(cursor - currentStart) > EPS) {
        ops.push({ op: 'move_clip', clip: clip.id, start: cursor });
      }
      cursor = round6(cursor + (firstEnd - firstStart));

      if (kept.length > 1 && (clip.fxCount ?? 0) > 0) lostEffects++;

      for (const [segStart, segEnd] of kept.slice(1)) {
        ops.push({
          op: 'add_clip',
          track: clip.track,
          media: clip.media,
          start: cursor,
          in: round6(clip.in + (segStart - plan.clipStartSeconds) * clip.speed),
          dur: round6(segEnd - segStart),
        });
        cursor = round6(cursor + (segEnd - segStart));
      }

      shift += removedHere;
    }
  }

  // Warnings are shown to the user before anything is cut, so they are UI
  // chrome and get translated. The reasons inside them are translated at the
  // point they are produced, above.
  if (lostEffects > 0) {
    warnings.push(
      tNow(lostEffects === 1 ? 'fillers.warn.effectsOne' : 'fillers.warn.effectsMany', {
        count: lostEffects,
      }),
    );
  }
  if (skipped.length > 0) {
    warnings.push(
      tNow(skipped.length === 1 ? 'fillers.warn.skippedOne' : 'fillers.warn.skippedMany', {
        count: skipped.length,
        reasons: skipped.map((s) => s.reason).join('; '),
      }),
    );
  }

  return {
    ops,
    removedSeconds: round6(removedSeconds),
    cutCount,
    clipCount,
    skipped,
    warnings,
  };
}
