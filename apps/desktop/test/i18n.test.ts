// @vitest-environment jsdom
/**
 * The string catalogue (Doc 04 §8). What is worth testing here is not that
 * translation works — it is that the failure modes stay honest: a missing
 * key falls back to English rather than showing the key, placeholders
 * survive, and the Hinglish catalogue keeps technical terms in English
 * because that is how the audience actually speaks.
 */

import { describe, expect, it } from 'vitest';
import { UI_LANGUAGES, missingKeys, stringKeys, translate } from '../src/ui/i18n.ts';

/** `{name}` placeholders a string declares, as a sorted set. */
function placeholders(text: string): string[] {
  return [...new Set([...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!))].sort();
}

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

  it('shows a WINDOWS example path, with its backslashes intact', () => {
    // Two bugs in one string, and the second was self-inflicted while fixing
    // the first. It read `/path/to/footage.mp4` — a POSIX path shown to every
    // user of a Windows-only product (open-decisions.md §3). Replacing it with
    // `'C:\Users\you\Videos\clip.mp4'` in the TypeScript source then rendered
    // as `C:UsersyouVideosclip.mp4`, because `\U`, `\y`, `\V` and `\c` are not
    // escapes TS knows and collapse to the bare letter — the same trap as the
    // `\,` / `\\,` one in the renderer, and the build and every other i18n
    // assertion passed over it.
    //
    // So this asserts the rendered VALUE, which is the only thing that catches
    // an escaping bug: a source-level check would read the escapes, not the
    // string a user sees.
    for (const { id } of UI_LANGUAGES) {
      const value = translate(id, 'bin.pathPlaceholder');
      expect(value).toContain('\\');
      expect(value).toMatch(/^[A-Z]:\\/);
      expect(value).not.toContain('/');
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
    // The whole catalogue, not a sample: one Devanagari word slipping into the
    // romanized catalogue is exactly the mistake this language exists to avoid.
    for (const key of stringKeys()) {
      expect(translate('hi-Latn', key), key).not.toMatch(/[ऀ-ॿ]/);
    }
  });
});

describe('placeholders', () => {
  it('every translation carries the same placeholders as its English original', () => {
    // A dropped `{count}` is silent: the sentence still reads, it just lies
    // about the number. A stray one prints a literal `{eta}` on screen.
    for (const key of stringKeys()) {
      const expected = placeholders(translate('en', key));
      for (const { id } of UI_LANGUAGES) {
        expect(placeholders(translate(id, key)), `${id} / ${key}`).toEqual(expected);
      }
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
