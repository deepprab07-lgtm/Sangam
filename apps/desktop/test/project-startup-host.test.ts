// @vitest-environment node
/**
 * The host half of "how does anyone get into a project".
 *
 * Two commands, and one rule that is easy to lose: the SHELL declares what it
 * is (src/host/shell.ts) and the window reads that declaration — it never
 * sniffs for `window.sangam`. So the tests here are mostly about what a host
 * says when nobody declared anything, and about `probe_project_dirs` telling
 * the four kinds of "not a project" apart, because a recents list that cannot
 * distinguish "moved" from "corrupt" cannot say anything useful to the person
 * looking at it.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHandlers, dispatchCommand, type CommandHandlers, type HostState } from '../src/host/handlers.ts';
import { probeProjectDir, suggestProjectDir, uiTransportFor, unknownShell } from '../src/host/shell.ts';
import { isCommandError, type CommandMap, type CommandName } from '../src/shared/commands.ts';

let workDir: string;
let state: HostState;
let handlers: CommandHandlers;

async function call<C extends CommandName>(
  cmd: C,
  args: CommandMap[C]['args'],
): Promise<CommandMap[C]['result']> {
  const res = await dispatchCommand(handlers, cmd, args);
  if (isCommandError(res)) throw new Error(`${cmd} failed: ${res.error.code}: ${res.error.message}`);
  return res as CommandMap[C]['result'];
}

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'sangam-startup-test-'));
  state = { session: null };
  handlers = createHandlers(state);
});

afterAll(async () => {
  if (workDir) await rm(workDir, { recursive: true, force: true });
});

describe('get_shell_info', () => {
  it('answers "unknown" rather than guessing when nobody declared a shell', async () => {
    // vitest is exactly such a process. The honest answer degrades to the
    // typed-path route; a guess would offer a folder picker that is not there.
    const info = await call('get_shell_info', {});
    expect(info.kind).toBe('unknown');
    expect(info.canPickDirectory).toBe(false);
    expect(info.projectsDir).toBeNull();
    expect(info.suggestedProjectDir).toBeNull();
    expect(info.envProjectDir).toBeNull();
    expect(info.project).toBeNull();
  });

  it('reports the shell declaration, and suggests a free folder inside it', async () => {
    const projects = join(workDir, 'Projects');
    await mkdir(projects, { recursive: true });
    state.shell = {
      kind: 'electron',
      canPickDirectory: true,
      projectsDir: projects,
      envProjectDir: null,
      envProjectError: null,
    };

    const first = await call('get_shell_info', {});
    expect(first.kind).toBe('electron');
    expect(first.canPickDirectory).toBe(true);
    expect(first.suggestedProjectDir).toBe(join(projects, 'Sangam Project'));

    // Once that folder holds a project the suggestion moves on — otherwise the
    // second project a user makes would fail, because create_project refuses
    // to write over an existing project.sangam.
    await mkdir(first.suggestedProjectDir!, { recursive: true });
    await writeFile(join(first.suggestedProjectDir!, 'project.sangam'), '{"name":"Taken"}');
    const second = await call('get_shell_info', {});
    expect(second.suggestedProjectDir).toBe(join(projects, 'Sangam Project 2'));
  });

  it('carries the reason SANGAM_PROJECT_DIR did not open, so the window can say it', async () => {
    state.shell = {
      ...unknownShell(),
      kind: 'electron',
      envProjectDir: '/nope',
      envProjectError: 'could not open SANGAM_PROJECT_DIR (/nope): ENOENT',
    };
    const info = await call('get_shell_info', {});
    expect(info.envProjectDir).toBe('/nope');
    expect(info.envProjectError).toContain('ENOENT');
  });

  it('derives the MCP switch transport from the same declaration', () => {
    // One fact, two readers. If these ever disagreed, the switch's safety rule
    // and the picker's availability would be answering different questions.
    expect(uiTransportFor('electron')).toBe('ipc');
    expect(uiTransportFor('browser')).toBe('http');
    expect(uiTransportFor('unknown')).toBe('http');
  });
});

describe('probe_project_dirs', () => {
  it('tells the four states apart', async () => {
    const ok = join(workDir, 'ok');
    const empty = join(workDir, 'empty');
    const broken = join(workDir, 'broken');
    await mkdir(ok, { recursive: true });
    await mkdir(empty, { recursive: true });
    await mkdir(broken, { recursive: true });
    await writeFile(join(ok, 'project.sangam'), JSON.stringify({ name: 'Wedding Reel' }));
    await writeFile(join(broken, 'project.sangam'), 'not json at all');

    const res = await call('probe_project_dirs', {
      directories: [ok, empty, broken, join(workDir, 'gone')],
    });
    // Answers come back in the order asked — the UI matches them up by index.
    expect(res.projects.map((p) => p.state)).toEqual(['ok', 'not_a_project', 'unreadable', 'missing']);
    // The project's OWN name, not the folder's: a recents list should show
    // what the user called the project.
    expect(res.projects[0]!.name).toBe('Wedding Reel');
    expect(res.projects[0]!.modified).toMatch(/^\d{4}-/);
    // 'unreadable' must carry the reason — this is the difference between a
    // row a user can act on and a row that just says "no".
    expect(res.projects[2]!.message).toBeTruthy();
    expect(res.projects[3]!.state).toBe('missing');
  });

  it('falls back to the folder name when project.sangam has none', async () => {
    const dir = join(workDir, 'unnamed');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'project.sangam'), '{}');
    const probe = await probeProjectDir(dir);
    expect(probe.state).toBe('ok');
    expect(probe.name).toBe('unnamed');
  });

  it('refuses a list long enough to be a bug, and says the number', async () => {
    const res = await dispatchCommand(handlers, 'probe_project_dirs', {
      directories: Array.from({ length: 51 }, (_, i) => join(workDir, `d${i}`)),
    });
    expect(isCommandError(res)).toBe(true);
    if (isCommandError(res)) {
      expect(res.error.code).toBe('bad_args');
      expect(res.error.message).toContain('51');
    }
  });

  it('accepts an empty list', async () => {
    const res = await call('probe_project_dirs', { directories: [] });
    expect(res.projects).toEqual([]);
  });
});

describe('suggestProjectDir', () => {
  it('uses an existing empty folder rather than skipping past it', async () => {
    // An empty folder is a perfectly good home for a new project; only one
    // that already holds a project.sangam is off limits.
    const projects = join(workDir, 'Suggest');
    await mkdir(join(projects, 'Sangam Project'), { recursive: true });
    expect(await suggestProjectDir(projects)).toBe(join(projects, 'Sangam Project'));
  });
});
