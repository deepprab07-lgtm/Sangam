/**
 * Rounded crop with feather (Doc 01 §4.8) over a second layer — the podcast
 * look. This is the case that catches compositing bugs: the corners must be
 * transparent enough to show the layer below, and the edge must be soft.
 *
 * A rounded crop that renders as a hard rectangle still "works" by every
 * structural test; only the picture says otherwise.
 */

import { fromSeconds as t } from '@sangam/formats';

export const name = 'crop';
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
    label: 'background + cropped foreground',
    ops: [
      { op: 'add_clip', track: ids.v1, media: media.grad, start: t(0), in: t(0), dur: t(3) },
      { op: 'add_clip', track: ids.v2, media: media.bars, start: t(0), in: t(1), dur: t(3) },
    ],
    names: [undefined, 'top'],
  };
  yield {
    label: 'rounded crop with feather',
    ops: [
      {
        op: 'set_clip_props',
        clip: ids.top,
        crop: { left: 0.15, top: 0.1, right: 0.15, bottom: 0.1, radius: 28, feather: 6 },
      },
    ],
  };
}

export const frames = [1.5];
