/**
 * Marquee (rubber-band) selection — the pure half.
 *
 * The gesture is the last multi-select verb Doc 01 §4.12 was missing, and the
 * only one that needs a pointer surface of its own rather than a modifier on an
 * existing one: it starts on EMPTY LANE SPACE, which until now handled nothing
 * at all. That is what keeps it out of the way of the four gestures the lanes
 * and their chips already own (scrub on the ruler, body drag / edge trim on a
 * chip, razor click, slip and slide) — a marquee can only begin where none of
 * them can.
 *
 * Geometry lives here, away from React, so the rules can be tested without a
 * DOM: which clips a rectangle catches is arithmetic, and the panel only has
 * to measure the rows once at drag start and hand them over.
 */

export interface MarqueeRect {
  /** Timeline seconds; already ordered (start <= end). */
  startSeconds: number;
  endSeconds: number;
  /** Pixels in the timeline canvas's own coordinate space, ordered. */
  top: number;
  bottom: number;
}

export interface MarqueeRowClip {
  id: string;
  startSeconds: number;
  durationSeconds: number;
}

export interface MarqueeRow {
  trackId: string;
  /** The row's vertical extent, canvas-relative pixels. */
  top: number;
  bottom: number;
  locked: boolean;
  clips: MarqueeRowClip[];
}

export interface MarqueeResult {
  /** Clips the rectangle caught, in timeline order. */
  ids: string[];
  /** Clips a LOCKED track kept out of the selection (reported, never silent). */
  skippedLocked: number;
}

/** Two pointer positions → an ordered rectangle. */
export function marqueeRect(
  a: { seconds: number; y: number },
  b: { seconds: number; y: number },
): MarqueeRect {
  return {
    startSeconds: Math.min(a.seconds, b.seconds),
    endSeconds: Math.max(a.seconds, b.seconds),
    top: Math.min(a.y, b.y),
    bottom: Math.max(a.y, b.y),
  };
}

/**
 * Every clip the rectangle TOUCHES — intersection, not containment, which is
 * what Premiere's marquee does and what "drag a box over three clips" means
 * when the box only clips their ends.
 *
 * LOCKED TRACKS ARE EXCLUDED, on purpose. Every op a multi-selection exists to
 * feed (delete, move, trim) is rejected with `track.locked` for the WHOLE
 * transactional batch if one member sits on a locked lane, so including them
 * would turn "box these six clips and delete" into a hard failure instead of
 * the obvious edit. Clicking a locked clip still selects it: a click is one
 * clip you asked for by name, a marquee is a region, and a locked lane is
 * precisely the region you said not to touch. The count comes back so the
 * panel can say so rather than leaving the user to wonder.
 */
export function clipsInMarquee(rect: MarqueeRect, rows: MarqueeRow[]): MarqueeResult {
  const hits: Array<{ id: string; at: number }> = [];
  let skippedLocked = 0;
  for (const row of rows) {
    // Rows are half-open vertically so a rectangle sitting exactly on the
    // boundary between two lanes catches one of them, not both.
    const rowTouched = rect.top < row.bottom && row.top < rect.bottom;
    if (!rowTouched) continue;
    for (const clip of row.clips) {
      const end = clip.startSeconds + clip.durationSeconds;
      if (!(rect.startSeconds < end && clip.startSeconds < rect.endSeconds)) continue;
      if (row.locked) {
        skippedLocked++;
        continue;
      }
      hits.push({ id: clip.id, at: clip.startSeconds });
    }
  }
  hits.sort((a, b) => a.at - b.at);
  return { ids: hits.map((h) => h.id), skippedLocked };
}

/**
 * What the selection becomes: a plain marquee REPLACES it, a shift-marquee
 * ADDs to what was selected when the drag began (After Effects and Premiere
 * both read shift as "and also these"). Members already in the base keep their
 * original click order, so the primary selection — the last id in the array,
 * which the Color and Motion panels grade — does not jump to a clip the box
 * merely brushed.
 */
export function marqueeSelection(base: string[], caught: string[], additive: boolean): string[] {
  if (!additive) return caught;
  const seen = new Set(base);
  return [...caught.filter((id) => !seen.has(id)), ...base];
}
