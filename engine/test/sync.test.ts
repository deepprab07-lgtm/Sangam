/**
 * Waveform sync: does it recover an offset we KNOW?
 *
 * `feature-spec.md` §12.4 argues multicam belongs here because "waveform sync
 * is a solvable correlation problem". That is only true if the answer is
 * right, so every case builds material whose true offset is a number we chose,
 * and asserts the analyser returns it to within the envelope's own resolution.
 *
 * The material is deliberately adversarial in the ways a real shoot is:
 *
 *  - the two "cameras" are given DIFFERENT tones and different levels, so
 *    nothing lines up at the sample level and only the energy envelope agrees
 *    — which is the entire argument for correlating envelopes;
 *  - one case is a periodic click track, where a naive peak-against-second-
 *    peak confidence would call a perfectly good match unconfident;
 *  - one case is silence, which correlates beautifully with silence at every
 *    offset and must be reported as no-confidence rather than an answer.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ENVELOPE_HZ, analyzeSync, bestOffset, crossCorrelate } from '../src/sync.js';

const run = promisify(execFile);
let dir: string;

/**
 * A "camera": `lead` seconds of room tone, then the event, then more tone.
 * `freq` differs per camera so the waveforms never match sample for sample.
 */
async function camera(
  name: string,
  opts: { lead: number; freq: number; volume: number; event?: 'burst' | 'clicks' | 'none'; dur?: number },
): Promise<string> {
  const path = join(dir, `${name}.wav`);
  const dur = opts.dur ?? 8;
  const event = opts.event ?? 'burst';
  // A loud BURST at `lead` seconds is the thing both cameras hear. Built with
  // volume automation on a tone so the envelope has one unmistakable peak.
  const shape =
    event === 'none'
      ? 'volume=0'
      : event === 'clicks'
        ? // A click every second: periodic on purpose.
          `volume='0.1+0.9*lt(mod(t-${opts.lead}\\,1)\\,0.05)':eval=frame`
        : `volume='0.1+0.9*between(t\\,${opts.lead}\\,${opts.lead + 0.4})':eval=frame`;
  await run('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', `sine=frequency=${opts.freq}:duration=${dur}:sample_rate=48000`,
    '-af', `${shape},volume=${opts.volume}`,
    path,
  ]);
  return path;
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sangam-sync-'));
}, 60_000);

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('cross-correlation', () => {
  it('finds a shift in a signal it made itself', () => {
    // No audio, no ffmpeg — the maths on its own, so a failure here is the
    // FFT and a failure above is the decoding.
    const n = 256;
    const a = new Float64Array(n);
    const b = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      a[i] = i >= 40 && i < 50 ? 1 : 0;
      b[i] = i >= 65 && i < 75 ? 1 : 0;
    }
    // b is 25 samples LATER than a, so a leads by 25.
    expect(bestOffset(a, b).lag).toBe(-25);
    expect(bestOffset(b, a).lag).toBe(25);
    // A signal against itself peaks at zero, hard.
    expect(bestOffset(a, a).lag).toBe(0);
    expect(bestOffset(a, a).confidence).toBeGreaterThan(4);
  });

  it('returns a correlation the same length as its inputs', () => {
    const out = crossCorrelate(new Float64Array(64), new Float64Array(64));
    expect(out.length).toBe(64);
  });

  it('honours a maximum lag, so a distant coincidence cannot win', () => {
    const n = 512;
    const a = new Float64Array(n);
    const b = new Float64Array(n);
    a[10] = 1;
    b[210] = 1; // 200 frames = 2 seconds at ENVELOPE_HZ
    expect(bestOffset(a, b).lag).toBe(-200);
    // Told the cameras started within half a second of each other, the
    // analyser must not reach two seconds out for a better-looking peak.
    expect(Math.abs(bestOffset(a, b, 50).lag)).toBeLessThanOrEqual(50);
  });
});

describe('analyzeSync', () => {
  it('recovers a known offset between two different-sounding cameras', async () => {
    // The same event at 2.0s on camera A and 3.5s on camera B: B was already
    // running 1.5s when A started, so B belongs at timeline -1.5 for the two
    // events to land together. Different tones and a 6 dB level difference —
    // nothing about these files matches sample for sample, and the envelope
    // is all there is.
    //
    // This case exists because the first implementation had the SIGN
    // backwards and the symmetry test below could not catch it: -x is
    // symmetric with x. An absolute answer, derived by hand, is the only
    // thing that pins a convention.
    const a = await camera('a', { lead: 2.0, freq: 440, volume: 1 });
    const b = await camera('b', { lead: 3.5, freq: 700, volume: 0.5 });

    const [ref, other] = await analyzeSync([a, b]);
    expect(ref!.offsetSeconds).toBe(0);
    expect(other!.offsetSeconds).toBeCloseTo(-1.5, 1);
    expect(other!.confidence).toBeGreaterThan(4);
    // The resolution claim is part of the contract: 10 ms.
    expect(Math.abs(other!.offsetSeconds * ENVELOPE_HZ % 1)).toBeLessThan(1e-9);
  }, 180_000);

  it('is symmetric — swapping the reference negates the answer', async () => {
    const a = await camera('sym-a', { lead: 1.0, freq: 440, volume: 1 });
    const b = await camera('sym-b', { lead: 2.2, freq: 300, volume: 1 });
    const forward = (await analyzeSync([a, b]))[1]!.offsetSeconds;
    const backward = (await analyzeSync([b, a]))[1]!.offsetSeconds;
    expect(forward).toBeCloseTo(-backward, 1);
  }, 180_000);

  it('stays confident on PERIODIC material', async () => {
    // A click track has a real second peak one period away. Confidence is the
    // peak against the correlation's RMS rather than against the second peak,
    // precisely so a metronome does not read as a failed sync.
    const a = await camera('clk-a', { lead: 0.5, freq: 440, volume: 1, event: 'clicks' });
    const b = await camera('clk-b', { lead: 1.5, freq: 660, volume: 1, event: 'clicks' });
    const [, other] = await analyzeSync([a, b], { maxOffsetSeconds: 2 });
    expect(other!.confidence).toBeGreaterThan(3);
  }, 180_000);

  it('reports no confidence for a SILENT angle instead of an answer', async () => {
    const a = await camera('sil-a', { lead: 2.0, freq: 440, volume: 1 });
    const quiet = await camera('sil-b', { lead: 2.0, freq: 440, volume: 1, event: 'none' });
    const [, other] = await analyzeSync([a, quiet]);
    // Silence correlates with silence at every offset. Zero confidence and a
    // zero offset is the honest answer; a plausible number would be a lie.
    expect(other!.confidence).toBe(0);
    expect(other!.offsetSeconds).toBe(0);
  }, 180_000);

  it('refuses a silent REFERENCE and a single file, with codes', async () => {
    const quiet = await camera('ref-quiet', { lead: 1, freq: 440, volume: 1, event: 'none' });
    const a = await camera('ref-a', { lead: 1, freq: 440, volume: 1 });
    await expect(analyzeSync([quiet, a])).rejects.toMatchObject({ code: 'sync.silent_reference' });
    await expect(analyzeSync([a])).rejects.toMatchObject({ code: 'sync.too_few' });
  }, 180_000);

  it('names a file it cannot read rather than returning zero', async () => {
    const a = await camera('missing-a', { lead: 1, freq: 440, volume: 1 });
    await expect(analyzeSync([a, join(dir, 'nope.wav')])).rejects.toMatchObject({
      code: 'sync.decode_failed',
    });
  }, 120_000);
});
