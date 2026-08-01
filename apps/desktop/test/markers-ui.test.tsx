// @vitest-environment jsdom
/**
 * Timeline markers, sequence in/out marks, three-point edit buttons and the
 * (now real) track lock/mute toggles. Every assertion is on the ops the panel
 * sends — the same wire shapes the engine host validates.
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TimelineSummary } from '@sangam/engine';
import { ProjectProvider } from '../src/ui/store.tsx';
import { Timeline } from '../src/ui/panels/Timeline.tsx';
import { MediaBin } from '../src/ui/panels/MediaBin.tsx';
import { snapPoint } from '../src/ui/hooks/snapping.ts';

const ZOOM = 80;

const harness = vi.hoisted(() => {
  const sent: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const state: { summary: unknown } = { summary: null };
  return { sent, state };
});

vi.mock('../src/ui/keyboardShortcuts.ts', () => ({ useShortcutsEnabled: () => true }));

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
            { id: 'm2', path: '/footage/music.wav', kind: 'audio', durationSeconds: 30, hasAudio: true },
          ],
        };
      case 'apply_edits': {
        const ops = (args as { ops: Array<{ op: string }> }).ops;
        return { ok: true, results: ops.map((op) => ({ op: op.op, created: [], warnings: [] })) };
      }
      default:
        return {};
    }
  };
  return { ApiError, invoke };
});

function makeSummary(over: Partial<TimelineSummary> = {}): TimelineSummary {
  return {
    projectId: 'proj_test',
    name: 'Markers Test',
    settings: { width: 1920, height: 1080, fps: '30/1', sampleRate: 48000 },
    durationSeconds: 8,
    mediaCount: 2,
    tracks: [
      {
        id: 'trk_v1',
        kind: 'video',
        name: 'V1',
        muted: false,
        locked: false,
        clipCount: 1,
        clips: [
          {
            id: 'c1',
            media: 'm1',
            startSeconds: 0,
            durationSeconds: 4,
            inSeconds: 0,
            speed: '1/1',
            hasCrop: false,
            fxCount: 0,
          },
        ],
      },
      { id: 'trk_a1', kind: 'audio', name: 'A1', muted: false, locked: false, clipCount: 0, clips: [] },
    ],
    captionTracks: [],
    animations: [],
    transitions: [],
    markers: [
      { id: 'mk_1', atSeconds: 2, name: 'Hook', color: 'cyan' },
      { id: 'mk_2', atSeconds: 5, name: 'Chorus', color: 'green', durSeconds: 1 },
    ],
    marks: { inSeconds: null, outSeconds: null },
    ...over,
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
});

afterEach(() => {
  cleanup();
});

describe('snapping to markers', () => {
  it('snaps to a marker time and reports the kind', () => {
    const res = snapPoint(4.06, { edges: [], markers: [4], playhead: null, pxPerSec: 80 });
    expect(res.snapped).toBe(true);
    expect(res.time).toBe(4);
    expect(res.kind).toBe('marker');
  });

  it('a clip edge still beats a marker on an exact tie, and a marker beats the playhead', () => {
    // 3.05 is 4px from the edge at 3.1 and 4px from the marker at 3.0.
    expect(snapPoint(3.05, { edges: [3.1], markers: [3], playhead: null, pxPerSec: 80 }).kind).toBe('clip-edge');
    expect(snapPoint(3, { edges: [], markers: [3], playhead: 3, pxPerSec: 80 }).kind).toBe('marker');
  });

  it('markers are optional in the context (older callers keep working)', () => {
    expect(snapPoint(4.06, { edges: [4], playhead: null, pxPerSec: 80 }).kind).toBe('clip-edge');
  });
});

describe('marker strip', () => {
  it('renders one chip per marker at its time', async () => {
    await renderTimeline();
    const hook = await screen.findByTestId('marker-mk_1');
    expect(hook.style.left).toBe(`${2 * ZOOM}px`);
    expect(screen.getByText('Hook')).toBeTruthy();
    // A span marker gets a width; a point marker does not.
    expect(screen.getByTestId('marker-mk_2').style.width).toBe(`${1 * ZOOM}px`);
    expect(hook.style.width).toBe('');
  });

  it('never paints a marker red — that colour belongs to the playhead', async () => {
    await renderTimeline();
    for (const id of ['mk_1', 'mk_2']) {
      const bg = screen.getByTestId(`marker-${id}`).style.background.toLowerCase();
      expect(bg).not.toContain('e5484d');
      expect(bg).not.toBe('red');
    }
  });

  it('click seeks the playhead to the marker', async () => {
    await renderTimeline();
    fireEvent.click(await screen.findByTestId('marker-mk_2'));
    await waitFor(() => {
      expect(screen.getAllByText('00:00:05:00').length).toBeGreaterThan(0);
    });
  });

  it('the toolbar button adds a marker at the playhead', async () => {
    await renderTimeline();
    fireEvent.click(screen.getByLabelText('Add marker at playhead (M)'));
    await waitFor(() => {
      expect(appliedOps()).toContainEqual({ op: 'add_marker', time: 0, name: 'Marker 3' });
    });
  });

  it('M adds a marker, and refuses a second one on the same instant', async () => {
    await renderTimeline();
    fireEvent.click(await screen.findByTestId('marker-mk_1')); // playhead → 2s, where mk_1 sits
    fireEvent.keyDown(window, { key: 'm' });
    await waitFor(() => {
      expect(screen.getByText('A marker is already sitting here.')).toBeTruthy();
    });
    expect(appliedOps().filter((op) => op['op'] === 'add_marker')).toHaveLength(0);
  });

  it('double-click renames through set_marker; Escape abandons the edit', async () => {
    await renderTimeline();
    fireEvent.doubleClick(await screen.findByTestId('marker-mk_1'));
    const input = screen.getByTestId('marker-rename-mk_1') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'Punch in' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(appliedOps()).toContainEqual({ op: 'set_marker', marker: 'mk_1', name: 'Punch in' });
    });

    harness.sent.length = 0;
    fireEvent.doubleClick(screen.getByTestId('marker-mk_1'));
    const again = screen.getByTestId('marker-rename-mk_1') as HTMLInputElement;
    fireEvent.change(again, { target: { value: 'nope' } });
    fireEvent.keyDown(again, { key: 'Escape' });
    expect(appliedOps()).toHaveLength(0);
  });

  it('right-click removes a marker', async () => {
    await renderTimeline();
    fireEvent.contextMenu(await screen.findByTestId('marker-mk_2'));
    await waitFor(() => {
      expect(appliedOps()).toContainEqual({ op: 'remove_marker', marker: 'mk_2' });
    });
  });
});

describe('sequence marks', () => {
  it('I and O commit set_marks to the document', async () => {
    await renderTimeline();
    fireEvent.click(await screen.findByTestId('marker-mk_1')); // playhead → 2s
    fireEvent.keyDown(window, { key: 'i' });
    await waitFor(() => expect(appliedOps()).toContainEqual({ op: 'set_marks', in: 2 }));

    harness.state.summary = makeSummary({ marks: { inSeconds: 2, outSeconds: null } });
    fireEvent.click(screen.getByTestId('marker-mk_2')); // playhead → 5s
    fireEvent.keyDown(window, { key: 'o' });
    await waitFor(() => expect(appliedOps()).toContainEqual({ op: 'set_marks', out: 5 }));
  });

  it('an out mark before the in mark clears the stale in mark instead of failing', async () => {
    harness.state.summary = makeSummary({ marks: { inSeconds: 6, outSeconds: null } });
    await renderTimeline();
    fireEvent.click(await screen.findByTestId('marker-mk_1')); // playhead → 2s
    fireEvent.keyDown(window, { key: 'o' });
    await waitFor(() => expect(appliedOps()).toContainEqual({ op: 'set_marks', out: 2, in: null }));
  });

  it('the ruler shows the marked range, and Clear removes both marks', async () => {
    harness.state.summary = makeSummary({ marks: { inSeconds: 1, outSeconds: 3 } });
    render(
      <ProjectProvider>
        <Timeline />
      </ProjectProvider>,
    );
    await screen.findByText('V1');
    expect(document.querySelector('.tl-mark-range')).not.toBeNull();
    fireEvent.click(screen.getByLabelText('Clear in/out marks'));
    await waitFor(() => {
      expect(appliedOps()).toContainEqual({ op: 'set_marks', in: null, out: null });
    });
  });
});

describe('three-point editing', () => {
  it('insert and overwrite are disabled without a source clip and marks', async () => {
    await renderTimeline();
    expect((screen.getByLabelText('Insert edit (,)') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByLabelText('Overwrite edit (.)') as HTMLButtonElement).disabled).toBe(true);
  });

  it('sends insert_edit / overwrite_edit for the bin selection onto a matching track', async () => {
    harness.state.summary = makeSummary({ marks: { inSeconds: 1, outSeconds: 3 } });
    render(
      <ProjectProvider>
        <MediaBin />
        <Timeline />
      </ProjectProvider>,
    );
    await screen.findByText('V1');
    // The name appears twice (bin row + clip chip) — click the bin row.
    fireEvent.click(await screen.findByText('intro.mp4', { selector: '.bin-name' }));

    const insert = screen.getByLabelText('Insert edit (,)') as HTMLButtonElement;
    await waitFor(() => expect(insert.disabled).toBe(false));
    fireEvent.click(insert);
    await waitFor(() => {
      expect(appliedOps()).toContainEqual({ op: 'insert_edit', track: 'trk_v1', media: 'm1' });
    });

    fireEvent.click(screen.getByLabelText('Overwrite edit (.)'));
    await waitFor(() => {
      expect(appliedOps()).toContainEqual({ op: 'overwrite_edit', track: 'trk_v1', media: 'm1' });
    });
  });

  it('routes audio media to an audio track', async () => {
    harness.state.summary = makeSummary({ marks: { inSeconds: 1, outSeconds: 3 } });
    render(
      <ProjectProvider>
        <MediaBin />
        <Timeline />
      </ProjectProvider>,
    );
    await screen.findByText('V1');
    fireEvent.click(await screen.findByText('music.wav'));
    fireEvent.click(screen.getByLabelText('Insert edit (,)'));
    await waitFor(() => {
      expect(appliedOps()).toContainEqual({ op: 'insert_edit', track: 'trk_a1', media: 'm2' });
    });
  });
});

describe('track lock and mute', () => {
  it('the toggles send set_track_props instead of only changing colour', async () => {
    await renderTimeline();
    fireEvent.click(screen.getByLabelText('Lock V1'));
    await waitFor(() => expect(appliedOps()).toContainEqual({ op: 'set_track_props', track: 'trk_v1', locked: true }));

    fireEvent.click(screen.getByLabelText('Mute A1'));
    await waitFor(() => expect(appliedOps()).toContainEqual({ op: 'set_track_props', track: 'trk_a1', muted: true }));
  });

  it('reads the state back from the summary and offers the inverse action', async () => {
    harness.state.summary = makeSummary({
      tracks: [
        { id: 'trk_v1', kind: 'video', name: 'V1', muted: true, locked: true, clipCount: 0, clips: [] },
      ],
    });
    await renderTimeline();
    expect(screen.getByLabelText('Unlock V1')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Unlock V1'));
    await waitFor(() => expect(appliedOps()).toContainEqual({ op: 'set_track_props', track: 'trk_v1', locked: false }));
  });

  it('a locked track refuses a razor click locally, before any op is sent', async () => {
    harness.state.summary = makeSummary({
      tracks: [
        {
          id: 'trk_v1',
          kind: 'video',
          name: 'V1',
          muted: false,
          locked: true,
          clipCount: 1,
          clips: [
            {
              id: 'c1',
              media: 'm1',
              startSeconds: 0,
              durationSeconds: 4,
              inSeconds: 0,
              speed: '1/1',
              hasCrop: false,
              fxCount: 0,
            },
          ],
        },
      ],
    });
    await renderTimeline();
    fireEvent.click(screen.getByLabelText('Razor tool (C)'));
    fireEvent.click(await screen.findByTestId('clip-c1'), { clientX: 132 + 1.5 * ZOOM });
    await waitFor(() => expect(screen.getByText('Track is locked.')).toBeTruthy());
    expect(appliedOps().filter((op) => op['op'] === 'split_clip')).toHaveLength(0);
  });
});

describe('track output toggles', () => {
  it('calls a video track toggle "hide", not "mute"', async () => {
    await renderTimeline();
    // One flag drives both, but a speaker icon that blanks the picture is a
    // mislabelled control — Premiere splits it into Mute (audio) and Toggle
    // Track Output (video), and so does this header.
    expect(screen.getByLabelText('Hide V1')).toBeTruthy();
    expect(screen.queryByLabelText('Mute V1')).toBeNull();
    expect(screen.getByLabelText('Mute A1')).toBeTruthy();
  });

  it('sends the same set_track_props op whichever word the button uses', async () => {
    await renderTimeline();
    fireEvent.click(screen.getByLabelText('Hide V1'));
    await waitFor(() => {
      const ops = appliedOps().filter((op) => op.op === 'set_track_props');
      expect(ops.some((op) => op.muted === true)).toBe(true);
    });
  });
});
