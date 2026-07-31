/**
 * Bridge to the Python ai-worker (sangam_ai.transcribe). The worker is an
 * optional sidecar: when it is not installed (Phase 0 Days 6-8 deliverable)
 * callers receive a structured "how to install" error, never a crash.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { fromSeconds, rt, toSeconds, type RationalTime } from '@sangam/formats';

const execFileAsync = promisify(execFile);

/**
 * Resolves to <repo>/ai-worker/src both from src/ (tsx) and dist/ (built).
 * SANGAM_AI_WORKER overrides it for relocated installs and tests.
 */
export const AI_WORKER_SRC =
  process.env['SANGAM_AI_WORKER'] ?? fileURLToPath(new URL('../../ai-worker/src', import.meta.url));

/**
 * Python launcher: "python3" on POSIX, "python" on Windows (where python3 is
 * not a real executable). SANGAM_PYTHON overrides both (e.g. a venv path).
 */
export const PYTHON = process.env['SANGAM_PYTHON'] ?? (process.platform === 'win32' ? 'python' : 'python3');

export interface TranscribedWord {
  text: string;
  /** Seconds, millisecond precision (feed straight back into add_captions). */
  start: number;
  dur: number;
  line: number;
}

export interface TranscribeSuccess {
  ok: true;
  words: TranscribedWord[];
  stats: {
    wordCount: number;
    lineCount: number;
    firstWordSeconds: number | null;
    lastWordEndSeconds: number | null;
    backend: string;
    lang: string;
  };
}

export interface TranscribeFailure {
  ok: false;
  /** "ai_worker.unavailable" | "ai_worker.failed" | "ai_worker.bad_output" */
  code: string;
  message: string;
  hint: string;
}

export type TranscribeOutcome = TranscribeSuccess | TranscribeFailure;

const INSTALL_HINT =
  `Install the Python ai-worker so that PYTHONPATH=${AI_WORKER_SRC} ` +
  `${PYTHON} -m sangam_ai.transcribe --input FILE --backend auto --lang hinglish --format json ` +
  `emits word-timestamped JSON. Phase 0 plan: faster-whisper + the Oriserve ` +
  `Whisper-Hindi2Hinglish-Apex model (Apache-2.0) + Silero VAD.`;

interface RawWord {
  text?: string;
  word?: string;
  start?: number | RationalTime;
  end?: number | RationalTime;
  dur?: number | RationalTime;
  line?: number;
}

function rawTime(v: number | RationalTime | undefined): RationalTime | undefined {
  if (v === undefined) return undefined;
  if (typeof v === 'number') return Number.isFinite(v) ? fromSeconds(v) : undefined;
  if (Number.isInteger(v.num) && Number.isInteger(v.den) && v.den > 0) return rt(v.num, v.den);
  return undefined;
}

const roundMs = (s: number): number => Math.round(s * 1000) / 1000;

/**
 * Accepts either a bare word array or { words: [...] }; each word needs text
 * (or word) + start, and dur or end. Missing line indices are auto-grouped
 * four words per caption line.
 */
function parseWords(payload: unknown): TranscribedWord[] | null {
  const raw: unknown = Array.isArray(payload)
    ? payload
    : (payload as { words?: unknown } | null)?.words;
  if (!Array.isArray(raw)) return null;

  const words: TranscribedWord[] = [];
  let autoLine = 0;
  let wordsOnLine = 0;
  for (const entry of raw as RawWord[]) {
    const text = entry.text ?? entry.word;
    const start = rawTime(entry.start);
    if (typeof text !== 'string' || text.length === 0 || start === undefined) return null;
    let dur = rawTime(entry.dur);
    if (dur === undefined) {
      const end = rawTime(entry.end);
      if (end === undefined) return null;
      dur = fromSeconds(toSeconds(end) - toSeconds(start));
    }
    if (toSeconds(dur) <= 0) dur = fromSeconds(0.001);
    let line: number;
    if (typeof entry.line === 'number' && Number.isInteger(entry.line) && entry.line >= 0) {
      line = entry.line;
    } else {
      if (wordsOnLine === 4) {
        autoLine++;
        wordsOnLine = 0;
      }
      line = autoLine;
      wordsOnLine++;
    }
    words.push({ text, start: roundMs(toSeconds(start)), dur: roundMs(toSeconds(dur)), line });
  }
  return words;
}

export async function runTranscribe(
  mediaPath: string,
  backend: string,
  langMode: string,
): Promise<TranscribeOutcome> {
  const workerPresent = await access(AI_WORKER_SRC)
    .then(() => true)
    .catch(() => false);
  if (!workerPresent) {
    return {
      ok: false,
      code: 'ai_worker.unavailable',
      message: `the Python ai-worker is not installed (no ${AI_WORKER_SRC})`,
      hint: INSTALL_HINT,
    };
  }

  let stdout: string;
  try {
    const result = await execFileAsync(
      PYTHON,
      [
        '-m',
        'sangam_ai.transcribe',
        '--input',
        mediaPath,
        '--backend',
        backend,
        '--lang',
        langMode,
        '--format',
        'json',
      ],
      {
        env: { ...process.env, PYTHONPATH: AI_WORKER_SRC },
        maxBuffer: 256 * 1024 * 1024,
      },
    );
    stdout = result.stdout;
  } catch (err) {
    const stderr = ((err as { stderr?: string }).stderr ?? '').trim();
    return {
      ok: false,
      code: 'ai_worker.failed',
      message: `sangam_ai.transcribe failed: ${stderr.slice(-2000) || (err as Error).message}`,
      hint: INSTALL_HINT,
    };
  }

  let payload: unknown;
  try {
    payload = JSON.parse(stdout);
  } catch {
    return {
      ok: false,
      code: 'ai_worker.bad_output',
      message: 'sangam_ai.transcribe did not emit valid JSON on stdout',
      hint: INSTALL_HINT,
    };
  }
  const words = parseWords(payload);
  if (!words) {
    return {
      ok: false,
      code: 'ai_worker.bad_output',
      message:
        'unexpected transcription JSON shape: want an array (or {words: [...]}) of ' +
        '{text|word, start, dur|end, line?} entries with seconds or {num,den} times',
      hint: INSTALL_HINT,
    };
  }

  const meta = payload as { backend?: string; lang?: string };
  const last = words.reduce<TranscribedWord | null>(
    (acc, w) => (acc === null || w.start + w.dur > acc.start + acc.dur ? w : acc),
    null,
  );
  return {
    ok: true,
    words,
    stats: {
      wordCount: words.length,
      lineCount: new Set(words.map((w) => w.line)).size,
      firstWordSeconds: words.length > 0 ? words[0]!.start : null,
      lastWordEndSeconds: last ? roundMs(last.start + last.dur) : null,
      backend: meta.backend ?? backend,
      lang: meta.lang ?? langMode,
    },
  };
}

/** True when `import sangam_ai.transcribe` succeeds under the worker PYTHONPATH. */
export async function aiWorkerAvailable(): Promise<{ available: boolean; detail?: string }> {
  try {
    await execFileAsync(PYTHON, ['-c', 'import sangam_ai.transcribe'], {
      env: { ...process.env, PYTHONPATH: AI_WORKER_SRC },
      maxBuffer: 1024 * 1024,
    });
    return { available: true };
  } catch (err) {
    const stderr = ((err as { stderr?: string }).stderr ?? '').trim();
    const lastLine = stderr.split('\n').at(-1) ?? (err as Error).message;
    return { available: false, detail: lastLine };
  }
}
