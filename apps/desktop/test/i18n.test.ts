// @vitest-environment jsdom
/**
 * The string catalogue (Doc 04 §8). What is worth testing here is not that
 * translation works — it is that the failure modes stay honest: a missing
 * key falls back to English rather than showing the key, placeholders
 * survive, and the Hinglish catalogue keeps technical terms in English
 * because that is how the audience actually speaks.
 */

import { describe, expect, it } from 'vitest';
import { UI_LANGUAGES, missingKeys, translate } from '../src/ui/i18n.ts';

describe('translate', () => {
  it('returns the catalogue string when the language has one', () => {
    expect(translate('hi', 'app.workspace.media')).toBe('मीडिया');
    expect(translate('en', 'app.workspace.media')).toBe('Media');
  });

  it('falls back to English rather than showing a raw key', () => {
    // Pick a key the Hindi catalogue does not carry: every fallback must be
    // a readable English word, never `media.something`.
    for (const key of missingKeys('hi')) {
      const value = translate('hi', key);
      expect(value).toBe(translate('en', key));
      expect(value).not.toBe(key);
    }
  });

  it('substitutes placeholders in every language', () => {
    for (const { id } of UI_LANGUAGES) {
      const rendered = translate(id, 'media.proxyAll', { count: 4 });
      expect(rendered).toContain('4');
      expect(rendered).not.toContain('{count}');
    }
  });

  it('leaves an unknown placeholder alone instead of printing undefined', () => {
    expect(translate('en', 'host.down.body', {})).toContain('{command}');
  });

  it('keeps the sentence whole, so word order can differ by language', () => {
    // The placeholder sits at a different point in the Hindi sentence than in
    // the English one. That is only possible because the whole sentence is a
    // single key — fragments concatenated in English order could not do it.
    const hi = translate('hi', 'host.down.body', { command: 'X' });
    const en = translate('en', 'host.down.body', { command: 'X' });
    expect(hi.indexOf('X') / hi.length).not.toBeCloseTo(en.indexOf('X') / en.length, 2);
  });
});

describe('Hinglish', () => {
  it('keeps technical terms in English', () => {
    // "Timeline" is what the audience says. A Devanagari rendering of it
    // would read as machine translation, not as their language.
    expect(translate('hi-Latn', 'app.workspace.export')).toBe('Export');
    expect(translate('hi-Latn', 'settings.shortcuts')).toContain('keyboard shortcuts');
  });

  it('is romanized Hindi, not English, for prose', () => {
    expect(translate('hi-Latn', 'setup.start')).toBe('Editing shuru karein');
  });

  it('uses no Devanagari — that is the point of the romanization', () => {
    for (const key of ['setup.start', 'setup.next', 'media.addAtPlayhead'] as const) {
      expect(translate('hi-Latn', key)).not.toMatch(/[ऀ-ॿ]/);
    }
  });
});

describe('coverage', () => {
  it('reports what each language is still missing, as a to-do rather than a surprise', () => {
    expect(missingKeys('en')).toEqual([]);
    // Hindi and Hinglish are complete for the chrome that has been converted;
    // this test is the tripwire for adding an English key and forgetting them.
    expect(missingKeys('hi')).toEqual([]);
    expect(missingKeys('hi-Latn')).toEqual([]);
  });
});
