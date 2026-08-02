/**
 * Read-side timeline queries shared by the renderer, the MCP server, and tests.
 */

import {
  add,
  allSequences,
  childSequences,
  cmp,
  lte,
  lt,
  mul,
  nestedSequenceOfClip,
  sequenceOrActive,
  sub,
  toSeconds,
  ZERO,
  type Clip,
  type CropParams,
  type TrackMatte,
  type RationalTime,
  type MarkerColor,
  type SangamDocument,
  type Sequence,
  type Track,
  type TransitionKind,
} from '@sangam/formats';
import { angleCount } from './render/multicam.js';

/**
 * How long one sequence runs: the last clip end on ITS tracks (not every clip
 * in the document — a project with a 60s master and a 20s Short has two
 * different answers) or the last caption, whichever is later.
 */
export function sequenceDuration(doc: SangamDocument, seq: Sequence): RationalTime {
  let end = ZERO;
  for (const track of seq.tracks) {
    for (const cid of track.clips) {
      const clip = doc.clips[cid];
      if (!clip) continue;
      const clipEnd = add(clip.start, clip.dur);
      if (lt(end, clipEnd)) end = clipEnd;
    }
  }
  for (const cap of seq.captionTracks) {
    for (const item of cap.items) {
      const itemEnd = add(item.start, item.dur);
      if (lt(end, itemEnd)) end = itemEnd;
    }
  }
  return end;
}

export function videoTracksBottomUp(seq: Sequence): Track[] {
  return seq.tracks.filter((t) => t.kind === 'video');
}

export function audioTracks(seq: Sequence): Track[] {
  return seq.tracks.filter((t) => t.kind === 'audio');
}

/**
 * Does this track put a picture on screen? (Doc 01 §4.12 mute + solo.)
 *
 * Mute wins over solo — a muted track you also soloed is still off, which is
 * what "muted" has to keep meaning. Solo is scoped to the picture by track
 * KIND: soloing an audio track must not black out the programme, so only a
 * soloed VIDEO track hides other video.
 */
export function trackVisible(seq: Sequence, track: Track): boolean {
  if (track.muted) return false;
  const soloed = seq.tracks.some((t) => t.kind === 'video' && t.solo === true && !t.muted);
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
export function trackAudible(seq: Sequence, track: Track): boolean {
  if (track.muted) return false;
  const soloed = seq.tracks.some((t) => t.solo === true && !t.muted);
  return !soloed || track.solo === true;
}

/**
 * Does this clip put a picture on screen / sound in the mix?
 *
 * `clip.streams` is absent on an ordinary clip and means BOTH; a SPLIT A/V
 * placement (add_clip { linkAudio: true }) marks the picture half 'video' and
 * the sound half 'audio'. The rule lives here, in one place, because the
 * renderer asks it from five different walks and getting it wrong in one of
 * them means the same take is mixed twice — audible, and invisible in the
 * document.
 */
export function clipHasPicture(clip: Clip, media: { kind: string } | undefined): boolean {
  if (!media || media.kind === 'audio') return false;
  return clip.streams !== 'audio';
}

export function clipHasSound(clip: Clip, media: { hasAudio: boolean } | undefined): boolean {
  if (!media || !media.hasAudio) return false;
  return clip.streams !== 'video';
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
  /**
   * Which sequence's placements to map through. Defaults to the active one:
   * a caption track belongs to one sequence, so mapping through clips of the
   * same media sitting in a DIFFERENT sequence would scatter words onto times
   * that mean nothing here.
   */
  sequence?: string,
): SourceWord[] {
  const seq = sequenceOrActive(doc, sequence);
  const inSequence = new Set(seq.tracks.flatMap((t) => t.clips as string[]));
  const clips = Object.values(doc.clips)
    .filter((c) => c.media === mediaId && inSequence.has(c.id))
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

/**
 * One line per sequence — the index an agent reads to decide which timeline to
 * look at. Deliberately tiny (~15 tokens each): a project with twenty Shorts
 * costs about 300 tokens here, against the ~1.5k a single rendered frame costs.
 */
export interface SequenceBrief {
  id: string;
  name: string;
  width: number;
  height: number;
  fps: string;
  durationSeconds: number;
  trackCount: number;
  clipCount: number;
  /** True for the sequence this summary describes in full. */
  active: boolean;
  /** Sequences nested directly inside this one. */
  nests: string[];
  /** Sequences that nest this one. */
  nestedIn: string[];
}

export interface TimelineSummary {
  projectId: string;
  name: string;
  /**
   * WHICH TIMELINE THIS IS. `summarizeTimeline` describes exactly ONE sequence
   * in full — the active one unless asked otherwise — because dumping every
   * sequence would multiply the one payload the whole design budgets for
   * (Doc 02 §6.1: never dump the whole document). To read another, pass its id
   * or name; `sequences` below is the index that makes that possible.
   *
   * Optional in the TYPE for the same reason `markers` and `marks` are — a
   * summary written before sequences existed still satisfies it, so every
   * fixture and client keeps type-checking — but `summarizeTimeline` ALWAYS
   * emits all three.
   */
  sequenceId?: string;
  sequenceName?: string;
  /** Every sequence in the project, one line each. */
  sequences?: SequenceBrief[];
  settings: {
    width: number;
    height: number;
    fps: string;
    sampleRate: number;
    /** Timecode of the sequence's first frame; absent means 00:00:00:00. */
    startTimecode?: string;
  };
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
    /**
     * The mixer, present only when the track differs from the default —
     * a summary is token-cheap by contract (Doc 02 §6.1) and an ordinary
     * project should not pay for a feature it is not using. A track that
     * ROUTES somewhere always reports it, because "where does this go" is not
     * answerable from anywhere else, and a bus always reports `bus` so a lane
     * that is empty on purpose does not read as a lane somebody forgot.
     */
    gainDb?: number;
    pan?: number;
    fx?: string[];
    output?: string;
    bus?: boolean;
    clipCount: number;
    clips: Array<{
      id: string;
      media: string;
      startSeconds: number;
      durationSeconds: number;
      inSeconds: number;
      speed: string;
      /** Present only on a multicam clip: the showing angle and the total. */
      multicam?: { angle: number; angles: number };
      hasCrop: boolean;
      /** Present when hasCrop — the full params, so UIs can edit in place. */
      crop?: CropParams;
      /**
       * This clip is CUT BY another layer (a track matte). Present only when
       * it is, so a reader who does not know the feature is not told about it
       * on every clip.
       */
      trackMatte?: TrackMatte;
      /**
       * The reverse: clips this one is the matte FOR. Its own picture is not
       * composited — supplying the cut is its job. Without this key a layer
       * that is on top, unmuted and full of picture yet draws nothing reads as
       * a rendering bug, to a person and to an agent alike.
       */
      mattes?: string[];
      fxCount: number;
      /** Linked A/V group id; clips sharing it edit as one unit. */
      link?: string;
      /**
       * Present only on the halves of a SPLIT A/V pair: 'video' reads the
       * picture, 'audio' reads the sound. Absent means the clip reads both,
       * which is the ordinary case. Worth knowing before setting `volume` on
       * the picture half — it carries no sound to turn down.
       */
      streams?: 'video' | 'audio';
      /**
       * Set when this clip is a NEST: the sequence it plays. An agent that
       * sees it knows the picture here is another timeline and can ask for
       * that timeline by id instead of guessing from a frame.
       */
      nestOf?: string;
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
export function summarizeTimeline(
  doc: SangamDocument,
  options?: { sequence?: string },
): TimelineSummary {
  const seq = sequenceOrActive(doc, options?.sequence);
  const trackIdsHere = new Set(seq.tracks.map((t) => t.id as string));
  const clipIdsHere = new Set(seq.tracks.flatMap((t) => t.clips as string[]));
  const nestedInBySeq = new Map<string, string[]>();
  for (const other of allSequences(doc)) {
    for (const child of childSequences(doc, other.id)) {
      nestedInBySeq.set(child, [...(nestedInBySeq.get(child) ?? []), other.id]);
    }
  }
  // The reverse index of the matte pairing: source clip -> the clips it cuts.
  // Built once for the whole sequence rather than searched per clip, so a
  // long timeline does not turn the summary quadratic.
  const matteUsers = new Map<string, string[]>();
  for (const track of seq.tracks) {
    for (const cid of track.clips) {
      const src = doc.clips[cid]?.trackMatte?.source;
      if (src !== undefined) matteUsers.set(src, [...(matteUsers.get(src) ?? []), cid]);
    }
  }
  return {
    projectId: doc.id,
    name: doc.name,
    sequenceId: seq.id,
    sequenceName: seq.name,
    sequences: allSequences(doc).map((s) => ({
      id: s.id,
      name: s.name,
      width: s.settings.width,
      height: s.settings.height,
      fps: `${s.settings.fps.num}/${s.settings.fps.den}`,
      durationSeconds: toSeconds(sequenceDuration(doc, s)),
      trackCount: s.tracks.length,
      clipCount: s.tracks.reduce((n, t) => n + t.clips.length, 0),
      active: s.id === seq.id,
      nests: childSequences(doc, s.id),
      nestedIn: nestedInBySeq.get(s.id) ?? [],
    })),
    settings: {
      width: seq.settings.width,
      height: seq.settings.height,
      fps: `${seq.settings.fps.num}/${seq.settings.fps.den}`,
      sampleRate: seq.settings.sampleRate,
      ...(seq.settings.startTimecode !== undefined
        ? { startTimecode: seq.settings.startTimecode }
        : {}),
    },
    durationSeconds: toSeconds(sequenceDuration(doc, seq)),
    mediaCount: Object.keys(doc.media).length,
    tracks: seq.tracks.map((track) => ({
      id: track.id,
      kind: track.kind,
      name: track.name,
      muted: track.muted,
      locked: track.locked,
      solo: track.solo === true,
      targeted: track.targeted === true,
      ...(track.gainDb !== undefined ? { gainDb: track.gainDb } : {}),
      ...(track.pan !== undefined ? { pan: track.pan } : {}),
      ...(track.fx !== undefined && track.fx.length > 0 ? { fx: [...track.fx] } : {}),
      ...(track.output !== undefined ? { output: track.output } : {}),
      ...(track.bus === true ? { bus: true } : {}),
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
          // MULTICAM: which camera this clip is showing, and how many there
          // are. Both, because "angle 2" means nothing without the count —
          // and a clip that is a group at all is invisible otherwise.
          ...(clip.multicam !== undefined
            ? { multicam: { angle: clip.multicam.angle, angles: angleCount(doc, clip) } }
            : {}),
          ...(clip.crop !== undefined ? { crop: clip.crop } : {}),
          // Both halves of a matte pairing, because each one on its own is a
          // clip whose picture does not match its parameters. `trackMatte`
          // explains a layer that is cut; `mattes` explains a layer that draws
          // NOTHING despite being unmuted, on top, and full of picture — which
          // without a word here reads as a rendering bug.
          ...(clip.trackMatte !== undefined ? { trackMatte: clip.trackMatte } : {}),
          ...(matteUsers.get(clip.id) !== undefined
            ? { mattes: matteUsers.get(clip.id) as string[] }
            : {}),
          fxCount: clip.fx.length,
          ...(clip.link !== undefined ? { link: clip.link } : {}),
          ...(clip.streams !== undefined ? { streams: clip.streams } : {}),
          ...(() => {
            const nested = nestedSequenceOfClip(doc, clip);
            return nested !== undefined ? { nestOf: nested as string } : {};
          })(),
        })),
    })),
    captionTracks: seq.captionTracks.map((cap) => ({
      id: cap.id,
      style: cap.style,
      lang: cap.lang,
      wordCount: cap.items.length,
      firstWords: cap.items
        .slice(0, 8)
        .map((w) => w.text)
        .join(' '),
    })),
    animations: Object.values(doc.animations ?? {})
      .map((anim) => ({
        id: anim.id,
        effect: anim.effect,
        param: anim.param,
        clip:
          Object.values(doc.clips).find((c) => (c.fx as string[]).includes(anim.effect))?.id ?? null,
        keyframes: anim.keyframes.map((k) => ({
          atSeconds: toSeconds(k.t),
          value: k.value,
          ease: k.ease as string,
        })),
      }))
      // The maps are project-wide; this summary is one sequence. An animation
      // whose clip lives in another timeline is not part of this one.
      .filter((a) => a.clip === null || clipIdsHere.has(a.clip)),
    markers: Object.values(doc.markers ?? {})
      .filter((m) =>
        m.clip !== undefined ? clipIdsHere.has(m.clip) : m.sequence === seq.id,
      )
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
      inSeconds: seq.marks?.in !== undefined ? toSeconds(seq.marks.in) : null,
      outSeconds: seq.marks?.out !== undefined ? toSeconds(seq.marks.out) : null,
    },
    transitions: Object.values(doc.transitions ?? {})
      .filter((tr) => trackIdsHere.has(tr.track))
      .map((tr) => {
        const fromClip = doc.clips[tr.fromClip];
        const cutSeconds =
          fromClip !== undefined ? toSeconds(add(fromClip.start, fromClip.dur)) : 0;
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
