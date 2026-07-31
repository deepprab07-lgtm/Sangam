/**
 * Effect translation: known effect types become ffmpeg filter steps in a
 * clip's chain. Unknown types are ignored (forward compatibility — a document
 * written by a newer Sangam still renders, minus the effects this build does
 * not know). Filter order within one effect is fixed for determinism.
 *
 * The Lumetri-shaped color sections (Doc 01 §4.5), each its own effect type
 * so a clip can carry any subset and Claude/the UI can address them
 * independently:
 *
 * color.basic — "Basic Correction", v1 subset:
 *   temperature  -100..100  (cool..warm; 0 = neutral 6500K)
 *   tint         -100..100  (green..magenta)
 *   exposure       -5..5    (stops)
 *   contrast     -100..100
 *   saturation   -100..100  (-100 = grayscale)
 *
 * color.lut — a .cube LUT applied via lut3d with tetrahedral interpolation
 * (the Doc 01 §4.5 requirement). params: { path } — an absolute path to a
 * .cube file (import_lut copies uploads into <project>/luts/).
 *
 * color.creative — the "Creative" section, v1 subset:
 *   fadedFilm  0..100  (lifts the black point)
 *   sharpen    0..100  (unsharp mask)
 *   vibrance  -100..100 (smart saturation via ffmpeg vibrance)
 *
 * color.curves — a 5-point master luma curve, slider form (a full point
 * editor lands with the GPU compositor):
 *   blacks/shadows/mids/highlights/whites  -100..100, each bending the curve
 *   at x = 0, .25, .5, .75, 1 respectively.
 *
 * color.wheels — "Color Wheels", slider form of the three trackballs mapped
 * onto ffmpeg colorbalance: {shadow,mid,high}{R,G,B} each -100..100.
 *
 * color.vignette — post-crop vignette:
 *   amount    0..100  (darkening strength; ffmpeg's vignette only darkens)
 */

import type { Effect } from '@sangam/formats';

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/**
 * Escape a filesystem path for use inside a quoted ffmpeg filter option
 * (e.g. lut3d=file='...', ass=filename='...'). The filtergraph parser treats
 * ':' as an option separator and '\' as an escape even inside quotes, so
 * Windows paths like C:\Users\... break unescaped. Forward slashes are valid
 * path separators on Windows APIs, and the drive colon needs a backslash
 * escape.
 */
export function filterPath(p: string): string {
  return p.replaceAll('\\', '/').replaceAll(':', '\\:');
}

function num(params: Effect['params'], key: string): number {
  const v = params[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function colorBasicFilters(effect: Effect): string[] {
  const steps: string[] = [];

  const temperature = clamp(num(effect.params, 'temperature'), -100, 100);
  if (temperature !== 0) {
    // 6500K neutral; ±100 sweeps ~3000K..10000K, matching the Lumetri slider feel.
    const kelvin = Math.round(6500 + temperature * 35);
    steps.push(`colortemperature=temperature=${kelvin}`);
  }

  const tint = clamp(num(effect.params, 'tint'), -100, 100);
  if (tint !== 0) {
    // Positive = magenta (pull midtone green down), negative = green.
    const gm = (-tint / 100) * 0.3;
    steps.push(`colorbalance=gm=${gm.toFixed(4)}`);
  }

  const exposure = clamp(num(effect.params, 'exposure'), -5, 5);
  if (exposure !== 0) {
    steps.push(`exposure=exposure=${exposure.toFixed(4)}`);
  }

  const contrast = clamp(num(effect.params, 'contrast'), -100, 100);
  const saturation = clamp(num(effect.params, 'saturation'), -100, 100);
  if (contrast !== 0 || saturation !== 0) {
    const eq: string[] = [];
    if (contrast !== 0) eq.push(`contrast=${(1 + contrast / 100).toFixed(4)}`);
    if (saturation !== 0) eq.push(`saturation=${clamp(1 + saturation / 100, 0, 3).toFixed(4)}`);
    steps.push(`eq=${eq.join(':')}`);
  }

  return steps;
}

function str(params: Effect['params'], key: string, fallback: string): string {
  const v = params[key];
  return typeof v === 'string' && v.length > 0 ? v : fallback;
}

function lutFilters(effect: Effect): string[] {
  const path = str(effect.params, 'path', '');
  if (path === '') return [];
  return [`lut3d=file='${filterPath(path)}':interp=tetrahedral`];
}

function creativeFilters(effect: Effect): string[] {
  const steps: string[] = [];
  const fadedFilm = clamp(num(effect.params, 'fadedFilm'), 0, 100);
  if (fadedFilm > 0) {
    // Lift the black point: 0 input maps up to 0.15 at full strength.
    const lift = ((fadedFilm / 100) * 0.15).toFixed(4);
    steps.push(`curves=all='0/${lift} 1/1'`);
  }
  const sharpen = clamp(num(effect.params, 'sharpen'), 0, 100);
  if (sharpen > 0) {
    steps.push(`unsharp=5:5:${((sharpen / 100) * 1.5).toFixed(4)}`);
  }
  const vibrance = clamp(num(effect.params, 'vibrance'), -100, 100);
  if (vibrance !== 0) {
    // ffmpeg vibrance intensity spans -2..2; ±100 maps to ±1.5 to keep the
    // extremes usable rather than clipping.
    steps.push(`vibrance=intensity=${((vibrance / 100) * 1.5).toFixed(4)}`);
  }
  return steps;
}

const CURVE_POINTS: Array<{ key: string; x: number }> = [
  { key: 'blacks', x: 0 },
  { key: 'shadows', x: 0.25 },
  { key: 'mids', x: 0.5 },
  { key: 'highlights', x: 0.75 },
  { key: 'whites', x: 1 },
];

function curvesFilters(effect: Effect): string[] {
  const values = CURVE_POINTS.map(({ key }) => clamp(num(effect.params, key), -100, 100));
  if (values.every((v) => v === 0)) return [];
  // ±100 bends a point by ±0.4 — strong but never inverts curve ordering.
  const points = CURVE_POINTS.map(({ x }, i) => {
    const y = clamp(x + (values[i]! / 100) * 0.4, 0, 1);
    return `${x.toFixed(2)}/${y.toFixed(4)}`;
  }).join(' ');
  return [`curves=all='${points}'`];
}

const WHEEL_PARAMS: Array<{ key: string; opt: string }> = [
  { key: 'shadowR', opt: 'rs' },
  { key: 'shadowG', opt: 'gs' },
  { key: 'shadowB', opt: 'bs' },
  { key: 'midR', opt: 'rm' },
  { key: 'midG', opt: 'gm' },
  { key: 'midB', opt: 'bm' },
  { key: 'highR', opt: 'rh' },
  { key: 'highG', opt: 'gh' },
  { key: 'highB', opt: 'bh' },
];

function wheelsFilters(effect: Effect): string[] {
  const opts: string[] = [];
  for (const { key, opt } of WHEEL_PARAMS) {
    const v = clamp(num(effect.params, key), -100, 100);
    if (v !== 0) opts.push(`${opt}=${(v / 100).toFixed(4)}`);
  }
  return opts.length > 0 ? [`colorbalance=${opts.join(':')}`] : [];
}

function vignetteFilters(effect: Effect): string[] {
  const amount = clamp(num(effect.params, 'amount'), 0, 100);
  if (amount <= 0) return [];
  // ffmpeg vignette angle: PI/5 (subtle default) .. PI/2 (strong).
  const angle = Math.PI / 5 + (amount / 100) * (Math.PI / 2 - Math.PI / 5);
  return [`vignette=angle=${angle.toFixed(6)}`];
}

/**
 * key.ultra — Ultra Key v1, the chroma-key subset of Premiere's parameter
 * model mapped onto ffmpeg's chromakey + despill (documented shader math per
 * Doc 02 §5.3; the full Matte Generation/Cleanup group lands with the GPU
 * compositor):
 *   keyColor    "#RRGGBB"  (default green screen)
 *   tolerance     0..100 → chroma distance similarity 0.01..0.45
 *   softness      0..100 → matte edge blend 0..0.35
 *   spill         0..100 → despill mix (0 = off)
 * The keyed clip carries alpha; the compositor's overlay honors it.
 */
function ultraKeyFilters(effect: Effect): string[] {
  const color = str(effect.params, 'keyColor', '#00FF00').replace('#', '0x');
  const tolerance = clamp(num(effect.params, 'tolerance') || 35, 0, 100);
  const softness = clamp(num(effect.params, 'softness') || 10, 0, 100);
  const spill = clamp(num(effect.params, 'spill'), 0, 100);

  const similarity = (0.01 + (tolerance / 100) * 0.44).toFixed(4);
  const blend = ((softness / 100) * 0.35).toFixed(4);
  const steps = [`chromakey=color=${color}:similarity=${similarity}:blend=${blend}`];
  if (spill > 0) {
    // Type follows the key hue: green screens get green despill, else blue.
    const green = Number.parseInt(color.slice(2), 16);
    const type = ((green >> 8) & 0xff) >= (green & 0xff) ? 'green' : 'blue';
    steps.push(`despill=type=${type}:mix=${(spill / 100).toFixed(4)}`);
  }
  return steps;
}

/** Filter steps for one effect; empty when the type is unknown or a no-op. */
export function effectFilters(effect: Effect): string[] {
  switch (effect.type) {
    case 'color.basic':
      return colorBasicFilters(effect);
    case 'color.lut':
      return lutFilters(effect);
    case 'color.creative':
      return creativeFilters(effect);
    case 'color.curves':
      return curvesFilters(effect);
    case 'color.wheels':
      return wheelsFilters(effect);
    case 'color.vignette':
      return vignetteFilters(effect);
    case 'key.ultra':
      return ultraKeyFilters(effect);
    case 'transform':
      return transformFilters(effect);
    case 'text.basic':
      return textFilters(effect);
    default:
      return [];
  }
}

/* ------------------------------------------------------------------------ */
/* Animated effects (Doc 01 §4.10)                                          */
/* ------------------------------------------------------------------------ */

/**
 * Which effect params can vary over time in EXPORT, and where their value
 * lands in the ffmpeg graph. Export drives animation with `sendcmd`, which
 * can only reach options ffmpeg marks runtime-commandable (the `T` flag in
 * `ffmpeg -h filter=...`) — eq, colorbalance, gblur and hue among the
 * filters we emit. Params absent from this table still animate LIVE in the
 * frame server (which renders one static frame per time) but are baked at
 * the clip midpoint on export, with a warning naming them.
 *
 * `slot` groups params that share one filter instance; `format` turns a
 * param value into the option value (the same math the static builders use).
 */
interface AnimatableParam {
  slot: 'eq' | 'cb';
  filter: 'eq' | 'colorbalance';
  option: string;
  format: (v: number) => string;
}

const ANIMATABLE: Record<string, Record<string, AnimatableParam>> = {
  'color.basic': {
    contrast: { slot: 'eq', filter: 'eq', option: 'contrast', format: (v) => (1 + clamp(v, -100, 100) / 100).toFixed(4) },
    saturation: {
      slot: 'eq',
      filter: 'eq',
      option: 'saturation',
      format: (v) => clamp(1 + clamp(v, -100, 100) / 100, 0, 3).toFixed(4),
    },
    tint: { slot: 'cb', filter: 'colorbalance', option: 'gm', format: (v) => ((-clamp(v, -100, 100) / 100) * 0.3).toFixed(4) },
  },
  'color.wheels': Object.fromEntries(
    WHEEL_PARAMS.map(({ key, opt }) => [
      key,
      { slot: 'cb', filter: 'colorbalance', option: opt, format: (v: number) => (clamp(v, -100, 100) / 100).toFixed(4) },
    ]),
  ),
};

/**
 * Params animated OUTSIDE the clip's filter chain, so animatedEffectPlan must
 * not report them as baked: transform x/y ride the compositing overlay, whose
 * x/y options are expressions of time (see keyframeExpr in ffmpeg.ts).
 */
const EXTERNALLY_DRIVEN: Record<string, readonly string[]> = {
  transform: ['x', 'y'],
};

/** True when this effect param can be driven by sendcmd during export. */
export function isExportAnimatable(effectType: string, param: string): boolean {
  return ANIMATABLE[effectType]?.[param] !== undefined;
}

export interface AnimatedCommandTarget {
  /** sendcmd target, e.g. "eq@fx_ab12". */
  target: string;
  option: string;
  param: string;
  format: (v: number) => string;
}

export interface AnimatedEffectPlan {
  /** Filter steps for this effect, with animated slots force-emitted and named. */
  filters: string[];
  /** Params this plan drives over time via sendcmd. */
  commands: AnimatedCommandTarget[];
  /** Animated params that could NOT be driven and were baked instead. */
  baked: string[];
}

/**
 * Build the export filter steps for an effect whose params are animated.
 *
 * A param sitting at its neutral value emits no filter in the static path —
 * but an animated param must have its filter PRESENT from frame one for
 * sendcmd to reach it, so animated slots are always emitted (seeded with the
 * value at t=0) and given `filter@instance` names.
 */
export function animatedEffectPlan(
  effect: Effect,
  animatedParams: readonly string[],
  valueAt0: (param: string) => number,
): AnimatedEffectPlan {
  const table = ANIMATABLE[effect.type];
  const external = EXTERNALLY_DRIVEN[effect.type] ?? [];
  const driven = animatedParams.filter((p) => table?.[p] !== undefined);
  const baked = animatedParams.filter((p) => table?.[p] === undefined && !external.includes(p));
  if (driven.length === 0) return { filters: effectFilters(effect), commands: [], baked };

  // Static build for everything that is not animated, minus the slots we are
  // about to own (their params are re-emitted with the seed values below).
  const ownedSlots = new Set(driven.map((p) => table![p]!.slot));
  const staticEffect: Effect = { ...effect, params: { ...effect.params } };
  for (const [param, info] of Object.entries(table!)) {
    if (ownedSlots.has(info.slot)) staticEffect.params[param] = param === 'saturation' || param === 'contrast' ? 0 : 0;
  }
  const filters = effectFilters(staticEffect);

  const commands: AnimatedCommandTarget[] = [];
  for (const slot of ownedSlots) {
    const slotParams = Object.entries(table!).filter(([, info]) => info.slot === slot);
    const filterName = slotParams[0]![1].filter;
    const target = `${filterName}@${effect.id}_${slot}`;
    const opts = slotParams.map(([param, info]) => {
      const seed = animatedParams.includes(param) ? valueAt0(param) : num(effect.params, param);
      return `${info.option}=${info.format(seed)}`;
    });
    filters.push(`${target}=${opts.join(':')}`);
    for (const [param, info] of slotParams) {
      if (!driven.includes(param)) continue;
      commands.push({ target, option: info.option, param, format: info.format });
    }
  }
  return { filters, commands, baked };
}

/**
 * transform — the AE-style animation core (Doc 01 §4.10): scale, rotation
 * and opacity live in the clip's own filter chain; POSITION is deliberately
 * not here, because it is applied by the compositing overlay (see
 * transformOffset in ffmpeg.ts) where x/y can be expressions of time.
 *
 * Params (all optional, neutral defaults): scale (percent, 100 = none),
 * rotation (degrees, clockwise), opacity (percent, 100 = opaque),
 * x / y (output pixels from centre — read by the overlay, not here).
 */
function transformFilters(effect: Effect): string[] {
  const steps: string[] = [];
  const scale = clamp(numOr(effect.params, 'scale', 100), 1, 1000);
  const rotation = numOr(effect.params, 'rotation', 0);
  const opacity = clamp(numOr(effect.params, 'opacity', 100), 0, 100);

  if (scale !== 100) {
    const f = scale / 100;
    // Even dimensions keep yuv420p encoders happy downstream.
    steps.push(`scale=w=trunc(iw*${f.toFixed(6)}/2)*2:h=trunc(ih*${f.toFixed(6)}/2)*2`);
  }
  if (rotation !== 0) {
    // c=none keeps the corners transparent instead of filling them black,
    // so a rotated layer composites cleanly over what is below it.
    const radians = (rotation * Math.PI) / 180;
    steps.push('format=yuva444p', `rotate=${radians.toFixed(6)}:c=none:ow=rotw(${radians.toFixed(6)}):oh=roth(${radians.toFixed(6)})`);
  }
  if (opacity !== 100) {
    steps.push('format=yuva444p', `colorchannelmixer=aa=${(opacity / 100).toFixed(4)}`);
  }
  return steps;
}

/**
 * text.basic built for EXPORT with animated params as drawtext expressions.
 * drawtext evaluates fontsize/x/y/alpha per frame, so an animated title
 * exports exactly rather than being baked. `exprByParam` maps a param name to
 * an ffmpeg expression over `t` (clip-relative, since the chain rebases PTS).
 */
export function textFiltersAnimated(effect: Effect, exprByParam: Record<string, string>): string[] {
  const text = typeof effect.params['text'] === 'string' ? effect.params['text'] : '';
  if (text.length === 0) return [];
  const staticFontSize = clamp(numOr(effect.params, 'fontSize', 72), 4, 2000).toFixed(2);
  const staticOpacity = (clamp(numOr(effect.params, 'opacity', 100), 0, 100) / 100).toFixed(4);
  const staticX = numOr(effect.params, 'x', 0).toFixed(2);
  const staticY = numOr(effect.params, 'y', 0).toFixed(2);

  // Opacity is authored 0..100 but drawtext wants 0..1, so scale the curve.
  const alphaExpr = exprByParam['opacity'] !== undefined ? `(${exprByParam['opacity']})/100` : staticOpacity;
  const sizeExpr = exprByParam['fontSize'] ?? staticFontSize;
  const xExpr = exprByParam['x'] ?? staticX;
  const yExpr = exprByParam['y'] ?? staticY;

  const borderWidth = Math.max(0, Math.round(numOr(effect.params, 'borderWidth', 0)));
  const opts = [
    `fontfile='${filterPath(str(effect.params, 'fontFile', DEFAULT_FONT))}'`,
    `text='${escapeDrawtext(text)}'`,
    `fontsize='${sizeExpr}'`,
    `fontcolor=${str(effect.params, 'color', '0xFFFFFF')}`,
    `alpha='${alphaExpr}'`,
    `x='(w-text_w)/2+(${xExpr})'`,
    `y='(h-text_h)/2+(${yExpr})'`,
  ];
  if (borderWidth > 0) {
    opts.push(`borderw=${borderWidth}`, `bordercolor=${str(effect.params, 'borderColor', '0x000000')}`);
  }
  return [`drawtext=${opts.join(':')}`];
}

/** Params text.basic can animate through drawtext expressions in export. */
export const TEXT_EXPR_PARAMS = ['opacity', 'x', 'y', 'fontSize'] as const;

/** Like num() but with an explicit neutral default for absent params. */
function numOr(params: Effect['params'], key: string, fallback: number): number {
  const v = params[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

/**
 * Escape a string for an ffmpeg filtergraph text argument: backslashes and
 * the option/graph delimiters, plus '%' (drawtext expands strftime-style
 * sequences) and newlines (kept as literal line breaks drawtext honours).
 */
export function escapeDrawtext(text: string): string {
  return text
    .replace(/\\/g, '\\\\\\\\')
    .replace(/'/g, "\\\\\\'")
    .replace(/:/g, '\\\\:')
    .replace(/%/g, '\\\\%')
    .replace(/\r?\n/g, '\\\\n');
}

/** Default font shipped everywhere we test; overridable per effect. */
const DEFAULT_FONT = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf';

/**
 * text.basic — a title drawn on the clip (Doc 01 §4.10 kinetic type v1).
 * Params: text, fontSize (output px), color (0xRRGGBB), opacity (percent),
 * x / y (output px from the frame CENTRE), borderWidth + borderColor, and
 * fontFile. Position/size/alpha are emitted as drawtext EXPRESSIONS, so the
 * animation layer can drive them per frame in export as well as preview.
 */
function textFilters(effect: Effect): string[] {
  const text = typeof effect.params['text'] === 'string' ? effect.params['text'] : '';
  if (text.length === 0) return [];
  const fontSize = clamp(numOr(effect.params, 'fontSize', 72), 4, 2000);
  const x = numOr(effect.params, 'x', 0);
  const y = numOr(effect.params, 'y', 0);
  const opacity = clamp(numOr(effect.params, 'opacity', 100), 0, 100) / 100;
  const borderWidth = Math.max(0, Math.round(numOr(effect.params, 'borderWidth', 0)));
  const color = str(effect.params, 'color', '0xFFFFFF');
  const borderColor = str(effect.params, 'borderColor', '0x000000');
  const fontFile = str(effect.params, 'fontFile', DEFAULT_FONT);

  const opts = [
    `fontfile='${filterPath(fontFile)}'`,
    `text='${escapeDrawtext(text)}'`,
    `fontsize=${fontSize.toFixed(2)}`,
    `fontcolor=${color}`,
    `alpha='${opacity.toFixed(4)}'`,
    // Centre the text box, then offset — x/y read as frame-centre relative.
    `x='(w-text_w)/2+(${x.toFixed(2)})'`,
    `y='(h-text_h)/2+(${y.toFixed(2)})'`,
  ];
  if (borderWidth > 0) opts.push(`borderw=${borderWidth}`, `bordercolor=${borderColor}`);
  return [`drawtext=${opts.join(':')}`];
}
