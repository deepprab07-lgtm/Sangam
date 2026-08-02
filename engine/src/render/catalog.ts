/**
 * What this build can actually do, as data.
 *
 * WHY THIS EXISTS. Claude cannot use an effect it has never seen. The tool
 * budget (Doc 02: hosts degrade past ~40–60 tools) means effects can never
 * become tools — they are `add_effect` + `set_effect_params` with a `type`
 * string — so the ONLY way an agent learns that `solid.basic` takes a `color`
 * is to be told. `describe_capabilities` is that telling, and this file is
 * what it reads.
 *
 * It is also the answer to a maintenance failure that already happened: an
 * external review of this project listed roughly fifteen shipping features as
 * missing, because nothing named them. A capability no document names does not
 * exist — not to a reader and not to an agent.
 *
 * THE ANTI-DRIFT RULE. A catalogue that is written by hand beside a switch
 * statement will disagree with it within a month. `catalog.test.ts` asserts
 * that every type `buildEffect` handles appears here and vice versa, so adding
 * an effect without describing it fails the build rather than shipping an
 * effect Claude cannot find.
 *
 * `exportLane` is NOT stored here. It is read from `exportLane()` at call time,
 * because it is the honest answer to "will animating this survive an export?"
 * and two copies of that answer is exactly the drift this file exists to stop.
 */

import type { Effect } from '@sangam/formats';
import { allSgfx, sgfxSource } from './sgfx-registry.js';
import { AUDIO_EFFECT_TYPES } from './audio-fx.js';

/** One knob on an effect. */
export interface ParamSpec {
  id: string;
  type: 'number' | 'string' | 'color' | 'choice' | 'path';
  /** Numbers only. */
  min?: number;
  max?: number;
  default?: number | string;
  unit?: string;
  choices?: readonly string[];
  /** One line: what moving it does, in the app's own vocabulary. */
  purpose: string;
}

export interface EffectSpec {
  type: string;
  name: string;
  category:
    | 'color'
    | 'key'
    | 'transform'
    | 'text'
    | 'shape'
    | 'generate'
    | 'audio'
    // The .sgfx categories. Kept in the same union rather than widened to
    // `string`, so a manifest with a typo'd category fails the build instead
    // of quietly forming a category of one that nobody browses.
    | 'blur'
    | 'stylize'
    | 'distort'
    | 'noise'
    | 'channel'
    | 'time';
  purpose: string;
  params: readonly ParamSpec[];
  /** Set when the effect only makes sense on a particular virtual layer kind. */
  requiresLayerKind?: 'text' | 'shape' | 'solid';
  /**
   * Absent for everything this build ships. Present, and naming the folder,
   * for a `.sgfx` loaded from disk — the one signal that a project using it
   * will not render the same on another machine.
   */
  source?: string;
}

const pct = (id: string, purpose: string, def = 0): ParamSpec => ({
  id, type: 'number', min: -100, max: 100, default: def, unit: '%', purpose,
});
const pct0 = (id: string, purpose: string, def = 0): ParamSpec => ({
  id, type: 'number', min: 0, max: 100, default: def, unit: '%', purpose,
});

/** The six Lumetri wheels, as nine sliders (three bands x RGB). */
const WHEEL_PARAMS: ParamSpec[] = (['shadow', 'mid', 'high'] as const).flatMap((band) =>
  (['R', 'G', 'B'] as const).map((ch) =>
    pct(`${band}${ch}`, `${band} band, ${ch} channel — the ${band}tone trackball's ${ch} axis`),
  ),
);

/** Hue-vs-Sat / Hue / Luma, six control points each on the hue wheel. */
const HUE_CURVE_PARAMS: ParamSpec[] = (['sat', 'hue', 'luma'] as const).flatMap((kind) =>
  (['R', 'Y', 'G', 'C', 'B', 'M'] as const).map((node) =>
    pct(`${kind}${node}`, `Hue vs ${kind === 'sat' ? 'Sat' : kind === 'hue' ? 'Hue' : 'Luma'} at the ${node} control point`),
  ),
);

export const EFFECT_CATALOG: readonly EffectSpec[] = [
  {
    // Hand-written, not a `.sgfx` manifest, since the eight corners have to be
    // solved into a homography before anything can be emitted and the manifest
    // format deliberately has no arithmetic.
    type: 'distort.corner_pin',
    name: 'Corner Pin',
    category: 'distort',
    purpose:
      'Drags the four corners independently — a perspective warp. THIS IS THE RECEIVER FOR ' +
      'TRACKING DATA: a planar track writes these eight numbers to paste a layer onto a moving ' +
      'surface (a phone screen, a wall, a billboard). NOTE: built on `remap` fed by two ' +
      '`geq`-generated maps, because `perspective` is GPL-only and absent from every shipped ' +
      'build. remap fetches with NEAREST-NEIGHBOUR integer coordinates where perspective ' +
      'interpolated bilinearly, so a steep warp aliases along high-contrast edges.',
    params: [
      { id: 'x0', type: 'number', min: -1, max: 2, default: 0, purpose: 'Top-left, fraction of the width' },
      { id: 'y0', type: 'number', min: -1, max: 2, default: 0, purpose: 'Top-left, fraction of the height' },
      { id: 'x1', type: 'number', min: -1, max: 2, default: 1, purpose: 'Top-right' },
      { id: 'y1', type: 'number', min: -1, max: 2, default: 0, purpose: 'Top-right' },
      { id: 'x2', type: 'number', min: -1, max: 2, default: 0, purpose: 'Bottom-left' },
      { id: 'y2', type: 'number', min: -1, max: 2, default: 1, purpose: 'Bottom-left' },
      { id: 'x3', type: 'number', min: -1, max: 2, default: 1, purpose: 'Bottom-right' },
      { id: 'y3', type: 'number', min: -1, max: 2, default: 1, purpose: 'Bottom-right' },
    ],
  },
  {
    type: 'color.basic',
    name: 'Basic Correction',
    category: 'color',
    purpose: "Lumetri's first section: white balance, exposure, contrast, saturation.",
    params: [
      pct('temperature', 'Cool to warm. Positive is warmer, matching Premiere’s slider direction'),
      pct('tint', 'Green to magenta'),
      { id: 'exposure', type: 'number', min: -5, max: 5, default: 0, unit: 'stops', purpose: 'Overall brightness in stops' },
      pct('contrast', 'Tonal separation'),
      pct('saturation', 'Colour intensity; -100 is greyscale'),
    ],
  },
  {
    type: 'color.creative',
    name: 'Creative',
    category: 'color',
    purpose: "Lumetri's look section: faded film, sharpening, vibrance.",
    params: [
      pct0('fadedFilm', 'Lifts the black point for a matte, filmic shadow'),
      pct0('sharpen', 'Unsharp mask'),
      pct('vibrance', 'Smart saturation — protects skin tones and already-saturated colour'),
    ],
  },
  {
    type: 'color.curves',
    name: 'Curves (master luma)',
    category: 'color',
    purpose: 'A five-point master luminance curve, as sliders.',
    params: [
      pct('blacks', 'Bends the curve at input 0'),
      pct('shadows', 'Bends the curve at input 0.25'),
      pct('mids', 'Bends the curve at input 0.5'),
      pct('highlights', 'Bends the curve at input 0.75'),
      pct('whites', 'Bends the curve at input 1'),
    ],
  },
  {
    type: 'color.hue_curves',
    name: 'Hue curves',
    category: 'color',
    purpose: 'Hue vs Sat, Hue vs Hue and Hue vs Luma — how skin gets fixed.',
    params: HUE_CURVE_PARAMS,
  },
  {
    type: 'color.wheels',
    name: 'Colour wheels',
    category: 'color',
    purpose: 'Lift / gamma / gain as three bands of RGB offset.',
    params: WHEEL_PARAMS,
  },
  {
    type: 'color.hsl_secondary',
    name: 'HSL Secondary',
    category: 'color',
    purpose: 'Key a hue/sat/luma range and correct only that region.',
    params: [
      { id: 'hue', type: 'number', min: 0, max: 360, default: 120, unit: '°', purpose: 'Centre of the keyed hue band' },
      { id: 'hueRange', type: 'number', min: 0, max: 180, default: 30, unit: '°', purpose: 'Half-width of the keyed hue band' },
      pct0('satLow', 'Lower saturation bound of the key'),
      pct0('satHigh', 'Upper saturation bound of the key', 100),
      pct0('lumaLow', 'Lower luma bound of the key'),
      pct0('lumaHigh', 'Upper luma bound of the key', 100),
      pct0('blur', 'Softens the matte edge'),
      pct('saturation', 'Saturation applied INSIDE the key only'),
      pct('exposure', 'Exposure applied inside the key only'),
    ],
  },
  {
    type: 'color.vignette',
    name: 'Vignette',
    category: 'color',
    purpose: 'Darkens the frame edges. Applies after any crop.',
    params: [pct0('amount', 'Darkening strength; ffmpeg’s vignette only darkens')],
  },
  {
    type: 'color.lut',
    name: 'LUT',
    category: 'color',
    purpose: 'A .cube 3D LUT, tetrahedrally interpolated. Use import_lut first.',
    params: [{ id: 'path', type: 'path', purpose: 'Absolute path to a .cube file' }],
  },
  {
    type: 'key.ultra',
    name: 'Ultra Key',
    category: 'key',
    purpose: 'Chroma key with Premiere’s parameter model. Matte generation, cleanup, spill.',
    params: [
      { id: 'keyColor', type: 'color', default: '0x00FF00', purpose: 'The colour being keyed out' },
      pct0('tolerance', 'How far from keyColor still keys', 40),
      pct0('softness', 'Edge softness'),
      pct0('spill', 'Spill suppression strength'),
      pct0('transparency', 'Matte Generation: overall matte strength', 45),
      pct0('highlight', 'Matte Generation: lifts bright matte areas'),
      pct0('shadow', 'Matte Generation: crushes dark matte areas'),
      pct0('pedestal', 'Matte Cleanup: raises the matte floor'),
      pct0('choke', 'Matte Cleanup: erodes the matte edge inward'),
      pct0('soften', 'Matte Cleanup: blurs the matte edge'),
    ],
  },
  {
    type: 'transform',
    name: 'Transform',
    category: 'transform',
    purpose: 'The layer transform: anchor, position, scale, rotation, opacity.',
    params: [
      { id: 'anchorX', type: 'number', min: 0, max: 1, default: 0.5, purpose: 'Anchor across the layer, 0 left to 1 right. Scale, rotation and position are all measured FROM it' },
      { id: 'anchorY', type: 'number', min: 0, max: 1, default: 0.5, purpose: 'Anchor down the layer, 0 top to 1 bottom' },
      { id: 'x', type: 'number', default: 0, unit: 'px', purpose: 'Moves the ANCHOR, in output pixels from the frame centre' },
      { id: 'y', type: 'number', default: 0, unit: 'px', purpose: 'Vertical position of the anchor; positive is down' },
      { id: 'scale', type: 'number', min: 1, max: 1000, default: 100, unit: '%', purpose: 'Uniform scale about the anchor' },
      { id: 'scaleX', type: 'number', min: 1, max: 1000, default: 100, unit: '%', purpose: 'Horizontal MULTIPLIER on scale — squash and stretch' },
      { id: 'scaleY', type: 'number', min: 1, max: 1000, default: 100, unit: '%', purpose: 'Vertical multiplier on scale' },
      { id: 'rotation', type: 'number', default: 0, unit: '°', purpose: 'Clockwise, about the anchor' },
      pct0('opacity', 'Layer opacity', 100),
    ],
  },
  {
    type: 'solid.basic',
    name: 'Solid colour',
    category: 'generate',
    purpose: 'Fills the layer with a flat colour. Created by add_solid_clip.',
    requiresLayerKind: 'solid',
    params: [
      { id: 'color', type: 'color', default: '0xE5484D', purpose: 'Fill colour, "0xRRGGBB" or "#RRGGBB"' },
      pct0('opacity', 'Layer opacity; 0 draws nothing', 100),
    ],
  },
  {
    type: 'text.basic',
    name: 'Text layer',
    category: 'text',
    purpose: 'A title. Created by add_text_clip.',
    requiresLayerKind: 'text',
    params: [
      { id: 'text', type: 'string', purpose: 'The words' },
      { id: 'fontSize', type: 'number', min: 1, default: 72, unit: 'px', purpose: 'Cap height in output pixels' },
      { id: 'color', type: 'color', default: '0xFFFFFF', purpose: 'Fill colour' },
      { id: 'x', type: 'number', default: 0, unit: 'px', purpose: 'From the frame centre' },
      { id: 'y', type: 'number', default: 0, unit: 'px', purpose: 'From the frame centre; positive is down' },
      pct0('opacity', 'Text opacity', 100),
      { id: 'borderWidth', type: 'number', min: 0, default: 0, unit: 'px', purpose: 'Outline thickness' },
      { id: 'borderColor', type: 'color', default: '0x000000', purpose: 'Outline colour' },
      { id: 'fontFile', type: 'path', purpose: 'Override the bundled face. Devanagari needs a face that carries it — describe_capabilities reports which do' },
    ],
  },
  {
    type: 'text.timecode',
    name: 'Timecode Burn-in',
    category: 'text',
    purpose:
      'Draws the running timecode onto the picture — the window burn every review copy carries. ' +
      'source="sequence" (default) shows where the clip sits on THIS timeline, offset by the ' +
      'sequence start; source="source" shows the ORIGINAL file\u2019s timecode, which is what a ' +
      'colourist conforms against. Draws NOTHING when neither is available, rather than a ' +
      'confidently wrong number.',
    params: [
      { id: 'size', type: 'number', min: 6, max: 200, default: 28, unit: 'px', purpose: 'Type size' },
      { id: 'margin', type: 'number', min: 0, max: 400, default: 20, unit: 'px', purpose: 'Distance from the frame edge' },
      {
        id: 'position', type: 'choice', default: 'bottom',
        choices: ['top_left', 'top', 'top_right', 'bottom_left', 'bottom', 'bottom_right'],
        purpose: 'Where the burn sits',
      },
      { id: 'boxOpacity', type: 'number', min: 0, max: 100, default: 60, unit: '%', purpose: 'Backing box behind the digits; 0 for none' },
      { id: 'color', type: 'color', default: '#FFFFFF', purpose: 'Digit colour' },
      {
        id: 'source', type: 'choice', default: 'sequence', choices: ['sequence', 'source'],
        purpose: 'Count the timeline, or the original file',
      },
    ],
  },

  /* --------------------------------------------------------------------- */
  /* Controls: effects that DRAW NOTHING and exist to expose a value.       */
  /* --------------------------------------------------------------------- */

  {
    type: 'control.number',
    name: 'Number Control',
    category: 'generate',
    purpose:
      'Draws NOTHING. A named number other params can be driven from — After Effects’ Slider ' +
      'Control, and the rigging primitive: put one on a layer, then link any param to it with ' +
      'apply_edits { op: "set_param_link" }. One knob, many layers. Keyframe the control and ' +
      'everything wired to it animates together.',
    params: [
      { id: 'value', type: 'number', min: -1e6, max: 1e6, default: 0, purpose: 'The value this control exposes' },
      { id: 'label', type: 'string', default: '', purpose: 'What to call it in a panel or a template slot' },
      { id: 'min', type: 'number', default: 0, purpose: 'Suggested lower bound for a UI slider (not enforced)' },
      { id: 'max', type: 'number', default: 100, purpose: 'Suggested upper bound for a UI slider (not enforced)' },
    ],
  },
  {
    type: 'control.color',
    name: 'Colour Control',
    category: 'generate',
    purpose:
      'Draws NOTHING. A named colour other params can be driven from — one swatch re-branding ' +
      'every layer wired to it. Colours pass through a link untouched; scale and offset are ' +
      'numeric and are ignored here.',
    params: [
      { id: 'value', type: 'color', default: '#E5484D', purpose: 'The colour this control exposes' },
      { id: 'label', type: 'string', default: '', purpose: 'What to call it in a panel or a template slot' },
    ],
  },
  {
    type: 'control.checkbox',
    name: 'Checkbox Control',
    category: 'generate',
    purpose:
      'Draws NOTHING. A named on/off other params can be driven from — one switch turning a ' +
      'whole look on across several layers.',
    params: [
      { id: 'value', type: 'choice', choices: ['off', 'on'], default: 'off', purpose: 'The state this control exposes' },
      { id: 'label', type: 'string', default: '', purpose: 'What to call it in a panel or a template slot' },
    ],
  },
  {
    type: 'control.point',
    name: 'Point Control',
    category: 'generate',
    purpose:
      'Draws NOTHING. A named X/Y other params can be driven from — link x and y separately ' +
      '(set_param_link with source:"x" / source:"y") to move several layers from one place.',
    params: [
      { id: 'x', type: 'number', min: -1e5, max: 1e5, default: 0, unit: 'px', purpose: 'Horizontal value' },
      { id: 'y', type: 'number', min: -1e5, max: 1e5, default: 0, unit: 'px', purpose: 'Vertical value' },
      { id: 'label', type: 'string', default: '', purpose: 'What to call it in a panel or a template slot' },
    ],
  },
  {
    type: 'text.animator',
    name: 'Text animator',
    category: 'text',
    purpose: "After Effects' per-character engine: a range selector scaling property deltas.",
    requiresLayerKind: 'text',
    params: [
      pct0('selectorStart', 'Start of the selected range'),
      pct0('selectorEnd', 'End of the selected range', 100),
      pct0('selectorOffset', 'Slides the whole range — the param you keyframe to sweep an animation across the words'),
      { id: 'selectorUnits', type: 'choice', choices: ['percent', 'characters'], default: 'percent', purpose: 'How start/end/offset are measured' },
      { id: 'selectorShape', type: 'choice', choices: ['square', 'ramp_up', 'ramp_down', 'triangle', 'smooth'], default: 'square', purpose: 'Falloff across the selection' },
      { id: 'x', type: 'number', default: 0, unit: 'px', purpose: 'Per-character horizontal delta at full selection' },
      { id: 'y', type: 'number', default: 0, unit: 'px', purpose: 'Per-character vertical delta' },
      { id: 'scale', type: 'number', min: 0, max: 1000, default: 100, unit: '%', purpose: 'Per-character scale at full selection' },
      { id: 'rotation', type: 'number', default: 0, unit: '°', purpose: 'Per-character rotation. STORED AND KEYFRAMABLE BUT NOT RENDERED — drawtext cannot rotate one glyph' },
      pct0('opacity', 'Per-character opacity at full selection', 100),
      { id: 'tracking', type: 'number', default: 0, unit: 'px', purpose: 'Extra spacing between characters' },
      { id: 'fillColor', type: 'color', purpose: 'Per-character fill at full selection' },
    ],
  },
  {
    type: 'shape.basic',
    name: 'Shape layer',
    category: 'shape',
    purpose: 'A parametric shape. Created by add_shape_clip.',
    requiresLayerKind: 'shape',
    params: [
      { id: 'shape', type: 'choice', choices: ['rectangle', 'ellipse', 'polygon', 'star'], default: 'rectangle', purpose: 'Which primitive' },
      { id: 'width', type: 'number', min: 1, default: 320, unit: 'px', purpose: 'Shape width' },
      { id: 'height', type: 'number', min: 1, default: 200, unit: 'px', purpose: 'Shape height' },
      { id: 'x', type: 'number', default: 0, unit: 'px', purpose: 'From the frame centre' },
      { id: 'y', type: 'number', default: 0, unit: 'px', purpose: 'From the frame centre' },
      { id: 'rotation', type: 'number', default: 0, unit: '°', purpose: 'About the shape centre' },
      pct0('opacity', 'Layer opacity', 100),
      { id: 'fillColor', type: 'color', default: '0xE5484D', purpose: 'Fill colour' },
      pct0('fillOpacity', 'Fill opacity, independent of the layer', 100),
      { id: 'strokeColor', type: 'color', default: '0xFFFFFF', purpose: 'Stroke colour' },
      { id: 'strokeWidth', type: 'number', min: 0, default: 0, unit: 'px', purpose: 'Stroke thickness; 0 is no stroke' },
      { id: 'radiusTopLeft', type: 'number', min: 0, default: 0, unit: 'px', purpose: 'Corner radius (rectangle)' },
      { id: 'radiusTopRight', type: 'number', min: 0, default: 0, unit: 'px', purpose: 'Corner radius (rectangle)' },
      { id: 'radiusBottomRight', type: 'number', min: 0, default: 0, unit: 'px', purpose: 'Corner radius (rectangle)' },
      { id: 'radiusBottomLeft', type: 'number', min: 0, default: 0, unit: 'px', purpose: 'Corner radius (rectangle)' },
      { id: 'points', type: 'number', min: 3, max: 64, default: 5, purpose: 'Polygon/star point count' },
      pct0('innerRadius', 'Star inner radius as a percentage of the outer', 45),
    ],
  },
  {
    type: 'audio.gain',
    name: 'Audio gain',
    category: 'audio',
    purpose:
      'A dB gain on the clip’s sound, KEYFRAMABLE (the only audio effect that is). Several on ' +
      'one clip SUM. What duck_audio writes.',
    params: [
      // `gain`, not `gainDb`. This entry said `gainDb` for months while the
      // renderer, the animatable-param map and duck_audio all wrote `gain` —
      // so an agent following describe_capabilities set a param nothing read
      // and heard no difference. The catalogue is the copy that was wrong.
      { id: 'gain', type: 'number', min: -60, max: 24, default: 0, unit: 'dB', purpose: 'Gain in decibels' },
    ],
  },
  {
    type: 'audio.eq',
    name: 'Parametric EQ',
    category: 'audio',
    purpose:
      'Three-band EQ with a high-pass: low shelf, mid bell (frequency + Q), high shelf. The ' +
      'dialogue tool — roll off rumble, dip the boxy mids, lift air. Works on a clip or, via ' +
      'set_track_props { fx }, on a whole track.',
    params: [
      { id: 'highPass', type: 'number', min: 0, max: 500, default: 0, unit: 'Hz', purpose: 'Roll off everything below this; 0 is off' },
      { id: 'lowGain', type: 'number', min: -24, max: 24, default: 0, unit: 'dB', purpose: 'Low shelf gain' },
      { id: 'lowFreq', type: 'number', min: 20, max: 1000, default: 120, unit: 'Hz', purpose: 'Low shelf corner' },
      { id: 'midGain', type: 'number', min: -24, max: 24, default: 0, unit: 'dB', purpose: 'Mid bell gain' },
      { id: 'midFreq', type: 'number', min: 100, max: 12000, default: 1000, unit: 'Hz', purpose: 'Mid bell centre' },
      { id: 'midQ', type: 'number', min: 0.1, max: 10, default: 1, purpose: 'Mid bell width; higher is narrower' },
      { id: 'highGain', type: 'number', min: -24, max: 24, default: 0, unit: 'dB', purpose: 'High shelf gain' },
      { id: 'highFreq', type: 'number', min: 1000, max: 20000, default: 8000, unit: 'Hz', purpose: 'High shelf corner' },
    ],
  },
  {
    type: 'audio.compressor',
    name: 'Compressor',
    category: 'audio',
    purpose:
      'What makes a voice sit forward: everything above the threshold is turned down by the ' +
      'ratio, so the quiet parts come up relative to the loud ones. Threshold is in dB here ' +
      'even though ffmpeg wants a linear amplitude — the conversion happens in the renderer.',
    params: [
      { id: 'threshold', type: 'number', min: -60, max: 0, default: -18, unit: 'dB', purpose: 'Level above which it starts compressing' },
      { id: 'ratio', type: 'number', min: 1, max: 20, default: 4, purpose: 'How hard: 4 means 4 dB in gives 1 dB out above the threshold' },
      { id: 'attack', type: 'number', min: 0.01, max: 2000, default: 20, unit: 'ms', purpose: 'How fast it clamps down' },
      { id: 'release', type: 'number', min: 0.01, max: 9000, default: 250, unit: 'ms', purpose: 'How fast it lets go' },
      { id: 'makeup', type: 'number', min: 0, max: 24, default: 0, unit: 'dB', purpose: 'Gain added after, to restore the level compression took' },
      { id: 'knee', type: 'number', min: 1, max: 8, default: 2.8, unit: 'dB', purpose: 'How gradually it engages around the threshold' },
    ],
  },
  {
    type: 'audio.limiter',
    name: 'Limiter',
    category: 'audio',
    purpose:
      'A ceiling nothing gets past — the last thing before delivery. Use it on a submix or the ' +
      'master, not on every clip. Export loudness normalisation is a separate, later stage.',
    params: [
      { id: 'ceiling', type: 'number', min: -24, max: 0, default: -1, unit: 'dBTP', purpose: 'The level nothing exceeds' },
      { id: 'attack', type: 'number', min: 0.1, max: 80, default: 5, unit: 'ms', purpose: 'Lookahead/attack' },
      { id: 'release', type: 'number', min: 1, max: 8000, default: 50, unit: 'ms', purpose: 'How fast it recovers after a peak' },
    ],
  },
  {
    type: 'audio.pan',
    name: 'Stereo pan',
    category: 'audio',
    purpose:
      'Places the sound in the stereo field, constant power (a linear pan would lose 3 dB in ' +
      'the middle). Track pan is set_track_props { pan }; this is the per-CLIP one.',
    params: [
      { id: 'pan', type: 'number', min: -100, max: 100, default: 0, purpose: '-100 hard left, 0 centre, +100 hard right' },
    ],
  },
];

/**
 * Every effect this build knows: the hand-written ones above plus every
 * registered `.sgfx` manifest.
 *
 * The manifests describe themselves — id, category, purpose, params with
 * ranges and defaults are all already in the file — so a new effect appears in
 * `describe_capabilities` with no second description to keep in sync. That is
 * what makes the format worth having: the catalogue entry IS the effect.
 */
export function allEffectSpecs(): EffectSpec[] {
  return [
    ...EFFECT_CATALOG,
    ...allSgfx().map(
      (m): EffectSpec => ({
        type: m.id,
        name: m.name,
        category: m.category as EffectSpec['category'],
        // A limitation the manifest declared travels with the purpose, because
        // a caveat nobody reads is a caveat somebody discovers in an export.
        purpose: m.ffmpegNote === undefined ? m.purpose : `${m.purpose} NOTE: ${m.ffmpegNote}`,
        params: m.params,
        // Only when it is NOT built in. An agent promising a user an effect
        // that exists on that user's disk alone is a promise the next machine
        // cannot keep, and a project that renders differently elsewhere needs
        // one place to say why.
        ...(() => {
          const src = sgfxSource(m.id);
          return src !== undefined && src !== 'builtin' ? { source: src } : {};
        })(),
      }),
    ),
  ];
}

/** Effect types this build renders. */
export function effectTypes(): string[] {
  return allEffectSpecs().map((e) => e.type);
}

/** One effect's spec, or undefined for a type this build does not know. */
export function effectSpec(type: string): EffectSpec | undefined {
  return allEffectSpecs().find((e) => e.type === type);
}

/**
 * Types the renderer knows about but the catalogue does not describe.
 *
 * `text.animator` draws nothing on its own — it modifies the `text.basic`
 * beside it — and every `audio.*` effect is applied on the AUDIO pass, which
 * `buildEffect` never sees. All of them are real and none has a picture-side
 * entry, so they are named here rather than being reported as unknown to
 * somebody whose project uses them.
 */
const UNDESCRIBED_BUT_REAL = new Set(['text.animator', ...AUDIO_EFFECT_TYPES]);

/**
 * False when nothing in this build will render this effect at all.
 *
 * A document from a newer Sangam, or one using a `.sgfx` that lives only on
 * the machine it was made on, still renders — minus the effect. That is the
 * forward-compatibility rule and it is right. What is NOT right is doing it
 * silently: an export that quietly leaves out a grade is a file somebody
 * ships. Callers use this to warn by name.
 */
export function isKnownEffectType(type: string): boolean {
  return UNDESCRIBED_BUT_REAL.has(type) || effectSpec(type) !== undefined;
}

/**
 * Params an effect carries that the catalogue does not describe.
 *
 * Forward compatibility runs both ways: a document written by a newer Sangam
 * may carry params this build ignores, and saying so is better than pretending
 * the effect is fully understood.
 */
export function undescribedParams(effect: Effect): string[] {
  const spec = effectSpec(effect.type);
  if (spec === undefined) return Object.keys(effect.params);
  const known = new Set(spec.params.map((p) => p.id));
  return Object.keys(effect.params).filter((k) => !known.has(k));
}
