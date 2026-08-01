// @vitest-environment jsdom
/**
 * The Motion workspace's motion-graphics half: adding text and shape layers,
 * editing shape params, and the animator / range-selector editor.
 *
 * Same harness pattern as motion-workspace.test.tsx — ../src/ui/api.ts is
 * mocked with a scripted command map and the assertions are on the ops that
 * actually go out, because those ops are the contract every other client
 * (MCP standalone, the live proxy, the Claude panel) shares.
 */

import { useEffect } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TimelineSummary } from '@sangam/engine';
import { ProjectProvider, useProject } from '../src/ui/store.tsx';
import {
  MotionWorkspace,
  RANGE_SHAPE_OPTIONS,
  RANGE_UNIT_OPTIONS,
  SHAPE_KIND_OPTIONS,
} from '../src/ui/panels/MotionWorkspace.tsx';

function b64(value: unknown): string {
  return btoa(unescape(encodeURIComponent(JSON.stringify(value))));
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
  let nextId = 0;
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
        return { pngBase64: 'AAAA', widthPx: 960, heightPx: 540, atSeconds: Number(args['at']) };
      case 'apply_edits': {
        const ops = (args['ops'] ?? []) as Array<Record<string, unknown>>;
        return {
          ok: true,
          results: ops.map((op) => {
            const kind = String(op['op']);
            nextId += 1;
            const created =
              kind === 'add_track'
                ? [`t_new${nextId}`]
                : kind === 'add_text_clip' || kind === 'add_shape_clip'
                  ? [`m_new${nextId}`, `fx_new${nextId}`, `c_new${nextId}`]
                  : kind === 'add_text_animator'
                    ? [`fx_anim${nextId}`]
                    : [];
            return { op: kind, created, warnings: [] };
          }),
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

function makeSummary(animations: TimelineSummary['animations'] = [], fxCount = 1): TimelineSummary {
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
          { id: 'c1', media: 'm1', startSeconds: 0, durationSeconds: 8, inSeconds: 0, speed: '1/1', hasCrop: false, fxCount },
        ],
      },
    ],
    captionTracks: [],
    animations,
    transitions: [],
  };
}

function docWith(effects: Record<string, unknown>): Record<string, unknown> {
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
        fx: Object.keys(effects),
        speed: { num: 1, den: 1 },
        volume: 1,
      },
    },
    effects,
    captionTracks: [],
  };
}

const SHAPE_EFFECT = {
  id: 'fx_shape',
  type: 'shape.basic',
  params: {
    shape: 'star',
    width: 320,
    height: 200,
    x: 0,
    y: 0,
    rotation: 0,
    opacity: 100,
    fillColor: '0xE5484D',
    fillOpacity: 100,
    strokeColor: '0xFFFFFF',
    strokeWidth: 0,
    radiusTopLeft: 0,
    radiusTopRight: 0,
    radiusBottomRight: 0,
    radiusBottomLeft: 0,
    points: 5,
    innerRadius: 45,
  },
};

const TEXT_EFFECT = {
  id: 'fx_text',
  type: 'text.basic',
  params: { text: 'doston', fontSize: 84, color: '0xFFFFFF', x: 0, y: 0, opacity: 100, borderWidth: 6, borderColor: '0x000000' },
};

const ANIMATOR_EFFECT = {
  id: 'fx_anim',
  type: 'text.animator',
  params: {
    selectorStart: 0,
    selectorEnd: 100,
    selectorOffset: 0,
    selectorUnits: 'percent',
    selectorShape: 'square',
    selectorEaseHigh: 0,
    selectorEaseLow: 0,
    x: 0,
    y: 0,
    scale: 100,
    rotation: 0,
    opacity: 100,
    tracking: 0,
  },
};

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

function editsWithOp(op: string): Array<Record<string, unknown>> {
  return harness.sent
    .filter((s) => s.cmd === 'apply_edits')
    .flatMap((s) => (s.args['ops'] ?? []) as Array<Record<string, unknown>>)
    .filter((o) => o['op'] === op);
}

beforeEach(() => {
  harness.sent.length = 0;
  harness.state.summary = makeSummary();
  harness.state.doc = docWith({});
});

afterEach(() => {
  cleanup();
});

describe('MotionWorkspace — the Layers bar', () => {
  it('adds a text layer on its own new video track at the playhead', async () => {
    await renderWorkspace(null);
    fireEvent.click(await screen.findByLabelText('Add text layer'));
    await waitFor(() => expect(editsWithOp('add_text_clip')).toHaveLength(1));
    expect(editsWithOp('add_track')).toHaveLength(1);
    const op = editsWithOp('add_text_clip')[0]!;
    expect(op['track']).toBe('t_new1');
    expect(op['start']).toBe(0);
    expect(op['text']).toBe('Your text');
  });

  it('adds the shape kind chosen in the picker', async () => {
    await renderWorkspace(null);
    fireEvent.change(await screen.findByLabelText('New shape kind'), { target: { value: 'star' } });
    fireEvent.click(screen.getByLabelText('Add shape layer'));
    await waitFor(() => expect(editsWithOp('add_shape_clip')).toHaveLength(1));
    expect(editsWithOp('add_shape_clip')[0]!['shape']).toBe('star');
  });

  it('offers exactly the shape kinds the format declares', async () => {
    await renderWorkspace(null);
    const select = (await screen.findByLabelText('New shape kind')) as HTMLSelectElement;
    expect([...select.options].map((o) => o.value)).toEqual([...SHAPE_KIND_OPTIONS]);
  });
});

describe('MotionWorkspace — shape layer controls', () => {
  beforeEach(() => {
    harness.state.doc = docWith({ fx_shape: SHAPE_EFFECT });
  });

  it('shows the Shape section with its geometry rows', async () => {
    await renderWorkspace('c1');
    expect(await screen.findByText('Shape')).toBeTruthy();
    for (const label of ['Width', 'Height', 'Fill Opacity', 'Stroke Width', 'Points', 'Inner Radius']) {
      expect(screen.getByLabelText(label), label).toBeTruthy();
    }
    // Transform and Shape both have a Rotation — that is AE's own layout.
    expect(screen.getAllByLabelText('Rotation').length).toBe(2);
    // The honest note about what bakes on export is on screen, not buried.
    expect(screen.getByText(/baked at the clip midpoint/)).toBeTruthy();
  });

  it('writes a static shape param in place with set_effect_params', async () => {
    await renderWorkspace('c1');
    const width = (await screen.findByLabelText('Width')) as HTMLInputElement;
    await waitFor(() => expect(width.disabled).toBe(false));
    fireEvent.focus(width);
    fireEvent.change(width, { target: { value: '480' } });
    fireEvent.blur(width);
    await waitFor(() => expect(harness.sent.some((s) => s.cmd === 'set_effect_params')).toBe(true));
    const call = harness.sent.find((s) => s.cmd === 'set_effect_params')!;
    expect(call.args['effectId']).toBe('fx_shape');
    // The WHOLE param set goes out — the engine has no partial update.
    expect(call.args['params']).toMatchObject({ width: 480, height: 200, shape: 'star', points: 5 });
  });

  it('keyframes a shape param through set_animation on the shape effect', async () => {
    await renderWorkspace('c1');
    // Two rows are called Rotation (Transform and Shape) — take the shape one.
    const all = await screen.findAllByLabelText('Animate Rotation');
    await waitFor(() => expect((all[all.length - 1] as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(all[all.length - 1]!);
    await waitFor(() => expect(editsWithOp('set_animation')).toHaveLength(1));
    const op = editsWithOp('set_animation')[0]!;
    expect(op['effect']).toBe('fx_shape');
    expect(op['param']).toBe('rotation');
  });

  it('changes the shape kind through the choice row (no stopwatch on it)', async () => {
    await renderWorkspace('c1');
    const select = (await screen.findByLabelText('Kind')) as HTMLSelectElement;
    await waitFor(() => expect(select.disabled).toBe(false));
    expect(select.value).toBe('star');
    fireEvent.change(select, { target: { value: 'ellipse' } });
    await waitFor(() => expect(harness.sent.some((s) => s.cmd === 'set_effect_params')).toBe(true));
    expect((harness.sent.find((s) => s.cmd === 'set_effect_params')!.args['params'] as Record<string, unknown>)['shape'])
      .toBe('ellipse');
    expect(screen.queryByLabelText('Animate Kind')).toBeNull();
  });
});

describe('MotionWorkspace — text animators', () => {
  beforeEach(() => {
    harness.state.doc = docWith({ fx_text: TEXT_EFFECT, fx_anim: ANIMATOR_EFFECT });
  });

  it('shows the Text section, the layer content, and one Animator section', async () => {
    await renderWorkspace('c1');
    expect(await screen.findByText('Text')).toBeTruthy();
    expect(screen.getByText('“doston”')).toBeTruthy();
    expect(screen.getByText('Animator 1')).toBeTruthy();
    expect(screen.getByLabelText('Font Size')).toBeTruthy();
  });

  it('renders the whole range selector, with the format\'s shapes and units', async () => {
    await renderWorkspace('c1');
    for (const label of ['Range Start', 'Range End', 'Offset', 'Ease High', 'Ease Low', 'Tracking']) {
      expect(screen.getByLabelText(label), label).toBeTruthy();
    }
    const shape = (await screen.findByLabelText('Range Shape')) as HTMLSelectElement;
    expect([...shape.options].map((o) => o.value)).toEqual([...RANGE_SHAPE_OPTIONS]);
    const units = screen.getByLabelText('Range Units') as HTMLSelectElement;
    expect([...units.options].map((o) => o.value)).toEqual([...RANGE_UNIT_OPTIONS]);
  });

  it('keyframing the selector Offset is what makes kinetic type', async () => {
    await renderWorkspace('c1');
    const stopwatch = await screen.findByLabelText('Animate Offset');
    await waitFor(() => expect((stopwatch as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(stopwatch);
    await waitFor(() => expect(editsWithOp('set_animation')).toHaveLength(1));
    expect(editsWithOp('set_animation')[0]).toMatchObject({ effect: 'fx_anim', param: 'selectorOffset' });
  });

  it('adds another animator to the same text layer', async () => {
    await renderWorkspace('c1');
    fireEvent.click(await screen.findByText('Add animator'));
    await waitFor(() => expect(editsWithOp('add_text_animator')).toHaveLength(1));
    expect(editsWithOp('add_text_animator')[0]!['clip']).toBe('c1');
  });

  it('removes an animator with remove_effect', async () => {
    await renderWorkspace('c1');
    fireEvent.click(await screen.findByLabelText('Remove Animator 1'));
    await waitFor(() => expect(editsWithOp('remove_effect')).toHaveLength(1));
    expect(editsWithOp('remove_effect')[0]!['effect']).toBe('fx_anim');
  });

  it('lists two animators as separate sections', async () => {
    harness.state.doc = docWith({
      fx_text: TEXT_EFFECT,
      fx_anim: ANIMATOR_EFFECT,
      fx_anim2: { ...ANIMATOR_EFFECT, id: 'fx_anim2' },
    });
    await renderWorkspace('c1');
    expect(await screen.findByText('Animator 1')).toBeTruthy();
    expect(screen.getByText('Animator 2')).toBeTruthy();
  });

  it('draws a keyframe lane for an animated selector param', async () => {
    harness.state.summary = makeSummary([
      {
        id: 'anim_sel',
        effect: 'fx_anim',
        param: 'selectorOffset',
        clip: 'c1',
        keyframes: [
          { atSeconds: 0, value: -30, ease: 'linear' },
          { atSeconds: 4, value: 100, ease: 'linear' },
        ],
      },
    ]);
    await renderWorkspace('c1');
    const lane = await screen.findByLabelText('Offset keyframes');
    const diamonds = lane.querySelectorAll('.motion-kf');
    expect(diamonds).toHaveLength(2);
    expect((diamonds[0] as HTMLElement).style.left).toBe('0%');
    expect((diamonds[1] as HTMLElement).style.left).toBe('50%');
  });

  it('does not confuse two effects that share a param name', async () => {
    // Both the text layer and its animator have an `opacity`; keying one must
    // not light up the other's stopwatch.
    harness.state.summary = makeSummary([
      {
        id: 'anim_op',
        effect: 'fx_anim',
        param: 'opacity',
        clip: 'c1',
        keyframes: [{ atSeconds: 0, value: 0, ease: 'linear' }],
      },
    ]);
    await renderWorkspace('c1');
    const stopwatches = await screen.findAllByLabelText('Animate Opacity');
    const armed = stopwatches.filter((b) => b.getAttribute('aria-pressed') === 'true');
    expect(armed).toHaveLength(1);
    expect(stopwatches.length).toBeGreaterThan(1);
  });
});
