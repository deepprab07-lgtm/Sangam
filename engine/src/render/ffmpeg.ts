/**
 * FfmpegRenderer: Phase 0 renderer executing via the ffmpeg CLI.
 *
 * Composition rules (shared by renderFrame and exportSequence):
 *  - Black base at the sequence size; video tracks composite bottom-up.
 *  - Each source is cropped first (crop fractions of the SOURCE frame; the
 *    rounded-corner radius needs an alpha mask the CLI compositor doesn't do
 *    yet and is ignored in Phase 0), then scaled to FIT inside the sequence
 *    frame preserving aspect (centered, letterboxed), then overlaid.
 *  - Captions burn in via a generated ASS file and the libass "ass" filter.
 *
 * Determinism: inputs and filters are emitted in stable order (tracks
 * bottom-up, clips by start time), all numbers are fixed-point formatted, and
 * no wall-clock value enters the composition. For the same document and
 * request the command line is identical apart from the mkdtemp scratch
 * directory, and the rendered bytes are identical.
 */

import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import { promisify } from 'node:util';
import {
  add,
  cmp,
  mul,
  rt,
  sub,
  toSeconds,
  type CaptionTrack,
  type Clip,
  type CropParams,
  type MediaItem,
  type RationalTime,
  type SangamDocument,
  type Track,
} from '@sangam/formats';
import { clipAt, sequenceDuration, sourceTimeAt, videoTracksBottomUp } from '../timeline.js';
import { effectFilters } from './effects.js';
import { XFADE_BY_KIND, transitionAt } from './transitions.js';
import { generateAss } from './ass.js';
import { generateSrt } from './srt.js';
import type {
  ContactSheetRequest,
  ScopeRequest,
  ExportRequest,
  ExportResult,
  FrameRequest,
  FrameResult,
  Renderer,
} from './types.js';

const execFileAsync = promisify(execFile);

async function runFfmpeg(args: string[]): Promise<void> {
  const full = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args];
  try {
    await execFileAsync('ffmpeg', full, { maxBuffer: 64 * 1024 * 1024 });
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr ?? '';
    throw new Error(`ffmpeg failed: ${stderr.trim() || (err as Error).message}`);
  }
}

/** Fixed-point seconds for ffmpeg arguments and filter expressions. */
function sec(t: RationalTime): string {
  return toSeconds(t).toFixed(6);
}

/** Crop fractions of the source frame, applied BEFORE scaling. Radius ignored (Phase 0). */
/**
 * Escape a filesystem path for use inside a quoted ffmpeg filter option
 * (e.g. ass=filename='...'). The filtergraph parser treats ':' as an option
 * separator and '\' as an escape even inside quotes, so Windows paths like
 * C:\Users\... break unescaped. Forward slashes are valid path separators on
 * Windows APIs, and the drive colon needs a backslash escape.
 */
function filterPath(p: string): string {
  return p.replaceAll('\\', '/').replaceAll(':', '\\:');
}

function cropFilter(crop: CropParams): string {
  const w = Math.max(0.01, 1 - crop.left - crop.right);
  const h = Math.max(0.01, 1 - crop.top - crop.bottom);
  return (
    `crop=iw*${w.toFixed(6)}:ih*${h.toFixed(6)}:` +
    `iw*${crop.left.toFixed(6)}:ih*${crop.top.toFixed(6)}`
  );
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

/** Visible clips at time t, bottom-up. Muted video tracks are hidden. */
function activeVideoClipsAt(doc: SangamDocument, at: RationalTime): ClipWithMedia[] {
  const active: ClipWithMedia[] = [];
  for (const track of videoTracksBottomUp(doc)) {
    if (track.muted) continue;
    const clip = clipAt(doc, track, at);
    if (!clip) continue;
    const media = doc.media[clip.media];
    // Audio media has no picture to composite.
    if (!media || media.kind === 'audio') continue;
    active.push({ clip, media });
  }
  return active;
}

function srtPathFor(outputPath: string, cap: CaptionTrack, multiple: boolean): string {
  const ext = extname(outputPath);
  const base = ext ? outputPath.slice(0, -ext.length) : outputPath;
  return multiple ? `${base}.${cap.id}.srt` : `${base}.srt`;
}

export class FfmpegRenderer implements Renderer {
  async renderFrame(doc: SangamDocument, req: FrameRequest): Promise<FrameResult> {
    const { width: seqW, height: seqH, fps } = doc.settings;
    // Never upscale beyond the sequence size.
    const outW = Math.min(req.width ?? 1280, seqW);
    const outH = Math.max(1, Math.round((outW * seqH) / seqW));
    const flags = req.quality === 'draft' ? 'fast_bilinear' : 'bicubic';

    const tmp = await mkdtemp(join(tmpdir(), 'sangam-frame-'));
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

      /** Per-clip chain up to (not including) placement: rebase, crop, fx. */
      const clipSteps = (clip: (typeof doc.clips)[string]): string[] => {
        const steps: string[] = ['setpts=PTS-STARTPTS'];
        if (clip.crop) steps.push(cropFilter(clip.crop));
        for (const fxId of clip.fx) {
          const effect = doc.effects[fxId];
          if (effect) steps.push(...effectFilters(effect));
        }
        return steps;
      };

      const addClipInput = (clip: (typeof doc.clips)[string], media: MediaItem, at: RationalTime): number => {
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

      for (const track of videoTracksBottomUp(doc)) {
        if (track.muted) continue;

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
          const a = addClipInput(fromClip, fromMedia, windowStart);
          const b = addClipInput(toClip, toMedia, windowStart);
          const pad = `,pad=${seqW}:${seqH}:(ow-iw)/2:(oh-ih)/2:black,fps=${fps.num}/${fps.den},format=yuv420p`;
          filters.push(`[${a}:v]${clipSteps(fromClip).join(',')},${fitFilter(seqW, seqH, flags)}${pad}[ta${inputIndex}]`);
          filters.push(`[${b}:v]${clipSteps(toClip).join(',')},${fitFilter(seqW, seqH, flags)}${pad}[tb${inputIndex}]`);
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
        const media = doc.media[clip.media];
        if (!media || media.kind === 'audio') continue;
        const k = addClipInput(clip, media, req.at);
        filters.push(`[${k}:v]${clipSteps(clip).join(',')},${fitFilter(seqW, seqH, flags)}[s${k}]`);
        filters.push(`[${cur}][s${k}]overlay=x=(W-w)/2:y=(H-h)/2[o${k}]`);
        cur = `o${k}`;
      }

      const tail: string[] = [];
      if (req.includeCaptions !== false && doc.captionTracks.length > 0) {
        const assPath = join(tmp, 'captions.ass');
        await writeFile(assPath, generateAss(doc), 'utf8');
        // The composed frame carries PTS 0; shift it to the requested timeline
        // time so the ass filter picks the events active at that time.
        tail.push(`setpts=PTS+${sec(req.at)}/TB`, `ass=filename='${filterPath(assPath)}'`);
      }
      tail.push(`scale=${outW}:${outH}:flags=${flags}`);
      filters.push(`[${cur}]${tail.join(',')}[out]`);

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
      await runFfmpeg(args);
      const png = await readFile(outPath);
      return { png, widthPx: outW, heightPx: outH, atSeconds: toSeconds(req.at) };
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  async renderScope(doc: SangamDocument, req: ScopeRequest): Promise<FrameResult> {
    // Two passes keep this simple and exact: compose the frame at full
    // sequence resolution, then run ffmpeg's video-analysis filter over it.
    const frame = await this.renderFrame(doc, {
      at: req.at,
      width: doc.settings.width,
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
    const columns = Math.max(1, req.columns ?? 3);
    const tileWidth = req.tileWidth ?? 426;
    let times: RationalTime[];
    if (req.times && req.times.length > 0) {
      // Row-major by time: explicit times sort ascending.
      times = [...req.times].sort(cmp);
    } else {
      const count = Math.max(1, req.count ?? 9);
      const dur = sequenceDuration(doc);
      // Frame centers of `count` equal slices: dur * (2i+1) / (2*count).
      times = Array.from({ length: count }, (_, i) => mul(dur, rt(2 * i + 1, 2 * count)));
    }
    const rows = Math.max(1, Math.ceil(times.length / columns));

    const tmp = await mkdtemp(join(tmpdir(), 'sangam-sheet-'));
    try {
      let tileW = 0;
      let tileH = 0;
      for (let i = 0; i < times.length; i++) {
        const frame = await this.renderFrame(doc, { at: times[i]!, width: tileWidth });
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

  async exportSequence(doc: SangamDocument, req: ExportRequest): Promise<ExportResult> {
    const startedAt = Date.now(); // wall-time reporting only, never composition
    const { width: seqW, height: seqH, fps, sampleRate } = doc.settings;
    const dur = sequenceDuration(doc);
    if (dur.num <= 0) {
      throw new Error('exportSequence: sequence is empty (zero duration)');
    }
    const durS = sec(dur);

    // Visible video clips, bottom-up track order then start order.
    const videoEntries: ClipWithMedia[] = [];
    for (const track of videoTracksBottomUp(doc)) {
      if (track.muted) continue;
      for (const clip of clipsByStart(doc, track)) {
        const media = doc.media[clip.media];
        if (!media || media.kind === 'audio') continue;
        videoEntries.push({ clip, media });
      }
    }
    // Audible clips across all unmuted tracks (video-track clips may carry audio).
    const audioEntries: ClipWithMedia[] = [];
    for (const track of doc.tracks) {
      if (track.muted) continue;
      for (const clip of clipsByStart(doc, track)) {
        const media = doc.media[clip.media];
        if (!media || !media.hasAudio || clip.volume <= 0) continue;
        audioEntries.push({ clip, media });
      }
    }

    const tmp = await mkdtemp(join(tmpdir(), 'sangam-export-'));
    try {
      const args: string[] = [
        '-f',
        'lavfi',
        '-t',
        durS,
        '-i',
        `color=c=black:s=${seqW}x${seqH}:r=${fps.num}/${fps.den}`,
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
        if (media.kind === 'image') {
          args.push('-loop', '1', '-t', sec(clip.dur), '-i', media.path);
        } else {
          args.push('-ss', sec(clip.in), '-t', sec(mul(clip.dur, clip.speed)), '-i', media.path);
        }
        const idx = nextInput++;
        inputIndexByClip.set(clip.id, idx);
        return idx;
      };

      const filters: string[] = [];
      let cur = '0:v';
      videoEntries.forEach(({ clip, media }, i) => {
        const k = ensureInput(clip, media);
        const steps: string[] = [];
        if (media.kind !== 'image' && (clip.speed.num !== 1 || clip.speed.den !== 1)) {
          // Retime the trimmed segment: speed s maps source PTS p to p/s.
          steps.push(`setpts=(PTS-STARTPTS)*${clip.speed.den}/${clip.speed.num}`);
        } else {
          steps.push('setpts=PTS-STARTPTS');
        }
        steps.push(`fps=${fps.num}/${fps.den}`);
        if (clip.crop) steps.push(cropFilter(clip.crop));
        for (const fxId of clip.fx) {
          const effect = doc.effects[fxId];
          if (effect) steps.push(...effectFilters(effect));
        }
        steps.push(fitFilter(seqW, seqH, 'bicubic'));
        steps.push(`setpts=PTS+${sec(clip.start)}/TB`);
        filters.push(`[${k}:v]${steps.join(',')}[v${i}]`);
        const start = sec(clip.start);
        const end = sec(add(clip.start, clip.dur));
        filters.push(
          `[${cur}][v${i}]overlay=x=(W-w)/2:y=(H-h)/2:eof_action=pass:` +
            `enable='gte(t,${start})*lt(t,${end})'[b${i}]`,
        );
        cur = `b${i}`;
      });

      const burnCaptions = req.burnCaptions !== false && doc.captionTracks.length > 0;
      const vTail: string[] = [];
      if (burnCaptions) {
        const assPath = join(tmp, 'captions.ass');
        await writeFile(assPath, generateAss(doc), 'utf8');
        vTail.push(`ass=filename='${filterPath(assPath)}'`);
      }
      vTail.push('format=yuv420p');
      filters.push(`[${cur}]${vTail.join(',')}[vout]`);

      audioEntries.forEach(({ clip, media }, i) => {
        const k = ensureInput(clip, media);
        const steps: string[] = ['asetpts=PTS-STARTPTS'];
        steps.push(...atempoChain(clip.speed));
        if (clip.volume !== 1) steps.push(`volume=${clip.volume.toFixed(6)}`);
        steps.push(`aformat=sample_fmts=fltp:sample_rates=${sampleRate}:channel_layouts=stereo`);
        steps.push(`adelay=${Math.round(toSeconds(clip.start) * 1000)}:all=1`);
        filters.push(`[${k}:a]${steps.join(',')}[a${i}]`);
      });
      if (audioEntries.length > 0) {
        const labels = ['[1:a]', ...audioEntries.map((_, i) => `[a${i}]`)].join('');
        filters.push(
          `${labels}amix=inputs=${audioEntries.length + 1}:normalize=0:duration=longest,` +
            `apad,atrim=0:${durS},asetpts=PTS-STARTPTS[aout]`,
        );
      } else {
        // Silent base only; still pad/trim so audio exactly matches the video duration.
        filters.push(`[1:a]apad,atrim=0:${durS},asetpts=PTS-STARTPTS[aout]`);
      }

      await mkdir(dirname(req.outputPath), { recursive: true });
      args.push(
        '-filter_complex',
        filters.join(';'),
        '-map',
        '[vout]',
        '-map',
        '[aout]',
        // libx264 is fine for the dev container; shipped builds route H.264
        // through hardware/OS encoders per the license guardrails (never a
        // bundled GPL x264).
        '-c:v',
        'libx264',
        '-crf',
        String(req.crf ?? 20),
        '-preset',
        'veryfast',
        '-movflags',
        '+faststart',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-ar',
        String(sampleRate),
        req.outputPath,
      );
      await runFfmpeg(args);

      const srtPaths: string[] = [];
      if (req.writeSrt) {
        const multiple = doc.captionTracks.length > 1;
        for (const cap of doc.captionTracks) {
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
      };
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }
}
