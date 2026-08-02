/**
 * ProjectSession: owns ONE project directory with the layout
 *
 *   <directory>/project.sangam   the document
 *   <directory>/media/           imported copies of source files
 *   <directory>/cache/           derived data (reserved)
 *   <directory>/exports/         rendered outputs (exports + previews)
 *
 * Wraps ProjectStore + FfmpegRenderer + a JobQueue. Every mutating operation
 * auto-saves project.sangam. Safety rules enforced here: source media is
 * never deleted or overwritten; exports never clobber files unless the caller
 * explicitly allows it.
 */

import { access, copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, isAbsolute, join, resolve } from 'node:path';
import {
  FfmpegRenderer,
  ProjectStore,
  importMedia,
  generateAss,
  generateSrt,
  otioDurationSeconds,
  probeMedia,
  sequenceDuration,
  sourceTimeAt,
  writeOtio,
  type ApplyError,
  type ApplyResult,
  type EditOp,
  type ExportRequest,
  type ExportResult,
  type OtioDrop,
  analyzeSync,
} from '@sangam/engine';
import {
  activeSequence,
  add,
  lt,
  lte,
  mul,
  rt,
  sequenceOrActive,
  sub,
  toSeconds,
  type Clip,
  type MediaItem,
  type ProjectSettings,
  type RationalTime,
} from '@sangam/formats';
import { runFfmpeg, sec } from './ffmpeg.js';
import { JobQueue, type Job } from './jobs.js';
import { runTranscribe, type TranscribeOutcome } from './transcribe.js';
import {
  DEFAULT_URL_IMPORT_TIMEOUT_MS,
  UrlImportError,
  downloadToFile,
  type UrlDownloadOptions,
} from './url-import.js';

export { UrlImportError } from './url-import.js';
export {
  DEFAULT_URL_IMPORT_BYTES,
  DEFAULT_URL_IMPORT_TIMEOUT_MS,
  MAX_URL_IMPORT_BYTES,
} from './url-import.js';

async function exists(path: string): Promise<boolean> {
  return access(path)
    .then(() => true)
    .catch(() => false);
}

export interface DiffFrameResult {
  png: Buffer;
  widthPx: number;
  heightPx: number;
  atSeconds: number;
}

export interface PreviewResult {
  path: string;
  startSeconds: number;
  durationSeconds: number;
  widthPx: number;
  heightPx: number;
}

/** One frame of a filmstrip, with both clocks so an agent can act on it. */
export interface FilmstripTile {
  /** Time in the SOURCE media. */
  sourceSeconds: number;
  /** Time on the timeline, when the strip came from a placed clip. */
  timelineSeconds?: number;
}

export interface FilmstripResult {
  png: Buffer;
  widthPx: number;
  heightPx: number;
  tiles: FilmstripTile[];
  mediaId: string;
  clipId?: string;
  /** Source range the strip covers, in seconds. */
  fromSeconds: number;
  toSeconds: number;
}

export interface WaveformResult {
  png: Buffer;
  widthPx: number;
  heightPx: number;
  mediaId: string;
  clipId?: string;
  fromSeconds: number;
  toSeconds: number;
}

/** Addressing for the two source-level vision helpers. */
export interface SourceRangeRequest {
  clipId?: string | undefined;
  mediaId?: string | undefined;
  fromSeconds?: number | undefined;
  toSeconds?: number | undefined;
}

export interface FilmstripRequest extends SourceRangeRequest {
  count?: number | undefined;
  tileWidth?: number | undefined;
}

export interface WaveformRequest extends SourceRangeRequest {
  width?: number | undefined;
  height?: number | undefined;
}

/** Thrown by the vision helpers with a machine-readable code. */
export class MediaVisionError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = 'MediaVisionError';
  }
}

/** Layers with no file on disk: nothing to extract a poster frame from. */
const SOURCELESS_KINDS = new Set(['adjustment', 'text', 'shape']);

const round3 = (n: number): number => Math.round(n * 1000) / 1000;
const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));

export class ProjectSession {
  readonly directory: string;
  readonly store: ProjectStore;
  readonly renderer = new FfmpegRenderer();
  readonly jobs = new JobQueue();

  private constructor(directory: string, store: ProjectStore) {
    this.directory = directory;
    this.store = store;
  }

  get projectPath(): string {
    return join(this.directory, 'project.sangam');
  }
  get mediaDir(): string {
    return join(this.directory, 'media');
  }
  get cacheDir(): string {
    return join(this.directory, 'cache');
  }
  get exportsDir(): string {
    return join(this.directory, 'exports');
  }

  private async ensureLayout(): Promise<void> {
    await mkdir(this.mediaDir, { recursive: true });
    await mkdir(this.cacheDir, { recursive: true });
    await mkdir(this.exportsDir, { recursive: true });
  }

  static async create(
    directory: string,
    name: string,
    settings: ProjectSettings,
    /**
     * `autoConform: false` when the caller NAMED the frame size rather than
     * taking the default — see Sequence.autoConform. Without it, importing
     * 16:9 footage into a project asked for as 1080x1920 silently made it
     * 16:9.
     */
    options: { autoConform?: boolean } = {},
  ): Promise<ProjectSession> {
    const dir = resolve(directory);
    if (await exists(join(dir, 'project.sangam'))) {
      throw new Error(
        `${join(dir, 'project.sangam')} already exists — use open_project, or pick another directory`,
      );
    }
    const session = new ProjectSession(dir, ProjectStore.create(name, settings, options));
    await session.ensureLayout();
    await session.save();
    return session;
  }

  static async open(directory: string): Promise<ProjectSession> {
    const dir = resolve(directory);
    const store = await ProjectStore.load(join(dir, 'project.sangam'));
    const session = new ProjectSession(dir, store);
    await session.ensureLayout();
    return session;
  }

  async save(): Promise<void> {
    await this.store.save(this.projectPath);
  }

  /** Auto-snapshots BEFORE applying; saves on success. Never mutates on failure. */
  async applyEdits(
    ops: EditOp[],
    options?: { description?: string; batchId?: string },
  ): Promise<{ snapshotId: string; outcome: ApplyResult | ApplyError }> {
    const label = `before: ${options?.description ?? `${ops.length} op(s)`}`;
    const snapshotId = this.store.snapshot(label);
    const opts: { description?: string; batchId?: string } = {};
    if (options?.description !== undefined) opts.description = options.description;
    if (options?.batchId !== undefined) opts.batchId = options.batchId;
    const outcome = this.store.applyEdits(ops, opts);
    if (outcome.ok) await this.save();
    return { snapshotId, outcome };
  }

  /** Copy=true duplicates the source into media/ (never overwriting anything). */
  async importMedia(path: string, copy: boolean): Promise<{ id: string; item: MediaItem }> {
    const sourcePath = isAbsolute(path) ? path : resolve(path);
    if (!(await exists(sourcePath))) {
      throw new Error(`file not found: ${sourcePath}`);
    }
    let mediaPath = sourcePath;
    let copied = false;
    if (copy) {
      mediaPath = await this.uniqueMediaDestination(sourcePath);
      await copyFile(sourcePath, mediaPath);
      copied = true;
    }
    try {
      const draft = structuredClone(this.store.doc);
      // Stored absolute: the Phase 0 renderer resolves relative paths against
      // process cwd, not the project directory, so absolute is the correct form.
      const id = await importMedia(draft, mediaPath);
      this.store.replaceDocument(draft, `import media ${basename(mediaPath)}`);
      await this.save();
      const item = this.store.doc.media[id];
      if (!item) throw new Error(`import lost media ${id} (bug)`);
      return { id, item };
    } catch (err) {
      // The copy happens BEFORE the probe (ffprobe needs a file), so a probe
      // failure used to leave an orphan in media/ that no document referenced —
      // invisible in the bin, but there on disk and in the way of the next
      // import of the same name. Roll our own copy back; a file the caller
      // already had on disk is of course left alone.
      if (copied) await rm(mediaPath, { force: true }).catch(() => {});
      throw err;
    }
  }

  /**
   * Doc 01 §6's missing link: put a URL's contents in the media bin.
   *
   * The download is the only new thing here. Once the bytes are on disk they go
   * through the SAME `importMedia` path a dragged file takes — ffprobe, the
   * 5 GB cap, the uniquifying copy into media/, the id mint — so a downloaded
   * asset is indistinguishable from one the user dropped, and nothing
   * downstream needs to know where it came from.
   *
   * Every security decision lives in `url-import.ts`; read the header there
   * before changing this. The short version: https only, no loopback/private
   * hosts, redirects re-checked per hop, the size cap enforced while
   * streaming, the file name derived by us and never taken from the wire, a
   * wall clock on the whole thing, and a partial download deleted rather than
   * kept.
   *
   * `SANGAM_ALLOW_LOCAL_URL_IMPORT=1` in the host environment relaxes the
   * scheme and host checks for local development and the test suite. It is an
   * environment variable on purpose: no command in the Sangam API can set it,
   * so an agent cannot turn it on for itself.
   */
  async importMediaFromUrl(
    url: string,
    options: UrlDownloadOptions = {},
  ): Promise<{
    id: string;
    item: MediaItem;
    fileName: string;
    bytes: number;
    contentType: string | null;
    finalUrl: string;
    redirects: string[];
  }> {
    const envTimeout = Number(process.env['SANGAM_URL_IMPORT_TIMEOUT_MS']);
    const resolved: UrlDownloadOptions = {
      allowLocal: options.allowLocal ?? process.env['SANGAM_ALLOW_LOCAL_URL_IMPORT'] === '1',
      timeoutMs:
        options.timeoutMs ??
        (Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : DEFAULT_URL_IMPORT_TIMEOUT_MS),
      ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
      ...(options.fileName !== undefined ? { fileName: options.fileName } : {}),
    };
    const download = await downloadToFile(url, join(this.cacheDir, 'downloads'), resolved);
    try {
      // PROBE BEFORE IMPORTING, and insist the answer is real media.
      //
      // "ffprobe decides" turned out to be weaker than it sounds, and the test
      // suite caught it: ffmpeg's `image2` demuxer is selected by FILE
      // EXTENSION, not by content, so a shell script served as image/png (and
      // therefore named .png by our own extension chooser) probes "successfully"
      // as an image2 stream with width 0, height 0 and probe_score 50. The
      // engine's probeMedia is happy with that, so without this gate a hostile
      // server could land arbitrary bytes in the user's media/ directory.
      //
      // A picture with no pixels is not a picture. This runs on the URL path
      // only: a file the user picked off their own disk is theirs, and refusing
      // to import something they can see in their file manager would be the
      // wrong kind of strict.
      const probed = await probeMedia(download.path);
      const noPixels = (probed.width ?? 0) <= 0 || (probed.height ?? 0) <= 0;
      const noSound = !probed.hasAudio || toSeconds(probed.dur) <= 0;
      if ((probed.kind === 'image' || probed.kind === 'video') && noPixels) {
        throw new Error(
          `ffprobe read it as ${probed.kind} but reports no picture (${probed.width ?? 0}x${probed.height ?? 0}) ` +
            '— ffmpeg picks its image demuxer by file extension, so this is what a non-media file ' +
            'served under a media Content-Type looks like',
        );
      }
      if (probed.kind === 'audio' && noSound) {
        throw new Error('ffprobe read it as audio but reports no audible stream');
      }
      const { id, item } = await this.importMedia(download.path, true);
      return {
        id,
        item,
        fileName: basename(item.path),
        bytes: download.bytes,
        contentType: download.contentType,
        finalUrl: download.finalUrl,
        redirects: download.redirects,
      };
    } catch (err) {
      // ffprobe rejecting the bytes is the normal case here: the Content-Type
      // said one thing and the file is something else. Say so plainly instead
      // of leaking an ffmpeg command line.
      throw new UrlImportError(
        'url.not_media',
        `downloaded ${download.bytes} bytes from ${download.finalUrl} but they are not media Sangam can ` +
          `read (${err instanceof Error ? err.message : String(err)}). Nothing was added to the project.`,
      );
    } finally {
      // The scratch copy goes whether the import worked or not — media/ has
      // the real one.
      await rm(download.scratchDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async uniqueMediaDestination(sourcePath: string): Promise<string> {
    const ext = extname(sourcePath);
    const stem = basename(sourcePath, ext);
    let candidate = join(this.mediaDir, `${stem}${ext}`);
    for (let n = 2; await exists(candidate); n++) {
      candidate = join(this.mediaDir, `${stem}_${n}${ext}`);
    }
    return candidate;
  }

  resolveMediaPath(item: MediaItem): string {
    return isAbsolute(item.path) ? item.path : resolve(this.directory, item.path);
  }

  async undo(): Promise<boolean> {
    const ok = this.store.undo();
    if (ok) await this.save();
    return ok;
  }

  async restoreSnapshot(snapshotId: string): Promise<boolean> {
    const ok = this.store.restoreSnapshot(snapshotId);
    if (ok) await this.save();
    return ok;
  }

  /** Before (snapshot) on the left, after (current) on the right, via hstack. */
  async diffFrames(at: RationalTime, snapshotId: string, width = 480): Promise<DiffFrameResult> {
    const snap = this.store.getSnapshot(snapshotId);
    if (!snap) throw new Error(`unknown snapshot ${snapshotId} — call list_snapshots`);
    const before = await this.renderer.renderFrame(snap.doc, { at, width });
    const after = await this.renderer.renderFrame(this.store.doc, { at, width });
    const height = Math.max(before.heightPx, after.heightPx);

    const tmp = await mkdtemp(join(tmpdir(), 'sangam-diff-'));
    try {
      const beforePath = join(tmp, 'before.png');
      const afterPath = join(tmp, 'after.png');
      const outPath = join(tmp, 'diff.png');
      await writeFile(beforePath, before.png);
      await writeFile(afterPath, after.png);
      const pad = (label: string, h: number, out: string): string =>
        `[${label}]pad=iw:${height}:0:${Math.floor((height - h) / 2)}:color=black[${out}]`;
      await runFfmpeg([
        '-i',
        beforePath,
        '-i',
        afterPath,
        '-filter_complex',
        [pad('0:v', before.heightPx, 'l'), pad('1:v', after.heightPx, 'r'), '[l][r]hstack=inputs=2[out]'].join(
          ';',
        ),
        '-map',
        '[out]',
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
        widthPx: before.widthPx + after.widthPx,
        heightPx: height,
        atSeconds: toSeconds(at),
      };
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  /**
   * Resolve a clip-or-media request to one media item and a SOURCE range.
   * Used by the two source-level vision helpers below (filmstrip, waveform):
   * both look at the FOOTAGE, not at the composed sequence — that is what
   * makes them different from get_frame / get_contact_sheet.
   */
  private resolveSourceRange(req: SourceRangeRequest): {
    item: MediaItem;
    mediaId: string;
    clip?: Clip;
    from: number;
    to: number;
  } {
    const doc = this.store.doc;
    let clip: Clip | undefined;
    let mediaId: string;
    if (req.clipId !== undefined) {
      clip = doc.clips[req.clipId];
      if (!clip) throw new MediaVisionError('not_found', `unknown clip ${req.clipId} — call get_timeline`);
      mediaId = clip.media;
    } else if (req.mediaId !== undefined) {
      mediaId = req.mediaId;
    } else {
      throw new MediaVisionError('bad_args', 'pass clipId or mediaId');
    }
    const item = doc.media[mediaId];
    if (!item) throw new MediaVisionError('not_found', `unknown media ${mediaId} — call list_media`);
    if (SOURCELESS_KINDS.has(item.kind)) {
      throw new MediaVisionError(
        'virtual_media',
        `${mediaId} is a ${item.kind} layer with no source footage — look at it composited with ` +
          'get_contact_sheet at times inside the clip instead',
      );
    }
    const mediaDur = toSeconds(item.dur);
    let from: number;
    let to: number;
    if (clip) {
      // Through the clip's in-point and speed: what this clip actually plays.
      from = toSeconds(sourceTimeAt(clip, clip.start));
      to = toSeconds(sourceTimeAt(clip, add(clip.start, clip.dur)));
    } else {
      from = req.fromSeconds ?? 0;
      to = req.toSeconds ?? mediaDur;
    }
    from = clamp(from, 0, Math.max(0, mediaDur - 0.05));
    to = clamp(to, from, mediaDur);
    return { item, mediaId, from, to, ...(clip ? { clip } : {}) };
  }

  /**
   * A filmstrip of a CLIP (or a media item): several frames sampled across it,
   * tiled into ONE png — Doc 02 §6.1's get_clip_thumbnails. Frames come from
   * the SOURCE file through the clip's in-point and speed, so this answers
   * "what footage is in this clip / where does the shot change", which the
   * sequence-composite tools cannot.
   *
   * Token budget (Doc 02 §6.2): defaults are 5 tiles at 240 px — far cheaper
   * than one get_frame. Hard caps keep an over-eager call from blowing a host
   * payload limit.
   */
  async filmstrip(req: FilmstripRequest): Promise<FilmstripResult> {
    const { item, mediaId, clip, from, to } = this.resolveSourceRange(req);
    if (item.kind === 'audio') {
      throw new MediaVisionError(
        'no_video',
        `media ${mediaId} has no video stream — use get_waveform_image to see its audio`,
      );
    }
    const count = Math.round(clamp(req.count ?? 5, 1, 8));
    let tileWidth = Math.round(clamp(req.tileWidth ?? 240, 64, 480));
    // Keep the whole strip inside a sane payload no matter what was asked for.
    if (tileWidth * count > 1920) tileWidth = Math.max(64, 2 * Math.floor(1920 / count / 2));

    const span = Math.max(0, to - from);
    // Slice centres, the same convention renderContactSheet uses.
    const times =
      item.kind === 'image'
        ? Array.from({ length: count }, () => 0)
        : Array.from({ length: count }, (_, i) =>
            round3(clamp(from + (span * (2 * i + 1)) / (2 * count), 0, Math.max(0, toSeconds(item.dur) - 0.05))),
          );

    const sourcePath = this.resolveMediaPath(item);
    const cacheDir = join(this.directory, 'cache', 'filmstrips');
    const key = `${mediaId}_${count}x${tileWidth}_${from.toFixed(3)}-${to.toFixed(3)}.png`;
    const cachePath = join(cacheDir, key);
    let png: Buffer;
    try {
      png = await readFile(cachePath);
    } catch {
      await mkdir(cacheDir, { recursive: true });
      const args: string[] = [];
      for (const t of times) {
        // -ss BEFORE -i is the fast keyframe seek; a filmstrip does not need
        // frame-exactness and a 60-item bin has to stay responsive.
        if (item.kind !== 'image') args.push('-ss', t.toFixed(3));
        args.push('-i', sourcePath);
      }
      const labels = times.map((_, i) => `[t${i}]`);
      const chains = times.map((_, i) => `[${i}:v]scale=${tileWidth}:-2:flags=bicubic,setsar=1[t${i}]`);
      const graph =
        count === 1
          ? `${chains[0]!};[t0]null[out]`
          : `${chains.join(';')};${labels.join('')}hstack=inputs=${count}[out]`;
      await runFfmpeg([...args, '-filter_complex', graph, '-map', '[out]', '-frames:v', '1', '-f', 'image2', '-c:v', 'png', cachePath]);
      png = await readFile(cachePath);
    }
    // Read the real geometry out of the PNG header rather than guessing.
    const widthPx = png.readUInt32BE(16);
    const heightPx = png.readUInt32BE(20);
    return {
      png,
      widthPx,
      heightPx,
      mediaId,
      fromSeconds: round3(from),
      toSeconds: round3(to),
      ...(clip ? { clipId: clip.id } : {}),
      tiles: times.map((sourceSeconds, i) => ({
        sourceSeconds,
        ...(clip
          ? {
              timelineSeconds: round3(
                toSeconds(add(clip.start, mul(clip.dur, rt(2 * i + 1, 2 * count)))),
              ),
            }
          : {}),
      })),
    };
  }

  /**
   * Doc 02 §6.1's get_waveform_image: the SHAPE of a clip's (or media item's)
   * audio as a png — where the speech is, where the silences are, whether a
   * take clips. Rendered from the source file over the clip's source range and
   * cached per media+range+size.
   */
  /**
   * MULTICAM SYNC. Analysis only — it reads files and returns numbers; the
   * grouping is `apply_edits { op: 'create_multicam' }`, which takes them.
   *
   * A LOW-CONFIDENCE angle is reported, not refused: a second camera that only
   * caught the tail of the room noise can still be right, and an editor who is
   * told "check this one by eye" is better served than one handed a silent
   * failure or a confident lie.
   */
  async analyzeSync(req: {
    mediaIds: string[];
    maxSeconds?: number | undefined;
    maxOffsetSeconds?: number | undefined;
  }): Promise<{
    angles: Array<{ mediaId: string; offsetSeconds: number; confidence: number; analyzedSeconds: number }>;
    warnings: string[];
  }> {
    const ids = req.mediaIds ?? [];
    if (ids.length < 2) {
      throw new MediaVisionError('bad_args', 'analyze_sync needs at least two media ids');
    }
    const paths: string[] = [];
    for (const id of ids) {
      const item = this.store.doc.media[id];
      if (!item) throw new MediaVisionError('not_found', `no media ${id}`);
      if (!item.hasAudio) {
        throw new MediaVisionError('no_audio', `media ${id} has no audio, so there is nothing to sync on`);
      }
      paths.push(this.resolveMediaPath(item));
    }
    const results = await analyzeSync(paths, {
      ...(req.maxSeconds !== undefined ? { maxSeconds: req.maxSeconds } : {}),
      ...(req.maxOffsetSeconds !== undefined ? { maxOffsetSeconds: req.maxOffsetSeconds } : {}),
    });
    const warnings: string[] = [];
    const angles = results.map((r, i) => {
      if (i > 0 && r.confidence < 4) {
        warnings.push(
          `${ids[i]}: low confidence (${r.confidence.toFixed(1)}) — check this angle by eye, or ` +
            'give it a longer window with maxSeconds',
        );
      }
      return {
        mediaId: ids[i]!,
        offsetSeconds: r.offsetSeconds,
        confidence: r.confidence === Infinity ? 999 : Number(r.confidence.toFixed(2)),
        analyzedSeconds: r.analyzedSeconds,
      };
    });
    return { angles, warnings };
  }

  async waveformImage(req: WaveformRequest): Promise<WaveformResult> {
    const { item, mediaId, clip, from, to } = this.resolveSourceRange(req);
    if (!item.hasAudio) {
      throw new MediaVisionError('no_audio', `media ${mediaId} has no audio stream`);
    }
    const width = Math.round(clamp(req.width ?? 640, 64, 4096));
    const height = Math.round(clamp(req.height ?? 96, 16, 512));
    const dur = Math.max(0.05, to - from);
    const cacheDir = join(this.directory, 'cache', 'waveforms');
    const cachePath = join(
      cacheDir,
      `${mediaId}_${width}x${height}_${from.toFixed(3)}-${to.toFixed(3)}.png`,
    );
    let png: Buffer;
    try {
      png = await readFile(cachePath);
    } catch {
      await mkdir(cacheDir, { recursive: true });
      await runFfmpeg([
        '-ss', from.toFixed(3),
        '-t', dur.toFixed(3),
        '-i', this.resolveMediaPath(item),
        '-filter_complex',
        `aformat=channel_layouts=mono,showwavespic=s=${width}x${height}:colors=#7BC67E`,
        '-frames:v', '1',
        '-f', 'image2',
        '-c:v', 'png',
        cachePath,
      ]);
      png = await readFile(cachePath);
    }
    return {
      png,
      widthPx: width,
      heightPx: height,
      mediaId,
      fromSeconds: round3(from),
      toSeconds: round3(to),
      ...(clip ? { clipId: clip.id } : {}),
    };
  }

  /**
   * Small MP4 of [start, end): export the (downscaled) sequence to a scratch
   * file, then trim with -ss/-t re-encoding for frame accuracy. Correctness
   * over cleverness — the scratch export renders the whole sequence.
   */
  async renderPreview(
    start: RationalTime,
    end: RationalTime,
    width?: number,
    sequence?: string,
  ): Promise<PreviewResult> {
    if (start.num < 0) throw new Error('preview start must be >= 0');
    if (!lt(start, end)) throw new Error('preview end must be after start');
    const doc = structuredClone(this.store.doc);
    const seq = sequenceOrActive(doc, sequence);
    const seqDur = sequenceDuration(doc, seq);
    if (seqDur.num <= 0) throw new Error('sequence is empty — nothing to preview');
    if (lte(seqDur, start)) {
      throw new Error(
        `preview start ${toSeconds(start).toFixed(3)}s is past the sequence end ` +
          `(${toSeconds(seqDur).toFixed(3)}s)`,
      );
    }

    // Downscale by shrinking the sequence frame; composition is proportional.
    const even = (n: number): number => Math.max(2, 2 * Math.round(n / 2));
    const targetW = even(Math.min(width ?? 480, seq.settings.width));
    const targetH = even((targetW * seq.settings.height) / seq.settings.width);
    seq.settings = { ...seq.settings, width: targetW, height: targetH };

    const clampedEnd = lte(seqDur, end) ? seqDur : end;
    const dur = sub(clampedEnd, start);
    const outPath = await this.nextPreviewPath();

    const tmp = await mkdtemp(join(tmpdir(), 'sangam-preview-'));
    try {
      const fullPath = join(tmp, 'full.mp4');
      await this.renderer.exportSequence(doc, { outputPath: fullPath, crf: 23, sequence: seq.id });
      await runFfmpeg([
        '-ss',
        sec(start),
        '-t',
        sec(dur),
        '-i',
        fullPath,
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '23',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-movflags',
        '+faststart',
        outPath,
      ]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
    return {
      path: outPath,
      startSeconds: toSeconds(start),
      durationSeconds: toSeconds(dur),
      widthPx: targetW,
      heightPx: targetH,
    };
  }

  private async nextPreviewPath(): Promise<string> {
    const entries = await readdir(this.exportsDir).catch(() => [] as string[]);
    let next = 1;
    for (const entry of entries) {
      const m = /^preview_(\d+)\.mp4$/.exec(entry);
      if (m) next = Math.max(next, Number(m[1]) + 1);
    }
    return join(this.exportsDir, `preview_${next}.mp4`);
  }

  /**
   * Queue an export job against a snapshot of the current document. Refuses to
   * overwrite an existing file unless overwrite is set; the file name must be
   * a plain name inside exports/. Beyond fileName/overwrite, options pass
   * straight through to the renderer's ExportRequest (encoder, bitrate,
   * container format, output fps + interpolation, audio settings — see
   * engine/src/render/types.ts).
   */
  async startExport(
    options: { fileName: string; overwrite?: boolean } & Omit<ExportRequest, 'outputPath'>,
  ): Promise<{ job: Job; outputPath: string }> {
    const { fileName, overwrite, ...exportOptions } = options;
    if (fileName !== basename(fileName) || fileName.includes('..') || fileName.length === 0) {
      throw new Error(`fileName must be a plain file name inside exports/, got "${fileName}"`);
    }
    const outputPath = join(this.exportsDir, fileName);
    if (!overwrite && (await exists(outputPath))) {
      throw new Error(`${outputPath} already exists — pass overwrite: true to replace it`);
    }
    const doc = structuredClone(this.store.doc);
    const req: ExportRequest = { outputPath };
    for (const [key, value] of Object.entries(exportOptions)) {
      if (value !== undefined) (req as unknown as Record<string, unknown>)[key] = value;
    }
    const job = this.jobs.enqueue('export', async (setProgress): Promise<ExportResult> => {
      setProgress(0.05);
      return this.renderer.exportSequence(doc, req);
    });
    return { job, outputPath };
  }

  /**
   * OpenTimelineIO handoff (Doc 01 §6 · docs/engineering/interchange.md).
   *
   * SYNCHRONOUS, not a job: `toOtio` is a pure walk over the document and
   * takes milliseconds, so queueing it would make every caller poll for
   * something already done.
   *
   * The output is UNIQUIFIED rather than overwritten — the same discipline as
   * media imports and LUTs. A one-click handoff must not fail on the second
   * click, and must not destroy the `.otio` somebody already sent to an
   * editor.
   *
   * `dropped[]` comes back untouched: it is as much the deliverable as the
   * file, because the person opening this in Resolve has to be told what OTIO
   * could not carry.
   */
  async exportOtio(
    options: {
      fileName?: string | undefined;
      rate?: number | undefined;
      sequence?: string | undefined;
    } = {},
  ): Promise<{
    path: string;
    fileName: string;
    durationSeconds: number;
    warnings: string[];
    dropped: OtioDrop[];
    roundTrip: false;
  }> {
    const { fileName, rate, sequence } = options;
    if (rate !== undefined && (!Number.isFinite(rate) || rate <= 0)) {
      throw new Error(`rate must be a positive number (the timebase, e.g. 30 or 1000), got ${String(rate)}`);
    }
    const requested = fileName ?? 'timeline.otio';
    if (requested !== basename(requested) || requested.includes('..') || requested.length === 0) {
      throw new Error(`fileName must be a plain file name inside exports/, got "${requested}"`);
    }
    const stem = requested.replace(/\.otio$/i, '') || 'timeline';
    await mkdir(this.exportsDir, { recursive: true });
    let target = join(this.exportsDir, `${stem}.otio`);
    for (let n = 2; await exists(target); n++) {
      target = join(this.exportsDir, `${stem}_${n}.otio`);
    }
    const result = await writeOtio(this.store.doc, target, {
      baseDir: this.directory,
      ...(sequence !== undefined ? { sequence } : {}),
      ...(rate !== undefined ? { rate } : {}),
    });
    return {
      path: result.outputPath,
      fileName: basename(result.outputPath),
      durationSeconds: Math.round(otioDurationSeconds(this.store.doc) * 1000) / 1000,
      warnings: result.warnings,
      dropped: result.dropped,
      roundTrip: false,
    };
  }

  /**
   * Write ONE caption track out as `.srt` or `.ass` — the outbound half of
   * Doc 01 §6's subtitle interchange.
   *
   * A document walk, not a job: `start_export { writeSrt: true }` already
   * produces a sidecar, but it re-encodes the whole programme to do it, which
   * is minutes of work for a few kilobytes of text. Uniquified rather than
   * overwritten, like the OTIO handoff and LUT imports — a second click must
   * not destroy the file somebody already uploaded.
   *
   * ASS is generated from a SEQUENCE rather than a track because that is what
   * carries the frame size the style positions against; when a specific track
   * is asked for, the sequence is narrowed to it first so the file contains
   * that track alone.
   */
  async exportCaptions(options: {
    captionTrackId?: string | undefined;
    format?: 'srt' | 'ass' | undefined;
    fileName?: string | undefined;
    sequence?: string | undefined;
  }): Promise<{ path: string; fileName: string; format: 'srt' | 'ass'; lineCount: number; bytes: number }> {
    const format = options.format ?? 'srt';
    const seq = sequenceOrActive(this.store.doc, options.sequence);
    const tracks =
      options.captionTrackId === undefined
        ? seq.captionTracks
        : seq.captionTracks.filter((t) => t.id === options.captionTrackId);
    if (tracks.length === 0) {
      throw new Error(
        options.captionTrackId === undefined
          ? 'this sequence has no caption track to export'
          : `no caption track ${options.captionTrackId} in this sequence`,
      );
    }
    const track = tracks[0]!;
    if (track.items.length === 0) throw new Error(`caption track ${track.id} has no words`);

    const requested = options.fileName ?? 'captions';
    if (requested !== basename(requested) || requested.includes('..') || requested.length === 0) {
      throw new Error(`fileName must be a plain file name inside exports/, got "${requested}"`);
    }
    const stem = requested.replace(/\.(srt|ass|vtt)$/i, '') || 'captions';
    await mkdir(this.exportsDir, { recursive: true });
    let target = join(this.exportsDir, `${stem}.${format}`);
    for (let n = 2; await exists(target); n++) {
      target = join(this.exportsDir, `${stem}_${n}.${format}`);
    }

    const text =
      format === 'srt'
        ? generateSrt(track)
        : generateAss({ ...seq, captionTracks: [track] });
    await writeFile(target, text, 'utf8');
    return {
      path: target,
      fileName: basename(target),
      format,
      // \r?\n on both, because a subtitle file written on Windows — or by any
      // of the tools that emit CRLF regardless of platform — separates its
      // blocks with \r\n\r\n, which /\n\n+/ does not match. The count would
      // then come back 1 for a file with a hundred cues. The parser in
      // engine/src/interchange/subtitles.ts already gets this right; only the
      // reported statistic did not, and a wrong number reported confidently is
      // the failure mode this project refuses.
      lineCount:
        format === 'srt'
          ? text.split(/(?:\r?\n){2,}/).filter((b) => b.trim()).length
          : text.split(/\r?\n/).filter((l) => l.startsWith('Dialogue:')).length,
      bytes: Buffer.byteLength(text, 'utf8'),
    };
  }

  get lutsDir(): string {
    return join(this.directory, 'luts');
  }

  /**
   * Store an uploaded .cube LUT under <project>/luts/ (never overwriting an
   * existing file — the name is uniquified like media imports) and return its
   * absolute path for use in a color.lut effect.
   */
  async importLut(fileName: string, bytes: Buffer): Promise<{ path: string; fileName: string }> {
    const name = basename(fileName);
    if (name !== fileName || name.length === 0 || name.includes('..')) {
      throw new Error(`LUT fileName must be a plain file name, got "${fileName}"`);
    }
    if (extname(name).toLowerCase() !== '.cube') {
      throw new Error(`only .cube LUTs are supported, got "${name}"`);
    }
    // Cheap sanity check so a mis-picked file fails at import, not at render.
    const head = bytes.subarray(0, 4096).toString('utf8');
    if (!/^\s*(TITLE|LUT_3D_SIZE|LUT_1D_SIZE|DOMAIN_MIN|#)/m.test(head)) {
      throw new Error(`"${name}" does not look like a .cube LUT (no LUT_3D_SIZE/TITLE header found)`);
    }
    await mkdir(this.lutsDir, { recursive: true });
    const ext = extname(name);
    const stem = basename(name, ext);
    let candidate = join(this.lutsDir, name);
    for (let n = 2; await exists(candidate); n++) {
      candidate = join(this.lutsDir, `${stem}_${n}${ext}`);
    }
    await writeFile(candidate, bytes);
    return { path: candidate, fileName: basename(candidate) };
  }

  /** LUTs previously imported into <project>/luts/, name-sorted. */
  async listLuts(): Promise<Array<{ fileName: string; path: string }>> {
    const entries = await readdir(this.lutsDir).catch(() => [] as string[]);
    return entries
      .filter((e) => extname(e).toLowerCase() === '.cube')
      .sort()
      .map((e) => ({ fileName: e, path: join(this.lutsDir, e) }));
  }

  /**
   * Generate a 720p all-intra scrubbing proxy for a media item (Doc 01 §4.4).
   * Runs on the job queue; on success the document's media entry gains a
   * proxy path and draft-quality frame renders switch to it automatically.
   */
  makeProxy(mediaId: string, onMutated?: () => void): Job {
    const item = this.store.doc.media[mediaId];
    if (!item) throw new Error(`unknown media ${mediaId} — call list_media`);
    if (item.kind !== 'video') throw new Error(`media ${mediaId} is ${item.kind}; proxies are for video`);
    const sourcePath = this.resolveMediaPath(item);
    const proxyDir = join(this.directory, 'cache', 'proxies');
    const proxyPath = join(proxyDir, `${mediaId}_720.mp4`);

    return this.jobs.enqueue('proxy', async (setProgress) => {
      setProgress(0.05);
      await mkdir(proxyDir, { recursive: true });
      // All-intra (g=1) so every frame is a seek point — instant scrubbing.
      await runFfmpeg([
        '-i', sourcePath,
        '-vf', 'scale=-2:720',
        '-c:v', 'libx264', '-g', '1', '-crf', '23', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '128k',
        proxyPath,
      ]);
      setProgress(0.9);
      const doc = structuredClone(this.store.doc);
      const media = doc.media[mediaId];
      if (media) {
        media.proxy = proxyPath;
        this.store.replaceDocument(doc, `proxy ready for ${mediaId}`);
        await this.save();
        onMutated?.();
      }
      return { mediaId, proxyPath };
    });
  }

  /** Runs through the job queue (visible in get_job_status) but awaits the result. */
  async transcribe(mediaId: string, backend: string, langMode: string): Promise<TranscribeOutcome> {
    const item = this.store.doc.media[mediaId];
    if (!item) throw new Error(`unknown media ${mediaId} — call list_media`);
    if (item.kind === 'image') throw new Error(`media ${mediaId} is an image; nothing to transcribe`);
    const mediaPath = this.resolveMediaPath(item);
    const job = this.jobs.enqueue('transcribe', async (setProgress) => {
      setProgress(0.05);
      return runTranscribe(mediaPath, backend, langMode);
    });
    const settled = await this.jobs.settle(job.id);
    if (settled.state === 'error') {
      throw new Error(settled.error ?? 'transcription failed');
    }
    return settled.result as TranscribeOutcome;
  }
}
