/**
 * HTTP dev host for the command API.
 *
 *   pnpm -C apps/desktop dev:host            # node --experimental-strip-types src/host/dev-server.ts
 *   pnpm -C apps/desktop dev:host -- --project /path/to/project   # auto-open at boot
 *
 * POST /api/command {cmd, args} → JSON result or { error: {...} } envelope.
 * Binds 127.0.0.1 only (port via PORT env, default 5175). The vite dev server
 * proxies /api here; CORS headers cover direct cross-origin calls from the
 * vite origin too. Electron does NOT use this server — it bridges the same
 * handler map over IPC (electron/main.cjs).
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ProjectSession } from '@sangam/mcp/session';
import { createHandlers, dispatchCommand, type CommandHandlers, type HostState } from './handlers.ts';

const MAX_BODY_BYTES = 32 * 1024 * 1024;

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
  close: () => Promise<void>;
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

async function handleRequest(
  handlers: CommandHandlers,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  setCors(req, res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }
  if (req.method !== 'POST' || req.url !== '/api/command') {
    writeJson(res, 404, errorBody('not_found', 'POST /api/command is the only route'));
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
          console.error(
            `sangam-host: could not create project at ${options.projectDir}: ` +
              `${createErr instanceof Error ? createErr.message : String(createErr)} — starting without an active project`,
          );
        }
      } else {
        console.error(
          `sangam-host: could not open project at ${options.projectDir}: ` +
            `${err instanceof Error ? err.message : String(err)} — starting without an active project`,
        );
      }
    }
  }

  const handlers = options.handlers ?? createHandlers(state);
  const server = createServer((req, res) => {
    handleRequest(handlers, req, res).catch((err: unknown) => {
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
  return { server, port: boundPort, state, close };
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
    .then(({ port }) => {
      console.error(`sangam-host: command API on http://127.0.0.1:${port}/api/command`);
    })
    .catch((err: unknown) => {
      if (err instanceof Error && (err as NodeJS.ErrnoException).code === 'EADDRINUSE') {
        console.error(
          'sangam-host: port 5175 is already in use — another engine host is probably still running.\n' +
            '  Close its terminal, or kill stale node processes and retry:\n' +
            '    Windows:    taskkill /F /IM node.exe\n' +
            '    macOS/Linux: pkill -f dev-server.ts',
        );
      } else {
        console.error('sangam-host: fatal:', err);
      }
      process.exit(1);
    });
}
