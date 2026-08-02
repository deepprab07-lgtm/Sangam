/**
 * The built-in `.sgfx` effects.
 *
 * The library Doc 01 §4.10 promised and this project has never had: seventeen
 * effects, none of which needed a new op, a new tool, or a line of renderer
 * code — that is the whole argument for the format.
 *
 * ── WHAT IS AND IS NOT HERE, and why ─────────────────────────────────────
 *
 * Most effects below are a LINEAR FILTER CHAIN, because that is what a clip's
 * chain is. The last three are not: `stylize.glow`, `stylize.drop_shadow` and
 * `blur.soft_focus` are GRAPH steps — the layer is split, one copy is
 * processed, and the two are recombined with `blend` or `overlay`. That whole
 * class was named here as missing until the `branch`/`merge` step type landed;
 * glow in particular is the single most-requested effect in kinetic type, and
 * it is done properly rather than faked with a blur.
 *
 * Still out of reach on this lane, and still not faked: outer stroke,
 * displacement map, and anything driven by a SECOND layer (compound blur, set
 * matte). A `.sgfx` branch copies the stream it is applied to; it cannot pull
 * in another clip. That needs the wgpu compositor, or `trackMatte`'s machinery
 * generalised.
 *
 * What IS here is chosen so every entry is a real ffmpeg filter doing the real
 * thing, not a near-miss with the right name. `blur.directional`, for instance,
 * is absent precisely because ffmpeg has no directional blur and `avgblur` with
 * an uneven kernel is not one.
 */

import type { SgfxManifest } from './sgfx.js';

/**
 * The note a manifest carries when its ffmpeg filter is GPL-only.
 *
 * THIS IS A KNOWN, UNFIXED SHIPPING BUG, written down where the code is rather
 * than in a document nobody opens. `boxblur`, `hqdn3d`, `perspective` and `eq`
 * live in libavfilter but are compiled in only under `--enable-gpl`, which Doc
 * 02 §7 forbids in the shipped binary. So on the build a USER has they are
 * `No such filter` — and a missing filter does not degrade, it fails to parse
 * the whole graph and takes the render down with it.
 *
 * It survived because a developer's PATH ffmpeg is a GPL build: these effects
 * work perfectly on the machine that wrote them. `render.test.ts`'s manifest
 * sweep now catches it, but only when pointed at an LGPL build with
 * SANGAM_FFMPEG — which is exactly how it was found.
 *
 * Each has an LGPL replacement, verified present in the shipping build, but
 * none is a drop-in: the parameter surface changes, so it is a deliberate pass
 * rather than a substitution.
 */
const GPL_ONLY = (filter: string, replacement: string): string =>
  `GPL-ONLY FILTER — THIS EFFECT DOES NOT RUN IN A SHIPPED BUILD. \`${filter}\` is compiled into ` +
  `libavfilter only under --enable-gpl, which Doc 02 §7 forbids, so a user gets ` +
  `\`No such filter: '${filter}'\` and the whole graph dies rather than this effect degrading. It ` +
  `works on a developer's GPL ffmpeg, which is why it shipped. The LGPL replacement is ` +
  `${replacement} — not a drop-in, hence not yet done. `;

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
      spec('radius', 'number', 'Kernel radius. 0 is off', { min: 0, max: 50, default: 0, unit: 'px' }),
      spec('passes', 'number', 'Repeats; 3 passes approximate a Gaussian', { min: 1, max: 6, default: 1 }),
    ],
    // `avgblur`, not `boxblur`: boxblur is compiled in only under --enable-gpl,
    // so this effect could not render at all on a shipped build.
    ffmpeg: [{ when: { param: 'radius', gt: 0 }, filter: 'avgblur=sizeX=${radius}:sizeY=${radius}' }],
    ffmpegNote:
      'Was `boxblur` until 2 Aug 2026, which is GPL-only and therefore absent from every SHIPPED ' +
      'build — the effect could not render for a single user while working perfectly on a ' +
      "developer's GPL ffmpeg. `avgblur` is the LGPL box average and does the same job, but it is " +
      'NOT bit-compatible: measured against boxblur, the interior agrees to within about 1% and the ' +
      'BORDER differs much more (max 84 of 255 at radius 5, falling to 13 once the border is ' +
      'cropped), because the two extend the edge differently. A project built against the old ' +
      'behaviour will look very slightly different at the frame edge. ' +
      '`passes` is stored and animatable but NOT applied — avgblur has no power option, and the ' +
      'multi-pass Gaussian approximation it offered is what `blur.gaussian` is for. Same shape as ' +
      "this file's `unsharp` radius.",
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
    // `gt: 0`, not `gt: -1`. The old guard was true at the DEFAULTS, so adding
    // this effect and touching nothing emitted `avgblur=sizeX=0`, which ffmpeg
    // refuses outright — the render died rather than doing nothing. Caught by
    // the manifest sweep in render.test.ts, which hands every declared value to
    // a real ffmpeg; no translation test could see it.
    ffmpeg: [{ when: { param: 'horizontal', gt: 0 }, filter: 'avgblur=sizeX=${horizontal}:sizeY=${vertical}' }],
    ffmpegNote:
      'This is an axis-aligned average, NOT a directional motion blur — there is no angle, because ' +
      'ffmpeg has no filter that does one. A true directional blur waits for the GPU path. ' +
      'Also: `horizontal` gates the whole effect, because avgblur will not accept a zero X size. A ' +
      'purely VERTICAL smear therefore needs horizontal set to at least 1, and 1 is visually ' +
      'negligible — which is the honest workaround, not a bug to be surprised by later.',
  },
  {
    id: 'sharpen.unsharp',
    name: 'Unsharp Mask',
    category: 'stylize',
    purpose: 'Sharpening, or negative amounts for a soft-focus bloom.',
    params: [
      // ffmpeg's OWN units, -2..5, not a percentage. This was declared as
      // -200..200 '%' and interpolated straight into `luma_amount`, whose real
      // range is -2..5 — so every value past ±5, which is 98% of the declared
      // range, was a hard render failure. The manifest format deliberately has
      // no arithmetic (sgfx.ts: interpolation is by declared type, guards are
      // structured, both to keep a filtergraph injection impossible), so the
      // fix is to declare the range ffmpeg actually has rather than scale into
      // it. 1.0 is a normal sharpen; the hand-written `color.creative` reaches
      // the same place by dividing its own percentage by 100.
      spec('amount', 'number', 'Strength; negative softens. 1 is a normal sharpen', {
        min: -2,
        max: 5,
        default: 0,
      }),
      spec('radius', 'number', 'Kernel size, forced odd by ffmpeg', { min: 3, max: 23, default: 5, unit: 'px' }),
    ],
    ffmpeg: [{ when: { param: 'amount', ne: 0 }, filter: 'unsharp=luma_msize_x=5:luma_msize_y=5:luma_amount=${amount}' }],
    ffmpegNote:
      'The radius param is stored and animatable but NOT applied — ffmpeg fixes the kernel size at ' +
      'graph build time and it cannot be commanded per frame, so a fixed 5x5 is used. ' +
      'Amount is in ffmpeg`s units (-2..5), not a percentage: it used to be declared -200..200 and ' +
      'anything past ±5 killed the render.',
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
    // The only effect still on a GPL-only filter. Declaring it means a user
    // whose build lacks `perspective` gets an effect that does nothing and is
    // reported by name, rather than a render that dies.
    requiresFilter: 'perspective',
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
      GPL_ONLY(
        'perspective',
        '`remap` fed by two `geq`-generated displacement maps — a route that has been PROVEN, not ' +
          'guessed: push each destination pixel through the dest-to-source homography, write the ' +
          'coordinates into two gray16le maps, let remap fetch. It stays one-in/one-out, so it fits ' +
          'a clip chain, and geq builds the maps inside the same graph so the engine renders no ' +
          'image files. Verified against the GPL original: identity is byte-exact, and a gradient — ' +
          'which isolates geometry from interpolation — comes back mean 0.07, max 1. The one real ' +
          'deficit is that remap is NEAREST-NEIGHBOUR where perspective is bilinear, so edges ' +
          'alias; on a tracking receiver that matters and is the reason this is a deliberate piece ' +
          'of work rather than a swap. It also needs the homography solved in TypeScript, which no ' +
          'manifest can express',
      ) +
      'Separately, eval=init — the corners are read once when the graph is built, so an ANIMATED ' +
      'corner pin is baked at the clip midpoint on export. Tracking will need the GPU path or a ' +
      'per-frame graph.',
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
    id: 'distort.stabilize',
    name: 'Shake Reduction',
    category: 'distort',
    purpose:
      'Takes roughly a third of the shake out of a handheld shot. Not a warp stabiliser — read the note.',
    params: [
      // A CHOICE, not a slider, because deshake rejects anything that is not a
      // multiple of 16 — `rx must be a multiple of 16`, a hard graph failure,
      // not a clamp. A 0-64 slider looks friendlier and is broken at 15 of its
      // 65 stops... at every stop but five, in fact. Verified against the
      // filter: 0, 16, 32, 48 and 64 are accepted and nothing else is.
      spec('range', 'choice', 'How far to look for the shake, in pixels', {
        choices: ['off', '16', '32', '48', '64'],
        default: 'off',
      }),
      spec('edge', 'choice', 'What fills the border the correction uncovers', {
        choices: ['mirror', 'clamp', 'original', 'blank'],
        default: 'mirror',
      }),
      spec('blocksize', 'number', 'Motion-search block size; larger is faster and coarser', {
        min: 4,
        max: 128,
        default: 8,
        unit: 'px',
      }),
      spec('contrast', 'number', 'Ignore blocks flatter than this, so sky and bokeh do not vote', {
        min: 1,
        max: 255,
        // 20, NOT ffmpeg's default of 125. Measured, not guessed: on a real
        // frame from the sample clip with a known synthetic shake, 125 removes
        // 20.2% of it and 20 removes 35.5%. ffmpeg's default assumes bright,
        // contrasty footage; the target user shoots handheld phone video, often
        // in low light, where a 125 threshold rejects nearly every block as flat
        // and leaves the filter almost nothing to match on.
        default: 20,
      }),
    ],
    ffmpeg: [
      {
        when: { param: 'range', ne: 'off' },
        filter: 'deshake=rx=${range}:ry=${range}:edge=${edge}:blocksize=${blocksize}:contrast=${contrast}',
      },
    ],
    ffmpegNote:
      'MEASURED, so nobody has to trust the name: on a real frame from the sample clip carrying a ' +
      'known synthetic shake, this removes 35.5% of it at these defaults. About a third. It is ' +
      'shake REDUCTION, not stabilisation, and the name says so for the same reason `blur.motion_smear` ' +
      'does not call itself a directional blur. ' +
      'It is `deshake`: block matching against the previous frame, then one translation (plus slight ' +
      'rotation) applied to the whole picture. No camera-path smoothing, no perspective or ' +
      'rolling-shutter correction, no reframing. It takes the edge off a handheld shot; it will not ' +
      'rescue a walking one. ' +
      'WHY NOT vidstab, which is two-pass and far better: libvidstab is GPL, needs --enable-gpl, and ' +
      'so cannot be in a shipped build (Doc 02 §7). Verified rather than assumed — present in the GPL ' +
      'build a developer has on PATH, ABSENT from the LGPL build that ships. Building against the ' +
      'one on your PATH would have produced a feature that works for you and is missing for every ' +
      'user, which is the whole trap. ' +
      'AND IT IS TEMPORAL — the first effect in this file that is. It needs the previous frame, so a ' +
      'single scrubbed frame in the program monitor comes back UNCHANGED: byte-identical, measured, ' +
      'not estimated. It does its work on export and in chunked playback, where frames arrive in ' +
      'sequence. Judge it by playing or exporting, never by scrubbing.',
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
    // `bm3d`, not `hqdn3d`: hqdn3d is GPL-only, so this effect could not render
    // on a shipped build at all. Two instances rather than one because bm3d
    // takes a single sigma and a PLANE MASK — 1 is luma, 6 is both chroma
    // planes — which keeps the luma/chroma pair this effect always had.
    ffmpeg: [
      { when: { param: 'luma', gt: 0 }, filter: 'bm3d=sigma=${luma}:planes=1' },
      { when: { param: 'chroma', gt: 0 }, filter: 'bm3d=sigma=${chroma}:planes=6' },
    ],
    ffmpegNote:
      'Was `hqdn3d` until 2 Aug 2026, which is GPL-only and therefore absent from every SHIPPED ' +
      'build. `bm3d` was chosen over the other LGPL denoisers on measurement: `nlmeans` costs ~88 ms ' +
      'a frame at 640x360, which is unusable while scrubbing, against ~10 ms for this; `smartblur` ' +
      'and `owdenoise` are GPL-only too; `removegrain` has no strength to map the params onto; and ' +
      '`atadenoise` is purely TEMPORAL, so it would have shown nothing on a still frame. bm3d is ' +
      'spatial, like the hqdn3d strengths this effect always exposed. ' +
      'It is a different algorithm, so a project built against the old behaviour will look slightly ' +
      'different — and hqdn3d also did a temporal pass that nothing here replaces.',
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

  /* ---------------------------------------------------------------------- */
  /* GRAPH effects: the layer split, one copy processed, the two recombined. */
  /* ---------------------------------------------------------------------- */

  {
    id: 'stylize.glow',
    name: 'Glow',
    category: 'stylize',
    purpose:
      'Bloom: the bright parts of the picture bleed light into what is around them. ' +
      'The effect kinetic type is built on — a caption with a glow reads on any footage.',
    params: [
      spec('threshold', 'number', 'How bright a pixel must be to glow. Lower catches more of the picture', {
        min: 0, max: 255, default: 140,
      }),
      spec('radius', 'number', 'How far the light bleeds', { min: 0, max: 100, default: 12, unit: 'px' }),
      spec('intensity', 'number', 'How strong the bloom is. 0 is off', { min: 0, max: 100, default: 70, unit: '%' }),
    ],
    ffmpeg: [
      {
        // Guarded on intensity, not radius: a radius-0 glow with intensity is
        // still a (very tight) bloom, but intensity 0 is genuinely nothing and
        // must not cost a split, a blur and a blend per frame.
        when: { param: 'intensity', gt: 0 },
        /*
         * The bright pass gates each RGB CHANNEL against itself, not luma.
         *
         * The first cut used `lutyuv` on Y alone, which zeroes the brightness
         * of a dark pixel and leaves its CHROMA untouched — so every shadow
         * became a fully saturated colour at luma 0, and screening that back
         * turned a night scene magenta. Rendered on the sample clip it was
         * unmistakable; on colour bars it looked plausible, which is the whole
         * argument for testing effects against real footage.
         */
        branch:
          'format=gbrp,' +
          'lutrgb=r=if(gt(val\\,${threshold})\\,val\\,0):' +
          'g=if(gt(val\\,${threshold})\\,val\\,0):' +
          'b=if(gt(val\\,${threshold})\\,val\\,0),' +
          'gblur=sigma=${radius}:steps=2',
        merge: { kind: 'blend', mode: 'screen', opacity: '${intensity}/100' },
      },
    ],
    ffmpegNote:
      'The bright pass gates each RGB channel against itself, which is not the same as a ' +
      'luminance threshold: a saturated pure red at 200 glows on its red channel alone. Screening ' +
      'happens in 8-bit gamma space like everything else on this lane, so the bloom is softer than ' +
      'a linear-light compositor would give you.',
  },
  {
    id: 'stylize.drop_shadow',
    name: 'Drop Shadow',
    category: 'stylize',
    // AFTER the crop and mask: a shadow needs the layer's SILHOUETTE, and at
    // clip stage the picture is still full-frame and opaque.
    stage: 'post_geometry',
    purpose:
      'A soft dark copy of the layer, offset behind it. What makes a title, a logo or a rounded ' +
      'crop sit ON the footage instead of floating in it.',
    params: [
      spec('offsetX', 'number', 'How far right the shadow falls (negative is left)', {
        min: -200, max: 200, default: 12, unit: 'px',
      }),
      spec('offsetY', 'number', 'How far down the shadow falls (negative is up)', {
        min: -200, max: 200, default: 12, unit: 'px',
      }),
      spec('softness', 'number', 'Blur of the shadow edge. 0 is a hard silhouette', {
        min: 0, max: 100, default: 8, unit: 'px',
      }),
      spec('opacity', 'number', 'How dark the shadow is', { min: 0, max: 100, default: 60, unit: '%' }),
    ],
    ffmpeg: [
      {
        when: { param: 'opacity', gt: 0 },
        /*
         * The copy becomes BLACK at `opacity` while keeping the layer's own
         * alpha — `colorchannelmixer` with a zero matrix and `aa` — then blurs
         * and shifts. The shift is a pad-then-crop pair rather than an overlay
         * offset, because the shadow is the BASE of the merge: moving it with
         * overlay's x/y would move the layer instead. `abs()` and `max()` are
         * ffmpeg expression functions, so one pair of filters handles all four
         * offset directions without four guarded steps.
         */
        branch:
          'format=rgba,' +
          'colorchannelmixer=rr=0:rg=0:rb=0:gr=0:gg=0:gb=0:br=0:bg=0:bb=0:aa=${opacity}/100,' +
          'pad=w=iw+abs(${offsetX}):h=ih+abs(${offsetY}):' +
          'x=max(${offsetX}\\,0):y=max(${offsetY}\\,0):color=black@0,' +
          'crop=w=iw-abs(${offsetX}):h=ih-abs(${offsetY}):' +
          'x=max(-1*${offsetX}\\,0):y=max(-1*${offsetY}\\,0),' +
          'gblur=sigma=${softness}:steps=2',
        merge: { kind: 'overlay', under: true },
      },
    ],
    ffmpegNote:
      'The shadow is BLACK. A coloured shadow needs a constant-colour source, and a .sgfx branch ' +
      'copies the stream it is applied to — it cannot introduce a second one; that arrives with ' +
      'the GPU path. It also needs a layer with ALPHA (text, shapes, a keyed or rounded-crop clip): ' +
      'on a full-frame opaque clip the silhouette is the whole frame, so the shadow shows only as ' +
      'a dark band along two edges.',
  },
  {
    id: 'blur.soft_focus',
    name: 'Soft Focus',
    category: 'blur',
    purpose:
      'The Orton look: a blurred copy laid back over the original with soft light. Keeps the ' +
      'detail and adds glow to the whole picture rather than only its highlights.',
    params: [
      spec('radius', 'number', 'How soft the diffused copy is', { min: 0, max: 100, default: 14, unit: 'px' }),
      spec('amount', 'number', 'How much of it comes back. 0 is off', { min: 0, max: 100, default: 60, unit: '%' }),
    ],
    ffmpeg: [
      {
        when: { param: 'amount', gt: 0 },
        branch: 'gblur=sigma=${radius}:steps=2',
        merge: { kind: 'blend', mode: 'softlight', opacity: '${amount}/100' },
      },
    ],
    ffmpegNote:
      'Distinct from stylize.glow: no bright-pass threshold, and soft light rather than screen, so ' +
      'it lifts the midtones instead of blooming the highlights.',
  },
];
