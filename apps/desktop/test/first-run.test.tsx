// @vitest-environment jsdom
/**
 * The way into a project (src/ui/panels/FirstRun.tsx) and the boot sequence
 * behind it (src/ui/hooks/useStartup.ts).
 *
 * The bug being pinned here is not a rendering bug. The app shipped an
 * installer whose only door was an environment variable, behind a banner that
 * told the user to run a build tool — so what these tests hold in place is
 * that there IS a door, that it goes through the command API like everything
 * else, and that the three honesty rules survive:
 *
 *   - the folder picker is offered only when the HOST says one exists, and the
 *     browser is told WHY there is none instead of being shown a dead button;
 *   - a recent whose folder has gone is marked and unclickable, and when the
 *     check itself could not run the panel says so rather than implying the
 *     list is fine;
 *   - SANGAM_PROJECT_DIR beats "reopen the last project", even when the
 *     environment's directory failed to open.
 */

import { StrictMode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FirstRun } from '../src/ui/panels/FirstRun.tsx';
import { UNKNOWN_SHELL, resetShellInfoCache, type ShellInfo } from '../src/ui/shell.ts';
import { useStartup, resetStartupForTests } from '../src/ui/hooks/useStartup.ts';
import {
  MAX_RECENT_PROJECTS,
  forgetProject,
  getRecentProjects,
  lastProject,
  rememberProject,
} from '../src/ui/prefs.ts';

const harness = vi.hoisted(() => {
  const sent: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const state: {
    shell: Record<string, unknown>;
    probes: Record<string, { state: string; name: string | null }>;
    probeThrows: boolean;
    openThrows: string | null;
    pollProject: string | null;
  } = { shell: {}, probes: {}, probeThrows: false, openThrows: null, pollProject: null };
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
      case 'poll_state':
        return { seq: 0, visionSeq: 0, project: harness.state.pollProject };
      case 'get_shell_info':
        return harness.state.shell;
      case 'probe_project_dirs': {
        if (harness.state.probeThrows) throw new ApiError('engine_error', 'disk went away');
        const dirs = args['directories'] as string[];
        return {
          projects: dirs.map((d) => ({
            directory: d,
            state: harness.state.probes[d]?.state ?? 'missing',
            name: harness.state.probes[d]?.name ?? null,
            modified: null,
          })),
        };
      }
      case 'open_project': {
        if (harness.state.openThrows !== null) {
          throw new ApiError('engine_error', harness.state.openThrows);
        }
        return { projectId: 'proj_x', directory: args['directory'] as string };
      }
      case 'create_project':
        return { projectId: 'proj_new', directory: args['directory'] as string };
      default:
        return {};
    }
  };
  return { invoke, invokeRaw: invoke, ApiError };
});

/** The native picker lives on the preload bridge, never on the command API. */
function installPicker(directory: string | null, error?: string): void {
  (globalThis as { sangam?: unknown }).sangam = {
    invoke: async () => ({}),
    pickDirectory: async () => ({
      canceled: directory === null && error === undefined,
      directory,
      ...(error !== undefined ? { error } : {}),
    }),
  };
}

const ELECTRON: ShellInfo = {
  ...UNKNOWN_SHELL,
  kind: 'electron',
  canPickDirectory: true,
  projectsDir: '/home/me/Documents/Sangam',
  suggestedProjectDir: '/home/me/Documents/Sangam/Sangam Project',
};

const BROWSER: ShellInfo = {
  ...UNKNOWN_SHELL,
  kind: 'browser',
  projectsDir: '/home/me/Sangam',
  suggestedProjectDir: '/home/me/Sangam/Sangam Project',
};

beforeEach(() => {
  harness.sent.length = 0;
  harness.state.shell = { ...UNKNOWN_SHELL };
  harness.state.probes = {};
  harness.state.probeThrows = false;
  harness.state.openThrows = null;
  harness.state.pollProject = null;
  localStorage.clear();
  resetShellInfoCache();
  resetStartupForTests();
  delete (globalThis as { sangam?: unknown }).sangam;
});

afterEach(cleanup);

describe('recent projects (prefs)', () => {
  it('keeps the newest first, de-duplicates by path, and caps the list', () => {
    for (let i = 0; i < MAX_RECENT_PROJECTS + 3; i++) {
      rememberProject({ directory: `/p/${i}`, name: `P${i}` });
    }
    const list = getRecentProjects();
    expect(list).toHaveLength(MAX_RECENT_PROJECTS);
    expect(list[0]!.directory).toBe(`/p/${MAX_RECENT_PROJECTS + 2}`);

    rememberProject({ directory: '/p/10/', name: 'again' });
    // A trailing separator is the same folder — the only normalization done
    // here, because the host is what resolves paths and we must not disagree.
    expect(getRecentProjects().filter((r) => r.directory.startsWith('/p/10')).length).toBe(1);
    expect(lastProject()!.name).toBe('again');
  });

  it('survives a corrupt stored value instead of taking the app with it', () => {
    localStorage.setItem('sangam.recentProjects.v1', '{not json');
    expect(getRecentProjects()).toEqual([]);
    localStorage.setItem('sangam.recentProjects.v1', '[3, null, {"name":"x"}]');
    expect(getRecentProjects()).toEqual([]);
  });

  it('forgets one entry and leaves the rest', () => {
    rememberProject({ directory: '/a', name: 'A' });
    rememberProject({ directory: '/b', name: 'B' });
    forgetProject('/a');
    expect(getRecentProjects().map((r) => r.directory)).toEqual(['/b']);
  });
});

describe('first-run panel', () => {
  it('offers a native chooser only when the host says there is one', async () => {
    installPicker('/chosen');
    render(<FirstRun shell={ELECTRON} onOpened={() => {}} />);
    expect(screen.getByText('Open project…')).toBeTruthy();

    cleanup();
    // Same window, same `window.sangam` — the browser branch is the HOST's
    // answer, not a failed sniff.
    render(<FirstRun shell={BROWSER} onOpened={() => {}} />);
    expect(screen.queryByText('Open project…')).toBeNull();
    expect(screen.getByText('Open by path…')).toBeTruthy();
    expect(screen.getByText(/browser cannot be handed a folder/)).toBeTruthy();
  });

  it('opens an existing project by typed path where there is no chooser', async () => {
    const opened = vi.fn();
    render(<FirstRun shell={BROWSER} onOpened={opened} />);
    fireEvent.click(screen.getByText('Open by path…'));
    fireEvent.change(screen.getByLabelText('Folder'), { target: { value: '/tmp/Existing' } });
    fireEvent.click(screen.getByText('Open', { selector: 'button' }));
    await waitFor(() => expect(opened).toHaveBeenCalled());
    expect(harness.sent.find((s) => s.cmd === 'open_project')!.args['directory']).toBe('/tmp/Existing');
    // …and it joins the recents, so the next launch reopens it.
    expect(getRecentProjects()[0]!.directory).toBe('/tmp/Existing');
  });

  it('creates a project through create_project with the preset that was chosen', async () => {
    const opened = vi.fn();
    render(<FirstRun shell={BROWSER} onOpened={opened} />);
    fireEvent.click(screen.getByText('New project…'));

    // The suggestion is pre-filled and the name follows the folder.
    const dir = screen.getByLabelText('Folder') as HTMLInputElement;
    expect(dir.value).toBe('/home/me/Sangam/Sangam Project');
    fireEvent.change(dir, { target: { value: '/tmp/My Reel' } });
    expect((screen.getByLabelText('Project name') as HTMLInputElement).value).toBe('My Reel');

    fireEvent.click(screen.getByText('Create project'));
    await waitFor(() => expect(opened).toHaveBeenCalled());
    const create = harness.sent.find((s) => s.cmd === 'create_project')!;
    // The wedge default names the format: 1080x1920, and passing width/height
    // is what sets Sequence.autoConform = false.
    expect(create.args).toEqual({ directory: '/tmp/My Reel', name: 'My Reel', width: 1080, height: 1920, fps: 30 });
    expect(getRecentProjects()[0]!.directory).toBe('/tmp/My Reel');
  });

  it('sends NO frame size for "match my first clip", which is what leaves autoConform on', async () => {
    render(<FirstRun shell={BROWSER} onOpened={() => {}} />);
    fireEvent.click(screen.getByText('New project…'));
    fireEvent.change(screen.getByLabelText('Folder'), { target: { value: '/tmp/Auto' } });
    fireEvent.click(screen.getByText('Match my first clip'));
    fireEvent.click(screen.getByText('Create project'));
    await waitFor(() => expect(harness.sent.some((s) => s.cmd === 'create_project')).toBe(true));
    const create = harness.sent.find((s) => s.cmd === 'create_project')!;
    expect(create.args).toEqual({ directory: '/tmp/Auto', name: 'Auto', fps: 30 });
    expect(create.args['width']).toBeUndefined();
  });

  it('offers to OPEN a folder that already holds a project instead of failing at it', async () => {
    harness.state.probes['/tmp/Taken'] = { state: 'ok', name: 'Taken' };
    const opened = vi.fn();
    render(<FirstRun shell={BROWSER} onOpened={opened} />);
    fireEvent.click(screen.getByText('New project…'));
    fireEvent.change(screen.getByLabelText('Folder'), { target: { value: '/tmp/Taken' } });
    fireEvent.click(screen.getByText('Create project'));

    await waitFor(() => expect(screen.getByText(/already a project in that folder/)).toBeTruthy());
    expect(harness.sent.some((s) => s.cmd === 'create_project')).toBe(false);
    fireEvent.click(screen.getByText('Open it instead'));
    await waitFor(() => expect(opened).toHaveBeenCalled());
    expect(harness.sent.find((s) => s.cmd === 'open_project')!.args['directory']).toBe('/tmp/Taken');
  });

  it('marks a recent whose folder is gone, and refuses to open it', async () => {
    rememberProject({ directory: '/gone', name: 'Gone' });
    rememberProject({ directory: '/here', name: 'Here' });
    harness.state.probes['/here'] = { state: 'ok', name: 'Here, renamed' };
    harness.state.probes['/gone'] = { state: 'missing', name: null };

    render(<FirstRun shell={ELECTRON} onOpened={() => {}} />);
    await waitFor(() => expect(screen.getByText('folder not found')).toBeTruthy());
    // The project's own name wins over the one we cached — a project renamed
    // inside Sangam should not read by its old label here.
    expect(screen.getByText('Here, renamed')).toBeTruthy();

    const dead = screen.getByText('Gone').closest('button') as HTMLButtonElement;
    expect(dead.disabled).toBe(true);
    // …but it can still be removed, which is the only thing left to do with it.
    fireEvent.click(screen.getByLabelText('Remove Gone from this list'));
    await waitFor(() => expect(screen.queryByText('Gone')).toBeNull());
    expect(getRecentProjects().map((r) => r.directory)).toEqual(['/here']);
  });

  it('says the check could not run rather than implying every folder is fine', async () => {
    rememberProject({ directory: '/somewhere', name: 'Somewhere' });
    harness.state.probeThrows = true;
    render(<FirstRun shell={ELECTRON} onOpened={() => {}} />);
    await waitFor(() => expect(screen.getByText(/could not be checked/)).toBeTruthy());
    // Still listed, still clickable: an unverified entry is not a dead one.
    expect((screen.getByText('Somewhere').closest('button') as HTMLButtonElement).disabled).toBe(false);
  });

  it('reports a picker that could not open, instead of reading as Cancel', async () => {
    installPicker(null, 'no display available');
    render(<FirstRun shell={ELECTRON} onOpened={() => {}} />);
    fireEvent.click(screen.getByText('Open project…'));
    await waitFor(() => expect(screen.getByText('no display available')).toBeTruthy());
  });

  it('doubles as the project switcher, with a way out — and only then', async () => {
    // Reopening the last project at boot means that WITHOUT a way back to this
    // panel, the first project someone makes is the only one they can ever
    // reach. So Settings can open it over a live project; with a project open
    // it gets a close button, and with none it must not (there is nothing
    // behind it, and a dialog that vanishes leaving a dead editor is worse).
    const closed = vi.fn();
    render(<FirstRun shell={BROWSER} onOpened={() => {}} onClose={closed} />);
    expect(screen.getByLabelText('Close')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(closed).toHaveBeenCalled();

    cleanup();
    render(<FirstRun shell={BROWSER} onOpened={() => {}} />);
    expect(screen.queryByLabelText('Close')).toBeNull();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByText('New project…')).toBeTruthy();
  });

  it('closes itself once the switch has actually happened', async () => {
    const closed = vi.fn();
    render(<FirstRun shell={BROWSER} onOpened={() => {}} onClose={closed} />);
    fireEvent.click(screen.getByText('Open by path…'));
    fireEvent.change(screen.getByLabelText('Folder'), { target: { value: '/tmp/Other' } });
    fireEvent.click(screen.getByText('Open', { selector: 'button' }));
    await waitFor(() => expect(closed).toHaveBeenCalled());
  });

  it('surfaces the environment directory that failed, verbatim', () => {
    render(
      <FirstRun
        shell={{ ...ELECTRON, envProjectDir: '/nope', envProjectError: 'ENOENT: no such folder' }}
        onOpened={() => {}}
      />,
    );
    expect(screen.getByText(/ENOENT: no such folder/)).toBeTruthy();
  });
});

/** Drives the boot sequence the way App does, and shows what it decided. */
function StartupProbe({ onOpened }: { onOpened: () => void }) {
  const s = useStartup(onOpened);
  return (
    <div>
      <span data-testid="settled">{String(s.settled)}</span>
      <span data-testid="reopen">{s.reopenDirectory ?? ''}</span>
      <span data-testid="error">{s.reopenError ?? ''}</span>
    </div>
  );
}

describe('boot sequence', () => {
  it('reopens the most recent project', async () => {
    rememberProject({ directory: '/old', name: 'Old' });
    rememberProject({ directory: '/recent', name: 'Recent' });
    const refresh = vi.fn();
    render(<StartupProbe onOpened={refresh} />);
    await waitFor(() => expect(screen.getByTestId('settled').textContent).toBe('true'));
    expect(harness.sent.find((s) => s.cmd === 'open_project')!.args['directory']).toBe('/recent');
    expect(refresh).toHaveBeenCalled();
  });

  it('does nothing when a project is already open — SANGAM_PROJECT_DIR has already won', async () => {
    rememberProject({ directory: '/recent', name: 'Recent' });
    harness.state.pollProject = '/from/env';
    render(<StartupProbe onOpened={() => {}} />);
    await waitFor(() => expect(screen.getByTestId('settled').textContent).toBe('true'));
    expect(harness.sent.some((s) => s.cmd === 'open_project')).toBe(false);
  });

  it('does NOT substitute a different project when the environment named one and it failed', async () => {
    // The worst possible resolution of that conflict would be to quietly open
    // something else; the panel says what happened instead.
    rememberProject({ directory: '/recent', name: 'Recent' });
    harness.state.shell = { ...UNKNOWN_SHELL, envProjectDir: '/nope', envProjectError: 'ENOENT' };
    render(<StartupProbe onOpened={() => {}} />);
    await waitFor(() => expect(screen.getByTestId('settled').textContent).toBe('true'));
    expect(harness.sent.some((s) => s.cmd === 'open_project')).toBe(false);
  });

  it('degrades to the panel with a reason when the last project has moved', async () => {
    rememberProject({ directory: '/moved', name: 'Moved' });
    harness.state.openThrows = 'ENOENT: /moved/project.sangam';
    render(<StartupProbe onOpened={() => {}} />);
    await waitFor(() => expect(screen.getByTestId('settled').textContent).toBe('true'));
    expect(screen.getByTestId('reopen').textContent).toBe('/moved');
    expect(screen.getByTestId('error').textContent).toContain('ENOENT');
  });

  it('survives StrictMode: runs once, and does not lose the result', async () => {
    // src/ui/main.tsx renders under StrictMode, which mounts every effect,
    // tears it down and mounts it again. The first version of this hook used
    // a module flag plus a `cancelled` guard: the teardown discarded the
    // result and the second mount declined to recompute it, so the panel came
    // up with no mention of the project it had just failed to reopen. Found by
    // photographing the browser, not by a test — hence this one.
    rememberProject({ directory: '/moved', name: 'Moved' });
    harness.state.openThrows = 'ENOENT: /moved/project.sangam';
    render(
      <StrictMode>
        <StartupProbe onOpened={() => {}} />
      </StrictMode>,
    );
    await waitFor(() => expect(screen.getByTestId('settled').textContent).toBe('true'));
    expect(screen.getByTestId('error').textContent).toContain('ENOENT');
    expect(harness.sent.filter((s) => s.cmd === 'open_project')).toHaveLength(1);
  });
});
