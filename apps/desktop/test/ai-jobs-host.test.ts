// @vitest-environment node
/**
 * Host AI-jobs tests: run_ai_job / estimate_ai_job through the command
 * handler map, against a stub sangam_ai worker (SANGAM_AI_WORKER), so these
 * tests never depend on the real ai-worker Python modules existing.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { createHandlers, dispatchCommand, CommandHandlers, HostState } from '../src/host/handlers.ts';
import { isCommandError, type CommandMap, type CommandName } from '../src/shared/commands.ts';

const execFileAsync = promisify(execFile);

type CreateHandlersFn = typeof createHandlers;
type DispatchCommandFn = typeof dispatchCommand;

let workDir: string;
let projectDir: string;
let sourceMp4: string;
let aiWorkerSrc: string;
let originalAiWorkerEnv: string | undefined;
let state: HostState;
let handlers: CommandHandlers;
let dispatch: DispatchCommandFn;

async function call<C extends CommandName>(cmd: C, args: CommandMap[C]['args']): Promise<CommandMap[C]['result']> {
  const res = await dispatch(handlers, cmd, args);
  if (isCommandError(res)) {
    throw new Error(`${cmd} failed: ${res.error.code}: ${res.error.message}`);
  }
  return res as CommandMap[C]['result'];
}

/**
 * get_job_status on a FAILED job returns a top-level `error: string` field
 * (docs/engineering/mcp.md "known warts"), which isCommandError() would
 * misclassify as a transport-error envelope — call dispatch() directly and
 * check `state` first, exactly like the UI's job poller must.
 */
async function pollJob(jobId: string): Promise<CommandMap['get_job_status']['result']> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const raw = (await dispatch(handlers, 'get_job_status', { jobId })) as CommandMap['get_job_status']['result'];
    if (raw.state === 'done' || raw.state === 'error') return raw;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`job ${jobId} did not settle in time`);
}

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'sangam-ai-jobs-host-test-'));
  projectDir = join(workDir, 'project');
  sourceMp4 = join(workDir, 'source.mp4');

  await execFileAsync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=duration=3:size=320x240:rate=30',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3:sample_rate=48000',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-shortest', sourceMp4,
  ]);

  // Stub ai-worker: sangam_ai.enhance (real backend — copies input to --out
  // via shutil so the auto-import path exercises a real file) and
  // sangam_ai.beats (data job) plus a failing sangam_ai.voice for the error path.
  aiWorkerSrc = join(workDir, 'ai-worker-stub');
  await mkdir(join(aiWorkerSrc, 'sangam_ai'), { recursive: true });
  await writeFile(join(aiWorkerSrc, 'sangam_ai', '__init__.py'), '');
  await writeFile(
    join(aiWorkerSrc, 'sangam_ai', 'enhance.py'),
    [
      'import argparse, json, shutil, sys',
      'p = argparse.ArgumentParser()',
      "p.add_argument('--input'); p.add_argument('--mode'); p.add_argument('--out')",
      "p.add_argument('--estimate-only', action='store_true')",
      'a = p.parse_args()',
      'if a.estimate_only:',
      '    print(json.dumps({"etaSeconds": 42.5, "backend": "ffmpeg-cpu", "mode": a.mode}))',
      '    sys.exit(0)',
      'shutil.copyfile(a.input, a.out)',
      'print(json.dumps({"backend": "ffmpeg-cpu", "mode": a.mode, "wallSeconds": 0.01}))',
      '',
    ].join('\n'),
  );
  await writeFile(
    join(aiWorkerSrc, 'sangam_ai', 'beats.py'),
    [
      'import argparse, json',
      'p = argparse.ArgumentParser()',
      "p.add_argument('--input'); p.add_argument('--min-bpm', type=float); p.add_argument('--max-bpm', type=float)",
      'a = p.parse_args()',
      'print(json.dumps({"backend": "pcm-onset", "bpm": 120.0, "beats": [0.0, 0.5, 1.0, 1.5]}))',
      '',
    ].join('\n'),
  );
  await writeFile(
    join(aiWorkerSrc, 'sangam_ai', 'voice.py'),
    [
      'import json, sys',
      'print(json.dumps({"error": {"code": "voice.boom", "message": "synthetic failure for tests"}}), file=sys.stderr)',
      'sys.exit(1)',
      '',
    ].join('\n'),
  );

  // AI_WORKER_SRC (mcp/src/transcribe.ts) is a module-scope constant read
  // from SANGAM_AI_WORKER at import time — set the env var BEFORE handlers.ts
  // (and everything it transitively imports) is ever loaded, via a dynamic
  // import instead of a static one, so this test file's own stub worker is
  // actually the one that runs (not the real ai-worker/src package).
  originalAiWorkerEnv = process.env['SANGAM_AI_WORKER'];
  process.env['SANGAM_AI_WORKER'] = aiWorkerSrc;
  const handlersModule = await import('../src/host/handlers.ts');
  const createHandlersFn: CreateHandlersFn = handlersModule.createHandlers;
  dispatch = handlersModule.dispatchCommand;

  state = { session: null };
  handlers = createHandlersFn(state);
  await call('create_project', { directory: projectDir, name: 'AI Jobs Host Test', width: 320, height: 240, fps: 30 });
}, 60_000);

afterAll(async () => {
  if (originalAiWorkerEnv === undefined) delete process.env['SANGAM_AI_WORKER'];
  else process.env['SANGAM_AI_WORKER'] = originalAiWorkerEnv;
  if (workDir) await rm(workDir, { recursive: true, force: true });
});

describe('host AI jobs (stub sangam_ai worker)', () => {
  let mediaId: string;

  it('imports the source media', async () => {
    const imported = await call('import_media', { path: sourceMp4 });
    mediaId = imported.mediaId;
    expect(mediaId).toMatch(/^m_/);
  }, 30_000);

  it('estimate_ai_job returns an honest estimate without running anything', async () => {
    const seqBefore = (await call('poll_state', {})).seq;
    const est = await call('estimate_ai_job', { kind: 'enhance', mediaId, params: { mode: 'smooth60' } });
    expect(est.etaSeconds).toBe(42.5);
    expect(est.backend).toBe('ffmpeg-cpu');
    expect(est.mode).toBe('smooth60');
    // Estimates are read-only: no document mutation, no seq bump.
    const seqAfter = (await call('poll_state', {})).seq;
    expect(seqAfter).toBe(seqBefore);
  }, 30_000);

  it('run_ai_job(enhance) completes, auto-imports the output, and bumps poll_state.seq', async () => {
    const seqBefore = (await call('poll_state', {})).seq;
    const started = await call('run_ai_job', { kind: 'enhance', mediaId, params: { mode: 'smooth60' } });
    expect(started.jobId).toMatch(/^job_/);

    const status = await pollJob(started.jobId);
    expect(status.state).toBe('done');
    expect(status.kind).toBe('enhance');
    const result = status.result as { outputPath: string; newMediaId: string; backend: string };
    expect(result.backend).toBe('ffmpeg-cpu');
    expect(result.newMediaId).toMatch(/^m_/);
    expect(result.newMediaId).not.toBe(mediaId);

    const media = await call('list_media', {});
    expect(media.media.some((m) => m.id === result.newMediaId)).toBe(true);

    // The import happened deep inside the async job body, not inside a
    // wrapped synchronous handler — poll_state.seq must still see it.
    const seqAfter = (await call('poll_state', {})).seq;
    expect(seqAfter).toBeGreaterThan(seqBefore);
  }, 30_000);

  it('run_ai_job(beats) returns data in the job result, no new media', async () => {
    const mediaCountBefore = (await call('list_media', {})).media.length;
    const started = await call('run_ai_job', { kind: 'beats', mediaId, params: { minBpm: 80, maxBpm: 160 } });
    const status = await pollJob(started.jobId);
    expect(status.state).toBe('done');
    expect(status.kind).toBe('beats');
    const result = status.result as { bpm: number; beats: number[] };
    expect(result.bpm).toBe(120);
    expect(result.beats).toHaveLength(4);
    const mediaCountAfter = (await call('list_media', {})).media.length;
    expect(mediaCountAfter).toBe(mediaCountBefore);
  }, 30_000);

  it('a failing backend surfaces as job state "error" with the Python error message', async () => {
    const started = await call('run_ai_job', { kind: 'voice', mediaId, params: {} });
    const status = await pollJob(started.jobId);
    expect(status.state).toBe('error');
    expect(status.error).toContain('synthetic failure for tests');
  }, 30_000);

  it('rejects an unknown AI job kind', async () => {
    const res = await dispatch(handlers, 'run_ai_job', { kind: 'not_a_kind', mediaId, params: {} });
    expect(isCommandError(res)).toBe(true);
    if (isCommandError(res)) expect(res.error.code).toBe('bad_args');
  });
});
