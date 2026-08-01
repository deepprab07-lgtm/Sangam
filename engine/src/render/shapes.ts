/**
 * Shape-layer rasterizer (Doc 01 §4.10, "Shape layers"): a pure function from
 * shape params to an RGBA pixel buffer the renderer writes into its scratch
 * directory as a PNG, exactly the way `LutSink` writes generated .cube files.
 *
 * WHY A GENERATED RASTER AND NOT `geq`
 * ------------------------------------
 * The alternative was to draw the shape with ffmpeg expressions. It was
 * measured, not assumed (see docs/engineering/motion.md for the numbers):
 * `geq` re-evaluates its expression per pixel per plane and costs on the
 * order of half a second per 1080p frame — the same measurement that pushed
 * the colour work onto generated LUTs. And a `geq` expression cannot say
 * "5-pointed star" without an unrolled even-odd crossing test per edge, which
 * would be unreadable and still slow. `drawbox` can only do a hard-edged
 * rectangle: no corner radius, no ellipse, no stroke on a polygon.
 *
 * Rasterizing here is exact, anti-aliased, deterministic (the same params
 * always produce the same bytes, so golden frames stay stable), and costs
 * single-digit milliseconds for a typical shape.
 *
 * The cost is that the raster is fixed for the render: a param baked into the
 * pixels (size, colours, stroke, corner radii, point count) cannot vary over
 * time in an export. Those params still animate exactly in the frame server —
 * which re-rasterizes for every requested frame — and export reports them in
 * ExportResult.warnings. Position, rotation and opacity are driven by filters
 * instead and export exactly; see effects.ts.
 */

import type { ShapeKind } from '@sangam/formats';

export interface ShapeRasterParams {
  kind: ShapeKind;
  /** Shape box in pixels (the stroke is drawn centred on the box edge). */
  width: number;
  height: number;
  /** 0xRRGGBB fill and stroke colours. */
  fillColor: number;
  /** 0..1 */
  fillOpacity: number;
  strokeColor: number;
  /** Pixels; 0 = no stroke. */
  strokeWidth: number;
  /** Rectangle corner radii in pixels, clockwise from the top-left. */
  radiusTopLeft: number;
  radiusTopRight: number;
  radiusBottomRight: number;
  radiusBottomLeft: number;
  /** polygon/star: number of points/sides (3..64). */
  points: number;
  /** star: inner radius as a fraction 0..1 of the outer radius. */
  innerRadius: number;
}

export interface ShapeRaster {
  width: number;
  height: number;
  /** Tightly packed RGBA, straight (non-premultiplied) alpha. */
  rgba: Buffer;
}

/** A generated file the renderer must write into its scratch dir. */
export interface GeneratedAsset {
  /** File name (not a path). */
  fileName: string;
  content: Buffer;
}

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

/** Supersampling factor per axis for the alpha coverage estimate. */
const SS = 3;

/**
 * Hard ceiling so a runaway param cannot allocate gigabytes. 4096 already
 * covers a shape that fills a 4K frame edge to edge.
 */
export const MAX_SHAPE_PX = 4096;

/**
 * Signed distance to the shape boundary, in pixels, at (x, y) relative to the
 * shape box's CENTRE. Negative inside, positive outside. Every shape gets one
 * so fill and stroke both fall out of a single scalar: fill is `d <= 0`, the
 * stroke band is `|d| <= strokeWidth / 2`.
 *
 * Rectangle and ellipse have exact distances. Polygon and star use the
 * distance to the nearest edge segment with an even-odd inside test — exact
 * for the boundary, which is all the coverage estimate needs.
 */
type Sdf = (x: number, y: number) => number;

function rectSdf(p: ShapeRasterParams): Sdf {
  const hw = p.width / 2;
  const hh = p.height / 2;
  const maxR = Math.min(hw, hh);
  const rTL = clamp(p.radiusTopLeft, 0, maxR);
  const rTR = clamp(p.radiusTopRight, 0, maxR);
  const rBR = clamp(p.radiusBottomRight, 0, maxR);
  const rBL = clamp(p.radiusBottomLeft, 0, maxR);
  return (x, y) => {
    // Per-corner radius: pick the radius of the quadrant this point is in.
    const r = x >= 0 ? (y >= 0 ? rBR : rTR) : y >= 0 ? rBL : rTL;
    const qx = Math.abs(x) - (hw - r);
    const qy = Math.abs(y) - (hh - r);
    const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
    return outside + Math.min(Math.max(qx, qy), 0) - r;
  };
}

function ellipseSdf(p: ShapeRasterParams): Sdf {
  const a = Math.max(0.5, p.width / 2);
  const b = Math.max(0.5, p.height / 2);
  return (x, y) => {
    // Normalised radius scaled back to pixels: exact on the axes, and within
    // a fraction of a pixel elsewhere, which is well inside the 3x3 coverage
    // estimate's own resolution.
    const k = Math.hypot(x / a, y / b);
    if (k <= 1e-9) return -Math.min(a, b);
    const grad = Math.hypot(x / (a * a), y / (b * b));
    return (k - 1) / Math.max(grad, 1e-9);
  };
}

/** Vertices of a regular polygon (or star), clockwise from straight up. */
export function shapeVertices(p: ShapeRasterParams): Array<[number, number]> {
  const n = Math.round(clamp(p.points, 3, 64));
  const rx = p.width / 2;
  const ry = p.height / 2;
  const out: Array<[number, number]> = [];
  if (p.kind === 'star') {
    const inner = clamp(p.innerRadius, 0.05, 1);
    for (let i = 0; i < n * 2; i++) {
      const angle = (Math.PI * i) / n - Math.PI / 2;
      const f = i % 2 === 0 ? 1 : inner;
      out.push([Math.cos(angle) * rx * f, Math.sin(angle) * ry * f]);
    }
    return out;
  }
  for (let i = 0; i < n; i++) {
    const angle = (2 * Math.PI * i) / n - Math.PI / 2;
    out.push([Math.cos(angle) * rx, Math.sin(angle) * ry]);
  }
  return out;
}

function polygonSdf(p: ShapeRasterParams): Sdf {
  // Edge geometry is fixed for the whole raster — precomputing it once turns
  // the inner loop into arithmetic instead of array destructuring, which is
  // the difference between a usable frame server and a slideshow.
  const verts = shapeVertices(p);
  const n = verts.length;
  const xi = new Float64Array(n);
  const yi = new Float64Array(n);
  const ex = new Float64Array(n);
  const ey = new Float64Array(n);
  const invLen2 = new Float64Array(n);
  const dxdy = new Float64Array(n);
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const a = verts[i]!;
    const b = verts[j]!;
    xi[i] = a[0];
    yi[i] = a[1];
    ex[i] = b[0] - a[0];
    ey[i] = b[1] - a[1];
    const len2 = ex[i]! * ex[i]! + ey[i]! * ey[i]!;
    invLen2[i] = len2 > 0 ? 1 / len2 : 0;
    dxdy[i] = ey[i] !== 0 ? ex[i]! / ey[i]! : 0;
  }
  return (x, y) => {
    let minDist2 = Infinity;
    let inside = false;
    for (let i = 0; i < n; i++) {
      const wx = x - xi[i]!;
      const wy = y - yi[i]!;
      let t = (wx * ex[i]! + wy * ey[i]!) * invLen2[i]!;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const px = wx - ex[i]! * t;
      const py = wy - ey[i]! * t;
      const d2 = px * px + py * py;
      if (d2 < minDist2) minDist2 = d2;
      // Even-odd crossing test (works for the concave star too).
      const yj = yi[i]! + ey[i]!;
      if (yi[i]! > y !== yj > y && x < dxdy[i]! * (y - yi[i]!) + xi[i]!) inside = !inside;
    }
    const d = Math.sqrt(minDist2);
    return inside ? -d : d;
  };
}

function sdfFor(p: ShapeRasterParams): Sdf {
  switch (p.kind) {
    case 'ellipse':
      return ellipseSdf(p);
    case 'polygon':
    case 'star':
      return polygonSdf(p);
    default:
      return rectSdf(p);
  }
}

/**
 * Small memo of recent rasters. The frame server re-rasterizes a shape for
 * every frame it serves, and scrubbing a static shape asks for the identical
 * pixels over and over; the params are the whole input, so caching them is
 * exact. Bounded so a keyframed size (a new raster per frame) cannot grow it.
 */
const RASTER_CACHE = new Map<string, ShapeRaster>();
const RASTER_CACHE_MAX = 8;

/**
 * Rasterize a shape into a tight RGBA canvas: the shape box grown by the
 * stroke (which straddles the edge) plus one pixel of anti-aliasing margin,
 * with the shape centred. Callers position the canvas by its centre, so the
 * margin never shifts the shape.
 */
export function rasterizeShape(params: ShapeRasterParams): ShapeRaster {
  const key = JSON.stringify(params);
  const hit = RASTER_CACHE.get(key);
  if (hit !== undefined) {
    // Refresh LRU order.
    RASTER_CACHE.delete(key);
    RASTER_CACHE.set(key, hit);
    return hit;
  }
  const raster = rasterizeShapeUncached(params);
  RASTER_CACHE.set(key, raster);
  if (RASTER_CACHE.size > RASTER_CACHE_MAX) {
    const oldest = RASTER_CACHE.keys().next();
    if (!oldest.done) RASTER_CACHE.delete(oldest.value);
  }
  return raster;
}

function rasterizeShapeUncached(params: ShapeRasterParams): ShapeRaster {
  const stroke = Math.max(0, params.strokeWidth);
  const margin = Math.ceil(stroke / 2) + 1;
  const width = clamp(Math.ceil(Math.max(1, params.width)) + 2 * margin, 1, MAX_SHAPE_PX);
  const height = clamp(Math.ceil(Math.max(1, params.height)) + 2 * margin, 1, MAX_SHAPE_PX);
  const rgba = Buffer.alloc(width * height * 4);

  const sdf = sdfFor(params);
  const cx = width / 2;
  const cy = height / 2;
  const fillA = clamp(params.fillOpacity, 0, 1);
  const fr = (params.fillColor >> 16) & 0xff;
  const fg = (params.fillColor >> 8) & 0xff;
  const fb = params.fillColor & 0xff;
  const sr = (params.strokeColor >> 16) & 0xff;
  const sg = (params.strokeColor >> 8) & 0xff;
  const sb = params.strokeColor & 0xff;
  const half = stroke / 2;
  const step = 1 / SS;
  const samples = SS * SS;

  // A pixel more than ~1px clear of every boundary is uniformly in or out;
  // only the boundary band needs the 3x3 estimate. Large flat fills are the
  // common case, so this is what keeps a full-frame shape cheap.
  const settled = 1 + half;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const d0 = sdf(x + 0.5 - cx, y + 0.5 - cy);
      let fillCover: number;
      let strokeCover: number;
      if (Math.abs(d0) > settled) {
        if (d0 > 0) continue; // clear of the shape entirely
        fillCover = samples;
        strokeCover = 0;
      } else {
        fillCover = 0;
        strokeCover = 0;
        for (let sy = 0; sy < SS; sy++) {
          for (let sx = 0; sx < SS; sx++) {
            const px = x + (sx + 0.5) * step - cx;
            const py = y + (sy + 0.5) * step - cy;
            const d = sdf(px, py);
            if (d <= 0) fillCover++;
            if (stroke > 0 && Math.abs(d) <= half) strokeCover++;
          }
        }
      }
      if (fillCover === 0 && strokeCover === 0) continue;
      const fa = (fillCover / samples) * fillA;
      const sa = strokeCover / samples;
      // Stroke over fill, straight alpha (source-over of two flat colours).
      const outA = sa + fa * (1 - sa);
      const i = (y * width + x) * 4;
      if (outA <= 0) continue;
      rgba[i] = Math.round((sr * sa + fr * fa * (1 - sa)) / outA);
      rgba[i + 1] = Math.round((sg * sa + fg * fa * (1 - sa)) / outA);
      rgba[i + 2] = Math.round((sb * sa + fb * fa * (1 - sa)) / outA);
      rgba[i + 3] = Math.round(outA * 255);
    }
  }
  return { width, height, rgba };
}
