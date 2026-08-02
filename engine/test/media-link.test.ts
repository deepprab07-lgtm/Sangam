/**
 * Offline media and relinking — "move a drive and every project breaks".
 *
 * The failure this closes is total and quiet: the project opens, the timeline
 * is intact, every grade and caption is where it was, and nothing renders. It
 * happens on a renamed folder, a new drive letter, and every hand-off to
 * somebody else.
 *
 * What is measured here is the BEHAVIOUR under a missing file, not the API
 * shape: the frame still renders (with a card that names the file), the export
 * still completes (and warns by name), and the relink is an ordinary undoable
 * edit rather than a special mode.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { copyFile, mkdir, mkdtemp, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activeSequence, emptyDocument, rt, type SangamDocument } from '@sangam/formats';
import { applyEdits, type EditOp } from '../src/ops.js';
import { FfmpegRenderer } from '../src/render/ffmpeg.js';
import { findRelinkCandidates, mediaOnline, offlineMedia } from '../src/media-link.js';

const run = promisify(execFile);
const renderer = new FfmpegRenderer();
let dir: string;
let homeDir: string;
let awayDir: string;
let barsMp4: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'link-'));
  homeDir = join(dir, 'footage');
  awayDir = join(dir, 'moved');
  await mkdir(homeDir, { recursive: true });
  await mkdir(awayDir, { recursive: true });
  barsMp4 = join(homeDir, 'beach-b-roll.mp4');
  await run('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', 'testsrc2=duration=2:size=320x180:rate=30',
    '-pix_fmt', 'yuv420p', barsMp4,
  ]);
}, 60_000);

function doc(path: string, sizeBytes?: number): SangamDocument {
  const d = emptyDocument('p', 'link', {
    width: 320, height: 180, fps: rt(30, 1), sampleRate: 48000,
  });
  d.media['m_a'] = {
    id: 'm_a', path, kind: 'video', dur: rt(2, 1),
    width: 320, height: 180, fps: rt(30, 1), hasAudio: false,
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
  };
  activeSequence(d).tracks.push({
    id: 't_v1', kind: 'video', name: 'V1', clips: ['c_1'], muted: false, locked: false,
  });
  d.clips['c_1'] = {
    id: 'c_1', track: 't_v1', media: 'm_a',
    in: rt(0, 1), dur: rt(1, 1), start: rt(0, 1), fx: [], speed: rt(1, 1), volume: 1,
  };
  return d;
}

const edit = (d: SangamDocument, ops: EditOp[]): SangamDocument => {
  const out = applyEdits(d, ops);
  if (!out.ok) throw new Error(JSON.stringify(out.issues));
  return out.doc;
};

describe('knowing what is offline', () => {
  it('checks the filesystem, and never calls a virtual layer offline', () => {
    expect(mediaOnline({ kind: 'video', path: barsMp4 })).toBe(true);
    expect(mediaOnline({ kind: 'video', path: join(homeDir, 'gone.mp4') })).toBe(false);
    // A title has no file to lose. Reporting one offline would put a red card
    // on every project that uses text.
    for (const kind of ['text', 'shape', 'solid', 'adjustment', 'sequence']) {
      expect(mediaOnline({ kind, path: kind }), kind).toBe(true);
    }
  });

  it('lists exactly the missing items', () => {
    expect(offlineMedia(doc(barsMp4))).toEqual([]);
    expect(offlineMedia(doc(join(homeDir, 'gone.mp4'))).map((m) => m.id)).toEqual(['m_a']);
  });
});

describe('finding a replacement', () => {
  it('matches by name, and says whether the SIZE agrees too', async () => {
    const moved = join(awayDir, 'beach-b-roll.mp4');
    // node:fs, not `cp` and `stat -c`. Those are Unix coreutils: on a Windows
    // 11 machine without Git Bash on PATH they are `spawn cp ENOENT`, and
    // `stat -c` does not exist on Windows at all. The GitHub windows runner
    // happens to have both, which is why CI passed this and a real Windows
    // box did not — the runner is more forgiving than the platform we ship on.
    await copyFile(barsMp4, moved);
    const size = String((await stat(moved)).size);

    // The document remembers the size it imported, so an identical file is
    // an "exact" match rather than a hopeful one.
    const exact = findRelinkCandidates(
      doc(join(homeDir, 'beach-b-roll-missing.mp4'), Number(size)),
      awayDir,
    );
    // Name does not match — nothing is offered rather than something wrong.
    expect(exact).toEqual([]);

    const found = findRelinkCandidates(doc('/nowhere/beach-b-roll.mp4', Number(size)), awayDir);
    expect(found).toHaveLength(1);
    expect(found[0]!.match).toBe('exact');
    expect(found[0]!.path).toBe(moved);

    // A same-named file of a DIFFERENT size is very probably the right clip
    // re-encoded. Offered, but marked — silently swapping it in would change
    // which frames the cut reads.
    const reencoded = findRelinkCandidates(doc('/nowhere/beach-b-roll.mp4', 999), awayDir);
    expect(reencoded[0]!.match).toBe('name');
    expect(reencoded[0]!.expectedBytes).toBe(999);
  }, 60_000);

  it('returns nothing when the project is fully online, without walking anything', () => {
    expect(findRelinkCandidates(doc(barsMp4), awayDir)).toEqual([]);
  });

  it('treats an unreadable folder as "no candidates", not an error', () => {
    expect(() => findRelinkCandidates(doc('/nowhere/x.mp4'), '/no/such/folder')).not.toThrow();
    expect(findRelinkCandidates(doc('/nowhere/x.mp4'), '/no/such/folder')).toEqual([]);
  });
});

describe('relink_media', () => {
  it('moves the path and nothing else, so no clip ripples', () => {
    const before = doc('/nowhere/beach-b-roll.mp4', 111);
    const after = edit(before, [
      { op: 'relink_media', media: 'm_a', path: barsMp4, sizeBytes: 222 },
    ]);
    expect(after.media['m_a']!.path).toBe(barsMp4);
    expect(after.media['m_a']!.sizeBytes).toBe(222);
    // Duration and dimensions are the document's, not the new file's: every
    // clip keeps its in-point and nothing shifts underneath the edit.
    expect(after.media['m_a']!.dur).toEqual(rt(2, 1));
    expect(after.clips['c_1']!.in).toEqual(rt(0, 1));
    expect(after.clips['c_1']!.dur).toEqual(rt(1, 1));
  });

  it('refuses an unknown media, an empty path, and a virtual layer', () => {
    const d = doc(barsMp4);
    const bad = (ops: EditOp[]): { code: string } => {
      const r = applyEdits(d, ops);
      if (r.ok) throw new Error('expected a refusal');
      return { code: r.issues[0]!.code };
    };
    expect(bad([{ op: 'relink_media', media: 'm_nope', path: '/x' }]).code).toBe('media.unknown');
    expect(bad([{ op: 'relink_media', media: 'm_a', path: '  ' }]).code).toBe('media.bad_path');

    const withText = edit(d, [
      { op: 'add_text_clip', track: 't_v1', start: rt(1, 1), text: 'hi' },
    ]);
    const textMedia = Object.values(withText.media).find((m) => m.kind === 'text')!;
    const r = applyEdits(withText, [
      { op: 'relink_media', media: textMedia.id, path: '/x.mp4' },
    ]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.issues[0]!.code).toBe('media.virtual');
  });
});

describe('rendering with a file that is gone', () => {
  it('draws a MEDIA OFFLINE card instead of failing the frame', async () => {
    const { png } = await renderer.renderFrame(doc('/nowhere/beach-b-roll.mp4'), {
      at: rt(0, 2), width: 320,
    });
    const p = join(dir, 'offline.png');
    await writeFile(p, png);
    const raw = join(dir, 'offline.raw');
    await run('ffmpeg', ['-y', '-loglevel', 'error', '-i', p, '-f', 'rawvideo', '-pix_fmt', 'rgb24', raw]);
    const buf = await readFile(raw);
    const px = (x: number, y: number): [number, number, number] => {
      const i = (y * 320 + x) * 3;
      return [buf[i]!, buf[i + 1]!, buf[i + 2]!];
    };
    /*
     * The border is the design system's red, and it is what makes the card
     * read as an error rather than as somebody's dark title card.
     *
     * Scanned across the left edge rather than sampled at one column: the
     * border's thickness scales with the frame (2px at 320x180, 7px at 1080p),
     * so a fixed x is a test that passes at one sequence size and fails at
     * another for no reason anybody would enjoy finding.
     */
    let reddest = 0;
    for (let x = 0; x < 10; x++) {
      const [r, g, b] = px(x, 90);
      if (r > 150 && g < 110 && b < 110) reddest = Math.max(reddest, r);
    }
    expect(reddest, 'no red border in the left 10 columns').toBeGreaterThan(150);
    // …and the middle is NOT black: there is a card there, with type on it.
    const [cr] = px(160, 90);
    expect(cr).toBeGreaterThan(10);
  }, 180_000);

  it('EXPORTS, and names every missing file in the warnings', async () => {
    const out = join(dir, 'offline-export.mp4');
    const result = await renderer.exportSequence(doc('/nowhere/beach-b-roll.mp4'), {
      outputPath: out, crf: 30,
    });
    expect(result.outputPath).toBe(out);
    const warned = (result.warnings ?? []).filter((w) => w.includes('MEDIA OFFLINE'));
    expect(warned).toHaveLength(1);
    // The PATH, not a count. "3 clips were offline" tells an editor there is
    // a problem; the path tells them which drive to plug in.
    expect(warned[0]).toContain('beach-b-roll.mp4');
    expect(warned[0]).toContain('relink_media');
  }, 240_000);

  it('renders normally again once relinked — the whole point', async () => {
    const relinked = edit(doc('/nowhere/beach-b-roll.mp4'), [
      { op: 'relink_media', media: 'm_a', path: barsMp4 },
    ]);
    const { png } = await renderer.renderFrame(relinked, { at: rt(0, 2), width: 320 });
    const p = join(dir, 'relinked.png');
    await writeFile(p, png);
    const raw = join(dir, 'relinked.raw');
    await run('ffmpeg', ['-y', '-loglevel', 'error', '-i', p, '-f', 'rawvideo', '-pix_fmt', 'rgb24', raw]);
    const buf = await readFile(raw);
    // testsrc2's top-left corner is a bright colour bar, not a dark card.
    const i = (40 * 320 + 20) * 3;
    const sum = buf[i]! + buf[i + 1]! + buf[i + 2]!;
    expect(sum).toBeGreaterThan(200);
  }, 180_000);
});

describe('a moved folder, end to end', () => {
  it('goes offline, is found in the new folder, relinks, and renders', async () => {
    // The actual scenario: somebody renames the folder their footage is in.
    const movedDir = join(dir, 'footage-renamed');
    await mkdir(movedDir, { recursive: true });
    const movedFile = join(movedDir, 'beach-b-roll.mp4');
    await rename(barsMp4, movedFile);

    try {
      let d = doc(barsMp4);
      expect(offlineMedia(d)).toHaveLength(1);

      const candidates = findRelinkCandidates(d, movedDir);
      expect(candidates).toHaveLength(1);
      expect(candidates[0]!.media).toBe('m_a');

      d = edit(d, [
        { op: 'relink_media', media: 'm_a', path: candidates[0]!.path, sizeBytes: candidates[0]!.sizeBytes },
      ]);
      expect(offlineMedia(d)).toEqual([]);
      const { png } = await renderer.renderFrame(d, { at: rt(0, 2), width: 320 });
      expect(png.length).toBeGreaterThan(1000);
    } finally {
      // Put it back for the other files in this suite.
      await rename(movedFile, barsMp4);
    }
  }, 180_000);
});
