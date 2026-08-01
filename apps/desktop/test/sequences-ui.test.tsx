// @vitest-environment jsdom
/**
 * The sequence strip and opening a nest (Doc 01 §4.12 nesting) in the panel.
 *
 * Every assertion is on the ops the timeline sends — the same wire shapes the
 * engine host validates — because "which sequence is open" is document state
 * (see SangamDocument.activeSequence), so switching one is an ordinary edit,
 * not a piece of React state to check.
 */

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TimelineSummary } from '@sangam/engine';
import { ProjectProvider } from '../src/ui/store.tsx';
import { Timeline } from '../src/ui/panels/Timeline.tsx';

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
            { id: 'm_nest', path: 'sequence', kind: 'sequence', durationSeconds: 86400, hasAudio: true },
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

function makeSummary(): TimelineSummary {
  return {
    projectId: 'proj_nest',
    name: 'Nest Test',
    sequenceId: 's_main',
    sequenceName: 'Master',
    sequences: [
      {
        id: 's_main',
        name: 'Master',
        width: 1920,
        height: 1080,
        fps: '30/1',
        durationSeconds: 12,
        trackCount: 1,
        clipCount: 2,
        active: true,
        nests: ['s_short'],
        nestedIn: [],
      },
      {
        id: 's_short',
        name: 'Short 9x16',
        width: 1080,
        height: 1920,
        fps: '30/1',
        durationSeconds: 6,
        trackCount: 1,
        clipCount: 1,
        active: false,
        nests: [],
        nestedIn: ['s_main'],
      },
    ],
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
            id: 'c_nest',
            media: 'm_nest',
            startSeconds: 4,
            durationSeconds: 6,
            inSeconds: 0,
            speed: '1/1',
            hasCrop: false,
            fxCount: 0,
            nestOf: 's_short',
          },
        ],
      },
    ],
    captionTracks: [],
    animations: [],
    transitions: [],
    markers: [],
    marks: { inSeconds: null, outSeconds: null },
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
  globalThis.localStorage?.clear();
});

afterEach(() => {
  cleanup();
});

describe('the sequence strip', () => {
  it('lists every sequence and marks the open one', async () => {
    await renderTimeline();
    const master = await screen.findByTestId('sequence-tab-s_main');
    const short = await screen.findByTestId('sequence-tab-s_short');
    expect(master.getAttribute('aria-selected')).toBe('true');
    expect(short.getAttribute('aria-selected')).toBe('false');
    expect(short.textContent).toBe('Short 9x16');
    // The tooltip carries the format, which is the whole reason two sequences
    // exist for this audience.
    expect(short.getAttribute('title')).toContain('1080x1920');
  });

  it('switching sequences is an ordinary edit, not React state', async () => {
    await renderTimeline();
    fireEvent.click(await screen.findByTestId('sequence-tab-s_short'));
    expect(appliedOps()).toContainEqual({ op: 'set_active_sequence', sequence: 's_short' });
  });

  it('does not re-open the sequence that is already open', async () => {
    await renderTimeline();
    fireEvent.click(await screen.findByTestId('sequence-tab-s_main'));
    expect(appliedOps()).toHaveLength(0);
  });

  it('creates a sequence with a name that is not taken', async () => {
    await renderTimeline();
    fireEvent.click(await screen.findByTestId('new-sequence'));
    expect(appliedOps()).toContainEqual({ op: 'create_sequence', name: 'Sequence' });
  });
});

describe('a nest on the timeline', () => {
  it('is labelled with the sequence it plays, not the virtual media path', async () => {
    await renderTimeline();
    const chip = await screen.findByTestId('clip-c_nest');
    expect(chip.getAttribute('title')).toBe('Short 9x16 (nest)');
  });

  it('opens the inner sequence on double-click, and only selects on a single click', async () => {
    await renderTimeline();
    const chip = await screen.findByTestId('clip-c_nest');
    fireEvent.click(chip, { detail: 1 });
    expect(appliedOps()).toHaveLength(0);
    expect(chip.getAttribute('data-selected')).toBe('true');

    fireEvent.click(chip, { detail: 2 });
    expect(appliedOps()).toContainEqual({ op: 'set_active_sequence', sequence: 's_short' });
  });

  it('leaves an ordinary clip alone on double-click', async () => {
    await renderTimeline();
    fireEvent.click(await screen.findByTestId('clip-c1'), { detail: 2 });
    expect(appliedOps()).toHaveLength(0);
  });
});
