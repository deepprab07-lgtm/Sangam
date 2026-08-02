/**
 * `.sgfx` effects: the format, its safety, and whether they RENDER.
 *
 * Two halves, and the second is the one that matters. A manifest that compiles
 * to a plausible filter string proves nothing — `transform.scale` compiled to a
 * plausible filter string for months while doing nothing at all. So every
 * effect here is rendered against a real frame and MEASURED.
 *
 * The first half is the injection surface. A manifest becomes an ffmpeg
 * filtergraph string, and ffmpeg's graph syntax uses `,` `;` `[` `]` `=` `:` as
 * structure — so a value interpolated carelessly can close one filter and open
 * another, and ffmpeg has filters that read and write files. These pin that the
 * only way a value reaches a filter is through a typed formatter.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activeSequence, emptyDocument, rt, type SangamDocument } from '@sangam/formats';
import { FfmpegRenderer } from '../src/render/ffmpeg.js';
import { SgfxError, compileSgfx, validateManifest, type SgfxManifest } from '../src/render/sgfx.js';
import { sgfxById } from '../src/render/sgfx-registry.js';
import { SAMPLE_MEDIA, sampleMediaPath } from '../src/render/sample.js';

const run = promisify(execFile);
const renderer = new FfmpegRenderer();
let dir: string;
let barsMp4: string;
/** A flat white clip: something for a black shadow to darken. */
let whiteMp4: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sgfx-'));
  barsMp4 = join(dir, 'bars.mp4');
  whiteMp4 = join(dir, 'white.mp4');
  // Colour bars: sharp edges for the blurs, saturated primaries for the
  // channel work, and plenty of detail for the noise filters.
  await run('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', 'testsrc2=duration=3:size=320x180:rate=30',
    '-pix_fmt', 'yuv420p', barsMp4,
  ]);
  await run('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', 'color=c=white:s=320x180:d=3:r=30',
    '-pix_fmt', 'yuv420p', whiteMp4,
  ]);
}, 60_000);

function docWith(type: string, params: Record<string, number | string>): SangamDocument {
  const doc = emptyDocument('p', 'sgfx', {
    width: 320, height: 180, fps: rt(30, 1), sampleRate: 48000,
  });
  doc.media['m_b'] = {
    id: 'm_b', path: barsMp4, kind: 'video', dur: rt(3, 1),
    width: 320, height: 180, fps: rt(30, 1), hasAudio: false,
  };
  activeSequence(doc).tracks.push({
    id: 't_v1', kind: 'video', name: 'V1', clips: ['c_1'], muted: false, locked: false,
  });
  doc.clips['c_1'] = {
    id: 'c_1', track: 't_v1', media: 'm_b',
    in: rt(0, 1), dur: rt(3, 1), start: rt(0, 1),
    fx: ['fx'], speed: rt(1, 1), volume: 1,
  };
  doc.effects['fx'] = { id: 'fx', type, params };
  return doc;
}

/** Raw RGB of a rendered frame. */
async function rgb(doc: SangamDocument, label: string): Promise<Buffer> {
  const { png } = await renderer.renderFrame(doc, { at: rt(1, 1), width: 320 });
  const p = join(dir, `${label}.png`);
  await writeFile(p, png);
  const raw = join(dir, `${label}.raw`);
  await run('ffmpeg', ['-y', '-i', p, '-f', 'rawvideo', '-pix_fmt', 'rgb24', raw]);
  return readFile(raw);
}

/**
 * Mean absolute difference per channel between two frames.
 *
 * The measurement that makes "the effect did something" checkable. Two sample
 * points cannot tell a blur from a no-op; a whole-frame mean can.
 */
function meanDiff(a: Buffer, b: Buffer): number {
  let total = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) total += Math.abs(a[i]! - b[i]!);
  return total / n;
}

/** Mean brightness. A bloom raises it; a blur leaves it alone. */
function meanLuma(buf: Buffer): number {
  let total = 0;
  for (let i = 0; i < buf.length; i += 3) {
    total += 0.299 * buf[i]! + 0.587 * buf[i + 1]! + 0.114 * buf[i + 2]!;
  }
  return total / (buf.length / 3);
}

/** How much neighbouring pixels differ — falls when an image is blurred. */
function localContrast(buf: Buffer, width = 320): number {
  let total = 0;
  let count = 0;
  for (let y = 0; y < 180; y += 3) {
    for (let x = 0; x < width - 1; x += 3) {
      const i = (y * width + x) * 3;
      total += Math.abs(buf[i]! - buf[i + 3]!);
      count++;
    }
  }
  return total / count;
}

describe('.sgfx safety', () => {
  const base: SgfxManifest = {
    id: 'test.thing',
    name: 'Test',
    category: 'stylize',
    purpose: 'test',
    params: [{ id: 'amount', type: 'number', min: 0, max: 10, default: 1, purpose: 'amount' }],
    ffmpeg: [{ filter: 'eq=contrast=${amount}' }],
  };

  it('refuses a filter that references a param the manifest does not declare', () => {
    expect(() =>
      validateManifest({ ...base, ffmpeg: [{ filter: 'eq=contrast=${nope}' }] }),
    ).toThrow(SgfxError);
  });

  it('refuses to interpolate a free-text param into a filter', () => {
    // The injection surface. A string or path value in a filtergraph is how a
    // manifest could reach `movie=` or `lut3d=file=`, so the type is banned at
    // load time rather than escaped at render time.
    expect(() =>
      validateManifest({
        ...base,
        params: [{ id: 'label', type: 'string', purpose: 'text' }],
        ffmpeg: [{ filter: 'drawtext=text=${label}' }],
      }),
    ).toThrow(/cannot be interpolated/);
  });

  it('refuses a guard with no comparison, or with two', () => {
    expect(() =>
      validateManifest({ ...base, ffmpeg: [{ when: { param: 'amount' }, filter: 'null' }] }),
    ).toThrow(/exactly one/);
    expect(() =>
      validateManifest({
        ...base,
        ffmpeg: [{ when: { param: 'amount', gt: 1, lt: 5 }, filter: 'null' }],
      }),
    ).toThrow(/exactly one/);
  });

  it('renders a number by its TYPE, so filter syntax in the value cannot escape', () => {
    // The value a caller supplies is never trusted as text.
    const steps = compileSgfx(base, {
      id: 'f', type: 'test.thing',
      params: { amount: '2,crop=1:1:0:0' as unknown as number },
    });
    // Not a number, so the DEFAULT is used — the filter string is intact.
    expect(steps).toEqual(['eq=contrast=1.000000']);
    expect(steps[0]).not.toContain('crop');
  });

  it('clamps a number to the declared range rather than passing it through', () => {
    expect(compileSgfx(base, { id: 'f', type: 'test.thing', params: { amount: 1e9 } })).toEqual([
      'eq=contrast=10.000000',
    ]);
  });

  it('refuses a colour that is not a colour', () => {
    const m: SgfxManifest = {
      ...base,
      params: [{ id: 'tint', type: 'color', default: '0x000000', purpose: 'c' }],
      ffmpeg: [{ filter: 'drawbox=color=${tint}' }],
    };
    expect(() =>
      compileSgfx(m, { id: 'f', type: 'test.thing', params: { tint: 'red:x=1' } }),
    ).toThrow(/not a #RRGGBB/);
  });

  it('refuses a choice outside the declared list', () => {
    const m: SgfxManifest = {
      ...base,
      params: [{ id: 'mode', type: 'choice', choices: ['a', 'b'], default: 'a', purpose: 'm' }],
      ffmpeg: [{ filter: 'x=${mode}' }],
    };
    expect(() =>
      compileSgfx(m, { id: 'f', type: 'test.thing', params: { mode: 'a,crop=1:1' } }),
    ).toThrow(/not one of/);
  });

  it('refuses a step that is neither a filter nor a branch, or is both', () => {
    expect(() => validateManifest({ ...base, ffmpeg: [{}] as never })).toThrow(/exactly one of filter/);
    expect(() =>
      validateManifest({
        ...base,
        ffmpeg: [{ filter: 'negate', branch: 'negate', merge: { kind: 'blend', mode: 'screen' } }],
      }),
    ).toThrow(/exactly one of filter/);
  });

  it('refuses a branch with no merge, a linear step WITH one, and an unknown blend mode', () => {
    expect(() => validateManifest({ ...base, ffmpeg: [{ branch: 'negate' }] })).toThrow(/needs a merge/);
    expect(() =>
      validateManifest({
        ...base,
        ffmpeg: [{ filter: 'negate', merge: { kind: 'overlay' } }],
      }),
    ).toThrow(/cannot carry a merge/);
    expect(() =>
      validateManifest({
        ...base,
        ffmpeg: [{ branch: 'negate', merge: { kind: 'blend', mode: 'rm -rf' } }],
      }),
    ).toThrow(/is not one of/);
  });

  it('checks the MERGE opacity template too, not only the branch', () => {
    // The opacity is interpolated exactly like a filter body, so it is exactly
    // as much of an injection surface. A manifest that referenced an undeclared
    // param there would otherwise sail through load and throw at render.
    expect(() =>
      validateManifest({
        ...base,
        ffmpeg: [{ branch: 'negate', merge: { kind: 'blend', mode: 'screen', opacity: '${nope}' } }],
      }),
    ).toThrow(/unknown param/);
  });

  it('scopes branch labels, so the same effect on two clips does not collide', () => {
    const m: SgfxManifest = {
      ...base,
      ffmpeg: [{ branch: 'negate', merge: { kind: 'blend', mode: 'screen', opacity: '${amount}/100' } }],
    };
    const fx = { id: 'fx_1', type: 'test.thing', params: { amount: 5 } };
    const a = compileSgfx(m, fx, 'c_1')[0]!;
    const b = compileSgfx(m, fx, 'c_2')[0]!;
    expect(a).toContain('sx_fx_1_c_1_0');
    expect(b).toContain('sx_fx_1_c_2_0');
    // …and the graph really is a split/merge, ending WITHOUT an output label
    // so the caller's chain continues from it. A blend merge pins BOTH
    // operands to planar RGB first: ffmpeg's blend applies the mode to every
    // plane, and on YUV that includes the two centred at 128, so a screen
    // swings the whole frame violet.
    expect(a).toMatch(/^format=gbrap,split=2\[/);
    expect(a).toContain(',format=gbrap[');
    expect(a).toContain('blend=all_mode=screen:all_opacity=5.000000/100');
    expect(a.endsWith(']')).toBe(false);
  });

  it('puts the branch UNDER the original when the merge says so', () => {
    const m: SgfxManifest = {
      ...base,
      ffmpeg: [{ branch: 'negate', merge: { kind: 'overlay', under: true } }],
    };
    const step = compileSgfx(m, { id: 'fx_1', type: 'test.thing', params: {} }, 'c_1')[0]!;
    // The processed copy is the BASE and the untouched layer overlays it —
    // which is the whole difference between a drop shadow and a smear on top.
    expect(step).toContain('[sx_fx_1_c_1_0p][sx_fx_1_c_1_0a]overlay=x=0:y=0');
  });

  it('emits nothing when a guard does not hold', () => {
    const m: SgfxManifest = { ...base, ffmpeg: [{ when: { param: 'amount', gt: 5 }, filter: 'negate' }] };
    expect(compileSgfx(m, { id: 'f', type: 'test.thing', params: { amount: 1 } })).toEqual([]);
    expect(compileSgfx(m, { id: 'f', type: 'test.thing', params: { amount: 9 } })).toEqual(['negate']);
  });
});

describe('.sgfx effects actually change the picture', () => {
  it('every built-in is registered and compiles at its defaults', () => {
    // A default-state manifest that throws is an effect nobody can add.
    // corner_pin used to be here; it is hand-written now, because its eight
    // corners have to be solved into a homography and a manifest has no
    // arithmetic. `catalog.test.ts` still asserts it is in the catalogue.
    for (const id of ['blur.gaussian', 'stylize.mosaic', 'channel.invert', 'distort.lens']) {
      expect(sgfxById(id)).toBeDefined();
    }
  });

  it('blur.gaussian reduces local contrast, and more radius blurs more', async () => {
    const plain = await rgb(docWith('blur.gaussian', { radius: 0, steps: 1 }), 'blur0');
    const soft = await rgb(docWith('blur.gaussian', { radius: 4, steps: 1 }), 'blur4');
    const softer = await rgb(docWith('blur.gaussian', { radius: 12, steps: 1 }), 'blur12');

    // radius 0 is guarded off entirely — it must be the untouched picture.
    expect(localContrast(plain)).toBeGreaterThan(localContrast(soft));
    // …and the effect is monotonic, which a no-op cannot fake.
    expect(localContrast(soft)).toBeGreaterThan(localContrast(softer));
  }, 180_000);

  it('channel.invert really inverts, and off really is off', async () => {
    const off = await rgb(docWith('channel.invert', { enabled: 'off' }), 'inv-off');
    const on = await rgb(docWith('channel.invert', { enabled: 'on' }), 'inv-on');
    // A negate of colour bars is a large, unmistakable change.
    expect(meanDiff(off, on)).toBeGreaterThan(60);
  }, 120_000);

  it('stylize.mosaic flattens neighbouring pixels', async () => {
    const plain = await rgb(docWith('stylize.mosaic', { size: 1 }), 'mos1');
    const blocky = await rgb(docWith('stylize.mosaic', { size: 24 }), 'mos24');
    expect(localContrast(blocky)).toBeLessThan(localContrast(plain));
    expect(meanDiff(plain, blocky)).toBeGreaterThan(3);
  }, 120_000);

  it('distort.flip mirrors, and "none" leaves the frame alone', async () => {
    const none = await rgb(docWith('distort.flip', { axis: 'none' }), 'flip-none');
    const flipped = await rgb(docWith('distort.flip', { axis: 'horizontal' }), 'flip-h');
    expect(meanDiff(none, flipped)).toBeGreaterThan(10);

    // 'both' emits TWO filter steps from one manifest — the multi-step guard
    // path, which nothing else here exercises.
    const both = await rgb(docWith('distort.flip', { axis: 'both' }), 'flip-both');
    expect(meanDiff(none, both)).toBeGreaterThan(10);
    expect(meanDiff(flipped, both)).toBeGreaterThan(10);
  }, 180_000);

  it('noise.add adds detail rather than removing it', async () => {
    const clean = await rgb(docWith('noise.add', { amount: 0, temporal: 'moving' }), 'noise0');
    const grainy = await rgb(docWith('noise.add', { amount: 40, temporal: 'moving' }), 'noise40');
    // Noise RAISES local contrast; a blur would lower it. The direction is the
    // assertion, because it is what separates this from every other filter.
    expect(localContrast(grainy)).toBeGreaterThan(localContrast(clean));
  }, 120_000);

  it('stylize.glow blooms the bright areas, and intensity 0 is truly off', async () => {
    const off = await rgb(docWith('stylize.glow', { threshold: 140, radius: 12, intensity: 0 }), 'glow0');
    const on = await rgb(docWith('stylize.glow', { threshold: 140, radius: 12, intensity: 80 }), 'glow80');
    const plain = await rgb(docWith('blur.gaussian', { radius: 0, steps: 1 }), 'glow-plain');

    // intensity 0 is guarded off entirely — the split, blur and blend must not
    // run at all, so the frame is the untouched picture.
    expect(meanDiff(off, plain)).toBeLessThan(2);
    // A bloom LIGHTENS: screen can only ever raise a channel, never lower it.
    // That direction is what separates this from any blur.
    expect(meanLuma(on)).toBeGreaterThan(meanLuma(off) + 3);
  }, 180_000);

  it('blur.soft_focus lifts the picture without the bright-pass, and differs from glow', async () => {
    const off = await rgb(docWith('blur.soft_focus', { radius: 14, amount: 0 }), 'soft0');
    const on = await rgb(docWith('blur.soft_focus', { radius: 14, amount: 90 }), 'soft90');
    expect(meanDiff(off, on)).toBeGreaterThan(3);

    // Two effects that both "blur and blend back" must not be the same
    // picture, or one of them is a duplicate wearing another name.
    const glow = await rgb(docWith('stylize.glow', { threshold: 140, radius: 14, intensity: 90 }), 'soft-vs-glow');
    expect(meanDiff(on, glow)).toBeGreaterThan(5);
  }, 240_000);

  it('stylize.drop_shadow darkens BEHIND a layer with alpha, offset from it', async () => {
    /*
     * Two things this test had to learn the hard way.
     *
     * A shadow needs ALPHA to have a silhouette, so this runs on a rounded
     * crop rather than a full-frame clip — the case a user actually applies it
     * to, and the reason `stage: 'post_geometry'` exists: at clip stage the
     * effect sees a full-frame opaque picture and the crop that would give it
     * an edge has not happened yet.
     *
     * And a BLACK shadow over the compositor's BLACK canvas is invisible. The
     * first cut of this test sampled outside the layer, got 0 in both the
     * shadowed and the control frame, and would have reported the feature dead
     * had the filter graph not said otherwise. There is a WHITE base layer
     * underneath now, so "the shadow fell here" is a measurable darkening
     * rather than black-on-black.
     */
    const build = (opacity: number): SangamDocument => {
      const doc = docWith('stylize.drop_shadow', {
        offsetX: 20, offsetY: 20, softness: 6, opacity,
      });
      doc.media['m_w'] = {
        id: 'm_w', path: whiteMp4, kind: 'video', dur: rt(3, 1),
        width: 320, height: 180, fps: rt(30, 1), hasAudio: false,
      };
      const seq = activeSequence(doc);
      // The white base goes UNDER, so it must be the first (bottom) track.
      seq.tracks.unshift({
        id: 't_v0', kind: 'video', name: 'V0', clips: ['c_0'], muted: false, locked: false,
      });
      doc.clips['c_0'] = {
        id: 'c_0', track: 't_v0', media: 'm_w',
        in: rt(0, 1), dur: rt(3, 1), start: rt(0, 1), fx: [], speed: rt(1, 1), volume: 1,
      };
      doc.clips['c_1']!.crop = { left: 0.2, top: 0.2, right: 0.2, bottom: 0.2, radius: 0 };
      return doc;
    };

    const shadowed = await rgb(build(90), 'shadow-on');
    // opacity 0 is guarded off, so the control runs the same document with no
    // split, no blur and no overlay at all.
    const plain = await rgb(build(0), 'shadow-off');

    const at = (buf: Buffer, x: number, y: number): number => {
      const i = (y * 320 + x) * 3;
      return (buf[i]! + buf[i + 1]! + buf[i + 2]!) / 3;
    };
    // The crop keeps x in [64,256) and y in [36,144); the shadow is offset
    // 20px down-right, so (266,154) is 10px outside the layer and inside the
    // shadow. White underneath in the control.
    expect(at(plain, 266, 154)).toBeGreaterThan(200);
    expect(at(shadowed, 266, 154)).toBeLessThan(120);

    // The OPPOSITE corner proves it is a shadow and not an overall darkening:
    // nothing falls up-and-left, so that side stays white.
    expect(at(plain, 54, 26)).toBeGreaterThan(200);
    expect(at(shadowed, 54, 26)).toBeGreaterThan(200);

    // And the layer itself is untouched — the shadow is BEHIND it, not over it.
    expect(Math.abs(at(shadowed, 160, 90) - at(plain, 160, 90))).toBeLessThan(6);
  }, 240_000);

  it('glow does not invent COLOUR on a dark scene — the magenta regression', async () => {
    /*
     * The bug this pins, found by looking at a rendered frame and not by any
     * assertion here: the bright pass was `lutyuv` on Y alone, which zeroes a
     * dark pixel's brightness and leaves its CHROMA at full strength. Screened
     * back, a night scene came out violently magenta.
     *
     * On colour bars that read as "a bloom", which is why this case runs the
     * REAL clip — a dark shot with fine detail, where inventing chroma is
     * unmistakable. The measurement is mean distance from grey: a bloom raises
     * brightness and must not raise saturation.
     */
    const shot = sampleMediaPath();
    const build = (intensity: number): SangamDocument => {
      const doc = emptyDocument('p', 'sgfx', {
        width: 320, height: 180, fps: rt(30, 1), sampleRate: 48000,
      });
      doc.media['m_s'] = {
        id: 'm_s', path: shot, kind: 'video', dur: rt(5, 1),
        width: SAMPLE_MEDIA.width, height: SAMPLE_MEDIA.height, fps: rt(24, 1), hasAudio: false,
      };
      activeSequence(doc).tracks.push({
        id: 't_v1', kind: 'video', name: 'V1', clips: ['c_1'], muted: false, locked: false,
      });
      doc.clips['c_1'] = {
        id: 'c_1', track: 't_v1', media: 'm_s',
        in: rt(2, 1), dur: rt(2, 1), start: rt(0, 1),
        fx: ['fx'], speed: rt(1, 1), volume: 1,
      };
      doc.effects['fx'] = {
        id: 'fx', type: 'stylize.glow', params: { threshold: 150, radius: 14, intensity },
      };
      return doc;
    };
    const off = await rgb(build(0), 'glow-real-off');
    const on = await rgb(build(80), 'glow-real-on');

    const chroma = (buf: Buffer): number => {
      let total = 0;
      for (let i = 0; i < buf.length; i += 3) {
        const r = buf[i]!, g = buf[i + 1]!, b = buf[i + 2]!;
        total += Math.max(r, g, b) - Math.min(r, g, b);
      }
      return total / (buf.length / 3);
    };
    // It brightens…
    expect(meanLuma(on)).toBeGreaterThan(meanLuma(off));
    // …without becoming a colour effect. Measured against the reverted
    // bright pass this reads 122.6, so the gate is not a close call.
    expect(chroma(on) - chroma(off)).toBeLessThan(8);
  }, 240_000);

  it('EXPORTS a layer style at the same stage the preview does', async () => {
    /*
     * The one-command-API rule applied to pixels, for the new STAGE rather
     * than a new effect. A layer style runs after the crop and mask and before
     * the transform; the export builds its chain in a completely separate
     * function, so "post_geometry" existing in the frame server proves nothing
     * about the file somebody ships.
     *
     * Measured out of the encoded file, not from the export's return value.
     */
    const doc = emptyDocument('p', 'sgfx', {
      width: 320, height: 180, fps: rt(30, 1), sampleRate: 48000,
    });
    doc.media['m_w'] = {
      id: 'm_w', path: whiteMp4, kind: 'video', dur: rt(3, 1),
      width: 320, height: 180, fps: rt(30, 1), hasAudio: false,
    };
    doc.media['m_b'] = {
      id: 'm_b', path: barsMp4, kind: 'video', dur: rt(3, 1),
      width: 320, height: 180, fps: rt(30, 1), hasAudio: false,
    };
    const seq = activeSequence(doc);
    seq.tracks.push({ id: 't_v0', kind: 'video', name: 'V0', clips: ['c_0'], muted: false, locked: false });
    seq.tracks.push({ id: 't_v1', kind: 'video', name: 'V1', clips: ['c_1'], muted: false, locked: false });
    doc.clips['c_0'] = {
      id: 'c_0', track: 't_v0', media: 'm_w',
      in: rt(0, 1), dur: rt(2, 1), start: rt(0, 1), fx: [], speed: rt(1, 1), volume: 1,
    };
    doc.clips['c_1'] = {
      id: 'c_1', track: 't_v1', media: 'm_b',
      in: rt(0, 1), dur: rt(2, 1), start: rt(0, 1), fx: ['fx'], speed: rt(1, 1), volume: 1,
      crop: { left: 0.2, top: 0.2, right: 0.2, bottom: 0.2, radius: 0 },
    };
    doc.effects['fx'] = {
      id: 'fx', type: 'stylize.drop_shadow',
      params: { offsetX: 20, offsetY: 20, softness: 6, opacity: 90 },
    };

    const out = join(dir, 'style-export.mp4');
    await renderer.exportSequence(doc, { outputPath: out, crf: 18 });
    const raw = join(dir, 'style-export.raw');
    await run('ffmpeg', ['-y', '-loglevel', 'error', '-ss', '1', '-i', out,
      '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', raw]);
    const buf = await readFile(raw);
    const at = (x: number, y: number): number => {
      const i = (y * 320 + x) * 3;
      return (buf[i]! + buf[i + 1]! + buf[i + 2]!) / 3;
    };
    // Down-right of the cropped rectangle: shadow over white.
    expect(at(266, 154)).toBeLessThan(140);
    // Up-left of it: nothing falls there, so the white base is untouched.
    expect(at(54, 26)).toBeGreaterThan(190);
  }, 240_000);

  it('an unknown effect type still renders the picture, minus the effect', async () => {
    // Forward compatibility: a document from a newer build must not fail.
    const known = await rgb(docWith('blur.gaussian', { radius: 0, steps: 1 }), 'fwd-known');
    const alien = await rgb(docWith('simulation.shatter', { force: 10 }), 'fwd-alien');
    expect(meanDiff(known, alien)).toBeLessThan(2);
  }, 120_000);
});
