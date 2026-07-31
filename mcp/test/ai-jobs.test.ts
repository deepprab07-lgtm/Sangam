import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseJsonFromStdout } from '../src/ai-jobs.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const execFileAsync = promisify(execFile);

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url));

interface ContentItem {
  type: string;
  text?: string;
}

interface ToolResult {
  isError?: boolean;
  content: ContentItem[];
}

let client: Client;
let workDir: string;
let projectDir: string;
let sourceMp4: string;

async function call(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  return (await client.callTool({ name, arguments: args })) as unknown as ToolResult;
}

function firstText(res: ToolResult): string {
  const item = res.content.find((c) => c.type === 'text');
  if (!item?.text) throw new Error(`no text content in ${JSON.stringify(res)}`);
  return item.text;
}

function json<T>(res: ToolResult): T {
  return JSON.parse(firstText(res)) as T;
}

async function pollJob(jobId: string): Promise<{ state: string; error?: string; result?: unknown }> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const status = json<{ state: string; error?: string; result?: unknown }>(await call('get_job_status', { jobId }));
    if (status.state === 'done' || status.state === 'error') return status;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`job ${jobId} did not settle in time`);
}

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'sangam-mcp-ai-jobs-test-'));
  projectDir = join(workDir, 'project');
  sourceMp4 = join(workDir, 'source.mp4');

  await execFileAsync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=duration=4:size=320x240:rate=30',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4:sample_rate=48000',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-shortest', sourceMp4,
  ]);

  // Stub ai-worker: only sangam_ai.beats, matching the contract's
  // --input/--min-bpm/--max-bpm argv and JSON-on-stdout shape.
  const aiWorkerSrc = join(workDir, 'ai-worker-stub');
  await mkdir(join(aiWorkerSrc, 'sangam_ai'), { recursive: true });
  await writeFile(join(aiWorkerSrc, 'sangam_ai', '__init__.py'), '');
  await writeFile(
    join(aiWorkerSrc, 'sangam_ai', 'beats.py'),
    [
      'import argparse, json',
      'p = argparse.ArgumentParser()',
      "p.add_argument('--input'); p.add_argument('--min-bpm', type=float); p.add_argument('--max-bpm', type=float)",
      'a = p.parse_args()',
      'print(json.dumps({',
      '  "backend": "pcm-onset",',
      '  "bpm": 128.0,',
      '  "beats": [0.0, 0.469, 0.938, 1.406],',
      '  "minBpm": a.min_bpm,',
      '  "maxBpm": a.max_bpm,',
      '}))',
      '',
    ].join('\n'),
  );

  // Stub sangam_ai.transcribe (mock backend, no words argv) + sangam_ai.clips
  // — exercises find_viral_clips' auto-transcribe path with NO caller-supplied
  // words. This is a regression test: an earlier implementation routed the
  // internal auto-transcribe through the SAME serial session job queue the
  // outer 'clips' job was already running on, which deadlocked (a job can
  // never enqueue-and-await a nested job on its own queue — the queue only
  // starts the next entry once the current one's work() promise resolves).
  // It also checks sangam_ai's own time convention: word start/dur must
  // arrive as rational {num,den} dicts, never plain floats.
  await writeFile(
    join(aiWorkerSrc, 'sangam_ai', 'transcribe.py'),
    [
      'import argparse, json',
      'p = argparse.ArgumentParser()',
      "p.add_argument('--input'); p.add_argument('--backend'); p.add_argument('--lang'); p.add_argument('--format')",
      'a = p.parse_args()',
      'print(json.dumps({"backend": a.backend, "lang": a.lang, "words": [',
      '  {"text": "wow", "start": 0.1, "end": 0.4},',
      '  {"text": "kya", "start": 0.5, "dur": 0.4, "line": 0},',
      '  {"text": "baat", "start": 1.0, "dur": 0.4, "line": 0},',
      '  {"text": "hai", "start": 1.5, "dur": 0.4, "line": 0},',
      ']}))',
      '',
    ].join('\n'),
  );
  await writeFile(
    join(aiWorkerSrc, 'sangam_ai', 'clips.py'),
    [
      'import argparse, json, sys',
      'p = argparse.ArgumentParser()',
      "p.add_argument('--input'); p.add_argument('--words'); p.add_argument('--count', type=int)",
      "p.add_argument('--min-dur', type=float); p.add_argument('--max-dur', type=float)",
      'a = p.parse_args()',
      'with open(a.words) as f:',
      '    doc = json.load(f)',
      'words = doc["words"]',
      'for w in words:',
      '    for key in ("start", "dur"):',
      '        v = w[key]',
      '        if not (isinstance(v, dict) and "num" in v and "den" in v):',
      '            print(json.dumps({"error": {"code": "clips.bad_time_shape", "message": f"{key} was {v!r}, not a {{num,den}} rational"}}), file=sys.stderr)',
      '            sys.exit(1)',
      'print(json.dumps({"backend": "heuristic", "candidates": [',
      '  {"start": {"num": 1, "den": 10}, "dur": {"num": 15, "den": 10}, "score": 0.9, "reason": "hook word", "title": "wow kya baat"},',
      ']}))',
      '',
    ].join('\n'),
  );

  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  env['SANGAM_AI_WORKER'] = aiWorkerSrc;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', join(PKG_ROOT, 'src', 'server.ts')],
    cwd: PKG_ROOT,
    env,
    stderr: 'pipe',
  });
  client = new Client({ name: 'sangam-mcp-ai-jobs-test', version: '0.0.1' });
  await client.connect(transport);
}, 60_000);

afterAll(async () => {
  await client?.close();
  if (workDir) await rm(workDir, { recursive: true, force: true });
});

describe('AI job tools (standalone server)', () => {
  let mediaId: string;

  it('creates a project and imports media', async () => {
    const created = await call('create_project', { directory: projectDir, name: 'AI Jobs Test', width: 320, height: 240, fps: 30 });
    expect(created.isError).toBeFalsy();
    const imported = await call('import_media', { path: sourceMp4, copy: true });
    expect(imported.isError).toBeFalsy();
    mediaId = json<{ mediaId: string }>(imported).mediaId;
    expect(mediaId).toMatch(/^m_/);
  }, 30_000);

  it('detect_beats runs the stub sangam_ai.beats module and returns bpm via the job queue', async () => {
    const started = await call('detect_beats', { mediaId, minBpm: 80, maxBpm: 160 });
    expect(started.isError).toBeFalsy();
    const { jobId, kind } = json<{ jobId: string; kind: string }>(started);
    expect(jobId).toMatch(/^job_/);
    expect(kind).toBe('beats');

    const settled = await pollJob(jobId);
    expect(settled.state).toBe('done');
    const result = settled.result as { backend: string; bpm: number; beats: number[]; minBpm: number; maxBpm: number };
    expect(result.backend).toBe('pcm-onset');
    expect(result.bpm).toBe(128);
    expect(result.beats).toHaveLength(4);
    expect(result.minBpm).toBe(80);
    expect(result.maxBpm).toBe(160);
  }, 30_000);

  it('unknown media id fails fast with a clear error', async () => {
    const res = await call('detect_beats', { mediaId: 'm_does_not_exist' });
    expect(res.isError).toBe(true);
    expect(firstText(res)).toContain('unknown media');
  });

  it('find_viral_clips with no words auto-transcribes first, without deadlocking the job queue', async () => {
    const started = await call('find_viral_clips', { mediaId, count: 3 });
    expect(started.isError).toBeFalsy();
    const { jobId, kind } = json<{ jobId: string; kind: string }>(started);
    expect(kind).toBe('clips');

    // A tight deadline: if the auto-transcribe-inside-a-job deadlock regresses,
    // this job never settles and the test fails on timeout instead of hanging.
    const settled = await pollJob(jobId);
    expect(settled.state).toBe('done');
    const result = settled.result as { backend: string; candidates: Array<{ title: string; score: number }> };
    expect(result.backend).toBe('heuristic');
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]!.title).toBe('wow kya baat');
  }, 15_000);
});

describe('parseJsonFromStdout', () => {
  it('parses clean JSON, JSON after import noise, and multi-line stdout', () => {
    expect(parseJsonFromStdout('{"a":1}', 'm')).toEqual({ a: 1 });
    // Model stacks (rembg/onnxruntime on Windows) splash noise before the result.
    expect(parseJsonFromStdout('INFO: loading model\nprogress 50%\n{"backend":"rembg"}\n', 'm')).toEqual({
      backend: 'rembg',
    });
    // Noise lines that start with { but are not JSON are skipped.
    expect(parseJsonFromStdout('{broken\n{"ok":true}', 'm')).toEqual({ ok: true });
  });

  it('throws ai_worker.bad_output with the tail of stdout when nothing parses', () => {
    expect(() => parseJsonFromStdout('no json here at all', 'sangam_ai.background')).toThrowError(
      /did not emit valid JSON.*no json here/,
    );
  });
});
