/**
 * Turning the MCP server on from inside the app.
 *
 * WHAT IS ACTUALLY BEING SWITCHED, because the obvious reading is wrong.
 * Claude Desktop does not connect TO a server Sangam hosts. It SPAWNS the
 * stdio server itself (`mcp/bin/sangam-mcp.js`), and that child process then
 * proxies onto this app's command API over loopback HTTP, which is what
 * `SANGAM_CONNECT_URL` names (docs/engineering/mcp.md, "Two modes, one
 * engine"). So "turn on the MCP server" means two separate things:
 *
 *   1. the app's loopback command API is listening   ← this file
 *   2. Claude Desktop is pointed at it               ← claude-desktop.ts
 *
 * A switch that did only (1) would leave the user hand-editing JSON, which is
 * the thing they asked to stop doing.
 *
 * ────────────────────────────────────────────────────────────────────────────
 * THREAT MODEL — read this before changing anything below.
 *
 * The port this file opens accepts EVERY command in src/shared/commands.ts.
 * That includes apply_edits, start_export and import_media_from_url. It is not
 * a status endpoint; it is the whole editor, unauthenticated. Everything here
 * follows from that.
 *
 *  1. LOOPBACK ONLY, AND NOT NEGOTIABLE. The server binds 127.0.0.1, never
 *     0.0.0.0, so nothing off this machine can reach it — no other device on
 *     the café Wi-Fi, no container on the same bridge, no phone on the LAN.
 *     The bind address is a constant in this file rather than an option
 *     precisely so no future settings toggle can widen it by accident. There
 *     is no authentication on the command API, and adding a bind-address
 *     control without first adding one would be handing the user's project to
 *     the network. Same-machine processes CAN reach it; that is the accepted
 *     boundary, and it is the reason the switch exists at all — a user who
 *     does not want it can now close it.
 *
 *  2. WHAT "OFF" MUST MEAN. A boolean that stops the UI from showing a URL is
 *     not off. Off means the listening socket is closed and the port refuses
 *     connections. So `setEnabled(false)` closes the listening handle, drops
 *     idle keep-alive sockets, and then PROBES the port with a real TCP
 *     connect until it is refused. `verified` in the result says whether that
 *     probe actually came back refused; if it did not, the status says so
 *     instead of claiming success. `status()` probes too, so the answer is
 *     measured rather than remembered.
 *
 *     Not awaiting the drain is deliberate and load-bearing: the request that
 *     asks to stop can itself arrive ON this server (a curl, an MCP client
 *     closing its own door), and `server.close()` does not resolve until every
 *     connection ends — including that one. Awaiting it deadlocks. Closing the
 *     listening handle frees the port immediately; the in-flight reply then
 *     finishes on its already-open socket.
 *
 *  3. CAN AN AGENT TURN ITS OWN ACCESS ON? No, by three independent
 *     constructions:
 *
 *       - `set_mcp_enabled` is NOT an MCP tool. Neither server mode registers
 *         it (mcp/src/live-proxy.ts and mcp/src/server.ts both enumerate their
 *         tools by hand), and it is not in the built-in Claude panel's tool
 *         list (apps/desktop/src/ui/agent/tools.ts).
 *       - It is not in `HOST_SCRIPT_COMMANDS`, so `run_script` — the escape
 *         hatch that composes command-API calls — cannot reach it either.
 *       - The ENABLE direction is unreachable over HTTP by construction: the
 *         only transport that carries it is the port itself, and when the port
 *         is closed there is nothing to call. Turning it OFF over HTTP is
 *         possible and is not an escalation — it only removes the caller's own
 *         reach. Re-opening it takes the app window (Electron IPC) or a
 *         restart, i.e. a human.
 *
 *  4. SANGAM_NO_HTTP=1 IS A HUMAN'S LOCK, NOT A DEFAULT. When it is set the
 *     bridge reports `canToggle:false` and names the variable, and
 *     `setEnabled` refuses in BOTH directions. It is an environment variable
 *     for the same reason `SANGAM_ALLOW_LOCAL_URL_IMPORT` and
 *     `sangam.permissions.json` are: no command in the API writes the host's
 *     environment, so nothing running inside the app can clear it for itself.
 *     A user who wants the port shut on a shared machine sets it once and the
 *     UI can only explain why the switch is greyed, never override it.
 *
 *  5. THE BROWSER DEV HOST MUST NOT BE ABLE TO CUT ITS OWN LIFELINE. In
 *     `pnpm dev:all` the React app IS an HTTP client of this server; stopping
 *     it would disconnect the editor from its own engine with no way back
 *     except a terminal. In Electron the UI talks over IPC and this server is
 *     purely for MCP, so it is safe to close. The bridge is therefore
 *     constructed with `uiTransport`, declared by whoever owns the process
 *     (dev-server.ts says 'http', electron/main.cjs says 'ipc'), and an 'http'
 *     bridge refuses to toggle at the HOST — not merely in the UI. The UI
 *     greys its control from the same field, so the two can never disagree,
 *     and a UI bug cannot produce the disconnection.
 */

import { connect } from 'node:net';

/** The only address this server is ever allowed to bind. See threat model §1. */
export const LOOPBACK = '127.0.0.1';

/**
 * How this app's own window reaches the engine — which decides whether the
 * loopback server is disposable ('ipc') or load-bearing ('http').
 */
export type UiTransport = 'ipc' | 'http';

/** A listening loopback server, as handed over by whoever started it. */
export interface McpLoopbackHandle {
  port: number;
  /** Stop listening NOW without waiting for in-flight requests (see §2). */
  stopListening: () => void;
}

export interface McpBridgeConfig {
  uiTransport: UiTransport;
  /** Port to bind (and to report while stopped). */
  port: number;
  /**
   * Set when a human has locked the port shut out of band (SANGAM_NO_HTTP=1).
   * The text is shown to the user verbatim, so it must name what to change.
   */
  lockedOffReason?: string;
  /** Start the server. Rejects with EADDRINUSE like any other listen. */
  listen: (port: number) => Promise<McpLoopbackHandle>;
}

export interface McpStatus {
  /** Is a bridge installed in this process at all? */
  supported: boolean;
  /** Our listening handle exists (see `portResponding` for the measured truth). */
  listening: boolean;
  host: string;
  port: number;
  /** Exactly what belongs in SANGAM_CONNECT_URL, or null while stopped. */
  url: string | null;
  canToggle: boolean;
  /** Why not — shown to the user verbatim, never paraphrased. */
  reason?: string;
  uiTransport: UiTransport | 'none';
  /** A real TCP connect, not a flag: did something answer on the port? */
  portResponding: boolean;
  /** The port answers but it is not us — another host, or a stale process. */
  portHeldByOther: boolean;
  /** Last start/stop failure, kept so the UI can explain a refusal. */
  lastError?: string;
}

export interface McpToggleResult extends McpStatus {
  /**
   * The probe agreed with the request: after a stop the port really refuses,
   * after a start it really answers. False means we could not confirm and the
   * message says so rather than reporting a clean success.
   */
  verified: boolean;
}

export interface McpBridge {
  /** Adopt a server the owner already started (dev-server's own listen). */
  adopt: (handle: McpLoopbackHandle) => void;
  status: () => Promise<McpStatus>;
  setEnabled: (enabled: boolean) => Promise<McpToggleResult>;
  /** Close it on app shutdown without going through the toggle's refusals. */
  shutdown: () => void;
}

export class McpBridgeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = 'McpBridgeError';
  }
}

/**
 * One TCP connect against the port. True = something accepted the connection.
 *
 * This is the only honest way to answer "is it listening": a boolean we set
 * ourselves survives a crashed listener, a port stolen by another process, and
 * a close that did not take.
 */
export async function portAnswers(port: number, timeoutMs = 400): Promise<boolean> {
  return new Promise<boolean>((resolveProbe) => {
    const socket = connect({ port, host: LOOPBACK });
    let settled = false;
    const done = (answered: boolean): void => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      resolveProbe(answered);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Wait until the port stops answering. Sockets do not always go away in the
 * same tick a handle is closed, so this retries briefly rather than declaring
 * failure on the first probe — but it does eventually give up and say so,
 * which is the whole point of returning a boolean instead of void.
 */
async function waitUntilRefused(port: number, attempts = 20, gapMs = 25): Promise<boolean> {
  for (let i = 0; i < attempts; i++) {
    if (!(await portAnswers(port, 150))) return true;
    await delay(gapMs);
  }
  return false;
}

/** The status a process with no bridge reports — honest, not empty. */
export function noBridgeStatus(port: number): McpStatus {
  return {
    supported: false,
    listening: false,
    host: LOOPBACK,
    port,
    url: null,
    canToggle: false,
    uiTransport: 'none',
    portResponding: false,
    portHeldByOther: false,
    reason:
      'this process is not running the app shell, so it has no loopback command API to switch. ' +
      'The MCP bridge belongs to the desktop app (Electron) and to the HTTP dev host.',
  };
}

export function createMcpBridge(config: McpBridgeConfig): McpBridge {
  let handle: McpLoopbackHandle | null = null;
  let lastError: string | undefined;
  // Serialize toggles: two fast clicks must not race a listen against a close.
  let queue: Promise<unknown> = Promise.resolve();

  const lockedOff = config.lockedOffReason;
  const canToggle = lockedOff === undefined && config.uiTransport === 'ipc';
  const refusal =
    lockedOff !== undefined
      ? lockedOff
      : config.uiTransport === 'http'
        ? 'this app is running in a browser against the HTTP dev host, and that same server is how ' +
          'the editor reaches the engine — switching it off would disconnect the app from itself. ' +
          'Run the desktop app (Electron), where the window uses IPC and this port is only for MCP.'
        : undefined;

  const snapshot = async (): Promise<McpStatus> => {
    const port = handle?.port ?? config.port;
    const responding = await portAnswers(port);
    const listening = handle !== null;
    return {
      supported: true,
      listening,
      host: LOOPBACK,
      port,
      url: listening ? `http://${LOOPBACK}:${port}` : null,
      canToggle,
      uiTransport: config.uiTransport,
      portResponding: responding,
      // Someone is answering on our port while we are not listening. Saying so
      // is what turns a baffling EADDRINUSE into a sentence the user can act on.
      portHeldByOther: responding && !listening,
      ...(refusal !== undefined ? { reason: refusal } : {}),
      ...(lastError !== undefined ? { lastError } : {}),
    };
  };

  const start = async (): Promise<boolean> => {
    if (handle !== null) return true;
    if (await portAnswers(config.port)) {
      throw new McpBridgeError(
        'mcp.port_in_use',
        `127.0.0.1:${config.port} is already answering, but it is not this app — another engine ` +
          'host or a stale process is holding it. Close that one first, or set PORT to a free port.',
      );
    }
    try {
      handle = await config.listen(config.port);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      lastError = message;
      throw new McpBridgeError('mcp.start_failed', `could not open 127.0.0.1:${config.port}: ${message}`);
    }
    lastError = undefined;
    return portAnswers(handle.port);
  };

  const stop = async (): Promise<boolean> => {
    if (handle === null) return waitUntilRefused(config.port, 4);
    const port = handle.port;
    // Close the LISTENING handle only; the reply to the request that asked for
    // this still has to go out on its own socket. See threat model §2.
    handle.stopListening();
    handle = null;
    const refused = await waitUntilRefused(port);
    lastError = refused
      ? undefined
      : `the port still answered after closing it — something else may have taken 127.0.0.1:${port}`;
    return refused;
  };

  /** Run one toggle at a time, so a double click cannot interleave. */
  const serialize = async <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  return {
    adopt(next: McpLoopbackHandle): void {
      handle = next;
      lastError = undefined;
    },

    status: async () => serialize(snapshot),

    setEnabled: async (enabled: boolean): Promise<McpToggleResult> =>
      serialize(async () => {
        if (!canToggle) {
          throw new McpBridgeError(
            'mcp.toggle_unavailable',
            refusal ??
              'this build cannot switch the loopback command API on or off. Nothing was changed.',
          );
        }
        const verified = enabled ? await start() : await stop();
        return { ...(await snapshot()), verified };
      }),

    shutdown(): void {
      handle?.stopListening();
      handle = null;
    },
  };
}
