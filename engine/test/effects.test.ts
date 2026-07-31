/**
 * Pure translation tests: effect params → ffmpeg filter steps, and export
 * options → encoder argv. No ffmpeg execution here — the real-render
 * coverage lives in render.test.ts.
 */

import { describe, expect, it } from 'vitest';
import type { Effect } from '@sangam/formats';
import { animatedEffectPlan, buildEffect, effectFilters, filterPath, isUltraKeyV2 } from '../src/render/effects.js';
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

/* ------------------------------------------------------------------------ */
/* §4.5 completion: hue curves + HSL Secondary                              */
/* ------------------------------------------------------------------------ */

describe('effectFilters — color.basic temperature direction', () => {
  it('maps a POSITIVE temperature to a lower kelvin (warmer, Premiere sense)', () => {
    const warm = effectFilters(fx('color.basic', { temperature: 100 }))[0]!;
    const cool = effectFilters(fx('color.basic', { temperature: -100 }))[0]!;
    expect(warm).toBe('colortemperature=temperature=3000');
    expect(cool).toBe('colortemperature=temperature=10000');
  });
});

describe('buildEffect — color.hue_curves', () => {
  it('emits nothing when every node of every curve is neutral', () => {
    expect(buildEffect(fx('color.hue_curves', { satG: 0, hueR: 0 }))).toEqual({ steps: [], luts: [] });
  });

  it('bakes the three curves into one generated .cube applied with lut3d', () => {
    const built = buildEffect(fx('color.hue_curves', { satG: -100, hueB: 40 }), {
      lutDir: '/scratch',
      scope: 'c_1',
    });
    expect(built.steps).toEqual(["lut3d=file='/scratch/fx_t_huecurves.cube':interp=tetrahedral"]);
    expect(built.luts).toHaveLength(1);
    expect(built.luts[0]!.fileName).toBe('fx_t_huecurves.cube');
    expect(built.luts[0]!.content).toContain('LUT_3D_SIZE 33');
  });

  it('is deterministic — same params, byte-identical cube', () => {
    const one = buildEffect(fx('color.hue_curves', { satG: -60 }), { lutDir: '/s', scope: 'a' });
    const two = buildEffect(fx('color.hue_curves', { satG: -60 }), { lutDir: '/s', scope: 'b' });
    expect(one.luts[0]!.content).toBe(two.luts[0]!.content);
  });
});

describe('buildEffect — color.hsl_secondary', () => {
  const params = { hue: 120, hueRange: 40, softness: 10, saturation: -100 };

  it('splits into base / corrected / matte and recombines through alphamerge', () => {
    const built = buildEffect(fx('color.hsl_secondary', params), { lutDir: '/scratch', scope: 'c_9' });
    expect(built.steps).toHaveLength(1);
    const step = built.steps[0]!;
    // One step string carrying the whole branch: split, three chains, overlay.
    expect(step.startsWith('split=3[hs_fx_t_c_9b][hs_fx_t_c_9c][hs_fx_t_c_9m];')).toBe(true);
    expect(step).toContain("lut3d=file='/scratch/fx_t_hslkey.cube':interp=tetrahedral,format=gray");
    expect(step).toContain('eq=saturation=0.0000');
    expect(step).toContain('alphamerge');
    expect(step.endsWith('overlay=x=0:y=0')).toBe(true);
    expect(built.luts[0]!.fileName).toBe('fx_t_hslkey.cube');
  });

  it('scopes its labels per clip so two clips can carry the same effect', () => {
    const a = buildEffect(fx('color.hsl_secondary', params), { lutDir: '/s', scope: 'c_1' }).steps[0]!;
    const b = buildEffect(fx('color.hsl_secondary', params), { lutDir: '/s', scope: 'c_2' }).steps[0]!;
    expect(a).not.toBe(b);
    expect(a).toContain('hs_fx_t_c_1');
    expect(b).toContain('hs_fx_t_c_2');
  });

  it('does nothing when the correction group is all neutral (no pointless branch)', () => {
    expect(buildEffect(fx('color.hsl_secondary', { hue: 200, hueRange: 20 })).steps).toEqual([]);
  });

  it('showMask renders the matte itself instead of the composite', () => {
    const built = buildEffect(fx('color.hsl_secondary', { ...params, showMask: true }), {
      lutDir: '/s',
      scope: 'c_1',
    });
    expect(built.steps).toEqual([
      "lut3d=file='/s/fx_t_hslkey.cube':interp=tetrahedral",
      'format=gray',
      'format=yuv420p',
    ]);
  });

  it('refines the matte with median then gaussian blur, in that order', () => {
    const step = buildEffect(fx('color.hsl_secondary', { ...params, denoise: 100, blur: 50 }), {
      lutDir: '/s',
      scope: 'c_1',
    }).steps[0]!;
    expect(step).toContain('format=gray,median=radius=5,gblur=sigma=5.000');
  });

  it('applies the whole correction group to the keyed copy', () => {
    const step = buildEffect(
      fx('color.hsl_secondary', {
        ...params,
        temperature: 50,
        tint: -20,
        contrast: 30,
        saturation: 20,
        sharpen: 100,
      }),
      { lutDir: '/s', scope: 'c_1' },
    ).steps[0]!;
    expect(step).toContain('colortemperature=temperature=4750');
    expect(step).toContain('colorbalance=gm=0.0600');
    expect(step).toContain('eq=contrast=1.3000:saturation=1.2000');
    expect(step).toContain('unsharp=5:5:1.5000');
  });
});

/* ------------------------------------------------------------------------ */
/* §4.6 completion: the full Ultra Key parameter model                      */
/* ------------------------------------------------------------------------ */

describe('effectFilters — key.ultra v1 (unchanged)', () => {
  it('still emits exactly chromakey (+ despill) for a v1-only document', () => {
    const steps = effectFilters(fx('key.ultra', { keyColor: '#00FF00', tolerance: 40, softness: 10, spill: 50 }));
    expect(steps).toEqual([
      'chromakey@fx_t_ck=color=0x00FF00:similarity=0.1860:blend=0.0350',
      'despill=type=green:mix=0.5000',
    ]);
  });

  it('omits despill when spill is 0, and picks blue despill for a blue screen', () => {
    expect(effectFilters(fx('key.ultra', { keyColor: '#00FF00', tolerance: 40 }))).toHaveLength(1);
    const blue = effectFilters(fx('key.ultra', { keyColor: '#0000FF', tolerance: 40, spill: 20 }));
    expect(blue[1]).toBe('despill=type=blue:mix=0.2000');
  });

  it('is NOT upgraded to v2 by v1 params alone', () => {
    expect(isUltraKeyV2(fx('key.ultra', { keyColor: '#00FF00', tolerance: 40, softness: 5, spill: 10 }))).toBe(false);
    expect(isUltraKeyV2(fx('key.ultra', { keyColor: '#00FF00', choke: 0 }))).toBe(true);
  });
});

describe('effectFilters — key.ultra v2 (Premiere parameter model)', () => {
  it('is neutral at the v2 defaults: chromakey only', () => {
    const steps = effectFilters(fx('key.ultra', { transparency: 50, tolerance: 50, midPoint: 50 }));
    expect(steps).toEqual(['chromakey@fx_t_ck=color=0x00FF00:similarity=0.2300:blend=0.0350']);
  });

  it('collapses pedestal, matte contrast and transparency into ONE alpha lut', () => {
    const steps = effectFilters(
      fx('key.ultra', { tolerance: 50, pedestal: 20, contrast: 100, midPoint: 60, transparency: 25 }),
    );
    const lut = steps.find((s) => s.startsWith('lut=a='))!;
    expect(lut).toBeDefined();
    expect(lut).toContain('clip((val/255-0.1000)/0.9000,0,1)');
    expect(lut).toContain('0.6000+(');
    expect(lut).toContain('*4.0000');
    expect(lut).toContain('*1.5000');
    expect(steps.filter((s) => s.startsWith('lut=a=')).length).toBe(1);
  });

  it('reaches for geq only when Highlight/Shadow are asked for', () => {
    expect(effectFilters(fx('key.ultra', { tolerance: 50, choke: 10 })).some((s) => s.startsWith('geq='))).toBe(false);
    const steps = effectFilters(fx('key.ultra', { tolerance: 50, highlight: 50, shadow: 25 }));
    const geq = steps.find((s) => s.startsWith('geq='))!;
    expect(steps).toContain('format=yuva444p');
    expect(geq).toContain('0.5000*(lum(X,Y)/255)*(255-alpha(X,Y))');
    expect(geq).toContain('0.2500*(1-lum(X,Y)/255)*(255-alpha(X,Y))');
  });

  it('chokes with erosion, grows with dilation, and only touches the alpha plane', () => {
    const shrink = effectFilters(fx('key.ultra', { tolerance: 50, choke: 100 }));
    expect(shrink.filter((s) => s.startsWith('erosion='))).toHaveLength(3);
    expect(shrink[1]).toBe('erosion=threshold0=0:threshold1=0:threshold2=0');
    const grow = effectFilters(fx('key.ultra', { tolerance: 50, choke: -40 }));
    expect(grow.filter((s) => s.startsWith('dilation='))).toHaveLength(1);
  });

  it('softens the matte with a named, alpha-only gaussian blur', () => {
    const steps = effectFilters(fx('key.ultra', { tolerance: 50, soften: 50 }));
    expect(steps).toContain('gblur@fx_t_soften=sigma=4.000:planes=8');
  });

  it('maps the whole Spill Suppression group onto despill + a hue-band LUT', () => {
    const built = buildEffect(
      fx('key.ultra', { keyColor: '#00FF00', tolerance: 50, spill: 80, range: 50, luma: 40, desaturate: 60 }),
      { lutDir: '/scratch', scope: 'c_1' },
    );
    expect(built.steps).toContain('despill=type=green:mix=0.8000:expand=0.5000:brightness=0.2000');
    expect(built.steps).toContain("lut3d=file='/scratch/fx_t_despill.cube':interp=tetrahedral");
    expect(built.luts[0]!.fileName).toBe('fx_t_despill.cube');
  });

  it('output "alpha" shows the matte (Premiere\'s alpha-channel view)', () => {
    const steps = effectFilters(fx('key.ultra', { tolerance: 50, output: 'alpha' }));
    expect(steps.slice(-3)).toEqual(['format=yuva444p', 'alphaextract', 'format=yuv420p']);
  });
});

describe('animatedEffectPlan — the new export lanes', () => {
  const plan = (params: Record<string, number | string>, animated: string[], at0: number) =>
    animatedEffectPlan(fx('key.ultra', params), animated, () => at0);

  it('drives key.ultra tolerance INLINE (the chromakey stays first in the chain)', () => {
    const p = plan({ keyColor: '#00FF00', tolerance: 20, spill: 40 }, ['tolerance'], 20);
    // No extra filter appended: the chromakey the effect already emits is named.
    expect(p.filters[0]).toContain('chromakey@fx_t_ck=');
    expect(p.filters.filter((f) => f.includes('chromakey'))).toHaveLength(1);
    expect(p.commands).toEqual([
      expect.objectContaining({ target: 'chromakey@fx_t_ck', option: 'similarity', param: 'tolerance' }),
    ]);
    expect(p.baked).toEqual([]);
  });

  it('force-emits the soften gblur WITH planes=8 when it is animated', () => {
    const p = plan({ tolerance: 50, soften: 0 }, ['soften'], 25);
    expect(p.filters).toContain('gblur@fx_t_soften=sigma=2.000:planes=8');
    expect(p.commands[0]?.target).toBe('gblur@fx_t_soften');
    expect(p.baked).toEqual([]);
  });

  it('reports the matte params ffmpeg cannot drive rather than pretending', () => {
    const p = plan({ tolerance: 50, choke: 10, pedestal: 5 }, ['choke', 'pedestal'], 10);
    expect(p.baked.sort()).toEqual(['choke', 'pedestal']);
    expect(p.commands).toEqual([]);
  });

  it('carries generated LUTs out of the plan so the renderer can write them', () => {
    const p = animatedEffectPlan(
      fx('color.hue_curves', { satG: -50 }),
      ['satG'],
      () => -50,
      { lutDir: '/scratch', scope: 'c_1' },
    );
    expect(p.luts[0]?.fileName).toBe('fx_t_huecurves.cube');
    expect(p.baked).toEqual(['satG']);
  });
});
