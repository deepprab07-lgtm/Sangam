// @vitest-environment node
/**
 * Writing into Claude Desktop's own configuration file.
 *
 * That file holds every MCP server the user has set up, some with API keys in
 * `env`. Destroying it is unforgivable and unrecoverable, so the tests here are
 * mostly about what the writer REFUSES to do, and each one checks the file on
 * disk afterwards rather than trusting the return value:
 *
 *   - other servers survive, byte for byte
 *   - the original is backed up before anything is written
 *   - a file that does not parse is left completely alone
 *   - a confirmed path that is not the real one is refused
 *   - a missing config folder is reported, never created
 *
 * SANGAM_CLAUDE_CONFIG_DIR points the resolver at a temporary directory so the
 * real merge/backup/refusal paths run on any OS, instead of only the one the
 * test host happens to be.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MCP_SERVER_NAME,
  buildServerEntry,
  installClaudeDesktopConfig,
  locateClaudeDesktop,
  locateMcpLauncher,
  readClaudeDesktopConfig,
} from '../src/host/claude-desktop.ts';
import { createHandlers, dispatchCommand, type HostState } from '../src/host/handlers.ts';
import { isCommandError } from '../src/shared/commands.ts';

let workDir: string;
let configDir: string;
let configPath: string;
const previousOverride = process.env['SANGAM_CLAUDE_CONFIG_DIR'];

const ENTRY = buildServerEntry('/opt/sangam/mcp/bin/sangam-mcp.js', 'http://127.0.0.1:5175');

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'sangam-claude-cfg-'));
  configDir = join(workDir, 'Claude');
  configPath = join(configDir, 'claude_desktop_config.json');
  process.env['SANGAM_CLAUDE_CONFIG_DIR'] = configDir;
});

afterEach(async () => {
  if (previousOverride === undefined) delete process.env['SANGAM_CLAUDE_CONFIG_DIR'];
  else process.env['SANGAM_CLAUDE_CONFIG_DIR'] = previousOverride;
  await rm(workDir, { recursive: true, force: true });
});

describe('reading the client config', () => {
  it('counts other servers without disclosing them', async () => {
    await mkdir(configDir, { recursive: true });
    await writeFile(
      configPath,
      JSON.stringify({
        mcpServers: {
          filesystem: { command: 'npx', args: ['-y', 'server-filesystem'] },
          magnific: { command: 'node', args: ['m.js'], env: { MAGNIFIC_API_KEY: 'sk-secret' } },
        },
      }),
    );
    const report = await readClaudeDesktopConfig();
    expect(report.configFileExists).toBe(true);
    expect(report.otherServerCount).toBe(2);
    expect(report.existingEntry).toBeNull();
    // Nothing about the other servers travels back — not their names, and
    // certainly not their keys.
    expect(JSON.stringify(report)).not.toContain('sk-secret');
    expect(JSON.stringify(report)).not.toContain('magnific');
  });

  it('reports an unparseable file as a reason, not a crash', async () => {
    await mkdir(configDir, { recursive: true });
    await writeFile(configPath, '{ "mcpServers": { }, }');
    const report = await readClaudeDesktopConfig();
    expect(report.unreadableReason).toMatch(/not valid JSON/);
  });

  it('says a missing folder is missing rather than guessing', async () => {
    const location = await locateClaudeDesktop();
    expect(location.configDirExists).toBe(false);
    expect(location.configFileExists).toBe(false);
    expect(location.configPath).toBe(configPath);
  });
});

describe('installing the entry', () => {
  it('merges: other servers survive untouched and a backup is written', async () => {
    await mkdir(configDir, { recursive: true });
    const original = {
      globalShortcut: 'Ctrl+Space',
      mcpServers: {
        filesystem: { command: 'npx', args: ['-y', 'server-filesystem', '/home/me'] },
        magnific: { command: 'node', args: ['m.js'], env: { MAGNIFIC_API_KEY: 'sk-secret' } },
      },
    };
    await writeFile(configPath, JSON.stringify(original, null, 2));

    const res = await installClaudeDesktopConfig({ confirmPath: configPath, entry: ENTRY });
    expect(res.createdFile).toBe(false);
    expect(res.replacedExisting).toBe(false);
    expect(res.otherServersKept).toBe(2);
    expect(res.backupPath).not.toBeNull();

    const written = JSON.parse(await readFile(configPath, 'utf8')) as typeof original & {
      mcpServers: Record<string, unknown>;
    };
    // Ours is there…
    expect(written.mcpServers[MCP_SERVER_NAME]).toEqual(ENTRY);
    // …and so is everything else, including keys we must never have touched
    // and top-level settings that have nothing to do with MCP.
    expect(written.mcpServers['filesystem']).toEqual(original.mcpServers.filesystem);
    expect(written.mcpServers['magnific']).toEqual(original.mcpServers.magnific);
    expect(written.globalShortcut).toBe('Ctrl+Space');

    // The backup is the file exactly as it was.
    const backup = JSON.parse(await readFile(res.backupPath as string, 'utf8')) as unknown;
    expect(backup).toEqual(original);
  });

  it('replaces our own stale entry, and says that is what it did', async () => {
    await mkdir(configDir, { recursive: true });
    await writeFile(
      configPath,
      JSON.stringify({
        mcpServers: { [MCP_SERVER_NAME]: { command: 'node', args: ['/old/path.js'], env: {} } },
      }),
    );
    const res = await installClaudeDesktopConfig({ confirmPath: configPath, entry: ENTRY });
    expect(res.replacedExisting).toBe(true);
    expect(res.otherServersKept).toBe(0);
    const written = JSON.parse(await readFile(configPath, 'utf8')) as { mcpServers: Record<string, unknown> };
    expect(written.mcpServers[MCP_SERVER_NAME]).toEqual(ENTRY);
    // The old entry is still recoverable.
    const backup = JSON.parse(await readFile(res.backupPath as string, 'utf8')) as {
      mcpServers: Record<string, { args: string[] }>;
    };
    expect(backup.mcpServers[MCP_SERVER_NAME]?.args).toEqual(['/old/path.js']);
  });

  it('creates the file when the folder is there but the file is not', async () => {
    await mkdir(configDir, { recursive: true });
    const res = await installClaudeDesktopConfig({ confirmPath: configPath, entry: ENTRY });
    expect(res.createdFile).toBe(true);
    expect(res.backupPath).toBeNull();
    const written = JSON.parse(await readFile(configPath, 'utf8')) as { mcpServers: Record<string, unknown> };
    expect(written.mcpServers[MCP_SERVER_NAME]).toEqual(ENTRY);
  });

  it('refuses a file it cannot parse, and changes NOTHING', async () => {
    await mkdir(configDir, { recursive: true });
    const broken = '{ "mcpServers": { "filesystem": { } }, }';
    await writeFile(configPath, broken);
    await expect(
      installClaudeDesktopConfig({ confirmPath: configPath, entry: ENTRY }),
    ).rejects.toMatchObject({ code: 'mcp.client_config_unreadable' });
    // Byte for byte as it was, and no backup litter either.
    expect(await readFile(configPath, 'utf8')).toBe(broken);
    expect((await readdir(configDir)).sort()).toEqual(['claude_desktop_config.json']);
  });

  it('refuses a confirmed path that is not the real one', async () => {
    await mkdir(configDir, { recursive: true });
    const elsewhere = join(workDir, 'somewhere-else.json');
    await expect(
      installClaudeDesktopConfig({ confirmPath: elsewhere, entry: ENTRY }),
    ).rejects.toMatchObject({ code: 'mcp.path_mismatch' });
    expect(await readdir(configDir)).toEqual([]);
  });

  it('refuses when the client folder does not exist, and does not create it', async () => {
    await expect(
      installClaudeDesktopConfig({ confirmPath: configPath, entry: ENTRY }),
    ).rejects.toMatchObject({ code: 'mcp.client_not_found' });
    await expect(readdir(configDir)).rejects.toThrow();
  });

  it('never reuses a backup name', async () => {
    await mkdir(configDir, { recursive: true });
    await writeFile(configPath, JSON.stringify({ mcpServers: { a: { command: 'a' } } }));
    const first = await installClaudeDesktopConfig({ confirmPath: configPath, entry: ENTRY });
    const second = await installClaudeDesktopConfig({ confirmPath: configPath, entry: ENTRY });
    expect(second.backupPath).not.toBe(first.backupPath);
    const backups = (await readdir(configDir)).filter((f) => f.includes('sangam-backup'));
    expect(backups).toHaveLength(2);
  });
});

describe('locating the launcher Claude Desktop will spawn', () => {
  it('refuses a path inside an asar archive, because a spawned node cannot read one', async () => {
    // Electron's patched fs reads inside an asar transparently, so an
    // existence check passes and the packaged app would hand Claude Desktop a
    // path that only Electron can open. Rejecting it here is the difference
    // between an honest "install the .mcpb" and a launcher that never starts.
    const fake = join(workDir, 'app.asar', 'mcp', 'bin');
    await mkdir(fake, { recursive: true });
    await writeFile(join(fake, 'sangam-mcp.js'), '// pretend');
    const previous = process.env['SANGAM_MCP_ENTRY'];
    process.env['SANGAM_MCP_ENTRY'] = join(fake, 'sangam-mcp.js');
    try {
      const found = await locateMcpLauncher();
      expect(found.launcher?.path).not.toContain('.asar');
    } finally {
      if (previous === undefined) delete process.env['SANGAM_MCP_ENTRY'];
      else process.env['SANGAM_MCP_ENTRY'] = previous;
    }
  });

  it('finds this checkout’s own launcher and reports whether it is built', async () => {
    const { launcher } = await locateMcpLauncher();
    expect(launcher).not.toBeNull();
    expect(launcher?.path).toMatch(/mcp[\\/]bin[\\/]sangam-mcp\.js$/);
    expect(typeof launcher?.built).toBe('boolean');
  });
});

describe('the commands the UI actually calls', () => {
  it('reports the entry, the file and what would change — before writing anything', async () => {
    await mkdir(configDir, { recursive: true });
    await writeFile(configPath, JSON.stringify({ mcpServers: { other: { command: 'x' } } }));
    const state: HostState = { session: null };
    const handlers = createHandlers(state);

    const config = await dispatchCommand(handlers, 'get_mcp_client_config', {});
    expect(isCommandError(config)).toBe(false);
    const c = config as {
      serverName: string;
      connectUrl: string;
      configPath: string;
      otherServerCount: number;
      alreadyConfigured: boolean;
      canInstall: boolean;
      snippet: string | null;
      notes: string[];
      listening: boolean;
    };
    expect(c.serverName).toBe(MCP_SERVER_NAME);
    expect(c.connectUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(c.configPath).toBe(configPath);
    expect(c.otherServerCount).toBe(1);
    expect(c.alreadyConfigured).toBe(false);
    expect(c.canInstall).toBe(true);
    expect(c.snippet).toContain('SANGAM_CONNECT_URL');
    // No bridge in a bare handler map, so it is honestly not listening — and
    // the notes have to say so rather than showing a green address.
    expect(c.listening).toBe(false);
    expect(c.notes.join(' ')).toMatch(/not listening/);

    // Reading changed nothing.
    const onDisk = JSON.parse(await readFile(configPath, 'utf8')) as { mcpServers: Record<string, unknown> };
    expect(Object.keys(onDisk.mcpServers)).toEqual(['other']);

    const installed = await dispatchCommand(handlers, 'install_mcp_client_config', { confirmPath: configPath });
    expect(isCommandError(installed)).toBe(false);
    const after = JSON.parse(await readFile(configPath, 'utf8')) as { mcpServers: Record<string, unknown> };
    expect(Object.keys(after.mcpServers).sort()).toEqual(['other', MCP_SERVER_NAME].sort());

    // And now it reports itself as up to date, which is what stops the UI
    // offering to do it again.
    const again = (await dispatchCommand(handlers, 'get_mcp_client_config', {})) as { upToDate: boolean };
    expect(again.upToDate).toBe(true);
  });

  it('refuses a confirmPath the panel did not report', async () => {
    await mkdir(configDir, { recursive: true });
    const state: HostState = { session: null };
    const handlers = createHandlers(state);
    const bad = await dispatchCommand(handlers, 'install_mcp_client_config', {
      confirmPath: join(workDir, 'not-the-file.json'),
    });
    expect(isCommandError(bad)).toBe(true);
    if (isCommandError(bad)) expect(bad.error.code).toBe('mcp.path_mismatch');
  });

  it('needs a confirmPath at all', async () => {
    const state: HostState = { session: null };
    const handlers = createHandlers(state);
    const bad = await dispatchCommand(handlers, 'install_mcp_client_config', {});
    expect(isCommandError(bad)).toBe(true);
    if (isCommandError(bad)) expect(bad.error.code).toBe('bad_args');
  });
});
