/**
 * Blend modes composite in the right ORDER and the right space.
 *
 * This case exists because of a bug that shipped: ffmpeg's `blend` filter
 * takes the TOP layer as its FIRST input, the graph wired `[composite][layer]`,
 * and so every asymmetric mode — overlay, burn, dodge, subtract, hard/soft
 * light — read upside down. Nothing structural could see it: the document was
 * identical, the frame was not black, and the picture merely looked *plausibly
 * wrong*. Only a recorded frame catches that class of mistake.
 *
 * Three modes on three tracks, chosen so a swap of operands changes the
 * picture visibly:
 *
 *  - `multiply` is COMMUTATIVE, so it is the control: it must look the same
 *    whichever way round the operands go, and a change here means the geometry
 *    moved rather than the blend.
 *  - `overlay` is not — overlay(a,b) ≠ overlay(b,a) anywhere the two layers
 *    differ in luma, which colour bars over a gradient guarantee.
 *  - `subtract` is the sharpest of the three: swapping the operands clips to
 *    black in exactly the regions the correct order keeps.
 *
 * The two follow-on findings from the same fix are covered here too, because
 * both are invisible in a document and obvious in a frame: `blend` blends the
 * ALPHA plane as well, so a grain-extract of two opaque layers composited at
 * 50 % needs the format pinned after the blend; and the export path can no
 * longer gate with blend's own `enable` (a disabled filter passes its FIRST
 * input, which is now the layer).
 */

import { fromSeconds as t } from '@sangam/formats';

export const name = 'blend';
export const settings = { width: 640, height: 360, fps: { num: 30, den: 1 }, sampleRate: 48000 };
export const media = { bars: 'bars.mp4', grad: 'gradient.mp4' };

export function* build({ media, ids }) {
  yield {
    label: 'a base track and three blended layers',
    ops: [
      { op: 'add_track', kind: 'video' },
      { op: 'add_track', kind: 'video' },
    ],
    names: ['v1', 'v2'],
  };
  yield {
    label: 'gradient base, bars on top',
    ops: [
      { op: 'add_clip', track: ids.v1, media: media.grad, start: t(0), in: t(0), dur: t(6) },
      // Three consecutive placements of the same footage at the same source
      // time, so the ONLY difference between the three recorded frames is the
      // blend mode.
      { op: 'add_clip', track: ids.v2, media: media.bars, start: t(0), in: t(2), dur: t(2) },
      { op: 'add_clip', track: ids.v2, media: media.bars, start: t(2), in: t(2), dur: t(2) },
      { op: 'add_clip', track: ids.v2, media: media.bars, start: t(4), in: t(2), dur: t(2) },
    ],
    names: [undefined, 'top1', 'top2', 'top3'],
  };
  yield {
    label: 'multiply (commutative control), overlay, subtract',
    ops: [
      { op: 'set_clip_props', clip: ids.top1, blend: 'multiply' },
      { op: 'set_clip_props', clip: ids.top2, blend: 'overlay' },
      { op: 'set_clip_props', clip: ids.top3, blend: 'subtract' },
    ],
  };
}

export const frames = [1, 3, 5];
