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
 *   temperature  -100..100  (cool..warm, Premiere sense; 0 = neutral 6500K)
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
 *
 * color.hue_curves — the second half of Lumetri's Curves section: Hue vs Sat,
 * Hue vs Hue and Hue vs Luma, each as six control points on the hue wheel
 * (R/Y/G/C/B/M), interpolated with a periodic Catmull-Rom and baked into a
 * generated 3D LUT. Params: sat{R,Y,G,C,B,M}, hue{...}, luma{...}, all
 * -100..100. See docs/engineering/color.md for the honest deviations.
 *
 * color.hsl_secondary — Lumetri's HSL Secondary: key a hue/sat/luma range,
 * optionally clean the matte up, and correct ONLY the keyed region. The key
 * is a generated LUT (a colour → matte map), the correction is real filters
 * on a split copy, and the two are recombined with alphamerge + overlay.
 *
 * key.ultra — Ultra Key. v1 (keyColor/tolerance/softness/spill) and the full
 * Premiere v2 parameter model (Matte Generation / Matte Cleanup / Spill
 * Suppression) live in the same effect type; a document carrying only v1
 * params renders exactly as it always did.
 *
 * LUT-backed effects: `buildEffect` returns the .cube CONTENT alongside the
 * filter steps and the renderer writes it into that render's scratch
 * directory. `effectFilters` (steps only) stays for callers that cannot host
 * a scratch dir; it points LUT-backed steps at a relative file name, so use
 * buildEffect anywhere the graph is actually executed.
 */

import { join } from 'node:path';
import { SHAPE_KINDS, type Effect, type ShapeKind } from '@sangam/formats';
import {
  HUE_NODES,
  hslKeyMaskCube,
  hueBandDesaturateCube,
  hueCurvesAreNeutral,
  hueCurvesCube,
  type GeneratedLut,
  type HslKeyParams,
  type HueCurvesParams,
} from './luts.js';
import { defaultFontFile, resolveFont } from './fonts.js';
import { encodePngRgba } from './png.js';
import { rasterizeShape, type GeneratedAsset, type ShapeRasterParams } from './shapes.js';
import type { TextLayout } from './textlayout.js';
import type { UnitState } from './textanim.js';
import { compileSgfx } from './sgfx.js';
import { filterMissing, noteDeclinedEffect } from './filter-caps.js';
import { sgfxById } from './sgfx-registry.js';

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
    // 6500K neutral; ±100 sweeps ~10000K..3000K. The sign is deliberate and
    // was WRONG before the §4.5 completion wave: ffmpeg's colortemperature
    // renders the frame as if lit at that colour temperature, so a LOW kelvin
    // looks warm. Premiere's Temperature slider goes warm to the RIGHT, so
    // positive must map to a lower kelvin. (Old projects that were dialled in
    // against the inverted slider will read mirrored — noted in
    // docs/engineering/color.md.)
    const kelvin = Math.round(6500 - temperature * 35);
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
    for (const stop of splitStops(exposure)) {
      steps.push(`exposure=exposure=${stop.toFixed(4)}`);
    }
  }

  steps.push(
    ...contrastSaturationFilters(
      clamp(num(effect.params, 'contrast'), -100, 100),
      clamp(num(effect.params, 'saturation'), -100, 100),
    ),
  );

  return steps;
}

/**
 * Contrast and saturation, WITHOUT `eq`.
 *
 * `eq` lives in libavfilter but is compiled in only under `--enable-gpl`, which
 * Doc 02 §7 forbids in the shipped binary. So on the build a user actually has
 * it is `No such filter: 'eq'` — and a missing filter does not degrade, it
 * fails to parse the whole graph. This is emitted by `color.basic` (Lumetri
 * Basic Correction, the most-used effect in the product) and by
 * `color.hsl_secondary`, so BOTH could not render for a single user. It shipped
 * because a developer's PATH ffmpeg is a GPL build, where it works perfectly.
 *
 * `lutyuv` is LGPL and does the same arithmetic `eq` does — contrast scales Y
 * about the 128 midpoint, saturation scales U and V about theirs — so this is a
 * reimplementation rather than an approximation with a similar name.
 *
 * Measured against `eq` on the GPL build, RGB24 out, over colour bars and the
 * night sample, with a zero noise floor (the two binaries agree byte-for-byte
 * with no filter): **max error 3 of 255, about 1%**, best-in-class of the three
 * candidates tried — `hue=s=` drifts to 5 when desaturating and
 * `colorchannelmixer` reaches 44. Not bit-exact, and it is the closest thing
 * that is LGPL.
 */
function contrastSaturationFilters(contrast: number, saturation: number): string[] {
  if (contrast === 0 && saturation === 0) return [];
  // toFixed(4) first: that is the exact double `eq`'s own option parser saw, so
  // a project graded before the swap stays bit-identical at the slider
  // positions where k*4096 lands on an integer and 1 ULP would flip the trunc.
  const c = Number((1 + contrast / 100).toFixed(4));
  const s = Number(clamp(1 + saturation / 100, 0, 3).toFixed(4));
  const y = c === 1 ? 'val' : eqLevelsExpr(c);
  const uv = s === 1 ? 'val' : eqLevelsExpr(s);
  // y, u and v are ALWAYS written, even the untouched ones. A component left
  // out of lutyuv defaults to `clipval`, which clamps to 16..235 / 16..240 —
  // so a contrast-only grade that omitted u and v crushed the chroma, by up to
  // 149 of 255. Measured, after shipping it that way for one commit.
  return [`format=${EQ_8BIT_FORMATS}`, `lutyuv=y='${y}':u='${uv}':v='${uv}'`];
}

/**
 * The 8-bit formats `eq` accepts, pinned so `lutyuv` negotiates the same one.
 *
 * Not cosmetic and not `yuv444p`. `eq` is 8-bit only; `lutyuv` also takes 16
 * bits. In a real grade `exposure` runs first and outputs float RGB, so eq
 * negotiated `yuva444p` while lutyuv negotiated `yuva444p16le` — `val` becomes
 * 0..65535, the 8-bit constants crush the picture, and the error was a mean of
 * 67 to 101 per channel. Pinning eq's own list makes it exact. `yuv444p` alone
 * would also force 4:4:4 on footage eq would have processed subsampled.
 */
const EQ_8BIT_FORMATS =
  'gray|yuv410p|yuv411p|yuv420p|yuv422p|yuv444p|yuva420p|yuva422p|yuva444p';

/**
 * `eq`'s luma/chroma transfer, as a lut expression, BIT-EXACT.
 *
 * Deliberately not the float formula in vf_eq.c's `create_lut()`. On x86 ffmpeg
 * takes the SSE2 path, which is integer fixed-point and lands one to two code
 * values below the documented arithmetic — so the obvious
 * `(val-128)*k+128` looks right, matches on a test pattern, and is wrong by up
 * to 198 of 255 on real footage. This reproduces the integer path instead:
 *
 *   ci  = trunc(k * 4096)
 *   bi  = 127 - trunc(ci / 32)
 *   out = clip_uint8((in * ci >> 12) + bi)
 *
 * Verified byte-identical to `eq` — mean 0.0000, max 0 — alone and behind
 * `exposure`, over the parameter range.
 *
 * COMMA-FREE ON PURPOSE: sendcmd splits its argument on commas, so a
 * `clip(a,b,c)` here fails the graph at init with "No command specified in
 * interval". `lut` already clamps to the bit depth, so clip() would buy
 * nothing anyway.
 */
function eqLevelsExpr(k: number): string {
  const ci = Math.trunc(k * 256 * 16);
  const bi = 127 - Math.trunc(ci / 32);
  return `floor(val*${ci}/4096)${bi < 0 ? bi : `+${bi}`}`;
}

/** The most stops ffmpeg's `exposure` filter will accept in one instance. */
const EXPOSURE_MAX_STOPS = 3;

/**
 * Split an exposure in stops into instances ffmpeg will actually accept.
 *
 * `color.basic` declares -5..+5 stops. ffmpeg's `exposure` filter accepts
 * -3..+3 and REFUSES the rest — `Value 5.000000 for parameter 'exposure' out of
 * range [-3 - 3]` — so two fifths of the product's most-used slider was a hard
 * graph failure, on every build including a developer's. The goldens never saw
 * it because a golden case grades gently.
 *
 * Chaining is exact rather than approximate: exposure scales linear light by
 * 2^stops, so two filters multiply to 2^a·2^b = 2^(a+b). Measured, not assumed
 * — `exposure=1,exposure=1` against `exposure=2` differs in 0 of 43200 bytes.
 */
export function splitStops(total: number): number[] {
  const parts: number[] = [];
  let left = Math.abs(total);
  const sign = Math.sign(total);
  while (left > EXPOSURE_MAX_STOPS) {
    parts.push(sign * EXPOSURE_MAX_STOPS);
    left -= EXPOSURE_MAX_STOPS;
  }
  if (left > 0) parts.push(sign * left);
  return parts;
}

/** A numeric param with a fallback when it is absent or not a number. */
function numOrDefault(params: Effect['params'], key: string, fallback: number): number {
  const v = params[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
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

/* ------------------------------------------------------------------------ */
/* Hue curves (Doc 01 §4.5, the second half of the Curves section)           */
/* ------------------------------------------------------------------------ */

function hueCurveNodes(effect: Effect, prefix: string): number[] {
  return HUE_NODES.map((node) => clamp(num(effect.params, `${prefix}${node}`), -100, 100));
}

export function hueCurvesParams(effect: Effect): HueCurvesParams {
  return {
    sat: hueCurveNodes(effect, 'sat'),
    hue: hueCurveNodes(effect, 'hue'),
    luma: hueCurveNodes(effect, 'luma'),
  };
}

function hueCurvesBuild(effect: Effect, opts: EffectBuildOptions): EffectBuild {
  const params = hueCurvesParams(effect);
  if (hueCurvesAreNeutral(params)) return empty();
  const fileName = `${effect.id}_huecurves.cube`;
  return {
    steps: [`lut3d=file='${filterPath(join(opts.lutDir, fileName))}':interp=tetrahedral`],
    luts: [{ fileName, content: hueCurvesCube(params) }],
  };
}

/* ------------------------------------------------------------------------ */
/* HSL Secondary (Doc 01 §4.5)                                              */
/* ------------------------------------------------------------------------ */

export function hslKeyParams(effect: Effect): HslKeyParams {
  const p: HslKeyParams = {
    hue: ((numOr(effect.params, 'hue', 120) % 360) + 360) % 360,
    hueRange: clamp(numOr(effect.params, 'hueRange', 30), 0, 180),
    satMin: clamp(numOr(effect.params, 'satMin', 20), 0, 100),
    satMax: clamp(numOr(effect.params, 'satMax', 100), 0, 100),
    lumaMin: clamp(numOr(effect.params, 'lumaMin', 0), 0, 100),
    lumaMax: clamp(numOr(effect.params, 'lumaMax', 100), 0, 100),
    softness: clamp(numOr(effect.params, 'softness', 20), 0, 100),
  };
  if (effect.params['invert'] === true) p.invert = true;
  return p;
}

/** The Refine group: denoise (median) then blur (gaussian) on the MATTE only. */
function hslRefineSteps(effect: Effect): string[] {
  const steps: string[] = [];
  const denoise = clamp(num(effect.params, 'denoise'), 0, 100);
  if (denoise > 0) {
    // median radius is an integer kernel; 1..5 covers "kill single-pixel
    // speckle" through "eat small holes" without an unusable cost.
    steps.push(`median=radius=${Math.max(1, Math.round((denoise / 100) * 5))}`);
  }
  const blur = clamp(num(effect.params, 'blur'), 0, 100);
  if (blur > 0) steps.push(`gblur=sigma=${((blur / 100) * 10).toFixed(3)}`);
  return steps;
}

/** The Correction group applied to the keyed region only. */
function hslCorrectionSteps(effect: Effect): string[] {
  const steps: string[] = [];
  const temperature = clamp(num(effect.params, 'temperature'), -100, 100);
  if (temperature !== 0) steps.push(`colortemperature=temperature=${Math.round(6500 - temperature * 35)}`);
  const tint = clamp(num(effect.params, 'tint'), -100, 100);
  if (tint !== 0) steps.push(`colorbalance=gm=${((-tint / 100) * 0.3).toFixed(4)}`);
  steps.push(
    ...contrastSaturationFilters(
      clamp(num(effect.params, 'contrast'), -100, 100),
      clamp(num(effect.params, 'saturation'), -100, 100),
    ),
  );
  const sharpen = clamp(num(effect.params, 'sharpen'), 0, 100);
  if (sharpen > 0) steps.push(`unsharp=5:5:${((sharpen / 100) * 1.5).toFixed(4)}`);
  return steps;
}

/**
 * color.hsl_secondary. The graph is a branch, not a straight chain:
 *
 *   split=3 ─┬─ base ─────────────────────────────────┐
 *            ├─ copy ─ correction filters ─┐          │
 *            └─ key ─ lut3d ─ gray ─ refine┴alphamerge┴overlay
 *
 * i.e. the correction is applied to a full copy and then composited back
 * through the matte, which is exactly how a secondary works and keeps the
 * correction filters real (unsharp needs neighbouring pixels; a pure LUT
 * could never sharpen). The whole branch is emitted as ONE step string with
 * embedded `;` chain separators — legal filtergraph syntax as long as the
 * step is spliced into a chain that supplies the leading input label and
 * takes the trailing output label, which is exactly how every caller joins
 * effect steps.
 *
 * `showMask: true` outputs the matte itself (Premiere's "Show Mask") so a key
 * can be dialled in by looking at it — including through get_frame, so Claude
 * can tune a secondary the same way a colorist does.
 */
function hslSecondaryBuild(effect: Effect, opts: EffectBuildOptions): EffectBuild {
  const fileName = `${effect.id}_hslkey.cube`;
  const lut: GeneratedLut = { fileName, content: hslKeyMaskCube(hslKeyParams(effect)) };
  const maskChain = [
    `lut3d=file='${filterPath(join(opts.lutDir, fileName))}':interp=tetrahedral`,
    'format=gray',
    ...hslRefineSteps(effect),
  ];

  if (effect.params['showMask'] === true) {
    return { steps: [...maskChain, 'format=yuv420p'], luts: [lut] };
  }

  const correction = hslCorrectionSteps(effect);
  // Nothing to correct: the key would composite an identical copy over the
  // base. Skip the whole branch rather than pay for a no-op.
  if (correction.length === 0) return empty();

  const L = `hs_${effect.id}_${opts.scope}`;
  const step =
    `split=3[${L}b][${L}c][${L}m];` +
    `[${L}m]${maskChain.join(',')}[${L}mm];` +
    `[${L}c]${correction.join(',')},format=yuv444p[${L}cc];` +
    `[${L}cc][${L}mm]alphamerge[${L}ca];` +
    `[${L}b][${L}ca]overlay=x=0:y=0`;
  return { steps: [step], luts: [lut] };
}

/* ------------------------------------------------------------------------ */
/* Corner pin — a perspective warp without the GPL `perspective` filter      */
/* ------------------------------------------------------------------------ */

/** The eight coefficients of a projective map, `w = g·u + h·v + 1`. */
interface Homography {
  a: number; b: number; c: number;
  d: number; e: number; f: number;
  g: number; h: number;
}

/**
 * The projective map taking the UNIT SQUARE to an arbitrary quad — Heckbert's
 * "Fundamentals of Texture Mapping and Image Warping", §3.4.
 *
 * Corners arrive in this project's param order (top-left, top-right,
 * bottom-left, bottom-right) and are reordered here to the (0,0) (1,0) (1,1)
 * (0,1) circuit the derivation assumes. Getting that order wrong produces a
 * picture that is warped, plausible and mirrored, which no tolerance check
 * would call a failure — hence the reorder is explicit rather than clever.
 */
function squareToQuad(
  x0: number, y0: number, x1: number, y1: number,
  x2: number, y2: number, x3: number, y3: number,
): Homography {
  // (0,0)→TL, (1,0)→TR, (1,1)→BR, (0,1)→BL.
  const [q0x, q0y] = [x0, y0];
  const [q1x, q1y] = [x1, y1];
  const [q2x, q2y] = [x3, y3];
  const [q3x, q3y] = [x2, y2];

  const sx = q0x - q1x + q2x - q3x;
  const sy = q0y - q1y + q2y - q3y;

  // A parallelogram has no perspective term; the general branch divides by a
  // determinant that is zero here, so it gets the affine form instead.
  if (Math.abs(sx) < 1e-12 && Math.abs(sy) < 1e-12) {
    return {
      a: q1x - q0x, b: q2x - q1x, c: q0x,
      d: q1y - q0y, e: q2y - q1y, f: q0y,
      g: 0, h: 0,
    };
  }

  const dx1 = q1x - q2x;
  const dy1 = q1y - q2y;
  const dx2 = q3x - q2x;
  const dy2 = q3y - q2y;
  const den = dx1 * dy2 - dx2 * dy1;
  const g = (sx * dy2 - dx2 * sy) / den;
  const h = (dx1 * sy - sx * dy1) / den;
  return {
    a: q1x - q0x + g * q1x, b: q3x - q0x + h * q3x, c: q0x,
    d: q1y - q0y + g * q1y, e: q3y - q0y + h * q3y, f: q0y,
    g, h,
  };
}

const CORNER_DEFAULTS: Readonly<Record<string, number>> = {
  x0: 0, y0: 0, x1: 1, y1: 0, x2: 0, y2: 1, x3: 1, y3: 1,
};

/**
 * Corner pin, built on `remap` and `geq` instead of `perspective`.
 *
 * `perspective` is compiled into libavfilter only under `--enable-gpl`, which
 * Doc 02 §7 forbids, so this effect could not render for a single user — and a
 * missing filter does not degrade, it fails the parse of the whole graph.
 * `remap` and `geq` are both LGPL and present in the shipping build.
 *
 * HOW: `remap` takes two maps that say, for each destination pixel, which
 * source pixel to fetch. `geq` generates both inside the same graph, so the
 * engine renders no image files and this stays a one-in/one-out step that fits
 * an ordinary clip chain. The maps are `gray16le`, which holds a coordinate up
 * to 65535 — every raster this product will meet.
 *
 * The map is the unit-square→quad homography directly, with no inversion,
 * because `sense=source` meant the corners describe a quad IN THE SOURCE that
 * is stretched to fill the output: destination (u,v) reads from quad(u,v).
 *
 * THE ONE HONEST DEFICIT: `remap` fetches with nearest-neighbour integer
 * coordinates where `perspective` interpolated bilinearly, so a steep warp
 * aliases along high-contrast edges. Reported in the catalogue rather than
 * left to be discovered.
 */
function cornerPinBuild(effect: Effect, opts: EffectBuildOptions): EffectBuild {
  const p = (k: string): number => numOrDefault(effect.params, k, CORNER_DEFAULTS[k]!);
  const [x0, y0, x1, y1, x2, y2, x3, y3] =
    ['x0', 'y0', 'x1', 'y1', 'x2', 'y2', 'x3', 'y3'].map(p) as [
      number, number, number, number, number, number, number, number,
    ];
  // Identity: the quad IS the frame, so warping would cost a full remap to
  // reproduce the input. Emit nothing.
  const identity = (['x0', 'y0', 'x1', 'y1', 'x2', 'y2', 'x3', 'y3'] as const).every(
    (k) => Math.abs(p(k) - CORNER_DEFAULTS[k]!) < 1e-9,
  );
  if (identity) return empty();

  const m = squareToQuad(x0, y0, x1, y1, x2, y2, x3, y3);
  const n = (v: number): string => v.toFixed(8);
  // The projective denominator, written once and shared by both maps.
  const w = `(${n(m.g)}*(X/W)+${n(m.h)}*(Y/H)+1)`;
  const mapX = `clip(round(W*(${n(m.a)}*(X/W)+${n(m.b)}*(Y/H)+${n(m.c)})/${w}),0,W-1)`;
  const mapY = `clip(round(H*(${n(m.d)}*(X/W)+${n(m.e)}*(Y/H)+${n(m.f)})/${w}),0,H-1)`;

  const L = `cp_${effect.id}_${opts.scope}`;
  // The source branch is pinned to a COLOUR format, and that is not tidiness.
  // The two map branches begin `format=gray16le`, and ffmpeg resolves formats
  // backwards through `split` — so without this the grey constraint propagates
  // to the split's input and the picture comes out MONOCHROME. It survived
  // every numeric check because the comparison was against a reference that
  // had been warped identically; it took looking at the frame to see the
  // colour had gone.
  const step =
    `split=3[${L}s][${L}x][${L}y];` +
    `[${L}s]format=yuva444p[${L}ss];` +
    `[${L}x]format=gray16le,geq=lum='${mapX}'[${L}xx];` +
    `[${L}y]format=gray16le,geq=lum='${mapY}'[${L}yy];` +
    `[${L}ss][${L}xx][${L}yy]remap=fill=black`;
  return { steps: [step], luts: [] };
}

/* ------------------------------------------------------------------------ */
/* Ultra Key (Doc 01 §4.6)                                                  */
/* ------------------------------------------------------------------------ */

/**
 * Params that exist ONLY in the v2 (full Premiere) model. A document carrying
 * none of them is a v1 document and takes the v1 code path unchanged, so
 * every project graded before this wave renders identically.
 */
const ULTRA_KEY_V2_PARAMS = [
  'transparency',
  'highlight',
  'shadow',
  'pedestal',
  'choke',
  'soften',
  'contrast',
  'midPoint',
  'desaturate',
  'range',
  'luma',
  'output',
] as const;

export function isUltraKeyV2(effect: Effect): boolean {
  return ULTRA_KEY_V2_PARAMS.some((p) => effect.params[p] !== undefined);
}

/** Green screens get green despill, blue screens blue — from the key hue. */
function despillType(color0x: string): 'green' | 'blue' {
  const rgb = Number.parseInt(color0x.slice(2), 16);
  return ((rgb >> 8) & 0xff) >= (rgb & 0xff) ? 'green' : 'blue';
}

/** Hue angle (degrees) of the key colour — used by the Desaturate LUT. */
function keyColorHue(color0x: string): number {
  const rgb = Number.parseInt(color0x.slice(2), 16);
  const r = ((rgb >> 16) & 0xff) / 255;
  const g = ((rgb >> 8) & 0xff) / 255;
  const b = (rgb & 0xff) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  if (d <= 1e-9) return 0;
  let h: number;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h *= 60;
  return h < 0 ? h + 360 : h;
}

/**
 * key.ultra v1 — the original chroma-key subset. Kept byte-for-byte (apart
 * from the chromakey instance name, which changes nothing about the picture
 * and lets sendcmd address it during export):
 *   keyColor    "#RRGGBB"  (default green screen)
 *   tolerance     0..100 → chroma distance similarity 0.01..0.45
 *   softness      0..100 → matte edge blend 0..0.35
 *   spill         0..100 → despill mix (0 = off)
 */
function ultraKeyV1Filters(effect: Effect): string[] {
  const color = str(effect.params, 'keyColor', '#00FF00').replace('#', '0x');
  const tolerance = clamp(num(effect.params, 'tolerance') || 35, 0, 100);
  const softness = clamp(num(effect.params, 'softness') || 10, 0, 100);
  const spill = clamp(num(effect.params, 'spill'), 0, 100);

  const similarity = (0.01 + (tolerance / 100) * 0.44).toFixed(4);
  const blend = ((softness / 100) * 0.35).toFixed(4);
  const steps = [`${chromakeyName(effect)}=color=${color}:similarity=${similarity}:blend=${blend}`];
  if (spill > 0) {
    steps.push(`despill=type=${despillType(color)}:mix=${(spill / 100).toFixed(4)}`);
  }
  return steps;
}

/** sendcmd-addressable instance name for this effect's chromakey. */
function chromakeyName(effect: Effect): string {
  return `chromakey@${effect.id}_ck`;
}

/**
 * key.ultra v2 — Premiere's full Ultra Key parameter model. Every group maps
 * onto real filter steps in the panel's own order; the deviations are
 * documented in docs/engineering/color.md, never approximated silently.
 *
 * Matte Generation
 *   keyColor      eyedropper colour               → chromakey color
 *   tolerance     0..100 (default 50)             → chromakey similarity
 *   softness      0..100 (v1 name, default 10)    → chromakey blend
 *   transparency  0..100 (50 = neutral)           → alpha gain in lut a=
 *   highlight     0..100                          → geq: recover alpha in bright areas
 *   shadow        0..100                          → geq: recover alpha in dark areas
 *   pedestal      0..100                          → alpha black-clip in lut a=
 * Matte Cleanup
 *   choke        -100..100                        → erosion / dilation of the alpha plane
 *   soften        0..100                          → gblur sigma on the alpha plane
 *   contrast      0..100                          → alpha S-curve in lut a=
 *   midPoint      0..100 (50 = neutral)           → pivot of that S-curve
 * Spill Suppression
 *   spill         0..100                          → despill mix
 *   range         0..100                          → despill expand (+ Desaturate band width)
 *   luma          0..100                          → despill brightness (luminance restore)
 *   desaturate    0..100                          → hue-band saturation LUT on the key hue
 * Output
 *   output        'composite' (default) | 'alpha' → Premiere's Composite / Alpha matte views
 */
function ultraKeyV2Build(effect: Effect, opts: EffectBuildOptions): EffectBuild {
  const color = str(effect.params, 'keyColor', '#00FF00').replace('#', '0x');
  const tolerance = clamp(numOr(effect.params, 'tolerance', 50), 0, 100);
  const softness = clamp(numOr(effect.params, 'softness', 10), 0, 100);
  const transparency = clamp(numOr(effect.params, 'transparency', 50), 0, 100);
  const highlight = clamp(num(effect.params, 'highlight'), 0, 100);
  const shadow = clamp(num(effect.params, 'shadow'), 0, 100);
  const pedestal = clamp(num(effect.params, 'pedestal'), 0, 100);
  const choke = clamp(num(effect.params, 'choke'), -100, 100);
  const soften = clamp(num(effect.params, 'soften'), 0, 100);
  const matteContrast = clamp(num(effect.params, 'contrast'), 0, 100);
  const midPoint = clamp(numOr(effect.params, 'midPoint', 50), 0, 100);
  const spill = clamp(num(effect.params, 'spill'), 0, 100);
  const range = clamp(num(effect.params, 'range'), 0, 100);
  const luma = clamp(num(effect.params, 'luma'), 0, 100);
  const desaturate = clamp(num(effect.params, 'desaturate'), 0, 100);

  const steps: string[] = [
    `${chromakeyName(effect)}=color=${color}:similarity=${(0.01 + (tolerance / 100) * 0.44).toFixed(4)}` +
      `:blend=${((softness / 100) * 0.35).toFixed(4)}`,
  ];

  // Matte Generation + Matte Cleanup levels: pedestal (black clip), the
  // contrast S-curve about the mid point, and the transparency gain are all
  // 1-D functions of alpha, so they collapse into ONE `lut` pass (evaluated
  // 256 times at init, not per pixel).
  const pedestalFrac = (pedestal / 100) * 0.5;
  const gain = (100 - transparency) / 50;
  const needsLevels = pedestal > 0 || matteContrast > 0 || transparency !== 50;
  if (needsLevels) {
    let expr = 'val/255';
    if (pedestalFrac > 0) {
      expr = `clip((${expr}-${pedestalFrac.toFixed(4)})/${(1 - pedestalFrac).toFixed(4)},0,1)`;
    }
    if (matteContrast > 0) {
      const mid = (midPoint / 100).toFixed(4);
      const k = (1 + (matteContrast / 100) * 3).toFixed(4);
      expr = `clip(${mid}+((${expr})-${mid})*${k},0,1)`;
    }
    if (gain !== 1) expr = `clip((${expr})*${gain.toFixed(4)},0,1)`;
    steps.push(`lut=a='255*(${expr})'`);
  }

  // Highlight / Shadow are the only Ultra Key controls that need alpha AND
  // luma of the same pixel, which no 1-D LUT can say — a geq on the alpha
  // plane is the honest implementation (and only emitted when asked for).
  if (highlight > 0 || shadow > 0) {
    const hi = (highlight / 100).toFixed(4);
    const sh = (shadow / 100).toFixed(4);
    const a =
      `clip(alpha(X,Y)+${hi}*(lum(X,Y)/255)*(255-alpha(X,Y))` +
      `+${sh}*(1-lum(X,Y)/255)*(255-alpha(X,Y)),0,255)`;
    steps.push('format=yuva444p', `geq=lum='lum(X,Y)':cb='cb(X,Y)':cr='cr(X,Y)':a='${a}'`);
  }

  // Choke: real morphology on the alpha plane (threshold 0 = leave a plane
  // alone), so the matte edge actually moves rather than being re-levelled.
  if (choke !== 0) {
    const passes = Math.min(3, Math.max(1, Math.round((Math.abs(choke) / 100) * 3)));
    const filter = choke > 0 ? 'erosion' : 'dilation';
    for (let i = 0; i < passes; i++) {
      steps.push(`${filter}=threshold0=0:threshold1=0:threshold2=0`);
    }
  }
  if (soften > 0) {
    steps.push(`gblur@${effect.id}_soften=sigma=${((soften / 100) * 8).toFixed(3)}:planes=8`);
  }

  if (spill > 0 || range > 0 || luma > 0) {
    steps.push(
      `despill=type=${despillType(color)}:mix=${(spill / 100).toFixed(4)}` +
        `:expand=${(range / 100).toFixed(4)}:brightness=${((luma / 100) * 0.5).toFixed(4)}`,
    );
  }

  const luts: GeneratedLut[] = [];
  if (desaturate > 0) {
    const fileName = `${effect.id}_despill.cube`;
    // The Desaturate band widens with Range, like Premiere's pair does.
    const bandDeg = 20 + (range / 100) * 60;
    luts.push({
      fileName,
      content: hueBandDesaturateCube(keyColorHue(color), bandDeg, desaturate / 100),
    });
    steps.push(`lut3d=file='${filterPath(join(opts.lutDir, fileName))}':interp=tetrahedral`);
  }

  if (effect.params['output'] === 'alpha') {
    // Premiere's "Alpha channel" view: look at the matte, not the composite.
    // alphaextract cannot negotiate a format on its own here (it sits behind
    // filters that emit several yuva flavours), so pin one first.
    steps.push('format=yuva444p', 'alphaextract', 'format=yuv420p');
  }
  return { steps, luts };
}

/* ------------------------------------------------------------------------ */
/* Shape layers (Doc 01 §4.10)                                              */
/* ------------------------------------------------------------------------ */

/** Colour params are authored "0xRRGGBB" or "#RRGGBB"; the raster wants an int. */
function colorInt(params: Effect['params'], key: string, fallback: number): number {
  const v = params[key];
  if (typeof v !== 'string') return fallback;
  const parsed = Number.parseInt(v.replace(/^0x/i, '').replace(/^#/, '').slice(0, 6), 16);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * `solid.basic` — a flat colour filling the layer.
 *
 * A solid is the canvas an effect gets applied to: the base of every
 * background, colour wash, gradient ramp and vignette, and the layer you put a
 * generator on. After Effects treats it as a layer KIND; here the kind is a
 * virtual media (`solid`, a transparent sequence-sized canvas, exactly like
 * `text` and `shape`) and the COLOUR is this effect on the clip. That split is
 * what lets two solids on one timeline be different colours while sharing one
 * media item — the virtual media are singletons per document — and it makes the
 * colour and opacity keyframable for free, because anything animatable is an
 * effect param.
 *
 * `drawbox` with `t=fill` rather than a `color` source: the chain already has
 * a transparent canvas at the sequence size, and filling it keeps the layer's
 * dimensions in the renderer's hands rather than this effect's.
 */
function solidFilters(effect: Effect): string[] {
  const opacity = clamp(numOr(effect.params, 'opacity', 100), 0, 100);
  const rgb = colorInt(effect.params, 'color', 0xe5484d);
  const hex = rgb.toString(16).padStart(6, '0');
  const steps = [
    // Alpha needs a format that has one; the canvas is rgba but a preceding
    // effect may have dropped it.
    'format=yuva444p',
    // NO alpha on the colour here, deliberately. `drawbox` writes the colour
    // planes and leaves the alpha plane untouched — measured: `color=...@1.0`
    // on a transparent canvas still yields RGBA (34, 68, 255, 0). The solid's
    // canvas is opaque for exactly that reason (see the frame server's
    // addClipInput), and opacity is applied below the way every other layer
    // applies it.
    `drawbox=x=0:y=0:w=iw:h=ih:t=fill:color=0x${hex}`,
  ];
  if (opacity !== 100) {
    // Including opacity 0, which must emit the mixer rather than nothing: the
    // canvas underneath is opaque black, so "no filter" would draw a black
    // rectangle instead of drawing nothing.
    steps.push(`colorchannelmixer=aa=${(opacity / 100).toFixed(4)}`);
  }
  return steps;
}

function shapeKindOf(effect: Effect): ShapeKind {
  const v = effect.params['shape'];
  // Unknown kinds degrade to a rectangle rather than failing the render —
  // the same forward-compatibility rule unknown EFFECT types get.
  return (SHAPE_KINDS as readonly string[]).includes(v as string) ? (v as ShapeKind) : 'rectangle';
}

/**
 * `shape.basic` params → rasterizer params. `radius` is a uniform shorthand;
 * a per-corner value overrides it for that corner only.
 */
export function shapeRasterParams(effect: Effect): ShapeRasterParams {
  const p = effect.params;
  const radius = Math.max(0, numOr(p, 'radius', 0));
  return {
    kind: shapeKindOf(effect),
    width: clamp(numOr(p, 'width', 320), 1, 8192),
    height: clamp(numOr(p, 'height', 200), 1, 8192),
    fillColor: colorInt(p, 'fillColor', 0xe5484d),
    fillOpacity: clamp(numOr(p, 'fillOpacity', 100), 0, 100) / 100,
    strokeColor: colorInt(p, 'strokeColor', 0x000000),
    strokeWidth: clamp(numOr(p, 'strokeWidth', 0), 0, 512),
    radiusTopLeft: Math.max(0, numOr(p, 'radiusTopLeft', radius)),
    radiusTopRight: Math.max(0, numOr(p, 'radiusTopRight', radius)),
    radiusBottomRight: Math.max(0, numOr(p, 'radiusBottomRight', radius)),
    radiusBottomLeft: Math.max(0, numOr(p, 'radiusBottomLeft', radius)),
    points: clamp(numOr(p, 'points', 5), 3, 64),
    innerRadius: clamp(numOr(p, 'innerRadius', 45), 5, 100) / 100,
  };
}

/** Expressions (over clip-relative `t`) driving a shape's filter-side params. */
export interface ShapeExprs {
  x?: string;
  y?: string;
  rotation?: string;
}

/**
 * `shape.basic` — a parametric shape composited onto whatever the clip chain
 * is carrying (a shape clip's transparent canvas, or a picture, if you put
 * the effect on a video clip).
 *
 * The geometry is RASTERIZED (see shapes.ts for why, with the measurement) and
 * pulled into the filter graph with a looping `movie` source, so the graph is
 *
 *   [in] null                                             [base]
 *        movie=<raster>:loop=0, setpts, format=rgba,
 *          [pad + rotate]?, colorchannelmixer@…_op        [layer]
 *   [base][layer] overlay=x=…:y=…:format=auto             [out]
 *
 * which puts POSITION on the overlay (an expression of `t`, so it exports
 * exactly), ROTATION on `rotate` (whose angle is also an expression of `t`),
 * and OPACITY on a named `colorchannelmixer` that `sendcmd` can drive. Padding
 * before the rotate is what keeps the corners from being clipped as the angle
 * sweeps: `rotate`'s ow/oh are fixed at configuration time, so we size them to
 * the raster's diagonal once instead.
 */
function shapeBuild(effect: Effect, opts: EffectBuildOptions, exprs: ShapeExprs = {}): EffectBuild {
  const raster = rasterizeShape(shapeRasterParams(effect));
  const fileName = `${effect.id}_shape.png`;
  const asset: GeneratedAsset = {
    fileName,
    content: encodePngRgba(raster.rgba, raster.width, raster.height),
  };

  const fps = opts.fps && opts.fps > 0 ? opts.fps : 30;
  const rotation = numOr(effect.params, 'rotation', 0);
  const opacity = clamp(numOr(effect.params, 'opacity', 100), 0, 100);
  const x = exprs.x ?? numOr(effect.params, 'x', 0).toFixed(3);
  const y = exprs.y ?? numOr(effect.params, 'y', 0).toFixed(3);

  const L = `sh_${effect.id}_${opts.scope}`;
  const layer: string[] = [
    `movie=filename='${filterPath(join(opts.lutDir, fileName))}':loop=0`,
    `setpts=N/${fps}/TB`,
    'format=rgba',
  ];
  if (exprs.rotation !== undefined || rotation !== 0) {
    const diag = Math.ceil(Math.hypot(raster.width, raster.height));
    // Params are degrees (what a user types); `rotate` wants radians.
    const angle =
      exprs.rotation !== undefined
        ? `(${exprs.rotation})*PI/180`
        : ((rotation * Math.PI) / 180).toFixed(6);
    layer.push(
      `pad=w=${diag}:h=${diag}:x=(ow-iw)/2:y=(oh-ih)/2:color=black@0`,
      `rotate=a='${angle}':c=none:ow=${diag}:oh=${diag}`,
    );
  }
  // ALWAYS emitted, even at full opacity: `sendcmd` can only address a filter
  // that is already in the graph, and an animated opacity may well start at
  // 100. An identity colorchannelmixer costs a copy, not a decision.
  layer.push(`colorchannelmixer@${effect.id}_op=aa=${(opacity / 100).toFixed(4)}`);

  const step =
    `null[${L}b];` +
    `${layer.join(',')}[${L}s];` +
    `[${L}b][${L}s]overlay=x='(W-w)/2+(${x})':y='(H-h)/2+(${y})':format=auto:shortest=1`;
  return { steps: [step], luts: [], assets: [asset] };
}

/** Where a burn-in sits, as drawtext x/y expressions. */
const TIMECODE_ANCHORS: Record<string, { x: string; y: string }> = {
  top_left: { x: 'M', y: 'M' },
  top: { x: '(w-text_w)/2', y: 'M' },
  top_right: { x: 'w-text_w-M', y: 'M' },
  bottom_left: { x: 'M', y: 'h-text_h-M' },
  bottom: { x: '(w-text_w)/2', y: 'h-text_h-M' },
  bottom_right: { x: 'w-text_w-M', y: 'h-text_h-M' },
};

/**
 * TIMECODE BURN-IN — the window burn every review copy carries.
 *
 * What it is for: a client watching a cut writes "the shot at 01:04:12" and
 * expects that to mean something. Without a burn-in they are reading their
 * player's own clock, which starts at zero and knows nothing about the
 * sequence's start or the source's.
 *
 * TWO FORMS, and the difference is not cosmetic. `drawtext`'s `timecode=`
 * option counts UP from the first frame the filter sees, which is exactly
 * right for an export and exactly wrong for the frame server: a single-frame
 * render always shows frame 0's label whatever instant was asked for. So the
 * preview draws a fixed string the renderer computed, and the export draws the
 * counting form. Same effect, same params, one honest picture each.
 *
 * Nothing is drawn when the renderer supplied neither — a burn-in showing a
 * confidently wrong number is worse than no burn-in.
 */
function timecodeFilters(effect: Effect, opts: EffectBuildOptions): string[] {
  const tc = opts.timecode;
  if (tc === undefined) return [];
  const size = Math.max(6, Math.round(num(effect.params, 'size') || 28));
  const margin = Math.max(0, Math.round(numOrDefault(effect.params, 'margin', 20)));
  const where = str(effect.params, 'position', 'bottom');
  const anchor = TIMECODE_ANCHORS[where] ?? TIMECODE_ANCHORS['bottom']!;
  const boxOpacity = Math.min(1, Math.max(0, numOrDefault(effect.params, 'boxOpacity', 60) / 100));
  const color = str(effect.params, 'color', '#FFFFFF').replace(/^#/, '0x');

  const font = defaultFontFile();
  const parts = [
    ...(font === null ? [] : [`fontfile='${filterPath(font)}'`]),
    `fontcolor=${color}`,
    `fontsize=${size}`,
    `x=${anchor.x.replace(/M/g, String(margin))}`,
    `y=${anchor.y.replace(/M/g, String(margin))}`,
  ];
  if (boxOpacity > 0) {
    parts.push('box=1', `boxcolor=black@${boxOpacity.toFixed(3)}`, `boxborderw=${Math.round(size / 3)}`);
  }
  if (tc.label !== undefined) {
    // NOT escapeDrawtext: that one escapes for arbitrary user text and turns a
    // colon into `\\:`, which inside the quotes leaves a literal backslash and
    // an unquoted colon — ffmpeg then splits the option list there and reports
    // a nonsense colour. A timecode is a fixed alphabet (digits, `:`, `;`), so
    // it gets the exact escaping ffmpeg documents for it.
    parts.push(`text='${tc.label.replace(/[:;]/g, (c) => `\\${c}`)}'`);
  } else if (tc.startTimecode !== undefined && tc.rate !== undefined) {
    // `timecode=` needs its colons escaped, and `text=''` alongside it because
    // drawtext refuses a timecode with no text option at all.
    parts.push(
      `timecode='${tc.startTimecode.replace(/[:;]/g, (c) => `\\${c}`)}'`,
      `timecode_rate=${tc.rate}`,
      "text=''",
    );
  } else {
    return [];
  }
  return [`drawtext=${parts.join(':')}`];
}

/* ------------------------------------------------------------------------ */
/* Dispatch                                                                 */
/* ------------------------------------------------------------------------ */

/** Where generated files land, and how branch labels stay unique in one graph. */
export interface EffectBuildOptions {
  /**
   * Directory the renderer will write generated files into — .cube LUTs and
   * shape-layer .png rasters both land in the render's scratch dir.
   */
  lutDir: string;
  /**
   * Unique-per-clip label scope. Effects that branch the graph mint filter
   * labels; two clips carrying the same effect id in one filter_complex would
   * otherwise collide. Callers pass the clip id.
   */
  scope: string;
  /**
   * Context for `text.timecode`, which cannot be built from its params alone:
   * the label depends on WHERE the clip sits and what the sequence starts at.
   *
   * `label` is a fixed string for a single frame (the frame server renders one
   * instant, and `drawtext`'s own counter would show the clip's first frame
   * whatever time was asked for). `startTimecode` + `rate` drive the counting
   * form for an export. Exactly one is used; both may be absent, and then the
   * effect draws nothing rather than a wrong number.
   */
  timecode?: { label?: string; startTimecode?: string; rate?: string };
  /**
   * Sequence frame rate. A shape layer pulls its raster in with a LOOPING
   * `movie` source, which carries no timestamps of its own — without a time
   * axis nothing in that branch can animate (measured the hard way: a
   * single-frame `movie` swallows every sendcmd after the first).
   */
  fps?: number;
}

/** Filter steps for one effect plus any files they reference. */
export interface EffectBuild {
  steps: string[];
  luts: GeneratedLut[];
  /** Generated binary files (shape-layer rasters) to write into `lutDir`. */
  assets?: GeneratedAsset[];
}

/**
 * A fresh empty build every call — never a shared constant. Callers (and
 * animatedEffectPlan) push into the returned `steps`, so handing back the same
 * arrays twice would let one effect's filters leak into another's.
 */
const empty = (): EffectBuild => ({ steps: [], luts: [] });

const DEFAULT_BUILD_OPTIONS: EffectBuildOptions = { lutDir: '', scope: 'g' };

/**
 * Filter steps + generated LUTs for one effect; empty when the type is
 * unknown or a no-op (forward compatibility — a document written by a newer
 * Sangam still renders, minus the effects this build does not know).
 */
export function buildEffect(effect: Effect, opts: EffectBuildOptions = DEFAULT_BUILD_OPTIONS): EffectBuild {
  switch (effect.type) {
    case 'color.basic':
      return { steps: colorBasicFilters(effect), luts: [] };
    case 'color.lut':
      return { steps: lutFilters(effect), luts: [] };
    case 'color.creative':
      return { steps: creativeFilters(effect), luts: [] };
    case 'color.curves':
      return { steps: curvesFilters(effect), luts: [] };
    case 'color.hue_curves':
      return hueCurvesBuild(effect, opts);
    case 'color.wheels':
      return { steps: wheelsFilters(effect), luts: [] };
    case 'color.hsl_secondary':
      return hslSecondaryBuild(effect, opts);
    // Hand-written rather than a manifest because the eight corners have to be
    // solved into a homography first, and the manifest format has no
    // arithmetic — by design, so a filtergraph injection stays impossible.
    case 'distort.corner_pin':
      return cornerPinBuild(effect, opts);
    case 'color.vignette':
      return { steps: vignetteFilters(effect), luts: [] };
    case 'key.ultra':
      return isUltraKeyV2(effect)
        ? ultraKeyV2Build(effect, opts)
        : { steps: ultraKeyV1Filters(effect), luts: [] };
    case 'transform':
      return { steps: transformFilters(effect), luts: [] };
    case 'text.basic':
      return { steps: textFilters(effect), luts: [] };
    case 'text.timecode':
      return { steps: timecodeFilters(effect, opts), luts: [] };
    case 'shape.basic':
      return shapeBuild(effect, opts);
    case 'solid.basic':
      return { steps: solidFilters(effect), luts: [] };
    // 'text.animator' carries range-selector + property params only; it draws
    // nothing on its own. The renderer collects a clip's animators and hands
    // them to buildTextLayerSteps together with the text.basic they modify.
    case 'text.animator':
      return empty();
    /*
     * CONTROLS draw nothing, and that is their whole job: they are a named
     * value other params are driven from (`set_param_link`), the way After
     * Effects' Expression Controls are. Listed explicitly rather than left to
     * the unknown-type fallthrough, so "this renders nothing" is a decision in
     * the code and the catalogue's drift gate can see it.
     */
    case 'control.number':
    case 'control.color':
    case 'control.checkbox':
    case 'control.point':
      return empty();
    default: {
      // `.sgfx` effects: a manifest, not a case. This is the whole point of
      // the format — the 45th effect costs what the 5th did, and neither needs
      // a line here. Unknown types still fall through to empty(), which is the
      // forward-compatibility rule a document from a newer build relies on.
      const manifest = sgfxById(effect.type);
      if (manifest !== undefined) {
        // A filter this build does not have would fail the parse of the WHOLE
        // graph, not just this effect, so decline and record rather than emit
        // a name ffmpeg will refuse. Fail-open until the probe has run.
        if (manifest.requiresFilter !== undefined && filterMissing(manifest.requiresFilter)) {
          noteDeclinedEffect(effect.type, manifest.requiresFilter);
          return empty();
        }
        // opts.scope, for the same reason every branching effect takes it: a
        // manifest with a `branch` step mints filter labels, and two clips
        // carrying the same effect id would collide in one filter_complex.
        return { steps: compileSgfx(manifest, effect, opts.scope), luts: [] };
      }
      return empty();
    }
  }
}

/** Static shape build with export-side expressions for position and rotation. */
export function shapeFiltersAnimated(
  effect: Effect,
  exprs: ShapeExprs,
  opts: EffectBuildOptions,
): EffectBuild {
  return shapeBuild(effect, opts, exprs);
}

/**
 * Filter steps only. LUT-backed effects (color.hue_curves,
 * color.hsl_secondary, key.ultra's Desaturate) reference a .cube that
 * somebody has to write, so executing callers must use buildEffect and write
 * `luts` into `lutDir` first.
 */
export function effectFilters(effect: Effect, opts?: EffectBuildOptions): string[] {
  return buildEffect(effect, opts).steps;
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
  slot: string;
  filter: string;
  option: string;
  /**
   * Every option this ONE param drives, when it drives more than `option`.
   *
   * Saturation is the case that needed it: `eq` took a single `saturation`
   * number, and its LGPL replacement `lutyuv` scales the two chroma planes
   * through separate `u` and `v` expressions. Without this the sendcmd lane
   * would have driven `u` and quietly left `v` at its seed — a grade that
   * animated half its colour.
   */
  options?: readonly string[];
  /**
   * A filter emitted immediately BEFORE the slot's instance.
   *
   * `lutyuv` needs its input format pinned or it drifts from what `eq` used to
   * do (see EQ_8BIT_FORMATS). `fixed` cannot express this — that adds options
   * to the same filter, and this has to be a filter of its own in front.
   */
  pre?: string;
  format: (v: number) => string;
  /**
   * Extra static options emitted alongside the driven one when this plan has
   * to force-emit the slot's filter (e.g. gblur needs `planes=8` to touch the
   * alpha plane only — sendcmd can set sigma, but not which planes).
   */
  fixed?: string[];
  /**
   * The effect's own builder ALREADY emits this filter under the
   * `filter@<effectId>_<slot>` instance name, so the plan must not emit a
   * second copy — it only registers the sendcmd target. Used where the filter
   * has to stay at a specific place in the chain (key.ultra's chromakey must
   * come first, not be appended after the spill suppression).
   */
  inline?: boolean;
}

const ANIMATABLE: Record<string, Record<string, AnimatableParam>> = {
  // `lutyuv`, not `eq`: eq is GPL-only and cannot be in a shipped build, so
  // these commands used to name a filter that was not in the user's graph at
  // all. The seeded instance and the sendcmd target have to move together —
  // driving a filter the chain no longer emits fails silently, which is how an
  // animated grade would have stopped animating without saying anything.
  'color.basic': {
    contrast: {
      slot: 'lut',
      filter: 'lutyuv',
      option: 'y',
      pre: `format=${EQ_8BIT_FORMATS}`,
      format: (v) => `'${eqLevelsExpr(Number((1 + clamp(v, -100, 100) / 100).toFixed(4)))}'`,
    },
    saturation: {
      slot: 'lut',
      filter: 'lutyuv',
      option: 'u',
      pre: `format=${EQ_8BIT_FORMATS}`,
      options: ['u', 'v'],
      format: (v) => `'${eqLevelsExpr(Number(clamp(1 + clamp(v, -100, 100) / 100, 0, 3).toFixed(4)))}'`,
    },
    tint: { slot: 'cb', filter: 'colorbalance', option: 'gm', format: (v) => ((-clamp(v, -100, 100) / 100) * 0.3).toFixed(4) },
  },
  'color.wheels': Object.fromEntries(
    WHEEL_PARAMS.map(({ key, opt }) => [
      key,
      { slot: 'cb', filter: 'colorbalance', option: opt, format: (v: number) => (clamp(v, -100, 100) / 100).toFixed(4) },
    ]),
  ),
  // Ultra Key: the chromakey instance is emitted in place by the effect's own
  // builder (it MUST be the first step), so tolerance/softness are driven
  // inline. Soften is a plain gblur on the alpha plane and can be appended.
  // Everything else in the Ultra Key model (the matte lut/geq/morphology and
  // the spill LUT) has no runtime-commandable option and is baked + reported.
  'key.ultra': {
    tolerance: {
      slot: 'ck',
      filter: 'chromakey',
      option: 'similarity',
      inline: true,
      format: (v) => (0.01 + (clamp(v, 0, 100) / 100) * 0.44).toFixed(4),
    },
    softness: {
      slot: 'ck',
      filter: 'chromakey',
      option: 'blend',
      inline: true,
      format: (v) => ((clamp(v, 0, 100) / 100) * 0.35).toFixed(4),
    },
    soften: {
      slot: 'soften',
      filter: 'gblur',
      option: 'sigma',
      fixed: ['planes=8'],
      format: (v) => ((clamp(v, 0, 100) / 100) * 8).toFixed(3),
    },
  },
  // A shape layer's opacity is a named colorchannelmixer the shape builder
  // ALWAYS emits (inline), inside the shape's own overlay branch — sendcmd
  // reaches it graph-wide, which was measured, not assumed.
  'shape.basic': {
    opacity: {
      slot: 'op',
      filter: 'colorchannelmixer',
      option: 'aa',
      inline: true,
      format: (v) => (clamp(v, 0, 100) / 100).toFixed(4),
    },
  },
};

/**
 * Params animated OUTSIDE the clip's filter chain, so animatedEffectPlan must
 * not report them as baked: transform x/y ride the compositing overlay, whose
 * x/y options are expressions of time (see keyframeExpr in ffmpeg.ts).
 */
const EXTERNALLY_DRIVEN: Record<string, readonly string[]> = {
  transform: ['x', 'y'],
};

/**
 * Params the effect's OWN builder emits as an ffmpeg expression over `t`, so
 * they are exact in export and must not be reported as baked either. A shape
 * layer's position rides its overlay and its rotation rides `rotate`, both of
 * which evaluate per frame.
 */
const EXPRESSION_DRIVEN: Record<string, readonly string[]> = {
  'shape.basic': ['x', 'y', 'rotation'],
  // audio.gain draws nothing; its curve is compiled into the `volume` filter's
  // own expression in the export's AUDIO pass (see audioGainSteps in
  // ffmpeg.ts), so it is exact and must never be reported as baked.
  'audio.gain': ['gain'],
  // Mirrors TEXT_EXPR_PARAMS below (declared after this table, so spelled out
  // rather than referenced — a const initialised at module load cannot reach
  // forward into its own temporal dead zone).
  'text.basic': ['opacity', 'x', 'y', 'fontSize'],
};

/** Which lane an animated param takes in export (docs/engineering/animation.md). */
export function exportLane(effectType: string, param: string): 'sendcmd' | 'expression' | 'baked' {
  if (ANIMATABLE[effectType]?.[param] !== undefined) return 'sendcmd';
  if (
    (EXTERNALLY_DRIVEN[effectType] ?? []).includes(param) ||
    (EXPRESSION_DRIVEN[effectType] ?? []).includes(param)
  ) {
    return 'expression';
  }
  return 'baked';
}

/**
 * Where in the layer pipeline an effect runs (see SgfxManifest.stage).
 *
 * Only `.sgfx` manifests can ask for `post_geometry` today; every
 * hand-written effect is a clip effect, and `transform` is its own separate
 * stage handled by name because it existed first.
 */
export function effectStage(effectType: string): 'clip' | 'post_geometry' {
  return sgfxById(effectType)?.stage ?? 'clip';
}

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
  /** Generated .cube files these steps reference (write them before running). */
  luts: GeneratedLut[];
  /** Generated binary files these steps reference (shape rasters). */
  assets: GeneratedAsset[];
  /** Params this plan drives over time via sendcmd. */
  commands: AnimatedCommandTarget[];
  /** Animated params that could NOT be driven and were baked instead. */
  baked: string[];
}

/**
 * The sendcmd target for one animated param of one effect, or undefined when
 * that param does not take the sendcmd lane. Exported so builders that emit
 * their own graph (the shape layer) can still register their commands without
 * re-deriving the instance-name convention.
 */
export function animatableCommand(effect: Effect, param: string): AnimatedCommandTarget | undefined {
  const info = ANIMATABLE[effect.type]?.[param];
  if (info === undefined) return undefined;
  return {
    target: `${info.filter}@${effect.id}_${info.slot}`,
    option: info.option,
    param,
    format: info.format,
  };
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
  buildOptions: EffectBuildOptions = DEFAULT_BUILD_OPTIONS,
): AnimatedEffectPlan {
  const table = ANIMATABLE[effect.type];
  const external = [
    ...(EXTERNALLY_DRIVEN[effect.type] ?? []),
    ...(EXPRESSION_DRIVEN[effect.type] ?? []),
  ];
  const driven = animatedParams.filter((p) => table?.[p] !== undefined);
  const baked = animatedParams.filter((p) => table?.[p] === undefined && !external.includes(p));
  if (driven.length === 0) {
    const built = buildEffect(effect, buildOptions);
    return { filters: built.steps, luts: built.luts, assets: built.assets ?? [], commands: [], baked };
  }

  const commands: AnimatedCommandTarget[] = [];
  const targetFor = (info: AnimatableParam): string => `${info.filter}@${effect.id}_${info.slot}`;

  // Inline params: the effect's builder already emits the named instance in
  // the right place, so nothing is zeroed and nothing is appended.
  for (const param of driven) {
    const info = table![param]!;
    if (info.inline !== true) continue;
    for (const option of info.options ?? [info.option]) {
      commands.push({ target: targetFor(info), option, param, format: info.format });
    }
  }

  // Static build for everything that is not animated, minus the slots we are
  // about to own (their params are re-emitted with the seed values below).
  const ownedSlots = new Set(driven.filter((p) => table![p]!.inline !== true).map((p) => table![p]!.slot));
  const staticEffect: Effect = { ...effect, params: { ...effect.params } };
  for (const [param, info] of Object.entries(table!)) {
    if (info.inline !== true && ownedSlots.has(info.slot)) staticEffect.params[param] = 0;
  }
  const built = buildEffect(staticEffect, buildOptions);
  const filters = built.steps;

  for (const slot of ownedSlots) {
    const slotParams = Object.entries(table!).filter(([, info]) => info.slot === slot && info.inline !== true);
    const filterName = slotParams[0]![1].filter;
    const target = `${filterName}@${effect.id}_${slot}`;
    const opts = slotParams.flatMap(([param, info]) => {
      const seed = animatedParams.includes(param) ? valueAt0(param) : num(effect.params, param);
      const value = info.format(seed);
      return (info.options ?? [info.option]).map((option) => `${option}=${value}`);
    });
    const fixed = [...new Set(slotParams.flatMap(([, info]) => info.fixed ?? []))];
    // Any format pin the slot needs goes in FRONT of the instance, not into it.
    const pre = slotParams.find(([, info]) => info.pre !== undefined)?.[1].pre;
    if (pre !== undefined) filters.push(pre);
    filters.push(`${target}=${[...opts, ...fixed].join(':')}`);
    for (const [param, info] of slotParams) {
      if (!driven.includes(param)) continue;
      for (const option of info.options ?? [info.option]) {
        commands.push({ target, option, param, format: info.format });
      }
    }
  }
  return { filters, luts: built.luts, assets: built.assets ?? [], commands, baked };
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
/**
 * The ANCHOR POINT, expressed as a pad rather than as arithmetic.
 *
 * ffmpeg's `scale` and `rotate` both work about the centre of their input, and
 * the compositing overlay centres the finished layer. After Effects instead
 * measures scale, rotation and position from an anchor anywhere on the layer —
 * which is what lets a lower-third swing open from its left edge or a logo spin
 * about a corner.
 *
 * The obvious implementation computes the compensating translation:
 * `Δ = -R·(s·d)` for an anchor offset `d` from the centre. It needs the
 * layer's post-fit pixel size, which depends on the source aspect, the crop and
 * the mask — three things that can move independently, so the arithmetic would
 * be wrong in ways that only show up on some footage.
 *
 * This does it geometrically instead. Pad the layer ASYMMETRICALLY so the
 * anchor sits at the centre of the padded canvas: with the anchor at fraction
 * `a`, pad to `2·max(a, 1-a)` of the width and place the input at
 * `(max(a, 1-a) - a)`. The anchor then lands at exactly half the new width. Now
 * ffmpeg's centre-based scale and rotate ARE anchor-based, and the overlay that
 * centres the canvas is placing the anchor — which is precisely AE's rule that
 * position moves the anchor point.
 *
 * Three things fall out of it, all of them wanted:
 *  - Everything is a fraction of `iw`/`ih`, so nothing here needs to know the
 *    layer's size. The crop and the mask can change it freely.
 *  - A centred anchor gives `max(0.5, 0.5) = 0.5`, so the factor is 1 and the
 *    pad is skipped entirely. **The default costs nothing**, which matters
 *    because every project written before this existed has no anchor at all.
 *  - The padding is transparent, so the grown canvas composites as if it were
 *    not there. `format=yuva444p` first, or `black@0` fills with opaque black.
 *
 * The cost is canvas area: an anchor on an edge doubles that axis. That is the
 * honest price of doing it without size arithmetic, and it is bounded at 2×.
 */
function anchorPad(effect: Effect): string[] {
  const ax = clamp(numOr(effect.params, 'anchorX', 0.5), 0, 1);
  const ay = clamp(numOr(effect.params, 'anchorY', 0.5), 0, 1);
  const mx = Math.max(ax, 1 - ax);
  const my = Math.max(ay, 1 - ay);
  // Centred on both axes: nothing to do, and no filter to pay for.
  if (mx === 0.5 && my === 0.5) return [];
  return [
    'format=yuva444p',
    `pad=w=trunc(iw*${(2 * mx).toFixed(6)}/2)*2:h=trunc(ih*${(2 * my).toFixed(6)}/2)*2:` +
      `x=trunc(iw*${(mx - ax).toFixed(6)}):y=trunc(ih*${(my - ay).toFixed(6)}):color=black@0`,
  ];
}

function transformFilters(effect: Effect): string[] {
  const steps: string[] = [];
  const scale = clamp(numOr(effect.params, 'scale', 100), 1, 1000);
  /**
   * NON-UNIFORM SCALE, as a per-axis MULTIPLIER on `scale` rather than a
   * replacement for it.
   *
   * The obvious design — `scaleX`/`scaleY` default to `scale` and override it
   * — has a trap in it. The UI creates every param up front (`set_animation`
   * refuses a param the effect does not already carry), so a freshly created
   * transform would hold `scaleX: 100, scaleY: 100`, and dragging the Scale
   * slider would then do NOTHING because the two axis values already say 100.
   * A control that silently stops working is worse than one that is missing.
   *
   * Multiplying instead keeps everything additive and every control live:
   * absent or 100 means "no change on this axis", `scale` stays the uniform
   * control it always was, and a document written before these existed renders
   * identically. Squash and stretch — the oldest principle in animation — is
   * then `scaleY` alone while `scale` holds.
   */
  const scaleX = clamp(numOr(effect.params, 'scaleX', 100), 1, 1000);
  const scaleY = clamp(numOr(effect.params, 'scaleY', 100), 1, 1000);
  const rotation = numOr(effect.params, 'rotation', 0);
  const opacity = clamp(numOr(effect.params, 'opacity', 100), 0, 100);

  // Before the scale and the rotate, because it is what makes both of them
  // measure from the anchor instead of the centre.
  steps.push(...anchorPad(effect));

  const fx = (scale / 100) * (scaleX / 100);
  const fy = (scale / 100) * (scaleY / 100);
  if (fx !== 1 || fy !== 1) {
    // Even dimensions keep yuv420p encoders happy downstream.
    steps.push(`scale=w=trunc(iw*${fx.toFixed(6)}/2)*2:h=trunc(ih*${fy.toFixed(6)}/2)*2`);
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
  // Pick a font that can actually draw this string (render/fonts.ts): the
  // requested one wins whenever it covers the text, otherwise a bundled face
  // that does. Substituting is what every text engine does; drawing boxes is
  // not.
  const opts = [
    `fontfile='${filterPath(resolveFont(text, str(effect.params, 'fontFile', DEFAULT_FONT())).path)}'`,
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

/* ------------------------------------------------------------------------ */
/* Per-character text layers (text animators, Doc 01 §4.10)                 */
/* ------------------------------------------------------------------------ */

/**
 * Per-unit values, either as fixed numbers (the frame server renders one
 * instant, so everything is a constant) or as ffmpeg expressions over
 * clip-relative `t` (export). One shape for both paths so the two can never
 * disagree about which glyph goes where.
 */
export interface TextUnitDraw {
  /** Pixels from the LEFT EDGE of the line box. */
  x: string;
  /** Pixels the baseline moves DOWN from the layer's baseline. */
  y: string;
  fontSize: string;
  /** 0..1. */
  alpha: string;
  /** '0xRRGGBB' — drawtext's fontcolor is not an expression, so this is fixed. */
  color: string;
}

/** A number formatted for a drawtext option, or an expression, unchanged. */
export function fixedDraw(unit: UnitState): TextUnitDraw {
  return {
    x: unit.x.toFixed(3),
    y: unit.y.toFixed(3),
    fontSize: unit.fontSize.toFixed(3),
    alpha: unit.alpha.toFixed(4),
    color: unit.color,
  };
}

/**
 * One `drawtext` per character (or one for the whole line, when the layout
 * had to fall back — see textlayout.ts).
 *
 * Two positioning models, deliberately:
 *
 *  - **per character**: `x` is measured from the line box's left edge, and
 *    `y` is a BASELINE — `y='(h-lineHeight)/2 + ascentPx + dy - ascent'`,
 *    where `ascent` is drawtext's own per-glyph-run ascent. That last term is
 *    the whole trick: drawtext aligns a run's INK TOP to `y`, so 'A', 'o' and
 *    'g' drawn at one `y` would sit at three different heights. Subtracting
 *    the run's ascent pins every character to a shared baseline instead
 *    (verified with a pixel test). Shaping is turned OFF here so the glyph
 *    advances ffmpeg uses are the same unkerned `hmtx` advances we measured.
 *  - **per cluster** (Indic): the same baseline geometry, but shaping stays
 *    ON. That is the entire point of the akshara path — each cluster must
 *    reorder its matra and form its conjunct INSIDE its own draw, and turning
 *    shaping off would hand back the dotted circles the split exists to avoid.
 *  - **whole line**: exactly the pre-animator geometry — `x='(w-text_w)/2+X'`,
 *    `y='(h-text_h)/2+Y'`, shaping ON, which is what keeps Arabic correct.
 */
export function buildTextLayerSteps(
  effect: Effect,
  layout: TextLayout,
  units: readonly UnitState[],
  draws: readonly TextUnitDraw[],
  lineWidth: number,
  /**
   * The font the caller RESOLVED — after coverage substitution — not the one
   * the effect stores. Those differ exactly when it matters: a Hindi title on
   * a Latin font measured against the substituted Devanagari face and drew
   * with the Latin one, i.e. a row of empty boxes. Optional only so a caller
   * with no resolver still gets the old behaviour rather than an empty path.
   */
  resolvedFontFile?: string,
): string[] {
  if (units.length === 0) return [];
  const fontFile = resolvedFontFile ?? str(effect.params, 'fontFile', DEFAULT_FONT());
  const borderWidth = Math.max(0, Math.round(numOr(effect.params, 'borderWidth', 0)));
  const borderColor = str(effect.params, 'borderColor', '0x000000');
  // Both split granularities are POSITIONED by us; only the code-point path
  // turns shaping off.
  const positioned = layout.granularity !== 'line';
  const lw = lineWidth.toFixed(3);
  const lh = layout.lineHeightPx.toFixed(3);
  const asc = layout.ascentPx.toFixed(3);

  const steps: string[] = [];
  units.forEach((unit, i) => {
    if (unit.blank || unit.text.length === 0) return;
    const draw = draws[i];
    if (draw === undefined) return;
    const opts = [
      // The UNIT's font, not the layer's: a split layout is one drawtext each,
      // so a Hinglish line draws its Latin and its Devanagari with the faces
      // that can each render them.
      `fontfile='${filterPath(unit.font || fontFile)}'`,
      `text='${escapeDrawtext(unit.text)}'`,
      `fontsize='${draw.fontSize}'`,
      `fontcolor=${draw.color}`,
      `alpha='${draw.alpha}'`,
    ];
    if (positioned) {
      opts.push(`x='(w-${lw})/2+(${draw.x})'`, `y='(h-${lh})/2+${asc}+(${draw.y})-ascent'`);
      if (layout.granularity === 'character') opts.push('text_shaping=0');
    } else {
      opts.push(`x='(w-text_w)/2+(${draw.x})'`, `y='(h-text_h)/2+(${draw.y})'`);
    }
    if (borderWidth > 0) opts.push(`borderw=${borderWidth}`, `bordercolor=${borderColor}`);
    steps.push(`drawtext=${opts.join(':')}`);
  });
  return steps;
}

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
/**
 * Resolved at call time, not module load: the bundled fonts (assets/fonts,
 * all OFL) are the default, with system faces only as a dev-checkout
 * fallback. A hard-coded /usr/share path meant no title rendered at all on
 * Windows — the primary target platform.
 */
const DEFAULT_FONT = (): string => defaultFontFile();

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
  const fontFile = resolveFont(text, str(effect.params, 'fontFile', DEFAULT_FONT())).path;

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
