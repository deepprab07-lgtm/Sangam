// @vitest-environment jsdom
/**
 * ColorWorkspace render test: mocks ../src/ui/api.ts (same harness pattern as
 * ai-tools-workspace.test.tsx). Exercises the clip list, the selection flow,
 * and the two write paths useClipEffects.ts must pick between: add_effect on
 * first create, set_effect_params once one already exists in the parsed
 * project.sangam document.
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TimelineSummary } from '@sangam/engine';
import { ProjectProvider } from '../src/ui/store.tsx';
import { ColorWorkspace } from '../src/ui/panels/ColorWorkspace.tsx';

function b64(value: unknown): string {
  return btoa(JSON.stringify(value));
}

const harness = vi.hoisted(() => {
  const sent: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const state: {
    summary: unknown;
    doc: Record<string, unknown> | null;
    luts: Array<{ fileName: string; path: string }>;
  } = { summary: null, doc: null, luts: [] };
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
          media: [{ id: 'm1', path: '/footage/clip.mp4', kind: 'video', durationSeconds: 8, hasAudio: true }],
        };
      case 'read_preview_file':
        return { base64: b64(harness.state.doc ?? {}), mimeType: 'application/json' };
      case 'get_frame':
        return { pngBase64: 'AAAA', widthPx: 640, heightPx: 360, atSeconds: Number(args['at']) };
      case 'get_scope':
        return { pngBase64: 'AAAA', widthPx: 480, heightPx: 200, atSeconds: Number(args['at']) };
      case 'apply_edits':
        return { ok: true, results: [{ op: 'add_effect', created: ['fx_new1'], warnings: [] }] };
      case 'set_effect_params':
        return { ok: true };
      case 'import_lut':
        return { path: `/proj/luts/${String(args['fileName'])}`, fileName: args['fileName'] };
      case 'list_luts':
        return { luts: harness.state.luts };
      case 'match_color':
        return {
          params: { temperature: 18, tint: -4, exposure: 0.35, contrast: 12, saturation: -6 },
          explain: ['Temperature +18: the reference is warmer (red/blue balance differs by 0.13 stops).'],
          reference: { meanLuma: 120 },
          target: { meanLuma: 94 },
          referenceAtSeconds: 4,
          atSeconds: 4,
        };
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
    name: 'Color Test',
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
            fxCount: 0,
          },
        ],
      },
    ],
    captionTracks: [],
    animations: [],
    transitions: [],
  };
}

/** Summary with a second video clip — Color Match needs a reference shot. */
function summaryWithTwoClips(): TimelineSummary {
  const summary = makeSummary();
  summary.tracks[0]!.clipCount = 2;
  summary.tracks[0]!.clips.push({
    id: 'c2',
    media: 'm1',
    startSeconds: 8,
    durationSeconds: 4,
    inSeconds: 0,
    speed: '1/1',
    hasCrop: false,
    fxCount: 0,
  });
  return summary;
}

function baseClip(fx: string[]): Record<string, unknown> {
  return {
    id: 'c1',
    track: 'trk_v1',
    media: 'm1',
    in: { num: 0, den: 1 },
    dur: { num: 8, den: 1 },
    start: { num: 0, den: 1 },
    fx,
    speed: { num: 1, den: 1 },
    volume: 1,
  };
}

function emptyDoc(): Record<string, unknown> {
  return {
    version: 1,
    id: 'proj_test',
    name: 'Color Test',
    settings: { width: 1080, height: 1920, fps: { num: 30, den: 1 }, sampleRate: 48000 },
    media: {},
    tracks: [],
    clips: { c1: baseClip([]) },
    effects: {},
    captionTracks: [],
  };
}

beforeEach(() => {
  harness.sent.length = 0;
  harness.state.summary = makeSummary();
  harness.state.doc = emptyDoc();
  harness.state.luts = [];
});

afterEach(() => {
  cleanup();
});

async function renderWorkspace(): Promise<void> {
  render(
    <ProjectProvider>
      <ColorWorkspace />
    </ProjectProvider>,
  );
  await screen.findByText('Clips');
}

describe('ColorWorkspace', () => {
  it('renders every video clip from the summary', async () => {
    await renderWorkspace();
    expect(await screen.findByText('clip.mp4')).toBeTruthy();
    expect(screen.getByText('c1')).toBeTruthy();
  });

  it('shows the "select a clip" teach line before anything is selected', async () => {
    await renderWorkspace();
    expect(screen.getAllByText(/Select a clip to grade/i).length).toBeGreaterThan(0);
  });

  it('selecting a clip reveals the Basic Correction and Ultra Key controls', async () => {
    await renderWorkspace();
    fireEvent.click(await screen.findByText('clip.mp4'));
    expect(await screen.findByText('Basic Correction')).toBeTruthy();
    expect(screen.getByText('Ultra Key')).toBeTruthy();
    expect(screen.getByLabelText('Temperature')).toBeTruthy();
  });

  it('committing a slider sends add_effect(color.basic) when the clip has no effect yet', async () => {
    await renderWorkspace();
    fireEvent.click(await screen.findByText('clip.mp4'));
    const slider = await screen.findByLabelText('Temperature');

    fireEvent.change(slider, { target: { value: '25' } });
    fireEvent.blur(slider);

    await waitFor(() => expect(harness.sent.some((s) => s.cmd === 'apply_edits')).toBe(true));
    const call = harness.sent.find((s) => s.cmd === 'apply_edits');
    const ops = call?.args['ops'] as Array<Record<string, unknown>>;
    expect(ops[0]?.['op']).toBe('add_effect');
    expect(ops[0]?.['type']).toBe('color.basic');
    expect((ops[0]?.['params'] as Record<string, unknown>)['temperature']).toBe(25);
    // No set_effect_params should have fired — there was nothing to update.
    expect(harness.sent.some((s) => s.cmd === 'set_effect_params')).toBe(false);
  });

  it('committing a slider sends set_effect_params when the doc already has a color.basic effect', async () => {
    harness.state.doc = {
      ...emptyDoc(),
      clips: { c1: baseClip(['fx_basic1']) },
      effects: {
        fx_basic1: {
          id: 'fx_basic1',
          type: 'color.basic',
          params: { temperature: 10, tint: 0, exposure: 0, contrast: 0, saturation: 0 },
        },
      },
    };

    await renderWorkspace();
    fireEvent.click(await screen.findByText('clip.mp4'));
    const slider = await screen.findByLabelText('Temperature');
    await waitFor(() => expect((slider as HTMLInputElement).value).toBe('10'));

    fireEvent.change(slider, { target: { value: '30' } });
    fireEvent.blur(slider);

    await waitFor(() => expect(harness.sent.some((s) => s.cmd === 'set_effect_params')).toBe(true));
    const call = harness.sent.find((s) => s.cmd === 'set_effect_params');
    expect(call?.args['effectId']).toBe('fx_basic1');
    expect((call?.args['params'] as Record<string, unknown>)['temperature']).toBe(30);
    // No duplicate add_effect — the existing effect was reused, not stacked.
    expect(harness.sent.some((s) => s.cmd === 'apply_edits')).toBe(false);
  });

  it('renders every Lumetri section for a selected clip', async () => {
    await renderWorkspace();
    fireEvent.click(await screen.findByText('clip.mp4'));
    expect(await screen.findByText('Input LUT')).toBeTruthy();
    expect(screen.getByText('Basic Correction')).toBeTruthy();
    expect(screen.getByText('Creative')).toBeTruthy();
    expect(screen.getByText('Curves')).toBeTruthy();
    expect(screen.getByText('Color Wheels')).toBeTruthy();
    expect(screen.getByText('Vignette')).toBeTruthy();
    expect(screen.getByText('Ultra Key')).toBeTruthy();
  });

  it('uploading a .cube calls import_lut then add_effect(color.lut) with the returned path', async () => {
    await renderWorkspace();
    fireEvent.click(await screen.findByText('clip.mp4'));
    fireEvent.click(await screen.findByText('Input LUT'));

    const input = await screen.findByLabelText('Upload .cube');
    const file = new File(['LUT_3D_SIZE 2\n0 0 0\n'], 'grade.cube', { type: 'application/octet-stream' });
    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => expect(harness.sent.some((s) => s.cmd === 'import_lut')).toBe(true));
    const imported = harness.sent.find((s) => s.cmd === 'import_lut');
    expect(imported?.args['fileName']).toBe('grade.cube');
    expect(typeof imported?.args['base64']).toBe('string');
    expect((imported?.args['base64'] as string).length).toBeGreaterThan(0);

    await waitFor(() => expect(harness.sent.some((s) => s.cmd === 'apply_edits')).toBe(true));
    const call = harness.sent.find((s) => s.cmd === 'apply_edits');
    const ops = call?.args['ops'] as Array<Record<string, unknown>>;
    expect(ops[0]?.['op']).toBe('add_effect');
    expect(ops[0]?.['type']).toBe('color.lut');
    expect((ops[0]?.['params'] as Record<string, unknown>)['path']).toBe('/proj/luts/grade.cube');
  });

  it('Remove on an applied LUT emits remove_effect with that effect id', async () => {
    harness.state.doc = {
      ...emptyDoc(),
      clips: { c1: baseClip(['fx_lut1']) },
      effects: {
        fx_lut1: { id: 'fx_lut1', type: 'color.lut', params: { path: '/proj/luts/grade.cube' } },
      },
    };

    await renderWorkspace();
    fireEvent.click(await screen.findByText('clip.mp4'));
    fireEvent.click(await screen.findByText('Input LUT'));

    expect(await screen.findByText('grade.cube')).toBeTruthy();
    // Several sections offer a "Remove" — target the Input LUT one by label.
    fireEvent.click(screen.getByLabelText('Remove LUT'));

    await waitFor(() => expect(harness.sent.some((s) => s.cmd === 'apply_edits')).toBe(true));
    const call = harness.sent.find((s) => s.cmd === 'apply_edits');
    const ops = call?.args['ops'] as Array<Record<string, unknown>>;
    expect(ops[0]?.['op']).toBe('remove_effect');
    expect(ops[0]?.['effect']).toBe('fx_lut1');
  });

  it('committing a Creative slider sends add_effect(color.creative) on first use', async () => {
    await renderWorkspace();
    fireEvent.click(await screen.findByText('clip.mp4'));
    fireEvent.click(await screen.findByText('Creative'));

    const slider = await screen.findByLabelText('Vibrance');
    fireEvent.change(slider, { target: { value: '40' } });
    fireEvent.blur(slider);

    await waitFor(() => expect(harness.sent.some((s) => s.cmd === 'apply_edits')).toBe(true));
    const call = harness.sent.find((s) => s.cmd === 'apply_edits');
    const ops = call?.args['ops'] as Array<Record<string, unknown>>;
    expect(ops[0]?.['op']).toBe('add_effect');
    expect(ops[0]?.['type']).toBe('color.creative');
    const params = ops[0]?.['params'] as Record<string, unknown>;
    expect(params['vibrance']).toBe(40);
    expect(params['fadedFilm']).toBe(0);
    expect(params['sharpen']).toBe(0);
  });

  it('committing a Color Wheels slider sends add_effect(color.wheels) with the tweaked channel', async () => {
    await renderWorkspace();
    fireEvent.click(await screen.findByText('clip.mp4'));
    fireEvent.click(await screen.findByText('Color Wheels'));

    const slider = await screen.findByLabelText('Midtones G');
    fireEvent.change(slider, { target: { value: '-20' } });
    fireEvent.blur(slider);

    await waitFor(() => expect(harness.sent.some((s) => s.cmd === 'apply_edits')).toBe(true));
    const call = harness.sent.find((s) => s.cmd === 'apply_edits');
    const ops = call?.args['ops'] as Array<Record<string, unknown>>;
    expect(ops[0]?.['op']).toBe('add_effect');
    expect(ops[0]?.['type']).toBe('color.wheels');
    const params = ops[0]?.['params'] as Record<string, unknown>;
    expect(params['midG']).toBe(-20);
    expect(params['shadowR']).toBe(0);
    expect(params['highB']).toBe(0);
  });

  it('applying an already-imported LUT from the select skips import_lut', async () => {
    harness.state.luts = [{ fileName: 'teal.cube', path: '/proj/luts/teal.cube' }];

    await renderWorkspace();
    fireEvent.click(await screen.findByText('clip.mp4'));
    fireEvent.click(await screen.findByText('Input LUT'));

    const select = await screen.findByLabelText('Imported LUTs');
    await waitFor(() => expect(screen.getByText('teal.cube')).toBeTruthy());
    fireEvent.change(select, { target: { value: '/proj/luts/teal.cube' } });

    await waitFor(() => expect(harness.sent.some((s) => s.cmd === 'apply_edits')).toBe(true));
    const call = harness.sent.find((s) => s.cmd === 'apply_edits');
    const ops = call?.args['ops'] as Array<Record<string, unknown>>;
    expect(ops[0]?.['op']).toBe('add_effect');
    expect(ops[0]?.['type']).toBe('color.lut');
    expect((ops[0]?.['params'] as Record<string, unknown>)['path']).toBe('/proj/luts/teal.cube');
    expect(harness.sent.some((s) => s.cmd === 'import_lut')).toBe(false);
  });

  it('committing a Hue Curves slider sends add_effect(color.hue_curves) with all 18 nodes', async () => {
    await renderWorkspace();
    fireEvent.click(await screen.findByText('clip.mp4'));
    fireEvent.click(await screen.findByText('Hue Curves'));

    const slider = await screen.findByLabelText('Hue vs Sat Green');
    fireEvent.change(slider, { target: { value: '-70' } });
    fireEvent.blur(slider);

    await waitFor(() => expect(harness.sent.some((s) => s.cmd === 'apply_edits')).toBe(true));
    const ops = harness.sent.find((s) => s.cmd === 'apply_edits')?.args['ops'] as Array<Record<string, unknown>>;
    expect(ops[0]?.['type']).toBe('color.hue_curves');
    const params = ops[0]?.['params'] as Record<string, unknown>;
    expect(params['satG']).toBe(-70);
    expect(params['hueB']).toBe(0);
    expect(Object.keys(params)).toHaveLength(18);
  });

  it('committing an HSL Secondary slider sends add_effect(color.hsl_secondary) with the whole key', async () => {
    await renderWorkspace();
    fireEvent.click(await screen.findByText('clip.mp4'));
    fireEvent.click(await screen.findByText('HSL Secondary'));

    const slider = await screen.findByLabelText('Secondary Saturation');
    fireEvent.change(slider, { target: { value: '-100' } });
    fireEvent.blur(slider);

    await waitFor(() => expect(harness.sent.some((s) => s.cmd === 'apply_edits')).toBe(true));
    const ops = harness.sent.find((s) => s.cmd === 'apply_edits')?.args['ops'] as Array<Record<string, unknown>>;
    expect(ops[0]?.['type']).toBe('color.hsl_secondary');
    const params = ops[0]?.['params'] as Record<string, unknown>;
    expect(params['saturation']).toBe(-100);
    expect(params['hue']).toBe(120);
    expect(params['hueRange']).toBe(30);
    expect(params['showMask']).toBe(false);
  });

  it('Show Mask commits showMask so the matte can be inspected in the monitor', async () => {
    await renderWorkspace();
    fireEvent.click(await screen.findByText('clip.mp4'));
    fireEvent.click(await screen.findByText('HSL Secondary'));

    fireEvent.click(await screen.findByLabelText('Show Mask'));

    await waitFor(() => expect(harness.sent.some((s) => s.cmd === 'apply_edits')).toBe(true));
    const ops = harness.sent.find((s) => s.cmd === 'apply_edits')?.args['ops'] as Array<Record<string, unknown>>;
    expect((ops[0]?.['params'] as Record<string, unknown>)['showMask']).toBe(true);
  });

  it('Ultra Key exposes every Premiere group and writes the full v2 parameter set', async () => {
    harness.state.doc = {
      ...emptyDoc(),
      clips: { c1: baseClip(['fx_key1']) },
      effects: { fx_key1: { id: 'fx_key1', type: 'key.ultra', params: { keyColor: '#00ff00', tolerance: 50 } } },
    };
    await renderWorkspace();
    fireEvent.click(await screen.findByText('clip.mp4'));
    fireEvent.click(await screen.findByText('Ultra Key'));

    for (const label of ['Matte Generation', 'Matte Cleanup', 'Spill Suppression']) {
      expect(await screen.findByText(label)).toBeTruthy();
    }
    const choke = await screen.findByLabelText('Matte Cleanup Choke');
    fireEvent.change(choke, { target: { value: '40' } });
    fireEvent.blur(choke);

    await waitFor(() => expect(harness.sent.some((s) => s.cmd === 'set_effect_params')).toBe(true));
    const params = harness.sent.find((s) => s.cmd === 'set_effect_params')?.args['params'] as Record<string, unknown>;
    expect(params['choke']).toBe(40);
    expect(params['transparency']).toBe(50);
    expect(params['midPoint']).toBe(50);
    expect(params['tolerance']).toBe(50);
    expect(params['output']).toBe('composite');
  });

  it('an Ultra Key preset writes that preset\'s parameters in one commit', async () => {
    harness.state.doc = {
      ...emptyDoc(),
      clips: { c1: baseClip(['fx_key1']) },
      effects: { fx_key1: { id: 'fx_key1', type: 'key.ultra', params: { keyColor: '#00ff00', tolerance: 50 } } },
    };
    await renderWorkspace();
    fireEvent.click(await screen.findByText('clip.mp4'));
    fireEvent.click(await screen.findByText('Ultra Key'));
    fireEvent.click(await screen.findByText('Aggressive'));

    await waitFor(() => expect(harness.sent.some((s) => s.cmd === 'set_effect_params')).toBe(true));
    const params = harness.sent.find((s) => s.cmd === 'set_effect_params')?.args['params'] as Record<string, unknown>;
    expect(params['choke']).toBe(35);
    expect(params['pedestal']).toBe(25);
    expect(params['contrast']).toBe(60);
    // The key colour is never touched by a preset.
    expect(params['keyColor']).toBe('#00ff00');
  });

  it('the alpha-matte view toggle switches the key output', async () => {
    harness.state.doc = {
      ...emptyDoc(),
      clips: { c1: baseClip(['fx_key1']) },
      effects: { fx_key1: { id: 'fx_key1', type: 'key.ultra', params: { keyColor: '#00ff00', tolerance: 50 } } },
    };
    await renderWorkspace();
    fireEvent.click(await screen.findByText('clip.mp4'));
    fireEvent.click(await screen.findByText('Ultra Key'));
    fireEvent.click(await screen.findByLabelText('Alpha matte view'));

    await waitFor(() => expect(harness.sent.some((s) => s.cmd === 'set_effect_params')).toBe(true));
    const params = harness.sent.find((s) => s.cmd === 'set_effect_params')?.args['params'] as Record<string, unknown>;
    expect(params['output']).toBe('alpha');
  });

  it('Match to reference calls match_color and applies the result as a normal color.basic', async () => {
    harness.state.summary = summaryWithTwoClips();
    await renderWorkspace();
    // Both clips share a media file, so select the first by its id chip.
    fireEvent.click(await screen.findByText('c1'));
    fireEvent.click(await screen.findByText('Color Match'));

    fireEvent.change(await screen.findByLabelText('Reference clip'), { target: { value: 'c2' } });
    fireEvent.click(screen.getByText('Match to reference'));

    await waitFor(() => expect(harness.sent.some((s) => s.cmd === 'match_color')).toBe(true));
    const match = harness.sent.find((s) => s.cmd === 'match_color');
    expect(match?.args['clipId']).toBe('c1');
    expect(match?.args['referenceClipId']).toBe('c2');

    // The match lands as an ordinary editable effect, never a baked result.
    await waitFor(() => expect(harness.sent.some((s) => s.cmd === 'apply_edits')).toBe(true));
    const ops = harness.sent.find((s) => s.cmd === 'apply_edits')?.args['ops'] as Array<Record<string, unknown>>;
    expect(ops[0]?.['type']).toBe('color.basic');
    expect((ops[0]?.['params'] as Record<string, unknown>)['temperature']).toBe(18);
    // …and it says why.
    expect(await screen.findByText(/the reference is warmer/)).toBeTruthy();
  });

  it('shows a teach line with no project open', async () => {
    harness.state.summary = null;
    render(
      <ProjectProvider>
        <ColorWorkspace />
      </ProjectProvider>,
    );
    expect(await screen.findByText('No project open.')).toBeTruthy();
  });
});
