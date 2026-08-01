/**
 * Music ducking (Doc 01 §6): the curve maths, the `duck_audio` op, and the
 * proof that the curve actually reaches the encoded file.
 *
 * The last one matters most. A ducker whose keyframes look right in the
 * document but do nothing to the audio is worse than no ducker, so the export
 * test measures mean volume inside and outside a duck with `volumedetect`.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emptyDocument, evaluateKeyframes, rt, toSeconds, type SangamDocument } from '@sangam/formats';
import { applyEdits, type ApplyResult, type EditOp } from '../src/ops.js';
import {
  DUCK_DEFAULTS,
  dbToLinear,
  duckCurve,
  mergeSpeechRanges,
  speechFromSilences,
  speechFromWords,
} from '../src/ducking.js';
import { FfmpegRenderer } from '../src/render/ffmpeg.js';

const execFileAsync = promisify(execFile);

const range = (start: number, dur: number) => ({ start: rt(start * 1000, 1000), dur: rt(dur * 1000, 1000) });

/** Value of a finished curve at a clip-relative second. */
function at(curve: { keyframes: Parameters<typeof evaluateKeyframes>[0] }, t: number): number {
  return evaluateKeyframes(curve.keyframes, t);
}

describe('speech ranges', () => {
  it('merges phrases separated by less than the gap, and leaves real breaks alone', () => {
    const merged = mergeSpeechRanges(
      [range(0, 0.4), range(0.6, 0.4), range(5, 1)],
      DUCK_DEFAULTS.mergeGapSeconds,
    );
    expect(merged).toEqual([
      { start: 0, end: 1 },
      { start: 5, end: 6 },
    ]);
  });

  it('sorts and drops empty ranges rather than trusting the caller', () => {
    expect(mergeSpeechRanges([range(3, 1), range(1, 1), range(2, 0)], 0.1)).toEqual([
      { start: 1, end: 2 },
      { start: 3, end: 4 },
    ]);
  });

  it('reads a word list straight from the transcript', () => {
    const words = [
      { text: 'matlab', start: rt(1, 1), dur: rt(1, 2) },
      { text: 'dekho', start: rt(2, 1), dur: rt(1, 2) },
    ];
    expect(speechFromWords(words)).toEqual([
      { start: rt(1, 1), dur: rt(1, 2) },
      { start: rt(2, 1), dur: rt(1, 2) },
    ]);
  });

  it('inverts a silence pass into speech, including the tail', () => {
    // Silence 0–1 and 4–5 in an 8s file: speech is 1–4 and 5–8, and it comes
    // back in the same rational shape duck_audio takes.
    const speech = speechFromSilences([range(0, 1), range(4, 1)], 8);
    expect(speech).toEqual([
      { start: rt(1000, 1000), dur: rt(3000, 1000) },
      { start: rt(5000, 1000), dur: rt(3000, 1000) },
    ]);
    expect(mergeSpeechRanges(speech, 0.1)).toEqual([
      { start: 1, end: 4 },
      { start: 5, end: 8 },
    ]);
  });

  it('offsets an inverted silence pass onto the timeline', () => {
    const speech = speechFromSilences([range(0, 1)], 4, 10);
    expect(speech).toEqual([{ start: rt(11000, 1000), dur: rt(3000, 1000) }]);
  });
});

describe('duckCurve', () => {
  const clip = { clipStart: rt(0, 1), clipDur: rt(30, 1) };

  it('drops to duckDb under speech and returns to baseDb between phrases', () => {
    const curve = duckCurve({ ...clip, speech: [range(10, 2)] });
    expect(curve.duckCount).toBe(1);
    expect(at(curve, 5)).toBeCloseTo(0, 3); // well before: base
    expect(at(curve, 11)).toBeCloseTo(-12, 3); // mid phrase: full duck
    expect(at(curve, 20)).toBeCloseTo(0, 3); // well after: base again
  });

  it('leads INTO the phrase so the duck is complete when the voice arrives', () => {
    const curve = duckCurve({ ...clip, speech: [range(10, 2)] });
    const { leadSeconds, attackSeconds } = DUCK_DEFAULTS;
    // Bottom is reached at (10 - lead + attack) = 10.1, i.e. before 10.15.
    expect(at(curve, 10 - leadSeconds + attackSeconds)).toBeCloseTo(-12, 2);
    expect(10 - leadSeconds + attackSeconds).toBeLessThan(10.2);
    // And it has already started falling before the phrase.
    expect(at(curve, 10 - leadSeconds / 2)).toBeLessThan(-1);
  });

  it('releases more slowly than it attacks — the asymmetry is the point', () => {
    const curve = duckCurve({ ...clip, speech: [range(10, 2)] });
    const halfwayDown = at(curve, 10 - DUCK_DEFAULTS.leadSeconds + DUCK_DEFAULTS.attackSeconds / 2);
    const halfwayUp = at(curve, 12 + DUCK_DEFAULTS.holdSeconds + DUCK_DEFAULTS.releaseSeconds / 2);
    expect(halfwayDown).toBeCloseTo(-6, 0);
    expect(halfwayUp).toBeCloseTo(-6, 0);
    expect(DUCK_DEFAULTS.releaseSeconds).toBeGreaterThan(DUCK_DEFAULTS.attackSeconds);
  });

  it('does NOT pump between words of one sentence', () => {
    // Six words 0.3s apart inside 10–13s: one duck, not six.
    const speech = [0, 0.5, 1, 1.5, 2, 2.5].map((o) => range(10 + o, 0.3));
    const curve = duckCurve({ ...clip, speech });
    expect(curve.duckCount).toBe(1);
    for (const t of [10.5, 11.2, 12.4]) expect(at(curve, t)).toBeCloseTo(-12, 3);
  });

  it('does not come up between two phrases with no room to fall again', () => {
    // Phrases at 10–11 and 12–13 with a 0.5s merge gap: they are NOT merged as
    // phrases (the 1s gap is bigger). But once lead and hold expand them to
    // 9.85–11.25 and 11.85–13.0, only 0.6s separates them — less than a
    // release plus an attack (0.85s), so coming up would be a visible pump.
    // The second merge pass is what catches that.
    const curve = duckCurve({
      ...clip,
      speech: [range(10, 1), range(12, 1)],
      options: { mergeGapSeconds: 0.5 },
    });
    expect(curve.duckCount).toBe(1);
    expect(at(curve, 11.6)).toBeCloseTo(-12, 3);
  });

  it('separates two phrases that DO have room', () => {
    const curve = duckCurve({ ...clip, speech: [range(2, 1), range(10, 1)] });
    expect(curve.duckCount).toBe(2);
    expect(at(curve, 6)).toBeCloseTo(0, 3);
  });

  it('opens already ducked when the phrase started before the clip did', () => {
    const curve = duckCurve({ clipStart: rt(10, 1), clipDur: rt(10, 1), speech: [range(8, 4)] });
    expect(at(curve, 0)).toBeCloseTo(-12, 3);
    expect(toSeconds(curve.keyframes[0]!.t)).toBe(0);
  });

  it('returns no keyframes when no dialogue overlaps the clip', () => {
    const curve = duckCurve({ clipStart: rt(0, 1), clipDur: rt(5, 1), speech: [range(60, 2)] });
    expect(curve.keyframes).toEqual([]);
    expect(curve.duckCount).toBe(0);
  });

  it('keeps keyframe times rational, strictly increasing and inside the clip', () => {
    const speech = [range(0.05, 0.1), range(2, 3), range(9.9, 5)];
    const curve = duckCurve({ clipStart: rt(0, 1), clipDur: rt(10, 1), speech });
    for (const k of curve.keyframes) {
      expect(Number.isInteger(k.t.num)).toBe(true);
      expect(k.t.den).toBe(1000);
      expect(k.t.num).toBeGreaterThanOrEqual(0);
      expect(toSeconds(k.t)).toBeLessThanOrEqual(10);
    }
    for (let i = 1; i < curve.keyframes.length; i++) {
      expect(toSeconds(curve.keyframes[i]!.t)).toBeGreaterThan(toSeconds(curve.keyframes[i - 1]!.t));
    }
  });

  it('honours every knob', () => {
    const curve = duckCurve({
      clipStart: rt(0, 1),
      clipDur: rt(30, 1),
      speech: [range(10, 2)],
      options: { duckDb: -20, baseDb: -3, attackSeconds: 1, releaseSeconds: 2, leadSeconds: 0, holdSeconds: 0 },
    });
    expect(at(curve, 5)).toBeCloseTo(-3, 3);
    expect(at(curve, 11.5)).toBeCloseTo(-20, 3);
    expect(at(curve, 13)).toBeCloseTo(-11.5, 1); // halfway back up after 1s of a 2s release
    expect(at(curve, 15)).toBeCloseTo(-3, 3);
  });

  it('converts dB to the linear factor ffmpeg wants, with a real floor', () => {
    expect(dbToLinear(0)).toBeCloseTo(1, 6);
    expect(dbToLinear(-6)).toBeCloseTo(0.501187, 5);
    expect(dbToLinear(-60)).toBe(0);
  });
});

/* ------------------------------------------------------------------------ */

function musicDoc(): { doc: SangamDocument; music: string; dialogue: string } {
  const doc = emptyDocument('proj_d', 'Duck', {
    width: 1920,
    height: 1080,
    fps: rt(30, 1),
    sampleRate: 48000,
  });
  doc.media['m_music'] = { id: 'm_music', path: 'music.wav', kind: 'audio', dur: rt(60, 1), hasAudio: true };
  doc.media['m_vo'] = { id: 'm_vo', path: 'vo.wav', kind: 'audio', dur: rt(60, 1), hasAudio: true };
  doc.media['m_silent'] = { id: 'm_silent', path: 'still.png', kind: 'image', dur: rt(5, 1), hasAudio: false };

  const r1 = applyEdits(doc, [
    { op: 'add_track', kind: 'audio' },
    { op: 'add_track', kind: 'audio' },
    { op: 'add_track', kind: 'video' },
  ]) as ApplyResult;
  const [a1, a2, v1] = r1.results.map((r) => r.created[0]!);
  const r2 = applyEdits(r1.doc, [
    { op: 'add_clip', track: a1, media: 'm_music', start: rt(0, 1), in: rt(0, 1), dur: rt(30, 1) },
    { op: 'add_clip', track: a2, media: 'm_vo', start: rt(0, 1), in: rt(0, 1), dur: rt(30, 1) },
    { op: 'add_clip', track: v1, media: 'm_silent', start: rt(0, 1), in: rt(0, 1), dur: rt(5, 1) },
  ]) as ApplyResult;
  return {
    doc: r2.doc,
    music: r2.results[0]!.created[0]!,
    dialogue: r2.results[1]!.created[0]!,
  };
}

function mustApply(doc: SangamDocument, ops: EditOp[]): ApplyResult {
  const out = applyEdits(doc, ops);
  if (!out.ok) throw new Error(`apply failed: ${JSON.stringify(out.issues)}`);
  return out;
}

describe('duck_audio op', () => {
  it('writes an editable audio.gain effect plus a keyframe animation — nothing baked', () => {
    const { doc, music } = musicDoc();
    const out = mustApply(doc, [{ op: 'duck_audio', clip: music, speech: [range(10, 3)] }]);
    const clip = out.doc.clips[music]!;
    const fx = clip.fx.map((id) => out.doc.effects[id]!);
    expect(fx).toHaveLength(1);
    expect(fx[0]!.type).toBe('audio.gain');
    expect(fx[0]!.params['gain']).toBe(0);

    const anims = Object.values(out.doc.animations ?? {});
    expect(anims).toHaveLength(1);
    expect(anims[0]!.effect).toBe(fx[0]!.id);
    expect(anims[0]!.param).toBe('gain');
    expect(anims[0]!.keyframes.length).toBeGreaterThan(3);
    // The media itself was never touched — this is the non-destructive rule.
    expect(out.doc.media['m_music']!.path).toBe('music.wav');
  });

  it('says what it did, in numbers', () => {
    const { doc, music } = musicDoc();
    const out = mustApply(doc, [{ op: 'duck_audio', clip: music, speech: [range(2, 1), range(20, 1)] }]);
    const note = out.results[0]!.warnings.join(' ');
    expect(note).toContain('2 phrase group(s)');
    expect(note).toContain('-12 dB');
    expect(note).toContain('editable keyframes');
  });

  it('is idempotent: re-running re-dials one effect instead of stacking gains', () => {
    const { doc, music } = musicDoc();
    const once = mustApply(doc, [{ op: 'duck_audio', clip: music, speech: [range(10, 3)] }]);
    const twice = mustApply(once.doc, [
      { op: 'duck_audio', clip: music, speech: [range(10, 3)], duckDb: -18 },
    ]);
    expect(twice.doc.clips[music]!.fx).toHaveLength(1);
    expect(Object.keys(twice.doc.animations ?? {})).toHaveLength(1);
    const anim = Object.values(twice.doc.animations ?? {})[0]!;
    expect(Math.min(...anim.keyframes.map((k) => k.value))).toBeCloseTo(-18, 3);
  });

  it('refuses a clip with no audio, and an empty speech list', () => {
    const { doc, music } = musicDoc();
    const silent = Object.values(doc.clips).find((c) => c.media === 'm_silent')!.id;
    const noAudio = applyEdits(doc, [{ op: 'duck_audio', clip: silent, speech: [range(1, 1)] }]);
    expect(noAudio.ok).toBe(false);
    if (!noAudio.ok) expect(noAudio.issues[0]!.code).toBe('duck.no_audio');

    const noSpeech = applyEdits(doc, [{ op: 'duck_audio', clip: music, speech: [] }]);
    expect(noSpeech.ok).toBe(false);
    if (!noSpeech.ok) expect(noSpeech.issues[0]!.code).toBe('duck.no_speech');
  });

  it('rejects an out-of-range or non-finite gain', () => {
    const { doc, music } = musicDoc();
    for (const bad of [{ duckDb: -200 }, { baseDb: 40 }, { attackSeconds: Number.NaN }]) {
      const out = applyEdits(doc, [{ op: 'duck_audio', clip: music, speech: [range(1, 1)], ...bad }]);
      expect(out.ok).toBe(false);
      if (!out.ok) expect(out.issues[0]!.code).toBe('duck.bad_params');
    }
  });

  it('leaves the gain flat, and says so, when no dialogue overlaps the music', () => {
    const { doc, music } = musicDoc();
    const out = mustApply(doc, [{ op: 'duck_audio', clip: music, speech: [range(100, 2)] }]);
    expect(Object.keys(out.doc.animations ?? {})).toHaveLength(0);
    expect(out.results[0]!.warnings.join(' ')).toContain('no dialogue overlaps');
  });

  it('refuses to touch a locked track', () => {
    const { doc, music } = musicDoc();
    const track = doc.clips[music]!.track;
    const locked = mustApply(doc, [{ op: 'set_track_props', track, locked: true }]);
    const out = applyEdits(locked.doc, [{ op: 'duck_audio', clip: music, speech: [range(1, 1)] }]);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.issues[0]!.code).toBe('track.locked');
  });

  it('keeps the keyframes clip-relative, so moving the music carries the duck', () => {
    const { doc, music } = musicDoc();
    const ducked = mustApply(doc, [{ op: 'duck_audio', clip: music, speech: [range(10, 3)] }]);
    const before = structuredClone(Object.values(ducked.doc.animations!)[0]!.keyframes);
    const moved = mustApply(ducked.doc, [{ op: 'move_clip', clip: music, start: rt(5, 1) }]);
    expect(Object.values(moved.doc.animations!)[0]!.keyframes).toEqual(before);
  });
});

/* ------------------------------------------------------------------------ */

describe('audio.gain reaches the encoded file', () => {
  let mediaDir: string;
  const renderer = new FfmpegRenderer();

  beforeAll(async () => {
    mediaDir = await mkdtemp(join(tmpdir(), 'sangam-duck-test-'));
    // Steady tone: any level change in the output is the gain curve, not the
    // material. A picture stream keeps the export path identical to a real one.
    await execFileAsync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=black:duration=20:size=320x180:rate=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=20:sample_rate=48000',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-shortest', join(mediaDir, 'tone.mp4'),
    ]);
  }, 120_000);

  afterAll(async () => {
    await rm(mediaDir, { recursive: true, force: true });
  });

  async function meanVolume(path: string, from: number, to: number): Promise<number> {
    const { stderr } = await execFileAsync('ffmpeg', [
      '-hide_banner', '-nostdin',
      '-ss', from.toFixed(3), '-to', to.toFixed(3), '-i', path,
      '-map', 'a:0', '-af', 'volumedetect', '-f', 'null', '-',
    ]);
    const m = /mean_volume:\s*(-?[\d.]+) dB/.exec(stderr);
    if (!m) throw new Error(`no volumedetect output: ${stderr.slice(-400)}`);
    return Number(m[1]);
  }

  function toneDoc(): { doc: SangamDocument; clip: string } {
    const doc = emptyDocument('proj_tone', 'Tone', {
      width: 320,
      height: 180,
      fps: rt(30, 1),
      sampleRate: 48000,
    });
    doc.media['m_tone'] = {
      id: 'm_tone',
      path: join(mediaDir, 'tone.mp4'),
      kind: 'video',
      dur: rt(20, 1),
      width: 320,
      height: 180,
      fps: rt(30, 1),
      hasAudio: true,
    };
    const r1 = mustApply(doc, [{ op: 'add_track', kind: 'video' }]);
    const r2 = mustApply(r1.doc, [
      {
        op: 'add_clip',
        track: r1.results[0]!.created[0]!,
        media: 'm_tone',
        start: rt(0, 1),
        in: rt(0, 1),
        dur: rt(16, 1),
      },
    ]);
    return { doc: r2.doc, clip: r2.results[0]!.created[0]! };
  }

  it('ducks the exported audio under the dialogue and lets it back up after', async () => {
    const { doc, clip } = toneDoc();
    // Speech at 6–9s. Un-ducked reference windows either side.
    const ducked = mustApply(doc, [{ op: 'duck_audio', clip, speech: [range(6, 3)] }]);
    const outDir = await mkdtemp(join(tmpdir(), 'sangam-duck-export-'));
    try {
      const flat = join(outDir, 'flat.mp4');
      const out = join(outDir, 'ducked.mp4');
      await renderer.exportSequence(doc, { outputPath: flat, crf: 30 });
      const result = await renderer.exportSequence(ducked.doc, { outputPath: out, crf: 30 });
      // Nothing was baked or approximated — the curve is an expression.
      expect(result.warnings ?? []).toEqual([]);

      const flatUnder = await meanVolume(flat, 7, 8.5);
      const duckUnder = await meanVolume(out, 7, 8.5);
      const duckBefore = await meanVolume(out, 2, 4);
      const duckAfter = await meanVolume(out, 12, 15);

      // ~12 dB down under the speech, and back to the un-ducked level outside.
      expect(flatUnder - duckUnder).toBeGreaterThan(9);
      expect(flatUnder - duckUnder).toBeLessThan(15);
      expect(Math.abs(duckBefore - flatUnder)).toBeLessThan(1.5);
      expect(Math.abs(duckAfter - flatUnder)).toBeLessThan(1.5);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  }, 180_000);

  it('applies a static audio.gain too (no animation needed)', async () => {
    const { doc, clip } = toneDoc();
    const quiet = mustApply(doc, [
      { op: 'add_effect', clip, type: 'audio.gain', params: { gain: -6 } },
    ]);
    const outDir = await mkdtemp(join(tmpdir(), 'sangam-gain-export-'));
    try {
      const flat = join(outDir, 'flat.mp4');
      const out = join(outDir, 'quiet.mp4');
      await renderer.exportSequence(doc, { outputPath: flat, crf: 30 });
      await renderer.exportSequence(quiet.doc, { outputPath: out, crf: 30 });
      const delta = (await meanVolume(flat, 2, 6)) - (await meanVolume(out, 2, 6));
      expect(delta).toBeGreaterThan(5);
      expect(delta).toBeLessThan(7);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  }, 180_000);

  it('normalizes the mix to a LUFS target on export', async () => {
    const { doc } = toneDoc();
    const outDir = await mkdtemp(join(tmpdir(), 'sangam-lufs-export-'));
    try {
      const loud = join(outDir, 'loud.mp4');
      const norm = join(outDir, 'norm.mp4');
      await renderer.exportSequence(doc, { outputPath: loud, crf: 30 });
      await renderer.exportSequence(doc, { outputPath: norm, crf: 30, loudnessTargetLufs: -23 });

      const { stderr } = await execFileAsync('ffmpeg', [
        '-hide_banner', '-nostdin', '-i', norm,
        '-map', 'a:0', '-af', 'ebur128=framelog=verbose', '-f', 'null', '-',
      ]);
      const m = /I:\s*(-?[\d.]+) LUFS/g;
      const values = [...stderr.matchAll(m)].map((x) => Number(x[1]));
      const integrated = values[values.length - 1]!;
      expect(integrated).toBeGreaterThan(-25.5);
      expect(integrated).toBeLessThan(-20.5);
      // And it really moved: the un-normalized export is louder.
      expect(await meanVolume(loud, 2, 6)).toBeGreaterThan(await meanVolume(norm, 2, 6));
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  }, 180_000);

  it('rejects an impossible loudness target before spawning ffmpeg', async () => {
    const { doc } = toneDoc();
    await expect(
      renderer.exportSequence(doc, { outputPath: join(mediaDir, 'never.mp4'), loudnessTargetLufs: 5 }),
    ).rejects.toThrow(/loudnessTargetLufs/);
  });
});
