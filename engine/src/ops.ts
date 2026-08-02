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
  TRACK_MATTE_MODES,
  type TrackMatteMode,
  ALPHA_MODES,
  BIT_DEPTHS,
  INPUT_SPACES,
  WORKING_SPACES,
  type AlphaMode,
  type BitDepth,
  type InputSpace,
  type WorkingSpace,
  add,
  allSequences,
  childSequences,
  cmp,
  findTrack,
  lt,
  lte,
  mul,
  nestDepthBelow,
  nestHeightAbove,
  nestedSequenceOfClip,
  nestedSequenceOfMedia,
  nestingPath,
  newSequenceId,
  resolveSequenceRef,
  sequenceOfTrack,
  sub,
  toSeconds,
  validateDocument,
  MAIN_SEQUENCE_ID,
  MAX_NEST_DEPTH,
  ZERO,
  newCaptionItemId,
  newCaptionTrackId,
  newClipId,
  newMediaId,
  newEffectId,
  newAnimationId,
  newLinkId,
  newMarkerId,
  newTransitionId,
  newTrackId,
  type CaptionStyleId,
  type Clip,
  BLEND_MODES,
  MARKER_COLORS,
  type BlendMode,
  type CropParams,
  type LinkId,
  type MarkerColor,
  type EaseKind,
  type KineticCaptionStyle,
  type MaskParams,
  type MediaItem,
  type RangeShape,
  type RangeUnits,
  type Sequence,
  type SequenceId,
  type ShapeKind,
  type TransitionKind,
  type RationalTime,
  type SangamDocument,
  type Track,
  type ValidationIssue,
  RANGE_SHAPES,
  RANGE_UNITS,
  SHAPE_KINDS,
  type SangamTemplate,
  CONTROL_EFFECT_TYPES,
  TimecodeError,
  isControlEffect,
  isTimecode,
  timecodeFormat,
  timecodeToFrames,
} from '@sangam/formats';
import { KINETIC_STYLES } from './kinetic.js';
import { audioTracks, sequenceDuration } from './timeline.js';
import { duckCurve, DUCK_DEFAULTS, MAX_GAIN_DB, MIN_GAIN_DB, type DuckOptions } from './ducking.js';
import { applyTemplate, TemplateError } from './template.js';

export type EditOp =
  | {
      /**
       * MULTICAM: group synced angles into one editable clip
       * (feature-spec §12.4, "the largest editorial absence").
       *
       * Builds a GROUP SEQUENCE — one video track per angle, each carrying
       * that camera's picture, plus one audio track per angle with only the
       * chosen one unmuted — and drops a nested clip of it onto `track`.
       * Switching angles is then `set_multicam_angle`, and cutting to a new
       * angle is the razor that already exists plus a number.
       *
       * OFFSETS ARE GIVEN, not discovered. Waveform sync reads files, and an
       * op is pure and synchronous; `analyze_sync` does the listening and
       * hands the answer here. That split is also what lets a user sync by
       * hand, by timecode, or by a slate they clapped themselves.
       */
      op: 'create_multicam';
      opId?: string;
      /** Media ids, one per angle. The FIRST is the reference. */
      angles: string[];
      /**
       * Seconds each angle sits at relative to the reference, same order and
       * length as `angles`. Negative is allowed (that camera was already
       * rolling); the whole set is rebased so the earliest starts at 0.
       * Omit for "they all started together".
       */
      offsets?: RationalTime[];
      /** Where the grouped clip lands. Must be a VIDEO track. */
      track: string;
      /** Timeline position of the grouped clip. Default 0. */
      start?: RationalTime;
      /** Name for the group sequence. Default "Multicam". */
      name?: string;
      /** Which angle's sound plays, 0-based. Default 0 (the reference). */
      audioAngle?: number;
    }
  | {
      /**
       * Switch which camera a multicam clip shows.
       *
       * With `at`, it RAZORS at that time first and switches only the second
       * half — which is what "cut to camera 2 here" means, and why live
       * switching needs no new machinery: it is this op once per cut.
       */
      op: 'set_multicam_angle';
      opId?: string;
      clip: string;
      angle: number;
      /** Sequence time to cut at; omit to change the whole clip. */
      at?: RationalTime;
    }
  | {
      op: 'add_track';
      opId?: string;
      kind: 'video' | 'audio';
      name?: string;
      /** Which timeline gets the track (id or name); default: the active one. */
      sequence?: string;
      /**
       * Create it as a SUBMIX: an audio lane that holds no clips and exists
       * for other tracks to route into (`set_track_props { output }`).
       */
      bus?: boolean;
    }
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
      /**
       * Split a file that carries BOTH streams into a linked pair — picture on
       * the video track named above, sound on an audio track — the way dragging
       * it out of the bin does (Doc 01 §4.12 linked A/V). Off by default; see
       * placeLinkedAudio for why this is an opt-in rather than the behaviour of
       * every add_clip.
       */
      linkAudio?: boolean;
      /**
       * Which audio track the sound lands on. Omit and the engine picks the
       * first unlocked one with room, creating a track when there is none.
       */
      audioTrack?: string;
    }
  | {
      op: 'move_clip';
      opId?: string;
      clip: string;
      start: RationalTime;
      track?: string;
      /** Move ONLY this clip, leaving its linked partners behind (Premiere's Alt-drag). */
      unlinked?: boolean;
    }
  | {
      op: 'trim_clip';
      opId?: string;
      clip: string;
      edge: 'in' | 'out';
      /** New timeline position of that edge. */
      to: RationalTime;
      /**
       * Ripple: shift everything after this clip by the delta — on this track
       * and on every TARGETED track, so a multi-track sequence stays in sync.
       */
      ripple?: boolean;
      /** Trim ONLY this clip, not its linked partners. */
      unlinked?: boolean;
    }
  | { op: 'split_clip'; opId?: string; clip: string; at: RationalTime; unlinked?: boolean }
  | { op: 'delete_clip'; opId?: string; clip: string; ripple?: boolean; unlinked?: boolean }
  | {
      /**
       * Link clips into one A/V unit (Doc 01 §4.12): they move, trim, split
       * and delete together until something unlinks them. Two or more clips;
       * linking a clip that is already in a group merges the groups.
       */
      op: 'link_clips';
      opId?: string;
      clips: string[];
    }
  | {
      /**
       * Break the link (Premiere's Unlink). Naming ONE clip of a group
       * releases just that clip; naming the whole group dissolves it.
       */
      op: 'unlink_clips';
      opId?: string;
      clips: string[];
    }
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
      /**
       * Cut this clip with ANOTHER CLIP (After Effects' track matte). null
       * removes it. The source must be a clip in the same sequence, and it
       * stops compositing on its own — supplying the matte is its job.
       *
       * `source` is a plain string, not the branded `ClipId`, like every other
       * id an op carries: an op is untrusted INPUT — it is exactly where an
       * unknown id has to be caught (`matte.unknown_source`), so it cannot
       * arrive already asserting it is one.
       */
      trackMatte?: { source: string; mode: TrackMatteMode } | null;
    }
  | {
      /**
       * Drive one effect param from a CONTROL effect — the rigging primitive
       * (feature-spec §12.8). `driven = control * scale + offset`.
       *
       * Declarative rather than an expression, for the reason `.sgfx` guards
       * are: a language is another parser to get wrong inside a format that is
       * final from day one. `from` must be a `control.*` effect, which makes
       * cycles impossible by construction.
       *
       * `from: null` removes the link; the param's own stored value — which
       * was never overwritten — shows again.
       */
      op: 'set_param_link';
      opId?: string;
      /** The effect carrying the param to be driven. */
      effect: string;
      param: string;
      /** The control effect, or null to unlink. */
      from: string | null;
      /** Which param of the control to read (default 'value'). */
      source?: string;
      scale?: number;
      offset?: number;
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
      /**
       * Merge into the effect's existing params instead of REPLACING them.
       *
       * The default is replace, and has been since the first op batch, which
       * is fine when a panel round-trips a whole effect and a trap when
       * anything writes one knob: `{ value: 200 }` on a control effect
       * replaces its label, min and max with nothing. Turning one knob is the
       * single commonest thing done to a rig, so it gets a way to say so
       * rather than a footnote.
       */
      merge?: boolean;
    }
  | { op: 'remove_effect'; opId?: string; effect: string }
  | {
      op: 'add_caption_track';
      opId?: string;
      /** Which timeline the captions belong to; default: the active one. */
      sequence?: string;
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
      /**
       * A SOLID: a flat colour filling the frame, on its own layer.
       *
       * The thing you apply an effect to. Backgrounds, colour washes, the base
       * of a gradient or a vignette, a card behind a title — in After Effects
       * all of them start as a solid, and the workaround without one is a
       * rectangle shape sized to the frame, which carries shape semantics you
       * do not want and cannot be full-bleed by construction.
       *
       * Mints the singleton `solid` virtual media (a transparent
       * sequence-sized canvas, like `text` and `shape`) and puts a
       * `solid.basic` effect on the clip. The colour lives on the EFFECT, not
       * the media, so two solids can differ while sharing one media item — and
       * colour and opacity are keyframable for free.
       */
      op: 'add_solid_clip';
      opId?: string;
      track: string;
      start: RationalTime;
      /** Defaults to 4 seconds. */
      dur?: RationalTime;
      /** `0xRRGGBB` or `#RRGGBB`; defaults to the design system's red. */
      color?: string;
      /** 0..100. */
      opacity?: number;
    }
  | {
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
  | { op: 'remove_transition'; opId?: string; transition: string }
  | {
      /**
       * Track lock / output / solo / targeting state (Doc 01 §4.12). A LOCKED
       * track rejects every op that would change its clips; a MUTED track
       * contributes nothing to the render — no audio from an audio track, no
       * picture from a video one (Premiere's "toggle track output" eye); a
       * SOLOED track silences the others without touching their mute flags;
       * a TARGETED track rides every ripple happening elsewhere in the
       * sequence, which is what keeps a multi-track edit in sync. Never
       * blocked by the lock itself: unlocking a locked track has to be
       * possible.
       */
      op: 'set_track_props';
      opId?: string;
      track: string;
      muted?: boolean;
      locked?: boolean;
      solo?: boolean;
      targeted?: boolean;
      /* --- the mixer (feature-spec §12.10) --------------------------- */
      /** Track fader in DECIBELS, 0 = unity. Not the linear `Clip.volume`. */
      gainDb?: number;
      /** Stereo balance, -100 hard left to +100 hard right. */
      pan?: number;
      /** Effects on the WHOLE track, applied before its fader. */
      fx?: string[];
      /** Route into a BUS track, or null for the master mix. */
      output?: string | null;
      /** Turn this track into a submix. A bus carries no clips. */
      bus?: boolean;
    }
  | {
      /**
       * Add one marker. Fails if a marker already sits at that time in the
       * same scope. Without `clip` it is a SEQUENCE marker and `time` is
       * sequence time; with `clip` it is a CLIP marker pinned to that clip's
       * footage and `time` is CLIP-RELATIVE (from the clip's start), so a
       * ripple upstream never slides the note off the moment it describes.
       */
      op: 'add_marker';
      opId?: string;
      time: RationalTime;
      /** Pin to a clip; `time` then counts from that clip's start. */
      clip?: string;
      /** Sequence marker: which timeline (ignored when `clip` is set). */
      sequence?: string;
      name?: string;
      color?: MarkerColor;
      /** Span marker; omit for a point marker. */
      dur?: RationalTime;
      comment?: string;
    }
  | {
      /**
       * Bulk marker import in ONE transactional op — the shape a beat grid
       * (hundreds of times from `detect_beats`) needs. Unlike add_marker, a
       * time that already carries a marker is SKIPPED and counted in the
       * warnings rather than failing the batch, so re-running a beat pass is
       * idempotent instead of destructive. Build one of these from a job
       * result with `planBeatMarkers` (engine/src/markers.ts).
       */
      op: 'add_markers';
      opId?: string;
      markers: Array<{
        time: RationalTime;
        clip?: string;
        name?: string;
        color?: MarkerColor;
        dur?: RationalTime;
        comment?: string;
      }>;
      /** Default scope for entries that do not name a clip. */
      clip?: string;
      /** Which timeline the sequence-scoped entries sit on. */
      sequence?: string;
      /** Default colour for entries that do not name one. */
      color?: MarkerColor;
      /** Unnamed entries become "<prefix> <n>", 1-based over the whole list. */
      namePrefix?: string;
    }
  | {
      op: 'set_marker';
      opId?: string;
      marker: string;
      time?: RationalTime;
      name?: string;
      color?: MarkerColor;
      /** null removes the span, making it a point marker again. */
      dur?: RationalTime | null;
      comment?: string | null;
    }
  | { op: 'remove_marker'; opId?: string; marker: string }
  | {
      /**
       * The sequence in/out marks that three-point editing targets (Doc 01
       * §4.12). null clears a mark; omitting a field leaves it alone.
       */
      op: 'set_marks';
      opId?: string;
      /** Which timeline's marks; default: the active one. */
      sequence?: string;
      in?: RationalTime | null;
      out?: RationalTime | null;
    }
  | {
      /**
       * Three-point INSERT (Doc 01 §4.12): drop the source into the sequence
       * at the in-mark and ripple the rest of the track to the right. A clip
       * straddling the insert point is split there, exactly like Premiere.
       *
       * The target range comes from the sequence marks: start = mark in,
       * duration = (mark out - mark in) when both are set, otherwise the
       * explicit `dur`, otherwise the whole remaining source.
       */
      op: 'insert_edit';
      opId?: string;
      track: string;
      media: string;
      /** Source in-point (the third of the three points); defaults to 0. */
      in?: RationalTime;
      /** Overrides the mark-derived duration. */
      dur?: RationalTime;
      /** Split an A/V source into a linked pair; see add_clip.linkAudio. */
      linkAudio?: boolean;
      audioTrack?: string;
    }
  | {
      /**
       * Dialogue-aware music ducking (Doc 01 §6). Writes a gain curve onto the
       * MUSIC clip as an ordinary `audio.gain` effect plus an ordinary
       * keyframe animation — the user can drag every key afterwards, and
       * nothing is baked into a new audio file.
       *
       * `speech` is where the dialogue is, in SEQUENCE time: pass the words a
       * transcript already gave you, or the complement of a silence pass
       * (`speechFromWords` / `speechFromSilences` in engine/src/ducking.ts).
       * Re-running replaces the curve rather than stacking a second one.
       *
       * Every number the duck depends on is a parameter, with the defaults and
       * the reasoning in engine/src/ducking.ts.
       */
      op: 'duck_audio';
      opId?: string;
      /** The music clip whose gain is keyframed. */
      clip: string;
      speech: Array<{ start: RationalTime; dur: RationalTime }>;
      /** How far the music drops under speech, in dB (default −12). */
      duckDb?: number;
      /** Level between phrases, in dB (default 0). */
      baseDb?: number;
      attackSeconds?: number;
      releaseSeconds?: number;
      leadSeconds?: number;
      holdSeconds?: number;
      mergeGapSeconds?: number;
    }
  | {
      /**
       * Instantiate a `.sgt` template into the document at `at`, filling its
       * slots from `values` (Doc 01 §6's .mogrt equivalent).
       *
       * ONE op, deliberately: every template-local id is remapped to a freshly
       * minted document id inside the op, and an op batch cannot reference an
       * id a previous op minted — so a template's animations could not name
       * their own instance's effects if this were a batch. See
       * engine/src/template.ts.
       */
      op: 'instantiate_template';
      opId?: string;
      template: SangamTemplate;
      at: RationalTime;
      /** Slot key → value (text/colour string, number, or a media id). */
      values?: Record<string, string | number>;
      /** Template lane id → existing track id; unmapped lanes get new tracks. */
      tracks?: Record<string, string>;
      /** Which timeline the new lanes land in; default: the active one. */
      sequence?: string;
    }
  | {
      /**
       * A new, empty timeline in the same project (Doc 01 §4.12 nesting). Its
       * settings default to the active sequence's, which is what makes "give
       * me a 9:16 version" one op plus an override.
       */
      op: 'create_sequence';
      opId?: string;
      name: string;
      width?: number;
      height?: number;
      fps?: RationalTime;
      sampleRate?: number;
      /** Open it immediately (default true — you asked for it to work in it). */
      activate?: boolean;
    }
  | {
      /**
       * Delete a timeline and everything that belongs to it (its tracks, their
       * clips, those clips' effects, animations and markers, its caption
       * tracks and its transitions).
       *
       * REFUSES when the sequence is nested somewhere else — deleting it would
       * silently blank a clip in another timeline, and cascading instead would
       * mean one op could quietly destroy work in a sequence the caller never
       * named. The error lists the clips that hold it.
       */
      op: 'delete_sequence';
      opId?: string;
      sequence: string;
    }
  | {
      op: 'set_sequence_props';
      opId?: string;
      sequence: string;
      name?: string;
      width?: number;
      height?: number;
      fps?: RationalTime;
      sampleRate?: number;
      /**
       * Colour. STORED FAITHFULLY AND NOT YET HONOURED by the ffmpeg lane —
       * `colorDeviations()` reports exactly which of these the renderer is
       * ignoring, and the export carries that list. Accepting them is the
       * point: the `.sangam` rules make the format final from day one, and a
       * project graded in an undeclared space cannot be reinterpreted later
       * without changing how it looks.
       */
      bitDepth?: BitDepth;
      workingSpace?: WorkingSpace;
      outputSpace?: WorkingSpace;
      linearBlending?: boolean;
      /**
       * Timecode of the sequence's first frame, e.g. `01:00:00:00` — the
       * broadcast convention, which leaves an hour of room for bars, tone and
       * a countdown ahead of the programme. `null` restores 00:00:00:00.
       *
       * REFUSED at this sequence's frame rate, not merely shape-checked: at
       * 29.97 drop frame `00:01:00;00` is a label that does not exist, and
       * accepting it would put every timecode after it one frame out.
       */
      startTimecode?: string | null;
    }
  | {
      /**
       * What a SOURCE is encoded in, and how it stores alpha.
       *
       * `inputSpace` defaults to `unknown` and stays there unless somebody
       * says otherwise: guessing a log curve and being wrong looks far worse
       * than an un-tagged clip. `alphaMode` is why a PNG logo arrives with a
       * black fringe, and stops being optional once track mattes land.
       */
      op: 'set_media_props';
      opId?: string;
      media: string;
      inputSpace?: InputSpace;
      alphaMode?: AlphaMode;
      /**
       * SMPTE source timecode at the file's first frame. Set it when the file
       * carries none and the paperwork does — a conform is a conversation in
       * timecode, and a clip with none cannot join it. `null` clears it.
       */
      startTimecode?: string | null;
    }
  | {
      /**
       * Point a media item at a different file — RELINKING.
       *
       * The answer to "move a drive and every project breaks": the timeline,
       * the grades and the captions are all fine, and only the path is wrong.
       * An EDIT OP rather than a tool of its own, because pointing a project
       * at different footage is a document change and belongs in the same
       * undo history as a trim.
       *
       * Only the PATH moves. Duration, dimensions and frame rate stay as the
       * document has them, so every clip keeps its in-points and nothing
       * ripples; if the new file is shorter, `validateDocument` says so with
       * `clip.source_out_of_bounds` rather than this op guessing. The caller
       * that wants the technical facts refreshed re-probes and sets them.
       */
      op: 'relink_media';
      opId?: string;
      media: string;
      /** The replacement file. Absolute, or relative to the project dir. */
      path: string;
      /**
       * The new file's size, when the caller knows it. Stored so the NEXT
       * relink can tell an exact match from a same-named re-encode.
       */
      sizeBytes?: number;
    }
  | {
      /**
       * Open a different timeline for editing. See SangamDocument.activeSequence
       * for why this is a document change rather than host state.
       */
      op: 'set_active_sequence';
      opId?: string;
      sequence: string;
    }
  | {
      /**
       * Place a NEST: a clip that plays another sequence of this project,
       * composited down. Mints (or reuses) the nest media item, then places a
       * clip the length of the inner sequence unless told otherwise.
       *
       * Cycles and depth are refused here, before anything is written — see
       * assertNestPlaceable.
       */
      op: 'add_nested_clip';
      opId?: string;
      track: string;
      /** The sequence to nest (id or name). */
      sequence: string;
      start: RationalTime;
      /** Offset into the inner timeline; defaults to 0. */
      in?: RationalTime;
      /** Defaults to the inner sequence's current duration. */
      dur?: RationalTime;
    }
  | {
      /**
       * Three-point OVERWRITE: the source replaces whatever occupies the
       * target range on that track. Nothing ripples — clips outside the range
       * do not move; clips inside it are trimmed, split or removed.
       */
      op: 'overwrite_edit';
      opId?: string;
      track: string;
      media: string;
      in?: RationalTime;
      dur?: RationalTime;
      /** Split an A/V source into a linked pair; see add_clip.linkAudio. */
      linkAudio?: boolean;
      audioTrack?: string;
    };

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
  const track = findTrack(doc, id);
  if (!track) fail('ref.missing_track', `/tracks/${id}`, `track ${id} does not exist`);
  return track;
}

/**
 * The sequence an op is addressing. Almost no op needs this: track and clip
 * ids are unique across the whole document, so the sequence is DERIVED from
 * the id the op already carries. Only ops that create a track, or that address
 * the timeline itself (markers, marks, captions), take an explicit reference —
 * and they default to the active sequence.
 */
function getSequence(doc: SangamDocument, ref?: string): Sequence {
  if (ref === undefined) {
    const active = doc.sequences[doc.activeSequence];
    if (!active) {
      fail(
        'ref.missing_sequence',
        '/activeSequence',
        `activeSequence ${doc.activeSequence} does not exist`,
      );
    }
    return active;
  }
  const found = resolveSequenceRef(doc, ref);
  if (!found) {
    const known = allSequences(doc)
      .map((s) => `${s.id} (${s.name})`)
      .join(', ');
    fail(
      'ref.missing_sequence',
      `/sequences/${ref}`,
      `no sequence "${ref}" in this project — sequences are: ${known}`,
    );
  }
  return found;
}

/** The sequence a track lives in. A track always has one in a valid document. */
function sequenceOf(doc: SangamDocument, track: Track): Sequence {
  const seq = sequenceOfTrack(doc, track.id);
  if (!seq) {
    fail('ref.missing_sequence', `/tracks/${track.id}`, `track ${track.id} is in no sequence`);
  }
  return seq;
}

function getClip(doc: SangamDocument, id: string): Clip {
  const clip = doc.clips[id];
  if (!clip) fail('ref.missing_clip', `/clips/${id}`, `clip ${id} does not exist`);
  return clip;
}

function clipEnd(clip: Clip): RationalTime {
  return add(clip.start, clip.dur);
}

/**
 * A locked track rejects every op that would change its clips (Doc 01 §4.12).
 * This is the single gate — every mutating op routes through it so "locked"
 * cannot mean one thing for a drag and another for Claude.
 */
function assertUnlocked(track: Track): void {
  if (track.locked) fail('track.locked', `/tracks/${track.id}`, `track ${track.id} is locked`);
  // A SUBMIX carries no clips. Every op that places one calls through here, so
  // this is the single gate — the alternative is remembering to check at ten
  // insertion sites, which is how a bus quietly grows a clip nobody can see in
  // the mixer.
  if (track.bus === true) {
    fail(
      'track.bus_no_clips',
      `/tracks/${track.id}`,
      `${track.name} is a submix: it takes routed audio, not clips`,
    );
  }
}

function assertClipUnlocked(doc: SangamDocument, clip: Clip): void {
  assertUnlocked(getTrack(doc, clip.track));
}

/** The clip whose fx list carries this effect, if any (effects are addressed by id). */
function clipCarryingEffect(doc: SangamDocument, effectId: string): Clip | undefined {
  return Object.values(doc.clips).find((c) => (c.fx as string[]).includes(effectId));
}

/** Lock check for an op addressed by effect id rather than by clip. */
function assertEffectUnlocked(doc: SangamDocument, effectId: string): void {
  const clip = clipCarryingEffect(doc, effectId);
  if (clip) assertClipUnlocked(doc, clip);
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

/**
 * Cut the clip that straddles `at` on this track, so the two halves can move
 * independently when the ripple opens a gap there.
 */
function splitStraddling(
  doc: SangamDocument,
  track: Track,
  at: RationalTime,
  result: OpResult,
  linkRemap: Map<string, LinkId>,
): void {
  for (const clip of trackClipsSorted(doc, track)) {
    if (!(lt(clip.start, at) && lt(at, clipEnd(clip)))) continue;
    const headDur = sub(at, clip.start);
    const id = newClipId();
    const tail: Clip = {
      ...structuredClone(clip),
      id,
      in: add(clip.in, mul(headDur, clip.speed)),
      dur: sub(clip.dur, headDur),
      start: at,
      fx: [...clip.fx],
    };
    const link = tailLink(clip, linkRemap);
    if (link === undefined) delete tail.link;
    else tail.link = link;
    doc.clips[id] = tail;
    clip.dur = headDur;
    track.clips.push(id);
    result.created.push(id);
    // Clip markers past the cut belong to the footage that is now the tail.
    for (const marker of clipMarkersOf(doc, clip.id)) {
      if (!lt(marker.time, headDur)) {
        marker.clip = id;
        marker.time = sub(marker.time, headDur);
      }
    }
    break;
  }
  resortTrack(doc, track);
}

/**
 * Empty the range [start, end) on this track: a clip inside it goes, one
 * overlapping an edge is trimmed (the tail side keeps source sync), one
 * spanning the whole range is split in two with the middle gone. Nothing
 * moves — this is what `overwrite_edit` consumes, and what a ripple has to
 * take out of a targeted track before it closes the gap.
 */
function consumeRange(
  doc: SangamDocument,
  track: Track,
  start: RationalTime,
  end: RationalTime,
  result: OpResult,
  linkRemap: Map<string, LinkId>,
): void {
  for (const clip of trackClipsSorted(doc, track)) {
    const cEnd = clipEnd(clip);
    if (lte(cEnd, start) || lte(end, clip.start)) continue;
    const keepsHead = lt(clip.start, start);
    const keepsTail = lt(end, cEnd);
    if (keepsHead && keepsTail) {
      // The range bites a hole out of the middle: head keeps the clip id,
      // the tail becomes a new clip on the far side.
      const id = newClipId();
      const tail: Clip = {
        ...structuredClone(clip),
        id,
        in: add(clip.in, mul(sub(end, clip.start), clip.speed)),
        dur: sub(cEnd, end),
        start: end,
        fx: [...clip.fx],
      };
      const link = tailLink(clip, linkRemap);
      if (link === undefined) delete tail.link;
      else tail.link = link;
      doc.clips[id] = tail;
      track.clips.push(id);
      result.created.push(id);
      clip.dur = sub(start, clip.start);
    } else if (keepsHead) {
      clip.dur = sub(start, clip.start);
    } else if (keepsTail) {
      const lost = sub(end, clip.start);
      clip.in = add(clip.in, mul(lost, clip.speed));
      clip.dur = sub(cEnd, end);
      clip.start = end;
      shiftClipMarkers(doc, clip.id, { num: -lost.num, den: lost.den }, result);
    } else {
      track.clips = track.clips.filter((cid) => cid !== clip.id);
      delete doc.clips[clip.id];
      result.warnings.push(`overwrote clip ${clip.id}`);
    }
  }
  resortTrack(doc, track);
}

/**
 * Ripple the primary track, then carry every TARGETED track along with it —
 * the interlock that keeps a multi-track sequence in sync.
 *
 * `at` is the ripple point on the primary track and `delta` the time it
 * gained or lost. A POSITIVE delta opens a gap at `at`, so a targeted track
 * is cut there and everything after slides right. A NEGATIVE delta means the
 * primary gave up the range [at+delta, at); a targeted track has to give up
 * the SAME range — merely sliding it left would stack its clips on top of
 * each other, which is not a sync fix, it is a corruption.
 *
 * A targeted track that is LOCKED stays put and says so: refusing the whole
 * edit would make a ripple impossible whenever any targeted track is locked,
 * and moving it anyway would make the lock a lie.
 */
function rippleTracks(
  doc: SangamDocument,
  primary: Track,
  at: RationalTime,
  delta: RationalTime,
  result: OpResult,
): void {
  rippleShift(doc, primary, at, delta);
  const linkRemap = new Map<string, LinkId>();
  // Targeting is a within-sequence interlock: a ripple in the Short must never
  // move anything in the master, however the master's tracks are toggled.
  const lanes = sequenceOf(doc, primary).tracks;
  for (const lane of lanes.filter((t) => t.id !== primary.id && t.targeted === true)) {
    if (lane.locked) {
      result.warnings.push(
        `track ${lane.name} is targeted but locked — it did not ripple and is now out of sync`,
      );
      continue;
    }
    if (delta.num > 0) splitStraddling(doc, lane, at, result, linkRemap);
    else if (delta.num < 0) consumeRange(doc, lane, add(at, delta), at, result, linkRemap);
    rippleShift(doc, lane, at, delta);
    resortTrack(doc, lane);
  }
}

/**
 * Splitting a linked clip must not leave head and tail in ONE group — moving
 * the head would then drag the tail. The heads keep the original group and
 * the tails of that group share a NEW one, so a V/A pair cut in half stays two
 * pairs. A tail left alone in its new group is swept back to unlinked at the
 * end of the batch.
 */
function tailLink(clip: Clip, remap: Map<string, LinkId>): LinkId | undefined {
  if (clip.link === undefined) return undefined;
  let next = remap.get(clip.link);
  if (next === undefined) {
    next = newLinkId();
    remap.set(clip.link, next);
  }
  return next;
}

/** The other clips sharing this clip's link group (empty when it is unlinked). */
function linkedPartners(doc: SangamDocument, clip: Clip): Clip[] {
  if (clip.link === undefined) return [];
  return Object.values(doc.clips).filter((c) => c.id !== clip.id && c.link === clip.link);
}

/** Clip markers belong to a clip; their times are clip-relative. */
function clipMarkersOf(doc: SangamDocument, clipId: string) {
  return Object.values(doc.markers ?? {}).filter((m) => m.clip === clipId);
}

/**
 * Slide a clip's markers by `delta` clip-relative seconds — what a head trim
 * or a slip does to the footage under them, so a note stays on the frame it
 * describes. Markers pushed before the clip start are dropped with a warning
 * (their footage is no longer in the cut).
 *
 * Keyframe animations deliberately do NOT do this: an animation is a motion
 * the layer performs, anchored to the layer's own start, while a marker is a
 * note about the FOOTAGE. Same storage rule, different anchor.
 */
function shiftClipMarkers(doc: SangamDocument, clipId: string, delta: RationalTime, result: OpResult): void {
  let dropped = 0;
  for (const marker of clipMarkersOf(doc, clipId)) {
    const next = add(marker.time, delta);
    if (next.num < 0) {
      delete doc.markers![marker.id];
      dropped++;
      continue;
    }
    marker.time = next;
  }
  if (dropped > 0) {
    result.warnings.push(`${dropped} clip marker(s) dropped: their footage is no longer in the clip`);
  }
}

function resortTrack(doc: SangamDocument, track: Track): void {
  track.clips = trackClipsSorted(doc, track).map((c) => c.id);
}

/**
 * Media kinds that have no file behind them. Shared by relink (nothing to
 * point at) and by the offline check (nothing to lose).
 */
const VIRTUAL_MEDIA_KINDS = new Set(['adjustment', 'text', 'shape', 'solid', 'sequence']);

/**
 * The document's singleton virtual media for a source-less layer kind
 * ('adjustment', 'text', 'shape'), minted on first use. One entry serves every
 * layer of that kind — the per-layer content lives in the clip's effects.
 */
function ensureVirtualMedia(
  doc: SangamDocument,
  kind: 'adjustment' | 'text' | 'shape' | 'solid',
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

/** Media kind → the only track kind it can be edited onto. */
function laneKindForMedia(kind: string): 'video' | 'audio' {
  return kind === 'audio' ? 'audio' : 'video';
}

/** A new lane at the bottom of its kind's stack (video tracks precede audio). */
function createTrack(seq: Sequence, kind: 'video' | 'audio', name?: string): Track {
  const id = newTrackId();
  const count = seq.tracks.filter((t) => t.kind === kind).length + 1;
  const track: Track = {
    id,
    kind,
    name: name ?? (kind === 'video' ? `V${count}` : `A${count}`),
    clips: [],
    muted: false,
    locked: false,
  };
  if (kind === 'video') {
    // Video tracks stack bottom-up before all audio tracks.
    const firstAudio = seq.tracks.findIndex((t) => t.kind === 'audio');
    if (firstAudio === -1) seq.tracks.push(track);
    else seq.tracks.splice(firstAudio, 0, track);
  } else {
    seq.tracks.push(track);
  }
  return track;
}

/** Non-throwing form of assertNoOverlap, for choosing a lane rather than rejecting one. */
function hasRoom(doc: SangamDocument, track: Track, start: RationalTime, dur: RationalTime): boolean {
  const end = add(start, dur);
  return !trackClipsSorted(doc, track).some((other) => lt(start, clipEnd(other)) && lt(other.start, end));
}

/**
 * Split an A/V source across two tracks: the picture clip stays where it was
 * placed, its sound becomes a second clip on an audio track, and the two are
 * LINKED so every later move, trim, split and delete keeps them together
 * (Doc 01 §4.12). This is what "a file with both streams arrives as a pair"
 * means, and it is the thing that finally calls the link ops for you.
 *
 * WHY IT IS OPT-IN (`linkAudio: true`) rather than what every add_clip does:
 *
 *  1. It touches a track the op never named. It can CREATE one, and — with an
 *     explicit `audioTrack` — it can fail for a reason (locked, occupied) that
 *     has nothing to do with the placement the caller asked for. A transactional
 *     batch that fails because some other lane was busy is a worse default than
 *     an opt-in that says "and put the sound on A1 too".
 *  2. It is not a bug fix, it is a different edit. Turning it on by default
 *     would silently change what `add_clip` has always meant for every existing
 *     project, template, script and test — including ones written by people who
 *     deliberately want one clip carrying both streams (which still plays its
 *     sound: nothing is lost by not splitting, only editability is).
 *  3. It composes the other way round for free: two clips can always be joined
 *     afterwards with `link_clips`. There is no undo for a default that fires.
 *
 * Every reason it declines is REPORTED in the op's warnings — a source with no
 * audio, an audio source (nothing to split), and a nest (it carries its own
 * mix; placing it twice would play the inner timeline's sound twice).
 */
function placeLinkedAudio(
  doc: SangamDocument,
  picture: Clip,
  media: MediaItem,
  ref: string | undefined,
  result: OpResult,
): void {
  if (media.kind === 'audio') {
    result.warnings.push(`${media.id} is audio already — nothing to split off`);
    return;
  }
  if (media.kind === 'sequence') {
    result.warnings.push(
      `${media.id} is a nest and carries its own mix — placing it twice would play its audio twice`,
    );
    return;
  }
  if (!media.hasAudio) {
    result.warnings.push(`${media.id} has no audio stream — placed the picture only`);
    return;
  }

  const seq = sequenceOf(doc, getTrack(doc, picture.track));
  let track: Track;
  if (ref !== undefined) {
    // The caller named the lane, so a problem with it is an error, not a
    // silent relocation: they asked for the sound to land THERE.
    track = getTrack(doc, ref);
    if (track.kind !== 'audio') {
      fail('edit.kind_mismatch', `/tracks/${track.id}`, `${track.id} is not an audio track`);
    }
    if (sequenceOf(doc, track).id !== seq.id) {
      fail(
        'av.cross_sequence',
        `/tracks/${track.id}`,
        `audio track ${track.id} is in a different sequence from ${picture.track}`,
      );
    }
    assertUnlocked(track);
    assertNoOverlap(doc, track, picture.start, picture.dur);
  } else {
    const found = audioTracks(seq).find((t) => !t.locked && hasRoom(doc, t, picture.start, picture.dur));
    if (found) {
      track = found;
    } else {
      // No usable lane: make one rather than overwriting somebody's music or
      // refusing the whole placement. Premiere drops onto the patched track
      // and overwrites; we never destroy what we were not asked to touch.
      track = createTrack(seq, 'audio');
      result.created.push(track.id);
      result.warnings.push(`added audio track ${track.name} for the linked sound`);
    }
  }

  const id = newClipId();
  const group = newLinkId();
  doc.clips[id] = {
    id,
    track: track.id,
    media: media.id,
    in: picture.in,
    dur: picture.dur,
    start: picture.start,
    fx: [],
    speed: picture.speed,
    volume: picture.volume,
    // The halves read one stream each, so the take is mixed exactly once —
    // see Clip.streams in formats/src/types.ts.
    streams: 'audio',
    link: group,
  };
  picture.streams = 'video';
  picture.link = group;
  track.clips.push(id);
  resortTrack(doc, track);
  result.created.push(id);
}

/**
 * Refuse a nest that would make the graph illegal — AT THE OP, before anything
 * is written, with a coded error naming the chain. Detecting this at render
 * time instead means the symptom is a stack overflow (or, worse, an export
 * that runs until the disk fills), which tells the person nothing about what
 * they did.
 *
 * Two rules, both checked here and re-checked by the document validator (a
 * document can also arrive from a file, a snapshot or a template):
 *  - no cycles: the host sequence must not be reachable from the nested one;
 *  - bounded depth: height above the host plus depth below the nest must stay
 *    within MAX_NEST_DEPTH (see formats/src/sequences.ts for why 4).
 */
function assertNestPlaceable(doc: SangamDocument, track: Track, media: MediaItem): void {
  const child = nestedSequenceOfMedia(media);
  if (child === undefined) return;
  const host = sequenceOf(doc, track);

  const loop = nestingPath(doc, child, host.id);
  if (loop) {
    fail(
      'sequence.cycle',
      `/sequences/${host.id}`,
      `nesting ${child} inside ${host.id} would make a loop: ${[host.id, ...loop].join(' → ')}`,
    );
  }

  const depth = nestHeightAbove(doc, host.id) + nestDepthBelow(doc, child);
  if (depth > MAX_NEST_DEPTH) {
    fail(
      'sequence.too_deep',
      `/sequences/${host.id}`,
      `nesting ${child} inside ${host.id} would be ${depth} levels deep; the limit is ` +
        `${MAX_NEST_DEPTH} (every level is a full extra render on the ffmpeg path)`,
    );
  }
}

/**
 * How long this source really is, for choosing a default clip length.
 *
 * For a nest that is the inner sequence's CURRENT duration, computed on
 * demand — `media.dur` stays the nominal 24h so the outer document never has
 * to be re-validated when somebody edits the inner timeline. A nest clip may
 * still be trimmed longer than this on purpose; past the inner end it reads
 * black and silence, exactly like a title stretched past its own content.
 */
function naturalDuration(doc: SangamDocument, media: MediaItem): RationalTime {
  const nested = nestedSequenceOfMedia(media);
  if (nested === undefined) return media.dur;
  const seq = doc.sequences[nested];
  return seq ? sequenceDuration(doc, seq) : media.dur;
}

/** The nest media item for a sequence, minted on first use (one per sequence). */
function ensureNestMedia(doc: SangamDocument, seqId: string, result: OpResult): MediaItem {
  const existing = Object.values(doc.media).find(
    (m) => m.kind === 'sequence' && m.sequence === seqId,
  );
  if (existing) return existing;
  const id = newMediaId();
  const media: MediaItem = {
    id,
    // Placeholder: nothing parses it. The reference lives in `sequence`.
    path: 'sequence',
    kind: 'sequence',
    // Nominal, like every other virtual kind — see MediaItem.sequence for why
    // the inner sequence's real length is deliberately NOT stored here.
    dur: { num: 86400, den: 1 },
    hasAudio: true,
    sequence: seqId as SequenceId,
  };
  doc.media[id] = media;
  result.created.push(id);
  return media;
}

/**
 * Three-point editing (Doc 01 §4.12). The three points are the source
 * in-point, the sequence in-mark and the sequence out-mark; the fourth
 * (source out) is derived. `insert` ripples the target track right and splits
 * whatever straddles the insert point; `overwrite` leaves the track's timing
 * alone and consumes what sits under the target range.
 */
function threePointEdit(
  doc: SangamDocument,
  op: {
    track: string;
    media: string;
    in?: RationalTime;
    dur?: RationalTime;
    linkAudio?: boolean;
    audioTrack?: string;
  },
  mode: 'insert' | 'overwrite',
  result: OpResult,
): void {
  const track = getTrack(doc, op.track);
  assertUnlocked(track);
  const media = doc.media[op.media];
  if (!media) fail('ref.missing_media', `/media/${op.media}`, `media ${op.media} does not exist`);
  if (track.kind !== laneKindForMedia(media.kind)) {
    fail(
      'edit.kind_mismatch',
      `/tracks/${track.id}`,
      `${media.kind} media cannot be edited onto ${track.kind} track ${track.id}`,
    );
  }
  assertNestPlaceable(doc, track, media);

  // Marks belong to the sequence the destination track lives in — a three-point
  // edit into the Short reads the Short's marks, never the master's.
  const editSeq = sequenceOf(doc, track);
  const marks = editSeq.marks;
  if (marks?.in === undefined) {
    fail(
      'edit.no_marks',
      `/sequences/${editSeq.id}/marks`,
      `three-point editing needs a sequence in-mark — set one with set_marks first`,
    );
  }
  const start = marks.in;
  const inPoint = op.in ?? ZERO;
  let dur: RationalTime;
  if (op.dur !== undefined) dur = op.dur;
  else if (marks.out !== undefined) dur = sub(marks.out, start);
  else dur = media.kind === 'image' ? { num: 5, den: 1 } : sub(naturalDuration(doc, media), inPoint);
  if (dur.num <= 0) {
    fail('edit.bad_range', '/marks', `the target range is empty (out mark must be after the in mark)`);
  }
  if (media.kind !== 'image' && !lte(add(inPoint, dur), media.dur)) {
    fail(
      'edit.past_media_end',
      `/media/${media.id}`,
      `source range ${toSeconds(inPoint).toFixed(3)}s + ${toSeconds(dur).toFixed(3)}s runs past ` +
        `media ${media.id} (${toSeconds(media.dur).toFixed(3)}s)`,
    );
  }
  const end = add(start, dur);

  const linkRemap = new Map<string, LinkId>();
  if (mode === 'insert') {
    // The destination track is cut at the insert point and everything after
    // it slides right; rippleTracks carries every TARGETED track along the
    // same way, which is the whole point of an insert on a stacked sequence —
    // picture, dialogue and music stay in sync through it.
    splitStraddling(doc, track, start, result, linkRemap);
    rippleTracks(doc, track, start, dur, result);
  } else {
    // Overwrite changes no timing, so nothing ripples and nothing else moves:
    // it consumes exactly what sits under the target range on this track.
    consumeRange(doc, track, start, end, result, linkRemap);
  }

  const id = newClipId();
  doc.clips[id] = {
    id,
    track: track.id,
    media: media.id,
    in: inPoint,
    dur,
    start,
    fx: [],
    speed: { num: 1, den: 1 },
    volume: 1,
  };
  track.clips.push(id);
  resortTrack(doc, track);
  result.created.push(id);
  // An insert has already rippled every targeted track, so the audio lane the
  // pair lands on has the room the ripple opened. An overwrite consumed only
  // the destination track's range, so the sound goes to a lane that is free —
  // it never overwrites a second track the caller did not name.
  if (op.linkAudio === true) placeLinkedAudio(doc, doc.clips[id]!, media, op.audioTrack, result);
}

/**
 * The marker sitting exactly at `time` in the same scope, if any (one marker
 * per instant). Scope is the clip for a clip marker and the sequence
 * otherwise: 3.0s on two different clips is two different instants.
 */
function markerAt(
  doc: SangamDocument,
  time: RationalTime,
  clip?: string,
  sequence?: string,
  exceptId?: string,
) {
  return Object.values(doc.markers ?? {}).find(
    (m) =>
      m.id !== exceptId &&
      m.clip === clip &&
      (clip !== undefined || m.sequence === sequence) &&
      cmp(m.time, time) === 0,
  );
}

function assertMarkerColor(color: string, path: string): asserts color is MarkerColor {
  if (!(MARKER_COLORS as readonly string[]).includes(color)) {
    fail('marker.bad_color', path, `unknown marker colour "${color}" — one of ${MARKER_COLORS.join(', ')}`);
  }
}

/** Seconds → a rational at millisecond resolution (the document's convention). */
function fromSecondsExact(seconds: number): RationalTime {
  return { num: Math.max(0, Math.round(seconds * 1000)), den: 1000 };
}

/**
 * Run one op as a consequence of another (a linked partner following its
 * clip), folding what it created and warned about into the caller's result.
 * The follower always carries `unlinked: true`, which is what stops a group
 * from chasing its own tail.
 */
function applyLinked(doc: SangamDocument, op: EditOp, result: OpResult): void {
  const inner = applyOne(doc, op);
  result.created.push(...inner.created);
  result.warnings.push(...inner.warnings);
}

function applyOne(doc: SangamDocument, op: EditOp): OpResult {
  const result: OpResult = { op: op.op, created: [], warnings: [] };
  if (op.opId !== undefined) result.opId = op.opId;

  switch (op.op) {
    case 'create_sequence': {
      const from = getSequence(doc);
      const id = newSequenceId();
      const name = op.name.trim();
      if (name === '') fail('sequence.bad_name', '/sequences', 'a sequence needs a name');
      if (allSequences(doc).some((s) => s.name.toLowerCase() === name.toLowerCase())) {
        // Names are the reference an agent will actually use (like templates),
        // so two sequences called "Short" would make that reference ambiguous.
        fail('sequence.duplicate_name', '/sequences', `a sequence called "${name}" already exists`);
      }
      doc.sequences[id] = {
        id,
        name,
        settings: {
          width: op.width ?? from.settings.width,
          height: op.height ?? from.settings.height,
          fps: op.fps ?? from.settings.fps,
          sampleRate: op.sampleRate ?? from.settings.sampleRate,
        },
        tracks: [],
        captionTracks: [],
      };
      if (op.activate !== false) doc.activeSequence = id;
      result.created.push(id);
      return result;
    }

    case 'set_active_sequence': {
      doc.activeSequence = getSequence(doc, op.sequence).id;
      return result;
    }

    case 'relink_media': {
      const media = doc.media[op.media];
      if (!media) fail('media.unknown', `/media/${op.media}`, `unknown media ${op.media}`);
      if (typeof op.path !== 'string' || op.path.trim() === '') {
        fail('media.bad_path', `/media/${op.media}`, 'relink needs a non-empty path');
      }
      // A virtual layer has no file to lose and no file to point at. Relinking
      // one would write a path nothing reads and quietly break the invariant
      // that `kind === 'text'` implies `path === 'text'`.
      if (VIRTUAL_MEDIA_KINDS.has(media!.kind)) {
        fail(
          'media.virtual',
          `/media/${op.media}`,
          `${media!.kind} media has no file to relink — it is generated, not imported`,
        );
      }
      media!.path = op.path;
      if (op.sizeBytes !== undefined) media!.sizeBytes = op.sizeBytes;
      return result;
    }
    case 'set_param_link': {
      const effect = doc.effects[op.effect];
      if (!effect) fail('effect.unknown', `/effects/${op.effect}`, `unknown effect ${op.effect}`);
      if (typeof op.param !== 'string' || op.param.trim() === '') {
        fail('link.bad_param', `/effects/${op.effect}`, 'a link needs a param name');
      }
      // A control is the SOURCE of a rig, never a target. Refusing here is what
      // keeps the graph one level deep and cycles unreachable — the class of
      // bug a rigging feature usually ships with.
      if (isControlEffect(effect!.type)) {
        fail(
          'link.control_target',
          `/effects/${op.effect}`,
          `${effect!.type} is a control — controls drive params, they are not driven`,
        );
      }
      const links = (effect!.links ?? []).filter((l) => l.param !== op.param);
      if (op.from === null) {
        if (links.length === 0) delete effect!.links;
        else effect!.links = links;
        return result;
      }
      const control = doc.effects[op.from];
      if (!control) {
        fail('link.unknown_control', `/effects/${op.effect}`, `no effect ${op.from} to link from`);
      }
      if (!isControlEffect(control!.type)) {
        fail(
          'link.not_a_control',
          `/effects/${op.effect}`,
          `${op.from} is ${control!.type}; a link's source must be one of ${CONTROL_EFFECT_TYPES.join(', ')}`,
        );
      }
      for (const n of [op.scale, op.offset]) {
        if (n !== undefined && !Number.isFinite(n)) {
          fail('link.bad_number', `/effects/${op.effect}`, 'scale and offset must be finite numbers');
        }
      }
      effect!.links = [
        ...links,
        {
          param: op.param,
          effect: op.from,
          ...(op.source !== undefined ? { source: op.source } : {}),
          ...(op.scale !== undefined ? { scale: op.scale } : {}),
          ...(op.offset !== undefined ? { offset: op.offset } : {}),
        },
      ];
      return result;
    }
    case 'set_media_props': {
      const media = doc.media[op.media];
      if (!media) fail('media.unknown', `/media/${op.media}`, `unknown media ${op.media}`);
      if (op.inputSpace !== undefined) {
        if (!(INPUT_SPACES as readonly string[]).includes(op.inputSpace)) {
          fail('color.bad_input_space', `/media/${op.media}`, `inputSpace must be one of ${INPUT_SPACES.join(', ')}`);
        }
        media!.inputSpace = op.inputSpace;
      }
      if (op.alphaMode !== undefined) {
        if (!(ALPHA_MODES as readonly string[]).includes(op.alphaMode)) {
          fail('color.bad_alpha_mode', `/media/${op.media}`, `alphaMode must be one of ${ALPHA_MODES.join(', ')}`);
        }
        media!.alphaMode = op.alphaMode;
      }
      if (op.startTimecode !== undefined) {
        if (op.startTimecode === null) delete media!.startTimecode;
        else {
          // Shape only. Whether the LABEL exists at this rate (drop frame
          // skips two per minute) is a question for the sequence's rate, which
          // a media item does not have — `timecodeToFrames` answers it where
          // the rate is known, and refuses there.
          if (!isTimecode(op.startTimecode)) {
            fail(
              'timecode.malformed',
              `/media/${op.media}`,
              `"${op.startTimecode}" is not a timecode — expected HH:MM:SS:FF (or ;FF for drop frame)`,
            );
          }
          media!.startTimecode = op.startTimecode.trim();
        }
      }
      return result;
    }

    case 'set_sequence_props': {
      const seq = getSequence(doc, op.sequence);
      if (op.name !== undefined) {
        const name = op.name.trim();
        if (name === '') fail('sequence.bad_name', `/sequences/${seq.id}`, 'a sequence needs a name');
        if (
          allSequences(doc).some((s) => s.id !== seq.id && s.name.toLowerCase() === name.toLowerCase())
        ) {
          fail(
            'sequence.duplicate_name',
            `/sequences/${seq.id}`,
            `a sequence called "${name}" already exists`,
          );
        }
        seq.name = name;
      }
      if (op.width !== undefined) seq.settings.width = op.width;
      if (op.height !== undefined) seq.settings.height = op.height;
      if (op.fps !== undefined) seq.settings.fps = op.fps;
      if (op.sampleRate !== undefined) seq.settings.sampleRate = op.sampleRate;
      if (op.bitDepth !== undefined) {
        if (!(BIT_DEPTHS as readonly number[]).includes(op.bitDepth)) {
          fail('color.bad_bit_depth', `/sequences/${seq.id}`, `bitDepth must be one of ${BIT_DEPTHS.join(', ')}`);
        }
        seq.settings.bitDepth = op.bitDepth;
      }
      for (const key of ['workingSpace', 'outputSpace'] as const) {
        const value = op[key];
        if (value === undefined) continue;
        if (!(WORKING_SPACES as readonly string[]).includes(value)) {
          fail('color.bad_space', `/sequences/${seq.id}`, `${key} must be one of ${WORKING_SPACES.join(', ')}`);
        }
        seq.settings[key] = value;
      }
      if (op.linearBlending !== undefined) seq.settings.linearBlending = op.linearBlending;
      if (op.startTimecode !== undefined) {
        if (op.startTimecode === null) delete seq.settings.startTimecode;
        else {
          const fps = op.fps ?? seq.settings.fps;
          try {
            timecodeToFrames(op.startTimecode, timecodeFormat(fps.num / fps.den));
          } catch (err) {
            fail(
              err instanceof TimecodeError ? err.code : 'timecode.malformed',
              `/sequences/${seq.id}`,
              err instanceof Error ? err.message : String(err),
            );
          }
          seq.settings.startTimecode = op.startTimecode.trim();
        }
      }
      // Setting a frame size IS naming the format, so the first clip must not
      // undo it — the same act as create_project's width/height, just later.
      // Renaming or changing the sample rate is not, and leaves the flag alone.
      if (op.width !== undefined || op.height !== undefined) seq.autoConform = false;
      return result;
    }

    case 'delete_sequence': {
      const seq = getSequence(doc, op.sequence);
      if (Object.keys(doc.sequences).length === 1) {
        fail(
          'sequence.last',
          `/sequences/${seq.id}`,
          `${seq.id} is the only sequence in this project and cannot be deleted`,
        );
      }
      const holders = Object.values(doc.clips).filter(
        (c) => nestedSequenceOfMedia(doc.media[c.media]) === seq.id,
      );
      if (holders.length > 0) {
        fail(
          'sequence.in_use',
          `/sequences/${seq.id}`,
          `${seq.id} is nested by clip(s) ${holders.map((c) => c.id).join(', ')}; ` +
            `remove those first`,
        );
      }

      const trackIds = new Set(seq.tracks.map((t) => t.id as string));
      const clipIds = new Set(seq.tracks.flatMap((t) => t.clips as string[]));
      for (const clipId of clipIds) {
        const clip = doc.clips[clipId];
        if (!clip) continue;
        for (const fxId of clip.fx) {
          for (const anim of Object.values(doc.animations ?? {})) {
            if (anim.effect === fxId) delete doc.animations![anim.id];
          }
          delete doc.effects[fxId];
        }
        delete doc.clips[clipId];
      }
      for (const marker of Object.values(doc.markers ?? {})) {
        const orphaned =
          marker.sequence === seq.id || (marker.clip !== undefined && clipIds.has(marker.clip));
        if (orphaned) delete doc.markers![marker.id];
      }
      for (const tr of Object.values(doc.transitions ?? {})) {
        if (trackIds.has(tr.track)) delete doc.transitions![tr.id];
      }
      // The nest media item is now unreferenced; keeping it would leave a
      // dangling sequence reference the validator rejects.
      for (const media of Object.values(doc.media)) {
        if (media.kind === 'sequence' && media.sequence === seq.id) delete doc.media[media.id];
      }
      delete doc.sequences[seq.id];
      if (doc.activeSequence === seq.id) {
        doc.activeSequence = allSequences(doc)[0]!.id;
        result.warnings.push(`opened ${doc.activeSequence}: the active sequence was deleted`);
      }
      return result;
    }

    case 'add_nested_clip': {
      const track = getTrack(doc, op.track);
      assertUnlocked(track);
      const inner = getSequence(doc, op.sequence);
      if (track.kind !== 'video') {
        fail(
          'edit.kind_mismatch',
          `/tracks/${track.id}`,
          `a nest carries picture and sound and goes on a video track, not ${track.id}`,
        );
      }
      const media = ensureNestMedia(doc, inner.id, result);
      assertNestPlaceable(doc, track, media);
      const inPoint = op.in ?? ZERO;
      const dur = op.dur ?? sub(sequenceDuration(doc, inner), inPoint);
      if (dur.num <= 0) {
        fail(
          'sequence.empty',
          `/sequences/${inner.id}`,
          `sequence ${inner.id} is empty, so there is nothing to nest`,
        );
      }
      assertNoOverlap(doc, track, op.start, dur);
      const id = addVirtualClip(doc, track, media.id, op.start, dur, []);
      doc.clips[id]!.in = inPoint;
      result.created.push(id);
      return result;
    }

    case 'create_multicam': {
      const outerTrack = getTrack(doc, op.track);
      assertUnlocked(outerTrack);
      if (outerTrack.kind !== 'video') {
        fail(
          'edit.kind_mismatch',
          `/tracks/${outerTrack.id}`,
          'a multicam group carries picture and sound and goes on a video track',
        );
      }
      const angleIds = [...op.angles];
      if (angleIds.length < 2) {
        fail('multicam.too_few', '/clips', 'a multicam group needs at least two angles');
      }
      if (new Set(angleIds).size !== angleIds.length) {
        // The same file twice is not two cameras; it is a mistake that would
        // render as an angle that never changes anything.
        fail('multicam.duplicate_angle', '/clips', 'the same media appears twice in the angle list');
      }
      const offsets = op.offsets ?? angleIds.map(() => ZERO);
      if (offsets.length !== angleIds.length) {
        fail(
          'multicam.offset_mismatch',
          '/clips',
          `${angleIds.length} angles but ${offsets.length} offsets — they are positional`,
        );
      }
      const audioAngle = op.audioAngle ?? 0;
      if (!Number.isInteger(audioAngle) || audioAngle < 0 || audioAngle >= angleIds.length) {
        fail(
          'multicam.bad_angle',
          '/clips',
          `audioAngle ${audioAngle} is outside 0..${angleIds.length - 1}`,
        );
      }
      for (const id of angleIds) {
        const media = doc.media[id];
        if (!media) fail('ref.missing_media', `/media/${id}`, `media ${id} does not exist`);
        if (media!.kind === 'sequence') {
          fail('multicam.nested_angle', `/media/${id}`, 'an angle is footage, not another sequence');
        }
      }

      // Rebase so the earliest angle starts at 0. Clamping a negative offset
      // to zero instead would silently destroy the sync that was just found.
      let earliest = offsets[0]!;
      for (const o of offsets) if (cmp(o, earliest) < 0) earliest = o;

      const outer = getSequence(doc);
      const groupId = newSequenceId();
      const baseName = (op.name ?? 'Multicam').trim() || 'Multicam';
      let name = baseName;
      for (let n = 2; allSequences(doc).some((sq) => sq.name.toLowerCase() === name.toLowerCase()); n++) {
        name = `${baseName} ${n}`;
      }
      const group: Sequence = {
        id: groupId,
        name,
        settings: { ...outer.settings },
        tracks: [],
        captionTracks: [],
      };
      doc.sequences[groupId] = group;
      result.created.push(groupId);

      // One VIDEO track per angle (the picture), then one AUDIO track per
      // angle (its sound), all muted but the chosen one. Which angle is heard
      // is therefore an ordinary track mute — visible in the timeline and
      // editable by hand — rather than a second field that could disagree.
      angleIds.forEach((mediaId, i) => {
        const media = doc.media[mediaId]!;
        const at = sub(offsets[i]!, earliest);
        const vTrack = createTrack(group, 'video', `Cam ${i + 1}`);
        const dur = naturalDuration(doc, media);
        const vClip = addVirtualClip(doc, vTrack, mediaId, at, dur, []);
        doc.clips[vClip]!.streams = 'video';
        if (media.hasAudio) {
          const aTrack = createTrack(group, 'audio', `Cam ${i + 1} audio`);
          aTrack.muted = i !== audioAngle;
          const aClip = addVirtualClip(doc, aTrack, mediaId, at, dur, []);
          doc.clips[aClip]!.streams = 'audio';
        }
      });
      if (!angleIds.some((id) => doc.media[id]!.hasAudio)) {
        result.warnings.push(
          'no angle carries audio, so this group is silent and nothing could have been synced by sound',
        );
      }

      const media = ensureNestMedia(doc, groupId, result);
      assertNestPlaceable(doc, outerTrack, media);
      const start = op.start ?? ZERO;
      const groupDur = sequenceDuration(doc, group);
      assertNoOverlap(doc, outerTrack, start, groupDur);
      const clipId = addVirtualClip(doc, outerTrack, media.id, start, groupDur, []);
      doc.clips[clipId]!.multicam = { angle: 0 };
      result.created.push(clipId);
      return result;
    }

    case 'set_multicam_angle': {
      const clip = getClip(doc, op.clip);
      assertClipUnlocked(doc, clip);
      if (clip.multicam === undefined) {
        fail(
          'multicam.not_a_group',
          `/clips/${clip.id}`,
          `${clip.id} is not a multicam clip — create one with create_multicam`,
        );
      }
      const group = nestedSequenceOfClip(doc, clip);
      const angleCount = group === undefined ? 0 : doc.sequences[group]!.tracks.filter((t) => t.kind === 'video').length;
      if (!Number.isInteger(op.angle) || op.angle < 0 || op.angle >= angleCount) {
        fail(
          'multicam.bad_angle',
          `/clips/${clip.id}`,
          `angle ${op.angle} is outside 0..${Math.max(0, angleCount - 1)}`,
        );
      }
      if (op.at === undefined) {
        clip.multicam = { angle: op.angle };
        return result;
      }
      // "Cut to camera 2 HERE" is a razor plus a number. Reusing split_clip
      // rather than reimplementing it keeps linked partners, fx and the
      // in-point arithmetic in one place.
      const before = new Set(Object.keys(doc.clips));
      const split = applyOne(doc, { op: 'split_clip', clip: clip.id, at: op.at });
      result.warnings.push(...split.warnings);
      const tailId = Object.keys(doc.clips).find((id) => !before.has(id));
      const tail = tailId === undefined ? undefined : doc.clips[tailId];
      if (tail === undefined) {
        fail('multicam.split_failed', `/clips/${clip.id}`, 'the cut produced no second half');
      }
      tail!.multicam = { angle: op.angle };
      return result;
    }

    case 'add_track': {
      const seq = getSequence(doc, op.sequence);
      if (op.bus === true && op.kind !== 'audio') {
        fail('track.bus_not_audio', '/tracks', 'only an audio track can be a submix');
      }
      const track = createTrack(seq, op.kind, op.name);
      if (op.bus === true) track.bus = true;
      result.created.push(track.id);
      return result;
    }

    case 'add_clip': {
      const track = getTrack(doc, op.track);
      assertUnlocked(track);
      const media = doc.media[op.media];
      if (!media) fail('ref.missing_media', `/media/${op.media}`, `media ${op.media} does not exist`);
      const inPoint = op.in ?? { num: 0, den: 1 };
      let dur = op.dur;
      if (!dur) {
        dur = media.kind === 'image' ? { num: 5, den: 1 } : sub(naturalDuration(doc, media), inPoint);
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
      assertNestPlaceable(doc, track, media);
      // Auto-conform (Doc 01 §4.12): the FIRST clip in an EMPTY PROJECT sets
      // the sequence format — a horizontal source makes a horizontal sequence.
      //
      // THREE conditions, and only the first is the original v1 rule:
      //  - the project has no clips at all, and
      //  - the target is the sequence the project STARTED with (MAIN_SEQUENCE_ID
      //    — the fixed id `emptyDocument` and the v1 migration both use), and
      //  - that sequence did not have its format CHOSEN (autoConform !== false).
      //
      // The second condition arrived with multi-sequence: every other sequence
      // exists because someone asked for it and NAMED its format ("give me a
      // 9:16 version"), and conforming that to the first clip dropped into it
      // silently undoes the request. Caught by driving the real command API:
      // a 360x640 Short came back 640x360.
      //
      // The third arrived the same way, one layer up. `create_project` accepts
      // width/height, so the MAIN sequence can be named too — and it was being
      // overridden: mcp/scripts/demo-loop.mjs asks for 1080x1920, "a vertical
      // Short", and the saved project.sangam said 1280x720, the size of the
      // 720p source. For a product whose wedge is vertical Hinglish Shorts,
      // that is the single most common first action being ignored.
      //
      // A project that named no format still adopts its first clip, which is
      // what an NLE does and what every existing file keeps doing (the field
      // is absent there, and absent means yes).
      const seq = sequenceOf(doc, track);
      if (
        Object.keys(doc.clips).length === 0 &&
        seq.id === MAIN_SEQUENCE_ID &&
        seq.autoConform !== false &&
        media.width &&
        media.height
      ) {
        const changed =
          seq.settings.width !== media.width || seq.settings.height !== media.height;
        seq.settings.width = media.width;
        seq.settings.height = media.height;
        if (media.fps) seq.settings.fps = media.fps;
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
      // The picture clip is created[0] whatever else this op does, so a batch
      // that reads back "the clip I just added" keeps working.
      if (op.linkAudio === true) placeLinkedAudio(doc, doc.clips[id]!, media, op.audioTrack, result);
      return result;
    }

    case 'move_clip': {
      const clip = getClip(doc, op.clip);
      const fromTrack = getTrack(doc, clip.track);
      const toTrack = op.track ? getTrack(doc, op.track) : fromTrack;
      assertUnlocked(fromTrack);
      assertUnlocked(toTrack);
      if (toTrack.kind !== fromTrack.kind) {
        fail(
          'move.kind_mismatch',
          `/clips/${clip.id}`,
          `cannot move a ${fromTrack.kind} clip to ${toTrack.kind} track ${toTrack.id}`,
        );
      }
      // Moving BETWEEN sequences is refused, not supported. Two reasons, both
      // load-bearing: it is the only way a plain move could create a nesting
      // cycle (drag the nest into the timeline it nests), and the times mean
      // different things on either side — a clip at 12s in a 20s Short is not
      // at 12s in the master it was cut from. Premiere does not do it either;
      // copy-and-paste is the operation people actually want, and that is an
      // add_clip.
      if (sequenceOf(doc, fromTrack).id !== sequenceOf(doc, toTrack).id) {
        fail(
          'move.cross_sequence',
          `/clips/${clip.id}`,
          `cannot move ${clip.id} from sequence ${sequenceOf(doc, fromTrack).id} to ` +
            `${sequenceOf(doc, toTrack).id} — place a new clip there instead`,
        );
      }
      assertNoOverlap(doc, toTrack, op.start, clip.dur, clip.id);
      const moveDelta = sub(op.start, clip.start);
      if (toTrack.id !== fromTrack.id) {
        fromTrack.clips = fromTrack.clips.filter((cid) => cid !== clip.id);
        toTrack.clips.push(clip.id);
        clip.track = toTrack.id;
      }
      clip.start = op.start;
      resortTrack(doc, toTrack);
      if (toTrack.id !== fromTrack.id) resortTrack(doc, fromTrack);
      // Linked partners travel the same distance on their own tracks. They do
      // NOT follow across tracks: the audio of a V/A pair belongs on an audio
      // track, and dragging the picture up to V2 must not drag it there too.
      if (op.unlinked !== true) {
        for (const partner of linkedPartners(doc, clip)) {
          applyLinked(doc, { op: 'move_clip', clip: partner.id, start: add(partner.start, moveDelta), unlinked: true }, result);
        }
      }
      return result;
    }

    case 'trim_clip': {
      const clip = getClip(doc, op.clip);
      const track = getTrack(doc, clip.track);
      assertUnlocked(track);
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
        // The footage slid under the clip; its markers pin frames, not offsets.
        shiftClipMarkers(doc, clip.id, { num: -delta.num, den: delta.den }, result);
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
          rippleTracks(doc, track, oldEnd, delta, result);
        }
        assertNoOverlap(doc, track, clip.start, clip.dur, clip.id);
      }
      resortTrack(doc, track);
      if (op.unlinked !== true) {
        for (const partner of linkedPartners(doc, clip)) {
          // The partner's edge lands on the same INSTANT, not the same delta:
          // a linked pair trimmed to 4.0s is a pair that both end at 4.0s.
          applyLinked(
            doc,
            { op: 'trim_clip', clip: partner.id, edge: op.edge, to: op.to, ripple: false, unlinked: true },
            result,
          );
        }
      }
      return result;
    }

    case 'split_clip': {
      const clip = getClip(doc, op.clip);
      const track = getTrack(doc, clip.track);
      assertUnlocked(track);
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
      const partners = op.unlinked === true ? [] : linkedPartners(doc, clip);
      const id = newClipId();
      const tail: Clip = {
        ...structuredClone(clip),
        id,
        in: add(clip.in, mul(headDur, clip.speed)),
        dur: tailDur,
        start: op.at,
        fx: [...clip.fx],
      };
      // Head and tail must NOT stay in one link group (moving the head would
      // drag the tail); the tails of a group become a group of their own.
      const splitRemap = new Map<string, LinkId>();
      const tailGroup = tailLink(clip, splitRemap);
      if (tailGroup === undefined) delete tail.link;
      else tail.link = tailGroup;
      doc.clips[id] = tail;
      clip.dur = headDur;
      track.clips.push(id);
      resortTrack(doc, track);
      result.created.push(id);
      // A clip marker past the cut belongs to the footage that is now the tail.
      for (const marker of clipMarkersOf(doc, clip.id)) {
        if (!lt(marker.time, headDur)) {
          marker.clip = id;
          marker.time = sub(marker.time, headDur);
        }
      }
      // Cut the partners at the same instant so a V/A pair stays two pairs:
      // the heads keep the original group, every tail joins the new one.
      for (const partner of partners) {
        const inner = applyOne(doc, { op: 'split_clip', clip: partner.id, at: op.at, unlinked: true });
        result.created.push(...inner.created);
        result.warnings.push(...inner.warnings);
        if (tailGroup !== undefined) {
          for (const cid of inner.created) {
            const made = doc.clips[cid];
            if (made) made.link = tailGroup;
          }
        }
      }
      return result;
    }

    case 'delete_clip': {
      const clip = getClip(doc, op.clip);
      const track = getTrack(doc, clip.track);
      assertUnlocked(track);
      const partners = op.unlinked === true ? [] : linkedPartners(doc, clip);
      const gap = clip.dur;
      const from = clipEnd(clip);
      track.clips = track.clips.filter((cid) => cid !== clip.id);
      delete doc.clips[clip.id];
      // A clip marker outlives nothing: its scope just went away.
      for (const marker of clipMarkersOf(doc, clip.id)) delete doc.markers![marker.id];
      if (op.ripple) {
        rippleTracks(doc, track, from, { num: -gap.num, den: gap.den }, result);
      }
      for (const partner of partners) {
        // The ripple already closed the gap on every targeted track, so the
        // partner's own delete must not close it a second time.
        applyLinked(doc, { op: 'delete_clip', clip: partner.id, ripple: false, unlinked: true }, result);
      }
      return result;
    }

    case 'link_clips': {
      if (op.clips.length < 2) {
        fail('link.too_few', '/clips', `link_clips needs at least two clips`);
      }
      const clips = op.clips.map((cid) => getClip(doc, cid));
      for (const clip of clips) assertClipUnlocked(doc, clip);
      // Linking into an existing group keeps that group's id, so a third clip
      // joining a pair does not silently re-key the pair. Two different
      // existing groups merge into the first.
      const existing = clips.map((c) => c.link).filter((l): l is LinkId => l !== undefined);
      const group: LinkId = existing[0] ?? newLinkId();
      const merged = new Set(existing.filter((l) => l !== group));
      for (const clip of Object.values(doc.clips)) {
        if (clip.link !== undefined && merged.has(clip.link)) clip.link = group;
      }
      for (const clip of clips) clip.link = group;
      if (merged.size > 0) {
        result.warnings.push(`merged ${merged.size} existing link group(s) into ${group}`);
      }
      result.created.push(group);
      return result;
    }

    case 'unlink_clips': {
      if (op.clips.length === 0) {
        fail('link.no_clips', '/clips', `unlink_clips needs at least one clip`);
      }
      let released = 0;
      for (const cid of op.clips) {
        const clip = getClip(doc, cid);
        assertClipUnlocked(doc, clip);
        if (clip.link === undefined) continue;
        delete clip.link;
        released++;
      }
      if (released === 0) result.warnings.push(`none of those clips were linked`);
      return result;
    }

    case 'set_clip_props': {
      const clip = getClip(doc, op.clip);
      assertClipUnlocked(doc, clip);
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
      if (op.trackMatte !== undefined) {
        if (op.trackMatte === null) delete clip.trackMatte;
        else {
          const source = doc.clips[op.trackMatte.source];
          if (!source) {
            fail(
              'matte.unknown_source',
              `/clips/${clip.id}`,
              `no clip ${op.trackMatte.source} to take a matte from`,
            );
          }
          if (source!.id === clip.id) {
            // A layer cannot cut itself: the matte is read from the source's
            // rendered result, so this is a cycle of length one.
            fail('matte.self', `/clips/${clip.id}`, `a clip cannot be its own track matte`);
          }
          if (!(TRACK_MATTE_MODES as readonly string[]).includes(op.trackMatte.mode)) {
            fail(
              'matte.bad_mode',
              `/clips/${clip.id}`,
              `mode must be one of ${TRACK_MATTE_MODES.join(', ')}`,
            );
          }
          // Same sequence, because the matte is composited in this timeline's
          // frame. Refused rather than silently ignored: a matte that points
          // somewhere unreachable is a layer that renders uncut, and the user
          // would see a full-frame layer with no idea why.
          const here = findTrack(doc, clip.track);
          const there = findTrack(doc, source!.track);
          if (here === undefined || there === undefined || sequenceOfTrack(doc, here.id) !== sequenceOfTrack(doc, there.id)) {
            fail(
              'matte.other_sequence',
              `/clips/${clip.id}`,
              `the matte source ${source!.id} is in a different sequence`,
            );
          }
          // A chain (A matted by B, B matted by C) is refused for now rather
          // than half-rendered: the frame server composites one matte pass.
          if (source!.trackMatte !== undefined) {
            fail(
              'matte.chained',
              `/clips/${clip.id}`,
              `${source!.id} is itself matted; chained mattes are not supported`,
            );
          }
          clip.trackMatte = { source: source!.id, mode: op.trackMatte.mode };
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
      assertClipUnlocked(doc, clip);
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
      assertEffectUnlocked(doc, op.effect);
      effect.params = op.merge === true ? { ...effect.params, ...op.params } : op.params;
      return result;
    }

    case 'remove_effect': {
      if (!(op.effect in doc.effects)) {
        fail('ref.missing_effect', `/effects/${op.effect}`, `effect ${op.effect} does not exist`);
      }
      assertEffectUnlocked(doc, op.effect);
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
      getSequence(doc, op.sequence).captionTracks.push({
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
      const track = allSequences(doc)
        .flatMap((s) => s.captionTracks)
        .find((t) => t.id === op.captionTrack);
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
      assertClipUnlocked(doc, from);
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
      assertClipUnlocked(doc, clip);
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
      // Slip moves the footage under a stationary clip, so its markers move
      // with the footage (a note about a frame stays on that frame).
      shiftClipMarkers(doc, clip.id, { num: -op.delta.num, den: op.delta.den }, result);
      return result;
    }

    case 'slide_clip': {
      const clip = getClip(doc, op.clip);
      const track = getTrack(doc, clip.track);
      assertUnlocked(track);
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
      assertUnlocked(track);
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
        rippleTracks(doc, track, oldEnd, delta, result);
      }
      resortTrack(doc, track);
      return result;
    }

    case 'add_adjustment_clip': {
      const track = getTrack(doc, op.track);
      assertUnlocked(track);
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
      assertEffectUnlocked(doc, op.effect);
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
      assertEffectUnlocked(doc, doc.animations[op.animation]!.effect);
      delete doc.animations[op.animation];
      return result;
    }

    case 'add_text_clip': {
      const track = getTrack(doc, op.track);
      assertUnlocked(track);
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

    case 'add_solid_clip': {
      const track = getTrack(doc, op.track);
      assertUnlocked(track);
      if (track.kind !== 'video') {
        fail('solid.not_video_track', `/tracks/${track.id}`, `solids live on video tracks`);
      }
      if (op.start.num < 0) fail('clip.bad_start', `/tracks/${track.id}`, `start must be >= 0`);
      const solidDur = op.dur ?? { num: 4, den: 1 };
      if (solidDur.num <= 0) fail('clip.bad_dur', `/tracks/${track.id}`, `dur must be positive`);
      if (op.opacity !== undefined && (op.opacity < 0 || op.opacity > 100)) {
        fail('solid.bad_opacity', `/tracks/${track.id}`, `opacity must be within 0..100`);
      }
      const solidMedia = ensureVirtualMedia(doc, 'solid', result);
      const solidFx = newEffectId();
      // Every param up front, at its default if need be: set_animation refuses
      // a param the effect does not already carry.
      doc.effects[solidFx] = {
        id: solidFx,
        type: 'solid.basic',
        params: {
          color: op.color ?? '0xE5484D',
          opacity: op.opacity ?? 100,
        },
      };
      const solidClip = addVirtualClip(doc, track, solidMedia, op.start, solidDur, [solidFx]);
      result.created.push(solidFx, solidClip);
      return result;
    }

    case 'add_shape_clip': {
      const track = getTrack(doc, op.track);
      assertUnlocked(track);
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
      assertUnlocked(track);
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
      assertUnlocked(getTrack(doc, tr.track));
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
      assertUnlocked(getTrack(doc, doc.transitions[op.transition]!.track));
      delete doc.transitions[op.transition];
      return result;
    }

    case 'set_track_props': {
      // Deliberately NOT gated by assertUnlocked: this is the op that unlocks.
      const track = getTrack(doc, op.track);
      if (op.muted !== undefined) track.muted = op.muted;
      if (op.locked !== undefined) track.locked = op.locked;
      // Solo and targeting are stored as their own flags and never write over
      // mute: un-soloing has to restore exactly the mute state the user set.
      // `false` deletes rather than persisting a default (the fields are
      // additive, so absent must keep meaning "off").
      if (op.solo !== undefined) {
        if (op.solo) track.solo = true;
        else delete track.solo;
      }
      if (op.targeted !== undefined) {
        if (op.targeted) track.targeted = true;
        else delete track.targeted;
      }

      /* --- the mixer ------------------------------------------------- */

      if (op.gainDb !== undefined) {
        if (!Number.isFinite(op.gainDb) || op.gainDb < -96 || op.gainDb > 24) {
          fail(
            'track.bad_gain',
            `/tracks/${track.id}`,
            `track gain is in dB and must be between -96 and +24, got ${op.gainDb}`,
          );
        }
        if (op.gainDb === 0) delete track.gainDb;
        else track.gainDb = op.gainDb;
      }
      if (op.pan !== undefined) {
        if (!Number.isFinite(op.pan) || op.pan < -100 || op.pan > 100) {
          fail('track.bad_pan', `/tracks/${track.id}`, `pan runs -100..100, got ${op.pan}`);
        }
        if (op.pan === 0) delete track.pan;
        else track.pan = op.pan;
      }
      if (op.fx !== undefined) {
        for (const fxId of op.fx) {
          if (!(fxId in doc.effects)) {
            fail('ref.missing_effect', `/tracks/${track.id}`, `effect ${fxId} does not exist`);
          }
        }
        if (op.fx.length === 0) delete track.fx;
        else track.fx = op.fx as NonNullable<Track['fx']>;
      }
      if (op.bus !== undefined) {
        if (op.bus) {
          // A bus is for routing. Letting one hold clips would make "what does
          // this lane contain" two questions instead of one.
          if (track.clips.length > 0) {
            fail(
              'track.bus_has_clips',
              `/tracks/${track.id}`,
              `${track.name} carries ${track.clips.length} clip(s); a submix holds none — ` +
                'move them to another lane first',
            );
          }
          if (track.kind !== 'audio') {
            fail('track.bus_not_audio', `/tracks/${track.id}`, 'only an audio track can be a submix');
          }
          track.bus = true;
        } else {
          const feeders = sequenceOfTrack(doc, track.id)?.tracks.filter((t) => t.output === track.id) ?? [];
          if (feeders.length > 0) {
            fail(
              'track.bus_in_use',
              `/tracks/${track.id}`,
              `${feeders.length} track(s) route into ${track.name}; unroute them first`,
            );
          }
          delete track.bus;
        }
      }
      if (op.output !== undefined) {
        if (op.output === null) {
          delete track.output;
        } else {
          const seq = sequenceOfTrack(doc, track.id);
          const target = seq?.tracks.find((t) => t.id === op.output);
          if (!target) {
            fail(
              'ref.missing_track',
              `/tracks/${track.id}`,
              `no track ${op.output} in this sequence to route into`,
            );
          }
          if (target!.bus !== true) {
            fail(
              'track.output_not_bus',
              `/tracks/${track.id}`,
              `${target!.name} is not a submix — set_track_props { bus: true } on it first`,
            );
          }
          if (target!.id === track.id) {
            fail('track.output_cycle', `/tracks/${track.id}`, 'a track cannot route into itself');
          }
          // Walk the route the assignment WOULD create. Refusing here is what
          // lets the renderer topologically sort with no cycle check of its
          // own — see routeOrder() in engine/src/render/audio-fx.ts.
          const by = new Map<string, Track>(seq!.tracks.map((t) => [t.id as string, t]));
          let hop: string | undefined = target!.id as string;
          for (let i = 0; hop !== undefined && i <= seq!.tracks.length; i++) {
            if (hop === track.id) {
              fail(
                'track.output_cycle',
                `/tracks/${track.id}`,
                `routing ${track.name} into ${target!.name} would make a loop`,
              );
            }
            hop = by.get(hop)?.output;
          }
          track.output = target!.id as NonNullable<Track['output']>;
        }
      }
      return result;
    }

    case 'add_marker': {
      if (op.time.num < 0) fail('marker.bad_time', '/markers', `marker time must be >= 0`);
      const color = op.color ?? 'cyan';
      assertMarkerColor(color, '/markers');
      if (op.dur !== undefined && op.dur.num <= 0) {
        fail('marker.bad_duration', '/markers', `a span marker needs a positive duration`);
      }
      // A clip marker's time is CLIP-RELATIVE, so its scope is that clip.
      if (op.clip !== undefined) getClip(doc, op.clip);
      const markerSeq = op.clip !== undefined ? undefined : getSequence(doc, op.sequence).id;
      const clash = markerAt(doc, op.time, op.clip, markerSeq);
      if (clash) {
        fail(
          'marker.duplicate_time',
          `/markers/${clash.id}`,
          `marker ${clash.id} ("${clash.name}") already sits at ${toSeconds(op.time).toFixed(3)}s` +
            (op.clip !== undefined ? ` on clip ${op.clip}` : ''),
        );
      }
      doc.markers ??= {};
      const id = newMarkerId();
      doc.markers[id] = {
        id,
        time: op.time,
        ...(op.clip !== undefined
          ? { clip: op.clip as `c_${string}` }
          : { sequence: markerSeq as SequenceId }),
        name: op.name ?? `Marker ${Object.keys(doc.markers).length + 1}`,
        color,
        ...(op.dur !== undefined ? { dur: op.dur } : {}),
        ...(op.comment !== undefined ? { comment: op.comment } : {}),
      };
      result.created.push(id);
      return result;
    }

    case 'add_markers': {
      if (op.markers.length === 0) {
        fail('marker.no_markers', '/markers', `add_markers needs at least one marker`);
      }
      const fallbackColor = op.color ?? 'cyan';
      assertMarkerColor(fallbackColor, '/markers');
      doc.markers ??= {};
      const prefix = op.namePrefix ?? 'Marker';
      let skipped = 0;
      if (op.clip !== undefined) getClip(doc, op.clip);
      const bulkSeq = getSequence(doc, op.sequence).id;
      op.markers.forEach((entry, i) => {
        if (entry.time.num < 0) fail('marker.bad_time', '/markers', `marker time must be >= 0`);
        if (entry.dur !== undefined && entry.dur.num <= 0) {
          fail('marker.bad_duration', '/markers', `a span marker needs a positive duration`);
        }
        const scope = entry.clip ?? op.clip;
        if (entry.clip !== undefined) getClip(doc, entry.clip);
        // Re-running a beat pass must not stack a second grid on the first.
        if (markerAt(doc, entry.time, scope, scope === undefined ? bulkSeq : undefined)) {
          skipped++;
          return;
        }
        const color = entry.color ?? fallbackColor;
        assertMarkerColor(color, '/markers');
        const id = newMarkerId();
        doc.markers![id] = {
          id,
          time: entry.time,
          ...(scope !== undefined
            ? { clip: scope as `c_${string}` }
            : { sequence: bulkSeq as SequenceId }),
          name: entry.name ?? `${prefix} ${i + 1}`,
          color,
          ...(entry.dur !== undefined ? { dur: entry.dur } : {}),
          ...(entry.comment !== undefined ? { comment: entry.comment } : {}),
        };
        result.created.push(id);
      });
      if (skipped > 0) {
        result.warnings.push(`${skipped} marker(s) skipped: a marker already sits at that time`);
      }
      return result;
    }

    case 'set_marker': {
      const marker = doc.markers?.[op.marker];
      if (!marker) {
        fail('ref.missing_marker', `/markers/${op.marker}`, `marker ${op.marker} does not exist`);
      }
      if (op.time !== undefined) {
        if (op.time.num < 0) fail('marker.bad_time', `/markers/${marker.id}`, `marker time must be >= 0`);
        const clash = markerAt(doc, op.time, marker.clip, marker.sequence, marker.id);
        if (clash) {
          fail(
            'marker.duplicate_time',
            `/markers/${clash.id}`,
            `marker ${clash.id} ("${clash.name}") already sits at ${toSeconds(op.time).toFixed(3)}s`,
          );
        }
        marker.time = op.time;
      }
      if (op.name !== undefined) marker.name = op.name;
      if (op.color !== undefined) {
        assertMarkerColor(op.color, `/markers/${marker.id}`);
        marker.color = op.color;
      }
      if (op.dur !== undefined) {
        if (op.dur === null) delete marker.dur;
        else {
          if (op.dur.num <= 0) {
            fail('marker.bad_duration', `/markers/${marker.id}`, `a span marker needs a positive duration`);
          }
          marker.dur = op.dur;
        }
      }
      if (op.comment !== undefined) {
        if (op.comment === null) delete marker.comment;
        else marker.comment = op.comment;
      }
      return result;
    }

    case 'remove_marker': {
      if (!doc.markers || !(op.marker in doc.markers)) {
        fail('ref.missing_marker', `/markers/${op.marker}`, `marker ${op.marker} does not exist`);
      }
      delete doc.markers[op.marker];
      return result;
    }

    case 'set_marks': {
      const seq = getSequence(doc, op.sequence);
      const marks = seq.marks ?? {};
      if (op.in !== undefined) {
        if (op.in === null) delete marks.in;
        else {
          if (op.in.num < 0) fail('marks.bad_time', `/sequences/${seq.id}/marks`, `mark in must be >= 0`);
          marks.in = op.in;
        }
      }
      if (op.out !== undefined) {
        if (op.out === null) delete marks.out;
        else {
          if (op.out.num < 0) fail('marks.bad_time', `/sequences/${seq.id}/marks`, `mark out must be >= 0`);
          marks.out = op.out;
        }
      }
      // An empty marks object is noise in the file; drop it.
      if (marks.in === undefined && marks.out === undefined) delete seq.marks;
      else seq.marks = marks;
      return result;
    }

    case 'duck_audio': {
      const clip = getClip(doc, op.clip);
      assertClipUnlocked(doc, clip);
      const media = doc.media[clip.media];
      if (!media) fail('ref.missing_media', `/clips/${clip.id}`, `clip media missing`);
      if (!media.hasAudio) {
        fail(
          'duck.no_audio',
          `/clips/${clip.id}`,
          `clip ${clip.id} plays ${media.kind} media with no audio stream — there is nothing to duck`,
        );
      }
      if (op.speech.length === 0) {
        fail(
          'duck.no_speech',
          `/clips/${clip.id}`,
          `duck_audio needs the dialogue ranges; pass the transcript's words or a silence pass's complement`,
        );
      }
      for (const [key, value] of [
        ['duckDb', op.duckDb],
        ['baseDb', op.baseDb],
        ['attackSeconds', op.attackSeconds],
        ['releaseSeconds', op.releaseSeconds],
        ['leadSeconds', op.leadSeconds],
        ['holdSeconds', op.holdSeconds],
        ['mergeGapSeconds', op.mergeGapSeconds],
      ] as const) {
        if (value !== undefined && !Number.isFinite(value)) {
          fail('duck.bad_params', `/clips/${clip.id}`, `${key} must be a finite number`);
        }
      }
      const baseDb = op.baseDb ?? DUCK_DEFAULTS.baseDb;
      const duckDb = op.duckDb ?? DUCK_DEFAULTS.duckDb;
      for (const [key, db] of [['baseDb', baseDb], ['duckDb', duckDb]] as const) {
        if (db < MIN_GAIN_DB || db > MAX_GAIN_DB) {
          fail('duck.bad_params', `/clips/${clip.id}`, `${key} must be within ${MIN_GAIN_DB}..${MAX_GAIN_DB} dB`);
        }
      }
      if (duckDb > baseDb) {
        result.warnings.push(`duckDb (${duckDb}) is ABOVE baseDb (${baseDb}) — this raises the music under speech`);
      }

      const options: DuckOptions = {};
      if (op.duckDb !== undefined) options.duckDb = op.duckDb;
      if (op.baseDb !== undefined) options.baseDb = op.baseDb;
      if (op.attackSeconds !== undefined) options.attackSeconds = op.attackSeconds;
      if (op.releaseSeconds !== undefined) options.releaseSeconds = op.releaseSeconds;
      if (op.leadSeconds !== undefined) options.leadSeconds = op.leadSeconds;
      if (op.holdSeconds !== undefined) options.holdSeconds = op.holdSeconds;
      if (op.mergeGapSeconds !== undefined) options.mergeGapSeconds = op.mergeGapSeconds;

      const curve = duckCurve({
        speech: op.speech,
        clipStart: clip.start,
        clipDur: clip.dur,
        options,
      });

      // One audio.gain per clip, like the Color workspace's one-effect-per-type
      // slot table: re-running the duck re-dials the same effect instead of
      // stacking gains that multiply.
      let gainFx = clip.fx.map((id) => doc.effects[id]).find((e) => e?.type === 'audio.gain');
      if (gainFx === undefined) {
        const id = newEffectId();
        doc.effects[id] = { id, type: 'audio.gain', params: { gain: baseDb } };
        clip.fx.push(id);
        result.created.push(id);
        gainFx = doc.effects[id]!;
      } else {
        gainFx.params = { ...gainFx.params, gain: baseDb };
      }

      doc.animations ??= {};
      const existingId = Object.values(doc.animations).find(
        (a) => a.effect === gainFx.id && a.param === 'gain',
      )?.id;

      if (curve.keyframes.length === 0) {
        if (existingId !== undefined) delete doc.animations[existingId];
        result.warnings.push(
          `no dialogue overlaps clip ${clip.id}; its gain is flat at ${baseDb} dB`,
        );
        return result;
      }
      const animId = existingId ?? newAnimationId();
      doc.animations[animId] = {
        id: animId,
        effect: gainFx.id,
        param: 'gain',
        keyframes: curve.keyframes,
      };
      if (existingId === undefined) result.created.push(animId);
      result.warnings.push(
        `ducked ${curve.duckCount} phrase group(s) to ${duckDb} dB ` +
          `(attack ${(op.attackSeconds ?? DUCK_DEFAULTS.attackSeconds).toFixed(2)}s, ` +
          `release ${(op.releaseSeconds ?? DUCK_DEFAULTS.releaseSeconds).toFixed(2)}s) — ` +
          `${curve.keyframes.length} editable keyframes`,
      );
      return result;
    }

    case 'instantiate_template': {
      try {
        const applied = applyTemplate(doc, {
          template: op.template,
          at: op.at,
          ...(op.values !== undefined ? { values: op.values } : {}),
          ...(op.tracks !== undefined ? { tracks: op.tracks } : {}),
        });
        result.created.push(...applied.created);
        result.warnings.push(...applied.warnings);
      } catch (err) {
        if (err instanceof TemplateError) throw new OpError(err.issues);
        throw err;
      }
      return result;
    }

    case 'insert_edit': {
      threePointEdit(doc, op, 'insert', result);
      return result;
    }

    case 'overwrite_edit': {
      threePointEdit(doc, op, 'overwrite', result);
      return result;
    }

    case 'remove_caption_track': {
      const owner = allSequences(doc).find((s) =>
        s.captionTracks.some((t) => t.id === op.captionTrack),
      );
      const before = owner?.captionTracks.length ?? 0;
      if (owner) owner.captionTracks = owner.captionTracks.filter((t) => t.id !== op.captionTrack);
      if (!owner || owner.captionTracks.length === before) {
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
    const track = findTrack(draft, tr.track);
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

  // A link group of one is not a link — it is a clip whose partner was
  // deleted, overwritten or split away. Sweeping it here (rather than
  // rejecting the batch) is the same call the transition sweep makes: an
  // ordinary edit must stay possible on linked clips.
  const groupSizes = new Map<string, number>();
  for (const clip of Object.values(draft.clips)) {
    if (clip.link !== undefined) groupSizes.set(clip.link, (groupSizes.get(clip.link) ?? 0) + 1);
  }
  for (const clip of Object.values(draft.clips)) {
    if (clip.link !== undefined && groupSizes.get(clip.link) === 1) delete clip.link;
  }

  // Clip markers whose clip is gone (an overwrite consumed it, say) go with
  // it — otherwise the document fails its own referential-integrity check for
  // a note nobody can see.
  const orphanMarkers: string[] = [];
  for (const marker of Object.values(draft.markers ?? {})) {
    if (marker.clip !== undefined && !(marker.clip in draft.clips)) orphanMarkers.push(marker.id);
  }
  if (orphanMarkers.length > 0 && draft.markers) {
    for (const id of orphanMarkers) delete draft.markers[id];
    const last = results.at(-1);
    if (last) {
      last.warnings.push(`removed ${orphanMarkers.length} clip marker(s): their clip no longer exists`);
    }
  }

  const validation = validateDocument(draft);
  if (!validation.ok) {
    return { ok: false, failedOpIndex: -1, issues: validation.issues };
  }
  return { ok: true, doc: draft, results };
}
