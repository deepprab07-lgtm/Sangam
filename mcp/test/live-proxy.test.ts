// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url));
// 1x1 red PNG.
const TINY_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

let fakeHost: Server;
let hostPort: number;
let client: Client;
const received: Array<{ cmd: string; args: unknown }> = [];

interface ToolResult {
  isError?: boolean;
  content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
}

beforeAll(async () => {
  // A fake Sangam app host: records commands, answers like handlers.ts would.
  fakeHost = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      const { cmd, args } = JSON.parse(body) as { cmd: string; args: unknown };
      received.push({ cmd, args });
      res.writeHead(200, { 'content-type': 'application/json' });
      if (cmd === 'get_summary') {
        res.end(JSON.stringify({ projectId: 'proj_x', name: 'Fake', durationSeconds: 8 }));
      } else if (cmd === 'get_frame') {
        res.end(JSON.stringify({ pngBase64: TINY_PNG, widthPx: 1, heightPx: 1, atSeconds: 1 }));
      } else if (cmd === 'get_clip_thumbnails') {
        res.end(
          JSON.stringify({
            pngBase64: TINY_PNG,
            widthPx: 4,
            heightPx: 1,
            mediaId: 'm_1',
            clipId: 'c_1',
            fromSeconds: 2,
            toSeconds: 6,
            tiles: [
              { sourceSeconds: 2.5, timelineSeconds: 0.5 },
              { sourceSeconds: 5.5, timelineSeconds: 3.5 },
            ],
          }),
        );
      } else if (cmd === 'get_waveform_image') {
        res.end(
          JSON.stringify({
            pngBase64: TINY_PNG,
            widthPx: 1,
            heightPx: 1,
            mediaId: 'm_1',
            clipId: 'c_1',
            fromSeconds: 2,
            toSeconds: 6,
          }),
        );
      } else if (cmd === 'export_otio') {
        res.end(
          JSON.stringify({
            path: '/p/exports/timeline.otio',
            fileName: 'timeline.otio',
            durationSeconds: 8,
            warnings: ['1 caption track(s) (20 words) dropped'],
            dropped: [
              { kind: 'effects', count: 3, detail: 'OTIO models structure, not looks. Re-grade in the target application.' },
              { kind: 'captions', count: 1, detail: 'OTIO has no caption model. Export SRT alongside.' },
            ],
            roundTrip: false,
          }),
        );
      } else if (cmd === 'apply_edits') {
        res.end(JSON.stringify({ error: { code: 'bad_op', message: 'nope', issues: [] } }));
      } else {
        res.end(JSON.stringify({ ok: true }));
      }
    });
  });
  await new Promise<void>((resolve) => fakeHost.listen(0, '127.0.0.1', resolve));
  const addr = fakeHost.address();
  hostPort = typeof addr === 'object' && addr !== null ? addr.port : 0;

  client = new Client({ name: 'live-proxy-test', version: '0' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [join(PKG_ROOT, 'bin', 'sangam-mcp.js')],
      env: { ...process.env, SANGAM_CONNECT_URL: `http://127.0.0.1:${hostPort}` },
    }),
  );
}, 30_000);

afterAll(async () => {
  await client.close();
  await new Promise<void>((resolve) => fakeHost.close(() => resolve()));
});

describe('live-connect MCP proxy', () => {
  it('forwards tool calls to the app command API', async () => {
    const res = (await client.callTool({
      name: 'get_project_summary',
      arguments: {},
    })) as unknown as ToolResult;
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(res.content[0]!.text!)).toMatchObject({ name: 'Fake' });
    expect(received.at(-1)).toMatchObject({ cmd: 'get_summary' });
  });

  it('converts frame results into MCP image content', async () => {
    const res = (await client.callTool({
      name: 'get_frame',
      arguments: { at: 1, quality: 'draft' },
    })) as unknown as ToolResult;
    expect(res.isError).toBeFalsy();
    expect(res.content[0]).toMatchObject({ type: 'image', mimeType: 'image/png', data: TINY_PNG });
  });

  it('maps host error envelopes to isError results', async () => {
    const res = (await client.callTool({
      name: 'apply_edits',
      arguments: { ops: [{ op: 'bogus' }] },
    })) as unknown as ToolResult;
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('bad_op');
  });

  it('proxies match_color, so the Lumetri colour match is on the agent path too', async () => {
    const res = (await client.callTool({
      name: 'match_color',
      arguments: { clipId: 'c_1', referenceClipId: 'c_2' },
    })) as unknown as ToolResult;
    expect(res.isError).toBeFalsy();
    expect(received.at(-1)).toMatchObject({
      cmd: 'match_color',
      args: { clipId: 'c_1', referenceClipId: 'c_2' },
    });
  });

  it('proxies tts_voiceover as a sourceless run_ai_job (no mediaId at all)', async () => {
    const res = (await client.callTool({
      name: 'tts_voiceover',
      arguments: { text: 'namaste doston', voice: 'hi_male', speed: 1.1 },
    })) as unknown as ToolResult;
    expect(res.isError).toBeFalsy();
    const sent = received.at(-1) as { cmd: string; args: Record<string, unknown> };
    expect(sent.cmd).toBe('run_ai_job');
    expect(sent.args).toEqual({
      kind: 'tts',
      params: { text: 'namaste doston', voice: 'hi_male', speed: 1.1 },
    });
    expect(sent.args['mediaId']).toBeUndefined();
  });

  it('proxies find_filler_words with its detection options', async () => {
    const res = (await client.callTool({
      name: 'find_filler_words',
      arguments: { mediaId: 'm_1', aggressive: true, keep: ['chalo'] },
    })) as unknown as ToolResult;
    expect(res.isError).toBeFalsy();
    expect(received.at(-1)).toMatchObject({
      cmd: 'run_ai_job',
      args: { kind: 'fillers', mediaId: 'm_1', params: { aggressive: true, keep: ['chalo'] } },
    });
  });

  it('estimate_ai_job accepts the tts kind without a mediaId', async () => {
    const res = (await client.callTool({
      name: 'estimate_ai_job',
      arguments: { kind: 'tts', params: { text: 'ek do teen' } },
    })) as unknown as ToolResult;
    expect(res.isError).toBeFalsy();
    expect(received.at(-1)).toMatchObject({ cmd: 'estimate_ai_job', args: { kind: 'tts' } });
  });

  it('reads the USER selection from the app (live mode is the only place it exists)', async () => {
    const res = (await client.callTool({ name: 'get_selection', arguments: {} })) as unknown as ToolResult;
    expect(res.isError).toBeFalsy();
    expect(received.at(-1)).toMatchObject({ cmd: 'get_selection', args: {} });
  });

  it('proxies the two source-level vision tools as image content', async () => {
    const strip = (await client.callTool({
      name: 'get_clip_thumbnails',
      arguments: { clipId: 'c_1', count: 4 },
    })) as unknown as ToolResult;
    expect(strip.isError).toBeFalsy();
    expect(received.at(-1)).toMatchObject({ cmd: 'get_clip_thumbnails', args: { clipId: 'c_1', count: 4 } });
    expect(strip.content[0]).toMatchObject({ type: 'image', mimeType: 'image/png', data: TINY_PNG });
    // The numbers that came with the picture must survive the proxy: a
    // filmstrip whose tile times were dropped is a picture you cannot act on.
    expect(strip.content[1]!.text).toContain('2 tiles');
    expect(strip.content[1]!.text).toContain('"sourceSeconds":5.5');
    expect(strip.content[1]!.text).toContain('"timelineSeconds":0.5');

    const wave = (await client.callTool({
      name: 'get_waveform_image',
      arguments: { clipId: 'c_1' },
    })) as unknown as ToolResult;
    expect(wave.isError).toBeFalsy();
    expect(received.at(-1)).toMatchObject({ cmd: 'get_waveform_image', args: { clipId: 'c_1' } });
    expect(wave.content[0]).toMatchObject({ type: 'image', mimeType: 'image/png' });
    expect(wave.content[1]!.text).toContain('source 2s → 6s');
  });

  it('forwards import_media_from_url — the app owns every network guard', async () => {
    const res = (await client.callTool({
      name: 'import_media_from_url',
      arguments: {
        url: 'https://cdn.example.test/generated/thumb.png',
        fileName: 'teaser thumbnail',
        maxBytes: 8_000_000,
      },
    })) as unknown as ToolResult;
    expect(res.isError).toBeFalsy();
    // Pure forwarding: the proxy never fetches anything itself, so https-only,
    // the SSRF host check, the streaming cap and the probe all stay in ONE
    // place (the app), exactly like run_script's gate.
    expect(received.at(-1)).toMatchObject({
      cmd: 'import_media_from_url',
      args: {
        url: 'https://cdn.example.test/generated/thumb.png',
        fileName: 'teaser thumbnail',
        maxBytes: 8_000_000,
      },
    });
  });

  it('forwards run_script to the app, which owns the per-project gate', async () => {
    const res = (await client.callTool({
      name: 'run_script',
      arguments: { steps: [{ cmd: 'get_summary' }], description: 'peek' },
    })) as unknown as ToolResult;
    expect(res.isError).toBeFalsy();
    // The proxy does NOT decide: the host reads the project's permission file.
    expect(received.at(-1)).toMatchObject({
      cmd: 'run_script',
      args: { steps: [{ cmd: 'get_summary' }], description: 'peek' },
    });
  });

  it('proxies export_otio and repeats the DROP LIST verbatim in its text', async () => {
    const res = (await client.callTool({
      name: 'export_otio',
      arguments: { fileName: 'timeline.otio' },
    })) as unknown as ToolResult;
    expect(res.isError).toBeFalsy();
    const text = res.content[0]!.text!;
    // The file alone is not the deliverable: the agent must be able to tell
    // the person opening it in Resolve what is not in it.
    expect(text).toContain('timeline.otio');
    expect(text).toContain('not a round trip');
    expect(text).toContain('effects (3)');
    expect(text).toContain('captions (1)');
    expect(text).toContain('Re-grade in the target application');
    // …and the machine-readable payload survives intact on the last line.
    const payload = JSON.parse(text.slice(text.lastIndexOf('\n') + 1)) as { dropped: unknown[] };
    expect(payload.dropped.length).toBe(2);
    expect(received.at(-1)).toMatchObject({ cmd: 'export_otio' });
  });

  it('carries instantiate_template and duck_audio straight through apply_edits', async () => {
    // The live proxy forwards ops untouched — the APP validates and resolves
    // them, which is what keeps one command API rather than two.
    await client.callTool({
      name: 'apply_edits',
      arguments: {
        ops: [
          { op: 'instantiate_template', template: 'podcast-lower-third', at: 2, values: { headline: 'hi' } },
          { op: 'duck_audio', clip: 'c_music', speech: [{ start: 1, dur: 2 }] },
        ],
      },
    });
    expect(received.at(-1)).toMatchObject({
      cmd: 'apply_edits',
      args: {
        ops: [
          { op: 'instantiate_template', template: 'podcast-lower-third' },
          { op: 'duck_audio', clip: 'c_music' },
        ],
      },
    });
  });

  it('offers loudness normalization on start_export', async () => {
    await client.callTool({
      name: 'start_export',
      arguments: { fileName: 'out.mp4', loudnessTargetLufs: -14 },
    });
    expect(received.at(-1)).toMatchObject({
      cmd: 'start_export',
      args: { fileName: 'out.mp4', loudnessTargetLufs: -14 },
    });
  });

  it('ships the four workflow recipes, worded for a shared live timeline', async () => {
    const listed = await client.listPrompts();
    expect(listed.prompts.map((p) => p.name).sort()).toEqual([
      'caption_pass',
      'rough_cut',
      'shorts_pass',
      'verify_edit',
    ]);
    const got = await client.getPrompt({ name: 'verify_edit', arguments: {} });
    const text = got.messages.map((m) => (m.content.type === 'text' ? m.content.text : '')).join('\n');
    expect(text).toContain('sharing ONE live timeline');
    // Live mode has no diff_frames, so the recipe must not send Claude at it.
    expect(text).not.toContain('diff_frames at');
    expect(text).toContain('get_frame');
  });

  it('reports the app as unreachable with actionable guidance', async () => {
    const lonely = new Client({ name: 'lonely', version: '0' });
    await lonely.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [join(PKG_ROOT, 'bin', 'sangam-mcp.js')],
        env: { ...process.env, SANGAM_CONNECT_URL: 'http://127.0.0.1:9' },
      }),
    );
    try {
      const res = (await lonely.callTool({
        name: 'get_project_summary',
        arguments: {},
      })) as unknown as ToolResult;
      expect(res.isError).toBe(true);
      expect(res.content[0]!.text).toContain('not reachable');
      expect(res.content[0]!.text).toContain('SANGAM_CONNECT_URL');
    } finally {
      await lonely.close();
    }
  });
});
