/**
 * The `transform` effect actually transforms the layer.
 *
 * THIS CASE EXISTS BECAUSE `transform.scale` WAS COMPLETELY DEAD and nothing
 * noticed. The effect's filters were emitted into the clip's own chain, and
 * `fitFilter` — `force_original_aspect_ratio=decrease` — ran immediately
 * after and rescaled the layer straight back to the sequence box. Scale did
 * nothing at all; rotation turned the layer and then had its grown bounding
 * box shrunk to fit, so rotating a layer made it SMALLER.
 *
 * Every structural signal said it was fine. The document was right, the frame
 * was not black, the effect appeared in the filter graph, and the unit test
 * that claimed to cover it passed — vacuously, because its two sample points
 * ("red here, black there") held whether or not the scale did anything. What
 * catches this class of bug is a recorded frame someone looked at.
 *
 * Four frames, chosen so each failure mode is visible on its own:
 *
 *  - **1s · scale 50** — the layer must occupy a QUARTER of the frame area.
 *    If the fit is undoing the scale again, this frame is full-bleed and the
 *    diff is enormous rather than subtle.
 *  - **3s · scale 200** — the opposite direction. The layer is larger than
 *    the sequence and must simply fill it; a fit running afterwards would pull
 *    it back to exactly the 100% framing, which looks *plausible* and is
 *    wrong. This is the frame that would have caught the original bug in the
 *    direction nobody thinks to test.
 *  - **5s · rotation 45** — full-size and turned, with the frame corners the
 *    rotated rectangle no longer covers showing what is beneath. The regressed
 *    version renders a small tilted rectangle floating in the middle.
 *  - **7s · scale 60 + rotation 20 + offset** — the composed case, which pins
 *    the ORDER of scale, rotation and the compositing offset against each
 *    other. Any one of the three moving independently changes this frame.
 *
 * A gradient sits underneath throughout, so that "the layer got smaller" and
 * "the layer vanished" are different pictures rather than both being black.
 */

import { fromSeconds as t } from '@sangam/formats';

export const name = 'transform';
export const settings = { width: 640, height: 360, fps: { num: 30, den: 1 }, sampleRate: 48000 };
export const media = { bars: 'bars.mp4', grad: 'gradient.mp4' };

export function* build({ media, ids }) {
  yield {
    label: 'a base track and a transformed layer above it',
    ops: [
      { op: 'add_track', kind: 'video' },
      { op: 'add_track', kind: 'video' },
    ],
    names: ['v1', 'v2'],
  };
  yield {
    label: 'gradient base, four placements of the same bars footage',
    ops: [
      { op: 'add_clip', track: ids.v1, media: media.grad, start: t(0), in: t(0), dur: t(8) },
      // The same source time in all four, so the ONLY difference between the
      // recorded frames is the transform.
      { op: 'add_clip', track: ids.v2, media: media.bars, start: t(0), in: t(2), dur: t(2) },
      { op: 'add_clip', track: ids.v2, media: media.bars, start: t(2), in: t(2), dur: t(2) },
      { op: 'add_clip', track: ids.v2, media: media.bars, start: t(4), in: t(2), dur: t(2) },
      { op: 'add_clip', track: ids.v2, media: media.bars, start: t(6), in: t(2), dur: t(2) },
    ],
    names: [undefined, 'half', 'double', 'turned', 'composed'],
  };
  yield {
    label: 'scale down, scale up, rotate, and all three together',
    ops: [
      {
        op: 'add_effect', clip: ids.half, type: 'transform',
        params: { scale: 50, x: 0, y: 0, rotation: 0, opacity: 100 },
      },
      {
        op: 'add_effect', clip: ids.double, type: 'transform',
        params: { scale: 200, x: 0, y: 0, rotation: 0, opacity: 100 },
      },
      {
        op: 'add_effect', clip: ids.turned, type: 'transform',
        params: { scale: 100, x: 0, y: 0, rotation: 45, opacity: 100 },
      },
      {
        op: 'add_effect', clip: ids.composed, type: 'transform',
        params: { scale: 60, x: 120, y: -40, rotation: 20, opacity: 100 },
      },
    ],
  };
}

export const frames = [1, 3, 5, 7];
