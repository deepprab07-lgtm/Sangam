/**
 * What the renderer does about colour, and — mostly — what it does not.
 *
 * The `.sangam` format now carries `bitDepth`, `workingSpace`, `outputSpace`
 * and `linearBlending` on a sequence, and `inputSpace` and `alphaMode` on a
 * media item. **The ffmpeg lane honours none of them.** They are reserved,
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
 * WHAT THIS BUILD ACTUALLY DOES, stated once:
 *
 *  - 8 bits per channel, throughout.
 *  - No colour management. Values mean whatever the source encoded them as.
 *  - **Composites in YUV**, which is not merely un-linear — it is further from
 *    correct than gamma-space compositing, and it is why the Rust compositor's
 *    straight-RGBA path needs a mean-error tolerance to be compared against it
 *    at all (docs/engineering/rendering.md).
 *  - Alpha is treated as straight everywhere.
 *
 * Each of those is a line in `colorDeviations()` the moment a document asks
 * for something else.
 */

import type { SangamDocument, Sequence } from '@sangam/formats';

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
export function colorDeviations(doc: SangamDocument, seq: Sequence): ColorDeviation[] {
  const out: ColorDeviation[] = [];
  const s = seq.settings;

  if (s.bitDepth !== undefined && s.bitDepth !== RENDERER_COLOR.bitDepth) {
    out.push({
      field: 'sequence.bitDepth',
      requested: `${s.bitDepth}-bit`,
      actual: '8-bit',
      note:
        'The ffmpeg lane is 8-bit throughout. Gradients will band where a deeper pipeline would ' +
        'not; higher depths land with the wgpu compositor.',
    });
  }
  if (s.workingSpace !== undefined && s.workingSpace !== RENDERER_COLOR.workingSpace) {
    out.push({
      field: 'sequence.workingSpace',
      requested: s.workingSpace,
      actual: 'none (values are used as encoded)',
      note:
        'There is no colour management yet, so no transform is applied and effects operate on the ' +
        'source’s own encoding.',
    });
  }
  if (s.outputSpace !== undefined && s.outputSpace !== (s.workingSpace ?? 'rec709')) {
    out.push({
      field: 'sequence.outputSpace',
      requested: s.outputSpace,
      actual: 'same as the working space',
      note: 'A separate delivery space needs the output transform, which is not built.',
    });
  }
  if (s.linearBlending === true) {
    out.push({
      field: 'sequence.linearBlending',
      requested: 'linear',
      actual: 'YUV',
      note:
        'Blend modes, and anything that mixes pixels, run in YUV — further from linear light than ' +
        'gamma-space compositing is. This is the single largest colour deviation in the renderer.',
    });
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
      if (media.inputSpace !== undefined && media.inputSpace !== 'unknown' && media.inputSpace !== 'rec709') {
        out.push({
          field: `media.${media.id}.inputSpace`,
          requested: media.inputSpace,
          actual: 'used as-is',
          note:
            `${media.path} is tagged ${media.inputSpace}, but no input transform is applied — a log ` +
            'or HDR source will look flat and washed until colour management lands.',
        });
      }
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

/** One line per deviation, for a warnings list an export or a tool returns. */
export function colorWarnings(doc: SangamDocument, seq: Sequence): string[] {
  return colorDeviations(doc, seq).map(
    (d) => `${d.field}: asked for ${d.requested}, rendered as ${d.actual} — ${d.note}`,
  );
}
