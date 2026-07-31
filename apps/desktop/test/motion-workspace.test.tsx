// @vitest-environment jsdom
/**
 * MotionWorkspace render + ops tests: mocks ../src/ui/api.ts with a scripted
 * command map (same harness pattern as color-workspace.test.tsx) and asserts
 * on the apply_edits ops that actually go out — the stopwatch's
 * add_effect(transform) + set_animation pair, value edits that upsert a
 * keyframe into an existing curve, deletion, and the lane geometry.
 *
 * Selection normally comes from the Edit timeline, so a tiny Harness
 * component drives the store's setSelectedClipId; the playhead is moved
 * through the real <Viewer/> transport the workspace renders.
 */

import { useEffect } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TimelineSummary } from '@sangam/engine';
import { ProjectProvider, useProject } from '../src/ui/store.tsx';
import { MotionWorkspace } from '../src/ui/panels/MotionWorkspace.tsx';

function b64(value: unknown): string {
  return btoa(JSON.stringify(value));
}

const harness = vi.hoisted(() => {
  const sent: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const state: { summary: unknown; doc: Record<string, unknown> | null } = { summary: null, doc: null };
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
      case 'poll_state':
        return { seq: 1, visionSeq: 0 };
      case 'read_preview_file':
        return { base64: b64(harness.state.doc ?? {}), mimeType: 'application/json' };
      case 'get_frame':
        return { pngBase64: 'AAAA', widthPx: 960, heightPx: 540, atSeconds: Number(args['at']), quality: 'full' };
      case 'apply_edits': {
        const ops = (args['ops'] ?? []) as Array<Record<string, unknown>>;
        return {
          ok: true,
          results: ops.map((op) => ({
            op: String(op['op']),
            created: op['op'] === 'add_effect' ? ['fx_new1'] : [],
            warnings: [],
          })),
        };
      }
      case 'set_effect_params':
        return { ok: true };
      default:
        return {};
    }
  };
  const invokeRaw = async (cmd: string, args: Record<string, unknown>): Promise<unknown> => invoke(cmd, args);
  return { ApiError, invoke, invokeRaw };
});

type SummaryAnimation = TimelineSummary['animations'][number];

function makeSummary(animations: SummaryAnimation[] = [], fxCount = 0): TimelineSummary {
  return {
    projectId: 'proj_test',
    name: 'Motion Test',
    settings: { width: 1080, height: 1920, fps: '30/1', sampleRate: 48000 },
    durationSeconds: 8,
    mediaCount: 1,
    tracks: [
      {
        id: 'trk_v1',
        kind: 'video',
        name: 'V1',
        clipCount: 1,
        clips: [
          {
            id: 'c1',
            media: 'm1',
            startSeconds: 0,
            durationSeconds: 8,
            inSeconds: 0,
            speed: '1/1',
            hasCrop: false,
            fxCount,
          },
        ],
      },
    ],
    captionTracks: [],
    animations,
    transitions: [],
  };
}

function baseDoc(fx: string[], effects: Record<string, unknown>): Record<string, unknown> {
  return {
    version: 1,
    id: 'proj_test',
    name: 'Motion Test',
    settings: { width: 1080, height: 1920, fps: { num: 30, den: 1 }, sampleRate: 48000 },
    media: {},
    tracks: [],
    clips: {
      c1: {
        id: 'c1',
        track: 'trk_v1',
        media: 'm1',
        in: { num: 0, den: 1 },
        dur: { num: 8, den: 1 },
        start: { num: 0, den: 1 },
        fx,
        speed: { num: 1, den: 1 },
        volume: 1,
      },
    },
    effects,
    captionTracks: [],
  };
}

const TRANSFORM_EFFECT = {
  id: 'fx_t1',
  type: 'transform',
  params: { x: 0, y: 0, scale: 100, rotation: 0, opacity: 100 },
};

/** An animation on the transform effect above. */
function anim(param: string, keyframes: Array<{ atSeconds: number; value: number; ease?: string }>): SummaryAnimation {
  return {
    id: `anim_${param}`,
    effect: 'fx_t1',
    param,
    clip: 'c1',
    keyframes: keyframes.map((k) => ({ atSeconds: k.atSeconds, value: k.value, ease: k.ease ?? 'linear' })),
  };
}

function Harness({ clipId }: { clipId: string | null }) {
  const { setSelectedClipId } = useProject();
  useEffect(() => {
    setSelectedClipId(clipId);
  }, [clipId, setSelectedClipId]);
  return <MotionWorkspace />;
}

async function renderWorkspace(clipId: string | null): Promise<void> {
  render(
    <ProjectProvider>
      <Harness clipId={clipId} />
    </ProjectProvider>,
  );
  await screen.findByText('Keyframes');
}

/** The properties panel is disabled until the project.sangam read settles. */
async function waitForControls(label: string): Promise<HTMLInputElement> {
  const input = (await screen.findByLabelText(label)) as HTMLInputElement;
  await waitFor(() => expect(input.disabled).toBe(false));
  return input;
}

/** Move the playhead with the Viewer transport the workspace embeds. */
async function stepForwardSeconds(times: number): Promise<void> {
  const button = await screen.findByLabelText('Step forward 1 second');
  for (let i = 0; i < times; i++) fireEvent.click(button);
}

function editsWithOp(op: string): Array<Record<string, unknown>> {
  return harness.sent
    .filter((s) => s.cmd === 'apply_edits')
    .flatMap((s) => (s.args['ops'] ?? []) as Array<Record<string, unknown>>)
    .filter((o) => o['op'] === op);
}

beforeEach(() => {
  harness.sent.length = 0;
  harness.state.summary = makeSummary();
  harness.state.doc = baseDoc([], {});
});

afterEach(() => {
  cleanup();
});

describe('MotionWorkspace', () => {
  it('shows an honest empty state when nothing is selected', async () => {
    await renderWorkspace(null);
    expect(await screen.findByText('Select a clip in the Edit timeline to animate it.')).toBeTruthy();
    expect(screen.getByText(/Nothing animated on this clip yet|No clip selected/)).toBeTruthy();
    // No property rows without a clip.
    expect(screen.queryByLabelText('Opacity')).toBeNull();
  });

  it('renders the five Transform rows for a selected clip', async () => {
    await renderWorkspace('c1');
    await waitForControls('Opacity');
    for (const label of ['Position X', 'Position Y', 'Scale', 'Rotation', 'Opacity']) {
      expect(screen.getByLabelText(label)).toBeTruthy();
      expect(screen.getByLabelText(`Animate ${label}`)).toBeTruthy();
    }
    // Static params come from the document (none here → the defaults).
    expect((screen.getByLabelText('Opacity') as HTMLInputElement).value).toBe('100');
    expect((screen.getByLabelText('Scale') as HTMLInputElement).value).toBe('100');
  });

  it('stopwatch ON adds the transform effect, then keys it at the playhead-relative time', async () => {
    await renderWorkspace('c1');
    await waitForControls('Opacity');
    await stepForwardSeconds(2);

    fireEvent.click(screen.getByLabelText('Animate Opacity'));

    await waitFor(() => expect(editsWithOp('set_animation').length).toBe(1));

    const added = editsWithOp('add_effect');
    expect(added).toHaveLength(1);
    expect(added[0]?.['type']).toBe('transform');
    expect(added[0]?.['clip']).toBe('c1');
    expect(added[0]?.['params']).toMatchObject({ x: 0, y: 0, scale: 100, rotation: 0, opacity: 100 });

    const set = editsWithOp('set_animation')[0]!;
    expect(set['effect']).toBe('fx_new1');
    expect(set['param']).toBe('opacity');
    expect(set['keyframes']).toEqual([{ t: 2, value: 100, ease: 'linear' }]);
  });

  it('editing a value at a new playhead time keeps the existing keyframe and adds the new one', async () => {
    harness.state.summary = makeSummary([anim('opacity', [{ atSeconds: 0, value: 100 }])], 1);
    harness.state.doc = baseDoc(['fx_t1'], { fx_t1: TRANSFORM_EFFECT });

    await renderWorkspace('c1');
    const input = await waitForControls('Opacity');
    // The stopwatch reads as armed off the summary's animation.
    await waitFor(() => expect(screen.getByLabelText('Animate Opacity').getAttribute('aria-pressed')).toBe('true'));

    await stepForwardSeconds(1);
    fireEvent.change(input, { target: { value: '20' } });
    fireEvent.blur(input);

    await waitFor(() => expect(editsWithOp('set_animation').length).toBe(1));
    const set = editsWithOp('set_animation')[0]!;
    expect(set['effect']).toBe('fx_t1');
    expect(set['param']).toBe('opacity');
    expect(set['keyframes']).toEqual([
      { t: 0, value: 100, ease: 'linear' },
      { t: 1, value: 20, ease: 'linear' },
    ]);
    // No second transform effect was stacked on the clip.
    expect(editsWithOp('add_effect')).toHaveLength(0);
  });

  it('selecting a keyframe and pressing Delete rewrites the curve without it', async () => {
    harness.state.summary = makeSummary(
      [
        anim('opacity', [
          { atSeconds: 0, value: 0 },
          { atSeconds: 4, value: 100 },
        ]),
      ],
      1,
    );
    harness.state.doc = baseDoc(['fx_t1'], { fx_t1: TRANSFORM_EFFECT });

    await renderWorkspace('c1');
    await waitForControls('Opacity');

    const diamond = await screen.findByLabelText('Opacity keyframe at 4.00s');
    fireEvent.click(diamond);
    await waitFor(() => expect(diamond.getAttribute('aria-pressed')).toBe('true'));

    fireEvent.keyDown(window, { key: 'Delete' });

    await waitFor(() => expect(editsWithOp('set_animation').length).toBe(1));
    const set = editsWithOp('set_animation')[0]!;
    expect(set['keyframes']).toEqual([{ t: 0, value: 0, ease: 'linear' }]);
  });

  it('the keyframe lane draws one diamond per keyframe at its relative position', async () => {
    harness.state.summary = makeSummary(
      [
        anim('opacity', [
          { atSeconds: 0, value: 0 },
          { atSeconds: 4, value: 100 },
          { atSeconds: 8, value: 50 },
        ]),
        anim('scale', [{ atSeconds: 2, value: 100 }]),
      ],
      1,
    );
    harness.state.doc = baseDoc(['fx_t1'], { fx_t1: TRANSFORM_EFFECT });

    await renderWorkspace('c1');
    await waitForControls('Opacity');

    // Clip is 8 s long, so 0 s / 4 s / 8 s land at 0 % / 50 % / 100 %.
    const opacityKeys = await screen.findAllByLabelText(/^Opacity keyframe at/);
    expect(opacityKeys.map((el) => (el as HTMLElement).style.left)).toEqual(['0%', '50%', '100%']);

    const scaleKeys = screen.getAllByLabelText(/^Scale keyframe at/);
    expect(scaleKeys).toHaveLength(1);
    expect((scaleKeys[0] as HTMLElement).style.left).toBe('25%');

    // Only animated properties get a lane.
    expect(screen.queryByLabelText(/^Rotation keyframe at/)).toBeNull();
  });

  it('turning the stopwatch OFF sends an empty keyframe list (the engine removes the animation)', async () => {
    harness.state.summary = makeSummary([anim('opacity', [{ atSeconds: 0, value: 100 }])], 1);
    harness.state.doc = baseDoc(['fx_t1'], { fx_t1: TRANSFORM_EFFECT });

    await renderWorkspace('c1');
    await waitForControls('Opacity');
    await waitFor(() => expect(screen.getByLabelText('Animate Opacity').getAttribute('aria-pressed')).toBe('true'));

    fireEvent.click(screen.getByLabelText('Animate Opacity'));

    await waitFor(() => expect(editsWithOp('set_animation').length).toBe(1));
    const set = editsWithOp('set_animation')[0]!;
    expect(set['effect']).toBe('fx_t1');
    expect(set['param']).toBe('opacity');
    expect(set['keyframes']).toEqual([]);
  });

  it('the value shown is evaluated off the curve at the playhead', async () => {
    harness.state.summary = makeSummary(
      [
        anim('opacity', [
          { atSeconds: 0, value: 0 },
          { atSeconds: 4, value: 100 },
        ]),
      ],
      1,
    );
    harness.state.doc = baseDoc(['fx_t1'], { fx_t1: TRANSFORM_EFFECT });

    await renderWorkspace('c1');
    const input = await waitForControls('Opacity');
    expect(input.value).toBe('0');

    await stepForwardSeconds(1);
    await waitFor(() => expect(input.value).toBe('25'));
  });

  it('editing a value with no animation writes the static param instead of a keyframe', async () => {
    await renderWorkspace('c1');
    const input = await waitForControls('Scale');

    fireEvent.change(input, { target: { value: '150' } });
    fireEvent.blur(input);

    await waitFor(() => expect(editsWithOp('add_effect').length).toBe(1));
    expect(editsWithOp('set_animation')).toHaveLength(0);
    expect(editsWithOp('add_effect')[0]?.['params']).toMatchObject({ scale: 150, opacity: 100 });
  });

  it('"Add keyframe at playhead" upserts into an existing curve', async () => {
    harness.state.summary = makeSummary([anim('opacity', [{ atSeconds: 0, value: 40 }])], 1);
    harness.state.doc = baseDoc(['fx_t1'], { fx_t1: TRANSFORM_EFFECT });

    await renderWorkspace('c1');
    await waitForControls('Opacity');
    await stepForwardSeconds(3);

    fireEvent.click(screen.getByLabelText('Add Opacity keyframe at playhead'));

    await waitFor(() => expect(editsWithOp('set_animation').length).toBe(1));
    // Held value after the last key = 40, so the new key records 40 at 3 s.
    expect(editsWithOp('set_animation')[0]?.['keyframes']).toEqual([
      { t: 0, value: 40, ease: 'linear' },
      { t: 3, value: 40, ease: 'linear' },
    ]);
  });

  it('changing the selected keyframe easing rewrites only that keyframe', async () => {
    harness.state.summary = makeSummary(
      [
        anim('opacity', [
          { atSeconds: 0, value: 0 },
          { atSeconds: 4, value: 100 },
        ]),
      ],
      1,
    );
    harness.state.doc = baseDoc(['fx_t1'], { fx_t1: TRANSFORM_EFFECT });

    await renderWorkspace('c1');
    await waitForControls('Opacity');

    fireEvent.click(await screen.findByLabelText('Opacity keyframe at 0.00s'));
    const select = await screen.findByLabelText('Keyframe easing');
    fireEvent.change(select, { target: { value: 'ease_in_out' } });

    await waitFor(() => expect(editsWithOp('set_animation').length).toBe(1));
    expect(editsWithOp('set_animation')[0]?.['keyframes']).toEqual([
      { t: 0, value: 0, ease: 'ease_in_out' },
      { t: 4, value: 100, ease: 'linear' },
    ]);
  });

  it('shows a teach line with no project open', async () => {
    harness.state.summary = null;
    render(
      <ProjectProvider>
        <Harness clipId={null} />
      </ProjectProvider>,
    );
    expect(await screen.findByText('No project open.')).toBeTruthy();
  });
});
