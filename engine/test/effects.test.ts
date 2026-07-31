/**
 * Pure translation tests: effect params → ffmpeg filter steps, and export
 * options → encoder argv. No ffmpeg execution here — the real-render
 * coverage lives in render.test.ts.
 */

import { describe, expect, it } from 'vitest';
import type { Effect } from '@sangam/formats';
import { effectFilters, filterPath } from '../src/render/effects.js';
import { buildEncodeArgs } from '../src/render/ffmpeg.js';

const fx = (type: string, params: Effect['params']): Effect => ({ id: 'fx_t', type, params });

describe('effectFilters — color.lut', () => {
  it('translates to lut3d with tetrahedral interpolation', () => {
    expect(effectFilters(fx('color.lut', { path: '/proj/luts/teal.cube' }))).toEqual([
      "lut3d=file='/proj/luts/teal.cube':interp=tetrahedral",
    ]);
  });

  it('escapes Windows paths for the filtergraph parser', () => {
    const steps = effectFilters(fx('color.lut', { path: 'C:\\Users\\Admin\\lut.cube' }));
    expect(steps).toEqual(["lut3d=file='C\\:/Users/Admin/lut.cube':interp=tetrahedral"]);
  });

  it('is a no-op without a path', () => {
    expect(effectFilters(fx('color.lut', {}))).toEqual([]);
  });
});

describe('effectFilters — color.creative', () => {
  it('maps fadedFilm, sharpen and vibrance', () => {
    const steps = effectFilters(fx('color.creative', { fadedFilm: 100, sharpen: 50, vibrance: -100 }));
    expect(steps).toEqual([
      "curves=all='0/0.1500 1/1'",
      'unsharp=5:5:0.7500',
      'vibrance=intensity=-1.5000',
    ]);
  });

  it('emits nothing when every param is neutral', () => {
    expect(effectFilters(fx('color.creative', { fadedFilm: 0, sharpen: 0, vibrance: 0 }))).toEqual([]);
  });
});

describe('effectFilters — color.curves', () => {
  it('bends the master curve at the five fixed points', () => {
    const steps = effectFilters(fx('color.curves', { shadows: 50, highlights: -50 }));
    expect(steps).toHaveLength(1);
    // x=0.25 raised by 0.2, x=0.75 lowered by 0.2; endpoints and mid stay put.
    expect(steps[0]).toBe("curves=all='0.00/0.0000 0.25/0.4500 0.50/0.5000 0.75/0.5500 1.00/1.0000'");
  });

  it('clamps bent points into 0..1', () => {
    const steps = effectFilters(fx('color.curves', { blacks: 100, whites: 100 }));
    expect(steps[0]).toContain('0.00/0.4000');
    expect(steps[0]).toContain('1.00/1.0000');
  });

  it('is a no-op at neutral', () => {
    expect(effectFilters(fx('color.curves', {}))).toEqual([]);
  });
});

describe('effectFilters — color.wheels', () => {
  it('maps the nine sliders onto colorbalance options, skipping zeros', () => {
    const steps = effectFilters(fx('color.wheels', { shadowB: 40, midG: -25, highR: 100 }));
    expect(steps).toEqual(['colorbalance=bs=0.4000:gm=-0.2500:rh=1.0000']);
  });

  it('is a no-op at neutral', () => {
    expect(effectFilters(fx('color.wheels', { shadowR: 0 }))).toEqual([]);
  });
});

describe('effectFilters — color.vignette', () => {
  it('maps amount onto the vignette angle range', () => {
    const zero = effectFilters(fx('color.vignette', { amount: 0 }));
    expect(zero).toEqual([]);
    const soft = effectFilters(fx('color.vignette', { amount: 50 }))[0]!;
    const hard = effectFilters(fx('color.vignette', { amount: 100 }))[0]!;
    const angle = (s: string): number => Number(s.replace('vignette=angle=', ''));
    expect(angle(soft)).toBeGreaterThan(Math.PI / 5);
    expect(angle(hard)).toBeCloseTo(Math.PI / 2, 5);
  });
});

describe('filterPath', () => {
  it('normalizes separators and escapes drive colons', () => {
    expect(filterPath('C:\\Users\\x\\a.cube')).toBe('C\\:/Users/x/a.cube');
    expect(filterPath('/plain/posix.cube')).toBe('/plain/posix.cube');
  });
});

describe('buildEncodeArgs', () => {
  const base = { outputPath: '/tmp/out.mp4' };

  it('defaults to libx264 CRF 20 + AAC 192k in mp4 with faststart', () => {
    const args = buildEncodeArgs(base, 48000);
    expect(args.join(' ')).toBe(
      '-c:v libx264 -preset veryfast -crf 20 -movflags +faststart ' +
        '-c:a aac -b:a 192k -ar 48000 -f mp4',
    );
  });

  it('switches to VBR when a video bitrate is set', () => {
    const args = buildEncodeArgs({ ...base, videoBitrateKbps: 8000 }, 48000).join(' ');
    expect(args).toContain('-b:v 8000k -maxrate 12000k -bufsize 16000k');
    expect(args).not.toContain('-crf');
  });

  it('uses NVENC constant quality with -b:v 0 in CRF mode', () => {
    const args = buildEncodeArgs({ ...base, encoder: 'h264_nvenc', crf: 23 }, 48000).join(' ');
    expect(args).toContain('-c:v h264_nvenc -preset p5 -rc vbr -cq 23 -b:v 0');
  });

  it('tags HEVC as hvc1 in mp4/mov but not mkv', () => {
    expect(buildEncodeArgs({ ...base, encoder: 'hevc_nvenc' }, 48000).join(' ')).toContain('-tag:v hvc1');
    expect(
      buildEncodeArgs({ outputPath: '/tmp/out.mkv', encoder: 'hevc_nvenc' }, 48000).join(' '),
    ).not.toContain('-tag:v');
  });

  it('webm implies vp9 + opus at 48kHz regardless of the requested sample rate', () => {
    const args = buildEncodeArgs({ outputPath: '/tmp/out.webm', audioSampleRate: 44100 }, 48000).join(' ');
    expect(args).toContain('-c:v libvpx-vp9');
    expect(args).toContain('-c:a libopus');
    expect(args).toContain('-ar 48000');
    expect(args).toContain('-f webm');
    expect(args).not.toContain('faststart');
  });

  it('rejects impossible codec/container pairs', () => {
    expect(() => buildEncodeArgs({ outputPath: '/tmp/out.webm', encoder: 'x264' }, 48000)).toThrow(/webm/);
    expect(() => buildEncodeArgs({ ...base, encoder: 'vp9' }, 48000)).toThrow(/vp9/);
  });

  it('honors audio bitrate, sample rate and mono downmix', () => {
    const args = buildEncodeArgs(
      { ...base, audioBitrateKbps: 320, audioSampleRate: 44100, audioChannels: 1 },
      48000,
    ).join(' ');
    expect(args).toContain('-b:a 320k -ar 44100 -ac 1');
  });

  it('uses the matroska muxer for mkv', () => {
    expect(buildEncodeArgs({ outputPath: '/tmp/out.mkv' }, 48000).join(' ')).toContain('-f matroska');
  });
});
