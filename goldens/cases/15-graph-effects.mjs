/**
 * The GRAPH `.sgfx` effects: glow, soft focus and drop shadow.
 *
 * Every effect in the library before these was a linear filter chain, because
 * that is what a clip's chain is. These three split the layer, process a copy
 * and recombine — and the whole class was written down as unreachable until
 * the `branch`/`merge` step type landed.
 *
 * They are recorded on REAL footage rather than colour bars, and that is the
 * point of the case rather than a preference. The first glow shipped a bright
 * pass built from `lutyuv` on the luma plane alone, which zeroes a dark
 * pixel's brightness and leaves its CHROMA untouched; screened back, a night
 * scene came out violently magenta. Over `testsrc2` bars the same filter looks
 * like a perfectly reasonable bloom. A frame somebody looked at is what caught
 * it, and this case is that frame, kept.
 *
 * Four frames:
 *
 *  - **0.5s · plain** — the reference the other three are read against. A
 *    graph effect that silently did nothing would make one of the frames below
 *    identical to this one, which no per-effect threshold can tell you.
 *  - **1.5s · glow** — the mist and the sky bloom; the shadows do not move and
 *    the colour does not shift. The regression above is the whole frame going
 *    magenta, so it fails loudly rather than subtly.
 *  - **2.5s · soft focus** — a blurred copy laid back with soft light. It must
 *    NOT look like the glow: no bright-pass, so the midtones lift and the
 *    highlights do not blow. Two effects that both "blur and blend back" being
 *    the same picture would mean one of them is a duplicate wearing another
 *    name, and that is a thing only a side-by-side shows.
 *  - **3.5s · drop shadow on a rounded crop** — the case a drop shadow is
 *    actually for, and the one that forced `stage: 'post_geometry'`. At clip
 *    stage the effect sees a full-frame opaque picture, has no silhouette to
 *    cast, and the crop that would have given it one has not happened yet. The
 *    shadow must sit BEHIND the card and DOWN-RIGHT of it; a regression that
 *    put it on top, or centred it, is obvious here and invisible in any
 *    single-point assertion.
 *
 * The rounded crop is deliberately generous (18% a side, radius 40) so the
 * shadow falls into empty frame rather than off the edge — a shadow cropped
 * away by the frame boundary records as "no shadow" and reads as a bug.
 */

import { fromSeconds as t } from '@sangam/formats';

export const name = 'graphfx';
export const settings = { width: 640, height: 360, fps: { num: 30, den: 1 }, sampleRate: 48000 };
export const media = { shot: 'sample.mp4' };

export function* build({ media, ids }) {
  yield {
    label: 'one track, four placements of the real clip',
    ops: [{ op: 'add_track', kind: 'video' }],
    names: ['v1'],
  };
  yield {
    label: 'the same source second in all four, so only the effect differs',
    ops: [
      { op: 'add_clip', track: ids.v1, media: media.shot, start: t(0), in: t(2), dur: t(1) },
      { op: 'add_clip', track: ids.v1, media: media.shot, start: t(1), in: t(2), dur: t(1) },
      { op: 'add_clip', track: ids.v1, media: media.shot, start: t(2), in: t(2), dur: t(1) },
      { op: 'add_clip', track: ids.v1, media: media.shot, start: t(3), in: t(2), dur: t(1) },
    ],
    names: ['plain', 'glowing', 'softened', 'shadowed'],
  };
  yield {
    label: 'a rounded crop for the shadow to cast from',
    ops: [
      {
        op: 'set_clip_props', clip: ids.shadowed,
        crop: { left: 0.18, top: 0.18, right: 0.18, bottom: 0.18, radius: 40 },
      },
    ],
  };
  yield {
    label: 'glow, soft focus, drop shadow',
    ops: [
      {
        op: 'add_effect', clip: ids.glowing, type: 'stylize.glow',
        params: { threshold: 150, radius: 16, intensity: 70 },
      },
      {
        op: 'add_effect', clip: ids.softened, type: 'blur.soft_focus',
        params: { radius: 18, amount: 90 },
      },
      {
        op: 'add_effect', clip: ids.shadowed, type: 'stylize.drop_shadow',
        params: { offsetX: 18, offsetY: 18, softness: 10, opacity: 80 },
      },
    ],
  };
}

// Mid-slot, so a one-frame drift in either direction still lands on the
// intended clip rather than silently recording its neighbour.
export const frames = [0.5, 1.5, 2.5, 3.5];
