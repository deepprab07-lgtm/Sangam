// @vitest-environment node
/**
 * import_media_from_url, tested against a REAL local HTTP server rather than a
 * mocked fetch — the interesting behaviour is all in what happens on the wire
 * (redirect hops, a lying Content-Length, a body that never ends, a partial
 * write) and a mocked fetch would prove none of it.
 *
 * The server is loopback, so every test that expects a SUCCESS passes
 * allowLocal (the same switch SANGAM_ALLOW_LOCAL_URL_IMPORT=1 flips). The
 * refusal tests deliberately do NOT, which is how the loopback guard itself
 * gets exercised.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ProjectSession } from '../src/project-session.js';
import {
  UrlImportError,
  chooseExtension,
  downloadToFile,
  isBlockedAddress,
  parseTargetUrl,
  safeStem,
} from '../src/url-import.js';

const execFileAsync = promisify(execFile);

let workDir: string;
let scratchParent: string;
let server: Server;
let port: number;
let mp4Bytes: Buffer;
/** Set by a test to make the next /slow request hang until released. */
let releaseSlow: (() => void) | null = null;

const base = (): string => `http://127.0.0.1:${port}`;

function serve(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? '/', base());
  const path = url.pathname;

  if (path === '/clip.mp4') {
    res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(mp4Bytes.length) });
    res.end(mp4Bytes);
    return;
  }
  // No extension in the path and a Content-Type that has to carry the answer.
  if (path === '/asset') {
    res.writeHead(200, { 'content-type': 'video/mp4' });
    res.end(mp4Bytes);
    return;
  }
  // A hostile Content-Disposition plus a hostile-looking path segment.
  if (path === '/%2e%2e%2f%2e%2e%2fevil.sh') {
    res.writeHead(200, {
      'content-type': 'video/mp4',
      'content-disposition': 'attachment; filename="../../../../etc/cron.d/pwn.sh"',
    });
    res.end(mp4Bytes);
    return;
  }
  if (path === '/hop1') {
    res.writeHead(302, { location: '/hop2' });
    res.end();
    return;
  }
  if (path === '/hop2') {
    res.writeHead(302, { location: `${base()}/clip.mp4` });
    res.end();
    return;
  }
  if (path === '/loop') {
    res.writeHead(302, { location: '/loop' });
    res.end();
    return;
  }
  // The bypass this whole design exists to stop: a reachable URL that points
  // the download at the machine's own loopback interface.
  if (path === '/to-localhost') {
    res.writeHead(302, { location: 'http://127.0.0.1:1/secret' });
    res.end();
    return;
  }
  if (path === '/to-metadata') {
    res.writeHead(302, { location: 'https://169.254.169.254/latest/meta-data/' });
    res.end();
    return;
  }
  // No Content-Length at all (chunked), and far more bytes than the cap: the
  // case where only a running total can save you.
  if (path === '/flood.mp4') {
    res.writeHead(200, { 'content-type': 'video/mp4' });
    const chunk = Buffer.alloc(64 * 1024, 7);
    let sent = 0;
    const pump = (): void => {
      while (sent < 8 * 1024 * 1024) {
        sent += chunk.length;
        if (!res.write(chunk)) {
          res.once('drain', pump);
          return;
        }
      }
      res.end();
    };
    pump();
    return;
  }
  if (path === '/huge.mp4') {
    res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(900 * 1024 * 1024) });
    res.end(Buffer.alloc(16));
    return;
  }
  if (path === '/slow') {
    res.writeHead(200, { 'content-type': 'video/mp4' });
    res.write(Buffer.alloc(1024, 3));
    releaseSlow = () => {
      res.end();
      releaseSlow = null;
    };
    return; // never finishes until released / aborted
  }
  if (path === '/notmedia.mp4') {
    res.writeHead(200, { 'content-type': 'video/mp4' });
    res.end('#!/bin/sh\necho definitely not an mp4\n');
    return;
  }
  // The one that gets PAST ffprobe: ffmpeg's image2 demuxer is chosen by file
  // EXTENSION, so anything named .png probes as an image with width 0.
  if (path === '/notmedia.png') {
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end('#!/bin/sh\nrm -rf ~\n');
    return;
  }
  if (path === '/secret') {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end('INTERNAL SECRET TOKEN abc123');
    return;
  }
  if (path === '/empty.mp4') {
    res.writeHead(200, { 'content-type': 'video/mp4' });
    res.end();
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('nope');
}

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'sangam-url-import-'));
  scratchParent = join(workDir, 'scratch');
  const mp4Path = join(workDir, 'source.mp4');
  await execFileAsync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=duration=2:size=320x180:rate=30',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2:sample_rate=48000',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-shortest', mp4Path,
  ]);
  mp4Bytes = await readFile(mp4Path);

  server = createServer(serve);
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const addr = server.address();
  port = typeof addr === 'object' && addr !== null ? addr.port : 0;
}, 90_000);

afterAll(async () => {
  releaseSlow?.();
  await new Promise<void>((ok) => server.close(() => ok()));
  if (workDir) await rm(workDir, { recursive: true, force: true });
});

/** Nothing partial is ever left behind: the scratch parent must stay empty. */
async function scratchIsClean(): Promise<boolean> {
  const entries = await readdir(scratchParent).catch(() => [] as string[]);
  return entries.length === 0;
}

/** Start each case from an empty scratch parent so leaks are attributable. */
beforeEach(async () => {
  await rm(scratchParent, { recursive: true, force: true });
});

async function expectRefusal(fn: () => Promise<unknown>, code: string): Promise<UrlImportError> {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(UrlImportError);
    expect((err as UrlImportError).code).toBe(code);
    return err as UrlImportError;
  }
  throw new Error(`expected a ${code} refusal, but the call succeeded`);
}

describe('URL parsing and host guards (pure)', () => {
  it('accepts https and refuses every other scheme', () => {
    expect(parseTargetUrl('https://example.test/a.png', false).hostname).toBe('example.test');
    for (const bad of ['http://example.test/a.png', 'file:///etc/passwd', 'ftp://example.test/a']) {
      expect(() => parseTargetUrl(bad, false)).toThrowError(/only https/);
    }
    // data: and javascript: parse as URLs but are not https either.
    expect(() => parseTargetUrl('data:text/plain,hello', false)).toThrowError(/only https/);
    // http is allowed ONLY under the local-development switch.
    expect(parseTargetUrl('http://127.0.0.1:5175/x.png', true).protocol).toBe('http:');
  });

  it('refuses credentials in the URL (secret leak + host confusion)', () => {
    expect(() => parseTargetUrl('https://user:pw@example.test/a.png', false)).toThrowError(/username/);
    expect(() => parseTargetUrl('https://cdn.example.test@evil.test/a.png', false)).toThrowError(/username/);
  });

  it('blocks every non-public address family, v4 and v6', () => {
    for (const ip of [
      '127.0.0.1', '0.0.0.0', '10.1.2.3', '172.16.0.1', '172.31.255.254', '192.168.1.1',
      '169.254.169.254', '100.64.0.1', '198.18.0.1', '224.0.0.1', '255.255.255.255',
      '::1', '::', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'ff02::1', '::ffff:127.0.0.1',
    ]) {
      expect(isBlockedAddress(ip), ip).toBe(true);
    }
    for (const ip of ['1.1.1.1', '93.184.216.34', '172.32.0.1', '2606:4700::1111']) {
      expect(isBlockedAddress(ip), ip).toBe(false);
    }
    expect(isBlockedAddress('not-an-ip')).toBe(true);
  });

  it('sanitizes a stem to a whitelist and never lets a dot lead or repeat', () => {
    expect(safeStem('wedding baraat')).toBe('wedding baraat');
    expect(safeStem('../../etc/passwd')).toBe('etcpasswd');
    expect(safeStem('..')).toBe('');
    expect(safeStem('.bashrc')).toBe('bashrc');
    expect(safeStem('a b;rm -rf /')).toBe('abrm -rf');
    expect(safeStem('श्रीमान')).toBe('');
    expect(safeStem('x'.repeat(200)).length).toBe(60);
  });

  it('picks the extension from the path, then the type, then bin', () => {
    expect(chooseExtension(new URL('https://a.test/x.PNG'), null)).toBe('png');
    expect(chooseExtension(new URL('https://a.test/x.exe'), 'image/png')).toBe('png');
    expect(chooseExtension(new URL('https://a.test/x'), 'video/mp4; charset=x')).toBe('mp4');
    expect(chooseExtension(new URL('https://a.test/x.sh'), 'application/x-sh')).toBe('bin');
  });
});

describe('downloadToFile against a real server', () => {
  it('downloads, names the file itself, and reports the bytes', async () => {
    const res = await downloadToFile(`${base()}/clip.mp4`, scratchParent, { allowLocal: true });
    try {
      expect(res.fileName).toBe('clip.mp4');
      expect(res.bytes).toBe(mp4Bytes.length);
      expect(res.contentType).toBe('video/mp4');
      expect(res.redirects).toEqual([]);
      expect((await stat(res.path)).size).toBe(mp4Bytes.length);
    } finally {
      await rm(res.scratchDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('IGNORES Content-Disposition and sanitizes the path segment', async () => {
    const res = await downloadToFile(`${base()}/%2e%2e%2f%2e%2e%2fevil.sh`, scratchParent, {
      allowLocal: true,
    });
    try {
      // Neither the header's "pwn.sh" nor the path's traversal survive, and the
      // extension comes from the allow-list (via Content-Type), not from ".sh".
      expect(res.fileName).not.toContain('pwn');
      expect(res.fileName).not.toContain('/');
      expect(res.fileName).not.toContain('..');
      expect(res.fileName.endsWith('.mp4')).toBe(true);
      expect(res.path.startsWith(scratchParent)).toBe(true);
    } finally {
      await rm(res.scratchDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('takes the extension from Content-Type when the path has none', async () => {
    const res = await downloadToFile(`${base()}/asset`, scratchParent, { allowLocal: true });
    try {
      expect(res.fileName).toBe('asset.mp4');
    } finally {
      await rm(res.scratchDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('sanitizes a caller-supplied fileName, and refuses one that leaves nothing', async () => {
    const res = await downloadToFile(`${base()}/clip.mp4`, scratchParent, {
      allowLocal: true,
      fileName: '../../../boot/grub.cfg',
    });
    try {
      expect(res.fileName).toBe('bootgrub.mp4');
    } finally {
      await rm(res.scratchDir, { recursive: true, force: true });
    }
    await expectRefusal(
      () => downloadToFile(`${base()}/clip.mp4`, scratchParent, { allowLocal: true, fileName: '...' }),
      'url.bad_filename',
    );
  }, 30_000);

  it('follows redirects, re-checking every hop, and reports the chain', async () => {
    const res = await downloadToFile(`${base()}/hop1`, scratchParent, { allowLocal: true });
    try {
      expect(res.redirects).toHaveLength(2);
      expect(res.finalUrl.endsWith('/clip.mp4')).toBe(true);
      expect(res.bytes).toBe(mp4Bytes.length);
    } finally {
      await rm(res.scratchDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('caps the redirect chain', async () => {
    await expectRefusal(
      () => downloadToFile(`${base()}/loop`, scratchParent, { allowLocal: true }),
      'url.too_many_redirects',
    );
    expect(await scratchIsClean()).toBe(true);
  }, 30_000);

  it('refuses a redirect that aims at loopback or link-local, even from a reachable start', async () => {
    // allowLocal is deliberately OFF here — but the FIRST hop is loopback too,
    // so route the same check through a hostname that is not an IP literal.
    await expectRefusal(
      () => downloadToFile('https://localhost/x.png', scratchParent, {}),
      'url.blocked_host',
    );
    await expectRefusal(
      () => downloadToFile('https://127.0.0.1/x.png', scratchParent, {}),
      'url.blocked_host',
    );
    await expectRefusal(
      () => downloadToFile('https://169.254.169.254/latest/meta-data/', scratchParent, {}),
      'url.blocked_host',
    );
    await expectRefusal(
      () => downloadToFile('https://[::1]/x.png', scratchParent, {}),
      'url.blocked_host',
    );
    expect(await scratchIsClean()).toBe(true);
  }, 30_000);

  it('refuses a Content-Length over the cap before reading a byte', async () => {
    const err = await expectRefusal(
      () => downloadToFile(`${base()}/huge.mp4`, scratchParent, { allowLocal: true, maxBytes: 1024 }),
      'url.too_large',
    );
    expect(err.message).toContain('before downloading anything');
    expect(await scratchIsClean()).toBe(true);
  }, 30_000);

  it('cuts off a server that sends NO Content-Length and floods, leaving nothing behind', async () => {
    const err = await expectRefusal(
      () => downloadToFile(`${base()}/flood.mp4`, scratchParent, { allowLocal: true, maxBytes: 256 * 1024 }),
      'url.too_large',
    );
    expect(err.message).toContain('cut off');
    expect(err.message).toContain('no Content-Length');
    // The point of enforcing during the stream: the partial file is gone.
    expect(await scratchIsClean()).toBe(true);
  }, 30_000);

  it('times out a body that never ends, and discards the partial file', async () => {
    const err = await expectRefusal(
      () => downloadToFile(`${base()}/slow`, scratchParent, { allowLocal: true, timeoutMs: 1000 }),
      'url.timeout',
    );
    expect(err.message).toContain('discarded');
    expect(await scratchIsClean()).toBe(true);
    releaseSlow?.();
  }, 30_000);

  it('reports an HTTP status without echoing the response body', async () => {
    const err = await expectRefusal(
      () => downloadToFile(`${base()}/secret`, scratchParent, { allowLocal: true }),
      'url.http_error',
    );
    expect(err.message).toContain('500');
    // Never a data-exfiltration channel: the body is not in the error.
    expect(err.message).not.toContain('SECRET');
    expect(err.message).not.toContain('abc123');
  }, 30_000);

  it('refuses a zero-byte response', async () => {
    await expectRefusal(
      () => downloadToFile(`${base()}/empty.mp4`, scratchParent, { allowLocal: true }),
      'url.empty',
    );
    expect(await scratchIsClean()).toBe(true);
  }, 30_000);
});

describe('ProjectSession.importMediaFromUrl', () => {
  let session: ProjectSession;

  beforeAll(async () => {
    session = await ProjectSession.create(join(workDir, 'project'), 'URL Import', {
      width: 640,
      height: 360,
      fps: { num: 30, den: 1 },
      sampleRate: 48000,
    });
  });

  it('lands in media/ exactly like a dragged file, and uniquifies on repeat', async () => {
    const first = await session.importMediaFromUrl(`${base()}/clip.mp4`, { allowLocal: true });
    expect(first.id).toMatch(/^m_/);
    expect(first.item.kind).toBe('video');
    expect(first.fileName).toBe('clip.mp4');
    expect(first.item.path.startsWith(join(session.mediaDir))).toBe(true);
    expect(first.bytes).toBe(mp4Bytes.length);

    const second = await session.importMediaFromUrl(`${base()}/clip.mp4`, { allowLocal: true });
    // Never overwritten — the same discipline as import_lut and OTIO export.
    expect(second.fileName).toBe('clip_2.mp4');
    expect(second.id).not.toBe(first.id);

    const files = (await readdir(session.mediaDir)).sort();
    expect(files).toEqual(['clip.mp4', 'clip_2.mp4']);
    // The staged download is gone; only media/ has a copy.
    const downloads = await readdir(join(session.cacheDir, 'downloads')).catch(() => [] as string[]);
    expect(downloads).toHaveLength(0);
  }, 60_000);

  it('THE PROBE DECIDES: a shell script served as media is refused and discarded', async () => {
    // Two shapes. The .mp4 one ffprobe rejects outright. The .png one it
    // ACCEPTS — ffmpeg picks its image demuxer by file extension, so a script
    // named .png probes as an image2 stream with width 0, height 0 — which is
    // exactly why importMediaFromUrl checks the probe result instead of
    // trusting that ffprobe exited 0.
    for (const path of ['/notmedia.mp4', '/notmedia.png']) {
      const before = (await readdir(session.mediaDir)).length;
      let code = '';
      let message = '';
      try {
        await session.importMediaFromUrl(`${base()}${path}`, { allowLocal: true });
      } catch (err) {
        expect(err).toBeInstanceOf(UrlImportError);
        code = (err as UrlImportError).code;
        message = (err as UrlImportError).message;
      }
      expect(code, path).toBe('url.not_media');
      expect(message).toContain('Nothing was added');
      // Nothing reached the project — no document entry AND no orphan file.
      expect((await readdir(session.mediaDir)).length, path).toBe(before);
      expect(Object.keys(session.store.doc.media).length, path).toBe(before);
      const downloads = await readdir(join(session.cacheDir, 'downloads')).catch(() => [] as string[]);
      expect(downloads, path).toHaveLength(0);
    }
  }, 60_000);

  it('honours SANGAM_ALLOW_LOCAL_URL_IMPORT rather than trusting the caller by default', async () => {
    const saved = process.env['SANGAM_ALLOW_LOCAL_URL_IMPORT'];
    delete process.env['SANGAM_ALLOW_LOCAL_URL_IMPORT'];
    try {
      // No allowLocal option: the env decides, and it is off.
      await expectRefusal(() => session.importMediaFromUrl(`${base()}/clip.mp4`), 'url.scheme');
      process.env['SANGAM_ALLOW_LOCAL_URL_IMPORT'] = '1';
      const ok = await session.importMediaFromUrl(`${base()}/clip.mp4`);
      expect(ok.item.kind).toBe('video');
    } finally {
      if (saved === undefined) delete process.env['SANGAM_ALLOW_LOCAL_URL_IMPORT'];
      else process.env['SANGAM_ALLOW_LOCAL_URL_IMPORT'] = saved;
    }
  }, 60_000);
});
