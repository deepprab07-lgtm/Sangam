/**
 * The RIG: one control driving three layers, and animating them together.
 *
 * A parameter link resolves at render time — the driven param's own stored
 * value is never touched — so nothing in the document says what the frame
 * should look like, and a link that silently stopped resolving would leave a
 * project that still opens, still validates, and renders every rigged layer at
 * whatever number the designer happened to type first. That failure is exactly
 * what a golden frame is for.
 *
 * Three white bars on a black frame, identical but for one thing: bar 1 is
 * unlinked and stays put, bars 2 and 3 have their `scale` driven by the same
 * `control.number`, bar 3 through a 0.5 multiplier. So one frame carries all
 * three facts at once:
 *
 *  - **the link drives** — bar 2 is not the size its own param says,
 *  - **the affine map applies** — bar 3 is half bar 2, not equal to it,
 *  - **it is a lens, not a rewrite** — bar 1, which shares the layout and the
 *    stored scale, is unchanged, so a link that leaked into the document (or a
 *    resolver that applied to everything) shows up as three equal bars.
 *
 * The CONTROL is keyframed, which is what makes the three frames differ: the
 * knob ramps 60 → 240 across the clip and every wired layer follows. That is
 * the whole promise of a rig, and it is invisible in any single frame.
 *
 * Deliberately synthetic rather than the sample clip. This case has to be
 * DIAGNOSTIC — the question is "is that rectangle the right SIZE", and a
 * measurable edge against black answers it in a way a night-time mountain road
 * cannot.
 */

import { fromSeconds as t } from '@sangam/formats';

export const name = 'rig';
export const settings = { width: 640, height: 360, fps: { num: 30, den: 1 }, sampleRate: 48000 };

export function* build({ ids }) {
  // A lane each: the three bars are simultaneous, and a track holds one clip
  // at a time. The fourth lane is the rig — After Effects' null layer.
  yield {
    label: 'four lanes: three bars and the rig',
    ops: [
      { op: 'add_track', kind: 'video' },
      { op: 'add_track', kind: 'video' },
      { op: 'add_track', kind: 'video' },
      { op: 'add_track', kind: 'video' },
    ],
    names: ['v1', 'v2', 'v3', 'v4'],
  };
  yield {
    // `index: -1` — add_shape_clip mints the virtual shape media first, and
    // the CLIP is the last id it creates.
    label: 'three identical bars, side by side, plus the invisible rig layer',
    ops: [
      {
        op: 'add_shape_clip', track: ids.v1, start: t(0), dur: t(4), shape: 'rectangle',
        width: 60, height: 60, x: -200, y: 0, fillColor: '0xFFFFFF',
      },
      {
        op: 'add_shape_clip', track: ids.v2, start: t(0), dur: t(4), shape: 'rectangle',
        width: 60, height: 60, x: 0, y: 0, fillColor: '0xFFFFFF',
      },
      {
        op: 'add_shape_clip', track: ids.v3, start: t(0), dur: t(4), shape: 'rectangle',
        width: 60, height: 60, x: 200, y: 0, fillColor: '0xFFFFFF',
      },
      {
        op: 'add_shape_clip', track: ids.v4, start: t(0), dur: t(4), shape: 'rectangle',
        width: 1, height: 1, opacity: 0,
      },
    ],
    names: [
      { key: 'loose', index: -1 },
      { key: 'driven', index: -1 },
      { key: 'halved', index: -1 },
      { key: 'rig', index: -1 },
    ],
  };
  yield {
    label: 'a transform on each bar, and the knob on the rig layer',
    ops: [
      { op: 'add_effect', clip: ids.loose, type: 'transform', params: { scale: 100 } },
      { op: 'add_effect', clip: ids.driven, type: 'transform', params: { scale: 100 } },
      { op: 'add_effect', clip: ids.halved, type: 'transform', params: { scale: 100 } },
      {
        op: 'add_effect', clip: ids.rig, type: 'control.number',
        params: { value: 100, label: 'Size', min: 0, max: 400 },
      },
    ],
    names: ['fxLoose', 'fxDriven', 'fxHalved', 'knob'],
  };
  yield {
    label: 'two bars wired to the knob, one of them through a half multiplier',
    ops: [
      { op: 'set_param_link', effect: ids.fxDriven, param: 'scale', from: ids.knob },
      { op: 'set_param_link', effect: ids.fxHalved, param: 'scale', from: ids.knob, scale: 0.5 },
    ],
  };
  yield {
    label: 'turn the knob across the clip — everything wired to it follows',
    ops: [
      {
        op: 'set_animation', effect: ids.knob, param: 'value',
        keyframes: [
          { t: t(0), value: 60, ease: 'linear' },
          { t: t(4), value: 240, ease: 'linear' },
        ],
      },
    ],
  };
}

/*
 * One thing in the recorded frames that reads as a bug and is not: the RIGHT
 * bar drifts outward as it grows. `transform` scales the LAYER about its
 * anchor, and the layer is the whole frame-sized canvas with the rectangle
 * drawn 200 px off-centre inside it — so scaling the layer scales that offset
 * too, exactly as After Effects does. The middle bar sits at the anchor and
 * therefore does not move, which is the control that proves it. Do not "fix"
 * this by re-recording.
 */
export const frames = [0.5, 2, 3.5];
