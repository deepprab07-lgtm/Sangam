/**
 * Golden-frame runner. See goldens/README.md for what this is for and how the
 * tolerance is chosen.
 *
 *   node goldens/run.mjs [--update] [--case <name>]
 *
 * Drives the engine directly (ProjectStore + FfmpegRenderer) rather than the
 * MCP server: this is a rendering net, and going through a transport would
 * only add ways for it to fail for reasons that are not the picture.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ProjectStore, FfmpegRenderer, importMedia, sampleMediaPath } from '@sangam/engine';
import { fromSeconds } from '@sangam/formats';

const execFileAsync = promisify(execFile);
const ROOT = fileURLToPath(new URL('.', import.meta.url));
const EXPECTED = join(ROOT, 'expected');
const ACTUAL = join(ROOT, 'actual');
const WORK = join(ROOT, '.work');

/** Both gates must hold — see README: a mean alone hides geometry regressions. */
const MAX_MEAN_ABS_ERROR = 3.0;
const OUTLIER_LEVEL = 12;
const MAX_OUTLIER_FRACTION = 0.02;

const args = process.argv.slice(2);
const update = args.includes('--update');
const onlyCase = args.includes('--case') ? args[args.indexOf('--case') + 1] : null;

/* ------------------------------------------------------------------ */
/* PNG decoding: enough of the format to compare two of our own files. */
/* ------------------------------------------------------------------ */

/**
 * Decode a PNG to {width, height, rgb} using ffmpeg — the same tool that
 * wrote it. Hand-rolling an inflate here would be a second implementation to
 * keep correct for no benefit.
 */
async function decodePng(path) {
  const { stdout } = await execFileAsync(
    'ffmpeg',
    ['-hide_banner', '-loglevel', 'error', '-i', path, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
    { encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 },
  );
  const header = await readFile(path);
  return { width: header.readUInt32BE(16), height: header.readUInt32BE(20), rgb: stdout };
}

function compare(a, b) {
  if (a.width !== b.width || a.height !== b.height) {
    return { ok: false, reason: `size ${b.width}x${b.height}, expected ${a.width}x${a.height}` };
  }
  let sum = 0;
  let outliers = 0;
  const n = Math.min(a.rgb.length, b.rgb.length);
  for (let i = 0; i < n; i++) {
    const d = Math.abs(a.rgb[i] - b.rgb[i]);
    sum += d;
    if (d > OUTLIER_LEVEL) outliers++;
  }
  const mean = sum / n;
  const fraction = outliers / n;
  const ok = mean < MAX_MEAN_ABS_ERROR && fraction < MAX_OUTLIER_FRACTION;
  return {
    ok,
    mean,
    fraction,
    reason: ok
      ? null
      : `mean ${mean.toFixed(2)} (limit ${MAX_MEAN_ABS_ERROR}), ` +
        `${(fraction * 100).toFixed(2)}% of channels off by >${OUTLIER_LEVEL} (limit ${MAX_OUTLIER_FRACTION * 100}%)`,
  };
}

/* ------------------------------------------------------------------ */
/* Deterministic source media                                          */
/* ------------------------------------------------------------------ */

const SOURCES = {
  'bars.mp4': [
    '-f', 'lavfi', '-i', 'testsrc2=duration=8:size=640x360:rate=30',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=8:sample_rate=48000',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-shortest',
  ],
  'gradient.mp4': [
    '-f', 'lavfi', '-i', 'gradients=duration=8:size=640x360:rate=30:c0=0x102030:c1=0xE5484D:speed=0.00001',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p',
  ],
};

/**
 * The real clip, available to any case as `sample.mp4`.
 *
 * Synthetic bars and gradients stay because they are DIAGNOSTIC — a blend
 * operand swap is obvious over colour bars and invisible over a night sky, and
 * a case that cannot be read when it fails is not worth recording. But a net
 * made only of synthetic frames never sees what real footage does to a
 * renderer: 1916 is not 1920, 24 fps is not 30, and a dark scene with fine
 * detail bands where a lavfi ramp does not.
 *
 * It is committed to the repo, so it is at least as deterministic as a
 * regenerated lavfi source — more so, since nothing re-encodes it.
 */
async function ensureSources(dir) {
  await mkdir(dir, { recursive: true });
  const paths = {};
  for (const [name, encodeArgs] of Object.entries(SOURCES)) {
    const path = join(dir, name);
    if (!existsSync(path)) {
      await execFileAsync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...encodeArgs, path]);
    }
    paths[name] = path;
  }
  const sample = sampleMediaPath();
  if (existsSync(sample)) paths['sample.mp4'] = sample;
  return paths;
}

/* ------------------------------------------------------------------ */

async function loadCases() {
  const dir = join(ROOT, 'cases');
  const files = (await readdir(dir)).filter((f) => f.endsWith('.mjs')).sort();
  const cases = [];
  for (const file of files) {
    const mod = await import(pathToFileURL(join(dir, file)).href);
    cases.push(mod.default ?? mod);
  }
  return onlyCase === null ? cases : cases.filter((c) => c.name === onlyCase);
}

async function runCase(testCase, sources) {
  const projectDir = join(WORK, testCase.name);
  await rm(projectDir, { recursive: true, force: true });
  await mkdir(projectDir, { recursive: true });
  const store = ProjectStore.create(testCase.name, testCase.settings);

  const media = {};
  for (const [key, file] of Object.entries(testCase.media ?? {})) {
    media[key] = await importMedia(store.doc, sources[file]);
  }

  // Cases are generators so a later batch can name ids the engine minted for
  // an earlier one — add_clip cannot reference a track that does not exist yet.
  const built = { media, ids: {} };
  for (const batch of testCase.build(built)) {
    const result = store.applyEdits(batch.ops, { description: batch.label });
    if (!result.ok) {
      throw new Error(`${testCase.name}: ${batch.label} rejected: ${JSON.stringify(result.issues)}`);
    }
    result.results.forEach((r, i) => {
      // A name is normally the first id an op created. Ops that mint a virtual
      // media item first (text, shape, nest) create several, so a name may
      // also be { key, index } — index -1 being "the clip itself".
      const name = batch.names?.[i];
      if (name === undefined) return;
      const key = typeof name === 'string' ? name : name.key;
      const at = typeof name === 'string' ? 0 : name.index;
      const id = at < 0 ? r.created.at(at) : r.created[at];
      if (id !== undefined) built.ids[key] = id;
    });
  }
  await store.save(join(projectDir, 'project.sangam'));

  const renderer = new FfmpegRenderer();
  const results = [];
  for (const at of testCase.frames) {
    // FrameRequest.at is a RationalTime. A plain number used to become NaN in
    // the filter graph — a black frame from an ffmpeg that never exited; it is
    // now a coded error (docs/engineering/rendering.md).
    const frame = await renderer.renderFrame(store.doc, { at: fromSeconds(at), width: 320, quality: 'full' });
    const label = `${testCase.name}@${String(at).replace('.', '_')}`;
    const actualPath = join(ACTUAL, `${label}.png`);
    await mkdir(ACTUAL, { recursive: true });
    await writeFile(actualPath, frame.png);

    const expectedPath = join(EXPECTED, `${label}.png`);
    if (update || !existsSync(expectedPath)) {
      await mkdir(dirname(expectedPath), { recursive: true });
      await writeFile(expectedPath, frame.png);
      results.push({ label, status: 'recorded' });
      continue;
    }
    const cmp = compare(await decodePng(expectedPath), await decodePng(actualPath));
    results.push({ label, status: cmp.ok ? 'pass' : 'FAIL', reason: cmp.reason, mean: cmp.mean });
  }
  return results;
}

const sources = await ensureSources(join(WORK, 'media'));
const cases = await loadCases();
if (cases.length === 0) {
  console.error(onlyCase === null ? 'no cases found' : `no case named "${onlyCase}"`);
  process.exit(1);
}

let failed = 0;
for (const testCase of cases) {
  for (const r of await runCase(testCase, sources)) {
    if (r.status === 'FAIL') {
      failed++;
      console.error(`✗ ${r.label} — ${r.reason}`);
    } else {
      const detail = r.mean !== undefined ? ` (mean ${r.mean.toFixed(2)})` : '';
      console.log(`${r.status === 'recorded' ? '·' : '✓'} ${r.label}${detail}`);
    }
  }
}

if (failed > 0) {
  console.error(`\n${failed} golden frame(s) changed. Open goldens/actual/ next to goldens/expected/`);
  console.error('before deciding whether this is a regression or an intended change.');
  process.exit(1);
}
console.log(`\n${update ? 'Recorded' : 'Matched'} ${cases.length} case(s).`);
