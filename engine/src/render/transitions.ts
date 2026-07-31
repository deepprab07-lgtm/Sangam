/**
 * Transition support for the ffmpeg renderer: our curated kinds map onto
 * xfade transition names (the .sgfx WGSL programs replace this table when the
 * GPU compositor lands — the document format stays the same).
 */

import {
  add,
  cmp,
  lte,
  lt,
  sub,
  type Clip,
  type RationalTime,
  type SangamDocument,
  type Track,
  type Transition,
  type TransitionKind,
} from '@sangam/formats';

export const XFADE_BY_KIND: Record<TransitionKind, string> = {
  crossfade: 'fade',
  dip_black: 'fadeblack',
  dip_white: 'fadewhite',
  wipe_left: 'wipeleft',
  wipe_right: 'wiperight',
  wipe_up: 'wipeup',
  wipe_down: 'wipedown',
  slide_left: 'slideleft',
  slide_right: 'slideright',
  slide_up: 'slideup',
  slide_down: 'slidedown',
  smooth_left: 'smoothleft',
  smooth_right: 'smoothright',
  circle_open: 'circleopen',
  circle_close: 'circleclose',
  radial: 'radial',
  pixelize: 'pixelize',
  zoom_in: 'zoomin',
  dissolve: 'dissolve',
  distance: 'distance',
};

export interface ActiveTransition {
  transition: Transition;
  fromClip: Clip;
  toClip: Clip;
  /** Timeline time where the transition window begins (cut - dur/2). */
  windowStart: RationalTime;
  /** The cut time itself. */
  cutTime: RationalTime;
}

/** The transition (if any) sitting on the cut immediately after `clip` on `track`. */
export function transitionAfterClip(
  doc: SangamDocument,
  track: Track,
  clip: Clip,
): Transition | undefined {
  for (const tr of Object.values(doc.transitions ?? {})) {
    if (tr.track === track.id && tr.fromClip === clip.id) return tr;
  }
  return undefined;
}

/** The transition active on a track at time t, if t falls inside its window. */
export function transitionAt(
  doc: SangamDocument,
  track: Track,
  t: RationalTime,
): ActiveTransition | undefined {
  for (const tr of Object.values(doc.transitions ?? {})) {
    if (tr.track !== track.id) continue;
    const fromClip = doc.clips[tr.fromClip];
    if (!fromClip) continue;
    const cutTime = add(fromClip.start, fromClip.dur);
    const half: RationalTime = { num: tr.dur.num, den: tr.dur.den * 2 };
    const windowStart = sub(cutTime, half);
    const windowEnd = add(cutTime, half);
    if (!(lte(windowStart, t) && lt(t, windowEnd))) continue;
    // Incoming clip = the one starting exactly at the cut.
    const toClip = track.clips
      .map((cid) => doc.clips[cid])
      .filter((c): c is Clip => c !== undefined)
      .find((c) => cmp(c.start, cutTime) === 0);
    if (!toClip) continue;
    return { transition: tr, fromClip, toClip, windowStart, cutTime };
  }
  return undefined;
}

/**
 * Our blend-mode names → ffmpeg `blend` all_mode values (Doc 01 §4.10).
 * Names follow the Photoshop/AE vocabulary; the mapping is explicit so the
 * catalog can stay stable even if ffmpeg renames a mode.
 */
export const FFMPEG_BLEND_BY_MODE: Record<string, string> = {
  darken: 'darken',
  multiply: 'multiply',
  color_burn: 'burn',
  lighten: 'lighten',
  screen: 'screen',
  color_dodge: 'dodge',
  add: 'addition',
  overlay: 'overlay',
  soft_light: 'softlight',
  hard_light: 'hardlight',
  vivid_light: 'vividlight',
  linear_light: 'linearlight',
  pin_light: 'pinlight',
  hard_mix: 'hardmix',
  hard_overlay: 'hardoverlay',
  difference: 'difference',
  exclusion: 'exclusion',
  subtract: 'subtract',
  divide: 'divide',
  negation: 'negation',
  glow: 'glow',
  reflect: 'reflect',
  freeze: 'freeze',
  heat: 'heat',
  phoenix: 'phoenix',
  average: 'average',
  geometric: 'geometric',
  harmonic: 'harmonic',
  grain_merge: 'grainmerge',
  grain_extract: 'grainextract',
  stain: 'stain',
  bleach: 'bleach',
  extremity: 'extremity',
  soft_difference: 'softdifference',
  interpolate: 'interpolate',
  and: 'and',
  or: 'or',
  xor: 'xor',
};
