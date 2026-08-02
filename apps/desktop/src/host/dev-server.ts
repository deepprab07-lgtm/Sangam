/**
 * HTTP dev host for the command API.
 *
 *   pnpm -C apps/desktop dev:host            # node --experimental-strip-types src/host/dev-server.ts
 *   pnpm -C apps/desktop dev:host -- --project /path/to/project   # auto-open at boot
 *
 * POST /api/command {cmd, args} → JSON result or { error: {...} } envelope.
 * POST /api/upload-media?name=<file> streams a dropped file to disk and runs
 * the same import_media command the path box uses (dev-host helper, like
 * read_preview_file — browsers cannot hand us a filesystem path on drop).
 * Binds 127.0.0.1 only (port via PORT env, default 5175). The vite dev server
 * proxies /api here; CORS headers cover direct cross-origin calls from the
 * vite origin too. Electron does NOT use this server — it bridges the same
 * handler map over IPC (electron/main.cjs).
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ProjectSession } from '@sangam/mcp/session';
import { isCommandError } from '../shared/commands.ts';
import { applyFfmpegRuntime } from './ffmpeg-runtime.ts';
import { applyModelEnv } from './models.ts';
import { applyFontRuntime } from './fonts-runtime.ts';
import { applyFilterCaps, applySgfxRuntime } from '@sangam/engine';
import { createHandlers, dispatchCommand, type CommandHandlers, type HostState } from './handlers.ts';
import { createMcpBridge } from './mcp-bridge.ts';
import { defaultProjectsDir, uiTransportFor } from './shell.ts';

const MAX_BODY_BYTES = 32 * 1024 * 1024;
/** Import cap per Doc 01 §4.4 — ≤5 GB per file. */
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024 * 1024;

export interface DevServerOptions {
  /** Port to bind on 127.0.0.1 (0 = ephemeral). Defaults to PORT env or 5175. */
  port?: number;
  /** Project directory to auto-open at boot. */
  projectDir?: string;
  /**
   * Share an existing host state + handler map instead of creating our own —
   * used by the Electron shell so its IPC bridge and this HTTP server drive
   * ONE live session (Claude Desktop connects to the same timeline the
   * window shows). Provide both together.
   */
  state?: HostState;
  handlers?: CommandHandlers;
}

export interface DevServerHandle {
  server: Server;
  port: number;
  state: HostState;
  /**
   * Why `projectDir` is not open, when one was asked for and could not be
   * opened OR created. Null when there was nothing to open or it worked.
   *
   * It used to be enough to print this to stderr; it is not, because the
   * person who set SANGAM_PROJECT_DIR in a shortcut never sees stderr. The
   * caller folds it into the shell declaration so `get_shell_info` can hand
   * the sentence to the window.
   */
  projectError: string | null;
  /** Close and WAIT for every connection to end — shutdown and tests. */
  close: () => Promise<void>;
  /**
   * Stop listening immediately, without waiting for in-flight requests.
   *
   * This is what the MCP switch needs and `close()` cannot give it: the
   * request asking to stop may have arrived on THIS server, and `close()` does
   * not resolve until every connection has ended — including that one — so
   * awaiting it deadlocks the reply against its own shutdown. Closing the
   * listening handle frees the port at once; the open socket then finishes its
   * answer and goes away on its own. Idle keep-alive sockets are dropped so a
   * previously connected client cannot keep using a "closed" server.
   */
  stopListening: () => void;
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function errorBody(code: string, message: string): { error: { code: string; message: string } } {
  return { error: { code, message } };
}

function setCors(req: IncomingMessage, res: ServerResponse): void {
  // Loopback dev host: reflect the caller's origin (the vite dev server).
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin ?? 'http://localhost:5173');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'content-type');
  res.setHeader('Vary', 'Origin');
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    total += buf.length;
    if (total > MAX_BODY_BYTES) throw new Error(`request body exceeds ${MAX_BODY_BYTES} bytes`);
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Stream an uploaded file into <project>/cache/uploads/ and import it through
 * the normal import_media command (copy=true moves it into media/), so drops
 * get identical validation, seq bumps and liveness as path imports. The
 * staged upload is deleted afterwards either way.
 */
async function handleUpload(
  handlers: CommandHandlers,
  state: HostState,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  const session = state.session;
  if (session === null) {
    writeJson(res, 409, errorBody('no_project', 'no active project — open one before uploading media'));
    return;
  }
  const rawName = url.searchParams.get('name') ?? '';
  const name = basename(rawName);
  if (name === '' || name !== rawName || name.includes('..')) {
    writeJson(res, 400, errorBody('bad_request', `name must be a plain file name, got "${rawName}"`));
    return;
  }
  const uploadsDir = join(session.cacheDir, 'uploads');
  await mkdir(uploadsDir, { recursive: true });
  // Unique staging path: import_media's own uniquifier handles the final
  // media/ name; this only avoids two concurrent drops colliding in staging.
  const staged = join(uploadsDir, `${Date.now().toString(36)}_${name}`);
  try {
    await new Promise<void>((resolveWrite, reject) => {
      const out = createWriteStream(staged);
      let total = 0;
      req.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_UPLOAD_BYTES) {
          req.destroy();
          reject(new Error(`file exceeds the 5 GB import cap`));
          return;
        }
        if (!out.write(chunk)) req.pause();
      });
      out.on('drain', () => req.resume());
      req.on('end', () => out.end());
      req.on('error', reject);
      out.on('error', reject);
      out.on('finish', () => resolveWrite());
    });
    // dispatchCommand never throws — a failed import comes back as an error
    // envelope (e.g. ffprobe rejecting non-media bytes); surface it as 400.
    const payload = await dispatchCommand(handlers, 'import_media', { path: staged, copy: true });
    await rm(staged, { force: true }).catch(() => {});
    writeJson(res, isCommandError(payload) ? 400 : 200, payload);
  } catch (err) {
    await rm(staged, { force: true }).catch(() => {});
    writeJson(res, 400, errorBody('upload_failed', err instanceof Error ? err.message : String(err)));
  }
}

async function handleRequest(
  handlers: CommandHandlers,
  state: HostState,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  setCors(req, res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (req.method === 'POST' && url.pathname === '/api/upload-media') {
    await handleUpload(handlers, state, req, res, url);
    return;
  }
  if (req.method !== 'POST' || req.url !== '/api/command') {
    writeJson(res, 404, errorBody('not_found', 'POST /api/command and /api/upload-media are the only routes'));
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(await readBody(req));
  } catch (err) {
    writeJson(res, 400, errorBody('bad_request', err instanceof Error ? err.message : 'invalid JSON body'));
    return;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    writeJson(res, 400, errorBody('bad_request', 'body must be a JSON object {cmd, args}'));
    return;
  }
  const { cmd, args } = parsed as { cmd?: unknown; args?: unknown };
  // dispatchCommand never throws — handled failures come back as envelopes.
  const payload = await dispatchCommand(handlers, cmd, args);
  writeJson(res, 200, payload);
}

export async function startDevServer(options: DevServerOptions = {}): Promise<DevServerHandle> {
  const state: HostState = options.state ?? { session: null };
  // Point this process (and the Python sidecar it spawns) at a bundled ffmpeg
  // when there is one. Electron does the same before creating its handlers;
  // when it hands us its state+handlers it has already done it, and
  // applyFfmpegRuntime is idempotent, so calling it twice is harmless.
  if (options.state === undefined) {
    const ffmpeg = await applyFfmpegRuntime();
    console.error(`sangam-host: ${ffmpeg.summary}`);
    // Model caches live in one place outside the app directory, so an update
    // cannot take a user's gigabytes with it and `delete_model` has something
    // it can actually delete.
    const models = await applyModelEnv();
    console.error(`sangam-host: model weights in ${models.root}`);
    // The engine finds assets/fonts by walking up from its own compiled
    // location, which stops being right the moment it is packed into an asar.
    const fonts = await applyFontRuntime();
    console.error(`sangam-host: ${fonts.summary}`);
    // Ask this ffmpeg what filters it has, once, so an effect whose filter is
    // absent can decline BY NAME instead of failing the parse of the whole
    // graph and killing the frame. Must run after applyFfmpegRuntime, which
    // decides which binary that is.
    const filters = await applyFilterCaps();
    console.error(`sangam-host: ${filters.size} ffmpeg filters available`);
  }
  // A user's own .sgfx effects. Outside the `once` guard above only in the
  // sense that it is cheap and idempotent; printed whatever happens, because
  // "my effect does not appear" has to be answerable without a debugger.
  const sgfx = applySgfxRuntime(process.env['SANGAM_USER_DATA']);
  console.error(`sangam-host: ${sgfx.summary}`);
  let projectError: string | null = null;
  if (options.projectDir !== undefined && state.session === null) {
    try {
      state.session = await ProjectSession.open(options.projectDir);
      console.error(`sangam-host: opened project at ${resolve(options.projectDir)}`);
    } catch (err) {
      // A fresh directory is what "start me a project here" looks like:
      // create it rather than starting empty (ENOENT on project.sangam).
      const missing = (err as NodeJS.ErrnoException).code === 'ENOENT';
      if (missing) {
        try {
          const name = basename(resolve(options.projectDir)) || 'Untitled';
          state.session = await ProjectSession.create(options.projectDir, name, {
            width: 1080,
            height: 1920,
            fps: { num: 30, den: 1 },
            sampleRate: 48000,
          });
          console.error(
            `sangam-host: created new project "${name}" at ${resolve(options.projectDir)} (1080x1920 @ 30fps)`,
          );
        } catch (createErr) {
          projectError = `could not create a project at ${resolve(options.projectDir)}: ${
            createErr instanceof Error ? createErr.message : String(createErr)
          }`;
          console.error(`sangam-host: ${projectError} — starting without an active project`);
        }
      } else {
        projectError = `could not open the project at ${resolve(options.projectDir)}: ${
          err instanceof Error ? err.message : String(err)
        }`;
        console.error(`sangam-host: ${projectError} — starting without an active project`);
      }
    }
  }

  const handlers = options.handlers ?? createHandlers(state);
  /**
   * Set by stopListening(). Closing the listening socket only refuses NEW
   * connections — an HTTP client that already has a keep-alive socket keeps
   * the whole command API. That is not "off", and a test caught it doing
   * exactly that: `set_mcp_enabled { enabled: false }` came back with the port
   * refusing fresh connections while the very next request on the caller's
   * pooled socket was still served in full.
   */
  let draining = false;
  const server = createServer((req, res) => {
    // The last thing this server does on a socket, once it is draining, is
    // finish the reply already in flight — including the reply that ordered
    // the shutdown, which is why this is a 'finish' hook and not a destroy
    // inside stopListening().
    res.on('finish', () => {
      if (draining) req.socket.destroy();
    });
    handleRequest(handlers, state, req, res).catch((err: unknown) => {
      // Late failure (e.g. client hung up mid-body): answer if we still can.
      if (!res.headersSent) {
        writeJson(res, 500, errorBody('host_error', err instanceof Error ? err.message : String(err)));
      } else {
        res.end();
      }
    });
  });

  const port = options.port ?? Number(process.env['PORT'] ?? 5175);
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolveListen());
  });
  const address = server.address();
  const boundPort = typeof address === 'object' && address !== null ? address.port : port;
  const close = (): Promise<void> =>
    new Promise((resolveClose, reject) => {
      server.close((err) => (err ? reject(err) : resolveClose()));
    });
  const stopListening = (): void => {
    draining = true;
    // A callback (even an empty one) rather than none: closing an already
    // closed server passes ERR_SERVER_NOT_RUNNING to the callback, and with no
    // callback that becomes an unhandled 'error' event on the server.
    server.close(() => {});
    // Sockets sitting between requests die now; sockets mid-request die as
    // soon as their reply is out (the 'finish' hook above).
    server.closeIdleConnections();
  };
  return { server, port: boundPort, state, projectError, close, stopListening };
}

function parseCliArgs(argv: string[]): { projectDir?: string } {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--project' && argv[i + 1] !== undefined) {
      return { projectDir: argv[i + 1] as string };
    }
  }
  return {};
}

const entry = process.argv[1];
const isMain = entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href;

if (isMain) {
  const cli = parseCliArgs(process.argv.slice(2));
  const projectDir = cli.projectDir ?? process.env['SANGAM_PROJECT_DIR'];
  startDevServer(projectDir !== undefined ? { projectDir } : {})
    .then((handle) => {
      const { port } = handle;
      // ONE declaration of what this process is (src/host/shell.ts), and both
      // things that depend on it read it:
      //
      //  - `get_shell_info` tells the window there is no native folder picker
      //    here, so the first-run panel asks for a typed path and says WHY
      //    rather than offering a button that cannot work. A web page cannot
      //    be handed a filesystem path; that is a fact about this shell, not a
      //    missing feature.
      //  - the MCP bridge's `uiTransport`, which in this mode must be 'http':
      //    the browser reaches the engine through THIS server, so the switch
      //    has to refuse to close it (mcp-bridge.ts threat model §5). The
      //    refusal lives in the host, so it holds even if a UI offers the
      //    control by mistake.
      handle.state.shell = {
        kind: 'browser',
        canPickDirectory: false,
        projectsDir: defaultProjectsDir(),
        envProjectDir: projectDir ?? null,
        envProjectError: handle.projectError,
      };
      handle.state.mcp = createMcpBridge({
        uiTransport: uiTransportFor(handle.state.shell.kind),
        port,
        listen: async () => {
          throw new Error('the HTTP dev host owns its own server');
        },
      });
      handle.state.mcp.adopt(handle);
      console.error(`sangam-host: command API on http://127.0.0.1:${port}/api/command`);
    })
    .catch((err: unknown) => {
      if (err instanceof Error && (err as NodeJS.ErrnoException).code === 'EADDRINUSE') {
        console.error(
          'sangam-host: port 5175 is already in use — another engine host is probably still running.\n' +
            '  Close its terminal, or kill stale node processes and retry:\n' +
            '    Windows:    taskkill /F /IM node.exe\n' +
            '    macOS/Linux: pkill -f dev-server',
        );
      } else {
        console.error('sangam-host: fatal:', err);
      }
      process.exit(1);
    });
}
