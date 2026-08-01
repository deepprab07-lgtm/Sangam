/**
 * Subtitle import — SRT, WebVTT and ASS/SSA into caption items.
 *
 * Doc 01 §6 asks for "OTIO/SRT/ASS interchange". Export existed in both
 * directions that matter for delivery (`generateSrt` sidecars, `generateAss`
 * for burn-in) and OTIO goes out; this is the way IN, for the creator who
 * already has a subtitle file from another tool and does not want to
 * re-transcribe.
 *
 * THE ONE HONEST APPROXIMATION, stated up front because it changes what the
 * caption styles can do. A `CaptionTrack` stores one item PER WORD, which is
 * what karaoke fill, word pop and typewriter animate. A subtitle file stores
 * one cue per LINE. Nothing in the file says when each word inside a line is
 * spoken, so word times are ESTIMATED — the cue's span is divided among its
 * words in proportion to their length. The estimate is reported as a warning
 * every time, and the caller is told to re-transcribe if per-word timing
 * matters. Inventing per-word times silently is the failure this codebase
 * refuses; refusing the import outright would be worse, because line-level
 * captions render correctly in Minimal and Bold Chunk and are exactly what a
 * migrating user is asking for.
 *
 * Times are parsed to EXACT rationals over their own precision (milliseconds
 * for SRT/VTT, centiseconds for ASS) and never round-tripped through float
 * seconds — the same rule the rest of the format follows.
 */

import { rt, type RationalTime } from '@sangam/formats';

export type SubtitleFormat = 'srt' | 'vtt' | 'ass';

export interface SubtitleCue {
  start: RationalTime;
  /** Exclusive end. */
  end: RationalTime;
  /** Cue text with markup stripped; internal line breaks become spaces. */
  text: string;
}

export interface ParsedSubtitles {
  format: SubtitleFormat;
  cues: SubtitleCue[];
  /** Everything the caller must be told: skipped blocks, clamped times, estimates. */
  warnings: string[];
}

export class SubtitleError extends Error {
  constructor(
    readonly code: 'subtitle.unknown_format' | 'subtitle.empty' | 'subtitle.bad_time',
    message: string,
  ) {
    super(message);
    this.name = 'SubtitleError';
  }
}

/* ------------------------------------------------------------------ */
/* Timestamps                                                          */
/* ------------------------------------------------------------------ */

/**
 * `HH:MM:SS,mmm` / `HH:MM:SS.mmm` / `MM:SS.mmm` → an exact rational over
 * 1000. Both separators are accepted for both formats: files in the wild mix
 * them, and a parser that is stricter than the players is just a way to
 * reject a file that works everywhere else.
 */
function parseMsTime(raw: string, where: string): RationalTime {
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{1,2})[.,](\d{1,3})$/.exec(raw.trim());
  if (!m) throw new SubtitleError('subtitle.bad_time', `${where}: cannot read the timestamp "${raw}"`);
  const [, h, mm, ss, frac] = m;
  const ms = Number(frac!.padEnd(3, '0'));
  return rt(((Number(h ?? '0') * 60 + Number(mm)) * 60 + Number(ss)) * 1000 + ms, 1000);
}

/** ASS `H:MM:SS.cc` — centiseconds, and the hour field is always present. */
function parseAssTime(raw: string, where: string): RationalTime {
  const m = /^(\d+):(\d{2}):(\d{2})[.,](\d{1,2})$/.exec(raw.trim());
  if (!m) throw new SubtitleError('subtitle.bad_time', `${where}: cannot read the timestamp "${raw}"`);
  const [, h, mm, ss, cs] = m;
  return rt(((Number(h) * 60 + Number(mm)) * 60 + Number(ss)) * 100 + Number(cs!.padEnd(2, '0')), 100);
}

function seconds(t: RationalTime): number {
  return t.num / t.den;
}

/* ------------------------------------------------------------------ */
/* Text cleanup                                                        */
/* ------------------------------------------------------------------ */

/**
 * Markup a caption ITEM cannot carry. Sangam's caption styles own the look
 * (Doc 01 §4.11 — the style is a preset, not a per-cue decision), so inline
 * colour and position overrides are dropped rather than half-honoured. What
 * survives is the words, which is what gets re-styled.
 */
function stripMarkup(raw: string, format: SubtitleFormat): { text: string; hadMarkup: boolean } {
  let text = raw;
  let hadMarkup = false;
  if (format === 'ass') {
    // {\an8}, {\pos(…)}, {\c&HFFFFFF&} … and the \N / \n / \h escapes.
    if (/\{\\[^}]*\}/.test(text)) hadMarkup = true;
    text = text.replace(/\{\\[^}]*\}/g, '');
    text = text.replace(/\\[Nn]/g, ' ').replace(/\\h/g, ' ');
  } else {
    // <i>, <b>, <font color=…>, and VTT's <c.classname> / <00:00:01.000>.
    if (/<[^>]+>/.test(text)) hadMarkup = true;
    text = text.replace(/<[^>]+>/g, '');
    // SRT sometimes carries the same {\anN} tags ASS does.
    if (/\{\\[^}]*\}/.test(text)) hadMarkup = true;
    text = text.replace(/\{\\[^}]*\}/g, '');
  }
  return { text: text.replace(/\s+/g, ' ').trim(), hadMarkup };
}

/* ------------------------------------------------------------------ */
/* Format detection                                                    */
/* ------------------------------------------------------------------ */

/**
 * By CONTENT, not by extension. A file's name is a claim; its bytes are
 * evidence, and mislabelled `.txt` subtitle files are common enough that
 * trusting the extension would fail the import for no reason. `fileName` is
 * only a tiebreak and only when the content says nothing.
 */
export function detectSubtitleFormat(text: string, fileName?: string): SubtitleFormat | null {
  const head = text.slice(0, 4096);
  if (/^﻿?WEBVTT/.test(head)) return 'vtt';
  if (/^\s*\[Script Info\]/i.test(head) || /^\s*\[V4\+? Styles\]/im.test(head)) return 'ass';
  if (/^\s*Dialogue:/im.test(head)) return 'ass';
  // An SRT cue line is the only remaining thing with an arrow between two
  // comma-or-dot timestamps.
  if (/\d{1,2}:\d{2}:\d{2}[.,]\d{1,3}\s*-->/.test(head)) return 'srt';
  const ext = fileName?.toLowerCase().match(/\.(srt|vtt|ass|ssa)$/)?.[1];
  if (ext === 'srt') return 'srt';
  if (ext === 'vtt') return 'vtt';
  if (ext === 'ass' || ext === 'ssa') return 'ass';
  return null;
}

/* ------------------------------------------------------------------ */
/* Parsers                                                             */
/* ------------------------------------------------------------------ */

const CUE_ARROW = /^(.+?)\s*-->\s*([^\s]+)(?:\s+.*)?$/;

/** SRT and WebVTT differ only in the header, the cue-id line and the markup. */
function parseCueList(text: string, format: 'srt' | 'vtt', warnings: string[]): SubtitleCue[] {
  const body = format === 'vtt' ? text.replace(/^﻿?WEBVTT[^\n]*\n/, '') : text.replace(/^﻿/, '');
  const blocks = body.split(/\r?\n\s*\r?\n/);
  const cues: SubtitleCue[] = [];

  for (const block of blocks) {
    const lines = block.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length === 0) continue;
    // WebVTT metadata blocks carry no timing and are not cues.
    if (format === 'vtt' && /^(NOTE|STYLE|REGION)\b/.test(lines[0]!.trim())) continue;

    const arrowAt = lines.findIndex((l) => CUE_ARROW.test(l));
    if (arrowAt < 0) {
      warnings.push(`skipped a block with no "-->" timing line: ${JSON.stringify(lines[0]!.slice(0, 40))}`);
      continue;
    }
    const m = CUE_ARROW.exec(lines[arrowAt]!)!;
    const where = `cue ${cues.length + 1}`;
    const start = parseMsTime(m[1]!, where);
    const end = parseMsTime(m[2]!, where);
    // Lines before the arrow are the optional cue id/number — never text.
    const raw = lines.slice(arrowAt + 1).join(' ');
    const { text: cleaned, hadMarkup } = stripMarkup(raw, format);
    if (cleaned.length === 0) {
      warnings.push(`${where} has no text after markup was removed — skipped`);
      continue;
    }
    if (hadMarkup) {
      warnings.push(`${where}: inline styling was removed — the caption style owns the look`);
    }
    cues.push({ start, end, text: cleaned });
  }
  return cues;
}

/**
 * ASS/SSA `[Events]`. The `Format:` line is READ rather than assumed: the
 * column order is per-file by design, and the two libraries that write these
 * do not agree on how many there are before Text.
 */
function parseAss(text: string, warnings: string[]): SubtitleCue[] {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  let columns: string[] | null = null;
  let inEvents = false;
  const cues: SubtitleCue[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\[.*\]$/.test(trimmed)) {
      inEvents = /^\[events\]$/i.test(trimmed);
      continue;
    }
    if (!inEvents) continue;
    if (/^Format\s*:/i.test(trimmed)) {
      columns = trimmed
        .slice(trimmed.indexOf(':') + 1)
        .split(',')
        .map((c) => c.trim().toLowerCase());
      continue;
    }
    if (!/^Dialogue\s*:/i.test(trimmed)) continue;
    if (columns === null) {
      // The V4+ default, which is what every writer emits when it omits the line.
      columns = ['layer', 'start', 'end', 'style', 'name', 'marginl', 'marginr', 'marginv', 'effect', 'text'];
      warnings.push('the [Events] section had no Format: line — assumed the standard V4+ column order');
    }
    const textAt = columns.indexOf('text');
    if (textAt < 0) {
      warnings.push('the [Events] Format: line has no Text column — nothing to import');
      break;
    }
    // Text is last by definition and may itself contain commas, so split only
    // as many times as there are columns before it.
    const payload = trimmed.slice(trimmed.indexOf(':') + 1);
    const parts: string[] = [];
    let rest = payload;
    for (let i = 0; i < textAt; i++) {
      const comma = rest.indexOf(',');
      if (comma < 0) break;
      parts.push(rest.slice(0, comma));
      rest = rest.slice(comma + 1);
    }
    if (parts.length < textAt) {
      warnings.push(`skipped a malformed Dialogue line: ${JSON.stringify(trimmed.slice(0, 48))}`);
      continue;
    }
    const where = `dialogue ${cues.length + 1}`;
    const startCol = columns.indexOf('start');
    const endCol = columns.indexOf('end');
    if (startCol < 0 || endCol < 0) {
      warnings.push('the [Events] Format: line has no Start/End columns — nothing to import');
      break;
    }
    const start = parseAssTime(parts[startCol]!, where);
    const end = parseAssTime(parts[endCol]!, where);
    const { text: cleaned, hadMarkup } = stripMarkup(rest, 'ass');
    if (cleaned.length === 0) {
      warnings.push(`${where} has no text after override tags were removed — skipped`);
      continue;
    }
    if (hadMarkup) {
      warnings.push(`${where}: override tags were removed — the caption style owns the look`);
    }
    cues.push({ start, end, text: cleaned });
  }
  return cues;
}

/* ------------------------------------------------------------------ */

export interface ParseOptions {
  /** Only used to break a tie when the content is ambiguous. */
  fileName?: string;
  /** Force a format instead of detecting one. */
  format?: SubtitleFormat;
}

export function parseSubtitles(text: string, options: ParseOptions = {}): ParsedSubtitles {
  const format = options.format ?? detectSubtitleFormat(text, options.fileName);
  if (format === null) {
    throw new SubtitleError(
      'subtitle.unknown_format',
      'this does not look like an SRT, WebVTT or ASS/SSA file (no "-->" cue timings, no [Events] section)',
    );
  }
  const warnings: string[] = [];
  const cues = format === 'ass' ? parseAss(text, warnings) : parseCueList(text, format, warnings);

  // Order is a property of the timeline, not of the file: ASS in particular is
  // routinely written out of order, and every consumer sorts.
  cues.sort((a, b) => seconds(a.start) - seconds(b.start));

  const kept: SubtitleCue[] = [];
  for (const cue of cues) {
    if (seconds(cue.end) <= seconds(cue.start)) {
      warnings.push(
        `dropped a cue that ends before it starts (${seconds(cue.start).toFixed(3)}s → ` +
          `${seconds(cue.end).toFixed(3)}s): ${JSON.stringify(cue.text.slice(0, 32))}`,
      );
      continue;
    }
    const previous = kept[kept.length - 1];
    if (previous !== undefined && seconds(cue.start) < seconds(previous.end)) {
      // Overlap is legal in ASS (two speakers at once) and meaningless for a
      // single caption track, which shows one line at a time. Truncating the
      // earlier cue keeps every word and loses only the overlap.
      warnings.push(
        `two cues overlapped at ${seconds(cue.start).toFixed(3)}s — the earlier one was ` +
          'shortened (a caption track shows one line at a time)',
      );
      previous.end = cue.start;
      if (seconds(previous.end) <= seconds(previous.start)) kept.pop();
    }
    kept.push(cue);
  }

  if (kept.length === 0) {
    throw new SubtitleError('subtitle.empty', 'no usable cues were found in this file');
  }
  return { format, cues: kept, warnings };
}

/* ------------------------------------------------------------------ */
/* Cues → per-word items                                               */
/* ------------------------------------------------------------------ */

export interface ImportedWord {
  text: string;
  start: RationalTime;
  dur: RationalTime;
  /** One line index per cue, so the caption renderer breaks where the file did. */
  line: number;
}

/**
 * Split each cue into words and hand each one a share of the cue's span,
 * weighted by character count (a longer word takes longer to say — a crude
 * model, and the honest description of it is in `warnings`).
 *
 * Times stay rational: the split is computed over the cue's own denominator,
 * so a 1000-denominator SRT cue produces 1000-denominator word times and
 * nothing is rounded through float seconds. Boundaries are shared exactly —
 * word N ends where word N+1 begins — so no gap or overlap can appear inside
 * a line.
 */
export function cuesToWords(cues: readonly SubtitleCue[]): { words: ImportedWord[]; warnings: string[] } {
  const words: ImportedWord[] = [];
  let estimated = 0;

  cues.forEach((cue, line) => {
    const tokens = cue.text.split(/\s+/).filter((t) => t.length > 0);
    if (tokens.length === 0) return;
    const den = cue.start.den === cue.end.den ? cue.start.den : cue.start.den * cue.end.den;
    const startUnits = cue.start.num * (den / cue.start.den);
    const endUnits = cue.end.num * (den / cue.end.den);
    const span = endUnits - startUnits;

    if (tokens.length === 1) {
      words.push({ text: tokens[0]!, start: cue.start, dur: rt(span, den), line });
      return;
    }
    estimated += tokens.length;
    const weights = tokens.map((t) => t.length);
    const total = weights.reduce((a, b) => a + b, 0);
    let cursor = startUnits;
    tokens.forEach((token, i) => {
      // The last word absorbs the rounding remainder, so the line ends exactly
      // where the cue does.
      const next =
        i === tokens.length - 1
          ? endUnits
          : cursor + Math.max(1, Math.round((span * weights[i]!) / total));
      words.push({ text: token, start: rt(cursor, den), dur: rt(Math.max(1, next - cursor), den), line });
      cursor = next;
    });
  });

  const warnings: string[] = [];
  if (estimated > 0) {
    warnings.push(
      `${estimated} word times were ESTIMATED from cue timings (subtitle files store one time per ` +
        'line, not per word). Line-level styles render exactly; karaoke fill, word pop and ' +
        'typewriter will be approximate — re-transcribe the audio if per-word timing matters.',
    );
  }
  return { words, warnings };
}
