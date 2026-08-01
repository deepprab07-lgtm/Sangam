/**
 * Colour match (Doc 01 §4.5, "Color Wheels with shot-comparison view and auto
 * match"): look at a reference picture and a target picture, and work out the
 * Basic Correction that moves the target towards the reference.
 *
 * Two rules shape this file:
 *
 *  - **It emits normal `color.basic` params, never a baked LUT.** The product
 *    principle is "one click, fully editable after" — the result must land on
 *    the clip as the same five sliders a colorist would have moved by hand,
 *    so every one of them can be nudged afterwards.
 *  - **It is deterministic and explainable.** The estimate is per-channel
 *    mean/standard-deviation statistics of a downscaled frame, not a model.
 *    `explain` returns the sentences behind each number so the UI (and Claude)
 *    can say WHY the temperature moved 18 points.
 *
 * The gains are deliberately conservative: a single pass under-corrects rather
 * than overshoots, because the filters behind the sliders are non-linear
 * (ffmpeg's colortemperature especially) and an overshoot is far more annoying
 * than running Match twice.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fromSeconds, toSeconds, type Clip, type MediaItem, type SangamDocument } from '@sangam/formats';
import { sourceTimeAt } from '../timeline.js';
import { ffmpegBin } from './bin.js';

const execFileAsync = promisify(execFile);

/** Per-channel statistics of a sampled frame, all in 0..255. */
export interface ColorStats {
  meanR: number;
  meanG: number;
  meanB: number;
  /** Rec.601 luma mean and standard deviation. */
  meanLuma: number;
  stdLuma: number;
  /** Mean chroma magnitude, hypot(Cb-128, Cr-128) — the saturation handle. */
  meanChroma: number;
}

/** The five color.basic sliders, in the units effects.ts documents. */
export interface ColorBasicParams {
  temperature: number;
  tint: number;
  exposure: number;
  contrast: number;
  saturation: number;
}

export interface ColorMatchResult {
  params: ColorBasicParams;
  reference: ColorStats;
  target: ColorStats;
  /** One human sentence per slider — shown in the UI, returned over MCP. */
  explain: string[];
}

/* ------------------------------------------------------------------ */
/* Statistics                                                          */
/* ------------------------------------------------------------------ */

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
/** Math.round(-0.2) is -0; slider values must compare equal to a plain 0. */
const noNegZero = (v: number): number => (v === 0 ? 0 : v);
/** Below this a mean is noise, and dividing by it would explode the estimate. */
const FLOOR = 2;

/** Statistics of raw rgb24 bytes (row-major, 3 bytes per pixel). Pure. */
export function statsFromRgb24(raw: Uint8Array): ColorStats {
  const n = Math.floor(raw.length / 3);
  if (n === 0) {
    return { meanR: 0, meanG: 0, meanB: 0, meanLuma: 0, stdLuma: 0, meanChroma: 0 };
  }
  let sr = 0;
  let sg = 0;
  let sb = 0;
  let sy = 0;
  let syy = 0;
  let sc = 0;
  for (let i = 0; i < n; i++) {
    const r = raw[i * 3]!;
    const g = raw[i * 3 + 1]!;
    const b = raw[i * 3 + 2]!;
    sr += r;
    sg += g;
    sb += b;
    const y = 0.299 * r + 0.587 * g + 0.114 * b;
    sy += y;
    syy += y * y;
    const cb = -0.168736 * r - 0.331264 * g + 0.5 * b;
    const cr = 0.5 * r - 0.418688 * g - 0.081312 * b;
    sc += Math.hypot(cb, cr);
  }
  const meanLuma = sy / n;
  const variance = Math.max(0, syy / n - meanLuma * meanLuma);
  return {
    meanR: sr / n,
    meanG: sg / n,
    meanB: sb / n,
    meanLuma,
    stdLuma: Math.sqrt(variance),
    meanChroma: sc / n,
  };
}

/**
 * Sample one frame of a media file and measure it. The frame is scaled to 64
 * px wide first: colour statistics do not need resolution, and a small sample
 * keeps the analysis well under a second even on 4K source.
 */
export async function sampleMediaStats(
  path: string,
  atSeconds: number,
  isStill = false,
): Promise<ColorStats> {
  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    ...(isStill || atSeconds <= 0 ? [] : ['-ss', atSeconds.toFixed(6)]),
    '-i',
    path,
    '-frames:v',
    '1',
    '-vf',
    'scale=64:-2:flags=bilinear',
    '-f',
    'rawvideo',
    '-pix_fmt',
    'rgb24',
    'pipe:1',
  ];
  const { stdout } = await execFileAsync(ffmpegBin(), args, {
    encoding: 'buffer',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (stdout.length < 3) {
    throw new Error(`could not sample a frame of ${path} at ${atSeconds.toFixed(3)}s`);
  }
  return statsFromRgb24(stdout);
}

/* ------------------------------------------------------------------ */
/* The estimate                                                        */
/* ------------------------------------------------------------------ */

/**
 * Slider units per unit of log2 channel-ratio error, measured against the
 * filters the sliders actually drive (see docs/engineering/color.md for the
 * measurements). Both are set below the measured slope so a match never
 * overshoots.
 */
const TEMP_GAIN = 140;
const TINT_GAIN = 900;

/**
 * Basic Correction that moves `target` towards `reference`.
 *
 * Order of reasoning, matching the order the filters run in:
 *  1. white balance from the channel ratios (exposure-independent, so it is
 *     estimated first and never re-litigated),
 *  2. exposure from the luma means (a straight gain, so log2 of the ratio is
 *     the number of stops),
 *  3. contrast from the luma spread AFTER that gain,
 *  4. saturation from the mean chroma magnitude.
 */
export function matchColorParams(reference: ColorStats, target: ColorStats): ColorMatchResult {
  const explain: string[] = [];

  // 1. White balance. Warmth is the red-to-blue balance; green/magenta is
  //    green against the geometric mean of red and blue.
  const warmth = (s: ColorStats): number => Math.log2(Math.max(FLOOR, s.meanR) / Math.max(FLOOR, s.meanB));
  const greenness = (s: ColorStats): number =>
    Math.log2(Math.max(FLOOR, s.meanG) / Math.sqrt(Math.max(FLOOR, s.meanR) * Math.max(FLOOR, s.meanB)));

  const dWarm = warmth(reference) - warmth(target);
  const temperature = noNegZero(Math.round(clamp(dWarm * TEMP_GAIN, -100, 100)));
  explain.push(
    temperature === 0
      ? 'Temperature 0 — the red/blue balance already matches.'
      : `Temperature ${temperature > 0 ? '+' : ''}${temperature}: the reference is ` +
        `${dWarm > 0 ? 'warmer' : 'cooler'} (red/blue balance differs by ${dWarm.toFixed(2)} stops).`,
  );

  const dGreen = greenness(reference) - greenness(target);
  // Positive tint = magenta in the Lumetri sense, so a greener reference needs
  // a NEGATIVE tint on the target.
  const tint = noNegZero(Math.round(clamp(-dGreen * TINT_GAIN, -100, 100)));
  explain.push(
    tint === 0
      ? 'Tint 0 — the green/magenta balance already matches.'
      : `Tint ${tint > 0 ? '+' : ''}${tint}: the reference is ` +
        `${dGreen > 0 ? 'greener' : 'more magenta'} by ${Math.abs(dGreen).toFixed(3)} stops.`,
  );

  // 2. Exposure: a plain gain, so stops = log2 of the mean-luma ratio.
  const exposureRaw = Math.log2(Math.max(FLOOR, reference.meanLuma) / Math.max(FLOOR, target.meanLuma));
  const exposure = noNegZero(Math.round(clamp(exposureRaw, -2, 2) * 100) / 100);
  explain.push(
    exposure === 0
      ? 'Exposure 0 — the mean brightness already matches.'
      : `Exposure ${exposure > 0 ? '+' : ''}${exposure.toFixed(2)} stops: mean luma ` +
        `${target.meanLuma.toFixed(1)} → ${reference.meanLuma.toFixed(1)}.`,
  );

  // 3. Contrast, measured AFTER the exposure gain has scaled the spread too.
  const gain = Math.pow(2, exposure);
  const targetStd = Math.max(1, target.stdLuma * gain);
  const contrast = noNegZero(Math.round(clamp((reference.stdLuma / targetStd - 1) * 100, -100, 100)));
  explain.push(
    contrast === 0
      ? 'Contrast 0 — the luma spread already matches.'
      : `Contrast ${contrast > 0 ? '+' : ''}${contrast}: luma spread ` +
        `${targetStd.toFixed(1)} → ${reference.stdLuma.toFixed(1)}.`,
  );

  // 4. Saturation from the mean chroma magnitude.
  const saturation = noNegZero(
    Math.round(clamp((reference.meanChroma / Math.max(1, target.meanChroma) - 1) * 100, -100, 100)),
  );
  explain.push(
    saturation === 0
      ? 'Saturation 0 — the mean chroma already matches.'
      : `Saturation ${saturation > 0 ? '+' : ''}${saturation}: mean chroma ` +
        `${target.meanChroma.toFixed(1)} → ${reference.meanChroma.toFixed(1)}.`,
  );

  return {
    params: { temperature, tint, exposure, contrast, saturation },
    reference,
    target,
    explain,
  };
}

/* ------------------------------------------------------------------ */
/* Document-level entry point (shared by the app host and MCP)         */
/* ------------------------------------------------------------------ */

/** Machine-readable failure, so both hosts can map it onto their envelopes. */
export class ColorMatchError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ColorMatchError';
    this.code = code;
  }
}

export interface MatchClipColorRequest {
  /** Clip to correct. */
  clipId: string;
  /** Reference clip on the timeline… */
  referenceClipId?: string | undefined;
  /** …or a reference image/video file on disk. */
  referencePath?: string | undefined;
  /** Timeline seconds; default the clip's midpoint. */
  atSeconds?: number | undefined;
  referenceAtSeconds?: number | undefined;
}

export interface MatchClipColorResult extends ColorMatchResult {
  /** Timeline seconds actually sampled (clamped into each clip). */
  atSeconds: number;
  referenceAtSeconds: number;
}

function sampleable(doc: SangamDocument, clipId: string): { clip: Clip; media: MediaItem } {
  const clip = doc.clips[clipId];
  if (!clip) throw new ColorMatchError('not_found', `unknown clip ${clipId}`);
  const media = doc.media[clip.media];
  if (!media) {
    throw new ColorMatchError('not_found', `clip ${clipId} points at missing media ${clip.media}`);
  }
  if (media.kind === 'audio' || media.kind === 'adjustment' || media.kind === 'text') {
    throw new ColorMatchError(
      'no_picture',
      `clip ${clipId} is a ${media.kind} layer — there is no picture to sample`,
    );
  }
  return { clip, media };
}

/** Timeline seconds inside [start, end); defaults to the clip's midpoint. */
function clampToClip(clip: Clip, atSeconds: number | undefined): number {
  const start = toSeconds(clip.start);
  const end = start + toSeconds(clip.dur);
  if (atSeconds === undefined) return (start + end) / 2;
  return Math.min(Math.max(start, atSeconds), Math.max(start, end - 1e-3));
}

/**
 * Resolve a match request against a document: sample both pictures and return
 * the Basic Correction. Never mutates the document — the caller decides
 * whether to apply the params (as a normal, editable `color.basic` effect).
 */
export async function matchClipColor(
  doc: SangamDocument,
  req: MatchClipColorRequest,
): Promise<MatchClipColorResult> {
  const target = sampleable(doc, req.clipId);
  const atSeconds = clampToClip(target.clip, req.atSeconds);
  const targetStats = await sampleMediaStats(
    target.media.path,
    toSeconds(sourceTimeAt(target.clip, fromSeconds(atSeconds))),
    target.media.kind === 'image',
  );

  let reference: ColorStats;
  let referenceAtSeconds: number;
  if (req.referenceClipId !== undefined) {
    const ref = sampleable(doc, req.referenceClipId);
    referenceAtSeconds = clampToClip(ref.clip, req.referenceAtSeconds);
    reference = await sampleMediaStats(
      ref.media.path,
      toSeconds(sourceTimeAt(ref.clip, fromSeconds(referenceAtSeconds))),
      ref.media.kind === 'image',
    );
  } else if (typeof req.referencePath === 'string' && req.referencePath.length > 0) {
    referenceAtSeconds = Math.max(0, req.referenceAtSeconds ?? 0);
    reference = await sampleMediaStats(req.referencePath, referenceAtSeconds).catch((err: Error) => {
      throw new ColorMatchError('reference_unreadable', `could not sample the reference: ${err.message}`);
    });
  } else {
    throw new ColorMatchError('bad_args', 'match_color needs either referenceClipId or referencePath');
  }

  return { ...matchColorParams(reference, targetStats), atSeconds, referenceAtSeconds };
}
