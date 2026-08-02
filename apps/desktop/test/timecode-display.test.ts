/**
 * The timecode an editor READS, and whether it agrees with the file they ship.
 *
 * This is the one-command-API rule applied to a number rather than to pixels.
 * The UI used to carry its own timecode arithmetic: it rounded 29.97 to 30 and
 * counted plainly, so the readout drifted 108 frames an hour away from every
 * export, every burn-in and every note a client writes. It now goes through
 * `formats/src/timecode.ts` — the same module the renderer uses.
 *
 * Two distinctions the tests exist to hold:
 *
 *  - **Duration is not position.** A 12-second clip is 00:00:12:00 whatever
 *    the sequence starts at; the playhead at 12s in an hour-based sequence is
 *    01:00:12:00. Offsetting a duration would make every clip in the bin an
 *    hour long.
 *  - **29.97 is drop frame by default**, which is what every camera, NLE and
 *    broadcaster writes, and the `;` is how anybody reading the number knows.
 */

import { describe, expect, it } from 'vitest';
import { formatPosition, formatTimecode, parseFps } from '../src/ui/components/Timecode.tsx';

const NTSC = 30000 / 1001;

describe('parseFps', () => {
  it('reads the rational the summary sends, and falls back to 30', () => {
    expect(parseFps('30000/1001')).toBeCloseTo(NTSC, 6);
    expect(parseFps('25/1')).toBe(25);
    expect(parseFps('24')).toBe(24);
    expect(parseFps(undefined)).toBe(30);
    expect(parseFps('nonsense')).toBe(30);
    expect(parseFps('0/0')).toBe(30);
  });
});

describe('durations', () => {
  it('counts plainly and is never offset', () => {
    expect(formatTimecode(0, 25)).toBe('00:00:00:00');
    expect(formatTimecode(12, 25)).toBe('00:00:12:00');
    expect(formatTimecode(3600, 25)).toBe('01:00:00:00');
    // Negative and NaN are zero rather than a wrapped 23:59:59:24, which is
    // exactly the kind of plausible wrongness that survives in a UI.
    expect(formatTimecode(-5, 25)).toBe('00:00:00:00');
    expect(formatTimecode(Number.NaN, 25)).toBe('00:00:00:00');
  });

  it('uses drop frame at 29.97 — the regression this file exists for', () => {
    // The old local implementation rounded to 30 and counted, so an hour of
    // real time read 01:00:03:18 here and 01:00:00;00 in the exported file.
    expect(formatTimecode(0, NTSC)).toBe('00:00:00;00');
    const oneHourOfFrames = 107_892 / NTSC;
    expect(formatTimecode(oneHourOfFrames, NTSC)).toBe('01:00:00;00');
    // …and the `;` is the only thing on screen that says so.
    expect(formatTimecode(1, NTSC)).toContain(';');
    expect(formatTimecode(1, 30)).not.toContain(';');
  });
});

describe('positions', () => {
  it('offsets by the sequence start', () => {
    expect(formatPosition(0, 25, '01:00:00:00')).toBe('01:00:00:00');
    expect(formatPosition(12, 25, '01:00:00:00')).toBe('01:00:12:00');
    // Without a start it is the same as a duration — the ordinary case for a
    // creator cutting a Short, who never wants an hour on their ruler.
    expect(formatPosition(12, 25)).toBe(formatTimecode(12, 25));
  });

  it('follows the START for drop frame, not the rate', () => {
    // A house that counts non-drop writes 01:00:00:00 at 29.97, and the
    // readout must not silently switch to the other clock.
    expect(formatPosition(0, NTSC, '01:00:00:00')).toBe('01:00:00:00');
    expect(formatPosition(0, NTSC, '01:00:00;00')).toBe('01:00:00;00');
  });

  it('still shows a number when the start timecode is unreadable', () => {
    // An editor needs the position more than they need the offset, and a
    // blank readout is the worst of both.
    expect(formatPosition(12, 25, 'not a timecode')).toBe('00:00:12:00');
    // A drop-frame start on a rate with no drop-frame form is that same case.
    expect(formatPosition(12, 25, '01:00:00;00')).toBe('00:00:12:00');
  });
});
