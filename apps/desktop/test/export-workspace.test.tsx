// @vitest-environment jsdom
/**
 * ExportWorkspace render + flow test (same mocked-api harness pattern as
 * ai-tools-workspace.test.tsx) plus a small unit test of useWaveform's
 * module-level caching. No engine, no network.
 */

import { cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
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
    encoderCaps: Record<string, boolean>;
  } = {
    summary: null,
    startExportError: null,
    jobResponses: [],
    waveformError: null,
    encoderCaps: { x264: true, h264_nvenc: true, hevc_nvenc: true, vp9: true, prores: true, dnxhr: true, qtrle: true },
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
      case 'get_summary':
        if (harness.state.summary === null) throw new ApiError('no_project', 'no active project');
        return harness.state.summary;
      case 'poll_state':
        return { seq: 0, visionSeq: 0, project: 'test' };
      case 'get_export_capabilities':
        return { encoders: { ...harness.state.encoderCaps } };
      case 'start_export':
        if (harness.state.startExportError !== null) {
          throw new ApiError('engine_error', harness.state.startExportError);
        }
        return { jobId: 'job_export_1' };
      case 'export_otio':
        return {
          path: '/p/exports/timeline.otio',
          fileName: 'timeline.otio',
          durationSeconds: 12,
          warnings: ['1 caption track(s) (20 words) dropped'],
          dropped: [
            { kind: 'captions', count: 1, detail: 'OTIO has no caption model. Export SRT alongside.' },
          ],
          roundTrip: false,
        };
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
    animations: [],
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
  harness.state.encoderCaps = { x264: true, h264_nvenc: true, hevc_nvenc: true, vp9: true, prores: true, dnxhr: true, qtrle: true };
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

  it('offers loudness targets by PLATFORM and sends the chosen one', async () => {
    await renderWorkspace();
    const select = screen.getByLabelText('Loudness') as HTMLSelectElement;
    // Named by where they are the standard — nobody picks "-14" on purpose.
    const labels = Array.from(select.options).map((o) => o.text);
    expect(labels[0]).toBe('Off');
    expect(labels.join(' | ')).toContain('YouTube / Spotify (-14 LUFS)');
    expect(labels.join(' | ')).toContain('Broadcast / EBU R128 (-23 LUFS)');
    expect(select.value).toBe('off');

    fireEvent.change(select, { target: { value: 'youtube' } });
    expect(screen.getByTestId('loudness-hint').textContent).toContain('platforms normalize');

    fireEvent.click(screen.getByRole('button', { name: /^export$/i }));
    await vi.waitFor(() => expect(harness.sent.some((e) => e.cmd === 'start_export')).toBe(true));
    expect(harness.sent.find((e) => e.cmd === 'start_export')?.args).toMatchObject({
      loudnessTargetLufs: -14,
    });
  });

  it('writes an .otio and SHOWS the drop list rather than a bare success tick', async () => {
    await renderWorkspace();
    fireEvent.click(screen.getByRole('button', { name: /resolve \/ premiere/i }));

    const card = await screen.findByTestId('otio-result');
    expect(harness.sent.some((e) => e.cmd === 'export_otio')).toBe(true);
    expect(within(card).getByText('/p/exports/timeline.otio')).toBeTruthy();
    // The list is the deliverable: handing over a file without saying the
    // captions are missing would be a lie of omission.
    expect(within(card).getByText(/tell whoever opens it/i)).toBeTruthy();
    expect(within(card).getByText(/captions \(1\)/)).toBeTruthy();
    expect(screen.getByText(/not a round trip/i)).toBeTruthy();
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

    const qualitySelect = screen.getByLabelText('Quality tier');
    fireEvent.change(qualitySelect, { target: { value: 'high' } });
    fireEvent.click(screen.getByText('Burn captions'));

    const button = screen.getByRole('button', { name: /^export$/i });
    fireEvent.click(button);

    await vi.waitFor(() => {
      expect(harness.sent.some((e) => e.cmd === 'start_export')).toBe(true);
    });
    const call = harness.sent.find((e) => e.cmd === 'start_export');
    expect(call?.args).toMatchObject({
      fileName: 'export.mp4',
      format: 'mp4',
      encoder: 'x264',
      crf: 18,
      audioBitrateKbps: 192,
      audioSampleRate: 48000,
      audioChannels: 2,
      writeSrt: true,
      burnCaptions: false,
      overwrite: false,
    });
    // Quality mode never sends a bitrate; matching sequence fps sends no fps override.
    expect(call?.args).not.toHaveProperty('videoBitrateKbps');
    expect(call?.args).not.toHaveProperty('fps');
    expect(call?.args).not.toHaveProperty('fpsMode');
    // Loudness normalization is OFF unless it is asked for — an export must
    // never quietly re-level someone's mix.
    expect(call?.args).not.toHaveProperty('loudnessTargetLufs');
  });

  it('renders the options grid: format, encoders, rate control, frame rate, dynamic range, audio', async () => {
    await renderWorkspace();

    expect(screen.getByLabelText('Format')).toBeTruthy();
    const encoderGroup = within(screen.getByRole('radiogroup', { name: 'Encoder' }));
    for (const label of ['H.264 (CPU x264)', 'H.264 (GPU NVENC)', 'HEVC (GPU NVENC)']) {
      expect(encoderGroup.getByRole('radio', { name: label })).toBeTruthy();
    }
    expect(screen.getByLabelText('Quality (CRF)')).toBeTruthy();
    expect(screen.getByLabelText('Bitrate')).toBeTruthy();
    expect(screen.getByLabelText('Frame rate')).toBeTruthy();
    expect(screen.getByText(/Match sequence \(30 fps\)/)).toBeTruthy();
    const rangeGroup = within(screen.getByRole('radiogroup', { name: 'Dynamic range' }));
    expect(rangeGroup.getByRole('radio', { name: 'SDR' }).getAttribute('aria-checked')).toBe('true');
    const hdr = rangeGroup.getByRole('radio', { name: 'HDR' });
    expect(hdr.hasAttribute('disabled')).toBe(true);
    expect(screen.getByText(/HDR delivery needs an HDR grading pipeline/)).toBeTruthy();
    expect(screen.getByLabelText('Audio bitrate')).toBeTruthy();
    expect(screen.getByLabelText('Sample rate')).toBeTruthy();
    expect(screen.getByLabelText('Channels')).toBeTruthy();
    expect(screen.getByTestId('export-estimate').textContent).toMatch(/≈ .+estimated/);
  });

  it('marks encoders missing from the ffmpeg build as disabled', async () => {
    harness.state.encoderCaps = { x264: true, h264_nvenc: false, hevc_nvenc: false, vp9: true };
    await renderWorkspace();
    const encoderGroup = within(screen.getByRole('radiogroup', { name: 'Encoder' }));
    await vi.waitFor(() => {
      expect(
        encoderGroup.getByRole('radio', { name: 'H.264 (GPU NVENC)' }).hasAttribute('disabled'),
      ).toBe(true);
    });
    expect(encoderGroup.getByRole('radio', { name: 'HEVC (GPU NVENC)' }).hasAttribute('disabled')).toBe(true);
    expect(encoderGroup.getByRole('radio', { name: 'H.264 (CPU x264)' }).hasAttribute('disabled')).toBe(false);
    expect(screen.getByText(/not available in this ffmpeg build/)).toBeTruthy();
  });

  it('selecting WebM restricts the encoder to VP9 and fixes the file extension', async () => {
    await renderWorkspace();

    fireEvent.change(screen.getByLabelText('Format'), { target: { value: 'webm' } });

    expect((screen.getByLabelText('File name') as HTMLInputElement).value).toBe('export.webm');
    const encoderGroup = within(screen.getByRole('radiogroup', { name: 'Encoder' }));
    const radios = encoderGroup.getAllByRole('radio');
    expect(radios.length).toBe(1);
    expect(radios[0]!.textContent).toBe('VP9 (CPU)');
    expect(radios[0]!.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText(/WebM requires VP9/)).toBeTruthy();
    expect(screen.getByText(/Opus requires 48 kHz/)).toBeTruthy();

    // Back to MKV: every encoder is allowed there — the three delivery ones,
    // VP9, and the three mastering codecs — and the extension follows again.
    fireEvent.change(screen.getByLabelText('Format'), { target: { value: 'mkv' } });
    expect((screen.getByLabelText('File name') as HTMLInputElement).value).toBe('export.mkv');
    const mkvRadios = within(screen.getByRole('radiogroup', { name: 'Encoder' })).getAllByRole('radio');
    expect(mkvRadios.map((r) => r.textContent)).toEqual([
      'H.264 (CPU x264)',
      'H.264 (GPU NVENC)',
      'HEVC (GPU NVENC)',
      'VP9 (CPU)',
      'ProRes (master)',
      'DNxHR (master)',
      'Animation RLE (lossless)',
    ]);

    // mp4 has NO mastering codec: ProRes in an mp4 is a file half the world
    // cannot open, and the engine refuses it, so the UI must not offer it.
    fireEvent.change(screen.getByLabelText('Format'), { target: { value: 'mp4' } });
    const mp4Labels = within(screen.getByRole('radiogroup', { name: 'Encoder' }))
      .getAllByRole('radio')
      .map((r) => r.textContent);
    expect(mp4Labels).not.toContain('ProRes (master)');
  });

  it('offers a ProRes profile and sends it, with no crf — the rate IS the profile', async () => {
    await renderWorkspace();
    // ProRes lives in mov, not mp4.
    fireEvent.change(screen.getByLabelText('Format'), { target: { value: 'mov' } });
    fireEvent.click(screen.getByRole('radio', { name: 'ProRes (master)' }));

    fireEvent.change(await screen.findByLabelText('ProRes profile'), { target: { value: '4444' } });
    fireEvent.click(screen.getByRole('button', { name: /^export$/i }));

    await vi.waitFor(() => {
      expect(harness.sent.some((e) => e.cmd === 'start_export')).toBe(true);
    });
    const call = harness.sent.find((e) => e.cmd === 'start_export')!;
    expect(call.args['encoder']).toBe('prores');
    expect(call.args['proresProfile']).toBe('4444');
    // Sending a crf would be accepted and IGNORED by the encoder, and the
    // size estimate beside it would be a lie.
    expect(call.args).not.toHaveProperty('crf');
    expect(call.args).not.toHaveProperty('videoBitrateKbps');
  });

  it('offers alpha only where it can actually be carried, and switches ProRes to 4444 for it', async () => {
    await renderWorkspace();
    const alphaBox = (): HTMLInputElement =>
      screen.getByLabelText('Keep transparency (alpha)') as HTMLInputElement;

    // H.264 in mp4: the box is there, and disabled, with the reason beside it.
    expect(alphaBox().disabled).toBe(true);
    expect(screen.getByText(/Needs ProRes 4444/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Format'), { target: { value: 'mov' } });
    fireEvent.click(screen.getByRole('radio', { name: 'ProRes (master)' }));
    // Default profile is hq, which is 4:2:2 and has no alpha plane…
    expect(alphaBox().disabled).toBe(true);

    fireEvent.change(screen.getByLabelText('ProRes profile'), { target: { value: '4444' } });
    expect(alphaBox().disabled).toBe(false);
    fireEvent.click(alphaBox());
    fireEvent.click(screen.getByRole('button', { name: /^export$/i }));
    await vi.waitFor(() => {
      expect(harness.sent.some((e) => e.cmd === 'start_export')).toBe(true);
    });
    expect(harness.sent.find((e) => e.cmd === 'start_export')!.args['alpha']).toBe(true);
  });

  it('passes every chosen option to start_export (bitrate mode, fps 60 interpolate, audio)', async () => {
    await renderWorkspace();

    fireEvent.click(screen.getByLabelText('Bitrate'));
    fireEvent.click(screen.getByRole('button', { name: '20 Mbps' }));
    fireEvent.change(screen.getByLabelText('Frame rate'), { target: { value: '60' } });
    fireEvent.click(screen.getByLabelText('Time interpolation'));
    fireEvent.change(screen.getByLabelText('Audio bitrate'), { target: { value: '256' } });
    fireEvent.change(screen.getByLabelText('Channels'), { target: { value: '1' } });
    fireEvent.click(
      within(screen.getByRole('radiogroup', { name: 'Encoder' })).getByRole('radio', {
        name: 'HEVC (GPU NVENC)',
      }),
    );

    fireEvent.click(screen.getByRole('button', { name: /^export$/i }));
    await vi.waitFor(() => {
      expect(harness.sent.some((e) => e.cmd === 'start_export')).toBe(true);
    });
    const call = harness.sent.find((e) => e.cmd === 'start_export');
    expect(call?.args).toMatchObject({
      fileName: 'export.mp4',
      format: 'mp4',
      encoder: 'hevc_nvenc',
      videoBitrateKbps: 20000,
      fps: 60,
      fpsMode: 'interpolate',
      audioBitrateKbps: 256,
      audioSampleRate: 48000,
      audioChannels: 1,
    });
    expect(call?.args).not.toHaveProperty('crf');
  });

  it('does not send fpsMode when the chosen fps is not above the sequence fps', async () => {
    await renderWorkspace();
    fireEvent.change(screen.getByLabelText('Frame rate'), { target: { value: '24' } });
    expect(screen.queryByLabelText('Time interpolation')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /^export$/i }));
    await vi.waitFor(() => {
      expect(harness.sent.some((e) => e.cmd === 'start_export')).toBe(true);
    });
    const call = harness.sent.find((e) => e.cmd === 'start_export');
    expect(call?.args).toMatchObject({ fps: 24 });
    expect(call?.args).not.toHaveProperty('fpsMode');
  });

  it('updates the estimated size when switching from quality to bitrate mode', async () => {
    await renderWorkspace();

    const before = screen.getByTestId('export-estimate').textContent ?? '';
    expect(before).toMatch(/^≈ /);

    fireEvent.click(screen.getByLabelText('Bitrate'));
    // Default 10000 kbps + 192 kbps audio over 12 s ≈ 15.3 MB.
    const after = screen.getByTestId('export-estimate').textContent ?? '';
    expect(after).not.toBe(before);
    expect(after).toContain('15 MB');

    fireEvent.click(screen.getByRole('button', { name: '40 Mbps' }));
    const highRate = screen.getByTestId('export-estimate').textContent ?? '';
    expect(highRate).toContain('60 MB');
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
