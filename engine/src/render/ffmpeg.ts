/**
 * FfmpegRenderer: Phase 0 renderer executing via the ffmpeg CLI.
 *
 * Composition rules (shared by renderFrame and exportSequence):
 *  - Black base at the sequence size; video tracks composite bottom-up.
 *  - Each source is scaled to FIT inside the sequence frame preserving aspect
 *    (centered, letterboxed), and THEN cropped: a crop takes a bite out of
 *    the layer in place and reveals whatever is behind it, the way Premiere's
 *    Crop does. Cropping before the fit would let the fit scale the remainder
 *    back up, turning every crop into an always-on zoom — that is
 *    `crop.zoom: true`, an explicit opt-in, not the default (Doc 01 §4.8).
 *  - A layer with a blend mode is the TOP operand of ffmpeg's `blend`, the
 *    composite below it the bottom — the Photoshop/AE meaning our
 *    BLEND_MODES names promise, and what engine-rs/src/compose.rs does.
 *    ffmpeg's `blend` takes the top layer as its FIRST input.
 *  - Captions burn in via a generated ASS file and the libass "ass" filter.
 *  - Transitions: exportSequence groups each track's touching clips into
 *    "runs" (see the Run type below). A run with no transitions keeps the
 *    plain per-clip overlay path above unchanged; a run with a transition
 *    becomes one chained xfade stream with extended decode handles, then
 *    that whole run is placed on the timeline as a single overlay (offset
 *    derivation documented at its call site in exportSequence). Audio under
 *    a transition crossfades too: both sides extend dur/2 into their handles
 *    with equal-power (qsin) fades, and the shared amix sums them.
 *
 * Determinism: inputs and filters are emitted in stable order (tracks
 * bottom-up, clips by start time), all numbers are fixed-point formatted, and
 * no wall-clock value enters the composition. For the same document and
 * request the command line is identical apart from the mkdtemp scratch
 * directory, and the rendered bytes are identical.
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import { promisify } from 'node:util';
import {
  add,
  animationsForEffect,
  applyEase,
  cmp,
  evaluateKeyframes,
  evaluateParamsAt,
  mul,
  readRangeSelector,
  rt,
  nestedSequenceOfMedia,
  sequenceOrActive,
  sub,
  toSeconds,
  MAX_NEST_DEPTH,
  type CaptionTrack,
  type Clip,
  type CropParams,
  type Effect,
  type MaskParams,
  type Keyframe,
  type MediaItem,
  type RationalTime,
  type SangamDocument,
  type Sequence,
  type Track,
  type Transition,
  framesToTimecode,
  timecodeFormat,
  timecodeToFrames,
  isControlEffect,
} from '@sangam/formats';
import {
  clipAt,
  clipHasPicture,
  clipHasSound,
  sequenceDuration,
  sourceTimeAt,
  trackAudible,
  trackVisible,
  videoTracksBottomUp,
} from '../timeline.js';
import {
  TEXT_EXPR_PARAMS,
  animatableCommand,
  animatedEffectPlan,
  buildEffect,
  buildTextLayerSteps,
  effectStage,
  fixedDraw,
  escapeDrawtext,
  filterPath,
  shapeFiltersAnimated,
  shapeRasterParams,
  textFiltersAnimated,
  type EffectBuildOptions,
  type TextUnitDraw,
} from './effects.js';
import type { GeneratedLut } from './luts.js';
import { rasterizeShape, type GeneratedAsset, type ShapeRasterParams } from './shapes.js';
import { ffmpegBin } from './bin.js';
import { colorWarnings } from './color-policy.js';
import { isKnownEffectType } from './catalog.js';

/**
 * Print the filter graph when SANGAM_DUMP_FILTERS=1.
 *
 * Added while chasing an anchor offset that the arithmetic and the rendered
 * pixels disagreed about by 212px. Deriving the graph a third time was never
 * going to settle it; reading the one that actually ran did, in a minute. A
 * renderer whose output cannot be inspected is a renderer you debug by
 * guessing.
 */
function dumpFilters(where: string, filters: string[]): void {
  if (process.env['SANGAM_DUMP_FILTERS'] !== '1') return;
  console.error(`--- ${where} filter graph ---`);
  for (const f of filters) console.error(`  ${f}`);
}
import {
  defaultFontFile,
  fontconfigExplanation,
  resolveFont,
  substitutionNote,
} from './fonts.js';
import { mediaOnline, sourceTimecodeAt } from '../media-link.js';
import { applyLinks } from '../rig.js';
import { multicamView } from './multicam.js';
import { planColor, probeColorCaps, logLutCube } from './color-pipeline.js';
import {
  audioEffectSteps,
  isAudioEffect,
  routeOrder,
  trackChainSteps,
  unrenderableTrackFx,
} from './audio-fx.js';
import { fontCoverageWarning, layoutText, type TextLayout } from './textlayout.js';
import {
  compressSeries,
  defaultAnimatorProps,
  evaluateTextUnits,
  linearSeriesExpr,
  seriesIsConstant,
  type AnimatorState,
  type SeriesPoint,
  type TextBaseState,
} from './textanim.js';
import { FFMPEG_BLEND_BY_MODE, XFADE_BY_KIND, transitionAfterClip, transitionAt } from './transitions.js';
import { encodePngRgb24, encodePngRgba } from './png.js';
import { sharedRustFrames, type ComposeEffect, type ComposeLayer, type RustCapabilities } from './rust-frames.js';
import { generateAss } from './ass.js';
import { generateSrt } from './srt.js';
import type {
  ContactSheetRequest,
  DnxhrProfile,
  ExportEncoder,
  ProResProfile,
  ScopeRequest,
  ExportRequest,
  ExportResult,
  FrameRequest,
  FrameResult,
  Renderer,
} from './types.js';

const execFileAsync = promisify(execFile);

/**
 * Extra `overlay` options that keep an alpha-carrying export transparent.
 *
 * `overlay` defaults to `format=yuv420`, which has no alpha plane — so every
 * composite in an alpha export flattened the transparency the base canvas was
 * carrying, and the file arrived opaque with a perfectly good alpha channel
 * full of 255. Measured, not guessed: the corner of a 50%-cropped clip came
 * back at alpha 255 through ProRes 4444, qtrle AND VP9, which is three
 * encoders being blamed for one filter's default. `alpha=straight` matches
 * the rest of the pipeline (see RENDERER_COLOR). Empty for an ordinary
 * export, so the delivery graph is byte-identical to what it was.
 */
const alphaOverlayOpts = (alphaOut: boolean): string =>
  alphaOut ? ':format=yuv444:alpha=straight' : '';

/**
 * The label a `text.timecode` burn-in should show, or the counting form.
 *
 * `at` present -> a FIXED label for that instant, which is what a single-frame
 * render needs: `drawtext`'s own counter starts at the first frame the filter
 * sees, so a preview would show the clip's first label whatever time was
 * asked for. `at` absent -> the start label and rate, and drawtext counts.
 *
 * `source: 'source'` reads the ORIGINAL file's timecode (what a colourist
 * conforms against); the default reads the SEQUENCE's (what a client's note
 * about "the shot at 01:04" means). Absent either way when nothing supplies
 * one, and then nothing is drawn — a burn-in showing a confidently wrong
 * number is worse than no burn-in.
 */
function burnInOpts(
  doc: SangamDocument,
  seq: Sequence,
  clip: Clip,
  effect: Effect,
  at?: RationalTime,
): Partial<EffectBuildOptions> {
  if (effect.type !== 'text.timecode') return {};
  const rate = seq.settings.fps;
  const fromSource = effect.params['source'] === 'source';
  const media = doc.media[clip.media];

  let startLabel: string | undefined;
  if (fromSource) {
    startLabel = media ? sourceTimecodeAt(media, clip.in, rate) : undefined;
  } else {
    const seqStart = seq.settings.startTimecode ?? '00:00:00:00';
    try {
      const fmt = timecodeFormat(rate.num / rate.den, seqStart.includes(';'));
      const offset = Math.round(toSeconds(clip.start) * (rate.num / rate.den));
      startLabel = framesToTimecode(timecodeToFrames(seqStart, fmt) + offset, fmt);
    } catch {
      startLabel = undefined;
    }
  }
  if (startLabel === undefined) return { timecode: {} };
  if (at === undefined) {
    return { timecode: { startTimecode: startLabel, rate: `${rate.num}/${rate.den}` } };
  }

  try {
    const fmt = timecodeFormat(rate.num / rate.den, startLabel.includes(';'));
    const into = Math.max(0, Math.round((toSeconds(at) - toSeconds(clip.start)) * (rate.num / rate.den)));
    return { timecode: { label: framesToTimecode(timecodeToFrames(startLabel, fmt) + into, fmt) } };
  } catch {
    return { timecode: {} };
  }
}

/**
 * The MEDIA OFFLINE card: a lavfi source that stands in for a file that is
 * not there.
 *
 * Premiere's behaviour, and it is the right one. Failing the whole render on
 * one bad path is technically defensible and useless — an editor needs to SEE
 * which shot is missing and where it sits, and a project handed over without
 * its footage would otherwise show nothing at all. The design system's red
 * (#E5484D) because this is an error state, and the FILE NAME on it because
 * "something is missing" is not actionable and "beach-b-roll.mp4 is missing"
 * is.
 */
function offlineCard(w: number, h: number, path: string, fps: { num: number; den: number }): string {
  const font = defaultFontFile();
  const name = basename(path);
  const border = Math.max(2, Math.round(Math.min(w, h) / 90));
  const title = Math.max(12, Math.round(h / 11));
  const sub = Math.max(9, Math.round(h / 22));
  const draw = (text: string, size: number, dy: string): string =>
    `drawtext=${font === null ? '' : `fontfile='${filterPath(font)}':`}` +
    `text='${escapeDrawtext(text)}':fontcolor=0xE5484D:fontsize=${size}:` +
    `x=(w-text_w)/2:y=(h-text_h)/2${dy}`;
  return [
    `color=c=0x1A0C0E:s=${w}x${h}:r=${fps.num}/${fps.den}`,
    `drawbox=x=${border}:y=${border}:w=${w - 2 * border}:h=${h - 2 * border}:color=0xE5484D:t=${border}`,
    draw('MEDIA OFFLINE', title, `-${Math.round(title * 0.8)}`),
    draw(name, sub, `+${Math.round(title * 0.7)}`),
  ].join(',');
}

/**
 * A renderer failure with a machine-readable code, so callers (the command
 * API, the MCP server, the UI) can tell "you passed the wrong thing" from
 * "ffmpeg fell over" without parsing prose.
 *
 *  - `render.bad_time`   — a time field was not a `{num, den}` rational.
 *  - `render.bad_params` — a geometry parameter was not a finite number.
 *  - `render.bad_filter` — a built filter expression contained NaN/Infinity.
 *  - `render.timeout`    — ffmpeg exceeded its bounded run time and was killed.
 *  - `render.failed`     — ffmpeg exited non-zero.
 */
export class RenderError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'RenderError';
  }
}

/**
 * Time budgets for one ffmpeg spawn. A frame render is a seconds-scale job
 * and a wedged one freezes the viewer, so it gets a short leash; an export is
 * legitimately long and gets hours. Both are overridable for slow machines
 * (documented in docs/engineering/rendering.md):
 *
 *   SANGAM_FFMPEG_TIMEOUT_MS         frames, scopes, contact-sheet tiles
 *   SANGAM_FFMPEG_EXPORT_TIMEOUT_MS  exports
 */
const DEFAULT_FRAME_TIMEOUT_MS = 120_000;
const DEFAULT_EXPORT_TIMEOUT_MS = 6 * 60 * 60_000;

type FfmpegJobKind = 'frame' | 'export';

function timeoutMsFor(kind: FfmpegJobKind): number {
  const key = kind === 'export' ? 'SANGAM_FFMPEG_EXPORT_TIMEOUT_MS' : 'SANGAM_FFMPEG_TIMEOUT_MS';
  const raw = process.env[key];
  const parsed = raw === undefined ? Number.NaN : Number(raw);
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  return kind === 'export' ? DEFAULT_EXPORT_TIMEOUT_MS : DEFAULT_FRAME_TIMEOUT_MS;
}

/** Last ~240 characters of the command line — enough to identify the job. */
function commandTail(argv: readonly string[]): string {
  const joined = argv.join(' ');
  return joined.length <= 240 ? joined : `…${joined.slice(-240)}`;
}

async function runFfmpeg(args: string[], kind: FfmpegJobKind = 'frame'): Promise<void> {
  const full = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args];
  const bin = ffmpegBin();
  const timeout = timeoutMsFor(kind);
  try {
    await execFileAsync(bin, full, {
      maxBuffer: 64 * 1024 * 1024,
      timeout,
      // SIGKILL, not SIGTERM: the failure mode this guards against is an
      // ffmpeg that is stuck rather than one that is merely slow to notice.
      killSignal: 'SIGKILL',
    });
  } catch (err) {
    const e = err as { killed?: boolean; code?: unknown; stderr?: string };
    const stderr = (e.stderr ?? '').trim();
    if (e.killed === true && e.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      throw new RenderError(
        'render.timeout',
        `ffmpeg exceeded its ${(timeout / 1000).toFixed(0)}s budget and was killed. ` +
          `Raise ${kind === 'export' ? 'SANGAM_FFMPEG_EXPORT_TIMEOUT_MS' : 'SANGAM_FFMPEG_TIMEOUT_MS'} ` +
          `if this machine is simply slow. Command tail: ${commandTail(full)}` +
          (stderr ? `\nffmpeg said: ${stderr}` : ''),
      );
    }
    throw new RenderError(
      'render.failed',
      `ffmpeg failed: ${stderr || (err as Error).message}` +
        // `Fontconfig error: Cannot load default config file` is printed by
        // the fontconfig LIBRARY, not by ffmpeg, so it arrives with no
        // context and sends the reader off to install fontconfig on a machine
        // that has no such thing. Say what it really means.
        (fontconfigExplanation(stderr) === null ? '' : `\n${fontconfigExplanation(stderr)}`) +
        `\nCommand tail: ${commandTail(full)}`,
    );
  }
}

/** How a rejected value looks in an error message, without dumping a document. */
function describeValue(value: unknown): string {
  if (typeof value === 'number' || typeof value === 'boolean') return `${String(value)} (${typeof value})`;
  if (typeof value === 'string') return `"${value}" (string)`;
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  try {
    return `${JSON.stringify(value)} (${typeof value})`;
  } catch {
    return `(${typeof value})`;
  }
}

/**
 * Rational time or a coded error. Times are rational by contract (Doc 02 §4)
 * and every renderer entry point checks its own inputs, because the failure
 * mode otherwise is silent: a plain `1.5` makes `toSeconds` return NaN, which
 * formats as the literal string "NaN" in `setpts=PTS+NaN/TB`, which composes
 * a BLACK frame from an ffmpeg process that then never exits.
 */
function assertRationalTime(value: unknown, field: string): asserts value is RationalTime {
  const bad = (why: string): never => {
    throw new RenderError(
      'render.bad_time',
      `${field} must be a rational time {num, den} — ${why}, got ${describeValue(value)}. ` +
        'Use fromSeconds(seconds) or rt(num, den) from @sangam/formats.',
    );
  };
  if (typeof value !== 'object' || value === null) bad('not an object');
  const { num, den } = value as { num?: unknown; den?: unknown };
  if (typeof num !== 'number' || typeof den !== 'number') bad('num and den must be numbers');
  if (!Number.isFinite(num as number) || !Number.isFinite(den as number)) bad('num and den must be finite');
  if (den === 0) bad('den must not be zero');
}

/**
 * Last line of defence before ffmpeg: a NaN or Infinity anywhere in the built
 * graph means some arithmetic upstream went wrong, and handing it to ffmpeg
 * buys a black frame and a hung process instead of an error. JavaScript
 * formats these two values with exactly these spellings, so the check is
 * case-sensitive and cannot fire on a filter name.
 */
function assertFiniteFilters(filters: readonly string[], where: string): void {
  const bad = filters.find((f) => f.includes('NaN') || f.includes('Infinity'));
  if (bad !== undefined) {
    throw new RenderError(
      'render.bad_filter',
      `${where}: built a filter with a non-finite value, refusing to run ffmpeg: ${
        bad.length > 240 ? `${bad.slice(0, 240)}…` : bad
      }`,
    );
  }
}

/** Fixed-point seconds for ffmpeg arguments and filter expressions. */
function sec(t: RationalTime): string {
  return toSeconds(t).toFixed(6);
}

/**
 * Collects the .cube files that LUT-backed effects (color.hue_curves,
 * color.hsl_secondary, Ultra Key's Desaturate) generate while the filter graph
 * is being built, so the renderer can write them into its scratch directory
 * before ffmpeg starts. Deduplicated by file name: the same effect used twice
 * generates identical bytes.
 */
class LutSink {
  private readonly byName = new Map<string, string>();
  private readonly assetsByName = new Map<string, Buffer>();
  constructor(
    private readonly dir: string,
    private readonly fps = 30,
  ) {}

  /**
   * Effect filter steps, with any generated files remembered for writing.
   *
   * `extra` carries the context an effect cannot get from its own params —
   * today only `text.timecode`, whose label depends on where the clip sits and
   * what the sequence starts at.
   */
  steps(effect: Effect, scope: string, extra?: Partial<EffectBuildOptions>): string[] {
    const built = buildEffect(effect, { ...this.options(scope), ...extra });
    this.take(built.luts);
    this.takeAssets(built.assets ?? []);
    return built.steps;
  }

  /** Build options pointing at this sink's scratch dir and the sequence fps. */
  options(scope: string): EffectBuildOptions {
    return { lutDir: this.dir, scope, fps: this.fps };
  }

  take(luts: readonly GeneratedLut[]): void {
    for (const lut of luts) this.byName.set(lut.fileName, lut.content);
  }

  /** Generated binary files (shape-layer rasters), deduplicated by name. */
  takeAssets(assets: readonly GeneratedAsset[]): void {
    for (const asset of assets) this.assetsByName.set(asset.fileName, asset.content);
  }

  async writeAll(): Promise<void> {
    for (const [fileName, content] of this.byName) {
      await writeFile(join(this.dir, fileName), content, 'utf8');
    }
    for (const [fileName, content] of this.assetsByName) {
      await writeFile(join(this.dir, fileName), content);
    }
  }
}

/** A clip's effects, in fx order, skipping dangling ids. */
function clipEffects(doc: SangamDocument, clip: Clip): Effect[] {
  return clip.fx
    .map((fxId) => doc.effects[fxId])
    .filter((e): e is Effect => e !== undefined);
}

/** Crop fractions of the frame, as a `crop` filter step. */
function cropFilter(crop: CropParams): string {
  const w = Math.max(0.01, 1 - crop.left - crop.right);
  const h = Math.max(0.01, 1 - crop.top - crop.bottom);
  return (
    `crop=iw*${w.toFixed(6)}:ih*${h.toFixed(6)}:` +
    `iw*${crop.left.toFixed(6)}:ih*${crop.top.toFixed(6)}`
  );
}

/** True when any edge is actually cut (radius/feather alone move no edge). */
function cropCutsEdges(crop: CropParams): boolean {
  return crop.left > 0 || crop.top > 0 || crop.right > 0 || crop.bottom > 0;
}

/**
 * Every comparison against a NaN is false, so a NaN crop value would slip
 * past `radius > 0` and simply do nothing — silently wrong, which is the
 * whole class of bug this module now refuses to have.
 */
function assertFiniteCrop(crop: CropParams): void {
  const fields: Array<[string, number]> = [
    ['left', crop.left],
    ['top', crop.top],
    ['right', crop.right],
    ['bottom', crop.bottom],
    ['radius', crop.radius],
    ['feather', crop.feather ?? 0],
  ];
  for (const [name, value] of fields) {
    if (!Number.isFinite(value)) {
      throw new RenderError(
        'render.bad_params',
        `crop.${name} must be a finite number, got ${describeValue(value)}`,
      );
    }
  }
}

/**
 * Crop steps that run BEFORE the fit scale. Only zoom-to-fill crops belong
 * here: cropping first makes the fit scale the remaining region back up to
 * fill the frame, which is exactly what "zoom" means and exactly what the
 * default crop must NOT do.
 */
function cropBeforeFit(crop: CropParams | undefined): string[] {
  if (crop === undefined) return [];
  assertFiniteCrop(crop);
  return crop.zoom === true ? [cropFilter(crop)] : [];
}

/**
 * Crop steps that run AFTER the fit scale — the default, Premiere-style
 * behaviour: the layer keeps the position and size the fit gave it and the
 * crop takes a bite out of it, revealing the layers below (or black).
 *
 * The chain is cut → round → put back:
 *
 *   1. `crop` the fitted layer to the kept rectangle. Because this runs after
 *      the fit, the result is already in OUTPUT pixels, which is what the
 *      corner radius and the feather are authored in.
 *   2. the rounded-corner alpha mask, applied to the cut rectangle so the
 *      radius rounds the crop, not the whole frame.
 *   3. `pad` the rectangle back into a transparent canvas the size of the
 *      fitted layer, at the offset it was cut from, so the centered overlay
 *      that composites it puts it back exactly where it was. The original
 *      width is recovered as `iw / (1 - left - right)` — the crop truncates
 *      to whole pixels, so this can land a pixel short on odd sizes.
 *   4. the feather, as a blur of the alpha plane only. It needs transparent
 *      pixels to roll off into: the pad in step 3 supplies them at any cut
 *      edge, and a margin supplies them where the layer edge IS the frame
 *      edge (a radius-only crop). The margin is symmetric, so the centered
 *      overlay is unaffected.
 *
 * Not applied inside transition windows in a form that survives: xfade
 * flattens to yuv420p, so the revealed area lands as black there.
 */
export function cropRevealSteps(crop: CropParams): string[] {
  const radius = crop.radius;
  const feather = crop.feather ?? 0;
  const cuts = cropCutsEdges(crop);
  if (!cuts && radius <= 0 && feather <= 0) return [];

  const keepW = Math.max(0.01, 1 - crop.left - crop.right);
  const keepH = Math.max(0.01, 1 - crop.top - crop.bottom);
  const margin = feather > 0 ? Math.ceil(feather * 2) : 0;

  const steps: string[] = [];
  if (cuts) steps.push(cropFilter(crop));
  steps.push('format=yuva444p');
  if (radius > 0) steps.push(roundedCornerStep(radius));
  if (cuts || margin > 0) {
    // round(): pad truncates its expressions, and 1/0.7 * 224 evaluates a
    // hair under 320 in floating point.
    steps.push(
      `pad=w=round(iw*${(1 / keepW).toFixed(9)})+${2 * margin}:` +
        `h=round(ih*${(1 / keepH).toFixed(9)})+${2 * margin}:` +
        `x=round(iw*${(crop.left / keepW).toFixed(9)})+${margin}:` +
        `y=round(ih*${(crop.top / keepH).toFixed(9)})+${margin}:color=black@0`,
    );
  }
  if (feather > 0) steps.push(featherStep(feather));
  return steps;
}

/** Crop steps after the fit: zoom-to-fill keeps the pre-existing mask path. */
function cropAfterFit(crop: CropParams | undefined): string[] {
  if (crop === undefined) return [];
  assertFiniteCrop(crop);
  return crop.zoom === true ? roundedMaskSteps(crop) : cropRevealSteps(crop);
}

/**
 * Alpha mask for rounded corners and edge feather (Doc 01 §4.8, the podcast-
 * clip look). Applied AFTER the fit scale so radius/feather are in OUTPUT
 * pixels, right before the overlay composite (which honors source alpha).
 * Rounded-rect signed distance in geq: fold the pixel into the corner
 * quadrant, clamp the radius to the half-extent, keep pixels within R of the
 * inner corner center. Feather is a gaussian blur on the alpha plane only
 * (yuva444p plane 3 = bitmask 8). Not applied inside transition windows —
 * xfade flattens to yuv420p and would drop the alpha anyway.
 */
export function roundedMaskSteps(crop: CropParams): string[] {
  const radius = crop.radius;
  const feather = crop.feather ?? 0;
  if (radius <= 0 && feather <= 0) return [];
  const steps: string[] = ['format=yuva444p'];
  if (radius > 0) steps.push(roundedCornerStep(radius));
  if (feather > 0) {
    // Blurring a fully-opaque alpha plane does nothing at the frame border,
    // so pad a transparent margin first — the blur then rolls alpha off
    // across the straight edges too, not just the rounded-mask boundary.
    const margin = Math.ceil(feather * 2);
    steps.push(`pad=w=iw+${2 * margin}:h=ih+${2 * margin}:x=${margin}:y=${margin}:color=black@0`);
    steps.push(featherStep(feather));
  }
  return steps;
}

/** Rounded-rect alpha mask over the whole of the step's input frame. */
function roundedCornerStep(radius: number): string {
  const expr =
    `st(0,min(${radius.toFixed(3)},min(W,H)/2));` +
    `if(lte(hypot(max(abs(X+0.5-W/2)-(W/2-ld(0)),0),max(abs(Y+0.5-H/2)-(H/2-ld(0)),0)),ld(0)),alpha(X,Y),0)`;
  return `geq=lum='lum(X,Y)':cb='cb(X,Y)':cr='cr(X,Y)':a='${expr}'`;
}

/** Gaussian blur of the alpha plane only (yuva444p plane 3 = bitmask 8). */
function featherStep(feather: number): string {
  return `gblur=sigma=${feather.toFixed(3)}:planes=8`;
}

/**
 * Alpha mask steps for a clip's shape mask (Doc 01 §4.10). Geometry is in
 * frame fractions, so the expressions read W/H at filter time and stay
 * correct at any render size. Rect uses a box test, ellipse the normalised
 * radial test; `inverted` keeps the outside instead. Feather blurs the alpha
 * plane only, after a transparent pad so the roll-off works at frame edges
 * too (same technique as roundedMaskSteps).
 */
export function maskSteps(mask: MaskParams): string[] {
  const feather = mask.feather ?? 0;
  const cx = `W*${mask.x.toFixed(6)}`;
  const cy = `H*${mask.y.toFixed(6)}`;
  const rx = `max(1,W*${(mask.width / 2).toFixed(6)})`;
  const ry = `max(1,H*${(mask.height / 2).toFixed(6)})`;
  const inside =
    mask.shape === 'rect'
      ? `lte(abs(X+0.5-(${cx}))\,${rx})*lte(abs(Y+0.5-(${cy}))\,${ry})`
      : `lte(pow((X+0.5-(${cx}))/(${rx})\,2)+pow((Y+0.5-(${cy}))/(${ry})\,2)\,1)`;
  const keep = mask.inverted === true ? `if(${inside},0,alpha(X,Y))` : `if(${inside},alpha(X,Y),0)`;
  const steps = ['format=yuva444p', `geq=lum='lum(X,Y)':cb='cb(X,Y)':cr='cr(X,Y)':a='${keep}'`];
  if (feather > 0) {
    const margin = Math.ceil(feather * 2);
    steps.push(
      `pad=w=iw+${2 * margin}:h=ih+${2 * margin}:x=${margin}:y=${margin}:color=black@0`,
      `gblur=sigma=${feather.toFixed(3)}:planes=8`,
    );
  }
  return steps;
}

/**
 * The effect as it stands at `tInClip` seconds into its clip: animated params
 * replaced by their curve value, everything else untouched. The frame server
 * renders one static frame per call, so ANY param animates exactly here —
 * export is the constrained path (see animatedEffectPlan).
 */
/**
 * An effect's params as they are AT THIS INSTANT: keyframes evaluated, then
 * control links applied.
 *
 * Order matters and this is the one that is right. A link is the rig's answer
 * — one knob many layers read — so it must win over the driven param's own
 * animation, exactly as an expression overrides keyframes in After Effects.
 * The control's OWN value may itself be keyframed, and that is how a rig
 * animates: `applyLinks` reads the control through `effectAt`, so a keyframed
 * slider drives everything wired to it.
 */
function effectAt(doc: SangamDocument, effect: Effect, tInClip: number): Effect {
  const anims = animationsForEffect(doc.animations, effect.id);
  const animated =
    anims.length === 0 ? effect : { ...effect, params: evaluateParamsAt(effect.params, anims, tInClip) };
  return applyLinks(animatedControls(doc, tInClip), animated);
}

/**
 * The document with every CONTROL effect evaluated at this instant.
 *
 * Built rather than mutated, and only when something is actually linked: a
 * project with no rig pays nothing, and a rig pays one shallow copy per
 * effect-resolution rather than a walk per link.
 */
function animatedControls(doc: SangamDocument, tInClip: number): SangamDocument {
  let effects: Record<string, Effect> | undefined;
  for (const [id, fx] of Object.entries(doc.effects)) {
    if (!isControlEffect(fx.type)) continue;
    const anims = animationsForEffect(doc.animations, id);
    if (anims.length === 0) continue;
    effects ??= { ...doc.effects };
    effects[id] = { ...fx, params: evaluateParamsAt(fx.params, anims, tInClip) };
  }
  return effects === undefined ? doc : { ...doc, effects };
}

/* ------------------------------------------------------------------------ */
/* Text layers with animators (Doc 01 §4.10)                                 */
/* ------------------------------------------------------------------------ */

/** Resolved at call time — see render/fonts.ts for why this is not a constant. */
const DEFAULT_FONT_FILE = (): string => defaultFontFile();

function pnum(params: Effect['params'], key: string, fallback: number): number {
  const v = params[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function pstr(params: Effect['params'], key: string, fallback: string): string {
  const v = params[key];
  return typeof v === 'string' && v.length > 0 ? v : fallback;
}

function textBaseState(params: Effect['params']): TextBaseState {
  return {
    fontSize: Math.max(1, pnum(params, 'fontSize', 72)),
    x: pnum(params, 'x', 0),
    y: pnum(params, 'y', 0),
    opacity: pnum(params, 'opacity', 100),
    color: pstr(params, 'color', '0xFFFFFF'),
  };
}

/** One `text.animator` effect's params, already evaluated, as an AnimatorState. */
function animatorState(params: Effect['params']): AnimatorState {
  const d = defaultAnimatorProps();
  const fill = params['fillColor'];
  return {
    selector: readRangeSelector(params),
    x: pnum(params, 'x', d.x),
    y: pnum(params, 'y', d.y),
    scale: pnum(params, 'scale', d.scale),
    rotation: pnum(params, 'rotation', d.rotation),
    opacity: pnum(params, 'opacity', d.opacity),
    tracking: pnum(params, 'tracking', d.tracking),
    fillColor: typeof fill === 'string' && fill.length > 0 ? fill : null,
  };
}

/**
 * The drawtext values for one instant, expressed against a REFERENCE layout.
 *
 * The x/y expressions bake the line box into constants — `(w - lineWidth)/2`
 * and `(h - lineHeight)/2 + ascent` — but an animated fontSize changes all
 * three. Rather than give up and bake fontSize, the difference between the
 * reference layout and this instant's layout is folded back into the per-unit
 * offsets, so the drawn result is exact at every sample.
 */
interface TextInstant {
  /**
   * The font that will ACTUALLY be drawn with, after coverage substitution.
   *
   * Carried rather than re-read from the effect's params, because those two
   * were different and the difference was a real bug: the layout measured
   * against the substituted Devanagari face while `drawtext` was handed the
   * Latin one the user asked for, so every animated Hindi title rendered a
   * row of empty boxes. Found by rendering one and looking at it.
   */
  fontFile: string;
  layout: TextLayout;
  units: ReturnType<typeof evaluateTextUnits>['units'];
  /** Per unit: x from the reference line-box left edge, y from its baseline. */
  offsets: Array<{ x: number; y: number }>;
  /** Line width INCLUDING tracking; 0 for the whole-line fallback. */
  lineWidth: number;
  warnings: string[];
}

function textInstant(
  textParams: Effect['params'],
  animatorParams: ReadonlyArray<Effect['params']>,
  reference: { layout: TextLayout; lineWidth: number } | null,
): TextInstant {
  const base = textBaseState(textParams);
  const text = pstr(textParams, 'text', '');
  // Resolve BEFORE laying out: the metrics that drive per-character advances
  // must come from the font ffmpeg will actually draw with, or every glyph
  // lands in the wrong place.
  const requested = pstr(textParams, 'fontFile', DEFAULT_FONT_FILE());
  const resolved = resolveFont(text, requested);
  const fontFile = resolved.path;
  // The line's own font decides the line box and the whole-line fallback; the
  // resolver is handed on so each SPLIT unit can pick the face that draws it,
  // which is what lets a Hinglish line carry two scripts.
  const layout = layoutText(text, base.fontSize, fontFile, (unitText, fallback) =>
    unitText.trim() === '' ? fallback : resolveFont(unitText, requested).path,
  );
  const swap = substitutionNote(resolved);
  if (swap !== null) layout.warnings.push(swap);
  const evaluated = evaluateTextUnits(layout, base, animatorParams.map(animatorState));

  const refLineWidth = reference?.lineWidth ?? evaluated.lineWidth;
  const refLayout = reference?.layout ?? layout;
  const dxLine = (refLineWidth - evaluated.lineWidth) / 2;
  const dyLine = (refLayout.lineHeightPx - layout.lineHeightPx) / 2 + (layout.ascentPx - refLayout.ascentPx);

  return {
    fontFile,
    layout,
    units: evaluated.units,
    offsets: evaluated.units.map((u) => ({
      // Both SPLIT granularities are positioned by us and so need the
      // re-centring nudge; the whole-line fallback is centred by drawtext
      // itself and must not get it twice.
      x: base.x + u.x + (layout.granularity !== 'line' ? dxLine : 0),
      y: base.y + u.y + (layout.granularity !== 'line' ? dyLine : 0),
    })),
    lineWidth: evaluated.lineWidth,
    warnings: [...layout.warnings, ...evaluated.warnings],
  };
}

/** Effect params as they stand at `tInClip`, animations applied. */
function paramsAt(doc: SangamDocument, effect: Effect, tInClip: number): Effect['params'] {
  const anims = animationsForEffect(doc.animations, effect.id);
  return anims.length === 0 ? effect.params : evaluateParamsAt(effect.params, anims, tInClip);
}

/** Frame-server text layer: one instant, so every value is a constant. */
function textLayerStatic(
  doc: SangamDocument,
  textEffect: Effect,
  animators: readonly Effect[],
  tInClip: number,
): { steps: string[]; warnings: string[] } {
  const instant = textInstant(
    paramsAt(doc, textEffect, tInClip),
    animators.map((a) => paramsAt(doc, a, tInClip)),
    null,
  );
  const draws: TextUnitDraw[] = instant.units.map((unit, i) => ({
    ...fixedDraw(unit),
    x: instant.offsets[i]!.x.toFixed(3),
    y: instant.offsets[i]!.y.toFixed(3),
  }));
  return {
    steps: buildTextLayerSteps(
      textEffect,
      instant.layout,
      instant.units,
      draws,
      instant.lineWidth,
      instant.fontFile,
    ),
    warnings: instant.warnings,
  };
}

/** Samples per second used to trace animator state through an export. */
const ANIMATOR_SAMPLE_FPS = 30;
const MAX_ANIMATOR_SAMPLES = 300;

/**
 * Export text layer. A character's position/size/alpha is the RESULT of a
 * range selector sweeping across the layer, not a keyframe curve of its own,
 * so there is nothing to compile directly — it gets sampled through the clip,
 * compressed (a character is typically flat, then ramps, then flat) and
 * emitted as a piecewise-linear expression of `t`. Colour cannot be an
 * expression in drawtext and is taken at the clip midpoint.
 */
function textLayerExport(
  doc: SangamDocument,
  textEffect: Effect,
  animators: readonly Effect[],
  clipDurSeconds: number,
): { steps: string[]; warnings: string[] } {
  const animParams = animators.map((a) => a.params);
  const sampleCount = Math.min(
    MAX_ANIMATOR_SAMPLES,
    Math.max(2, Math.ceil(clipDurSeconds * ANIMATOR_SAMPLE_FPS) + 1),
  );
  const times = Array.from({ length: sampleCount }, (_, i) =>
    sampleCount === 1 ? 0 : (i * clipDurSeconds) / (sampleCount - 1),
  );

  const mid = clipDurSeconds / 2;
  const reference = (() => {
    const r = textInstant(
      paramsAt(doc, textEffect, mid),
      animators.map((a) => paramsAt(doc, a, mid)),
      null,
    );
    return { layout: r.layout, lineWidth: r.lineWidth, instant: r };
  })();

  const instants = times.map((t) =>
    textInstant(
      paramsAt(doc, textEffect, t),
      animators.map((a) => paramsAt(doc, a, t)),
      reference,
    ),
  );
  const unitCount = reference.instant.units.length;
  const warnings = new Set<string>(reference.instant.warnings);

  const series = (pick: (i: TextInstant, u: number) => number, unit: number): SeriesPoint[] =>
    times.map((t, k) => ({ t, v: pick(instants[k]!, unit) }));

  const exprOrFixed = (points: SeriesPoint[], tolerance: number, decimals: number): string =>
    seriesIsConstant(points, tolerance)
      ? points[0]!.v.toFixed(decimals)
      : linearSeriesExpr(compressSeries(points, tolerance), decimals);

  const draws: TextUnitDraw[] = [];
  for (let u = 0; u < unitCount; u++) {
    const safe = (i: TextInstant, pick: (unit: TextInstant['units'][number], off: { x: number; y: number }) => number): number => {
      const unit = i.units[u];
      const off = i.offsets[u];
      return unit === undefined || off === undefined ? 0 : pick(unit, off);
    };
    draws.push({
      x: exprOrFixed(series((i) => safe(i, (_, o) => o.x), u), 0.25, 3),
      y: exprOrFixed(series((i) => safe(i, (_, o) => o.y), u), 0.25, 3),
      fontSize: exprOrFixed(series((i) => safe(i, (unit) => unit.fontSize), u), 0.25, 3),
      alpha: exprOrFixed(series((i) => safe(i, (unit) => unit.alpha), u), 0.004, 4),
      color: reference.instant.units[u]?.color ?? '0xFFFFFF',
    });
  }

  for (const instant of instants) for (const w of instant.warnings) warnings.add(w);
  // Colour is fixed for the whole export: say so if it was asked to change.
  const colourMoves = instants.some((i) =>
    i.units.some((unit, u) => unit.color !== reference.instant.units[u]?.color),
  );
  if (colourMoves) {
    warnings.add(
      'text animator fill colour is baked at the clip midpoint: drawtext\'s fontcolor is not an ' +
        'expression of time',
    );
  }

  return {
    steps: buildTextLayerSteps(
      textEffect,
      reference.instant.layout,
      reference.instant.units,
      draws,
      reference.lineWidth,
      reference.instant.fontFile,
    ),
    warnings: [...warnings],
  };
}

/**
 * sendcmd script driving one clip's animated params over its lifetime.
 * Timestamps are clip-relative (the script is inserted after
 * setpts=PTS-STARTPTS), sampled at the sequence frame rate and de-duplicated:
 * a run of identical formatted values collapses to one line, so held
 * segments cost nothing and long clips stay small.
 */
export function buildSendcmdScript(
  commands: ReadonlyArray<{ target: string; option: string; format: (v: number) => string; keyframes: readonly Keyframe[] }>,
  clipDurSeconds: number,
  fps: number,
): string {
  const lines: string[] = [];
  const frames = Math.max(1, Math.ceil(clipDurSeconds * fps));
  for (const cmd of commands) {
    let last: string | null = null;
    for (let i = 0; i < frames; i++) {
      const t = i / fps;
      const value = cmd.format(evaluateKeyframes(cmd.keyframes, t));
      if (value === last) continue;
      last = value;
      lines.push(`${t.toFixed(6)} ${cmd.target} ${cmd.option} ${value};`);
    }
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Compile a keyframe curve into an ffmpeg expression over `t` (SEQUENCE
 * seconds), used for overlay x/y where the option is evaluated per frame.
 * Keyframes are clip-relative, so `startOffset` is the clip's timeline start.
 *
 * Linear and hold segments map directly; eased segments are subdivided into
 * EASE_STEPS linear pieces (the curve is smooth, so this is visually exact
 * and keeps the expression bounded instead of unrolling per frame).
 */
const EASE_STEPS = 8;

export function keyframeExpr(keyframes: readonly Keyframe[], startOffset: number): string {
  if (keyframes.length === 0) return '0';
  const pts: Array<{ t: number; v: number }> = [];
  const first = keyframes[0]!;
  pts.push({ t: toSeconds(first.t) + startOffset, v: first.value });
  for (let i = 0; i < keyframes.length - 1; i++) {
    const a = keyframes[i]!;
    const b = keyframes[i + 1]!;
    const ta = toSeconds(a.t) + startOffset;
    const tb = toSeconds(b.t) + startOffset;
    if (a.ease === 'hold') {
      pts.push({ t: tb, v: a.value });
      pts.push({ t: tb, v: b.value });
      continue;
    }
    if (a.ease === 'linear') {
      pts.push({ t: tb, v: b.value });
      continue;
    }
    for (let k = 1; k <= EASE_STEPS; k++) {
      const p = k / EASE_STEPS;
      const eased = applyEase(p, a.ease, a.bezier);
      pts.push({ t: ta + (tb - ta) * p, v: a.value + (b.value - a.value) * eased });
    }
  }

  // Nested if(): before the first point hold v0, then piecewise-linear.
  let expr = pts[pts.length - 1]!.v.toFixed(4);
  for (let i = pts.length - 1; i > 0; i--) {
    const p0 = pts[i - 1]!;
    const p1 = pts[i]!;
    const span = p1.t - p0.t;
    const seg =
      span <= 1e-9
        ? p1.v.toFixed(4)
        : `${p0.v.toFixed(4)}+${(p1.v - p0.v).toFixed(4)}*(t-${p0.t.toFixed(4)})/${span.toFixed(4)}`;
    expr = `if(lt(t\,${p1.t.toFixed(4)})\,${seg}\,${expr})`;
  }
  return `if(lt(t\,${pts[0]!.t.toFixed(4)})\,${pts[0]!.v.toFixed(4)}\,${expr})`;
}

/**
 * Position offset contributed by a clip's `transform` effect. Returns static
 * numbers for the frame server and, when `asExpr` is set, ffmpeg expressions
 * for export so animated position moves per frame.
 */
function transformOffset(
  doc: SangamDocument,
  clip: Clip,
  tInClip: number,
  asExpr = false,
): { x: string; y: string } {
  let x = '0';
  let y = '0';
  for (const fxId of clip.fx) {
    const effect = doc.effects[fxId];
    if (!effect || effect.type !== 'transform') continue;
    const anims = animationsForEffect(doc.animations, effect.id);
    for (const axis of ['x', 'y'] as const) {
      const anim = anims.find((a) => a.param === axis);
      const value =
        anim && asExpr
          ? keyframeExpr(anim.keyframes, toSeconds(clip.start))
          : anim
            ? evaluateKeyframes(anim.keyframes, tInClip).toFixed(4)
            : typeof effect.params[axis] === 'number'
              ? (effect.params[axis] as number).toFixed(4)
              : '0';
      if (axis === 'x') x = value;
      else y = value;
    }
  }
  return { x, y };
}

/** Scale to FIT inside w x h preserving aspect (letterbox happens via centered overlay). */
function fitFilter(w: number, h: number, flags: string): string {
  return `scale=${w}:${h}:force_original_aspect_ratio=decrease:flags=${flags}`;
}

/** atempo supports 0.5–2.0 per instance; chain instances for larger ratios. */
function atempoChain(speed: RationalTime): string[] {
  let factor = speed.num / speed.den;
  if (factor === 1) return [];
  const chain: string[] = [];
  while (factor > 2) {
    chain.push('atempo=2.000000');
    factor /= 2;
  }
  while (factor < 0.5) {
    chain.push('atempo=0.500000');
    factor *= 2;
  }
  chain.push(`atempo=${factor.toFixed(6)}`);
  return chain;
}

/**
 * `audio.gain` — a dB gain on a clip's sound, keyframable (Doc 01 §6's music
 * ducking). It draws nothing, so `buildEffect` ignores it; this is the whole
 * of its rendering, and it lives in the export's audio pass.
 *
 * Static: one `volume=` multiplier. Animated: the SAME `volume` filter with an
 * expression, because `volume` re-evaluates its option per frame with
 * `eval=frame`. That makes a ducked export exact rather than sendcmd-stepped —
 * `keyframeExpr` compiles the dB curve, and `pow(10\,dB/20)` turns it into the
 * linear factor the filter wants.
 *
 * The steps are inserted AFTER `asetpts=PTS-STARTPTS` and the atempo chain, so
 * `t` inside the expression is clip-relative timeline seconds — which is what
 * animation keyframe times are (see docs/engineering/animation.md).
 *
 * Several `audio.gain` effects on one clip SUM in dB, which is what stacking
 * gains means.
 *
 * `leadInSeconds` is how much extra material the chain reads BEFORE the clip's
 * own start — non-zero only inside a transition window, where both sides
 * extend half the transition into their handles. The curve is shifted by it so
 * a duck stays on the dialogue rather than sliding by half a dissolve.
 */
function audioGainSteps(
  doc: SangamDocument,
  clip: Clip,
  leadInSeconds = 0,
  baked?: string[],
): string[] {
  const steps: string[] = [];
  for (const fxId of clip.fx) {
    const effect = doc.effects[fxId];
    if (!effect || !isAudioEffect(effect.type)) continue;
    if (effect.type !== 'audio.gain') {
      /*
       * A PROCESSOR. `acompressor`, `alimiter`, `equalizer` and `pan` read
       * their options once at graph build, so an animated param on one cannot
       * ride the export — it is resolved at the clip midpoint like any other
       * non-commandable value, and SAID. `exportLane` already reports these as
       * 'baked'; this is the code that makes that true instead of quietly
       * ignoring the curve altogether, which is what it did before the
       * processors existed and would have done again.
       */
      const anims = animationsForEffect(doc.animations, effect.id);
      const resolved =
        anims.length === 0
          ? effect
          : { ...effect, params: evaluateParamsAt(effect.params, anims, toSeconds(clip.dur) / 2) };
      for (const a of anims) baked?.push(`${effect.type}.${a.param} (audio filters read their options once)`);
      steps.push(...audioEffectSteps(applyLinks(doc, resolved)));
      continue;
    }
    const anim = animationsForEffect(doc.animations, effect.id).find((a) => a.param === 'gain');
    if (anim !== undefined && anim.keyframes.length > 0) {
      steps.push(
        `volume='pow(10\\,(${keyframeExpr(anim.keyframes, leadInSeconds)})/20)':eval=frame`,
      );
      continue;
    }
    const db = typeof effect.params['gain'] === 'number' ? (effect.params['gain'] as number) : 0;
    if (db === 0) continue;
    steps.push(`volume=${(10 ** (db / 20)).toFixed(6)}`);
  }
  return steps;
}

/**
 * One-click loudness normalization on export (Doc 01 §6). Applied to the MIXED
 * programme, after everything else, because integrated loudness is a property
 * of the finished piece.
 *
 * `loudnorm` runs at 192 kHz internally and emits at that rate, so the
 * `aresample` back to the sequence rate is not optional — without it the
 * encoder is handed a stream at a rate the container was never told about.
 */
export function loudnormSteps(req: ExportRequest, sampleRate: number): string[] {
  const target = req.loudnessTargetLufs;
  if (target === undefined) return [];
  if (!Number.isFinite(target) || target > -5 || target < -40) {
    throw new RenderError(
      'render.bad_params',
      `loudnessTargetLufs must be between -40 and -5 LUFS, got ${String(target)}`,
    );
  }
  const tp = req.loudnessTruePeakDb ?? -1;
  if (!Number.isFinite(tp) || tp > 0 || tp < -9) {
    throw new RenderError('render.bad_params', `loudnessTruePeakDb must be between -9 and 0, got ${String(tp)}`);
  }
  // LRA 11 is the EBU R128 reference loudness range and the value every
  // streaming spec quotes; it is deliberately not exposed until someone asks.
  return [`loudnorm=I=${target}:TP=${tp}:LRA=11`, `aresample=${sampleRate}`];
}

function clipsByStart(doc: SangamDocument, track: Track): Clip[] {
  return track.clips
    .map((cid) => doc.clips[cid])
    .filter((c): c is Clip => c !== undefined)
    .sort((a, b) => cmp(a.start, b.start));
}

interface ClipWithMedia {
  clip: Clip;
  media: MediaItem;
}

/**
 * A maximal chain of touching (end == next.start exactly) clips on one
 * track, in start order. `transitions[i]` is the transition (if any) on the
 * cut between `clips[i]` and `clips[i + 1]`; a run may freely mix hard cuts
 * (undefined) and transitions — exportSequence below folds hard cuts into
 * the same chained stream via `concat` when a run contains any transition,
 * or keeps every clip on the pre-existing per-clip overlay path when it
 * doesn't (byte-identical to the transition-unaware exporter).
 */
interface Run {
  clips: Clip[];
  transitions: (Transition | undefined)[];
}

function groupRuns(doc: SangamDocument, track: Track, clips: Clip[]): Run[] {
  const runs: Run[] = [];
  let current: Clip[] = [];
  let transitions: (Transition | undefined)[] = [];
  for (const clip of clips) {
    if (current.length > 0) {
      const prev = current[current.length - 1]!;
      if (cmp(add(prev.start, prev.dur), clip.start) === 0) {
        transitions.push(transitionAfterClip(doc, track, prev));
        current.push(clip);
        continue;
      }
      runs.push({ clips: current, transitions });
      current = [];
      transitions = [];
    }
    current.push(clip);
  }
  if (current.length > 0) runs.push({ clips: current, transitions });
  return runs;
}

/** Half a transition's duration, in the same (timeline) units as clip.dur. */
function halfDur(tr: Transition): RationalTime {
  return { num: tr.dur.num, den: tr.dur.den * 2 };
}

/**
 * Per-segment chain for a clip inside a transition run: retime, crop, fx,
 * fit — then (unlike the plain per-clip path) pad to the exact sequence size
 * and force yuv420p, because xfade requires every input to match exactly
 * (mirrors the transition branch of renderFrame).
 */
function transitionSegmentSteps(
  doc: SangamDocument,
  clip: Clip,
  media: MediaItem,
  fps: RationalTime,
  seqW: number,
  seqH: number,
  luts: LutSink,
): string[] {
  const steps: string[] = [];
  if (media.kind !== 'image' && (clip.speed.num !== 1 || clip.speed.den !== 1)) {
    steps.push(`setpts=(PTS-STARTPTS)*${clip.speed.den}/${clip.speed.num}`);
  } else {
    steps.push('setpts=PTS-STARTPTS');
  }
  steps.push(`fps=${fps.num}/${fps.den}`);
  steps.push(...cropBeforeFit(clip.crop));
  for (const fxId of clip.fx) {
    const effect = doc.effects[fxId];
    if (effect) steps.push(...luts.steps(effect, clip.id));
  }
  steps.push(fitFilter(seqW, seqH, 'bicubic'));
  // A revealing crop cuts alpha out of the layer; xfade needs yuv420p, so
  // what shows through inside a transition window is black rather than the
  // layer below (documented in docs/engineering/rendering.md).
  steps.push(...cropAfterFit(clip.crop));
  steps.push(`pad=${seqW}:${seqH}:(ow-iw)/2:(oh-ih)/2:black`);
  steps.push('format=yuv420p');
  return steps;
}

/** Visible clips at time t, bottom-up. Muted (and un-soloed) tracks are hidden. */
function activeVideoClipsAt(doc: SangamDocument, seq: Sequence, at: RationalTime): ClipWithMedia[] {
  const active: ClipWithMedia[] = [];
  for (const track of videoTracksBottomUp(seq)) {
    if (!trackVisible(seq, track)) continue;
    const clip = clipAt(doc, track, at);
    if (!clip) continue;
    const media = doc.media[clip.media];
    // Audio media has no picture to composite, and neither does the sound half
    // of a split A/V pair (clip.streams === 'audio').
    if (!media || !clipHasPicture(clip, media)) continue;
    active.push({ clip, media });
  }
  return active;
}

/** Container from the outputPath extension when req.format is absent. */
function inferFormat(outputPath: string, format?: string): 'mp4' | 'mov' | 'mkv' | 'webm' {
  if (format === 'mp4' || format === 'mov' || format === 'mkv' || format === 'webm') return format;
  const ext = extname(outputPath).replace(/^\./, '').toLowerCase();
  if (ext === 'mov' || ext === 'mkv' || ext === 'webm') return ext;
  return 'mp4';
}

/**
 * Encoding arguments (video codec + rate control + audio + container flags)
 * for an export. Pure and exported for tests: same request, same argv.
 * Throws on impossible combinations (webm without vp9 and vice versa) rather
 * than letting ffmpeg fail with a cryptic mux error.
 */
/** ProRes profile numbers, as `prores_ks -profile:v` wants them. */
const PRORES_PROFILE_N: Record<NonNullable<ExportRequest['proresProfile']>, number> = {
  proxy: 0, lt: 1, standard: 2, hq: 3, '4444': 4, '4444xq': 5,
};

/** The two ProRes flavours with an alpha plane. Everything else is 4:2:2. */
const PRORES_ALPHA_PROFILES = new Set(['4444', '4444xq']);

/** Encoders that can carry transparency, and the container each one needs. */
const ALPHA_ENCODERS = 'prores (profile 4444 or 4444xq), qtrle, vp9';

/**
 * The pixel format the whole graph ends in.
 *
 * ONE source of truth, deliberately: it is applied as the last filter rather
 * than as `-pix_fmt`, because a filter chain ending in `yuv420p` followed by
 * an encoder asked for `yuva444p10le` converts twice and throws the alpha away
 * in between — the file then has an alpha plane and nothing in it.
 */
/**
 * Write the generated log-decode LUTs a colour plan asked for and substitute
 * their paths into the filter strings.
 *
 * The plan emits a PLACEHOLDER rather than a path because it is pure — it does
 * not know where the render's scratch directory is, and a plan that wrote
 * files as a side effect of being consulted could not be unit-tested. This is
 * the one place that turns placeholders into files, and both render paths call
 * it.
 */
async function materializeLogLuts(
  filters: string[],
  curves: readonly string[],
  dir: string,
): Promise<void> {
  for (const curve of curves) {
    const path = join(dir, `log-${curve}.cube`);
    await writeFile(path, logLutCube(curve), 'utf8');
    const token = `__SANGAM_LOG_${curve}__`;
    for (let i = 0; i < filters.length; i++) {
      filters[i] = filters[i]!.split(token).join(filterPath(path));
    }
  }
}

export function outputPixFmt(
  encoder: ExportEncoder,
  opts: { alpha?: boolean; proresProfile?: ProResProfile; dnxhrProfile?: DnxhrProfile },
): string {
  const alpha = opts.alpha === true;
  switch (encoder) {
    case 'prores': {
      const profile = opts.proresProfile ?? (alpha ? '4444' : 'hq');
      if (PRORES_ALPHA_PROFILES.has(profile)) return alpha ? 'yuva444p10le' : 'yuv444p10le';
      return 'yuv422p10le';
    }
    case 'dnxhr': {
      const profile = opts.dnxhrProfile ?? 'hq';
      if (profile === '444') return 'yuv444p10le';
      if (profile === 'hqx') return 'yuv422p10le';
      return 'yuv422p';
    }
    case 'qtrle':
      // Lossless RGB. `argb` is what qtrle writes for the alpha case; rgb24
      // otherwise, because a file with a constant-255 alpha plane is bytes
      // nobody asked for.
      return alpha ? 'argb' : 'rgb24';
    case 'vp9':
      return alpha ? 'yuva420p' : 'yuv420p';
    default:
      return 'yuv420p';
  }
}

export function buildEncodeArgs(
  req: Pick<
    ExportRequest,
    | 'outputPath'
    | 'crf'
    | 'videoBitrateKbps'
    | 'encoder'
    | 'format'
    | 'audioBitrateKbps'
    | 'audioSampleRate'
    | 'audioChannels'
    | 'alpha'
    | 'proresProfile'
    | 'dnxhrProfile'
    | 'startTimecode'
  >,
  sequenceSampleRate: number,
): string[] {
  const format = inferFormat(req.outputPath, req.format);
  const encoder = req.encoder ?? (format === 'webm' ? 'vp9' : 'x264');
  if (format === 'webm' && encoder !== 'vp9') {
    throw new Error(`webm requires the vp9 encoder, got "${encoder}" — pick mp4/mov/mkv or vp9`);
  }
  if (encoder === 'vp9' && format !== 'webm' && format !== 'mkv') {
    throw new Error(`vp9 needs a webm or mkv container, got "${format}"`);
  }
  // Mastering codecs are a QuickTime thing. Matroska carries them too and is
  // allowed; mp4 does not, and an mp4 with ProRes inside is a file half the
  // world cannot open even where the muxer accepts it.
  if ((encoder === 'prores' || encoder === 'dnxhr' || encoder === 'qtrle') &&
      format !== 'mov' && format !== 'mkv') {
    throw new Error(
      `${encoder} needs a mov (or mkv) container, got "${format}" — mastering codecs do not ` +
        'belong in mp4',
    );
  }

  // ALPHA, refused loudly rather than written wrong. An export that claims
  // transparency and arrives opaque is discovered by the person you sent it
  // to, in someone else's application.
  if (req.alpha === true) {
    const proresProfile = req.proresProfile ?? '4444';
    if (encoder === 'prores' && !PRORES_ALPHA_PROFILES.has(proresProfile)) {
      throw new Error(
        `ProRes "${proresProfile}" is 4:2:2 and has no alpha plane — use 4444 or 4444xq`,
      );
    }
    if (encoder !== 'prores' && encoder !== 'qtrle' && encoder !== 'vp9') {
      throw new Error(`"${encoder}" cannot carry alpha — use one of: ${ALPHA_ENCODERS}`);
    }
    if (encoder === 'vp9' && format !== 'webm' && format !== 'mkv') {
      throw new Error(`vp9 alpha needs a webm container, got "${format}"`);
    }
  }

  const crf = req.crf ?? 20;
  const kbps = req.videoBitrateKbps;
  const args: string[] = [];

  switch (encoder) {
    case 'x264':
      args.push('-c:v', 'libx264', '-preset', 'veryfast');
      if (kbps !== undefined) {
        // VBR with a 1.5x ceiling — the Premiere "Target/Maximum bitrate" feel.
        args.push('-b:v', `${kbps}k`, '-maxrate', `${Math.round(kbps * 1.5)}k`, '-bufsize', `${kbps * 2}k`);
      } else {
        args.push('-crf', String(crf));
      }
      break;
    case 'h264_nvenc':
    case 'hevc_nvenc':
      args.push('-c:v', encoder, '-preset', 'p5');
      if (kbps !== undefined) {
        args.push('-rc', 'vbr', '-b:v', `${kbps}k`, '-maxrate', `${Math.round(kbps * 1.5)}k`);
      } else {
        // NVENC's constant-quality mode; -b:v 0 releases the bitrate cap.
        args.push('-rc', 'vbr', '-cq', String(crf), '-b:v', '0');
      }
      if (encoder === 'hevc_nvenc' && (format === 'mp4' || format === 'mov')) {
        // hvc1 (not hev1) is what QuickTime/Apple players require.
        args.push('-tag:v', 'hvc1');
      }
      break;
    case 'vp9':
      args.push('-c:v', 'libvpx-vp9', '-row-mt', '1');
      if (kbps !== undefined) {
        args.push('-b:v', `${kbps}k`);
      } else {
        args.push('-crf', String(crf), '-b:v', '0');
      }
      break;
    case 'prores': {
      // `prores_ks` rather than `prores`/`prores_aw`: it is the one that
      // implements 4444 and the alpha plane. `-vendor apl0` makes Final Cut
      // and Resolve treat the file as Apple's own rather than "some ProRes".
      const profile = req.proresProfile ?? (req.alpha === true ? '4444' : 'hq');
      args.push('-c:v', 'prores_ks', '-profile:v', String(PRORES_PROFILE_N[profile]), '-vendor', 'apl0');
      if (req.alpha === true) args.push('-alpha_bits', '16');
      // No crf and no bitrate: ProRes rate control IS the profile. Passing
      // either would be accepted and ignored, which is worse than absent.
      break;
    }
    case 'dnxhr':
      args.push('-c:v', 'dnxhd', '-profile:v', `dnxhr_${req.dnxhrProfile ?? 'hq'}`);
      break;
    case 'qtrle':
      // Lossless, so there is nothing to tune. The size is the price.
      args.push('-c:v', 'qtrle');
      break;
  }

  if (format === 'mp4' || format === 'mov') {
    args.push('-movflags', '+faststart');
  }

  /*
   * The sequence's start timecode, written into the file.
   *
   * This is what makes a master a hand-off rather than a video: a colourist,
   * a broadcaster and anybody reading a client's notes are all working in
   * timecode, and a file that starts at 00:00:00:00 when the timeline starts
   * at 01:00:00:00 puts every note an hour out.
   *
   * ffmpeg wants the drop-frame form with `;`, which is the same convention
   * the document uses, so the string passes through unchanged.
   */
  if (req.startTimecode !== undefined && req.startTimecode !== '') {
    args.push('-timecode', req.startTimecode);
  }

  /*
   * Audio: Opus in webm, PCM alongside a mastering codec, AAC everywhere else.
   *
   * A ProRes master with AAC audio is a contradiction — the whole point of the
   * file is that nothing in it has been thrown away, and a lossy 192k mix
   * inside it is the one thing that has. 24-bit, because that is what the
   * next application in the chain expects to be handed.
   */
  const mastering = encoder === 'prores' || encoder === 'dnxhr' || encoder === 'qtrle';
  const audioRate = format === 'webm' ? 48000 : (req.audioSampleRate ?? sequenceSampleRate);
  args.push('-c:a', format === 'webm' ? 'libopus' : mastering ? 'pcm_s24le' : 'aac');
  if (!mastering || format === 'webm') args.push('-b:a', `${req.audioBitrateKbps ?? 192}k`);
  args.push('-ar', String(audioRate));
  if (req.audioChannels === 1) args.push('-ac', '1');

  // mkv/webm need an explicit muxer when the outputPath extension disagrees.
  args.push('-f', format === 'mkv' ? 'matroska' : format);
  return args;
}

function srtPathFor(outputPath: string, cap: CaptionTrack, multiple: boolean): string {
  const ext = extname(outputPath);
  const base = ext ? outputPath.slice(0, -ext.length) : outputPath;
  return multiple ? `${base}.${cap.id}.srt` : `${base}.srt`;
}

/* ------------------------------------------------------------------------ */
/* Rust fast path: routing, tracing, and the shape-raster store              */
/* ------------------------------------------------------------------------ */

/**
 * Why the fast path did or did not serve the last frames. Exported so a test
 * can prove routing actually HAPPENS rather than silently falling back every
 * time — the failure mode of a fallback-by-default design is that it looks
 * exactly like success from the outside, since both paths return a picture.
 *
 * `SANGAM_RUST_FRAMES_LOG=1` prints the same decisions to stderr, which is how
 * you watch a real scrub choose paths without attaching a debugger.
 */
export interface RustPathTrace {
  served: number;
  declined: number;
  /** Decline reason → count, e.g. `{ 'effect color.wheels not rendered': 3 }`. */
  reasons: Record<string, number>;
  /** The most recent decision, for a single-frame assertion. */
  last: { served: boolean; reason?: string; layers?: number } | null;
}

const RUST_TRACE: RustPathTrace = { served: 0, declined: 0, reasons: {}, last: null };

export function rustPathTrace(): RustPathTrace {
  return { ...RUST_TRACE, reasons: { ...RUST_TRACE.reasons }, last: RUST_TRACE.last };
}

export function resetRustPathTrace(): void {
  RUST_TRACE.served = 0;
  RUST_TRACE.declined = 0;
  RUST_TRACE.reasons = {};
  RUST_TRACE.last = null;
}

function traceLog(line: string): void {
  if (process.env['SANGAM_RUST_FRAMES_LOG'] === '1') process.stderr.write(`sangam: ${line}\n`);
}

/** Record a decline and return null — the shape every bail in tryRustFrame has. */
function declineRust(reason: string): null {
  RUST_TRACE.declined++;
  RUST_TRACE.reasons[reason] = (RUST_TRACE.reasons[reason] ?? 0) + 1;
  RUST_TRACE.last = { served: false, reason };
  traceLog(`rust frame declined — ${reason}`);
  return null;
}

function traceServed(layers: number): void {
  RUST_TRACE.served++;
  RUST_TRACE.last = { served: true, layers };
  traceLog(`rust frame served (${layers} layer${layers === 1 ? '' : 's'})`);
}

/**
 * Shape-layer rasters for the Rust compositor.
 *
 * The ffmpeg path writes a shape's raster into the per-render scratch
 * directory it is about to delete, which is right for a process that is
 * spawned once and dies. The Rust service is the opposite: it lives across
 * frames and caches stills by path + mtime + size, so a scrub over a static
 * shape should re-read NOTHING. That only works if the same shape lands on the
 * same path every frame — hence one process-lifetime directory keyed by the
 * raster's own parameters, not a fresh mkdtemp per frame.
 *
 * The key is a hash of the rasterizer input, so an animated size or colour
 * (which re-rasterizes anyway) gets its own file and the cache stays honest.
 * Bounded, because a keyframed shape mints a new raster per frame.
 */
const SHAPE_DIR_CAP = 64;
let shapeDir: string | null = null;
const shapeFiles = new Map<string, string>();

function shapeScratchDir(): string {
  if (shapeDir !== null) return shapeDir;
  const dir = mkdtempSync(join(tmpdir(), 'sangam-rust-shapes-'));
  process.once('exit', () => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort: a leftover temp dir is the OS's problem, not a crash
    }
  });
  shapeDir = dir;
  return dir;
}

/**
 * Write (once) the PNG for these raster params and return its path.
 *
 * Written to a unique name and RENAMED into place: two concurrent renders of
 * the same shape would otherwise race, and the loser could hand the service a
 * half-written PNG. Rename is atomic within a directory, and skipping the
 * write when the file already exists keeps the mtime — and therefore the
 * service-side cache entry — stable.
 */
async function shapeRasterFile(params: ShapeRasterParams): Promise<string> {
  const key = createHash('sha1').update(JSON.stringify(params)).digest('hex').slice(0, 16);
  const cached = shapeFiles.get(key);
  if (cached !== undefined && existsSync(cached)) {
    // Refresh LRU order, or a shape held on screen for a whole scrub could be
    // evicted by the keyframed ones passing through beside it.
    shapeFiles.delete(key);
    shapeFiles.set(key, cached);
    return cached;
  }

  const dir = shapeScratchDir();
  const path = join(dir, `shape_${key}.png`);
  if (!existsSync(path)) {
    const raster = rasterizeShape(params);
    const tmpPath = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    await writeFile(tmpPath, encodePngRgba(raster.rgba, raster.width, raster.height));
    await rename(tmpPath, path);
  }
  shapeFiles.set(key, path);
  if (shapeFiles.size > SHAPE_DIR_CAP) {
    const oldest = shapeFiles.keys().next();
    if (!oldest.done) {
      const stale = shapeFiles.get(oldest.value)!;
      shapeFiles.delete(oldest.value);
      await rm(stale, { force: true });
    }
  }
  return path;
}

export class FfmpegRenderer implements Renderer {
  /**
   * A SHAPE clip as a still layer for the Rust compositor.
   *
   * The two paths agree here without reconciling anything, and it is worth
   * being precise about why. On the ffmpeg path a shape clip is a transparent
   * canvas the size of the SEQUENCE; `shape.basic` overlays the raster onto it
   * at `(W-w)/2 + x`, rotated about its own centre; the fit scale is then an
   * identity (canvas already at sequence size) and the composite is scaled to
   * the output at the very end. So in sequence pixels the shape sits at
   * centre + (x, y) at its authored size — which is exactly a `fit: "none"`
   * layer placed by `transform`, with everything multiplied by out ÷ seq.
   *
   * That is also why this does NOT depend on the transform-order divergence
   * (engine-rs/README.md, "Two divergences"): the divergence is about the
   * `transform` EFFECT interacting with the fit scale, and a shape clip has no
   * meaningful fit. A clip carrying a real `transform` effect falls back on
   * the ordinary capabilities check, because `transform` is not an effect the
   * service renders.
   *
   * Anything beyond one plain `shape.basic` falls back, deliberately: a second
   * effect would have to be ordered against the raster (the ffmpeg chain
   * composites the shape onto the canvas mid-chain, the service applies
   * effects to the layer's own pixels), and a crop would cut the raster here
   * but the whole canvas there.
   */
  private async rustShapeLayer(
    doc: SangamDocument,
    clip: Clip,
    caps: RustCapabilities,
    maskScale: number,
    tInClip: number,
  ): Promise<ComposeLayer | null> {
    if (!caps.layerKinds.includes('still') || !caps.fit.includes('none')) {
      return declineRust('service composites video layers only');
    }
    if (!caps.stillFormats.includes('png')) return declineRust('service reads no PNG stills');
    if (clip.crop !== undefined) return declineRust('crop on a shape clip');

    const fx = clipEffects(doc, clip);
    if (fx.length !== 1 || fx[0]!.type !== 'shape.basic') {
      return declineRust('shape clip carries more than a single shape.basic');
    }
    const effect = effectAt(doc, fx[0]!, tInClip);
    const path = await shapeRasterFile(shapeRasterParams(effect));
    return {
      path,
      // A still has no time axis; the service ignores this (README §Layer
      // additions). Sent anyway so every layer on the wire has one shape.
      at: 0,
      kind: 'still',
      fit: 'none',
      transform: {
        x: pnum(effect.params, 'x', 0) * maskScale,
        y: pnum(effect.params, 'y', 0) * maskScale,
        // `fit: "none"` keeps the raster's authored pixel size, which is in
        // SEQUENCE pixels — so rendering smaller needs the same out ÷ seq
        // factor the crop radius and feather get.
        scale: 100 * maskScale,
        rotation: pnum(effect.params, 'rotation', 0),
        opacity: Math.min(100, Math.max(0, pnum(effect.params, 'opacity', 100))),
      },
    };
  }

  /**
   * Rust frame-service fast path: a composed frame when the service reports it
   * renders every element visible at req.at, null otherwise (ffmpeg remains
   * the fallback and the correctness reference).
   *
   * ROUTING IS ON THE SERVICE'S OWN ANSWER, not on a list written here. The
   * `capabilities` handshake is asked once per process and every decision
   * below reads it, so a binary built from a different commit than this file
   * cannot be sent something it silently ignores. Where a check still has to
   * be local — captions, transitions, masks, blends — it is because the
   * feature has no capability flag at all, which means "no" by construction.
   *
   * A REFUSAL FROM THE SERVICE IS A DESIGNED ANSWER, not an error: params are
   * sent through unfiltered precisely so that an unknown one comes back as a
   * refusal and this frame goes to ffmpeg. Filtering them here to "what it
   * probably supports" is how a wrong picture gets rendered quickly.
   */
  private async tryRustFrame(
    doc: SangamDocument,
    seq: Sequence,
    req: FrameRequest,
    outW: number,
    outH: number,
  ): Promise<FrameResult | null> {
    // Off by default and not traced: "the fast path is disabled" is not a
    // decision about a document, and counting it would drown the trace.
    if (process.env['SANGAM_RUST_FRAMES'] !== '1') return null;
    const service = sharedRustFrames();
    // Traced, unlike the switch above: the switch being off is a choice, but
    // the switch being ON with no binary is a surprise, and it used to be a
    // silent one. On Windows it was silent AND permanent, because the path
    // being looked for had no `.exe` on it.
    if (!service.available()) return declineRust(`no service binary at ${service.binary}`);

    const caps = await service.capabilities();
    if (caps === null) return declineRust('service did not answer capabilities');
    if (!caps.requests.includes('compose')) return declineRust('service has no compose request');

    const wantCaptions = req.includeCaptions !== false;
    if (wantCaptions && seq.captionTracks.some((t) => t.items.length > 0)) {
      return declineRust('caption burn-in (libass)');
    }

    const { width: seqW } = seq.settings;
    // Crop radius/feather are authored in sequence pixels; this compose
    // renders directly at the output size, so scale them accordingly.
    const maskScale = outW / seqW;
    const layers: ComposeLayer[] = [];
    for (const track of videoTracksBottomUp(seq)) {
      if (!trackVisible(seq, track)) continue;
      if (transitionAt(doc, track, req.at)) return declineRust('transition window');
      const clip = clipAt(doc, track, req.at);
      if (!clip) continue;
      const media = doc.media[clip.media];
      if (!media) continue;
      // No picture here: audio media, or the sound half of a split A/V pair.
      if (!clipHasPicture(clip, media)) continue;

      // Shape masks are their own alpha machinery (maskSteps) and are not
      // ported. There is no capability flag for them because the service has
      // no notion of them at all — sending one would be ignored, which is the
      // exact silent-wrong-picture case the handshake exists to prevent.
      if (clip.mask !== undefined) return declineRust('shape mask on a clip');
      // Likewise blend modes: the service DOES implement ten of them, but the
      // graph here pads and gates differently, and nothing measures the pair
      // yet. Coverage is cheap to add later; a mode that reads inverted is not
      // cheap to notice.
      if (clip.blend !== undefined && clip.blend !== 'normal') {
        return declineRust(`blend mode ${clip.blend}`);
      }
      // The service crops BEFORE the fit (zoom-to-fill) and says so with
      // cropReveal:false. A default revealing crop therefore falls back.
      if (clip.crop && clip.crop.zoom !== true && cropCutsEdges(clip.crop) && !caps.cropReveal) {
        return declineRust('revealing crop (crop.zoom !== true)');
      }

      // Keyframes are clip-relative, so animation survives moves and trims —
      // the same instant the ffmpeg chain resolves its params at.
      const tInClip = toSeconds(req.at) - toSeconds(clip.start);

      if (media.kind === 'shape') {
        const layer = await this.rustShapeLayer(doc, clip, caps, maskScale, tInClip);
        if (layer === null) return null; // rustShapeLayer already traced why
        layers.push(layer);
        continue;
      }
      if (media.kind !== 'video') {
        // Text layers (glyph layout), adjustment layers (they grade the
        // composite BELOW them, not themselves), nests and image stills.
        return declineRust(`${media.kind} media`);
      }

      const effects: ComposeEffect[] = [];
      for (const fxId of clip.fx) {
        const effect = doc.effects[fxId];
        if (effect === undefined) continue; // dangling id: clipEffects skips these too
        if (!caps.effects.includes(effect.type)) {
          return declineRust(`effect ${effect.type} not rendered by the service`);
        }
        // effectAt resolves animated params to this instant, so the wire
        // carries plain numbers and the service needs no notion of time.
        const at = effectAt(doc, effect, tInClip);
        effects.push({ type: at.type, params: at.params });
      }

      const path = req.quality === 'draft' && media.proxy ? media.proxy : media.path;
      const layer: ComposeLayer = { path, at: toSeconds(sourceTimeAt(clip, req.at)) };
      if (clip.crop) {
        layer.crop = {
          left: clip.crop.left,
          top: clip.crop.top,
          right: clip.crop.right,
          bottom: clip.crop.bottom,
          radius: clip.crop.radius * maskScale,
          feather: (clip.crop.feather ?? 0) * maskScale,
        };
      }
      if (effects.length > 0) layer.effects = effects;
      layers.push(layer);
    }
    if (layers.length === 0) return declineRust('nothing visible at this time');

    try {
      const composed = await service.compose({ width: outW, height: outH, layers });
      traceServed(layers.length);
      return {
        png: encodePngRgb24(composed.rgb, composed.width, composed.height),
        widthPx: composed.width,
        heightPx: composed.height,
        atSeconds: toSeconds(req.at),
      };
    } catch (err) {
      // A refusal is the designed answer for a composition this build cannot
      // render exactly (an unknown effect param is the common case); a crash
      // or a protocol mismatch lands here too. Either way ffmpeg takes over.
      return declineRust(`service refused: ${(err as Error).message.split('\n')[0] ?? 'unknown'}`);
    }
  }

  async renderFrame(doc: SangamDocument, req: FrameRequest): Promise<FrameResult> {
    assertRationalTime(req.at, 'renderFrame: req.at');
    const seq = sequenceOrActive(doc, req.sequence);
    const { width: seqW, height: seqH, fps } = seq.settings;
    // Never upscale beyond the sequence size.
    const outW = Math.min(req.width ?? 1280, seqW);
    const outH = Math.max(1, Math.round((outW * seqH) / seqW));
    const flags = req.quality === 'draft' ? 'fast_bilinear' : 'bicubic';

    // Rust fast path (milestone 3, SANGAM_RUST_FRAMES=1): the persistent
    // decoder+compositor service serves video layers, rounded/zoom crops,
    // color.basic + color.lut grades and shape-layer rasters several times
    // faster than an ffmpeg spawn. What it cannot express — and it says so
    // itself, through the capabilities handshake — falls back here.
    // docs/engineering/rust-path.md is the routing table.
    const rust = await this.tryRustFrame(doc, seq, req, outW, outH);
    if (rust !== null) return rust;

    const tmp = await mkdtemp(join(tmpdir(), 'sangam-frame-'));
    const luts = new LutSink(tmp, fps.num / fps.den);
    // Same plan the export builds, from the same declarations — see the
    // output-transform note near the end of this method.
    const colorPlan = planColor(doc, seq, await probeColorCaps());
    try {
      const args: string[] = [
        '-f',
        'lavfi',
        '-i',
        `color=c=black:s=${seqW}x${seqH}:r=${fps.num}/${fps.den}`,
      ];
      const filters: string[] = [];
      let cur = '0:v';
      let inputIndex = 1;
      let adjLabelIdx = 0;

      /** Per-clip chain up to (not including) placement: rebase, crop, fx. */
      const clipSteps = (clip: (typeof doc.clips)[string]): string[] => {
        const steps: string[] = ['setpts=PTS-STARTPTS'];
        // COLOUR: this source into the working space, before any effect. Empty
        // for a project that declares nothing (the identity rule).
        steps.push(...colorPlan.sourceSteps(doc.media[clip.media]));
        steps.push(...cropBeforeFit(clip.crop));
        // Keyframes are clip-relative, so animation survives moves and trims.
        const tInClip = toSeconds(req.at) - toSeconds(clip.start);
        const animators = clipEffects(doc, clip).filter((e) => e.type === 'text.animator');
        for (const fxId of clip.fx) {
          const effect = doc.effects[fxId];
          if (!effect) continue;
          // Animators are drawn WITH the text.basic they modify, not on their own.
          if (effect.type === 'text.animator') continue;
          // `transform` is emitted AFTER the fit — see transformSteps().
          if (effect.type === 'transform') continue;
          // …and so are layer styles, for a different reason — see styleSteps().
          if (effectStage(effect.type) === 'post_geometry') continue;
          if (effect.type === 'text.basic' && animators.length > 0) {
            steps.push(...textLayerStatic(doc, effect, animators, tInClip).steps);
            continue;
          }
          steps.push(
            ...luts.steps(effectAt(doc, effect, tInClip), clip.id, burnInOpts(doc, seq, clip, effect, req.at)),
          );
        }
        return steps;
      };

      /**
       * Effects that run AFTER the fit, crop and mask, and before the
       * transform: After Effects' layer styles.
       *
       * A drop shadow is the case that forces this. At clip stage it sees a
       * full-frame opaque picture — no silhouette to cast — and the rounded
       * crop that WOULD give it one has not happened yet, so the effect
       * rendered nothing and the crop then threw the nothing away. Placed
       * here it sees exactly what the layer looks like, and because it is
       * still before the transform, the shadow scales and rotates with the
       * layer rather than sliding around underneath it.
       */
      const styleSteps = (clip: (typeof doc.clips)[string]): string[] => {
        const out: string[] = [];
        const tInClip = toSeconds(req.at) - toSeconds(clip.start);
        for (const fxId of clip.fx) {
          const effect = doc.effects[fxId];
          if (!effect || effectStage(effect.type) !== 'post_geometry') continue;
          out.push(...luts.steps(effectAt(doc, effect, tInClip), clip.id));
        }
        return out;
      };

      /**
       * The `transform` effect's filters, which must run AFTER the fit.
       *
       * THE BUG THIS FIXES. These used to sit in `clipSteps` with every other
       * effect, so the chain read
       *
       *   …, scale=iw*f:ih*f, rotate=θ, fit(seqW, seqH), …
       *
       * and `fitFilter` is `force_original_aspect_ratio=decrease`, which
       * rescales whatever it is handed to touch the sequence box. It therefore
       * UNDID the scale completely and corrupted the rotation. Measured on a
       * 320×180 sequence with a full-frame layer, counting the run of layer
       * pixels across the middle row: 320 at every scale from 25% to 200%
       * (scale was entirely dead), and 232 at 15° / 130 at 45° — the rotation
       * turned the layer and then the fit shrank its grown bounding box, so a
       * rotated layer got SMALLER instead of just turning.
       *
       * Only `x`/`y` (which ride the compositing overlay, not this chain) and
       * `opacity` (`colorchannelmixer`, which does not change dimensions)
       * survived. The test that claimed to cover this passed vacuously.
       *
       * Running after the fit also matches After Effects, where the layer
       * transform applies after the effect stack — which is exactly why AE
       * ships a separate Transform EFFECT as the ordering escape hatch.
       */
      const transformSteps = (clip: (typeof doc.clips)[string]): string[] => {
        const tInClip = toSeconds(req.at) - toSeconds(clip.start);
        const steps: string[] = [];
        for (const fxId of clip.fx) {
          const effect = doc.effects[fxId];
          if (!effect || effect.type !== 'transform') continue;
          steps.push(...luts.steps(effectAt(doc, effect, tInClip), clip.id));
        }
        return steps;
      };

      /**
       * Restore the sequence canvas after a transform changed the layer's
       * size. Grow-then-crop rather than a plain `pad`, because `pad` to a
       * SMALLER size is an ffmpeg error and a scale above 100% makes the layer
       * bigger than the sequence — the same pattern the blend path uses.
       */
      const padToSequence = (): string =>
        `pad=w=max(iw\\,${seqW}):h=max(ih\\,${seqH}):x=(ow-iw)/2:y=(oh-ih)/2:color=black@0,` +
        `crop=${seqW}:${seqH}:(iw-ow)/2:(ih-oh)/2`;

      /**
       * A NEST in the frame server: render one frame of the inner sequence at
       * the source time this clip is reading, write it beside the LUTs, and
       * feed it in as a still. That is one extra ffmpeg process per nest per
       * frame — the honest cost of the CLI path, and the reason MAX_NEST_DEPTH
       * exists (see formats/src/sequences.ts).
       *
       * A still is exactly right here even inside a transition window: the
       * frame server composes one instant, and `nestAt` is the instant we want
       * the inner picture from, whatever xfade does with the blend factor.
       */
      const nestFrame = async (clip: Clip, nested: string, nestAt: RationalTime): Promise<string> => {
        const inner = doc.sequences[nested];
        if (!inner) {
          throw new RenderError('render.bad_params', `nested sequence ${nested} does not exist`);
        }
        const sourceAt = sourceTimeAt(clip, nestAt);
        const path = join(tmp, `nest-${clip.id}-${sourceAt.num}_${sourceAt.den}.png`);
        // A MULTICAM clip is a nest with all but one angle hidden. The view is
        // built per clip, so two clips of the same group showing different
        // cameras each render their own.
        const frame = await this.renderFrame(multicamView(doc, clip), {
          at: sourceAt.num < 0 ? rt(0, 1) : sourceAt,
          sequence: inner.id,
          width: inner.settings.width,
          ...(req.quality !== undefined ? { quality: req.quality } : {}),
        });
        await writeFile(path, frame.png);
        return path;
      };

      /**
       * Media whose file was missing when this frame was built.
       *
       * Collected rather than thrown, so one bad path does not cost the whole
       * render — and reported, so nobody has to notice a red card to learn
       * that a shot is gone.
       */
      const offlineSeen = new Set<string>();

      const addClipInput = async (
        clip: (typeof doc.clips)[string],
        media: MediaItem,
        at: RationalTime,
        nestAt: RationalTime = at,
      ): Promise<number> => {
        const nested = nestedSequenceOfMedia(media);
        if (nested !== undefined) {
          args.push('-i', await nestFrame(clip, nested, nestAt));
          return inputIndex++;
        }
        if (media.kind === 'text' || media.kind === 'shape' || media.kind === 'solid') {
          // A title, shape or solid has no source: draw onto a canvas the size
          // of the sequence, which the clip's text.basic / shape.basic /
          // solid.basic effect then paints.
          // A SOLID's canvas is OPAQUE and a title's or shape's is
          // transparent, and the difference is load-bearing. `drawbox` writes
          // the colour planes and leaves the ALPHA plane exactly as it found
          // it — measured: filling a transparent canvas gives RGBA
          // (34, 68, 255, 0), a perfectly correct blue that composites to
          // nothing. Starting opaque makes the fill visible, and solid.basic
          // then dials the layer back with colorchannelmixer — the same idiom
          // `transform`'s opacity uses.
          args.push(
            '-f', 'lavfi', '-i',
            `color=c=black@${media.kind === 'solid' ? 1 : 0}:s=${seqW}x${seqH}:r=${fps.num}/${fps.den},format=rgba`,
          );
          return inputIndex++;
        }
        /*
         * OFFLINE MEDIA. The file is not there — a renamed folder, a new drive
         * letter, a project handed over without its footage.
         *
         * The frame renders anyway, with a red-bordered card naming the file,
         * exactly the way Premiere shows MEDIA OFFLINE. Failing the whole
         * render instead would be technically defensible and useless: an
         * editor needs to SEE which shot is missing and where, and a project
         * with one bad path would otherwise show nothing at all.
         */
        if (!mediaOnline(media)) {
          offlineSeen.add(media.id);
          args.push(
            '-f', 'lavfi',
            '-i', offlineCard(seqW, seqH, media.path, fps),
          );
          return inputIndex++;
        }
        if (media.kind === 'video') {
          // Draft-quality renders scrub through the 720p all-intra proxy when
          // one exists; full quality and export always read the original.
          const path = req.quality === 'draft' && media.proxy ? media.proxy : media.path;
          // Input seeking (-ss before -i) keeps single-frame renders fast on long files.
          args.push('-ss', sec(sourceTimeAt(clip, at)), '-i', path);
        } else {
          // Still image: one decoded frame stands in for any timeline time.
          args.push('-i', media.path);
        }
        return inputIndex++;
      };

      /**
       * Clips that exist to cut another layer. Collected before compositing
       * because the matte layer sits ABOVE its target on the timeline and is
       * therefore reached first — deciding to skip it at that moment would
       * need to look ahead.
       */
      const matteSources = new Set<string>();
      for (const t of seq.tracks) {
        for (const id of t.clips) {
          const source = doc.clips[id]?.trackMatte?.source;
          if (source !== undefined) matteSources.add(source);
        }
      }

      for (const track of videoTracksBottomUp(seq)) {
        if (!trackVisible(seq, track)) continue;

        const active = transitionAt(doc, track, req.at);
        if (active) {
          // Both sides decode from the transition window start; xfade blends
          // them over the transition duration, and we pick the frame at the
          // window-local time. Both sides are normalized to the exact
          // sequence size (fit + pad) so xfade's inputs match.
          const { transition, fromClip, toClip, windowStart } = active;
          const fromMedia = doc.media[fromClip.media];
          const toMedia = doc.media[toClip.media];
          if (!fromMedia || !toMedia || fromMedia.kind === 'audio' || toMedia.kind === 'audio') continue;
          const a = await addClipInput(fromClip, fromMedia, windowStart, req.at);
          const b = await addClipInput(toClip, toMedia, windowStart, req.at);
          // Grow-then-crop, not a plain `pad`: a transform above 100% makes
          // the layer BIGGER than the sequence, and `pad` to a smaller size is
          // an ffmpeg error. Same reasoning as the blend path.
          const pad = `,${padToSequence()},fps=${fps.num}/${fps.den},format=yuv420p`;
          // xfade needs both sides at EXACTLY the sequence size, so a
          // transform inside a transition window is scaled/rotated and then
          // padded (or cropped) straight back onto the canvas.
          const tail = (clip: Clip): string => {
            const steps = [
              fitFilter(seqW, seqH, flags),
              ...cropAfterFit(clip.crop),
              ...transformSteps(clip),
            ];
            return `${steps.join(',')}${pad}`;
          };
          filters.push(`[${a}:v]${clipSteps(fromClip).join(',')},${tail(fromClip)}[ta${inputIndex}]`);
          filters.push(`[${b}:v]${clipSteps(toClip).join(',')},${tail(toClip)}[tb${inputIndex}]`);
          const local = sub(req.at, windowStart);
          filters.push(
            `[ta${inputIndex}][tb${inputIndex}]xfade=transition=${XFADE_BY_KIND[transition.kind]}:` +
              `duration=${sec(transition.dur)}:offset=0,` +
              `trim=start=${sec(local)},setpts=PTS-STARTPTS[s${inputIndex}]`,
          );
          filters.push(`[${cur}][s${inputIndex}]overlay=x=0:y=0[o${inputIndex}]`);
          cur = `o${inputIndex}`;
          inputIndex++;
          continue;
        }

        const clip = clipAt(doc, track, req.at);
        if (!clip) continue;
        // A clip that is somebody's TRACK MATTE does not composite on its own:
        // supplying the cut is its job. This is the AE behaviour, and it is
        // also what makes the technique usable — a matte layer drawn on top of
        // the picture would hide the thing it is cutting.
        if (matteSources.has(clip.id)) continue;
        const media = doc.media[clip.media];
        if (!media || !clipHasPicture(clip, media)) continue;
        if (media.kind === 'adjustment') {
          // Adjustment layer: apply this clip's fx to everything already
          // composited below it — no source input of its own. Labels use a
          // DEDICATED counter: inputIndex counts real `-i` inputs, and
          // consuming one here desyncs every later [N:v] reference (caught
          // live: "Invalid file index" with a video track above a layer).
          const adjT = toSeconds(req.at) - toSeconds(clip.start);
          const fx = clip.fx
            .map((fxId) => doc.effects[fxId])
            .filter((e): e is NonNullable<typeof e> => e !== undefined)
            .flatMap((e) => luts.steps(effectAt(doc, e, adjT), clip.id));
          if (fx.length > 0) {
            filters.push(`[${cur}]${fx.join(',')}[adj${adjLabelIdx}]`);
            cur = `adj${adjLabelIdx}`;
            adjLabelIdx++;
          }
          continue;
        }
        const k = await addClipInput(clip, media, req.at);
        const mask = [
          ...cropAfterFit(clip.crop),
          ...(clip.mask ? maskSteps(clip.mask) : []),
        ];
        // fit -> crop/mask -> TRANSFORM. The mask and crop are stored in
        // fractions of the clip's RENDERED frame, so cutting before the
        // transform is what makes them travel with the layer when it scales
        // or rotates — which is the After Effects behaviour.
        const post = transformSteps(clip);
        const tail = [
          fitFilter(seqW, seqH, flags),
          ...mask,
          ...styleSteps(clip),
          ...post,
        ].join(',');
        filters.push(`[${k}:v]${clipSteps(clip).join(',')},${tail}[s${k}]`);

        /*
         * TRACK MATTE. Another layer's alpha or luminance becomes this one's
         * alpha — text filled with footage, a shape-driven reveal, a logo cut
         * from a gradient.
         *
         * `alphamerge` takes the target and a GREYSCALE and writes the grey as
         * the target's alpha, so the whole job is producing that grey from the
         * matte clip's rendered result:
         *
         *   alpha modes  -> `alphaextract` pulls the matte's own transparency
         *   luma modes   -> `format=gray` uses its brightness
         *   *_inverted   -> `negate` the grey first
         *
         * Both inputs must be EXACTLY the same size or alphamerge refuses, and
         * the fit does not pad (a 1916x1080 source lands at 1276x720 inside a
         * 1280x720 sequence), so both sides are squared up with the same
         * grow-then-crop the blend path uses.
         */
        let layerLabel = `s${k}`;
        const matte = clip.trackMatte;
        if (matte !== undefined) {
          const matteClip = doc.clips[matte.source];
          const matteMedia = matteClip ? doc.media[matteClip.media] : undefined;
          if (matteClip && matteMedia && clipHasPicture(matteClip, matteMedia)) {
            const mk = await addClipInput(matteClip, matteMedia, req.at);
            const matteTail = [
              fitFilter(seqW, seqH, flags),
              ...cropAfterFit(matteClip.crop),
              ...(matteClip.mask ? maskSteps(matteClip.mask) : []),
              ...transformSteps(matteClip),
              padToSequence(),
              matte.mode.startsWith('alpha') ? 'format=yuva444p,alphaextract' : 'format=gray',
              ...(matte.mode.endsWith('_inverted') ? ['negate'] : []),
            ].join(',');
            filters.push(`[${mk}:v]${clipSteps(matteClip).join(',')},${matteTail}[mt${k}]`);
            filters.push(`[s${k}]${padToSequence()},format=yuva444p[mb${k}]`);
            filters.push(`[mb${k}][mt${k}]alphamerge[mm${k}]`);
            layerLabel = `mm${k}`;
          }
        }
        // transform x/y ride on the compositing overlay, not the clip chain.
        const off = transformOffset(doc, clip, toSeconds(req.at) - toSeconds(clip.start));
        const blendMode = clip.blend && clip.blend !== 'normal' ? FFMPEG_BLEND_BY_MODE[clip.blend] : undefined;
        if (blendMode !== undefined) {
          // blend needs both inputs at the same size, so pad the (possibly
          // offset) layer onto a full-frame canvas first.
          // A feathered mask pads the layer BEYOND the frame, so grow-then-
          // crop: pad only when smaller, then trim to the exact sequence size
          // (plain `pad` to a smaller size is an ffmpeg error).
          filters.push(
            `[${layerLabel}]pad=w=max(iw\\,${seqW}):h=max(ih\\,${seqH}):` +
              `x=(ow-iw)/2+(${off.x}):y=(oh-ih)/2+(${off.y}):color=black,` +
              `crop=${seqW}:${seqH}:(iw-ow)/2:(ih-oh)/2[bl${k}]`,
          );
          // The LAYER is ffmpeg's first (top) input and the composite below
          // it the second (bottom). The reverse reads upside down for every
          // asymmetric mode — overlay, colour burn/dodge, subtract, hard and
          // soft light — because vf_blend's formulas are written as f(top,
          // bottom). See the module comment and engine-rs/src/compose.rs.
          // format=yuv420p pins the result opaque: `blend` happily blends the
          // ALPHA plane too, and if anything downstream wants an alpha format
          // the negotiation hands blend yuva inputs, grain-extracts 255 vs 255
          // into a 50% alpha and half-composites the layer (measured).
          filters.push(`[bl${k}][${cur}]blend=all_mode=${blendMode}:shortest=1,format=yuv420p[o${k}]`);
        } else {
          filters.push(
            `[${cur}][${layerLabel}]overlay=x=(W-w)/2+(${off.x}):y=(H-h)/2+(${off.y})[o${k}]`,
          );
        }
        cur = `o${k}`;
      }

      const tail: string[] = [];
      if (req.includeCaptions !== false && seq.captionTracks.length > 0) {
        const assPath = join(tmp, 'captions.ass');
        await writeFile(assPath, generateAss(seq), 'utf8');
        // The composed frame carries PTS 0; shift it to the requested timeline
        // time so the ass filter picks the events active at that time.
        tail.push(`setpts=PTS+${sec(req.at)}/TB`, `ass=filename='${filterPath(assPath)}'`);
      }
      // COLOUR out to the delivery space, before the downscale to the
      // requested width. Preview and export run the SAME plan — a colour
      // pipeline that applied only on export would make the viewer lie, which
      // is the one-command-API rule stated in pixels.
      tail.push(...colorPlan.outputSteps);
      tail.push(`scale=${outW}:${outH}:flags=${flags}`);
      filters.push(`[${cur}]${tail.join(',')}[out]`);
      await materializeLogLuts(filters, colorPlan.logCurves, tmp);
      assertFiniteFilters(filters, 'renderFrame');
      dumpFilters('renderFrame', filters);

      const outPath = join(tmp, 'frame.png');
      args.push(
        '-filter_complex',
        filters.join(';'),
        '-map',
        '[out]',
        '-frames:v',
        '1',
        '-f',
        'image2',
        '-c:v',
        'png',
        outPath,
      );
      await luts.writeAll();
      await runFfmpeg(args);
      const png = await readFile(outPath);
      return { png, widthPx: outW, heightPx: outH, atSeconds: toSeconds(req.at) };
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  async renderScope(doc: SangamDocument, req: ScopeRequest): Promise<FrameResult> {
    assertRationalTime(req.at, 'renderScope: req.at');
    // Two passes keep this simple and exact: compose the frame at full
    // sequence resolution, then run ffmpeg's video-analysis filter over it.
    const scopeSeq = sequenceOrActive(doc, req.sequence);
    const frame = await this.renderFrame(doc, {
      at: req.at,
      ...(req.sequence !== undefined ? { sequence: req.sequence } : {}),
      width: scopeSeq.settings.width,
      includeCaptions: false,
    });
    const scopeFilter =
      req.kind === 'waveform'
        ? 'waveform=mode=column:display=stack:graticule=green:flags=numbers'
        : req.kind === 'vectorscope'
          ? 'vectorscope=mode=color3:graticule=green'
          : 'histogram=display_mode=stack';
    const outW = req.width ?? 640;

    const tmp = await mkdtemp(join(tmpdir(), 'sangam-scope-'));
    try {
      const inPath = join(tmp, 'frame.png');
      const outPath = join(tmp, 'scope.png');
      await writeFile(inPath, frame.png);
      await runFfmpeg([
        '-i',
        inPath,
        '-vf',
        `${scopeFilter},scale=${outW}:-1:flags=bicubic`,
        '-frames:v',
        '1',
        '-f',
        'image2',
        '-c:v',
        'png',
        outPath,
      ]);
      const png = await readFile(outPath);
      // PNG IHDR carries dimensions at fixed offsets.
      const widthPx = png.readUInt32BE(16);
      const heightPx = png.readUInt32BE(20);
      return { png, widthPx, heightPx, atSeconds: toSeconds(req.at) };
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  async renderContactSheet(doc: SangamDocument, req: ContactSheetRequest): Promise<FrameResult> {
    (req.times ?? []).forEach((t, i) => assertRationalTime(t, `renderContactSheet: req.times[${i}]`));
    const columns = Math.max(1, req.columns ?? 3);
    const tileWidth = req.tileWidth ?? 426;
    let times: RationalTime[];
    if (req.times && req.times.length > 0) {
      // Row-major by time: explicit times sort ascending.
      times = [...req.times].sort(cmp);
    } else {
      const count = Math.max(1, req.count ?? 9);
      const dur = sequenceDuration(doc, sequenceOrActive(doc, req.sequence));
      // Frame centers of `count` equal slices: dur * (2i+1) / (2*count).
      times = Array.from({ length: count }, (_, i) => mul(dur, rt(2 * i + 1, 2 * count)));
    }
    const rows = Math.max(1, Math.ceil(times.length / columns));

    const tmp = await mkdtemp(join(tmpdir(), 'sangam-sheet-'));
    try {
      let tileW = 0;
      let tileH = 0;
      for (let i = 0; i < times.length; i++) {
        const frame = await this.renderFrame(doc, {
          at: times[i]!,
          ...(req.sequence !== undefined ? { sequence: req.sequence } : {}),
          width: tileWidth,
        });
        tileW = frame.widthPx;
        tileH = frame.heightPx;
        await writeFile(join(tmp, `tile_${String(i).padStart(3, '0')}.png`), frame.png);
      }

      const outPath = join(tmp, 'sheet.png');
      await runFfmpeg([
        '-framerate',
        '1',
        '-i',
        join(tmp, 'tile_%03d.png'),
        '-filter_complex',
        `tile=${columns}x${rows}`,
        '-frames:v',
        '1',
        '-f',
        'image2',
        '-c:v',
        'png',
        outPath,
      ]);
      const png = await readFile(outPath);
      return {
        png,
        widthPx: columns * tileW,
        heightPx: rows * tileH,
        atSeconds: toSeconds(times[0]!),
      };
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  async exportSequence(
    doc: SangamDocument,
    req: ExportRequest,
    /** Recursion guard for nests; callers never pass it. */
    nestDepth = 0,
  ): Promise<ExportResult> {
    const startedAt = Date.now(); // wall-time reporting only, never composition
    const seq = sequenceOrActive(doc, req.sequence);
    // An export takes hours of machine time; check the times that build the
    // graph up front rather than discovering "NaN" in an encoder log.
    assertRationalTime(seq.settings.fps, 'exportSequence: sequence fps');
    for (const clip of Object.values(doc.clips)) {
      assertRationalTime(clip.in, `exportSequence: clip ${clip.id} .in`);
      assertRationalTime(clip.dur, `exportSequence: clip ${clip.id} .dur`);
      assertRationalTime(clip.start, `exportSequence: clip ${clip.id} .start`);
      assertRationalTime(clip.speed, `exportSequence: clip ${clip.id} .speed`);
    }
    const { width: seqW, height: seqH, fps, sampleRate } = seq.settings;
    const dur = sequenceDuration(doc, seq);
    if (dur.num <= 0) {
      throw new Error('exportSequence: sequence is empty (zero duration)');
    }
    const durS = sec(dur);

    const nestScratch = await mkdtemp(join(tmpdir(), 'sangam-nest-'));
    // NESTS. An encoder cannot be handed "another timeline", so every nested
    // sequence used here is exported FIRST, to an intermediate file in the
    // scratch directory, and its media entry is then rewritten to point at
    // that file. From there the graph below treats it as an ordinary video
    // source — transitions, crops, fx, blends and the audio mix all work with
    // no special case.
    //
    // WHAT IT COSTS, plainly: one extra full encode + decode per DISTINCT
    // nested sequence per export (deduplicated here — three clips of the same
    // nest render it once), and one generation of lossy re-encode per level of
    // nesting. CRF 14 keeps that generation visually clean but it is not free.
    // The Rust compositor removes both costs: a nest becomes a sub-graph
    // rendered into an offscreen texture at the same frame time, no process
    // and no encode. See docs/engineering/timeline.md § Nesting.
    const nestWarnings: string[] = [];
    let exportDoc = doc;
    /*
     * Nests to pre-render, keyed by (sequence, angle).
     *
     * The angle is part of the key because two multicam clips of the SAME
     * group showing different cameras are two different pictures. Without it
     * the dedupe would render one of them and both clips would show it —
     * a bug that looks exactly like "the angle switch does nothing".
     */
    const nestJobs = new Map<string, { sequence: string; angle: number | undefined; clips: string[] }>();
    for (const track of seq.tracks) {
      for (const cid of track.clips) {
        const clip = doc.clips[cid];
        if (!clip) continue;
        const nested = nestedSequenceOfMedia(doc.media[clip.media]);
        if (nested === undefined) continue;
        const angle = clip.multicam?.angle;
        const key = `${nested}#${angle ?? ''}`;
        const job = nestJobs.get(key) ?? { sequence: nested, angle, clips: [] };
        job.clips.push(cid);
        nestJobs.set(key, job);
      }
    }
    if (nestJobs.size > 0) {
      if (nestDepth + 1 > MAX_NEST_DEPTH) {
        throw new RenderError(
          'render.bad_params',
          `nesting deeper than ${MAX_NEST_DEPTH} levels: refusing to export`,
        );
      }
      const media = { ...doc.media };
      const clips = { ...doc.clips };
      for (const key of [...nestJobs.keys()].sort()) {
        const job = nestJobs.get(key)!;
        const nested = job.sequence;
        const inner = doc.sequences[nested];
        if (!inner) {
          throw new RenderError('render.bad_params', `nested sequence ${nested} does not exist`);
        }
        const innerDur = sequenceDuration(doc, inner);
        if (innerDur.num <= 0) {
          throw new RenderError(
            'render.bad_params',
            `nested sequence ${nested} ("${inner.name}") is empty, so it renders nothing`,
          );
        }
        const suffix = job.angle === undefined ? '' : `-cam${job.angle}`;
        const path = join(nestScratch, `nest-${nested}${suffix}.mp4`);
        // The angle's own view, so the inner export sees one camera.
        const source =
          job.angle === undefined ? doc : multicamView(doc, doc.clips[job.clips[0]!]!);
        const innerResult = await this.exportSequence(
          source,
          { outputPath: path, sequence: nested, crf: 14 },
          nestDepth + 1,
        );
        for (const w of innerResult.warnings ?? []) nestWarnings.push(`nest ${inner.name}: ${w}`);
        if (job.angle === undefined) {
          for (const item of Object.values(media)) {
            if (item.kind === 'sequence' && item.sequence === nested) {
              const { sequence: _dropped, ...rest } = item;
              media[item.id] = { ...rest, kind: 'video', path, dur: innerDur, hasAudio: true };
            }
          }
        } else {
          // One media item PER ANGLE, and the clips showing that angle are
          // repointed at it — the nest media is shared, the rendered file is
          // not.
          const template = doc.media[doc.clips[job.clips[0]!]!.media]!;
          const { sequence: _dropped, ...rest } = template;
          const angleMediaId = `${template.id}_cam${job.angle}` as typeof template.id;
          media[angleMediaId] = {
            ...rest,
            id: angleMediaId,
            kind: 'video',
            path,
            dur: innerDur,
            hasAudio: true,
          };
          for (const cid of job.clips) clips[cid] = { ...clips[cid]!, media: angleMediaId };
        }
      }
      exportDoc = { ...doc, media, clips };
    }
    // Everything below reads the (possibly nest-rewritten) document.
    doc = exportDoc;

    // Audible clips across every track that is not muted or soloed out
    // (video-track clips may carry audio).
    const audioEntries: ClipWithMedia[] = [];
    for (const track of seq.tracks) {
      if (!trackAudible(seq, track)) continue;
      for (const clip of clipsByStart(doc, track)) {
        const media = doc.media[clip.media];
        // clipHasSound is what stops a SPLIT A/V pair mixing one take twice:
        // the picture half is marked streams:'video' and contributes nothing
        // here, its partner on the audio track carries the sound.
        if (!clipHasSound(clip, media) || clip.volume <= 0) continue;
        audioEntries.push({ clip, media: media! });
      }
    }

    const tmp = await mkdtemp(join(tmpdir(), 'sangam-export-'));
    const luts = new LutSink(tmp, fps.num / fps.den);
    /** Animated params ffmpeg could not drive over time (reported, never silent). */
    const bakedAnimations: string[] = [];
    /*
     * COLOUR MANAGEMENT (feature-spec §12.1).
     *
     * The plan is built ONCE per export from the sequence's declarations and
     * what this ffmpeg can actually do. A document that declares nothing gets
     * the identity plan and not one extra filter — which is why seventeen
     * golden cases did not move when this landed.
     *
     * Anything the plan could NOT honour joins the same deviation list
     * `color-policy.ts` has been publishing since the fields were reserved, so
     * the honesty surface is one list rather than two.
     */
    const colorPlan = planColor(doc, seq, await probeColorCaps());
    const colorNotes = colorWarnings(doc, seq, colorPlan);
    /** Layer-level limits (per-character layout fallbacks, unrenderable props). */
    const layerWarnings: string[] = [];
    /** Media whose file was missing; a red card stands in and this says so. */
    const offlineSeen = new Set<string>();

    /*
     * Effects nothing in this build can render.
     *
     * A document from a newer Sangam, or one using a `.sgfx` that lives only
     * on the machine it was made on, still renders — minus the effect. That
     * forward-compatibility rule is right and stays. Doing it SILENTLY is not:
     * an export that quietly drops a grade is a file somebody ships and a
     * client watches. Collected once for the whole document rather than per
     * clip, so a title used forty times is one sentence.
     */
    {
      const unknown = new Map<string, number>();
      for (const effect of Object.values(doc.effects)) {
        if (isKnownEffectType(effect.type)) continue;
        unknown.set(effect.type, (unknown.get(effect.type) ?? 0) + 1);
      }
      for (const [type, count] of unknown) {
        layerWarnings.push(
          `effect type "${type}" is not known to this build (${count} use(s)) and was SKIPPED. ` +
            'If it is a .sgfx from your effects folder, this render was made somewhere that ' +
            'folder is not — check describe_capabilities > effects > effectsFolder.',
        );
      }
    }
    try {
      // A transparent base when the export keeps alpha: compositing onto
      // opaque black and then asking for an alpha plane writes a file whose
      // transparency is uniformly "none", which looks correct here and is
      // discovered by whoever you sent it to.
      const alphaOut = req.alpha === true;
      const args: string[] = [
        '-f',
        'lavfi',
        '-t',
        durS,
        '-i',
        // `-f lavfi -i` takes a filtergraph, so the format conversion rides
        // along: a bare `color=black@0` source negotiates to yuv420p and the
        // transparency is gone before the first overlay sees it.
        alphaOut
          ? `color=c=black@0:s=${seqW}x${seqH}:r=${fps.num}/${fps.den},format=yuva444p`
          : `color=c=black:s=${seqW}x${seqH}:r=${fps.num}/${fps.den}`,
        '-f',
        'lavfi',
        '-t',
        durS,
        '-i',
        `anullsrc=r=${sampleRate}:cl=stereo`,
      ];

      // One trimmed input per clip; a clip used for both picture and sound
      // shares a single input (-ss/-t input seeking trims both streams).
      const inputIndexByClip = new Map<string, number>();
      let nextInput = 2;
      const ensureInput = (clip: Clip, media: MediaItem): number => {
        const existing = inputIndexByClip.get(clip.id);
        if (existing !== undefined) return existing;
        if (media.kind === 'text' || media.kind === 'shape' || media.kind === 'solid') {
          // A SOLID's canvas is OPAQUE and a title's or shape's is
          // transparent, and the difference is load-bearing. `drawbox` writes
          // the colour planes and leaves the ALPHA plane exactly as it found
          // it — measured: filling a transparent canvas gives RGBA
          // (34, 68, 255, 0), a perfectly correct blue that composites to
          // nothing. Starting opaque makes the fill visible, and solid.basic
          // then dials the layer back with colorchannelmixer — the same idiom
          // `transform`'s opacity uses.
          args.push(
            '-f', 'lavfi',
            '-i', `color=c=black@${media.kind === 'solid' ? 1 : 0}:s=${seqW}x${seqH}:r=${fps.num}/${fps.den}:d=${sec(clip.dur)},format=rgba`,
          );
          const idx = nextInput++;
          inputIndexByClip.set(clip.id, idx);
          return idx;
        }
        // OFFLINE: the file is gone. Same red card the frame server draws,
        // and the export WARNS by name — an export that quietly replaced a
        // shot with black is a file somebody delivers.
        if (!mediaOnline(media)) {
          offlineSeen.add(media.id);
          args.push(
            '-f', 'lavfi',
            '-t', sec(clip.dur),
            '-i', offlineCard(seqW, seqH, media.path, fps),
          );
          const off = nextInput++;
          inputIndexByClip.set(clip.id, off);
          return off;
        }
        if (media.kind === 'image') {
          args.push('-loop', '1', '-t', sec(clip.dur), '-i', media.path);
        } else {
          args.push('-ss', sec(clip.in), '-t', sec(mul(clip.dur, clip.speed)), '-i', media.path);
        }
        const idx = nextInput++;
        inputIndexByClip.set(clip.id, idx);
        return idx;
      };

      // Transition-run segments read EXTENDED (handle) ranges that differ
      // from a clip's nominal in/dur, so they never share `ensureInput`'s
      // per-clip cache — each segment use gets its own trimmed input.
      const addTransitionSegmentInput = (
        media: MediaItem,
        sourceIn: RationalTime,
        sourceDur: RationalTime,
        timelineDur: RationalTime,
      ): number => {
        if (media.kind === 'text' || media.kind === 'shape' || media.kind === 'solid') {
          // A SOLID's canvas is OPAQUE and a title's or shape's is
          // transparent, and the difference is load-bearing. `drawbox` writes
          // the colour planes and leaves the ALPHA plane exactly as it found
          // it — measured: filling a transparent canvas gives RGBA
          // (34, 68, 255, 0), a perfectly correct blue that composites to
          // nothing. Starting opaque makes the fill visible, and solid.basic
          // then dials the layer back with colorchannelmixer — the same idiom
          // `transform`'s opacity uses.
          args.push(
            '-f', 'lavfi',
            '-i', `color=c=black@${media.kind === 'solid' ? 1 : 0}:s=${seqW}x${seqH}:r=${fps.num}/${fps.den}:d=${sec(timelineDur)},format=rgba`,
          );
        } else if (media.kind === 'image') {
          args.push('-loop', '1', '-t', sec(timelineDur), '-i', media.path);
        } else {
          args.push('-ss', sec(sourceIn), '-t', sec(sourceDur), '-i', media.path);
        }
        return nextInput++;
      };

      const filters: string[] = [];
      let cur = '0:v';
      // Global label counter for the plain (no-transition) per-clip path,
      // incremented in exactly the track-bottom-up / start-order sequence the
      // pre-transition-aware exporter used, so a document with zero
      // transitions produces a byte-identical filter graph to before.
      let plainClipIdx = 0;
      // Unique label namespace per chained transition run.
      let runToken = 0;

      // Clips whose job is to cut another layer. Same rule as the frame
      // server: a matte source does not composite on its own, or it would
      // cover the very thing it is cutting.
      const exportMatteSources = new Set<string>();
      for (const t of seq.tracks) {
        for (const id of t.clips) {
          const source = doc.clips[id]?.trackMatte?.source;
          if (source !== undefined) exportMatteSources.add(source);
        }
      }

      for (const track of videoTracksBottomUp(seq)) {
        if (!trackVisible(seq, track)) continue;
        const trackClips = clipsByStart(doc, track).filter(
          (c) => clipHasPicture(c, doc.media[c.media]) && !exportMatteSources.has(c.id),
        );

        for (const run of groupRuns(doc, track, trackClips)) {
          const hasTransition = run.transitions.some((t) => t !== undefined);

          if (!hasTransition) {
            // Unchanged per-clip path (see module comment): each clip fits
            // + centers on its own, placed on the timeline via `enable`.
            for (const clip of run.clips) {
              const media = doc.media[clip.media]!;
              if (media.kind === 'adjustment') {
                // Adjustment layer in export: filter a split copy of the
                // composite and overlay it back enable-gated for the clip's
                // range — works for ANY filter (no per-filter timeline
                // support needed) at the cost of one full-frame branch.
                const fx = clip.fx
                  .map((fxId) => doc.effects[fxId])
                  .filter((e): e is NonNullable<typeof e> => e !== undefined)
                  .flatMap((e) => luts.steps(e, clip.id));
                if (fx.length > 0) {
                  const i = plainClipIdx++;
                  const s = sec(clip.start);
                  const e = sec(add(clip.start, clip.dur));
                  filters.push(`[${cur}]split[aj${i}a][aj${i}b]`);
                  filters.push(`[aj${i}b]${fx.join(',')}[aj${i}f]`);
                  filters.push(
                    `[aj${i}a][aj${i}f]overlay=x=0:y=0:eof_action=pass:enable='gte(t,${s})*lt(t,${e})'[b${i}]`,
                  );
                  cur = `b${i}`;
                }
                continue;
              }
              const k = ensureInput(clip, media);
              const steps: string[] = [];
              if (media.kind !== 'image' && (clip.speed.num !== 1 || clip.speed.den !== 1)) {
                // Retime the trimmed segment: speed s maps source PTS p to p/s.
                steps.push(`setpts=(PTS-STARTPTS)*${clip.speed.den}/${clip.speed.num}`);
              } else {
                steps.push('setpts=PTS-STARTPTS');
              }
              steps.push(`fps=${fps.num}/${fps.den}`);
              // COLOUR: this source into the working space, before any effect
              // sees it. Empty for a project that declares nothing, which is
              // the identity rule (see color-pipeline.ts).
              steps.push(...colorPlan.sourceSteps(doc.media[clip.media]));
              steps.push(...cropBeforeFit(clip.crop));
              // Animated params: force-emit their filters with instance names
              // and drive them from a clip-relative sendcmd script inserted
              // here (timestamps are clip-relative after setpts=PTS-STARTPTS).
              const clipCommands: Array<{
                target: string;
                option: string;
                format: (v: number) => string;
                keyframes: readonly Keyframe[];
              }> = [];
              const effectSteps: string[] = [];
              /** `transform`'s filters, emitted after the fit (see transformSteps). */
              const postFitSteps: string[] = [];
              const layerStyleSteps: string[] = [];
              /** Which of the three stages an effect's filters belong to. */
              const bucketFor = (type: string): string[] =>
                type === 'transform'
                  ? postFitSteps
                  : effectStage(type) === 'post_geometry'
                    ? layerStyleSteps
                    : effectSteps;
              const animators = clipEffects(doc, clip).filter((e) => e.type === 'text.animator');
              for (const fxId of clip.fx) {
                const stored = doc.effects[fxId];
                if (!stored) continue;
                // Animators are drawn WITH the text.basic they modify.
                if (stored.type === 'text.animator') continue;

                /*
                 * RIG LINKS, applied before anything else looks at the params.
                 *
                 * A control drives a param the way an expression does in After
                 * Effects: it WINS over that param's own keyframes. So a
                 * linked param is dropped from `anims` too — leaving it would
                 * have sendcmd overwrite the rig's value every frame, which is
                 * the two-paths failure inside a single filter chain.
                 *
                 * Baked at the clip midpoint like any other non-commandable
                 * value, and REPORTED, because a control that is itself
                 * keyframed cannot be driven through the export's sendcmd
                 * (the target is another effect's filter, not this one's).
                 */
                const linkedParams = new Set((stored.links ?? []).map((l) => l.param));
                const effect =
                  linkedParams.size === 0 ? stored : effectAt(doc, stored, toSeconds(clip.dur) / 2);
                const anims = animationsForEffect(doc.animations, stored.id).filter(
                  (a) => !linkedParams.has(a.param),
                );
                for (const param of linkedParams) {
                  const link = (stored.links ?? []).find((l) => l.param === param);
                  const control = link ? doc.effects[link.effect] : undefined;
                  if (control && animationsForEffect(doc.animations, control.id).length > 0) {
                    bakedAnimations.push(
                      `${stored.type}.${param} (driven by control ${control.id}, whose own animation ` +
                        'is baked at the clip midpoint — a control cannot be driven per frame ' +
                        'through the export)',
                    );
                  }
                }

                // Missing glyphs are checked here rather than inside the
                // filter builders: a title with no animators never reaches
                // layoutText, and drawtext renders .notdef — a row of empty
                // boxes — without complaining.
                if (effect.type === 'text.basic') {
                  const text = effect.params['text'];
                  const font = effect.params['fontFile'];
                  if (typeof text === 'string' && text !== '') {
                    const picked = resolveFont(
                      text,
                      typeof font === 'string' && font !== '' ? font : DEFAULT_FONT_FILE(),
                    );
                    const swap = substitutionNote(picked);
                    if (swap !== null) layerWarnings.push(swap);
                    // Warn only about what NO available font can draw.
                    const coverage = fontCoverageWarning(text, picked.path);
                    if (coverage !== null) layerWarnings.push(coverage);
                  }
                }

                // A text layer carrying animators is laid out per character
                // and sampled through the clip (see textLayerExport).
                if (effect.type === 'text.basic' && animators.length > 0) {
                  const layer = textLayerExport(doc, effect, animators, toSeconds(clip.dur));
                  effectSteps.push(...layer.steps);
                  layerWarnings.push(...layer.warnings);
                  continue;
                }

                // A shape layer drives position and rotation with expressions
                // and opacity with sendcmd; everything baked into the raster
                // is evaluated at the clip midpoint and reported.
                if (effect.type === 'shape.basic') {
                  const midT = toSeconds(clip.dur) / 2;
                  const exprs: { x?: string; y?: string; rotation?: string } = {};
                  const bakedParams: string[] = [];
                  for (const anim of anims) {
                    if (anim.param === 'x' || anim.param === 'y' || anim.param === 'rotation') {
                      exprs[anim.param] = keyframeExpr(anim.keyframes, 0);
                    } else if (anim.param === 'opacity') {
                      const cmd = animatableCommand(effect, 'opacity');
                      if (cmd) clipCommands.push({ ...cmd, keyframes: anim.keyframes });
                    } else {
                      bakedParams.push(anim.param);
                    }
                  }
                  // The raster is generated ONCE per export, so a param that
                  // lives in the pixels takes its clip-midpoint value.
                  const staticEffect: Effect =
                    bakedParams.length === 0
                      ? effect
                      : { ...effect, params: evaluateParamsAt(effect.params, anims.filter((a) => bakedParams.includes(a.param)), midT) };
                  const built = shapeFiltersAnimated(staticEffect, exprs, luts.options(clip.id));
                  effectSteps.push(...built.steps);
                  luts.take(built.luts);
                  luts.takeAssets(built.assets ?? []);
                  for (const param of bakedParams) {
                    const anim = anims.find((a) => a.param === param);
                    const at = anim ? evaluateKeyframes(anim.keyframes, midT) : 0;
                    bakedAnimations.push(
                      `shape.basic.${param} (baked at ${at.toFixed(2)}; it lives in the generated raster, ` +
                        'which is written once per export)',
                    );
                  }
                  continue;
                }

                if (anims.length === 0) {
                  // Three buckets, not two. `transform` runs after the fit (see
                  // the frame server's transformSteps()); layer styles run
                  // after the crop and mask but BEFORE the transform, so a drop
                  // shadow has a silhouette to cast and still travels with the
                  // layer (see styleSteps()).
                  bucketFor(effect.type).push(
                    // No `at`: the export gets the COUNTING form, so the
                    // burn-in ticks with the picture instead of freezing on the
                    // clip's first label.
                    ...luts.steps(effect, clip.id, burnInOpts(doc, seq, clip, effect)),
                  );
                  continue;
                }
                // text.basic animates through drawtext expressions, which
                // are exact per frame — no sendcmd and nothing baked.
                if (effect.type === 'text.basic') {
                  const exprByParam: Record<string, string> = {};
                  const bakedText: string[] = [];
                  for (const anim of anims) {
                    if ((TEXT_EXPR_PARAMS as readonly string[]).includes(anim.param)) {
                      exprByParam[anim.param] = keyframeExpr(anim.keyframes, 0);
                    } else {
                      bakedText.push(`${effect.type}.${anim.param} (not expressible in drawtext)`);
                    }
                  }
                  effectSteps.push(...textFiltersAnimated(effect, exprByParam));
                  bakedAnimations.push(...bakedText);
                  continue;
                }
                const plan = animatedEffectPlan(
                  effect,
                  anims.map((a) => a.param),
                  (param) => {
                    const anim = anims.find((a) => a.param === param);
                    return anim ? evaluateKeyframes(anim.keyframes, 0) : 0;
                  },
                  luts.options(clip.id),
                );
                bucketFor(effect.type).push(...plan.filters);
                luts.take(plan.luts);
                luts.takeAssets(plan.assets);
                for (const cmd of plan.commands) {
                  const anim = anims.find((a) => a.param === cmd.param);
                  if (anim) clipCommands.push({ ...cmd, keyframes: anim.keyframes });
                }
                for (const param of plan.baked) {
                  // Honest: name what could not animate through ffmpeg here.
                  const anim = anims.find((a) => a.param === param);
                  const at = anim ? evaluateKeyframes(anim.keyframes, toSeconds(clip.dur) / 2) : 0;
                  bakedAnimations.push(
                    `${effect.type}.${param} (baked at ${at.toFixed(2)}; not runtime-commandable in ffmpeg)`,
                  );
                }
              }
              if (clipCommands.length > 0) {
                const scriptPath = join(tmp, `anim-${clip.id}.txt`);
                await writeFile(
                  scriptPath,
                  buildSendcmdScript(clipCommands, toSeconds(clip.dur), fps.num / fps.den),
                  'utf8',
                );
                steps.push(`sendcmd=f='${filterPath(scriptPath)}'`);
              }
              steps.push(...effectSteps);
              steps.push(fitFilter(seqW, seqH, 'bicubic'));
              steps.push(...cropAfterFit(clip.crop));
              if (clip.mask) steps.push(...maskSteps(clip.mask));
              // AFTER the fit, and after the crop and mask that travel with
              // the layer. See the frame server's transformSteps().
              steps.push(...layerStyleSteps);
              steps.push(...postFitSteps);
              steps.push(`setpts=PTS+${sec(clip.start)}/TB`);
              const i = plainClipIdx++;
              filters.push(`[${k}:v]${steps.join(',')}[v${i}]`);

              /*
               * TRACK MATTE, the export half. Identical construction to the
               * frame server's — that is the point, because a matte that cut
               * in preview and not in export (or the reverse) is exactly the
               * two-paths failure the one-command-API rule exists to prevent.
               *
               * The one real difference is time: the matte source is decoded
               * over the TARGET's timeline range rather than at one instant,
               * and both sides carry the same `setpts` shift so the cut lines
               * up frame for frame.
               */
              let layerLabel = `v${i}`;
              const matte = clip.trackMatte;
              if (matte !== undefined) {
                const matteClip = doc.clips[matte.source];
                const matteMedia = matteClip ? doc.media[matteClip.media] : undefined;
                if (matteClip && matteMedia && clipHasPicture(matteClip, matteMedia)) {
                  const mk = ensureInput(matteClip, matteMedia);
                  const matteSteps: string[] = ['setpts=PTS-STARTPTS'];
                  matteSteps.push(...cropBeforeFit(matteClip.crop));
                  for (const fxId of matteClip.fx) {
                    const fx = doc.effects[fxId];
                    if (!fx || fx.type === 'text.animator' || fx.type === 'transform') continue;
                    matteSteps.push(...luts.steps(fx, matteClip.id));
                  }
                  matteSteps.push(fitFilter(seqW, seqH, 'bicubic'));
                  matteSteps.push(...cropAfterFit(matteClip.crop));
                  if (matteClip.mask) matteSteps.push(...maskSteps(matteClip.mask));
                  for (const fxId of matteClip.fx) {
                    const fx = doc.effects[fxId];
                    if (fx?.type === 'transform') matteSteps.push(...luts.steps(fx, matteClip.id));
                  }
                  matteSteps.push(
                    // `\\,` in source is a literal `\,` in the string: ffmpeg's
                    // graph parser splits filter options on `,`, so the comma
                    // inside max() has to reach it escaped. Writing `\,` here
                    // is not an escape TypeScript knows, so it collapses to a
                    // bare comma and the graph fails with "No option name".
                    `pad=w=max(iw\\,${seqW}):h=max(ih\\,${seqH}):x=(ow-iw)/2:y=(oh-ih)/2:color=black@0`,
                    `crop=${seqW}:${seqH}:(iw-ow)/2:(ih-oh)/2`,
                  );
                  matteSteps.push(
                    matte.mode.startsWith('alpha') ? 'format=yuva444p,alphaextract' : 'format=gray',
                  );
                  if (matte.mode.endsWith('_inverted')) matteSteps.push('negate');
                  // The matte carries its OWN start, not the target's: both
                  // are layers on the timeline and alphamerge combines them at
                  // the same timeline instant. Identical starts is the normal
                  // case; where the matte does not cover the target's whole
                  // range the cut is partial, and that is REPORTED below
                  // rather than left for somebody to notice in a render.
                  matteSteps.push(`setpts=PTS+${sec(matteClip.start)}/TB`);
                  filters.push(`[${mk}:v]${matteSteps.join(',')}[mt${i}]`);
                  filters.push(
                    `[v${i}]pad=w=max(iw\\,${seqW}):h=max(ih\\,${seqH}):x=(ow-iw)/2:y=(oh-ih)/2:color=black@0,` +
                      `crop=${seqW}:${seqH}:(iw-ow)/2:(ih-oh)/2,format=yuva444p[mb${i}]`,
                  );
                  filters.push(`[mb${i}][mt${i}]alphamerge[mm${i}]`);
                  layerLabel = `mm${i}`;

                  const matteEnd = toSeconds(add(matteClip.start, matteClip.dur));
                  const targetEnd = toSeconds(add(clip.start, clip.dur));
                  if (
                    toSeconds(matteClip.start) > toSeconds(clip.start) + 1e-6 ||
                    matteEnd + 1e-6 < targetEnd
                  ) {
                    layerWarnings.push(
                      `track matte: ${matteClip.id} covers ` +
                        `${toSeconds(matteClip.start).toFixed(2)}s–${matteEnd.toFixed(2)}s but cuts ` +
                        `${clip.id}, which runs ${toSeconds(clip.start).toFixed(2)}s–` +
                        `${targetEnd.toFixed(2)}s — the layer is uncut outside that overlap`,
                    );
                  }
                }
              }

              const start = sec(clip.start);
              const end = sec(add(clip.start, clip.dur));
              const off = transformOffset(doc, clip, toSeconds(clip.dur) / 2, true);
              const blendMode = clip.blend && clip.blend !== 'normal' ? FFMPEG_BLEND_BY_MODE[clip.blend] : undefined;
              if (blendMode !== undefined) {
                filters.push(
                  `[${layerLabel}]pad=w=max(iw\\,${seqW}):h=max(ih\\,${seqH}):x=(ow-iw)/2:y=(oh-ih)/2:color=black,` +
                    `crop=${seqW}:${seqH}:(iw-ow)/2:(ih-oh)/2[bp${i}]`,
                );
                // Same operand order as the frame server: layer on top,
                // composite below. The clip's time range can no longer be
                // gated with blend's own `enable`, because a disabled filter
                // passes its FIRST input through — which is now the layer,
                // so the layer would cover the whole timeline. Gate an
                // overlay of the blended result instead (the same split +
                // enable pattern adjustment layers use just above).
                filters.push(`[${cur}]split[bs${i}a][bs${i}b]`);
                filters.push(
                  // format=yuv420p: see the frame server's note — without it the
                  // blended alpha plane comes out at 128 and the overlay below
                  // composites the result at half strength.
                  `[bp${i}][bs${i}b]blend=all_mode=${blendMode}:shortest=1,format=yuv420p[bx${i}]`,
                );
                filters.push(
                  `[bs${i}a][bx${i}]overlay=x=0:y=0:eof_action=pass${alphaOverlayOpts(alphaOut)}:` +
                    `enable='gte(t,${start})*lt(t,${end})'[b${i}]`,
                );
              } else {
                filters.push(
                  `[${cur}][${layerLabel}]overlay=x='(W-w)/2+(${off.x})':y='(H-h)/2+(${off.y})':` +
                    `eof_action=pass${alphaOverlayOpts(alphaOut)}:` +
                    `enable='gte(t,${start})*lt(t,${end})'[b${i}]`,
                );
              }
              cur = `b${i}`;
            }
            continue;
          }

          // Chained xfade run. Offset derivation: each segment's timeline
          // length L_j already includes the dur/2 "handle" extension on any
          // side that touches a transition (see transitionSegmentSteps'
          // caller below). Chaining segment j onto the accumulated chain of
          // length `chainedLen` via xfade of duration D consumes D seconds of
          // overlap, so:
          //   offset_j   = chainedLen - D        (xfade starts D before the
          //                                        accumulated chain's end)
          //   chainedLen' = chainedLen + L_j - D  (the overlap is shared, not
          //                                        summed)
          // A hard cut (no transition on that pair) is a D=0 concatenation:
          // chainedLen' = chainedLen + L_j, no overlap. Working the algebra
          // through a run shows chainedLen always equals the sum of the
          // clips' NOMINAL (non-extended) durations seen so far, i.e. the
          // run's true timeline length — the handle extensions cancel out
          // pairwise across each transition.
          const token = runToken++;
          const segLabels: string[] = [];
          const segLens: RationalTime[] = [];
          run.clips.forEach((clip, j) => {
            const media = doc.media[clip.media]!;
            const precedingTr = j > 0 ? run.transitions[j - 1] : undefined;
            const followingTr = j < run.clips.length - 1 ? run.transitions[j] : undefined;
            let timelineDur = clip.dur;
            if (precedingTr) timelineDur = add(timelineDur, halfDur(precedingTr));
            if (followingTr) timelineDur = add(timelineDur, halfDur(followingTr));
            const sourceIn = precedingTr
              ? sub(clip.in, mul(halfDur(precedingTr), clip.speed))
              : clip.in;
            const sourceDur = mul(timelineDur, clip.speed);
            const inputIdx = addTransitionSegmentInput(media, sourceIn, sourceDur, timelineDur);
            const steps = transitionSegmentSteps(doc, clip, media, fps, seqW, seqH, luts);
            const label = `rs${token}_${j}`;
            filters.push(`[${inputIdx}:v]${steps.join(',')}[${label}]`);
            segLabels.push(label);
            segLens.push(timelineDur);
          });

          let curChainLabel = segLabels[0]!;
          let chainedLen = segLens[0]!;
          for (let j = 1; j < run.clips.length; j++) {
            const tr = run.transitions[j - 1];
            const segLabel = segLabels[j]!;
            if (tr) {
              const offset = sub(chainedLen, tr.dur);
              const newLabel = `rx${token}_${j}`;
              filters.push(
                `[${curChainLabel}][${segLabel}]xfade=transition=${XFADE_BY_KIND[tr.kind]}:` +
                  `duration=${sec(tr.dur)}:offset=${sec(offset)}[${newLabel}]`,
              );
              chainedLen = sub(add(chainedLen, segLens[j]!), tr.dur);
              curChainLabel = newLabel;
            } else {
              const newLabel = `rc${token}_${j}`;
              filters.push(`[${curChainLabel}][${segLabel}]concat=n=2:v=1:a=0[${newLabel}]`);
              chainedLen = add(chainedLen, segLens[j]!);
              curChainLabel = newLabel;
            }
          }

          const runStart = run.clips[0]!.start;
          const lastClip = run.clips[run.clips.length - 1]!;
          const runEnd = add(lastClip.start, lastClip.dur);
          const placedLabel = `rp${token}`;
          filters.push(`[${curChainLabel}]setpts=PTS+${sec(runStart)}/TB[${placedLabel}]`);
          const overlayLabel = `rb${token}`;
          filters.push(
            `[${cur}][${placedLabel}]overlay=x=0:y=0:eof_action=pass${alphaOverlayOpts(alphaOut)}:` +
              `enable='gte(t,${sec(runStart)})*lt(t,${sec(runEnd)})'[${overlayLabel}]`,
          );
          cur = overlayLabel;
        }
      }

      const burnCaptions = req.burnCaptions !== false && seq.captionTracks.length > 0;
      const vTail: string[] = [];
      if (burnCaptions) {
        const assPath = join(tmp, 'captions.ass');
        await writeFile(assPath, generateAss(seq), 'utf8');
        vTail.push(`ass=filename='${filterPath(assPath)}'`);
      }
      if (req.fps !== undefined) {
        if (!Number.isFinite(req.fps) || req.fps <= 0) {
          throw new Error(`export fps must be a positive number, got ${req.fps}`);
        }
        // 'interpolate' synthesizes true in-between frames via motion
        // estimation (slow); 'duplicate' (default) repeats/drops frames.
        vTail.push(
          req.fpsMode === 'interpolate'
            ? `minterpolate=fps=${req.fps}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir`
            : `fps=${req.fps}`,
        );
      }
      // COLOUR: the working space out to the delivery space, before the
      // encoder's own pixel format. Empty unless the document asked.
      vTail.push(...colorPlan.outputSteps);
      // The graph's LAST filter sets the output pixel format, and nothing
      // passes `-pix_fmt` — see outputPixFmt() for why one place rather than
      // two. Unchanged for every delivery export: x264 still ends yuv420p.
      vTail.push(
        `format=${outputPixFmt(req.encoder ?? (inferFormat(req.outputPath, req.format) === 'webm' ? 'vp9' : 'x264'), {
          ...(req.alpha !== undefined ? { alpha: req.alpha } : {}),
          ...(req.proresProfile !== undefined ? { proresProfile: req.proresProfile } : {}),
          ...(req.dnxhrProfile !== undefined ? { dnxhrProfile: req.dnxhrProfile } : {}),
        })}`,
      );
      filters.push(`[${cur}]${vTail.join(',')}[vout]`);

      // A transition on a cut also crossfades the audio: both sides extend
      // dur/2 into their handles and fade (equal-power qsin) over the window;
      // the amix sum of the two fades is the crossfade. Clips not touching a
      // transition keep the exact original graph.
      const transitionBeforeClip = (clip: Clip): { dur: RationalTime } | undefined => {
        for (const tr of Object.values(doc.transitions ?? {})) {
          if (tr.track !== clip.track) continue;
          const fromClip = doc.clips[tr.fromClip];
          if (fromClip && cmp(add(fromClip.start, fromClip.dur), clip.start) === 0) {
            return { dur: tr.dur };
          }
        }
        return undefined;
      };

      audioEntries.forEach(({ clip, media }, i) => {
        const track = seq.tracks.find((t) => t.id === clip.track);
        const trAfter = track ? transitionAfterClip(doc, track, clip) : undefined;
        const trBefore = transitionBeforeClip(clip);

        if (!trAfter && !trBefore) {
          const k = ensureInput(clip, media);
          const steps: string[] = ['asetpts=PTS-STARTPTS'];
          steps.push(...atempoChain(clip.speed));
          if (clip.volume !== 1) steps.push(`volume=${clip.volume.toFixed(6)}`);
          steps.push(...audioGainSteps(doc, clip, 0, bakedAnimations));
          steps.push(`aformat=sample_fmts=fltp:sample_rates=${sampleRate}:channel_layouts=stereo`);
          steps.push(`adelay=${Math.round(toSeconds(clip.start) * 1000)}:all=1`);
          filters.push(`[${k}:a]${steps.join(',')}[a${i}]`);
          return;
        }

        const halfBefore: RationalTime = trBefore
          ? { num: trBefore.dur.num, den: trBefore.dur.den * 2 }
          : { num: 0, den: 1 };
        const halfAfter: RationalTime = trAfter
          ? { num: trAfter.dur.num, den: trAfter.dur.den * 2 }
          : { num: 0, den: 1 };
        const extIn = sub(clip.in, mul(halfBefore, clip.speed));
        const extSourceDur = mul(add(add(clip.dur, halfBefore), halfAfter), clip.speed);
        const extStart = sub(clip.start, halfBefore);
        // Extended range differs from the nominal clip range: dedicated input.
        args.push('-ss', sec(extIn), '-t', sec(extSourceDur), '-i', media.path);
        const k = nextInput++;

        const timelineLen = add(add(clip.dur, halfBefore), halfAfter);
        const steps: string[] = ['asetpts=PTS-STARTPTS'];
        steps.push(...atempoChain(clip.speed));
        if (trBefore) {
          steps.push(`afade=t=in:st=0:d=${sec(trBefore.dur)}:curve=qsin`);
        }
        if (trAfter) {
          steps.push(
            `afade=t=out:st=${sec(sub(timelineLen, trAfter.dur))}:d=${sec(trAfter.dur)}:curve=qsin`,
          );
        }
        if (clip.volume !== 1) steps.push(`volume=${clip.volume.toFixed(6)}`);
        // This chain reads halfBefore EARLIER than the clip's own start, so the
        // clip-relative gain curve is shifted by exactly that much.
        steps.push(...audioGainSteps(doc, clip, toSeconds(halfBefore), bakedAnimations));
        steps.push(`aformat=sample_fmts=fltp:sample_rates=${sampleRate}:channel_layouts=stereo`);
        steps.push(`adelay=${Math.max(0, Math.round(toSeconds(extStart) * 1000))}:all=1`);
        filters.push(`[${k}:a]${steps.join(',')}[a${i}]`);
      });
      const aTail = ['apad', `atrim=0:${durS}`, 'asetpts=PTS-STARTPTS', ...loudnormSteps(req, sampleRate)];
      /*
       * THE MIXER. Until this existed every clip's audio went straight into
       * one flat `amix` and a track had no level at all — `feature-spec.md`
       * §12.10's first two rows. The graph is now the shape a mixer actually
       * is:
       *
       *   clips of a track ──amix──▶ track fx ─▶ fader ─▶ pan ──▶ bus ──▶ master
       *
       * Every stage that would be a no-op is skipped, but the SHAPE changed
       * even for a project with no mixer settings — one flat sum became a sum
       * per track and then a sum of tracks. That is arithmetically the same
       * signal (`normalize=0` amix is addition, and addition is associative),
       * which is why the audio tests measure LEVELS rather than compare
       * filter strings.
       */
      const byTrack = new Map<string, string[]>();
      audioEntries.forEach(({ clip }, i) => {
        const list = byTrack.get(clip.track) ?? [];
        list.push(`[a${i}]`);
        byTrack.set(clip.track, list);
      });

      /** Label carrying a track's post-fader signal, once it has been built. */
      const trackOut = new Map<string, string>();
      let mixNode = 0;
      const sum = (inputs: readonly string[], steps: readonly string[]): string => {
        const out = `[m${mixNode++}]`;
        const head =
          inputs.length === 1
            ? `${inputs[0]!}anull`
            : `${inputs.join('')}amix=inputs=${inputs.length}:normalize=0:duration=longest`;
        filters.push(`${head}${steps.length > 0 ? `,${steps.join(',')}` : ''}${out}`);
        return out;
      };

      for (const track of seq.tracks) {
        if (track.kind !== 'audio' && !byTrack.has(track.id)) continue;
        const inputs = byTrack.get(track.id) ?? [];
        // A bus with no sends and a track with no clips both contribute
        // nothing; giving them an `anullsrc` would add a silent input for no
        // reason and lengthen the mix.
        if (inputs.length === 0 && !track.bus) continue;
        if (inputs.length === 0) continue;
        const dropped = unrenderableTrackFx(doc, track);
        if (dropped.length > 0) {
          layerWarnings.push(
            `track ${track.name}: ${dropped.join(', ')} is not an audio effect and was not ` +
              'applied — track fx run in the audio graph, so only audio.* types reach it',
          );
        }
        trackOut.set(track.id, sum(inputs, trackChainSteps(doc, track)));
      }

      // Route post-fader signals into their buses, innermost first. A bus may
      // feed another bus; `routeOrder` returns tracks so that everything
      // feeding a bus is built before the bus itself, which is possible
      // precisely because `set_track_props` refuses a cycle.
      for (const busId of routeOrder(seq)) {
        const bus = seq.tracks.find((t) => t.id === busId);
        if (!bus) continue;
        const sends: string[] = [];
        for (const t of seq.tracks) {
          if (t.output !== busId) continue;
          const label = trackOut.get(t.id);
          if (label === undefined) continue;
          sends.push(label);
          trackOut.delete(t.id);
        }
        const own = trackOut.get(busId);
        if (own !== undefined) {
          sends.push(own);
          trackOut.delete(busId);
        }
        if (sends.length === 0) continue;
        trackOut.set(busId, sum(sends, trackChainSteps(doc, bus)));
      }

      const masters = [...trackOut.values()];
      if (masters.length > 0) {
        const labels = ['[1:a]', ...masters].join('');
        filters.push(
          `${labels}amix=inputs=${masters.length + 1}:normalize=0:duration=longest,` +
            `${aTail.join(',')}[aout]`,
        );
      } else {
        // Silent base only; still pad/trim so audio exactly matches the video duration.
        filters.push(`[1:a]${aTail.join(',')}[aout]`);
      }

      await materializeLogLuts(filters, colorPlan.logCurves, tmp);
      assertFiniteFilters(filters, 'exportSequence');
      await mkdir(dirname(req.outputPath), { recursive: true });
      // libx264 is fine for the dev container; shipped builds route H.264
      // through hardware/OS encoders per the license guardrails (never a
      // bundled GPL x264). NVENC/VP9/containers: buildEncodeArgs above.
      args.push(
        '-filter_complex',
        filters.join(';'),
        '-map',
        '[vout]',
        '-map',
        '[aout]',
        // The sequence's own start timecode is the default, so an export
        // inherits it without anybody having to remember. An explicit
        // req.startTimecode still wins.
        ...buildEncodeArgs(
          {
            ...req,
            ...(req.startTimecode === undefined && seq.settings.startTimecode !== undefined
              ? { startTimecode: seq.settings.startTimecode }
              : {}),
          },
          sampleRate,
        ),
        req.outputPath,
      );
      await luts.writeAll();
      await runFfmpeg(args, 'export');

      const srtPaths: string[] = [];
      if (req.writeSrt) {
        const multiple = seq.captionTracks.length > 1;
        for (const cap of seq.captionTracks) {
          const path = srtPathFor(req.outputPath, cap, multiple);
          await writeFile(path, generateSrt(cap), 'utf8');
          srtPaths.push(path);
        }
      }

      return {
        outputPath: req.outputPath,
        srtPaths,
        durationSeconds: toSeconds(dur),
        wallTimeSeconds: (Date.now() - startedAt) / 1000,
        // Colour declarations this lane does not honour travel with the
        // export, beside the baked animations and the dropped layers. A
        // reserved field is only honest if setting it says so — see
        // render/color-policy.ts.
        ...(bakedAnimations.length > 0 ||
        layerWarnings.length > 0 ||
        nestWarnings.length > 0 ||
        offlineSeen.size > 0 ||
        colorNotes.length > 0
          ? {
              warnings: [
                ...new Set([
                  ...bakedAnimations.map((p) => `animation baked: ${p}`),
                  ...layerWarnings,
                  ...nestWarnings,
                  // Named, not counted. "3 clips were offline" tells an editor
                  // there is a problem; the paths tell them where the drive is.
                  ...[...offlineSeen].map(
                    (id) =>
                      `MEDIA OFFLINE: ${doc.media[id]?.path ?? id} was not found, so a red ` +
                      'placeholder card was rendered in its place. Relink it (apply_edits ' +
                      'relink_media) and export again.',
                  ),
                  ...colorNotes.map((c: string) => `colour: ${c}`),
                ]),
              ],
            }
          : {}),
      };
    } finally {
      await rm(tmp, { recursive: true, force: true });
      await rm(nestScratch, { recursive: true, force: true });
    }
  }
}
