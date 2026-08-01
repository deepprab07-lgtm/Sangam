import { describe, expect, it } from 'vitest';
import { toSeconds } from '@sangam/formats';
import {
  cuesToWords,
  detectSubtitleFormat,
  parseSubtitles,
  SubtitleError,
} from '../src/interchange/subtitles.ts';
import { generateSrt } from '../src/render/srt.ts';
import type { CaptionTrack } from '@sangam/formats';

const SRT = `1
00:00:01,000 --> 00:00:03,500
kya haal hai doston

2
00:00:04,000 --> 00:00:06,000
<i>aaj hum</i> sangam editor
ka demo dekhenge
`;

const VTT = `WEBVTT

NOTE this line is metadata, not a cue

intro
00:00:01.000 --> 00:00:03.500
kya haal hai doston

00:00:04.000 --> 00:00:06.000 line:90%
<c.loud>aaj hum</c> sangam editor
`;

const ASS = `[Script Info]
ScriptType: v4.00+

[V4+ Styles]
Format: Name, Fontname
Style: Default,Arial

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:04.00,0:00:06.00,Default,,0,0,0,,{\\an8}aaj hum sangam editor
Dialogue: 0,0:00:01.00,0:00:03.50,Default,,0,0,0,,kya haal hai doston
`;

describe('detectSubtitleFormat', () => {
  it('reads the content, not the extension', () => {
    expect(detectSubtitleFormat(SRT)).toBe('srt');
    expect(detectSubtitleFormat(VTT)).toBe('vtt');
    expect(detectSubtitleFormat(ASS)).toBe('ass');
    // A mislabelled file is common and must still import.
    expect(detectSubtitleFormat(SRT, 'captions.txt')).toBe('srt');
    // Only when the content says nothing does the name get a vote.
    expect(detectSubtitleFormat('', 'captions.ass')).toBe('ass');
    expect(detectSubtitleFormat('just some prose')).toBeNull();
  });
});

describe('parseSubtitles', () => {
  it('reads SRT with exact millisecond rationals', () => {
    const parsed = parseSubtitles(SRT);
    expect(parsed.format).toBe('srt');
    expect(parsed.cues).toHaveLength(2);
    // Exact, not a float round trip: 3.5s is 3500/1000.
    expect(parsed.cues[0]!.end).toEqual({ num: 3500, den: 1000 });
    expect(parsed.cues[0]!.text).toBe('kya haal hai doston');
    // Multi-line cue text joins; <i> is dropped and reported.
    expect(parsed.cues[1]!.text).toBe('aaj hum sangam editor ka demo dekhenge');
    expect(parsed.warnings.some((w) => w.includes('styling was removed'))).toBe(true);
  });

  it('reads WebVTT, skipping NOTE blocks and cue ids', () => {
    const parsed = parseSubtitles(VTT);
    expect(parsed.format).toBe('vtt');
    expect(parsed.cues).toHaveLength(2);
    // "intro" is a cue id, never text.
    expect(parsed.cues[0]!.text).toBe('kya haal hai doston');
    expect(parsed.cues[1]!.text).toBe('aaj hum sangam editor');
  });

  it('reads ASS through its own Format: line, and sorts by time', () => {
    const parsed = parseSubtitles(ASS);
    expect(parsed.format).toBe('ass');
    expect(parsed.cues).toHaveLength(2);
    // The file lists them out of order; the timeline decides the order.
    expect(parsed.cues[0]!.text).toBe('kya haal hai doston');
    expect(toSeconds(parsed.cues[0]!.start)).toBe(1);
    // Centiseconds are exact too.
    expect(parsed.cues[0]!.end).toEqual({ num: 350, den: 100 });
    expect(parsed.cues[1]!.text).toBe('aaj hum sangam editor');
    expect(parsed.warnings.some((w) => w.includes('override tags were removed'))).toBe(true);
  });

  it('honours a non-standard ASS column order rather than assuming one', () => {
    const reordered = `[Events]
Format: Start, End, Style, Text
Dialogue: 0:00:02.00,0:00:04.00,Default,hello, world
`;
    const parsed = parseSubtitles(reordered);
    expect(toSeconds(parsed.cues[0]!.start)).toBe(2);
    // Text is last by definition, so its own commas survive.
    expect(parsed.cues[0]!.text).toBe('hello, world');
  });

  it('shortens the earlier cue when two overlap, and says so', () => {
    const overlapping = `1
00:00:01,000 --> 00:00:05,000
first

2
00:00:03,000 --> 00:00:06,000
second
`;
    const parsed = parseSubtitles(overlapping);
    expect(toSeconds(parsed.cues[0]!.end)).toBe(3);
    expect(parsed.warnings.some((w) => w.includes('overlapped'))).toBe(true);
  });

  it('refuses a file it cannot read, with a code', () => {
    expect(() => parseSubtitles('this is a shopping list\nmilk\neggs')).toThrow(SubtitleError);
    try {
      parseSubtitles('this is a shopping list');
    } catch (err) {
      expect((err as SubtitleError).code).toBe('subtitle.unknown_format');
    }
    try {
      parseSubtitles('WEBVTT\n\nNOTE nothing here\n');
    } catch (err) {
      expect((err as SubtitleError).code).toBe('subtitle.empty');
    }
  });

  it('round-trips our own SRT export', () => {
    const track: CaptionTrack = {
      id: 'cap_x',
      style: 'karaoke_fill',
      lang: 'hi-Latn',
      items: [
        { id: 'ci_1', text: 'kya', start: { num: 1000, den: 1000 }, dur: { num: 500, den: 1000 }, line: 0 },
        { id: 'ci_2', text: 'haal', start: { num: 1500, den: 1000 }, dur: { num: 500, den: 1000 }, line: 0 },
        { id: 'ci_3', text: 'doston', start: { num: 4000, den: 1000 }, dur: { num: 900, den: 1000 }, line: 1 },
      ],
    };
    const parsed = parseSubtitles(generateSrt(track));
    expect(parsed.cues.map((c) => c.text)).toEqual(['kya haal', 'doston']);
    expect(toSeconds(parsed.cues[0]!.start)).toBe(1);
    expect(toSeconds(parsed.cues[0]!.end)).toBe(2);
    expect(toSeconds(parsed.cues[1]!.end)).toBeCloseTo(4.9, 3);
  });
});

describe('cuesToWords', () => {
  it('shares a cue exactly between its words and never leaves a gap', () => {
    const { words, warnings } = cuesToWords(parseSubtitles(SRT).cues);
    // Two cues: "kya haal hai doston" then "aaj hum sangam editor ka demo dekhenge".
    expect(words).toHaveLength(11);
    expect(words[0]!.line).toBe(0);
    expect(words[4]!.line).toBe(1);
    // The line starts and ends exactly where the cue did.
    expect(toSeconds(words[0]!.start)).toBe(1);
    const lastOfLine0 = words[3]!;
    expect(toSeconds(lastOfLine0.start) + toSeconds(lastOfLine0.dur)).toBeCloseTo(3.5, 6);
    // No gaps or overlaps inside a line.
    for (let i = 1; i < 4; i++) {
      const previous = words[i - 1]!;
      expect(toSeconds(words[i]!.start)).toBeCloseTo(
        toSeconds(previous.start) + toSeconds(previous.dur),
        6,
      );
    }
    // Every word has a positive duration — a zero-length word renders nothing.
    for (const w of words) expect(toSeconds(w.dur)).toBeGreaterThan(0);
    expect(warnings.some((w) => w.includes('ESTIMATED'))).toBe(true);
  });

  it('does not claim an estimate for a one-word cue, whose timing is exact', () => {
    const single = `1
00:00:01,000 --> 00:00:02,000
namaste
`;
    const { words, warnings } = cuesToWords(parseSubtitles(single).cues);
    expect(words).toHaveLength(1);
    expect(words[0]!.start).toEqual({ num: 1000, den: 1000 });
    expect(words[0]!.dur).toEqual({ num: 1000, den: 1000 });
    expect(warnings).toEqual([]);
  });

  it('gives longer words more of the cue', () => {
    const weighted = `1
00:00:00,000 --> 00:00:10,000
a extraordinarily
`;
    const { words } = cuesToWords(parseSubtitles(weighted).cues);
    expect(toSeconds(words[1]!.dur)).toBeGreaterThan(toSeconds(words[0]!.dur) * 5);
  });
});
