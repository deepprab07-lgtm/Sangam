/**
 * COLOUR MANAGEMENT — what a pixel value means.
 *
 * `feature-spec.md` §12.1 calls this "the largest structural omission" and
 * ranks it above everything else in the document, for a reason that is about
 * TIME rather than difficulty: *"a project graded in an undefined space cannot
 * be reinterpreted later without changing how it looks."* The fields were
 * reserved a while ago (`bitDepth`, `workingSpace`, `outputSpace`,
 * `linearBlending` on a sequence; `inputSpace`, `alphaMode` on a media item)
 * and `color-policy.ts` has been honestly reporting that the renderer ignored
 * every one of them. This is the machinery that stops that being true.
 *
 * ── THE THREE TRANSFORMS ───────────────────────────────────────────────────
 *
 *   source ──[input]──▶ WORKING SPACE ──(effects, composite)──▶ [output] ──▶ file
 *
 *  - **Input**: each source is tagged with what it actually is and converted
 *    into the working space. A clip tagged `slog3` stops looking flat and
 *    washed because it is finally being decoded rather than displayed.
 *  - **Working**: one declared space, one declared bit depth, optionally in
 *    LINEAR LIGHT. This is the part that decides whether two effects agree
 *    about what 0.5 is.
 *  - **Output**: working space to the delivery space, so one grade can produce
 *    an SDR and an HDR master without being regraded.
 *
 * ── WHY LINEAR MATTERS, MEASURED ───────────────────────────────────────────
 *
 * Average black and white together. In gamma space you get **126**. In linear
 * light you get **192**, because half the LIGHT is not half the CODE VALUE.
 * 192 is the physically correct answer and the one every compositor that is
 * taken seriously produces. That difference is not subtle and it is not a
 * matter of taste — it is most of why cheap tools look cheap, and it applies
 * to every blur, glow, dissolve and blend mode in the application.
 *
 * ── zscale, AND THE LICENCE ────────────────────────────────────────────────
 *
 * The real work is done by `zscale` (zimg), which does transfer, primaries and
 * matrix conversion properly, including arbitrary linear light. It is an
 * OPTIONAL ffmpeg dependency (`--enable-libzimg`) and it is **permissively
 * licensed** — zimg is not GPL, so it does not touch the guardrail that keeps
 * `--enable-gpl` out of the shipped binary. `docs/engineering/packaging.md`
 * now requires it in the bundle.
 *
 * A build without it still runs. `probeColorCaps()` asks ffmpeg once, and a
 * plan that cannot be honoured degrades to the identity plan and REPORTS
 * itself through the same deviation list `color-policy.ts` already publishes.
 * Silently rendering a project in the wrong space is the one outcome this
 * module exists to prevent.
 *
 * ── THE IDENTITY RULE ──────────────────────────────────────────────────────
 *
 * A document that declares nothing gets **no filters at all** — not a
 * round-trip through linear, not a format conversion, nothing. Colour
 * management costs something (zscale is not free, and a float working format
 * is four times the memory), and a creator cutting a Short has not asked for
 * it. It is also what keeps seventeen golden cases from moving.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  BitDepth,
  InputSpace,
  MediaItem,
  SangamDocument,
  Sequence,
  WorkingSpace,
} from '@sangam/formats';
import { ffmpegBin } from './bin.js';

const run = promisify(execFile);

/* ------------------------------------------------------------------ */
/* Capability probe                                                    */
/* ------------------------------------------------------------------ */

export interface ColorCaps {
  /** zscale (libzimg) is present, so transfer/primaries conversion is possible. */
  zscale: boolean;
  /** lut1d is present, for the log curves zscale does not know. */
  lut1d: boolean;
}

let capsCache: ColorCaps | null = null;

/**
 * What this ffmpeg can do about colour. Asked ONCE and cached: the answer
 * cannot change while the process runs, and `-filters` is not cheap enough to
 * pay per frame.
 */
export async function probeColorCaps(): Promise<ColorCaps> {
  if (capsCache !== null) return capsCache;
  let text = '';
  try {
    const { stdout } = await run(ffmpegBin(), ['-hide_banner', '-filters'], {
      maxBuffer: 1024 * 1024 * 8,
    });
    text = stdout;
  } catch {
    // A build we cannot interrogate is treated as having nothing, which
    // degrades to the identity plan and says so. Guessing the other way would
    // produce a filter graph that dies at render time.
    text = '';
  }
  capsCache = {
    zscale: /\bzscale\b/.test(text),
    lut1d: /\blut1d\b/.test(text),
  };
  return capsCache;
}

/** Tests and the health check set this directly; nothing else should. */
export function setColorCaps(caps: ColorCaps | null): void {
  capsCache = caps;
}

/* ------------------------------------------------------------------ */
/* Space descriptions                                                  */
/* ------------------------------------------------------------------ */

/** zscale's names for a working space's transfer, primaries and matrix. */
interface SpaceTags {
  transfer: string;
  primaries: string;
  matrix: string;
}

const SPACE_TAGS: Record<WorkingSpace, SpaceTags> = {
  rec709: { transfer: 'bt709', primaries: 'bt709', matrix: 'bt709' },
  srgb: { transfer: 'iec61966-2-1', primaries: 'bt709', matrix: 'bt709' },
  rec2020: { transfer: 'bt2020-10', primaries: 'bt2020', matrix: 'bt2020ncl' },
  // ACEScct's transfer is not one zscale knows; the PRIMARIES are not either
  // (AP1). Declaring it is honoured as far as the primaries allow and the rest
  // is reported — see `unmet` below. Pretending otherwise would be worse than
  // the gap.
  acescct: { transfer: 'linear', primaries: 'bt2020', matrix: 'bt2020ncl' },
};

/**
 * What an INPUT is, in zscale's vocabulary — or null when the curve is one
 * zscale does not know and a LUT has to do it.
 */
const INPUT_TAGS: Record<InputSpace, SpaceTags | null> = {
  unknown: { transfer: 'bt709', primaries: 'bt709', matrix: 'bt709' },
  rec709: { transfer: 'bt709', primaries: 'bt709', matrix: 'bt709' },
  srgb: { transfer: 'iec61966-2-1', primaries: 'bt709', matrix: 'bt709' },
  hlg: { transfer: 'arib-std-b67', primaries: 'bt2020', matrix: 'bt2020ncl' },
  pq: { transfer: 'smpte2084', primaries: 'bt2020', matrix: 'bt2020ncl' },
  // The camera log curves. zscale has no idea what these are.
  slog3: null,
  vlog: null,
  clog3: null,
};

/* ------------------------------------------------------------------ */
/* Log curves                                                          */
/* ------------------------------------------------------------------ */

/**
 * Published log-to-scene-linear transfer functions, as code.
 *
 * These are the manufacturers' own formulas — Sony S-Log3, Panasonic V-Log,
 * Canon C-Log3 — not an approximation and not somebody's LUT of unknown
 * provenance. A curve is a per-channel function, so a **1-D** LUT represents
 * it EXACTLY at its sample points and interpolates linearly between them; a 3D
 * cube would be a worse answer to a separable problem.
 */
export const LOG_CURVES: Record<string, (code: number) => number> = {
  /** Sony S-Log3, from the Sony technical summary. Returns reflectance. */
  slog3: (x) =>
    x >= 171.2102946929 / 1023
      ? (10 ** ((x * 1023 - 420) / 261.5) * 0.19 - 0.01) / 0.9
      : ((x * 1023 - 95) * 0.01125) / (171.2102946929 - 95) / 0.9,
  /** Panasonic V-Log. */
  vlog: (x) => (x < 0.181 ? (x - 0.125) / 5.6 : 10 ** ((x - 0.598206) / 0.241514) - 0.00873),
  /**
   * Canon C-Log3, the inverse of Canon's published encoding. Three branches:
   * a negative log toe, a LINEAR segment across -0.014..0.014, then the log.
   *
   * The constants were transcribed wrong the first time and the curve came
   * back non-monotonic — it dipped between the toe and the linear segment.
   * A monotonicity check caught it, which is why one exists: a wrong log curve
   * does not fail, it just grades the shot wrong forever. The branches are now
   * continuous to five decimals at both breakpoints.
   */
  clog3: (x) =>
    x < 0.097465473
      ? -(10 ** ((0.12783901 - x) / 0.36726845) - 1) / 14.98325
      : x <= 0.15277891
        ? (x - 0.12512219) / 1.9754798
        : (10 ** ((x - 0.12240537) / 0.36726845) - 1) / 14.98325,
};

/**
 * A `.cube` 1-D LUT taking one of the log curves to the working space's
 * encoding. `size` points across the range; 1024 is exact enough that the
 * residual is below an 8-bit code value everywhere.
 */
export function logLutCube(curve: keyof typeof LOG_CURVES, size = 1024): string {
  const fn = LOG_CURVES[curve]!;
  const lines = [
    `# Sangam ${curve} → scene-linear, generated from the published transfer function`,
    `LUT_1D_SIZE ${size}`,
    'DOMAIN_MIN 0.0 0.0 0.0',
    'DOMAIN_MAX 1.0 1.0 1.0',
  ];
  for (let i = 0; i < size; i++) {
    // Clamped at 0: a log curve's toe goes slightly negative, and a negative
    // entry makes `lut1d` reject the whole file rather than clip it.
    const v = Math.max(0, Math.min(65504, fn(i / (size - 1))));
    const s = v.toFixed(6);
    lines.push(`${s} ${s} ${s}`);
  }
  return `${lines.join('\n')}\n`;
}

/* ------------------------------------------------------------------ */
/* The plan                                                            */
/* ------------------------------------------------------------------ */

/** One declaration the plan could not carry out. Mirrors ColorDeviation. */
export interface UnmetColor {
  field: string;
  requested: string;
  actual: string;
  note: string;
}

export interface ColorPlan {
  /** True when this plan does anything at all. */
  active: boolean;
  /** Steps for one source, right after decode and before any effect. */
  sourceSteps(media: MediaItem | undefined): string[];
  /** Pixel format the compositing stage runs in, or null to leave it alone. */
  workingFormat: string | null;
  /** Steps at the very end, before the encoder's own pixel format. */
  outputSteps: string[];
  /** True when compositing really is happening in linear light. */
  linear: boolean;
  /** Log curves this plan needs as generated 1-D LUTs: curve → nothing yet. */
  logCurves: string[];
  /** Declarations this plan could NOT honour. */
  unmet: UnmetColor[];
}

const IDENTITY: ColorPlan = {
  active: false,
  sourceSteps: () => [],
  workingFormat: null,
  outputSteps: [],
  linear: false,
  logCurves: [],
  unmet: [],
};

/** The pixel format a working depth composites in. */
function workingFormatFor(depth: BitDepth, linear: boolean): string {
  if (linear) {
    // Linear light in 8 bits crushes the shadows into a handful of codes —
    // the transform is only worth doing at depth, so asking for linear
    // IMPLIES at least 16-bit working. This is an upgrade rather than a
    // deviation, and it is noted in the plan's own docs rather than warned
    // about, because nobody asked for banding.
    return depth === 32 ? 'gbrpf32le' : 'gbrp16le';
  }
  if (depth === 32) return 'gbrpf32le';
  if (depth === 16) return 'gbrp16le';
  return 'gbrp';
}

/**
 * Build the colour plan for one sequence.
 *
 * Returns the IDENTITY plan when the document declares nothing unusual, so an
 * ordinary project pays nothing and renders byte-for-byte as it did before.
 */
export function planColor(doc: SangamDocument, seq: Sequence, caps: ColorCaps): ColorPlan {
  const s = seq.settings;
  const working: WorkingSpace = s.workingSpace ?? 'rec709';
  const output: WorkingSpace = s.outputSpace ?? working;
  const depth: BitDepth = s.bitDepth ?? 8;
  const linear = s.linearBlending === true;

  // Which media this sequence actually reads, and what they claim to be.
  const inputs = new Map<string, InputSpace>();
  for (const track of seq.tracks) {
    for (const clipId of track.clips) {
      const clip = doc.clips[clipId];
      if (!clip) continue;
      const media = doc.media[clip.media];
      if (!media) continue;
      const space = media.inputSpace ?? 'unknown';
      if (space !== 'unknown' && space !== 'rec709') inputs.set(media.id, space);
    }
  }

  const wantsSomething =
    working !== 'rec709' || output !== working || depth !== 8 || linear || inputs.size > 0;
  if (!wantsSomething) return IDENTITY;

  if (!caps.zscale) {
    return {
      ...IDENTITY,
      unmet: [
        {
          field: 'sequence.colour',
          requested: 'colour management',
          actual: 'none (values used as encoded)',
          note:
            'This ffmpeg has no zscale filter, so no transfer or primaries conversion is ' +
            'possible. Rebuild or reinstall ffmpeg with --enable-libzimg (permissively ' +
            'licensed, and required by docs/engineering/packaging.md) to enable it.',
        },
      ],
    };
  }

  const unmet: UnmetColor[] = [];
  if (output !== 'rec709' && output !== 'srgb') {
    unmet.push({
      field: 'sequence.outputSpace',
      requested: `${output} matrix`,
      actual: 'the encoder’s default (BT.709 at HD, BT.601 at SD)',
      note:
        'The transfer and primaries are converted; the YUV MATRIX is still the trailing format ' +
        'filter’s default, because a matrix cannot be applied to the RGB the graph composites in. ' +
        'Tag the delivery correctly downstream, or wait for the wgpu compositor.',
    });
  }
  if (working === 'acescct' || output === 'acescct') {
    unmet.push({
      field: 'sequence.workingSpace',
      requested: 'acescct',
      actual: 'linear light in Rec.2020 primaries',
      note:
        'ACEScct’s own transfer curve and AP1 primaries are not in zscale. The closest honest ' +
        'thing — wide-gamut linear — is what runs. Do not describe this as an ACES pipeline.',
    });
  }

  /*
   * LINEAR BLENDING IS NOT WIRED, and this is where that is said.
   *
   * The filters are right — `color-pipeline.test.ts` measures black+white
   * averaging to 192 instead of 126 through exactly the steps below. What is
   * not right is the COMPOSITOR they would have to run inside: every layer in
   * the ffmpeg lane is forced to `yuva444p` before it is overlaid, so a frame
   * converted to linear light is shoved straight back into YUV 8-bit and the
   * transform is undone before it composites. Making it real means an
   * RGB-planar chain end to end — every format, overlay, blend and pad in the
   * most load-bearing code in the renderer.
   *
   * Found by rendering one and reading the graph (SANGAM_DUMP_FILTERS=1), not
   * by reasoning about it. Shipping the half that works and claiming the whole
   * is the exact failure this project refuses, so the declaration is accepted,
   * stored, and REPORTED as unmet until the compositor changes.
   */
  const linearWired = false;
  if (linear && !linearWired) {
    unmet.push({
      field: 'sequence.linearBlending',
      requested: 'linear',
      actual: 'YUV, as before',
      note:
        'The transforms exist and are tested, but the ffmpeg compositor forces every layer to ' +
        'yuva444p before overlaying, which undoes them. Linear blending needs an RGB-planar ' +
        'compositing chain — it lands with the wgpu path. Input and output transforms ARE applied.',
    });
  }
  const effectiveLinear = linear && linearWired;

  const workingTags = SPACE_TAGS[working];
  const outputTags = SPACE_TAGS[output];
  const logCurves: string[] = [];

  const sourceSteps = (media: MediaItem | undefined): string[] => {
    const space: InputSpace = media?.inputSpace ?? 'unknown';
    const tags = INPUT_TAGS[space];
    const steps: string[] = [];

    if (tags === null) {
      // A camera log curve. zscale cannot decode it, so the 1-D LUT does —
      // and the LUT lands the source in SCENE LINEAR, which is exactly the
      // working space when linear blending is on and one transfer away from
      // it otherwise.
      if (!caps.lut1d) {
        unmet.push({
          field: `media.${media?.id ?? '?'}.inputSpace`,
          requested: space,
          actual: 'used as-is',
          note: 'This ffmpeg has no lut1d filter, so the log curve cannot be decoded.',
        });
        return [];
      }
      if (!logCurves.includes(space)) logCurves.push(space);
      // Tagged as linear AFTER the LUT, because that is what it now is.
      steps.push(
        'format=gbrpf32le',
        `lut1d=file='__SANGAM_LOG_${space}__':interp=linear`,
        'setparams=color_primaries=bt709:color_trc=linear:colorspace=bt709',
      );
      if (!effectiveLinear) {
        steps.push(`zscale=t=${workingTags.transfer}:p=${workingTags.primaries}:m=${workingTags.matrix}`);
      }
      return steps;
    }

    // Tell ffmpeg what the frame IS before asking zimg to convert it: zscale
    // refuses to guess, and an untagged lavfi source makes it fail outright
    // with "Generic error in an external library".
    steps.push(
      `setparams=color_primaries=${tags.primaries}:color_trc=${tags.transfer}:colorspace=${tags.matrix}`,
    );
    const targetTransfer = effectiveLinear ? 'linear' : workingTags.transfer;
    const sameSpace =
      tags.transfer === targetTransfer &&
      tags.primaries === workingTags.primaries &&
      tags.matrix === workingTags.matrix;
    if (!sameSpace) {
      steps.push(
        `zscale=t=${targetTransfer}:p=${workingTags.primaries}:m=${workingTags.matrix}` +
          (targetTransfer === 'linear' ? ':npl=100' : ''),
      );
    }
    return steps;
  };

  const outputSteps: string[] = [];
  if (effectiveLinear || output !== working || outputTags.transfer !== workingTags.transfer) {
    /*
     * TRANSFER AND PRIMARIES ONLY — deliberately no `m=`.
     *
     * Found by rendering one: `zscale=…:m=bt709` on a frame that is still RGB
     * dies with "code 3074: no path between colorspaces", because a matrix is
     * a YUV concept and there is no RGB output it applies to. The frame server
     * ends in a PNG and the export ends in whatever the encoder wants, so the
     * step has to be safe in both.
     *
     * The RGB→YUV matrix is therefore still chosen by the trailing `format=`
     * (swscale: BT.709 at HD, BT.601 at SD), exactly as it was before this
     * pipeline existed. That is a real remaining limit and it is listed as
     * one rather than papered over — matrix control needs the delivery format
     * to be decided in the same filter, which the wgpu compositor will do.
     */
    outputSteps.push(`zscale=t=${outputTags.transfer}:p=${outputTags.primaries}`);
  }

  return {
    active: true,
    sourceSteps,
    workingFormat: workingFormatFor(depth, effectiveLinear),
    outputSteps,
    linear: effectiveLinear,
    logCurves,
    unmet,
  };
}
