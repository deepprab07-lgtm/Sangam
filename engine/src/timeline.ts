/**
 * Read-side timeline queries shared by the renderer, the MCP server, and tests.
 */

import {
  add,
  cmp,
  lte,
  lt,
  toSeconds,
  ZERO,
  type Clip,
  type RationalTime,
  type SangamDocument,
  type Track,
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
    clipCount: number;
    clips: Array<{
      id: string;
      media: string;
      startSeconds: number;
      durationSeconds: number;
      inSeconds: number;
      speed: string;
      hasCrop: boolean;
      fxCount: number;
    }>;
  }>;
  captionTracks: Array<{
    id: string;
    style: string;
    lang: string;
    wordCount: number;
    firstWords: string;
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
          fxCount: clip.fx.length,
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
  };
}
