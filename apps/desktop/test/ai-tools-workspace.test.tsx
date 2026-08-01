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
  const state: { summary: unknown; ttsEstimate: unknown } = { summary: null, ttsEstimate: null };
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
        if (args['kind'] === 'tts') {
          return (
            harness.state.ttsEstimate ?? {
              etaSeconds: 3,
              backend: 'kokoro',
              mode: 'hi_female',
              speech: true,
              words: 2,
              audioSeconds: 0.9,
            }
          );
        }
        return { etaSeconds: 96, backend: 'ffmpeg-cpu', mode: (args['params'] as { mode: string }).mode };
      case 'run_ai_job':
        return { jobId: `job_${String(args['kind'])}` };
      case 'get_job_status':
        // The Fillers job settles on the first poll with three hits: two
        // ordinary fillers and one stutter, all inside the m1 clip.
        return {
          state: 'done',
          progress: 1,
          kind: 'fillers',
          result: {
            words: 40,
            autoTranscribed: true,
            removedSeconds: 1.1,
            fillers: [
              { index: 3, text: 'matlab', reason: 'filler', start: 1.2, dur: 0.4 },
              { index: 9, text: 'umm', reason: 'filler', start: 3.4, dur: 0.3 },
              { index: 14, text: 'toh', reason: 'stutter', start: 5.1, dur: 0.4 },
            ],
            ranges: [],
          },
        };
      case 'apply_edits':
        return { ok: true, results: [{ op: 'trim_clip', created: [], warnings: [] }] };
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
    durationSeconds: 8,
    mediaCount: 2,
    tracks: [
      {
        id: 'trk_v1',
        kind: 'video',
        name: 'V1',
        clipCount: 1,
        clips: [
          {
            id: 'c_1',
            media: 'm1',
            startSeconds: 0,
            durationSeconds: 8,
            inSeconds: 0,
            speed: '1/1',
            hasCrop: false,
            fxCount: 0,
          },
        ],
      },
    ],
    captionTracks: [],
    animations: [],
    transitions: [],
  };
}

beforeEach(() => {
  harness.sent.length = 0;
  harness.state.summary = makeSummary();
  harness.state.ttsEstimate = null;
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

  it('the Voiceover module needs no media selector and estimates from the script', async () => {
    await renderWorkspace();
    fireEvent.click(screen.getByText('Voiceover'));
    // A voiceover is written, not processed: there is nothing to select.
    expect(screen.queryByLabelText('Media')).toBeNull();

    const generate = screen.getByRole('button', { name: /generate/i });
    expect(generate.hasAttribute('disabled')).toBe(true);

    fireEvent.change(screen.getByLabelText('Script'), { target: { value: 'namaste doston' } });
    await waitFor(() => expect(generate.hasAttribute('disabled')).toBe(false));
    await waitFor(() =>
      expect(harness.sent.some((s) => s.cmd === 'estimate_ai_job' && s.args['kind'] === 'tts')).toBe(true),
    );
    // The estimate must be asked WITHOUT a mediaId — the wire contract for
    // sourceless jobs.
    const est = harness.sent.find((s) => s.cmd === 'estimate_ai_job' && s.args['kind'] === 'tts')!;
    expect(est.args['mediaId']).toBeUndefined();
  });

  it('the Voiceover module refuses to call tone bursts speech', async () => {
    harness.state.ttsEstimate = { etaSeconds: 2, backend: 'mock', mode: 'hi_female', speech: false, words: 2, note: 'kokoro unavailable' };
    await renderWorkspace();
    fireEvent.click(screen.getByText('Voiceover'));
    fireEvent.change(screen.getByLabelText('Script'), { target: { value: 'namaste doston' } });
    expect(await screen.findByText(/TONE BURSTS, not a voice/i)).toBeTruthy();
  });

  it('the Fillers module lists every hit and cuts nothing until asked', async () => {
    await renderWorkspace();
    fireEvent.click(screen.getByText('Fillers'));
    expect(screen.getByText(/Hinglish-aware filler and stutter detection/i)).toBeTruthy();

    const select = await screen.findByLabelText('Media');
    await screen.findByRole('option', { name: /intro\.mp4/ });
    fireEvent.change(select, { target: { value: 'm1' } });
    fireEvent.click(screen.getByRole('button', { name: /find fillers/i }));

    // The hits are listed, with their reason, before anything is applied.
    expect(await screen.findByText('matlab')).toBeTruthy();
    expect(await screen.findByText('umm')).toBeTruthy();
    expect(screen.getAllByText('filler').length).toBeGreaterThan(0);
    expect(screen.getByText('stutter')).toBeTruthy();
    expect(harness.sent.some((s) => s.cmd === 'apply_edits')).toBe(false);

    // Applying is ONE transactional batch through the ordinary command API.
    fireEvent.click(await screen.findByRole('button', { name: /^Remove \d+ cut/i }));
    await waitFor(() => expect(harness.sent.some((s) => s.cmd === 'apply_edits')).toBe(true));
    const batches = harness.sent.filter((s) => s.cmd === 'apply_edits');
    expect(batches).toHaveLength(1);
    expect((batches[0]!.args['ops'] as unknown[]).length).toBeGreaterThan(0);
  });
});
