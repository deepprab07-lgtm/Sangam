/**
 * Karaoke captions across a cut. This case exists because of a real bug: word
 * times were left in SOURCE time, so captions drifted the moment a clip was
 * razored — valid document, valid filter graph, wrong picture.
 *
 * The frames straddle the cut deliberately: the same word must be lit before
 * and after it.
 */

import { fromSeconds as t } from '@sangam/formats';

export const name = 'captions';
export const settings = { width: 640, height: 360, fps: { num: 30, den: 1 }, sampleRate: 48000 };
export const media = { bars: 'bars.mp4' };

const WORDS = ['kya', 'haal', 'hai', 'doston', 'aaj', 'shuru'];

export function* build({ media, ids }) {
  yield { label: 'V1', ops: [{ op: 'add_track', kind: 'video' }], names: ['v1'] };
  yield {
    label: 'two clips from one source',
    ops: [
      { op: 'add_clip', track: ids.v1, media: media.bars, start: t(0), in: t(0), dur: t(2) },
      { op: 'add_clip', track: ids.v1, media: media.bars, start: t(2), in: t(4), dur: t(2) },
    ],
  };
  yield {
    label: 'karaoke captions',
    ops: [
      {
        op: 'add_caption_track',
        style: 'karaoke_fill',
        lang: 'hi-Latn',
        items: WORDS.map((text, i) => ({
          text,
          start: t(0.4 + i * 0.55),
          dur: t(0.5),
          line: Math.floor(i / 3),
        })),
      },
    ],
  };
}

export const frames = [0.6, 1.8, 2.2, 3.1];
