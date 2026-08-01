#!/usr/bin/env node
/**
 * Release gate: is the ffmpeg this app would ship actually shippable?
 *
 *   node apps/desktop/scripts/check-ffmpeg-bundle.mjs            # check the bundle
 *   node apps/desktop/scripts/check-ffmpeg-bundle.mjs --any      # report whatever resolves
 *
 * The licence guardrail (Doc 02 §7) is absolute: the bundled ffmpeg is LGPL,
 * dynamically linked, never --enable-gpl (x264/x265) and never
 * --enable-nonfree. This checks the BINARY, by reading the `configuration:`
 * line ffmpeg prints about itself — a build recipe in a README proves nothing
 * about the file on disk, and prebuilt "lgpl" downloads are named by whoever
 * uploaded them.
 *
 * Exit 0 = safe to package. Exit 1 = do not ship this. In --any mode it never
 * fails on the licence (a developer's GPL ffmpeg on PATH is fine and normal);
 * it just prints what it found.
 *
 * Uses the SAME resolver the running host uses, from the built host, so this
 * cannot drift from what the app will actually spawn.
 */

import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, '..');
const built = join(appDir, 'dist', 'host', 'ffmpeg-runtime.js');

if (!existsSync(built)) {
  console.error('check-ffmpeg-bundle: the host is not built. Run: pnpm -C apps/desktop build:host');
  process.exit(1);
}

const { resolveFfmpegRuntime } = await import(pathToFileURL(built).href);

const anyMode = process.argv.includes('--any');
const runtime = await resolveFfmpegRuntime();

const lines = [];
const fail = [];

lines.push(`ffmpeg:   ${runtime.ffmpeg.path ?? '(not found)'}  [${runtime.ffmpeg.source}]`);
lines.push(`ffprobe:  ${runtime.ffprobe.path ?? '(not found)'}  [${runtime.ffprobe.source}]`);
lines.push(`version:  ${runtime.build.version ?? 'unknown'}`);
lines.push(`licence:  ${runtime.build.license}${runtime.build.bundleable ? ' (shippable)' : ''}`);
lines.push(`bundle:   ${runtime.bundleDir ?? '(none — nothing to package)'}`);
lines.push(`licence text: ${runtime.licenseTextPath ?? '(none found)'}`);
if (runtime.build.configuration) lines.push(`configuration: ${runtime.build.configuration}`);
console.log(lines.join('\n'));

if (!runtime.present) {
  fail.push(runtime.ffmpeg.reason ?? runtime.ffprobe.reason ?? 'ffmpeg or ffprobe could not be found');
}

if (!anyMode) {
  if (runtime.bundleDir === null) {
    fail.push(
      'no bundled ffmpeg. An installer cannot assume PATH — put an LGPL ffmpeg + ffprobe in ' +
        'apps/desktop/vendor/ffmpeg (see its README) or point SANGAM_FFMPEG_DIR at one.',
    );
  } else {
    if (runtime.build.license === 'gpl') {
      fail.push(
        'this ffmpeg is GPL (--enable-gpl). It pulls in x264/x265 and relicenses the whole binary. ' +
          'Doc 02 §7 forbids shipping it — rebuild with --disable-gpl.',
      );
    } else if (runtime.build.license === 'nonfree') {
      fail.push('this ffmpeg is NONFREE (--enable-nonfree) and cannot be distributed at all.');
    } else if (runtime.build.license === 'unknown') {
      fail.push('this ffmpeg printed no configuration line, so its licence cannot be verified. Do not ship it.');
    }
    if (runtime.licenseTextPath === null) {
      fail.push(
        `no licence text beside the binaries in ${runtime.bundleDir}. LGPL distribution requires the ` +
          'licence and the written offer for the corresponding source to ship with the app.',
      );
    }
  }
}

if (fail.length > 0) {
  console.error('\ncheck-ffmpeg-bundle: NOT SHIPPABLE');
  for (const line of fail) console.error(`  - ${line}`);
  process.exit(1);
}

console.log(anyMode ? '\ncheck-ffmpeg-bundle: reported (--any: no licence gate)' : '\ncheck-ffmpeg-bundle: OK');
