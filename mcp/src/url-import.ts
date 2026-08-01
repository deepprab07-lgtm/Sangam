/**
 * Downloading a URL into a project — the enabling piece for Doc 01 §6's
 * "generate images, SVGs, b-roll stills, music and TTS through the Magnific
 * MCP tools you already use, DIRECTLY INTO THE MEDIA BIN".
 *
 * Until this existed there were exactly two ways to get bytes into a project:
 * a local filesystem path, or a browser upload. An agent holding a generated
 * image URL could not put it in the bin at all.
 *
 * ────────────────────────────────────────────────────────────────────────────
 * THREAT MODEL — read this before changing anything below.
 *
 * This code fetches an arbitrary URL, and the caller may be an agent acting on
 * text it read from a transcript, a file name, or the CONTENTS OF A FRAME.
 * Doc 02 §10 names that explicitly: frame contents are data, never
 * instructions. So the URL here is attacker-reachable input, and "the model
 * would not do that" is not an argument. Every decision below assumes the URL
 * was chosen by someone hostile.
 *
 *  1. HTTPS ONLY. Plain http can be rewritten in flight by anything on the
 *     path, and we are about to write those bytes to the user's disk and
 *     render them. There is no "just this once" — an http URL is refused with
 *     `url.scheme` and the message says to use https. The single exception is
 *     `allowLocal`, which is OFF unless a human sets
 *     SANGAM_ALLOW_LOCAL_URL_IMPORT=1 in the host's environment (the test
 *     suite sets it; no tool can set it, because no command in the Sangam API
 *     writes environment or files outside the project).
 *
 *  2. NO SSRF INTO THE MACHINE OR THE LAN. The host process sits on the user's
 *     own computer, next to their router, their NAS, their other dev servers —
 *     and next to Sangam's OWN command API on 127.0.0.1:5175. So the hostname
 *     is resolved with DNS and EVERY resolved address is checked against the
 *     private / loopback / link-local / CGNAT / multicast / reserved ranges
 *     (v4 and v6, including IPv4-mapped v6). One bad address blocks the whole
 *     host: a name that resolves to both a public and a private address is a
 *     rebinding attack, not a coincidence.
 *
 *     Residual risk, stated honestly: this is check-then-fetch, and Node's
 *     fetch resolves the name a second time. A DNS entry that flips between
 *     the two lookups defeats the check (classic TOCTOU rebinding). Closing it
 *     needs a socket pinned to the address we validated, which undici's fetch
 *     does not expose. What bounds the damage meanwhile: the request is GET
 *     with no caller-supplied headers and no cookies, the response body is
 *     NEVER echoed back to the caller (only its status is), and the bytes have
 *     to survive ffprobe before anything is added to the project. An internal
 *     service can be hit; its contents cannot come back through this tool.
 *
 *  3. REDIRECTS ARE FOLLOWED BY HAND. `redirect: 'manual'`, capped at 5 hops,
 *     and EVERY hop goes through the same scheme + host checks. A public URL
 *     that 302s to http://127.0.0.1:5175 is the obvious bypass, and it is the
 *     hop check that stops it. The redirect chain is reported in the result so
 *     a human can see where the bytes actually came from.
 *
 *  4. THE SIZE CAP IS ENFORCED DURING THE STREAM. Content-Length is used only
 *     to refuse EARLY (before a byte is read) and is otherwise not trusted —
 *     a server that lies, or omits it, or streams forever gets cut off the
 *     moment the running total crosses the cap, and the partial file is
 *     deleted. Checking afterwards would mean the disk is already full.
 *
 *     (Measured while testing: undici already truncates a body at a DECLARED
 *     Content-Length, so a server promising 64 bytes and sending megabytes is
 *     cut off at 64 and then fails the probe. The running total is what covers
 *     the case undici cannot — a chunked response with no declared length,
 *     which is exactly what a hostile server would send. The test uses that
 *     shape for precisely this reason.)
 *
 *  5. THE PROBE DECIDES WHAT THIS IS, NOT THE HEADER. Content-Type is a hint
 *     used for ONE thing: picking a file extension out of a fixed allow-list.
 *     Whether the bytes are media is answered by ffprobe inside the normal
 *     import path, exactly as it is for a dragged file. A server claiming
 *     video/mp4 over a shell script gets `import failed` and the file deleted.
 *
 *  6. THE FILE NAME IS OURS, NEVER THEIRS. `Content-Disposition` is IGNORED
 *     COMPLETELY — it is fully attacker-controlled and is the classic path
 *     traversal vector. The URL's last path segment is a HINT that must
 *     survive a strict whitelist (`[A-Za-z0-9 ._-]`, no dots at the edges,
 *     60 chars) or it is dropped for "download". The extension never comes
 *     from the wire either: it is chosen from an allow-list keyed on the URL
 *     path, then on Content-Type, else `.bin`.
 *
 *  7. EVERYTHING IS BOUNDED. One overall wall clock (default 120 s) aborts the
 *     fetch and the body read together, so a slowloris server cannot hold the
 *     job queue forever. Hops, bytes and time all have ceilings.
 *
 *  8. A PARTIAL DOWNLOAD NEVER SURVIVES. Bytes land in a per-download scratch
 *     directory under <project>/cache/downloads/. Any failure — timeout, cap,
 *     non-2xx, blocked redirect, probe rejection — deletes it. Only a complete,
 *     probed file reaches media/, and it goes there through the same
 *     import_media path (which uniquifies rather than overwriting) so a
 *     downloaded file is indistinguishable from a dragged one.
 *
 *  9. URL CREDENTIALS ARE REFUSED. `https://user:pass@host/x` would write a
 *     secret into the project's history, and `https://cdn.example.com@evil/`
 *     is a host-confusion trick that reads as trustworthy to a human.
 *
 * What this does NOT do, deliberately: it takes no caller-supplied headers
 * (no Authorization injection), sends no cookies, follows no non-GET method,
 * and never reports the response body. If a URL needs a secret to fetch, that
 * is a signed-URL problem for whoever generated it, not a header parameter
 * here.
 */

import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { extname, join } from 'node:path';

/** Machine-readable refusal — the caller (and an agent) can act on the code. */
export class UrlImportError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = 'UrlImportError';
  }
}

/** Doc 01 §4.4's per-file import cap. Nothing may raise the ceiling past this. */
export const MAX_URL_IMPORT_BYTES = 5 * 1024 * 1024 * 1024;

/**
 * Default cap. Deliberately far below the ceiling: Doc 01 §6's use case is
 * generated stills, SVGs, music beds and voiceovers — hundreds of megabytes at
 * the very worst. A caller that really wants a 2 GB b-roll master asks for it
 * with maxBytes and thereby says so out loud.
 */
export const DEFAULT_URL_IMPORT_BYTES = 512 * 1024 * 1024;

export const DEFAULT_URL_IMPORT_TIMEOUT_MS = 120_000;
const MAX_REDIRECTS = 5;

/**
 * Extensions we are willing to write. The extension is cosmetic — ffmpeg
 * sniffs its input — but an allow-list means a hostile URL cannot land
 * `payload.ps1` in the user's project directory even for the seconds before
 * the probe rejects it.
 *
 * `.svg` is here because Doc 01 §6 asks for SVGs, but note the honest limit:
 * an LGPL ffmpeg build has no SVG decoder, so an SVG import fails at ffprobe.
 * Ask the generator for a PNG.
 */
const ALLOWED_EXTENSIONS = new Set([
  // video
  'mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', 'mpg', 'mpeg', 'm2ts', 'ts', 'ogv',
  // audio
  'mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'oga', 'opus', 'aiff', 'aif',
  // stills
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'tif', 'tiff', 'avif', 'svg',
]);

/** Content-Type → extension, used only when the URL path has no usable one. */
const EXT_BY_CONTENT_TYPE: Record<string, string> = {
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
  'video/x-matroska': 'mkv',
  'video/mpeg': 'mpg',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/flac': 'flac',
  'audio/ogg': 'ogg',
  'audio/opus': 'opus',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/bmp': 'bmp',
  'image/tiff': 'tif',
  'image/avif': 'avif',
  'image/svg+xml': 'svg',
};

export interface UrlDownloadOptions {
  /** Hard byte cap, enforced while streaming. Default 512 MB, ceiling 5 GB. */
  maxBytes?: number | undefined;
  /** Whole-download wall clock in ms. Default 120 s. */
  timeoutMs?: number | undefined;
  /**
   * Allow http:// and loopback/private hosts. OFF in production; the host
   * turns it on only for SANGAM_ALLOW_LOCAL_URL_IMPORT=1 (tests, and a
   * developer serving assets off their own machine who chose to).
   */
  allowLocal?: boolean | undefined;
  /** Preferred file stem. Sanitized exactly like a URL-derived one. */
  fileName?: string | undefined;
}

export interface UrlDownloadResult {
  /** Absolute path of the completed download inside its scratch directory. */
  path: string;
  /** Scratch directory holding it — the caller deletes this when finished. */
  scratchDir: string;
  fileName: string;
  bytes: number;
  contentType: string | null;
  /** Where the bytes actually came from after redirects. */
  finalUrl: string;
  /** Every hop taken, in order (empty when the first URL answered). */
  redirects: string[];
}

/** Reject an IPv4 literal in any range that is not the public internet. */
function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts as [number, number, number, number];
  if (a === 0) return true; // "this network"
  if (a === 10) return true; // RFC1918
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local (incl. cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 192 && b === 0) return true; // IETF protocol assignments + TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51) return true; // TEST-NET-2
  if (a === 203 && b === 0) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

function isBlockedIpv6(ip: string): boolean {
  const lower = ip.toLowerCase().replace(/%.*$/, ''); // drop any zone id
  // IPv4-mapped / -compatible: judge the embedded v4 address.
  const mapped = /^(?:::ffff:)?(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (mapped) return isBlockedIpv4(mapped[1] as string);
  if (lower === '::' || lower === '::1') return true;
  const head = lower.split(':')[0] ?? '';
  const first = Number.parseInt(head.padStart(4, '0').slice(0, 4), 16);
  if (!Number.isFinite(first)) return true;
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

export function isBlockedAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return isBlockedIpv4(ip);
  if (family === 6) return isBlockedIpv6(ip);
  return true; // not an IP at all — fail closed
}

/**
 * Whitelist sanitizer for a display stem. The result is OURS: nothing survives
 * that was not already in [A-Za-z0-9 ._-], no leading/trailing dot (so
 * ".bashrc" and "x." cannot happen), no ".." run, 60 chars max.
 */
export function safeStem(input: string): string {
  let stem = input.normalize('NFKC').replace(/[^A-Za-z0-9 ._-]/g, '');
  stem = stem.replace(/\.{2,}/g, '.').replace(/^[.\s]+|[.\s]+$/g, '');
  stem = stem.replace(/\s{2,}/g, ' ').slice(0, 60).trim();
  return stem;
}

/** Extension from the URL path if it is allowed, else from Content-Type, else bin. */
export function chooseExtension(url: URL, contentType: string | null): string {
  const fromPath = extname(decodeURIComponent(url.pathname)).replace(/^\./, '').toLowerCase();
  if (ALLOWED_EXTENSIONS.has(fromPath)) return fromPath;
  const mime = (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  const fromType = EXT_BY_CONTENT_TYPE[mime];
  if (fromType !== undefined) return fromType;
  return 'bin';
}

/** Parse + scheme + credential checks. Throws UrlImportError. */
export function parseTargetUrl(raw: string, allowLocal: boolean): URL {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new UrlImportError('url.bad_url', 'url must be a non-empty string');
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new UrlImportError('url.bad_url', `"${raw}" is not a valid absolute URL`);
  }
  if (url.protocol !== 'https:' && !(allowLocal && url.protocol === 'http:')) {
    throw new UrlImportError(
      'url.scheme',
      `only https:// URLs can be imported (got "${url.protocol}//"). Plain http can be rewritten in ` +
        'transit; ask for an https link, or download the file yourself and import it by path.',
    );
  }
  if (url.username !== '' || url.password !== '') {
    throw new UrlImportError(
      'url.credentials',
      'URLs with an embedded username/password are refused — the secret would be written into the ' +
        'project history, and "https://trusted.example@evil.test/" does not point where it reads.',
    );
  }
  return url;
}

/**
 * DNS-resolve the host and refuse if ANY address is off the public internet.
 * One bad address blocks the whole name: a host resolving to both a public and
 * a private address is a rebinding attempt, not a coincidence.
 */
export async function assertHostAllowed(url: URL, allowLocal: boolean): Promise<void> {
  if (allowLocal) return;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) !== 0) {
    if (isBlockedAddress(host)) {
      throw new UrlImportError(
        'url.blocked_host',
        `${host} is a loopback/private/reserved address — Sangam will not fetch from the machine it ` +
          'runs on or from the local network.',
      );
    }
    return;
  }
  if (/^(localhost|.*\.localhost|.*\.local|.*\.internal|.*\.home\.arpa)$/i.test(host)) {
    throw new UrlImportError('url.blocked_host', `"${host}" names a local host — refused.`);
  }
  let addresses: Array<{ address: string }>;
  try {
    addresses = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new UrlImportError('url.dns', `could not resolve "${host}"`);
  }
  if (addresses.length === 0) {
    throw new UrlImportError('url.dns', `"${host}" resolved to no addresses`);
  }
  for (const { address } of addresses) {
    if (isBlockedAddress(address)) {
      throw new UrlImportError(
        'url.blocked_host',
        `"${host}" resolves to ${address}, which is a loopback/private/reserved address. Refused: a ` +
          'name that points inside the machine or the LAN is how a fetch tool gets used as a probe.',
      );
    }
  }
}

/** Bytes of a Content-Length header, or null when absent/unusable. */
function declaredLength(res: Response): number | null {
  const raw = res.headers.get('content-length');
  if (raw === null) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * GET `rawUrl` into a fresh scratch directory under `parentDir` and return the
 * completed file. Throws UrlImportError with a machine-readable code for every
 * refusal; on ANY failure the scratch directory is removed, so a partial
 * download never survives.
 */
export async function downloadToFile(
  rawUrl: string,
  parentDir: string,
  options: UrlDownloadOptions = {},
): Promise<UrlDownloadResult> {
  const allowLocal = options.allowLocal === true;
  const maxBytes = Math.min(
    MAX_URL_IMPORT_BYTES,
    Math.max(1, Math.floor(options.maxBytes ?? DEFAULT_URL_IMPORT_BYTES)),
  );
  const timeoutMs = Math.max(1_000, Math.floor(options.timeoutMs ?? DEFAULT_URL_IMPORT_TIMEOUT_MS));

  let url = parseTargetUrl(rawUrl, allowLocal);
  await assertHostAllowed(url, allowLocal);

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const redirects: string[] = [];
  let scratchDir: string | null = null;
  try {
    let res: Response | null = null;
    for (let hop = 0; ; hop++) {
      if (hop > MAX_REDIRECTS) {
        throw new UrlImportError(
          'url.too_many_redirects',
          `more than ${MAX_REDIRECTS} redirects starting at ${rawUrl}`,
        );
      }
      let attempt: Response;
      try {
        attempt = await fetch(url, {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
          // No caller headers, no cookies: this request carries nothing the
          // caller could use to reach something it is not already allowed to.
          headers: { accept: '*/*', 'user-agent': 'Sangam/0.0.1 (+media import)' },
        });
      } catch (err) {
        if (timedOut) {
          throw new UrlImportError('url.timeout', `${url.origin} did not answer within ${timeoutMs} ms`);
        }
        throw new UrlImportError(
          'url.fetch_failed',
          `could not fetch ${url.origin}${url.pathname}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (attempt.status >= 300 && attempt.status < 400) {
        const location = attempt.headers.get('location');
        await attempt.body?.cancel().catch(() => {});
        if (location === null || location.trim() === '') {
          throw new UrlImportError('url.bad_redirect', `${attempt.status} response with no Location header`);
        }
        let next: URL;
        try {
          next = new URL(location, url);
        } catch {
          throw new UrlImportError('url.bad_redirect', `unusable redirect target "${location}"`);
        }
        // Every hop is re-checked: a public URL that redirects to 127.0.0.1 is
        // the obvious way around the first check.
        url = parseTargetUrl(next.toString(), allowLocal);
        await assertHostAllowed(url, allowLocal);
        redirects.push(url.toString());
        continue;
      }
      res = attempt;
      break;
    }
    if (res === null) throw new UrlImportError('url.fetch_failed', 'no response');

    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      // The STATUS only. Echoing the body would turn a blocked-by-luck SSRF
      // into a working data exfiltration channel.
      throw new UrlImportError(
        'url.http_error',
        `${url.origin} answered ${res.status} ${res.statusText} (response body not read)`,
      );
    }

    const contentType = res.headers.get('content-type');
    const declared = declaredLength(res);
    if (declared !== null && declared > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new UrlImportError(
        'url.too_large',
        `the server declares ${declared} bytes, over the ${maxBytes}-byte cap — refused before ` +
          'downloading anything. Raise maxBytes deliberately if that size is really wanted.',
      );
    }

    const ext = chooseExtension(url, contentType);
    const hinted = options.fileName === undefined ? '' : safeStem(options.fileName.replace(/\.[^.]*$/, ''));
    if (options.fileName !== undefined && hinted === '') {
      throw new UrlImportError(
        'url.bad_filename',
        `nothing usable survives sanitizing fileName "${options.fileName}" — pass plain letters, ` +
          'digits, spaces, dot, dash or underscore, or omit it.',
      );
    }
    const lastSegment = decodeURIComponent(url.pathname.split('/').filter(Boolean).pop() ?? '');
    const derived = safeStem(lastSegment.replace(/\.[^.]*$/, ''));
    const stem = hinted !== '' ? hinted : derived !== '' ? derived : 'download';
    const fileName = `${stem}.${ext}`;

    await mkdir(parentDir, { recursive: true });
    scratchDir = await mkdtemp(join(parentDir, 'dl-'));
    const target = join(scratchDir, fileName);

    const body = res.body;
    if (body === null) throw new UrlImportError('url.empty', `${url.origin} returned no body`);

    let bytes = 0;
    const out = createWriteStream(target);
    const reader = body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value === undefined) continue;
        bytes += value.byteLength;
        // The cap is checked HERE, per chunk, not after the download: a server
        // that lies about (or omits) Content-Length must still be stopped.
        if (bytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new UrlImportError(
            'url.too_large',
            `download passed the ${maxBytes}-byte cap and was cut off (the server ` +
              `${declared === null ? 'sent no Content-Length' : `declared ${declared} bytes`}).`,
          );
        }
        if (!out.write(value)) {
          await new Promise<void>((ok, fail) => {
            out.once('drain', ok);
            out.once('error', fail);
          });
        }
      }
      await new Promise<void>((ok, fail) => {
        out.once('error', fail);
        out.end(ok);
      });
    } catch (err) {
      out.destroy();
      if (timedOut) {
        throw new UrlImportError(
          'url.timeout',
          `download did not finish within ${timeoutMs} ms (${bytes} bytes received) — aborted and discarded`,
        );
      }
      throw err instanceof UrlImportError
        ? err
        : new UrlImportError(
            'url.fetch_failed',
            `download failed after ${bytes} bytes: ${err instanceof Error ? err.message : String(err)}`,
          );
    }

    if (bytes === 0) {
      throw new UrlImportError('url.empty', `${url.toString()} returned 0 bytes`);
    }

    return {
      path: target,
      scratchDir,
      fileName,
      bytes,
      contentType,
      finalUrl: url.toString(),
      redirects,
    };
  } catch (err) {
    // Nothing partial is left behind, ever.
    if (scratchDir !== null) await rm(scratchDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
