/** Small helpers to turn command-API failures into one honest sentence. */

import { ApiError } from '../api.ts';

export function describeError(err: unknown): string {
  if (err instanceof ApiError) return `${err.code}: ${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

/** apply_edits rejections come back as machine-readable issues, not throws. */
export function describeIssues(
  issues: Array<{ code: string; path: string; message: string }> | undefined,
): string {
  if (!issues || issues.length === 0) return 'edit rejected';
  return issues.map((issue) => issue.message).join('; ');
}
