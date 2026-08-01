/**
 * Document validation: JSON Schema pass (structure) + referential integrity
 * pass (IDs resolve, tracks don't overlap). Errors are machine-readable so an
 * agent can read them and fix its own patch.
 */

import { Ajv2020 } from 'ajv/dist/2020.js';
import type { ErrorObject } from 'ajv';
import { SANGAM_SCHEMA_V2 } from './schema.js';
import type { SangamDocument, Track } from './types.js';
import { MAX_NEST_DEPTH, findCycleFrom, nestDepthBelow } from './sequences.js';
import { add, cmp, lt, lte, mul, toSeconds } from './time.js';

export interface ValidationIssue {
  /** Stable machine code, e.g. "schema", "ref.missing_media", "track.overlap". */
  code: string;
  /** JSON pointer-ish path to the offending entity. */
  path: string;
  message: string;
}

export interface ValidationResult {
  ok: boolean;
  issues: ValidationIssue[];
}

const ajv = new Ajv2020({ allErrors: true, allowUnionTypes: true });
const schemaValidate = ajv.compile(SANGAM_SCHEMA_V2 as object);

function schemaIssue(e: ErrorObject): ValidationIssue {
  return {
    code: 'schema',
    path: e.instancePath === '' ? '/' : e.instancePath,
    message: `${e.instancePath || '/'} ${e.message ?? 'invalid'}`,
  };
}

function checkTrackClips(doc: SangamDocument, track: Track, issues: ValidationIssue[]): void {
  const clips = track.clips
    .map((cid) => doc.clips[cid])
    .filter((c): c is NonNullable<typeof c> => c !== undefined)
    .sort((a, b) => cmp(a.start, b.start));

  for (let i = 0; i < clips.length; i++) {
    const clip = clips[i]!;
    if (clip.track !== track.id) {
      issues.push({
        code: 'ref.track_mismatch',
        path: `/clips/${clip.id}`,
        message: `clip ${clip.id} is listed on track ${track.id} but claims track ${clip.track}`,
      });
    }
    const next = clips[i + 1];
    if (next) {
      const clipEnd = add(clip.start, clip.dur);
      if (!lte(clipEnd, next.start)) {
        issues.push({
          code: 'track.overlap',
          path: `/tracks/${track.id}`,
          message:
            `clips ${clip.id} and ${next.id} overlap on track ${track.id}: ` +
            `${clip.id} ends at ${toSeconds(clipEnd).toFixed(3)}s, ` +
            `${next.id} starts at ${toSeconds(next.start).toFixed(3)}s`,
        });
      }
    }
  }
}

export function validateDocument(doc: unknown): ValidationResult {
  const issues: ValidationIssue[] = [];

  if (!schemaValidate(doc)) {
    for (const e of schemaValidate.errors ?? []) issues.push(schemaIssue(e));
    return { ok: false, issues };
  }

  const d = doc as SangamDocument;

  // ---- Sequences ---------------------------------------------------------
  const allTracks: Track[] = [];
  const trackIds = new Set<string>();
  const trackOwner = new Map<string, string>();

  for (const [key, seq] of Object.entries(d.sequences)) {
    if (seq.id !== key) {
      issues.push({
        code: 'sequence.id_mismatch',
        path: `/sequences/${key}`,
        message: `sequence stored under ${key} claims id ${seq.id}`,
      });
    }
    for (const track of seq.tracks) {
      if (trackIds.has(track.id)) {
        issues.push({
          code: 'track.in_multiple_sequences',
          path: `/sequences/${seq.id}`,
          message:
            `track ${track.id} appears in sequence ${trackOwner.get(track.id)} and ${seq.id}; ` +
            `a track belongs to exactly one sequence`,
        });
        continue;
      }
      trackIds.add(track.id);
      trackOwner.set(track.id, seq.id);
      allTracks.push(track);
    }
  }

  if (!(d.activeSequence in d.sequences)) {
    issues.push({
      code: 'sequence.missing_active',
      path: '/activeSequence',
      message: `activeSequence ${d.activeSequence} does not exist`,
    });
  }

  // Nest media must name a real sequence, and only nest media may name one.
  for (const media of Object.values(d.media)) {
    if (media.kind === 'sequence') {
      if (media.sequence === undefined) {
        issues.push({
          code: 'media.nest_without_sequence',
          path: `/media/${media.id}`,
          message: `media ${media.id} is a nest but names no sequence`,
        });
      } else if (!(media.sequence in d.sequences)) {
        issues.push({
          code: 'ref.missing_sequence',
          path: `/media/${media.id}`,
          message: `media ${media.id} nests sequence ${media.sequence}, which does not exist`,
        });
      }
    } else if (media.sequence !== undefined) {
      issues.push({
        code: 'media.sequence_on_non_nest',
        path: `/media/${media.id}`,
        message: `media ${media.id} is ${media.kind} media but carries a sequence reference`,
      });
    }
  }

  // Nesting graph: no cycles, bounded depth. Checked here as well as at the op
  // because a document can also arrive from a file, a snapshot or a template.
  for (const seqId of Object.keys(d.sequences)) {
    const cycle = findCycleFrom(d, seqId);
    if (cycle) {
      issues.push({
        code: 'sequence.cycle',
        path: `/sequences/${seqId}`,
        message: `nesting cycle: ${cycle.join(' → ')}`,
      });
      break;
    }
  }
  if (!issues.some((i) => i.code === 'sequence.cycle')) {
    for (const seqId of Object.keys(d.sequences)) {
      const depth = nestDepthBelow(d, seqId);
      if (depth > MAX_NEST_DEPTH) {
        issues.push({
          code: 'sequence.too_deep',
          path: `/sequences/${seqId}`,
          message:
            `sequence ${seqId} nests ${depth} levels deep; the limit is ${MAX_NEST_DEPTH} ` +
            `(each level is a full extra render on the ffmpeg path)`,
        });
      }
    }
  }

  // ---- Referential integrity --------------------------------------------
  const clipsSeenOnTracks = new Set<string>();

  for (const track of allTracks) {
    for (const cid of track.clips) {
      if (!(cid in d.clips)) {
        issues.push({
          code: 'ref.missing_clip',
          path: `/tracks/${track.id}`,
          message: `track ${track.id} references clip ${cid} which does not exist`,
        });
      }
      if (clipsSeenOnTracks.has(cid)) {
        issues.push({
          code: 'ref.clip_on_multiple_tracks',
          path: `/clips/${cid}`,
          message: `clip ${cid} appears on more than one track`,
        });
      }
      clipsSeenOnTracks.add(cid);
    }
  }

  for (const clip of Object.values(d.clips)) {
    if (!(clip.media in d.media)) {
      issues.push({
        code: 'ref.missing_media',
        path: `/clips/${clip.id}`,
        message: `clip ${clip.id} references media ${clip.media} which does not exist`,
      });
    }
    if (!trackIds.has(clip.track)) {
      issues.push({
        code: 'ref.missing_track',
        path: `/clips/${clip.id}`,
        message: `clip ${clip.id} references track ${clip.track} which does not exist`,
      });
    }
    if (!clipsSeenOnTracks.has(clip.id)) {
      issues.push({
        code: 'ref.orphan_clip',
        path: `/clips/${clip.id}`,
        message: `clip ${clip.id} exists but no track lists it`,
      });
    }
    for (const fxId of clip.fx) {
      if (!(fxId in d.effects)) {
        issues.push({
          code: 'ref.missing_effect',
          path: `/clips/${clip.id}`,
          message: `clip ${clip.id} references effect ${fxId} which does not exist`,
        });
      }
    }
    const media = d.media[clip.media];
    // A stream-restricted clip must be able to read the stream it claims:
    // 'audio' on a silent file and 'video' on a .wav are both clips that
    // render nothing, and the reason is invisible on the timeline.
    if (media && clip.streams === 'audio' && !media.hasAudio) {
      issues.push({
        code: 'clip.no_such_stream',
        path: `/clips/${clip.id}`,
        message: `clip ${clip.id} reads the audio of media ${clip.media}, which has no audio stream`,
      });
    }
    if (media && clip.streams === 'video' && media.kind === 'audio') {
      issues.push({
        code: 'clip.no_such_stream',
        path: `/clips/${clip.id}`,
        message: `clip ${clip.id} reads the picture of media ${clip.media}, which is audio-only`,
      });
    }
    // A track matte points at another CLIP, so it is a reference the same way
    // `fx` is, and a dangling one renders a layer uncut with nothing on screen
    // to say why. `applyEdits` refuses these at edit time; this catches a file
    // that arrived some other way — hand-edited, migrated, or written by a
    // build that had the field and lost the clip.
    const matte = clip.trackMatte;
    if (matte !== undefined) {
      const source = d.clips[matte.source];
      if (!source) {
        issues.push({
          code: 'matte.unknown_source',
          path: `/clips/${clip.id}`,
          message: `clip ${clip.id} takes a track matte from ${matte.source}, which does not exist`,
        });
      } else if (source.id === clip.id) {
        issues.push({
          code: 'matte.self',
          path: `/clips/${clip.id}`,
          message: `clip ${clip.id} is its own track matte`,
        });
      } else if (source.trackMatte !== undefined) {
        issues.push({
          code: 'matte.chained',
          path: `/clips/${clip.id}`,
          message:
            `clip ${clip.id} is matted by ${source.id}, which is itself matted — ` +
            `chained mattes are not supported`,
        });
      }
    }
    if (media && media.kind !== 'image') {
      // Source range must fit inside the media (image clips stretch freely).
      const sourceEnd = add(clip.in, clip.dur);
      if (!lte(sourceEnd, media.dur)) {
        issues.push({
          code: 'clip.source_out_of_bounds',
          path: `/clips/${clip.id}`,
          message:
            `clip ${clip.id} reads source up to ${toSeconds(sourceEnd).toFixed(3)}s ` +
            `but media ${clip.media} is only ${toSeconds(media.dur).toFixed(3)}s long`,
        });
      }
    }
  }

  for (const track of allTracks) checkTrackClips(d, track, issues);

  for (const tr of Object.values(d.transitions ?? {})) {
    const track = allTracks.find((t) => t.id === tr.track);
    const from = d.clips[tr.fromClip];
    if (!track || !from || from.track !== tr.track) {
      issues.push({
        code: 'transition.bad_ref',
        path: `/transitions/${tr.id}`,
        message: `transition ${tr.id} must reference an existing clip on its track`,
      });
      continue;
    }
    const sorted = track.clips
      .map((cid) => d.clips[cid])
      .filter((c): c is NonNullable<typeof c> => c !== undefined)
      .sort((a, b) => cmp(a.start, b.start));
    const idx = sorted.findIndex((c) => c.id === from.id);
    const next = idx >= 0 ? sorted[idx + 1] : undefined;
    const fromEnd = add(from.start, from.dur);
    if (!next || cmp(fromEnd, next.start) !== 0) {
      issues.push({
        code: 'transition.not_adjacent',
        path: `/transitions/${tr.id}`,
        message:
          `transition ${tr.id}: clip ${tr.fromClip} must touch the next clip exactly ` +
          `(a transition sits on a cut, not a gap)`,
      });
      continue;
    }
    // Half the duration comes from each side's handle material.
    const half = { num: tr.dur.num, den: tr.dur.den * 2 };
    if (!lte(half, from.dur) || !lte(half, next.dur)) {
      issues.push({
        code: 'transition.too_long',
        path: `/transitions/${tr.id}`,
        message: `transition ${tr.id} duration exceeds half of an adjacent clip`,
      });
    }
    const fromMedia = d.media[from.media];
    const nextMedia = d.media[next.media];
    if (fromMedia && fromMedia.kind !== 'image') {
      // Outgoing side reads dur/2 past its out-point.
      const need = add(add(from.in, mul(from.dur, from.speed)), mul(half, from.speed));
      if (!lte(need, fromMedia.dur)) {
        issues.push({
          code: 'transition.no_out_handle',
          path: `/transitions/${tr.id}`,
          message:
            `transition ${tr.id}: clip ${from.id} has no source handle past its out-point ` +
            `(${toSeconds(half).toFixed(3)}s needed)`,
        });
      }
    }
    if (nextMedia && nextMedia.kind !== 'image') {
      // Incoming side reads dur/2 before its in-point.
      const need = mul(half, next.speed);
      if (lt(next.in, need)) {
        issues.push({
          code: 'transition.no_in_handle',
          path: `/transitions/${tr.id}`,
          message:
            `transition ${tr.id}: clip ${next.id} has no source handle before its in-point ` +
            `(${toSeconds(half).toFixed(3)}s needed)`,
        });
      }
    }
  }

  // Animations: must drive an existing effect param, be sorted in time, and
  // carry bezier handles when the ease asks for them.
  for (const anim of Object.values(d.animations ?? {})) {
    const effect = d.effects[anim.effect];
    if (!effect) {
      issues.push({
        code: 'ref.missing_effect',
        path: `/animations/${anim.id}`,
        message: `animation ${anim.id} targets effect ${anim.effect}, which does not exist`,
      });
      continue;
    }
    if (anim.keyframes.length === 0) {
      issues.push({
        code: 'animation.no_keyframes',
        path: `/animations/${anim.id}`,
        message: `animation ${anim.id} has no keyframes`,
      });
      continue;
    }
    for (let i = 1; i < anim.keyframes.length; i++) {
      if (!lt(anim.keyframes[i - 1]!.t, anim.keyframes[i]!.t)) {
        issues.push({
          code: 'animation.unsorted',
          path: `/animations/${anim.id}`,
          message: `animation ${anim.id} keyframes must be strictly increasing in time`,
        });
        break;
      }
    }
    for (const kf of anim.keyframes) {
      if (kf.ease === 'bezier' && (!kf.bezier || kf.bezier.length !== 4)) {
        issues.push({
          code: 'animation.missing_bezier',
          path: `/animations/${anim.id}`,
          message: `animation ${anim.id} has a 'bezier' keyframe without 4 handle values`,
        });
        break;
      }
    }
  }

  // Markers: one per instant, PER SCOPE. Two markers on the same frame are
  // two labels fighting for one pixel of ruler — Premiere refuses it too, and
  // the rule is what makes re-running a beat pass idempotent. A clip marker
  // scopes to its clip: its time is clip-relative, so "3.0" on two different
  // clips is two different instants and both are legal.
  const markerTimes = new Map<string, string>();
  for (const marker of Object.values(d.markers ?? {})) {
    if (marker.dur !== undefined && marker.dur.num <= 0) {
      issues.push({
        code: 'marker.bad_duration',
        path: `/markers/${marker.id}`,
        message: `marker ${marker.id} has a non-positive duration`,
      });
    }
    if (marker.clip !== undefined && !(marker.clip in d.clips)) {
      issues.push({
        code: 'ref.missing_clip',
        path: `/markers/${marker.id}`,
        message: `marker ${marker.id} is pinned to clip ${marker.clip}, which does not exist`,
      });
    }
    // Exactly one scope: a clip marker names its clip (and its sequence is
    // derived from that clip's track), a sequence marker names its sequence.
    if ((marker.clip === undefined) === (marker.sequence === undefined)) {
      issues.push({
        code: 'marker.bad_scope',
        path: `/markers/${marker.id}`,
        message:
          `marker ${marker.id} must name exactly one of clip or sequence ` +
          `(it names ${marker.clip !== undefined ? 'both' : 'neither'})`,
      });
    }
    if (marker.sequence !== undefined && !(marker.sequence in d.sequences)) {
      issues.push({
        code: 'ref.missing_sequence',
        path: `/markers/${marker.id}`,
        message: `marker ${marker.id} sits on sequence ${marker.sequence}, which does not exist`,
      });
    }
    const scope = marker.clip ?? marker.sequence ?? 'sequence';
    const key = `${scope}@${marker.time.num / marker.time.den}`;
    const prior = markerTimes.get(key);
    if (prior !== undefined) {
      issues.push({
        code: 'marker.duplicate_time',
        path: `/markers/${marker.id}`,
        message:
          `markers ${prior} and ${marker.id} share the time ` +
          `${toSeconds(marker.time).toFixed(3)}s` +
          (marker.clip !== undefined ? ` on clip ${marker.clip}` : ''),
      });
    } else {
      markerTimes.set(key, marker.id);
    }
  }

  // Sequence marks: an out before (or on) an in is not a range.
  for (const seq of Object.values(d.sequences)) {
    const marks = seq.marks;
    if (marks?.in !== undefined && marks.out !== undefined && !lt(marks.in, marks.out)) {
      issues.push({
        code: 'marks.inverted',
        path: `/sequences/${seq.id}/marks`,
        message:
          `sequence out mark (${toSeconds(marks.out).toFixed(3)}s) must be after the in mark ` +
          `(${toSeconds(marks.in).toFixed(3)}s)`,
      });
    }
  }

  return { ok: issues.length === 0, issues };
}
