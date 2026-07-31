/**
 * Colour match (Doc 01 §4.5). Two layers of proof:
 *
 *  1. the pure estimator — deterministic, explainable, right sign in every
 *     direction;
 *  2. a real ffmpeg round trip — take a warm reference and a cold target,
 *     compute the params, run them through the ACTUAL color.basic filter
 *     chain, re-measure, and check the distance to the reference shrank. That
 *     is the only test that can catch the estimator disagreeing with the
 *     filters it drives (e.g. an inverted temperature slider).
 */

import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  matchColorParams,
  sampleMediaStats,
  statsFromRgb24,
  type ColorStats,
} from '../src/render/color-match.js';
import { effectFilters } from '../src/render/effects.js';

const execFileAsync = promisify(execFile);

function flat(r: number, g: number, b: number, n = 64): Uint8Array {
  const out = new Uint8Array(n * 3);
  for (let i = 0; i < n; i++) {
    out[i * 3] = r;
    out[i * 3 + 1] = g;
    out[i * 3 + 2] = b;
  }
  return out;
}

describe('statsFromRgb24', () => {
  it('measures means, luma spread and chroma of a flat patch', () => {
    const s = statsFromRgb24(flat(128, 128, 128));
    expect(s.meanR).toBe(128);
    expect(s.meanLuma).toBeCloseTo(128, 5);
    expect(s.stdLuma).toBeCloseTo(0, 5);
    expect(s.meanChroma).toBeCloseTo(0, 5);
  });

  it('reports a spread for a two-tone patch and chroma for a coloured one', () => {
    const two = new Uint8Array([0, 0, 0, 255, 255, 255]);
    expect(statsFromRgb24(two).stdLuma).toBeGreaterThan(100);
    expect(statsFromRgb24(flat(255, 0, 0)).meanChroma).toBeGreaterThan(50);
  });

  it('survives an empty buffer', () => {
    expect(statsFromRgb24(new Uint8Array(0)).meanLuma).toBe(0);
  });
});

describe('matchColorParams', () => {
  const stats = (o: Partial<ColorStats>): ColorStats => ({
    meanR: 100,
    meanG: 100,
    meanB: 100,
    meanLuma: 100,
    stdLuma: 40,
    meanChroma: 20,
    ...o,
  });

  it('returns all zeros when the two shots already match', () => {
    const s = stats({});
    const { params, explain } = matchColorParams(s, s);
    expect(params).toEqual({ temperature: 0, tint: 0, exposure: 0, contrast: 0, saturation: 0 });
    expect(explain).toHaveLength(5);
  });

  it('raises exposure when the reference is brighter (one stop = +1.00)', () => {
    const { params } = matchColorParams(stats({ meanLuma: 200 }), stats({ meanLuma: 100 }));
    expect(params.exposure).toBeCloseTo(1, 2);
  });

  it('lowers exposure when the reference is darker', () => {
    expect(matchColorParams(stats({ meanLuma: 50 }), stats({ meanLuma: 100 })).params.exposure).toBeLessThan(0);
  });

  it('warms a cold target towards a warm reference (positive temperature)', () => {
    const warmRef = stats({ meanR: 140, meanB: 70 });
    const coldTarget = stats({ meanR: 70, meanB: 140 });
    const { params, explain } = matchColorParams(warmRef, coldTarget);
    expect(params.temperature).toBeGreaterThan(0);
    expect(explain[0]).toContain('warmer');
    // …and the mirror image cools it.
    expect(matchColorParams(coldTarget, warmRef).params.temperature).toBeLessThan(0);
  });

  it('pushes tint towards green when the reference is greener', () => {
    const greenRef = stats({ meanG: 130 });
    const { params, explain } = matchColorParams(greenRef, stats({}));
    // Positive tint = magenta in the Lumetri sense, so a greener reference
    // must produce a NEGATIVE tint.
    expect(params.tint).toBeLessThan(0);
    expect(explain[1]).toContain('greener');
  });

  it('raises contrast for a punchier reference and saturation for a richer one', () => {
    expect(matchColorParams(stats({ stdLuma: 60 }), stats({ stdLuma: 40 })).params.contrast).toBeGreaterThan(0);
    expect(matchColorParams(stats({ meanChroma: 40 }), stats({ meanChroma: 20 })).params.saturation).toBe(100);
  });

  it('clamps into the slider ranges instead of emitting unusable numbers', () => {
    const { params } = matchColorParams(
      stats({ meanR: 250, meanG: 250, meanB: 5, meanLuma: 250, stdLuma: 120, meanChroma: 120 }),
      stats({ meanR: 5, meanG: 5, meanB: 250, meanLuma: 8, stdLuma: 2, meanChroma: 2 }),
    );
    expect(params.temperature).toBeLessThanOrEqual(100);
    expect(params.exposure).toBeLessThanOrEqual(2);
    expect(params.contrast).toBeLessThanOrEqual(100);
    expect(params.saturation).toBeLessThanOrEqual(100);
  });

  it('is deterministic — same input, same numbers', () => {
    const a = matchColorParams(stats({ meanR: 140, meanLuma: 120 }), stats({}));
    const b = matchColorParams(stats({ meanR: 140, meanLuma: 120 }), stats({}));
    expect(a.params).toEqual(b.params);
  });
});

/* ------------------------------------------------------------------ */
/* The round trip that actually proves it                              */
/* ------------------------------------------------------------------ */

describe('colour match through the real color.basic filter chain', () => {
  let dir: string;
  let reference: string;
  let target: string;

  const ffmpeg = async (args: string[]): Promise<void> => {
    await execFileAsync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
  };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sangam-match-'));
    reference = join(dir, 'reference.png');
    target = join(dir, 'target.png');
    // Same picture, graded two different ways: the reference is warm, bright
    // and punchy; the target is cold, dark and flat.
    await ffmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=s=320x180',
      '-vf', 'colortemperature=temperature=3600,eq=brightness=0.06:contrast=1.25',
      '-frames:v', '1', reference,
    ]);
    await ffmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=s=320x180',
      '-vf', 'colortemperature=temperature=9500,eq=brightness=-0.10:contrast=0.8:saturation=0.7',
      '-frames:v', '1', target,
    ]);
  }, 60_000);

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** Distance between two shots in the terms the estimator reasons about. */
  const distance = (a: ColorStats, b: ColorStats): number => {
    const warmth = (s: ColorStats): number => Math.log2(Math.max(2, s.meanR) / Math.max(2, s.meanB));
    return (
      Math.abs(warmth(a) - warmth(b)) +
      Math.abs(Math.log2(Math.max(2, a.meanLuma) / Math.max(2, b.meanLuma))) +
      Math.abs(a.stdLuma - b.stdLuma) / 50 +
      Math.abs(a.meanChroma - b.meanChroma) / 50
    );
  };

  it('moves the target measurably closer to the reference', async () => {
    const refStats = await sampleMediaStats(reference, 0, true);
    const before = await sampleMediaStats(target, 0, true);
    const { params } = matchColorParams(refStats, before);

    // Every slider must have something to say about these two shots.
    expect(params.temperature).not.toBe(0);
    expect(params.exposure).not.toBe(0);
    expect(params.contrast).not.toBe(0);

    // Run the params through the REAL filter chain the effect emits.
    const steps = effectFilters({ id: 'fx_m', type: 'color.basic', params: { ...params } });
    expect(steps.length).toBeGreaterThan(0);
    const graded = join(dir, 'graded.png');
    await ffmpeg(['-i', target, '-vf', steps.join(','), '-frames:v', '1', graded]);
    const after = await sampleMediaStats(graded, 0, true);

    const distBefore = distance(refStats, before);
    const distAfter = distance(refStats, after);
    expect(distAfter).toBeLessThan(distBefore * 0.6);
    // Direction sanity: the graded shot is warmer and brighter than it was.
    expect(after.meanR / after.meanB).toBeGreaterThan(before.meanR / before.meanB);
    expect(after.meanLuma).toBeGreaterThan(before.meanLuma);
  }, 60_000);

  it('is a no-op when the reference IS the target', async () => {
    const stats = await sampleMediaStats(target, 0, true);
    const { params } = matchColorParams(stats, stats);
    expect(params).toEqual({ temperature: 0, tint: 0, exposure: 0, contrast: 0, saturation: 0 });
  }, 30_000);
});
