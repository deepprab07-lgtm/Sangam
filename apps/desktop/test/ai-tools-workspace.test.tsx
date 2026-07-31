// @vitest-environment jsdom
/**
 * AiToolsWorkspace render test: the real ./api.ts is mocked (same harness
 * pattern as ui-edit.test.tsx) — no engine, no network. Just enough to prove
 * the module rail renders and the Run button starts disabled until media is
 * selected.
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TimelineSummary } from '@sangam/engine';
import { ProjectProvider } from '../src/ui/store.tsx';
import { AiToolsWorkspace } from '../src/ui/panels/AiToolsWorkspace.tsx';

const harness = vi.hoisted(() => {
  const sent: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const state: { summary: unknown } = { summary: null };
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
      case 'get_summary':
        if (harness.state.summary === null) throw new ApiError('no_project', 'no active project');
        return harness.state.summary;
      case 'list_media':
        return {
          media: [
            { id: 'm1', path: '/footage/intro.mp4', kind: 'video', durationSeconds: 8, hasAudio: true },
            { id: 'm2', path: '/footage/beach.mp4', kind: 'video', durationSeconds: 6, hasAudio: true },
          ],
        };
      case 'estimate_ai_job':
        return { etaSeconds: 96, backend: 'ffmpeg-cpu', mode: (args['params'] as { mode: string }).mode };
      case 'run_ai_job':
        return { jobId: 'job_1' };
      default:
        return {};
    }
  };
  const invokeRaw = async (cmd: string, args: Record<string, unknown>): Promise<unknown> => invoke(cmd, args);
  return { ApiError, invoke, invokeRaw };
});

function makeSummary(): TimelineSummary {
  return {
    projectId: 'proj_test',
    name: 'AI Tools Test',
    settings: { width: 1080, height: 1920, fps: '30/1', sampleRate: 48000 },
    durationSeconds: 6,
    mediaCount: 2,
    tracks: [{ id: 'trk_v1', kind: 'video', name: 'V1', clipCount: 0, clips: [] }],
    captionTracks: [],
    animations: [],
    transitions: [],
  };
}

beforeEach(() => {
  harness.sent.length = 0;
  harness.state.summary = makeSummary();
});

afterEach(() => {
  cleanup();
});

async function renderWorkspace(): Promise<void> {
  render(
    <ProjectProvider>
      <AiToolsWorkspace />
    </ProjectProvider>,
  );
  await screen.findByText('Enhance');
}

describe('AiToolsWorkspace', () => {
  it('renders the module rail', async () => {
    await renderWorkspace();
    for (const label of ['Enhance', 'Voice', 'Reframe', 'Beats', 'Viral Clips', 'Silence']) {
      expect(screen.getByText(label)).toBeTruthy();
    }
  });

  it('Run is disabled until media is selected, then enables', async () => {
    await renderWorkspace();
    const run = screen.getByRole('button', { name: /run/i });
    expect(run.hasAttribute('disabled')).toBe(true);

    const select = await screen.findByLabelText('Media');
    // The options populate async from list_media — wait for them before
    // changing, or the change is a silent no-op on an empty select.
    await screen.findByRole('option', { name: /intro\.mp4/ });
    fireEvent.change(select, { target: { value: 'm1' } });

    await waitFor(() => expect(run.hasAttribute('disabled')).toBe(false));
  });

  it('switching modules changes the visible module body', async () => {
    await renderWorkspace();
    expect(screen.getByText(/Motion-compensated fps smoothing/i)).toBeTruthy();
    fireEvent.click(screen.getByText('Silence'));
    expect(screen.getByText(/Detect silences via ffmpeg silencedetect/i)).toBeTruthy();
  });

  it('shows an empty state with no project open', async () => {
    harness.state.summary = null;
    render(
      <ProjectProvider>
        <AiToolsWorkspace />
      </ProjectProvider>,
    );
    expect(await screen.findByText('No project open.')).toBeTruthy();
  });
});
