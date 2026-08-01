/**
 * The second half of "turn on the MCP server": pointing Claude Desktop at the
 * loopback command API mcp-bridge.ts opens.
 *
 * Claude Desktop launches its MCP servers itself, from a JSON file it owns. So
 * connecting Sangam to it means one entry under `mcpServers` naming the stdio
 * launcher (`mcp/bin/sangam-mcp.js`) and setting `SANGAM_CONNECT_URL` — live
 * mode, docs/engineering/mcp.md. Until now the only way to get that entry
 * there was to hand-write it.
 *
 * TWO COMMANDS, NOT ONE, and the split is the safety property:
 *
 *   get_mcp_client_config      reads and reports — the resolved path, whether
 *                              the file exists, how many OTHER servers it
 *                              holds, and the exact JSON we would write.
 *   install_mcp_client_config  writes, and only after the caller echoes back
 *                              the path it was shown (`confirmPath`).
 *
 * ────────────────────────────────────────────────────────────────────────────
 * WRITING TO SOMEONE ELSE'S CONFIG FILE — the register for the one command in
 * this app that writes outside the project directory.
 *
 *  1. THE FILE IS NOT OURS AND MAY BE FULL OF OTHER PEOPLE'S WORK. It holds
 *     every MCP server the user has configured, some with API keys in `env`.
 *     Overwriting it is unrecoverable. So: parse first, MERGE one key, and
 *     never construct the file from scratch when one already exists.
 *
 *  2. IF IT DOES NOT PARSE, DO NOTHING. A hand-edited config with a trailing
 *     comma is exactly when a naive writer would "fix" it by replacing it. We
 *     refuse with `mcp.client_config_unreadable`, name the file, and leave it
 *     untouched — the user still has the copyable JSON.
 *
 *  3. BACK UP BEFORE TOUCHING IT, always, to a timestamped sibling that is
 *     never overwritten. The backup is written and flushed before the new
 *     content goes anywhere near the real path.
 *
 *  4. THE CALLER SUPPLIES NO CONTENT. `install_mcp_client_config` takes only
 *     `confirmPath`; the server name, command, arguments and environment are
 *     computed HERE from this installation. A caller cannot ask us to write an
 *     arbitrary entry, an arbitrary file, or an arbitrary path — the path must
 *     equal the one `get_mcp_client_config` just reported, or the write is
 *     refused with `mcp.path_mismatch`. That is what makes "show the exact
 *     path, then require a click" a structural guarantee instead of a UI
 *     convention: a UI that showed one path and wrote another would be
 *     rejected by the host.
 *
 *  5. NOT REACHABLE BY AN AGENT. Neither command is registered as an MCP tool
 *     in either server mode, neither is in `HOST_SCRIPT_COMMANDS`, and neither
 *     is in the built-in Claude panel's tool list. Even if one were, §4 bounds
 *     the damage to "adds Sangam's own entry, keeping a backup".
 *
 *  6. WE DO NOT PRETEND CLAUDE DESKTOP IS INSTALLED. The only evidence
 *     available is whether its config DIRECTORY exists, and that is what gets
 *     reported — `configDirExists`, not `installed`. Writing the directory
 *     ourselves would manufacture the appearance of an install, so a missing
 *     directory is a refusal (`mcp.client_not_found`) that says to open Claude
 *     Desktop once, not a mkdir.
 */

import { constants } from 'node:fs';
import { access, copyFile, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The one server name we write. Stable: renaming it would orphan the old entry. */
export const MCP_SERVER_NAME = 'sangam';

export class ClaudeDesktopError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = 'ClaudeDesktopError';
  }
}

/** The command-line Claude Desktop would run, and the environment it needs. */
export interface McpServerEntry {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface McpLauncher {
  /** Absolute path to mcp/bin/sangam-mcp.js. */
  path: string;
  /** How it was found — env override, repo layout, or an installed package. */
  source: string;
  /** `mcp/dist/server.js` exists; the launcher imports it and fails without it. */
  built: boolean;
}

export interface ClaudeDesktopLocation {
  platform: string;
  /** Where Claude Desktop keeps its configuration on this OS. */
  configDir: string | null;
  configPath: string | null;
  configDirExists: boolean;
  configFileExists: boolean;
  /** Why there is no path at all (an OS we have no documented location for). */
  note?: string;
}

export interface ClaudeDesktopConfigReport extends ClaudeDesktopLocation {
  /**
   * How many OTHER MCP servers the file configures. A count, not their names:
   * the UI only needs to promise they will be kept, and their names and env
   * are none of Sangam's business.
   */
  otherServerCount: number;
  /** Our entry as it stands in the file right now, if it is there. */
  existingEntry: McpServerEntry | null;
  /** The file exists but is not JSON we can merge into — we refuse to write. */
  unreadableReason?: string;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Claude Desktop's own config location, per OS. These are the documented
 * paths; nothing here probes for the application binary, because its presence
 * is not what decides where the file goes.
 */
export function claudeDesktopLocation(): { platform: string; configDir: string | null; note?: string } {
  const platform = process.platform;
  // Escape hatch for a non-standard install, and the seam the tests use so
  // they can exercise the real merge/backup/refusal paths on any OS instead of
  // only the one they happen to run on. An ENVIRONMENT variable, like
  // SANGAM_NO_HTTP and SANGAM_ALLOW_LOCAL_URL_IMPORT: no command in this API
  // writes the host's environment, so nothing running inside the app can point
  // the writer somewhere else. The install path is still confirmed against
  // whatever this returns (`confirmPath`), so redirecting it does not widen
  // what a caller can ask for.
  const override = process.env['SANGAM_CLAUDE_CONFIG_DIR'];
  if (override !== undefined && override !== '') return { platform, configDir: resolve(override) };
  if (platform === 'win32') {
    const appData = process.env['APPDATA'];
    const base = appData !== undefined && appData !== '' ? appData : join(homedir(), 'AppData', 'Roaming');
    return { platform, configDir: join(base, 'Claude') };
  }
  if (platform === 'darwin') {
    return { platform, configDir: join(homedir(), 'Library', 'Application Support', 'Claude') };
  }
  if (platform === 'linux') {
    const xdg = process.env['XDG_CONFIG_HOME'];
    const base = xdg !== undefined && xdg !== '' ? xdg : join(homedir(), '.config');
    return { platform, configDir: join(base, 'Claude') };
  }
  return {
    platform,
    configDir: null,
    note: `there is no documented Claude Desktop config location for ${platform} — copy the JSON into your client's own configuration instead`,
  };
}

export async function locateClaudeDesktop(): Promise<ClaudeDesktopLocation> {
  const { platform, configDir, note } = claudeDesktopLocation();
  if (configDir === null) {
    return {
      platform,
      configDir: null,
      configPath: null,
      configDirExists: false,
      configFileExists: false,
      ...(note !== undefined ? { note } : {}),
    };
  }
  const configPath = join(configDir, 'claude_desktop_config.json');
  return {
    platform,
    configDir,
    configPath,
    configDirExists: await exists(configDir),
    configFileExists: await exists(configPath),
  };
}

/**
 * Find the stdio launcher Claude Desktop will spawn.
 *
 * Candidates in order of how specific they are. An `.asar` path is REJECTED
 * even though it exists: inside Electron `fs` reads the archive transparently,
 * so the check would pass, and then a separate `node` process — which has no
 * asar support at all — could not execute it. That is a bug that would only
 * appear in the packaged app, i.e. only for users. There the `.mcpb` bundle is
 * the answer, and the caller is told so instead of being handed a dead path.
 */
export async function locateMcpLauncher(): Promise<{ launcher: McpLauncher | null; note?: string }> {
  const candidates: Array<{ path: string; source: string }> = [];
  const override = process.env['SANGAM_MCP_ENTRY'];
  if (override !== undefined && override !== '') {
    candidates.push({ path: resolve(override), source: 'SANGAM_MCP_ENTRY' });
  }
  // Repo layout: src/host/… and dist/host/… are both four levels under the root.
  candidates.push({
    path: fileURLToPath(new URL('../../../../mcp/bin/sangam-mcp.js', import.meta.url)),
    source: 'repository checkout',
  });
  // Installed as a workspace dependency of this app, or hoisted to the root.
  candidates.push({
    path: fileURLToPath(new URL('../../node_modules/@sangam/mcp/bin/sangam-mcp.js', import.meta.url)),
    source: 'node_modules/@sangam/mcp',
  });
  candidates.push({
    path: fileURLToPath(new URL('../../../../node_modules/@sangam/mcp/bin/sangam-mcp.js', import.meta.url)),
    source: 'node_modules/@sangam/mcp (workspace root)',
  });

  let sawArchived = false;
  for (const candidate of candidates) {
    if (!(await exists(candidate.path))) continue;
    // Resolve pnpm's symlink so the config names a path that survives a
    // re-install of node_modules.
    let real = candidate.path;
    try {
      real = await realpath(candidate.path);
    } catch {
      /* keep the literal path */
    }
    if (real.split(sep).some((part) => part.endsWith('.asar'))) {
      sawArchived = true;
      continue;
    }
    const built = await exists(join(dirname(dirname(real)), 'dist', 'server.js'));
    return { launcher: { path: real, source: candidate.source, built } };
  }
  return {
    launcher: null,
    note: sawArchived
      ? 'the MCP server ships inside this app’s asar archive, which a separate Node process cannot ' +
        'read. Install the packaged extension instead: mcp/dist-mcpb/sangam-<version>.mcpb, then set ' +
        'its connect_url to the address above.'
      : 'the MCP server files were not found next to this install (mcp/bin/sangam-mcp.js). In a ' +
        'checkout, build them with: pnpm -C mcp build',
  };
}

/**
 * How to run the launcher, given the runtime this host is already using.
 *
 * Under Electron `process.execPath` is the Electron binary, not Node — but
 * Electron runs as a plain Node process when `ELECTRON_RUN_AS_NODE=1` is set,
 * which is what makes this work on a machine with no Node installed at all
 * (the shipped case). Under the plain-node dev host `process.execPath` is Node
 * itself, so the same field is already correct and no extra variable is added.
 *
 * Either way the command is an ABSOLUTE path, never the bare word "node":
 * Claude Desktop launches its servers with its own environment, and whether
 * `node` is on that PATH is not something this app can promise.
 */
export function runtimeCommand(): { command: string; env: Record<string, string> } {
  const isElectron = process.versions['electron'] !== undefined;
  return {
    command: process.execPath,
    env: isElectron ? { ELECTRON_RUN_AS_NODE: '1' } : {},
  };
}

export function buildServerEntry(launcherPath: string, connectUrl: string): McpServerEntry {
  const runtime = runtimeCommand();
  return {
    command: runtime.command,
    args: [launcherPath],
    // SANGAM_CONNECT_URL is what selects LIVE mode: the spawned server proxies
    // onto this running app instead of opening a project of its own.
    env: { ...runtime.env, SANGAM_CONNECT_URL: connectUrl },
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readEntry(value: unknown): McpServerEntry | null {
  if (!isPlainObject(value)) return null;
  const command = typeof value['command'] === 'string' ? value['command'] : '';
  const args = Array.isArray(value['args']) ? value['args'].filter((a): a is string => typeof a === 'string') : [];
  const rawEnv = isPlainObject(value['env']) ? value['env'] : {};
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawEnv)) if (typeof v === 'string') env[k] = v;
  return { command, args, env };
}

/**
 * Read the config WITHOUT writing anything, and report what a write would do.
 * Only our own entry comes back; the other servers are counted, not disclosed.
 */
export async function readClaudeDesktopConfig(): Promise<ClaudeDesktopConfigReport> {
  const location = await locateClaudeDesktop();
  const base: ClaudeDesktopConfigReport = { ...location, otherServerCount: 0, existingEntry: null };
  if (location.configPath === null || !location.configFileExists) return base;
  let raw: string;
  try {
    raw = await readFile(location.configPath, 'utf8');
  } catch (err) {
    return { ...base, unreadableReason: `could not read the file: ${(err as Error).message}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      ...base,
      unreadableReason:
        `the file is not valid JSON (${(err as Error).message}). Sangam will not overwrite a config ` +
        'it cannot parse — fix it, or paste the entry in by hand.',
    };
  }
  if (!isPlainObject(parsed)) {
    return { ...base, unreadableReason: 'the file is valid JSON but not a JSON object, so there is nothing to merge into' };
  }
  const servers = parsed['mcpServers'];
  if (servers !== undefined && !isPlainObject(servers)) {
    return { ...base, unreadableReason: '"mcpServers" is present but is not an object — refusing to rewrite it' };
  }
  const map = isPlainObject(servers) ? servers : {};
  const keys = Object.keys(map);
  return {
    ...base,
    otherServerCount: keys.filter((k) => k !== MCP_SERVER_NAME).length,
    existingEntry: readEntry(map[MCP_SERVER_NAME]),
  };
}

export interface InstallResult {
  path: string;
  /** Timestamped copy of the file as it was, or null when there was no file. */
  backupPath: string | null;
  createdFile: boolean;
  replacedExisting: boolean;
  otherServersKept: number;
  serverName: string;
  entry: McpServerEntry;
}

function backupStamp(): string {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

/**
 * Merge our entry into Claude Desktop's config.
 *
 * `confirmPath` must equal the path we resolve, which is how "the UI showed
 * the user exactly this file" becomes something the host can check rather than
 * something the UI can claim.
 */
export async function installClaudeDesktopConfig(options: {
  confirmPath: string;
  entry: McpServerEntry;
}): Promise<InstallResult> {
  const location = await locateClaudeDesktop();
  if (location.configPath === null) {
    throw new ClaudeDesktopError(
      'mcp.client_not_found',
      location.note ?? 'no Claude Desktop configuration location is known for this operating system',
    );
  }
  if (resolve(options.confirmPath) !== resolve(location.configPath)) {
    throw new ClaudeDesktopError(
      'mcp.path_mismatch',
      `refusing to write: the confirmed path (${options.confirmPath}) is not the file this machine ` +
        `uses (${location.configPath}). Re-read the setup panel and try again.`,
    );
  }
  if (!location.configDirExists) {
    throw new ClaudeDesktopError(
      'mcp.client_not_found',
      `Claude Desktop's configuration folder does not exist at ${location.configDir}. If Claude ` +
        'Desktop is installed, open it once so it creates the folder, then click again. Sangam does ' +
        'not create it, because a folder we made would look like an installation that is not there.',
    );
  }

  // Read + validate BEFORE anything is written (register §2).
  let document: Record<string, unknown> = {};
  let hadFile = false;
  if (location.configFileExists) {
    const report = await readClaudeDesktopConfig();
    if (report.unreadableReason !== undefined) {
      throw new ClaudeDesktopError(
        'mcp.client_config_unreadable',
        `${location.configPath}: ${report.unreadableReason} Nothing was changed.`,
      );
    }
    const raw = await readFile(location.configPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      throw new ClaudeDesktopError('mcp.client_config_unreadable', `${location.configPath}: not a JSON object`);
    }
    document = parsed;
    hadFile = true;
  }

  const servers = isPlainObject(document['mcpServers']) ? { ...(document['mcpServers'] as Record<string, unknown>) } : {};
  const replacedExisting = Object.prototype.hasOwnProperty.call(servers, MCP_SERVER_NAME);
  const otherServersKept = Object.keys(servers).filter((k) => k !== MCP_SERVER_NAME).length;
  servers[MCP_SERVER_NAME] = options.entry;
  const next = { ...document, mcpServers: servers };

  // Back up the original, to a name that is never reused.
  let backupPath: string | null = null;
  if (hadFile) {
    const stamp = backupStamp();
    let candidate = join(location.configDir as string, `claude_desktop_config.sangam-backup-${stamp}.json`);
    for (let n = 2; await exists(candidate); n++) {
      candidate = join(location.configDir as string, `claude_desktop_config.sangam-backup-${stamp}-${n}.json`);
    }
    await copyFile(location.configPath, candidate);
    backupPath = candidate;
  } else {
    await mkdir(location.configDir as string, { recursive: true });
  }

  // Write beside the target and rename over it: a crash mid-write must never
  // leave Claude Desktop with half a config file.
  const temporary = `${location.configPath}.sangam-tmp`;
  await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  await rename(temporary, location.configPath);

  return {
    path: location.configPath,
    backupPath,
    createdFile: !hadFile,
    replacedExisting,
    otherServersKept,
    serverName: MCP_SERVER_NAME,
    entry: options.entry,
  };
}
