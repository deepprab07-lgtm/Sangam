/**
 * A transition really mixes two shots, and the mix moves with time.
 *
 * Transitions are the largest piece of the renderer with no golden frame
 * behind them, and they fail in ways structural tests cannot see: the
 * document says "crossfade, 1s, after clip A" whichever way the `xfade`
 * offset is computed, whichever side is the first input, and whether or not
 * the handles either clip needs actually exist. Every one of those produces a
 * frame — a wrong one.
 *
 * A transition is CENTRED on the cut — both sides extend dur/2 into their
 * handles — so a 1 s crossfade at the 3 s cut occupies [2.5, 3.5]. That is
 * Premiere's grammar, and getting the centring wrong is the first thing this
 * case has to catch, which is why the samples straddle the window rather than
 * starting at the cut:
 *
 *   2.4  before it — pure bars, the control that says the transition did not
 *        leak outside itself
 *   2.6  early in the window, mostly bars
 *   3.0  the MIDDLE, at the cut, where a swapped input order or an off-by-half
 *        offset is most visible: both shots are at 50 %
 *   3.4  late in the window, mostly gradient
 *   6.0  the middle of the `wipe_left` on the SECOND cut
 *
 * The wipe is what pins that a transition can be a real geometric mix rather
 * than a dissolve wearing another name, and that a chained run holding two
 * DIFFERENT kinds still renders both.
 */

import { fromSeconds as t } from '@sangam/formats';

export const name = 'transition';
export const settings = { width: 640, height: 360, fps: { num: 30, den: 1 }, sampleRate: 48000 };
export const media = { bars: 'bars.mp4', grad: 'gradient.mp4' };

export function* build({ media, ids }) {
  yield { label: 'one video track', ops: [{ op: 'add_track', kind: 'video' }], names: ['v1'] };
  yield {
    label: 'three shots, each with handles on both sides',
    ops: [
      // in-points well inside the source so both sides have material to
      // extend into: a transition with no handle is a different bug, and the
      // engine refuses it rather than rendering something.
      { op: 'add_clip', track: ids.v1, media: media.bars, start: t(0), in: t(1), dur: t(3) },
      { op: 'add_clip', track: ids.v1, media: media.grad, start: t(3), in: t(1), dur: t(3) },
      { op: 'add_clip', track: ids.v1, media: media.bars, start: t(6), in: t(4), dur: t(2) },
    ],
    names: ['a', 'b', 'c'],
  };
  yield {
    label: 'crossfade then wipe, chained in one run',
    ops: [
      { op: 'add_transition', fromClip: ids.a, kind: 'crossfade', dur: t(1) },
      { op: 'add_transition', fromClip: ids.b, kind: 'wipe_left', dur: t(1) },
    ],
  };
}

export const frames = [2.4, 2.6, 3, 3.4, 6];
