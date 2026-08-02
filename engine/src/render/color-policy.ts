/**
 * What the renderer does about colour, and what it still does not.
 *
 * ── THIS FILE USED TO SAY "NONE OF THEM" ───────────────────────────────────
 *
 * For a long stretch the `.sangam` format carried `bitDepth`, `workingSpace`,
 * `outputSpace`, `linearBlending`, `inputSpace` and `alphaMode`, and the
 * renderer honoured NOT ONE of them. That was the honest state and this module
 * was the saying of it. `color-pipeline.ts` changed the state: a declared
 * working space, bit depth, linear blending, input transform and output
 * transform are now real filters in the graph.
 *
 * So this module's job flipped. It no longer enumerates what is ignored from
 * first principles — it asks the PLAN what it could not do, and adds the
 * handful of deviations that survive whatever the plan achieved (alpha is
 * still treated as straight; the Rust compositor's own path is unchanged).
 * Two lists of what colour does would be exactly the drift the catalogue's
 * anti-drift rule exists to stop.
 *
 * The original reasoning, which still holds, on why the fields were reserved
 * because the format rules make the document final from day one and colour is
 * the one area where that really bites: a project graded in an undeclared
 * space cannot be reinterpreted later without changing how it looks. Getting
 * the fields in before anybody grades anything costs a schema revision; adding
 * them afterwards costs every project made in between.
 *
 * Reserving a field is only honest if setting it says so. This module is that
 * saying: it turns a document's colour declarations into a list of the ones
 * the current renderer is ignoring, in the same shape as `export_otio`'s drop
 * list and `import_captions`' estimate warnings. An agent that sets
 * `workingSpace: 'acescct'` and gets a silent success would go on to promise a
 * user an ACES pipeline, which does not exist.
 *
 * WHAT THIS BUILD ACTUALLY DOES when a document declares NOTHING — which is
 * every document written before these fields existed, and every Short somebody
 * cuts without thinking about colour:
 *
 *  - 8 bits per channel, throughout.
 *  - No transform. Values mean whatever the source encoded them as.
 *  - **Composites in YUV**, which is not merely un-linear — it is further from
 *    correct than gamma-space compositing, and it is why the Rust compositor's
 *    straight-RGBA path needs a mean-error tolerance to be compared against it
 *    at all (docs/engineering/rendering.md).
 *  - Alpha is treated as straight everywhere.
 *
 * That is the identity path, it is free, and it is deliberate. Declaring a
 * working space, a depth or linear blending opts INTO the pipeline; what the
 * pipeline could not deliver comes back through `plan.unmet` and lands here.
 */

import type { SangamDocument, Sequence } from '@sangam/formats';
import type { ColorPlan } from './color-pipeline.js';

/** One thing the document asked for that the renderer is not doing. */
export interface ColorDeviation {
  /** Where the setting lives, e.g. 'sequence.workingSpace'. */
  field: string;
  /** What the document asked for. */
  requested: string;
  /** What the renderer actually did instead. */
  actual: string;
  /** One sentence a user can act on. */
  note: string;
}

/** What the ffmpeg lane really is, regardless of what the document says. */
export const RENDERER_COLOR = {
  bitDepth: 8,
  workingSpace: 'rec709',
  blending: 'yuv',
  alphaMode: 'straight',
} as const;

/**
 * Every colour declaration this renderer is ignoring, for one sequence and the
 * media its clips read. Empty when the document asks for nothing unusual —
 * which is every document written before these fields existed.
 */
export function colorDeviations(
  doc: SangamDocument,
  seq: Sequence,
  plan?: ColorPlan,
): ColorDeviation[] {
  const out: ColorDeviation[] = [];

  /*
   * Whatever the PLAN could not honour, verbatim. When no plan is supplied —
   * a caller that only wants to know what a document asks for, without an
   * ffmpeg to ask — nothing is claimed either way rather than guessed.
   */
  for (const u of plan?.unmet ?? []) out.push({ ...u });

  // A plan that never ran means the renderer is the old one: everything
  // declared is being ignored, which is what this list said from the start.
  if (plan === undefined) {
    const s = seq.settings;
    if (s.bitDepth !== undefined && s.bitDepth !== RENDERER_COLOR.bitDepth) {
      out.push({
        field: 'sequence.bitDepth',
        requested: `${s.bitDepth}-bit`,
        actual: 'unknown without a renderer to ask',
        note: 'Call with the export’s ColorPlan to learn what actually happened.',
      });
    }
  }

  // Media the sequence actually reads, so an unused import cannot raise a
  // warning about a render it never touched.
  const seen = new Set<string>();
  for (const track of seq.tracks) {
    for (const clipId of track.clips) {
      const clip = doc.clips[clipId];
      if (!clip || seen.has(clip.media)) continue;
      seen.add(clip.media);
      const media = doc.media[clip.media];
      if (!media) continue;
      // ALPHA is the one media declaration the pipeline still cannot act on:
      // un-multiplying needs the compositor, not a colour transform.
      if (media.alphaMode === 'premultiplied') {
        out.push({
          field: `media.${media.id}.alphaMode`,
          requested: 'premultiplied',
          actual: 'treated as straight',
          note:
            `${media.path} will show a dark fringe at its edges. Un-multiplying needs the compositor.`,
        });
      }
    }
  }
  return out;
}

/**
 * True when the ffmpeg lane is compositing in YUV for this sequence — which
 * it does unless the document opted into a colour pipeline.
 *
 * Exposed because it is the single largest thing about this renderer that a
 * colourist would want to know, and it used to be reported only as a
 * consequence of asking for linear blending.
 */
export function compositesInYuv(plan?: ColorPlan): boolean {
  return plan?.active !== true;
}

/** One line per deviation, for a warnings list an export or a tool returns. */
export function colorWarnings(doc: SangamDocument, seq: Sequence, plan?: ColorPlan): string[] {
  return colorDeviations(doc, seq, plan).map(
    (d) => `${d.field}: asked for ${d.requested}, rendered as ${d.actual} — ${d.note}`,
  );
}
