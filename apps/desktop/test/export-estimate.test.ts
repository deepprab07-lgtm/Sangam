/**
 * Unit tests for the pure export size estimator (no DOM, no engine):
 * bitrate mode is exact arithmetic; CRF mode is a monotonic heuristic with
 * HEVC/VP9 cheaper than x264 at the same quality; formatBytes picks sane units.
 */

import { describe, expect, it } from 'vitest';
import {
  estimateExportBytes,
  formatBytes,
  type ExportEstimateInput,
} from '../src/ui/hooks/exportEstimate.ts';

function crfInput(overrides: Partial<ExportEstimateInput> = {}): ExportEstimateInput {
  return {
    mode: 'crf',
    crf: 20,
    width: 1920,
    height: 1080,
    fps: 30,
    durationSeconds: 60,
    audioBitrateKbps: 192,
    encoder: 'x264',
    ...overrides,
  };
}

describe('estimateExportBytes', () => {
  it('bitrate mode is exact: (video + audio) kbps * duration * 1000 / 8', () => {
    const bytes = estimateExportBytes({
      mode: 'bitrate',
      videoBitrateKbps: 10000,
      width: 1920,
      height: 1080,
      fps: 30,
      durationSeconds: 60,
      audioBitrateKbps: 192,
      encoder: 'x264',
    });
    expect(bytes).toBe(((10000 + 192) * 60 * 1000) / 8);
  });

  it('bitrate mode ignores encoder efficiency (the rate IS the rate)', () => {
    const base: ExportEstimateInput = {
      mode: 'bitrate',
      videoBitrateKbps: 8000,
      width: 1280,
      height: 720,
      fps: 30,
      durationSeconds: 10,
      audioBitrateKbps: 128,
      encoder: 'x264',
    };
    expect(estimateExportBytes(base)).toBe(estimateExportBytes({ ...base, encoder: 'hevc_nvenc' }));
  });

  it('crf mode hits the anchor exactly at crf 20 (bpp 0.09)', () => {
    const videoKbps = (1920 * 1080 * 30 * 0.09) / 1000;
    expect(estimateExportBytes(crfInput())).toBeCloseTo(((videoKbps + 192) * 60 * 1000) / 8, 3);
  });

  it('crf mode is monotonically decreasing in crf (strictly inside the anchor range)', () => {
    const crfs = [12, 14, 15, 18, 19, 20, 22, 24, 26, 28, 30, 32, 34, 40];
    const sizes = crfs.map((crf) => estimateExportBytes(crfInput({ crf })));
    for (let i = 1; i < sizes.length; i++) {
      expect(sizes[i]!).toBeLessThanOrEqual(sizes[i - 1]!);
    }
    // Strictly decreasing between the interpolation anchors 14..32.
    const inner = [14, 16, 20, 25, 28, 32].map((crf) => estimateExportBytes(crfInput({ crf })));
    for (let i = 1; i < inner.length; i++) {
      expect(inner[i]!).toBeLessThan(inner[i - 1]!);
    }
    // Clamped flat outside the anchors.
    expect(sizes[0]).toBe(sizes[1]); // 12 == 14
    expect(estimateExportBytes(crfInput({ crf: 40 }))).toBe(estimateExportBytes(crfInput({ crf: 32 })));
  });

  it('hevc and vp9 estimate 0.65x the x264 video bitrate at the same crf', () => {
    const audioBytes = (192 * 60 * 1000) / 8;
    const x264 = estimateExportBytes(crfInput({ encoder: 'x264' }));
    const hevc = estimateExportBytes(crfInput({ encoder: 'hevc_nvenc' }));
    const vp9 = estimateExportBytes(crfInput({ encoder: 'vp9' }));
    const h264Gpu = estimateExportBytes(crfInput({ encoder: 'h264_nvenc' }));
    expect(hevc).toBeLessThan(x264);
    expect(vp9).toBe(hevc);
    expect(h264Gpu).toBe(x264);
    expect(hevc - audioBytes).toBeCloseTo((x264 - audioBytes) * 0.65, 3);
  });

  it('scales linearly with resolution, fps, and duration in crf mode', () => {
    const base = estimateExportBytes(crfInput({ audioBitrateKbps: 0 }));
    expect(estimateExportBytes(crfInput({ audioBitrateKbps: 0, fps: 60 }))).toBeCloseTo(base * 2, 3);
    expect(estimateExportBytes(crfInput({ audioBitrateKbps: 0, durationSeconds: 120 }))).toBeCloseTo(base * 2, 3);
  });
});

describe('formatBytes', () => {
  it('picks units and precision like "482 MB" / "1.2 GB"', () => {
    expect(formatBytes(482_000_000)).toBe('482 MB');
    expect(formatBytes(1_200_000_000)).toBe('1.2 GB');
    expect(formatBytes(15_288_000)).toBe('15 MB');
    expect(formatBytes(9_500_000)).toBe('9.5 MB');
    expect(formatBytes(500)).toBe('500 B');
    expect(formatBytes(2_500)).toBe('2.5 KB');
  });

  it('is defensive about zero and non-finite input', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(Number.NaN)).toBe('0 B');
    expect(formatBytes(-5)).toBe('0 B');
  });
});
