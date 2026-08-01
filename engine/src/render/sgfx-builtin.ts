/**
 * The built-in `.sgfx` effects.
 *
 * The first batch of the library Doc 01 §4.10 promised and this project has
 * never had: fourteen effects, none of which needed a new op, a new tool, or a
 * line of renderer code — that is the whole argument for the format.
 *
 * ── WHAT IS AND IS NOT HERE, and why ─────────────────────────────────────
 *
 * Every effect below is a LINEAR FILTER CHAIN, because that is what a clip's
 * chain is. That rules out an entire class of effect on this lane, and the
 * missing ones are the obvious ones:
 *
 *   glow · drop shadow · outer stroke · compound blur · displacement map
 *
 * All of those need the layer SPLIT, one copy processed, and the two recombined
 * — `split` + `blend`/`overlay` — which is a graph, not a chain. They are not
 * approximated here and they are not listed as "coming soon" in a way that
 * reads as shipped: they need either a graph-shaped `.sgfx` step type or the
 * wgpu compositor, and glow in particular is the single most-requested effect
 * in kinetic type, so it is worth doing properly rather than faking with a
 * blur.
 *
 * What IS here is chosen so every entry is a real ffmpeg filter doing the real
 * thing, not a near-miss with the right name. `blur.directional`, for instance,
 * is absent precisely because ffmpeg has no directional blur and `avgblur` with
 * an uneven kernel is not one.
 */

import type { SgfxManifest } from './sgfx.js';

const pct0 = (id: string, purpose: string, def = 0, max = 100): ReturnType<typeof spec> =>
  spec(id, 'number', purpose, { min: 0, max, default: def, unit: '%' });

function spec(
  id: string,
  type: 'number' | 'color' | 'choice',
  purpose: string,
  extra: { min?: number; max?: number; default?: number | string; unit?: string; choices?: readonly string[] } = {},
): {
  id: string;
  type: 'number' | 'color' | 'choice';
  purpose: string;
  min?: number;
  max?: number;
  default?: number | string;
  unit?: string;
  choices?: readonly string[];
} {
  return { id, type, purpose, ...extra };
}

export const BUILTIN_SGFX: readonly SgfxManifest[] = [
  {
    id: 'blur.gaussian',
    name: 'Gaussian Blur',
    category: 'blur',
    purpose: 'A true Gaussian blur. The one you reach for first.',
    params: [
      spec('radius', 'number', 'Blur radius. 0 is off', { min: 0, max: 200, default: 0, unit: 'px' }),
      spec('steps', 'number', 'Quality; more passes cost more', { min: 1, max: 6, default: 1 }),
    ],
    ffmpeg: [{ when: { param: 'radius', gt: 0 }, filter: 'gblur=sigma=${radius}:steps=${steps}' }],
    shader: 'blur.gaussian.wgsl',
  },
  {
    id: 'blur.box',
    name: 'Box Blur',
    category: 'blur',
    purpose: 'A cheap square-kernel blur. Harsher than Gaussian, and far faster.',
    params: [
      spec('radius', 'number', 'Kernel radius. 0 is off', { min: 0, max: 100, default: 0, unit: 'px' }),
      spec('passes', 'number', 'Repeats; 3 passes approximate a Gaussian', { min: 1, max: 6, default: 1 }),
    ],
    ffmpeg: [{ when: { param: 'radius', gt: 0 }, filter: 'boxblur=luma_radius=${radius}:luma_power=${passes}' }],
  },
  {
    id: 'blur.motion_smear',
    name: 'Motion Smear',
    category: 'blur',
    purpose: 'Averages a square of pixels wider than it is tall (or the reverse) for a smeared look.',
    params: [
      spec('horizontal', 'number', 'Horizontal smear', { min: 0, max: 60, default: 0, unit: 'px' }),
      spec('vertical', 'number', 'Vertical smear', { min: 0, max: 60, default: 0, unit: 'px' }),
    ],
    ffmpeg: [{ when: { param: 'horizontal', gt: -1 }, filter: 'avgblur=sizeX=${horizontal}:sizeY=${vertical}' }],
    ffmpegNote:
      'This is an axis-aligned average, NOT a directional motion blur — there is no angle, because ' +
      'ffmpeg has no filter that does one. A true directional blur waits for the GPU path.',
  },
  {
    id: 'sharpen.unsharp',
    name: 'Unsharp Mask',
    category: 'stylize',
    purpose: 'Sharpening, or negative amounts for a soft-focus bloom.',
    params: [
      spec('amount', 'number', 'Strength; negative softens', { min: -200, max: 200, default: 0, unit: '%' }),
      spec('radius', 'number', 'Kernel size, forced odd by ffmpeg', { min: 3, max: 23, default: 5, unit: 'px' }),
    ],
    ffmpeg: [{ when: { param: 'amount', ne: 0 }, filter: 'unsharp=luma_msize_x=5:luma_msize_y=5:luma_amount=${amount}' }],
    ffmpegNote:
      'The radius param is stored and animatable but NOT applied — ffmpeg fixes the kernel size at ' +
      'graph build time and it cannot be commanded per frame, so a fixed 5x5 is used.',
  },
  {
    id: 'stylize.mosaic',
    name: 'Mosaic',
    category: 'stylize',
    purpose: 'Pixelate. The censor block, and the retro look.',
    params: [
      spec('size', 'number', 'Block size. 1 is off', { min: 1, max: 128, default: 1, unit: 'px' }),
    ],
    ffmpeg: [{ when: { param: 'size', gt: 1 }, filter: 'pixelize=width=${size}:height=${size}' }],
  },
  {
    id: 'stylize.find_edges',
    name: 'Find Edges',
    category: 'stylize',
    purpose: 'Traces edges. The base of every sketch and blueprint look.',
    params: [
      spec('low', 'number', 'Lower detection threshold', { min: 0, max: 1, default: 0.1 }),
      spec('high', 'number', 'Upper detection threshold', { min: 0, max: 1, default: 0.4 }),
      spec('mode', 'choice', 'How the result is drawn', {
        choices: ['wires', 'colormix', 'canny'],
        default: 'wires',
      }),
    ],
    ffmpeg: [{ when: { param: 'mode', ne: '' }, filter: 'edgedetect=low=${low}:high=${high}:mode=${mode}' }],
  },
  {
    id: 'stylize.chroma_shift',
    name: 'Chroma Shift',
    category: 'stylize',
    purpose: 'Slides the colour planes apart — the RGB-split glitch look.',
    params: [
      spec('cbh', 'number', 'Blue-difference plane, horizontal', { min: -50, max: 50, default: 0, unit: 'px' }),
      spec('cbv', 'number', 'Blue-difference plane, vertical', { min: -50, max: 50, default: 0, unit: 'px' }),
      spec('crh', 'number', 'Red-difference plane, horizontal', { min: -50, max: 50, default: 0, unit: 'px' }),
      spec('crv', 'number', 'Red-difference plane, vertical', { min: -50, max: 50, default: 0, unit: 'px' }),
    ],
    ffmpeg: [
      { when: { param: 'cbh', ne: -999 }, filter: 'chromashift=cbh=${cbh}:cbv=${cbv}:crh=${crh}:crv=${crv}' },
    ],
  },
  {
    id: 'stylize.threshold',
    name: 'Threshold',
    category: 'stylize',
    purpose: 'Crushes everything to black or white at a chosen luma. High-contrast graphic looks.',
    params: [
      spec('level', 'number', 'Where the split falls', { min: 1, max: 254, default: 128 }),
    ],
    ffmpeg: [{ when: { param: 'level', gt: 0 }, filter: "lutyuv=y='if(gt(val,${level}),255,0)'" }],
  },
  {
    id: 'distort.lens',
    name: 'Lens Distortion',
    category: 'distort',
    purpose: 'Adds or removes barrel and pincushion distortion. Match a GoPro, or straighten one.',
    params: [
      spec('k1', 'number', 'Quadratic term; negative is barrel', { min: -1, max: 1, default: 0 }),
      spec('k2', 'number', 'Quartic term, for the corners', { min: -1, max: 1, default: 0 }),
    ],
    ffmpeg: [{ when: { param: 'k1', ne: 0 }, filter: 'lenscorrection=k1=${k1}:k2=${k2}' }],
  },
  {
    id: 'distort.corner_pin',
    name: 'Corner Pin',
    category: 'distort',
    purpose:
      'Drags the four corners independently — a perspective warp. THIS IS THE RECEIVER FOR ' +
      'TRACKING DATA: a planar track writes these eight numbers to paste a layer onto a moving ' +
      'surface (a phone screen, a wall, a billboard).',
    params: [
      spec('x0', 'number', 'Top-left, fraction of the width', { min: -1, max: 2, default: 0 }),
      spec('y0', 'number', 'Top-left, fraction of the height', { min: -1, max: 2, default: 0 }),
      spec('x1', 'number', 'Top-right', { min: -1, max: 2, default: 1 }),
      spec('y1', 'number', 'Top-right', { min: -1, max: 2, default: 0 }),
      spec('x2', 'number', 'Bottom-left', { min: -1, max: 2, default: 0 }),
      spec('y2', 'number', 'Bottom-left', { min: -1, max: 2, default: 1 }),
      spec('x3', 'number', 'Bottom-right', { min: -1, max: 2, default: 1 }),
      spec('y3', 'number', 'Bottom-right', { min: -1, max: 2, default: 1 }),
    ],
    ffmpeg: [
      {
        when: { param: 'x0', ne: -999 },
        filter:
          'perspective=x0=${x0}*W:y0=${y0}*H:x1=${x1}*W:y1=${y1}*H:' +
          'x2=${x2}*W:y2=${y2}*H:x3=${x3}*W:y3=${y3}*H:sense=source:eval=init',
      },
    ],
    ffmpegNote:
      'eval=init — the corners are read once when the graph is built, so an ANIMATED corner pin is ' +
      'baked at the clip midpoint on export. Tracking will need the GPU path or a per-frame graph.',
  },
  {
    id: 'distort.flip',
    name: 'Flip',
    category: 'distort',
    purpose: 'Mirrors the layer. Fixes a selfie-camera shot, or fakes a second angle.',
    params: [
      spec('axis', 'choice', 'Which way to mirror', {
        choices: ['none', 'horizontal', 'vertical', 'both'],
        default: 'none',
      }),
    ],
    ffmpeg: [
      { when: { param: 'axis', eq: 'horizontal' }, filter: 'hflip' },
      { when: { param: 'axis', eq: 'vertical' }, filter: 'vflip' },
      { when: { param: 'axis', eq: 'both' }, filter: 'hflip' },
      { when: { param: 'axis', eq: 'both' }, filter: 'vflip' },
    ],
  },
  {
    id: 'noise.add',
    name: 'Add Noise',
    category: 'noise',
    purpose: 'Grain. Also the cheapest way to hide banding in an 8-bit gradient.',
    params: [
      pct0('amount', 'Noise strength. 0 is off'),
      spec('temporal', 'choice', 'Whether the grain moves between frames', {
        choices: ['static', 'moving'],
        default: 'moving',
      }),
    ],
    ffmpeg: [
      { when: { param: 'amount', gt: 0 }, filter: 'noise=alls=${amount}:allf=t+u' },
    ],
    ffmpegNote:
      'The `temporal` param is stored and animatable but not yet wired — the flag string is fixed ' +
      'at t+u (temporal + uniform).',
  },
  {
    id: 'noise.remove',
    name: 'Denoise',
    category: 'noise',
    purpose: 'High-quality spatial and temporal denoise. Cleans up a high-ISO night shot.',
    params: [
      spec('luma', 'number', 'Spatial luma strength', { min: 0, max: 20, default: 0 }),
      spec('chroma', 'number', 'Spatial chroma strength', { min: 0, max: 20, default: 0 }),
    ],
    ffmpeg: [{ when: { param: 'luma', gt: 0 }, filter: 'hqdn3d=luma_spatial=${luma}:chroma_spatial=${chroma}' }],
  },
  {
    id: 'channel.invert',
    name: 'Invert',
    category: 'channel',
    purpose: 'Negates the picture. A film-negative look, and half of every difference matte.',
    params: [
      spec('enabled', 'choice', 'On or off', { choices: ['off', 'on'], default: 'off' }),
    ],
    ffmpeg: [{ when: { param: 'enabled', eq: 'on' }, filter: 'negate' }],
  },
  {
    id: 'channel.mixer',
    name: 'Channel Mixer',
    category: 'channel',
    purpose: 'Rebuilds each output channel from a weighted mix of the inputs. Duotones, swaps, custom mono.',
    params: [
      spec('rr', 'number', 'Red from red', { min: -2, max: 2, default: 1 }),
      spec('rg', 'number', 'Red from green', { min: -2, max: 2, default: 0 }),
      spec('rb', 'number', 'Red from blue', { min: -2, max: 2, default: 0 }),
      spec('gr', 'number', 'Green from red', { min: -2, max: 2, default: 0 }),
      spec('gg', 'number', 'Green from green', { min: -2, max: 2, default: 1 }),
      spec('gb', 'number', 'Green from blue', { min: -2, max: 2, default: 0 }),
      spec('br', 'number', 'Blue from red', { min: -2, max: 2, default: 0 }),
      spec('bg', 'number', 'Blue from green', { min: -2, max: 2, default: 0 }),
      spec('bb', 'number', 'Blue from blue', { min: -2, max: 2, default: 1 }),
    ],
    ffmpeg: [
      {
        when: { param: 'rr', ne: -999 },
        filter:
          'colorchannelmixer=rr=${rr}:rg=${rg}:rb=${rb}:' +
          'gr=${gr}:gg=${gg}:gb=${gb}:br=${br}:bg=${bg}:bb=${bb}',
      },
    ],
  },
];
