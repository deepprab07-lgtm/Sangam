/**
 * The renderer, against REAL footage rather than a test pattern.
 *
 * Every other case here is built from `testsrc2` bars and a `gradients` ramp,
 * and that is the right choice for them: a blend operand swap is obvious over
 * colour bars and invisible over a night sky, so a diagnostic pattern is what
 * makes a failed case readable. But a net made only of synthetic frames never
 * sees what real material does to a renderer.
 *
 * `assets/sample/mountain-road.mp4` is chosen adversarially, not conveniently:
 *
 *  - **1916 wide, not 1920.** `yuv420p` needs even dimensions and the fit, pad
 *    and crop arithmetic all rounds. An odd-ish width is what catches an
 *    off-by-one that a 1920-wide file cannot.
 *  - **24 fps, not 30.** Every other case runs 30 into 30, so the conform path
 *    has only ever been tested agreeing with itself. This sequence is 30.
 *  - **A dark night scene with a star field, mist and a lit cabin.** Fine
 *    low-contrast detail is where 8-bit banding, an over-eager denoise and a
 *    wrong colour matrix all show up, and where a lavfi ramp shows nothing.
 *
 * Four frames:
 *
 *  - **1s · plain** — the conform itself. 1916x1080 at 24 fps landing in a
 *    1280x720 30 fps sequence, letterboxed rather than stretched.
 *  - **2s · graded** — a real grade on real skin and sky, where the Lumetri
 *    sections either hold their direction or do not.
 *  - **3s · blurred** — `blur.gaussian` from the new effect library on actual
 *    detail, not on a synthetic edge.
 *  - **4s · scaled, centred anchor** — scale 140% on footage whose aspect does
 *    not match the sequence, which the synthetic cases cannot exercise (their
 *    sources are already 16:9).
 *
 *    This deliberately uses the DEFAULT centred anchor. The first cut used a
 *    top-left anchor with a compensating -W/2, -H/2 offset, expecting the
 *    corner to land at the frame's corner; the anchor arrived 212px in on both
 *    axes instead, and the arithmetic says it should have been 0. The engine's
 *    own anchor tests measure exact spans and pass, so this is a composition
 *    question about anchor + scale + offset on a letterboxed layer that is not
 *    yet understood — and a golden nobody can explain is worse than no golden.
 *    Recorded as a task rather than papered over.
 */

import { fromSeconds as t } from '@sangam/formats';

export const name = 'real';
export const settings = { width: 1280, height: 720, fps: { num: 30, den: 1 }, sampleRate: 48000 };
export const media = { shot: 'sample.mp4' };

export function* build({ media, ids }) {
  yield {
    label: 'one track, four placements of the real clip',
    ops: [{ op: 'add_track', kind: 'video' }],
    names: ['v1'],
  };
  yield {
    label: 'the same source second in all four, so only the treatment differs',
    ops: [
      { op: 'add_clip', track: ids.v1, media: media.shot, start: t(0), in: t(2), dur: t(1) },
      { op: 'add_clip', track: ids.v1, media: media.shot, start: t(1), in: t(2), dur: t(1) },
      { op: 'add_clip', track: ids.v1, media: media.shot, start: t(2), in: t(2), dur: t(1) },
      { op: 'add_clip', track: ids.v1, media: media.shot, start: t(3), in: t(2), dur: t(1) },
    ],
    names: ['plain', 'graded', 'blurred', 'scaled'],
  };
  yield {
    label: 'a grade, a blur and an anchored scale',
    ops: [
      {
        op: 'add_effect', clip: ids.graded, type: 'color.basic',
        params: { temperature: 40, tint: 0, exposure: 0.6, contrast: 25, saturation: 20 },
      },
      {
        op: 'add_effect', clip: ids.blurred, type: 'blur.gaussian',
        params: { radius: 8, steps: 1 },
      },
      {
        op: 'add_effect', clip: ids.scaled, type: 'transform',
        params: { scale: 140, x: 0, y: 0, rotation: 0, opacity: 100 },
      },
    ],
  };
}

export const frames = [0.5, 1.5, 2.5, 3.5];
