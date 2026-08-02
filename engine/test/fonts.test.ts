/**
 * Font resolution: the layer between "a text layer names a font" and "ffmpeg
 * draws glyphs". Two shipped bugs live here — a hard-coded /usr/share path
 * that does not exist on Windows, and Devanagari drawn as empty boxes.
 */

import { describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { basename, sep } from 'node:path';
import {
  defaultFontFile,
  fontBundleProblem,
  fontconfigExplanation,
  resetFontCache,
  resolveFont,
  substitutionNote,
} from '../src/render/fonts.js';

const HINDI = 'नमस्ते';
const ROMAN = 'kya haal hai doston';

describe('default font', () => {
  it('resolves to a bundled OFL face, not a system path', () => {
    const path = defaultFontFile();
    expect(existsSync(path)).toBe(true);
    // The bundle is what makes text work on Windows, where the old
    // /usr/share/fonts default simply did not exist. Compare with forward
    // slashes: this very assertion failed on Windows for reading the
    // separator rather than the directory — a Unix-shaped test for the fix
    // to a Unix-shaped bug.
    expect(path.split(sep).join('/')).toContain('assets/fonts');
  });
});

describe('fontconfigExplanation', () => {
  it('says nothing about a failure that has nothing to do with fonts', () => {
    expect(fontconfigExplanation('No such file or directory')).toBeNull();
    expect(fontconfigExplanation('')).toBeNull();
  });

  it('translates the Windows error that means "the font file would not open"', () => {
    // The literal line a Windows user gets, which mentions neither fonts nor
    // Sangam and is what actually failed a render on their machine.
    const said = fontconfigExplanation('Fontconfig error: Cannot load default config file: File not found');
    expect(said).not.toBeNull();
    expect(said).toContain('FONT problem');
    expect(said).toContain('fontFile');
  });

  it('names where it looked when the bundle really is missing', () => {
    const before = process.env['SANGAM_FONT_DIR'];
    process.env['SANGAM_FONT_DIR'] = '/nowhere/at/all';
    resetFontCache();
    try {
      // Only assertable when no SYSTEM face rescues it either — which is not
      // true of a CI Linux box, so the bundle half is conditional. The
      // translation itself is not.
      const problem = fontBundleProblem();
      if (problem !== null) {
        expect(problem).toContain('/nowhere/at/all');
        expect(problem).toContain('SANGAM_FONT_DIR');
        expect(fontconfigExplanation('Fontconfig error: x')).toContain('/nowhere/at/all');
      }
    } finally {
      if (before === undefined) delete process.env['SANGAM_FONT_DIR'];
      else process.env['SANGAM_FONT_DIR'] = before;
      resetFontCache();
    }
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
