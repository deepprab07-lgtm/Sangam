// @vitest-environment jsdom
/**
 * The Templates section of the Motion workspace (`.sgt`, Doc 01 §6).
 *
 * The assertions are on the OPS AND COMMANDS that go out, because those are
 * the contract every other client shares: the panel must send
 * `instantiate_template` with a template REFERENCE (never a pasted design),
 * exactly as an agent does over MCP, and it must reach `create_template` with
 * the clips the user picked.
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TimelineSummary } from '@sangam/engine';
import { ProjectProvider } from '../src/ui/store.tsx';
import { TemplatesPanel } from '../src/ui/panels/TemplatesPanel.tsx';

const harness = vi.hoisted(() => {
  const sent: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const state: {
    summary: unknown;
    templates: unknown[];
    invalid: unknown[];
    createError: string | null;
  } = { summary: null, templates: [], invalid: [], createError: null };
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
      case 'list_media':
        return {
          media: [
            { id: 'm1', path: '/foot/age.mp4', kind: 'video', durationSeconds: 8, hasAudio: true, hasProxy: false },
            { id: 'm2', path: '/foot/music.wav', kind: 'audio', durationSeconds: 60, hasAudio: true, hasProxy: false },
          ],
        };
      case 'list_templates':
        return { templates: harness.state.templates, invalid: harness.state.invalid };
      case 'create_template':
        if (harness.state.createError !== null) throw new ApiError('template.empty_selection', harness.state.createError);
        return {
          id: 'sgt_new',
          name: String(args['name']),
          fileName: 'saved-design.sgt',
          path: '/p/templates/saved-design.sgt',
          slots: [{ key: 'headline', label: 'Headline', kind: 'text', default: 'Hi', required: false, targetCount: 1 }],
          warnings: [],
        };
      case 'apply_edits':
        return { ok: true, results: [{ op: 'instantiate_template', created: ['t_1', 'c_1'], warnings: [] }] };
      default:
        return {};
    }
  };
  const invokeRaw = async (cmd: string, args: Record<string, unknown>): Promise<unknown> => invoke(cmd, args);
  return { ApiError, invoke, invokeRaw };
});

const TEMPLATE = {
  name: 'Podcast lower third',
  id: 'sgt_abc',
  fileName: 'podcast-lower-third.sgt',
  path: '/p/templates/podcast-lower-third.sgt',
  durationSeconds: 3,
  // Deliberately a different frame size from the sequence below.
  design: { width: 1920, height: 1080 },
  slots: [
    { key: 'headline', label: 'Headline', kind: 'text', default: 'Your name here', required: false, targetCount: 1 },
    { key: 'accent', label: 'Accent', kind: 'color', default: '0xE5484D', required: false, targetCount: 2 },
    { key: 'footage', label: 'Footage', kind: 'media', mediaKinds: ['video'], required: true, targetCount: 1 },
  ],
};

function makeSummary(): TimelineSummary {
  return {
    projectId: 'proj_test',
    name: 'Templates Test',
    settings: { width: 1080, height: 1920, fps: '30/1', sampleRate: 48000 },
    durationSeconds: 8,
    mediaCount: 2,
    tracks: [
      {
        id: 'trk_v1',
        kind: 'video',
        name: 'V1',
        clipCount: 2,
        clips: [
          { id: 'c1', media: 'm1', startSeconds: 0, durationSeconds: 4, inSeconds: 0, speed: '1/1', hasCrop: false, fxCount: 0 },
          { id: 'c2', media: 'm1', startSeconds: 4, durationSeconds: 4, inSeconds: 4, speed: '1/1', hasCrop: false, fxCount: 1 },
        ],
      },
    ],
    captionTracks: [],
    animations: [],
    transitions: [],
  };
}

beforeEach(() => {
  harness.sent.length = 0;
  harness.state.summary = makeSummary();
  harness.state.templates = [TEMPLATE];
  harness.state.invalid = [];
  harness.state.createError = null;
});

afterEach(() => {
  cleanup();
});

async function renderPanel(): Promise<void> {
  render(
    <ProjectProvider>
      <TemplatesPanel />
    </ProjectProvider>,
  );
  await screen.findByTestId('templates-panel');
}

/** Wait for list_templates to land, then pick the fixture template. */
async function chooseTemplate(): Promise<void> {
  await screen.findByRole('option', { name: /Podcast lower third/ });
  fireEvent.change(screen.getByLabelText('Template'), { target: { value: TEMPLATE.fileName } });
  await screen.findByLabelText('Headline');
}

describe('TemplatesPanel', () => {
  it('builds a fill-in form from the template slots, pre-filled with the design defaults', async () => {
    await renderPanel();
    await chooseTemplate();

    expect((screen.getByLabelText('Headline') as HTMLInputElement).value).toBe('Your name here');
    expect((screen.getByLabelText('Accent') as HTMLInputElement).value).toBe('0xE5484D');
    // A media slot picks from the bin, filtered by the kinds it accepts.
    const media = screen.getByLabelText('Footage') as HTMLSelectElement;
    const options = Array.from(media.options).map((o) => o.text);
    expect(options).toContain('age.mp4');
    expect(options).not.toContain('music.wav');
    // Different design size is stated rather than silently rescaled.
    expect(screen.getByText(/not rescaled/i)).toBeTruthy();
  });

  it('will not instantiate until every REQUIRED slot has a value', async () => {
    await renderPanel();
    await chooseTemplate();
    const button = await screen.findByRole('button', { name: /add at playhead/i });
    expect(button.hasAttribute('disabled')).toBe(true);
    expect(button.getAttribute('title')).toContain('Footage');

    fireEvent.change(screen.getByLabelText('Footage'), { target: { value: 'm1' } });
    await waitFor(() => expect(button.hasAttribute('disabled')).toBe(false));
  });

  it('sends instantiate_template with a REFERENCE, not a pasted design', async () => {
    await renderPanel();
    await chooseTemplate();
    fireEvent.change(screen.getByLabelText('Footage'), { target: { value: 'm1' } });
    fireEvent.change(screen.getByLabelText('Headline'), { target: { value: 'Kya scene hai' } });
    fireEvent.click(screen.getByRole('button', { name: /add at playhead/i }));

    await waitFor(() => expect(harness.sent.some((e) => e.cmd === 'apply_edits')).toBe(true));
    const op = (harness.sent.find((e) => e.cmd === 'apply_edits')!.args['ops'] as Array<Record<string, unknown>>)[0]!;
    expect(op['op']).toBe('instantiate_template');
    // The whole design-point: a name crosses the wire, the host loads the .sgt.
    expect(op['template']).toBe('podcast-lower-third.sgt');
    expect(op['at']).toBe(0);
    expect(op['values']).toEqual({
      headline: 'Kya scene hai',
      accent: '0xE5484D',
      footage: 'm1',
    });
  });

  it('saves a selection as a template through create_template', async () => {
    await renderPanel();
    fireEvent.change(screen.getByLabelText('Template name'), { target: { value: 'Saved design' } });
    // Both timeline clips, chosen explicitly — a design is usually more than
    // the one clip the timeline selection happens to hold.
    const boxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
    expect(boxes.length).toBe(2);
    fireEvent.click(boxes[0]!);
    fireEvent.click(boxes[1]!);

    fireEvent.click(screen.getByRole('button', { name: /save 2 clips as template/i }));
    await waitFor(() => expect(harness.sent.some((e) => e.cmd === 'create_template')).toBe(true));
    expect(harness.sent.find((e) => e.cmd === 'create_template')?.args).toEqual({
      clips: ['c1', 'c2'],
      name: 'Saved design',
    });
    expect(await screen.findByText(/Saved saved-design\.sgt/)).toBeTruthy();
  });

  it('says so when a file in templates/ cannot be read, instead of hiding it', async () => {
    harness.state.invalid = [{ fileName: 'broken.sgt', reason: 'not valid JSON' }];
    await renderPanel();
    expect(await screen.findByText(/broken\.sgt/)).toBeTruthy();
  });

  it('reports a refusal from the engine rather than failing silently', async () => {
    harness.state.createError = 'a template needs at least one clip';
    await renderPanel();
    fireEvent.change(screen.getByLabelText('Template name'), { target: { value: 'Nope' } });
    fireEvent.click((screen.getAllByRole('checkbox') as HTMLInputElement[])[0]!);
    fireEvent.click(screen.getByRole('button', { name: /save 1 clip as template/i }));
    expect(await screen.findByText(/at least one clip/)).toBeTruthy();
  });
});
