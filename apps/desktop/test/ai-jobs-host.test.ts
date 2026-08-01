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

  // Stub sangam_ai.tts: no --input at all (a voiceover is written, not
  // processed), --estimate-only, and a real WAV on --out so the auto-import
  // runs ffprobe against an actual file.
  await writeFile(
    join(aiWorkerSrc, 'sangam_ai', 'tts.py'),
    [
      'import argparse, json, math, struct, sys, wave',
      'p = argparse.ArgumentParser()',
      "p.add_argument('--text'); p.add_argument('--text-file'); p.add_argument('--out')",
      "p.add_argument('--voice'); p.add_argument('--speed', type=float); p.add_argument('--backend')",
      "p.add_argument('--estimate-only', action='store_true')",
      'a = p.parse_args()',
      'words = len((a.text or "").split())',
      'if a.estimate_only:',
      '    print(json.dumps({"etaSeconds": 0.9, "backend": "mock", "speech": False, "mode": a.voice,',
      '                      "words": words, "audioSeconds": words * 0.45,',
      '                      "note": "kokoro unavailable, the mock would run instead"}))',
      '    sys.exit(0)',
      'dur = max(0.5, words * 0.45)',
      'with wave.open(a.out, "wb") as f:',
      '    f.setnchannels(1); f.setsampwidth(2); f.setframerate(24000)',
      '    f.writeframes(b"".join(struct.pack("<h", int(8000 * math.sin(i / 20.0))) for i in range(int(dur * 24000))))',
      'print(json.dumps({"backend": "mock", "speech": False, "voice": a.voice,',
      '                  "words": words, "durationSeconds": dur, "sampleRate": 24000,',
      '                  "note": "kokoro unavailable, used the mock instead"}))',
      '',
    ].join('\n'),
  );

  // Stub sangam_ai.transcribe + sangam_ai.fillers: fillers reads ONLY the
  // transcript, so with no caller-supplied words the job must transcribe
  // first — directly, never as a nested job on its own serial queue.
  await writeFile(
    join(aiWorkerSrc, 'sangam_ai', 'transcribe.py'),
    [
      'import argparse, json',
      'p = argparse.ArgumentParser()',
      "p.add_argument('--input'); p.add_argument('--backend'); p.add_argument('--lang'); p.add_argument('--format')",
      'a = p.parse_args()',
      'print(json.dumps({"backend": a.backend, "lang": a.lang, "words": [',
      '  {"text": "aaj", "start": 0.1, "dur": 0.4, "line": 0},',
      '  {"text": "matlab", "start": 0.8, "dur": 0.4, "line": 0},',
      '  {"text": "shuru", "start": 1.6, "dur": 0.4, "line": 0},',
      ']}))',
      '',
    ].join('\n'),
  );
  await writeFile(
    join(aiWorkerSrc, 'sangam_ai', 'fillers.py'),
    [
      'import argparse, json',
      'p = argparse.ArgumentParser()',
      "p.add_argument('--words'); p.add_argument('--aggressive', action='store_true')",
      "p.add_argument('--no-stutters', action='store_true'); p.add_argument('--gap', type=float)",
      "p.add_argument('--extra'); p.add_argument('--keep')",
      'a = p.parse_args()',
      'with open(a.words) as f:',
      '    words = json.load(f)["words"]',
      'hits = [{"index": i, "text": w["text"], "reason": "filler", "start": w["start"], "dur": w["dur"]}',
      '        for i, w in enumerate(words) if w["text"] == "matlab"]',
      'print(json.dumps({"words": len(words), "fillers": hits, "ranges": [],',
      '                  "removedSeconds": 0.4, "aggressive": a.aggressive}))',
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

  it('run_ai_job(tts) needs no mediaId, auto-imports the WAV, and stays off the timeline', async () => {
    const est = await call('estimate_ai_job', {
      kind: 'tts',
      params: { text: 'namaste doston aaj hum sangam dekhenge' },
    });
    expect(est.backend).toBe('mock');
    // The estimate must admit BEFORE the run that this would not be speech.
    expect(est.speech).toBe(false);
    expect(est.words).toBe(6);
    expect(est.etaSeconds).toBeGreaterThan(0);

    const started = await call('run_ai_job', {
      kind: 'tts',
      params: { text: 'namaste doston aaj hum sangam dekhenge', voice: 'hi_female' },
    });
    const status = await pollJob(started.jobId);
    expect(status.state).toBe('done');
    expect(status.kind).toBe('tts');
    const result = status.result as {
      newMediaId: string;
      newMediaKind: string;
      speech: boolean;
      durationSeconds: number;
      outputPath: string;
    };
    expect(result.speech).toBe(false);
    expect(result.newMediaKind).toBe('audio');
    expect(result.outputPath).toMatch(/\.wav$/);

    const media = await call('list_media', {});
    const item = media.media.find((m) => m.id === result.newMediaId);
    expect(item?.kind).toBe('audio');
    expect(item?.durationSeconds).toBeGreaterThan(0);

    // Generating a voiceover never places it: that is an explicit add_clip.
    const before = await call('get_summary', {});
    expect(before.tracks.flatMap((t) => t.clips)).toHaveLength(0);

    // …and the placement path the UI button uses is the ordinary command API.
    const track = await call('apply_edits', {
      ops: [{ op: 'add_track', kind: 'audio' }],
      description: 'audio track for the voiceover',
    });
    const trackId = track.results?.[0]?.created[0];
    expect(trackId).toBeDefined();
    const placed = await call('apply_edits', {
      ops: [{ op: 'add_clip', track: trackId, media: result.newMediaId, start: 1.5, in: 0 }],
      description: 'place voiceover at the playhead',
    });
    expect(placed.ok).toBe(true);
    const after = await call('get_summary', {});
    const clips = after.tracks.flatMap((t) => t.clips);
    expect(clips).toHaveLength(1);
    expect(clips[0]!.media).toBe(result.newMediaId);
    expect(clips[0]!.startSeconds).toBeCloseTo(1.5, 3);
  }, 30_000);

  it('run_ai_job(tts) with an empty script is rejected at the call, not as a failed job', async () => {
    const res = await dispatch(handlers, 'run_ai_job', { kind: 'tts', params: { text: '  ' } });
    expect(isCommandError(res)).toBe(true);
    if (isCommandError(res)) expect(res.error.message).toMatch(/nothing to speak/i);
  });

  it('run_ai_job(fillers) auto-transcribes and returns hits without touching the timeline', async () => {
    const seqBefore = (await call('poll_state', {})).seq;
    const started = await call('run_ai_job', { kind: 'fillers', mediaId, params: { aggressive: false } });
    const status = await pollJob(started.jobId);
    expect(status.state).toBe('done');
    expect(status.kind).toBe('fillers');
    const result = status.result as {
      fillers: Array<{ text: string; reason: string }>;
      autoTranscribed: boolean;
      aggressive: boolean;
    };
    expect(result.autoTranscribed).toBe(true);
    expect(result.fillers.map((f) => f.text)).toEqual(['matlab']);
    expect(result.fillers[0]!.reason).toBe('filler');
    // Detection is read-only — the document is untouched until the user applies.
    expect((await call('poll_state', {})).seq).toBe(seqBefore);
  }, 30_000);

  it('rejects an unknown AI job kind', async () => {
    const res = await dispatch(handlers, 'run_ai_job', { kind: 'not_a_kind', mediaId, params: {} });
    expect(isCommandError(res)).toBe(true);
    if (isCommandError(res)) expect(res.error.code).toBe('bad_args');
  });
});
