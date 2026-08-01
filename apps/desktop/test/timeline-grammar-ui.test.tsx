// @vitest-environment jsdom
/**
 * The second Doc 01 §4.12 wave in the panel: track targeting and solo,
 * multi-select, clip markers, linked A/V and track-height presets. Every
 * assertion is on the ops the timeline sends — the same wire shapes the engine
 * host validates — except the heights, which are deliberately NOT ops.
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TimelineSummary } from '@sangam/engine';
import { ProjectProvider } from '../src/ui/store.tsx';
import { Timeline } from '../src/ui/panels/Timeline.tsx';
import { nextTrackHeight, readTrackHeights, TRACK_HEIGHT_PX } from '../src/ui/hooks/trackHeights.ts';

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
            { id: 'm1', path: '/footage/intro.mp4', kind: 'video', durationSeconds: 30, hasAudio: true },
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

function clip(over: Partial<TimelineSummary['tracks'][number]['clips'][number]> = {}) {
  return {
    id: 'c1',
    media: 'm1',
    startSeconds: 0,
    durationSeconds: 4,
    inSeconds: 0,
    speed: '1/1',
    hasCrop: false,
    fxCount: 0,
    ...over,
  };
}

function makeSummary(over: Partial<TimelineSummary> = {}): TimelineSummary {
  return {
    projectId: 'proj_grammar',
    name: 'Grammar Test',
    settings: { width: 1920, height: 1080, fps: '30/1', sampleRate: 48000 },
    durationSeconds: 12,
    mediaCount: 2,
    tracks: [
      {
        id: 'trk_v1',
        kind: 'video',
        name: 'V1',
        muted: false,
        locked: false,
        solo: false,
        targeted: false,
        clipCount: 2,
        clips: [clip(), clip({ id: 'c2', startSeconds: 4, durationSeconds: 4, inSeconds: 4 })],
      },
      {
        id: 'trk_a1',
        kind: 'audio',
        name: 'A1',
        muted: false,
        locked: false,
        solo: false,
        targeted: false,
        clipCount: 1,
        clips: [clip({ id: 'a1c', media: 'm2', startSeconds: 0, durationSeconds: 8 })],
      },
    ],
    captionTracks: [],
    animations: [],
    transitions: [],
    markers: [],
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

/** jsdom's synthesized PointerEvent leaves `button` undefined — use MouseEvent. */
async function dragChip(chipId: string, dxPx: number, init: MouseEventInit = {}): Promise<void> {
  const chip = await screen.findByTestId(chipId);
  chip.dispatchEvent(
    new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 400, ...init }),
  );
  window.dispatchEvent(new MouseEvent('pointermove', { clientX: 400 + dxPx }));
  window.dispatchEvent(new MouseEvent('pointerup'));
}

beforeEach(() => {
  harness.sent.length = 0;
  harness.state.summary = makeSummary();
  globalThis.localStorage?.clear();
});

afterEach(() => {
  cleanup();
});

describe('track targeting', () => {
  it('the kind badge is the target toggle and commits set_track_props', async () => {
    await renderTimeline();
    const badge = screen.getByLabelText('Target A1');
    expect(badge.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(badge);
    await waitFor(() => {
      expect(appliedOps()).toContainEqual({ op: 'set_track_props', track: 'trk_a1', targeted: true });
    });
  });

  it('reads the state back and offers the inverse, naming the consequence', async () => {
    const summary = makeSummary();
    summary.tracks[1]!.targeted = true;
    harness.state.summary = summary;
    await renderTimeline();
    const badge = screen.getByLabelText('Untarget A1');
    expect(badge.getAttribute('aria-pressed')).toBe('true');
    expect(badge.getAttribute('title')).toContain('rides inserts');
    fireEvent.click(badge);
    await waitFor(() => {
      expect(appliedOps()).toContainEqual({ op: 'set_track_props', track: 'trk_a1', targeted: false });
    });
  });
});

describe('solo', () => {
  it('sends solo as its own flag, never as a mute of everything else', async () => {
    await renderTimeline();
    fireEvent.click(screen.getByLabelText('Solo V1'));
    await waitFor(() => {
      expect(appliedOps()).toContainEqual({ op: 'set_track_props', track: 'trk_v1', solo: true });
    });
    // The whole point: no other track was touched.
    expect(appliedOps().filter((op) => op['op'] === 'set_track_props')).toHaveLength(1);
    expect(appliedOps().some((op) => 'muted' in op)).toBe(false);
  });

  it('un-solo is one op too', async () => {
    const summary = makeSummary();
    summary.tracks[0]!.solo = true;
    harness.state.summary = summary;
    await renderTimeline();
    fireEvent.click(screen.getByLabelText('Unsolo V1'));
    await waitFor(() => {
      expect(appliedOps()).toContainEqual({ op: 'set_track_props', track: 'trk_v1', solo: false });
    });
  });
});

describe('multi-select', () => {
  it('Cmd/Ctrl-click adds a clip to the set; clicking plain replaces it', async () => {
    await renderTimeline();
    fireEvent.click(await screen.findByTestId('clip-c1'));
    fireEvent.click(screen.getByTestId('clip-c2'), { metaKey: true });
    await waitFor(() => {
      expect(screen.getByTestId('clip-c1').className).toContain('selected');
      expect(screen.getByTestId('clip-c2').className).toContain('selected');
    });
    fireEvent.click(screen.getByTestId('clip-c1'));
    await waitFor(() => {
      expect(screen.getByTestId('clip-c2').className).not.toContain('selected');
    });
  });

  it('Shift-click extends across tracks by time, keeping the anchor primary', async () => {
    await renderTimeline();
    fireEvent.click(await screen.findByTestId('clip-c1'));
    fireEvent.click(screen.getByTestId('clip-c2'), { shiftKey: true });
    await waitFor(() => {
      // 0–4 (c1), 4–8 (c2) and the 0–8 audio clip all overlap the range.
      for (const id of ['clip-c1', 'clip-c2', 'clip-a1c']) {
        expect(screen.getByTestId(id).className).toContain('selected');
      }
    });
  });

  it('deletes the whole set in one batch, latest clip first', async () => {
    await renderTimeline();
    fireEvent.click(await screen.findByTestId('clip-c1'));
    fireEvent.click(screen.getByTestId('clip-c2'), { metaKey: true });
    harness.sent.length = 0;
    fireEvent.click(screen.getByLabelText('Delete selected clip (Delete)'));
    await waitFor(() => {
      const deletes = appliedOps().filter((op) => op['op'] === 'delete_clip');
      expect(deletes).toHaveLength(2);
      // Right to left, so a ripple never renames the ground under the next op.
      expect(deletes[0]).toMatchObject({ clip: 'c2' });
      expect(deletes[1]).toMatchObject({ clip: 'c1' });
    });
  });

  it('dragging one member of the set moves every member by the same delta', async () => {
    await renderTimeline();
    fireEvent.click(await screen.findByTestId('clip-c1'));
    fireEvent.click(screen.getByTestId('clip-a1c'), { metaKey: true });
    harness.sent.length = 0;
    await dragChip('clip-c1', 2 * ZOOM); // +2s
    await waitFor(() => {
      const moves = appliedOps().filter((op) => op['op'] === 'move_clip');
      expect(moves).toHaveLength(2);
      expect(moves.map((m) => m['start'])).toEqual([2, 2]);
      expect(new Set(moves.map((m) => m['clip']))).toEqual(new Set(['c1', 'a1c']));
    });
  });
});

describe('clip markers', () => {
  it('draws a clip marker where its clip currently puts it, marked as a clip marker', async () => {
    harness.state.summary = makeSummary({
      markers: [
        { id: 'mk_seq', atSeconds: 2, name: 'Hook', color: 'cyan' },
        { id: 'mk_clip', atSeconds: 1, clip: 'c2', sequenceSeconds: 5, name: 'Punch in', color: 'orange' },
      ],
    });
    await renderTimeline();
    const seq = await screen.findByTestId('marker-mk_seq');
    const onClip = screen.getByTestId('marker-mk_clip');
    expect(seq.getAttribute('data-scope')).toBe('sequence');
    expect(onClip.getAttribute('data-scope')).toBe('clip');
    // Drawn at the SEQUENCE position (5s), not at its stored 1s.
    expect(onClip.style.left).toBe(`${5 * ZOOM}px`);
    expect(onClip.getAttribute('aria-label')).toContain('1.00s into its clip');
  });

  it('the toolbar button pins a marker to the selected clip in CLIP-RELATIVE time', async () => {
    // A sequence marker at 6s is the cheapest way to put the playhead there
    // (clicking a marker seeks) without depending on jsdom layout.
    harness.state.summary = makeSummary({
      markers: [{ id: 'mk_seek', atSeconds: 6, name: 'Seek', color: 'cyan' }],
    });
    await renderTimeline();
    fireEvent.click(await screen.findByTestId('clip-c2')); // 4–8s
    fireEvent.click(screen.getByTestId('marker-mk_seek')); // playhead → 6s
    harness.sent.length = 0;
    fireEvent.click(screen.getByLabelText('Add clip marker at playhead'));
    await waitFor(() => {
      const marks = appliedOps().filter((op) => op['op'] === 'add_marker');
      expect(marks).toHaveLength(1);
      // 6s on the timeline is 2s into a clip that starts at 4s.
      expect(marks[0]).toMatchObject({ clip: 'c2', time: 2 });
    });
  });

  it('refuses when the playhead is outside the selected clip, before sending anything', async () => {
    await renderTimeline();
    fireEvent.click(await screen.findByTestId('clip-c2')); // 4–8s, playhead at 0
    harness.sent.length = 0;
    fireEvent.click(screen.getByLabelText('Add clip marker at playhead'));
    await waitFor(() => {
      expect(screen.getByText('Put the playhead inside the selected clip.')).toBeTruthy();
    });
    expect(appliedOps().filter((op) => op['op'] === 'add_marker')).toHaveLength(0);
  });
});

describe('linked A/V', () => {
  it('links the selected set and unlinks a linked clip', async () => {
    await renderTimeline();
    expect((screen.getByLabelText('Link selected clips') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(await screen.findByTestId('clip-c1'));
    fireEvent.click(screen.getByTestId('clip-a1c'), { metaKey: true });
    fireEvent.click(screen.getByLabelText('Link selected clips'));
    await waitFor(() => {
      expect(appliedOps()).toContainEqual({ op: 'link_clips', clips: ['c1', 'a1c'] });
    });

    const summary = makeSummary();
    summary.tracks[0]!.clips[0]!.link = 'lk_1';
    summary.tracks[1]!.clips[0]!.link = 'lk_1';
    harness.state.summary = summary;
    cleanup();
    await renderTimeline();
    fireEvent.click(await screen.findByTestId('clip-c1'));
    await waitFor(() => {
      expect((screen.getByLabelText('Unlink selected clips') as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(screen.getByLabelText('Unlink selected clips'));
    await waitFor(() => {
      expect(appliedOps()).toContainEqual({ op: 'unlink_clips', clips: ['c1'] });
    });
  });

  it('Alt-drag sends the unlinked override; a plain drag does not', async () => {
    const summary = makeSummary();
    summary.tracks[0]!.clips[0]!.link = 'lk_1';
    summary.tracks[1]!.clips[0]!.link = 'lk_1';
    harness.state.summary = summary;
    await renderTimeline();
    await dragChip('clip-c1', 80, { altKey: true });
    await waitFor(() => {
      expect(appliedOps().filter((op) => op['op'] === 'move_clip')).toContainEqual(
        expect.objectContaining({ unlinked: true }),
      );
    });

    harness.sent.length = 0;
    await dragChip('clip-c1', 160);
    await waitFor(() => {
      const moves = appliedOps().filter((op) => op['op'] === 'move_clip');
      expect(moves).toHaveLength(1);
      expect('unlinked' in moves[0]!).toBe(false);
    });
  });
});

describe('track height presets', () => {
  it('cycles small → medium → large and never sends an op', async () => {
    expect(nextTrackHeight('small')).toBe('medium');
    expect(nextTrackHeight('large')).toBe('small');
    await renderTimeline();
    const row = document.querySelector<HTMLElement>('.tl-row.audio')!;
    expect(row.style.height).toBe(`${TRACK_HEIGHT_PX.audio.medium}px`);

    harness.sent.length = 0;
    fireEvent.click(screen.getByLabelText('Track height for A1 (medium)'));
    await waitFor(() => {
      expect(document.querySelector<HTMLElement>('.tl-row.audio')!.style.height).toBe(
        `${TRACK_HEIGHT_PX.audio.large}px`,
      );
    });
    // View state: nothing reached the command API, and nothing is in the document.
    expect(harness.sent.filter((s) => s.cmd === 'apply_edits')).toHaveLength(0);
  });

  it('remembers the height per project and track', async () => {
    await renderTimeline();
    fireEvent.click(screen.getByLabelText('Track height for A1 (medium)'));
    await waitFor(() => {
      expect(readTrackHeights('proj_grammar')).toEqual({ trk_a1: 'large' });
    });
    expect(readTrackHeights('proj_other')).toEqual({});
  });
});
