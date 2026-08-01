// @vitest-environment jsdom
/**
 * The Claude Desktop / MCP section of Settings.
 *
 * What matters here is the safety rule, drawn: the UI must take
 * `canToggle`/`reason` FROM THE HOST rather than deciding for itself whether
 * it is in Electron or a browser — and when it cannot toggle it must SAY WHY,
 * not just grey a box. The other assertions are on what goes out on the wire,
 * because that is the contract: `set_mcp_enabled { enabled }`, and an install
 * that confirms back the exact path it displayed.
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Settings } from '../src/ui/panels/Settings.tsx';

const harness = vi.hoisted(() => {
  const sent: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const state: { status: Record<string, unknown>; config: Record<string, unknown> } = {
    status: {},
    config: {},
  };
  return { sent, state };
});

vi.mock('../src/ui/api.ts', () => {
  class ApiError extends Error {
    code: string;
    issues: unknown;
    constructor(code: string, message: string, issues?: unknown) {
      super(message);
      this.code = code;
      this.issues = issues;
    }
  }
  const invoke = async (cmd: string, args: Record<string, unknown>): Promise<unknown> => {
    harness.sent.push({ cmd, args });
    switch (cmd) {
      case 'get_mcp_status':
        return harness.state.status;
      case 'set_mcp_enabled': {
        const enabled = args['enabled'] === true;
        if (harness.state.status['canToggle'] !== true) {
          throw new ApiError('mcp.toggle_unavailable', String(harness.state.status['reason']));
        }
        harness.state.status = {
          ...harness.state.status,
          listening: enabled,
          url: enabled ? 'http://127.0.0.1:5175' : null,
        };
        return { ...harness.state.status, verified: true };
      }
      case 'get_mcp_client_config':
        return harness.state.config;
      case 'install_mcp_client_config':
        return {
          path: harness.state.config['configPath'],
          backupPath: '/home/me/.config/Claude/claude_desktop_config.sangam-backup-20260801T000000Z.json',
          createdFile: false,
          replacedExisting: false,
          otherServersKept: 2,
          serverName: 'sangam',
          entry: harness.state.config['entry'],
        };
      default:
        return {};
    }
  };
  return { invoke, invokeRaw: invoke, ApiError };
});

const ELECTRON_STATUS = {
  supported: true,
  listening: true,
  host: '127.0.0.1',
  port: 5175,
  url: 'http://127.0.0.1:5175',
  canToggle: true,
  uiTransport: 'ipc',
  portResponding: true,
  portHeldByOther: false,
};

const BROWSER_STATUS = {
  supported: true,
  listening: true,
  host: '127.0.0.1',
  port: 5175,
  url: 'http://127.0.0.1:5175',
  canToggle: false,
  uiTransport: 'http',
  portResponding: true,
  portHeldByOther: false,
  reason:
    'this app is running in a browser against the HTTP dev host, and that same server is how the ' +
    'editor reaches the engine — switching it off would disconnect the app from itself.',
};

const CONFIG = {
  serverName: 'sangam',
  connectUrl: 'http://127.0.0.1:5175',
  port: 5175,
  listening: true,
  platform: 'linux',
  configDir: '/home/me/.config/Claude',
  configPath: '/home/me/.config/Claude/claude_desktop_config.json',
  configDirExists: true,
  configFileExists: true,
  otherServerCount: 2,
  alreadyConfigured: false,
  upToDate: false,
  entry: {
    command: '/usr/bin/node',
    args: ['/repo/mcp/bin/sangam-mcp.js'],
    env: { SANGAM_CONNECT_URL: 'http://127.0.0.1:5175' },
  },
  snippet: '{\n  "mcpServers": {\n    "sangam": {}\n  }\n}',
  launcher: { path: '/repo/mcp/bin/sangam-mcp.js', source: 'repository checkout', built: true },
  canInstall: true,
  notes: ['Claude Desktop reads this file at startup — quit and reopen it after the entry changes.'],
};

const noop = (): void => {};

function open(): void {
  render(<Settings onClose={noop} onShowSetup={noop} onShowKeymap={noop} onShowProjects={noop} />);
}

beforeEach(() => {
  harness.sent.length = 0;
  harness.state.status = { ...ELECTRON_STATUS };
  harness.state.config = { ...CONFIG };
});

afterEach(cleanup);

describe('the switch', () => {
  it('shows the live address and turns the port off through the command API', async () => {
    open();
    const box = await screen.findByRole('checkbox', { name: 'Claude Desktop (MCP)' });
    await waitFor(() => expect((box as HTMLInputElement).checked).toBe(true));
    expect(screen.getByText(/listening on http:\/\/127\.0\.0\.1:5175/)).toBeTruthy();
    expect((box as HTMLInputElement).disabled).toBe(false);

    fireEvent.click(box);
    await waitFor(() => {
      expect(harness.sent.some((c) => c.cmd === 'set_mcp_enabled' && c.args['enabled'] === false)).toBe(true);
    });
    await waitFor(() => expect(screen.getByText(/nothing is listening/)).toBeTruthy());
  });

  it('takes canToggle FROM THE HOST and prints the reason instead of a silent grey box', async () => {
    harness.state.status = { ...BROWSER_STATUS };
    open();
    const box = await screen.findByRole('checkbox', { name: 'Claude Desktop (MCP)' });
    await waitFor(() => expect((box as HTMLInputElement).disabled).toBe(true));
    // The whole point: the user is told which situation they are in.
    expect(screen.getByText(/disconnect the app from itself/)).toBeTruthy();
    // And nothing is sent, because the control is not operable.
    expect(harness.sent.some((c) => c.cmd === 'set_mcp_enabled')).toBe(false);
  });

  it('reports a port held by something else rather than claiming to be on', async () => {
    harness.state.status = { ...ELECTRON_STATUS, listening: false, url: null, portHeldByOther: true };
    open();
    await waitFor(() => expect(screen.getByText(/something else is answering on port 5175/)).toBeTruthy());
  });
});

describe('the setup dialog', () => {
  it('shows the exact file and entry, then confirms that same path back on install', async () => {
    open();
    fireEvent.click(await screen.findByText('Connect Claude Desktop…'));

    await waitFor(() => expect(screen.getByText(CONFIG.configPath)).toBeTruthy());
    expect(screen.getByText(CONFIG.launcher.path)).toBeTruthy();
    expect(screen.getByText(/"mcpServers"/)).toBeTruthy();
    expect(screen.getByText(CONFIG.notes[0] as string)).toBeTruthy();

    fireEvent.click(screen.getByText('Set up Claude Desktop for me'));
    await waitFor(() => {
      const call = harness.sent.find((c) => c.cmd === 'install_mcp_client_config');
      expect(call?.args['confirmPath']).toBe(CONFIG.configPath);
    });
    // The outcome names the file, the backup and the other servers — the three
    // facts a user needs to trust that nothing of theirs was lost.
    await waitFor(() => expect(screen.getByText(/sangam-backup-/)).toBeTruthy());
    expect(screen.getByText(/other MCP servers were left alone/)).toBeTruthy();
    expect(screen.getByText(/Quit and reopen Claude Desktop/)).toBeTruthy();
  });

  it('will not offer to write when the host says it cannot', async () => {
    harness.state.config = {
      ...CONFIG,
      configDirExists: false,
      configFileExists: false,
      canInstall: false,
      blockedReason:
        "Claude Desktop's configuration folder does not exist at /home/me/.config/Claude — open Claude Desktop once so it creates it.",
    };
    open();
    fireEvent.click(await screen.findByText('Connect Claude Desktop…'));
    await waitFor(() => {
      const button = screen.getByText('Set up Claude Desktop for me').closest('button');
      expect(button?.disabled).toBe(true);
      expect(button?.title).toMatch(/does not exist/);
    });
    // Honesty about what we cannot know: we report the folder, never "Claude
    // Desktop is not installed".
    expect(screen.getByText(/config folder is not there/)).toBeTruthy();
  });

  it('says so when the MCP server files are not next to this install', async () => {
    harness.state.config = {
      ...CONFIG,
      entry: null,
      snippet: null,
      launcher: null,
      canInstall: false,
      blockedReason: 'the MCP server files were not found next to this install (mcp/bin/sangam-mcp.js).',
      notes: ['the MCP server files were not found next to this install (mcp/bin/sangam-mcp.js).'],
    };
    open();
    fireEvent.click(await screen.findByText('Connect Claude Desktop…'));
    await waitFor(() => expect(screen.getByText(/were not found next to this install/)).toBeTruthy());
    // No snippet is invented for a launcher we could not find.
    expect(screen.queryByText(/"mcpServers"/)).toBeNull();
  });
});
