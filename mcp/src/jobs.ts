/**
 * Tiny in-process job queue for long-running work (exports, transcriptions).
 * Jobs run one at a time in submission order; callers poll get_job_status or
 * await settle() when a tool wants the result synchronously.
 */

export type JobState = 'queued' | 'running' | 'done' | 'error';

export interface Job {
  id: string;
  kind: string;
  /** 0..1; coarse for backends that report no incremental progress. */
  progress: number;
  state: JobState;
  result?: unknown;
  error?: string;
}

export class JobQueue {
  private jobs = new Map<string, Job>();
  private settled = new Map<string, Promise<Job>>();
  private chain: Promise<void> = Promise.resolve();
  private counter = 0;

  enqueue(kind: string, work: (setProgress: (p: number) => void) => Promise<unknown>): Job {
    const id = `job_${++this.counter}`;
    const job: Job = { id, kind, progress: 0, state: 'queued' };
    this.jobs.set(id, job);
    const run = this.chain.then(async () => {
      job.state = 'running';
      try {
        job.result = await work((p) => {
          job.progress = Math.min(1, Math.max(0, p));
        });
        job.progress = 1;
        job.state = 'done';
      } catch (err) {
        job.state = 'error';
        job.error = err instanceof Error ? err.message : String(err);
      }
      return job;
    });
    // The chain never rejects: failures are captured on the job record above.
    this.chain = run.then(() => undefined);
    this.settled.set(id, run);
    return job;
  }

  get(id: string): Job | undefined {
    return this.jobs.get(id);
  }

  list(): Job[] {
    return [...this.jobs.values()];
  }

  /** Resolves once the job has reached done or error. */
  async settle(id: string): Promise<Job> {
    const p = this.settled.get(id);
    if (!p) throw new Error(`unknown job ${id}`);
    return p;
  }
}
