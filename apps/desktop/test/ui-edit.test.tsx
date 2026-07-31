// @vitest-environment jsdom
/**
 * Edit-workspace UI tests: the Timeline against a scripted in-memory command
 * API (the real ./api.ts is mocked), plus direct unit tests of the pure
 * snapping math. Assertions run against the ops the panel actually sends —
 * the same wire shapes the engine host validates.
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TimelineSummary } from '@sangam/engine';
import { ProjectProvider } from '../src/ui/store.tsx';
import { Timeline } from '../src/ui/panels/Timeline.tsx';
import { snapClipStart, snapPoint } from '../src/ui/hooks/snapping.ts';

/** Default store zoom is 80 px/sec; the header column is 132px wide. */
const ZOOM = 80;
const HEADER_W = 132;

const harness = vi.hoisted(() => {
  const sent: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const state: { summary: unknown } = { summary: null };
  return { sent, state };
});

// The app currently ships with the global keymap off (see
// src/ui/keyboardShortcuts.ts); force it on here so the keymap logic itself
// stays covered for when the switch flips back.
vi.mock('../src/ui/keyboardShortcuts.ts', () => ({ KEYBOARD_SHORTCUTS_ENABLED: true }));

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
      case 'apply_edits': {
        const ops = (args as { ops: Array<{ op: string }> }).ops;
        return {
          ok: true,
          results: ops.map((op) => ({ op: op.op, created: [], warnings: [] })),
          autoSnapshotId: 'snap_test',
        };
      }
      case 'undo':
        return { ok: true };
      case 'get_frame':
        return { pngBase64: '', widthPx: 2, heightPx: 2, atSeconds: 0 };
      default:
        return {};
    }
  };
  return { ApiError, invoke };
});

function makeSummary(): TimelineSummary {
  return {
    projectId: 'proj_test',
    name: 'UI Test',
    settings: { width: 1080, height: 1920, fps: '30/1', sampleRate: 48000 },
    durationSeconds: 6,
    mediaCount: 2,
    tracks: [
      {
        id: 'trk_v1',
        kind: 'video',
        name: 'V1',
        clipCount: 2,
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
          {
            id: 'c2',
            media: 'm2',
            startSeconds: 4,
            durationSeconds: 2,
            inSeconds: 0,
            speed: '1/1',
            hasCrop: false,
            fxCount: 0,
          },
        ],
      },
      { id: 'trk_a1', kind: 'audio', name: 'A1', clipCount: 0, clips: [] },
    ],
    captionTracks: [
      { id: 'cap_1', style: 'karaoke_fill', lang: 'hi-Latn', wordCount: 12, firstWords: 'namaste doston aaj' },
    ],
    animations: [],
    transitions: [],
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

describe('snapping math', () => {
  const base = { edges: [4], playhead: null, pxPerSec: 80 };

  it('returns the input unchanged when nothing is within the threshold', () => {
    const res = snapPoint(2.5, base);
    expect(res.snapped).toBe(false);
    expect(res.time).toBe(2.5);
    expect(res.kind).toBeNull();
  });

  it('snaps to a clip edge within the pixel threshold', () => {
    const res = snapPoint(4.05, base); // 0.05s * 80px = 4px < 8px
    expect(res.snapped).toBe(true);
    expect(res.time).toBe(4);
    expect(res.kind).toBe('clip-edge');
  });

  it('scales the threshold with zoom: same offset misses when zoomed in, hits zoomed out', () => {
    expect(snapPoint(4.5, { ...base, pxPerSec: 80 }).snapped).toBe(false); // 40px away
    const zoomedOut = snapPoint(4.5, { ...base, pxPerSec: 10 }); // 5px away
    expect(zoomedOut.snapped).toBe(true);
    expect(zoomedOut.time).toBe(4);
  });

  it('snaps to the playhead', () => {
    const res = snapPoint(2.06, { edges: [], playhead: 2, pxPerSec: 80 });
    expect(res.snapped).toBe(true);
    expect(res.time).toBe(2);
    expect(res.kind).toBe('playhead');
  });

  it('snaps to whole seconds', () => {
    const res = snapPoint(2.94, { edges: [], playhead: null, pxPerSec: 80 });
    expect(res.snapped).toBe(true);
    expect(res.time).toBe(3);
    expect(res.kind).toBe('second');
  });

  it('prefers a clip edge over a whole second on an exact tie', () => {
    // 3.05 is 4px from both the edge at 3.1 and the second at 3.0.
    const res = snapPoint(3.05, { edges: [3.1], playhead: null, pxPerSec: 80 });
    expect(res.kind).toBe('clip-edge');
    expect(res.time).toBe(3.1);
  });

  it('snapClipStart lets the END edge win when it is closer to a candidate', () => {
    // start 5.10 (8px from second 5.0) vs end 6.53 (2.4px from edge 6.5).
    const res = snapClipStart(5.1, 1.43, { edges: [6.5], playhead: null, pxPerSec: 80 });
    expect(res.snapped).toBe(true);
    expect(res.time).toBeCloseTo(6.5 - 1.43, 9);
  });

  it('snapClipStart returns the input when neither edge finds a candidate', () => {
    const res = snapClipStart(2.4, 1, { edges: [], playhead: null, pxPerSec: 80, thresholdPx: 4 });
    expect(res.snapped).toBe(false);
    expect(res.time).toBe(2.4);
  });
});

describe('Timeline panel', () => {
  it('renders tracks, clips and the caption chip from the summary', async () => {
    await renderTimeline();
    expect(screen.getByText('A1')).toBeTruthy();
    await screen.findByText('intro.mp4'); // labels arrive with list_media
    expect(screen.getByText('beach.mp4')).toBeTruthy();
    const captionChip = screen.getByTestId('clip-cap_1');
    expect(captionChip.className).toContain('caption');
    expect(screen.getByText('karaoke_fill · 12 words')).toBeTruthy();
  });

  it('click selects a clip', async () => {
    await renderTimeline();
    const chip = await screen.findByTestId('clip-c1');
    expect(chip.getAttribute('data-selected')).toBe('false');
    fireEvent.click(chip);
    expect(chip.getAttribute('data-selected')).toBe('true');
    // Selecting another clip moves the selection.
    fireEvent.click(screen.getByTestId('clip-c2'));
    expect(screen.getByTestId('clip-c2').getAttribute('data-selected')).toBe('true');
    expect(screen.getByTestId('clip-c1').getAttribute('data-selected')).toBe('false');
  });

  it('razor click sends split_clip at the clicked time', async () => {
    await renderTimeline();
    fireEvent.click(screen.getByLabelText('Razor tool (C)'));
    const chip = await screen.findByTestId('clip-c1');
    // jsdom rects are all at 0, so time = (clientX - HEADER_W) / zoom.
    fireEvent.click(chip, { clientX: HEADER_W + 1.5 * ZOOM });
    await waitFor(() => {
      const splits = appliedOps().filter((op) => op['op'] === 'split_clip');
      expect(splits).toHaveLength(1);
      expect(splits[0]).toMatchObject({ op: 'split_clip', clip: 'c1', at: 1.5 });
    });
  });

  it('razor click outside the clip bounds sends nothing', async () => {
    await renderTimeline();
    fireEvent.click(screen.getByLabelText('Razor tool (C)'));
    const chip = await screen.findByTestId('clip-c2'); // spans 4..6s
    fireEvent.click(chip, { clientX: HEADER_W + 1.0 * ZOOM }); // 1.0s — not inside c2
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(appliedOps().filter((op) => op['op'] === 'split_clip')).toHaveLength(0);
  });

  it('Delete sends delete_clip; Shift+Delete ripples', async () => {
    await renderTimeline();
    fireEvent.click(await screen.findByTestId('clip-c2'));
    fireEvent.keyDown(window, { key: 'Delete' });
    await waitFor(() => {
      const dels = appliedOps().filter((op) => op['op'] === 'delete_clip');
      expect(dels).toHaveLength(1);
      expect(dels[0]).toMatchObject({ op: 'delete_clip', clip: 'c2', ripple: false });
    });
    // Deleting clears the selection; re-select for the ripple variant.
    fireEvent.click(await screen.findByTestId('clip-c2'));
    fireEvent.keyDown(window, { key: 'Delete', shiftKey: true });
    await waitFor(() => {
      const dels = appliedOps().filter((op) => op['op'] === 'delete_clip');
      expect(dels).toHaveLength(2);
      expect(dels[1]).toMatchObject({ op: 'delete_clip', clip: 'c2', ripple: true });
    });
  });

  it('Delete without a selection sends nothing', async () => {
    await renderTimeline();
    fireEvent.keyDown(window, { key: 'Delete' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(appliedOps().filter((op) => op['op'] === 'delete_clip')).toHaveLength(0);
  });
});

describe('bin → timeline drop', () => {
  const dragPayload = { mediaId: 'm2', kind: 'video', name: 'beach.mp4', durationSeconds: 6 };
  const dt = (payload: unknown) => ({
    getData: (type: string) => (type === 'application/x-sangam-media' ? JSON.stringify(payload) : ''),
    dropEffect: 'none',
    types: ['application/x-sangam-media'],
  });
  const videoLane = (): Element => document.querySelector('.tl-row.video .tl-lane')!;
  /** fireEvent.drop drops clientX in jsdom — build a real MouseEvent instead. */
  const fireDrop = (el: Element, type: string, payload: unknown, clientX: number): void => {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX });
    Object.defineProperty(event, 'dataTransfer', { value: dt(payload) });
    fireEvent(el, event);
  };

  it('dropping a bin video onto a video lane adds a clip at the pointer time', async () => {
    await renderTimeline();
    window.dispatchEvent(new CustomEvent('sangam:media-drag', { detail: dragPayload }));
    fireDrop(videoLane(), 'drop', dragPayload, HEADER_W + 2.0 * ZOOM);
    await waitFor(() => {
      const adds = appliedOps().filter((op) => op['op'] === 'add_clip');
      expect(adds).toHaveLength(1);
      expect(adds[0]).toMatchObject({ op: 'add_clip', track: 'trk_v1', media: 'm2', start: 2 });
    });
    window.dispatchEvent(new CustomEvent('sangam:media-drag', { detail: null }));
  });

  it('audio media is refused by a video lane', async () => {
    await renderTimeline();
    const audio = { mediaId: 'm3', kind: 'audio', name: 'song.mp3', durationSeconds: 30 };
    window.dispatchEvent(new CustomEvent('sangam:media-drag', { detail: audio }));
    fireDrop(videoLane(), 'drop', audio, HEADER_W + 1.0 * ZOOM);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(appliedOps().filter((op) => op['op'] === 'add_clip')).toHaveLength(0);
    window.dispatchEvent(new CustomEvent('sangam:media-drag', { detail: null }));
  });

  it('dragging over a matching lane shows a duration-sized ghost', async () => {
    await renderTimeline();
    window.dispatchEvent(new CustomEvent('sangam:media-drag', { detail: dragPayload }));
    fireDrop(videoLane(), 'dragover', dragPayload, HEADER_W + 1.0 * ZOOM);
    await waitFor(() => {
      const ghost = document.querySelector<HTMLElement>('.tl-row.video .tl-ghost');
      expect(ghost).not.toBeNull();
      expect(ghost!.style.width).toBe(`${6 * ZOOM}px`);
    });
    window.dispatchEvent(new CustomEvent('sangam:media-drag', { detail: null }));
  });
});

describe('crop controls', () => {
  it('commits a set_clip_props crop op from the toolbar popover', async () => {
    await renderTimeline();
    fireEvent.click(await screen.findByTestId('clip-c1'));
    fireEvent.click(await screen.findByLabelText('Crop controls'));

    const radius = await screen.findByLabelText('Crop radius pixels');
    fireEvent.change(radius, { target: { value: '120' } });
    fireEvent.mouseUp(radius);
    await waitFor(() => {
      const sets = appliedOps().filter((op) => op['op'] === 'set_clip_props');
      expect(sets).toHaveLength(1);
      expect(sets[0]).toMatchObject({
        op: 'set_clip_props',
        clip: 'c1',
        crop: { left: 0, top: 0, right: 0, bottom: 0, radius: 120 },
      });
    });

    const left = screen.getByLabelText('Crop left percent');
    fireEvent.change(left, { target: { value: '10' } });
    fireEvent.mouseUp(left);
    await waitFor(() => {
      const sets = appliedOps().filter((op) => op['op'] === 'set_clip_props');
      expect(sets).toHaveLength(2);
      expect((sets[1] as { crop: Record<string, unknown> }).crop).toMatchObject({ left: 0.1, radius: 120 });
    });
  });

  it('zeroing everything sends crop: null (remove)', async () => {
    await renderTimeline();
    fireEvent.click(await screen.findByTestId('clip-c1'));
    fireEvent.click(await screen.findByLabelText('Crop controls'));
    const radius = await screen.findByLabelText('Crop radius pixels');
    fireEvent.change(radius, { target: { value: '0' } });
    fireEvent.mouseUp(radius);
    await waitFor(() => {
      const sets = appliedOps().filter((op) => op['op'] === 'set_clip_props');
      expect(sets).toHaveLength(1);
      expect(sets[0]!['crop']).toBeNull();
    });
  });
});

describe('slip and slide tools', () => {
  const dragChip = async (chipId: string, dxPx: number): Promise<void> => {
    const chip = await screen.findByTestId(chipId);
    // jsdom's synthesized PointerEvent fallback leaves button undefined, which
    // trips the button!==0 guard — dispatch a real MouseEvent instead.
    chip.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 400 }));
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 400 + dxPx }));
    window.dispatchEvent(new MouseEvent('pointerup'));
  };

  it('slip tool drag commits slip_clip with the dragged delta', async () => {
    await renderTimeline();
    fireEvent.click(screen.getByLabelText('Slip tool'));
    await dragChip('clip-c1', 80); // 80px @ 80px/s = +1s
    await waitFor(() => {
      const slips = appliedOps().filter((op) => op['op'] === 'slip_clip');
      expect(slips).toHaveLength(1);
      expect(slips[0]).toMatchObject({ op: 'slip_clip', clip: 'c1', delta: 1 });
    });
  });

  it('slip delta clamps to the source handles (c1 has no in-handle)', async () => {
    await renderTimeline();
    fireEvent.click(screen.getByLabelText('Slip tool'));
    await dragChip('clip-c1', -80); // in=0 → min delta 0 → no-op
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(appliedOps().filter((op) => op['op'] === 'slip_clip')).toHaveLength(0);
  });

  it('slide tool drag commits slide_clip, clamped by the next neighbor', async () => {
    await renderTimeline();
    fireEvent.click(screen.getByLabelText('Slide tool'));
    await dragChip('clip-c1', 80); // +1s, c2 (2s) survives
    await waitFor(() => {
      const slides = appliedOps().filter((op) => op['op'] === 'slide_clip');
      expect(slides).toHaveLength(1);
      expect(slides[0]).toMatchObject({ op: 'slide_clip', clip: 'c1', delta: 1 });
    });
    // Way past c2's duration: clamps to just under 2s rather than collapsing it.
    await dragChip('clip-c1', 800);
    await waitFor(() => {
      const slides = appliedOps().filter((op) => op['op'] === 'slide_clip');
      expect(slides).toHaveLength(2);
      const delta = (slides[1] as { delta: number }).delta;
      expect(delta).toBeGreaterThan(1.9);
      expect(delta).toBeLessThan(2);
    });
  });
});
