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
 *  - **4s · scaled and anchored** — scale 140% about the layer's TOP-LEFT
 *    corner, with the position moved by -W/2, -H/2 so that corner lands at the
 *    frame's corner rather than its centre. On footage whose aspect does not
 *    match the sequence, which the synthetic cases cannot exercise (their
 *    sources are already 16:9).
 *
 *    The offset is what makes this frame worth recording. Anchored at the
 *    corner with position 0, the layer's top-left sits at the frame CENTRE and
 *    three-quarters of the picture is black — correct, and nearly information-
 *    free. Pushed to the corner, the frame stays full either way, so a
 *    regression that ignored the anchor and scaled about the centre gives the
 *    same brightness and a different crop.
 *
 *    A NOTE ON HOW THIS WAS ALMOST GOT WRONG. Recording it the first time, an
 *    edge-detection check said the layer began 212px in rather than at 0, and
 *    it was very nearly filed as an anchor bug. It was the CHECK that was
 *    wrong: it looked for the first pixel brighter than a threshold, and this
 *    clip opens on a shadowed cabin whose left columns are darker than that.
 *    On a bright source of identical shape the anchor lands at exactly 0, 0.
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
        // -W/2, -H/2 in sequence pixels: the anchored corner goes to the
        // frame's top-left instead of its centre.
        params: { scale: 140, x: -640, y: -360, rotation: 0, opacity: 100, anchorX: 0, anchorY: 0 },
      },
    ],
  };
}

export const frames = [0.5, 1.5, 2.5, 3.5];
