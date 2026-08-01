/**
 * Track mute is real, not a light on a button (Doc 01 §4.12).
 *
 * A full-frame bars clip sits on V2 over a gradient on V1, and V2 is muted
 * with `set_track_props`. The recorded frame must therefore be the GRADIENT.
 * If mute ever stops reaching the compositor the frame becomes colour bars —
 * a change no structural test would notice, because the document is identical
 * either way.
 */

import { fromSeconds as t } from '@sangam/formats';

export const name = 'track-mute';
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
    label: 'mute the top video track',
    ops: [{ op: 'set_track_props', track: ids.v2, muted: true }],
  };
}

export const frames = [1.5];
