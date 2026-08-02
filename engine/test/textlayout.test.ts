/**
 * Per-character text layout: the font measurement, and — the part that
 * matters for the Hinglish wedge — the honest refusal to split a script that
 * has to be shaped as one run.
 */

import { describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MAX_UNITS,
  clusterize,
  hasComplexScript,
  isClusterable,
  layoutText,
  loadFontMetrics,
  uncoveredCodePoints,
} from '../src/render/textlayout.js';
import { bundledFontDir } from '../src/render/fonts.js';
import {
  compressSeries,
  evaluateTextUnits,
  linearSeriesExpr,
  seriesIsConstant,
  defaultAnimatorProps,
  type AnimatorState,
} from '../src/render/textanim.js';
import { DEFAULT_RANGE_SELECTOR } from '@sangam/formats';

/**
 * A LATIN face with no Devanagari coverage — half these cases are about what
 * happens when the font cannot draw the string.
 *
 * This used to be `/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf`,
 * which does not exist on Windows. The guarded cases then skipped silently
 * and the four unguarded ones in `font coverage` failed outright. Resolving
 * through `bundledFontDir()` — the same helper the renderer uses — makes the
 * whole file run on every platform, which is the point of bundling the fonts
 * in the first place.
 */
const FONT = join(bundledFontDir(), 'NotoSans-Bold.ttf');
const hasFont = existsSync(FONT);

/**
 * The bundled Devanagari face — the one a Hindi caption actually draws with.
 * Resolved through the same helper the renderer uses rather than a literal
 * path, because a path computed anywhere but at call time is a packaging bug
 * waiting to happen.
 */
const DEV = join(bundledFontDir(), 'NotoSansDevanagari-Regular.ttf');
const hasDev = existsSync(DEV);

describe('loadFontMetrics', () => {
  it.runIf(hasFont)('reads units-per-em, ascender and advances from a TrueType file', () => {
    const m = loadFontMetrics(FONT)!;
    expect(m).not.toBeNull();
    expect(m.unitsPerEm).toBeGreaterThan(0);
    expect(m.ascender).toBeGreaterThan(0);
    expect(m.descender).toBeLessThan(0);
    // A space is narrower than an 'M' in every sane font.
    expect(m.advanceFor(0x20)).toBeLessThan(m.advanceFor(0x4d));
    // 'i' is narrower than 'm'.
    expect(m.advanceFor(0x69)).toBeLessThan(m.advanceFor(0x6d));
  });

  it('returns null (rather than throwing) for a missing or non-font file', () => {
    expect(loadFontMetrics('/definitely/not/a/font.ttf')).toBeNull();
    // A file that exists and is not a font. This source file will do, and
    // unlike /etc/hostname it exists on Windows too — where the old fixture
    // was testing the missing-file branch a second time.
    expect(loadFontMetrics(fileURLToPath(import.meta.url))).toBeNull();
  });
});

describe('hasComplexScript', () => {
  const table: Array<[string, boolean]> = [
    ['namaste', false],
    ['Kya haal hai doston 123!?', false],
    ['नमस्ते', true],
    ['हिंदी mixed with English', true],
    ['مرحبا', true],
    ['สวัสดี', true],
    ['שלום', true],
    ['é', true], // combining acute
    ['', false],
  ];
  for (const [text, expected] of table) {
    it(`${expected ? 'flags' : 'passes'} ${JSON.stringify(text)}`, () => {
      expect(hasComplexScript(text)).toBe(expected);
    });
  }
});

describe('clusterize', () => {
  /**
   * The segmentation rule, with no font in sight — this is orthography, not
   * rendering, and it has to be right before any of the drawing matters.
   */
  const table: Array<[string, string[]]> = [
    // Consonant + matra: the matra is TYPED after and DRAWN before its
    // consonant, which is exactly why splitting code points is mojibake and
    // splitting clusters is not.
    ['कि', ['कि']],
    ['हाल', ['हा', 'ल']],
    // Virama binds forward: क् + ष is one conjunct, not two units.
    ['क्ष', ['क्ष']],
    ['नमस्ते', ['न', 'म', 'स्ते']],
    // Anusvara and candrabindu attach to the base before them.
    ['हिंदी', ['हिं', 'दी']],
    // ZWJ/ZWNJ bind, so an author who forced a half-form keeps it whole.
    ['क\u200dष', ['क\u200dष']],
    // Latin, digits and spaces are one cluster each, so a mixed line is even.
    ['ab 1', ['a', 'b', ' ', '1']],
    ['', []],
  ];
  for (const [text, expected] of table) {
    it(`splits ${JSON.stringify(text)} into ${expected.length} cluster(s)`, () => {
      expect(clusterize(text)).toEqual(expected);
    });
  }

  it('never loses or reorders a character', () => {
    for (const [text] of table) expect(clusterize(text).join('')).toBe(text);
  });
});

describe('isClusterable', () => {
  it('claims the Indic blocks and nothing else', () => {
    expect(isClusterable('नमस्ते')).toBe(true);
    expect(isClusterable('kya हाल hai')).toBe(true);
    // Bengali and Tamil share Devanagari's block layout.
    expect(isClusterable('\u0995\u09be')).toBe(true);
    // Arabic joins across a word; Thai stacks across syllables. Neither is a
    // cluster question, and claiming them would ship mojibake.
    expect(isClusterable('مرحبا')).toBe(false);
    expect(isClusterable('สวัสดี')).toBe(false);
    // Sinhala is inside 0900-0DFF but does NOT share the layout, so the rule
    // deliberately stops at Malayalam.
    expect(isClusterable('\u0dc3')).toBe(false);
    // Plain Latin has no cluster question to answer.
    expect(isClusterable('namaste')).toBe(false);
  });
});

describe('layoutText', () => {
  it.runIf(hasFont)('splits romanized Hinglish into one unit per character', () => {
    const l = layoutText('doston', 72, FONT);
    expect(l.granularity).toBe('character');
    expect(l.units.map((u) => u.text)).toEqual(['d', 'o', 's', 't', 'o', 'n']);
    expect(l.warnings).toEqual([]);
    // Positions accumulate left to right and never overlap.
    for (let i = 1; i < l.units.length; i++) {
      expect(l.units[i]!.x).toBeCloseTo(l.units[i - 1]!.x + l.units[i - 1]!.advance, 6);
    }
    expect(l.totalWidth).toBeCloseTo(l.units.at(-1)!.x + l.units.at(-1)!.advance, 6);
    expect(l.ascentPx).toBeGreaterThan(0);
    expect(l.lineHeightPx).toBeGreaterThan(l.ascentPx);
  });

  it.runIf(hasFont)('keeps spaces as units that hold their place but draw nothing', () => {
    const l = layoutText('a b', 72, FONT);
    expect(l.units.map((u) => u.blank)).toEqual([false, true, false]);
    expect(l.units[1]!.advance).toBeGreaterThan(0);
  });

  it.runIf(hasDev)('splits Devanagari into AKSHARAS, not code points', () => {
    // नमस्ते = न · म · स्ते. Three units a reader would call characters, and
    // the conjunct स्ते stays whole — splitting it would draw dotted circles.
    const l = layoutText('नमस्ते', 72, DEV);
    expect(l.granularity).toBe('cluster');
    expect(l.units.map((u) => u.text)).toEqual(['न', 'म', 'स्ते']);
    // Every unit is positioned left to right and the line has real width.
    expect(l.units[0]!.x).toBe(0);
    expect(l.units[1]!.x).toBeGreaterThan(0);
    expect(l.totalWidth).toBeGreaterThan(l.units[2]!.x);
  });

  it.runIf(hasDev)('names the conjunct rather than pretending the width is exact', () => {
    const l = layoutText('नमस्ते', 72, DEV);
    expect(l.warnings.join(' ')).toMatch(/conjunct cluster/);
    // …and a line with no virama in it makes no such claim.
    expect(layoutText('कमल', 72, DEV).warnings).toEqual([]);
  });

  it.runIf(hasDev)('animates MIXED Hinglish at one granularity throughout', () => {
    // The wedge, in one assertion: a line that code-switches mid-sentence
    // used to collapse to a single unit because one Devanagari character was
    // in it. Latin letters are their own clusters, so the whole line moves
    // character by character.
    const l = layoutText('kya हाल hai', 72, DEV);
    expect(l.granularity).toBe('cluster');
    expect(l.units.map((u) => u.text)).toEqual(
      ['k', 'y', 'a', ' ', 'हा', 'ल', ' ', 'h', 'a', 'i'],
    );
    expect(l.units[3]!.blank).toBe(true);
  });

  it.runIf(hasFont)('still clusters when the font cannot DRAW the script', () => {
    // A Latin font asked for Devanagari renders tofu whichever path is taken,
    // so the layout decision does not change — but the coverage warning is
    // what the user actually needs, and it must survive the cluster route.
    const l = layoutText('नमस्ते', 72, FONT);
    expect(l.granularity).toBe('cluster');
    expect(l.warnings.join(' ')).toMatch(/no glyph for/);
  });

  it.runIf(hasFont)('still falls back to one run for a script it cannot cluster', () => {
    // Arabic joins across a whole word: the shape of a letter depends on its
    // neighbours, which is not a cluster property and cannot be split.
    const l = layoutText('مرحبا', 72, FONT);
    expect(l.granularity).toBe('line');
    expect(l.warnings.join(' ')).toMatch(/shaped as one run/);
  });

  it('falls back with a warning when the font cannot be measured', () => {
    const l = layoutText('hello', 72, '/no/such/font.ttf');
    expect(l.granularity).toBe('line');
    expect(l.warnings.join(' ')).toMatch(/no usable metrics/);
  });

  it.runIf(hasFont)('falls back past the per-character cap', () => {
    const l = layoutText('a'.repeat(MAX_UNITS + 1), 40, FONT);
    expect(l.granularity).toBe('line');
    expect(l.warnings.join(' ')).toMatch(new RegExp(`${MAX_UNITS}-character limit`));
  });

  it.runIf(hasFont)('handles empty text without units or warnings', () => {
    const l = layoutText('', 72, FONT);
    expect(l.units).toEqual([]);
    expect(l.warnings).toEqual([]);
  });

  it.runIf(hasFont)('scales advances linearly with the font size', () => {
    const small = layoutText('abc', 40, FONT);
    const big = layoutText('abc', 80, FONT);
    expect(big.totalWidth).toBeCloseTo(small.totalWidth * 2, 4);
  });
});

/* ------------------------------------------------------------------ */

const animator = (over: Partial<AnimatorState> = {}): AnimatorState => ({
  selector: { ...DEFAULT_RANGE_SELECTOR },
  ...defaultAnimatorProps(),
  fillColor: null,
  ...over,
});

const base = { fontSize: 60, x: 0, y: 0, opacity: 100, color: '0xFFFFFF' };

describe('evaluateTextUnits', () => {
  it.runIf(hasFont)('leaves everything at the base with no animators', () => {
    const layout = layoutText('abc', 60, FONT);
    const { units } = evaluateTextUnits(layout, base, []);
    expect(units.map((u) => u.fontSize)).toEqual([60, 60, 60]);
    expect(units.map((u) => u.alpha)).toEqual([1, 1, 1]);
    expect(units.map((u) => u.color)).toEqual(['0xFFFFFF', '0xFFFFFF', '0xFFFFFF']);
  });

  it.runIf(hasFont)('applies a selector to the selected characters only', () => {
    const layout = layoutText('abcd', 60, FONT);
    const { units } = evaluateTextUnits(layout, base, [
      animator({ selector: { ...DEFAULT_RANGE_SELECTOR, units: 'characters', start: 0, end: 2 }, y: -30, opacity: 0 }),
    ]);
    expect(units[0]!.y).toBe(-30);
    expect(units[1]!.y).toBe(-30);
    expect(units[2]!.y).toBe(0);
    expect(units[0]!.alpha).toBe(0);
    expect(units[3]!.alpha).toBe(1);
  });

  it.runIf(hasFont)('blends scale toward the animator value and recentres the glyph', () => {
    const layout = layoutText('abcd', 60, FONT);
    const { units } = evaluateTextUnits(layout, base, [
      animator({ selector: { ...DEFAULT_RANGE_SELECTOR, units: 'characters', start: 0, end: 1 }, scale: 200 }),
    ]);
    expect(units[0]!.fontSize).toBeCloseTo(120, 6);
    expect(units[1]!.fontSize).toBeCloseTo(60, 6);
    // Growing about the glyph centre shifts it LEFT by half the extra width.
    expect(units[0]!.x).toBeLessThan(layout.units[0]!.x);
  });

  it.runIf(hasFont)('accumulates tracking onto LATER characters only', () => {
    const layout = layoutText('abcd', 60, FONT);
    const plain = evaluateTextUnits(layout, base, []);
    const tracked = evaluateTextUnits(layout, base, [
      animator({ selector: { ...DEFAULT_RANGE_SELECTOR, units: 'characters', start: 0, end: 1 }, tracking: 20 }),
    ]);
    expect(tracked.units[0]!.x).toBeCloseTo(plain.units[0]!.x, 6);
    for (let i = 1; i < 4; i++) {
      expect(tracked.units[i]!.x).toBeCloseTo(plain.units[i]!.x + 20, 6);
    }
    expect(tracked.lineWidth).toBeCloseTo(plain.lineWidth + 20, 6);
  });

  it.runIf(hasFont)('blends fill colour per character', () => {
    const layout = layoutText('ab', 60, FONT);
    const { units } = evaluateTextUnits(layout, base, [
      animator({ selector: { ...DEFAULT_RANGE_SELECTOR, units: 'characters', start: 0, end: 1 }, fillColor: '0x000000' }),
    ]);
    expect(units[0]!.color).toBe('0x000000');
    expect(units[1]!.color).toBe('0xFFFFFF');
  });

  it.runIf(hasFont)('warns — never silently drops — when rotation is asked for', () => {
    const layout = layoutText('ab', 60, FONT);
    const { warnings } = evaluateTextUnits(layout, base, [animator({ rotation: 15 })]);
    expect(warnings.join(' ')).toMatch(/rotation is not rendered/);
  });

  it.runIf(hasFont)('still animates the whole-line fallback as a single unit', () => {
    // Arabic, not Devanagari: Devanagari now takes the cluster path, and this
    // case is about what happens when a script genuinely cannot be split.
    const layout = layoutText('مرحبا', 60, FONT);
    expect(layout.granularity).toBe('line');
    const { units } = evaluateTextUnits(layout, base, [animator({ opacity: 0 })]);
    expect(units).toHaveLength(1);
    expect(units[0]!.alpha).toBe(0);
  });

  it.runIf(hasDev)('animates Devanagari CLUSTER BY CLUSTER — the wedge', () => {
    // The selector reaches half the line, and the units it does not reach are
    // untouched. Before the akshara path this was one unit and the whole
    // caption faded together, which is precisely what a Hindi creator could
    // not get and an English one could.
    const layout = layoutText('नमस्ते', 60, DEV);
    const { units } = evaluateTextUnits(layout, base, [
      animator({
        selector: { ...DEFAULT_RANGE_SELECTOR, units: 'characters', start: 0, end: 1 },
        opacity: 0,
      }),
    ]);
    expect(units).toHaveLength(3);
    expect(units[0]!.alpha).toBe(0);
    expect(units[2]!.alpha).toBe(1);
  });
});

describe('sampled-series compression', () => {
  it('keeps the endpoints and drops collinear middles', () => {
    const points = Array.from({ length: 11 }, (_, i) => ({ t: i / 10, v: i * 3 }));
    expect(compressSeries(points, 0.01)).toEqual([points[0], points[10]]);
  });

  it('keeps the corner of a flat-then-ramp series', () => {
    const points = Array.from({ length: 11 }, (_, i) => ({ t: i / 10, v: i < 5 ? 0 : (i - 5) * 10 }));
    const out = compressSeries(points, 0.5);
    expect(out.length).toBeGreaterThanOrEqual(3);
    expect(out.length).toBeLessThan(points.length);
    expect(out[0]).toEqual({ t: 0, v: 0 });
    expect(out.at(-1)).toEqual({ t: 1, v: 50 });
  });

  it('leaves one- and two-point series alone', () => {
    expect(compressSeries([{ t: 0, v: 1 }], 1)).toEqual([{ t: 0, v: 1 }]);
    const two = [{ t: 0, v: 1 }, { t: 1, v: 2 }];
    expect(compressSeries(two, 1)).toEqual(two);
  });

  it('detects a constant series inside a tolerance', () => {
    expect(seriesIsConstant([{ t: 0, v: 5 }, { t: 1, v: 5.001 }], 0.01)).toBe(true);
    expect(seriesIsConstant([{ t: 0, v: 5 }, { t: 1, v: 9 }], 0.01)).toBe(false);
    expect(seriesIsConstant([], 0.01)).toBe(true);
  });
});

describe('linearSeriesExpr', () => {
  it('collapses a single point to a constant', () => {
    expect(linearSeriesExpr([{ t: 0, v: 12 }])).toBe('12.000');
  });

  it('builds nested if() branches that hold outside the sampled range', () => {
    const expr = linearSeriesExpr([{ t: 0, v: 0 }, { t: 1, v: 10 }]);
    expect(expr).toContain('if(lt(t');
    expect(expr).toContain('0.000');
    expect(expr).toContain('10.000');
    // Commas are escaped for the filtergraph parser.
    expect(expr).not.toMatch(/[^\\],/);
  });

  it('returns 0 for an empty series', () => {
    expect(linearSeriesExpr([])).toBe('0');
  });
});

describe('font coverage', () => {
  it('says which characters have no glyph instead of drawing tofu quietly', () => {
    const metrics = loadFontMetrics(FONT);
    expect(metrics).not.toBeNull();
    // Devanagari on a Latin font: drawtext renders .notdef, which looks like
    // empty boxes. For a Hinglish-first product that must never be silent.
    const missing = uncoveredCodePoints('नमस्ते doston', metrics!);
    expect(missing.length).toBeGreaterThan(0);
    expect(missing.join('')).not.toContain('d');
  });

  it('reports nothing for text the font covers', () => {
    const metrics = loadFontMetrics(FONT);
    expect(uncoveredCodePoints('kya haal hai doston', metrics!)).toEqual([]);
  });

  it('ignores whitespace, which is not expected to have a glyph', () => {
    const metrics = loadFontMetrics(FONT);
    expect(uncoveredCodePoints('  \t\n ', metrics!)).toEqual([]);
  });

  it('warns through layoutText, and names a font that would work', () => {
    const layout = layoutText('नमस्ते', 48, FONT);
    const coverage = layout.warnings.find((w) => w.includes('no glyph'));
    expect(coverage).toBeDefined();
    expect(coverage).toContain('Noto Sans Devanagari');
    // The layout succeeded — Devanagari clusters — and the coverage problem is
    // reported alongside it. They are different problems: this font can be
    // MEASURED for Devanagari (the cmap answers, with .notdef) but cannot DRAW
    // it, and fixing the layout does not fix the tofu.
    expect(layout.granularity).toBe('cluster');
  });

  it('adds no coverage warning on the per-character path for covered text', () => {
    const layout = layoutText('haal', 48, FONT);
    expect(layout.granularity).toBe('character');
    expect(layout.warnings).toEqual([]);
  });
});
