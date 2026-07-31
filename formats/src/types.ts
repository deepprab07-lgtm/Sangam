/**
 * The .sangam project document, format version 1 (Phase 0 scope).
 *
 * Design rules (Doc 02 §4 — non-negotiable):
 *  - Stable immutable IDs everywhere; nothing is addressed by index.
 *  - Rational time only ({num, den} seconds); never float seconds.
 *  - Flat, shallow entity maps + reference lists.
 *  - Versioned; every write validates against the JSON Schema.
 *  - Derived data (waveforms, proxies, thumbnails) lives out of band in cache/.
 */

import type { RationalTime } from './time.js';

export type MediaId = `m_${string}`;
export type TrackId = `t_${string}`;
export type ClipId = `c_${string}`;
export type EffectId = `fx_${string}`;
export type CaptionTrackId = `cap_${string}`;
export type CaptionItemId = `w_${string}`;

export interface ProjectSettings {
  width: number;
  height: number;
  fps: RationalTime;
  sampleRate: number;
}

export type MediaKind = 'video' | 'audio' | 'image';

export interface MediaItem {
  id: MediaId;
  /** Path relative to the project file's directory, or absolute. */
  path: string;
  kind: MediaKind;
  /** Intrinsic duration; images use a nominal duration and can be stretched freely. */
  dur: RationalTime;
  width?: number;
  height?: number;
  fps?: RationalTime;
  hasAudio: boolean;
  /** Optional proxy path (relative), produced for oversized or heavy files. */
  proxy?: string;
}

export type TrackKind = 'video' | 'audio';

export interface Track {
  id: TrackId;
  kind: TrackKind;
  /** Display name, e.g. "V1". */
  name: string;
  /**
   * Clip ids in timeline order (sorted by start, non-overlapping).
   * The engine maintains the invariant; the order is derived, the membership is not.
   */
  clips: ClipId[];
  muted: boolean;
  locked: boolean;
}

export interface CropParams {
  /** Fractions of the source frame removed from each edge, 0..1. */
  left: number;
  top: number;
  right: number;
  bottom: number;
  /** Corner radius in output pixels (0 = square). Rounded crop lands post-Phase-0 in the renderer. */
  radius: number;
}

export interface Clip {
  id: ClipId;
  track: TrackId;
  media: MediaId;
  /** Offset into the source media where this clip starts reading. */
  in: RationalTime;
  /** Duration on the timeline. */
  dur: RationalTime;
  /** Position on the timeline. */
  start: RationalTime;
  fx: EffectId[];
  crop?: CropParams;
  /** Playback speed multiplier as a rational (1/1 = normal). */
  speed: RationalTime;
  /** Linear gain 0..2 applied to this clip's audio. */
  volume: number;
}

export interface Effect {
  id: EffectId;
  /** Namespaced type, e.g. "color.basic", "transform.scale". */
  type: string;
  params: Record<string, number | string | boolean>;
}

export type CaptionStyleId =
  | 'karaoke_fill'
  | 'word_pop'
  | 'bold_chunk'
  | 'minimal';

export interface CaptionItem {
  id: CaptionItemId;
  /** One word (word-timestamped captions) in display form (Hinglish roman or original script). */
  text: string;
  start: RationalTime;
  dur: RationalTime;
  /** Caption line grouping: words sharing a line index render together. */
  line: number;
}

export interface CaptionTrack {
  id: CaptionTrackId;
  style: CaptionStyleId;
  /** BCP-47, e.g. "hi-Latn" for romanized Hinglish, "en". */
  lang: string;
  items: CaptionItem[];
  /** Vertical anchor as fraction of frame height (0 top, 1 bottom). */
  verticalPosition: number;
}

export interface SangamDocument {
  version: 1;
  id: string;
  name: string;
  settings: ProjectSettings;
  media: Record<string, MediaItem>;
  /** Ordered: video tracks bottom-up first, then audio tracks. */
  tracks: Track[];
  clips: Record<string, Clip>;
  effects: Record<string, Effect>;
  captionTracks: CaptionTrack[];
}

export function emptyDocument(id: string, name: string, settings: ProjectSettings): SangamDocument {
  return {
    version: 1,
    id,
    name,
    settings,
    media: {},
    tracks: [],
    clips: {},
    effects: {},
    captionTracks: [],
  };
}
