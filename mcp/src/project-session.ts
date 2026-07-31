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
  sequenceDuration,
  type ApplyError,
  type ApplyResult,
  type EditOp,
  type ExportRequest,
  type ExportResult,
} from '@sangam/engine';
import {
  lt,
  lte,
  sub,
  toSeconds,
  type MediaItem,
  type ProjectSettings,
  type RationalTime,
} from '@sangam/formats';
import { runFfmpeg, sec } from './ffmpeg.js';
import { JobQueue, type Job } from './jobs.js';
import { runTranscribe, type TranscribeOutcome } from './transcribe.js';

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

  static async create(directory: string, name: string, settings: ProjectSettings): Promise<ProjectSession> {
    const dir = resolve(directory);
    if (await exists(join(dir, 'project.sangam'))) {
      throw new Error(
        `${join(dir, 'project.sangam')} already exists — use open_project, or pick another directory`,
      );
    }
    const session = new ProjectSession(dir, ProjectStore.create(name, settings));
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
    if (copy) {
      mediaPath = await this.uniqueMediaDestination(sourcePath);
      await copyFile(sourcePath, mediaPath);
    }
    const draft = structuredClone(this.store.doc);
    // Stored absolute: the Phase 0 renderer resolves relative paths against
    // process cwd, not the project directory, so absolute is the correct form.
    const id = await importMedia(draft, mediaPath);
    this.store.replaceDocument(draft, `import media ${basename(mediaPath)}`);
    await this.save();
    const item = this.store.doc.media[id];
    if (!item) throw new Error(`import lost media ${id} (bug)`);
    return { id, item };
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
   * Small MP4 of [start, end): export the (downscaled) sequence to a scratch
   * file, then trim with -ss/-t re-encoding for frame accuracy. Correctness
   * over cleverness — the scratch export renders the whole sequence.
   */
  async renderPreview(start: RationalTime, end: RationalTime, width?: number): Promise<PreviewResult> {
    if (start.num < 0) throw new Error('preview start must be >= 0');
    if (!lt(start, end)) throw new Error('preview end must be after start');
    const doc = structuredClone(this.store.doc);
    const seqDur = sequenceDuration(doc);
    if (seqDur.num <= 0) throw new Error('sequence is empty — nothing to preview');
    if (lte(seqDur, start)) {
      throw new Error(
        `preview start ${toSeconds(start).toFixed(3)}s is past the sequence end ` +
          `(${toSeconds(seqDur).toFixed(3)}s)`,
      );
    }

    // Downscale by shrinking the sequence frame; composition is proportional.
    const even = (n: number): number => Math.max(2, 2 * Math.round(n / 2));
    const targetW = even(Math.min(width ?? 480, doc.settings.width));
    const targetH = even((targetW * doc.settings.height) / doc.settings.width);
    doc.settings = { ...doc.settings, width: targetW, height: targetH };

    const clampedEnd = lte(seqDur, end) ? seqDur : end;
    const dur = sub(clampedEnd, start);
    const outPath = await this.nextPreviewPath();

    const tmp = await mkdtemp(join(tmpdir(), 'sangam-preview-'));
    try {
      const fullPath = join(tmp, 'full.mp4');
      await this.renderer.exportSequence(doc, { outputPath: fullPath, crf: 23 });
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
