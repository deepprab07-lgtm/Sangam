/**
 * The baseline: two clips of different sources, butt-cut. If this drifts,
 * something changed in decode, seek or the fit/letterbox maths — and every
 * other case is suspect too.
 */

import { fromSeconds as t } from '@sangam/formats';

export const name = 'cut';
export const settings = { width: 640, height: 360, fps: { num: 30, den: 1 }, sampleRate: 48000 };
export const media = { bars: 'bars.mp4', grad: 'gradient.mp4' };

export function* build({ media, ids }) {
  yield { label: 'V1', ops: [{ op: 'add_track', kind: 'video' }], names: ['v1'] };
  yield {
    label: 'two clips',
    ops: [
      { op: 'add_clip', track: ids.v1, media: media.bars, start: t(0), in: t(1), dur: t(2) },
      { op: 'add_clip', track: ids.v1, media: media.grad, start: t(2), in: t(0), dur: t(2) },
    ],
  };
}

/** Mid-first-clip, one frame either side of the cut, mid-second-clip. */
export const frames = [1, 1.9, 2.1, 3];
