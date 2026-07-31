// @vitest-environment jsdom
/**
 * Transitions-on-the-timeline + proxy-generation UI tests: the real ./api.ts
 * is mocked (same harness pattern as ui-edit.test.tsx) — no engine, no
 * network. Assertions run against the ops/commands the panels actually send.
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TimelineSummary } from '@sangam/engine';
import { ProjectProvider } from '../src/ui/store.tsx';
import { Timeline } from '../src/ui/panels/Timeline.tsx';
import { MediaBin } from '../src/ui/panels/MediaBin.tsx';

/** Default store zoom is 80 px/sec; the header column is 132px wide. */
const ZOOM = 80;

const harness = vi.hoisted(() => {
  const sent: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const state: { summary: unknown; jobState: string } = { summary: null, jobState: 'done' };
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
            { id: 'm1', path: '/footage/intro.mp4', kind: 'video', durationSeconds: 8, hasAudio: true, hasProxy: false },
            { id: 'm2', path: '/footage/beach.mp4', kind: 'video', durationSeconds: 6, hasAudio: true, hasProxy: false },
            { id: 'm3', path: '/footage/outro.mp4', kind: 'video', durationSeconds: 3, hasAudio: false, hasProxy: true },
          ],
        };
      case 'apply_edits': {
        const ops = (args as { ops: Array<{ op: string }> }).ops;
        return {
          ok: true,
          results: ops.map((op) => ({ op: op.op, created: ['tr_new'], warnings: [] })),
          autoSnapshotId: 'snap_test',
        };
      }
      case 'make_proxy':
        return { jobId: 'job_proxy_1' };
      case 'get_job_status':
        return { state: harness.state.jobState, progress: 1, kind: 'proxy' };
      case 'undo':
        return { ok: true };
      case 'get_frame':
        return { pngBase64: '', widthPx: 2, heightPx: 2, atSeconds: 0 };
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
    name: 'Transitions Test',
    settings: { width: 1080, height: 1920, fps: '30/1', sampleRate: 48000 },
    durationSeconds: 9,
    mediaCount: 3,
    tracks: [
      {
        id: 'trk_v1',
        kind: 'video',
        name: 'V1',
        clipCount: 3,
        clips: [
          { id: 'c1', media: 'm1', startSeconds: 0, durationSeconds: 4, inSeconds: 0, speed: '1/1', hasCrop: false, fxCount: 0 },
          { id: 'c2', media: 'm2', startSeconds: 4, durationSeconds: 2, inSeconds: 0, speed: '1/1', hasCrop: false, fxCount: 0 },
          { id: 'c3', media: 'm3', startSeconds: 6, durationSeconds: 3, inSeconds: 0, speed: '1/1', hasCrop: false, fxCount: 0 },
        ],
      },
      { id: 'trk_a1', kind: 'audio', name: 'A1', clipCount: 0, clips: [] },
    ],
    captionTracks: [],
    // One existing transition sits on the c1/c2 cut (at 4s); the c2/c3 cut
    // (at 6s) is left bare so "Add transition" has something to act on.
    animations: [],
    transitions: [{ id: 'tr1', track: 'trk_v1', fromClip: 'c1', kind: 'crossfade', durSeconds: 0.5, cutSeconds: 4 }],
  };
}

const appliedOps = (): Array<Record<string, unknown>> =>
  harness.sent
    .filter((entry) => entry.cmd === 'apply_edits')
    .flatMap((entry) => (entry.args as { ops: Array<Record<string, unknown>> }).ops);

async function renderTimeline(): Promise<void> {
  render(
    <ProjectProvider>
      <Timeline />
    </ProjectProvider>,
  );
  await screen.findByText('V1');
}

beforeEach(() => {
  harness.sent.length = 0;
  harness.state.summary = makeSummary();
  harness.state.jobState = 'done';
});

afterEach(() => {
  cleanup();
});

describe('Timeline transition chips', () => {
  it('renders a transition chip from the summary', async () => {
    await renderTimeline();
    expect(screen.getByTestId('transition-tr1')).toBeTruthy();
  });

  it('selecting a clip with an adjacent next clip shows Add-transition controls, and Add sends add_transition', async () => {
    await renderTimeline();
    // c2 (4..6s) touches c3 (6..9s) exactly — a valid cut with no transition yet.
    fireEvent.click(await screen.findByTestId('clip-c2'));

    const addButton = await screen.findByLabelText('Add transition');
    expect(addButton).toBeTruthy();
    expect(screen.getByLabelText('Transition kind')).toBeTruthy();
    expect(screen.getByLabelText('Transition duration (seconds)')).toHaveProperty('value', '0.5');

    fireEvent.click(addButton);
    await waitFor(() => {
      const adds = appliedOps().filter((op) => op['op'] === 'add_transition');
      expect(adds).toHaveLength(1);
      expect(adds[0]).toMatchObject({ op: 'add_transition', fromClip: 'c2', kind: 'crossfade', dur: 0.5 });
    });
  });

  it('a selected clip with no adjacent neighbor shows no transition controls', async () => {
    await renderTimeline();
    fireEvent.click(await screen.findByTestId('clip-c3')); // last clip, nothing follows it
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByLabelText('Add transition')).toBeNull();
  });

  it('selecting the transition chip shows Update/Remove, and Remove sends remove_transition', async () => {
    await renderTimeline();
    fireEvent.click(screen.getByTestId('transition-tr1'));

    const removeButton = await screen.findByLabelText('Remove transition');
    expect(screen.getByLabelText('Update transition')).toBeTruthy();
    expect(screen.getByLabelText('Transition duration (seconds)')).toHaveProperty('value', '0.5');

    fireEvent.click(removeButton);
    await waitFor(() => {
      const removes = appliedOps().filter((op) => op['op'] === 'remove_transition');
      expect(removes).toHaveLength(1);
      expect(removes[0]).toMatchObject({ op: 'remove_transition', transition: 'tr1' });
    });
  });

  it('positions the chip centered on the cut, width from durSeconds*zoom', async () => {
    await renderTimeline();
    const chip = screen.getByTestId('transition-tr1');
    // cutSeconds=4, durSeconds=0.5 → width = 0.5*80 = 40px, left = 4*80 - 20 = 300px.
    expect(chip.style.width).toBe(`${0.5 * ZOOM}px`);
    expect(chip.style.left).toBe(`${4 * ZOOM - (0.5 * ZOOM) / 2}px`);
  });
});

describe('MediaBin proxy button', () => {
  it('shows "Make proxy" for video rows and sends make_proxy with the row mediaId', async () => {
    render(
      <ProjectProvider>
        <MediaBin />
      </ProjectProvider>,
    );
    await screen.findByText('intro.mp4');

    const proxyButtons = screen.getAllByLabelText(/^Make proxy for /);
    // All three media rows are video.
    expect(proxyButtons).toHaveLength(3);

    fireEvent.click(screen.getByLabelText('Make proxy for intro.mp4'));
    await waitFor(() => {
      const calls = harness.sent.filter((entry) => entry.cmd === 'make_proxy');
      expect(calls).toHaveLength(1);
      expect(calls[0]?.args).toMatchObject({ mediaId: 'm1' });
    });
  });

  it('shows a PROXY badge for media that already has a proxy', async () => {
    render(
      <ProjectProvider>
        <MediaBin />
      </ProjectProvider>,
    );
    await screen.findByText('outro.mp4');
    const row = screen.getByText('outro.mp4').closest('.bin-item');
    expect(row?.textContent).toContain('PROXY');
    const introRow = screen.getByText('intro.mp4').closest('.bin-item');
    expect(introRow?.textContent ?? '').not.toContain('PROXY');
  });
});
