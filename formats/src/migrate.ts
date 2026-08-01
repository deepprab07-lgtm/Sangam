/**
 * Format migration: v1 (one implicit sequence) → v2 (an explicit sequences map).
 *
 * THE DECISION, written down because the alternatives are tempting.
 *
 * There were three ways to add sequences:
 *   1. Additive-optional — leave `tracks`/`settings`/`captionTracks`/`marks` at
 *      the document root and add an OPTIONAL `sequences` map beside them. No
 *      migration, no version bump. Rejected: every op, both renderer entry
 *      points, the summary and the UI would carry `if (doc.sequences)` forever,
 *      which is two code paths through the most-tested part of the system, and
 *      the un-migrated path is the one nobody would exercise after week two.
 *   2. Support both shapes behind an accessor. Same two shapes, hidden — the
 *      branch moves into the accessor and the type stops describing the file.
 *   3. Bump the version and convert at the parse boundary. ONE in-memory shape,
 *      one schema, one set of ops. Chosen.
 *
 * The conversion is a pure function, total, deterministic and lossless:
 *  - every v1 field moves, unchanged in shape, into one sequence;
 *  - the sequence gets the FIXED id `s_main`, not a random one, so migrating
 *    the same file twice on two machines produces byte-identical output —
 *    which is what keeps snapshots, templates, OTIO exports and goldens
 *    comparable, and what makes the migration safe to re-run;
 *  - v1 markers have no `clip` → they become sequence markers on `s_main`;
 *    clip markers keep their clip and gain nothing.
 *
 * WHAT THIS COSTS THE USER, stated rather than hidden: we read v1 and always
 * WRITE v2, so the first save of an old project makes it unreadable to a build
 * older than this one. A "write v1 back when there is only one sequence" mode
 * was considered and rejected — it is a second writer to keep correct, and it
 * silently changes the file's version the first time somebody adds a sequence,
 * which is a worse surprise than a one-time upgrade.
 */

import type { SangamDocument, Sequence } from './types.js';
import { MAIN_SEQUENCE_ID } from './types.js';

/** The document format version this build reads and writes. */
export const SANGAM_FORMAT_VERSION = 2;

interface V1Document {
  version: 1;
  id: string;
  name: string;
  settings: unknown;
  media: unknown;
  tracks: unknown;
  clips: unknown;
  effects: unknown;
  captionTracks: unknown;
  transitions?: unknown;
  animations?: unknown;
  markers?: Record<string, { clip?: string; sequence?: string }>;
  marks?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True for a document that still has the v1 (single implicit sequence) shape. */
export function isLegacyDocument(raw: unknown): boolean {
  return isRecord(raw) && raw['version'] === 1;
}

/**
 * Normalize any supported on-disk shape to the current in-memory shape.
 * Anything that is not a recognized older version is returned untouched — the
 * schema validator is the thing that refuses it, with a machine-readable
 * error, rather than this function throwing a second kind of failure.
 */
export function migrateDocument(raw: unknown): unknown {
  if (!isLegacyDocument(raw)) return raw;
  const v1 = raw as unknown as V1Document;

  const sequence: Sequence = {
    id: MAIN_SEQUENCE_ID,
    // A v1 project had one timeline and no name for it; the project's name is
    // the only honest label, and it is what the UI showed for it anyway.
    name: v1.name,
    settings: v1.settings as Sequence['settings'],
    tracks: (v1.tracks ?? []) as Sequence['tracks'],
    captionTracks: (v1.captionTracks ?? []) as Sequence['captionTracks'],
    ...(v1.marks !== undefined ? { marks: v1.marks as NonNullable<Sequence['marks']> } : {}),
  };

  const markers: Record<string, unknown> = {};
  for (const [id, marker] of Object.entries(v1.markers ?? {})) {
    markers[id] =
      marker.clip !== undefined
        ? marker
        : { ...marker, sequence: MAIN_SEQUENCE_ID };
  }

  const migrated: SangamDocument = {
    version: 2,
    id: v1.id,
    name: v1.name,
    media: v1.media as SangamDocument['media'],
    sequences: { [MAIN_SEQUENCE_ID]: sequence },
    activeSequence: MAIN_SEQUENCE_ID,
    clips: v1.clips as SangamDocument['clips'],
    effects: v1.effects as SangamDocument['effects'],
    ...(v1.transitions !== undefined
      ? { transitions: v1.transitions as NonNullable<SangamDocument['transitions']> }
      : {}),
    ...(v1.animations !== undefined
      ? { animations: v1.animations as NonNullable<SangamDocument['animations']> }
      : {}),
    ...(v1.markers !== undefined
      ? { markers: markers as NonNullable<SangamDocument['markers']> }
      : {}),
  };
  return migrated;
}
