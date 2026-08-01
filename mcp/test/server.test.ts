import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const execFileAsync = promisify(execFile);

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url));
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

interface ContentItem {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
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

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'sangam-mcp-test-'));
  projectDir = join(workDir, 'project');
  sourceMp4 = join(workDir, 'source.mp4');

  // 6s moving test pattern with a sine tone.
  await execFileAsync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=duration=6:size=640x360:rate=30',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6:sample_rate=48000',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-shortest', sourceMp4,
  ]);

  // Stub ai-worker so the transcribe success path is exercised end to end.
  const aiWorkerSrc = join(workDir, 'ai-worker-stub');
  await mkdir(join(aiWorkerSrc, 'sangam_ai'), { recursive: true });
  await writeFile(join(aiWorkerSrc, 'sangam_ai', '__init__.py'), '');
  await writeFile(
    join(aiWorkerSrc, 'sangam_ai', 'transcribe.py'),
    [
      'import argparse, json',
      'p = argparse.ArgumentParser()',
      "p.add_argument('--input'); p.add_argument('--backend'); p.add_argument('--lang'); p.add_argument('--format')",
      'a = p.parse_args()',
      'print(json.dumps({"backend": a.backend, "lang": a.lang, "words": [',
      '  {"text": "kya", "start": 0.5, "end": 0.9},',
      '  {"text": "scene", "start": 0.95, "dur": 0.4},',
      '  {"text": "hai", "start": 1.4, "dur": 0.4, "line": 1},',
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
  client = new Client({ name: 'sangam-mcp-test', version: '0.0.1' });
  await client.connect(transport);
}, 60_000);

afterAll(async () => {
  await client?.close();
  if (workDir) await rm(workDir, { recursive: true, force: true });
});

describe('sangam MCP server', () => {
  let mediaId: string;
  let trackId: string;
  let clipId: string;
  let snapshotId: string;

  it('creates a project with the expected layout', async () => {
    const res = await call('create_project', {
      directory: projectDir,
      name: 'Test Short',
      width: 640,
      height: 360,
      fps: 30,
    });
    expect(res.isError).toBeFalsy();
    const body = json<{ ok: boolean; projectPath: string }>(res);
    expect(body.ok).toBe(true);
    expect(body.projectPath).toBe(join(projectDir, 'project.sangam'));
  }, 30_000);

  it('imports media with probe info (copying into media/)', async () => {
    const res = await call('import_media', { path: sourceMp4, copy: true });
    expect(res.isError).toBeFalsy();
    const body = json<{
      mediaId: string;
      media: { kind: string; durationSeconds: number; hasAudio: boolean; path: string };
    }>(res);
    mediaId = body.mediaId;
    expect(mediaId).toMatch(/^m_/);
    expect(body.media.kind).toBe('video');
    expect(body.media.hasAudio).toBe(true);
    expect(body.media.durationSeconds).toBeGreaterThan(5.5);
    expect(body.media.durationSeconds).toBeLessThan(6.5);
    expect(body.media.path.startsWith(join(projectDir, 'media'))).toBe(true);
  }, 30_000);

  it('applies edits: add track then add clip (seconds time input)', async () => {
    const trackRes = await call('apply_edits', {
      ops: [{ op: 'add_track', kind: 'video' }],
      description: 'add V1',
    });
    expect(trackRes.isError).toBeFalsy();
    const trackBody = json<{ ok: boolean; results: Array<{ created: string[] }> }>(trackRes);
    trackId = trackBody.results[0]!.created[0]!;
    expect(trackId).toMatch(/^t_/);

    const clipRes = await call('apply_edits', {
      ops: [{ op: 'add_clip', track: trackId, media: mediaId, start: 0 }],
      description: 'lay the clip',
    });
    expect(clipRes.isError).toBeFalsy();
    const clipBody = json<{
      ok: boolean;
      results: Array<{ created: string[] }>;
      sequenceDurationSeconds: number;
    }>(clipRes);
    clipId = clipBody.results[0]!.created[0]!;
    expect(clipId).toMatch(/^c_/);
    expect(clipBody.sequenceDurationSeconds).toBeGreaterThan(5.5);
  }, 30_000);

  it('summarizes the timeline: 1 track, 1 clip', async () => {
    const res = await call('get_project_summary');
    expect(res.isError).toBeFalsy();
    const summary = json<{
      durationSeconds: number;
      mediaCount: number;
      tracks: Array<{ id: string; clipCount: number; clips: Array<{ id: string }> }>;
    }>(res);
    expect(summary.mediaCount).toBe(1);
    expect(summary.tracks).toHaveLength(1);
    expect(summary.tracks[0]!.clipCount).toBe(1);
    expect(summary.tracks[0]!.clips[0]!.id).toBe(clipId);
    expect(summary.durationSeconds).toBeGreaterThan(5.5);
    expect(summary.durationSeconds).toBeLessThan(6.5);
  }, 15_000);

  it('returns a real PNG frame from get_frame', async () => {
    const res = await call('get_frame', { at: 1, width: 320, quality: 'draft' });
    expect(res.isError).toBeFalsy();
    const image = res.content.find((c) => c.type === 'image');
    expect(image).toBeDefined();
    expect(image!.mimeType).toBe('image/png');
    const png = Buffer.from(image!.data!, 'base64');
    expect(png.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
    expect(firstText(res)).toContain('1.000s');
  }, 30_000);

  it('match_color measures the clip against itself and stays analysis-only', async () => {
    const res = await call('match_color', { clipId, referenceClipId: clipId });
    expect(res.isError).toBeFalsy();
    const match = json<{
      params: { temperature: number; exposure: number };
      explain: string[];
      apply: string;
    }>(res);
    // A shot matched to itself needs no correction at all.
    expect(match.params).toEqual({ temperature: 0, tint: 0, exposure: 0, contrast: 0, saturation: 0 });
    expect(match.explain).toHaveLength(5);
    // It hands back the apply recipe rather than mutating the document.
    expect(match.apply).toContain('color.basic');
    const summary = json<{ tracks: Array<{ clips: Array<{ fxCount: number }> }> }>(
      await call('get_project_summary'),
    );
    expect(summary.tracks[0]!.clips[0]!.fxCount).toBe(0);
  }, 30_000);

  it('errors machine-readably when match_color has no reference', async () => {
    const res = await call('match_color', { clipId });
    expect(res.isError).toBe(true);
    expect(firstText(res)).toContain('bad_args');
  }, 15_000);

  it('snapshot -> bad edit fails with machine-readable issues, good edit + undo succeed', async () => {
    const snapRes = await call('snapshot_project', { label: 'before experiments' });
    snapshotId = json<{ snapshotId: string }>(snapRes).snapshotId;
    expect(snapshotId).toMatch(/^snap_/);

    const bad = await call('apply_edits', {
      ops: [{ op: 'add_clip', track: 't_does_not_exist', media: mediaId, start: 0 }],
      description: 'bad edit',
    });
    expect(bad.isError).toBe(true);
    const badBody = json<{
      ok: boolean;
      failedOpIndex: number;
      issues: Array<{ code: string; path: string; message: string }>;
    }>(bad);
    expect(badBody.ok).toBe(false);
    expect(badBody.failedOpIndex).toBe(0);
    expect(badBody.issues.length).toBeGreaterThan(0);
    expect(badBody.issues[0]!.code).toBe('ref.missing_track');

    // The failed batch must not have touched the document.
    const summary = json<{ tracks: Array<{ clipCount: number }> }>(await call('get_project_summary'));
    expect(summary.tracks[0]!.clipCount).toBe(1);

    const good = await call('apply_edits', {
      ops: [{ op: 'set_clip_props', clip: clipId, volume: 0.5 }],
      description: 'duck the clip',
    });
    expect(good.isError).toBeFalsy();

    const undone = json<{ undone: boolean }>(await call('undo'));
    expect(undone.undone).toBe(true);
    const clip = json<{ clip: { volume: number } }>(await call('get_clip', { clipId }));
    expect(clip.clip.volume).toBe(1);
  }, 30_000);

  it('transcribes via the stub ai-worker and adds captions from the words', async () => {
    const res = await call('transcribe', { mediaId });
    expect(res.isError).toBeFalsy();
    const body = json<{
      ok: boolean;
      words: Array<{ text: string; start: number; dur: number; line: number }>;
      stats: { wordCount: number; backend: string; lang: string };
    }>(res);
    expect(body.ok).toBe(true);
    expect(body.stats.wordCount).toBe(3);
    expect(body.stats.backend).toBe('auto');
    expect(body.stats.lang).toBe('hinglish');
    // end-form word converted to dur; explicit line index preserved.
    expect(body.words[0]).toEqual({ text: 'kya', start: 0.5, dur: 0.4, line: 0 });
    expect(body.words[2]!.line).toBe(1);

    const caps = await call('add_captions', { words: body.words, style: 'word_pop', lang: 'hi-Latn' });
    expect(caps.isError).toBeFalsy();
    const capsBody = json<{ ok: boolean; captionTrackId: string; wordCount: number }>(caps);
    expect(capsBody.ok).toBe(true);
    expect(capsBody.captionTrackId).toMatch(/^cap_/);
    expect(capsBody.wordCount).toBe(3);
  }, 30_000);

  it('exports via the job queue and produces a sane h264+aac mp4', async () => {
    const startRes = await call('start_export', { fileName: 'final.mp4' });
    expect(startRes.isError).toBeFalsy();
    const { jobId, outputPath } = json<{ jobId: string; outputPath: string }>(startRes);
    expect(jobId).toMatch(/^job_/);

    let state = 'queued';
    let result: { outputPath: string; durationSeconds: number } | undefined;
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const status = json<{
        state: string;
        error?: string;
        result?: { outputPath: string; durationSeconds: number };
      }>(await call('get_job_status', { jobId }));
      state = status.state;
      if (state === 'done') {
        result = status.result!;
        break;
      }
      if (state === 'error') throw new Error(`export failed: ${status.error}`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    expect(state).toBe('done');
    expect(result!.outputPath).toBe(outputPath);

    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', outputPath,
    ]);
    const probed = JSON.parse(stdout) as {
      format?: { duration?: string };
      streams?: Array<{ codec_type?: string; codec_name?: string }>;
    };
    expect(Math.abs(Number(probed.format?.duration) - 6)).toBeLessThanOrEqual(0.3);
    expect(probed.streams?.find((s) => s.codec_type === 'video')?.codec_name).toBe('h264');
    expect(probed.streams?.find((s) => s.codec_type === 'audio')?.codec_name).toBe('aac');

    // Safety: a second export to the same file must refuse without overwrite.
    const clobber = await call('start_export', { fileName: 'final.mp4' });
    expect(clobber.isError).toBe(true);
    expect(firstText(clobber)).toContain('overwrite');
  }, 90_000);

  it('drives the motion-graphics ops through the real MCP server', async () => {
    // The one-command-API rule: shape layers, text animators and kinetic
    // captions must work from an agent exactly as they do from the UI.
    const layerTrack = json<{ results: Array<{ created: string[] }> }>(
      await call('apply_edits', { ops: [{ op: 'add_track', kind: 'video' }], description: 'motion track' }),
    ).results[0]!.created[0]!;

    const shape = await call('apply_edits', {
      ops: [
        {
          op: 'add_shape_clip',
          track: layerTrack,
          start: 0,
          shape: 'star',
          dur: 2,
          width: 160,
          height: 160,
          points: 6,
          strokeWidth: 4,
        },
      ],
      description: 'shape layer',
    });
    expect(shape.isError).toBeFalsy();
    const shapeIds = json<{ results: Array<{ created: string[] }> }>(shape).results[0]!.created;
    expect(shapeIds.some((id) => id.startsWith('fx_'))).toBe(true);
    expect(shapeIds.some((id) => id.startsWith('c_'))).toBe(true);

    // A text layer, an animator on it, and a keyframed range selector.
    const textTrack = json<{ results: Array<{ created: string[] }> }>(
      await call('apply_edits', { ops: [{ op: 'add_track', kind: 'video' }], description: 'text track' }),
    ).results[0]!.created[0]!;
    const textIds = json<{ results: Array<{ created: string[] }> }>(
      await call('apply_edits', {
        ops: [{ op: 'add_text_clip', track: textTrack, start: 0, text: 'doston', dur: 2 }],
        description: 'text layer',
      }),
    ).results[0]!.created;
    const textClip = textIds.find((id) => id.startsWith('c_'))!;

    const animator = await call('apply_edits', {
      ops: [{ op: 'add_text_animator', clip: textClip, selectorStart: 0, selectorEnd: 30, scale: 160 }],
      description: 'text animator',
    });
    expect(animator.isError).toBeFalsy();
    const animatorFx = json<{ results: Array<{ created: string[] }> }>(animator).results[0]!.created[0]!;

    const keyed = await call('apply_edits', {
      ops: [
        {
          op: 'set_animation',
          effect: animatorFx,
          param: 'selectorOffset',
          keyframes: [
            { t: 0, value: -30 },
            { t: 2, value: 100 },
          ],
        },
      ],
      description: 'sweep the selector',
    });
    expect(keyed.isError).toBeFalsy();

    // And the kinetic caption styles, which expand into real per-word layers.
    const capTrack = json<{ results: Array<{ created: string[] }> }>(
      await call('apply_edits', { ops: [{ op: 'add_track', kind: 'video' }], description: 'caption track' }),
    ).results[0]!.created[0]!;
    const kinetic = await call('apply_edits', {
      ops: [
        {
          op: 'add_kinetic_captions',
          track: capTrack,
          style: 'kinetic_typewriter',
          words: [
            { text: 'kya', start: 0, dur: 0.6 },
            { text: 'haal', start: 0.6, dur: 0.6 },
          ],
        },
      ],
      description: 'kinetic captions',
    });
    expect(kinetic.isError).toBeFalsy();
    expect(json<{ results: Array<{ created: string[] }> }>(kinetic).results[0]!.created.length).toBeGreaterThan(4);

    // An unknown shape kind is rejected by the WIRE schema, before the engine.
    const bad = await call('apply_edits', {
      ops: [{ op: 'add_shape_clip', track: layerTrack, start: 3, shape: 'blob' }],
      description: 'nonsense shape',
    });
    expect(bad.isError).toBe(true);

    // Everything above is visible in the picture the agent can look at.
    const frame = await call('get_frame', { at: 0.5, width: 320 });
    expect(frame.isError).toBeFalsy();
    const image = frame.content.find((c) => c.type === 'image');
    expect(image?.mimeType).toBe('image/png');
    expect(Buffer.from(image!.data!, 'base64').subarray(0, 8)).toEqual(PNG_MAGIC);
  }, 90_000);

  /* ---------------------------------------------------------------- */
  /* Doc 02 §6.1 gaps closed in the escape-hatch wave                  */
  /* ---------------------------------------------------------------- */

  it('get_selection admits it has no UI instead of inventing a selection', async () => {
    const res = await call('get_selection');
    expect(res.isError).toBeFalsy();
    const body = json<{
      hasSelection: boolean;
      mode: string;
      selectedClipIds: string[];
      playheadSeconds: number | null;
      note: string;
    }>(res);
    expect(body.hasSelection).toBe(false);
    expect(body.mode).toBe('standalone');
    expect(body.selectedClipIds).toEqual([]);
    expect(body.playheadSeconds).toBeNull();
    expect(body.note).toMatch(/no UI/);
  }, 15_000);

  it('get_clip_thumbnails returns a real filmstrip of the clip source', async () => {
    const res = await call('get_clip_thumbnails', { clipId, count: 4, tileWidth: 96 });
    expect(res.isError).toBeFalsy();
    const image = res.content.find((c) => c.type === 'image');
    expect(image?.mimeType).toBe('image/png');
    const png = Buffer.from(image!.data!, 'base64');
    expect(png.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
    // 4 tiles side by side: the strip is wider than it is tall, and the
    // caption carries both clocks so the agent can act on what it sees.
    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);
    expect(width).toBe(4 * 96);
    expect(width).toBeGreaterThan(height);
    const caption = firstText(res);
    expect(caption).toContain('4 tiles');
    expect(caption).toContain('sourceSeconds');
    expect(caption).toContain('timelineSeconds');
  }, 60_000);

  it('get_waveform_image draws the clip audio, and refuses a virtual layer honestly', async () => {
    const res = await call('get_waveform_image', { clipId, width: 320, height: 64 });
    expect(res.isError).toBeFalsy();
    const png = Buffer.from(res.content.find((c) => c.type === 'image')!.data!, 'base64');
    expect(png.readUInt32BE(16)).toBe(320);
    expect(png.readUInt32BE(20)).toBe(64);

    const nonsense = await call('get_waveform_image', { mediaId: 'm_nope' });
    expect(nonsense.isError).toBe(true);
    expect(firstText(nonsense)).toContain('not_found');
  }, 60_000);

  it('run_script is OFF until a human enables it for the project', async () => {
    const res = await call('run_script', { steps: [{ cmd: 'get_project_summary' }] });
    expect(res.isError).toBe(true);
    const body = json<{
      code: string;
      enable: { file: string; contents: unknown };
    }>(res);
    expect(body.code).toBe('run_script.disabled');
    expect(body.enable.file).toBe(join(projectDir, 'sangam.permissions.json'));
    expect(body.enable.contents).toMatchObject({ runScript: { enabled: true } });
  }, 15_000);

  it('run_script composes commands with forward references once enabled', async () => {
    const permission = join(projectDir, 'sangam.permissions.json');
    await writeFile(permission, JSON.stringify({ runScript: { enabled: true, maxSteps: 10 } }));
    try {
      // The point of the escape hatch: add_track THEN add_clip on the id that
      // track minted, in ONE call — which apply_edits alone cannot do.
      const res = await call('run_script', {
        description: 'lay a second copy on a new track',
        steps: [
          { cmd: 'apply_edits', as: 'track', args: { ops: [{ op: 'add_track', kind: 'video' }] } },
          {
            cmd: 'apply_edits',
            args: {
              ops: [
                {
                  op: 'add_clip',
                  track: '${track.results.0.created.0}',
                  media: mediaId,
                  start: 0,
                  dur: 1,
                },
              ],
            },
          },
          { cmd: 'get_project_summary', as: 'after' },
        ],
      });
      expect(res.isError).toBeFalsy();
      const body = json<{
        ok: boolean;
        steps: Array<{ cmd: string; ok: boolean; result?: unknown }>;
      }>(res);
      expect(body.ok).toBe(true);
      expect(body.steps).toHaveLength(3);
      const summary = body.steps[2]!.result as { tracks: Array<{ id: string; clipCount: number }> };
      const newTrack = (body.steps[0]!.result as { results: Array<{ created: string[] }> }).results[0]!
        .created[0]!;
      expect(summary.tracks.find((t) => t.id === newTrack)?.clipCount).toBe(1);

      // A command outside the allow-list is refused BEFORE anything runs.
      const denied = await call('run_script', {
        steps: [{ cmd: 'get_project_summary' }, { cmd: 'start_export', args: { fileName: 'x.mp4' } }],
      });
      expect(denied.isError).toBe(true);
      const deniedBody = json<{ code: string; allowed: string[] }>(denied);
      expect(deniedBody.code).toBe('run_script.command_not_allowed');
      expect(deniedBody.allowed).toContain('apply_edits');
      expect(deniedBody.allowed).not.toContain('start_export');

      // An unresolvable reference stops the script instead of sending
      // "undefined" to the engine as a track id.
      const badRef = await call('run_script', {
        steps: [{ cmd: 'apply_edits', args: { ops: [{ op: 'add_clip', track: '${9.nope}', media: mediaId, start: 0 }] } }],
      });
      expect(badRef.isError).toBe(true);
      expect(firstText(badRef)).toContain('run_script.bad_ref');
    } finally {
      await unlink(permission);
    }
  }, 60_000);

  it('exports OpenTimelineIO and reports EVERY drop in the tool text', async () => {
    // A grade, a crop and a caption track are all things OTIO cannot hold —
    // the point of the test is that the tool SAYS SO, not that the file exists.
    await call('apply_edits', {
      ops: [
        { op: 'add_effect', clip: clipId, type: 'color.basic', params: { saturation: 20 } },
        { op: 'set_clip_props', clip: clipId, crop: { left: 0.1, top: 0.1, right: 0.1, bottom: 0.1, radius: 0 } },
      ],
    });

    const res = await call('export_otio', { fileName: 'handoff.otio' });
    expect(res.isError).toBeFalsy();
    const text = firstText(res);
    expect(text).toContain('handoff.otio');
    expect(text).toContain('not a round trip');
    // The drop list, verbatim: kind, count and what to do about it.
    expect(text).toContain('effects');
    expect(text).toContain('crop');
    const payload = JSON.parse(text.slice(text.lastIndexOf('\n') + 1)) as {
      path: string;
      roundTrip: boolean;
      dropped: Array<{ kind: string; count: number; detail: string }>;
    };
    expect(payload.roundTrip).toBe(false);
    expect(payload.dropped.map((d) => d.kind)).toContain('effects');
    for (const drop of payload.dropped) {
      expect(drop.count).toBeGreaterThan(0);
      expect(drop.detail.length).toBeGreaterThan(0);
    }

    // The file really is OTIO, and a second export does not clobber the first.
    const written = JSON.parse(await readFile(payload.path, 'utf8')) as Record<string, unknown>;
    expect(written['OTIO_SCHEMA']).toBe('Timeline.1');
    const again = await call('export_otio', { fileName: 'handoff.otio' });
    expect(firstText(again)).toContain('handoff_2.otio');

    await call('apply_edits', { ops: [{ op: 'set_clip_props', clip: clipId, crop: null }] });
  }, 30_000);

  it('instantiates a .sgt named by REFERENCE — no design pasted into apply_edits', async () => {
    const rt2 = (num: number, den = 1): { num: number; den: number } => ({ num, den });
    const template = {
      version: 1,
      kind: 'sangam.template',
      id: 'sgt_mcpservertest',
      name: 'MCP Title',
      design: { width: 640, height: 360, fps: rt2(30) },
      dur: rt2(2),
      tracks: [{ id: 'tt_title', kind: 'video', name: 'V1', clips: ['tc_title'] }],
      clips: {
        tc_title: {
          id: 'tc_title',
          track: 'tt_title',
          source: { virtual: 'text' },
          in: rt2(0),
          dur: rt2(2),
          start: rt2(0),
          fx: ['tfx_title'],
          speed: rt2(1),
          volume: 1,
        },
      },
      effects: {
        tfx_title: {
          id: 'tfx_title',
          type: 'text.basic',
          params: { text: 'Placeholder', fontSize: 44, color: '0xFFFFFF', x: 0, y: 0, opacity: 100 },
        },
      },
      slots: [
        {
          id: 'sl_headline',
          key: 'headline',
          label: 'Headline',
          kind: 'text',
          default: 'Placeholder',
          targets: [{ effect: 'tfx_title', param: 'text' }],
        },
      ],
    };
    await mkdir(join(projectDir, 'templates'), { recursive: true });
    await writeFile(join(projectDir, 'templates', 'mcp-title.sgt'), JSON.stringify(template), 'utf8');

    const ok = await call('apply_edits', {
      ops: [
        { op: 'instantiate_template', template: 'mcp-title', at: 1, values: { headline: 'Namaste dosto' } },
      ],
      description: 'instantiate by name',
    });
    expect(ok.isError).toBeFalsy();

    const doc = JSON.parse(await readFile(join(projectDir, 'project.sangam'), 'utf8')) as {
      effects: Record<string, { type: string; params: Record<string, unknown> }>;
    };
    const titles = Object.values(doc.effects).filter((e) => e.type === 'text.basic');
    expect(titles.some((e) => e.params['text'] === 'Namaste dosto')).toBe(true);
    // The template's own ids never reach the document.
    expect(JSON.stringify(doc)).not.toContain('tfx_title');

    // An unknown reference names what IS available rather than failing blankly.
    const bad = await call('apply_edits', {
      ops: [{ op: 'instantiate_template', template: 'no-such-design', at: 0 }],
    });
    expect(bad.isError).toBe(true);
    expect(firstText(bad)).toContain('MCP Title');
  }, 30_000);

  it('import_media_from_url refuses the dangerous shapes with machine-readable codes', async () => {
    // The tool exists, reaches the session, and its refusals arrive with the
    // code intact — which is what lets an agent tell "ask for an https link"
    // apart from "that host is off limits". The download happy path is proven
    // against a real HTTP server in test/url-import.test.ts.
    // Standalone list_media answers { media, offlineCount, relinkCandidates? }
    // — it used to be a bare array, and the shape moved when offline media
    // landed. Both modes now agree with the host command's shape.
    const mediaBefore = json<{ media: unknown[] }>(await call('list_media')).media;
    const cases: Array<[string, string]> = [
      ['http://example.test/a.png', 'url.scheme'],
      ['https://127.0.0.1/a.png', 'url.blocked_host'],
      ['https://169.254.169.254/latest/meta-data/', 'url.blocked_host'],
      ['https://user:pw@example.test/a.png', 'url.credentials'],
      ['file:///etc/passwd', 'url.scheme'],
    ];
    for (const [url, code] of cases) {
      const res = await call('import_media_from_url', { url });
      expect(res.isError, url).toBe(true);
      expect(firstText(res), url).toContain(code);
    }
    // Nothing was added to the project by any of them.
    const mediaAfter = json<{ media: unknown[] }>(await call('list_media')).media;
    expect(mediaAfter.length).toBe(mediaBefore.length);
  }, 30_000);

  it('drives sequences and a nest through the real MCP server, with NO new tools', async () => {
    // The whole nesting surface rides tools that already existed: sequences are
    // created, opened and nested with apply_edits ops, and read from
    // get_project_summary's index. Tool count is unchanged, which is the point
    // (Doc 02 §6.1 — hosts degrade past ~40-60 tools).
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain('create_sequence');
    expect(names).not.toContain('get_sequences');

    const made = await call('apply_edits', {
      ops: [{ op: 'create_sequence', name: 'Insert', width: 320, height: 180, activate: false }],
    });
    expect(made.isError).toBeFalsy();
    const insertId = json<{ results: Array<{ created: string[] }> }>(made).results[0]!.created[0]!;
    expect(insertId.startsWith('s_')).toBe(true);

    // Build the inner timeline, addressing it BY NAME — the reference an agent
    // has after reading the summary.
    const filled = await call('apply_edits', {
      ops: [{ op: 'add_track', kind: 'video', sequence: 'Insert' }],
    });
    const innerTrack = json<{ results: Array<{ created: string[] }> }>(filled).results[0]!.created[0]!;
    const clipped = await call('apply_edits', {
      ops: [{ op: 'add_clip', track: innerTrack, media: mediaId, start: 0, in: 0, dur: 1 }],
    });
    expect(clipped.isError).toBeFalsy();

    // The summary describes ONE sequence in full and indexes the rest.
    const summary = json<{
      sequenceId: string;
      sequences: Array<{ id: string; name: string; durationSeconds: number; nests: string[]; nestedIn: string[] }>;
    }>(await call('get_project_summary'));
    expect(summary.sequences.map((s) => s.name)).toContain('Insert');
    expect(summary.sequences.find((s) => s.id === insertId)?.durationSeconds).toBe(1);

    // Ask for the OTHER sequence without opening it.
    const inner = json<{ sequenceId: string; tracks: unknown[] }>(
      await call('get_project_summary', { sequence: 'Insert' }),
    );
    expect(inner.sequenceId).toBe(insertId);

    // Nest it in the open sequence, then look at it.
    const trackId = json<{ tracks: Array<{ id: string }> }>(await call('get_project_summary')).tracks[0]!.id;
    const nested = await call('apply_edits', {
      ops: [{ op: 'add_nested_clip', track: trackId, sequence: insertId, start: 30 }],
    });
    expect(nested.isError).toBeFalsy();

    const after = json<{
      sequences: Array<{ id: string; nests: string[]; nestedIn: string[] }>;
      tracks: Array<{ clips: Array<{ id: string; nestOf?: string }> }>;
    }>(await call('get_project_summary'));
    expect(after.sequences.find((s) => s.id === insertId)?.nestedIn).toEqual([summary.sequenceId]);
    expect(after.tracks.some((t) => t.clips.some((c) => c.nestOf === insertId))).toBe(true);

    const frame = await call('get_frame', { at: 30.5, width: 160, quality: 'draft' });
    expect(frame.isError).toBeFalsy();
    expect(Buffer.from(frame.content.find((c) => c.type === 'image')!.data!, 'base64')
      .subarray(0, 8)
      .equals(PNG_MAGIC)).toBe(true);

    // A cycle is refused at the op, with the loop named.
    const cycle = await call('apply_edits', {
      ops: [{ op: 'add_nested_clip', track: innerTrack, sequence: summary.sequenceId, start: 2 }],
    });
    expect(cycle.isError).toBe(true);
    expect(firstText(cycle)).toContain('sequence.cycle');

    // Clean up so later assertions in this file see the timeline they expect.
    const nestClip = after.tracks
      .flatMap((t) => t.clips)
      .find((c) => c.nestOf === insertId)!.id;
    await call('apply_edits', { ops: [{ op: 'delete_clip', clip: nestClip }] });
    await call('apply_edits', { ops: [{ op: 'delete_sequence', sequence: insertId }] });
  }, 60_000);

  it('ships the four workflow recipes as MCP prompts', async () => {
    const listed = await client.listPrompts();
    expect(listed.prompts.map((p) => p.name).sort()).toEqual([
      'caption_pass',
      'rough_cut',
      'shorts_pass',
      'verify_edit',
    ]);

    const shorts = await client.getPrompt({ name: 'shorts_pass', arguments: { media_id: mediaId, count: '2' } });
    const text = shorts.messages.map((m) => (m.content.type === 'text' ? m.content.text : '')).join('\n');
    expect(text).toContain(mediaId);
    expect(text).toContain('find_viral_clips');
    // The recipe encodes the loops this codebase proved, not generic advice.
    expect(text).toContain('snapshot_project');
    expect(text).toContain('remapFromMedia');
    expect(text).toContain('get_contact_sheet');

    const verify = await client.getPrompt({ name: 'verify_edit', arguments: { snapshot_id: snapshotId } });
    const verifyText = verify.messages.map((m) => (m.content.type === 'text' ? m.content.text : '')).join('\n');
    // Standalone has diff_frames, so the recipe must reach for it by name.
    expect(verifyText).toContain('diff_frames');
    expect(verifyText).toContain(snapshotId);
  }, 15_000);
});
