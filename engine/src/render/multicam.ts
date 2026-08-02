/**
 * MULTICAM at render time: which angle is showing.
 *
 * A multicam clip is a NEST whose inner sequence carries one camera's picture
 * per video track (see `Clip.multicam` in formats/src/types.ts). Rendering it
 * is therefore rendering that sequence with every video track but the chosen
 * one hidden — no new compositor path, no new media kind, no new anything.
 *
 * The view is built rather than mutated: the document belongs to the caller,
 * and a renderer that quietly muted tracks in it would leave the user's
 * project changed by having looked at a frame.
 */

import { nestedSequenceOfClip, type Clip, type SangamDocument } from '@sangam/formats';

/**
 * `doc` with the clip's angle group reduced to the one angle it is showing.
 *
 * Returns the document unchanged for anything that is not a multicam clip, so
 * every caller can route through it without asking first.
 *
 * AUDIO IS UNTOUCHED. Which camera is HEARD is the ordinary muted state of the
 * group's audio tracks — one source of truth, visible in the timeline, and the
 * reason switching to a wide shot does not switch you to its worse microphone.
 */
export function multicamView(doc: SangamDocument, clip: Clip): SangamDocument {
  const angle = clip.multicam?.angle;
  if (angle === undefined) return doc;
  const groupId = nestedSequenceOfClip(doc, clip);
  if (groupId === undefined) return doc;
  const group = doc.sequences[groupId];
  if (!group) return doc;

  let seen = 0;
  const tracks = group.tracks.map((track) => {
    if (track.kind !== 'video') return track;
    const mine = seen++;
    return mine === angle ? track : { ...track, muted: true };
  });
  return {
    ...doc,
    sequences: { ...doc.sequences, [groupId]: { ...group, tracks } },
  };
}

/**
 * How many angles a multicam clip has, or 0 when it is not one. Used by the
 * summary and by `set_multicam_angle`'s range check.
 */
export function angleCount(doc: SangamDocument, clip: Clip): number {
  const groupId = nestedSequenceOfClip(doc, clip);
  if (groupId === undefined) return 0;
  return doc.sequences[groupId]?.tracks.filter((t) => t.kind === 'video').length ?? 0;
}
