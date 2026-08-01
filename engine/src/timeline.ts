/**
 * Read-side timeline queries shared by the renderer, the MCP server, and tests.
 */

import {
  add,
  cmp,
  lte,
  lt,
  mul,
  sub,
  toSeconds,
  ZERO,
  type Clip,
  type CropParams,
  type RationalTime,
  type MarkerColor,
  type SangamDocument,
  type Track,
  type TransitionKind,
} from '@sangam/formats';

export function sequenceDuration(doc: SangamDocument): RationalTime {
  let end = ZERO;
  for (const clip of Object.values(doc.clips)) {
    const clipEnd = add(clip.start, clip.dur);
    if (lt(end, clipEnd)) end = clipEnd;
  }
  for (const cap of doc.captionTracks) {
    for (const item of cap.items) {
      const itemEnd = add(item.start, item.dur);
      if (lt(end, itemEnd)) end = itemEnd;
    }
  }
  return end;
}

export function videoTracksBottomUp(doc: SangamDocument): Track[] {
  return doc.tracks.filter((t) => t.kind === 'video');
}

export function audioTracks(doc: SangamDocument): Track[] {
  return doc.tracks.filter((t) => t.kind === 'audio');
}

/**
 * Does this track put a picture on screen? (Doc 01 §4.12 mute + solo.)
 *
 * Mute wins over solo — a muted track you also soloed is still off, which is
 * what "muted" has to keep meaning. Solo is scoped to the picture by track
 * KIND: soloing an audio track must not black out the programme, so only a
 * soloed VIDEO track hides other video.
 */
export function trackVisible(doc: SangamDocument, track: Track): boolean {
  if (track.muted) return false;
  const soloed = doc.tracks.some((t) => t.kind === 'video' && t.solo === true && !t.muted);
  return !soloed || track.solo === true;
}

/**
 * Does this track contribute to the mix? (Video tracks carry audio too — a
 * camera clip's sound plays from the video track it sits on.)
 *
 * Here solo is NOT scoped by kind: "solo the music track" that leaves the
 * camera audio playing is not a solo. Any soloed track anywhere silences
 * every track that is not soloed.
 */
export function trackAudible(doc: SangamDocument, track: Track): boolean {
  if (track.muted) return false;
  const soloed = doc.tracks.some((t) => t.solo === true && !t.muted);
  return !soloed || track.solo === true;
}

/** The clip active on a track at time T, if any. */
export function clipAt(doc: SangamDocument, track: Track, t: RationalTime): Clip | undefined {
  for (const cid of track.clips) {
    const clip = doc.clips[cid];
    if (!clip) continue;
    const end = add(clip.start, clip.dur);
    if (lte(clip.start, t) && lt(t, end)) return clip;
  }
  return undefined;
}

/** Map a timeline time inside a clip to the source-media time it reads. */
export function sourceTimeAt(clip: Clip, t: RationalTime): RationalTime {
  const offset = add(clip.in, {
    num: (t.num * clip.start.den - clip.start.num * t.den) * clip.speed.num,
    den: t.den * clip.start.den * clip.speed.den,
  });
  return offset;
}

export interface SourceWord {
  text: string;
  /** Time in the SOURCE media. */
  start: RationalTime;
  dur: RationalTime;
  line: number;
}

/**
 * Remap transcript words from source-media time to timeline time through the
 * clips of that media. A transcript describes the source; after cuts, only
 * words inside a placed clip's source range survive, shifted (and re-lined)
 * to where that clip sits on the timeline. Words falling in removed material
 * are dropped; words spanning a clip's out-point are clamped to it.
 */
export function remapWordsToTimeline(
  doc: SangamDocument,
  mediaId: string,
  words: SourceWord[],
): SourceWord[] {
  const clips = Object.values(doc.clips)
    .filter((c) => c.media === mediaId)
    .sort((a, b) => cmp(a.start, b.start));

  const out: SourceWord[] = [];
  let lineOffset = 0;
  let lastSourceLine = -1;

  for (const clip of clips) {
    const sourceLen = mul(clip.dur, clip.speed);
    const sourceEnd = add(clip.in, sourceLen);
    for (const word of words) {
      if (lt(word.start, clip.in) || !lt(word.start, sourceEnd)) continue;
      // timeline = clip.start + (word.start - clip.in) / speed
      const offsetInClip = mul(sub(word.start, clip.in), {
        num: clip.speed.den,
        den: clip.speed.num,
      });
      const start = add(clip.start, offsetInClip);
      const wordSourceEnd = add(word.start, word.dur);
      const clampedDur = lte(wordSourceEnd, sourceEnd)
        ? mul(word.dur, { num: clip.speed.den, den: clip.speed.num })
        : mul(sub(sourceEnd, word.start), { num: clip.speed.den, den: clip.speed.num });
      if (word.line !== lastSourceLine) {
        // New source line — allocate the next timeline line index so lines
        // never merge across cut boundaries.
        lineOffset += 1;
        lastSourceLine = word.line;
      }
      out.push({ text: word.text, start, dur: clampedDur, line: lineOffset - 1 });
    }
    // Force a line break at every cut.
    lastSourceLine = -1;
  }
  return out;
}

export interface TimelineSummary {
  projectId: string;
  name: string;
  settings: { width: number; height: number; fps: string; sampleRate: number };
  durationSeconds: number;
  mediaCount: number;
  tracks: Array<{
    id: string;
    kind: string;
    name: string;
    /**
     * Track state (Doc 01 §4.12). Optional in the TYPE for the same reason the
     * document fields are additive — a summary built before this existed still
     * satisfies it — but `summarizeTimeline` always emits both.
     */
    muted?: boolean;
    locked?: boolean;
    /** Soloed: this track plays, the others do not (see trackAudible). */
    solo?: boolean;
    /** Targeted: this track rides ripples happening elsewhere in the sequence. */
    targeted?: boolean;
    clipCount: number;
    clips: Array<{
      id: string;
      media: string;
      startSeconds: number;
      durationSeconds: number;
      inSeconds: number;
      speed: string;
      hasCrop: boolean;
      /** Present when hasCrop — the full params, so UIs can edit in place. */
      crop?: CropParams;
      fxCount: number;
      /** Linked A/V group id; clips sharing it edit as one unit. */
      link?: string;
    }>;
  }>;
  captionTracks: Array<{
    id: string;
    style: string;
    lang: string;
    wordCount: number;
    firstWords: string;
  }>;
  /**
   * Keyframe animations driving effect params (Doc 01 §4.10); empty when the
   * doc has none. Times are CLIP-relative seconds, matching the document.
   */
  animations: Array<{
    id: string;
    effect: string;
    param: string;
    /** The clip carrying the animated effect, for timeline placement. */
    clip: string | null;
    keyframes: Array<{ atSeconds: number; value: number; ease: string }>;
  }>;
  /**
   * Sequence markers (Doc 01 §4.12), sorted by time. Always emitted (possibly
   * empty) by summarizeTimeline; optional in the type so older fixtures and
   * clients keep type-checking.
   */
  markers?: Array<{
    id: string;
    /**
     * The marker's own stored time: sequence seconds, or CLIP-RELATIVE
     * seconds when `clip` is set (the same convention `animations` uses).
     */
    atSeconds: number;
    /** Set on a CLIP marker — the clip it is pinned to. */
    clip?: string;
    /**
     * Where a clip marker currently lands on the timeline, so a UI can draw
     * it without joining against the clip list. Absent on sequence markers,
     * where `atSeconds` is already sequence time.
     */
    sequenceSeconds?: number;
    name: string;
    color: MarkerColor;
    /** Present only on span markers. */
    durSeconds?: number;
    comment?: string;
  }>;
  /** The sequence in/out marks that three-point editing targets. */
  marks?: { inSeconds: number | null; outSeconds: number | null };
  /** Transitions sitting on cuts (Doc 01 §4.7); empty when the doc has none. */
  transitions: Array<{
    id: string;
    track: string;
    fromClip: string;
    kind: TransitionKind;
    durSeconds: number;
    cutSeconds: number;
  }>;
}

/**
 * A compact, token-friendly summary of the whole timeline: what an agent reads
 * before deciding what to inspect in detail (Doc 02 §6.1 — never dump the
 * whole document).
 */
export function summarizeTimeline(doc: SangamDocument): TimelineSummary {
  return {
    projectId: doc.id,
    name: doc.name,
    settings: {
      width: doc.settings.width,
      height: doc.settings.height,
      fps: `${doc.settings.fps.num}/${doc.settings.fps.den}`,
      sampleRate: doc.settings.sampleRate,
    },
    durationSeconds: toSeconds(sequenceDuration(doc)),
    mediaCount: Object.keys(doc.media).length,
    tracks: doc.tracks.map((track) => ({
      id: track.id,
      kind: track.kind,
      name: track.name,
      muted: track.muted,
      locked: track.locked,
      solo: track.solo === true,
      targeted: track.targeted === true,
      clipCount: track.clips.length,
      clips: track.clips
        .map((cid) => doc.clips[cid])
        .filter((c): c is Clip => c !== undefined)
        .sort((a, b) => cmp(a.start, b.start))
        .map((clip) => ({
          id: clip.id,
          media: clip.media,
          startSeconds: toSeconds(clip.start),
          durationSeconds: toSeconds(clip.dur),
          inSeconds: toSeconds(clip.in),
          speed: `${clip.speed.num}/${clip.speed.den}`,
          hasCrop: clip.crop !== undefined,
          ...(clip.crop !== undefined ? { crop: clip.crop } : {}),
          fxCount: clip.fx.length,
          ...(clip.link !== undefined ? { link: clip.link } : {}),
        })),
    })),
    captionTracks: doc.captionTracks.map((cap) => ({
      id: cap.id,
      style: cap.style,
      lang: cap.lang,
      wordCount: cap.items.length,
      firstWords: cap.items
        .slice(0, 8)
        .map((w) => w.text)
        .join(' '),
    })),
    animations: Object.values(doc.animations ?? {}).map((anim) => ({
      id: anim.id,
      effect: anim.effect,
      param: anim.param,
      clip: Object.values(doc.clips).find((c) => (c.fx as string[]).includes(anim.effect))?.id ?? null,
      keyframes: anim.keyframes.map((k) => ({
        atSeconds: toSeconds(k.t),
        value: k.value,
        ease: k.ease as string,
      })),
    })),
    markers: Object.values(doc.markers ?? {})
      .map((m) => {
        // A clip marker's stored time is clip-relative; its sequence position
        // is derived here so nothing downstream has to know the rule.
        const carrier = m.clip !== undefined ? doc.clips[m.clip] : undefined;
        return {
          id: m.id,
          atSeconds: toSeconds(m.time),
          ...(m.clip !== undefined ? { clip: m.clip } : {}),
          ...(carrier !== undefined
            ? { sequenceSeconds: toSeconds(add(carrier.start, m.time)) }
            : {}),
          name: m.name,
          color: m.color,
          ...(m.dur !== undefined ? { durSeconds: toSeconds(m.dur) } : {}),
          ...(m.comment !== undefined ? { comment: m.comment } : {}),
        };
      })
      .sort((a, b) => (a.sequenceSeconds ?? a.atSeconds) - (b.sequenceSeconds ?? b.atSeconds)),
    marks: {
      inSeconds: doc.marks?.in !== undefined ? toSeconds(doc.marks.in) : null,
      outSeconds: doc.marks?.out !== undefined ? toSeconds(doc.marks.out) : null,
    },
    transitions: Object.values(doc.transitions ?? {}).map((tr) => {
      const fromClip = doc.clips[tr.fromClip];
      const cutSeconds = fromClip !== undefined ? toSeconds(add(fromClip.start, fromClip.dur)) : 0;
      return {
        id: tr.id,
        track: tr.track,
        fromClip: tr.fromClip,
        kind: tr.kind,
        durSeconds: toSeconds(tr.dur),
        cutSeconds,
      };
    }),
  };
}
