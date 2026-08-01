/**
 * Host adapters for run_ai_job / estimate_ai_job (src/shared/commands.ts).
 *
 * Argv building + Python CLI invocation + job-queue wiring live once in
 * mcp/src/ai-jobs.ts (imported here via the '@sangam/mcp/ai-jobs' subpath
 * export) so the desktop host and the MCP standalone server never drift.
 * This file only adapts that shared logic to the host's ProjectSession +
 * HostState (poll_state seq bumping for media-producing kinds).
 */

import {
  AI_JOB_KINDS,
  estimateAiJob as estimateAiJobShared,
  runAiJob as runAiJobShared,
  type AiJobKind,
  type AiJobParams,
  type EstimateAiJobResult,
} from '@sangam/mcp/ai-jobs';
import type { Job } from '@sangam/mcp/jobs';
import type { ProjectSession } from '@sangam/mcp/session';

export function isAiJobKind(value: unknown): value is AiJobKind {
  return typeof value === 'string' && (AI_JOB_KINDS as readonly string[]).includes(value);
}

/** mediaId is optional: sourceless kinds (tts) synthesize from params alone. */
export async function estimateAiJobCommand(
  session: ProjectSession,
  kind: AiJobKind,
  mediaId: string | undefined,
  params: AiJobParams,
): Promise<EstimateAiJobResult> {
  return estimateAiJobShared(session, kind, mediaId, params);
}

/** onMutated bumps HostState.seq — the async job body imports media outside any wrapped handler. */
export function runAiJobCommand(
  session: ProjectSession,
  kind: AiJobKind,
  mediaId: string | undefined,
  params: AiJobParams,
  onMutated: () => void,
): Job {
  return runAiJobShared(session, kind, mediaId, params, onMutated);
}
