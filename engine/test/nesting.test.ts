/**
 * Nesting: the ops that build the graph, the guards that refuse a bad one,
 * and the two render paths that have to agree about what a nest looks like.
 *
 * The render cases are the expensive half and the ones worth having: a nest
 * that only LOOKS right in the frame server and re-encodes wrong on export is
 * exactly the bug this feature invites.
 */

import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_NEST_DEPTH,
  activeSequence,
  childSequences,
  emptyDocument,
  rt,
  toSeconds,
  validateDocument,
  type SangamDocument,
} from '@sangam/formats';
import { applyEdits, type EditOp } from '../src/ops.js';
import { sequenceDuration, summarizeTimeline } from '../src/timeline.js';
import { FfmpegRenderer } from '../src/render/ffmpeg.js';

const execFileAsync = promisify(execFile);
const renderer = new FfmpegRenderer();

let mediaDir: string;
let redMp4: string;
let blueMp4: string;

beforeAll(async () => {
  mediaDir = await mkdtemp(join(tmpdir(), 'sangam-nest-test-'));
  redMp4 = join(mediaDir, 'red.mp4');
  blueMp4 = join(mediaDir, 'blue.mp4');
  for (const [path, color] of [
    [redMp4, 'red'],
    [blueMp4, 'blue'],
  ] as const) {
    await execFileAsync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', `color=c=${color}:s=320x180:r=30:d=6`,
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6:sample_rate=48000',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '18', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-shortest', path,
    ]);
  }
}, 120_000);

afterAll(async () => {
  await rm(mediaDir, { recursive: true, force: true });
});

function baseDoc(): SangamDocument {
  const doc = emptyDocument('proj_nest', 'Nest', {
    width: 320,
    height: 180,
    fps: rt(30, 1),
    sampleRate: 48000,
  });
  doc.media['m_red'] = {
    id: 'm_red', path: redMp4, kind: 'video', dur: rt(6, 1),
    width: 320, height: 180, fps: rt(30, 1), hasAudio: true,
  };
  doc.media['m_blue'] = {
    id: 'm_blue', path: blueMp4, kind: 'video', dur: rt(6, 1),
    width: 320, height: 180, fps: rt(30, 1), hasAudio: true,
  };
  return doc;
}

function mustApply(doc: SangamDocument, ops: EditOp[]): SangamDocument {
  const out = applyEdits(doc, ops);
  if (!out.ok) throw new Error(JSON.stringify(out.issues));
  return out.doc;
}

function refuses(doc: SangamDocument, ops: EditOp[]): string {
  const out = applyEdits(doc, ops);
  if (out.ok) throw new Error('expected the batch to be refused');
  return out.issues[0]!.code;
}

/**
 * Master with one 2s red clip, plus an "Insert" sequence holding one 2s blue
 * clip. Returns the ids the tests address by name.
 */
function twoSequences(): { doc: SangamDocument; insert: string; masterTrack: string } {
  let doc = baseDoc();
  const created: string[][] = [];
  const run = (ops: EditOp[]): void => {
    const out = applyEdits(doc, ops);
    if (!out.ok) throw new Error(JSON.stringify(out.issues));
    doc = out.doc;
    created.push(out.results.flatMap((r) => r.created));
  };
  run([{ op: 'add_track', kind: 'video' }]);
  const masterTrack = created[0]![0]!;
  run([{ op: 'add_clip', track: masterTrack, media: 'm_red', start: rt(0, 1), dur: rt(2, 1) }]);
  run([{ op: 'create_sequence', name: 'Insert', activate: false }]);
  const insert = created[2]![0]!;
  run([{ op: 'add_track', kind: 'video', sequence: insert }]);
  const innerTrack = created[3]![0]!;
  run([{ op: 'add_clip', track: innerTrack, media: 'm_blue', start: rt(0, 1), dur: rt(2, 1) }]);
  return { doc, insert, masterTrack };
}

describe('sequence ops', () => {
  it('creates a sequence inheriting the active one\'s settings, and opens it by default', () => {
    const doc = mustApply(baseDoc(), [{ op: 'create_sequence', name: 'Short 9x16', width: 1080, height: 1920 }]);
    const short = Object.values(doc.sequences).find((s) => s.name === 'Short 9x16')!;
    expect(short.settings.width).toBe(1080);
    expect(short.settings.height).toBe(1920);
    // fps and sample rate came from the sequence it was created next to.
    expect(short.settings.fps).toEqual(rt(30, 1));
    expect(short.settings.sampleRate).toBe(48000);
    expect(doc.activeSequence).toBe(short.id);
    expect(validateDocument(doc).issues).toEqual([]);
  });

  it('keeps names unambiguous, because a name is how an agent addresses one', () => {
    const doc = mustApply(baseDoc(), [{ op: 'create_sequence', name: 'Short' }]);
    expect(refuses(doc, [{ op: 'create_sequence', name: 'short' }])).toBe('sequence.duplicate_name');
    expect(refuses(doc, [{ op: 'create_sequence', name: '  ' }])).toBe('sequence.bad_name');
  });

  it('resolves a sequence by id or name and lists what exists when it cannot', () => {
    const doc = mustApply(baseDoc(), [{ op: 'create_sequence', name: 'Short', activate: false }]);
    const byName = mustApply(doc, [{ op: 'set_active_sequence', sequence: 'Short' }]);
    expect(Object.values(byName.sequences).find((s) => s.id === byName.activeSequence)?.name).toBe('Short');
    const out = applyEdits(doc, [{ op: 'set_active_sequence', sequence: 'Nope' }]);
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.issues[0]!.code).toBe('ref.missing_sequence');
      expect(out.issues[0]!.message).toContain('sequences are:');
    }
  });

  it('gives each sequence its own tracks, settings, marks and captions', () => {
    const { doc, insert } = twoSequences();
    const master = activeSequence(doc);
    expect(master.tracks).toHaveLength(1);
    expect(doc.sequences[insert]!.tracks).toHaveLength(1);
    expect(master.tracks[0]!.id).not.toBe(doc.sequences[insert]!.tracks[0]!.id);

    const marked = mustApply(doc, [
      { op: 'set_marks', sequence: insert, in: rt(1, 1), out: rt(2, 1) },
    ]);
    expect(activeSequence(marked).marks).toBeUndefined();
    expect(marked.sequences[insert]!.marks).toEqual({ in: rt(1, 1), out: rt(2, 1) });
  });

  it('never conforms a sequence somebody chose the format for', () => {
    // Caught by driving the real command API, not by a unit test: a Short
    // created at 360x640 came back 640x360 because the first clip dropped into
    // it triggered auto-conform. Auto-conform is for the sequence a project
    // STARTS with; every later one exists because someone named its format.
    let doc = mustApply(baseDoc(), [
      { op: 'create_sequence', name: 'Short 9x16', width: 360, height: 640, activate: false },
    ]);
    const shortId = Object.values(doc.sequences).find((s) => s.name === 'Short 9x16')!.id;
    doc = mustApply(doc, [{ op: 'add_track', kind: 'video', sequence: shortId }]);
    const track = doc.sequences[shortId]!.tracks[0]!.id;
    // The FIRST clip in the whole project, landing in the Short.
    doc = mustApply(doc, [{ op: 'add_clip', track, media: 'm_red', start: rt(0, 1), dur: rt(1, 1) }]);
    expect(doc.sequences[shortId]!.settings.width).toBe(360);
    expect(doc.sequences[shortId]!.settings.height).toBe(640);
  });

  it('still conforms the sequence a project starts with (the v1 rule)', () => {
    let doc = emptyDocument('proj_conform', 'Conform', {
      width: 1920,
      height: 1080,
      fps: rt(30, 1),
      sampleRate: 48000,
    });
    doc.media['m_red'] = {
      id: 'm_red',
      path: redMp4,
      kind: 'video',
      dur: rt(6, 1),
      width: 320,
      height: 180,
      fps: rt(30, 1),
      hasAudio: true,
    };
    doc = mustApply(doc, [{ op: 'add_track', kind: 'video' }]);
    const track = activeSequence(doc).tracks[0]!.id;
    doc = mustApply(doc, [{ op: 'add_clip', track, media: 'm_red', start: rt(0, 1), dur: rt(1, 1) }]);
    expect(activeSequence(doc).settings.width).toBe(320);
    expect(activeSequence(doc).settings.height).toBe(180);
  });

  it('measures duration per sequence, not across the whole document', () => {
    const { doc, insert } = twoSequences();
    const longer = mustApply(doc, [
      { op: 'add_clip', track: activeSequence(doc).tracks[0]!.id, media: 'm_red', start: rt(4, 1), dur: rt(2, 1) },
    ]);
    expect(toSeconds(sequenceDuration(longer, activeSequence(longer)))).toBe(6);
    expect(toSeconds(sequenceDuration(longer, longer.sequences[insert]!))).toBe(2);
  });

  it('refuses to move a clip into another sequence', () => {
    const { doc, insert } = twoSequences();
    const clip = activeSequence(doc).tracks[0]!.clips[0]!;
    const innerTrack = doc.sequences[insert]!.tracks[0]!.id;
    expect(refuses(doc, [{ op: 'move_clip', clip, track: innerTrack, start: rt(3, 1) }])).toBe(
      'move.cross_sequence',
    );
  });

  it('deletes a sequence with everything that belonged to it', () => {
    const { doc, insert } = twoSequences();
    const innerClip = doc.sequences[insert]!.tracks[0]!.clips[0]!;
    const gone = mustApply(doc, [{ op: 'delete_sequence', sequence: insert }]);
    expect(gone.sequences[insert]).toBeUndefined();
    expect(gone.clips[innerClip]).toBeUndefined();
    // The master is untouched.
    expect(Object.keys(gone.clips)).toHaveLength(1);
    expect(validateDocument(gone).issues).toEqual([]);
  });

  it('will not delete the only sequence, nor one that is nested elsewhere', () => {
    const doc = baseDoc();
    expect(refuses(doc, [{ op: 'delete_sequence', sequence: doc.activeSequence }])).toBe('sequence.last');

    const { doc: two, insert, masterTrack } = twoSequences();
    const nested = mustApply(two, [
      { op: 'add_nested_clip', track: masterTrack, sequence: insert, start: rt(2, 1) },
    ]);
    const code = refuses(nested, [{ op: 'delete_sequence', sequence: insert }]);
    expect(code).toBe('sequence.in_use');
  });
});

describe('placing a nest', () => {
  it('mints one nest media per sequence and sizes the clip to the inner timeline', () => {
    const { doc, insert, masterTrack } = twoSequences();
    const out = applyEdits(doc, [
      { op: 'add_nested_clip', track: masterTrack, sequence: insert, start: rt(2, 1) },
    ]);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const clipId = out.results[0]!.created.at(-1)!;
    const clip = out.doc.clips[clipId]!;
    expect(toSeconds(clip.dur)).toBe(2);
    const media = out.doc.media[clip.media]!;
    expect(media.kind).toBe('sequence');
    expect(media.sequence).toBe(insert);
    // The nominal duration is NOT the inner length: see MediaItem.sequence.
    expect(toSeconds(media.dur)).toBe(86400);

    // A second nest of the same sequence reuses the media item.
    const again = mustApply(out.doc, [
      { op: 'add_nested_clip', track: masterTrack, sequence: insert, start: rt(4, 1) },
    ]);
    expect(Object.values(again.media).filter((m) => m.kind === 'sequence')).toHaveLength(1);
    expect(childSequences(again, again.activeSequence)).toEqual([insert]);
    expect(validateDocument(again).issues).toEqual([]);
  });

  it('refuses a nest on an audio track and an empty sequence', () => {
    const { doc, insert, masterTrack } = twoSequences();
    const withAudio = mustApply(doc, [{ op: 'add_track', kind: 'audio' }]);
    const audioTrack = activeSequence(withAudio).tracks.find((t) => t.kind === 'audio')!.id;
    expect(
      refuses(withAudio, [{ op: 'add_nested_clip', track: audioTrack, sequence: insert, start: rt(0, 1) }]),
    ).toBe('edit.kind_mismatch');

    const empty = mustApply(doc, [{ op: 'create_sequence', name: 'Empty', activate: false }]);
    expect(
      refuses(empty, [{ op: 'add_nested_clip', track: masterTrack, sequence: 'Empty', start: rt(3, 1) }]),
    ).toBe('sequence.empty');
  });

  it('refuses a cycle AT THE OP, naming the loop it would have made', () => {
    const { doc, insert, masterTrack } = twoSequences();
    // Master nests Insert…
    const nested = mustApply(doc, [
      { op: 'add_nested_clip', track: masterTrack, sequence: insert, start: rt(2, 1) },
    ]);
    // …so Insert may not nest the master.
    const innerTrack = nested.sequences[insert]!.tracks[0]!.id;
    const out = applyEdits(nested, [
      { op: 'add_nested_clip', track: innerTrack, sequence: nested.activeSequence, start: rt(3, 1) },
    ]);
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.issues[0]!.code).toBe('sequence.cycle');
      expect(out.issues[0]!.message).toContain('→');
    }
  });

  it('refuses to nest a sequence inside itself', () => {
    const { doc, masterTrack } = twoSequences();
    expect(
      refuses(doc, [
        { op: 'add_nested_clip', track: masterTrack, sequence: doc.activeSequence, start: rt(2, 1) },
      ]),
    ).toBe('sequence.cycle');
  });

  it('enforces the depth bound from BOTH directions', () => {
    // Build a chain s1 ⊃ s2 ⊃ … as deep as the bound allows, then one more.
    let doc = baseDoc();
    const trackOf = new Map<string, string>();
    const seqIds: string[] = [doc.activeSequence];
    trackOf.set(doc.activeSequence, (() => {
      const out = applyEdits(doc, [{ op: 'add_track', kind: 'video' }]);
      if (!out.ok) throw new Error('setup');
      doc = out.doc;
      return out.results[0]!.created[0]!;
    })());
    // Each level needs real content or add_nested_clip refuses an empty one.
    for (let i = 1; i < MAX_NEST_DEPTH + 1; i++) {
      const made = applyEdits(doc, [{ op: 'create_sequence', name: `S${i}`, activate: false }]);
      if (!made.ok) throw new Error('setup');
      doc = made.doc;
      const id = made.results[0]!.created[0]!;
      seqIds.push(id);
      const track = applyEdits(doc, [{ op: 'add_track', kind: 'video', sequence: id }]);
      if (!track.ok) throw new Error('setup');
      doc = track.doc;
      const tid = track.results[0]!.created[0]!;
      trackOf.set(id, tid);
      const clip = applyEdits(doc, [
        { op: 'add_clip', track: tid, media: 'm_blue', start: rt(0, 1), dur: rt(1, 1) },
      ]);
      if (!clip.ok) throw new Error('setup');
      doc = clip.doc;
    }
    // Nest each level into the one above it, bottom-up: legal up to the bound.
    for (let i = 0; i < MAX_NEST_DEPTH - 1; i++) {
      doc = mustApply(doc, [
        { op: 'add_nested_clip', track: trackOf.get(seqIds[i]!)!, sequence: seqIds[i + 1]!, start: rt(3, 1) },
      ]);
    }
    expect(validateDocument(doc).issues).toEqual([]);

    const tooDeep = applyEdits(doc, [
      {
        op: 'add_nested_clip',
        track: trackOf.get(seqIds[MAX_NEST_DEPTH - 1]!)!,
        sequence: seqIds[MAX_NEST_DEPTH]!,
        start: rt(3, 1),
      },
    ]);
    expect(tooDeep.ok).toBe(false);
    if (!tooDeep.ok) expect(tooDeep.issues[0]!.code).toBe('sequence.too_deep');
  });
});

describe('what an agent sees', () => {
  it('summarizes ONE sequence in full plus a one-line index of the rest', () => {
    const { doc, insert, masterTrack } = twoSequences();
    const nested = mustApply(doc, [
      { op: 'add_nested_clip', track: masterTrack, sequence: insert, start: rt(2, 1) },
    ]);
    const summary = summarizeTimeline(nested);

    expect(summary.sequenceId).toBe(nested.activeSequence);
    expect(summary.tracks).toHaveLength(1);
    // The index carries every sequence, and the nesting relation both ways.
    expect(summary.sequences).toHaveLength(2);
    const master = summary.sequences!.find((s) => s.id === nested.activeSequence)!;
    const inner = summary.sequences!.find((s) => s.id === insert)!;
    expect(master.active).toBe(true);
    expect(master.nests).toEqual([insert]);
    expect(inner.nestedIn).toEqual([nested.activeSequence]);
    expect(inner.durationSeconds).toBe(2);

    // A nest clip says so, so an agent can ask for the inner timeline by id
    // instead of guessing from a picture.
    const nestClip = summary.tracks[0]!.clips.find((c) => c.nestOf !== undefined)!;
    expect(nestClip.nestOf).toBe(insert);

    // Asking for the other sequence describes THAT one in full.
    const innerSummary = summarizeTimeline(nested, { sequence: 'Insert' });
    expect(innerSummary.sequenceId).toBe(insert);
    expect(innerSummary.durationSeconds).toBe(2);
    expect(innerSummary.sequences).toHaveLength(2);
  });

  it('scopes markers and transitions to the sequence being summarized', () => {
    const { doc, insert } = twoSequences();
    const marked = mustApply(doc, [
      { op: 'add_marker', time: rt(1, 1), name: 'Master note' },
      { op: 'add_marker', sequence: insert, time: rt(1, 1), name: 'Insert note' },
    ]);
    expect(summarizeTimeline(marked).markers?.map((m) => m.name)).toEqual(['Master note']);
    expect(summarizeTimeline(marked, { sequence: insert }).markers?.map((m) => m.name)).toEqual([
      'Insert note',
    ]);
    // Same instant in two sequences is two different instants — both legal.
    expect(validateDocument(marked).issues).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */

async function pngToRaw(png: Buffer): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'sangam-nestpx-'));
  try {
    const p = join(dir, 'in.png');
    await writeFile(p, png);
    const { stdout } = await execFileAsync(
      'ffmpeg',
      ['-hide_banner', '-loglevel', 'error', '-i', p, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'],
      { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 },
    );
    return stdout;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function centrePixel(raw: Buffer, width: number, height: number): [number, number, number] {
  const o = (Math.floor(height / 2) * width + Math.floor(width / 2)) * 3;
  return [raw[o]!, raw[o + 1]!, raw[o + 2]!];
}

const isRed = ([r, g, b]: [number, number, number]): boolean => r > 150 && g < 80 && b < 80;
const isBlue = ([r, g, b]: [number, number, number]): boolean => b > 150 && r < 80 && g < 80;

describe('rendering a nest', () => {
  /** Master: red 0–2s, then a nest of the blue "Insert" sequence 2–4s. */
  function nestedDoc(): SangamDocument {
    const { doc, insert, masterTrack } = twoSequences();
    return mustApply(doc, [
      { op: 'add_nested_clip', track: masterTrack, sequence: insert, start: rt(2, 1) },
    ]);
  }

  it('composites the inner sequence in the frame server', async () => {
    const doc = nestedDoc();
    const before = await renderer.renderFrame(doc, { at: rt(1, 1), width: 160 });
    const inside = await renderer.renderFrame(doc, { at: rt(3, 1), width: 160 });
    expect(isRed(centrePixel(await pngToRaw(before.png), before.widthPx, before.heightPx))).toBe(true);
    expect(isBlue(centrePixel(await pngToRaw(inside.png), inside.widthPx, inside.heightPx))).toBe(true);
  }, 120_000);

  it('reads the inner timeline through the nest clip\'s own in-point', async () => {
    // Insert becomes red 0–1s then blue 1–2s; the nest starts at 2s with an
    // in-point of 1s, so the master at 2.5s must show BLUE (inner 1.5s), not
    // red. Getting the offset wrong is the classic nesting bug and it is
    // invisible in the document.
    const { doc, insert, masterTrack } = twoSequences();
    const innerTrack = doc.sequences[insert]!.tracks[0]!.id;
    const innerClip = doc.sequences[insert]!.tracks[0]!.clips[0]!;
    const built = mustApply(doc, [
      { op: 'move_clip', clip: innerClip, start: rt(1, 1) },
      { op: 'add_clip', track: innerTrack, media: 'm_red', start: rt(0, 1), dur: rt(1, 1) },
    ]);
    const placed = applyEdits(built, [
      { op: 'add_nested_clip', track: masterTrack, sequence: insert, start: rt(2, 1), in: rt(1, 1), dur: rt(1, 1) },
    ]);
    expect(placed.ok).toBe(true);
    if (!placed.ok) return;
    const frame = await renderer.renderFrame(placed.doc, { at: rt(2.5 * 1000, 1000), width: 160 });
    expect(isBlue(centrePixel(await pngToRaw(frame.png), frame.widthPx, frame.heightPx))).toBe(true);
  }, 120_000);

  it('exports the nest through an intermediate render, and the picture matches', async () => {
    const doc = nestedDoc();
    const dir = await mkdtemp(join(tmpdir(), 'sangam-nest-export-'));
    try {
      const out = join(dir, 'out.mp4');
      const result = await renderer.exportSequence(doc, { outputPath: out, crf: 20 });
      expect(result.durationSeconds).toBe(4);

      const frameAt = async (at: number): Promise<[number, number, number]> => {
        const p = join(dir, `f${at}.png`);
        await execFileAsync('ffmpeg', [
          '-hide_banner', '-loglevel', 'error', '-y',
          '-i', out, '-ss', at.toFixed(3), '-frames:v', '1', '-f', 'image2', '-c:v', 'png', p,
        ]);
        const raw = await pngToRaw(await readFile(p));
        return centrePixel(raw, 320, 180);
      };
      expect(isRed(await frameAt(1))).toBe(true);
      expect(isBlue(await frameAt(3))).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 300_000);

  it('renders the sequence you name, not only the open one', async () => {
    const doc = nestedDoc();
    const inner = await renderer.renderFrame(doc, { at: rt(1, 1), width: 160, sequence: 'Insert' });
    expect(isBlue(centrePixel(await pngToRaw(inner.png), inner.widthPx, inner.heightPx))).toBe(true);
  }, 120_000);
});
