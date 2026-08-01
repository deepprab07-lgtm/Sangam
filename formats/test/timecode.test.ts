/**
 * SMPTE timecode, and the drop-frame arithmetic everybody gets wrong.
 *
 * Two kinds of check here, and the second is the one that matters.
 *
 * KNOWN VALUES, taken from the standard rather than from this implementation.
 * `00:00:59;29` → 1799 and `00:01:00;02` → 1800 are the two frames the whole
 * of drop frame turns on; an implementation that is off by one there is off by
 * 108 frames an hour, and looks perfectly reasonable for the first minute.
 *
 * EXHAUSTIVE ROUND TRIP over a full hour. A hand-checked table can only cover
 * the cases somebody thought of; walking every frame of an hour at 29.97 DF
 * covers the 54 minute boundaries, the six ten-minute exemptions and the hour
 * rollover without anybody having to think of them.
 */

import { describe, expect, it } from 'vitest';
import {
  TimecodeError,
  framesToTimecode,
  isTimecode,
  timecodeFormat,
  timecodeToFrames,
} from '../src/timecode.js';

const ND30 = { base: 30, dropFrame: false };
const DF30 = { base: 30, dropFrame: true };
const ND25 = { base: 25, dropFrame: false };
const ND24 = { base: 24, dropFrame: false };

describe('timecodeFormat', () => {
  it('labels 29.97 as base 30 drop-frame, and 23.976 as base 24 non-drop', () => {
    // The LABEL counts to 30 at 29.97 — that is the entire point of drop
    // frame, and a format that reported base 29 would be unusable.
    expect(timecodeFormat(30000 / 1001)).toEqual({ base: 30, dropFrame: true });
    expect(timecodeFormat(60000 / 1001)).toEqual({ base: 60, dropFrame: true });
    // 23.976 has NO drop-frame form. Film-originated rates never did.
    expect(timecodeFormat(24000 / 1001)).toEqual({ base: 24, dropFrame: false });
    expect(timecodeFormat(25)).toEqual({ base: 25, dropFrame: false });
    expect(timecodeFormat(30)).toEqual({ base: 30, dropFrame: false });
    // Opt out: legal, and used where a non-drop count is the house standard.
    expect(timecodeFormat(30000 / 1001, false)).toEqual({ base: 30, dropFrame: false });
  });

  it('refuses a frame rate that is not one', () => {
    expect(() => timecodeFormat(0)).toThrow(TimecodeError);
    expect(() => timecodeFormat(Number.NaN)).toThrow(/must be positive/);
  });
});

describe('non-drop is plain counting', () => {
  it('round-trips the obvious cases at 30, 25 and 24', () => {
    expect(framesToTimecode(0, ND30)).toBe('00:00:00:00');
    expect(framesToTimecode(29, ND30)).toBe('00:00:00:29');
    expect(framesToTimecode(30, ND30)).toBe('00:00:01:00');
    expect(framesToTimecode(108_000, ND30)).toBe('01:00:00:00');
    expect(framesToTimecode(90_000, ND25)).toBe('01:00:00:00');
    expect(framesToTimecode(86_400, ND24)).toBe('01:00:00:00');

    for (const [fmt, frames] of [[ND30, 108_000], [ND25, 90_000], [ND24, 86_400]] as const) {
      expect(timecodeToFrames(framesToTimecode(frames, fmt), fmt)).toBe(frames);
    }
  });
});

describe('drop frame', () => {
  it('matches the standard at the two frames the whole thing turns on', () => {
    // Nothing is skipped inside the first minute…
    expect(framesToTimecode(1798, DF30)).toBe('00:00:59;28');
    expect(framesToTimecode(1799, DF30)).toBe('00:00:59;29');
    // …and then ;00 and ;01 do not exist at minute 1.
    expect(framesToTimecode(1800, DF30)).toBe('00:01:00;02');
    expect(framesToTimecode(1801, DF30)).toBe('00:01:00;03');
  });

  it('does NOT skip at every tenth minute — the exemption that makes it work', () => {
    // Minute 10 keeps ;00, which is what stops the correction overshooting.
    const atTenMinutes = 17_982;
    expect(framesToTimecode(atTenMinutes, DF30)).toBe('00:10:00;00');
    expect(framesToTimecode(atTenMinutes - 1, DF30)).toBe('00:09:59;29');
  });

  it('puts one hour where the clock does, not where a 30 fps count would', () => {
    // An hour of 29.97 is 107892 frames, not 108000. A drop-frame label of
    // 01:00:00;00 therefore lands 108 frames earlier than the non-drop one —
    // 3.6 seconds, the whole reason drop frame exists.
    expect(framesToTimecode(107_892, DF30)).toBe('01:00:00;00');
    expect(timecodeToFrames('01:00:00;00', DF30)).toBe(107_892);
    expect(timecodeToFrames('01:00:00:00', ND30) - 107_892).toBe(108);
  });

  it('round-trips EVERY frame of an hour at 29.97 drop frame', () => {
    // The check a hand-written table cannot be: 54 minute boundaries, six
    // ten-minute exemptions and the hour rollover, without anybody having to
    // think of them.
    for (let f = 0; f <= 107_892; f++) {
      const tc = framesToTimecode(f, DF30);
      expect(timecodeToFrames(tc, DF30), `frame ${f} -> ${tc}`).toBe(f);
    }
  });

  it('round-trips every frame of ten minutes at 59.94 too', () => {
    const DF60 = { base: 60, dropFrame: true };
    for (let f = 0; f <= 35_964; f++) {
      const tc = framesToTimecode(f, DF60);
      expect(timecodeToFrames(tc, DF60), `frame ${f} -> ${tc}`).toBe(f);
    }
  });
});

describe('parsing refuses what it cannot mean', () => {
  it('rejects a label drop frame skips', () => {
    // 00:01:00;00 is not a moment. Accepting it and answering with the frame
    // before or after is a one-frame conform error nobody traces back.
    expect(() => timecodeToFrames('00:01:00;00', DF30)).toThrow(/skips/);
    expect(() => timecodeToFrames('00:01:00;01', DF30)).toThrow(TimecodeError);
    // …but the tenth minute keeps them.
    expect(timecodeToFrames('00:10:00;00', DF30)).toBe(17_982);
  });

  it('rejects drop frame on a rate that has none, and a frame past the base', () => {
    expect(() => timecodeToFrames('01:00:00;00', ND25)).toThrow(/no drop-frame form/);
    expect(() => timecodeToFrames('00:00:00:30', ND30)).toThrow(/only 30 per second/);
    expect(() => timecodeToFrames('00:00:00:25', ND25)).toThrow(TimecodeError);
  });

  it('rejects malformed strings rather than guessing', () => {
    for (const bad of ['', '1:00:00:00', '01:00:00', '01:60:00:00', 'abc', '01-00-00-00']) {
      expect(() => timecodeToFrames(bad, ND30), bad).toThrow(TimecodeError);
      expect(isTimecode(bad), bad).toBe(false);
    }
    expect(isTimecode('01:00:00;12')).toBe(true);
  });

  it('rejects a negative or fractional frame index rather than wrapping', () => {
    // 23:59:59:23 as the answer to "one frame before zero" is exactly the kind
    // of plausible-looking wrongness that survives in a UI for months.
    expect(() => framesToTimecode(-1, ND30)).toThrow(/non-negative/);
    expect(() => framesToTimecode(1.5, ND30)).toThrow(TimecodeError);
  });

  it('reads the separator, not the caller, for drop frame', () => {
    // The same digits mean two different instants. A caller that passes a
    // non-drop format must not turn a drop-frame string into the wrong frame.
    expect(timecodeToFrames('01:00:00;00', ND30)).toBe(107_892);
    expect(timecodeToFrames('01:00:00:00', ND30)).toBe(108_000);
  });
});
