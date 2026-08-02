/**
 * Turning text animators into per-character draw state (Doc 01 §4.10).
 *
 * `formats/src/textanim.ts` answers "how much does this animator apply to
 * character i" (the range selector). This file answers "so where, how big,
 * how opaque and what colour is character i" — pure, so the frame server and
 * the export path derive identical numbers, and so the maths is unit-testable
 * without ffmpeg anywhere near it.
 *
 * Property composition, stated once so the docs and the code agree:
 *
 *   position   x/y are ADDED:            dx = Σ aₖ · xₖ
 *   scale      MULTIPLIED as a blend:    s  = Π (1 + aₖ · (scaleₖ/100 − 1))
 *   opacity    BLENDED in sequence:      o ← o + aₖ · (opacityₖ − o)
 *   tracking   ADDED, then accumulated:  character i shifts by Σ_{j<i} track_j
 *   fillColor  BLENDED in sequence, per channel
 *   rotation   summed — and NOT RENDERED, see the note on UnitState.rotation
 */

import {
  selectorAmount,
  type RangeSelector,
} from '@sangam/formats';
import type { TextLayout } from './textlayout.js';

/** One animator with its params already evaluated at a point in time. */
export interface AnimatorState {
  selector: RangeSelector;
  x: number;
  y: number;
  /** Percent; 100 = no change. */
  scale: number;
  /** Degrees. */
  rotation: number;
  /** Percent; the character's opacity blends TOWARD this. */
  opacity: number;
  /** Extra letter spacing in pixels, applied after the character. */
  tracking: number;
  /** '0xRRGGBB', or null to leave the base fill alone. */
  fillColor: string | null;
}

/** The text layer's own values, before any animator. */
export interface TextBaseState {
  fontSize: number;
  /** Output pixels from the frame centre. */
  x: number;
  y: number;
  /** Percent. */
  opacity: number;
  /** '0xRRGGBB'. */
  color: string;
}

export interface UnitState {
  text: string;
  /** The font file this unit draws with, carried through from the layout. */
  font: string;
  blank: boolean;
  /** Pixels from the LEFT EDGE of the (tracked) line box. */
  x: number;
  /** Pixels the baseline moves down from the layer's baseline. */
  y: number;
  fontSize: number;
  /** 0..1, for drawtext's alpha. */
  alpha: number;
  color: string;
  /**
   * Degrees. Carried so nothing is silently dropped, but the drawtext-based
   * layer CANNOT rotate an individual glyph — see docs/engineering/motion.md.
   * `evaluateTextUnits` reports a warning when this is ever non-zero.
   */
  rotation: number;
}

export interface TextUnitsResult {
  units: UnitState[];
  /** Line width in pixels including tracking (0 for the whole-line fallback). */
  lineWidth: number;
  warnings: string[];
}

const DEFAULT_ANIMATOR: Omit<AnimatorState, 'selector'> = {
  x: 0,
  y: 0,
  scale: 100,
  rotation: 0,
  opacity: 100,
  tracking: 0,
  fillColor: null,
};

export function defaultAnimatorProps(): Omit<AnimatorState, 'selector'> {
  return { ...DEFAULT_ANIMATOR };
}

function parseColor(color: string): [number, number, number] {
  const hex = color.replace(/^0x/i, '').replace(/^#/, '');
  const n = Number.parseInt(hex.slice(0, 6).padStart(6, '0'), 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

function formatColor(r: number, g: number, b: number): string {
  const clamp = (v: number): number => Math.min(255, Math.max(0, Math.round(v)));
  return `0x${((clamp(r) << 16) | (clamp(g) << 8) | clamp(b)).toString(16).padStart(6, '0').toUpperCase()}`;
}

/**
 * Draw state for every unit of a laid-out line at one instant.
 *
 * `layout.granularity === 'line'` (a complex script, an unreadable font, or a
 * line past the per-character cap) collapses to a single unit — the animators
 * still apply, they just apply to the whole line at once, which is exactly
 * what the fallback promises.
 */
export function evaluateTextUnits(
  layout: TextLayout,
  base: TextBaseState,
  animators: readonly AnimatorState[],
): TextUnitsResult {
  const n = layout.units.length;
  const warnings: string[] = [];
  if (n === 0) return { units: [], lineWidth: 0, warnings };

  const [br, bg, bb] = parseColor(base.color);
  const raw: Array<UnitState & { advance: number; track: number }> = [];

  for (let i = 0; i < n; i++) {
    const unit = layout.units[i]!;
    let dx = 0;
    let dy = 0;
    let scale = 1;
    let rotation = 0;
    let opacity = base.opacity;
    let track = 0;
    let r = br;
    let g = bg;
    let b = bb;

    for (const anim of animators) {
      const a = selectorAmount(i, n, anim.selector);
      if (a === 0) continue;
      dx += a * anim.x;
      dy += a * anim.y;
      scale *= 1 + a * (anim.scale / 100 - 1);
      rotation += a * anim.rotation;
      opacity += a * (anim.opacity - opacity);
      track += a * anim.tracking;
      if (anim.fillColor !== null) {
        const [ar, ag, ab] = parseColor(anim.fillColor);
        r += a * (ar - r);
        g += a * (ag - g);
        b += a * (ab - b);
      }
    }

    raw.push({
      text: unit.text,
      font: unit.font,
      blank: unit.blank,
      x: unit.x + dx,
      y: dy,
      fontSize: Math.max(1, base.fontSize * scale),
      alpha: Math.min(1, Math.max(0, opacity / 100)),
      color: formatColor(r, g, b),
      rotation,
      advance: unit.advance,
      track,
    });
  }

  // Tracking shifts every LATER character; the trailing character's own
  // tracking does not widen the line (After Effects' behaviour), so the line
  // stays visually centred.
  let carried = 0;
  for (let i = 0; i < raw.length; i++) {
    const u = raw[i]!;
    u.x += carried;
    carried += u.track;
  }
  const lastAdvance = raw.length > 0 ? raw[raw.length - 1]!.advance : 0;
  const lineWidth = layout.granularity === 'line' ? 0 : (raw[raw.length - 1]?.x ?? 0) + lastAdvance;

  // Scale grows a glyph from its left edge and its baseline; recentre it on
  // its own slot horizontally so a "pop" reads as a pop and not a nudge.
  const units: UnitState[] = raw.map((u) => ({
    text: u.text,
    font: u.font,
    blank: u.blank,
    x: u.x + (u.advance * (1 - u.fontSize / base.fontSize)) / 2,
    y: u.y,
    fontSize: u.fontSize,
    alpha: u.alpha,
    color: u.color,
    rotation: u.rotation,
  }));

  if (units.some((u) => Math.abs(u.rotation) > 1e-6)) {
    warnings.push(
      'text animator rotation is not rendered: drawtext cannot rotate a single glyph ' +
        '(it lands with the GPU compositor) — position, scale, opacity, tracking and fill colour do render',
    );
  }
  return { units, lineWidth, warnings };
}

/* ------------------------------------------------------------------ */
/* Sampled series → ffmpeg expression                                  */
/* ------------------------------------------------------------------ */

export interface SeriesPoint {
  /** Seconds, clip-relative. */
  t: number;
  v: number;
}

/**
 * Drop points a straight line already explains to within `tolerance`.
 *
 * Per-character animator state is not a keyframe curve — it is the *result*
 * of a selector sweeping across characters, so it has no keyframes of its own
 * and has to be sampled. A raw sample per frame would unroll into one `if()`
 * branch per frame per character; in practice a character's position or alpha
 * is flat, then ramps, then flat again, and this collapses that to a handful
 * of points with no visible difference.
 */
export function compressSeries(points: readonly SeriesPoint[], tolerance: number): SeriesPoint[] {
  if (points.length <= 2) return [...points];
  const out: SeriesPoint[] = [points[0]!];
  let anchorIdx = 0;
  for (let i = 1; i < points.length - 1; i++) {
    const anchor = points[anchorIdx]!;
    const next = points[i + 1]!;
    const span = next.t - anchor.t;
    let fits = true;
    // Every point between the anchor and `next` must sit on their chord.
    for (let j = anchorIdx + 1; j <= i; j++) {
      const p = points[j]!;
      const predicted = span <= 0 ? anchor.v : anchor.v + ((next.v - anchor.v) * (p.t - anchor.t)) / span;
      if (Math.abs(predicted - p.v) > tolerance) {
        fits = false;
        break;
      }
    }
    if (!fits) {
      out.push(points[i]!);
      anchorIdx = i;
    }
  }
  out.push(points[points.length - 1]!);
  return out;
}

/**
 * A piecewise-linear ffmpeg expression over `t` for a sampled series. Same
 * nested-`if()` shape as `keyframeExpr`, and like it the value HOLDS outside
 * the sampled range.
 */
export function linearSeriesExpr(points: readonly SeriesPoint[], decimals = 3): string {
  if (points.length === 0) return '0';
  const fmt = (v: number): string => v.toFixed(decimals);
  if (points.length === 1) return fmt(points[0]!.v);
  let expr = fmt(points[points.length - 1]!.v);
  for (let i = points.length - 1; i > 0; i--) {
    const p0 = points[i - 1]!;
    const p1 = points[i]!;
    const span = p1.t - p0.t;
    const seg =
      span <= 1e-9
        ? fmt(p1.v)
        : `${fmt(p0.v)}+${fmt(p1.v - p0.v)}*(t-${p0.t.toFixed(4)})/${span.toFixed(4)}`;
    expr = `if(lt(t\\,${p1.t.toFixed(4)})\\,${seg}\\,${expr})`;
  }
  return `if(lt(t\\,${points[0]!.t.toFixed(4)})\\,${fmt(points[0]!.v)}\\,${expr})`;
}

/** True when every sample is the same value — no expression needed. */
export function seriesIsConstant(points: readonly SeriesPoint[], tolerance: number): boolean {
  if (points.length === 0) return true;
  const first = points[0]!.v;
  return points.every((p) => Math.abs(p.v - first) <= tolerance);
}
