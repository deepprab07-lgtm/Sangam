/**
 * The default test video: one real clip, resolved in one place.
 *
 * WHY A REAL CLIP MATTERS HERE. Everything else this project renders in a test
 * is synthetic — `testsrc2` bars, a `gradients` ramp, a flat red field. Those
 * are the right choice for the golden net (deterministic, tiny, regenerable)
 * and they are useless for the class of bug that only appears on footage a
 * camera or a model actually produced: odd dimensions, a frame rate that is not
 * 30, real gradients that band, dark scenes where a scope reads differently
 * from a synthetic ramp.
 *
 * `assets/sample/mountain-road.mp4` is 1916×1080 at 24 fps, 6.04 s, 145 frames,
 * H.264 Main, yuv420p, no audio. Three of those numbers are the point:
 *
 *  - **1916, not 1920.** An odd-ish width is exactly what catches even-dimension
 *    assumptions — `yuv420p` needs both axes even, and the fit, pad and crop
 *    arithmetic all round. A 1920-wide test file would never fail.
 *  - **24 fps, not 30.** Every conform path in the engine assumes nothing about
 *    the source rate and this is the file that proves it.
 *  - **No audio stream at all**, which is a limitation and is recorded as one
 *    below rather than discovered later.
 *
 * WHAT IT CANNOT TEST, because it has no audio: transcription, Hinglish
 * captions and the WER benchmark, silence and filler removal, ducking, beat
 * detection, voice enhancement, waveforms, and the audio half of an export.
 * Those still need real creator audio, which this repo does not have — see
 * CLAUDE.md, "Where the build stands".
 *
 * NOT SHIPPED IN THE INSTALLER. It is a test asset: `electron-builder.yml` does
 * not carry it, so the download does not grow by 13 MB for a file a user never
 * opens.
 *
 * Read at CALL time with an env override, like `ffmpegBin()` and the font
 * resolver — a path computed at module load from `import.meta.url` is the
 * packaging bug this project has now shipped three times.
 */

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Facts about the bundled sample, for tests that assert against them. */
export const SAMPLE_MEDIA = {
  width: 1916,
  height: 1080,
  fps: { num: 24, den: 1 },
  frames: 145,
  durationSeconds: 6.041667,
  hasAudio: false,
} as const;

/**
 * Where the default test video is. `SANGAM_SAMPLE_MEDIA` overrides it, which
 * is how a machine with real creator footage points the same checks at
 * something with sound.
 */
export function sampleMediaPath(): string {
  const fromEnv = process.env['SANGAM_SAMPLE_MEDIA'];
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  // engine/dist/render/… or engine/src/render/… → repo root.
  return resolve(
    fileURLToPath(new URL('../../..', import.meta.url)),
    'assets',
    'sample',
    'mountain-road.mp4',
  );
}
