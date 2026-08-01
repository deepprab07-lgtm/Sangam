/**
 * The sequence graph: which sequence owns what, and what nests inside what.
 *
 * Pure walks over the document, shared by the validator (which refuses a bad
 * graph), the ops (which refuse to CREATE one, with a coded error naming the
 * chain) and the renderer (which needs the child list to pre-render nests).
 */

import type {
  Clip,
  MediaItem,
  SangamDocument,
  Sequence,
  SequenceId,
  Track,
} from './types.js';

/**
 * How deep nesting may go, counting the outermost sequence as level 1.
 *
 * THE REASON, because a bound without one is superstition. On the ffmpeg path
 * a nest is not free: rendering one frame of a nest means rendering a complete
 * frame of the inner sequence first (its own filtergraph, its own ffmpeg
 * process), and exporting one means encoding the inner sequence to an
 * intermediate file and decoding it back. So depth d costs d+1 sequential
 * ffmpeg spawns per frame — against a get_frame budget of 300 ms draft / 1 s
 * full (Doc 02 §9) that is already spent by level 3 — and d generations of
 * lossy re-encode on export, which is visible by about the fourth.
 *
 * Four is therefore the point where the cost is still explainable to the
 * person paying it. It is enforced at the OP, so the failure is
 * `sequence.too_deep` naming the chain before anything is written, never a
 * timeout or a stack overflow at render time.
 *
 * When the Rust compositor lands (engine-rs milestone 3) a nest becomes a
 * sub-graph rendered into an offscreen texture: no process, no encode, no
 * generation loss, and the cost model that justifies this number disappears.
 * That is the trigger to revisit it — not a user complaint.
 */
export const MAX_NEST_DEPTH = 4;

export function getSequence(doc: SangamDocument, id: string): Sequence | undefined {
  return doc.sequences[id];
}

/**
 * The sequence currently open for editing. Every validated document has one —
 * the schema requires `activeSequence` and the validator checks it resolves —
 * so this throwing on a document that reached the renderer means an invariant
 * broke upstream, not that a caller passed something odd.
 */
export function activeSequence(doc: SangamDocument): Sequence {
  const seq = doc.sequences[doc.activeSequence];
  if (!seq) {
    throw new Error(
      `document ${doc.id}: activeSequence ${doc.activeSequence} is not in the sequences map`,
    );
  }
  return seq;
}

/**
 * Resolve an optional sequence reference (id or name), defaulting to the
 * active sequence. Throws with the list of what DOES exist — an agent that
 * guessed a name gets the discovery path in the same breath as the refusal.
 */
export function sequenceOrActive(doc: SangamDocument, ref?: string): Sequence {
  if (ref === undefined) return activeSequence(doc);
  const found = resolveSequenceRef(doc, ref);
  if (found) return found;
  const known = allSequences(doc)
    .map((s) => `${s.id} (${s.name})`)
    .join(', ');
  throw new Error(`no sequence "${ref}" in this project — sequences are: ${known}`);
}

/** Every sequence, in a stable order (creation order is not recoverable; sort by id). */
export function allSequences(doc: SangamDocument): Sequence[] {
  return Object.values(doc.sequences).sort((a, b) => a.id.localeCompare(b.id));
}

/** The sequence a track belongs to, or undefined for a dangling track id. */
export function sequenceOfTrack(doc: SangamDocument, trackId: string): Sequence | undefined {
  for (const seq of Object.values(doc.sequences)) {
    if (seq.tracks.some((t) => t.id === trackId)) return seq;
  }
  return undefined;
}

/** The sequence a clip is edited into (via its track). */
export function sequenceOfClip(doc: SangamDocument, clip: Clip): Sequence | undefined {
  return sequenceOfTrack(doc, clip.track);
}

/** A track by id, from anywhere in the document. */
export function findTrack(doc: SangamDocument, trackId: string): Track | undefined {
  for (const seq of Object.values(doc.sequences)) {
    const track = seq.tracks.find((t) => t.id === trackId);
    if (track) return track;
  }
  return undefined;
}

/** The nested sequence a media item stands for, if it is a nest. */
export function nestedSequenceOfMedia(media: MediaItem | undefined): SequenceId | undefined {
  if (!media || media.kind !== 'sequence') return undefined;
  return media.sequence;
}

/** The nested sequence a clip plays, if the clip is a nest. */
export function nestedSequenceOfClip(doc: SangamDocument, clip: Clip): SequenceId | undefined {
  return nestedSequenceOfMedia(doc.media[clip.media]);
}

/**
 * Sequences nested DIRECTLY inside this one (deduplicated). Reads the clips on
 * the sequence's own tracks, so it is exact for a half-built document too.
 */
export function childSequences(doc: SangamDocument, seqId: string): SequenceId[] {
  const seq = doc.sequences[seqId];
  if (!seq) return [];
  const out = new Set<SequenceId>();
  for (const track of seq.tracks) {
    for (const clipId of track.clips) {
      const clip = doc.clips[clipId];
      if (!clip) continue;
      const child = nestedSequenceOfClip(doc, clip);
      if (child !== undefined) out.add(child);
    }
  }
  return [...out];
}

/** Sequences that nest this one DIRECTLY. */
export function parentSequences(doc: SangamDocument, seqId: string): SequenceId[] {
  const out = new Set<SequenceId>();
  for (const seq of Object.values(doc.sequences)) {
    if (childSequences(doc, seq.id).includes(seqId as SequenceId)) out.add(seq.id);
  }
  return [...out];
}

/**
 * Every sequence reachable from `seqId` by nesting, including itself.
 * Cycle-safe: a document that somehow contains one terminates here rather than
 * recursing (the validator reports it; this must not be the thing that hangs).
 */
export function nestingClosure(doc: SangamDocument, seqId: string): Set<SequenceId> {
  const seen = new Set<SequenceId>();
  const stack: SequenceId[] = [seqId as SequenceId];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const child of childSequences(doc, id)) stack.push(child);
  }
  return seen;
}

/**
 * A nesting path from `from` down to `to` (inclusive at both ends), or null.
 * Used to SHOW the loop an op would have created: "you cannot do that" is
 * useless without the chain that makes it true.
 */
export function nestingPath(
  doc: SangamDocument,
  from: string,
  to: string,
  seen = new Set<string>(),
): SequenceId[] | null {
  if (from === to) return [from as SequenceId];
  if (seen.has(from)) return null;
  seen.add(from);
  for (const child of childSequences(doc, from)) {
    const rest = nestingPath(doc, child, to, seen);
    if (rest) return [from as SequenceId, ...rest];
  }
  return null;
}

/**
 * The cycle `seqId` sits on, as the chain of sequence ids that closes back on
 * itself, or null when it is acyclic. Used both by the validator and by the
 * error message an op returns — "you cannot do that" is useless without the
 * loop it would have made.
 */
export function findCycleFrom(doc: SangamDocument, seqId: string): SequenceId[] | null {
  const path: SequenceId[] = [];
  const onPath = new Set<SequenceId>();
  const done = new Set<SequenceId>();

  const walk = (id: SequenceId): SequenceId[] | null => {
    if (onPath.has(id)) return [...path.slice(path.indexOf(id)), id];
    if (done.has(id)) return null;
    onPath.add(id);
    path.push(id);
    for (const child of childSequences(doc, id)) {
      const found = walk(child);
      if (found) return found;
    }
    path.pop();
    onPath.delete(id);
    done.add(id);
    return null;
  };
  return walk(seqId as SequenceId);
}

/**
 * Levels of nesting at and below `seqId` (1 = no nests inside it).
 * Returns Infinity on a cycle so callers never loop; the cycle check runs first
 * in every caller, so that value is a guard, not a result anybody uses.
 */
export function nestDepthBelow(doc: SangamDocument, seqId: string, seen = new Set<string>()): number {
  if (seen.has(seqId)) return Number.POSITIVE_INFINITY;
  seen.add(seqId);
  let deepest = 1;
  for (const child of childSequences(doc, seqId)) {
    deepest = Math.max(deepest, 1 + nestDepthBelow(doc, child, new Set(seen)));
  }
  return deepest;
}

/** Levels of nesting at and above `seqId` (1 = nothing nests it). */
export function nestHeightAbove(doc: SangamDocument, seqId: string, seen = new Set<string>()): number {
  if (seen.has(seqId)) return Number.POSITIVE_INFINITY;
  seen.add(seqId);
  let tallest = 1;
  for (const parent of parentSequences(doc, seqId)) {
    tallest = Math.max(tallest, 1 + nestHeightAbove(doc, parent, new Set(seen)));
  }
  return tallest;
}

/**
 * Resolve a user- or agent-supplied sequence reference: an id, or a name
 * (case-insensitive, exact). Returns undefined when nothing matches, so the
 * caller can list what DOES exist — the same discovery path templates use.
 */
export function resolveSequenceRef(doc: SangamDocument, ref: string): Sequence | undefined {
  const byId = doc.sequences[ref];
  if (byId) return byId;
  const needle = ref.trim().toLowerCase();
  return Object.values(doc.sequences).find((s) => s.name.toLowerCase() === needle);
}
