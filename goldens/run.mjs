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
// Re-encode the committed source clips. Changes every expected frame; see the
// SOURCE_ARGS note. Never run automatically.
const rebuildSourcesFlag = args.includes('--rebuild-sources');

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
/* Source media — COMMITTED, not regenerated                           */
/* ------------------------------------------------------------------ */

/**
 * THE SOURCE CLIPS ARE FILES IN THE REPO (`goldens/media/`). They are not
 * built on demand, and this is the single most important thing about the
 * golden suite's reliability.
 *
 * They used to be generated into a gitignored `.work/media/` on first run and
 * cached forever after. On the machine that recorded the expected frames that
 * is invisible and everything passes. Anywhere else — a fresh clone, a CI
 * runner, Windows — `ensureSources` re-encodes them with THAT machine's
 * ffmpeg and x264, and 25 of the frames come back different: means of 5 to 35
 * with up to 45% of channels off, which is not codec noise, it is a different
 * picture. The suite had therefore never passed anywhere but the container it
 * was written in, and nobody knew because CI ran only on `main` and pull
 * requests.
 *
 * The evidence was sitting in the failure list the whole time: the four
 * `real@*` cases matched to a mean of 0.00 on a completely different ffmpeg,
 * because they read a COMMITTED file (`assets/sample/mountain-road.mp4`) that
 * nothing re-encodes. The comment below already said as much about that clip.
 * It just had not been applied to the synthetic ones.
 *
 * `ARGS` records how each file was produced, so it can be rebuilt
 * deliberately — but rebuilding is a decision that re-records every frame, not
 * something the runner does behind your back.
 */
const SOURCE_ARGS = {
  'bars.mp4': [
    '-f', 'lavfi', '-i', 'testsrc2=duration=8:size=640x360:rate=30',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=8:sample_rate=48000',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-shortest',
  ],
  // x0/y0/x1/y1 AND seed are pinned. Their default is -1, which means
  // RANDOM: ffmpeg picks fresh gradient endpoints on every invocation, so
  // this one line rendered a different picture each run. Three runs of the
  // identical command on the identical ffmpeg produced three different MD5s.
  // That is what actually broke the golden suite everywhere but the machine
  // whose one random draw was cached — not an ffmpeg version difference.
  'gradient.mp4': [
    '-f', 'lavfi', '-i',
    'gradients=duration=8:size=640x360:rate=30:c0=0x102030:c1=0xE5484D:speed=0.00001' +
      ':x0=0:y0=0:x1=639:y1=359:seed=1',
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
const MEDIA_DIR = join(ROOT, 'media');

/**
 * Resolve the committed clips. Nothing is encoded here — a missing file is an
 * error that names `--rebuild-sources`, because silently producing one is
 * exactly the behaviour that made this suite unportable.
 */
async function ensureSources() {
  const paths = {};
  const missing = [];
  for (const name of Object.keys(SOURCE_ARGS)) {
    const path = join(MEDIA_DIR, name);
    if (existsSync(path)) paths[name] = path;
    else missing.push(name);
  }
  if (missing.length > 0) {
    throw new Error(
      `goldens/media/ is missing ${missing.join(', ')}. These clips are committed to the repo — ` +
        `a checkout should have them. Rebuilding them with a different ffmpeg CHANGES EVERY ` +
        `EXPECTED FRAME, so it is deliberate: node goldens/run.mjs --rebuild-sources --update, ` +
        `then look at goldens/expected/ before committing.`,
    );
  }
  const sample = sampleMediaPath();
  if (existsSync(sample)) paths['sample.mp4'] = sample;
  return paths;
}

/** Re-encode the committed clips. Only ever run by hand — see the note above. */
async function rebuildSources() {
  await mkdir(MEDIA_DIR, { recursive: true });
  for (const [name, encodeArgs] of Object.entries(SOURCE_ARGS)) {
    const path = join(MEDIA_DIR, name);
    await execFileAsync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...encodeArgs, path]);
    console.error(`rebuilt goldens/media/${name}`);
  }
  console.error(
    'Source clips rebuilt. Every expected frame is now stale — re-record with --update and LOOK at\n' +
      'the images before committing, or the net pins whatever the renderer happens to do today.',
  );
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

if (rebuildSourcesFlag) await rebuildSources();
const sources = await ensureSources();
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
