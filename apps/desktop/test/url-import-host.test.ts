// @vitest-environment node
/**
 * `import_media_from_url` through the real command API — the host handler map
 * and the HTTP dev server — against a REAL local HTTP server.
 *
 * Separate file from host.test.ts on purpose: this one needs its own asset
 * server and its own env switch, and the download path is worth reading on its
 * own.
 *
 * The refusal cases matter more than the happy path here. This command is the
 * only one that reaches the network on a caller's say-so, and the caller may be
 * an agent acting on text it read out of a transcript or a frame. The full
 * reasoning lives at the top of mcp/src/url-import.ts.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createHandlers, dispatchCommand, type CommandHandlers, type HostState } from '../src/host/handlers.ts';
import { startDevServer } from '../src/host/dev-server.ts';
import { isCommandError, type CommandMap, type CommandName } from '../src/shared/commands.ts';

const execFileAsync = promisify(execFile);

let workDir: string;
let projectDir: string;
let state: HostState;
let handlers: CommandHandlers;
let assetServer: Server;
let assetPort: number;
let pngBytes: Buffer;
let savedAllowLocal: string | undefined;

const asset = (path: string): string => `http://127.0.0.1:${assetPort}${path}`;

function serveAsset(req: IncomingMessage, res: ServerResponse): void {
  const path = new URL(req.url ?? '/', 'http://x').pathname;
  if (path === '/thumb.png') {
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(pngBytes.length) });
    res.end(pngBytes);
    return;
  }
  if (path === '/redirected') {
    res.writeHead(302, { location: '/thumb.png' });
    res.end();
    return;
  }
  if (path === '/lies.png') {
    // Claims to be a PNG, is a shell script. The probe is what decides.
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end('#!/bin/sh\nrm -rf /\n');
    return;
  }
  res.writeHead(404);
  res.end();
}

/** Error envelope or result — the refusal cases want the code, not an exception. */
async function callRaw(args: Record<string, unknown>): Promise<unknown> {
  return dispatchCommand(handlers, 'import_media_from_url', args);
}

/** Typed call that throws on an error envelope — for the happy paths. */
async function call<C extends CommandName>(
  cmd: C,
  args: CommandMap[C]['args'],
): Promise<CommandMap[C]['result']> {
  const res = await dispatchCommand(handlers, cmd, args);
  if (isCommandError(res)) throw new Error(`${cmd} failed: ${res.error.code}: ${res.error.message}`);
  return res as CommandMap[C]['result'];
}

beforeAll(async () => {
  savedAllowLocal = process.env['SANGAM_ALLOW_LOCAL_URL_IMPORT'];
  workDir = await mkdtemp(join(tmpdir(), 'sangam-url-host-'));
  projectDir = join(workDir, 'project');

  const pngPath = join(workDir, 'thumb.png');
  await execFileAsync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=1', '-frames:v', '1', pngPath,
  ]);
  pngBytes = await readFile(pngPath);

  assetServer = createServer(serveAsset);
  await new Promise<void>((ok) => assetServer.listen(0, '127.0.0.1', ok));
  const addr = assetServer.address();
  assetPort = typeof addr === 'object' && addr !== null ? addr.port : 0;

  state = { session: null };
  handlers = createHandlers(state);
  const created = await dispatchCommand(handlers, 'create_project', {
    directory: projectDir,
    name: 'URL Host Test',
    width: 640,
    height: 360,
    fps: 30,
  });
  expect(isCommandError(created)).toBe(false);
}, 90_000);

afterAll(async () => {
  await new Promise<void>((ok) => assetServer.close(() => ok()));
  if (workDir) await rm(workDir, { recursive: true, force: true });
  if (savedAllowLocal === undefined) delete process.env['SANGAM_ALLOW_LOCAL_URL_IMPORT'];
  else process.env['SANGAM_ALLOW_LOCAL_URL_IMPORT'] = savedAllowLocal;
});

describe('import_media_from_url — refusals (the default posture)', () => {
  it('refuses http, loopback, private, link-local and credentialed URLs out of the box', async () => {
    delete process.env['SANGAM_ALLOW_LOCAL_URL_IMPORT'];
    const cases: Array<[string, string]> = [
      [asset('/thumb.png'), 'url.scheme'],
      ['https://127.0.0.1/x.png', 'url.blocked_host'],
      ['https://localhost/x.png', 'url.blocked_host'],
      ['https://10.0.0.5/x.png', 'url.blocked_host'],
      ['https://192.168.1.1/router.png', 'url.blocked_host'],
      // The cloud-metadata endpoint: the single most valuable SSRF target.
      ['https://169.254.169.254/latest/meta-data/', 'url.blocked_host'],
      ['https://[::1]/x.png', 'url.blocked_host'],
      ['https://user:secret@example.test/x.png', 'url.credentials'],
      ['file:///etc/passwd', 'url.scheme'],
      ['not a url', 'url.bad_url'],
    ];
    for (const [url, code] of cases) {
      const res = await callRaw({ url });
      expect(isCommandError(res), url).toBe(true);
      if (isCommandError(res)) expect(res.error.code, url).toBe(code);
    }
    // Nothing reached the project.
    expect((await call('list_media', {})).media).toHaveLength(0);
  }, 60_000);

  it('rejects bad arguments before touching the network', async () => {
    const noUrl = await callRaw({});
    expect(isCommandError(noUrl)).toBe(true);
    if (isCommandError(noUrl)) expect(noUrl.error.code).toBe('bad_args');
    const badCap = await callRaw({ url: 'https://example.test/x.png', maxBytes: -1 });
    expect(isCommandError(badCap)).toBe(true);
    if (isCommandError(badCap)) expect(badCap.error.code).toBe('bad_args');
  });
});

describe('import_media_from_url — the loop Doc 01 §6 asks for', () => {
  beforeAll(() => {
    // The local asset server IS loopback, so the developer switch has to be on.
    process.env['SANGAM_ALLOW_LOCAL_URL_IMPORT'] = '1';
  });

  it('downloads a generated still into the bin, indistinguishable from a dragged file', async () => {
    const res = await callRaw({ url: asset('/thumb.png') });
    expect(isCommandError(res)).toBe(false);
    if (isCommandError(res)) return;
    const imported = res as {
      mediaId: string;
      kind: string;
      fileName: string;
      path: string;
      bytes: number;
      contentType: string | null;
      finalUrl: string;
      redirects: string[];
    };
    expect(imported.mediaId).toMatch(/^m_/);
    expect(imported.kind).toBe('image');
    expect(imported.fileName).toBe('thumb.png');
    expect(imported.bytes).toBe(pngBytes.length);
    expect(imported.contentType).toBe('image/png');
    expect(imported.redirects).toEqual([]);
    expect(imported.path.startsWith(join(projectDir, 'media'))).toBe(true);

    // In the bin, in list_media, exactly like anything else.
    const media = await call('list_media', {});
    expect(media.media.some((m) => m.id === imported.mediaId)).toBe(true);
    // And it is placeable: the whole point is ordinary project media.
    const track = await call('apply_edits', { ops: [{ op: 'add_track', kind: 'video' }] });
    const trackId = track.results?.[0]?.created[0];
    const placed = await call('apply_edits', {
      ops: [{ op: 'add_clip', track: trackId!, media: imported.mediaId, start: 0, dur: 2 }],
      description: 'place the generated still',
    });
    expect(placed.ok).toBe(true);
  }, 60_000);

  it('follows a redirect and reports the chain', async () => {
    const res = await callRaw({ url: asset('/redirected') });
    expect(isCommandError(res)).toBe(false);
    if (isCommandError(res)) return;
    const imported = res as { fileName: string; redirects: string[]; finalUrl: string };
    expect(imported.redirects).toHaveLength(1);
    expect(imported.finalUrl.endsWith('/thumb.png')).toBe(true);
    // Never overwritten: the second copy of the same name is uniquified.
    expect(imported.fileName).toBe('thumb_2.png');
  }, 60_000);

  it('THE PROBE DECIDES: image/png over a shell script is refused and leaves no orphan', async () => {
    const beforeFiles = (await readdir(join(projectDir, 'media'))).length;
    const beforeCount = (await call('list_media', {})).media.length;

    const res = await callRaw({ url: asset('/lies.png') });
    expect(isCommandError(res)).toBe(true);
    if (isCommandError(res)) {
      expect(res.error.code).toBe('url.not_media');
      expect(res.error.message).toContain('Nothing was added');
    }

    // No document entry AND no file: media/ used to keep the orphan copy,
    // because import_media copies before it probes (fixed in ProjectSession).
    expect((await readdir(join(projectDir, 'media'))).length).toBe(beforeFiles);
    expect((await call('list_media', {})).media.length).toBe(beforeCount);
    // The staging area is empty too.
    const staged = await readdir(join(projectDir, 'cache', 'downloads')).catch(() => [] as string[]);
    expect(staged).toHaveLength(0);
  }, 60_000);

  it('enforces the caller-supplied byte cap', async () => {
    const res = await callRaw({ url: asset('/thumb.png'), maxBytes: 16 });
    expect(isCommandError(res)).toBe(true);
    if (isCommandError(res)) expect(res.error.code).toBe('url.too_large');
  }, 60_000);

  it('is reachable over the HTTP command API and bumps seq like any mutation', async () => {
    const handle = await startDevServer({ port: 0, state, handlers });
    try {
      const seqBefore = state.seq ?? 0;
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/command`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          cmd: 'import_media_from_url',
          args: { url: asset('/thumb.png'), fileName: 'magnific poster' },
        }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { fileName?: string; kind?: string };
      expect(body.kind).toBe('image');
      // Our sanitizer names it, and the extension comes from the content.
      expect(body.fileName).toBe('magnific poster.png');
      expect(state.seq).toBeGreaterThan(seqBefore);
    } finally {
      await handle.close();
    }
  }, 60_000);
});
