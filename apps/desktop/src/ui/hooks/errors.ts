/**
 * Small helpers to turn command-API failures into one honest sentence.
 *
 * These are the words the Color, Motion, AI Tools, Media and Timeline panels
 * put on screen when something is refused, so they are translated — but only
 * the FRAMING is ours. An `ApiError.code` is a machine-readable identifier
 * (`clip.not_found`, `track.locked`) that agents, tests and the MCP surface
 * all match on, and `message` is the engine's own English sentence; both pass
 * through untouched. `error.withCode` therefore reads the same in all three
 * catalogues, and the catalogue says why.
 *
 * They translate through `tNow()` rather than `useT()` because they are called
 * from catch blocks, not from a render.
 */

import { ApiError } from '../api.ts';
import { tNow } from '../i18n.ts';

export function describeError(err: unknown): string {
  if (err instanceof ApiError) {
    return tNow('error.withCode', { code: err.code, message: err.message });
  }
  return err instanceof Error ? err.message : String(err);
}

/** apply_edits rejections come back as machine-readable issues, not throws. */
export function describeIssues(
  issues: Array<{ code: string; path: string; message: string }> | undefined,
): string {
  if (!issues || issues.length === 0) return tNow('error.editRejected');
  return issues.map((issue) => issue.message).join('; ');
}
