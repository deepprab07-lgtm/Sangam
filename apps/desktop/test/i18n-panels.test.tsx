// @vitest-environment jsdom
/**
 * The second half of the Doc 04 §8 pass: the strings that are NOT rendered
 * from a component's own JSX.
 *
 * Three things are worth pinning here, because each has a way of silently
 * regressing:
 *
 *  1. Failure text. `describeError`/`describeIssues` are what the Color,
 *     Motion, AI Tools, Media and Timeline panels put on screen when the
 *     engine says no. They translate at CALL time (`tNow`) rather than from a
 *     render, so nothing would catch a regression except a test like this.
 *  2. What deliberately does NOT translate — an ApiError `code` and the
 *     engine's own message are machine-readable and pass through untouched.
 *  3. Plan warnings. `planCutRemoval` is a pure helper; its warnings are shown
 *     to the user before a single word of their speech is cut.
 */

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ApiError } from '../src/ui/api.ts';
import { describeError, describeIssues } from '../src/ui/hooks/errors.ts';
import { planCutRemoval, type TimelineClipForCuts } from '../src/ui/hooks/fillerOps.ts';
import { setUiLanguage } from '../src/ui/prefs.ts';
import { translate } from '../src/ui/i18n.ts';
import { TrackHeader } from '../src/ui/components/TrackHeader.tsx';

// prefs.ts is the single source of "what language is the UI in"; every helper
// under test reads it, so switching it here is the whole fixture.
const speak = (lang: 'en' | 'hi' | 'hi-Latn'): void => setUiLanguage(lang);

afterEach(() => {
  cleanup();
  speak('en');
});

describe('failure text', () => {
  it('translates the framing and leaves the engine payload alone', () => {
    const err = new ApiError('clip.not_found', 'no clip with id c_x');

    speak('en');
    expect(describeError(err)).toBe('clip.not_found: no clip with id c_x');

    // The code is what agents, tests and the MCP surface all match on, and the
    // message is the engine's own sentence: both must survive verbatim in
    // every language.
    for (const lang of ['hi', 'hi-Latn'] as const) {
      speak(lang);
      expect(describeError(err)).toContain('clip.not_found');
      expect(describeError(err)).toContain('no clip with id c_x');
    }
  });

  it('translates the empty-issue fallback, which is entirely our own words', () => {
    speak('en');
    expect(describeIssues([])).toBe('edit rejected');
    speak('hi');
    expect(describeIssues(undefined)).toBe(translate('hi', 'error.editRejected'));
    expect(describeIssues(undefined)).toMatch(/[ऀ-ॿ]/);
    speak('hi-Latn');
    expect(describeIssues([])).toBe('Edit reject hua');
  });

  it('still passes a plain Error through as its own message', () => {
    speak('hi');
    expect(describeError(new Error('boom'))).toBe('boom');
  });
});

describe('cut-removal warnings', () => {
  /** One 10s clip at 2x, cut in the middle, so it needs two segments. */
  const clips: TimelineClipForCuts[] = [
    { id: 'c_1', track: 'tr_1', media: 'm_1', start: 0, dur: 10, in: 0, speed: 2, fxCount: 0 },
  ];
  const cuts = [{ start: 6, dur: 2 }];

  it('is English by default, so a test or a script reads the same sentence', () => {
    speak('en');
    const plan = planCutRemoval('m_1', cuts, clips);
    expect(plan.skipped).toHaveLength(1);
    expect(plan.warnings.join(' ')).toMatch(/speed is 2x/);
  });

  it('follows the UI language, because the user reads it before pressing apply', () => {
    speak('hi');
    const plan = planCutRemoval('m_1', cuts, clips);
    expect(plan.warnings.join(' ')).toMatch(/[ऀ-ॿ]/);
    // The number is still a number and the multiplier is still a multiplier.
    expect(plan.warnings.join(' ')).toContain('2x');
    expect(plan.skipped[0]!.reason).toMatch(/[ऀ-ॿ]/);
  });

  it('romanizes for Hinglish without a single Devanagari character', () => {
    speak('hi-Latn');
    const plan = planCutRemoval('m_1', cuts, clips);
    expect(plan.warnings.join(' ')).not.toMatch(/[ऀ-ॿ]/);
    expect(plan.warnings.join(' ')).toMatch(/2x/);
  });
});

describe('track header', () => {
  it('names one flag four different ways, in the UI language', () => {
    // Video says hide/show, audio says mute/unmute — and each is a WHOLE
    // sentence per language, never "Mute" glued to a track name.
    speak('hi');
    render(<TrackHeader name="V1" kindLabel="V" kind="video" onToggleMute={() => undefined} />);
    expect(screen.getByLabelText(translate('hi', 'track.hide', { name: 'V1' }))).toBeTruthy();
    cleanup();

    render(<TrackHeader name="A1" kindLabel="A" kind="audio" muted onToggleMute={() => undefined} />);
    expect(screen.getByLabelText(translate('hi', 'track.unmute', { name: 'A1' }))).toBeTruthy();
  });
});
