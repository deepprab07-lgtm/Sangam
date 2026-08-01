/**
 * OFFLINE MEDIA and relinking — "move a drive and every project breaks".
 *
 * A `.sangam` stores a path. Rename a folder, swap a drive letter, hand the
 * project to somebody else, and every path in it is a lie. Every editor has an
 * answer to this and it is not optional: `feature-spec.md` ranked it tenth to
 * build, above source timecode, because the failure is total — the project
 * opens, the timeline is intact, and nothing renders.
 *
 * Three parts, and the split matters:
 *
 *  1. **Knowing.** `mediaOnline()` is a filesystem check, not a document
 *     field. Storing "offline" would be a fact that goes stale the moment
 *     somebody plugs the drive back in, and then the document would need
 *     rewriting to record that nothing changed.
 *  2. **Finding.** `findRelinkCandidates()` searches a folder the user names.
 *     It matches on BASENAME first and file size second, and it says which of
 *     the two matched — a same-name file of a different size is very probably
 *     the right clip re-encoded, and the person relinking should be told
 *     rather than have it silently swapped in.
 *  3. **Doing.** The relink itself is an EDIT OP (`relink_media`), so it is
 *     transactional, undoable and reaches the agent through `apply_edits`
 *     without a new tool. Pointing a project at different footage is a
 *     document change; it belongs in the same history as a trim.
 */

import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';
import type { MediaItem, SangamDocument } from '@sangam/formats';

/**
 * Media kinds that are not files. A shape layer has no path to lose, so
 * reporting one offline would be noise on every project that uses text.
 */
const VIRTUAL_KINDS = new Set(['text', 'shape', 'solid', 'adjustment', 'sequence']);

export function isVirtualMedia(item: Pick<MediaItem, 'kind'>): boolean {
  return VIRTUAL_KINDS.has(item.kind);
}

/**
 * Absolute path for a media item. Paths are stored relative to the project
 * directory OR absolute (see MediaItem.path), so both have to work.
 */
export function mediaAbsolutePath(item: Pick<MediaItem, 'path'>, projectDir?: string): string {
  if (isAbsolute(item.path) || projectDir === undefined) return item.path;
  return resolve(projectDir, item.path);
}

/** Is this item's file actually there? Virtual kinds are always "online". */
export function mediaOnline(item: Pick<MediaItem, 'kind' | 'path'>, projectDir?: string): boolean {
  if (isVirtualMedia(item)) return true;
  try {
    return existsSync(mediaAbsolutePath(item, projectDir));
  } catch {
    return false;
  }
}

/** Every media item whose file is missing, in document order. */
export function offlineMedia(doc: SangamDocument, projectDir?: string): MediaItem[] {
  return Object.values(doc.media).filter((item) => !mediaOnline(item, projectDir));
}

export interface RelinkCandidate {
  /** The offline media item this could replace. */
  media: string;
  /** Absolute path of the file found. */
  path: string;
  /**
   * `exact` — same base name AND same byte size, which is as close to
   * certainty as a filesystem gets.
   * `name` — same base name, different size. Very probably the right clip
   * re-encoded or transcoded, and worth offering, but SAID rather than
   * silently swapped in: a different size means different frames.
   */
  match: 'exact' | 'name';
  sizeBytes: number;
  /** The size the document last saw, when it knows one. */
  expectedBytes?: number;
}

/** One level of subdirectory by default — a media folder, not a whole disk. */
const DEFAULT_DEPTH = 2;

function walk(dir: string, depth: number, out: string[], limit: number): void {
  if (out.length >= limit) return;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (out.length >= limit) return;
    if (name.startsWith('.')) continue;
    const full = join(dir, name);
    let stat;
    try {
      stat = statSync(full);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      if (depth > 0) walk(full, depth - 1, out, limit);
    } else {
      out.push(full);
    }
  }
}

/**
 * Look for replacements for a project's offline media in `searchDir`.
 *
 * Never throws and never touches the document: a search is a read, and the
 * caller decides what to do with the answer. An unreadable directory comes
 * back as no candidates rather than an error, because "I pointed it at the
 * wrong folder" is the normal case.
 *
 * `fileLimit` stops somebody pointing this at `/` and waiting.
 */
export function findRelinkCandidates(
  doc: SangamDocument,
  searchDir: string,
  opts: { projectDir?: string; depth?: number; fileLimit?: number } = {},
): RelinkCandidate[] {
  const missing = offlineMedia(doc, opts.projectDir);
  if (missing.length === 0) return [];

  const files: string[] = [];
  walk(searchDir, opts.depth ?? DEFAULT_DEPTH, files, opts.fileLimit ?? 20_000);

  const byName = new Map<string, string[]>();
  for (const file of files) {
    const key = basename(file).toLowerCase();
    byName.set(key, [...(byName.get(key) ?? []), file]);
  }

  const out: RelinkCandidate[] = [];
  for (const item of missing) {
    const wanted = basename(item.path).toLowerCase();
    for (const file of byName.get(wanted) ?? []) {
      let size = 0;
      try {
        size = statSync(file).size;
      } catch {
        continue;
      }
      const expected = item.sizeBytes;
      out.push({
        media: item.id,
        path: file,
        match: expected !== undefined && expected === size ? 'exact' : 'name',
        sizeBytes: size,
        ...(expected !== undefined ? { expectedBytes: expected } : {}),
      });
    }
  }
  // Exact matches first, so a caller taking the head of the list per media id
  // gets the best one without having to sort itself.
  return out.sort((a, b) => (a.match === b.match ? 0 : a.match === 'exact' ? -1 : 1));
}
