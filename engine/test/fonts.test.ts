/**
 * Font resolution: the layer between "a text layer names a font" and "ffmpeg
 * draws glyphs". Two shipped bugs live here — a hard-coded /usr/share path
 * that does not exist on Windows, and Devanagari drawn as empty boxes.
 */

import { describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import { defaultFontFile, resolveFont, substitutionNote } from '../src/render/fonts.js';

const HINDI = 'नमस्ते';
const ROMAN = 'kya haal hai doston';

describe('default font', () => {
  it('resolves to a bundled OFL face, not a system path', () => {
    const path = defaultFontFile();
    expect(existsSync(path)).toBe(true);
    // The bundle is what makes text work on Windows, where the old
    // /usr/share/fonts default simply did not exist.
    expect(path).toContain('assets/fonts');
  });
});

describe('resolveFont', () => {
  it('keeps the requested font when it covers the text', () => {
    const latin = resolveFont(ROMAN);
    expect(latin.stillMissing).toEqual([]);
    expect(latin.substitutedFrom).toBeUndefined();
    expect(substitutionNote(latin)).toBeNull();
  });

  it('substitutes a Devanagari face rather than drawing boxes', () => {
    const hindi = resolveFont(HINDI);
    expect(basename(hindi.path)).toContain('Devanagari');
    expect(hindi.stillMissing).toEqual([]);
    expect(hindi.substitutedFrom).toBeDefined();
    expect(substitutionNote(hindi)).toContain('cannot draw every character');
  });

  it('reports the remainder for mixed scripts no single face covers', () => {
    // One drawtext call means one font, and no Noto face carries both
    // Devanagari and Latin. The resolver minimises the damage and the
    // caller warns; it never pretends the string rendered.
    const mixed = resolveFont(`${HINDI} doston`);
    expect(basename(mixed.path)).toContain('Devanagari');
    expect(mixed.stillMissing.length).toBeGreaterThan(0);
    expect(mixed.stillMissing.join('')).not.toMatch(/[ऀ-ॿ]/);
  });

  it('falls back to the default when the requested file cannot be read', () => {
    const resolved = resolveFont(ROMAN, '/nonexistent/font.ttf');
    expect(resolved.path).toBe(defaultFontFile());
    expect(resolved.substitutedFrom).toBe('/nonexistent/font.ttf');
  });

  it('honours an explicit font that covers the text', () => {
    const explicit = defaultFontFile();
    const resolved = resolveFont(ROMAN, explicit);
    expect(resolved.path).toBe(explicit);
    expect(resolved.substitutedFrom).toBeUndefined();
  });
});
