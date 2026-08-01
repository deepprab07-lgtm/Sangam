/**
 * Shape rasterizer: the geometry that ends up in the pixels, tested without
 * ffmpeg. The real-render coverage is in render.test.ts.
 */

import { describe, expect, it } from 'vitest';
import { MAX_SHAPE_PX, rasterizeShape, shapeVertices, type ShapeRasterParams } from '../src/render/shapes.js';
import { encodePngRgba } from '../src/render/png.js';

const base: ShapeRasterParams = {
  kind: 'rectangle',
  width: 100,
  height: 60,
  fillColor: 0xe5484d,
  fillOpacity: 1,
  strokeColor: 0xffffff,
  strokeWidth: 0,
  radiusTopLeft: 0,
  radiusTopRight: 0,
  radiusBottomRight: 0,
  radiusBottomLeft: 0,
  points: 5,
  innerRadius: 0.45,
};

function alphaAt(raster: { width: number; rgba: Buffer }, x: number, y: number): number {
  return raster.rgba[(y * raster.width + x) * 4 + 3]!;
}

function rgbAt(raster: { width: number; rgba: Buffer }, x: number, y: number): [number, number, number] {
  const o = (y * raster.width + x) * 4;
  return [raster.rgba[o]!, raster.rgba[o + 1]!, raster.rgba[o + 2]!];
}

describe('rasterizeShape — rectangle', () => {
  it('sizes the canvas to the shape plus an anti-aliasing margin', () => {
    const r = rasterizeShape(base);
    expect(r.width).toBe(102);
    expect(r.height).toBe(62);
    expect(r.rgba.length).toBe(r.width * r.height * 4);
  });

  it('fills the inside opaquely and leaves the margin transparent', () => {
    const r = rasterizeShape(base);
    expect(alphaAt(r, r.width / 2, r.height / 2)).toBe(255);
    expect(rgbAt(r, r.width / 2, r.height / 2)).toEqual([0xe5, 0x48, 0x4d]);
    expect(alphaAt(r, 0, 0)).toBe(0);
  });

  it('carves the corners out when a radius is set, keeping the mid-edges', () => {
    const square = rasterizeShape({ ...base, width: 80, height: 80 });
    const rounded = rasterizeShape({ ...base, width: 80, height: 80, radiusTopLeft: 30, radiusTopRight: 30, radiusBottomRight: 30, radiusBottomLeft: 30 });
    // Just inside the top-left corner of the box.
    expect(alphaAt(square, 2, 2)).toBeGreaterThan(200);
    expect(alphaAt(rounded, 2, 2)).toBe(0);
    // Mid-edge is untouched by a corner radius.
    expect(alphaAt(rounded, rounded.width / 2, 2)).toBeGreaterThan(200);
  });

  it('honours a PER-CORNER radius', () => {
    const r = rasterizeShape({ ...base, width: 80, height: 80, radiusTopLeft: 30 });
    expect(alphaAt(r, 2, 2)).toBe(0); // rounded
    expect(alphaAt(r, r.width - 3, 2)).toBeGreaterThan(200); // square
    expect(alphaAt(r, 2, r.height - 3)).toBeGreaterThan(200); // square
  });

  it('clamps a runaway radius to half the shorter side instead of inverting', () => {
    const r = rasterizeShape({ ...base, width: 60, height: 60, radiusTopLeft: 9999, radiusTopRight: 9999, radiusBottomRight: 9999, radiusBottomLeft: 9999 });
    // A radius of half the side is a circle: centre solid, corners empty.
    expect(alphaAt(r, r.width / 2, r.height / 2)).toBe(255);
    expect(alphaAt(r, 1, 1)).toBe(0);
  });

  it('applies fillOpacity to the fill alpha', () => {
    const r = rasterizeShape({ ...base, fillOpacity: 0.5 });
    expect(alphaAt(r, r.width / 2, r.height / 2)).toBeGreaterThan(120);
    expect(alphaAt(r, r.width / 2, r.height / 2)).toBeLessThan(136);
  });
});

describe('rasterizeShape — stroke', () => {
  it('paints the stroke colour on the boundary and the fill colour inside', () => {
    const r = rasterizeShape({ ...base, width: 100, height: 60, strokeWidth: 8, strokeColor: 0x00ff00 });
    const cy = Math.round(r.height / 2);
    // The stroke straddles the box edge; the margin makes room for its outer half.
    expect(rgbAt(r, 5, cy)[1]).toBeGreaterThan(200);
    expect(rgbAt(r, Math.round(r.width / 2), cy)).toEqual([0xe5, 0x48, 0x4d]);
  });

  it('grows the canvas by half the stroke on every side', () => {
    const thin = rasterizeShape({ ...base, strokeWidth: 0 });
    const thick = rasterizeShape({ ...base, strokeWidth: 20 });
    expect(thick.width).toBe(thin.width + 20);
    expect(thick.height).toBe(thin.height + 20);
  });

  it('draws a stroke even with a fully transparent fill (outline shapes)', () => {
    const r = rasterizeShape({ ...base, fillOpacity: 0, strokeWidth: 6, strokeColor: 0xffffff });
    expect(alphaAt(r, Math.round(r.width / 2), Math.round(r.height / 2))).toBe(0);
    expect(alphaAt(r, Math.round(r.width / 2), 2)).toBeGreaterThan(100);
  });
});

describe('rasterizeShape — ellipse, polygon, star', () => {
  it('rounds an ellipse: centre solid, corners empty', () => {
    const r = rasterizeShape({ ...base, kind: 'ellipse', width: 80, height: 80 });
    expect(alphaAt(r, r.width / 2, r.height / 2)).toBe(255);
    expect(alphaAt(r, 2, 2)).toBe(0);
  });

  it('places polygon vertices on a circle, first one straight up', () => {
    const verts = shapeVertices({ ...base, kind: 'polygon', width: 100, height: 100, points: 4 });
    expect(verts).toHaveLength(4);
    expect(verts[0]![0]).toBeCloseTo(0, 6);
    expect(verts[0]![1]).toBeCloseTo(-50, 6);
    for (const [x, y] of verts) expect(Math.hypot(x, y)).toBeCloseTo(50, 6);
  });

  it('alternates outer and inner radius for a star', () => {
    const verts = shapeVertices({ ...base, kind: 'star', width: 100, height: 100, points: 5, innerRadius: 0.4 });
    expect(verts).toHaveLength(10);
    expect(Math.hypot(...verts[0]!)).toBeCloseTo(50, 6);
    expect(Math.hypot(...verts[1]!)).toBeCloseTo(20, 6);
  });

  it('fills a star at its centre and leaves the notches between points empty', () => {
    const r = rasterizeShape({ ...base, kind: 'star', width: 120, height: 120, points: 5, innerRadius: 0.35 });
    expect(alphaAt(r, Math.round(r.width / 2), Math.round(r.height / 2))).toBe(255);
    // Straight left of centre, near the rim: between two points of a 5-star.
    expect(alphaAt(r, 3, Math.round(r.height / 2))).toBe(0);
    // Straight up from centre IS a point — its tip is a sliver, so a little
    // way down the spike is the honest place to look for solid ink.
    expect(alphaAt(r, Math.round(r.width / 2), 2)).toBeGreaterThan(50);
    expect(alphaAt(r, Math.round(r.width / 2), 14)).toBe(255);
  });

  it('anti-aliases the ellipse boundary (partial alpha exists)', () => {
    const r = rasterizeShape({ ...base, kind: 'ellipse', width: 80, height: 80 });
    let partial = 0;
    for (let i = 3; i < r.rgba.length; i += 4) {
      const a = r.rgba[i]!;
      if (a > 0 && a < 255) partial++;
    }
    expect(partial).toBeGreaterThan(50);
  });
});

describe('rasterizeShape — determinism and limits', () => {
  it('is a pure function: the same params give byte-identical pixels', () => {
    const a = rasterizeShape({ ...base, kind: 'star' });
    const b = rasterizeShape({ ...base, kind: 'star' });
    expect(Buffer.compare(a.rgba, b.rgba)).toBe(0);
  });

  it('caps the canvas so a runaway param cannot allocate unbounded memory', () => {
    const r = rasterizeShape({ ...base, width: 1e9, height: 1e9 });
    expect(r.width).toBe(MAX_SHAPE_PX);
    expect(r.height).toBe(MAX_SHAPE_PX);
  });
});

describe('encodePngRgba', () => {
  it('writes an RGBA PNG with the right magic, size and colour type', () => {
    const r = rasterizeShape(base);
    const png = encodePngRgba(r.rgba, r.width, r.height);
    expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(png.readUInt32BE(16)).toBe(r.width);
    expect(png.readUInt32BE(20)).toBe(r.height);
    expect(png[25]).toBe(6); // colour type 6 = truecolour with alpha
  });

  it('rejects a buffer that is not w*h*4 bytes', () => {
    expect(() => encodePngRgba(Buffer.alloc(10), 4, 4)).toThrow(/expected 64 bytes/);
  });
});
