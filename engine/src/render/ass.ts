/**
 * ASS (Advanced SubStation Alpha) generation for caption burn-in via the
 * ffmpeg "ass" filter (libass).
 *
 * One ASS file covers all caption tracks of a document: one style per track
 * (named deterministically from the track's stable id), events grouped by the
 * items' line index. PlayResX/PlayResY equal the sequence size so positions
 * and font sizes survive any later downscale of the composed frame.
 */

import {
  add,
  toSeconds,
  type CaptionItem,
  type CaptionTrack,
  type SangamDocument,
} from '@sangam/formats';

/** ASS colours are &HAABBGGRR (alpha 00 = opaque). */
const WHITE = '&H00FFFFFF';
/** Brand red #E5484D (Doc 04 tokens) in ASS BGR order. */
const RED = '&H004D48E5';
const BLACK = '&H00000000';
/** Subtle dark box for BorderStyle=3 backgrounds. */
const DARK_BOX = '&H60000000';
/** Soft translucent shadow colour. */
const SOFT_SHADOW = '&H80000000';

const FONT = 'DejaVu Sans';

export interface CaptionLine {
  line: number;
  /** Items of the line sorted by start time. */
  items: CaptionItem[];
  startSeconds: number;
  endSeconds: number;
}

/**
 * Group a track's word items by their line index; a line's time range spans
 * its words. Deterministic: items sort by start then id, lines by start.
 */
export function groupCaptionLines(track: CaptionTrack): CaptionLine[] {
  const byLine = new Map<number, CaptionItem[]>();
  for (const item of track.items) {
    const bucket = byLine.get(item.line);
    if (bucket) bucket.push(item);
    else byLine.set(item.line, [item]);
  }
  const lines: CaptionLine[] = [];
  for (const [line, items] of byLine) {
    const sorted = [...items].sort(
      (a, b) => toSeconds(a.start) - toSeconds(b.start) || (a.id < b.id ? -1 : 1),
    );
    const first = sorted[0];
    if (!first) continue;
    const startSeconds = toSeconds(first.start);
    const endSeconds = Math.max(...sorted.map((i) => toSeconds(add(i.start, i.dur))));
    lines.push({ line, items: sorted, startSeconds, endSeconds });
  }
  lines.sort((a, b) => a.startSeconds - b.startSeconds || a.line - b.line);
  return lines;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** Seconds to an ASS h:mm:ss.cc timestamp (centisecond precision). */
function assTime(seconds: number): string {
  const cs = Math.max(0, Math.round(seconds * 100));
  const h = Math.floor(cs / 360000);
  const m = Math.floor((cs % 360000) / 6000);
  const s = Math.floor((cs % 6000) / 100);
  return `${h}:${pad2(m)}:${pad2(s)}.${pad2(cs % 100)}`;
}

/** Keep caption text from opening ASS override blocks or line breaks. */
function sanitize(text: string): string {
  return text
    .replace(/[\r\n]+/g, ' ')
    .replace(/\{/g, '(')
    .replace(/\}/g, ')')
    .replace(/\\/g, '/');
}

function styleName(track: CaptionTrack, index: number): string {
  // ASS style names cannot contain commas; the index keeps sanitized ids unique.
  return `s${index}_${track.id.replace(/[^A-Za-z0-9_]/g, '_')}`;
}

function styleLine(track: CaptionTrack, name: string, w: number, h: number): string {
  const marginV = Math.max(10, Math.round(h * (1 - track.verticalPosition)));
  const marginX = Math.round(w * 0.04);
  let fontSize: number;
  let primary: string;
  let secondary: string;
  let outlineColour: string;
  let backColour: string;
  let bold: number;
  let borderStyle: number;
  let outline: number;
  let shadow: number;

  switch (track.style) {
    case 'karaoke_fill':
      // SecondaryColour is the pre-highlight colour, PrimaryColour the \kf fill.
      fontSize = Math.round(h * 0.05);
      primary = RED;
      secondary = WHITE;
      outlineColour = BLACK;
      backColour = SOFT_SHADOW;
      bold = -1;
      borderStyle = 1;
      outline = Math.max(2, Math.round(h * 0.003));
      shadow = 0;
      break;
    case 'word_pop':
      fontSize = Math.round(h * 0.075);
      primary = WHITE;
      secondary = WHITE;
      outlineColour = RED;
      backColour = SOFT_SHADOW;
      bold = -1;
      borderStyle = 1;
      outline = Math.max(3, Math.round(h * 0.006));
      shadow = 0;
      break;
    case 'bold_chunk':
      fontSize = Math.round(h * 0.058);
      primary = WHITE;
      secondary = WHITE;
      outlineColour = DARK_BOX;
      backColour = DARK_BOX;
      bold = -1;
      // BorderStyle 3 draws an opaque box; Outline acts as box padding.
      borderStyle = 3;
      outline = Math.max(4, Math.round(h * 0.006));
      shadow = 0;
      break;
    case 'minimal':
      fontSize = Math.round(h * 0.042);
      primary = WHITE;
      secondary = WHITE;
      outlineColour = BLACK;
      backColour = SOFT_SHADOW;
      bold = 0;
      borderStyle = 1;
      outline = 0;
      shadow = 2;
      break;
  }

  return (
    `Style: ${name},${FONT},${fontSize},${primary},${secondary},${outlineColour},` +
    `${backColour},${bold},0,0,0,100,100,0,0,${borderStyle},${outline},${shadow},` +
    `2,${marginX},${marginX},${marginV},1`
  );
}

function dialogue(start: number, end: number, style: string, text: string): string {
  return `Dialogue: 0,${assTime(start)},${assTime(end)},${style},,0,0,0,,${text}`;
}

/** Karaoke line: each word's \kf runs from the previous word's end (gaps merge). */
function karaokeText(line: CaptionLine): string {
  let prevCs = Math.round(line.startSeconds * 100);
  const parts: string[] = [];
  for (const item of line.items) {
    const endCs = Math.round(toSeconds(add(item.start, item.dur)) * 100);
    const kf = Math.max(0, endCs - prevCs);
    prevCs = Math.max(prevCs, endCs);
    parts.push(`{\\kf${kf}}${sanitize(item.text)}`);
  }
  return parts.join(' ');
}

function trackEvents(track: CaptionTrack, style: string): string[] {
  const events: string[] = [];
  for (const line of groupCaptionLines(track)) {
    switch (track.style) {
      case 'karaoke_fill':
        events.push(dialogue(line.startSeconds, line.endSeconds, style, karaokeText(line)));
        break;
      case 'word_pop':
        // Only the active word is on screen; \t scales it up for a slight pop.
        for (const item of line.items) {
          const start = toSeconds(item.start);
          const end = toSeconds(add(item.start, item.dur));
          const text = `{\\fscx70\\fscy70\\t(0,120,\\fscx100\\fscy100)}${sanitize(item.text)}`;
          events.push(dialogue(start, end, style, text));
        }
        break;
      case 'bold_chunk':
        events.push(
          dialogue(
            line.startSeconds,
            line.endSeconds,
            style,
            sanitize(line.items.map((i) => i.text).join(' ')).toUpperCase(),
          ),
        );
        break;
      case 'minimal':
        events.push(
          dialogue(
            line.startSeconds,
            line.endSeconds,
            style,
            sanitize(line.items.map((i) => i.text).join(' ')),
          ),
        );
        break;
    }
  }
  return events;
}

/** Convert all caption tracks of a document into one ASS script. */
export function generateAss(doc: SangamDocument): string {
  const { width, height } = doc.settings;
  const styles: string[] = [];
  const events: string[] = [];
  doc.captionTracks.forEach((track, index) => {
    const name = styleName(track, index);
    styles.push(styleLine(track, name, width, height));
    events.push(...trackEvents(track, name));
  });

  return [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    'ScaledBorderAndShadow: yes',
    'WrapStyle: 2',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, ' +
      'BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, ' +
      'BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    ...styles,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...events,
    '',
  ].join('\n');
}
