/**
 * Edit operations over a .sangam document.
 *
 * Rules (Doc 02):
 *  - Ops address entities by stable ID, never by index.
 *  - A batch is transactional: it applies to a draft, the result is validated,
 *    and an invalid result rejects the WHOLE batch with machine-readable issues.
 *  - Every op can carry a client-supplied opId for idempotent retries: if a
 *    batch with the same batchId was already applied, the engine returns the
 *    recorded result instead of re-applying (handled by the store).
 */

import {
  add,
  cmp,
  lt,
  lte,
  mul,
  sub,
  toSeconds,
  validateDocument,
  newCaptionItemId,
  newCaptionTrackId,
  newClipId,
  newMediaId,
  newEffectId,
  newAnimationId,
  newTransitionId,
  newTrackId,
  type CaptionStyleId,
  type Clip,
  BLEND_MODES,
  type BlendMode,
  type CropParams,
  type EaseKind,
  type KineticCaptionStyle,
  type MaskParams,
  type RangeShape,
  type RangeUnits,
  type ShapeKind,
  type TransitionKind,
  type RationalTime,
  type SangamDocument,
  type Track,
  type ValidationIssue,
  RANGE_SHAPES,
  RANGE_UNITS,
  SHAPE_KINDS,
} from '@sangam/formats';
import { KINETIC_STYLES } from './kinetic.js';

export type EditOp =
  | { op: 'add_track'; opId?: string; kind: 'video' | 'audio'; name?: string }
  | {
      op: 'add_clip';
      opId?: string;
      track: string;
      media: string;
      start: RationalTime;
      /** Offset into source; defaults to 0. */
      in?: RationalTime;
      /** Defaults to the full remaining media duration. */
      dur?: RationalTime;
    }
  | { op: 'move_clip'; opId?: string; clip: string; start: RationalTime; track?: string }
  | {
      op: 'trim_clip';
      opId?: string;
      clip: string;
      edge: 'in' | 'out';
      /** New timeline position of that edge. */
      to: RationalTime;
      /** Ripple: shift everything after this clip on the same track by the delta. */
      ripple?: boolean;
    }
  | { op: 'split_clip'; opId?: string; clip: string; at: RationalTime }
  | { op: 'delete_clip'; opId?: string; clip: string; ripple?: boolean }
  | {
      op: 'set_clip_props';
      opId?: string;
      clip: string;
      crop?: CropParams | null;
      speed?: RationalTime;
      volume?: number;
      /** Layer blend mode; 'normal' (or null) restores plain compositing. */
      blend?: BlendMode | null;
      /** Shape mask; null removes it. */
      mask?: MaskParams | null;
    }
  | {
      op: 'add_effect';
      opId?: string;
      clip: string;
      type: string;
      params: Record<string, number | string | boolean>;
    }
  | {
      op: 'set_effect_params';
      opId?: string;
      effect: string;
      params: Record<string, number | string | boolean>;
    }
  | { op: 'remove_effect'; opId?: string; effect: string }
  | {
      op: 'add_caption_track';
      opId?: string;
      style: CaptionStyleId;
      lang: string;
      verticalPosition?: number;
      items: Array<{ text: string; start: RationalTime; dur: RationalTime; line: number }>;
    }
  | { op: 'set_caption_style'; opId?: string; captionTrack: string; style: CaptionStyleId }
  | { op: 'remove_caption_track'; opId?: string; captionTrack: string }
  | {
      op: 'add_transition';
      opId?: string;
      /** The outgoing clip; the cut is between it and the next adjacent clip. */
      fromClip: string;
      kind: TransitionKind;
      /** Total duration centered on the cut (default 0.5s). */
      dur?: RationalTime;
    }
  | {
      /** Slip: shift the clip's SOURCE window by delta without moving it on the timeline. */
      op: 'slip_clip';
      opId?: string;
      clip: string;
      delta: RationalTime;
    }
  | {
      /**
       * Slide the clip along the timeline: its own in/dur stay fixed while a
       * TOUCHING previous clip's out edge and a TOUCHING next clip's in edge
       * follow, so total track duration is unchanged. A missing or
       * non-touching neighbor on either side is left alone (whole-document
       * validation still rejects any resulting overlap).
       */
      op: 'slide_clip';
      opId?: string;
      clip: string;
      delta: RationalTime;
    }
  | {
      /**
       * Speed ramp (Doc 01 §4.12, piecewise-constant v1): replace the clip
       * with consecutive segments, each with its own constant speed and
       * timeline duration, reading the source CONTINUOUSLY (segment i starts
       * in the source exactly where segment i-1 stopped). The first segment
       * keeps the original clip id; the rest are created. `ripple` (default
       * true) shifts later clips on the track by the total duration change.
       * Keyframed (interpolated) ramps arrive with the keyframe system.
       */
      op: 'ramp_speed';
      opId?: string;
      clip: string;
      segments: Array<{ speed: RationalTime; dur: RationalTime }>;
      ripple?: boolean;
    }
  | {
      /**
       * Add an adjustment layer (Premiere-style): a clip on a video track
       * whose fx apply to everything composited BELOW it for its time range.
       * Reuses (or creates) the document's singleton 'adjustment' virtual
       * media. Add effects to the created clip with add_effect as usual.
       */
      op: 'add_adjustment_clip';
      opId?: string;
      track: string;
      start: RationalTime;
      /** Defaults to 4 seconds. */
      dur?: RationalTime;
    }
  | {
      /**
       * Create or replace the keyframe animation driving one effect param
       * (Doc 01 §4.10 animation core). Keyframe times are CLIP-RELATIVE
       * seconds, so the animation travels with the clip through moves,
       * ripples and trims. Setting an empty keyframe list removes it.
       */
      op: 'set_animation';
      opId?: string;
      effect: string;
      param: string;
      keyframes: Array<{ t: RationalTime; value: number; ease?: EaseKind; bezier?: [number, number, number, number] }>;
    }
  | { op: 'remove_animation'; opId?: string; animation: string }
  | {
      /**
       * Add a text (title) layer on a video track: a clip over the document's
       * singleton virtual 'text' media, carrying a text.basic effect with the
       * content and styling. Animate it like any other effect with
       * set_animation, or add a transform effect for motion.
       */
      op: 'add_text_clip';
      opId?: string;
      track: string;
      start: RationalTime;
      text: string;
      /** Defaults to 4 seconds. */
      dur?: RationalTime;
      fontSize?: number;
      color?: string;
      x?: number;
      y?: number;
    }
  | {
      /**
       * Add a shape layer (Doc 01 §4.10): a clip over the document's singleton
       * virtual 'shape' media, carrying a shape.basic effect with the geometry
       * and paint. Rectangle (with per-corner radius), ellipse, polygon and
       * star. Every numeric param animates with set_animation; position,
       * rotation and opacity animate exactly through export, the rest of the
       * geometry is rasterized once (see docs/engineering/motion.md).
       */
      op: 'add_shape_clip';
      opId?: string;
      track: string;
      start: RationalTime;
      shape: ShapeKind;
      /** Defaults to 4 seconds. */
      dur?: RationalTime;
      width?: number;
      height?: number;
      /** Output pixels from the frame CENTRE. */
      x?: number;
      y?: number;
      rotation?: number;
      /** 0..100. */
      opacity?: number;
      fillColor?: string;
      fillOpacity?: number;
      strokeColor?: string;
      strokeWidth?: number;
      /** Uniform corner radius in px (rectangle); per-corner values override it. */
      radius?: number;
      radiusTopLeft?: number;
      radiusTopRight?: number;
      radiusBottomRight?: number;
      radiusBottomLeft?: number;
      /** polygon/star point count, 3..64. */
      points?: number;
      /** star inner radius as a percentage of the outer, 5..100. */
      innerRadius?: number;
    }
  | {
      /**
       * Add a text animator to a text layer (Doc 01 §4.10, AE's per-character
       * animation engine). The animator is an effect on the same clip as the
       * text.basic it modifies, so its range-selector numbers
       * (selectorStart/End/Offset) are ordinary effect params — keyframe them
       * with set_animation and the text flies in character by character.
       */
      op: 'add_text_animator';
      opId?: string;
      clip: string;
      selectorStart?: number;
      selectorEnd?: number;
      selectorOffset?: number;
      selectorUnits?: RangeUnits;
      selectorShape?: RangeShape;
      /** 0..100 each. */
      selectorEaseHigh?: number;
      selectorEaseLow?: number;
      /** Property deltas at full selector amount. */
      x?: number;
      y?: number;
      /** Percent; 100 = no change. */
      scale?: number;
      rotation?: number;
      /** Percent the character's opacity blends TOWARD. */
      opacity?: number;
      /** Extra letter spacing in px. */
      tracking?: number;
      fillColor?: string;
    }
  | {
      /**
       * Expand word-timestamped captions into REAL per-word text layers with
       * animators (Doc 01 §4.11's "JSON presets driving native per-word text
       * layers — always editable after"). The eight ASS caption styles are
       * untouched and still available through add_caption_track.
       */
      op: 'add_kinetic_captions';
      opId?: string;
      track: string;
      style: KineticCaptionStyle;
      words: Array<{ text: string; start: RationalTime; dur: RationalTime }>;
      fontSize?: number;
      color?: string;
      /** Output pixels from the frame CENTRE (default 0, +y is down). */
      x?: number;
      y?: number;
    }
  | { op: 'set_transition'; opId?: string; transition: string; kind?: TransitionKind; dur?: RationalTime }
  | { op: 'remove_transition'; opId?: string; transition: string };

export interface OpResult {
  op: string;
  opId?: string;
  /** IDs created by this op (new clips, tracks, effects, caption tracks). */
  created: string[];
  /** Non-fatal notes, e.g. "clip duration clamped to media length". */
  warnings: string[];
}

export interface ApplyResult {
  ok: true;
  doc: SangamDocument;
  results: OpResult[];
}

export interface ApplyError {
  ok: false;
  /** Which op failed (index into the batch), or -1 for whole-document validation. */
  failedOpIndex: number;
  issues: ValidationIssue[];
}

class OpError extends Error {
  issues: ValidationIssue[];
  constructor(issues: ValidationIssue[]) {
    super(issues.map((i) => i.message).join('; '));
    this.issues = issues;
  }
}

function fail(code: string, path: string, message: string): never {
  throw new OpError([{ code, path, message }]);
}

function getTrack(doc: SangamDocument, id: string): Track {
  const track = doc.tracks.find((t) => t.id === id);
  if (!track) fail('ref.missing_track', `/tracks/${id}`, `track ${id} does not exist`);
  return track;
}

function getClip(doc: SangamDocument, id: string): Clip {
  const clip = doc.clips[id];
  if (!clip) fail('ref.missing_clip', `/clips/${id}`, `clip ${id} does not exist`);
  return clip;
}

function clipEnd(clip: Clip): RationalTime {
  return add(clip.start, clip.dur);
}

function trackClipsSorted(doc: SangamDocument, track: Track): Clip[] {
  return track.clips
    .map((cid) => getClip(doc, cid))
    .sort((a, b) => cmp(a.start, b.start));
}

/** Throws if placing [start, start+dur) on the track would overlap an existing clip. */
function assertNoOverlap(
  doc: SangamDocument,
  track: Track,
  start: RationalTime,
  dur: RationalTime,
  ignoreClipId?: string,
): void {
  const end = add(start, dur);
  for (const other of trackClipsSorted(doc, track)) {
    if (other.id === ignoreClipId) continue;
    const otherEnd = clipEnd(other);
    const overlaps = lt(start, otherEnd) && lt(other.start, end);
    if (overlaps) {
      fail(
        'track.overlap',
        `/tracks/${track.id}`,
        `placing a clip at ${toSeconds(start).toFixed(3)}–${toSeconds(end).toFixed(3)}s ` +
          `on ${track.id} overlaps ${other.id} ` +
          `(${toSeconds(other.start).toFixed(3)}–${toSeconds(otherEnd).toFixed(3)}s)`,
      );
    }
  }
}

/** Shift every clip on the track whose start is >= from by delta (may be negative). */
function rippleShift(doc: SangamDocument, track: Track, from: RationalTime, delta: RationalTime): void {
  for (const cid of track.clips) {
    const clip = getClip(doc, cid);
    if (lte(from, clip.start)) {
      clip.start = add(clip.start, delta);
      if (clip.start.num < 0) {
        fail(
          'ripple.negative_start',
          `/clips/${clip.id}`,
          `ripple would move clip ${clip.id} before time 0`,
        );
      }
    }
  }
}

function resortTrack(doc: SangamDocument, track: Track): void {
  track.clips = trackClipsSorted(doc, track).map((c) => c.id);
}

/**
 * The document's singleton virtual media for a source-less layer kind
 * ('adjustment', 'text', 'shape'), minted on first use. One entry serves every
 * layer of that kind — the per-layer content lives in the clip's effects.
 */
function ensureVirtualMedia(
  doc: SangamDocument,
  kind: 'adjustment' | 'text' | 'shape',
  result: OpResult,
): string {
  const existing = Object.values(doc.media).find((m) => m.kind === kind)?.id;
  if (existing !== undefined) return existing;
  const id = newMediaId();
  doc.media[id] = {
    id,
    path: kind,
    kind,
    // Nominal huge duration: a virtual layer stretches freely.
    dur: { num: 86400, den: 1 },
    hasAudio: false,
  };
  result.created.push(id);
  return id;
}

/** Place a clip over a virtual media on a track, keeping the track sorted. */
function addVirtualClip(
  doc: SangamDocument,
  track: Track,
  mediaId: string,
  start: RationalTime,
  dur: RationalTime,
  fx: string[],
): string {
  const id = newClipId();
  doc.clips[id] = {
    id,
    track: track.id,
    media: mediaId as `m_${string}`,
    in: { num: 0, den: 1 },
    dur,
    start,
    fx: fx as Array<`fx_${string}`>,
    speed: { num: 1, den: 1 },
    volume: 1,
  };
  track.clips.push(id);
  resortTrack(doc, track);
  return id;
}

/** Seconds → a rational at millisecond resolution (the document's convention). */
function fromSecondsExact(seconds: number): RationalTime {
  return { num: Math.max(0, Math.round(seconds * 1000)), den: 1000 };
}

function applyOne(doc: SangamDocument, op: EditOp): OpResult {
  const result: OpResult = { op: op.op, created: [], warnings: [] };
  if (op.opId !== undefined) result.opId = op.opId;

  switch (op.op) {
    case 'add_track': {
      const id = newTrackId();
      const count = doc.tracks.filter((t) => t.kind === op.kind).length + 1;
      const name = op.name ?? (op.kind === 'video' ? `V${count}` : `A${count}`);
      const track: Track = { id, kind: op.kind, name, clips: [], muted: false, locked: false };
      if (op.kind === 'video') {
        // Video tracks stack bottom-up before all audio tracks.
        const firstAudio = doc.tracks.findIndex((t) => t.kind === 'audio');
        if (firstAudio === -1) doc.tracks.push(track);
        else doc.tracks.splice(firstAudio, 0, track);
      } else {
        doc.tracks.push(track);
      }
      result.created.push(id);
      return result;
    }

    case 'add_clip': {
      const track = getTrack(doc, op.track);
      if (track.locked) fail('track.locked', `/tracks/${track.id}`, `track ${track.id} is locked`);
      const media = doc.media[op.media];
      if (!media) fail('ref.missing_media', `/media/${op.media}`, `media ${op.media} does not exist`);
      const inPoint = op.in ?? { num: 0, den: 1 };
      let dur = op.dur;
      if (!dur) {
        dur = media.kind === 'image' ? { num: 5, den: 1 } : sub(media.dur, inPoint);
      }
      if (dur.num <= 0) {
        fail('clip.empty', `/media/${op.media}`, `computed clip duration is zero or negative`);
      }
      if (media.kind !== 'image') {
        const sourceEnd = add(inPoint, dur);
        if (!lte(sourceEnd, media.dur)) {
          dur = sub(media.dur, inPoint);
          result.warnings.push(
            `duration clamped to media length (${toSeconds(media.dur).toFixed(3)}s)`,
          );
        }
      }
      assertNoOverlap(doc, track, op.start, dur);
      // Auto-conform (Doc 01 §4.12): the FIRST clip on an empty timeline sets
      // the sequence format — a horizontal source makes a horizontal sequence.
      if (Object.keys(doc.clips).length === 0 && media.width && media.height) {
        const changed =
          doc.settings.width !== media.width || doc.settings.height !== media.height;
        doc.settings.width = media.width;
        doc.settings.height = media.height;
        if (media.fps) doc.settings.fps = media.fps;
        if (changed) {
          result.warnings.push(
            `sequence conformed to first clip: ${media.width}x${media.height}` +
              (media.fps ? ` @ ${media.fps.num}/${media.fps.den} fps` : ''),
          );
        }
      }
      const id = newClipId();
      doc.clips[id] = {
        id,
        track: track.id,
        media: media.id,
        in: inPoint,
        dur,
        start: op.start,
        fx: [],
        speed: { num: 1, den: 1 },
        volume: 1,
      };
      track.clips.push(id);
      resortTrack(doc, track);
      result.created.push(id);
      return result;
    }

    case 'move_clip': {
      const clip = getClip(doc, op.clip);
      const fromTrack = getTrack(doc, clip.track);
      const toTrack = op.track ? getTrack(doc, op.track) : fromTrack;
      if (toTrack.locked) fail('track.locked', `/tracks/${toTrack.id}`, `track ${toTrack.id} is locked`);
      if (toTrack.kind !== fromTrack.kind) {
        fail(
          'move.kind_mismatch',
          `/clips/${clip.id}`,
          `cannot move a ${fromTrack.kind} clip to ${toTrack.kind} track ${toTrack.id}`,
        );
      }
      assertNoOverlap(doc, toTrack, op.start, clip.dur, clip.id);
      if (toTrack.id !== fromTrack.id) {
        fromTrack.clips = fromTrack.clips.filter((cid) => cid !== clip.id);
        toTrack.clips.push(clip.id);
        clip.track = toTrack.id;
      }
      clip.start = op.start;
      resortTrack(doc, toTrack);
      if (toTrack.id !== fromTrack.id) resortTrack(doc, fromTrack);
      return result;
    }

    case 'trim_clip': {
      const clip = getClip(doc, op.clip);
      const track = getTrack(doc, clip.track);
      const media = doc.media[clip.media];
      if (!media) fail('ref.missing_media', `/clips/${clip.id}`, `clip media missing`);
      const oldEnd = clipEnd(clip);

      if (op.edge === 'in') {
        // New timeline start; source in-point moves by the same source-side delta.
        if (!lt(op.to, oldEnd)) {
          fail('trim.inverted', `/clips/${clip.id}`, `new in-edge must be before the clip end`);
        }
        const delta = sub(op.to, clip.start); // + shortens the head
        const sourceDelta = mul(delta, clip.speed);
        const newIn = add(clip.in, sourceDelta);
        if (newIn.num < 0) {
          fail('trim.before_media_start', `/clips/${clip.id}`, `trim would read before source start`);
        }
        clip.in = newIn;
        clip.dur = sub(oldEnd, op.to);
        clip.start = op.to;
        if (clip.start.num < 0) {
          fail('trim.negative_start', `/clips/${clip.id}`, `clip start cannot be negative`);
        }
        assertNoOverlap(doc, track, clip.start, clip.dur, clip.id);
      } else {
        // New timeline end.
        if (!lt(clip.start, op.to)) {
          fail('trim.inverted', `/clips/${clip.id}`, `new out-edge must be after the clip start`);
        }
        const newDur = sub(op.to, clip.start);
        if (media.kind !== 'image') {
          const sourceEnd = add(clip.in, mul(newDur, clip.speed));
          if (!lte(sourceEnd, media.dur)) {
            fail(
              'trim.past_media_end',
              `/clips/${clip.id}`,
              `trim would read past the end of media ${media.id} ` +
                `(${toSeconds(media.dur).toFixed(3)}s)`,
            );
          }
        }
        const delta = sub(newDur, clip.dur);
        clip.dur = newDur;
        if (op.ripple) {
          rippleShift(doc, track, oldEnd, delta);
        }
        assertNoOverlap(doc, track, clip.start, clip.dur, clip.id);
      }
      resortTrack(doc, track);
      return result;
    }

    case 'split_clip': {
      const clip = getClip(doc, op.clip);
      const track = getTrack(doc, clip.track);
      if (!(lt(clip.start, op.at) && lt(op.at, clipEnd(clip)))) {
        fail(
          'split.outside_clip',
          `/clips/${clip.id}`,
          `split point ${toSeconds(op.at).toFixed(3)}s is not strictly inside clip ` +
            `${clip.id} (${toSeconds(clip.start).toFixed(3)}–${toSeconds(clipEnd(clip)).toFixed(3)}s)`,
        );
      }
      const headDur = sub(op.at, clip.start);
      const tailDur = sub(clip.dur, headDur);
      const id = newClipId();
      doc.clips[id] = {
        ...structuredClone(clip),
        id,
        in: add(clip.in, mul(headDur, clip.speed)),
        dur: tailDur,
        start: op.at,
        fx: [...clip.fx],
      };
      clip.dur = headDur;
      track.clips.push(id);
      resortTrack(doc, track);
      result.created.push(id);
      return result;
    }

    case 'delete_clip': {
      const clip = getClip(doc, op.clip);
      const track = getTrack(doc, clip.track);
      const gap = clip.dur;
      const from = clipEnd(clip);
      track.clips = track.clips.filter((cid) => cid !== clip.id);
      delete doc.clips[clip.id];
      if (op.ripple) {
        rippleShift(doc, track, from, { num: -gap.num, den: gap.den });
      }
      return result;
    }

    case 'set_clip_props': {
      const clip = getClip(doc, op.clip);
      if (op.crop !== undefined) {
        if (op.crop === null) delete clip.crop;
        else clip.crop = op.crop;
      }
      if (op.speed !== undefined) {
        if (op.speed.num <= 0) fail('clip.bad_speed', `/clips/${clip.id}`, `speed must be positive`);
        clip.speed = op.speed;
      }
      if (op.mask !== undefined) {
        if (op.mask === null) delete clip.mask;
        else {
          if (op.mask.width <= 0 || op.mask.height <= 0) {
            fail('clip.bad_mask', `/clips/${clip.id}`, `mask width/height must be > 0`);
          }
          clip.mask = op.mask;
        }
      }
      if (op.blend !== undefined) {
        if (op.blend === null || op.blend === 'normal') delete clip.blend;
        else if (!(BLEND_MODES as readonly string[]).includes(op.blend)) {
          fail('clip.bad_blend', `/clips/${clip.id}`, `unknown blend mode "${op.blend}"`);
        } else clip.blend = op.blend;
      }
      if (op.volume !== undefined) {
        if (op.volume < 0 || op.volume > 2) {
          fail('clip.bad_volume', `/clips/${clip.id}`, `volume must be within 0..2`);
        }
        clip.volume = op.volume;
      }
      return result;
    }

    case 'add_effect': {
      const clip = getClip(doc, op.clip);
      const id = newEffectId();
      doc.effects[id] = { id, type: op.type, params: op.params };
      clip.fx.push(id);
      result.created.push(id);
      return result;
    }

    case 'set_effect_params': {
      const effect = doc.effects[op.effect];
      if (!effect) {
        fail('ref.missing_effect', `/effects/${op.effect}`, `effect ${op.effect} does not exist`);
      }
      effect.params = op.params;
      return result;
    }

    case 'remove_effect': {
      if (!(op.effect in doc.effects)) {
        fail('ref.missing_effect', `/effects/${op.effect}`, `effect ${op.effect} does not exist`);
      }
      delete doc.effects[op.effect];
      for (const clip of Object.values(doc.clips)) {
        clip.fx = clip.fx.filter((fxId) => fxId !== op.effect);
      }
      // Animations only exist to drive an effect param — drop the orphans.
      if (doc.animations) {
        for (const [id, anim] of Object.entries(doc.animations)) {
          if (anim.effect === op.effect) delete doc.animations[id];
        }
      }
      return result;
    }

    case 'add_caption_track': {
      const id = newCaptionTrackId();
      doc.captionTracks.push({
        id,
        style: op.style,
        lang: op.lang,
        verticalPosition: op.verticalPosition ?? 0.82,
        items: op.items.map((item) => ({
          id: newCaptionItemId(),
          text: item.text,
          start: item.start,
          dur: item.dur,
          line: item.line,
        })),
      });
      result.created.push(id);
      return result;
    }

    case 'set_caption_style': {
      const track = doc.captionTracks.find((t) => t.id === op.captionTrack);
      if (!track) {
        fail(
          'ref.missing_caption_track',
          `/captionTracks/${op.captionTrack}`,
          `caption track ${op.captionTrack} does not exist`,
        );
      }
      track.style = op.style;
      return result;
    }

    case 'add_transition': {
      const from = getClip(doc, op.fromClip);
      const id = newTransitionId();
      doc.transitions ??= {};
      doc.transitions[id] = {
        id,
        track: from.track,
        fromClip: from.id,
        kind: op.kind,
        dur: op.dur ?? { num: 1, den: 2 },
      };
      // Adjacency and handle rules are enforced by whole-document validation
      // after the batch, with machine-readable transition.* issue codes.
      result.created.push(id);
      return result;
    }

    case 'slip_clip': {
      const clip = getClip(doc, op.clip);
      const media = doc.media[clip.media];
      if (!media) fail('ref.missing_media', `/clips/${clip.id}`, `clip media missing`);
      const newIn = add(clip.in, mul(op.delta, clip.speed));
      if (newIn.num < 0) {
        fail('slip.before_media_start', `/clips/${clip.id}`, `slip would read before the source start`);
      }
      if (media.kind !== 'image') {
        const sourceEnd = add(newIn, mul(clip.dur, clip.speed));
        if (!lte(sourceEnd, media.dur)) {
          fail(
            'slip.past_media_end',
            `/clips/${clip.id}`,
            `slip would read past the end of media ${media.id} (${toSeconds(media.dur).toFixed(3)}s)`,
          );
        }
      }
      clip.in = newIn;
      return result;
    }

    case 'slide_clip': {
      const clip = getClip(doc, op.clip);
      const track = getTrack(doc, clip.track);
      if (track.locked) fail('track.locked', `/tracks/${track.id}`, `track ${track.id} is locked`);
      const newStart = add(clip.start, op.delta);
      if (newStart.num < 0) {
        fail('slide.before_zero', `/clips/${clip.id}`, `slide would move the clip before 0`);
      }

      const ordered = track.clips
        .map((cid) => doc.clips[cid])
        .filter((c): c is NonNullable<typeof c> => c !== undefined)
        .sort((a, b) => cmp(a.start, b.start));
      const idx = ordered.findIndex((c) => c.id === clip.id);
      const prev = idx > 0 ? ordered[idx - 1] : undefined;
      const next = idx >= 0 ? ordered[idx + 1] : undefined;
      const clipEndT = add(clip.start, clip.dur);
      const prevTouches = prev !== undefined && cmp(add(prev.start, prev.dur), clip.start) === 0;
      const nextTouches = next !== undefined && cmp(next.start, clipEndT) === 0;

      // Touching previous clip: its OUT edge follows the slid clip's start.
      if (prevTouches && prev !== undefined) {
        const newPrevDur = add(prev.dur, op.delta);
        if (newPrevDur.num <= 0) {
          fail('slide.prev_collapsed', `/clips/${prev.id}`, `slide would collapse the previous clip`);
        }
        const prevMedia = doc.media[prev.media];
        if (prevMedia && prevMedia.kind !== 'image') {
          const prevSourceEnd = add(prev.in, mul(newPrevDur, prev.speed));
          if (!lte(prevSourceEnd, prevMedia.dur)) {
            fail(
              'slide.no_prev_handle',
              `/clips/${prev.id}`,
              `previous clip has no out-handle left in media ${prevMedia.id}`,
            );
          }
        }
        prev.dur = newPrevDur;
      }

      // Touching next clip: its IN edge follows the slid clip's end; the
      // next clip's own end (and source out point) stay fixed.
      if (nextTouches && next !== undefined) {
        const newNextDur = sub(next.dur, op.delta);
        if (newNextDur.num <= 0) {
          fail('slide.next_collapsed', `/clips/${next.id}`, `slide would collapse the next clip`);
        }
        const newNextIn = add(next.in, mul(op.delta, next.speed));
        if (newNextIn.num < 0) {
          fail(
            'slide.no_next_handle',
            `/clips/${next.id}`,
            `next clip has no in-handle before the source start`,
          );
        }
        next.start = add(next.start, op.delta);
        next.dur = newNextDur;
        next.in = newNextIn;
      }

      clip.start = newStart;
      return result;
    }

    case 'ramp_speed': {
      const clip = getClip(doc, op.clip);
      const track = getTrack(doc, clip.track);
      if (track.locked) fail('track.locked', `/tracks/${track.id}`, `track ${track.id} is locked`);
      if (op.segments.length === 0) {
        fail('ramp.no_segments', `/clips/${clip.id}`, `ramp_speed needs at least one segment`);
      }
      for (const seg of op.segments) {
        if (seg.dur.num <= 0) fail('ramp.bad_dur', `/clips/${clip.id}`, `segment durations must be positive`);
        if (seg.speed.num <= 0) fail('ramp.bad_speed', `/clips/${clip.id}`, `segment speeds must be positive`);
      }
      const media = doc.media[clip.media];
      if (!media) fail('ref.missing_media', `/clips/${clip.id}`, `clip media missing`);

      // Source is read continuously: segment i starts where i-1 stopped.
      let sourceCursor = clip.in;
      let newTotal: RationalTime = { num: 0, den: 1 };
      const consumed: RationalTime[] = [];
      for (const seg of op.segments) {
        consumed.push(sourceCursor);
        sourceCursor = add(sourceCursor, mul(seg.dur, seg.speed));
        newTotal = add(newTotal, seg.dur);
      }
      if (media.kind !== 'image' && !lte(sourceCursor, media.dur)) {
        fail(
          'ramp.past_media_end',
          `/clips/${clip.id}`,
          `ramp would read ${toSeconds(sourceCursor).toFixed(3)}s of source but media ` +
            `${media.id} ends at ${toSeconds(media.dur).toFixed(3)}s`,
        );
      }

      const oldEnd = clipEnd(clip);
      const delta = sub(newTotal, clip.dur);

      // First segment reuses the clip's identity; the rest are new clips
      // sharing the same fx/crop/volume (same convention as split_clip).
      const first = op.segments[0]!;
      clip.dur = first.dur;
      clip.speed = first.speed;
      let segStart = add(clip.start, first.dur);
      for (let i = 1; i < op.segments.length; i++) {
        const seg = op.segments[i]!;
        const id = newClipId();
        doc.clips[id] = {
          ...structuredClone(clip),
          id,
          in: consumed[i]!,
          dur: seg.dur,
          start: segStart,
          speed: seg.speed,
          fx: [...clip.fx],
        };
        track.clips.push(id);
        result.created.push(id);
        segStart = add(segStart, seg.dur);
      }
      if (op.ripple !== false && delta.num !== 0) {
        rippleShift(doc, track, oldEnd, delta);
      }
      resortTrack(doc, track);
      return result;
    }

    case 'add_adjustment_clip': {
      const track = getTrack(doc, op.track);
      if (track.locked) fail('track.locked', `/tracks/${track.id}`, `track ${track.id} is locked`);
      if (track.kind !== 'video') {
        fail('adjustment.not_video_track', `/tracks/${track.id}`, `adjustment layers live on video tracks`);
      }
      if (op.start.num < 0) fail('clip.bad_start', `/tracks/${track.id}`, `start must be >= 0`);
      const dur = op.dur ?? { num: 4, den: 1 };
      if (dur.num <= 0) fail('clip.bad_dur', `/tracks/${track.id}`, `dur must be positive`);
      // Singleton virtual media: one 'adjustment' entry serves every layer.
      let mediaId = Object.values(doc.media).find((m) => m.kind === 'adjustment')?.id;
      if (mediaId === undefined) {
        const m = newMediaId();
        doc.media[m] = {
          id: m,
          path: 'adjustment',
          kind: 'adjustment',
          // Nominal huge duration: an adjustment layer stretches freely.
          dur: { num: 86400, den: 1 },
          hasAudio: false,
        };
        result.created.push(m);
        mediaId = m;
      }
      const id = newClipId();
      doc.clips[id] = {
        id,
        track: track.id,
        media: mediaId,
        in: { num: 0, den: 1 },
        dur,
        start: op.start,
        fx: [],
        speed: { num: 1, den: 1 },
        volume: 1,
      };
      track.clips.push(id);
      resortTrack(doc, track);
      result.created.push(id);
      return result;
    }

    case 'set_animation': {
      const effect = doc.effects[op.effect];
      if (!effect) {
        fail('ref.missing_effect', `/effects/${op.effect}`, `effect ${op.effect} does not exist`);
      }
      if (!(op.param in effect.params)) {
        fail(
          'animation.unknown_param',
          `/effects/${op.effect}`,
          `effect ${op.effect} (${effect.type}) has no parameter "${op.param}"`,
        );
      }
      doc.animations ??= {};
      const existingId = Object.values(doc.animations).find(
        (a) => a.effect === op.effect && a.param === op.param,
      )?.id;

      if (op.keyframes.length === 0) {
        if (existingId !== undefined) delete doc.animations[existingId];
        return result;
      }
      const sorted = [...op.keyframes].sort((a, b) => cmp(a.t, b.t));
      for (let i = 1; i < sorted.length; i++) {
        if (cmp(sorted[i - 1]!.t, sorted[i]!.t) === 0) {
          fail(
            'animation.duplicate_time',
            `/effects/${op.effect}`,
            `two keyframes share the time ${toSeconds(sorted[i]!.t).toFixed(3)}s`,
          );
        }
      }
      const id = existingId ?? newAnimationId();
      doc.animations[id] = {
        id,
        effect: op.effect,
        param: op.param,
        keyframes: sorted.map((k) => ({
          t: k.t,
          value: k.value,
          ease: k.ease ?? 'linear',
          ...(k.bezier !== undefined ? { bezier: k.bezier } : {}),
        })),
      };
      if (existingId === undefined) result.created.push(id);
      return result;
    }

    case 'remove_animation': {
      if (!doc.animations || !(op.animation in doc.animations)) {
        fail(
          'ref.missing_animation',
          `/animations/${op.animation}`,
          `animation ${op.animation} does not exist`,
        );
      }
      delete doc.animations[op.animation];
      return result;
    }

    case 'add_text_clip': {
      const track = getTrack(doc, op.track);
      if (track.locked) fail('track.locked', `/tracks/${track.id}`, `track ${track.id} is locked`);
      if (track.kind !== 'video') {
        fail('text.not_video_track', `/tracks/${track.id}`, `text layers live on video tracks`);
      }
      if (op.text.length === 0) {
        fail('text.empty', `/tracks/${track.id}`, `text layers need non-empty text`);
      }
      if (op.start.num < 0) fail('clip.bad_start', `/tracks/${track.id}`, `start must be >= 0`);
      const dur = op.dur ?? { num: 4, den: 1 };
      if (dur.num <= 0) fail('clip.bad_dur', `/tracks/${track.id}`, `dur must be positive`);

      let mediaId = Object.values(doc.media).find((m) => m.kind === 'text')?.id;
      if (mediaId === undefined) {
        const m = newMediaId();
        doc.media[m] = {
          id: m,
          path: 'text',
          kind: 'text',
          dur: { num: 86400, den: 1 },
          hasAudio: false,
        };
        result.created.push(m);
        mediaId = m;
      }
      const fxId = newEffectId();
      doc.effects[fxId] = {
        id: fxId,
        type: 'text.basic',
        params: {
          text: op.text,
          fontSize: op.fontSize ?? 72,
          color: op.color ?? '0xFFFFFF',
          x: op.x ?? 0,
          y: op.y ?? 0,
          opacity: 100,
          borderWidth: 0,
          borderColor: '0x000000',
        },
      };
      const id = newClipId();
      doc.clips[id] = {
        id,
        track: track.id,
        media: mediaId,
        in: { num: 0, den: 1 },
        dur,
        start: op.start,
        fx: [fxId],
        speed: { num: 1, den: 1 },
        volume: 1,
      };
      track.clips.push(id);
      resortTrack(doc, track);
      result.created.push(fxId, id);
      return result;
    }

    case 'add_shape_clip': {
      const track = getTrack(doc, op.track);
      if (track.locked) fail('track.locked', `/tracks/${track.id}`, `track ${track.id} is locked`);
      if (track.kind !== 'video') {
        fail('shape.not_video_track', `/tracks/${track.id}`, `shape layers live on video tracks`);
      }
      if (!(SHAPE_KINDS as readonly string[]).includes(op.shape)) {
        fail(
          'shape.unknown_kind',
          `/tracks/${track.id}`,
          `unknown shape "${op.shape}" — one of ${SHAPE_KINDS.join(', ')}`,
        );
      }
      if (op.start.num < 0) fail('clip.bad_start', `/tracks/${track.id}`, `start must be >= 0`);
      const dur = op.dur ?? { num: 4, den: 1 };
      if (dur.num <= 0) fail('clip.bad_dur', `/tracks/${track.id}`, `dur must be positive`);
      if (op.width !== undefined && op.width <= 0) {
        fail('shape.bad_size', `/tracks/${track.id}`, `width must be positive`);
      }
      if (op.height !== undefined && op.height <= 0) {
        fail('shape.bad_size', `/tracks/${track.id}`, `height must be positive`);
      }
      if (op.points !== undefined && (op.points < 3 || op.points > 64)) {
        fail('shape.bad_points', `/tracks/${track.id}`, `points must be within 3..64`);
      }

      const mediaId = ensureVirtualMedia(doc, 'shape', result);
      const radius = op.radius ?? 0;
      const fxId = newEffectId();
      // Every param is written up front, even at its default: set_animation
      // refuses a param the effect does not already carry.
      doc.effects[fxId] = {
        id: fxId,
        type: 'shape.basic',
        params: {
          shape: op.shape,
          width: op.width ?? 320,
          height: op.height ?? 200,
          x: op.x ?? 0,
          y: op.y ?? 0,
          rotation: op.rotation ?? 0,
          opacity: op.opacity ?? 100,
          fillColor: op.fillColor ?? '0xE5484D',
          fillOpacity: op.fillOpacity ?? 100,
          strokeColor: op.strokeColor ?? '0xFFFFFF',
          strokeWidth: op.strokeWidth ?? 0,
          radiusTopLeft: op.radiusTopLeft ?? radius,
          radiusTopRight: op.radiusTopRight ?? radius,
          radiusBottomRight: op.radiusBottomRight ?? radius,
          radiusBottomLeft: op.radiusBottomLeft ?? radius,
          points: op.points ?? 5,
          innerRadius: op.innerRadius ?? 45,
        },
      };
      const id = addVirtualClip(doc, track, mediaId, op.start, dur, [fxId]);
      result.created.push(fxId, id);
      return result;
    }

    case 'add_text_animator': {
      const clip = getClip(doc, op.clip);
      const hasText = clip.fx.some((fxId) => doc.effects[fxId]?.type === 'text.basic');
      if (!hasText) {
        fail(
          'animator.no_text_layer',
          `/clips/${clip.id}`,
          `clip ${clip.id} has no text.basic effect for an animator to modify`,
        );
      }
      if (op.selectorUnits !== undefined && !(RANGE_UNITS as readonly string[]).includes(op.selectorUnits)) {
        fail('animator.bad_units', `/clips/${clip.id}`, `units must be one of ${RANGE_UNITS.join(', ')}`);
      }
      if (op.selectorShape !== undefined && !(RANGE_SHAPES as readonly string[]).includes(op.selectorShape)) {
        fail('animator.bad_shape', `/clips/${clip.id}`, `shape must be one of ${RANGE_SHAPES.join(', ')}`);
      }
      const fxId = newEffectId();
      doc.effects[fxId] = {
        id: fxId,
        type: 'text.animator',
        params: {
          selectorStart: op.selectorStart ?? 0,
          selectorEnd: op.selectorEnd ?? 100,
          selectorOffset: op.selectorOffset ?? 0,
          selectorUnits: op.selectorUnits ?? 'percent',
          selectorShape: op.selectorShape ?? 'square',
          selectorEaseHigh: op.selectorEaseHigh ?? 0,
          selectorEaseLow: op.selectorEaseLow ?? 0,
          x: op.x ?? 0,
          y: op.y ?? 0,
          scale: op.scale ?? 100,
          rotation: op.rotation ?? 0,
          opacity: op.opacity ?? 100,
          tracking: op.tracking ?? 0,
          ...(op.fillColor !== undefined ? { fillColor: op.fillColor } : {}),
        },
      };
      clip.fx.push(fxId);
      result.created.push(fxId);
      return result;
    }

    case 'add_kinetic_captions': {
      const track = getTrack(doc, op.track);
      if (track.locked) fail('track.locked', `/tracks/${track.id}`, `track ${track.id} is locked`);
      if (track.kind !== 'video') {
        fail('kinetic.not_video_track', `/tracks/${track.id}`, `caption layers live on video tracks`);
      }
      const style = KINETIC_STYLES[op.style];
      if (style === undefined) {
        fail(
          'kinetic.unknown_style',
          `/tracks/${track.id}`,
          `unknown kinetic caption style "${op.style}" — one of ${Object.keys(KINETIC_STYLES).join(', ')}`,
        );
      }
      if (op.words.length === 0) {
        fail('kinetic.no_words', `/tracks/${track.id}`, `add_kinetic_captions needs at least one word`);
      }

      const words = [...op.words].sort((a, b) => cmp(a.start, b.start));
      const mediaId = ensureVirtualMedia(doc, 'text', result);
      let clamped = 0;

      words.forEach((word, i) => {
        if (word.text.length === 0) return;
        // A word layer may not run into the next one — one clip per word on
        // one track, so overlap is not just invalid, it is meaningless.
        let dur = word.dur;
        const next = words[i + 1];
        if (next !== undefined && lt(next.start, add(word.start, dur))) {
          dur = sub(next.start, word.start);
          clamped++;
        }
        if (dur.num <= 0) return;

        const textFx = newEffectId();
        doc.effects[textFx] = {
          id: textFx,
          type: 'text.basic',
          params: {
            ...style.text,
            text: word.text,
            ...(op.fontSize !== undefined ? { fontSize: op.fontSize } : {}),
            ...(op.color !== undefined ? { color: op.color } : {}),
            x: op.x ?? (style.text['x'] as number) ?? 0,
            y: op.y ?? (style.text['y'] as number) ?? 0,
          },
        };
        const fx = [textFx];
        const durSeconds = toSeconds(dur);

        for (const def of style.animators) {
          const animFx = newEffectId();
          doc.effects[animFx] = { id: animFx, type: 'text.animator', params: { ...def.params } };
          fx.push(animFx);
          for (const [param, points] of Object.entries(def.curves ?? {})) {
            doc.animations ??= {};
            const id = newAnimationId();
            doc.animations[id] = {
              id,
              effect: animFx,
              param,
              // Style curves are fractions of the word's own duration, so a
              // 0.25s word and a 1.2s word both read correctly.
              keyframes: points
                .map((p) => ({ t: fromSecondsExact(p.at * durSeconds), value: p.value, ease: p.ease }))
                .sort((a, b) => cmp(a.t, b.t)),
            };
            result.created.push(id);
          }
        }

        const clipId = addVirtualClip(doc, track, mediaId, word.start, dur, fx);
        result.created.push(...fx, clipId);
      });

      if (clamped > 0) {
        result.warnings.push(`${clamped} word layer(s) shortened so they do not overlap the next word`);
      }
      return result;
    }

    case 'set_transition': {
      const tr = doc.transitions?.[op.transition];
      if (!tr) {
        fail(
          'ref.missing_transition',
          `/transitions/${op.transition}`,
          `transition ${op.transition} does not exist`,
        );
      }
      if (op.kind !== undefined) tr.kind = op.kind;
      if (op.dur !== undefined) tr.dur = op.dur;
      return result;
    }

    case 'remove_transition': {
      if (!doc.transitions || !(op.transition in doc.transitions)) {
        fail(
          'ref.missing_transition',
          `/transitions/${op.transition}`,
          `transition ${op.transition} does not exist`,
        );
      }
      delete doc.transitions[op.transition];
      return result;
    }

    case 'remove_caption_track': {
      const before = doc.captionTracks.length;
      doc.captionTracks = doc.captionTracks.filter((t) => t.id !== op.captionTrack);
      if (doc.captionTracks.length === before) {
        fail(
          'ref.missing_caption_track',
          `/captionTracks/${op.captionTrack}`,
          `caption track ${op.captionTrack} does not exist`,
        );
      }
      return result;
    }
  }
}

/**
 * Apply a batch of ops transactionally. The input document is never mutated;
 * on success a new document is returned, on failure the error names the op
 * that broke and why.
 */
export function applyEdits(doc: SangamDocument, ops: EditOp[]): ApplyResult | ApplyError {
  const draft = structuredClone(doc);
  const results: OpResult[] = [];

  for (let i = 0; i < ops.length; i++) {
    try {
      results.push(applyOne(draft, ops[i]!));
    } catch (err) {
      if (err instanceof OpError) {
        return { ok: false, failedOpIndex: i, issues: err.issues };
      }
      throw err;
    }
  }

  // Sweep transitions whose cut no longer exists (their clip was moved,
  // trimmed, split, or deleted this batch). Dropping them with a warning is
  // Premiere's behavior; rejecting the whole batch would make ordinary edits
  // impossible on transitioned cuts.
  const swept: string[] = [];
  for (const tr of Object.values(draft.transitions ?? {})) {
    const from = draft.clips[tr.fromClip];
    const track = draft.tracks.find((t) => t.id === tr.track);
    let stillValid = false;
    if (from && track && from.track === tr.track) {
      const sorted = track.clips
        .map((cid) => draft.clips[cid])
        .filter((c): c is Clip => c !== undefined)
        .sort((a, b) => cmp(a.start, b.start));
      const idx = sorted.findIndex((c) => c.id === from.id);
      const next = idx >= 0 ? sorted[idx + 1] : undefined;
      stillValid = next !== undefined && cmp(add(from.start, from.dur), next.start) === 0;
    }
    if (!stillValid) swept.push(tr.id);
  }
  if (swept.length > 0 && draft.transitions) {
    for (const id of swept) delete draft.transitions[id];
    const last = results.at(-1);
    if (last) last.warnings.push(`removed transition(s) ${swept.join(', ')}: their cut no longer exists`);
  }

  const validation = validateDocument(draft);
  if (!validation.ok) {
    return { ok: false, failedOpIndex: -1, issues: validation.issues };
  }
  return { ok: true, doc: draft, results };
}
