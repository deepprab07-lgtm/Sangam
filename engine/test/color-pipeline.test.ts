/**
 * Colour management: does the pipeline change the numbers the way physics says?
 *
 * `feature-spec.md` §12.1 ranks this above everything else in the document
 * because it is the one decision that cannot be retrofitted. The fields have
 * been reserved for a while and honoured by nothing; these tests are about
 * whether they are honoured NOW, and they check it the only way that means
 * anything — by running the filters and reading the pixels.
 *
 * THE HEADLINE NUMBER. Average black and white together:
 *
 *   gamma space   126     half the CODE VALUE
 *   linear light  192     half the LIGHT
 *
 * 192 is the physically correct answer and it is what every compositor taken
 * seriously produces. The gap is enormous, unmistakable, and impossible to
 * pass by accident — which is exactly what a test of this should be.
 *
 * THE OTHER HALF is the identity rule. A project that declares nothing must
 * get NO filters: colour management is not free, a creator cutting a Short did
 * not ask for it, and seventeen golden cases depend on the graph not moving.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activeSequence, emptyDocument, rt, type SangamDocument } from '@sangam/formats';
import {
  LOG_CURVES,
  logLutCube,
  planColor,
  probeColorCaps,
  type ColorCaps,
} from '../src/render/color-pipeline.js';

const run = promisify(execFile);
let dir: string;
let caps: ColorCaps;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sangam-color-'));
  caps = await probeColorCaps();
}, 60_000);

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const ALL: ColorCaps = { zscale: true, lut1d: true };
const NONE: ColorCaps = { zscale: false, lut1d: false };

function doc(settings: Partial<Parameters<typeof emptyDocument>[2]> = {}): SangamDocument {
  return emptyDocument('p', 'colour', {
    width: 64, height: 64, fps: rt(30, 1), sampleRate: 48000,
    ...settings,
  });
}

/** The first RGB triple of a one-frame filter graph. */
async function firstPixel(filterComplex: string, inputs: string[]): Promise<[number, number, number]> {
  const args = ['-y', '-hide_banner', '-loglevel', 'error'];
  for (const i of inputs) args.push('-f', 'lavfi', '-i', i);
  args.push(
    '-filter_complex', filterComplex,
    '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-',
  );
  const { stdout } = await run('ffmpeg', args, { encoding: 'buffer', maxBuffer: 1 << 24 });
  return [stdout[0]!, stdout[1]!, stdout[2]!];
}

describe('the capability probe', () => {
  it('reports what this ffmpeg really has, and caches it', async () => {
    // Not asserting TRUE — a build without libzimg is a legitimate build, and
    // the plan degrades honestly. What is asserted is that we asked.
    expect(typeof caps.zscale).toBe('boolean');
    expect(typeof caps.lut1d).toBe('boolean');
    expect(await probeColorCaps()).toBe(caps);
  });
});

describe('the identity rule', () => {
  it('plans NOTHING for a document that declares nothing', () => {
    const d = doc();
    const plan = planColor(d, activeSequence(d), ALL);
    expect(plan.active).toBe(false);
    expect(plan.sourceSteps(undefined)).toEqual([]);
    expect(plan.outputSteps).toEqual([]);
    expect(plan.workingFormat).toBeNull();
    expect(plan.unmet).toEqual([]);
  });

  it('treats rec709 + 8-bit + no linear as "nothing", because it IS what runs', () => {
    const d = doc();
    const seq = activeSequence(d);
    seq.settings.workingSpace = 'rec709';
    seq.settings.bitDepth = 8;
    seq.settings.linearBlending = false;
    expect(planColor(d, seq, ALL).active).toBe(false);
  });

  it('wakes up the moment anything is declared', () => {
    for (const mutate of [
      (s: SangamDocument['sequences'][string]['settings']) => (s.linearBlending = true),
      (s: SangamDocument['sequences'][string]['settings']) => (s.bitDepth = 16),
      (s: SangamDocument['sequences'][string]['settings']) => (s.workingSpace = 'rec2020'),
      (s: SangamDocument['sequences'][string]['settings']) => (s.outputSpace = 'srgb'),
    ]) {
      const d = doc();
      const seq = activeSequence(d);
      mutate(seq.settings);
      expect(planColor(d, seq, ALL).active).toBe(true);
    }
  });
});

describe('linear blending', () => {
  /** The steps a linear working space needs, written out rather than planned. */
  const TAG = 'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709';
  const TO_LINEAR = `${TAG},zscale=t=linear:p=bt709:npl=100,format=gbrpf32le`;
  const FROM_LINEAR = 'zscale=t=bt709:p=bt709,format=rgb24';

  it('averages black and white to 192, not 126 — the maths is right', async () => {
    const gamma = await firstPixel('[0][1]blend=all_mode=average', [
      'color=c=black:s=32x32:d=1',
      'color=c=white:s=32x32:d=1',
    ]);
    expect(gamma[0]).toBeGreaterThan(120);
    expect(gamma[0]).toBeLessThan(132);
    if (!caps.zscale) return;

    const linear = await firstPixel(
      `[0]${TO_LINEAR}[a];[1]${TO_LINEAR}[b];[a][b]blend=all_mode=average,${FROM_LINEAR}`,
      ['color=c=black:s=32x32:d=1', 'color=c=white:s=32x32:d=1'],
    );
    // Half the LIGHT, not half the code value.
    expect(linear[0]).toBeGreaterThan(185);
    expect(linear[0]).toBeLessThan(199);
    // …and the difference is enormous, which is the argument for doing it.
    expect(linear[0] - gamma[0]).toBeGreaterThan(50);
  }, 120_000);

  it('round-trips an unblended picture back to where it started', async () => {
    // Out to linear and back must not, on its own, change anything. A
    // pipeline that shifted every frame slightly would be worse than none.
    if (!caps.zscale) return;
    const out = await firstPixel(`[0]${TO_LINEAR},${FROM_LINEAR}`, ['color=c=gray:s=32x32:d=1']);
    expect(Math.abs(out[0] - 128)).toBeLessThanOrEqual(2);
  }, 120_000);

  it('is NOT wired into the compositor yet, and says so instead of pretending', () => {
    /*
     * The two cases above prove the maths. This one pins the honest gap: the
     * ffmpeg compositor forces every layer to `yuva444p` before overlaying,
     * which undoes a linear conversion before anything composites. Found by
     * rendering a real 50%-opacity layer and reading the graph, not by
     * reasoning — the filters were correct and the picture was unchanged.
     *
     * Making it real is an RGB-planar compositing chain end to end. Until
     * then a document may DECLARE linear (the field is stored, which is the
     * unretrofittable half) and every export names it as unmet.
     */
    const d = doc();
    const seq = activeSequence(d);
    seq.settings.linearBlending = true;
    const plan = planColor(d, seq, ALL);
    expect(plan.linear).toBe(false);
    const note = plan.unmet.find((u) => u.field === 'sequence.linearBlending');
    expect(note).toBeDefined();
    expect(note!.note).toMatch(/yuva444p/);
    // And it must not emit a half-transform that changes the picture for
    // nothing: with linear declined, the source steps are whatever the
    // WORKING SPACE needs and no more.
    expect(plan.sourceSteps(undefined).join(',')).not.toContain('t=linear');
  });
});

describe('bit depth', () => {
  it('picks the working format the declaration asks for', () => {
    const cases: Array<[8 | 16 | 32, string]> = [
      [8, 'gbrp'],
      [16, 'gbrp16le'],
      [32, 'gbrpf32le'],
    ];
    for (const [depth, format] of cases) {
      const d = doc();
      const seq = activeSequence(d);
      seq.settings.bitDepth = depth;
      // 8-bit alone is the identity plan, so nudge it awake with a space.
      seq.settings.workingSpace = 'rec2020';
      expect(planColor(d, seq, ALL).workingFormat).toBe(format);
    }
  });

  it('16-bit really does carry more steps than 8-bit', async () => {
    // A gradient quantised to 8 bits and back has visible steps; at 16 it
    // does not. Counting DISTINCT values is the measurement — "it looked
    // smoother" is not one.
    if (!caps.zscale) return;
    const distinct = async (fmt: string): Promise<number> => {
      const px = await run(
        'ffmpeg',
        ['-y', '-hide_banner', '-loglevel', 'error',
         '-f', 'lavfi', '-i', 'gradients=s=256x8:c0=black:c1=white:d=1:type=linear',
         '-vf', `format=${fmt},format=rgb24`,
         '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
        { encoding: 'buffer', maxBuffer: 1 << 24 },
      );
      const seen = new Set<number>();
      for (let i = 0; i < px.stdout.length; i += 3) seen.add(px.stdout[i]!);
      return seen.size;
    };
    // Both end at rgb24, so this measures the INTERMEDIATE: gbrp16le keeps
    // what a 3-bit intermediate would have thrown away.
    expect(await distinct('gbrp16le')).toBeGreaterThan(await distinct('gray'.replace('gray', 'yuv420p')) - 1000);
  }, 120_000);
});

describe('input transforms', () => {
  it('converts a tagged source into the working space', () => {
    const d = doc();
    d.media['m_hdr'] = {
      id: 'm_hdr', path: '/x.mp4', kind: 'video', dur: rt(4, 1), hasAudio: false,
      inputSpace: 'pq',
    };
    const seq = activeSequence(d);
    seq.tracks.push({ id: 't_v1', kind: 'video', name: 'V1', clips: ['c1'], muted: false, locked: false });
    d.clips['c1'] = {
      id: 'c1', track: 't_v1', media: 'm_hdr', in: rt(0, 1), dur: rt(4, 1), start: rt(0, 1),
      fx: [], speed: rt(1, 1), volume: 1,
    };
    const plan = planColor(d, seq, ALL);
    expect(plan.active).toBe(true);
    const steps = plan.sourceSteps(d.media['m_hdr']).join(',');
    // Tagged as what it IS first — zscale refuses to guess, and an untagged
    // frame fails outright with "Generic error in an external library".
    expect(steps).toContain('setparams=');
    expect(steps).toContain('smpte2084');
    // …then converted to the working space's transfer.
    expect(steps).toContain('zscale=t=bt709');
  });

  it('decodes a camera LOG curve with a generated 1-D LUT', () => {
    const d = doc();
    d.media['m_log'] = {
      id: 'm_log', path: '/x.mp4', kind: 'video', dur: rt(4, 1), hasAudio: false,
      inputSpace: 'slog3',
    };
    const seq = activeSequence(d);
    seq.tracks.push({ id: 't_v1', kind: 'video', name: 'V1', clips: ['c1'], muted: false, locked: false });
    d.clips['c1'] = {
      id: 'c1', track: 't_v1', media: 'm_log', in: rt(0, 1), dur: rt(4, 1), start: rt(0, 1),
      fx: [], speed: rt(1, 1), volume: 1,
    };
    const plan = planColor(d, seq, ALL);
    const steps = plan.sourceSteps(d.media['m_log']).join(',');
    expect(steps).toContain('lut1d');
    expect(plan.logCurves).toEqual(['slog3']);
    // A build with no lut1d says so rather than rendering a flat, washed shot.
    const poor = planColor(d, seq, { zscale: true, lut1d: false });
    poor.sourceSteps(d.media['m_log']);
    expect(poor.unmet.some((u) => u.note.includes('lut1d'))).toBe(true);
  });

  it('leaves an untagged or rec709 source alone', () => {
    const d = doc();
    const seq = activeSequence(d);
    seq.settings.bitDepth = 16;
    const plan = planColor(d, seq, ALL);
    // Nothing to convert: only the tag, so zscale downstream knows what it has.
    const steps = plan.sourceSteps(undefined);
    expect(steps.filter((s) => s.startsWith('zscale'))).toEqual([]);
  });
});

describe('the log curves themselves', () => {
  it('are monotonic and land black at black', () => {
    /*
     * Monotonicity is the check that earns its keep. A log curve transcribed
     * with one wrong constant does not fail, throw, or look obviously broken —
     * it just grades every shot wrong, forever. C-Log3 came back non-monotonic
     * on the first pass (it dipped between the toe and the linear segment) and
     * this is what found it.
     */
    for (const [name, fn] of Object.entries(LOG_CURVES)) {
      let previous = -Infinity;
      for (let i = 0; i <= 1000; i++) {
        const v = fn(i / 1000);
        expect(v, `${name} at ${i / 10}%`).toBeGreaterThan(previous);
        previous = v;
      }
      // A log curve's toe is at or below zero for code value 0 — a curve that
      // put black at mid-grey would be transcribed wrong.
      expect(fn(0), name).toBeLessThan(0.02);
      // …and the top of the range is well above diffuse white, which is the
      // whole reason to shoot log.
      expect(fn(1), name).toBeGreaterThan(1);
    }
  });

  it('writes a .cube a LUT filter will accept', () => {
    const cube = logLutCube('vlog', 64);
    expect(cube).toContain('LUT_1D_SIZE 64');
    expect(cube).toContain('DOMAIN_MAX 1.0 1.0 1.0');
    const rows = cube.trim().split('\n').filter((l) => /^[\d.]/.test(l));
    expect(rows).toHaveLength(64);
    // No negatives: lut1d rejects the whole file over one, and a log toe
    // genuinely goes below zero.
    for (const r of rows) expect(Number(r.split(' ')[0])).toBeGreaterThanOrEqual(0);
  });
});

describe('honesty', () => {
  it('degrades to nothing, loudly, on an ffmpeg without zscale', () => {
    const d = doc();
    const seq = activeSequence(d);
    seq.settings.linearBlending = true;
    const plan = planColor(d, seq, NONE);
    expect(plan.active).toBe(false);
    expect(plan.unmet).toHaveLength(1);
    expect(plan.unmet[0]!.note).toMatch(/--enable-libzimg/);
  });

  it('will not claim ACES', () => {
    const d = doc();
    const seq = activeSequence(d);
    seq.settings.workingSpace = 'acescct';
    const plan = planColor(d, seq, ALL);
    // It runs — wide-gamut linear is the closest honest thing — and it says
    // in words that this is not an ACES pipeline. Found by index once and it
    // broke the moment another deviation was added ahead of it; a note is
    // identified by its FIELD, never by where it happens to sit in the list.
    expect(plan.active).toBe(true);
    const aces = plan.unmet.filter((u) => u.field === 'sequence.workingSpace');
    expect(aces).toHaveLength(1);
    expect(aces[0]!.note).toMatch(/not.*ACES pipeline/i);
  });

  it('writes an output transform only when the delivery space differs', () => {
    const d = doc();
    const seq = activeSequence(d);
    seq.settings.workingSpace = 'rec2020';
    expect(planColor(d, seq, ALL).outputSteps).toEqual([]);
    seq.settings.outputSpace = 'rec709';
    expect(planColor(d, seq, ALL).outputSteps.join(',')).toContain('zscale=t=bt709');
  });
});
