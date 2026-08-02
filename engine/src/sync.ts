/**
 * SYNC BY AUDIO WAVEFORM — the multicam workhorse.
 *
 * `feature-spec.md` §12.4 calls multicam "the largest editorial absence" and
 * says why it belongs here rather than somewhere down the list: *"Worth doing
 * because an agent is unusually good at it. Waveform sync is a solvable
 * correlation problem."* It is. Two cameras pointed at the same room record
 * the same sound at different moments; the offset that lines them up is the
 * argmax of their cross-correlation, and nothing about that needs timecode, a
 * clapperboard, or a person.
 *
 * ── WHY ENVELOPES AND NOT SAMPLES ──────────────────────────────────────────
 *
 * Correlating raw samples works in a textbook and fails in a room. Two mics
 * metres apart hear different reflections, different noise floors, different
 * mic colouration and — critically — the same wave at different PHASE. The
 * sample-level correlation of two such recordings is a mess of near-equal
 * peaks. What survives all of that is the ENERGY ENVELOPE: where the loud bits
 * are. A door slam is a door slam on both cameras even when the waveforms look
 * nothing alike.
 *
 * So: decode to mono at a low rate, rectify, smooth into an envelope at ~100
 * envelope-samples per second, mean-subtract (so silence does not correlate
 * with silence), and correlate that. 10 ms resolution is a quarter of a frame
 * at 24 fps, which is finer than an editor can see and far finer than the
 * `hop` grid a professional syncer usually offers.
 *
 * ── HONESTY ────────────────────────────────────────────────────────────────
 *
 * A sync that is confidently wrong is worse than one that refuses. Every
 * result carries a `confidence` — the correlation peak measured against the
 * background of the same correlation — and `analyzeSync` REFUSES rather than
 * guessing when a track has no usable sound at all. The caller decides what to
 * do with a low number; it is never hidden.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ffmpegBin } from './render/bin.js';

const run = promisify(execFile);

/** Envelope sample rate. 100 Hz = 10 ms, a quarter frame at 24 fps. */
export const ENVELOPE_HZ = 100;
/** Audio is decoded at this rate before rectification. */
const DECODE_HZ = 8000;
/** Longest stretch of audio examined per file, in seconds. */
const MAX_ANALYSIS_SECONDS = 600;

export class SyncError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'SyncError';
    this.code = code;
  }
}

export interface SyncOptions {
  /** Analyse at most this many seconds from each file. Default 600. */
  maxSeconds?: number;
  /**
   * Largest offset to consider, in seconds. Absent means "anything the
   * material allows" — bound it when you know the cameras started within a
   * minute of each other and want a spurious match a quarter-hour away ruled
   * out rather than merely improbable.
   */
  maxOffsetSeconds?: number;
}

export interface SyncResult {
  /** The file this result is about. */
  path: string;
  /**
   * Where this file goes on the timeline, in seconds, relative to the
   * reference sitting at 0.
   *
   * NEGATIVE means this camera was ALREADY RUNNING when the reference started,
   * so it belongs before zero. Callers that need everything at or after zero
   * (`create_multicam` does) rebase the whole set by the earliest offset
   * rather than clamping, which would silently break the sync it just found.
   */
  offsetSeconds: number;
  /**
   * How strongly the winning offset beat the rest of the correlation, as a
   * ratio against the background. Above ~4 is a clear match; near 1 means the
   * peak is indistinguishable from noise and the offset is a guess.
   */
  confidence: number;
  /** Seconds of audio actually examined. */
  analyzedSeconds: number;
}

/* ------------------------------------------------------------------ */
/* FFT                                                                 */
/* ------------------------------------------------------------------ */

/**
 * In-place iterative radix-2 FFT. Written out rather than pulled in: it is
 * forty lines, it has no licence question, and a dependency that exists to
 * multiply complex numbers is a dependency to audit forever.
 */
function fft(re: Float64Array, im: Float64Array, inverse: boolean): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j]!, re[i]!];
      [im[i], im[j]] = [im[j]!, im[i]!];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((inverse ? 2 : -2) * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const ar = re[i + k]!;
        const ai = im[i + k]!;
        const br = re[i + k + len / 2]!;
        const bi = im[i + k + len / 2]!;
        const tr = br * cr - bi * ci;
        const ti = br * ci + bi * cr;
        re[i + k] = ar + tr;
        im[i + k] = ai + ti;
        re[i + k + len / 2] = ar - tr;
        im[i + k + len / 2] = ai - ti;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) {
      re[i]! /= n;
      im[i]! /= n;
    }
  }
}

/**
 * Circular cross-correlation of two equal-length real signals, via FFT.
 * `out[k]` is the correlation with `b` shifted right by `k`.
 */
export function crossCorrelate(a: Float64Array, b: Float64Array): Float64Array {
  const n = a.length;
  const ar = Float64Array.from(a);
  const ai = new Float64Array(n);
  const br = Float64Array.from(b);
  const bi = new Float64Array(n);
  fft(ar, ai, false);
  fft(br, bi, false);
  // A * conj(B)
  for (let i = 0; i < n; i++) {
    const r = ar[i]! * br[i]! + ai[i]! * bi[i]!;
    const im = ai[i]! * br[i]! - ar[i]! * bi[i]!;
    ar[i] = r;
    ai[i] = im;
  }
  fft(ar, ai, true);
  return ar;
}

/* ------------------------------------------------------------------ */
/* Envelopes                                                           */
/* ------------------------------------------------------------------ */

/**
 * A file's loudness over time, at ENVELOPE_HZ, mean-subtracted.
 *
 * Mean subtraction is not cosmetic: without it two recordings of a quiet room
 * correlate strongly at EVERY offset, because both are a constant positive
 * value, and the peak lands wherever the arithmetic rounds.
 */
export async function audioEnvelope(path: string, maxSeconds: number): Promise<Float64Array> {
  let stdout: Buffer;
  try {
    ({ stdout } = await run(
      ffmpegBin(),
      [
        '-hide_banner', '-loglevel', 'error', '-nostdin',
        '-t', String(maxSeconds),
        '-i', path,
        '-map', 'a:0?',
        '-ac', '1', '-ar', String(DECODE_HZ), '-f', 'f32le', '-',
      ],
      { encoding: 'buffer', maxBuffer: 1024 * 1024 * 256 },
    ));
  } catch (err) {
    throw new SyncError('sync.decode_failed', `could not read audio from ${path}: ${String(err)}`);
  }
  const samples = new Float32Array(
    stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + stdout.byteLength - (stdout.byteLength % 4)),
  );
  if (samples.length === 0) {
    throw new SyncError('sync.no_audio', `${path} has no audio track to sync on`);
  }

  const per = Math.round(DECODE_HZ / ENVELOPE_HZ);
  const frames = Math.floor(samples.length / per);
  const env = new Float64Array(frames);
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let i = 0; i < per; i++) sum += Math.abs(samples[f * per + i]!);
    env[f] = sum / per;
  }
  let mean = 0;
  for (const v of env) mean += v;
  mean /= Math.max(1, frames);
  for (let i = 0; i < frames; i++) env[i]! -= mean;
  return env;
}

/** True when an envelope carries no usable variation — pure silence or a tone. */
function isFlat(env: Float64Array): boolean {
  let energy = 0;
  for (const v of env) energy += v * v;
  return energy <= 1e-12 * Math.max(1, env.length);
}

/* ------------------------------------------------------------------ */
/* The offsets                                                         */
/* ------------------------------------------------------------------ */

/**
 * The offset (in envelope frames) that best aligns `b` to `a`, and how much it
 * beat the rest of the correlation.
 *
 * Confidence is the peak against the RMS of the whole correlation, which is a
 * fair background: a real match spikes far above it, and a wrong one sits in
 * it. Peak-against-second-peak was the other candidate and is worse here,
 * because periodic material (a metronome, a music bed) has a legitimate second
 * peak one period away and would score as unconfident when it is not.
 */
export function bestOffset(
  a: Float64Array,
  b: Float64Array,
  maxLagFrames?: number,
): { lag: number; confidence: number } {
  // Zero-pad to a power of two at least twice the longer signal, so the
  // circular correlation the FFT computes has no wrap-around contamination.
  const need = Math.max(a.length, b.length) * 2;
  let n = 1;
  while (n < need) n <<= 1;
  const pa = new Float64Array(n);
  const pb = new Float64Array(n);
  pa.set(a);
  pb.set(b);

  const corr = crossCorrelate(pa, pb);
  let rms = 0;
  for (const v of corr) rms += v * v;
  rms = Math.sqrt(rms / n);

  let best = 0;
  let bestVal = -Infinity;
  for (let k = 0; k < n; k++) {
    // Indices past the halfway point are NEGATIVE lags.
    const lag = k <= n / 2 ? k : k - n;
    if (maxLagFrames !== undefined && Math.abs(lag) > maxLagFrames) continue;
    const v = corr[k]!;
    if (v > bestVal) {
      bestVal = v;
      best = lag;
    }
  }
  return { lag: best, confidence: rms > 0 ? bestVal / rms : 0 };
}

/**
 * Line up several recordings of the same moment.
 *
 * The FIRST path is the reference and always comes back at offset 0 — sync is
 * relative, and picking a reference is the only way to state it in one number
 * per angle. `offsetSeconds` is how far along the timeline that angle has to
 * move to agree with the reference.
 */
export async function analyzeSync(paths: readonly string[], opts: SyncOptions = {}): Promise<SyncResult[]> {
  if (paths.length < 2) {
    throw new SyncError('sync.too_few', 'syncing needs at least two files');
  }
  const maxSeconds = Math.max(1, Math.min(opts.maxSeconds ?? MAX_ANALYSIS_SECONDS, MAX_ANALYSIS_SECONDS));
  const envelopes: Float64Array[] = [];
  for (const path of paths) envelopes.push(await audioEnvelope(path, maxSeconds));

  const reference = envelopes[0]!;
  if (isFlat(reference)) {
    throw new SyncError(
      'sync.silent_reference',
      `${paths[0]} carries no usable sound — the reference angle must have something to sync ON`,
    );
  }
  const maxLag =
    opts.maxOffsetSeconds === undefined
      ? undefined
      : Math.max(1, Math.round(opts.maxOffsetSeconds * ENVELOPE_HZ));

  const results: SyncResult[] = [
    {
      path: paths[0]!,
      offsetSeconds: 0,
      confidence: Infinity,
      analyzedSeconds: reference.length / ENVELOPE_HZ,
    },
  ];
  for (let i = 1; i < paths.length; i++) {
    const env = envelopes[i]!;
    if (isFlat(env)) {
      results.push({
        path: paths[i]!,
        offsetSeconds: 0,
        confidence: 0,
        analyzedSeconds: env.length / ENVELOPE_HZ,
      });
      continue;
    }
    const { lag, confidence } = bestOffset(reference, env, maxLag);
    results.push({
      path: paths[i]!,
      /*
       * SIGN, derived rather than guessed — the first version had it
       * backwards, and a test that only checked symmetry would have let it
       * through, because -x is symmetric with x.
       *
       * `bestOffset` returns lag = (position in the reference) − (position in
       * this angle), pinned by the pulse test in sync.test.ts. If the shared
       * event sits 2.0 s into the reference and 3.5 s into this angle, this
       * angle's recording started 1.5 s EARLIER, lag is −1.5 s, and placing
       * the angle at timeline −1.5 s puts its event back at 2.0 s alongside
       * the reference. So the offset IS the lag.
       */
      offsetSeconds: lag / ENVELOPE_HZ,
      confidence,
      analyzedSeconds: env.length / ENVELOPE_HZ,
    });
  }
  return results;
}
