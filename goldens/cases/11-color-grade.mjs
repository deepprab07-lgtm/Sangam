/**
 * Colour grading actually changes the picture, in the direction it claims.
 *
 * The Lumetri sections are the largest body of effect code in the renderer and
 * nothing recorded a frame from them. They fail quietly: a slider mapped to
 * the wrong ffmpeg option, an inverted sense, a filter emitted at its neutral
 * value and therefore doing nothing, all produce a perfectly good frame.
 *
 * One of those has already happened. `color.basic`'s Temperature mapped +100
 * to 10000 K, which ffmpeg renders COOL, while Lumetri's +100 is WARM — the
 * slider was mirrored, and every project graded against it read backwards.
 * That is a one-line change with no structural signature at all.
 *
 * Three placements of the same source at the same source time, so the only
 * difference between the frames is the grade:
 *
 *   0.5  ungraded — the reference the other two are read against
 *   2.5  `color.basic` with all five sliders off neutral, Temperature POSITIVE
 *        (so the frame must be WARMER than the ungraded one, not cooler)
 *   4.5  `color.curves` — a second, independently-implemented grading section,
 *        so a regression in the shared plumbing shows up twice
 *
 * The gradient source is deliberate: colour bars are saturated primaries that
 * clip under a strong grade and hide small errors, while a smooth ramp shows a
 * shifted midtone immediately.
 */

import { fromSeconds as t } from '@sangam/formats';

export const name = 'grade';
export const settings = { width: 640, height: 360, fps: { num: 30, den: 1 }, sampleRate: 48000 };
export const media = { grad: 'gradient.mp4' };

export function* build({ media, ids }) {
  yield { label: 'one video track', ops: [{ op: 'add_track', kind: 'video' }], names: ['v1'] };
  yield {
    label: 'the same shot three times',
    ops: [
      { op: 'add_clip', track: ids.v1, media: media.grad, start: t(0), in: t(2), dur: t(2) },
      { op: 'add_clip', track: ids.v1, media: media.grad, start: t(2), in: t(2), dur: t(2) },
      { op: 'add_clip', track: ids.v1, media: media.grad, start: t(4), in: t(2), dur: t(2) },
    ],
    names: ['plain', 'basic', 'curves'],
  };
  yield {
    label: 'Basic Correction on the second, Curves on the third',
    ops: [
      {
        op: 'add_effect',
        clip: ids.basic,
        type: 'color.basic',
        params: {
          // Positive Temperature is WARM in Lumetri's sense. If this frame
          // ever comes back bluer than the ungraded one, the mapping has been
          // mirrored again.
          temperature: 60,
          tint: -20,
          exposure: 0.4,
          contrast: 25,
          saturation: -35,
        },
      },
      {
        op: 'add_effect',
        clip: ids.curves,
        type: 'color.curves',
        // Lifted shadows, rolled-off highlights: each value bends its point
        // by ±0.4 at ±100. The shape is ASYMMETRIC on purpose, so a curve
        // applied in reverse is visible rather than merely different.
        params: { blacks: 30, shadows: 45, mids: 0, highlights: -35, whites: -20 },
      },
    ],
  };
}

export const frames = [0.5, 2.5, 4.5];
