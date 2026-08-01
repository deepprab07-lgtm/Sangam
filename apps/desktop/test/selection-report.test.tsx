// @vitest-environment jsdom
/**
 * The UI reports its selection to the host so `get_selection` can answer
 * "make THIS clip brighter" (see HostSelection in host/handlers.ts for why
 * selection lives in the host rather than in the document or the React
 * store). Two things must hold: the report is debounced, because the
 * playhead moves every frame of a scrub; and it is best-effort, because a
 * click must never surface an error when the host is down.
 */

import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectProvider, useProject } from '../src/ui/store.tsx';

const harness = vi.hoisted(() => {
  const sent: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const fail = { setSelection: false };
  return { sent, fail };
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
    if (cmd === 'set_selection' && harness.fail.setSelection) {
      throw new ApiError('no_project', 'no active project');
    }
    switch (cmd) {
      case 'get_summary':
        return {
          projectId: 'p',
          name: 'Sel',
          settings: { width: 640, height: 360, fps: '30/1', sampleRate: 48000 },
          durationSeconds: 4,
          mediaCount: 0,
          tracks: [],
          captionTracks: [],
          animations: [],
          transitions: [],
        };
      case 'poll_state':
        return { seq: 0, visionSeq: 0 };
      default:
        return {};
    }
  };
  const invokeRaw = async (cmd: string, args: Record<string, unknown>): Promise<unknown> => invoke(cmd, args);
  return { ApiError, invoke, invokeRaw };
});

let api: ReturnType<typeof useProject> | null = null;

function Probe() {
  api = useProject();
  return null;
}

const reports = (): Array<Record<string, unknown>> =>
  harness.sent.filter((s) => s.cmd === 'set_selection').map((s) => s.args);

beforeEach(() => {
  harness.sent.length = 0;
  harness.fail.setSelection = false;
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  api = null;
});

function mount(): void {
  render(
    <ProjectProvider>
      <Probe />
    </ProjectProvider>,
  );
}

describe('selection reporting', () => {
  it('reports the selected clip and the playhead', async () => {
    mount();
    await act(async () => {
      api?.setSelectedClipId('c_intro');
      api?.setPlayhead(2.5);
    });
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    const last = reports().at(-1);
    expect(last).toMatchObject({ selectedClipIds: ['c_intro'], playheadSeconds: 2.5 });
  });

  it('debounces a scrub into one report, not one per frame', async () => {
    mount();
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    const before = reports().length;
    await act(async () => {
      // A scrub moves the playhead many times inside the debounce window.
      for (let i = 1; i <= 30; i++) api?.setPlayhead(i / 30);
    });
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    expect(reports().length - before).toBe(1);
  });

  it('sends an empty list when the selection is cleared, not a stale id', async () => {
    mount();
    await act(async () => {
      api?.setSelectedClipId('c_intro');
    });
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    await act(async () => {
      api?.setSelectedClipId(null);
    });
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    expect(reports().at(-1)).toMatchObject({ selectedClipIds: [] });
  });

  it('swallows a failed report — a click must never raise an error', async () => {
    harness.fail.setSelection = true;
    const onError = vi.fn();
    window.addEventListener('unhandledrejection', onError);
    mount();
    await act(async () => {
      api?.setSelectedClipId('c_intro');
    });
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    expect(reports().length).toBeGreaterThan(0);
    expect(onError).not.toHaveBeenCalled();
    window.removeEventListener('unhandledrejection', onError);
  });
});
