// @vitest-environment jsdom
/**
 * The second Doc 01 §4.12 wave in the panel: track targeting and solo,
 * multi-select, clip markers, linked A/V and track-height presets — plus the
 * third wave's three gestures (marquee selection, multi-clip trimming, and the
 * A/V split a bin drop asks for). Every assertion is on the ops the timeline
 * sends — the same wire shapes the engine host validates — except the heights
 * and the marquee, which are deliberately NOT ops (a selection is host state,
 * reported through set_selection).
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
    sequenceId: 's_main',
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

/**
 * jsdom lays nothing out, so the marquee's vertical hit test needs a geometry
 * to work against: canvas at the origin, V1 rows 0-60px, A1 60-120px. The
 * rectangle maths itself is covered in marquee-trim.test.ts.
 */
function layoutRows(): void {
  const box = (top: number, bottom: number): DOMRect =>
    ({
      top, bottom, left: 0, right: 4000, width: 4000, height: bottom - top, x: 0, y: top,
      toJSON: () => ({}),
    }) as DOMRect;
  const canvas = document.querySelector<HTMLElement>('.tl-canvas')!;
  canvas.getBoundingClientRect = () => box(0, 400);
  document.querySelectorAll<HTMLElement>('.tl-row.video, .tl-row.audio').forEach((row, i) => {
    row.getBoundingClientRect = () => box(i * 60, i * 60 + 60);
  });
}

/** Rubber-band from (x0,y0) to (x1,y1) on a lane, in client pixels. */
function marquee(
  laneTestId: string,
  from: { x: number; y: number },
  to: { x: number; y: number },
  init: MouseEventInit = {},
): void {
  const lane = screen.getByTestId(laneTestId);
  lane.dispatchEvent(
    new MouseEvent('pointerdown', {
      bubbles: true, cancelable: true, button: 0, clientX: from.x, clientY: from.y, ...init,
    }),
  );
  window.dispatchEvent(new MouseEvent('pointermove', { clientX: to.x, clientY: to.y }));
  window.dispatchEvent(new MouseEvent('pointerup'));
}

/** Grab a chip's trim handle and drag it, leaving the pointer DOWN. */
function beginTrim(chipId: string, edge: 'in' | 'out', dxPx: number, init: MouseEventInit = {}): void {
  const handle = screen.getByTestId(chipId).querySelector(`.tl-trim.${edge}`)!;
  handle.dispatchEvent(
    new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 400, ...init }),
  );
  window.dispatchEvent(new MouseEvent('pointermove', { clientX: 400 + dxPx }));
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

describe('the mixer strip', () => {
  /**
   * The one-command-API rule for the mixer: `set_track_props { gainDb, pan,
   * output }` is reachable from Claude, so it has to be reachable here. The
   * strip is a second header ROW rather than three more icons, and it appears
   * only on an audio track at LARGE height — the header is 132px and already
   * carries four controls.
   */
  async function growA1(): Promise<void> {
    await renderTimeline();
    fireEvent.click(screen.getByLabelText('Track height for A1 (medium)'));
    await screen.findByLabelText('A1 fader, in decibels');
  }

  it('is absent until there is room for it', async () => {
    await renderTimeline();
    // Medium height: no strip. A fader crushed into a 132px row beside four
    // icons is how a header stops being readable.
    expect(screen.queryByLabelText('A1 fader, in decibels')).toBeNull();
    // …and never on a VIDEO track, which has no fader to show.
    expect(screen.queryByLabelText('V1 fader, in decibels')).toBeNull();
  });

  it('sends set_track_props for the fader and the pan', async () => {
    await growA1();
    harness.sent.length = 0;

    fireEvent.change(screen.getByLabelText('A1 fader, in decibels'), { target: { value: '-6' } });
    await waitFor(() => expect(appliedOps().length).toBeGreaterThan(0));
    expect(appliedOps()[0]).toMatchObject({ op: 'set_track_props', track: 'trk_a1', gainDb: -6 });

    harness.sent.length = 0;
    fireEvent.change(screen.getByLabelText('A1 pan, -100 left to +100 right'), { target: { value: '50' } });
    await waitFor(() => expect(appliedOps().length).toBeGreaterThan(0));
    expect(appliedOps()[0]).toMatchObject({ op: 'set_track_props', track: 'trk_a1', pan: 50 });
  });

  it('lists the buses to route into, and null means the master mix', async () => {
    harness.state.summary = makeSummary({
      tracks: [
        ...makeSummary().tracks,
        {
          id: 'trk_bus', kind: 'audio', name: 'Dialogue', muted: false, locked: false,
          solo: false, targeted: false, bus: true, clipCount: 0, clips: [],
        },
      ],
    });
    await growA1();
    const route = screen.getByLabelText('Where A1 goes: the master mix or a submix') as HTMLSelectElement;
    expect([...route.options].map((o) => o.text)).toEqual(['Master', 'Dialogue']);

    harness.sent.length = 0;
    fireEvent.change(route, { target: { value: 'trk_bus' } });
    await waitFor(() => expect(appliedOps().length).toBeGreaterThan(0));
    expect(appliedOps()[0]).toMatchObject({ op: 'set_track_props', track: 'trk_a1', output: 'trk_bus' });

    harness.sent.length = 0;
    fireEvent.change(route, { target: { value: '' } });
    await waitFor(() => expect(appliedOps().length).toBeGreaterThan(0));
    // null, not '' — the op distinguishes "to the master" from "unchanged".
    expect(appliedOps()[0]).toMatchObject({ op: 'set_track_props', track: 'trk_a1', output: null });
  });

  it('a bus has a fader but nothing to route itself into', async () => {
    harness.state.summary = makeSummary({
      tracks: [
        ...makeSummary().tracks,
        {
          id: 'trk_bus', kind: 'audio', name: 'Dialogue', muted: false, locked: false,
          solo: false, targeted: false, bus: true, clipCount: 0, clips: [],
        },
      ],
    });
    await renderTimeline();
    fireEvent.click(screen.getByLabelText('Track height for Dialogue (medium)'));
    await screen.findByLabelText('Dialogue fader, in decibels');
    // A bus routing into itself is refused by the engine; not offering the
    // control is the version of that the user never has to discover.
    expect(screen.queryByLabelText('Where Dialogue goes: the master mix or a submix')).toBeNull();
  });
});

describe('modifier clicks survive a REAL pointer sequence', () => {
  /**
   * A browser click is pointerdown + pointerup + click; jsdom's fireEvent.click
   * is only the last of the three, which is exactly why this bug shipped. The
   * pointerdown handler used to replace the selection, so a Cmd-click toggled
   * off the clip it had just selected — found by driving Chromium.
   */
  function realClick(chipId: string, init: MouseEventInit = {}): void {
    const chip = screen.getByTestId(chipId);
    for (const type of ['pointerdown', 'pointerup', 'click']) {
      chip.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...init }));
    }
    window.dispatchEvent(new MouseEvent('pointerup'));
  }

  it('Cmd/Ctrl-click ADDS to the set instead of cancelling itself out', async () => {
    await renderTimeline();
    realClick('clip-c1');
    await waitFor(() => expect(screen.getByTestId('clip-c1').className).toContain('selected'));
    realClick('clip-c2', { metaKey: true });
    await waitFor(() => {
      expect(screen.getByTestId('clip-c1').className).toContain('selected');
      expect(screen.getByTestId('clip-c2').className).toContain('selected');
    });
  });

  it('Shift-click extends from the ANCHOR, not from the clip just pressed', async () => {
    await renderTimeline();
    realClick('clip-c1'); // 0-4s is the anchor
    await waitFor(() => expect(screen.getByTestId('clip-c1').className).toContain('selected'));
    realClick('clip-c2', { shiftKey: true }); // 4-8s
    await waitFor(() => {
      // The 0-8s audio clip overlaps the anchor→target range, so it joins too.
      for (const id of ['clip-c1', 'clip-c2', 'clip-a1c']) {
        expect(screen.getByTestId(id).className).toContain('selected');
      }
    });
  });
});

describe('marquee selection', () => {
  it('rubber-bands over the lanes and selects every clip it touches', async () => {
    await renderTimeline();
    layoutRows();
    // 0s -> 6s across both rows: c1 (0-4), c2 (4-8) and the audio clip.
    marquee('lane-trk_v1', { x: 132, y: 5 }, { x: 132 + 6 * ZOOM, y: 100 });
    await waitFor(() => {
      for (const id of ['clip-c1', 'clip-c2', 'clip-a1c']) {
        expect(screen.getByTestId(id).className).toContain('selected');
      }
    });
    // A selection is not a document change: nothing was sent to apply_edits.
    expect(harness.sent.filter((s) => s.cmd === 'apply_edits')).toHaveLength(0);
  });

  it('is a rectangle in both axes, and shift ADDS to what was selected', async () => {
    await renderTimeline();
    layoutRows();
    // Band over the audio row only.
    marquee('lane-trk_a1', { x: 132, y: 70 }, { x: 132 + 6 * ZOOM, y: 110 });
    await waitFor(() => {
      expect(screen.getByTestId('clip-a1c').className).toContain('selected');
      expect(screen.getByTestId('clip-c1').className).not.toContain('selected');
    });
    marquee('lane-trk_v1', { x: 132, y: 5 }, { x: 132 + 2 * ZOOM, y: 50 }, { shiftKey: true });
    await waitFor(() => {
      expect(screen.getByTestId('clip-c1').className).toContain('selected');
      expect(screen.getByTestId('clip-a1c').className).toContain('selected');
    });
  });

  it('leaves LOCKED clips out of the set and says how many', async () => {
    const summary = makeSummary();
    summary.tracks[0]!.locked = true;
    harness.state.summary = summary;
    await renderTimeline();
    layoutRows();
    marquee('lane-trk_a1', { x: 132, y: 5 }, { x: 132 + 8 * ZOOM, y: 110 });
    await waitFor(() => {
      expect(screen.getByTestId('clip-a1c').className).toContain('selected');
      expect(screen.getByTestId('clip-c1').className).not.toContain('selected');
      expect(screen.getByText('2 clips on locked tracks were not selected.')).toBeTruthy();
    });
  });

  it('a click on empty lane space with no drag clears the selection', async () => {
    await renderTimeline();
    layoutRows();
    fireEvent.click(await screen.findByTestId('clip-c1'));
    await waitFor(() => expect(screen.getByTestId('clip-c1').className).toContain('selected'));
    marquee('lane-trk_v1', { x: 900, y: 20 }, { x: 900, y: 20 });
    await waitFor(() => {
      expect(screen.getByTestId('clip-c1').className).not.toContain('selected');
    });
  });
});

describe('multi-clip trimming', () => {
  it('trims every selected clip by the same delta in ONE batch', async () => {
    await renderTimeline();
    fireEvent.click(await screen.findByTestId('clip-c1'));
    fireEvent.click(screen.getByTestId('clip-c2'), { metaKey: true });
    harness.sent.length = 0;
    beginTrim('clip-c2', 'out', -1 * ZOOM);
    window.dispatchEvent(new MouseEvent('pointerup'));
    await waitFor(() => {
      const trims = appliedOps().filter((op) => op['op'] === 'trim_clip');
      expect(trims).toHaveLength(2);
      // c1 ends at 4 and c2 at 8; both edges move by exactly -1s.
      expect(trims).toContainEqual({ op: 'trim_clip', clip: 'c1', edge: 'out', to: 3, ripple: false });
      expect(trims).toContainEqual({ op: 'trim_clip', clip: 'c2', edge: 'out', to: 7, ripple: false });
    });
    // One apply_edits call: the batch is all-or-nothing.
    expect(harness.sent.filter((s) => s.cmd === 'apply_edits')).toHaveLength(1);
  });

  it('clamps to what the whole set can take, and the readout says "limited"', async () => {
    await renderTimeline();
    fireEvent.click(await screen.findByTestId('clip-c1'));
    fireEvent.click(screen.getByTestId('clip-c2'), { metaKey: true });
    harness.sent.length = 0;
    // c1 cannot grow: c2 sits against its out edge and does not move.
    beginTrim('clip-c2', 'out', 2 * ZOOM);
    await waitFor(() => {
      const readout = screen.getByTestId('trim-readout').textContent ?? '';
      expect(readout).toContain('2 clips');
      expect(readout).toContain('limited');
      expect(readout).toContain('+0.00s');
    });
    window.dispatchEvent(new MouseEvent('pointerup'));
    await waitFor(() => {
      expect(appliedOps().filter((op) => op['op'] === 'trim_clip')).toHaveLength(0);
    });
  });

  it('draws a ghost per participating clip, not just the one being dragged', async () => {
    await renderTimeline();
    fireEvent.click(await screen.findByTestId('clip-c1'));
    fireEvent.click(screen.getByTestId('clip-c2'), { metaKey: true });
    beginTrim('clip-c2', 'out', -1 * ZOOM);
    await waitFor(() => {
      expect(screen.getByTestId('ghost-c1').style.width).toBe(`${3 * ZOOM}px`);
      expect(screen.getByTestId('ghost-c2').style.width).toBe(`${3 * ZOOM}px`);
    });
    window.dispatchEvent(new MouseEvent('pointerup'));
  });

  it('still trims one clip when only one is selected', async () => {
    await renderTimeline();
    fireEvent.click(await screen.findByTestId('clip-c2'));
    harness.sent.length = 0;
    beginTrim('clip-c2', 'out', -1 * ZOOM);
    window.dispatchEvent(new MouseEvent('pointerup'));
    await waitFor(() => {
      expect(appliedOps().filter((op) => op['op'] === 'trim_clip')).toEqual([
        { op: 'trim_clip', clip: 'c2', edge: 'out', to: 7, ripple: false },
      ]);
    });
  });
});

describe('A/V split on a bin drop', () => {
  it('asks for the linked pair on a video lane, through the ordinary add_clip op', async () => {
    await renderTimeline();
    const payload = JSON.stringify({ mediaId: 'm1', kind: 'video', name: 'intro.mp4' });
    fireEvent.drop(screen.getByTestId('lane-trk_v1'), {
      clientX: 132,
      dataTransfer: { getData: () => payload },
    });
    await waitFor(() => {
      expect(appliedOps()).toContainEqual(
        expect.objectContaining({ op: 'add_clip', track: 'trk_v1', media: 'm1', linkAudio: true }),
      );
    });
  });

  it('does NOT ask for it when the drop lands on an audio lane', async () => {
    await renderTimeline();
    const payload = JSON.stringify({ mediaId: 'm2', kind: 'audio', name: 'music.wav' });
    fireEvent.drop(screen.getByTestId('lane-trk_a1'), {
      clientX: 132,
      dataTransfer: { getData: () => payload },
    });
    await waitFor(() => {
      const adds = appliedOps().filter((op) => op['op'] === 'add_clip');
      expect(adds).toHaveLength(1);
      expect('linkAudio' in adds[0]!).toBe(false);
    });
  });

  it('sets the sequence start timecode from the playhead readout', async () => {
    /*
     * The readout is the control, because there is no sequence-settings
     * surface in the app yet and an editor already looks here for the number.
     *
     * The interesting half is what it sends: 00:00:00:00 clears the field
     * rather than storing a zero, because "unset" and "starts at zero" are the
     * same picture and only one of them should survive a round trip.
     */
    await renderTimeline();
    fireEvent.click(screen.getByLabelText('Playhead timecode, and the sequence start'));

    const box = await screen.findByLabelText('Sequence starts at');
    fireEvent.change(box, { target: { value: '01:00:00:00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Set' }));

    await waitFor(() => {
      const ops = appliedOps().filter((op) => op['op'] === 'set_sequence_props');
      expect(ops).toHaveLength(1);
      expect(ops[0]).toMatchObject({ sequence: 's_main', startTimecode: '01:00:00:00' });
    });

    fireEvent.click(screen.getByLabelText('Playhead timecode, and the sequence start'));
    fireEvent.change(await screen.findByLabelText('Sequence starts at'), {
      target: { value: '00:00:00:00' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Set' }));
    await waitFor(() => {
      const ops = appliedOps().filter((op) => op['op'] === 'set_sequence_props');
      expect(ops.at(-1)).toMatchObject({ startTimecode: null });
    });
  });
});
