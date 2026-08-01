/**
 * Polls get_job_status for one AI job (run_ai_job) every 800ms until it
 * settles. Uses invokeRaw + checks `state` first — get_job_status on a
 * FAILED job returns a top-level `error: string` field that isCommandError()
 * would misclassify as a transport-error envelope (docs/engineering/mcp.md
 * "known warts").
 */

import { useEffect, useRef, useState } from 'react';
import { invokeRaw } from '../api.ts';
import { tNow } from '../i18n.ts';

export const AI_JOB_POLL_MS = 800;

export interface AiJobStatus {
  state: 'queued' | 'running' | 'done' | 'error';
  progress: number;
  kind?: string;
  result?: unknown;
  error?: string;
}

function isJobStatus(v: unknown): v is AiJobStatus {
  return typeof v === 'object' && v !== null && 'state' in v;
}

export interface UseAiJob {
  status: AiJobStatus | null;
  /** True while queued or running. */
  busy: boolean;
  /** Begin (or switch to) polling this job id. */
  start: (jobId: string) => void;
  reset: () => void;
}

export function useAiJob(): UseAiJob {
  const [jobId, setJobId] = useState<string | null>(null);
  const [status, setStatus] = useState<AiJobStatus | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    if (jobId === null) return;
    let cancelled = false;

    const poll = async (): Promise<void> => {
      let raw: unknown;
      try {
        raw = await invokeRaw('get_job_status', { jobId });
      } catch (err) {
        if (!cancelled) {
          setStatus({ state: 'error', progress: 1, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }
      if (cancelled) return;
      if (isJobStatus(raw)) {
        setStatus(raw);
        if (raw.state === 'queued' || raw.state === 'running') {
          timerRef.current = window.setTimeout(() => void poll(), AI_JOB_POLL_MS);
        }
      } else {
        const message =
          typeof raw === 'object' && raw !== null && 'error' in raw
            ? String(
                (raw as { error: { message?: string } }).error?.message ?? tNow('job.unknownError'),
              )
            : tNow('job.unknownShape');
        setStatus({ state: 'error', progress: 1, error: message });
      }
    };

    void poll();
    return () => {
      cancelled = true;
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, [jobId]);

  const start = (id: string): void => {
    setStatus({ state: 'queued', progress: 0 });
    setJobId(id);
  };
  const reset = (): void => {
    setJobId(null);
    setStatus(null);
  };

  const busy = status !== null && (status.state === 'queued' || status.state === 'running');
  return { status, busy, start, reset };
}
