#!/usr/bin/env node
/**
 * Proof that the BUILT host is a real, shippable program.
 *
 *   node apps/desktop/scripts/smoke-built-host.mjs
 *
 * `tsc` exiting 0 proves the host compiles; it does not prove the emitted JS
 * runs, that its rewritten `./x.js` specifiers resolve, or that the workspace
 * packages it imports are reachable without a loader. So this starts
 * dist/host/dev-server.js as a child process and drives real commands through
 * the HTTP command API — create a project, import a real clip (ffprobe), edit
 * the timeline, render a frame (ffmpeg) — and checks the PNG that comes back.
 *
 * The child is spawned with **--no-experimental-strip-types**, which makes
 * loading any .ts file a hard error. That is the decisive part: if a single
 * import still reached TypeScript source, this script could not get a frame
 * back. A packaged app has no tsx and cannot rely on Node's strip-types
 * staying experimental, so that is the condition worth testing.
 *
 * Exit 0 = the built host works. Any failure prints the host's own log.
 */

import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const appDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const entry = join(appDir, 'dist', 'host', 'dev-server.js');
if (!existsSync(entry)) {
  console.error('smoke-built-host: no built host. Run: pnpm -C apps/desktop build:host');
  process.exit(1);
}

const work = await mkdtemp(join(tmpdir(), 'sangam-smoke-'));
const projectDir = join(work, 'project');
const clip = join(work, 'bars.mp4');
const port = 5100 + Math.floor(Math.random() * 400);
let log = '';
let child;

const die = async (message) => {
  console.error(`smoke-built-host: ${message}`);
  if (log) console.error(`--- host log ---\n${log}`);
  if (child) child.kill();
  await rm(work, { recursive: true, force: true });
  process.exit(1);
};

const run = (command, args) =>
  new Promise((resolve, reject) => {
    const proc = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', (d) => (stderr += d));
    proc.on('error', reject);
    proc.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(stderr.slice(-400)))));
  });

// A tiny real clip, so import goes through ffprobe and the frame through the
// full render path rather than a synthetic stub. It is made with the ffmpeg
// the RESOLVER picks, not with whatever `ffmpeg` means on PATH — otherwise
// this script could not be run against a bundle with PATH cleared, which is
// the configuration a packaged app is in.
const { resolveFfmpegRuntime } = await import(pathToFileURL(join(appDir, 'dist', 'host', 'ffmpeg-runtime.js')).href);
const resolved = await resolveFfmpegRuntime();
if (!resolved.present) await die(resolved.summary);
try {
  await run(resolved.ffmpeg.path, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=30:duration=3',
    '-pix_fmt', 'yuv420p', clip,
  ]);
} catch (err) {
  await die(`could not make a test clip with ffmpeg: ${err.message}`);
}

child = spawn(process.execPath, ['--no-experimental-strip-types', entry], {
  cwd: appDir,
  env: { ...process.env, PORT: String(port), SANGAM_MODELS_DIR: join(work, 'models') },
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout.on('data', (d) => (log += d));
child.stderr.on('data', (d) => (log += d));
child.on('exit', (code) => {
  if (code !== 0 && code !== null) log += `\n(host exited with code ${code})`;
});

const api = `http://127.0.0.1:${port}/api/command`;
const call = async (cmd, args = {}) => {
  const res = await fetch(api, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cmd, args }),
  });
  return res.json();
};

// Wait for the port rather than sleeping a fixed amount.
let up = false;
for (let i = 0; i < 100; i++) {
  try {
    await call('poll_state');
    up = true;
    break;
  } catch {
    await new Promise((r) => setTimeout(r, 100));
  }
}
if (!up) await die('the built host never answered on its port');

const expectOk = async (label, result) => {
  if (result && typeof result === 'object' && 'error' in result) {
    await die(`${label} failed: ${JSON.stringify(result.error)}`);
  }
  return result;
};

await expectOk('create_project', await call('create_project', {
  directory: projectDir, name: 'Smoke', width: 320, height: 180, fps: 30,
}));
const imported = await expectOk('import_media', await call('import_media', { path: clip, copy: true }));
const track = await expectOk('add_track', await call('apply_edits', { ops: [{ op: 'add_track', kind: 'video' }] }));
const trackId = track.results[0].created[0];
await expectOk('add_clip', await call('apply_edits', {
  ops: [{ op: 'add_clip', track: trackId, media: imported.mediaId, start: 0, dur: 2 }],
}));
const frame = await expectOk('get_frame', await call('get_frame', { at: 1, width: 160 }));
const png = Buffer.from(frame.pngBase64, 'base64');
if (png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') await die('get_frame did not return a PNG');
if (png.length < 200) await die(`get_frame returned ${png.length} bytes — too small to be a real frame`);

const caps = await expectOk('get_export_capabilities', await call('get_export_capabilities'));
const models = await expectOk('list_models', await call('list_models'));

const framePath = join(work, 'frame.png');
await writeFile(framePath, png);

child.kill();
console.log('smoke-built-host: OK');
console.log(`  host:    ${entry} (spawned with --no-experimental-strip-types)`);
console.log(`  ffmpeg:  ${caps.ffmpeg.summary}`);
console.log(`  models:  ${models.root} (${models.empty ? 'empty — first-run state' : `${models.totalBytesOnDisk} bytes`})`);
console.log(`  frame:   ${png.length} bytes PNG at 1.0s, written to ${framePath}`);
if (!process.env.SANGAM_SMOKE_KEEP) await rm(work, { recursive: true, force: true });
