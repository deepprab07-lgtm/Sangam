/**
 * The MIXER: track faders, pan, track effects and submix buses.
 *
 * `feature-spec.md` §12.10 called this "the architecture that makes processors
 * worth having" and its first two rows were the fader and the bus. Before it,
 * every clip's audio went straight into one flat `amix` and a track had
 * mute/solo/lock/target and **no level at all**.
 *
 * WHAT THESE TESTS MEASURE, and why it is decibels rather than filter strings.
 * The graph shape changed for every project, including ones with no mixer
 * settings — one flat sum became a sum per track and then a sum of tracks.
 * Asserting on the filter text would pin the implementation and prove nothing
 * about the sound; a sum is a sum, and what has to hold is the LEVEL that
 * comes out of the encoded file. So every case here exports and runs
 * `volumedetect` over the result, the way the ducking test does.
 *
 * The source is a steady sine. Any level change in the output is the mixer,
 * not the material — with real music a −6 dB fader and a quiet passage look
 * identical.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activeSequence, emptyDocument, rt, type SangamDocument } from '@sangam/formats';
import { applyEdits, type EditOp } from '../src/ops.js';
import { FfmpegRenderer } from '../src/render/ffmpeg.js';
import { panSteps, routeOrder, trackChainSteps } from '../src/render/audio-fx.js';
import { summarizeTimeline } from '../src/timeline.js';

const run = promisify(execFile);
const renderer = new FfmpegRenderer();
let dir: string;
let tone: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sangam-mixer-'));
  tone = join(dir, 'tone.mp4');
  await run('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=black:duration=6:size=320x180:rate=30',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6:sample_rate=48000',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-shortest', tone,
  ]);
}, 180_000);

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

function edit(doc: SangamDocument, ops: EditOp[]): SangamDocument {
  const out = applyEdits(doc, ops);
  if (!out.ok) throw new Error(`apply failed: ${JSON.stringify(out.issues)}`);
  return out.doc;
}

/** A document with `n` audio tracks, each carrying the same tone. */
function toneDoc(n = 1): { doc: SangamDocument; tracks: string[] } {
  let doc = emptyDocument('p', 'mix', {
    width: 320, height: 180, fps: rt(30, 1), sampleRate: 48000,
  });
  doc.media['m_tone'] = {
    id: 'm_tone', path: tone, kind: 'video', dur: rt(6, 1),
    width: 320, height: 180, fps: rt(30, 1), hasAudio: true,
  };
  const seq = activeSequence(doc);
  const tracks: string[] = [];
  for (let i = 0; i < n; i++) {
    const id = `t_a${i + 1}`;
    seq.tracks.push({ id, kind: 'audio', name: `A${i + 1}`, clips: [], muted: false, locked: false });
    tracks.push(id);
  }
  for (const id of tracks) {
    doc = edit(doc, [{ op: 'add_clip', track: id, media: 'm_tone', start: rt(0, 1), dur: rt(4, 1) }]);
  }
  return { doc, tracks };
}

/** Mean level in dB over a window of the encoded file, per channel or summed. */
async function meanVolume(path: string, opts: { channel?: 'left' | 'right' } = {}): Promise<number> {
  const filters =
    opts.channel === undefined
      ? 'volumedetect'
      : `pan=mono|c0=${opts.channel === 'left' ? 'c0' : 'c1'},volumedetect`;
  const { stderr } = await run('ffmpeg', [
    '-hide_banner', '-nostdin', '-ss', '1', '-to', '3', '-i', path,
    '-map', 'a:0', '-af', filters, '-f', 'null', '-',
  ]);
  const m = /mean_volume:\s*(-?[\d.]+) dB/.exec(stderr);
  if (!m) throw new Error(`no volumedetect output: ${stderr.slice(-400)}`);
  return Number(m[1]);
}

async function exportAndMeasure(
  doc: SangamDocument,
  label: string,
  opts: { channel?: 'left' | 'right' } = {},
): Promise<number> {
  const out = join(dir, `${label}.mp4`);
  await renderer.exportSequence(doc, { outputPath: out, crf: 30 });
  return meanVolume(out, opts);
}

describe('the track fader', () => {
  it('moves the level by the dB it says', async () => {
    const { doc, tracks } = toneDoc(1);
    const unity = await exportAndMeasure(doc, 'unity');
    const cut = await exportAndMeasure(
      edit(doc, [{ op: 'set_track_props', track: tracks[0]!, gainDb: -6 }]),
      'minus6',
    );
    // −6 dB means −6 dB. A tolerance of 1 dB covers AAC round-tripping;
    // anything looser would pass on a fader that did nothing at all, which is
    // exactly the state this test exists to catch.
    expect(unity - cut).toBeGreaterThan(5);
    expect(unity - cut).toBeLessThan(7);
  }, 300_000);

  it('stores dB and clears at unity rather than persisting a default', () => {
    const { doc, tracks } = toneDoc(1);
    const set = edit(doc, [{ op: 'set_track_props', track: tracks[0]!, gainDb: -12 }]);
    expect(activeSequence(set).tracks[0]!.gainDb).toBe(-12);
    const back = edit(set, [{ op: 'set_track_props', track: tracks[0]!, gainDb: 0 }]);
    // Absent must keep meaning unity — a stored 0 would make every document
    // written from now on carry a field that means nothing.
    expect(activeSequence(back).tracks[0]!.gainDb).toBeUndefined();
  });

  it('refuses a level that is not a level', () => {
    const { doc, tracks } = toneDoc(1);
    for (const gainDb of [200, Number.NaN, -1000]) {
      const bad = applyEdits(doc, [{ op: 'set_track_props', track: tracks[0]!, gainDb }]);
      expect(bad.ok).toBe(false);
      if (!bad.ok) expect(bad.issues[0]?.code).toBe('track.bad_gain');
    }
  });
});

describe('pan', () => {
  it('puts the sound on the side it names', async () => {
    const { doc, tracks } = toneDoc(1);
    const hardLeft = edit(doc, [{ op: 'set_track_props', track: tracks[0]!, pan: -100 }]);
    const out = join(dir, 'panned.mp4');
    await renderer.exportSequence(hardLeft, { outputPath: out, crf: 30 });
    const left = await meanVolume(out, { channel: 'left' });
    const right = await meanVolume(out, { channel: 'right' });
    // Not "they differ" — the right channel has to be GONE, by tens of dB.
    expect(left - right).toBeGreaterThan(30);
  }, 300_000);

  it('is constant power, so centre is not a 3 dB dip', () => {
    // A linear pan law would give 0.5/0.5 at centre and lose 3 dB there — a
    // bed panned to centre would quietly drop under the dialogue. The sin/cos
    // law keeps L² + R² constant.
    expect(panSteps(0)).toEqual([]);
    const power = (p: number): number => {
      const step = panSteps(p)[0]!;
      const [, l, r] = /c0=([\d.]+)\*c0\|c1=([\d.]+)\*c1/.exec(step)!.map(Number);
      return l! ** 2 + r! ** 2;
    };
    for (const p of [-100, -50, -1, 1, 50, 100]) expect(power(p)).toBeCloseTo(2, 3);
  });
});

describe('track effects', () => {
  it('apply to the whole track, and a non-audio effect is REPORTED not dropped', async () => {
    const { doc, tracks } = toneDoc(1);
    let rigged = edit(doc, [
      { op: 'add_effect', clip: Object.keys(doc.clips)[0]!, type: 'audio.eq', params: { lowGain: 0 } },
    ]);
    // Two effects: one that belongs on an audio track and one that does not.
    const eq = Object.values(rigged.effects).find((e) => e.type === 'audio.eq')!.id;
    rigged = edit(rigged, [
      { op: 'add_effect', clip: Object.keys(doc.clips)[0]!, type: 'color.vignette', params: { amount: 50 } },
    ]);
    const vignette = Object.values(rigged.effects).find((e) => e.type === 'color.vignette')!.id;
    rigged = edit(rigged, [
      { op: 'set_effect_params', effect: eq, params: { highPass: 500 }, merge: true },
      { op: 'set_track_props', track: tracks[0]!, fx: [eq, vignette] },
    ]);

    const out = join(dir, 'trackfx.mp4');
    const result = await renderer.exportSequence(rigged, { outputPath: out, crf: 30 });
    // A 500 Hz high-pass on a 440 Hz tone takes most of it away — the effect
    // reached the audio graph rather than being decoration on the document.
    const filtered = await meanVolume(out);
    const plain = await exportAndMeasure(doc, 'trackfx-plain');
    expect(plain - filtered).toBeGreaterThan(6);
    // …and the video effect is named rather than silently skipped.
    expect(result.warnings?.some((w) => w.includes('not an audio effect'))).toBe(true);
    expect(result.warnings?.some((w) => w.includes('color.vignette'))).toBe(true);
  }, 420_000);

  it('refuses an fx list naming an effect that does not exist', () => {
    const { doc, tracks } = toneDoc(1);
    const bad = applyEdits(doc, [{ op: 'set_track_props', track: tracks[0]!, fx: ['fx_nope'] }]);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.issues[0]?.code).toBe('ref.missing_effect');
  });
});

describe('submix buses', () => {
  it('routes several tracks through one chain', async () => {
    // Three tone tracks. Trimming the BUS by −12 dB has to move all three,
    // which is the entire argument for a bus existing.
    const { doc, tracks } = toneDoc(3);
    const flat = await exportAndMeasure(doc, 'bus-flat');

    let rigged = edit(doc, [{ op: 'add_track', kind: 'audio', name: 'Dialogue', bus: true }]);
    const bus = activeSequence(rigged).tracks.find((t) => t.bus === true)!.id;
    rigged = edit(rigged, tracks.map((t) => ({ op: 'set_track_props', track: t, output: bus }) as EditOp));
    rigged = edit(rigged, [{ op: 'set_track_props', track: bus, gainDb: -12 }]);

    const ducked = await exportAndMeasure(rigged, 'bus-down');
    expect(flat - ducked).toBeGreaterThan(11);
    expect(flat - ducked).toBeLessThan(13);
  }, 420_000);

  it('a bus feeding a bus is built innermost first', () => {
    const { doc } = toneDoc(1);
    let rigged = edit(doc, [
      { op: 'add_track', kind: 'audio', name: 'Inner', bus: true },
      { op: 'add_track', kind: 'audio', name: 'Outer', bus: true },
    ]);
    const seq = activeSequence(rigged);
    const inner = seq.tracks.find((t) => t.name === 'Inner')!.id;
    const outer = seq.tracks.find((t) => t.name === 'Outer')!.id;
    rigged = edit(rigged, [{ op: 'set_track_props', track: inner, output: outer }]);
    // The renderer relies on this order and does NO cycle check of its own.
    const order = routeOrder(activeSequence(rigged));
    expect(order.indexOf(inner)).toBeLessThan(order.indexOf(outer));
  });

  it('refuses a loop, a non-bus target and self-routing', () => {
    const { doc, tracks } = toneDoc(1);
    let rigged = edit(doc, [
      { op: 'add_track', kind: 'audio', name: 'A', bus: true },
      { op: 'add_track', kind: 'audio', name: 'B', bus: true },
    ]);
    const seq = activeSequence(rigged);
    const a = seq.tracks.find((t) => t.name === 'A')!.id;
    const b = seq.tracks.find((t) => t.name === 'B')!.id;

    const notBus = applyEdits(rigged, [
      { op: 'set_track_props', track: a, output: tracks[0]! },
    ]);
    expect(notBus.ok).toBe(false);
    if (!notBus.ok) expect(notBus.issues[0]?.code).toBe('track.output_not_bus');

    const self = applyEdits(rigged, [{ op: 'set_track_props', track: a, output: a }]);
    expect(self.ok).toBe(false);
    if (!self.ok) expect(self.issues[0]?.code).toBe('track.output_cycle');

    // A → B is fine; B → A then closes the loop and must be refused. This is
    // what lets routeOrder() sort with no cycle detection at render time.
    rigged = edit(rigged, [{ op: 'set_track_props', track: a, output: b }]);
    const loop = applyEdits(rigged, [{ op: 'set_track_props', track: b, output: a }]);
    expect(loop.ok).toBe(false);
    if (!loop.ok) expect(loop.issues[0]?.code).toBe('track.output_cycle');
  });

  it('a bus holds no clips, and a lane with clips cannot become one', () => {
    const { doc, tracks } = toneDoc(1);
    const rigged = edit(doc, [{ op: 'add_track', kind: 'audio', name: 'Bus', bus: true }]);
    const bus = activeSequence(rigged).tracks.find((t) => t.bus === true)!.id;

    const placed = applyEdits(rigged, [
      { op: 'add_clip', track: bus, media: 'm_tone', start: rt(0, 1), dur: rt(1, 1) },
    ]);
    expect(placed.ok).toBe(false);
    if (!placed.ok) expect(placed.issues[0]?.code).toBe('track.bus_no_clips');

    const converted = applyEdits(rigged, [{ op: 'set_track_props', track: tracks[0]!, bus: true }]);
    expect(converted.ok).toBe(false);
    if (!converted.ok) expect(converted.issues[0]?.code).toBe('track.bus_has_clips');

    const video = applyEdits(rigged, [{ op: 'add_track', kind: 'video', bus: true }]);
    expect(video.ok).toBe(false);
    if (!video.ok) expect(video.issues[0]?.code).toBe('track.bus_not_audio');
  });

  it('will not un-bus a track that things still route into', () => {
    const { doc, tracks } = toneDoc(1);
    let rigged = edit(doc, [{ op: 'add_track', kind: 'audio', name: 'Bus', bus: true }]);
    const bus = activeSequence(rigged).tracks.find((t) => t.bus === true)!.id;
    rigged = edit(rigged, [{ op: 'set_track_props', track: tracks[0]!, output: bus }]);
    const orphan = applyEdits(rigged, [{ op: 'set_track_props', track: bus, bus: false }]);
    expect(orphan.ok).toBe(false);
    if (!orphan.ok) expect(orphan.issues[0]?.code).toBe('track.bus_in_use');
  });
});

describe('the summary', () => {
  it('reports the mixer only where it differs from the default', () => {
    const { doc, tracks } = toneDoc(2);
    let rigged = edit(doc, [{ op: 'add_track', kind: 'audio', name: 'Bus', bus: true }]);
    const bus = activeSequence(rigged).tracks.find((t) => t.bus === true)!.id;
    rigged = edit(rigged, [
      { op: 'set_track_props', track: tracks[0]!, gainDb: -3, pan: 40, output: bus },
    ]);

    const summary = summarizeTimeline(rigged);
    const a1 = summary.tracks.find((t) => t.id === tracks[0]!)!;
    const a2 = summary.tracks.find((t) => t.id === tracks[1]!)!;
    const busRow = summary.tracks.find((t) => t.id === bus)!;

    expect(a1.gainDb).toBe(-3);
    expect(a1.pan).toBe(40);
    expect(a1.output).toBe(bus);
    // An untouched lane pays nothing — a summary is token-cheap by contract.
    expect(a2.gainDb).toBeUndefined();
    expect(a2.pan).toBeUndefined();
    expect(a2.output).toBeUndefined();
    // …but a bus always says so, or an empty lane reads as one somebody forgot.
    expect(busRow.bus).toBe(true);
  });
});

describe('the track chain', () => {
  it('runs effects, then the fader, then the pan', () => {
    // Mixer order, not ours: process, set the level, place it in the field.
    // A fader after the pan would re-normalise a hard-panned track.
    const { doc, tracks } = toneDoc(1);
    let rigged = edit(doc, [
      { op: 'add_effect', clip: Object.keys(doc.clips)[0]!, type: 'audio.limiter', params: { ceiling: -3 } },
    ]);
    const lim = Object.values(rigged.effects).find((e) => e.type === 'audio.limiter')!.id;
    rigged = edit(rigged, [
      { op: 'set_track_props', track: tracks[0]!, fx: [lim], gainDb: -6, pan: -100 },
    ]);
    const steps = trackChainSteps(rigged, activeSequence(rigged).tracks[0]!);
    expect(steps[0]).toMatch(/^alimiter=/);
    expect(steps[1]).toMatch(/^volume=/);
    expect(steps[2]).toMatch(/^pan=/);
  });

  it('emits nothing at all for a track nobody has touched', () => {
    const { doc } = toneDoc(1);
    expect(trackChainSteps(doc, activeSequence(doc).tracks[0]!)).toEqual([]);
  });
});
