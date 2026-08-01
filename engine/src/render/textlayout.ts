/**
 * Per-character text layout for text animators (Doc 01 §4.10).
 *
 * `text.basic` on its own is ONE `drawtext` — ffmpeg shapes it with HarfBuzz
 * and it is correct for every script we ship, Devanagari included. Animating
 * per character means drawing one glyph per `drawtext`, and that needs two
 * things ffmpeg's CLI will not tell us: where each character sits, and
 * whether the string can legally be split at all.
 *
 * MEASUREMENT
 * -----------
 * We read the font file ourselves: `head` (units per em), `hhea` (ascender,
 * descender, the horizontal-metric count), `hmtx` (advance widths) and `cmap`
 * (code point → glyph). That is the same table FreeType would consult, so an
 * unkerned, unshaped run measured here lands exactly where `drawtext` puts
 * it — and the per-character `drawtext` calls set `text_shaping=0` so both
 * sides agree.
 *
 * WHAT THAT CANNOT DO — SAID PLAINLY
 * ----------------------------------
 * 1. **Complex scripts cannot be split.** Devanagari reorders (the matra ि is
 *    typed after its consonant and drawn before it), forms conjuncts, and
 *    stacks marks; Arabic joins; Thai stacks. Splitting a Devanagari string
 *    into code points and drawing each one alone produces dotted circles and
 *    reordered nonsense — mojibake. So `layoutText` DETECTS those scripts and
 *    falls back to a single whole-line unit with a warning: the line still
 *    renders correctly through HarfBuzz and still animates, just as one unit
 *    rather than per character. The Hinglish wedge is romanized Latin, which
 *    animates per character exactly; native-Devanagari lyric work animates
 *    per line until the GPU compositor can shape and position glyphs itself.
 * 2. **No kerning.** `hmtx` advances ignore GPOS/`kern`, so a per-character
 *    line can be a hair wider than the same string drawn in one `drawtext`.
 *    Turning shaping off on the per-character path makes the two consistent
 *    with each other; it does not make them identical to the shaped line.
 * 3. **A hard cap.** One `drawtext` per character is a real filter each; past
 *    MAX_UNITS the layer falls back to a single unit with a warning rather
 *    than building an unusable filter graph.
 */

import { readFileSync } from 'node:fs';

/** Above this many characters, per-character animation degrades to one unit. */
export const MAX_UNITS = 96;

export interface FontMetrics {
  unitsPerEm: number;
  /** Font units, positive. */
  ascender: number;
  /** Font units, negative. */
  descender: number;
  /** Advance width in font units for a code point. */
  advanceFor(codePoint: number): number;
  /** False when the font's cmap has no glyph for this code point. */
  hasGlyph(codePoint: number): boolean;
}

/* ------------------------------------------------------------------ */
/* Minimal sfnt reader                                                 */
/* ------------------------------------------------------------------ */

interface Table {
  offset: number;
  length: number;
}

function readTables(buf: Buffer): Map<string, Table> | null {
  if (buf.length < 12) return null;
  const tag = buf.readUInt32BE(0);
  // 0x00010000 = TrueType outlines, 'OTTO' = CFF outlines. A 'ttcf'
  // collection needs a face index we have no way to know here.
  if (tag !== 0x00010000 && tag !== 0x4f54544f && tag !== 0x74727565) return null;
  const numTables = buf.readUInt16BE(4);
  const tables = new Map<string, Table>();
  for (let i = 0; i < numTables; i++) {
    const rec = 12 + i * 16;
    if (rec + 16 > buf.length) return null;
    const name = buf.toString('ascii', rec, rec + 4);
    tables.set(name, { offset: buf.readUInt32BE(rec + 8), length: buf.readUInt32BE(rec + 12) });
  }
  return tables;
}

/** cmap subtable → code point to glyph index. Formats 4 and 12 cover fonts we ship. */
function readCmap(buf: Buffer, table: Table): Map<number, number> | null {
  const base = table.offset;
  if (base + 4 > buf.length) return null;
  const numSub = buf.readUInt16BE(base + 2);
  let best = -1;
  let bestScore = -1;
  for (let i = 0; i < numSub; i++) {
    const rec = base + 4 + i * 8;
    if (rec + 8 > buf.length) return null;
    const platform = buf.readUInt16BE(rec);
    const encoding = buf.readUInt16BE(rec + 2);
    const offset = buf.readUInt32BE(rec + 4);
    // Prefer full Unicode (3,10 / 0,4-6), then BMP (3,1 / 0,3).
    const score =
      (platform === 3 && encoding === 10) || (platform === 0 && encoding >= 4)
        ? 3
        : (platform === 3 && encoding === 1) || platform === 0
          ? 2
          : 1;
    if (score > bestScore) {
      bestScore = score;
      best = base + offset;
    }
  }
  if (best < 0 || best + 4 > buf.length) return null;

  const map = new Map<number, number>();
  const format = buf.readUInt16BE(best);
  if (format === 4) {
    const segCountX2 = buf.readUInt16BE(best + 6);
    const segCount = segCountX2 / 2;
    const endBase = best + 14;
    const startBase = endBase + segCountX2 + 2;
    const deltaBase = startBase + segCountX2;
    const rangeBase = deltaBase + segCountX2;
    for (let s = 0; s < segCount; s++) {
      const end = buf.readUInt16BE(endBase + s * 2);
      const start = buf.readUInt16BE(startBase + s * 2);
      if (start > end) continue;
      const delta = buf.readInt16BE(deltaBase + s * 2);
      const rangeOffset = buf.readUInt16BE(rangeBase + s * 2);
      for (let c = start; c <= end && c !== 0xffff; c++) {
        let glyph: number;
        if (rangeOffset === 0) {
          glyph = (c + delta) & 0xffff;
        } else {
          const gi = rangeBase + s * 2 + rangeOffset + (c - start) * 2;
          if (gi + 2 > buf.length) continue;
          const raw = buf.readUInt16BE(gi);
          glyph = raw === 0 ? 0 : (raw + delta) & 0xffff;
        }
        if (glyph !== 0) map.set(c, glyph);
      }
    }
    return map;
  }
  if (format === 12) {
    const nGroups = buf.readUInt32BE(best + 12);
    for (let g = 0; g < nGroups; g++) {
      const rec = best + 16 + g * 12;
      if (rec + 12 > buf.length) break;
      const start = buf.readUInt32BE(rec);
      const end = buf.readUInt32BE(rec + 4);
      const startGlyph = buf.readUInt32BE(rec + 8);
      // Guard against a pathological group blowing the map up.
      if (end - start > 0x10000) continue;
      for (let c = start; c <= end; c++) map.set(c, startGlyph + (c - start));
    }
    return map;
  }
  return null;
}

const METRICS_CACHE = new Map<string, FontMetrics | null>();

/**
 * Font metrics for a .ttf/.otf on disk, or null when the file cannot be read
 * or is a format this reader does not handle (a TrueType collection, say).
 * Cached by path for the process's lifetime: a render asks for the same font
 * once per character.
 */
export function loadFontMetrics(path: string): FontMetrics | null {
  const cached = METRICS_CACHE.get(path);
  if (cached !== undefined) return cached;
  const metrics = readFontMetrics(path);
  METRICS_CACHE.set(path, metrics);
  return metrics;
}

function readFontMetrics(path: string): FontMetrics | null {
  let buf: Buffer;
  try {
    buf = readFileSync(path);
  } catch {
    return null;
  }
  const tables = readTables(buf);
  if (!tables) return null;
  const head = tables.get('head');
  const hhea = tables.get('hhea');
  const hmtx = tables.get('hmtx');
  const cmapTable = tables.get('cmap');
  if (!head || !hhea || !hmtx || !cmapTable) return null;
  if (head.offset + 54 > buf.length || hhea.offset + 36 > buf.length) return null;

  const unitsPerEm = buf.readUInt16BE(head.offset + 18);
  if (unitsPerEm <= 0) return null;
  const ascender = buf.readInt16BE(hhea.offset + 4);
  const descender = buf.readInt16BE(hhea.offset + 6);
  const numberOfHMetrics = buf.readUInt16BE(hhea.offset + 34);
  if (numberOfHMetrics <= 0) return null;

  const cmap = readCmap(buf, cmapTable);
  if (!cmap) return null;

  const advanceOfGlyph = (glyph: number): number => {
    const i = Math.min(glyph, numberOfHMetrics - 1);
    const at = hmtx.offset + i * 4;
    if (at + 2 > buf.length) return unitsPerEm / 2;
    return buf.readUInt16BE(at);
  };

  return {
    unitsPerEm,
    ascender,
    descender,
    advanceFor(codePoint: number): number {
      const glyph = cmap.get(codePoint);
      // Unmapped code point: drawtext renders .notdef, whose advance is
      // glyph 0's — use exactly that rather than guessing.
      return advanceOfGlyph(glyph ?? 0);
    },
    hasGlyph(codePoint: number): boolean {
      return cmap.has(codePoint);
    },
  };
}

/* ------------------------------------------------------------------ */
/* Complex-script detection                                            */
/* ------------------------------------------------------------------ */

/**
 * Ranges whose text cannot be split into independently drawn code points:
 * Indic scripts (reordering + conjuncts + matras), Arabic/Syriac/Thaana
 * (joining), Hebrew (marks), Thai/Lao/Khmer/Myanmar/Tibetan (stacking), plus
 * the generic combining-mark blocks and the variation selectors. Devanagari
 * (U+0900–U+097F) is the one that matters most here: Hindi lyric work must
 * never come out as dotted circles.
 */
const COMPLEX_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x0300, 0x036f], // combining diacritical marks
  [0x0590, 0x05ff], // Hebrew
  [0x0600, 0x06ff], // Arabic
  [0x0700, 0x074f], // Syriac
  [0x0780, 0x07bf], // Thaana
  [0x0900, 0x0dff], // Devanagari .. Sinhala (all the Indic blocks)
  [0x0e00, 0x0eff], // Thai, Lao
  [0x0f00, 0x0fff], // Tibetan
  [0x1000, 0x109f], // Myanmar
  [0x1780, 0x17ff], // Khmer
  [0x1ab0, 0x1aff], // combining diacritical marks extended
  [0x1dc0, 0x1dff], // combining diacritical marks supplement
  [0x200c, 0x200f], // ZWNJ/ZWJ and the bidi marks
  [0x20d0, 0x20ff], // combining marks for symbols
  [0xfe00, 0xfe0f], // variation selectors
];

/** True when the text contains a script that must be shaped as a whole run. */
export function hasComplexScript(text: string): boolean {
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    for (const [lo, hi] of COMPLEX_RANGES) {
      if (cp >= lo && cp <= hi) return true;
    }
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* Layout                                                              */
/* ------------------------------------------------------------------ */

export interface LayoutUnit {
  /** The text this unit draws. */
  text: string;
  /** Left edge of the unit, pixels from the line's left edge. */
  x: number;
  /** Advance of this unit in pixels (its own width contribution). */
  advance: number;
  /** Whitespace units hold their place in the selector but draw nothing. */
  blank: boolean;
}

export interface TextLayout {
  units: LayoutUnit[];
  /** 'character' when every code point is its own unit, 'line' when it is one run. */
  granularity: 'character' | 'line';
  /** Total advance of the line in pixels (0 for the whole-line fallback). */
  totalWidth: number;
  /** Baseline distance from the line box top, in pixels. */
  ascentPx: number;
  /** Ascender + |descender| in pixels. */
  lineHeightPx: number;
  /** Reasons the layout is more limited than asked for — never silent. */
  warnings: string[];
}

/**
 * Lay a line out for per-character animation, or explain why it could not be.
 *
 * `granularity: 'line'` means the caller must draw the string with a single
 * shaped `drawtext` and apply the animators to that one unit; the reason is
 * in `warnings`.
 */
/**
 * Code points the font has no glyph for, deduplicated and in order.
 *
 * This is the difference between "your text is missing" and "your text
 * rendered as boxes and nobody said anything". drawtext happily draws
 * .notdef — a row of tofu — for anything the font does not cover, which for
 * a Hinglish-first product means a creator pasting Devanagari gets a
 * silently wrong frame unless a Devanagari font is present.
 */
export function uncoveredCodePoints(text: string, metrics: FontMetrics): string[] {
  const missing: string[] = [];
  const seen = new Set<number>();
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp === undefined || seen.has(cp)) continue;
    seen.add(cp);
    // Whitespace and control characters are not expected to have glyphs.
    if (ch.trim().length === 0) continue;
    if (!metrics.hasGlyph(cp)) missing.push(ch);
  }
  return missing;
}

/**
 * The same check for callers that have a font path rather than metrics —
 * the export path runs it per text layer, because a title with no animators
 * never goes through layoutText and would otherwise render tofu in silence.
 */
export function fontCoverageWarning(text: string, fontFile: string): string | null {
  const metrics = loadFontMetrics(fontFile);
  return metrics === null ? null : coverageWarning(text, metrics, fontFile);
}

function coverageWarning(text: string, metrics: FontMetrics, fontFile: string): string | null {
  const missing = uncoveredCodePoints(text, metrics);
  if (missing.length === 0) return null;
  const shown = missing.slice(0, 8).join('');
  const rest = missing.length > 8 ? ` (+${missing.length - 8} more)` : '';
  return (
    `the font has no glyph for ${shown}${rest} — those characters will render as empty boxes. ` +
    `${fontFile} does not cover this script; install or select a font that does ` +
    '(Noto Sans Devanagari for Hindi, both OFL and free).'
  );
}

export function layoutText(text: string, fontSize: number, fontFile: string): TextLayout {
  const metrics = loadFontMetrics(fontFile);
  const ascentPx = metrics ? (metrics.ascender / metrics.unitsPerEm) * fontSize : fontSize * 0.8;
  const lineHeightPx = metrics
    ? ((metrics.ascender - metrics.descender) / metrics.unitsPerEm) * fontSize
    : fontSize * 1.2;

  // Missing glyphs are orthogonal to the layout decision: a shaped
  // whole-line fallback renders tofu just as readily as the per-character
  // path, so the check runs on every route that got usable metrics.
  const coverage = metrics === null ? null : coverageWarning(text, metrics, fontFile);

  const whole = (reason: string): TextLayout => ({
    units: [{ text, x: 0, advance: 0, blank: text.trim().length === 0 }],
    granularity: 'line',
    totalWidth: 0,
    ascentPx,
    lineHeightPx,
    warnings: coverage === null ? [reason] : [reason, coverage],
  });

  if (text.length === 0) {
    return { units: [], granularity: 'character', totalWidth: 0, ascentPx, lineHeightPx, warnings: [] };
  }
  if (hasComplexScript(text)) {
    return whole(
      'per-character animation falls back to whole-line: the text uses a script that must be ' +
        'shaped as one run (Devanagari, Arabic, Thai and friends reorder and form conjuncts, so ' +
        'drawing code points separately would render mojibake)',
    );
  }
  if (!metrics) {
    return whole(
      `per-character animation falls back to whole-line: no usable metrics in ${fontFile} ` +
        '(unsupported font container?)',
    );
  }
  const chars = Array.from(text);
  if (chars.length > MAX_UNITS) {
    return whole(
      `per-character animation falls back to whole-line: ${chars.length} characters exceeds the ` +
        `${MAX_UNITS}-character limit (one drawtext filter per character)`,
    );
  }

  const units: LayoutUnit[] = [];
  let x = 0;
  for (const ch of chars) {
    const advance = (metrics.advanceFor(ch.codePointAt(0)!) / metrics.unitsPerEm) * fontSize;
    units.push({ text: ch, x, advance, blank: ch.trim().length === 0 });
    x += advance;
  }
  return {
    units,
    granularity: 'character',
    totalWidth: x,
    ascentPx,
    lineHeightPx,
    warnings: coverage === null ? [] : [coverage],
  };
}
