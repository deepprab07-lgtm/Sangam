/**
 * Wire schemas for apply_edits: the engine's EditOp union with every time
 * field widened to accept seconds-or-rational (see time-input.ts). Ops address
 * entities by stable ID only — never by index.
 */

import { z } from 'zod';
import type { EditOp } from '@sangam/engine';
import { timeInput, toRational } from './time-input.js';

const KINDS = ['crossfade','dip_black','dip_white','wipe_left','wipe_right','wipe_up','wipe_down','slide_left','slide_right','slide_up','slide_down','smooth_left','smooth_right','circle_open','circle_close','radial','pixelize','zoom_in','dissolve','distance'] as const;

/** Motion-graphics enums, mirroring formats/src/{types,textanim}.ts. */
const SHAPE_KIND_NAMES = ['rectangle', 'ellipse', 'polygon', 'star'] as const;
const RANGE_SHAPE_NAMES = ['square', 'ramp_up', 'ramp_down', 'triangle', 'smooth'] as const;
const RANGE_UNIT_NAMES = ['characters', 'percent'] as const;
const KINETIC_STYLE_NAMES = ['kinetic_word_pop', 'kinetic_typewriter', 'kinetic_rise'] as const;
/** Marker colours, mirroring formats/src/types.ts — no red (Doc 04 reserves it). */
const MARKER_COLOR_NAMES = ['white', 'cyan', 'green', 'yellow', 'orange', 'purple', 'blue'] as const;

export const captionStyleInput = z.enum([
  'karaoke_fill',
  'word_pop',
  'bold_chunk',
  'minimal',
  'bounce',
  'neon_glow',
  'typewriter',
  'lyric',
]);

const cropInput = z.strictObject({
  left: z.number().min(0).max(1),
  top: z.number().min(0).max(1),
  right: z.number().min(0).max(1),
  bottom: z.number().min(0).max(1),
  radius: z.number().min(0),
  feather: z.number().min(0).optional(),
  /** Zoom-to-fill: scale the cropped region up to fill the frame (default false). */
  zoom: z.boolean().optional(),
});

export const captionWordInput = z.object({
  text: z.string().min(1),
  start: timeInput,
  dur: timeInput,
  /** Words sharing a line index render together; defaults to 0. */
  line: z.number().int().min(0).optional(),
});

export type CaptionWordInput = z.infer<typeof captionWordInput>;

const sequenceRef = z
  .string()
  .min(1)
  .describe(
    'Which timeline (sequence id like s_… or its exact name). Omit for the one currently open — ' +
      'get_timeline lists them all.',
  );

const opId = z.string().optional();

export const editOpInput = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('create_multicam'),
    opId,
    angles: z
      .array(z.string())
      .min(2)
      .describe(
        'Media ids, one per camera. The FIRST is the reference every offset is measured against.',
      ),
    offsets: z
      .array(timeInput)
      .optional()
      .describe(
        'Where each angle sits relative to the reference, same order and length as `angles`. ' +
          'NEGATIVE means that camera was already rolling when the reference started; the set is ' +
          'rebased so the earliest lands at 0. Get these from analyze_sync, or supply your own ' +
          '(a slate, a timecode, a hand-eyed match). Omit for "they all started together".',
      ),
    track: z.string().describe('A VIDEO track — a multicam group carries picture and sound.'),
    start: timeInput.optional(),
    name: z.string().optional().describe('Name for the group sequence. Default "Multicam".'),
    audioAngle: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        'Which camera is HEARD, 0-based; default the reference. Switching video angles does NOT ' +
          'switch audio — it is the group’s ordinary track mutes, so a cutaway does not put you ' +
          'on a worse microphone.',
      ),
  }),
  z.object({
    op: z.literal('set_multicam_angle'),
    opId,
    clip: z.string(),
    angle: z.number().int().min(0).describe('0-based camera index.'),
    at: timeInput
      .optional()
      .describe(
        'Sequence time to CUT at: the clip is razored there and only the second half changes ' +
          'camera. That is what live switching is — this op once per cut. Omit to change the ' +
          'whole clip.',
      ),
  }),
  z.object({
    op: z.literal('add_track'),
    opId,
    kind: z.enum(['video', 'audio']),
    name: z.string().optional(),
    sequence: sequenceRef.optional(),
    bus: z
      .boolean()
      .optional()
      .describe(
        'Create a SUBMIX: an audio lane that holds no clips and exists for other tracks to route ' +
          'into with set_track_props { output }. Put the shared compressor/EQ on the bus once ' +
          'instead of on every dialogue track.',
      ),
  }),
  z.object({
    op: z.literal('create_sequence'),
    opId,
    name: z.string().min(1).describe('Unique name — agents and the UI both address sequences by it.'),
    width: z.number().int().min(16).max(16384).optional(),
    height: z.number().int().min(16).max(16384).optional(),
    fps: z
      .strictObject({ num: z.number().int().positive(), den: z.number().int().positive() })
      .optional(),
    sampleRate: z.number().int().optional(),
    activate: z.boolean().optional().describe('Open it (default true).'),
  }),
  z.object({
    op: z.literal('delete_sequence'),
    opId,
    sequence: sequenceRef,
  }),
  z.object({
    op: z.literal('set_sequence_props'),
    opId,
    sequence: sequenceRef,
    name: z.string().min(1).optional(),
    width: z.number().int().min(16).max(16384).optional(),
    height: z.number().int().min(16).max(16384).optional(),
    fps: z
      .strictObject({ num: z.number().int().positive(), den: z.number().int().positive() })
      .optional(),
    sampleRate: z.number().int().optional(),
    // Colour: stored faithfully, NOT yet honoured by the ffmpeg lane. Every
    // export names which of these it ignored — call describe_capabilities
    // { section: 'color' } before telling a user they have an HDR pipeline.
    bitDepth: z.union([z.literal(8), z.literal(16), z.literal(32)]).optional(),
    workingSpace: z.enum(['rec709', 'srgb', 'rec2020', 'acescct']).optional(),
    outputSpace: z.enum(['rec709', 'srgb', 'rec2020', 'acescct']).optional(),
    linearBlending: z.boolean().optional(),
    startTimecode: z
      .string()
      .nullable()
      .optional()
      .describe(
        'Timecode of the sequence’s FIRST FRAME, e.g. 01:00:00:00 — the broadcast convention, ' +
          'which leaves an hour ahead of the programme for bars and a countdown. Checked against ' +
          'this sequence’s rate: at 29.97 drop frame, 00:01:00;00 is a label that does not exist. ' +
          'null restores 00:00:00:00.',
      ),
  }),
  z.object({
    op: z.literal('set_media_props'),
    opId,
    media: z.string(),
    inputSpace: z
      .enum(['unknown', 'rec709', 'srgb', 'slog3', 'vlog', 'clog3', 'hlg', 'pq'])
      .optional()
      .describe('What the source is encoded in. Do not guess a log curve — "unknown" is honest.'),
    alphaMode: z.enum(['straight', 'premultiplied']).optional(),
    startTimecode: z
      .string()
      .nullable()
      .optional()
      .describe(
        'SMPTE source timecode at the file’s first frame, e.g. 10:31:44:02 (;02 = drop frame). ' +
          'Set it when the file carries none and the paperwork does; null clears it.',
      ),
  }),
  z.object({
    op: z.literal('set_active_sequence'),
    opId,
    sequence: sequenceRef,
  }),
  z.object({
    op: z.literal('add_nested_clip'),
    opId,
    track: z.string().describe('A VIDEO track in the OUTER sequence — a nest carries picture and sound.'),
    sequence: sequenceRef.describe('The sequence to nest inside this track.'),
    start: timeInput,
    in: timeInput.optional().describe('Offset into the inner timeline; defaults to 0.'),
    dur: timeInput.optional().describe("Defaults to the inner sequence's current duration."),
  }),
  z.object({
    op: z.literal('add_clip'),
    opId,
    track: z.string(),
    media: z.string(),
    start: timeInput,
    in: timeInput.optional(),
    dur: timeInput.optional(),
    linkAudio: z
      .boolean()
      .optional()
      .describe(
        'For a file with BOTH streams: also place its sound on an audio track and LINK the two, ' +
          'the way dragging it out of the bin does. Off by default (a plain clip still plays its ' +
          'own sound; splitting is about editing the sound separately). Warns and places picture ' +
          'only when the source has no audio.',
      ),
    audioTrack: z
      .string()
      .optional()
      .describe('Which audio track the linked sound lands on; omit to pick the first free one (creating one if needed).'),
  }),
  z.object({
    op: z.literal('move_clip'),
    opId,
    clip: z.string(),
    start: timeInput,
    track: z.string().optional(),
    unlinked: z
      .boolean()
      .optional()
      .describe('Move only this clip, leaving its linked A/V partners behind (Premiere Alt-drag).'),
  }),
  z.object({
    op: z.literal('trim_clip'),
    opId,
    clip: z.string(),
    edge: z.enum(['in', 'out']),
    to: timeInput,
    ripple: z
      .boolean()
      .optional()
      .describe('Shift what follows on this track AND on every targeted track.'),
    unlinked: z.boolean().optional().describe('Trim only this clip, not its linked partners.'),
  }),
  z.object({
    op: z.literal('split_clip'),
    opId,
    clip: z.string(),
    at: timeInput,
    unlinked: z.boolean().optional().describe('Cut only this clip, not its linked partners.'),
  }),
  z.object({
    op: z.literal('delete_clip'),
    opId,
    clip: z.string(),
    ripple: z
      .boolean()
      .optional()
      .describe('Close the gap on this track AND on every targeted track.'),
    unlinked: z.boolean().optional().describe('Delete only this clip, not its linked partners.'),
  }),
  z.object({
    op: z.literal('link_clips'),
    opId,
    clips: z
      .array(z.string())
      .min(2)
      .describe('Clips that should move, trim, split and delete as one unit (video + its audio).'),
  }),
  z.object({
    op: z.literal('unlink_clips'),
    opId,
    clips: z.array(z.string()).min(1).describe('Clips to release from their link group.'),
  }),
  z.object({
    op: z.literal('set_clip_props'),
    opId,
    clip: z.string(),
    crop: cropInput.nullable().optional(),
    speed: timeInput.optional(),
    volume: z.number().min(0).max(2).optional(),
    blend: z.string().nullable().optional().describe('Layer blend mode, e.g. screen|multiply|add; null or "normal" clears it.'),
    mask: z
      .strictObject({
        shape: z.enum(['rect', 'ellipse']),
        x: z.number().min(0).max(1),
        y: z.number().min(0).max(1),
        width: z.number().min(0).max(1),
        height: z.number().min(0).max(1),
        feather: z.number().min(0).optional(),
        inverted: z.boolean().optional(),
      })
      .nullable()
      .optional()
      .describe('Shape mask in frame fractions; null removes it.'),
    trackMatte: z
      .strictObject({
        source: z
          .string()
          .describe('The CLIP id supplying the matte — a placed layer, with its own effects and animation.'),
        mode: z
          .enum(['alpha', 'alpha_inverted', 'luma', 'luma_inverted'])
          .describe(
            'alpha = the matte’s transparency cuts this layer; luma = its brightness does ' +
              '(white keeps, black hides). The _inverted variants swap which side survives.',
          ),
      })
      .nullable()
      .optional()
      .describe(
        'Cut this clip with ANOTHER LAYER (After Effects’ track matte): text filled with ' +
          'footage, a shape-driven reveal, a logo cut from a gradient. The source clip stops ' +
          'compositing on its own. null removes the matte.',
      ),
  }),
  z.object({
    op: z.literal('relink_media'),
    opId,
    media: z.string(),
    path: z
      .string()
      .min(1)
      .describe('The replacement file, absolute or relative to the project directory.'),
    sizeBytes: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe('The new file’s size, so the NEXT relink can tell an exact match from a re-encode.'),
  }),
  z.object({
    op: z.literal('set_param_link'),
    opId,
    effect: z.string().describe('The effect carrying the param to be driven.'),
    param: z.string().min(1),
    from: z
      .string()
      .nullable()
      .describe(
        'The control.* effect supplying the value, or null to unlink. Controls draw nothing and ' +
          'exist to be linked from — add one with add_effect { type: "control.number" }.',
      ),
    source: z.string().optional().describe('Which param of the control to read (default "value"; use x/y for control.point).'),
    scale: z.number().optional().describe('driven = control * scale + offset. Default 1.'),
    offset: z.number().optional().describe('Added after the multiply. Default 0.'),
  }),
  z.object({
    op: z.literal('add_effect'),
    opId,
    clip: z.string(),
    type: z.string(),
    params: z.record(z.string(), z.union([z.number(), z.string(), z.boolean()])),
  }),
  z.object({
    op: z.literal('set_effect_params'),
    opId,
    effect: z.string(),
    params: z.record(z.string(), z.union([z.number(), z.string(), z.boolean()])),
    merge: z
      .boolean()
      .optional()
      .describe(
        'REPLACES the effect’s params by default — send every param you want to keep. Pass ' +
          'merge:true to write only the named ones, which is what you want when turning a single ' +
          'knob (a control’s value, one grade slider) without dropping the rest.',
      ),
  }),
  z.object({
    op: z.literal('remove_effect'),
    opId,
    effect: z.string(),
  }),
  z.object({
    op: z.literal('add_transition'),
    opId,
    fromClip: z.string(),
    kind: z.enum(KINDS),
    dur: timeInput.optional(),
  }),
  z.object({ op: z.literal('slip_clip'), opId, clip: z.string(), delta: timeInput }),
  z.object({ op: z.literal('slide_clip'), opId, clip: z.string(), delta: timeInput }),
  z.object({
    op: z.literal('ramp_speed'),
    opId,
    clip: z.string(),
    segments: z.array(z.strictObject({ speed: timeInput, dur: timeInput })).min(1),
    ripple: z.boolean().optional(),
  }),
  z.object({
    op: z.literal('set_animation'),
    opId,
    effect: z.string(),
    param: z.string().min(1),
    keyframes: z
      .array(
        z.strictObject({
          t: timeInput.describe('Seconds from the CLIP start, not the timeline.'),
          value: z.number(),
          ease: z.enum(['hold', 'linear', 'ease_in', 'ease_out', 'ease_in_out', 'bezier']).optional(),
          bezier: z.array(z.number()).length(4).optional(),
        }),
      )
      .describe('Empty list removes the animation.'),
  }),
  z.object({ op: z.literal('remove_animation'), opId, animation: z.string() }),
  z.object({
    op: z.literal('add_text_clip'),
    opId,
    track: z.string(),
    start: timeInput,
    text: z.string().min(1),
    dur: timeInput.optional(),
    fontSize: z.number().positive().optional(),
    color: z.string().optional(),
    x: z.number().optional(),
    y: z.number().optional(),
  }),
  z.object({
    op: z.literal('add_adjustment_clip'),
    opId,
    track: z.string(),
    start: timeInput,
    dur: timeInput.optional(),
  }),
  z.object({
    op: z.literal('add_solid_clip'),
    opId,
    track: z.string(),
    start: timeInput,
    dur: timeInput.optional(),
    color: z.string().optional().describe('"0xRRGGBB" or "#RRGGBB". Defaults to the Sangam red.'),
    opacity: z.number().min(0).max(100).optional(),
  }),
  z.object({
    op: z.literal('add_shape_clip'),
    opId,
    track: z.string(),
    start: timeInput,
    shape: z.enum(SHAPE_KIND_NAMES),
    dur: timeInput.optional(),
    width: z.number().positive().optional(),
    height: z.number().positive().optional(),
    x: z.number().optional().describe('Output px from the frame CENTRE.'),
    y: z.number().optional(),
    rotation: z.number().optional().describe('Degrees, clockwise.'),
    opacity: z.number().min(0).max(100).optional(),
    fillColor: z.string().optional().describe('"0xRRGGBB" or "#RRGGBB".'),
    fillOpacity: z.number().min(0).max(100).optional(),
    strokeColor: z.string().optional(),
    strokeWidth: z.number().min(0).optional(),
    radius: z.number().min(0).optional().describe('Uniform rectangle corner radius in px.'),
    radiusTopLeft: z.number().min(0).optional(),
    radiusTopRight: z.number().min(0).optional(),
    radiusBottomRight: z.number().min(0).optional(),
    radiusBottomLeft: z.number().min(0).optional(),
    points: z.number().int().min(3).max(64).optional().describe('polygon/star point count.'),
    innerRadius: z.number().min(5).max(100).optional().describe('star inner radius, % of outer.'),
  }),
  z.object({
    op: z.literal('add_text_animator'),
    opId,
    clip: z.string().describe('A clip carrying a text.basic effect (add_text_clip made one).'),
    selectorStart: z.number().optional(),
    selectorEnd: z.number().optional(),
    selectorOffset: z.number().optional(),
    selectorUnits: z.enum(RANGE_UNIT_NAMES).optional(),
    selectorShape: z.enum(RANGE_SHAPE_NAMES).optional(),
    selectorEaseHigh: z.number().min(0).max(100).optional(),
    selectorEaseLow: z.number().min(0).max(100).optional(),
    x: z.number().optional(),
    y: z.number().optional(),
    scale: z.number().min(0).optional().describe('Percent; 100 = no change.'),
    rotation: z.number().optional(),
    opacity: z.number().min(0).max(100).optional(),
    tracking: z.number().optional().describe('Extra letter spacing in px.'),
    fillColor: z.string().optional(),
  }),
  z.object({
    op: z.literal('add_kinetic_captions'),
    opId,
    track: z.string(),
    style: z.enum(KINETIC_STYLE_NAMES),
    words: z.array(z.object({ text: z.string().min(1), start: timeInput, dur: timeInput })).min(1),
    fontSize: z.number().positive().optional(),
    color: z.string().optional(),
    x: z.number().optional(),
    y: z.number().optional(),
  }),
  z.object({
    op: z.literal('set_transition'),
    opId,
    transition: z.string(),
    kind: z.enum(KINDS).optional(),
    dur: timeInput.optional(),
  }),
  z.object({
    op: z.literal('remove_transition'),
    opId,
    transition: z.string(),
  }),
  z.object({
    op: z.literal('set_track_props'),
    opId,
    track: z.string(),
    muted: z.boolean().optional().describe('Muted: no audio, and no picture from a video track.'),
    locked: z.boolean().optional().describe('Locked tracks reject every op that changes their clips.'),
    solo: z
      .boolean()
      .optional()
      .describe('Soloed: this track plays and the others do not. Never overwrites their mute flags.'),
    targeted: z
      .boolean()
      .optional()
      .describe('Targeted: this track rides ripples (inserts, ripple deletes) happening on other tracks.'),
    gainDb: z
      .number()
      .min(-96)
      .max(24)
      .optional()
      .describe(
        'The track FADER, in decibels, 0 = unity. Note the unit: this is dB, while a clip’s own ' +
          '`volume` is a LINEAR multiplier. They sum.',
      ),
    pan: z
      .number()
      .min(-100)
      .max(100)
      .optional()
      .describe('Stereo balance for the whole track: -100 hard left, 0 centre, +100 hard right.'),
    fx: z
      .array(z.string())
      .optional()
      .describe(
        'Effect ids applied to the WHOLE track, after its clips are summed and before its fader. ' +
          'Only audio.* effects run here (the track chain is the audio graph); anything else is ' +
          'reported in the export warnings rather than silently skipped. Pass [] to clear.',
      ),
    output: z
      .string()
      .nullable()
      .optional()
      .describe(
        'Route this track into a BUS (a track created with add_track { bus: true }), or null for ' +
          'the master mix. Cycles are refused when the route is set.',
      ),
    bus: z
      .boolean()
      .optional()
      .describe('Turn an empty audio track into a submix, or a submix nothing routes into back.'),
  }),
  z.object({
    op: z.literal('add_marker'),
    opId,
    sequence: sequenceRef.optional(),
    time: timeInput.describe('Sequence time, or CLIP-RELATIVE time when `clip` is set. One marker per instant per scope.'),
    clip: z
      .string()
      .optional()
      .describe('Pin the marker to a clip; `time` then counts from that clip\'s start and survives ripples.'),
    name: z.string().optional(),
    color: z.enum(MARKER_COLOR_NAMES).optional(),
    dur: timeInput.optional().describe('Span marker; omit for a point marker.'),
    comment: z.string().optional(),
  }),
  z.object({
    op: z.literal('add_markers'),
    opId,
    sequence: sequenceRef.optional(),
    markers: z
      .array(
        z.strictObject({
          time: timeInput,
          clip: z.string().optional(),
          name: z.string().optional(),
          color: z.enum(MARKER_COLOR_NAMES).optional(),
          dur: timeInput.optional(),
          comment: z.string().optional(),
        }),
      )
      .min(1)
      .describe('Bulk import (beat grids, chapters). Times already marked are skipped, not rejected.'),
    clip: z.string().optional().describe('Default scope: pin every entry that names no clip to this one.'),
    color: z.enum(MARKER_COLOR_NAMES).optional(),
    namePrefix: z.string().optional().describe('Unnamed entries become "<prefix> <n>".'),
  }),
  z.object({
    op: z.literal('set_marker'),
    opId,
    marker: z.string(),
    time: timeInput.optional(),
    name: z.string().optional(),
    color: z.enum(MARKER_COLOR_NAMES).optional(),
    dur: timeInput.nullable().optional().describe('null makes it a point marker again.'),
    comment: z.string().nullable().optional(),
  }),
  z.object({ op: z.literal('remove_marker'), opId, marker: z.string() }),
  z.object({
    op: z.literal('set_marks'),
    opId,
    sequence: sequenceRef.optional(),
    in: timeInput.nullable().optional().describe('Sequence in-mark; null clears it.'),
    out: timeInput.nullable().optional().describe('Sequence out-mark; null clears it.'),
  }),
  z.object({
    op: z.literal('insert_edit'),
    opId,
    track: z.string(),
    media: z.string(),
    in: timeInput.optional().describe('Source in-point; defaults to 0.'),
    dur: timeInput.optional().describe('Overrides the mark-derived target duration.'),
    linkAudio: z.boolean().optional().describe('Split an A/V source into a linked pair; see add_clip.linkAudio.'),
    audioTrack: z.string().optional(),
  }),
  z.object({
    op: z.literal('overwrite_edit'),
    opId,
    track: z.string(),
    media: z.string(),
    in: timeInput.optional(),
    dur: timeInput.optional(),
    linkAudio: z.boolean().optional().describe('Split an A/V source into a linked pair; see add_clip.linkAudio.'),
    audioTrack: z.string().optional(),
  }),
  z.object({
    op: z.literal('duck_audio'),
    opId,
    clip: z.string().describe('The MUSIC clip whose gain is keyframed (it must have an audio stream).'),
    speech: z
      .array(z.strictObject({ start: timeInput, dur: timeInput }))
      .describe(
        'Where the dialogue is, in SEQUENCE time. Use the transcript words (remapped through the ' +
          'cuts) or the complement of a silence pass — do not invent a third detector.',
      ),
    duckDb: z.number().optional().describe('How far the music drops under speech, dB (default -12).'),
    baseDb: z.number().optional().describe('Level between phrases, dB (default 0 = unity).'),
    attackSeconds: z.number().min(0).optional().describe('Default 0.25.'),
    releaseSeconds: z.number().min(0).optional().describe('Default 0.6 — always slower than the attack.'),
    leadSeconds: z.number().min(0).optional().describe('Start dropping before the phrase (default 0.15).'),
    holdSeconds: z.number().min(0).optional().describe('Stay down past the last word (default 0.25).'),
    mergeGapSeconds: z
      .number()
      .min(0)
      .optional()
      .describe('Pauses shorter than this are breaths, not breaks (default 1.2).'),
  }),
  z.object({
    op: z.literal('instantiate_template'),
    opId,
    template: z
      .union([
        z
          .string()
          .min(1)
          .describe(
            'A template in <project>/templates/, named by file name, id (sgt_…) or name — the host ' +
              'loads it, so you never paste a design into an op. An unknown name lists what IS there.',
          ),
        z
          .record(z.string(), z.unknown())
          .describe('An inline .sgt object, validated by the template format validator.'),
      ])
      .describe('Which template to instantiate: a reference string (normal) or an inline .sgt object.'),
    at: timeInput.describe("Timeline time the template's zero lands at."),
    values: z
      .record(z.string(), z.union([z.string(), z.number()]))
      .optional()
      .describe('Slot key → value: text/colour strings, numbers, or a media id for a media slot.'),
    tracks: z
      .record(z.string(), z.string())
      .optional()
      .describe('Template lane id → an EXISTING track id. Unmapped lanes each get a new track.'),
    sequence: sequenceRef.optional(),
  }),
  z.object({
    op: z.literal('add_caption_track'),
    opId,
    sequence: sequenceRef.optional(),
    style: captionStyleInput,
    lang: z.string(),
    verticalPosition: z.number().min(0).max(1).optional(),
    items: z.array(captionWordInput),
  }),
  z.object({ op: z.literal('set_caption_style'), opId, captionTrack: z.string(), style: captionStyleInput }),
  z.object({ op: z.literal('remove_caption_track'), opId, captionTrack: z.string() }),
]);

export type EditOpInput = z.infer<typeof editOpInput>;

export function toEditOp(input: EditOpInput): EditOp {
  switch (input.op) {
    case 'create_multicam': {
      const out: Extract<EditOp, { op: 'create_multicam' }> = {
        op: 'create_multicam',
        angles: input.angles,
        track: input.track,
      };
      if (input.opId !== undefined) out.opId = input.opId;
      if (input.offsets !== undefined) out.offsets = input.offsets.map(toRational);
      if (input.start !== undefined) out.start = toRational(input.start);
      if (input.name !== undefined) out.name = input.name;
      if (input.audioAngle !== undefined) out.audioAngle = input.audioAngle;
      return out;
    }
    case 'set_multicam_angle': {
      const out: Extract<EditOp, { op: 'set_multicam_angle' }> = {
        op: 'set_multicam_angle',
        clip: input.clip,
        angle: input.angle,
      };
      if (input.opId !== undefined) out.opId = input.opId;
      if (input.at !== undefined) out.at = toRational(input.at);
      return out;
    }
    case 'add_track': {
      const out: Extract<EditOp, { op: 'add_track' }> = { op: 'add_track', kind: input.kind };
      if (input.opId !== undefined) out.opId = input.opId;
      if (input.name !== undefined) out.name = input.name;
      if (input.sequence !== undefined) out.sequence = input.sequence;
      if (input.bus !== undefined) out.bus = input.bus;
      return out;
    }
    case 'create_sequence': {
      const out: Extract<EditOp, { op: 'create_sequence' }> = {
        op: 'create_sequence',
        name: input.name,
      };
      if (input.opId !== undefined) out.opId = input.opId;
      if (input.width !== undefined) out.width = input.width;
      if (input.height !== undefined) out.height = input.height;
      if (input.fps !== undefined) out.fps = input.fps;
      if (input.sampleRate !== undefined) out.sampleRate = input.sampleRate;
      if (input.activate !== undefined) out.activate = input.activate;
      return out;
    }
    case 'delete_sequence':
    case 'set_active_sequence': {
      const out: Extract<EditOp, { op: 'delete_sequence' | 'set_active_sequence' }> = {
        op: input.op,
        sequence: input.sequence,
      };
      if (input.opId !== undefined) out.opId = input.opId;
      return out;
    }
    case 'set_sequence_props': {
      const out: Extract<EditOp, { op: 'set_sequence_props' }> = {
        op: 'set_sequence_props',
        sequence: input.sequence,
      };
      if (input.opId !== undefined) out.opId = input.opId;
      if (input.name !== undefined) out.name = input.name;
      if (input.width !== undefined) out.width = input.width;
      if (input.height !== undefined) out.height = input.height;
      if (input.fps !== undefined) out.fps = input.fps;
      if (input.sampleRate !== undefined) out.sampleRate = input.sampleRate;
      if (input.bitDepth !== undefined) out.bitDepth = input.bitDepth;
      if (input.workingSpace !== undefined) out.workingSpace = input.workingSpace;
      if (input.outputSpace !== undefined) out.outputSpace = input.outputSpace;
      if (input.linearBlending !== undefined) out.linearBlending = input.linearBlending;
      if (input.startTimecode !== undefined) out.startTimecode = input.startTimecode;
      return out;
    }
    case 'set_media_props': {
      const out: Extract<EditOp, { op: 'set_media_props' }> = {
        op: 'set_media_props',
        media: input.media,
      };
      if (input.opId !== undefined) out.opId = input.opId;
      if (input.inputSpace !== undefined) out.inputSpace = input.inputSpace;
      if (input.alphaMode !== undefined) out.alphaMode = input.alphaMode;
      if (input.startTimecode !== undefined) out.startTimecode = input.startTimecode;
      return out;
    }
    case 'add_nested_clip': {
      const out: Extract<EditOp, { op: 'add_nested_clip' }> = {
        op: 'add_nested_clip',
        track: input.track,
        sequence: input.sequence,
        start: toRational(input.start),
      };
      if (input.opId !== undefined) out.opId = input.opId;
      if (input.in !== undefined) out.in = toRational(input.in);
      if (input.dur !== undefined) out.dur = toRational(input.dur);
      return out;
    }
    case 'add_clip': {
      const out: Extract<EditOp, { op: 'add_clip' }> = {
        op: 'add_clip',
        track: input.track,
        media: input.media,
        start: toRational(input.start),
      };
      if (input.opId !== undefined) out.opId = input.opId;
      if (input.in !== undefined) out.in = toRational(input.in);
      if (input.dur !== undefined) out.dur = toRational(input.dur);
      if (input.linkAudio !== undefined) out.linkAudio = input.linkAudio;
      if (input.audioTrack !== undefined) out.audioTrack = input.audioTrack;
      return out;
    }
    case 'move_clip': {
      const out: Extract<EditOp, { op: 'move_clip' }> = {
        op: 'move_clip',
        clip: input.clip,
        start: toRational(input.start),
      };
      if (input.opId !== undefined) out.opId = input.opId;
      if (input.track !== undefined) out.track = input.track;
      if (input.unlinked !== undefined) out.unlinked = input.unlinked;
      return out;
    }
    case 'trim_clip': {
      const out: Extract<EditOp, { op: 'trim_clip' }> = {
        op: 'trim_clip',
        clip: input.clip,
        edge: input.edge,
        to: toRational(input.to),
      };
      if (input.opId !== undefined) out.opId = input.opId;
      if (input.ripple !== undefined) out.ripple = input.ripple;
      if (input.unlinked !== undefined) out.unlinked = input.unlinked;
      return out;
    }
    case 'split_clip': {
      const out: Extract<EditOp, { op: 'split_clip' }> = {
        op: 'split_clip',
        clip: input.clip,
        at: toRational(input.at),
      };
      if (input.opId !== undefined) out.opId = input.opId;
      if (input.unlinked !== undefined) out.unlinked = input.unlinked;
      return out;
    }
    case 'delete_clip': {
      const out: Extract<EditOp, { op: 'delete_clip' }> = { op: 'delete_clip', clip: input.clip };
      if (input.opId !== undefined) out.opId = input.opId;
      if (input.ripple !== undefined) out.ripple = input.ripple;
      if (input.unlinked !== undefined) out.unlinked = input.unlinked;
      return out;
    }
    case 'link_clips': {
      const out: Extract<EditOp, { op: 'link_clips' }> = { op: 'link_clips', clips: input.clips };
      if (input.opId !== undefined) out.opId = input.opId;
      return out;
    }
    case 'unlink_clips': {
      const out: Extract<EditOp, { op: 'unlink_clips' }> = { op: 'unlink_clips', clips: input.clips };
      if (input.opId !== undefined) out.opId = input.opId;
      return out;
    }
    case 'relink_media': {
      const out: Extract<EditOp, { op: 'relink_media' }> = {
        op: 'relink_media',
        media: input.media,
        path: input.path,
      };
      if (input.opId !== undefined) out.opId = input.opId;
      if (input.sizeBytes !== undefined) out.sizeBytes = input.sizeBytes;
      return out;
    }
    case 'set_param_link': {
      const out: Extract<EditOp, { op: 'set_param_link' }> = {
        op: 'set_param_link',
        effect: input.effect,
        param: input.param,
        from: input.from,
      };
      if (input.opId !== undefined) out.opId = input.opId;
      if (input.source !== undefined) out.source = input.source;
      if (input.scale !== undefined) out.scale = input.scale;
      if (input.offset !== undefined) out.offset = input.offset;
      return out;
    }
    case 'set_clip_props': {
      const out: Extract<EditOp, { op: 'set_clip_props' }> = { op: 'set_clip_props', clip: input.clip };
      if (input.opId !== undefined) out.opId = input.opId;
      if (input.crop !== undefined) {
        out.crop =
          input.crop === null
            ? null
            : {
                left: input.crop.left,
                top: input.crop.top,
                right: input.crop.right,
                bottom: input.crop.bottom,
                radius: input.crop.radius,
                // exactOptionalPropertyTypes: omit feather rather than store undefined.
                ...(input.crop.feather !== undefined ? { feather: input.crop.feather } : {}),
                ...(input.crop.zoom !== undefined ? { zoom: input.crop.zoom } : {}),
              };
      }
      if (input.speed !== undefined) out.speed = toRational(input.speed);
      if (input.volume !== undefined) out.volume = input.volume;
      if (input.blend !== undefined) out.blend = input.blend as never;
      if (input.mask !== undefined) {
        out.mask =
          input.mask === null
            ? null
            : {
                shape: input.mask.shape,
                x: input.mask.x,
                y: input.mask.y,
                width: input.mask.width,
                height: input.mask.height,
                ...(input.mask.feather !== undefined ? { feather: input.mask.feather } : {}),
                ...(input.mask.inverted !== undefined ? { inverted: input.mask.inverted } : {}),
              };
      }
      if (input.trackMatte !== undefined) {
        out.trackMatte =
          input.trackMatte === null
            ? null
            : { source: input.trackMatte.source, mode: input.trackMatte.mode };
      }
      return out;
    }
    case 'add_effect': {
      const out: Extract<EditOp, { op: 'add_effect' }> = {
        op: 'add_effect',
        clip: input.clip,
        type: input.type,
        params: input.params,
      };
      if (input.opId !== undefined) out.opId = input.opId;
      return out;
    }
    case 'set_effect_params': {
      const out: Extract<EditOp, { op: 'set_effect_params' }> = {
        op: 'set_effect_params',
        effect: input.effect,
        params: input.params,
      };
      if (input.opId !== undefined) out.opId = input.opId;
      if (input.merge !== undefined) out.merge = input.merge;
      return out;
    }
    case 'remove_effect': {
      const out: Extract<EditOp, { op: 'remove_effect' }> = {
        op: 'remove_effect',
        effect: input.effect,
      };
      if (input.opId !== undefined) out.opId = input.opId;
      return out;
    }
    case 'add_transition': {
      const out: Extract<EditOp, { op: 'add_transition' }> = {
        op: 'add_transition',
        fromClip: input.fromClip,
        kind: input.kind,
      };
      if (input.dur !== undefined) out.dur = toRational(input.dur);
      if (input.opId !== undefined) out.opId = input.opId;
      return out;
    }
    case 'slip_clip': {
      const out: Extract<EditOp, { op: 'slip_clip' }> = {
        op: 'slip_clip',
        clip: input.clip,
        delta: toRational(input.delta),
      };
      if (input.opId !== undefined) out.opId = input.opId;
      return out;
    }
    case 'slide_clip': {
      const out: Extract<EditOp, { op: 'slide_clip' }> = {
        op: 'slide_clip',
        clip: input.clip,
        delta: toRational(input.delta),
      };
      if (input.opId !== undefined) out.opId = input.opId;
      return out;
    }
    case 'ramp_speed': {
      const out: Extract<EditOp, { op: 'ramp_speed' }> = {
        op: 'ramp_speed',
        clip: input.clip,
        segments: input.segments.map((s) => ({ speed: toRational(s.speed), dur: toRational(s.dur) })),
      };
      if (input.ripple !== undefined) out.ripple = input.ripple;
      if (input.opId !== undefined) out.opId = input.opId;
      return out;
    }
    case 'set_animation': {
      const out: Extract<EditOp, { op: 'set_animation' }> = {
        op: 'set_animation',
        effect: input.effect,
        param: input.param,
        keyframes: input.keyframes.map((k) => ({
          t: toRational(k.t),
          value: k.value,
          ...(k.ease !== undefined ? { ease: k.ease } : {}),
          ...(k.bezier !== undefined
            ? { bezier: [k.bezier[0]!, k.bezier[1]!, k.bezier[2]!, k.bezier[3]!] as [number, number, number, number] }
            : {}),
        })),
      };
      if (input.opId !== undefined) out.opId = input.opId;
      return out;
    }
    case 'remove_animation': {
      const out: Extract<EditOp, { op: 'remove_animation' }> = {
        op: 'remove_animation',
        animation: input.animation,
      };
      if (input.opId !== undefined) out.opId = input.opId;
      return out;
    }
    case 'add_text_clip': {
      const out: Extract<EditOp, { op: 'add_text_clip' }> = {
        op: 'add_text_clip',
        track: input.track,
        start: toRational(input.start),
        text: input.text,
      };
      if (input.dur !== undefined) out.dur = toRational(input.dur);
      if (input.fontSize !== undefined) out.fontSize = input.fontSize;
      if (input.color !== undefined) out.color = input.color;
      if (input.x !== undefined) out.x = input.x;
      if (input.y !== undefined) out.y = input.y;
      if (input.opId !== undefined) out.opId = input.opId;
      return out;
    }
    case 'add_adjustment_clip': {
      const out: Extract<EditOp, { op: 'add_adjustment_clip' }> = {
        op: 'add_adjustment_clip',
        track: input.track,
        start: toRational(input.start),
      };
      if (input.dur !== undefined) out.dur = toRational(input.dur);
      if (input.opId !== undefined) out.opId = input.opId;
      return out;
    }
    case 'add_solid_clip': {
      const out: Extract<EditOp, { op: 'add_solid_clip' }> = {
        op: 'add_solid_clip',
        track: input.track,
        start: toRational(input.start),
      };
      if (input.dur !== undefined) out.dur = toRational(input.dur);
      if (input.color !== undefined) out.color = input.color;
      if (input.opacity !== undefined) out.opacity = input.opacity;
      if (input.opId !== undefined) out.opId = input.opId;
      return out;
    }
    case 'add_shape_clip': {
      const out: Extract<EditOp, { op: 'add_shape_clip' }> = {
        op: 'add_shape_clip',
        track: input.track,
        start: toRational(input.start),
        shape: input.shape,
      };
      if (input.dur !== undefined) out.dur = toRational(input.dur);
      // exactOptionalPropertyTypes: copy only the keys that were supplied.
      for (const key of [
        'width',
        'height',
        'x',
        'y',
        'rotation',
        'opacity',
        'fillOpacity',
        'strokeWidth',
        'radius',
        'radiusTopLeft',
        'radiusTopRight',
        'radiusBottomRight',
        'radiusBottomLeft',
        'points',
        'innerRadius',
      ] as const) {
        const value = input[key];
        if (value !== undefined) out[key] = value;
      }
      if (input.fillColor !== undefined) out.fillColor = input.fillColor;
      if (input.strokeColor !== undefined) out.strokeColor = input.strokeColor;
      if (input.opId !== undefined) out.opId = input.opId;
      return out;
    }
    case 'add_text_animator': {
      const out: Extract<EditOp, { op: 'add_text_animator' }> = {
        op: 'add_text_animator',
        clip: input.clip,
      };
      for (const key of [
        'selectorStart',
        'selectorEnd',
        'selectorOffset',
        'selectorEaseHigh',
        'selectorEaseLow',
        'x',
        'y',
        'scale',
        'rotation',
        'opacity',
        'tracking',
      ] as const) {
        const value = input[key];
        if (value !== undefined) out[key] = value;
      }
      if (input.selectorUnits !== undefined) out.selectorUnits = input.selectorUnits;
      if (input.selectorShape !== undefined) out.selectorShape = input.selectorShape;
      if (input.fillColor !== undefined) out.fillColor = input.fillColor;
      if (input.opId !== undefined) out.opId = input.opId;
      return out;
    }
    case 'add_kinetic_captions': {
      const out: Extract<EditOp, { op: 'add_kinetic_captions' }> = {
        op: 'add_kinetic_captions',
        track: input.track,
        style: input.style,
        words: input.words.map((w) => ({
          text: w.text,
          start: toRational(w.start),
          dur: toRational(w.dur),
        })),
      };
      if (input.fontSize !== undefined) out.fontSize = input.fontSize;
      if (input.color !== undefined) out.color = input.color;
      if (input.x !== undefined) out.x = input.x;
      if (input.y !== undefined) out.y = input.y;
      if (input.opId !== undefined) out.opId = input.opId;
      return out;
    }
    case 'set_transition': {
      const out: Extract<EditOp, { op: 'set_transition' }> = {
        op: 'set_transition',
        transition: input.transition,
      };
      if (input.kind !== undefined) out.kind = input.kind;
      if (input.dur !== undefined) out.dur = toRational(input.dur);
      if (input.opId !== undefined) out.opId = input.opId;
      return out;
    }
    case 'remove_transition': {
      const out: Extract<EditOp, { op: 'remove_transition' }> = {
        op: 'remove_transition',
        transition: input.transition,
      };
      if (input.opId !== undefined) out.opId = input.opId;
      return out;
    }
    case 'set_track_props': {
      const out: Extract<EditOp, { op: 'set_track_props' }> = { op: 'set_track_props', track: input.track };
      if (input.muted !== undefined) out.muted = input.muted;
      if (input.locked !== undefined) out.locked = input.locked;
      if (input.solo !== undefined) out.solo = input.solo;
      if (input.targeted !== undefined) out.targeted = input.targeted;
      if (input.gainDb !== undefined) out.gainDb = input.gainDb;
      if (input.pan !== undefined) out.pan = input.pan;
      if (input.fx !== undefined) out.fx = input.fx;
      if (input.output !== undefined) out.output = input.output;
      if (input.bus !== undefined) out.bus = input.bus;
      if (input.opId !== undefined) out.opId = input.opId;
      return out;
    }
    case 'add_marker': {
      const out: Extract<EditOp, { op: 'add_marker' }> = {
        op: 'add_marker',
        time: toRational(input.time),
      };
      if (input.clip !== undefined) out.clip = input.clip;
      if (input.sequence !== undefined) out.sequence = input.sequence;
      if (input.name !== undefined) out.name = input.name;
      if (input.color !== undefined) out.color = input.color;
      if (input.dur !== undefined) out.dur = toRational(input.dur);
      if (input.comment !== undefined) out.comment = input.comment;
      if (input.opId !== undefined) out.opId = input.opId;
      return out;
    }
    case 'add_markers': {
      const out: Extract<EditOp, { op: 'add_markers' }> = {
        op: 'add_markers',
        markers: input.markers.map((m) => ({
          time: toRational(m.time),
          ...(m.clip !== undefined ? { clip: m.clip } : {}),
          ...(m.name !== undefined ? { name: m.name } : {}),
          ...(m.color !== undefined ? { color: m.color } : {}),
          ...(m.dur !== undefined ? { dur: toRational(m.dur) } : {}),
          ...(m.comment !== undefined ? { comment: m.comment } : {}),
        })),
      };
      if (input.clip !== undefined) out.clip = input.clip;
      if (input.sequence !== undefined) out.sequence = input.sequence;
      if (input.color !== undefined) out.color = input.color;
      if (input.namePrefix !== undefined) out.namePrefix = input.namePrefix;
      if (input.opId !== undefined) out.opId = input.opId;
      return out;
    }
    case 'set_marker': {
      const out: Extract<EditOp, { op: 'set_marker' }> = { op: 'set_marker', marker: input.marker };
      if (input.time !== undefined) out.time = toRational(input.time);
      if (input.name !== undefined) out.name = input.name;
      if (input.color !== undefined) out.color = input.color;
      if (input.dur !== undefined) out.dur = input.dur === null ? null : toRational(input.dur);
      if (input.comment !== undefined) out.comment = input.comment;
      if (input.opId !== undefined) out.opId = input.opId;
      return out;
    }
    case 'remove_marker': {
      const out: Extract<EditOp, { op: 'remove_marker' }> = { op: 'remove_marker', marker: input.marker };
      if (input.opId !== undefined) out.opId = input.opId;
      return out;
    }
    case 'set_marks': {
      const out: Extract<EditOp, { op: 'set_marks' }> = { op: 'set_marks' };
      if (input.sequence !== undefined) out.sequence = input.sequence;
      if (input.in !== undefined) out.in = input.in === null ? null : toRational(input.in);
      if (input.out !== undefined) out.out = input.out === null ? null : toRational(input.out);
      if (input.opId !== undefined) out.opId = input.opId;
      return out;
    }
    case 'insert_edit':
    case 'overwrite_edit': {
      const out: Extract<EditOp, { op: 'insert_edit' | 'overwrite_edit' }> = {
        op: input.op,
        track: input.track,
        media: input.media,
      };
      if (input.in !== undefined) out.in = toRational(input.in);
      if (input.dur !== undefined) out.dur = toRational(input.dur);
      if (input.opId !== undefined) out.opId = input.opId;
      if (input.linkAudio !== undefined) out.linkAudio = input.linkAudio;
      if (input.audioTrack !== undefined) out.audioTrack = input.audioTrack;
      return out;
    }
    case 'duck_audio': {
      const out: Extract<EditOp, { op: 'duck_audio' }> = {
        op: 'duck_audio',
        clip: input.clip,
        speech: input.speech.map((r) => ({ start: toRational(r.start), dur: toRational(r.dur) })),
      };
      for (const key of [
        'duckDb',
        'baseDb',
        'attackSeconds',
        'releaseSeconds',
        'leadSeconds',
        'holdSeconds',
        'mergeGapSeconds',
      ] as const) {
        const value = input[key];
        if (value !== undefined) out[key] = value;
      }
      if (input.opId !== undefined) out.opId = input.opId;
      return out;
    }
    case 'instantiate_template': {
      if (typeof input.template === 'string') {
        // resolveOps (mcp/src/templates.ts) turns a reference into the design
        // before ops reach here. Reaching this branch means an apply_edits
        // entry point skipped that pre-pass — a wiring bug, not a user error.
        throw new Error(
          `instantiate_template's template reference "${input.template}" was not resolved — ` +
            'the apply_edits entry point must run resolveOps() from @sangam/mcp/templates',
        );
      }
      const out: Extract<EditOp, { op: 'instantiate_template' }> = {
        op: 'instantiate_template',
        // The template format's own validator (validateTemplate, run inside
        // applyTemplate) is the authority here — re-describing the whole .sgt
        // schema in zod would be two sources of truth for one format.
        template: input.template as unknown as Extract<EditOp, { op: 'instantiate_template' }>['template'],
        at: toRational(input.at),
      };
      if (input.values !== undefined) out.values = input.values;
      if (input.tracks !== undefined) out.tracks = input.tracks;
      if (input.sequence !== undefined) out.sequence = input.sequence;
      if (input.opId !== undefined) out.opId = input.opId;
      return out;
    }
    case 'add_caption_track': {
      const out: Extract<EditOp, { op: 'add_caption_track' }> = {
        op: 'add_caption_track',
        style: input.style,
        lang: input.lang,
        items: input.items.map((w) => ({
          text: w.text,
          start: toRational(w.start),
          dur: toRational(w.dur),
          line: w.line ?? 0,
        })),
      };
      if (input.opId !== undefined) out.opId = input.opId;
      if (input.sequence !== undefined) out.sequence = input.sequence;
      if (input.verticalPosition !== undefined) out.verticalPosition = input.verticalPosition;
      return out;
    }
    case 'set_caption_style': {
      const out: Extract<EditOp, { op: 'set_caption_style' }> = {
        op: 'set_caption_style',
        captionTrack: input.captionTrack,
        style: input.style,
      };
      if (input.opId !== undefined) out.opId = input.opId;
      return out;
    }
    case 'remove_caption_track': {
      const out: Extract<EditOp, { op: 'remove_caption_track' }> = {
        op: 'remove_caption_track',
        captionTrack: input.captionTrack,
      };
      if (input.opId !== undefined) out.opId = input.opId;
      return out;
    }
  }
}
