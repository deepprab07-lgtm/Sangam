/**
 * Document validation: JSON Schema pass (structure) + referential integrity
 * pass (IDs resolve, tracks don't overlap). Errors are machine-readable so an
 * agent can read them and fix its own patch.
 */

import { Ajv2020 } from 'ajv/dist/2020.js';
import type { ErrorObject } from 'ajv';
import { SANGAM_SCHEMA_V1 } from './schema.js';
import type { SangamDocument, Track } from './types.js';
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
const schemaValidate = ajv.compile(SANGAM_SCHEMA_V1 as object);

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

  // Referential integrity.
  const trackIds = new Set(d.tracks.map((t) => t.id));
  const clipsSeenOnTracks = new Set<string>();

  for (const track of d.tracks) {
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

  for (const track of d.tracks) checkTrackClips(d, track, issues);

  for (const tr of Object.values(d.transitions ?? {})) {
    const track = d.tracks.find((t) => t.id === tr.track);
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
    const scope = marker.clip ?? 'sequence';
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
  const marks = d.marks;
  if (marks?.in !== undefined && marks.out !== undefined && !lt(marks.in, marks.out)) {
    issues.push({
      code: 'marks.inverted',
      path: '/marks',
      message:
        `sequence out mark (${toSeconds(marks.out).toFixed(3)}s) must be after the in mark ` +
        `(${toSeconds(marks.in).toFixed(3)}s)`,
    });
  }

  return { ok: issues.length === 0, issues };
}
