/**
 * Music ducking (Doc 01 §6: "dialogue-aware auto-duck with editable
 * keyframes").
 *
 * Pure maths: speech ranges in, a keyframe curve out. The curve is written
 * onto an `audio.gain` effect by the `duck_audio` op, which means the result
 * is an ORDINARY animation on an ordinary effect — the user drags the
 * keyframes in the Motion workspace afterwards, Claude reads them with
 * get_timeline, and nothing was baked into a new audio file. That is the whole
 * point of the feature: a ducker that produces a rendered stem is a ducker you
 * cannot argue with.
 *
 * ## Where the speech comes from
 *
 * Nowhere new. `speechFromWords` takes the word list `transcribe` already
 * emits and `speechFromSilences` inverts the ranges `sangam_ai.silence`
 * already emits. Building a third speech detector for this feature would give
 * the product two answers to "where is the dialogue", and the transcript is
 * the better one anyway — it knows about words, not just energy.
 *
 * ## The numbers, and why they are the defaults
 *
 * | knob | default | why |
 * |---|---|---|
 * | `duckDb` | −12 dB | Broadcast practice is 10–15 dB under dialogue. −12 leaves the bed clearly audible (a −20 duck reads as "the music stopped"), and still wins the intelligibility fight on a phone speaker, which is where the wedge's audience listens. |
 * | `baseDb` | 0 dB | Between phrases the music is whatever the user already set with clip volume. Ducking should never quietly re-mix the un-ducked level. |
 * | `attackSeconds` | 0.25 s | Fast enough that the first syllable is not buried, slow enough not to click. Under ~0.1 s a gain step on music is audible as a pump. |
 * | `releaseSeconds` | 0.6 s | Coming back up is where a bad ducker announces itself. Longer than the attack, always — asymmetry is what makes it read as "the music breathed" rather than "something switched". |
 * | `leadSeconds` | 0.15 s | Start dropping BEFORE the phrase, so the duck is complete when the voice arrives instead of chasing it. |
 * | `holdSeconds` | 0.25 s | Stay down briefly past the last word: trailing consonants and room tail live there. |
 * | `mergeGapSeconds` | 1.2 s | A pause shorter than this is a breath, not a break. Riding the music up and down inside a sentence is the single most annoying failure mode of automatic ducking. |
 *
 * Every one of them is a parameter of the op, so a user who disagrees changes
 * a number rather than turning the feature off.
 *
 * Gain is expressed in **dB**, because that is the unit the depth of a duck is
 * argued about in, and because a linear-in-dB ramp is what a fade sounds even
 * in. `evaluateKeyframes` interpolates linearly between keys, so a `linear`
 * ease on a dB curve IS a constant-dB-per-second fade.
 */

import { toSeconds, type Keyframe, type RationalTime } from '@sangam/formats';

export interface SpeechRange {
  start: RationalTime;
  dur: RationalTime;
}

export interface DuckOptions {
  /** How far the music drops under speech, in dB (negative). */
  duckDb?: number;
  /** Level between phrases, in dB (0 = leave the clip's own volume alone). */
  baseDb?: number;
  /** Seconds to fall from base to ducked. */
  attackSeconds?: number;
  /** Seconds to come back up. */
  releaseSeconds?: number;
  /** Start ducking this long before a phrase. */
  leadSeconds?: number;
  /** Stay ducked this long after a phrase. */
  holdSeconds?: number;
  /** Speech separated by less than this stays one duck. */
  mergeGapSeconds?: number;
}

export const DUCK_DEFAULTS: Required<DuckOptions> = {
  duckDb: -12,
  baseDb: 0,
  attackSeconds: 0.25,
  releaseSeconds: 0.6,
  leadSeconds: 0.15,
  holdSeconds: 0.25,
  mergeGapSeconds: 1.2,
};

/** Lower bound on the gain curve: below this a fade is inaudible anyway. */
export const MIN_GAIN_DB = -60;
export const MAX_GAIN_DB = 12;

export interface Region {
  /** Seconds, in the same timebase as the input ranges. */
  start: number;
  end: number;
}

/**
 * Merge speech ranges that are closer together than `gapSeconds`, dropping
 * empty ones. Input need not be sorted.
 */
export function mergeSpeechRanges(ranges: readonly SpeechRange[], gapSeconds: number): Region[] {
  const sorted = ranges
    .map((r) => ({ start: toSeconds(r.start), end: toSeconds(r.start) + toSeconds(r.dur) }))
    .filter((r) => Number.isFinite(r.start) && Number.isFinite(r.end) && r.end > r.start)
    .sort((a, b) => a.start - b.start);

  const out: Region[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last !== undefined && r.start - last.end <= gapSeconds) {
      last.end = Math.max(last.end, r.end);
      continue;
    }
    out.push({ start: r.start, end: r.end });
  }
  return out;
}

/** Words as the transcript emits them, in whatever timebase the caller uses. */
export interface TimedWord {
  start: RationalTime;
  dur: RationalTime;
}

/** Speech ranges straight from a word list — one range per word, then merged. */
export function speechFromWords(words: readonly TimedWord[]): SpeechRange[] {
  return words.map((w) => ({ start: w.start, dur: w.dur }));
}

/**
 * Speech ranges as the COMPLEMENT of detected silence over a known duration —
 * for a dialogue track with no transcript (a music-only edit, a language the
 * ASR does not cover).
 */
export function speechFromSilences(
  silences: readonly SpeechRange[],
  durationSeconds: number,
  offsetSeconds = 0,
): SpeechRange[] {
  const gaps = [...silences]
    .map((s) => ({ start: toSeconds(s.start), end: toSeconds(s.start) + toSeconds(s.dur) }))
    .sort((a, b) => a.start - b.start);
  const out: SpeechRange[] = [];
  const span = (from: number, to: number): void => {
    out.push({ start: ms(from + offsetSeconds), dur: ms(to - from) });
  };
  let cursor = 0;
  for (const gap of gaps) {
    if (gap.start > cursor) span(cursor, gap.start);
    cursor = Math.max(cursor, gap.end);
  }
  if (durationSeconds > cursor) span(cursor, durationSeconds);
  return out;
}

/** Seconds → the document's millisecond rational convention. */
function ms(seconds: number): RationalTime {
  return { num: Math.max(0, Math.round(seconds * 1000)), den: 1000 };
}

export interface DuckCurveRequest {
  /** Where the dialogue is, in SEQUENCE seconds. */
  speech: readonly SpeechRange[];
  /** The music clip, in SEQUENCE time. */
  clipStart: RationalTime;
  clipDur: RationalTime;
  options?: DuckOptions;
}

export interface DuckCurve {
  /** CLIP-relative keyframes, ready for `set_animation`. Empty = no overlap. */
  keyframes: Keyframe[];
  /** The merged, expanded speech regions in CLIP-relative seconds. */
  regions: Region[];
  /** How many separate ducks the curve contains. */
  duckCount: number;
}

/**
 * Build the gain curve for one music clip.
 *
 * Regions are merged (`mergeGapSeconds`), then expanded by the lead and hold,
 * then merged AGAIN whenever the expanded windows leave less room than a
 * release plus an attack — otherwise the curve would rise and immediately fall
 * between two phrases, which is the pumping the merge exists to prevent.
 *
 * Times are clamped into the clip. A region that starts before the clip does
 * simply means the clip opens already ducked: `evaluateKeyframes` holds the
 * first key's value backwards, so the first keyframe lands at 0 with the
 * ducked level and the music comes in under the voice, which is correct.
 */
export function duckCurve(req: DuckCurveRequest): DuckCurve {
  const o = { ...DUCK_DEFAULTS, ...(req.options ?? {}) };
  const base = Math.min(MAX_GAIN_DB, Math.max(MIN_GAIN_DB, o.baseDb));
  const duck = Math.min(MAX_GAIN_DB, Math.max(MIN_GAIN_DB, o.duckDb));
  const attack = Math.max(0.01, o.attackSeconds);
  const release = Math.max(0.01, o.releaseSeconds);
  const lead = Math.max(0, o.leadSeconds);
  const hold = Math.max(0, o.holdSeconds);

  const clipStart = toSeconds(req.clipStart);
  const clipDur = toSeconds(req.clipDur);

  // Sequence seconds → clip-relative, and only what overlaps the clip at all.
  const merged = mergeSpeechRanges(req.speech, Math.max(0, o.mergeGapSeconds));
  const windows: Region[] = [];
  for (const region of merged) {
    const start = region.start - clipStart - lead;
    const end = region.end - clipStart + hold;
    if (end <= 0 || start >= clipDur) continue;
    const last = windows[windows.length - 1];
    // Not enough room to come up and go back down: it is one duck.
    if (last !== undefined && start - last.end < release + attack) {
      last.end = Math.max(last.end, end);
      continue;
    }
    windows.push({ start, end });
  }

  if (windows.length === 0) {
    return { keyframes: [], regions: [], duckCount: 0 };
  }

  const points: Array<{ t: number; v: number }> = [];
  const push = (t: number, v: number): void => {
    points.push({ t: Math.min(clipDur, Math.max(0, t)), v });
  };

  windows.forEach((w, i) => {
    const prev = windows[i - 1];
    // Ride at base up to the top of the fall (unless we are already ducked
    // from before the clip started, or from the previous window's release).
    if (w.start > 0 && (prev === undefined || prev.end + release < w.start)) {
      push(w.start, base);
    }
    // A phrase shorter than the attack reaches the floor at its own end, not
    // past it — otherwise the curve's points stop increasing in time.
    push(Math.min(w.start + attack, w.end), duck);
    push(w.end, duck);
    if (w.end + release < clipDur) push(w.end + release, base);
    else if (w.end < clipDur) push(clipDur, base + ((duck - base) * (release - (clipDur - w.end))) / release);
  });

  // Quantise to the document's millisecond grid FIRST, then collapse: two
  // keyframes at one instant are a validation error, and clamping to the clip
  // edges (or a very short phrase) really can land two points on one
  // millisecond. The later value wins, which is the one the curve was heading
  // towards.
  const keyframes: Keyframe[] = [];
  for (const p of points) {
    const t = ms(p.t);
    const value = Number(p.v.toFixed(3));
    const last = keyframes[keyframes.length - 1];
    if (last !== undefined && last.t.num === t.num && last.t.den === t.den) {
      last.value = value;
      continue;
    }
    keyframes.push({ t, value, ease: 'linear' });
  }

  return { keyframes, regions: windows, duckCount: windows.length };
}

/** dB → the linear multiplier ffmpeg's `volume` filter wants. */
export function dbToLinear(db: number): number {
  return db <= MIN_GAIN_DB ? 0 : 10 ** (db / 20);
}
