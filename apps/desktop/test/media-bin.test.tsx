// @vitest-environment jsdom
/**
 * MediaBin drag-drop import: dropped files stream to /api/upload-media in the
 * browser (no filesystem path available), or use import_media directly when
 * Electron's preload exposes the real path on the File.
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectProvider } from '../src/ui/store.tsx';
import { MediaBin } from '../src/ui/panels/MediaBin.tsx';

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
          name: 'Bin Test',
          settings: { width: 1080, height: 1920, fps: '30/1', sampleRate: 48000 },
          durationSeconds: 0,
          mediaCount: 0,
          tracks: [],
          captionTracks: [],
          transitions: [],
        };
      case 'list_media':
        return { media: [] };
      case 'import_media':
        return { mediaId: 'm_electron', kind: 'video', durationSeconds: 5 };
      default:
        return {};
    }
  };
  return { ApiError, invoke };
});

const fetchMock = vi.fn();

function dropFiles(target: Element, files: File[]): void {
  const event = new Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: { files, types: ['Files'] } });
  fireEvent(target, event);
}

async function renderBin(): Promise<Element> {
  render(
    <ProjectProvider>
      <MediaBin />
    </ProjectProvider>,
  );
  return await screen.findByLabelText('Media bin (drop files here to import)');
}

beforeEach(() => {
  harness.sent.length = 0;
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  cleanup();
});

describe('MediaBin drop import', () => {
  it('streams a dropped file to /api/upload-media and reports the import', async () => {
    fetchMock.mockResolvedValue({
      json: async () => ({ mediaId: 'm_new', kind: 'video', durationSeconds: 7.2 }),
    });
    const bin = await renderBin();
    const file = new File([new Uint8Array([1, 2, 3])], 'shiva dance.mp4', { type: 'video/mp4' });
    dropFiles(bin, [file]);
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`/api/upload-media?name=${encodeURIComponent('shiva dance.mp4')}`);
    expect(init.method).toBe('POST');
    expect(init.body).toBe(file);
    await screen.findByText(/Imported shiva dance\.mp4 \(video, 7\.2s\)/);
  });

  it('surfaces an upload error envelope as a status message', async () => {
    fetchMock.mockResolvedValue({
      json: async () => ({ error: { code: 'upload_failed', message: 'file exceeds the 5 GB import cap' } }),
    });
    const bin = await renderBin();
    dropFiles(bin, [new File([new Uint8Array([1])], 'huge.mp4', { type: 'video/mp4' })]);
    await screen.findByText(/file exceeds the 5 GB import cap/);
  });

  it('uses import_media directly when the File carries an Electron path', async () => {
    const bin = await renderBin();
    const file = new File([new Uint8Array([1])], 'local.mp4', { type: 'video/mp4' });
    Object.defineProperty(file, 'path', { value: 'C:\\Users\\Admin\\Videos\\local.mp4' });
    dropFiles(bin, [file]);
    await waitFor(() => {
      const imports = harness.sent.filter((s) => s.cmd === 'import_media');
      expect(imports).toHaveLength(1);
      expect(imports[0]!.args).toMatchObject({ path: 'C:\\Users\\Admin\\Videos\\local.mp4' });
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
