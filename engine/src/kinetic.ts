/**
 * Kinetic caption styles (Doc 01 §4.11) — "JSON presets driving native
 * per-word text layers, so after applying, every word is still editable".
 *
 * The eight ASS styles in `CAPTION_STYLES` are unchanged and still the fast
 * path (one caption track, one libass burn). These three are the other half of
 * §4.11: `add_kinetic_captions` expands a word list into REAL text layers, one
 * clip per word, each with a `text.basic` and one or more `text.animator`
 * effects whose range selectors are keyframed. Nothing is baked — after the
 * op, a word is a clip you can move, retime, recolour or re-animate.
 *
 * A style is pure data: base text params, animator params, and curves on the
 * animator params expressed as FRACTIONS of the word's own duration, so a
 * 0.25s word and a 1.2s word both read correctly.
 */

import type { EaseKind, KineticCaptionStyle } from '@sangam/formats';

export interface KineticCurvePoint {
  /** 0..1 of the word clip's duration. */
  at: number;
  value: number;
  ease: EaseKind;
}

export interface KineticAnimatorDef {
  params: Record<string, number | string | boolean>;
  /** Animator param → keyframes, timed as fractions of the clip duration. */
  curves?: Record<string, KineticCurvePoint[]>;
}

export interface KineticStyleDef {
  /** Human label for history entries. */
  label: string;
  text: Record<string, number | string | boolean>;
  animators: KineticAnimatorDef[];
}

const BASE_TEXT: Record<string, number | string | boolean> = {
  fontSize: 84,
  color: '0xFFFFFF',
  x: 0,
  y: 0,
  opacity: 100,
  borderWidth: 6,
  borderColor: '0x000000',
};

const SELECTOR_DEFAULTS: Record<string, number | string> = {
  selectorStart: 0,
  selectorEnd: 100,
  selectorOffset: 0,
  selectorUnits: 'percent',
  selectorShape: 'square',
  selectorEaseHigh: 0,
  selectorEaseLow: 0,
};

const ANIMATOR_DEFAULTS: Record<string, number> = {
  x: 0,
  y: 0,
  scale: 100,
  rotation: 0,
  opacity: 100,
  tracking: 0,
};

function animator(
  params: Record<string, number | string | boolean>,
  curves?: Record<string, KineticCurvePoint[]>,
): KineticAnimatorDef {
  const merged = { ...SELECTOR_DEFAULTS, ...ANIMATOR_DEFAULTS, ...params };
  return curves === undefined ? { params: merged } : { params: merged, curves };
}

export const KINETIC_STYLES: Record<KineticCaptionStyle, KineticStyleDef> = {
  /**
   * A scale-and-lift wave travelling through the word: a narrow square
   * selector sweeps from before the first character to past the last one, so
   * each character pops in turn. This is Doc 01's "Word Pop" as a real layer.
   */
  kinetic_word_pop: {
    label: 'Word Pop (kinetic)',
    text: { ...BASE_TEXT },
    animators: [
      animator(
        { selectorStart: 0, selectorEnd: 34, selectorOffset: -34, selectorShape: 'triangle', scale: 168, y: -16 },
        {
          selectorOffset: [
            { at: 0, value: -34, ease: 'ease_out' },
            { at: 0.7, value: 100, ease: 'linear' },
          ],
        },
      ),
    ],
  },

  /**
   * Characters appear one at a time, left to right: an animator that hides
   * everything inside its range, with the range's START sliding to the right
   * so characters fall out of it (and become visible) in order.
   */
  kinetic_typewriter: {
    label: 'Typewriter (kinetic)',
    text: { ...BASE_TEXT },
    animators: [
      animator(
        { selectorStart: 0, selectorEnd: 100, opacity: 0 },
        {
          selectorStart: [
            { at: 0, value: 0, ease: 'linear' },
            { at: 0.55, value: 100, ease: 'linear' },
          ],
        },
      ),
    ],
  },

  /**
   * Each character rises into place and fades up, left to right — the same
   * sliding-range trick, with position and opacity on one animator and an
   * eased selector so the tail of the word settles rather than snapping.
   */
  kinetic_rise: {
    label: 'Rise (kinetic)',
    text: { ...BASE_TEXT },
    animators: [
      animator(
        { selectorStart: 0, selectorEnd: 100, selectorEaseLow: 60, y: 58, opacity: 0, scale: 88 },
        {
          selectorStart: [
            { at: 0, value: 0, ease: 'ease_out' },
            { at: 0.45, value: 100, ease: 'linear' },
          ],
        },
      ),
    ],
  },
};
