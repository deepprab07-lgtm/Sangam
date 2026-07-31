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
    default:
      return [];
  }
}
