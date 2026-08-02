/**
 * DEVANAGARI KINETIC CAPTIONS — the wedge, pinned as pixels.
 *
 * `feature-spec.md` §4.5 named this the worst gap in the text engine: *"Complex
 * scripts fall back to whole-line animation — which means Hinglish in
 * Devanagari cannot use per-character caption styles, and that is the wedge."*
 * A Hindi creator got one sliding block of text where an English creator got
 * Word Pop. The akshara path fixed it, and this case is the frame that says so.
 *
 * There is no assertion that can replace looking at this one. Devanagari fails
 * in ways a threshold cannot describe: a matra drawn on the wrong side of its
 * consonant, a dotted circle where a mark lost its base, a conjunct split into
 * two half-glyphs, or the tofu boxes you get when the layer draws with a font
 * that cannot render the script. Every one of those renders happily, exits
 * zero, and is wrong. So the frames are recorded and READ.
 *
 * Three lines, chosen for what each can break:
 *
 *  - **नमस्ते** — a conjunct (स् + त). If the cluster rule split at the virama
 *    this comes back as स् ते with a floating halant, or worse, as two
 *    separate boxes. It must read as one word.
 *  - **kya हाल hai** — the MIXED line, and the one that caught a real bug. No
 *    bundled face carries both Latin and Devanagari, and one `drawtext` means
 *    one font, so this used to draw the Latin and box the Devanagari. A split
 *    layout is one draw per unit, so each unit now picks the face that can
 *    render it. If that regresses, the middle word turns to boxes and nothing
 *    else changes — obvious here, invisible in a warning count.
 *  - **हिंदी** — an anusvara and two matras, no conjunct. The matra ि is typed
 *    after its consonant and drawn BEFORE it; if the units were code points
 *    rather than aksharas this reorders into nonsense.
 *
 * The animator sweeps the first half of each line, so the frames also show
 * that the clusters move INDEPENDENTLY — which is the whole feature. A
 * regression to whole-line animation shows up as the entire line dimming
 * together instead of the leading aksharas.
 */

import { fromSeconds as t } from '@sangam/formats';

export const name = 'devanagari';
export const settings = { width: 640, height: 360, fps: { num: 30, den: 1 }, sampleRate: 48000 };

export function* build({ ids }) {
  yield {
    label: 'a lane per line',
    ops: [
      { op: 'add_track', kind: 'video' },
      { op: 'add_track', kind: 'video' },
      { op: 'add_track', kind: 'video' },
    ],
    names: ['v1', 'v2', 'v3'],
  };
  yield {
    // `index: -1` — add_text_clip mints the virtual text media first.
    label: 'conjunct, mixed Hinglish, and matras',
    ops: [
      { op: 'add_text_clip', track: ids.v1, start: t(0), dur: t(3), text: 'नमस्ते',
        fontSize: 64, color: '0xFFFFFF', y: -90 },
      { op: 'add_text_clip', track: ids.v2, start: t(0), dur: t(3), text: 'kya हाल hai',
        fontSize: 64, color: '0xFFFFFF', y: 0 },
      { op: 'add_text_clip', track: ids.v3, start: t(0), dur: t(3), text: 'हिंदी',
        fontSize: 64, color: '0xFFFFFF', y: 90 },
    ],
    names: [
      { key: 'greet', index: -1 },
      { key: 'mixed', index: -1 },
      { key: 'hindi', index: -1 },
    ],
  };
  yield {
    label: 'a selector sweeping the first half of each line',
    ops: [
      { op: 'add_text_animator', clip: ids.greet, selectorStart: 0, selectorEnd: 50,
        selectorUnits: 'percent', y: -26, opacity: 60 },
      { op: 'add_text_animator', clip: ids.mixed, selectorStart: 0, selectorEnd: 50,
        selectorUnits: 'percent', y: -26, opacity: 60 },
      { op: 'add_text_animator', clip: ids.hindi, selectorStart: 0, selectorEnd: 50,
        selectorUnits: 'percent', y: -26, opacity: 60 },
    ],
    names: ['aGreet', 'aMixed', 'aHindi'],
  };
  yield {
    label: 'sweep the selector across the clip so the frames differ',
    ops: [
      // `percent` units run 0..100, not 0..1 — a 0.5 here selects half a
      // percent of the line and the frames come back identical.
      { op: 'set_animation', effect: ids.aGreet, param: 'selectorOffset',
        keyframes: [
          { t: t(0), value: -60, ease: 'linear' },
          { t: t(3), value: 60, ease: 'linear' },
        ] },
    ],
  };
}

export const frames = [0.5, 1.5, 2.5];
