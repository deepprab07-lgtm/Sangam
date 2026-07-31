// @vitest-environment jsdom
/**
 * Continuous playback chaining: Play renders chunk [0,6) and prefetches
 * [6,12); each 'ended' swaps in the prefetched chunk and prefetches the next;
 * the final 'ended' stops playback and parks the playhead at the sequence
 * end. Drives the real Viewer against a scripted command API.
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectProvider } from '../src/ui/store.tsx';
import { Viewer } from '../src/ui/panels/Viewer.tsx';

const harness = vi.hoisted(() => {
  const sent: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  return { sent };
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
        return {
          projectId: 'proj_test',
          name: 'Playback Test',
          settings: { width: 1080, height: 1920, fps: '30/1', sampleRate: 48000 },
          durationSeconds: 16,
          mediaCount: 1,
          tracks: [
            {
              id: 'trk_v1',
              kind: 'video',
              name: 'V1',
              clipCount: 1,
              clips: [
                { id: 'c1', media: 'm1', startSeconds: 0, durationSeconds: 16, inSeconds: 0, speed: '1/1', hasCrop: false, fxCount: 0 },
              ],
            },
          ],
          captionTracks: [],
          transitions: [],
        };
      case 'render_preview':
        return { path: `previews/chunk_${String(args['start'])}.mp4`, durationSeconds: 6 };
      case 'read_preview_file':
        return { base64: 'AAAA', mimeType: 'video/mp4' };
      case 'get_frame':
        return { pngBase64: '', widthPx: 2, heightPx: 2, atSeconds: 0 };
      default:
        return {};
    }
  };
  return { ApiError, invoke };
});

const previewCalls = (): Array<Record<string, unknown>> =>
  harness.sent.filter((s) => s.cmd === 'render_preview').map((s) => s.args);

beforeEach(() => {
  harness.sent.length = 0;
  vi.stubGlobal('URL', {
    ...URL,
    createObjectURL: vi.fn(() => `blob:mock-${Math.random()}`),
    revokeObjectURL: vi.fn(),
  });
});

afterEach(() => {
  // Unmount (which revokes blob URLs) BEFORE removing the URL stub.
  cleanup();
  vi.unstubAllGlobals();
});

describe('Viewer continuous playback', () => {
  it('chains 6s chunks to the sequence end, then stops with the playhead parked there', async () => {
    render(
      <ProjectProvider>
        <Viewer />
      </ProjectProvider>,
    );
    fireEvent.click(await screen.findByLabelText('Play preview (Space)'));

    // First chunk plays, second prefetches immediately.
    await waitFor(() => {
      expect(previewCalls()).toEqual([
        expect.objectContaining({ start: 0, end: 6 }),
        expect.objectContaining({ start: 6, end: 12 }),
      ]);
    });
    expect(screen.getByText(/Playing · Esc stops/)).toBeTruthy();

    // Chunk 1 ends → chunk 2 swaps in, the tail chunk [12,16) prefetches.
    fireEvent(document.querySelector('video')!, new Event('ended'));
    await waitFor(() => {
      expect(previewCalls()).toHaveLength(3);
      expect(previewCalls()[2]).toMatchObject({ start: 12, end: 16 });
    });

    // Chunk 2 ends → tail chunk swaps in; nothing further to prefetch.
    fireEvent(document.querySelector('video')!, new Event('ended'));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(previewCalls()).toHaveLength(3);

    // Tail chunk ends → playback stops, playhead parked at 16s.
    fireEvent(document.querySelector('video')!, new Event('ended'));
    await waitFor(() => {
      expect(document.querySelector('video')).toBeNull();
    });
    expect(screen.getByText('00:00:16:00')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Play preview (Space)'));
  });

  it('timeupdate moves the timeline playhead with the chunk offset applied', async () => {
    render(
      <ProjectProvider>
        <Viewer />
      </ProjectProvider>,
    );
    fireEvent.click(await screen.findByLabelText('Play preview (Space)'));
    await waitFor(() => expect(document.querySelector('video')).not.toBeNull());

    // First chunk ends → now inside chunk [6,12); 2.5s into it = 8.5s absolute.
    fireEvent(document.querySelector('video')!, new Event('ended'));
    await waitFor(() => expect(previewCalls()).toHaveLength(3));
    const video = document.querySelector('video')!;
    Object.defineProperty(video, 'currentTime', { value: 2.5, configurable: true });
    fireEvent(video, new Event('timeupdate'));
    await screen.findByText('00:00:08:15'); // 8.5s @ 30fps = frame 15
  });
});
