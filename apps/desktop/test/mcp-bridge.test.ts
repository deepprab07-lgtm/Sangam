// @vitest-environment node
/**
 * The MCP switch.
 *
 * What is worth pinning here is not that a boolean flips. It is the three
 * things the feature would be dishonest without:
 *
 *  1. "Off" really closes the port. Every assertion below measures the socket
 *     — `portAnswers` is a real TCP connect — rather than reading back the
 *     flag we just set. A test that trusted the return value would pass
 *     against a switch that changed nothing.
 *  2. Stopping the server from a request that ARRIVED ON IT does not deadlock.
 *     That is the shape a curl, and an MCP client closing its own door, both
 *     take, and `close()`-and-await would hang forever on its own reply.
 *  3. The browser dev host cannot cut its own lifeline, and the refusal is in
 *     the HOST — not in the UI that draws the checkbox.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { startDevServer, type DevServerHandle } from '../src/host/dev-server.ts';
import { createMcpBridge, noBridgeStatus, portAnswers } from '../src/host/mcp-bridge.ts';
import { createHandlers, dispatchCommand, type CommandHandlers, type HostState } from '../src/host/handlers.ts';
import { isCommandError } from '../src/shared/commands.ts';

/** Bind an ephemeral port, note it, give it back — a port nobody else has. */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', () => r()));
  const address = probe.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  await new Promise<void>((r) => probe.close(() => r()));
  return port;
}

async function post(port: number, cmd: string, args: unknown): Promise<unknown> {
  const res = await fetch(`http://127.0.0.1:${port}/api/command`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cmd, args }),
  });
  return res.json();
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function ipcBridge(port: number): { bridge: ReturnType<typeof createMcpBridge>; handlers: CommandHandlers } {
  const state: HostState = { session: null };
  const handlers = createHandlers(state);
  const bridge = createMcpBridge({
    uiTransport: 'ipc',
    port,
    listen: async (p) => startDevServer({ port: p, state, handlers }),
  });
  state.mcp = bridge;
  cleanups.push(() => bridge.shutdown());
  return { bridge, handlers };
}

describe('the loopback command API switch', () => {
  it('opens the port, and something really answers on it', async () => {
    const port = await freePort();
    const { bridge } = ipcBridge(port);

    expect(await portAnswers(port)).toBe(false);
    const started = await bridge.setEnabled(true);
    expect(started.listening).toBe(true);
    expect(started.verified).toBe(true);
    expect(started.url).toBe(`http://127.0.0.1:${port}`);
    expect(await portAnswers(port)).toBe(true);

    // Not just an open socket: the command API is on the other end of it.
    const polled = (await post(port, 'poll_state', {})) as { seq: number };
    expect(polled.seq).toBe(0);
  });

  it('closes it from a request that arrived on it, and the port then refuses', async () => {
    const port = await freePort();
    const { bridge, handlers } = ipcBridge(port);
    await bridge.setEnabled(true);

    // The deadlock case: this request is being served BY the server it is
    // switching off. It must still get its answer.
    const off = (await post(port, 'set_mcp_enabled', { enabled: false })) as {
      listening: boolean;
      verified: boolean;
      portResponding: boolean;
      url: string | null;
    };
    expect(off.listening).toBe(false);
    expect(off.verified).toBe(true);
    expect(off.portResponding).toBe(false);
    expect(off.url).toBeNull();

    // Measured, not reported: a fresh TCP connection is refused.
    expect(await portAnswers(port)).toBe(false);
    // And the CALLER'S OWN connection is gone too. This is the assertion that
    // found the real bug: closing the listening socket refuses new connections
    // but leaves an established keep-alive socket serving the entire command
    // API, and fetch pools exactly such a socket from the two requests above.
    // "Off" has to mean off for the client that was already talking to us.
    // A rejection here is a transport failure, not a 404 from a server that is
    // still up with fewer routes.
    await expect(post(port, 'poll_state', {})).rejects.toThrow();

    // Re-opening is only reachable from the app window (IPC / the handler map),
    // because there is no longer an HTTP surface to ask through.
    const on = await dispatchCommand(handlers, 'set_mcp_enabled', { enabled: true });
    expect(isCommandError(on)).toBe(false);
    expect(await portAnswers(port)).toBe(true);
    const polled = (await post(port, 'poll_state', {})) as { seq: number };
    expect(polled.seq).toBe(0);
  });

  it('is idempotent in both directions', async () => {
    const port = await freePort();
    const { bridge } = ipcBridge(port);
    await bridge.setEnabled(true);
    const again = await bridge.setEnabled(true);
    expect(again.listening).toBe(true);
    await bridge.setEnabled(false);
    const stillOff = await bridge.setEnabled(false);
    expect(stillOff.listening).toBe(false);
    expect(stillOff.verified).toBe(true);
  });

  it('refuses to start when something else already holds the port, and says which', async () => {
    const port = await freePort();
    const squatter = createServer((_req, res) => res.end('not sangam'));
    await new Promise<void>((r) => squatter.listen(port, '127.0.0.1', () => r()));
    cleanups.push(() => squatter.close());

    const { bridge } = ipcBridge(port);
    const status = await bridge.status();
    // The honest pair: we are not listening, but the port answers.
    expect(status.listening).toBe(false);
    expect(status.portResponding).toBe(true);
    expect(status.portHeldByOther).toBe(true);

    await expect(bridge.setEnabled(true)).rejects.toMatchObject({ code: 'mcp.port_in_use' });
  });
});

describe('the browser dev host cannot cut its own lifeline', () => {
  it('reports canToggle:false with a reason, and refuses at the HOST', async () => {
    const port = await freePort();
    const state: HostState = { session: null };
    const handlers = createHandlers(state);
    const handle: DevServerHandle = await startDevServer({ port, state, handlers });
    const bridge = createMcpBridge({
      uiTransport: 'http',
      port,
      listen: async () => {
        throw new Error('the HTTP dev host owns its own server');
      },
    });
    bridge.adopt(handle);
    state.mcp = bridge;
    cleanups.push(() => handle.stopListening());

    const status = (await dispatchCommand(handlers, 'get_mcp_status', {})) as {
      canToggle: boolean;
      uiTransport: string;
      reason?: string;
      listening: boolean;
    };
    expect(status.listening).toBe(true);
    expect(status.canToggle).toBe(false);
    expect(status.uiTransport).toBe('http');
    expect(status.reason).toMatch(/browser/i);

    // The refusal is the host's, so a UI bug (or a curl) cannot get past it…
    const refused = await dispatchCommand(handlers, 'set_mcp_enabled', { enabled: false });
    expect(isCommandError(refused)).toBe(true);
    if (isCommandError(refused)) expect(refused.error.code).toBe('mcp.toggle_unavailable');
    // …and the port is untouched, which is the property that actually matters.
    expect(await portAnswers(port)).toBe(true);
  });
});

describe('a human’s out-of-band lock', () => {
  it('reports SANGAM_NO_HTTP as the reason and refuses in both directions', async () => {
    const port = await freePort();
    const bridge = createMcpBridge({
      uiTransport: 'ipc',
      port,
      lockedOffReason: 'the loopback command API is switched off by SANGAM_NO_HTTP=1 in this app’s environment.',
      listen: async () => {
        throw new Error('must not be reached');
      },
    });
    const status = await bridge.status();
    expect(status.canToggle).toBe(false);
    expect(status.reason).toContain('SANGAM_NO_HTTP');
    await expect(bridge.setEnabled(true)).rejects.toMatchObject({ code: 'mcp.toggle_unavailable' });
    await expect(bridge.setEnabled(false)).rejects.toMatchObject({ code: 'mcp.toggle_unavailable' });
    expect(await portAnswers(port)).toBe(false);
  });
});

describe('a process with no bridge', () => {
  it('says so instead of inventing a state', async () => {
    const state: HostState = { session: null };
    const handlers = createHandlers(state);
    const status = (await dispatchCommand(handlers, 'get_mcp_status', {})) as {
      supported: boolean;
      listening: boolean;
      canToggle: boolean;
      reason?: string;
    };
    expect(status.supported).toBe(false);
    expect(status.listening).toBe(false);
    expect(status.canToggle).toBe(false);
    expect(status.reason).toContain('desktop app');

    const refused = await dispatchCommand(handlers, 'set_mcp_enabled', { enabled: true });
    expect(isCommandError(refused)).toBe(true);
    if (isCommandError(refused)) expect(refused.error.code).toBe('mcp.unsupported');
  });

  it('rejects a non-boolean rather than coercing it', async () => {
    const port = await freePort();
    const { handlers } = ipcBridge(port);
    const bad = await dispatchCommand(handlers, 'set_mcp_enabled', { enabled: 'yes' });
    expect(isCommandError(bad)).toBe(true);
    if (isCommandError(bad)) expect(bad.error.code).toBe('bad_args');
    expect(await portAnswers(port)).toBe(false);
  });

  it('noBridgeStatus still reports the address it would use', () => {
    const status = noBridgeStatus(5175);
    expect(status.host).toBe('127.0.0.1');
    expect(status.port).toBe(5175);
    expect(status.url).toBeNull();
  });
});
