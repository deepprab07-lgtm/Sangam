/**
 * AI jobs — shared argv builder + Python CLI runner + job-queue integration
 * for run_ai_job / estimate_ai_job (contract: docs/engineering/ai-jobs.md).
 *
 * Used by BOTH the desktop host (apps/desktop/src/host/ai-jobs.ts, via the
 * '@sangam/mcp/ai-jobs' subpath export) and the MCP standalone server
 * (server.ts) so argv shape and job semantics never drift between the two.
 *
 * Each ai-worker module is `python -m sangam_ai.<module> --input PATH [...]`:
 * JSON result on stdout, one-line {"error":{"code","message"}} on stderr +
 * exit 1 on failure. Media-producing kinds (enhance, voice, reframe) write
 * their output to an explicit --out path and get auto-imported as new
 * project media on success; data kinds (beats, clips, silence) return JSON
 * that becomes the job result directly.
 */

import { execFile, spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { promisify } from 'node:util';
import { fromSeconds } from '@sangam/formats';
import type { Job } from './jobs.js';
import type { ProjectSession } from './project-session.js';
import { AI_WORKER_SRC, PYTHON, runTranscribe } from './transcribe.js';

const execFileAsync = promisify(execFile);

export type AiJobKind = 'enhance' | 'voice' | 'reframe' | 'background' | 'beats' | 'clips' | 'silence';

export const AI_JOB_KINDS: readonly AiJobKind[] = ['enhance', 'voice', 'reframe', 'background', 'beats', 'clips', 'silence'];

/** Kinds supporting --estimate-only per docs/engineering/ai-jobs.md. */
export const ESTIMATABLE_KINDS: ReadonlySet<AiJobKind> = new Set<AiJobKind>(['enhance', 'background']);

/** Kinds whose success produces new media that should be auto-imported. */
export const MEDIA_PRODUCING_KINDS: ReadonlySet<AiJobKind> = new Set<AiJobKind>(['enhance', 'voice', 'reframe', 'background']);

const MODULE_BY_KIND: Record<AiJobKind, string> = {
  enhance: 'sangam_ai.enhance',
  voice: 'sangam_ai.voice',
  reframe: 'sangam_ai.reframe',
  background: 'sangam_ai.background',
  beats: 'sangam_ai.beats',
  clips: 'sangam_ai.clips',
  silence: 'sangam_ai.silence',
};

export class AiJobError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export interface AiWordInput {
  text: string;
  /** Seconds. */
  start: number;
  /** Seconds. */
  dur: number;
  line?: number;
}

/** Union of every kind's params, all optional — each buildAiJobArgv branch reads only its own fields. */
export interface AiJobParams {
  mode?: string;
  profile?: string;
  targetLufs?: number;
  target?: string;
  strategy?: string;
  minBpm?: number;
  maxBpm?: number;
  count?: number;
  minDur?: number;
  maxDur?: number;
  threshold?: number;
  minDuration?: number;
  words?: AiWordInput[];
  [key: string]: unknown;
}

function str(v: unknown, fallback: string): string {
  return typeof v === 'string' && v.length > 0 ? v : fallback;
}
function num(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

/** Output extension mirrors the source file's; falls back to mp4. */
export function outputExtFor(mediaPath: string): string {
  const ext = extname(mediaPath).replace(/^\./, '').toLowerCase();
  return ext.length > 0 ? ext : 'mp4';
}

export interface BuildArgvOptions {
  mediaPath?: string;
  outputPath?: string;
  wordsPath?: string;
  params: AiJobParams;
  estimateOnly?: boolean;
}

/** Builds the module argv (everything after `-m sangam_ai.<module>`) for one job kind. */
export function buildAiJobArgv(kind: AiJobKind, opts: BuildArgvOptions): string[] {
  const { mediaPath, outputPath, wordsPath, params, estimateOnly } = opts;
  switch (kind) {
    case 'enhance': {
      if (mediaPath === undefined) throw new AiJobError('bad_args', 'enhance requires a media path');
      // sangam_ai.enhance's argparse marks --out required unconditionally
      // (even with --estimate-only, which never reads it) — always supply one.
      if (outputPath === undefined) throw new AiJobError('bad_args', 'enhance requires an output path');
      const argv = ['--input', mediaPath, '--mode', str(params['mode'], 'smooth60'), '--out', outputPath];
      if (estimateOnly) argv.push('--estimate-only');
      return argv;
    }
    case 'voice': {
      if (mediaPath === undefined) throw new AiJobError('bad_args', 'voice requires a media path');
      if (outputPath === undefined) throw new AiJobError('bad_args', 'voice requires an output path');
      return [
        '--input',
        mediaPath,
        '--profile',
        str(params['profile'], 'clean'),
        '--target-lufs',
        String(num(params['targetLufs'], -14)),
        '--out',
        outputPath,
      ];
    }
    case 'reframe': {
      if (mediaPath === undefined) throw new AiJobError('bad_args', 'reframe requires a media path');
      if (outputPath === undefined) throw new AiJobError('bad_args', 'reframe requires an output path');
      return [
        '--input',
        mediaPath,
        '--target',
        str(params['target'], '9x16'),
        '--strategy',
        str(params['strategy'], 'auto'),
        '--out',
        outputPath,
      ];
    }
    case 'background': {
      if (mediaPath === undefined) throw new AiJobError('bad_args', 'background requires a media path');
      if (outputPath === undefined) throw new AiJobError('bad_args', 'background requires an output path');
      const argv = ['--input', mediaPath, '--output', outputPath, '--mode', str(params['mode'], 'blur')];
      if (typeof params['bgColor'] === 'string' && params['bgColor'].length > 0) {
        argv.push('--bg-color', params['bgColor']);
      }
      if (params['blur'] !== undefined) argv.push('--blur', String(num(params['blur'], 25)));
      // Speed levers: model best|fast, matte stride, or an auto time budget
      // that picks both from the clip duration + device.
      if (typeof params['model'] === 'string' && params['model'].length > 0) {
        argv.push('--model', params['model']);
      }
      if (params['stride'] !== undefined) argv.push('--stride', String(Math.round(num(params['stride'], 1))));
      if (params['autoBudget'] !== undefined) {
        argv.push('--auto-budget', String(num(params['autoBudget'], 300)));
      }
      if (estimateOnly) argv.push('--estimate-only');
      return argv;
    }
    case 'beats': {
      if (mediaPath === undefined) throw new AiJobError('bad_args', 'beats requires a media path');
      const argv = ['--input', mediaPath];
      if (params['minBpm'] !== undefined) argv.push('--min-bpm', String(num(params['minBpm'], 60)));
      if (params['maxBpm'] !== undefined) argv.push('--max-bpm', String(num(params['maxBpm'], 200)));
      return argv;
    }
    case 'clips': {
      if (mediaPath === undefined) throw new AiJobError('bad_args', 'clips requires a media path');
      if (wordsPath === undefined) throw new AiJobError('bad_args', 'clips requires a transcript');
      return [
        '--input',
        mediaPath,
        '--words',
        wordsPath,
        '--count',
        String(Math.max(1, Math.round(num(params['count'], 6)))),
        '--min-dur',
        String(num(params['minDur'], 15)),
        '--max-dur',
        String(num(params['maxDur'], 45)),
      ];
    }
    case 'silence': {
      if (mediaPath === undefined) throw new AiJobError('bad_args', 'silence requires a media path');
      const argv = ['--input', mediaPath];
      if (params['threshold'] !== undefined) argv.push('--threshold-db', String(num(params['threshold'], -35)));
      if (params['minDuration'] !== undefined) {
        argv.push('--min-duration', String(num(params['minDuration'], 0.45)));
      }
      return argv;
    }
  }
}

async function aiWorkerModulePresent(): Promise<boolean> {
  try {
    await execFileAsync(PYTHON, ['-c', 'import sangam_ai'], {
      env: { ...process.env, PYTHONPATH: AI_WORKER_SRC },
      maxBuffer: 1024 * 1024,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Runs one `python -m sangam_ai.<module> <argv>` and returns its parsed JSON
 * stdout. Long-running modules stream `{"progress": 0..1}` JSON lines on
 * stderr — onProgress receives each one live (so a 30-minute matte job shows
 * a moving bar instead of sitting at 5%).
 */
export async function runAiJobProcess(
  kind: AiJobKind,
  argv: string[],
  onProgress?: (fraction: number) => void,
): Promise<Record<string, unknown>> {
  const moduleName = MODULE_BY_KIND[kind];
  if (!(await aiWorkerModulePresent())) {
    throw new AiJobError(
      'ai_worker.unavailable',
      `the Python ai-worker is not installed or importable (PYTHONPATH=${AI_WORKER_SRC}) — ` +
        `install it so "python -m ${moduleName}" runs`,
    );
  }
  const { stdout, stderr, code } = await new Promise<{ stdout: string; stderr: string; code: number }>(
    (resolveRun, rejectRun) => {
      const child = spawn(PYTHON, ['-m', moduleName, ...argv], {
        env: { ...process.env, PYTHONPATH: AI_WORKER_SRC },
      });
      let out = '';
      let errBuf = '';
      let errCarry = '';
      child.stdout.on('data', (chunk: Buffer) => {
        out += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk: Buffer) => {
        const text = errCarry + chunk.toString('utf8');
        const lines = text.split('\n');
        errCarry = lines.pop() ?? '';
        for (const line of lines) {
          errBuf += `${line}\n`;
          const trimmed = line.trim();
          if (onProgress !== undefined && trimmed.startsWith('{') && trimmed.includes('"progress"')) {
            try {
              const parsed = JSON.parse(trimmed) as { progress?: number };
              if (typeof parsed.progress === 'number') onProgress(Math.min(1, Math.max(0, parsed.progress)));
            } catch {
              // not a progress line — kept in errBuf for error reporting
            }
          }
        }
      });
      child.on('error', rejectRun);
      child.on('close', (exitCode) => {
        resolveRun({ stdout: out, stderr: errBuf + errCarry, code: exitCode ?? 1 });
      });
    },
  );
  if (code !== 0) {
    const trimmed = stderr.trim();
    const lastLine = trimmed.split('\n').filter((l) => l.trim().length > 0).at(-1);
    if (lastLine !== undefined) {
      try {
        const parsed = JSON.parse(lastLine) as { error?: { code?: string; message?: string } };
        if (parsed.error?.message !== undefined) {
          throw new AiJobError(parsed.error.code ?? 'ai_worker.failed', parsed.error.message);
        }
      } catch (parseErr) {
        if (parseErr instanceof AiJobError) throw parseErr;
        // stderr's last line was not a structured error — fall through.
      }
    }
    throw new AiJobError('ai_worker.failed', `${moduleName} failed: ${trimmed.slice(-2000) || `exit ${code}`}`);
  }
  return parseJsonFromStdout(stdout, moduleName);
}

/**
 * Model stacks (rembg/onnxruntime/pooch on Windows especially) can print
 * import-time noise to STDOUT before our module emits its JSON result line.
 * Contract: our modules print the result as the LAST stdout line — so parse
 * the whole stream if it's clean, else scan lines bottom-up for the first
 * that parses to an object.
 */
export function parseJsonFromStdout(stdout: string, moduleName: string): Record<string, unknown> {
  try {
    const whole = JSON.parse(stdout) as unknown;
    if (typeof whole === 'object' && whole !== null) return whole as Record<string, unknown>;
  } catch {
    // fall through to line scan
  }
  const lines = stdout.split('\n').filter((l) => l.trim().length > 0);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (typeof parsed === 'object' && parsed !== null) return parsed as Record<string, unknown>;
    } catch {
      continue;
    }
  }
  throw new AiJobError(
    'ai_worker.bad_output',
    `${moduleName} did not emit valid JSON on stdout (got: ${stdout.slice(-400).trim() || 'empty'})`,
  );
}

/**
 * Writes {words} to a scratch file for sangam_ai.clips --words. sangam_ai's
 * own time convention is rational {num,den} seconds (never floats — see
 * ai-worker/src/sangam_ai/times.py's to_seconds()), so start/dur are
 * converted here even though AiWordInput carries plain seconds (that's the
 * shape transcribe results and UI/MCP callers hand us). Caller must cleanup().
 */
export async function writeWordsTempFile(
  words: AiWordInput[] | undefined,
): Promise<{ path: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'sangam-ai-words-'));
  const path = join(dir, 'words.json');
  const rationalWords = (words ?? []).map((w) => ({
    text: w.text,
    start: fromSeconds(w.start),
    dur: fromSeconds(w.dur),
    line: w.line ?? 0,
  }));
  await writeFile(path, JSON.stringify({ words: rationalWords }));
  return { path, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

export interface AiDoctorReport {
  pythonExecutable: string;
  pythonVersion: string;
  platform: string;
  ortVersion?: string;
  ortPackages: string;
  providers: string[];
  device: string;
  rembg: string;
  advice: string[];
}

/** `python -m sangam_ai.doctor --json` — the GPU/backend environment report. */
export async function runAiDoctor(): Promise<AiDoctorReport> {
  if (!(await aiWorkerModulePresent())) {
    throw new AiJobError(
      'ai_worker.unavailable',
      `the Python ai-worker is not importable (PYTHONPATH=${AI_WORKER_SRC}, python=${PYTHON})`,
    );
  }
  const { stdout } = await execFileAsync(PYTHON, ['-m', 'sangam_ai.doctor', '--json'], {
    env: { ...process.env, PYTHONPATH: AI_WORKER_SRC },
    maxBuffer: 4 * 1024 * 1024,
  });
  return parseJsonFromStdout(stdout, 'sangam_ai.doctor') as unknown as AiDoctorReport;
}

export interface EstimateAiJobResult {
  etaSeconds: number;
  backend: string;
  mode: string;
  /** Which inference device the model backend would use ('cuda' | 'cpu'). */
  device?: string;
  /** Human explanation of the backend choice (e.g. why the mock is running). */
  backendDetail?: string;
  /** background: resolved matting model ('best' | 'fast'). */
  model?: string;
  /** background: resolved matte stride. */
  stride?: number;
}

/** estimate_ai_job: only "enhance" supports --estimate-only. */
export async function estimateAiJob(
  session: ProjectSession,
  kind: AiJobKind,
  mediaId: string,
  params: AiJobParams,
): Promise<EstimateAiJobResult> {
  if (!ESTIMATABLE_KINDS.has(kind)) {
    throw new AiJobError(
      'unsupported',
      `only ${[...ESTIMATABLE_KINDS].map((k) => `"${k}"`).join('/')} support estimate_ai_job (got "${kind}")`,
    );
  }
  const item = session.store.doc.media[mediaId];
  if (!item) throw new AiJobError('unknown_media', `unknown media ${mediaId} — call list_media`);
  const mediaPath = session.resolveMediaPath(item);
  // sangam_ai.enhance's argparse requires --out even for --estimate-only
  // (the estimate-only branch returns before ever reading it) — pass a
  // placeholder path that is never written to.
  const placeholderOut = join(tmpdir(), 'sangam-ai-estimate.out');
  const argv = buildAiJobArgv(kind, { mediaPath, outputPath: placeholderOut, params, estimateOnly: true });
  const raw = await runAiJobProcess(kind, argv);
  return {
    etaSeconds: typeof raw['etaSeconds'] === 'number' ? raw['etaSeconds'] : 0,
    backend: typeof raw['backend'] === 'string' ? raw['backend'] : 'unknown',
    mode: typeof raw['mode'] === 'string' ? raw['mode'] : str(params['mode'], 'smooth60'),
    ...(typeof raw['device'] === 'string' ? { device: raw['device'] } : {}),
    ...(typeof raw['backendDetail'] === 'string' ? { backendDetail: raw['backendDetail'] } : {}),
    ...(typeof raw['model'] === 'string' ? { model: raw['model'] } : {}),
    ...(typeof raw['stride'] === 'number' ? { stride: raw['stride'] } : {}),
  };
}

/**
 * Enqueues an AI job on the session's job queue (mirrors ProjectSession.startExport).
 * Media-producing kinds auto-import their output as new media once the job
 * succeeds; `onMutated` fires at that point so a host serving multiple
 * clients (poll_state) can bump its mutation counter even though the import
 * happens deep inside the async job body, not inside a synchronous command
 * handler.
 */
export function runAiJob(
  session: ProjectSession,
  kind: AiJobKind,
  mediaId: string,
  params: AiJobParams,
  onMutated?: () => void,
): Job {
  const item = session.store.doc.media[mediaId];
  if (!item) throw new AiJobError('unknown_media', `unknown media ${mediaId} — call list_media`);
  const mediaPath = session.resolveMediaPath(item);

  // job.id is minted synchronously inside enqueue() before the work callback
  // ever runs (it's scheduled on the job queue's promise chain), so this
  // closure sees the real id by the time the body executes.
  let jobId = '';
  const job = session.jobs.enqueue(kind, async (setProgress) => {
    setProgress(0.05);
    return runAiJobBody(session, kind, mediaPath, params, jobId, onMutated, setProgress);
  });
  jobId = job.id;
  return job;
}

async function runAiJobBody(
  session: ProjectSession,
  kind: AiJobKind,
  mediaPath: string,
  params: AiJobParams,
  jobId: string,
  onMutated: (() => void) | undefined,
  setProgress: (p: number) => void,
): Promise<Record<string, unknown>> {
  if (MEDIA_PRODUCING_KINDS.has(kind)) {
    const cacheAiDir = join(session.cacheDir, 'ai');
    await mkdir(cacheAiDir, { recursive: true });
    // background mode 'remove' emits transparent VP9 — .webm regardless of source.
    const ext = kind === 'background' && params['mode'] === 'remove' ? 'webm' : outputExtFor(mediaPath);
    const outputPath = join(cacheAiDir, `${jobId}-${kind}.${ext}`);
    const argv = buildAiJobArgv(kind, { mediaPath, outputPath, params });
    // The module's streamed progress owns 5%..85%; import + finish take the rest.
    const raw = await runAiJobProcess(kind, argv, (p) => setProgress(0.05 + p * 0.8));
    setProgress(0.85);
    const { id: newMediaId, item } = await session.importMedia(outputPath, false);
    onMutated?.();
    setProgress(1);
    return { ...raw, outputPath, newMediaId, newMediaKind: item.kind };
  }

  if (kind === 'clips') {
    let words = params.words;
    if (!Array.isArray(words) || words.length === 0) {
      // NOTE: call runTranscribe() directly, NOT session.transcribe() — the
      // latter enqueues onto the SAME serial session.jobs queue this 'clips'
      // job is already running on, which deadlocks (a job can never enqueue
      // a nested job on its own queue and await it: the queue only starts
      // the next entry once the current one's work() promise resolves, and
      // that promise is the one blocked awaiting the nested job).
      try {
        const outcome = await runTranscribe(mediaPath, 'auto', 'hinglish');
        if (!outcome.ok) throw new AiJobError(outcome.code, outcome.message);
        words = outcome.words.map((w) => ({ text: w.text, start: w.start, dur: w.dur, line: w.line }));
      } catch (err) {
        if (err instanceof AiJobError) throw err;
        throw new AiJobError(
          'transcribe.failed',
          `find_viral_clips needs a transcript and auto-transcribe failed: ` +
            (err instanceof Error ? err.message : String(err)),
        );
      }
    }
    setProgress(0.4);
    const { path: wordsPath, cleanup } = await writeWordsTempFile(words);
    try {
      const argv = buildAiJobArgv(kind, { mediaPath, wordsPath, params });
      return await runAiJobProcess(kind, argv);
    } finally {
      await cleanup();
    }
  }

  // beats, silence: data jobs straight off the media file.
  const argv = buildAiJobArgv(kind, { mediaPath, params });
  return runAiJobProcess(kind, argv);
}
