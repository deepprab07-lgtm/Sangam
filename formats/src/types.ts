/**
 * The .sangam project document, format version 2 (multi-sequence / nesting).
 *
 * Design rules (Doc 02 §4 — non-negotiable):
 *  - Stable immutable IDs everywhere; nothing is addressed by index.
 *  - Rational time only ({num, den} seconds); never float seconds.
 *  - Flat, shallow entity maps + reference lists.
 *  - Versioned; every write validates against the JSON Schema.
 *  - Derived data (waveforms, proxies, thumbnails) lives out of band in cache/.
 *
 * WHAT CHANGED IN v2 (see docs/engineering/timeline.md § Nesting). v1 held one
 * IMPLICIT sequence: `settings`, `tracks`, `captionTracks` and `marks` sat at
 * the document root and there was exactly one timeline. v2 makes the sequence
 * explicit — those four fields move, unchanged in shape, into a `Sequence`, and
 * the document holds a flat `sequences` map. Everything that was a project-wide
 * flat map (`media`, `clips`, `effects`, `transitions`, `animations`,
 * `markers`) STAYS at the root and is scoped by the id it already carries: a
 * clip names its track, a track lives in exactly one sequence, so a clip's
 * sequence is derived and never stored twice.
 *
 * v1 files still load: `migrateDocument` (migrate.ts) is a pure, deterministic,
 * lossless conversion run at the parse boundary. There is one in-memory shape.
 */

import type { RationalTime } from './time.js';
import type { Animation } from './animate.js';

export type MediaId = `m_${string}`;
export type SequenceId = `s_${string}`;
export type TrackId = `t_${string}`;
export type ClipId = `c_${string}`;
export type EffectId = `fx_${string}`;
export type CaptionTrackId = `cap_${string}`;
export type CaptionItemId = `w_${string}`;
export type LinkId = `lk_${string}`;

/**
 * Colour spaces a SEQUENCE can work or deliver in.
 *
 * Reserved ahead of the machinery, deliberately. The `.sangam` rules say the
 * document format is final from day one and only what is underneath changes,
 * and colour is the one area where that rule really bites: a project graded in
 * an undefined space cannot be reinterpreted later without changing how it
 * looks. Every field below is optional and absent means exactly what this
 * build already does, so nothing written today becomes wrong.
 */
export const WORKING_SPACES = ['rec709', 'srgb', 'rec2020', 'acescct'] as const;
export type WorkingSpace = (typeof WORKING_SPACES)[number];

/**
 * What a SOURCE is encoded in, including the log and HDR curves a camera or a
 * phone produces. `unknown` is honest and is the default: guessing a log curve
 * and being wrong looks far worse than declining to guess.
 */
export const INPUT_SPACES = [
  'unknown',
  'rec709',
  'srgb',
  'slog3',
  'vlog',
  'clog3',
  'hlg',
  'pq',
] as const;
export type InputSpace = (typeof INPUT_SPACES)[number];

/**
 * How a source with alpha stores it. Getting this wrong is why a PNG logo
 * arrives with a black fringe, and it stops being optional the moment track
 * mattes land.
 */
export const ALPHA_MODES = ['straight', 'premultiplied'] as const;
export type AlphaMode = (typeof ALPHA_MODES)[number];

/** 8 is what this build renders; 16 and 32 are reserved for the GPU compositor. */
export const BIT_DEPTHS = [8, 16, 32] as const;
export type BitDepth = (typeof BIT_DEPTHS)[number];

export interface ProjectSettings {
  width: number;
  height: number;
  fps: RationalTime;
  sampleRate: number;
  /**
   * The timecode of the sequence's FIRST FRAME, e.g. `01:00:00:00`. Absent
   * means `00:00:00:00`.
   *
   * An hour is the broadcast convention, and not an arbitrary one: starting at
   * 01:00:00:00 leaves room for bars, tone and a countdown before the
   * programme without any of it carrying a negative timecode. The separator
   * decides drop frame, and at 29.97 the default is drop.
   */
  startTimecode?: string;
  /**
   * Bits per channel. Absent means 8, which is what the ffmpeg lane renders.
   * 8-bit gradients visibly stair-step and motion graphics is the worst case
   * for it, so this is the field a glow or a blur will care about first.
   */
  bitDepth?: BitDepth;
  /** What "0.5" means to an effect. Absent means rec709. */
  workingSpace?: WorkingSpace;
  /**
   * The delivery space, separate from the working space, so one grade can
   * produce an SDR and an HDR master without being regraded. Absent means the
   * working space.
   */
  outputSpace?: WorkingSpace;
  /**
   * Composite in linear light rather than in the encoded curve. Blurs, glows
   * and blend modes are all wrong in gamma space — this is the single setting
   * that separates a cheap-looking composite from a correct one.
   *
   * Absent means false, which is what this build does today and, for the
   * record, it is worse than gamma: the ffmpeg lane blends in YUV. See
   * docs/engineering/rendering.md.
   */
  linearBlending?: boolean;
}

/**
 * Virtual sources have no file behind them: 'adjustment' clips apply their fx
 * to everything composited below (Premiere adjustment layers), 'solid' clips
 * are a flat colour the size of the sequence — the canvas an effect gets
 * applied to, and the base of every background, wash and vignette — 'text' clips
 * draw a title onto a transparent canvas (their text.basic effect carries the
 * content and styling), 'shape' clips draw a parametric shape onto one (their
 * shape.basic effect carries the geometry and paint), and 'sequence' clips are
 * NESTS — they read another sequence of this same project, composited down.
 *
 * A nest is a media item rather than a variant of Clip on purpose: that is how
 * Premiere and Resolve both model it (a sequence appears in the project panel
 * and is dragged in like any other source), and it means `clip.in`, `clip.dur`,
 * `clip.speed`, crop, fx, blend, transitions and three-point editing all work
 * on a nest with no special case anywhere.
 */
export type MediaKind =
  | 'video'
  | 'audio'
  | 'image'
  | 'adjustment'
  | 'text'
  | 'shape'
  | 'solid'
  | 'sequence';

/**
 * Shape-layer geometry (Doc 01 §4.10, "Shape layers (1.0)" — the parametric
 * half; bezier paths, repeater and trim paths wait for the GPU compositor).
 * The kind lives in the `shape.basic` effect's `shape` param; this list is
 * the contract the renderer and the panel share.
 */
export const SHAPE_KINDS = ['rectangle', 'ellipse', 'polygon', 'star'] as const;

export type ShapeKind = (typeof SHAPE_KINDS)[number];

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
  /**
   * File size at import, in bytes. Absent on virtual kinds and on documents
   * written before this field existed.
   *
   * Its job is RELINKING (docs/engineering/media.md): when a project's paths
   * stop resolving — a renamed folder, a new drive letter, a hand-off to
   * somebody else — a same-named file of the same size is as close to
   * certainty as a filesystem gets, and a same-named file of a DIFFERENT size
   * is probably the right clip re-encoded, which the person relinking should
   * be told rather than have silently swapped in.
   *
   * Not a content hash: hashing a 5 GB file at import would cost minutes, and
   * this is a disambiguator rather than a proof.
   */
  sizeBytes?: number;
  /**
   * SOURCE TIMECODE at the file's first frame, e.g. `10:31:44:02` (or
   * `;02` for drop frame). Read from the file's `tmcd` track at import; absent
   * when the file carries none, which is most consumer footage.
   *
   * This is what a client's notes, a chapter list and a colourist's conform
   * are all written in, and it is why `get_clip` can answer "which frame of
   * the original is this" rather than only "how far into the clip".
   */
  startTimecode?: string;
  /**
   * What this source is encoded in. Absent means `unknown` — the honest
   * default, because a wrongly assumed log curve looks far worse than an
   * un-tagged clip.
   */
  inputSpace?: InputSpace;
  /** How this source stores alpha, when it has any. Absent means straight. */
  alphaMode?: AlphaMode;
  /**
   * The nested sequence this media item stands for. Present exactly when
   * `kind === 'sequence'`; `path` is the placeholder string 'sequence' for
   * those items and nothing parses it.
   *
   * `dur` for a nest is the same nominal 24h the other virtual kinds use, and
   * that is deliberate: the inner sequence's real length changes every time
   * somebody edits it, and storing it here would be a second copy of a fact
   * that goes stale — every outer document would need re-validating (and could
   * become invalid) whenever an inner clip was trimmed. Instead the op that
   * places a nest sizes the CLIP to the inner sequence's length at that moment,
   * and the nest reads black/silence past the inner end. Premiere behaves the
   * same way: lengthening a nested sequence does not lengthen the nest already
   * placed in the master.
   */
  sequence?: SequenceId;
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
  /**
   * Solo (Doc 01 §4.12). A SEPARATE flag from `muted`, deliberately: the
   * renderer combines the two, so soloing never writes over the mute state a
   * user set by hand and un-soloing restores exactly what was there before.
   * (The alternative — muting the other tracks on solo — is the classic bug:
   * un-solo then has nothing to restore from and unmutes tracks that were
   * muted on purpose.)
   *
   * Scope: a soloed VIDEO track hides every other video track's picture; a
   * solo anywhere silences every non-soloed track's audio, because "solo the
   * music" that leaves camera audio playing is not a solo. Mute still wins —
   * a muted, soloed track contributes nothing.
   */
  solo?: boolean;
  /**
   * Track targeting (Doc 01 §4.12's V1…Vn / A1…An toggles). Optional and
   * additive: a document written before this loads with nothing targeted, and
   * a three-point edit still always affects the track it names.
   *
   * We merge Premiere's TWO concepts — track targeting (where a source-monitor
   * edit lands) and sync lock (which tracks ripple when something else
   * ripples) — into this one flag, and it means the second: **this track
   * participates in ripples happening elsewhere in the sequence**. The
   * destination of a three-point edit is the op's own `track`, so the
   * distinction buys two toggles per header for a difference most editors
   * never name; the interlock they DO need is the one that keeps a
   * multi-track sequence in sync through an insert.
   */
  targeted?: boolean;

  /* ---------------------------------------------------------------- */
  /* The mixer. Audio tracks only; ignored on a video track.           */
  /* ---------------------------------------------------------------- */

  /**
   * Track fader, in **decibels**, 0 = unity. Absent means 0.
   *
   * dB rather than the linear multiplier `Clip.volume` uses, and the two are
   * deliberately named differently so nothing can confuse them: a fader is
   * read in dB by every mixer anyone has used, `audio.gain` is already dB, and
   * they sum. `Clip.volume` stays linear because it is clip GAIN, not a fader,
   * and changing its meaning would silently re-level every existing project.
   */
  gainDb?: number;
  /** Stereo balance, -100 hard left to +100 hard right. Absent means centre. */
  pan?: number;
  /**
   * Effects on the WHOLE TRACK, applied after its clips are summed and before
   * its fader. This is what stops a three-microphone interview needing the
   * same compressor built three times.
   */
  fx?: EffectId[];
  /**
   * Where this track's audio goes: the id of a BUS track in the same sequence,
   * or absent for the master mix.
   *
   * Routing exists so one chain can serve several tracks — the thing
   * `feature-spec.md` §12.10 puts first. Only a bus may receive, and the graph
   * is checked for cycles when the route is set, so the renderer never has to
   * discover one.
   */
  output?: TrackId;
  /**
   * A SUBMIX: an audio track that carries no clips and exists to be routed
   * into. Marked rather than inferred, because "an audio track that happens to
   * be empty" and "a bus" behave differently — a bus refuses clips, and a lane
   * that silently became a bus when its last clip was deleted would be a trap.
   */
  bus?: boolean;
}

export interface CropParams {
  /** Fractions of the source frame removed from each edge, 0..1. */
  left: number;
  top: number;
  right: number;
  bottom: number;
  /** Corner radius in output pixels (0 = square). */
  radius: number;
  /** Edge feather in output pixels (alpha blur; 0/absent = hard edge). */
  feather?: number;
  /**
   * Zoom-to-fill (Doc 01 §4.8): scale the cropped region back up to fill the
   * frame. OFF by default — a crop reveals whatever is behind it, the way
   * Premiere's Crop does. `true` restores the older fill behaviour as the
   * opt-in it was always meant to be.
   */
  zoom?: boolean;
}

/**
 * Layer blend modes (Doc 01 §4.10). Our names follow the Photoshop/After
 * Effects vocabulary creators know; each maps onto an ffmpeg `blend` mode in
 * the renderer. 'normal' is the default and composites with a plain overlay.
 */
export const BLEND_MODES = [
  'normal',
  'darken',
  'multiply',
  'color_burn',
  'lighten',
  'screen',
  'color_dodge',
  'add',
  'overlay',
  'soft_light',
  'hard_light',
  'vivid_light',
  'linear_light',
  'pin_light',
  'hard_mix',
  'hard_overlay',
  'difference',
  'exclusion',
  'subtract',
  'divide',
  'negation',
  'glow',
  'reflect',
  'freeze',
  'heat',
  'phoenix',
  'average',
  'geometric',
  'harmonic',
  'grain_merge',
  'grain_extract',
  'stain',
  'bleach',
  'extremity',
  'soft_difference',
  'interpolate',
  'and',
  'or',
  'xor',
] as const;

export type BlendMode = (typeof BLEND_MODES)[number];

/**
 * A shape mask on a clip (Doc 01 §4.10 masks/mattes). Geometry is expressed
 * in FRACTIONS of the clip's rendered frame so a mask survives resolution
 * changes; feather is in output pixels like the crop radius.
 */
export interface MaskParams {
  shape: 'rect' | 'ellipse';
  /** Centre of the shape, 0..1 across the frame. */
  x: number;
  y: number;
  /** Size of the shape, 0..1 of the frame. */
  width: number;
  height: number;
  /** Edge softness in output pixels. */
  feather?: number;
  /** Keep the OUTSIDE of the shape instead of the inside. */
  inverted?: boolean;
}

/**
 * Using one layer to cut out another — After Effects' track matte.
 *
 * Masks (`MaskParams`) cut a layer with a SHAPE. A track matte cuts it with
 * another LAYER, which is why it is the most-used compositing technique in
 * motion graphics: the cut can itself be animated, textured, tracked or be
 * video. Text filled with footage, a reveal wipe driven by a shape, a logo cut
 * from a gradient, a caption wiping on behind a moving edge — all of them are
 * this.
 *
 * `source` is a CLIP id, not a media id: the matte is a placed layer with its
 * own effects, transform and animation, and using its rendered result is the
 * whole point. The matte clip does not composite on its own — supplying a
 * matte IS its job, which is the behaviour AE users expect and the reason the
 * timeline marks it.
 */
export const TRACK_MATTE_MODES = [
  /** The matte's transparency cuts the layer. */
  'alpha',
  /** …inverted: the layer shows where the matte is TRANSPARENT. */
  'alpha_inverted',
  /** The matte's brightness cuts the layer: white keeps, black hides. */
  'luma',
  /** …inverted: dark areas of the matte keep the layer. */
  'luma_inverted',
] as const;
export type TrackMatteMode = (typeof TRACK_MATTE_MODES)[number];

export interface TrackMatte {
  /** The clip supplying the matte. Must be in the same sequence. */
  source: ClipId;
  mode: TrackMatteMode;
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
  /** Layer blend mode (Doc 01 §4.10); absent or 'normal' = plain overlay. */
  blend?: BlendMode;
  /** Shape mask limiting where this clip is visible. */
  mask?: MaskParams;
  /**
   * Another clip in this sequence, used to cut this one (Doc 01 §4.10's
   * masks/mattes). The source clip stops compositing on its own.
   */
  trackMatte?: TrackMatte;
  /**
   * MULTICAM. Set on a NESTED clip whose inner sequence is an angle group:
   * one camera's picture per video track, synced. `angle` is the index of the
   * video track that renders; everything else in the group is hidden.
   *
   * Angles are a group SEQUENCE rather than a new entity type, so every tool
   * that already understands a nest understands a multicam clip — you can open
   * it, trim inside it, grade one angle, add a caption. Switching an angle is
   * then one number, and cutting to a new angle is the razor that already
   * exists plus that number on the second half.
   *
   * WHICH ANGLE'S SOUND plays is NOT here: it is the ordinary muted/unmuted
   * state of the group's audio tracks. One source of truth, visible in the
   * timeline, editable by hand — a second field naming an audio angle would
   * have been a copy of it that could disagree.
   */
  multicam?: { angle: number };
  /** Playback speed multiplier as a rational (1/1 = normal). */
  speed: RationalTime;
  /** Linear gain 0..2 applied to this clip's audio. */
  volume: number;
  /**
   * Which of the source's streams this clip reads. ABSENT means BOTH, which is
   * what every clip written before this field existed means and what a plain
   * placement still means — a camera clip on V1 shows its picture and plays its
   * sound.
   *
   * It exists because a SPLIT A/V placement puts two clips over one media item:
   * the picture on a video track and the sound on an audio track, linked. The
   * renderer's audio walk covers video tracks too (a video-track clip carries
   * its own sound), so without this the pair would mix the same audio TWICE.
   * Setting `clip.volume = 0` on the picture half was the obvious alternative
   * and is a lie: the user sees a volume slider at zero, raises it, and hears
   * the take doubled.
   *
   * Only `add_clip { linkAudio: true }` and the three-point edits write it, and
   * only as the matched pair 'video' + 'audio'. `unlink_clips` deliberately
   * leaves it alone: breaking the link says "edit these separately", not "and
   * now play the audio twice".
   */
  streams?: 'video' | 'audio';
  /**
   * Linked A/V group (Doc 01 §4.12). Clips sharing a link id move, trim,
   * split and delete as ONE unit — the video on V1 and its audio on A1.
   *
   * A GROUP ID rather than a pointer to a partner, deliberately: a pointer
   * pair has two copies of one fact and a way to disagree (A says it is
   * linked to B, B says nothing), and it cannot express the three-clip case
   * (a camera angle plus two mic tracks). Breaking the link is deleting the
   * field — Premiere's Unlink — and every op that propagates takes an
   * `unlinked` escape hatch for the one-off (Premiere's Alt-drag).
   */
  link?: LinkId;
}

/**
 * One param DRIVEN by a control effect — the rigging primitive.
 *
 * After Effects exposes a rig with Expression Controls: a null layer carrying
 * sliders and colour swatches, and expressions elsewhere reading them. Without
 * something equivalent a template can only swap text and colours, and a
 * "parametric" template is impossible (feature-spec §12.8).
 *
 * This is the DECLARATIVE half of that, and deliberately not an expression
 * language — the same reasoning `.sgfx` guards use: a language is another
 * parser to get wrong, and a document format that is final from day one cannot
 * afford one. A link reads a control's value and applies an affine map:
 *
 *     driven = source * scale + offset
 *
 * `source` must be a `control.*` effect, which makes CYCLES IMPOSSIBLE BY
 * CONSTRUCTION: controls render nothing and are never themselves driven, so
 * there is no graph to walk and no cycle to detect at render time.
 */
export interface ParamLink {
  /** The param on THIS effect that the control drives. */
  param: string;
  /**
   * The `control.*` effect supplying the value. Any clip, any track.
   *
   * A plain string rather than the branded `EffectId`, like every id an OP
   * carries: this arrives from outside and is exactly where an unknown id has
   * to be caught (`link.unknown_control`), so it cannot show up already
   * asserting it is one.
   */
  effect: string;
  /** Which param of the control to read. Defaults to `value`. */
  source?: string;
  /** Multiplier applied to the control's value (default 1). */
  scale?: number;
  /** Added after the multiply (default 0). */
  offset?: number;
}

export interface Effect {
  id: EffectId;
  /** Namespaced type, e.g. "color.basic", "transform.scale". */
  type: string;
  params: Record<string, number | string | boolean>;
  /**
   * Params driven by a control effect rather than by their own stored value.
   * The stored value stays put and is what shows again if the link is removed
   * — a link is a lens over the document, never a rewrite of it.
   */
  links?: ParamLink[];
}

/**
 * Effects that DRAW NOTHING and exist only to expose a value.
 *
 * After Effects' Expression Controls, in the four shapes that carry the work:
 * a number (slider or angle), a colour, a checkbox and a point. They are
 * ordinary effects — keyframable, catalogued, reachable through `add_effect`
 * — and their whole job is to be the one place a rig, or a template slot, or
 * a person changes a value that many layers read.
 */
export const CONTROL_EFFECT_TYPES = [
  'control.number',
  'control.color',
  'control.checkbox',
  'control.point',
] as const;

export function isControlEffect(type: string): boolean {
  return (CONTROL_EFFECT_TYPES as readonly string[]).includes(type);
}

/** The one-click caption/lyric styles (Doc 01 §4.11). */
export const CAPTION_STYLES = [
  'karaoke_fill',
  'word_pop',
  'bold_chunk',
  'minimal',
  'bounce',
  'neon_glow',
  'typewriter',
  'lyric',
] as const;

export type CaptionStyleId = (typeof CAPTION_STYLES)[number];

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

export type TransitionId = `tr_${string}`;

/**
 * The curated transition catalog (Doc 01 §4.7 v0): each kind maps onto an
 * ffmpeg xfade transition in the Phase 0/1 renderer and onto a .sgfx WGSL
 * program later. The names are ours; the wire format stores them.
 */
export const TRANSITION_KINDS = [
  'crossfade',
  'dip_black',
  'dip_white',
  'wipe_left',
  'wipe_right',
  'wipe_up',
  'wipe_down',
  'slide_left',
  'slide_right',
  'slide_up',
  'slide_down',
  'smooth_left',
  'smooth_right',
  'circle_open',
  'circle_close',
  'radial',
  'pixelize',
  'zoom_in',
  'dissolve',
  'distance',
] as const;

export type TransitionKind = (typeof TRANSITION_KINDS)[number];

/**
 * A transition sits on the CUT between a clip and the next adjacent clip on
 * the same track (their edit points must touch exactly). It is centered on
 * the cut: each side contributes dur/2 of handle material beyond its trimmed
 * range, so both sources must have that much spare media.
 */
export interface Transition {
  id: TransitionId;
  track: TrackId;
  /** The outgoing clip; the incoming clip is the next adjacent one on the track. */
  fromClip: ClipId;
  kind: TransitionKind;
  dur: RationalTime;
}

export type MarkerId = `mk_${string}`;

/**
 * Marker colours (Doc 01 §4.12 "clip/sequence markers with colors and
 * comments"). Deliberately WITHOUT red: Doc 04 reserves red for the playhead,
 * primary actions, recording and Claude presence, and a timeline where a
 * marker and the playhead are the same red is a timeline where neither means
 * anything. Premiere's marker palette does include red; ours trades that one
 * swatch for a legible design system.
 */
export const MARKER_COLORS = [
  'white',
  'cyan',
  'green',
  'yellow',
  'orange',
  'purple',
  'blue',
] as const;

export type MarkerColor = (typeof MARKER_COLORS)[number];

/**
 * A marker: a named, coloured point (or span) on the timeline or on one clip.
 *
 * Premiere has both sequence markers and clip markers, and so do we — but
 * they were built in that order for a reason. A SEQUENCE marker (no `clip`)
 * stores sequence time: beat grids from `detect_beats`, chapter points, "fix
 * this" notes, and the fourth snapping candidate are all sequence jobs. A
 * CLIP marker (`clip` set) stores **clip-relative** time, exactly like a
 * keyframe animation, because the alternative — sequence time — slides every
 * note off its footage the first time someone ripples a cut upstream. Nothing
 * anywhere converts one into the other implicitly; `time` means what `clip`
 * says it means.
 *
 * Track-level markers were not considered: Premiere has none, and a marker
 * that belongs to one lane of a stack is a clip marker wearing a hat.
 */
export interface Marker {
  id: MarkerId;
  /**
   * Position: SEQUENCE time for a sequence marker, CLIP-RELATIVE time (from
   * the clip's own start, before speed) when `clip` is set.
   */
  time: RationalTime;
  /**
   * The clip this marker is pinned to. Present = a clip marker, and `time` is
   * clip-relative; absent = a sequence marker, and `sequence` says which.
   */
  clip?: ClipId;
  /**
   * The sequence this marker sits on. Present exactly when `clip` is absent —
   * EXACTLY ONE of the two is set, which is what stops the pair from ever
   * disagreeing about the same fact (a clip marker's sequence is derived from
   * its clip's track, never stored).
   *
   * Markers stayed in one flat document map rather than moving inside
   * `Sequence` because `set_marker` / `remove_marker` address them by id: a
   * per-sequence map would turn every one of those into a scan of every
   * sequence, for no gain the scope field does not already give.
   */
  sequence?: SequenceId;
  name: string;
  color: MarkerColor;
  /** Span markers (Premiere's duration markers); absent = a point marker. */
  dur?: RationalTime;
  /** Free-text comment. */
  comment?: string;
}

/**
 * Sequence in/out marks — the target range of three-point editing (Doc 01
 * §4.12). These live in the DOCUMENT, not in UI preferences: they are part of
 * the edit in progress, an `insert_edit` issued by Claude has to read exactly
 * the marks the user set, and a reload must not silently move where the next
 * insert lands.
 */
export interface SequenceMarks {
  in?: RationalTime;
  out?: RationalTime;
}

/**
 * One timeline: its own frame size and rate, its own stack of tracks, its own
 * captions and its own in/out marks. A 9:16 Short and a 16:9 master live in one
 * project as two peers.
 *
 * The four fields are EXACTLY the four that sat at the v1 document root, moved
 * here unchanged — which is what makes the migration lossless and what keeps
 * every renderer and op reading the same shapes it always read.
 */
export interface Sequence {
  id: SequenceId;
  name: string;
  settings: ProjectSettings;
  /** Ordered: video tracks bottom-up first, then audio tracks. */
  tracks: Track[];
  captionTracks: CaptionTrack[];
  /** The in/out marks three-point editing targets, per sequence. */
  marks?: SequenceMarks;
  /**
   * May the first clip dropped into this sequence RESHAPE it?
   *
   * Absent means yes, which is the historical behaviour and keeps every
   * existing file identical: a project nobody gave a format to adopts the
   * format of the footage that lands in it, the way an NLE does when you make
   * a sequence from a clip.
   *
   * `false` means the format was CHOSEN and must be left alone. That is the
   * distinction the flag exists for: `create_project { width: 1080, height:
   * 1920 }` and `create_sequence` both name a format, and silently replacing
   * it with the first clip's is the opposite of what was asked — most sharply
   * for this product's wedge, where "make me a vertical project" then
   * importing 16:9 footage produced a 16:9 project.
   *
   * A flag rather than "is this sequence s_main": that test answers a
   * different question and cannot tell a chosen 1080x1920 from a defaulted
   * one.
   */
  autoConform?: boolean;
}

export interface SangamDocument {
  version: 2;
  id: string;
  name: string;
  media: Record<string, MediaItem>;
  /**
   * Every timeline in this project, keyed by id. Never empty: a document
   * always has at least one sequence, and `activeSequence` always names one.
   */
  sequences: Record<string, Sequence>;
  /**
   * The sequence currently open for editing — what an unqualified
   * get_timeline, get_frame or export means.
   *
   * WHY IT IS IN THE DOCUMENT and not host state (where `selection` lives, for
   * the reasons written down in apps/desktop/src/host/handlers.ts):
   *  - Frequency. That argument is "clicking a clip must not dirty the file",
   *    and clicking happens hundreds of times a minute. Switching sequences
   *    happens a few times an hour, exactly like setting an in-mark — and
   *    `marks` is already in the document on the same reasoning.
   *  - A reload must reopen the timeline you were in. Every NLE does this.
   *  - One source. The UI, the built-in Claude panel, the live MCP proxy and
   *    the standalone server all read the document already; nothing has to be
   *    kept in sync, and standalone mode (no UI) gets a real answer instead of
   *    "nobody has reported one".
   * The honest cost, accepted: switching sequences is a document change, so it
   * marks the project dirty and lands in the undo history.
   *
   * There is deliberately NO "main" sequence: a project is a set of peers, and
   * making one structurally special is wrong the moment somebody has three
   * Shorts cut from one master.
   */
  activeSequence: SequenceId;
  clips: Record<string, Clip>;
  effects: Record<string, Effect>;
  /** Optional (additive): transitions keyed by id. */
  transitions?: Record<string, Transition>;
  /** Optional (additive): keyframe animations driving effect params. */
  animations?: Record<string, Animation>;
  /** Optional (additive): markers keyed by id — scoped by `clip` or `sequence`. */
  markers?: Record<string, Marker>;
}

/** The id the first sequence of a project always gets (see migrate.ts). */
export const MAIN_SEQUENCE_ID = 's_main' as SequenceId;

export function emptyDocument(
  id: string,
  name: string,
  settings: ProjectSettings,
  /**
   * `autoConform: false` when the caller NAMED the format, so the first
   * imported clip does not replace it. See Sequence.autoConform.
   */
  options: { autoConform?: boolean } = {},
): SangamDocument {
  return {
    version: 2,
    id,
    name,
    media: {},
    sequences: {
      [MAIN_SEQUENCE_ID]: {
        id: MAIN_SEQUENCE_ID,
        name,
        settings,
        tracks: [],
        captionTracks: [],
        ...(options.autoConform === false ? { autoConform: false } : {}),
      },
    },
    activeSequence: MAIN_SEQUENCE_ID,
    clips: {},
    effects: {},
  };
}
