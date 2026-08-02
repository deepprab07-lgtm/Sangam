/**
 * Pure translation tests: effect params → ffmpeg filter steps, and export
 * options → encoder argv. No ffmpeg execution here — the real-render
 * coverage lives in render.test.ts.
 */

import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Effect } from '@sangam/formats';
import {
  animatedEffectPlan,
  buildEffect,
  buildTextLayerSteps,
  effectFilters,
  exportLane,
  filterPath,
  isUltraKeyV2,
  shapeFiltersAnimated,
  shapeRasterParams,
  splitStops,
} from '../src/render/effects.js';
import { buildEncodeArgs } from '../src/render/ffmpeg.js';
import { effectSpec } from '../src/render/catalog.js';
import { declinedEffects, setFilterCaps } from '../src/render/filter-caps.js';
import { registerSgfx } from '../src/render/sgfx-registry.js';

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
    // `lutyuv`, not `eq` — eq is GPL-only and absent from every shipped build.
    // The expression reproduces eq's INTEGER SSE2 path bit-exactly, and y is
    // written as a pass-through rather than omitted: a component left out of
    // lutyuv defaults to `clipval` and crushes the plane.
    expect(step).toContain("lutyuv=y='val':u='floor(val*0/4096)+127':v='floor(val*0/4096)+127'");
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
    expect(step).toContain(
      "lutyuv=y='floor(val*5324/4096)-39':u='floor(val*4915/4096)-26':v='floor(val*4915/4096)-26'",
    );
    expect(step).toContain('unsharp=5:5:1.5000');
  });
});

/* ------------------------------------------------------------------------ */
/* §4.6 completion: the full Ultra Key parameter model                      */
/* ------------------------------------------------------------------------ */

describe('an effect whose filter this build lacks declines, and says so', () => {
  // No SHIPPED effect declares `requiresFilter` any more — corner_pin was the
  // last, and porting it off `perspective` retired it. The gate is a net for
  // the next GPL-only filter somebody reaches for, so it is tested against a
  // manifest registered here rather than left uncovered until it is needed.
  const GATED = {
    id: 'test.needs_missing_filter',
    name: 'Gated',
    category: 'stylize' as const,
    purpose: 'Test fixture: declares a filter no build has',
    params: [{ id: 'amount', type: 'number' as const, min: 0, max: 1, default: 1, purpose: 'x' }],
    ffmpeg: [{ when: { param: 'amount', gt: 0 }, filter: 'nosuchfilter=x=${amount}' }],
    requiresFilter: 'nosuchfilter',
  };
  beforeAll(() => registerSgfx(GATED, 'test'));
  afterEach(() => setFilterCaps(null));

  it('emits nothing, and records which filter was missing', () => {
    // A missing filter is not a degraded effect: ffmpeg fails to parse the
    // WHOLE graph, so one unavailable filter kills a frame that was otherwise
    // fine.
    setFilterCaps(['scale', 'overlay', 'lutyuv']);
    expect(effectFilters(fx(GATED.id, { amount: 1 }))).toEqual([]);
    expect(declinedEffects()).toEqual({ [GATED.id]: 'nosuchfilter' });
  });

  it('emits normally when the build does have it', () => {
    setFilterCaps(['nosuchfilter', 'scale']);
    expect(effectFilters(fx(GATED.id, { amount: 1 }))[0]).toContain('nosuchfilter=');
    expect(declinedEffects()).toEqual({});
  });

  it('FAILS OPEN before anything has been probed', () => {
    // A process that never probed — a unit test, a one-shot script — must
    // behave exactly as it did before the gate existed. Treating "unknown" as
    // "missing" would silently disable effects everywhere that forgot to ask,
    // which is a worse failure than the one this fixes.
    setFilterCaps(null);
    expect(effectFilters(fx(GATED.id, { amount: 1 }))[0]).toContain('nosuchfilter=');
    expect(declinedEffects()).toEqual({});
  });

  it('leaves effects that declare no requirement alone', () => {
    setFilterCaps([]); // probed, and empty: nothing at all is available
    expect(effectFilters(fx('blur.gaussian', { radius: 8 }))[0]).toContain('gblur=');
    expect(declinedEffects()).toEqual({});
  });
});

describe('effectFilters — color.basic exposure beyond three stops', () => {
  it('splits into instances ffmpeg will accept, instead of one it refuses', () => {
    // `exposure` accepts -3..3 and this param is declared -5..5 stops, so the
    // outer two fifths of the product's most-used slider was a hard graph
    // failure on EVERY build. Chaining is exact, not an approximation: the
    // filter scales linear light by 2^stops, so 2^3·2^2 = 2^5.
    expect(effectFilters(fx('color.basic', { exposure: 5 }))).toEqual([
      'exposure=exposure=3.0000',
      'exposure=exposure=2.0000',
    ]);
    expect(effectFilters(fx('color.basic', { exposure: -5 }))).toEqual([
      'exposure=exposure=-3.0000',
      'exposure=exposure=-2.0000',
    ]);
  });

  it('still emits ONE instance inside the range, and none at zero', () => {
    expect(effectFilters(fx('color.basic', { exposure: 3 }))).toEqual(['exposure=exposure=3.0000']);
    expect(effectFilters(fx('color.basic', { exposure: 0 }))).toEqual([]);
  });

  it('never emits a value outside what the filter accepts, anywhere in range', () => {
    // The assertion that would have caught the original bug: sweep the whole
    // declared range and check every emitted number, rather than spot-checking
    // the gentle values a golden case happens to use.
    for (let v = -5; v <= 5; v += 0.25) {
      for (const step of effectFilters(fx('color.basic', { exposure: v }))) {
        const stops = Number(/exposure=exposure=(-?[\d.]+)/.exec(step)?.[1]);
        expect(Math.abs(stops)).toBeLessThanOrEqual(3);
      }
    }
  });

  it('the parts sum back to what was asked for', () => {
    for (const want of [-5, -4.5, -3, -1, 1, 2.75, 4, 5]) {
      const total = splitStops(want).reduce((a, b) => a + b, 0);
      expect(total).toBeCloseTo(want, 6);
    }
  });
});

describe('effectFilters — distort.stabilize (shake reduction)', () => {
  it('emits nothing until a search range is asked for', () => {
    expect(effectFilters(fx('distort.stabilize', { range: 'off' }))).toEqual([]);
  });

  it('carries every param into deshake', () => {
    const steps = effectFilters(
      fx('distort.stabilize', { range: '32', edge: 'clamp', blocksize: 16, contrast: 80 }),
    );
    expect(steps).toHaveLength(1);
    expect(steps[0]).toContain('deshake=');
    // rx and ry are driven from ONE user-facing param; a shake has no reason
    // to be wider than it is tall.
    expect(steps[0]).toContain('rx=32');
    expect(steps[0]).toContain('ry=32');
    expect(steps[0]).toContain('edge=clamp');
    expect(steps[0]).toContain('blocksize=16');
    expect(steps[0]).toContain('contrast=80');
  });

  it('offers only search ranges deshake will accept', () => {
    // `rx must be a multiple of 16` is a hard filtergraph failure, not a clamp,
    // so a 0-64 slider would be broken at every stop but five. This shipped as
    // a slider for one commit because the filter string was checked against a
    // unit test rather than against ffmpeg; the choices are what ffmpeg was
    // measured to accept.
    const range = effectSpec('distort.stabilize')?.params.find((p) => p.id === 'range');
    expect(range?.type).toBe('choice');
    expect(range?.choices).toEqual(['off', '16', '32', '48', '64']);
    for (const c of range?.choices ?? []) {
      if (c === 'off') continue;
      expect(Number(c) % 16).toBe(0);
    }
  });

  it("defaults contrast to 20, NOT ffmpeg's 125 — the difference is measured", () => {
    // On a real frame from the sample clip with a known synthetic shake,
    // contrast=125 removes 20.2% of it and contrast=20 removes 35.5%. ffmpeg's
    // default assumes bright contrasty footage; this product's user shoots
    // handheld phone video, often in low light, where a 125 threshold rejects
    // nearly every block as flat and the filter has almost nothing to match on.
    // Pinned because it looks like a stray magic number and is not one.
    const spec = effectSpec('distort.stabilize');
    expect(spec?.params.find((p) => p.id === 'contrast')?.default).toBe(20);
  });

  it('does not call itself a stabiliser, and says what it cannot do', () => {
    // The `blur.motion_smear` rule: an effect that is not the thing does not
    // take the thing's name. A user who applies "Stabilize" to a walking shot
    // and gets a third of the shake out concludes the feature is broken.
    const spec = effectSpec('distort.stabilize');
    expect(spec?.name).toBe('Shake Reduction');
    expect(spec?.name).not.toContain('Stabiliz');
  });
});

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

/* ------------------------------------------------------------------------ */
/* Motion graphics: shape layers and per-character text (Doc 01 §4.10)       */
/* ------------------------------------------------------------------------ */

describe('buildEffect — shape.basic', () => {
  const opts = { lutDir: '/scratch', scope: 'c_1', fps: 30 };

  it('emits a movie-sourced branch composited by an overlay', () => {
    const built = buildEffect(
      fx('shape.basic', { shape: 'rectangle', width: 100, height: 60, x: 20, y: -10 }),
      opts,
    );
    expect(built.steps).toHaveLength(1);
    const step = built.steps[0]!;
    // Base is labelled, the raster is a looping movie source, the two overlay.
    expect(step).toContain('null[sh_fx_t_c_1b]');
    expect(step).toContain("movie=filename='/scratch/fx_t_shape.png':loop=0");
    // Without a time axis nothing in the branch could animate.
    expect(step).toContain('setpts=N/30/TB');
    expect(step).toContain("overlay=x='(W-w)/2+(20.000)':y='(H-h)/2+(-10.000)'");
    // Alpha must survive the composite, so the pixel format is negotiated.
    expect(step).toContain('format=auto');
  });

  it('writes the raster as a generated PNG asset the renderer must place', () => {
    const built = buildEffect(fx('shape.basic', { shape: 'star', width: 80, height: 80 }), opts);
    expect(built.assets).toHaveLength(1);
    expect(built.assets![0]!.fileName).toBe('fx_t_shape.png');
    expect(built.assets![0]!.content.subarray(1, 4).toString('ascii')).toBe('PNG');
  });

  it('ALWAYS names an opacity mixer so sendcmd has something to address', () => {
    const full = buildEffect(fx('shape.basic', { shape: 'rectangle', opacity: 100 }), opts);
    expect(full.steps[0]).toContain('colorchannelmixer@fx_t_op=aa=1.0000');
    const half = buildEffect(fx('shape.basic', { shape: 'rectangle', opacity: 50 }), opts);
    expect(half.steps[0]).toContain('colorchannelmixer@fx_t_op=aa=0.5000');
  });

  it('pads to the raster diagonal before rotating so corners never clip', () => {
    const flat = buildEffect(fx('shape.basic', { shape: 'rectangle', rotation: 0 }), opts);
    expect(flat.steps[0]).not.toContain('rotate=');
    const turned = buildEffect(fx('shape.basic', { shape: 'rectangle', rotation: 45 }), opts);
    expect(turned.steps[0]).toMatch(/pad=w=(\d+):h=\1:/);
    expect(turned.steps[0]).toContain('rotate=');
    expect(turned.steps[0]).toContain('c=none');
  });

  it('converts a rotation EXPRESSION from degrees to radians for `rotate`', () => {
    const built = shapeFiltersAnimated(
      fx('shape.basic', { shape: 'rectangle' }),
      { rotation: 'if(lt(t\\,1)\\,0\\,90)', x: '5*t' },
      opts,
    );
    expect(built.steps[0]).toContain("rotate=a='(if(lt(t\\,1)\\,0\\,90))*PI/180'");
    expect(built.steps[0]).toContain("overlay=x='(W-w)/2+(5*t)'");
  });

  it('degrades an unknown shape kind to a rectangle instead of failing', () => {
    const built = buildEffect(fx('shape.basic', { shape: 'dodecahedron', width: 40, height: 40 }), opts);
    expect(built.steps).toHaveLength(1);
    expect(shapeRasterParams(fx('shape.basic', { shape: 'dodecahedron' })).kind).toBe('rectangle');
  });

  it('reads a uniform radius shorthand and lets a per-corner value win', () => {
    const p = shapeRasterParams(fx('shape.basic', { shape: 'rectangle', radius: 12, radiusTopLeft: 40 }));
    expect(p.radiusTopLeft).toBe(40);
    expect(p.radiusTopRight).toBe(12);
    expect(p.radiusBottomLeft).toBe(12);
  });

  it('accepts "#RRGGBB" as well as "0xRRGGBB" colours', () => {
    const p = shapeRasterParams(fx('shape.basic', { shape: 'rectangle', fillColor: '#102030', strokeColor: '0x405060' }));
    expect(p.fillColor).toBe(0x102030);
    expect(p.strokeColor).toBe(0x405060);
  });
});

describe('text.animator — the effect that draws nothing on its own', () => {
  it('emits no filters (the renderer draws it with its text.basic)', () => {
    expect(effectFilters(fx('text.animator', { selectorStart: 0, selectorEnd: 50, opacity: 0 }))).toEqual([]);
  });
});

describe('exportLane — which lane an animated param takes', () => {
  const table: Array<[string, string, 'sendcmd' | 'expression' | 'baked']> = [
    ['transform', 'x', 'expression'],
    ['transform', 'scale', 'baked'],
    ['text.basic', 'opacity', 'expression'],
    ['text.basic', 'color', 'baked'],
    ['shape.basic', 'x', 'expression'],
    ['shape.basic', 'y', 'expression'],
    ['shape.basic', 'rotation', 'expression'],
    ['shape.basic', 'opacity', 'sendcmd'],
    ['shape.basic', 'width', 'baked'],
    ['shape.basic', 'strokeWidth', 'baked'],
    ['color.basic', 'contrast', 'sendcmd'],
    ['color.basic', 'exposure', 'baked'],
    ['key.ultra', 'tolerance', 'sendcmd'],
    ['key.ultra', 'choke', 'baked'],
  ];
  for (const [type, param, lane] of table) {
    it(`${type}.${param} → ${lane}`, () => {
      expect(exportLane(type, param)).toBe(lane);
    });
  }
});

describe('buildTextLayerSteps', () => {
  const textFx = fx('text.basic', { text: 'abc', fontSize: 60, color: '0xFFFFFF' });
  const layout = {
    units: [
      { text: 'a', x: 0, advance: 30, blank: false },
      { text: ' ', x: 30, advance: 15, blank: true },
      { text: 'b', x: 45, advance: 30, blank: false },
    ],
    granularity: 'character' as const,
    totalWidth: 75,
    ascentPx: 45,
    lineHeightPx: 60,
    warnings: [],
  };
  const units = layout.units.map((u) => ({
    text: u.text,
    blank: u.blank,
    x: u.x,
    y: 0,
    fontSize: 60,
    alpha: 1,
    color: '0xFFFFFF',
    rotation: 0,
  }));
  const draws = units.map((u) => ({
    x: u.x.toFixed(3),
    y: '0.000',
    fontSize: '60.000',
    alpha: '1.0000',
    color: u.color,
  }));

  it('draws one drawtext per NON-BLANK character', () => {
    const steps = buildTextLayerSteps(textFx, layout, units, draws, 75);
    expect(steps).toHaveLength(2);
    expect(steps[0]).toContain("text='a'");
    expect(steps[1]).toContain("text='b'");
  });

  it('pins every character to a shared baseline by subtracting drawtext ascent', () => {
    const steps = buildTextLayerSteps(textFx, layout, units, draws, 75);
    // drawtext aligns a run's INK TOP to y; subtracting the run's own ascent
    // is what stops 'a', 'b' and 'g' sitting at three different heights.
    expect(steps[0]).toContain("y='(h-60.000)/2+45.000+(0.000)-ascent'");
    expect(steps[0]).toContain("x='(w-75.000)/2+(0.000)'");
  });

  it('turns shaping OFF per character so ffmpeg uses the advances we measured', () => {
    const steps = buildTextLayerSteps(textFx, layout, units, draws, 75);
    expect(steps[0]).toContain('text_shaping=0');
  });

  it('keeps the whole-line fallback on the original ink-box geometry (shaping ON)', () => {
    const lineLayout = { ...layout, granularity: 'line' as const, units: [layout.units[0]!] };
    const steps = buildTextLayerSteps(textFx, lineLayout, [units[0]!], [draws[0]!], 0);
    expect(steps[0]).toContain("x='(w-text_w)/2+(0.000)'");
    expect(steps[0]).toContain("y='(h-text_h)/2+(0.000)'");
    expect(steps[0]).not.toContain('text_shaping=0');
  });

  it('carries the border from the text.basic params onto every character', () => {
    const bordered = fx('text.basic', { text: 'abc', borderWidth: 5, borderColor: '0x123456' });
    const steps = buildTextLayerSteps(bordered, layout, units, draws, 75);
    expect(steps[0]).toContain('borderw=5');
    expect(steps[0]).toContain('bordercolor=0x123456');
  });

  it('emits nothing for an empty layer', () => {
    expect(buildTextLayerSteps(textFx, { ...layout, units: [] }, [], [], 0)).toEqual([]);
  });
});
