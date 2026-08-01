// @vitest-environment jsdom
/**
 * The Track Matte control in the timeline toolbar.
 *
 * What these pin is not "the popover opens" but the two things that make the
 * control honest: it offers only pairings the ENGINE will accept, and it
 * sends the same `set_clip_props { trackMatte }` op an agent sends. A menu
 * that lists a choice the engine rejects with `matte.chained` is a menu that
 * lies, and the user finds out through an error toast.
 *
 * Same harness as transitions-ui.test.tsx: the real ./api.ts is mocked, so
 * there is no engine and no ffmpeg — assertions run against the ops the panel
 * actually sends.
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TimelineSummary } from '@sangam/engine';
import { ProjectProvider } from '../src/ui/store.tsx';
import { Timeline } from '../src/ui/panels/Timeline.tsx';

const harness = vi.hoisted(() => {
  const sent: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const state: { summary: unknown } = { summary: null };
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
            { id: 'm1', path: '/footage/shot.mp4', kind: 'video', durationSeconds: 8, hasAudio: true, hasProxy: false },
            { id: 'm2', path: '/footage/title.mov', kind: 'video', durationSeconds: 8, hasAudio: false, hasProxy: false },
            { id: 'm3', path: '/footage/late.mp4', kind: 'video', durationSeconds: 8, hasAudio: false, hasProxy: false },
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
      case 'get_frame':
        return { pngBase64: '', widthPx: 2, heightPx: 2, atSeconds: 0 };
      default:
        return {};
    }
  };
  const invokeRaw = async (cmd: string, args: Record<string, unknown>): Promise<unknown> => invoke(cmd, args);
  return { ApiError, invoke, invokeRaw };
});

/**
 * V1 target (0..4s) · V2 title (0..4s, overlapping) · V2 late (5..8s, not
 * overlapping) · V3 chained (0..4s, already matted by something else).
 */
function makeSummary(): TimelineSummary {
  return {
    projectId: 'proj_test',
    name: 'Matte Test',
    settings: { width: 1920, height: 1080, fps: '30/1', sampleRate: 48000 },
    durationSeconds: 8,
    mediaCount: 3,
    tracks: [
      {
        id: 'trk_v1',
        kind: 'video',
        name: 'V1',
        clipCount: 1,
        clips: [
          { id: 'c_target', media: 'm1', startSeconds: 0, durationSeconds: 4, inSeconds: 0, speed: '1/1', hasCrop: false, fxCount: 0 },
        ],
      },
      {
        id: 'trk_v2',
        kind: 'video',
        name: 'V2',
        clipCount: 2,
        clips: [
          { id: 'c_title', media: 'm2', startSeconds: 0, durationSeconds: 4, inSeconds: 0, speed: '1/1', hasCrop: false, fxCount: 0 },
          { id: 'c_late', media: 'm3', startSeconds: 5, durationSeconds: 3, inSeconds: 0, speed: '1/1', hasCrop: false, fxCount: 0 },
        ],
      },
      {
        id: 'trk_v3',
        kind: 'video',
        name: 'V3',
        clipCount: 1,
        clips: [
          {
            id: 'c_chained', media: 'm2', startSeconds: 0, durationSeconds: 4, inSeconds: 0,
            speed: '1/1', hasCrop: false, fxCount: 0,
            trackMatte: { source: 'c_title', mode: 'alpha' },
          },
        ],
      },
    ],
    captionTracks: [],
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

async function openMatte(clipId: string): Promise<void> {
  fireEvent.click(await screen.findByTestId(`clip-${clipId}`));
  fireEvent.click(await screen.findByLabelText('Track matte'));
  await screen.findByLabelText('Layer that cuts this clip');
}

beforeEach(() => {
  harness.sent.length = 0;
  harness.state.summary = makeSummary();
});

afterEach(() => {
  cleanup();
});

describe('Track matte control', () => {
  it('offers only overlapping, un-matted layers on other tracks', async () => {
    await renderTimeline();
    await openMatte('c_target');

    const options = Array.from(
      (screen.getByLabelText('Layer that cuts this clip') as HTMLSelectElement).options,
    ).map((o) => o.value);

    // c_title overlaps 0..4s and is free — the only legal choice.
    expect(options).toContain('c_title');
    // c_late is 5..8s: no overlap, so a matte would leave the layer uncut.
    expect(options).not.toContain('c_late');
    // c_chained is itself matted; the engine refuses chains (matte.chained).
    expect(options).not.toContain('c_chained');
    // …and never the clip itself (matte.self).
    expect(options).not.toContain('c_target');
  });

  it('picking a layer sends set_clip_props with the matte, defaulting to alpha', async () => {
    await renderTimeline();
    await openMatte('c_target');

    fireEvent.change(screen.getByLabelText('Layer that cuts this clip'), {
      target: { value: 'c_title' },
    });

    await waitFor(() => {
      const ops = appliedOps().filter((op) => op['op'] === 'set_clip_props');
      expect(ops).toHaveLength(1);
      expect(ops[0]).toMatchObject({
        op: 'set_clip_props',
        clip: 'c_target',
        trackMatte: { source: 'c_title', mode: 'alpha' },
      });
    });
  });

  it('changing the mode keeps the source, and clearing sends null', async () => {
    await renderTimeline();
    // c_chained already carries a matte, so the mode select is live.
    await openMatte('c_chained');

    const modeSelect = screen.getByLabelText('How the matte layer cuts this clip') as HTMLSelectElement;
    expect(modeSelect.value).toBe('alpha');
    fireEvent.change(modeSelect, { target: { value: 'luma_inverted' } });

    await waitFor(() => {
      const ops = appliedOps().filter((op) => op['op'] === 'set_clip_props');
      expect(ops[0]).toMatchObject({
        trackMatte: { source: 'c_title', mode: 'luma_inverted' },
      });
    });

    fireEvent.change(screen.getByLabelText('Layer that cuts this clip'), { target: { value: '' } });
    await waitFor(() => {
      const ops = appliedOps().filter((op) => op['op'] === 'set_clip_props');
      expect(ops.at(-1)).toMatchObject({ clip: 'c_chained', trackMatte: null });
    });
  });

  it('says so when the selected layer is itself a matte source', async () => {
    // The confusing state: c_title is on top, unmuted, full of picture, and
    // draws nothing. Without a line here that reads as a rendering bug.
    (harness.state.summary as TimelineSummary).tracks[1]!.clips[0]!.mattes = ['c_chained'];
    await renderTimeline();
    await openMatte('c_title');

    expect(screen.getByText(/matte for 1 clip/i)).toBeTruthy();
  });
});
