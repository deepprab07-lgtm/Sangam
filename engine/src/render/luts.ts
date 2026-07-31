/**
 * Generated 3D LUTs — the fast, exact way to express per-pixel colour maths
 * that ffmpeg's stock filters cannot say (Doc 01 §4.5: the Hue-vs-* curves and
 * the HSL Secondary key).
 *
 * Why LUTs and not `geq`: both are exact, but `geq` re-evaluates a long
 * expression for every pixel of every plane (measured here: ~0.6 s per 1080p
 * frame for a single HSL key expression, ~18 min for a one-minute export),
 * while `lut3d` is C code walking a 33³ table with tetrahedral interpolation —
 * the same technique Lumetri itself bakes its curves down to on the GPU.
 * Everything in this file is a PURE function of the effect params: same
 * params, same bytes, so the render stays deterministic and the .cube can be
 * dumped and inspected.
 *
 * The cost is quantisation: a 33³ grid samples the cube every ~8/255 per axis.
 * Smooth curves and soft keys are visually exact; a hair-thin hue key with
 * zero softness can show a stair-step at the boundary. Raise LUT_SIZE (odd
 * numbers only — the grid must land exactly on the mid-point) if that ever
 * matters more than the ~1 MB scratch file per render.
 */

/** Grid points per axis. 33 is the industry-standard .cube size. */
export const LUT_SIZE = 33;

/** A .cube file the renderer must write into its scratch dir before running. */
export interface GeneratedLut {
  /** File name (not a path) — the renderer writes it into the render's tmp dir. */
  fileName: string;
  content: string;
}

/* ------------------------------------------------------------------ */
/* Colour space (pure, 0..1 RGB ↔ HSL with hue in degrees)             */
/* ------------------------------------------------------------------ */

export interface Hsl {
  /** 0..360; 0 for neutral colours. */
  h: number;
  /** 0..1 */
  s: number;
  /** 0..1 */
  l: number;
}

export function rgbToHsl(r: number, g: number, b: number): Hsl {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d <= 1e-9) return { h: 0, s: 0, l };
  const s = d / (1 - Math.abs(2 * l - 1));
  let h: number;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h *= 60;
  if (h < 0) h += 360;
  return { h, s: Math.min(1, s), l };
}

export function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const hue = ((h % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = l - c / 2;
  let rgb: [number, number, number];
  if (hue < 60) rgb = [c, x, 0];
  else if (hue < 120) rgb = [x, c, 0];
  else if (hue < 180) rgb = [0, c, x];
  else if (hue < 240) rgb = [0, x, c];
  else if (hue < 300) rgb = [x, 0, c];
  else rgb = [c, 0, x];
  return [clamp01(rgb[0] + m), clamp01(rgb[1] + m), clamp01(rgb[2] + m)];
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

/** Shortest distance between two hue angles, 0..180 degrees. */
export function hueDistance(a: number, b: number): number {
  const d = Math.abs((((a - b) % 360) + 360) % 360);
  return d > 180 ? 360 - d : d;
}

/* ------------------------------------------------------------------ */
/* .cube writing                                                       */
/* ------------------------------------------------------------------ */

/**
 * Serialize a colour map as an Adobe .cube. Red varies fastest, then green,
 * then blue — the order every .cube reader (including ffmpeg's lut3d) expects.
 */
export function buildCube(size: number, map: (r: number, g: number, b: number) => [number, number, number]): string {
  const lines: string[] = [`LUT_3D_SIZE ${size}`, 'DOMAIN_MIN 0.0 0.0 0.0', 'DOMAIN_MAX 1.0 1.0 1.0', ''];
  const last = size - 1;
  for (let bi = 0; bi < size; bi++) {
    for (let gi = 0; gi < size; gi++) {
      for (let ri = 0; ri < size; ri++) {
        const [r, g, b] = map(ri / last, gi / last, bi / last);
        lines.push(`${r.toFixed(6)} ${g.toFixed(6)} ${b.toFixed(6)}`);
      }
    }
  }
  return `${lines.join('\n')}\n`;
}

/* ------------------------------------------------------------------ */
/* Hue wheels (the Hue vs Sat / Hue / Luma curves)                     */
/* ------------------------------------------------------------------ */

/**
 * The six control points of a hue curve, at the primaries/secondaries:
 * Red 0°, Yellow 60°, Green 120°, Cyan 180°, Blue 240°, Magenta 300°.
 * (Lumetri lets you place points anywhere on the hue axis; six fixed,
 * evenly-spaced handles are the same "slider form" this build already uses
 * for Curves and Color Wheels — see docs/engineering/color.md.)
 */
export const HUE_NODES = ['R', 'Y', 'G', 'C', 'B', 'M'] as const;
export type HueNode = (typeof HUE_NODES)[number];

/**
 * Periodic Catmull-Rom through the six nodes: C¹-continuous, passes exactly
 * through every control point, and wraps at 360° so red never gets a seam.
 */
export function sampleHueWheel(values: readonly number[], hueDeg: number): number {
  const n = values.length;
  if (n === 0) return 0;
  const step = 360 / n;
  const x = ((hueDeg % 360) + 360) % 360 / step;
  const i = Math.floor(x);
  const t = x - i;
  const at = (k: number): number => values[((k % n) + n) % n] ?? 0;
  const p0 = at(i - 1);
  const p1 = at(i);
  const p2 = at(i + 1);
  const p3 = at(i + 2);
  return (
    0.5 *
    (2 * p1 + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t * t + (-p0 + 3 * p1 - 3 * p2 + p3) * t * t * t)
  );
}

/**
 * How strongly a hue-driven curve is allowed to act on a pixel. Hue is
 * meaningless for a neutral colour, so the effect ramps in over the first 15%
 * of saturation instead of jittering greys around (this is why a Hue vs Luma
 * curve does not brighten a grey wall).
 */
function hueWeight(s: number): number {
  return clamp01(s / 0.15);
}

export interface HueCurvesParams {
  /** Hue vs Sat: -100 = fully desaturate that hue, +100 = double saturation. */
  sat: readonly number[];
  /** Hue vs Hue: ±100 = ±60° of hue rotation. */
  hue: readonly number[];
  /** Hue vs Luma: ±100 = ×0.5 … ×1.5 lightness. */
  luma: readonly number[];
}

/** True when every node of every curve sits at 0 (nothing to render). */
export function hueCurvesAreNeutral(p: HueCurvesParams): boolean {
  return [...p.sat, ...p.hue, ...p.luma].every((v) => v === 0);
}

/** Max hue rotation in degrees at ±100 on a Hue vs Hue node. */
const HUE_SHIFT_DEG = 60;
/** Max lightness gain swing at ±100 on a Hue vs Luma node. */
const LUMA_GAIN_SWING = 0.5;

export function hueCurvesCube(p: HueCurvesParams, size = LUT_SIZE): string {
  return buildCube(size, (r, g, b) => {
    const { h, s, l } = rgbToHsl(r, g, b);
    const w = hueWeight(s);
    if (w <= 0) return [r, g, b];
    const satMul = 1 + (sampleHueWheel(p.sat, h) / 100) * w;
    const lumaMul = 1 + (sampleHueWheel(p.luma, h) / 100) * LUMA_GAIN_SWING * w;
    const hueShift = (sampleHueWheel(p.hue, h) / 100) * HUE_SHIFT_DEG * w;
    return hslToRgb(h + hueShift, clamp01(s * satMul), clamp01(l * lumaMul));
  });
}

/* ------------------------------------------------------------------ */
/* HSL Secondary key                                                   */
/* ------------------------------------------------------------------ */

export interface HslKeyParams {
  /** Centre of the hue band, 0..360. */
  hue: number;
  /** Half-width of the hue band in degrees, 0..180 (>=180 keys every hue). */
  hueRange: number;
  /** Saturation window, 0..100. */
  satMin: number;
  satMax: number;
  /** Lightness window, 0..100. */
  lumaMin: number;
  lumaMax: number;
  /** Edge softness 0..100 — the ramp outside each window. */
  softness: number;
  /** Key everything OUTSIDE the window instead. */
  invert?: boolean;
}

/** Linear ramp: 1 inside [lo, hi], falling to 0 across `soft` beyond each edge. */
function windowWeight(v: number, lo: number, hi: number, soft: number): number {
  if (v >= lo && v <= hi) return 1;
  if (soft <= 0) return 0;
  const d = v < lo ? lo - v : v - hi;
  return clamp01(1 - d / soft);
}

/** Membership of one colour in the key, 0..1. Exported for tests/explanations. */
export function hslKeyMask(p: HslKeyParams, r: number, g: number, b: number): number {
  const { h, s, l } = rgbToHsl(r, g, b);
  const softDeg = (p.softness / 100) * 60;
  const softPct = (p.softness / 100) * 30;
  const mh = p.hueRange >= 180 ? 1 : hueBand(h, p, softDeg);
  const ms = windowWeight(s * 100, p.satMin, p.satMax, softPct);
  const ml = windowWeight(l * 100, p.lumaMin, p.lumaMax, softPct);
  const m = mh * ms * ml;
  return p.invert === true ? 1 - m : m;
}

function hueBand(h: number, p: HslKeyParams, softDeg: number): number {
  const d = hueDistance(h, p.hue);
  if (d <= p.hueRange) return 1;
  if (softDeg <= 0) return 0;
  return clamp01(1 - (d - p.hueRange) / softDeg);
}

/** A .cube whose output is the key mask replicated into R=G=B (a grey matte). */
export function hslKeyMaskCube(p: HslKeyParams, size = LUT_SIZE): string {
  return buildCube(size, (r, g, b) => {
    const m = hslKeyMask(p, r, g, b);
    return [m, m, m];
  });
}

/* ------------------------------------------------------------------ */
/* Hue-band desaturation (Ultra Key's Spill Suppression "Desaturate")  */
/* ------------------------------------------------------------------ */

/**
 * Pull the saturation out of one hue band and leave every other colour alone
 * — what "desaturate the leftover green fringe" actually means once the spill
 * has been suppressed.
 */
export function hueBandDesaturateCube(
  hueDeg: number,
  rangeDeg: number,
  amount: number,
  size = LUT_SIZE,
): string {
  const a = clamp01(amount);
  return buildCube(size, (r, g, b) => {
    const { h, s, l } = rgbToHsl(r, g, b);
    const d = hueDistance(h, hueDeg);
    if (d >= rangeDeg) return [r, g, b];
    // Cosine roll-off across the band so the edge of the band is invisible.
    const w = 0.5 * (1 + Math.cos((d / Math.max(1e-6, rangeDeg)) * Math.PI));
    return hslToRgb(h, clamp01(s * (1 - a * w)), l);
  });
}
