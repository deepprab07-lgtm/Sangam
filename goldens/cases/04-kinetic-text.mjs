/**
 * Kinetic type over a shape layer (Doc 01 §4.10 / §4.11).
 *
 * Why this case exists: per-character text is the one place in the renderer
 * where the picture depends on numbers we compute OURSELVES — glyph advances
 * read out of the font file, and a baseline expressed as `y = … - ascent`.
 * A wrong advance table or a lost `ascent` term does not fail the render, it
 * just puts the letters in the wrong place. Frames straddle the sweep of the
 * range selector so a character is caught mid-pop.
 *
 * The shape layer underneath is here for the same reason: its geometry is a
 * generated PNG, and a broken raster or a lost alpha channel would show up as
 * a black box rather than an error.
 */

import { fromSeconds as t } from '@sangam/formats';

export const name = 'kinetic';
export const settings = { width: 640, height: 360, fps: { num: 30, den: 1 }, sampleRate: 48000 };
export const media = { bars: 'bars.mp4' };

export function* build({ media, ids }) {
  yield { label: 'V1', ops: [{ op: 'add_track', kind: 'video' }], names: ['v1'] };
  yield { label: 'V2 (shape)', ops: [{ op: 'add_track', kind: 'video' }], names: ['v2'] };
  yield { label: 'V3 (captions)', ops: [{ op: 'add_track', kind: 'video' }], names: ['v3'] };

  yield {
    label: 'footage',
    ops: [{ op: 'add_clip', track: ids.v1, media: media.bars, start: t(0), in: t(0), dur: t(3) }],
  };

  yield {
    label: 'rounded caption plate',
    ops: [
      {
        op: 'add_shape_clip',
        track: ids.v2,
        start: t(0),
        shape: 'rectangle',
        dur: t(3),
        width: 380,
        height: 110,
        y: 90,
        radius: 34,
        fillColor: '0x0E0F12',
        fillOpacity: 85,
        strokeColor: '0xE5484D',
        strokeWidth: 4,
      },
    ],
  };

  yield {
    label: 'kinetic word-pop captions',
    ops: [
      {
        op: 'add_kinetic_captions',
        track: ids.v3,
        style: 'kinetic_word_pop',
        fontSize: 56,
        y: 90,
        words: [
          { text: 'kya', start: t(0), dur: t(0.8) },
          { text: 'haal', start: t(0.8), dur: t(0.8) },
          { text: 'doston', start: t(1.6), dur: t(1.4) },
        ],
      },
    ],
  };
}

// 0.3 catches the pop wave inside "kya", 1.1 inside "haal", 2.0 and 2.6 the
// start and the settled state of the longest word.
export const frames = [0.3, 1.1, 2.0, 2.6];
