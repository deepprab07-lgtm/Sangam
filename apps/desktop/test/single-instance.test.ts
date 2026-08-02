// @vitest-environment node
/**
 * One Sangam per profile: what the user is told when a second launch is
 * refused.
 *
 * The LOCK itself is a two-process fact and cannot be seen from here — that is
 * `scripts/smoke-single-instance.mjs`, which starts a real shell and then
 * launches a real second one. What IS testable, and is the part that goes
 * wrong quietly, is the decision about whether to say anything at all: too
 * eager and a double-clicked shortcut nags every time; too shy and a launch
 * naming a different project looks like the app ignored it.
 */

import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

// Same reason as packaging.test.ts: main.cjs exits when it is not run by
// Electron, so this decision lives in its own CJS module to be reachable here.
const requireCjs = createRequire(import.meta.url);
const { samePath, secondInstanceNotice } = requireCjs('../electron/single-instance.cjs') as {
  samePath: (a: string | null, b: string | null, platform?: string) => boolean;
  secondInstanceNotice: (o: {
    requested: string | null;
    open: string | null;
    platform?: string;
  }) => { title: string; message: string; detail: string } | null;
};

describe('samePath', () => {
  it('ignores a trailing separator', () => {
    expect(samePath('/home/p/Shorts/', '/home/p/Shorts', 'linux')).toBe(true);
  });

  it('resolves relative paths against the process cwd', () => {
    expect(samePath(process.cwd(), '.', 'linux')).toBe(true);
  });

  it('folds case on Windows and macOS, not on Linux', () => {
    expect(samePath('/A/Shorts', '/a/shorts', 'win32')).toBe(true);
    expect(samePath('/A/Shorts', '/a/shorts', 'darwin')).toBe(true);
    // Two genuinely different directories on a case-sensitive filesystem.
    expect(samePath('/A/Shorts', '/a/shorts', 'linux')).toBe(false);
  });

  it('is false when either side is missing — nothing to compare', () => {
    expect(samePath(null, '/home/p/Shorts', 'linux')).toBe(false);
    expect(samePath('/home/p/Shorts', null, 'linux')).toBe(false);
  });
});

describe('secondInstanceNotice', () => {
  it('says nothing when the second launch named no project', () => {
    // Someone clicked the icon again. Raising the window is the whole answer.
    expect(secondInstanceNotice({ requested: null, open: '/p/Shorts', platform: 'linux' })).toBe(
      null,
    );
  });

  it('says nothing when the second launch named the project already open', () => {
    // The common case by far: a shortcut carrying SANGAM_PROJECT_DIR,
    // double-clicked. A dialog here would be pure noise.
    expect(
      secondInstanceNotice({ requested: '/p/Shorts/', open: '/p/Shorts', platform: 'linux' }),
    ).toBe(null);
  });

  it('names BOTH projects when the second launch wanted a different one', () => {
    const notice = secondInstanceNotice({
      requested: '/p/Wedding',
      open: '/p/Shorts',
      platform: 'linux',
    });
    expect(notice).not.toBe(null);
    // Both paths, so the user can see which is which rather than being told
    // only that something was refused.
    //
    // Resolved, not literal: `platform` only chooses the case-folding rule for
    // the "is this the same folder?" comparison. What gets SHOWN is
    // path.resolve() on the real host, and that is right — on Windows
    // `/p/Shorts` is a path on the current drive, so `C:\p\Shorts` is the
    // honest thing to put in front of a user. Asserting the POSIX literal
    // tested the fixture's separator rather than the product's behaviour.
    expect(notice?.detail).toContain(resolve('/p/Shorts'));
    expect(notice?.detail).toContain(resolve('/p/Wedding'));
    // And what to do about it.
    expect(notice?.detail).toContain('Open project…');
    // It must be clear nothing was changed — the fear on reading "already
    // running" is that two copies fought over the file.
    expect(notice?.detail).toContain('nothing was changed');
  });

  it('handles a running window that has no project open yet', () => {
    const notice = secondInstanceNotice({
      requested: '/p/Wedding',
      open: null,
      platform: 'linux',
    });
    expect(notice?.detail).toContain(resolve('/p/Wedding'));
    expect(notice?.detail).toContain('no project open yet');
    // No second path to report, and it must not invent one.
    expect(notice?.detail).not.toContain('null');
    expect(notice?.detail).not.toContain('undefined');
  });
});
