/**
 * Mastering codecs and alpha export.
 *
 * `feature-spec.md` ranked this fifth to build, with the reason in one line:
 * "without ProRes and alpha, output cannot enter a professional pipeline". A
 * long-GOP H.264 is a delivery file, not a hand-off — a colourist, a
 * broadcaster and the next application in the chain all want an intra codec,
 * and a lower third or a logo sting is useless without transparency.
 *
 * The assertions read the ENCODED FILE, never the export's return value. Two
 * things this had to learn the hard way and now pins:
 *
 *  - Alpha survives the encoder and dies in the COMPOSITOR. `overlay` defaults
 *    to `format=yuv420`, which has no alpha plane, so every composite
 *    flattened the transparency the base canvas was carrying and three
 *    different encoders looked broken for one filter's default.
 *  - Reading WebM alpha back needs `-c:v libvpx-vp9` explicitly. ffmpeg's
 *    native vp9 decoder ignores the alpha side-stream, `ffprobe` reports the
 *    stream as plain `yuv420p`, and the only evidence in the container is a
 *    `TAG:alpha_mode=1`. A check that trusted the default decoder would have
 *    filed a working feature as broken.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp } from 'node:fs/promises';
import { statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activeSequence, emptyDocument, rt, type SangamDocument } from '@sangam/formats';
import { FfmpegRenderer, buildEncodeArgs, outputPixFmt } from '../src/render/ffmpeg.js';

const run = promisify(execFile);
const renderer = new FfmpegRenderer();
let dir: string;
let barsMp4: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'master-'));
  barsMp4 = join(dir, 'bars.mp4');
  await run('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', 'testsrc2=duration=2:size=320x180:rate=30',
    '-pix_fmt', 'yuv420p', barsMp4,
  ]);
}, 60_000);

/** One clip, optionally cropped to half so there is somewhere for alpha to be. */
function doc(cropped: boolean): SangamDocument {
  const d = emptyDocument('p', 'master', {
    width: 320, height: 180, fps: rt(30, 1), sampleRate: 48000,
  });
  d.media['m'] = {
    id: 'm', path: barsMp4, kind: 'video', dur: rt(2, 1),
    width: 320, height: 180, fps: rt(30, 1), hasAudio: false,
  };
  activeSequence(d).tracks.push({
    id: 't1', kind: 'video', name: 'V1', clips: ['c1'], muted: false, locked: false,
  });
  d.clips['c1'] = {
    id: 'c1', track: 't1', media: 'm',
    in: rt(0, 1), dur: rt(1, 1), start: rt(0, 1), fx: [], speed: rt(1, 1), volume: 1,
    ...(cropped ? { crop: { left: 0.25, top: 0.25, right: 0.25, bottom: 0.25, radius: 0 } } : {}),
  };
  return d;
}

/** The alpha value at one pixel of an encoded file, decoded and measured. */
async function alphaAt(
  file: string,
  x: number,
  y: number,
  decoder?: string,
): Promise<number> {
  const { stdout } = await run(
    'ffmpeg',
    [
      '-v', 'error',
      ...(decoder !== undefined ? ['-c:v', decoder] : []),
      '-i', file,
      '-vf', `format=yuva444p,alphaextract,crop=1:1:${x}:${y}`,
      '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-',
    ],
    { encoding: 'buffer', maxBuffer: 1 << 20 },
  ) as unknown as { stdout: Buffer };
  return stdout[0] ?? -1;
}

async function probe(file: string, entries: string): Promise<string> {
  // v:0 explicitly: a mastering export has a PCM audio stream too, and
  // `-show_entries stream=codec_name` without it answers for both.
  const { stdout } = await run('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0', '-show_entries', entries, '-of', 'csv=p=0', file,
  ]);
  return stdout.trim();
}

describe('buildEncodeArgs — mastering', () => {
  it('picks prores_ks with the right profile number and Apple vendor tag', () => {
    const args = buildEncodeArgs(
      { outputPath: '/o/x.mov', encoder: 'prores', proresProfile: 'hq' },
      48000,
    );
    // prores_ks and not prores/prores_aw: it is the one that implements 4444.
    expect(args).toContain('prores_ks');
    expect(args.join(' ')).toContain('-profile:v 3');
    expect(args.join(' ')).toContain('-vendor apl0');
    // Rate control IS the profile; a crf here would be accepted and ignored,
    // which is worse than absent.
    expect(args).not.toContain('-crf');
  });

  it('gives a mastering export PCM audio, not AAC', () => {
    // A ProRes master whose audio is a lossy 192k mix is a contradiction: the
    // point of the file is that nothing in it was thrown away.
    const master = buildEncodeArgs({ outputPath: '/o/x.mov', encoder: 'prores' }, 48000).join(' ');
    expect(master).toContain('pcm_s24le');
    expect(master).not.toContain('aac');
    const delivery = buildEncodeArgs({ outputPath: '/o/x.mp4' }, 48000).join(' ');
    expect(delivery).toContain('aac');
  });

  it('refuses a mastering codec in mp4, and alpha on an encoder that cannot carry it', () => {
    expect(() => buildEncodeArgs({ outputPath: '/o/x.mp4', encoder: 'prores' }, 48000)).toThrow(
      /mov \(or mkv\)/,
    );
    expect(() =>
      buildEncodeArgs({ outputPath: '/o/x.mp4', encoder: 'x264', alpha: true }, 48000),
    ).toThrow(/cannot carry alpha/);
    // …and the 4:2:2 ProRes flavours by name, because "ProRes supports alpha"
    // is true of exactly two of the six.
    expect(() =>
      buildEncodeArgs(
        { outputPath: '/o/x.mov', encoder: 'prores', proresProfile: 'hq', alpha: true },
        48000,
      ),
    ).toThrow(/4:2:2 and has no alpha plane/);
  });

  it('leaves every delivery export exactly as it was', () => {
    // The regression guard for this whole wave: adding mastering must not
    // move a single argument on the path everybody already uses.
    const args = buildEncodeArgs({ outputPath: '/o/x.mp4', crf: 20 }, 48000);
    expect(args.join(' ')).toBe(
      '-c:v libx264 -preset veryfast -crf 20 -movflags +faststart -c:a aac -b:a 192k -ar 48000 -f mp4',
    );
    expect(outputPixFmt('x264', {})).toBe('yuv420p');
  });
});

describe('mastering exports produce files the next application will take', () => {
  it('writes ProRes 422 HQ at 10-bit', async () => {
    const out = join(dir, 'pr-hq.mov');
    await renderer.exportSequence(doc(false), { outputPath: out, encoder: 'prores', proresProfile: 'hq' });
    expect(await probe(out, 'stream=codec_name,profile,pix_fmt')).toBe('prores,HQ,yuv422p10le');
    // Intra, so it is BIG. That is the deal, and a file that came out the
    // size of an H.264 would mean the codec silently fell back.
    expect(statSync(out).size).toBeGreaterThan(500_000);
  }, 240_000);

  it('writes DNxHR HQ', async () => {
    const out = join(dir, 'dnx.mov');
    await renderer.exportSequence(doc(false), { outputPath: out, encoder: 'dnxhr', dnxhrProfile: 'hq' });
    expect(await probe(out, 'stream=codec_name,pix_fmt')).toBe('dnxhd,yuv422p');
  }, 240_000);

  it('keeps TRANSPARENCY through ProRes 4444 and QuickTime Animation', async () => {
    for (const [name, opts] of [
      ['pr4444.mov', { encoder: 'prores' as const, proresProfile: '4444' as const }],
      ['qtrle.mov', { encoder: 'qtrle' as const }],
    ]) {
      const out = join(dir, name as string);
      await renderer.exportSequence(doc(true), { outputPath: out, alpha: true, ...(opts as object) });
      // Outside the 50% crop: nothing is there, so the file must say so.
      expect(await alphaAt(out, 5, 5), `${name} corner`).toBe(0);
      // Inside it: picture, fully opaque.
      expect(await alphaAt(out, 160, 90), `${name} centre`).toBe(255);
    }
  }, 300_000);

  it('keeps transparency through VP9 in WebM — with the decoder that can read it', async () => {
    const out = join(dir, 'alpha.webm');
    await renderer.exportSequence(doc(true), {
      outputPath: out, encoder: 'vp9', format: 'webm', alpha: true,
    });
    // The ONLY stream-level evidence: ffprobe reports plain yuv420p, and the
    // alpha lives in a WebM side-channel flagged here.
    expect(await probe(out, 'stream_tags=alpha_mode')).toBe('1');
    expect(await alphaAt(out, 5, 5, 'libvpx-vp9')).toBe(0);
    expect(await alphaAt(out, 160, 90, 'libvpx-vp9')).toBe(255);
  }, 300_000);

  it('an ordinary export is still OPAQUE everywhere', async () => {
    // The other half of the alpha switch, and the one a regression would
    // break silently: a delivery file with holes in it is not a thing anyone
    // would notice until a player showed black where the picture stopped.
    const out = join(dir, 'plain.mp4');
    await renderer.exportSequence(doc(true), { outputPath: out, crf: 28 });
    expect(await alphaAt(out, 5, 5)).toBe(255);
    expect(await probe(out, 'stream=pix_fmt')).toBe('yuv420p');
  }, 240_000);
});
