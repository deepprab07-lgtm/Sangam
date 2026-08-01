/**
 * What kind of shell is this window running in, and what can it therefore do?
 *
 * WHY THE HOST ANSWERS THIS AND NOT THE UI. The renderer could sniff
 * `window.sangam` and conclude "I am in Electron", and for a while nothing
 * would go wrong. The reason not to is the same one written out in
 * mcp-bridge.ts §5: the shell facts the UI needs are facts about the PROCESS,
 * and the process is the only thing that knows them for certain. There is
 * already one such fact — `uiTransport`, which decides whether the MCP switch
 * may close the loopback port — and it is declared by whoever owns the process
 * (electron/main.cjs, dev-server.ts's CLI), never guessed by the window. A
 * second, sniffed answer to "am I in Electron?" would be a second source of
 * truth for one question, and the two would eventually disagree.
 *
 * So the shell declares itself ONCE, into `HostState.shell`, and everything
 * downstream reads that declaration:
 *
 *   - `get_shell_info` hands it to the UI (can I offer a folder picker? where
 *     do new projects go? was a directory forced on us by the environment?)
 *   - `uiTransportFor()` derives the MCP bridge's `uiTransport` from the same
 *     field, so the two can never drift apart.
 *
 * A process that declares nothing — vitest driving the handler map, an
 * embedder we have not met — reports `kind: 'unknown'` and `canPickDirectory:
 * false`. That is the honest answer, and it degrades to the typed-path route
 * rather than to a button that does nothing.
 *
 * This file must stay runnable under `node --experimental-strip-types`: types
 * only, no enums (see the header of handlers.ts).
 */

import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import type { UiTransport } from './mcp-bridge.ts';

/**
 * 'electron' — the desktop app: an IPC bridge to the engine and a native
 *              folder picker (electron/main.cjs, `sangam:pick-directory`).
 * 'browser'  — `pnpm dev` against the HTTP dev host: no native dialogs at all,
 *              because a web page cannot be handed a filesystem path.
 * 'unknown'  — nobody declared. Tests, and anything embedding the handler map.
 */
export type ShellKind = 'electron' | 'browser' | 'unknown';

export interface ShellInfo {
  kind: ShellKind;
  /**
   * Is there a native folder chooser behind the preload bridge? Declared
   * rather than inferred from `kind`, because "Electron" and "Electron with
   * dialogs" are not the same claim and only the shell knows which it is.
   */
  canPickDirectory: boolean;
  /**
   * Where this machine keeps its projects — `Documents/Sangam` under Electron
   * (which can ask the OS), the home directory otherwise. Null when we cannot
   * work it out; the UI then asks for a path with no suggestion rather than
   * inventing a folder.
   */
  projectsDir: string | null;
  /**
   * A directory named by SANGAM_PROJECT_DIR, if one was. It is the override
   * that beats "reopen the last project": when the environment says which
   * project to open, the app must not quietly open a different one.
   */
  envProjectDir: string | null;
  /**
   * Why the environment's directory is not open, when it is not. The shell
   * has already tried to open AND create it by the time the window loads, so
   * this is a finished verdict, not a pending one.
   */
  envProjectError: string | null;
}

/** The shell as reported when nobody declared one. Honest, not empty. */
export function unknownShell(): ShellInfo {
  return {
    kind: 'unknown',
    canPickDirectory: false,
    projectsDir: null,
    envProjectDir: null,
    envProjectError: null,
  };
}

/**
 * The transport half of the same declaration (see the file header). Electron's
 * window reaches the engine over IPC, so its loopback HTTP server is purely
 * for MCP clients and is safe to close; the browser dev host serves the UI
 * through that very server, so it is not.
 */
export function uiTransportFor(kind: ShellKind): UiTransport {
  return kind === 'electron' ? 'ipc' : 'http';
}

/** `<home>/Sangam` — the fallback when the shell cannot ask the OS. */
export function defaultProjectsDir(): string {
  return join(homedir(), 'Sangam');
}

/**
 * What a directory holds, from the outside.
 *
 * 'ok'            a readable project.sangam is there
 * 'missing'       the folder itself is gone (a moved or deleted project)
 * 'not_a_project' the folder is there but holds no project.sangam
 * 'unreadable'    it exists and we could not read it — permissions, or a
 *                 project.sangam that is not JSON at all
 *
 * Deliberately does NOT validate the document: this answers "is there
 * something to open here", and a project that needs migrating on load is
 * still something to open. The name is lifted from the file's own `name`
 * field when it parses, so a recents list can show what the user called it
 * rather than a folder name they may have chosen carelessly.
 */
export interface ProjectDirProbe {
  directory: string;
  state: 'ok' | 'missing' | 'not_a_project' | 'unreadable';
  name: string | null;
  /** project.sangam's last-modified time, ISO 8601. Null when there is none. */
  modified: string | null;
  /** Present only when something went wrong, and says what. */
  message?: string;
}

export async function probeProjectDir(directory: string): Promise<ProjectDirProbe> {
  const dir = resolve(directory);
  const file = join(dir, 'project.sangam');
  let modified: string | null = null;
  try {
    const info = await stat(file);
    modified = info.mtime.toISOString();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      // Distinguish "the folder moved" from "the folder is there but empty":
      // the first is a dead recents entry, the second is a mistake the user
      // can still act on ("that is not a Sangam project folder").
      try {
        await stat(dir);
        return { directory: dir, state: 'not_a_project', name: null, modified: null };
      } catch {
        return { directory: dir, state: 'missing', name: null, modified: null };
      }
    }
    return {
      directory: dir,
      state: 'unreadable',
      name: null,
      modified: null,
      message: err instanceof Error ? err.message : String(err),
    };
  }
  try {
    const raw = await readFile(file, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    const name =
      typeof parsed === 'object' && parsed !== null && typeof (parsed as { name?: unknown }).name === 'string'
        ? (parsed as { name: string }).name
        : null;
    return { directory: dir, state: 'ok', name: name ?? basename(dir), modified };
  } catch (err) {
    return {
      directory: dir,
      state: 'unreadable',
      name: null,
      modified,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * A directory for a NEW project that is not already taken: `<projects>/<base>`,
 * then `<base> 2`, `<base> 3`… Suggested, never imposed — the UI puts it in an
 * editable field and the folder picker starts one level up from it.
 *
 * Uniquifying matters because `ProjectSession.create` refuses to write into a
 * folder that already holds a project.sangam (it will not overwrite someone's
 * work), so a fixed suggestion would fail on the second project a user makes.
 */
export async function suggestProjectDir(projectsDir: string, base = 'Sangam Project'): Promise<string> {
  for (let n = 1; n <= 999; n++) {
    const candidate = join(projectsDir, n === 1 ? base : `${base} ${n}`);
    const probe = await probeProjectDir(candidate);
    if (probe.state === 'missing') return candidate;
    // A folder with nothing in it is fine to use; one that already holds a
    // project is not, and neither is one we could not read.
    if (probe.state === 'not_a_project') return candidate;
  }
  return join(projectsDir, base);
}
