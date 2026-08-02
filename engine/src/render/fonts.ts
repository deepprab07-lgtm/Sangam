/**
 * Font resolution.
 *
 * Two problems this exists to solve, both of which produced a wrong picture
 * with no error:
 *
 *  1. The default font was a hard-coded `/usr/share/fonts/...` path. That
 *     file does not exist on Windows or macOS, so every title on the primary
 *     target platform was a broken drawtext.
 *  2. Even on Linux the default had no Devanagari coverage, so Hindi drew as
 *     a row of empty boxes — the worst possible failure for a product whose
 *     audience types Devanagari.
 *
 * Both are fixed by shipping the fonts (assets/fonts, all OFL, ₹0 per the
 * Doc 04 asset manifest) and picking one that can actually draw the string.
 * Automatic fallback by coverage is what every text engine does; it is not
 * the "silent approximation" this project refuses, because the result is
 * correct — but a substitution is still reported so the user knows why their
 * title changed typeface.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadFontMetrics, uncoveredCodePoints } from './textlayout.js';

/**
 * `<repo>/assets/fonts` from this module's compiled location
 * (engine/dist/render/fonts.js). SANGAM_FONT_DIR overrides it, which is what
 * a packaged app will set once the fonts move next to the binary.
 */
export function bundledFontDir(): string {
  const override = process.env['SANGAM_FONT_DIR'];
  if (override !== undefined && override !== '') return override;
  return fileURLToPath(new URL('../../../assets/fonts', import.meta.url));
}

/**
 * Candidates in preference order. Latin first because most text is Latin and
 * NotoSans has the wider Latin range; the Devanagari face is what rescues
 * Hindi. Both weights are listed so a bold request has somewhere to land.
 */
const BUNDLED = [
  'NotoSans-Bold.ttf',
  'NotoSans-Regular.ttf',
  'NotoSansDevanagari-Bold.ttf',
  'NotoSansDevanagari-Regular.ttf',
] as const;

/** Last-resort system fonts, only if the bundle is missing (dev checkouts). */
const SYSTEM_FALLBACKS = [
  '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  'C:\\Windows\\Fonts\\arialbd.ttf',
  'C:\\Windows\\Fonts\\arial.ttf',
  '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
  '/System/Library/Fonts/Helvetica.ttc',
];

let defaultCache: string | null = null;

/** The font used when a text layer names none. */
export function defaultFontFile(): string {
  if (defaultCache !== null) return defaultCache;
  const dir = bundledFontDir();
  for (const name of BUNDLED) {
    const path = join(dir, name);
    if (existsSync(path)) {
      defaultCache = path;
      return path;
    }
  }
  for (const path of SYSTEM_FALLBACKS) {
    if (existsSync(path)) {
      defaultCache = path;
      return path;
    }
  }
  // Nothing found: hand back the first bundled path anyway so the error names
  // where we looked, rather than failing with an empty string.
  defaultCache = join(dir, BUNDLED[0]);
  return defaultCache;
}

/** Test seam — the resolver caches, and tests move SANGAM_FONT_DIR around. */
export function resetFontCache(): void {
  defaultCache = null;
}

/**
 * A sentence explaining the font bundle, when there ISN'T one — otherwise
 * null.
 *
 * This exists because of how the failure presents. `defaultFontFile()` hands
 * back a path that may not exist so the error can name where it looked; the
 * renderer then puts that path in `fontfile=`; ffmpeg's drawtext fails to open
 * it and, being built with libfontconfig, quietly asks FONTCONFIG for a
 * default face instead. On Linux and macOS fontconfig has a config file and
 * something gets drawn. On WINDOWS it does not, and the whole render dies
 * with:
 *
 *     Fontconfig error: Cannot load default config file: File not found
 *
 * — which says nothing about fonts being missing, nothing about Sangam, and
 * sends the reader off to install fontconfig on a machine that has no such
 * thing. Anywhere that error can surface, this sentence should surface with
 * it.
 */
export function fontBundleProblem(): string | null {
  const dir = bundledFontDir();
  if (BUNDLED.some((name) => existsSync(join(dir, name)))) return null;
  if (SYSTEM_FALLBACKS.some((path) => existsSync(path))) return null;
  return (
    `No usable font file was found. Sangam ships its fonts in assets/fonts; looked in ${dir} ` +
    `(override with SANGAM_FONT_DIR).`
  );
}

/**
 * Translate a fontconfig complaint in ffmpeg's stderr, or return null when
 * there is none.
 *
 * Lives here rather than in the renderer because the explanation is entirely
 * about fonts, and because it must be testable on a machine where fontconfig
 * works fine — which is every machine this project's CI runs on.
 */
export function fontconfigExplanation(stderr: string): string | null {
  if (!/fontconfig/i.test(stderr)) return null;
  return (
    'This is a FONT problem, not a fontconfig one: ffmpeg could not open the font file a text ' +
    'layer asked for, and fell back to fontconfig — which has no default configuration on ' +
    'Windows, so the render died instead of merely changing typeface. ' +
    (fontBundleProblem() ??
      'The bundled fonts are present, so check the fontFile on the text layer.')
  );
}

export interface ResolvedFont {
  /** The font file to hand ffmpeg. */
  path: string;
  /**
   * Set when `path` is not the font that was asked for. Informational: the
   * text renders correctly, but in a different typeface.
   */
  substitutedFrom?: string;
  /** Characters no available font can draw. Empty when everything resolved. */
  stillMissing: string[];
}

/**
 * Pick a font that can draw `text`.
 *
 * The requested font wins whenever it covers the string. Otherwise the
 * bundled faces are searched for the one leaving the fewest characters
 * undrawable, and the remainder is returned for the caller to warn about.
 */
export function resolveFont(text: string, requested?: string): ResolvedFont {
  const wanted = requested !== undefined && requested !== '' ? requested : defaultFontFile();
  const metrics = loadFontMetrics(wanted);
  if (metrics === null) {
    // Unreadable or missing file: fall straight to the default and let the
    // caller report the swap.
    const fallback = defaultFontFile();
    if (fallback === wanted) return { path: wanted, stillMissing: [] };
    const fallbackMetrics = loadFontMetrics(fallback);
    return {
      path: fallback,
      substitutedFrom: wanted,
      stillMissing: fallbackMetrics === null ? [] : uncoveredCodePoints(text, fallbackMetrics),
    };
  }

  const missing = uncoveredCodePoints(text, metrics);
  if (missing.length === 0) return { path: wanted, stillMissing: [] };

  // Pick the face that leaves the fewest characters undrawable. A full cover
  // wins outright; failing that, fewer boxes is strictly better than more.
  //
  // MIXED SCRIPTS ARE THE HONEST LIMIT HERE. "नमस्ते doston" needs Devanagari
  // AND Latin, and no single Noto face carries both — one drawtext call means
  // one font, so whichever way this goes, half the string is boxes. Real
  // per-run fallback needs the string split by script and drawn as separate
  // positioned runs; that is a renderer change, not a resolver one, and until
  // it lands the caller warns rather than pretending. Devanagari-only titles
  // and romanized Hinglish — the two cases creators actually type — both
  // resolve cleanly.
  let best = { path: wanted, missing, substituted: false };
  const dir = bundledFontDir();
  for (const name of BUNDLED) {
    const candidate = join(dir, name);
    if (candidate === wanted || !existsSync(candidate)) continue;
    const candidateMetrics = loadFontMetrics(candidate);
    if (candidateMetrics === null) continue;
    const candidateMissing = uncoveredCodePoints(text, candidateMetrics);
    if (candidateMissing.length < best.missing.length) {
      best = { path: candidate, missing: candidateMissing, substituted: true };
      if (candidateMissing.length === 0) break;
    }
  }
  return {
    path: best.path,
    ...(best.substituted ? { substitutedFrom: wanted } : {}),
    stillMissing: best.missing,
  };
}

/** The sentence shown when a substitution happened. */
export function substitutionNote(resolved: ResolvedFont): string | null {
  if (resolved.substitutedFrom === undefined) return null;
  return (
    `text drawn with ${resolved.path} instead of ${resolved.substitutedFrom}: ` +
    'the requested font cannot draw every character in this string'
  );
}
