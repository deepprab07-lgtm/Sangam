/**
 * NESTING: a clip that plays another sequence, composited down (Doc 01 §4.12).
 *
 * The inner sequence "Insert" is a CUT — bars for one second, then gradient.
 * The master holds one nest of it, starting at 0.5s and cropped to an inset
 * rounded rectangle so the black base shows around it.
 *
 * Two frames, chosen to fail loudly:
 *   0.9s → inner 0.4s → BARS inside the inset
 *   1.7s → inner 1.2s → GRADIENT inside the inset
 * Between them they pin the three things nesting has to get right and that no
 * structural test can see: the inner timeline is COMPOSITED (not just its
 * first source decoded), the nest maps outer time to INNER time through the
 * clip's start and in-point (get the offset wrong and 1.7s still shows bars),
 * and the nest is an ORDINARY layer afterwards (the crop reveals black around
 * it, exactly as it would on a camera clip).
 */

import { fromSeconds as t } from '@sangam/formats';

export const name = 'nested';
export const settings = { width: 640, height: 360, fps: { num: 30, den: 1 }, sampleRate: 48000 };
export const media = { bars: 'bars.mp4', grad: 'gradient.mp4' };

export function* build({ media, ids }) {
  yield {
    label: 'a second sequence',
    ops: [{ op: 'create_sequence', name: 'Insert', width: 640, height: 360 }],
    names: ['insert'],
  };
  yield {
    label: 'a track inside it',
    ops: [{ op: 'add_track', kind: 'video', sequence: ids.insert }],
    names: ['iv1'],
  };
  yield {
    label: 'bars then gradient, cut at 1s',
    ops: [
      { op: 'add_clip', track: ids.iv1, media: media.bars, start: t(0), in: t(1), dur: t(1) },
      { op: 'add_clip', track: ids.iv1, media: media.grad, start: t(1), in: t(0), dur: t(1) },
    ],
  };
  yield {
    // A sequence resolves by id OR by name — the reference an agent actually
    // has after reading get_project_summary.
    label: 'open Insert by name, then the master by id',
    ops: [
      { op: 'set_active_sequence', sequence: 'Insert' },
      { op: 'set_active_sequence', sequence: 's_main' },
    ],
  };
  yield {
    label: 'master track',
    ops: [{ op: 'add_track', kind: 'video' }],
    names: ['v1'],
  };
  yield {
    label: 'nest Insert at 0.5s',
    // created = [nest media, clip]; index -1 names the clip.
    ops: [{ op: 'add_nested_clip', track: ids.v1, sequence: ids.insert, start: t(0.5) }],
    names: [{ key: 'nest', index: -1 }],
  };
  yield {
    label: 'inset the nest so the base shows around it',
    ops: [
      {
        op: 'set_clip_props',
        clip: ids.nest,
        crop: { left: 0.2, top: 0.2, right: 0.2, bottom: 0.2, radius: 18 },
      },
    ],
  };
}

export const frames = [0.9, 1.7];
