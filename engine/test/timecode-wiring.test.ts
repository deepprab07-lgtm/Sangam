/**
 * Source timecode, from a file's `tmcd` track to the exported master.
 *
 * `formats/test/timecode.test.ts` proves the arithmetic (including an
 * exhaustive drop-frame hour). This proves the WIRING, which is a different
 * thing: that import reads it, that a clip can answer "which frame of the
 * original is this", and that an export actually writes it into the file —
 * measured with ffprobe, not from the export's return value.
 *
 * Why it matters: a client's notes, a chapter list and a colourist's conform
 * are all conversations in timecode. A master that starts at 00:00:00:00 when
 * the timeline starts at 01:00:00:00 puts every note an hour out, and nobody
 * discovers that until somebody else is reading the file.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activeSequence, emptyDocument, rt, type SangamDocument } from '@sangam/formats';
import { applyEdits, type EditOp } from '../src/ops.js';
import { probeMedia } from '../src/probe.js';
import { FfmpegRenderer } from '../src/render/ffmpeg.js';
import { sourceTimecodeAt } from '../src/media-link.js';

const run = promisify(execFile);
const renderer = new FfmpegRenderer();
let dir: string;
/** A .mov with a real tmcd track starting at 10:31:44:02. */
let stamped: string;
/** The same picture with no timecode at all — most consumer footage. */
let bare: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'tc-'));
  stamped = join(dir, 'camera-a.mov');
  bare = join(dir, 'phone.mp4');
  await run('ffmpeg', [
    '-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=duration=2:size=320x180:rate=25',
    '-timecode', '10:31:44:02', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
    stamped,
  ]);
  await run('ffmpeg', [
    '-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=duration=2:size=320x180:rate=25',
    '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', bare,
  ]);
}, 90_000);

const edit = (d: SangamDocument, ops: EditOp[]): SangamDocument => {
  const out = applyEdits(d, ops);
  if (!out.ok) throw new Error(JSON.stringify(out.issues));
  return out.doc;
};

function doc(mediaPath: string, startTimecode?: string): SangamDocument {
  const d = emptyDocument('p', 'tc', {
    width: 320, height: 180, fps: rt(25, 1), sampleRate: 48000,
  });
  d.media['m_a'] = {
    id: 'm_a', path: mediaPath, kind: 'video', dur: rt(2, 1),
    width: 320, height: 180, fps: rt(25, 1), hasAudio: false,
    ...(startTimecode !== undefined ? { startTimecode } : {}),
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

async function fileTimecode(path: string): Promise<string | null> {
  const { stdout } = await run('ffprobe', [
    '-v', 'error', '-show_entries', 'format_tags=timecode:stream_tags=timecode',
    '-of', 'default=nw=1:nk=1', path,
  ]);
  // Split on \r?\n and trim each line, not just the whole string. ffprobe
  // prints BOTH the format tag and the stream tag, so there are two lines;
  // trimming the whole output only strips the final line's CRLF and the first
  // line keeps its \r. On Windows that made a correct export read as
  // '01:00:00:00\r' — a test bug that looked exactly like a renderer bug.
  const first = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line !== '');
  return first === undefined ? null : first;
}

describe('import reads the source timecode', () => {
  it('picks it up from a file that has one', async () => {
    const item = await probeMedia(stamped);
    expect(item.startTimecode).toBe('10:31:44:02');
  }, 60_000);

  it('leaves it ABSENT on a file that has none, rather than inventing 00:00:00:00', async () => {
    // An invented zero is indistinguishable from a real one, and a conform
    // against it would look right and be wrong.
    const item = await probeMedia(bare);
    expect(item.startTimecode).toBeUndefined();
  }, 60_000);
});

describe('which frame of the original is this', () => {
  it('offsets the source timecode by the clip in-point', () => {
    const media = { startTimecode: '10:31:44:02', fps: rt(25, 1) };
    expect(sourceTimecodeAt(media, rt(0, 1))).toBe('10:31:44:02');
    // 23 frames in: still inside the same second, at frame 25 of 25 → rolls.
    expect(sourceTimecodeAt(media, rt(23, 25))).toBe('10:31:45:00');
    expect(sourceTimecodeAt(media, rt(1, 1))).toBe('10:31:45:02');
    expect(sourceTimecodeAt(media, rt(60, 1))).toBe('10:32:44:02');
  });

  it('answers undefined when the source has no timecode', () => {
    expect(sourceTimecodeAt({ fps: rt(25, 1) }, rt(1, 1))).toBeUndefined();
  });

  it('keeps drop frame across the boundary that skips labels', () => {
    // The clip starts at 00:00:59;28; two frames later the label jumps past
    // ;00 and ;01 to 00:01:00;02, and a naive "add two seconds" would not.
    const media = { startTimecode: '00:00:59;28', fps: rt(30000, 1001) };
    expect(sourceTimecodeAt(media, rt(2, 30))).toBe('00:01:00;02');
  });
});

describe('set_media_props / set_sequence_props', () => {
  it('accepts a timecode, and refuses one that is not a label', () => {
    const d = doc(bare);
    const ok = edit(d, [{ op: 'set_media_props', media: 'm_a', startTimecode: '01:00:00:00' }]);
    expect(ok.media['m_a']!.startTimecode).toBe('01:00:00:00');
    const cleared = edit(ok, [{ op: 'set_media_props', media: 'm_a', startTimecode: null }]);
    expect(cleared.media['m_a']!.startTimecode).toBeUndefined();

    const bad = applyEdits(d, [{ op: 'set_media_props', media: 'm_a', startTimecode: '1:2:3' }]);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.issues[0]!.code).toBe('timecode.malformed');
  });

  it('checks a SEQUENCE timecode against that sequence’s rate', () => {
    // A drop-frame label on a 25 fps sequence is a string from another
    // project, and reading it as non-drop would answer with the wrong frame.
    const d = doc(bare);
    const seqId = activeSequence(d).id;
    const bad = applyEdits(d, [
      { op: 'set_sequence_props', sequence: seqId, startTimecode: '01:00:00;00' },
    ]);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.issues[0]!.code).toBe('timecode.no_drop_frame');

    const ok = edit(d, [{ op: 'set_sequence_props', sequence: seqId, startTimecode: '01:00:00:00' }]);
    expect(activeSequence(ok).settings.startTimecode).toBe('01:00:00:00');
  });

  it('refuses a label drop frame skips, at a rate where drop frame is real', () => {
    const d = emptyDocument('p', 'df', {
      width: 320, height: 180, fps: rt(30000, 1001), sampleRate: 48000,
    });
    const seqId = activeSequence(d).id;
    const bad = applyEdits(d, [
      { op: 'set_sequence_props', sequence: seqId, startTimecode: '00:01:00;00' },
    ]);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.issues[0]!.code).toBe('timecode.dropped_label');
  });
});

describe('the burn-in', () => {
  /** Non-empty pixels in the bottom strip — where the burn sits. */
  const inkInBottomStrip = async (png: Buffer, label: string): Promise<number> => {
    const p = join(dir, `${label}.png`);
    const raw = join(dir, `${label}.raw`);
    await writeFile(p, png);
    await run('ffmpeg', ['-y', '-loglevel', 'error', '-i', p,
      '-vf', 'crop=320:40:0:140,format=gray', '-f', 'rawvideo', '-pix_fmt', 'gray', raw]);
    // readFile, not `cat`. Spawning a Unix coreutil to read a file we just
    // wrote is `spawn cat ENOENT` on a Windows box without Git Bash on PATH —
    // which is a normal Windows 11 machine, and the platform this ships on.
    const buf = await readFile(raw);
    let bright = 0;
    for (const v of buf) if (v > 200) bright++;
    return bright;
  };

  it('draws the label for the instant asked for, not the clip’s first frame', async () => {
    /*
     * The reason a burn-in is two implementations rather than one. drawtext's
     * own `timecode=` counter starts at the first frame the FILTER sees, so a
     * single-frame render would show the clip's opening label whatever time
     * was requested — a preview that is wrong everywhere except frame 0.
     *
     * Measured as ink, not as a string: this reads the picture, and two
     * different instants must not produce identical pixels.
     */
    let d = doc(stamped);
    const seqId = activeSequence(d).id;
    d = edit(d, [{ op: 'set_sequence_props', sequence: seqId, startTimecode: '01:00:00:00' }]);
    d = edit(d, [{ op: 'add_effect', clip: 'c_1', type: 'text.timecode', params: { size: 24, position: 'bottom' } }]);

    const first = await renderer.renderFrame(d, { at: rt(0, 1), width: 320 });
    const later = await renderer.renderFrame(d, { at: rt(20, 25), width: 320 });
    // There IS a burn-in…
    expect(await inkInBottomStrip(first.png, 'burn-0')).toBeGreaterThan(50);
    // …and it is not the same digits at a different instant.
    expect(await inkInBottomStrip(later.png, 'burn-20')).not.toBe(
      await inkInBottomStrip(first.png, 'burn-0'),
    );
  }, 240_000);

  it('draws NOTHING when there is no timecode to draw, rather than a wrong number', async () => {
    // source='source' on a file with no timecode. A burn-in showing a
    // confidently wrong 00:00:00:00 is worse than no burn-in.
    const d = edit(doc(bare), [
      { op: 'add_effect', clip: 'c_1', type: 'text.timecode', params: { size: 24, source: 'source' } },
    ]);
    const { png } = await renderer.renderFrame(d, { at: rt(0, 1), width: 320 });
    const plain = await renderer.renderFrame(doc(bare), { at: rt(0, 1), width: 320 });
    expect(await inkInBottomStrip(png, 'burn-none')).toBe(
      await inkInBottomStrip(plain.png, 'burn-plain'),
    );
  }, 240_000);
});

describe('the export carries it', () => {
  it('writes the sequence start timecode into the file, without being asked', async () => {
    // Inherited, not re-specified: an export that needed the timecode passed
    // by hand is one somebody will forget on the take that matters.
    const d = edit(doc(stamped), [
      { op: 'set_sequence_props', sequence: activeSequence(doc(stamped)).id, startTimecode: '01:00:00:00' },
    ]);
    const out = join(dir, 'master.mov');
    await renderer.exportSequence(d, { outputPath: out, encoder: 'prores', proresProfile: 'lt' });
    expect(await fileTimecode(out)).toBe('01:00:00:00');
  }, 240_000);

  it('an explicit startTimecode wins, and no timecode means none in the file', async () => {
    const plain = join(dir, 'plain.mp4');
    await renderer.exportSequence(doc(stamped), { outputPath: plain, crf: 30 });
    expect(await fileTimecode(plain)).toBeNull();

    const stampedOut = join(dir, 'stamped.mp4');
    await renderer.exportSequence(doc(stamped), {
      outputPath: stampedOut, crf: 30, startTimecode: '02:15:00:00',
    });
    expect(await fileTimecode(stampedOut)).toBe('02:15:00:00');
  }, 240_000);
});
