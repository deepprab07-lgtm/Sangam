// @vitest-environment jsdom
/**
 * The RIG in the Motion workspace: control effects, and the link picker that
 * drives a property from one.
 *
 * This exists for the one-command-API rule. `set_param_link` is reachable from
 * Claude the moment the op ships; if the panel cannot do the same thing, the
 * feature is half-built in exactly the way the project has been burned by
 * before — a capability that passes its engine tests and is missing from the
 * app. So these assert on the OPS THAT GO OUT, not on the DOM's mood.
 *
 * Two details worth stating, both learned the hard way:
 *
 *  - Controls are read from the whole DOCUMENT, not the selected clip. A rig
 *    lives on its own layer and drives clips elsewhere; a picker that only
 *    listed the selected clip's controls would make the commonest rig there is
 *    unreachable.
 *  - Turning a knob goes out with `merge: true`. `set_effect_params` replaces
 *    by default, so a partial write would delete the control's label and
 *    bounds — the panel would appear to work and quietly destroy the rig.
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
        return { pngBase64: 'AAAA', widthPx: 960, heightPx: 540, atSeconds: 0, quality: 'full' };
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

function makeSummary(): TimelineSummary {
  return {
    projectId: 'proj_test',
    name: 'Rig Test',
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
            fxCount: 1,
          },
        ],
      },
    ],
    captionTracks: [],
    animations: [],
    transitions: [],
  };
}

/**
 * A document with a transform on the SELECTED clip and a control on ANOTHER
 * one — the null-layer shape a real rig has.
 */
function riggedDoc(opts: { link?: boolean } = {}): Record<string, unknown> {
  return {
    version: 1,
    id: 'proj_test',
    name: 'Rig Test',
    settings: { width: 1080, height: 1920, fps: { num: 30, den: 1 }, sampleRate: 48000 },
    media: {},
    tracks: [],
    clips: {
      c1: {
        id: 'c1', track: 'trk_v1', media: 'm1',
        in: { num: 0, den: 1 }, dur: { num: 8, den: 1 }, start: { num: 0, den: 1 },
        fx: ['fx_t1'], speed: { num: 1, den: 1 }, volume: 1,
      },
      c2: {
        id: 'c2', track: 'trk_v2', media: 'm1',
        in: { num: 0, den: 1 }, dur: { num: 8, den: 1 }, start: { num: 0, den: 1 },
        fx: ['fx_ctl'], speed: { num: 1, den: 1 }, volume: 1,
      },
    },
    effects: {
      fx_t1: {
        id: 'fx_t1',
        type: 'transform',
        params: { x: 0, y: 0, scale: 100, rotation: 0, opacity: 100 },
        ...(opts.link === true ? { links: [{ param: 'scale', effect: 'fx_ctl' }] } : {}),
      },
      fx_ctl: {
        id: 'fx_ctl',
        type: 'control.number',
        params: { value: 120, label: 'Bar size', min: 0, max: 400 },
      },
    },
    captionTracks: [],
  };
}

function Harness() {
  const { setSelectedClipId } = useProject();
  useEffect(() => {
    setSelectedClipId('c1');
  }, [setSelectedClipId]);
  return <MotionWorkspace />;
}

async function renderWorkspace(): Promise<void> {
  render(
    <ProjectProvider>
      <Harness />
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
  harness.state.doc = riggedDoc();
});

afterEach(() => {
  cleanup();
});

describe('the rig section', () => {
  it('lists a control that lives on ANOTHER clip', async () => {
    await renderWorkspace();
    // Its NAME, not its id — a rig of Control 1..4 is a rig nobody can use.
    const name = (await screen.findByLabelText('Control name')) as HTMLInputElement;
    await waitFor(() => expect(name.value).toBe('Bar size'));
    const value = (await screen.findByLabelText('Bar size value')) as HTMLInputElement;
    expect(value.value).toBe('120');
  });

  it('adds a control to the selected clip through add_effect', async () => {
    await renderWorkspace();
    const add = (await screen.findByLabelText('Add a Number control to this clip')) as HTMLButtonElement;
    // The panel is disabled until the project.sangam read settles; clicking a
    // disabled button is a no-op that reads as "the handler never fired".
    await waitFor(() => expect(add.disabled).toBe(false));
    fireEvent.click(add);
    await waitFor(() => expect(editsWithOp('add_effect').length).toBeGreaterThan(0));
    const op = editsWithOp('add_effect')[0]!;
    expect(op['type']).toBe('control.number');
    expect(op['clip']).toBe('c1');
    // Created with a label field even though it is empty: an effect cannot be
    // given a param it does not already carry, so an unwritten one is
    // un-nameable and un-keyframable later.
    expect(Object.keys(op['params'] as object)).toContain('label');
  });

  it('renames a control with merge:true, so its bounds survive', async () => {
    await renderWorkspace();
    const name = (await screen.findByLabelText('Control name')) as HTMLInputElement;
    await waitFor(() => expect(name.value).toBe('Bar size'));
    await waitFor(() => expect(name.disabled).toBe(false));
    fireEvent.blur(name, { target: { value: 'Speed' } });

    await waitFor(() => expect(editsWithOp('set_effect_params').length).toBeGreaterThan(0));
    const op = editsWithOp('set_effect_params')[0]!;
    expect(op['effect']).toBe('fx_ctl');
    expect(op['params']).toEqual({ label: 'Speed' });
    // The whole point: without this the min/max/value would be dropped.
    expect(op['merge']).toBe(true);
  });
});

describe('the link picker', () => {
  it('drives a property from a control with set_param_link', async () => {
    await renderWorkspace();
    const picker = (await screen.findByLabelText('Drive Scale from a control')) as HTMLSelectElement;
    await waitFor(() => expect(picker.disabled).toBe(false));
    // Unlinked to begin with, and it says so in words.
    expect(picker.value).toBe('');
    expect(picker.options[0]!.text).toBe('not linked');

    fireEvent.change(picker, { target: { value: 'fx_ctl' } });
    await waitFor(() => expect(editsWithOp('set_param_link').length).toBe(1));
    expect(editsWithOp('set_param_link')[0]).toMatchObject({
      effect: 'fx_t1',
      param: 'scale',
      from: 'fx_ctl',
    });
  });

  it('shows an existing link and clears it with from:null', async () => {
    harness.state.doc = riggedDoc({ link: true });
    await renderWorkspace();
    const picker = (await screen.findByLabelText('Drive Scale from a control')) as HTMLSelectElement;
    // The row that IS driven says so in its tooltip, and only that row.
    expect(picker.title).toContain('Driven by Bar size');
    expect((screen.getByLabelText('Drive Scale X from a control') as HTMLSelectElement).title).not.toContain(
      'Driven by',
    );
    await waitFor(() => expect(picker.value).toBe('fx_ctl'));

    fireEvent.change(picker, { target: { value: '' } });
    await waitFor(() => expect(editsWithOp('set_param_link').length).toBe(1));
    expect(editsWithOp('set_param_link')[0]).toMatchObject({
      effect: 'fx_t1',
      param: 'scale',
      from: null,
    });
  });

  it('is absent entirely when the project has no controls', async () => {
    const doc = riggedDoc();
    delete (doc['effects'] as Record<string, unknown>)['fx_ctl'];
    harness.state.doc = doc;
    await renderWorkspace();
    await screen.findByText('No controls in this project yet.');
    expect(screen.queryByLabelText('Drive Scale from a control')).toBeNull();
  });
});
