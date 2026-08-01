// @vitest-environment jsdom
/**
 * First-run setup and the caption generator — the two Phase 4 entry points.
 *
 * The setup screen's whole job is honesty: it must report what actually
 * responded, so these tests pin the wording that changes with capability
 * (local vs CPU vs "install the worker") rather than just that it rendered.
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectProvider } from '../src/ui/store.tsx';
import { Onboarding } from '../src/ui/panels/Onboarding.tsx';
import { CaptionGenerator } from '../src/ui/panels/CaptionGenerator.tsx';
import { getLangMode, hasOnboarded, resetOnboarding } from '../src/ui/prefs.ts';

const harness = vi.hoisted(() => {
  const sent: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const env = { aiWorker: true, device: 'cuda', transcribeOk: true, words: 3 };
  return { sent, env };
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
      case 'check_health':
        return {
          ffmpeg: 'ffmpeg version 8.0\nbuilt with gcc',
          node: 'v22',
          project: '/p',
          aiWorker: harness.env.aiWorker,
          aiWorkerPath: '/opt/Sangam/resources/ai-worker/src',
        };
      case 'ai_doctor':
        return {
          pythonExecutable: '/usr/bin/python',
          pythonVersion: '3.12',
          platform: 'linux',
          ortPackages: 'onnxruntime-gpu',
          providers: ['CUDAExecutionProvider'],
          device: harness.env.device,
          rembg: 'ok',
          advice: harness.env.device === 'cuda' ? [] : ['pip install onnxruntime-gpu'],
        };
      case 'get_summary':
        return {
          projectId: 'p',
          name: 'Cap Test',
          settings: { width: 1080, height: 1920, fps: '30/1', sampleRate: 48000 },
          durationSeconds: 10,
          mediaCount: 1,
          tracks: [],
          captionTracks: [],
          animations: [],
          transitions: [],
        };
      case 'list_media':
        return {
          media: [
            { id: 'm_1', path: '/f/vlog.mp4', kind: 'video', durationSeconds: 12, hasAudio: true, hasProxy: false },
            { id: 'm_2', path: '/f/silent.mp4', kind: 'video', durationSeconds: 4, hasAudio: false, hasProxy: false },
          ],
        };
      case 'transcribe':
        return harness.env.transcribeOk
          ? {
              ok: true,
              words: Array.from({ length: harness.env.words }, (_, i) => ({
                text: `w${i}`,
                start: { num: i, den: 1 },
                dur: { num: 1, den: 2 },
              })),
              stats: { wordCount: harness.env.words, backend: 'faster-whisper', lang: 'hi-Latn' },
            }
          : { ok: false, code: 'asr.failed', message: 'model not found' };
      case 'add_captions':
        return { ok: true, captionTrackId: 'ct_1', wordCount: harness.env.words, droppedByRemap: 1 };
      case 'poll_state':
        return { seq: 0, visionSeq: 0 };
      default:
        return {};
    }
  };
  const invokeRaw = async (cmd: string, args: Record<string, unknown>): Promise<unknown> => invoke(cmd, args);
  return { ApiError, invoke, invokeRaw };
});

const cmds = (name: string): Array<Record<string, unknown>> =>
  harness.sent.filter((s) => s.cmd === name).map((s) => s.args);

beforeEach(() => {
  harness.sent.length = 0;
  harness.env.aiWorker = true;
  harness.env.device = 'cuda';
  harness.env.transcribeOk = true;
  harness.env.words = 3;
  localStorage.clear();
});

afterEach(cleanup);

describe('first-run setup', () => {
  it('reports a GPU machine as fully local', async () => {
    render(<Onboarding onClose={() => {}} />);
    await screen.findByText('Everything runs locally on this machine.');
    expect(screen.getByText(/model inference runs on the GPU/)).toBeTruthy();
  });

  it('says what a CPU-only machine can still do, and how to fix it', async () => {
    harness.env.device = 'cpu';
    render(<Onboarding onClose={() => {}} />);
    await screen.findByText(/run on the CPU here/);
    // The doctor's own advice line is surfaced rather than invented here.
    expect(screen.getByText(/pip install onnxruntime-gpu/)).toBeTruthy();
  });

  it('names the PATH it looked in when the Python worker did not run', async () => {
    // The path is the whole point. An installed app said "not installed" while
    // searching inside its own asar, and the only way anyone saw that was an
    // MCP error message — the app's own capability line was a bare boolean.
    harness.env.aiWorker = false;
    harness.env.device = 'cpu';
    render(<Onboarding onClose={() => {}} />);
    await screen.findByText(/Install the Python worker/);
    expect(screen.getByText(/\/opt\/Sangam\/resources\/ai-worker\/src/)).toBeTruthy();
    // And what to do, without naming a repo command an installed copy has no
    // way to run.
    expect(screen.getByText(/install Python 3/i)).toBeTruthy();
  });

  it('walks three screens, stores the language choice, and marks setup done', async () => {
    const onClose = vi.fn();
    render(<Onboarding onClose={onClose} />);
    await screen.findByText(/Everything runs locally/);

    fireEvent.click(screen.getByRole('button', { name: /Next/ }));
    await screen.findByText('Caption language');
    fireEvent.click(screen.getByRole('button', { name: /Hindi \(Devanagari\)/ }));
    fireEvent.click(screen.getByRole('button', { name: /Next/ }));

    await screen.findByText('Three things worth doing first');
    expect(hasOnboarded()).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: /Start editing/ }));

    expect(onClose).toHaveBeenCalled();
    expect(hasOnboarded()).toBe(true);
    expect(getLangMode()).toBe('hi');
  });

  it('skipping still counts as done, so it never nags', async () => {
    render(<Onboarding onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Skip setup' }));
    expect(hasOnboarded()).toBe(true);
    resetOnboarding();
    expect(hasOnboarded()).toBe(false);
  });
});

describe('caption generator', () => {
  const renderGen = (): void => {
    render(
      <ProjectProvider>
        <CaptionGenerator
          style="karaoke_fill"
          onStyleChange={() => {}}
          styles={[{ id: 'karaoke_fill', name: 'Karaoke Fill' }]}
        />
      </ProjectProvider>,
    );
  };

  it('only offers clips that actually have audio', async () => {
    renderGen();
    await waitFor(() => expect(screen.getByLabelText('Clip')).toBeTruthy());
    const options = Array.from(screen.getByLabelText('Clip').querySelectorAll('option')).map((o) => o.textContent);
    expect(options.some((t) => t?.includes('vlog.mp4'))).toBe(true);
    expect(options.some((t) => t?.includes('silent.mp4'))).toBe(false);
  });

  it('transcribes the source then remaps the words through the cut', async () => {
    renderGen();
    await waitFor(() => expect(screen.getByLabelText('Clip')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /Generate captions/ }));

    await waitFor(() => expect(cmds('add_captions').length).toBe(1));
    expect(cmds('transcribe')[0]).toMatchObject({ mediaId: 'm_1', langMode: 'hinglish', backend: 'auto' });
    // remapFromMedia is what keeps captions in sync after razoring — without
    // it the words sit at source times and drift on every cut.
    expect(cmds('add_captions')[0]).toMatchObject({
      remapFromMedia: 'm_1',
      style: 'karaoke_fill',
      lang: 'hi-Latn',
    });
    await screen.findByText(/3 words captioned with the faster-whisper backend/);
    // Words that fell into trimmed-out regions are reported, not hidden.
    expect(screen.getByText(/1 fell in trimmed-out regions/)).toBeTruthy();
  });

  it('surfaces a transcription failure instead of writing an empty track', async () => {
    harness.env.transcribeOk = false;
    renderGen();
    await waitFor(() => expect(screen.getByLabelText('Clip')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /Generate captions/ }));
    await screen.findByText('model not found');
    expect(cmds('add_captions').length).toBe(0);
  });

  it('remembers the language choice for next time', async () => {
    renderGen();
    await waitFor(() => expect(screen.getByLabelText('Language')).toBeTruthy());
    fireEvent.change(screen.getByLabelText('Language'), { target: { value: 'en' } });
    fireEvent.click(screen.getByRole('button', { name: /Generate captions/ }));
    await waitFor(() => expect(getLangMode()).toBe('en'));
    expect(cmds('add_captions')[0]).toMatchObject({ lang: 'en' });
  });
});

describe('settings', () => {
  it('toggles the editor keymap and reduced motion, and both persist', async () => {
    const { Settings } = await import('../src/ui/panels/Settings.tsx');
    const { getReducedMotion, getShortcutsEnabled } = await import('../src/ui/prefs.ts');
    // Shortcuts default ON — editors live on JKL.
    expect(getShortcutsEnabled()).toBe(true);
    render(<Settings onClose={() => {}} onShowSetup={() => {}} onShowKeymap={() => {}} onShowProjects={() => {}} />);

    fireEvent.click(screen.getByLabelText('Editor keyboard shortcuts'));
    expect(getShortcutsEnabled()).toBe(false);

    fireEvent.click(screen.getByLabelText('Reduced motion'));
    expect(getReducedMotion()).toBe(true);
    expect(document.documentElement.dataset.reducedMotion).toBe('on');
  });

  it('re-arms the setup check', async () => {
    const { Settings } = await import('../src/ui/panels/Settings.tsx');
    const { hasOnboarded, markOnboarded } = await import('../src/ui/prefs.ts');
    markOnboarded();
    const onShowSetup = vi.fn();
    render(<Settings onClose={() => {}} onShowSetup={onShowSetup} onShowKeymap={() => {}} onShowProjects={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: /Run the setup check again/ }));
    expect(onShowSetup).toHaveBeenCalled();
    expect(hasOnboarded()).toBe(false);
  });
});

describe('keyboard card', () => {
  it('lists a shortcut from every group', async () => {
    const { KeymapCard } = await import('../src/ui/panels/KeymapCard.tsx');
    render(<KeymapCard enabled onClose={() => {}} />);
    expect(screen.getByText('Play / pause the program monitor')).toBeTruthy();
    expect(screen.getByText('Razor tool')).toBeTruthy();
    expect(screen.getByText('Ripple delete (closes the gap)')).toBeTruthy();
    expect(screen.getByText('Zoom to fit the sequence')).toBeTruthy();
  });

  it('says so when the keymap is switched off, instead of listing dead keys', async () => {
    const { KeymapCard } = await import('../src/ui/panels/KeymapCard.tsx');
    render(<KeymapCard enabled={false} onClose={() => {}} />);
    expect(screen.getByText(/switched off in Settings/)).toBeTruthy();
  });
});

describe('UI scale', () => {
  it('is offered when the desktop bridge can zoom the frame', async () => {
    const setZoomFactor = vi.fn();
    vi.stubGlobal('sangam', { invoke: async () => ({}), setZoomFactor });
    const { Settings } = await import('../src/ui/panels/Settings.tsx');
    const { getUiScale } = await import('../src/ui/prefs.ts');
    render(<Settings onClose={() => {}} onShowSetup={() => {}} onShowKeymap={() => {}} onShowProjects={() => {}} />);

    const select = screen.getByLabelText('UI scale') as HTMLSelectElement;
    expect(select.disabled).toBe(false);
    fireEvent.change(select, { target: { value: '150' } });
    expect(getUiScale()).toBe(150);
    // Frame zoom, not CSS: a CSS zoom would scale the timeline's measured
    // pointer positions but not its pixel constants, so trims would miss.
    expect(setZoomFactor).toHaveBeenCalledWith(1.5);
    vi.unstubAllGlobals();
  });

  it('says the browser has its own zoom rather than offering a dead control', async () => {
    const { Settings } = await import('../src/ui/panels/Settings.tsx');
    render(<Settings onClose={() => {}} onShowSetup={() => {}} onShowKeymap={() => {}} onShowProjects={() => {}} />);
    expect((screen.getByLabelText('UI scale') as HTMLSelectElement).disabled).toBe(true);
    expect(screen.getByText(/use its own zoom/)).toBeTruthy();
  });
});
