/**
 * Track mattes: one layer cutting another.
 *
 * A mask cuts a layer with a SHAPE the document owns. A track matte cuts it
 * with another LAYER — so the cut can be textured, animated, tracked, or be
 * video. "Text filled with footage", the shape-driven reveal and the logo cut
 * from a gradient are all this one feature, and it is the technique that
 * separates a compositor from a trimmer.
 *
 * Why this needs a RECORDED frame rather than only unit assertions: the unit
 * tests sample two points and ask "is it green here, red there". That answers
 * *whether* the cut happened, and says nothing about its EDGE — whether the
 * boundary is where the matte's is, whether it is hard when the matte is hard
 * and soft when the matte is soft, or whether the alpha got flattened to a
 * one-bit stencil somewhere in the graph. Those are the failures that survive
 * a green test suite and are obvious the moment somebody looks.
 *
 * Four frames, each isolating one thing:
 *
 *  - **0.5s · luma** — colour bars cut by a heavily BLURRED white rectangle
 *    over the left half. The blur is the point: a luma matte is a continuous
 *    quantity, so the correct picture is bars at full strength on the left,
 *    the gradient alone on the right, and a wide soft band between them. A
 *    regression that thresholded the matte (or ran `alphaextract` on an opaque
 *    layer and got a flat 255) collapses that band to a hard line or loses the
 *    cut entirely, and both are visible at a glance.
 *  - **1.5s · luma_inverted** — the SAME matte and the same target, inverted.
 *    This frame's only job is to be the complement of the one before it. A
 *    build that ignored the `_inverted` suffix records two identical pictures,
 *    which no single frame can catch.
 *  - **2.5s · alpha, from a text layer** — the signature use: bars showing
 *    only inside the letterforms of "SANGAM", the gradient everywhere else.
 *    Anti-aliased type is also the hardest edge to get right, so this is where
 *    a flattened alpha shows up as jagged letters.
 *  - **3.5s · alpha_inverted, from a star** — a hole punched in the layer. The
 *    star is off-centre on purpose: a matte applied about the frame centre
 *    rather than at the matte layer's own position looks entirely reasonable
 *    until you compare where the hole is.
 *
 * In every frame the matte layer itself must be ABSENT from the picture. It is
 * on V3, above everything, and a build that composited it as well as using it
 * would put a white ramp, white type or a white star over the whole frame —
 * which is why the matte sources here are white rather than a colour that
 * could be mistaken for part of the design.
 *
 * All times stay inside the 8-second synthetic sources. The gradient source is
 * cached on disk between runs, so a case must never assume a longer one than
 * an older cache holds (case 12 recorded two frames against black that way).
 */

import { fromSeconds as t } from '@sangam/formats';

export const name = 'matte';
export const settings = { width: 640, height: 360, fps: { num: 30, den: 1 }, sampleRate: 48000 };
export const media = { bars: 'bars.mp4', grad: 'gradient.mp4' };

export function* build({ media, ids }) {
  yield {
    label: 'base, target and matte tracks',
    ops: [
      { op: 'add_track', kind: 'video' },
      { op: 'add_track', kind: 'video' },
      { op: 'add_track', kind: 'video' },
    ],
    names: ['v1', 'v2', 'v3'],
  };
  yield {
    label: 'a gradient base, and four placements of the same bars second above it',
    ops: [
      { op: 'add_clip', track: ids.v1, media: media.grad, start: t(0), in: t(0), dur: t(5) },
      // The same source second in all four, so the ONLY difference between the
      // recorded frames is the matte.
      { op: 'add_clip', track: ids.v2, media: media.bars, start: t(0), in: t(2), dur: t(1) },
      { op: 'add_clip', track: ids.v2, media: media.bars, start: t(1), in: t(2), dur: t(1) },
      { op: 'add_clip', track: ids.v2, media: media.bars, start: t(2), in: t(2), dur: t(1) },
      { op: 'add_clip', track: ids.v2, media: media.bars, start: t(3), in: t(2), dur: t(1) },
    ],
    names: [undefined, 'ramped', 'unramped', 'typed', 'holed'],
  };
  yield {
    label: 'four matte sources on V3: a luma ramp twice, type, and a star',
    ops: [
      // The luma matte is a WHITE RECTANGLE over the left half, blurred hard.
      // A blurred hard edge is the readable ramp: opaque left, transparent
      // right, and a wide soft band between them that a thresholding
      // regression collapses to a line. The imported gradient was the obvious
      // alternative and is a poor one — its two ends are 0x102030 and the
      // design red, a luma range of roughly 40..110, so every frame would be
      // a low-contrast half-dissolve where nothing reads.
      {
        op: 'add_shape_clip', track: ids.v3, start: t(0), dur: t(1),
        shape: 'rectangle', width: 300, height: 400, x: -170, y: 0,
        fillColor: '#FFFFFF', fillOpacity: 100,
      },
      {
        op: 'add_shape_clip', track: ids.v3, start: t(1), dur: t(1),
        shape: 'rectangle', width: 300, height: 400, x: -170, y: 0,
        fillColor: '#FFFFFF', fillOpacity: 100,
      },
      {
        op: 'add_text_clip', track: ids.v3, start: t(2), dur: t(1),
        text: 'SANGAM', fontSize: 96, color: '#FFFFFF',
      },
      {
        op: 'add_shape_clip', track: ids.v3, start: t(3), dur: t(1),
        shape: 'star', width: 220, height: 220, x: -140, y: -60,
        fillColor: '#FFFFFF', fillOpacity: 100,
      },
    ],
    names: [
      { key: 'mRamp', index: -1 },
      { key: 'mRamp2', index: -1 },
      { key: 'mText', index: -1 },
      { key: 'mStar', index: -1 },
    ],
  };
  yield {
    label: 'soften the two luma mattes so the cut has a readable edge',
    ops: [
      { op: 'add_effect', clip: ids.mRamp, type: 'blur.gaussian', params: { radius: 40, steps: 2 } },
      { op: 'add_effect', clip: ids.mRamp2, type: 'blur.gaussian', params: { radius: 40, steps: 2 } },
    ],
  };
  yield {
    label: 'the four modes',
    ops: [
      { op: 'set_clip_props', clip: ids.ramped, trackMatte: { source: ids.mRamp, mode: 'luma' } },
      { op: 'set_clip_props', clip: ids.unramped, trackMatte: { source: ids.mRamp2, mode: 'luma_inverted' } },
      { op: 'set_clip_props', clip: ids.typed, trackMatte: { source: ids.mText, mode: 'alpha' } },
      { op: 'set_clip_props', clip: ids.holed, trackMatte: { source: ids.mStar, mode: 'alpha_inverted' } },
    ],
  };
}

// Mid-slot, so a one-frame drift in either direction still lands on the
// intended clip rather than silently recording its neighbour.
export const frames = [0.5, 1.5, 2.5, 3.5];
