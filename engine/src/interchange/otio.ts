/**
 * OpenTimelineIO export (Doc 01 §6: "export timelines to OpenTimelineIO for
 * DaVinci Resolve / Premiere handoff. Pros will not adopt a walled garden;
 * this de-risks trying us").
 *
 * ## EXPORT ONLY. There is no importer, and this is not a round trip.
 *
 * A `.sangam` document that goes out as `.otio` and comes back is not the same
 * document: everything below in `dropped` is gone. The file exists so an
 * editor can take a cut we made and finish it somewhere else — that is the
 * whole promise, and pretending to more would be worse than not shipping it.
 * The result therefore reports what it could not carry, entity by entity;
 * **that list is as much the deliverable as the file is.**
 *
 * ## Why the schema is written by hand instead of taking a dependency
 *
 * OpenTimelineIO is ASWF Apache-2.0, so the licence screen (Doc 02 §7) has no
 * objection — this is an architecture call, not a licence one:
 *
 *  - The reference implementation is Python/C++. The engine is TypeScript.
 *    Using it would mean routing a pure data transform through the Python
 *    ai-worker sidecar, i.e. adding a process boundary and a `pip install` to
 *    a feature whose whole job is "this button always works, offline, on a
 *    machine that never installed the AI extras".
 *  - Writing is a fraction of the format. We emit nine schema types
 *    (Timeline, Stack, Track, Clip, Gap, Transition, ExternalReference,
 *    MissingReference, LinearTimeWarp, plus RationalTime/TimeRange). Reading
 *    arbitrary OTIO — the hard half, and the reason the library exists — is
 *    not something export needs to do.
 *  - The serialization is documented and stable: every object carries a
 *    versioned `OTIO_SCHEMA` string, and the reference implementation upgrades
 *    older ones on read, so a file written to today's shape stays readable.
 *  - Rational time lines up exactly. OTIO's `RationalTime {value, rate}` is
 *    `{num, den}` in a different order, which is why this export can be exact
 *    instead of approximate.
 *
 * The output IS checked against the reference implementation:
 * `engine/scripts/verify-otio.mjs` writes a sample and parses it with
 * `opentimelineio` if a Python that has it is available (see
 * docs/engineering/interchange.md for the recorded run).
 */

import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeFile } from 'node:fs/promises';
import {
  cmp,
  sequenceOrActive,
  toSeconds,
  type Clip,
  type MarkerColor,
  type SangamDocument,
  type Track,
  type TransitionKind,
} from '@sangam/formats';
import { sequenceDuration } from '../timeline.js';

/* ------------------------------------------------------------------------ */
/* The subset of the OTIO schema we write                                    */
/* ------------------------------------------------------------------------ */

export interface OtioRationalTime {
  OTIO_SCHEMA: 'RationalTime.1';
  rate: number;
  value: number;
}

export interface OtioTimeRange {
  OTIO_SCHEMA: 'TimeRange.1';
  duration: OtioRationalTime;
  start_time: OtioRationalTime;
}

export interface OtioMarker {
  OTIO_SCHEMA: 'Marker.2';
  metadata: Record<string, unknown>;
  name: string;
  color: string;
  marked_range: OtioTimeRange;
  comment: string | null;
}

export interface OtioMediaReference {
  OTIO_SCHEMA: 'ExternalReference.1' | 'MissingReference.1';
  metadata: Record<string, unknown>;
  name: string;
  available_range: OtioTimeRange | null;
  available_image_bounds: null;
  target_url?: string;
}

export interface OtioLinearTimeWarp {
  OTIO_SCHEMA: 'LinearTimeWarp.1';
  metadata: Record<string, unknown>;
  name: string;
  effect_name: 'LinearTimeWarp';
  enabled: true;
  time_scalar: number;
}

export interface OtioClip {
  OTIO_SCHEMA: 'Clip.2';
  metadata: Record<string, unknown>;
  name: string;
  source_range: OtioTimeRange;
  effects: OtioLinearTimeWarp[];
  markers: OtioMarker[];
  enabled: boolean;
  color: null;
  media_references: { DEFAULT_MEDIA: OtioMediaReference };
  active_media_reference_key: 'DEFAULT_MEDIA';
}

export interface OtioGap {
  OTIO_SCHEMA: 'Gap.1';
  metadata: Record<string, unknown>;
  name: string;
  source_range: OtioTimeRange;
  effects: [];
  markers: [];
  enabled: true;
  color: null;
}

export interface OtioTransition {
  OTIO_SCHEMA: 'Transition.1';
  metadata: Record<string, unknown>;
  name: string;
  in_offset: OtioRationalTime;
  out_offset: OtioRationalTime;
  transition_type: string;
}

export type OtioChild = OtioClip | OtioGap | OtioTransition;

export interface OtioTrack {
  OTIO_SCHEMA: 'Track.1';
  metadata: Record<string, unknown>;
  name: string;
  source_range: null;
  effects: [];
  markers: [];
  enabled: boolean;
  color: null;
  children: OtioChild[];
  kind: 'Video' | 'Audio';
}

export interface OtioStack {
  OTIO_SCHEMA: 'Stack.1';
  metadata: Record<string, unknown>;
  name: 'tracks';
  source_range: null;
  effects: [];
  markers: OtioMarker[];
  enabled: true;
  color: null;
  children: OtioTrack[];
}

export interface OtioTimeline {
  OTIO_SCHEMA: 'Timeline.1';
  metadata: Record<string, unknown>;
  name: string;
  global_start_time: OtioRationalTime;
  tracks: OtioStack;
}

/* ------------------------------------------------------------------------ */

export interface OtioExportOptions {
  /**
   * Timebase for every RationalTime. Default: the sequence frame rate, which
   * is what an NLE expects. Pass 1000 to keep millisecond-authored times exact
   * at the cost of a rate no editor will recognise.
   */
  rate?: number;
  /** Timeline name (default: the project name). */
  name?: string;
  /** Directory relative media paths resolve against, for `file://` URLs. */
  baseDir?: string;
  /** Which timeline to export (id or name); default: the active one. */
  sequence?: string;
}

/** One class of thing that did not survive the conversion. */
export interface OtioDrop {
  /** Machine tag, e.g. 'effects', 'captions', 'crop'. */
  kind: string;
  count: number;
  /** What was lost and what to do about it. */
  detail: string;
}

export interface OtioExportResult {
  timeline: OtioTimeline;
  /** The `.otio` file content. */
  json: string;
  /** Every drop, plus conversion notes, as sentences. */
  warnings: string[];
  dropped: OtioDrop[];
  /** Always false. OTIO export is one-way — see the module doc. */
  roundTrip: false;
}

/**
 * Our transition catalog against OTIO's. OTIO's core vocabulary has exactly
 * ONE named type (`SMPTE_Dissolve`) plus `Custom`; wipes, slides and the
 * CapCut-trendy set have no standard representation, so they go out as Custom
 * carrying their Sangam kind in metadata and are reported.
 */
const OTIO_DISSOLVE_KINDS = new Set<TransitionKind>(['crossfade', 'dissolve']);

/** Our marker palette against OTIO's MarkerColor enum — every one maps. */
const OTIO_MARKER_COLOR: Record<MarkerColor, string> = {
  white: 'WHITE',
  cyan: 'CYAN',
  green: 'GREEN',
  yellow: 'YELLOW',
  orange: 'ORANGE',
  purple: 'PURPLE',
  blue: 'BLUE',
};

/** Round away float noise so a frame-aligned time serialises as an integer. */
function tidy(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}

function rtime(seconds: number, rate: number): OtioRationalTime {
  return { OTIO_SCHEMA: 'RationalTime.1', rate, value: tidy(seconds * rate) };
}

function trange(startSeconds: number, durSeconds: number, rate: number): OtioTimeRange {
  return {
    OTIO_SCHEMA: 'TimeRange.1',
    duration: rtime(durSeconds, rate),
    start_time: rtime(startSeconds, rate),
  };
}

function targetUrl(path: string, baseDir?: string): { url: string; relative: boolean } {
  if (isAbsolute(path)) return { url: pathToFileURL(path).href, relative: false };
  if (baseDir !== undefined) return { url: pathToFileURL(join(baseDir, path)).href, relative: false };
  return { url: path, relative: true };
}

function clipsByStart(doc: SangamDocument, track: Track): Clip[] {
  return track.clips
    .map((cid) => doc.clips[cid])
    .filter((c): c is Clip => c !== undefined)
    .sort((a, b) => cmp(a.start, b.start));
}

/**
 * Convert a document into an OTIO timeline.
 *
 * What maps, and how:
 *
 * | Sangam | OTIO |
 * |---|---|
 * | track (video bottom-up, then audio) | `Track.1` with `kind` Video/Audio, in the same order — OTIO stacks bottom-first too |
 * | track.muted | `Track.enabled = false` (Premiere's track-output eye) |
 * | clip | `Clip.2` with a `source_range` of `{in, dur}` |
 * | hole between clips | an explicit `Gap.1` — OTIO tracks are contiguous |
 * | media | `ExternalReference.1` with a `file://` URL + `available_range` |
 * | clip.speed | `LinearTimeWarp.1` with `time_scalar` |
 * | transition on a cut | `Transition.1` between the two items, `in_offset = out_offset = dur/2`, which IS our centred-on-the-cut model |
 * | sequence marker | `Marker.2` on the top-level stack, colour and comment included |
 * | text / shape / adjustment layer | `Clip.2` over a `MissingReference.1`, named, so the timing survives even though the content cannot |
 */
export function toOtio(doc: SangamDocument, options: OtioExportOptions = {}): OtioExportResult {
  // One sequence per .otio file: OTIO's Timeline IS one timeline, and an
  // editor importing "the project" expects the one you were looking at.
  const seq = sequenceOrActive(doc, options.sequence);
  const rate = options.rate ?? seq.settings.fps.num / seq.settings.fps.den;
  if (!Number.isFinite(rate) || rate <= 0) {
    throw new Error(`otio: rate must be a positive number, got ${String(rate)}`);
  }
  const warnings: string[] = [];
  const dropped: OtioDrop[] = [];
  const drop = (kind: string, count: number, detail: string): void => {
    if (count <= 0) return;
    dropped.push({ kind, count, detail });
    warnings.push(detail);
  };

  let offGrid = 0;
  let edits = 0;
  const checkGrid = (seconds: number): void => {
    edits++;
    const frames = seconds * rate;
    if (Math.abs(frames - Math.round(frames)) > 1e-6) offGrid++;
  };

  const effectTypes = new Set<string>();
  let effectCount = 0;
  let cropCount = 0;
  let maskCount = 0;
  let blendCount = 0;
  let matteCount = 0;
  let volumeCount = 0;
  let virtualCount = 0;
  let relativePaths = 0;
  let customTransitions = 0;

  const tracks: OtioTrack[] = [];
  for (const track of seq.tracks) {
    const children: OtioChild[] = [];
    let cursor = 0;
    const ordered = clipsByStart(doc, track);

    for (const clip of ordered) {
      const start = toSeconds(clip.start);
      const dur = toSeconds(clip.dur);
      checkGrid(start);
      checkGrid(start + dur);

      if (start - cursor > 1e-9) {
        children.push({
          OTIO_SCHEMA: 'Gap.1',
          metadata: {},
          name: '',
          source_range: trange(0, start - cursor, rate),
          effects: [],
          markers: [],
          enabled: true,
          color: null,
        });
      }

      const media = doc.media[clip.media];
      const virtual =
        media !== undefined &&
        (media.kind === 'text' ||
          media.kind === 'shape' ||
          media.kind === 'solid' ||
          media.kind === 'adjustment');
      if (virtual) virtualCount++;

      let name = media ? (media.path.split(/[\\/]/).pop() ?? media.path) : clip.id;
      let reference: OtioMediaReference;
      if (media === undefined || virtual) {
        // A layer with no file behind it. MissingReference keeps the item (and
        // therefore the timing and the lane) rather than silently becoming a
        // gap, and the name says what it was.
        const label = describeVirtual(doc, clip, media?.kind);
        name = label;
        reference = {
          OTIO_SCHEMA: 'MissingReference.1',
          metadata: { sangam: { kind: media?.kind ?? 'unknown', clip: clip.id } },
          name: label,
          available_range: null,
          available_image_bounds: null,
        };
      } else {
        const { url, relative } = targetUrl(media.path, options.baseDir);
        if (relative) relativePaths++;
        reference = {
          OTIO_SCHEMA: 'ExternalReference.1',
          metadata: {},
          name: '',
          available_range: trange(0, toSeconds(media.dur), rate),
          available_image_bounds: null,
          target_url: url,
        };
      }

      const effects: OtioLinearTimeWarp[] = [];
      if (clip.speed.num !== clip.speed.den) {
        effects.push({
          OTIO_SCHEMA: 'LinearTimeWarp.1',
          metadata: {},
          name: 'speed',
          effect_name: 'LinearTimeWarp',
          enabled: true,
          time_scalar: tidy(clip.speed.num / clip.speed.den),
        });
      }

      for (const fxId of clip.fx) {
        const effect = doc.effects[fxId];
        if (effect === undefined) continue;
        effectCount++;
        effectTypes.add(effect.type);
      }
      if (clip.crop !== undefined) cropCount++;
      if (clip.mask !== undefined) maskCount++;
      if (clip.blend !== undefined && clip.blend !== 'normal') blendCount++;
      if (clip.trackMatte !== undefined) matteCount++;
      if (clip.volume !== 1) volumeCount++;

      children.push({
        OTIO_SCHEMA: 'Clip.2',
        metadata: {
          // Everything OTIO has no home for is recorded rather than deleted:
          // it costs nothing, it makes the file self-describing, and it is
          // what a future importer would need.
          sangam: {
            clip: clip.id,
            volume: clip.volume,
            ...(clip.blend !== undefined ? { blend: clip.blend } : {}),
            ...(clip.crop !== undefined ? { crop: clip.crop } : {}),
            ...(clip.mask !== undefined ? { mask: clip.mask } : {}),
            ...(clip.trackMatte !== undefined ? { trackMatte: clip.trackMatte } : {}),
            ...(clip.fx.length > 0
              ? { effects: clip.fx.map((id) => doc.effects[id]?.type).filter((t) => t !== undefined) }
              : {}),
          },
        },
        name,
        source_range: trange(toSeconds(clip.in), dur, rate),
        effects,
        markers: [],
        enabled: true,
        color: null,
        media_references: { DEFAULT_MEDIA: reference },
        active_media_reference_key: 'DEFAULT_MEDIA',
      });
      cursor = start + dur;

      // A transition sits BETWEEN the two items in an OTIO track, overlapping
      // both by its offsets — exactly our centred-on-the-cut model, so the
      // clips keep their full durations on both sides.
      const transition = Object.values(doc.transitions ?? {}).find(
        (tr) => tr.track === track.id && tr.fromClip === clip.id,
      );
      if (transition !== undefined) {
        const half = toSeconds(transition.dur) / 2;
        const dissolve = OTIO_DISSOLVE_KINDS.has(transition.kind);
        if (!dissolve) customTransitions++;
        children.push({
          OTIO_SCHEMA: 'Transition.1',
          metadata: { sangam: { kind: transition.kind, id: transition.id } },
          name: transition.kind,
          in_offset: rtime(half, rate),
          out_offset: rtime(half, rate),
          transition_type: dissolve ? 'SMPTE_Dissolve' : 'Custom',
        });
      }
    }

    tracks.push({
      OTIO_SCHEMA: 'Track.1',
      metadata: { sangam: { track: track.id, locked: track.locked, muted: track.muted } },
      name: track.name,
      source_range: null,
      effects: [],
      markers: [],
      // Premiere's track-output eye is OTIO's `enabled`.
      enabled: !track.muted,
      color: null,
      children,
      kind: track.kind === 'video' ? 'Video' : 'Audio',
    });
  }

  const markers: OtioMarker[] = Object.values(doc.markers ?? {})
    .sort((a, b) => cmp(a.time, b.time))
    .map((m) => ({
      OTIO_SCHEMA: 'Marker.2' as const,
      metadata: { sangam: { marker: m.id } },
      name: m.name,
      color: OTIO_MARKER_COLOR[m.color],
      marked_range: trange(toSeconds(m.time), m.dur !== undefined ? toSeconds(m.dur) : 0, rate),
      comment: m.comment ?? null,
    }));

  const timeline: OtioTimeline = {
    OTIO_SCHEMA: 'Timeline.1',
    metadata: {
      sangam: {
        project: doc.id,
        exportedBy: 'sangam',
        // Stated in the file itself, not only in the docs: nobody should read
        // this back expecting their grade to be in it.
        roundTrip: false,
        sequence: { id: seq.id, name: seq.name },
        settings: {
          width: seq.settings.width,
          height: seq.settings.height,
          fps: `${seq.settings.fps.num}/${seq.settings.fps.den}`,
          sampleRate: seq.settings.sampleRate,
        },
        ...(seq.marks !== undefined
          ? {
              marks: {
                in: seq.marks.in !== undefined ? toSeconds(seq.marks.in) : null,
                out: seq.marks.out !== undefined ? toSeconds(seq.marks.out) : null,
              },
            }
          : {}),
      },
    },
    name: options.name ?? (seq.id === doc.activeSequence ? doc.name : `${doc.name} — ${seq.name}`),
    global_start_time: rtime(0, rate),
    tracks: {
      OTIO_SCHEMA: 'Stack.1',
      metadata: {},
      name: 'tracks',
      source_range: null,
      effects: [],
      markers,
      enabled: true,
      color: null,
      children: tracks,
    },
  };

  /* --- What did NOT travel ---------------------------------------------- */

  drop(
    'effects',
    effectCount,
    `${effectCount} effect(s) dropped (${[...effectTypes].sort().join(', ')}): OTIO has no ` +
      `representation for colour, keying, transform, text or shape parameters. They are recorded in each ` +
      `clip's metadata.sangam.effects for reference, but no NLE will read them — re-grade in the target application.`,
  );
  drop(
    'animations',
    Object.keys(doc.animations ?? {}).length,
    `${Object.keys(doc.animations ?? {}).length} keyframe animation(s) dropped: they drive effect ` +
      `parameters, and the effects themselves do not travel.`,
  );
  const captionWords = seq.captionTracks.reduce((n, c) => n + c.items.length, 0);
  drop(
    'captions',
    seq.captionTracks.length,
    `${seq.captionTracks.length} caption track(s) (${captionWords} words) dropped: OTIO has no caption ` +
      `model. Export them as SRT alongside (start_export writeSrt) — every NLE imports that.`,
  );
  drop(
    'virtual_layers',
    virtualCount,
    `${virtualCount} text/shape/adjustment layer(s) have no source file, so they are placeholders ` +
      `(MissingReference) that keep their position and duration but draw nothing. Kinetic captions are ` +
      `made of these — send SRT instead if the target needs the words.`,
  );
  drop(
    'crop',
    cropCount,
    `${cropCount} clip crop(s) dropped: OTIO does not model geometry.`,
  );
  drop('mask', maskCount, `${maskCount} clip mask(s) dropped: OTIO does not model masks.`);
  drop('blend', blendCount, `${blendCount} clip blend mode(s) dropped: OTIO composites by stacking only.`);
  drop(
    'trackMatte',
    matteCount,
    `${matteCount} track matte(s) dropped: OTIO stacks tracks but has no way to say one CUTS ` +
      `another, so the matte source arrives as an ordinary opaque layer sitting on top of the ` +
      `thing it used to cut — a re-import will look wrong rather than merely plain.`,
  );
  drop(
    'volume',
    volumeCount,
    `${volumeCount} clip volume setting(s) dropped: OTIO's core schema has no audio gain. ` +
      `Levels are in metadata.sangam.volume.`,
  );
  drop(
    'custom_transitions',
    customTransitions,
    `${customTransitions} transition(s) are not dissolves (wipes, slides, the CapCut-trendy set) and OTIO ` +
      `names only SMPTE_Dissolve. They travel as transition_type "Custom" with their kind in metadata: ` +
      `position and duration survive, the look does not.`,
  );
  drop(
    'relative_paths',
    relativePaths,
    `${relativePaths} media path(s) are relative and no baseDir was given, so their target_url is not a ` +
      `file:// URL and the target application will have to relink.`,
  );
  if (offGrid > 0) {
    warnings.push(
      `${offGrid} of ${edits} edit point(s) are not on the ${rate} fps frame grid; they are written as ` +
        `fractional frames and the importing application will snap them.`,
    );
  }
  if (seq.marks !== undefined) {
    warnings.push('sequence in/out marks are kept in metadata only: OTIO has no marks on a timeline.');
  }

  return {
    timeline,
    json: `${JSON.stringify(timeline, null, 4)}\n`,
    warnings,
    dropped,
    roundTrip: false,
  };
}

/** Human label for a layer with no media file behind it. */
function describeVirtual(doc: SangamDocument, clip: Clip, kind: string | undefined): string {
  if (kind === 'adjustment') return 'Adjustment Layer';
  for (const fxId of clip.fx) {
    const effect = doc.effects[fxId];
    if (effect?.type === 'text.basic' && typeof effect.params['text'] === 'string') {
      return `Text: ${effect.params['text']}`;
    }
    if (effect?.type === 'shape.basic' && typeof effect.params['shape'] === 'string') {
      return `Shape: ${effect.params['shape']}`;
    }
  }
  return kind !== undefined ? `${kind} layer` : clip.id;
}

/** Convert and write a `.otio` file; returns the same report `toOtio` does. */
export async function writeOtio(
  doc: SangamDocument,
  outputPath: string,
  options: OtioExportOptions = {},
): Promise<OtioExportResult & { outputPath: string }> {
  const result = toOtio(doc, options);
  await writeFile(outputPath, result.json, 'utf8');
  return { ...result, outputPath };
}

/** Sequence length, for callers that want to report it next to the export. */
export function otioDurationSeconds(doc: SangamDocument, sequence?: string): number {
  return toSeconds(sequenceDuration(doc, sequenceOrActive(doc, sequence)));
}
