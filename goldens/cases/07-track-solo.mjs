/**
 * Solo is real, and it is not mute wearing a different hat (Doc 01 §4.12).
 *
 * Same stack as 05-track-mute — full-frame bars on V2 over a gradient on V1 —
 * but NOTHING is muted here. V1 is SOLOED, so the compositor must drop V2's
 * picture anyway and record the gradient. The distinction matters: mute is a
 * property of the track that is hidden, solo is a property of a DIFFERENT
 * track, so a renderer that only ever looks at `track.muted` passes case 05
 * and fails this one.
 *
 * The counterfactual was rendered first: with neither flag set the frame is
 * colour bars.
 */

import { fromSeconds as t } from '@sangam/formats';

export const name = 'track-solo';
export const settings = { width: 640, height: 360, fps: { num: 30, den: 1 }, sampleRate: 48000 };
export const media = { bars: 'bars.mp4', grad: 'gradient.mp4' };

export function* build({ media, ids }) {
  yield {
    label: 'two video tracks',
    ops: [
      { op: 'add_track', kind: 'video' },
      { op: 'add_track', kind: 'video' },
    ],
    names: ['v1', 'v2'],
  };
  yield {
    label: 'gradient under full-frame bars',
    ops: [
      { op: 'add_clip', track: ids.v1, media: media.grad, start: t(0), in: t(0), dur: t(3) },
      { op: 'add_clip', track: ids.v2, media: media.bars, start: t(0), in: t(1), dur: t(3) },
    ],
  };
  yield {
    // Solo the BOTTOM track: V2 is not muted, it is merely not soloed.
    label: 'solo the gradient track',
    ops: [{ op: 'set_track_props', track: ids.v1, solo: true }],
  };
}

export const frames = [1.5];
