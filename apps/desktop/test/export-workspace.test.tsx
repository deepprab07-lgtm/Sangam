// @vitest-environment jsdom
/**
 * ExportWorkspace render + flow test (same mocked-api harness pattern as
 * ai-tools-workspace.test.tsx) plus a small unit test of useWaveform's
 * module-level caching. No engine, no network.
 */

import { cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TimelineSummary } from '@sangam/engine';
import { ProjectProvider } from '../src/ui/store.tsx';
import { ExportWorkspace } from '../src/ui/panels/ExportWorkspace.tsx';
import { useWaveform } from '../src/ui/hooks/useWaveform.ts';

const harness = vi.hoisted(() => {
  const sent: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const state: {
    summary: unknown;
    startExportError: string | null;
    jobResponses: Array<Record<string, unknown>>;
    waveformError: string | null;
  } = { summary: null, startExportError: null, jobResponses: [], waveformError: null };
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
      case 'poll_state':
        return { seq: 0, visionSeq: 0, project: 'test' };
      case 'start_export':
        if (harness.state.startExportError !== null) {
          throw new ApiError('engine_error', harness.state.startExportError);
        }
        return { jobId: 'job_export_1' };
      case 'read_preview_file':
        return { base64: '', mimeType: 'video/mp4' };
      case 'get_waveform':
        if (harness.state.waveformError !== null) {
          throw new ApiError('no_audio', harness.state.waveformError);
        }
        return { pngBase64: 'AAA', widthPx: 1024, heightPx: 48 };
      default:
        return {};
    }
  };
  const invokeRaw = async (cmd: string, args: Record<string, unknown>): Promise<unknown> => {
    if (cmd === 'get_job_status') {
      harness.sent.push({ cmd, args });
      const next = harness.state.jobResponses.shift();
      return next ?? { state: 'queued', progress: 0 };
    }
    return invoke(cmd, args);
  };
  return { ApiError, invoke, invokeRaw };
});

function makeSummary(overrides: Partial<TimelineSummary> = {}): TimelineSummary {
  return {
    projectId: 'proj_test',
    name: 'Export Test',
    settings: { width: 1920, height: 1080, fps: '30/1', sampleRate: 48000 },
    durationSeconds: 12,
    mediaCount: 1,
    tracks: [
      {
        id: 'trk_v1',
        kind: 'video',
        name: 'V1',
        clipCount: 1,
        clips: [
          {
            id: 'c1',
            media: 'm1',
            startSeconds: 0,
            durationSeconds: 12,
            inSeconds: 0,
            speed: '1/1',
            hasCrop: false,
            fxCount: 0,
          },
        ],
      },
    ],
    captionTracks: [{ id: 'cap1', style: 'karaoke', lang: 'hi-en', wordCount: 20, firstWords: 'hello' }],
    transitions: [],
    ...overrides,
  };
}

beforeEach(() => {
  harness.sent.length = 0;
  harness.state.summary = makeSummary();
  harness.state.startExportError = null;
  harness.state.jobResponses = [];
  harness.state.waveformError = null;
});

afterEach(() => {
  cleanup();
});

async function renderWorkspace(): Promise<void> {
  render(
    <ProjectProvider>
      <ExportWorkspace />
    </ProjectProvider>,
  );
  await screen.findByText('Match sequence');
}

describe('ExportWorkspace', () => {
  it('renders preset cards and export options', async () => {
    await renderWorkspace();
    for (const label of ['Reels / Shorts 9:16', 'Square 1:1', 'Landscape 16:9', 'Match sequence']) {
      expect(screen.getByText(label)).toBeTruthy();
    }
    expect(screen.getByText('Burn captions')).toBeTruthy();
    expect(screen.getByText('Write SRT sidecar')).toBeTruthy();
    expect(screen.getByText('Overwrite if exists')).toBeTruthy();
    expect((screen.getByDisplayValue('export.mp4') as HTMLInputElement).value).toBe('export.mp4');
  });

  it('disables Export with an empty timeline', async () => {
    harness.state.summary = makeSummary({ durationSeconds: 0, tracks: [], captionTracks: [] });
    render(
      <ProjectProvider>
        <ExportWorkspace />
      </ProjectProvider>,
    );
    const button = await screen.findByRole('button', { name: /export/i });
    expect(button.hasAttribute('disabled')).toBe(true);
    expect(screen.getByText(/timeline is empty/i)).toBeTruthy();
  });

  it('shows an empty state with no project open', async () => {
    harness.state.summary = null;
    render(
      <ProjectProvider>
        <ExportWorkspace />
      </ProjectProvider>,
    );
    expect(await screen.findByText('No project open.')).toBeTruthy();
  });

  it('sends start_export with the chosen quality crf and toggles', async () => {
    await renderWorkspace();

    const qualitySelect = screen.getByLabelText(/quality/i);
    fireEvent.change(qualitySelect, { target: { value: 'high' } });
    fireEvent.click(screen.getByText('Burn captions'));

    const button = screen.getByRole('button', { name: /export/i });
    fireEvent.click(button);

    await vi.waitFor(() => {
      expect(harness.sent.some((e) => e.cmd === 'start_export')).toBe(true);
    });
    const call = harness.sent.find((e) => e.cmd === 'start_export');
    expect(call?.args).toMatchObject({
      fileName: 'export.mp4',
      crf: 18,
      writeSrt: true,
      burnCaptions: false,
      overwrite: false,
    });
  });

  it('shows the output path once the export job progresses to done', async () => {
    harness.state.jobResponses = [
      { state: 'running', progress: 0.4, kind: 'export' },
      {
        state: 'done',
        progress: 1,
        kind: 'export',
        result: {
          outputPath: '/proj/exports/export.mp4',
          srtPaths: ['/proj/exports/export.srt'],
          durationSeconds: 12,
          wallTimeSeconds: 1.2,
        },
      },
    ];
    await renderWorkspace();
    fireEvent.click(screen.getByRole('button', { name: /export/i }));

    await screen.findByText(/running/i);
    await vi.waitFor(
      () => {
        expect(screen.getAllByText('/proj/exports/export.mp4').length).toBeGreaterThanOrEqual(1);
      },
      { timeout: 3000 },
    );
    expect(screen.getAllByText('/proj/exports/export.srt').length).toBeGreaterThanOrEqual(1);
  });

  it('renders an exists-without-overwrite error envelope in a red-tint error row', async () => {
    harness.state.startExportError = '/proj/exports/export.mp4 already exists — pass overwrite: true to replace it';
    await renderWorkspace();
    fireEvent.click(screen.getByRole('button', { name: /export/i }));

    const errorText = await screen.findByText(/already exists/i);
    expect(errorText.closest('.export-error')).toBeTruthy();
  });
});

describe('useWaveform caching', () => {
  it('shares one invoke() call across two mounts for the same mediaId', async () => {
    harness.sent.length = 0;
    const { result: r1 } = renderHook(() => useWaveform('media-cache-test'));
    const { result: r2 } = renderHook(() => useWaveform('media-cache-test'));

    await vi.waitFor(() => {
      expect(r1.current).not.toBeNull();
      expect(r2.current).not.toBeNull();
    });

    const waveformCalls = harness.sent.filter((e) => e.cmd === 'get_waveform');
    expect(waveformCalls.length).toBe(1);
    expect(r1.current).toBe(r2.current);
  });

  it('returns null for a null mediaId without calling the API', () => {
    const { result } = renderHook(() => useWaveform(null));
    expect(result.current).toBeNull();
  });

  it('resolves to null (silent fallback) when get_waveform errors, e.g. no audio', async () => {
    harness.state.waveformError = 'media has no audio stream';
    const { result } = renderHook(() => useWaveform('media-no-audio'));

    await vi.waitFor(() => {
      const call = harness.sent.find((e) => e.cmd === 'get_waveform' && e.args['mediaId'] === 'media-no-audio');
      expect(call).toBeTruthy();
    });
    // Cache write happens in the same microtask chain as the invoke rejection.
    await vi.waitFor(() => {
      expect(result.current).toBeNull();
    });
  });
});
