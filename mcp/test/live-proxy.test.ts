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
