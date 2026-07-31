/**
 * Pure colour maths behind the generated LUTs (Doc 01 §4.5): the HSL
 * conversions, the periodic hue wheel the Hue-vs-* curves interpolate, the
 * .cube writer, and the HSL Secondary key membership. No ffmpeg here — the
 * rendered proof lives in render.test.ts.
 */

import { describe, expect, it } from 'vitest';
import {
  buildCube,
  hslKeyMask,
  hslKeyMaskCube,
  hslToRgb,
  hueBandDesaturateCube,
  hueCurvesCube,
  rgbToHsl,
  sampleHueWheel,
  type HslKeyParams,
} from '../src/render/luts.js';

describe('rgbToHsl / hslToRgb', () => {
  it('reads the primaries at the expected wheel angles', () => {
    expect(rgbToHsl(1, 0, 0).h).toBeCloseTo(0, 6);
    expect(rgbToHsl(1, 1, 0).h).toBeCloseTo(60, 6);
    expect(rgbToHsl(0, 1, 0).h).toBeCloseTo(120, 6);
    expect(rgbToHsl(0, 1, 1).h).toBeCloseTo(180, 6);
    expect(rgbToHsl(0, 0, 1).h).toBeCloseTo(240, 6);
    expect(rgbToHsl(1, 0, 1).h).toBeCloseTo(300, 6);
  });

  it('reports neutrals as zero saturation', () => {
    for (const v of [0, 0.25, 0.5, 1]) {
      expect(rgbToHsl(v, v, v).s).toBe(0);
      expect(rgbToHsl(v, v, v).l).toBeCloseTo(v, 6);
    }
  });

  it('round-trips arbitrary colours through HSL', () => {
    const samples: Array<[number, number, number]> = [
      [0.2, 0.7, 0.4],
      [0.9, 0.1, 0.3],
      [0.05, 0.05, 0.8],
      [0.6, 0.6, 0.2],
    ];
    for (const [r, g, b] of samples) {
      const { h, s, l } = rgbToHsl(r, g, b);
      const back = hslToRgb(h, s, l);
      expect(back[0]).toBeCloseTo(r, 5);
      expect(back[1]).toBeCloseTo(g, 5);
      expect(back[2]).toBeCloseTo(b, 5);
    }
  });
});

describe('sampleHueWheel', () => {
  const values = [10, 0, -20, 0, 5, 0];

  it('passes exactly through each control point', () => {
    values.forEach((v, i) => {
      expect(sampleHueWheel(values, i * 60)).toBeCloseTo(v, 6);
    });
  });

  it('wraps: 360 is 0, and negative angles come back round the wheel', () => {
    expect(sampleHueWheel(values, 360)).toBeCloseTo(values[0]!, 6);
    expect(sampleHueWheel(values, -60)).toBeCloseTo(values[5]!, 6);
    expect(sampleHueWheel(values, 420)).toBeCloseTo(values[1]!, 6);
  });

  it('is continuous across the 0/360 seam', () => {
    const before = sampleHueWheel(values, 359.9);
    const after = sampleHueWheel(values, 0.1);
    expect(Math.abs(before - after)).toBeLessThan(0.5);
  });

  it('is flat when every node is equal', () => {
    for (const h of [0, 37, 120, 271, 359]) {
      expect(sampleHueWheel([7, 7, 7, 7, 7, 7], h)).toBeCloseTo(7, 6);
    }
  });
});

describe('buildCube', () => {
  it('writes a .cube header and size³ rows with red varying fastest', () => {
    const text = buildCube(2, (r, g, b) => [r, g, b]);
    const lines = text.trim().split('\n');
    expect(lines[0]).toBe('LUT_3D_SIZE 2');
    expect(lines).toContain('DOMAIN_MIN 0.0 0.0 0.0');
    const rows = lines.filter((l) => /^[\d.]/.test(l));
    expect(rows).toHaveLength(8);
    // First two rows differ only in red — that is the .cube ordering contract.
    expect(rows[0]).toBe('0.000000 0.000000 0.000000');
    expect(rows[1]).toBe('1.000000 0.000000 0.000000');
    expect(rows[2]).toBe('0.000000 1.000000 0.000000');
    expect(rows[4]).toBe('0.000000 0.000000 1.000000');
  });
});

describe('hslKeyMask', () => {
  const key: HslKeyParams = {
    hue: 120,
    hueRange: 30,
    satMin: 20,
    satMax: 100,
    lumaMin: 0,
    lumaMax: 100,
    softness: 0,
  };

  it('selects inside the hue band and rejects outside it', () => {
    expect(hslKeyMask(key, ...hslToRgb(120, 0.8, 0.5))).toBe(1);
    expect(hslKeyMask(key, ...hslToRgb(145, 0.8, 0.5))).toBe(1);
    expect(hslKeyMask(key, ...hslToRgb(0, 0.8, 0.5))).toBe(0);
    expect(hslKeyMask(key, ...hslToRgb(240, 0.8, 0.5))).toBe(0);
  });

  it('rejects colours below the saturation floor (greys are never keyed)', () => {
    expect(hslKeyMask(key, 0.5, 0.5, 0.5)).toBe(0);
    expect(hslKeyMask(key, ...hslToRgb(120, 0.1, 0.5))).toBe(0);
  });

  it('ramps across the softness band instead of a hard edge', () => {
    const soft: HslKeyParams = { ...key, softness: 50 };
    // softness 50 → a 30° hue ramp beyond the 30° band.
    const inside = hslKeyMask(soft, ...hslToRgb(150, 0.8, 0.5));
    const halfway = hslKeyMask(soft, ...hslToRgb(165, 0.8, 0.5));
    const outside = hslKeyMask(soft, ...hslToRgb(185, 0.8, 0.5));
    expect(inside).toBe(1);
    expect(halfway).toBeGreaterThan(0.3);
    expect(halfway).toBeLessThan(0.7);
    expect(outside).toBe(0);
  });

  it('honours the luma window and the invert flag', () => {
    const dark: HslKeyParams = { ...key, lumaMax: 30 };
    expect(hslKeyMask(dark, ...hslToRgb(120, 0.8, 0.2))).toBe(1);
    expect(hslKeyMask(dark, ...hslToRgb(120, 0.8, 0.8))).toBe(0);
    const inverted: HslKeyParams = { ...key, invert: true };
    expect(hslKeyMask(inverted, ...hslToRgb(120, 0.8, 0.5))).toBe(0);
    expect(hslKeyMask(inverted, ...hslToRgb(0, 0.8, 0.5))).toBe(1);
  });

  it('bakes into a grey-matte cube (R=G=B at every grid point)', () => {
    const rows = hslKeyMaskCube(key, 5)
      .trim()
      .split('\n')
      .filter((l) => /^[\d.]/.test(l));
    expect(rows).toHaveLength(125);
    for (const row of rows) {
      const [r, g, b] = row.split(' ');
      expect(g).toBe(r);
      expect(b).toBe(r);
    }
  });
});

describe('hueCurvesCube', () => {
  const rowsOf = (text: string): number[][] =>
    text
      .trim()
      .split('\n')
      .filter((l) => /^[\d.]/.test(l))
      .map((l) => l.split(' ').map(Number));

  it('is the identity when every node is 0', () => {
    const rows = rowsOf(hueCurvesCube({ sat: [0, 0, 0, 0, 0, 0], hue: [0, 0, 0, 0, 0, 0], luma: [0, 0, 0, 0, 0, 0] }, 5));
    rows.forEach((row, i) => {
      const r = (i % 5) / 4;
      const g = (Math.floor(i / 5) % 5) / 4;
      const b = Math.floor(i / 25) / 4;
      expect(row[0]).toBeCloseTo(r, 5);
      expect(row[1]).toBeCloseTo(g, 5);
      expect(row[2]).toBeCloseTo(b, 5);
    });
  });

  it('leaves neutrals alone even with a strong curve (hue is meaningless there)', () => {
    const strong = { sat: [0, 0, -100, 0, 0, 0], hue: [0, 0, 100, 0, 0, 0], luma: [0, 0, 100, 0, 0, 0] };
    const rows = rowsOf(hueCurvesCube(strong, 5));
    // Grid index where r=g=b=0.5 (the middle of a 5³ cube).
    const mid = rows[2 + 5 * 2 + 25 * 2]!;
    expect(mid[0]).toBeCloseTo(0.5, 5);
    expect(mid[1]).toBeCloseTo(0.5, 5);
    expect(mid[2]).toBeCloseTo(0.5, 5);
  });

  it('desaturates only the targeted hue', () => {
    const cube = hueCurvesCube(
      { sat: [0, 0, -100, 0, 0, 0], hue: [0, 0, 0, 0, 0, 0], luma: [0, 0, 0, 0, 0, 0] },
      9,
    );
    const rows = rowsOf(cube);
    const at = (ri: number, gi: number, bi: number): number[] => rows[ri + 9 * gi + 81 * bi]!;
    // Pure green (hue 120) collapses to grey; pure red is untouched.
    const green = at(0, 8, 0);
    expect(green[0]).toBeCloseTo(green[1]!, 4);
    expect(green[2]).toBeCloseTo(green[1]!, 4);
    const red = at(8, 0, 0);
    expect(red[0]).toBeCloseTo(1, 4);
    expect(red[1]).toBeCloseTo(0, 4);
  });
});

describe('hueBandDesaturateCube', () => {
  it('pulls saturation out of the band and leaves the rest alone', () => {
    const rows = hueBandDesaturateCube(120, 40, 1, 9)
      .trim()
      .split('\n')
      .filter((l) => /^[\d.]/.test(l))
      .map((l) => l.split(' ').map(Number));
    const at = (ri: number, gi: number, bi: number): number[] => rows[ri + 9 * gi + 81 * bi]!;
    const green = at(0, 8, 0);
    expect(green[0]).toBeCloseTo(green[1]!, 4);
    const blue = at(0, 0, 8);
    expect(blue[2]).toBeCloseTo(1, 4);
    expect(blue[0]).toBeCloseTo(0, 4);
  });
});
