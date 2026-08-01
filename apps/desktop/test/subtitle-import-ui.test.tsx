/**
 * The Captions workspace can import a subtitle file.
 *
 * The point of these cases is not that the button calls the command — it is
 * that the WARNINGS reach the screen. `import_captions` estimates word times
 * from line timings, and a panel that showed a success tick and swallowed
 * that would leave someone picking Karaoke Fill quietly wondering why the
 * sweep never lands on the beat.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SubtitleImport } from '../src/ui/panels/SubtitleImport.tsx';

const invoke = vi.hoisted(() => vi.fn());
// ApiError must be on the mock: hooks/errors.ts does `err instanceof ApiError`,
// and a missing export makes describeError throw instead of describing.
vi.mock('../src/ui/api.ts', () => {
  class ApiError extends Error {
    code: string;
    constructor(code: string, message: string) {
      super(message);
      this.code = code;
    }
  }
  return { invoke, ApiError };
});
vi.mock('../src/ui/store.tsx', () => ({
  useProject: () => ({ mutate: (run: () => unknown) => run() }),
}));

afterEach(() => {
  cleanup();
  invoke.mockReset();
});

const SRT = new File(
  ['1\n00:00:01,000 --> 00:00:03,500\nkya haal hai doston\n'],
  'creator.srt',
  { type: 'text/plain' },
);

/**
 * jsdom 25's `File` implements `Blob` but NOT `Blob.text()`, which every
 * browser and Electron have had since 2020 and which is what the component
 * uses. Polyfilled here rather than worked around in the component: reading a
 * picked file with a FileReader to suit a test environment would be the tail
 * wagging the dog.
 */
if (typeof File.prototype.text !== 'function') {
  Object.defineProperty(File.prototype, 'text', {
    configurable: true,
    value(this: File) {
      return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsText(this);
      });
    },
  });
}

/**
 * Pick a file. `@testing-library/user-event` is not a dependency here, and a
 * file input's `files` is read-only, so the list is installed directly — which
 * is what user-event does underneath anyway.
 */
function choose(file: File): void {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  fireEvent.change(input);
}

describe('SubtitleImport', () => {
  it('sends the file CONTENT and the chosen style, not a path', async () => {
    invoke.mockResolvedValue({ ok: true, format: 'srt', cueCount: 1, wordCount: 4, warnings: [] });
    render(<SubtitleImport style="word_pop" />);

    choose(SRT);

    await waitFor(() => expect(invoke).toHaveBeenCalled());
    const [cmd, args] = invoke.mock.calls[0]!;
    expect(cmd).toBe('import_captions');
    expect(args.fileName).toBe('creator.srt');
    expect(args.style).toBe('word_pop');
    // The browser has no path to give, and must not invent one.
    expect(args.path).toBeUndefined();
    expect(String(args.text)).toContain('kya haal hai doston');
  });

  it('shows every warning the import returned, not a success tick', async () => {
    invoke.mockResolvedValue({
      ok: true,
      format: 'srt',
      cueCount: 2,
      wordCount: 8,
      warnings: [
        '8 word times were ESTIMATED from cue timings',
        'cue 1: inline styling was removed — the caption style owns the look',
      ],
    });
    render(<SubtitleImport style="karaoke_fill" />);
    choose(SRT);

    await screen.findByText(/ESTIMATED/);
    expect(screen.getByText(/2 cues imported/i)).toBeTruthy();
    expect(screen.getByText(/inline styling was removed/)).toBeTruthy();
  });

  it('reports a refusal with the file name and the reason', async () => {
    invoke.mockRejectedValue(
      Object.assign(new Error('this does not look like an SRT, WebVTT or ASS/SSA file'), {
        code: 'subtitle.unknown_format',
      }),
    );
    render(<SubtitleImport style="minimal" />);
    choose(SRT);

    // Wait for the ERROR specifically. Waiting for anything containing the
    // file name is satisfied by the "Reading creator.srt…" busy line, which
    // is already on screen — a race that passes on an idle machine and fails
    // in a full run.
    const message = await screen.findByText(/does not look like an SRT/);
    expect(message.textContent).toContain('creator.srt');
  });
});
