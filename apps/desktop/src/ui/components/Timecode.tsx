/**
 * Timecode formatting + display (JetBrains Mono via the `.timecode` class).
 *
 * THE ARITHMETIC IS NOT HERE. It lives in `formats/src/timecode.ts`, and this
 * file is a thin adapter — because a UI that computes timecode its own way and
 * an engine that computes it another is the two-paths failure applied to the
 * one number an editor reads all day. This file used to round NTSC rates to 30
 * and count plainly, which is off by 108 frames an hour against every export
 * and every burn-in the renderer produces.
 *
 * Two functions, and the difference matters:
 *
 *  - `formatDuration` — HOW LONG something is. Never offset: a 12-second clip
 *    is 00:00:12:00 whatever the sequence starts at.
 *  - `formatPosition` — WHERE something is on the timeline, offset by the
 *    sequence's `startTimecode`. This is the one a client's note is written
 *    in, and the one that has to agree with the exported file.
 */

import { framesToTimecode, timecodeFormat, timecodeToFrames } from '@sangam/formats';

export function parseFps(fps: string | undefined): number {
  if (fps === undefined) return 30;
  const match = /^(\d+)\/(\d+)$/.exec(fps);
  if (match) {
    const num = Number(match[1]);
    const den = Number(match[2]);
    return num > 0 && den > 0 ? num / den : 30;
  }
  const plain = Number(fps);
  return Number.isFinite(plain) && plain > 0 ? plain : 30;
}

/**
 * Seconds → HH:MM:SS:FF, with drop frame where the rate has it.
 *
 * `start` offsets the result by a sequence start timecode; omit it for a
 * duration. Whether the label uses `;` follows the start when there is one and
 * the RATE otherwise, so a 29.97 sequence reads drop-frame by default — which
 * is what every camera, NLE and broadcaster writes.
 */
function format(seconds: number, fps: number, start?: string | undefined): string {
  const safeSeconds = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const rate = Number.isFinite(fps) && fps > 0 ? fps : 30;
  try {
    const fmt = timecodeFormat(rate, start === undefined ? true : start.includes(';'));
    const offset = start === undefined ? 0 : timecodeToFrames(start, fmt);
    return framesToTimecode(Math.round(safeSeconds * rate) + offset, fmt);
  } catch {
    // A start timecode this build cannot read must not blank the readout — an
    // editor needs the number more than they need the offset.
    try {
      const fmt = timecodeFormat(rate);
      return framesToTimecode(Math.round(safeSeconds * rate), fmt);
    } catch {
      return '00:00:00:00';
    }
  }
}

/** HOW LONG. Never offset by the sequence start. */
export function formatTimecode(seconds: number, fps: number): string {
  return format(seconds, fps);
}

/** WHERE on the timeline, offset by the sequence's start timecode. */
export function formatPosition(
  seconds: number,
  fps: number,
  startTimecode?: string | undefined,
): string {
  return format(seconds, fps, startTimecode);
}

export function Timecode({
  seconds,
  fps,
  muted,
  start,
}: {
  seconds: number;
  fps: number;
  muted?: boolean;
  /** Sequence start timecode; present makes this a POSITION, absent a duration. */
  start?: string;
}) {
  return (
    <span className={muted ? 'timecode muted' : 'timecode'}>{format(seconds, fps, start)}</span>
  );
}
