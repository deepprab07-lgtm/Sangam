// @vitest-environment node
/**
 * Packaging: the pieces of machinery an installer depends on
 * (docs/engineering/packaging.md).
 *
 *   - ffmpeg-runtime.ts — which ffmpeg the app will spawn, and whether that
 *     binary is one we are allowed to ship.
 *   - models.ts — where gigabytes of weights live, what is installed, and
 *     what deleting them actually deletes.
 *   - ai-worker-runtime.ts — where the Python worker is, which an installed
 *     app got WRONG (it looked inside the asar) until this was written.
 *
 * Both are tested against real directories and, where it matters, a real
 * executable: `classifyConfiguration` reading a string is not enough evidence
 * that a bundled build would be picked up, so the resolver tests build a
 * stand-in bundle on disk and make it run.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import {
  applyFfmpegRuntime,
  bundleSearchDirs,
  classifyConfiguration,
  inspectFfmpeg,
  resetFfmpegRuntime,
  resolveFfmpegRuntime,
} from '../src/host/ffmpeg-runtime.ts';
import { aiWorkerCandidates, applyAiWorkerRuntime } from '../src/host/ai-worker-runtime.ts';
import {
  installCommand,
  MODEL_REGISTRY,
  deleteModel,
  formatBytes,
  listModels,
  modelEnv,
  modelsRoot,
  applyModelEnv,
} from '../src/host/models.ts';

// The Electron shell's one packaging-critical decision, split into its own
// CJS module precisely so it is reachable from here (main.cjs exits when it
// is not run by Electron, so nothing defined inside it can be tested).
import { createRequire } from 'node:module';
const requireCjs = createRequire(import.meta.url);
const { pickHostFlavour, hostModuleUrl } = requireCjs('../electron/host-flavour.cjs') as {
  pickHostFlavour: (o: { builtDir: string; sourceDir: string; env?: NodeJS.ProcessEnv }) => 'built' | 'source';
  hostModuleUrl: (o: { builtDir: string; sourceDir: string }, f: 'built' | 'source', n: string) => string;
};

let work: string;

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), 'sangam-packaging-'));
  resetFfmpegRuntime();
});

afterEach(async () => {
  resetFfmpegRuntime();
  await rm(work, { recursive: true, force: true });
});

/**
 * The executable suffix the resolver builds filenames with. A bundle on
 * Windows is `ffmpeg.exe`, and a fixture writing a bare `ffmpeg` is testing
 * a filename that platform will never look for.
 */
const EXE = process.platform === 'win32' ? '.exe' : '';

/**
 * Can a stand-in binary actually be made to RUN here?
 *
 * On POSIX a shell script with a shebang is a perfectly good fake ffmpeg. On
 * Windows nothing cheap is: a text file named `.exe` has no PE header so
 * CreateProcess refuses it, `execFile` rejects `.cmd`/`.bat` outright since the
 * 2024 argument-injection fix, and a copy of `node.exe` exits on `-version`.
 *
 * So the two assertions that need the binary to PRINT its configuration are
 * POSIX-only. That is deliberately NOT a hole on the primary platform: every
 * claim those tests make that does not require execution is asserted
 * unconditionally (with `inspect: false`), the classification itself is pure
 * and covered by the `classifyConfiguration` cases above, and `inspectFfmpeg`
 * already has a "cannot run → unknown, never throws" case which is exactly
 * what Windows exercises here for real.
 */
const CAN_RUN_A_FAKE_BINARY = process.platform !== 'win32';

/**
 * A stand-in bundle: two files named the way the resolver looks for them, and
 * on POSIX shell scripts that answer `-version` with a chosen configuration
 * line. Enough to exercise resolution, classification and the PATH prepend
 * without a 100 MB download.
 */
async function makeBundle(dir: string, configuration: string, opts: { licenseText?: boolean } = {}): Promise<string> {
  await mkdir(dir, { recursive: true });
  const script = (name: string): string =>
    `#!/bin/sh\nif [ "$1" = "-version" ]; then\n  echo "ffmpeg version 9.9-test Copyright (c) the FFmpeg developers"\n  echo "configuration: ${configuration}"\n  exit 0\nfi\necho "${name} ran: $@"\n`;
  for (const name of ['ffmpeg', 'ffprobe']) {
    const path = join(dir, `${name}${EXE}`);
    await writeFile(path, script(name));
    await chmod(path, 0o755);
  }
  if (opts.licenseText !== false) {
    await writeFile(join(dir, 'COPYING.LGPLv2.1'), 'stand-in licence text');
  }
  return dir;
}

describe('the Electron shell picks a host flavour', () => {
  const dirs = (): { builtDir: string; sourceDir: string } => ({
    builtDir: join(work, 'dist', 'host'),
    sourceDir: join(work, 'src', 'host'),
  });

  const withBuilt = async (): Promise<void> => {
    await mkdir(join(work, 'dist', 'host'), { recursive: true });
    await writeFile(join(work, 'dist', 'host', 'handlers.js'), 'export const createHandlers = () => ({});\n');
  };

  it('prefers the built host when it exists', async () => {
    await withBuilt();
    expect(pickHostFlavour({ ...dirs(), env: {} })).toBe('built');
  });

  it('falls back to TypeScript source in a checkout with nothing built', () => {
    expect(pickHostFlavour({ ...dirs(), env: {} })).toBe('source');
  });

  it('SANGAM_HOST_FROM=built with nothing built is a hard error, not a silent fallback', () => {
    // Silently loading TS here would "work" in development and fail in the
    // installer — the worst possible place to discover it.
    expect(() => pickHostFlavour({ ...dirs(), env: { SANGAM_HOST_FROM: 'built' } })).toThrow(/build:host/);
  });

  it('SANGAM_HOST_FROM=source keeps source even when built output exists', async () => {
    await withBuilt();
    expect(pickHostFlavour({ ...dirs(), env: { SANGAM_HOST_FROM: 'source' } })).toBe('source');
  });

  it('rejects a value that is neither', () => {
    expect(() => pickHostFlavour({ ...dirs(), env: { SANGAM_HOST_FROM: 'dist' } })).toThrow(/must be "built" or "source"/);
  });

  it('resolves every host module from the SAME flavour', () => {
    // handlers from dist and dev-server from src would give the MCP live
    // proxy a different handler map than the window.
    for (const name of ['handlers', 'dev-server', 'ffmpeg-runtime', 'models']) {
      expect(hostModuleUrl(dirs(), 'built', name)).toContain(`/dist/host/${name}.js`);
      expect(hostModuleUrl(dirs(), 'source', name)).toContain(`/src/host/${name}.ts`);
    }
  });
});

describe('ffmpeg licence classification', () => {
  it('reads the flags that decide whether a build may be shipped', () => {
    expect(classifyConfiguration('--prefix=/usr --disable-gpl --enable-shared')).toBe('lgpl');
    expect(classifyConfiguration('--prefix=/usr --enable-gpl --enable-libx264')).toBe('gpl');
    expect(classifyConfiguration('--enable-gpl --enable-nonfree --enable-libfdk-aac')).toBe('nonfree');
    expect(classifyConfiguration(null)).toBe('unknown');
  });

  it('does not mistake --enable-version3 for GPL', () => {
    // version3 alone is LGPLv3 — rejecting it would throw away a perfectly
    // shippable build, which is a costlier mistake than it looks.
    expect(classifyConfiguration('--disable-gpl --enable-version3 --enable-libopus')).toBe('lgpl');
    expect(classifyConfiguration('--enable-gpl --enable-version3')).toBe('gpl');
  });

  it('does not match a flag that merely contains the word', () => {
    expect(classifyConfiguration('--enable-gpl-stub-thing --disable-gpl')).toBe('lgpl');
  });
});

describe('ffmpeg resolution', () => {
  it('prefers a bundle over PATH and reports it as bundled', async () => {
    // A real ffmpeg IS on this PATH, so "bundle wins" is a genuine contest.
    const dir = await makeBundle(join(work, 'bundle'), '--disable-gpl --disable-nonfree --enable-shared');
    const runtime = await resolveFfmpegRuntime({
      env: { SANGAM_FFMPEG_DIR: dir, PATH: process.env['PATH'] ?? '' },
      inspect: false,
    });
    expect(runtime.ffmpeg.source).toBe('bundle');
    expect(runtime.ffmpeg.path).toBe(join(dir, `ffmpeg${EXE}`));
    expect(runtime.ffprobe.path).toBe(join(dir, `ffprobe${EXE}`));
    expect(runtime.licenseTextPath).toBe(join(dir, 'COPYING.LGPLv2.1'));
    expect(runtime.present).toBe(true);
  });

  it.runIf(CAN_RUN_A_FAKE_BINARY)('reads the licence off the bundled binary itself [POSIX stand-in]', async () => {
    const dir = await makeBundle(join(work, 'lgpl'), '--disable-gpl --disable-nonfree --enable-shared');
    const runtime = await resolveFfmpegRuntime({ env: { SANGAM_FFMPEG_DIR: dir, PATH: '' } });
    expect(runtime.build.license).toBe('lgpl');
    expect(runtime.build.bundleable).toBe(true);
  });

  it('refuses to call a half-bundle a bundle', async () => {
    // ffmpeg present, ffprobe missing: falling back to PATH for ffprobe alone
    // would mean imports and renders came from two different ffmpeg builds.
    const dir = join(work, 'half');
    await mkdir(dir, { recursive: true });
    // Named the way the resolver looks, or this passes on Windows for the
    // wrong reason — "no ffmpeg.exe either" rather than "ffprobe is missing".
    await writeFile(join(dir, `ffmpeg${EXE}`), '#!/bin/sh\nexit 0\n');
    await chmod(join(dir, `ffmpeg${EXE}`), 0o755);
    const runtime = await resolveFfmpegRuntime({ env: { SANGAM_FFMPEG_DIR: dir, PATH: '' }, inspect: false });
    expect(runtime.bundleDir).toBeNull();
    expect(runtime.ffmpeg.source).not.toBe('bundle');
  });

  it.runIf(CAN_RUN_A_FAKE_BINARY)(
    'flags a GPL build as not shippable while still using it [POSIX stand-in]',
    async () => {
      const dir = await makeBundle(join(work, 'gpl'), '--enable-gpl --enable-libx264 --enable-libx265');
      const runtime = await resolveFfmpegRuntime({ env: { SANGAM_FFMPEG_DIR: dir, PATH: '' } });
      // A developer's GPL ffmpeg is fine to RUN — it is only bundling that is
      // forbidden, so this must not degrade into "ffmpeg missing".
      expect(runtime.present).toBe(true);
      expect(runtime.build.license).toBe('gpl');
      expect(runtime.build.bundleable).toBe(false);
      expect(runtime.summary).toContain('must not be bundled');
    },
  );

  it('a bundled binary that will not run is still resolved, and reported unknown', async () => {
    // The Windows half of the pair above, and a real state everywhere: a
    // corrupt or wrong-architecture bundle. Resolution must still succeed —
    // degrading to "ffmpeg missing" would hide the actual problem — while the
    // licence goes to 'unknown', which is not bundleable.
    const dir = await makeBundle(join(work, 'unrunnable'), '--disable-gpl');
    const runtime = await resolveFfmpegRuntime({ env: { SANGAM_FFMPEG_DIR: dir, PATH: '' } });
    expect(runtime.ffmpeg.source).toBe('bundle');
    expect(runtime.present).toBe(true);
    if (!CAN_RUN_A_FAKE_BINARY) {
      expect(runtime.build.license).toBe('unknown');
      expect(runtime.build.bundleable).toBe(false);
    }
  });

  it('reports a missing ffmpeg as a normal state with a reason, never a throw', async () => {
    const runtime = await resolveFfmpegRuntime({ env: { PATH: join(work, 'nothing-here') } });
    expect(runtime.present).toBe(false);
    expect(runtime.ffmpeg.source).toBe('missing');
    expect(runtime.ffmpeg.reason).toContain('no ffmpeg on PATH');
    expect(runtime.summary).toContain('Rendering, import and export will fail');
  });

  it('SANGAM_FFMPEG wins, and finds ffprobe beside it', async () => {
    const dir = await makeBundle(join(work, 'env'), '--disable-gpl');
    const runtime = await resolveFfmpegRuntime({
      env: { SANGAM_FFMPEG: join(dir, `ffmpeg${EXE}`), PATH: '' },
      inspect: false,
    });
    expect(runtime.ffmpeg.source).toBe('env');
    expect(runtime.ffprobe.path).toBe(join(dir, `ffprobe${EXE}`));
  });

  it('names every documented bundle location it will search', () => {
    // resolve(), not the literal: bundleSearchDirs absolutises the override so
    // the caller always gets a comparable path. On Windows `/opt/x` is a path
    // on the current drive, so `C:\opt\x` is the correct answer, not a bug.
    const dirs = bundleSearchDirs({ SANGAM_FFMPEG_DIR: '/opt/x' });
    expect(dirs[0]).toBe(resolve('/opt/x'));
    expect(dirs.some((d) => d.endsWith(join('vendor', 'ffmpeg')))).toBe(true);
  });

  it('inspecting a binary that cannot run answers unknown rather than throwing', async () => {
    const info = await inspectFfmpeg(join(work, 'not-a-binary'));
    expect(info.version).toBeNull();
    expect(info.license).toBe('unknown');
    expect(info.bundleable).toBe(false);
  });

  it('applying a bundle prepends it to PATH so bare `ffprobe` spawns resolve to it', async () => {
    // This is the mechanism that reaches engine/src/probe.ts and
    // mcp/src/ffmpeg.ts, which spawn the bare names.
    const dir = await makeBundle(join(work, 'apply'), '--disable-gpl');
    const env: NodeJS.ProcessEnv = { SANGAM_FFMPEG_DIR: dir, PATH: '/usr/bin' };
    await applyFfmpegRuntime({ env, inspect: false });
    expect((env['PATH'] ?? '').split(delimiter)[0]).toBe(dir);
    expect(env['SANGAM_FFMPEG']).toBe(join(dir, `ffmpeg${EXE}`));
    expect(env['SANGAM_FFPROBE']).toBe(join(dir, `ffprobe${EXE}`));
  });

  it('applying twice does not stack the directory onto PATH', async () => {
    const dir = await makeBundle(join(work, 'twice'), '--disable-gpl');
    const env: NodeJS.ProcessEnv = { SANGAM_FFMPEG_DIR: dir, PATH: '/usr/bin' };
    await applyFfmpegRuntime({ env, inspect: false });
    const once = env['PATH'];
    await applyFfmpegRuntime({ env, inspect: false });
    expect(env['PATH']).toBe(once);
  });
});

describe('model storage', () => {
  it('puts weights outside the application directory', () => {
    const root = modelsRoot({ SANGAM_MODELS_DIR: join(work, 'models') });
    expect(root).toBe(join(work, 'models'));
    // Without an override it is a per-user data directory, never next to the
    // app: an update replaces the app folder and must not take 5 GB with it.
    const defaultRoot = modelsRoot({ HOME: '/home/someone', XDG_DATA_HOME: '/home/someone/.local/share' });
    expect(defaultRoot.includes('node_modules')).toBe(false);
    expect(defaultRoot.length).toBeGreaterThan(0);
  });

  it('only sets cache variables a library we use actually reads', () => {
    const env = modelEnv('/models');
    expect(Object.keys(env).sort()).toEqual(['HF_HOME', 'HF_HUB_CACHE', 'TORCH_HOME', 'U2NET_HOME']);
  });

  it('an empty root is the first-run state, not an error', async () => {
    const root = join(work, 'empty-models');
    await mkdir(root, { recursive: true });
    const report = await listModels({ SANGAM_MODELS_DIR: root });
    expect(report.empty).toBe(true);
    expect(report.totalBytesOnDisk).toBe(0);
    expect(report.note).toContain('mock backend');
    expect(report.models.every((m) => !m.installed)).toBe(true);
  });

  it('a root that does not exist at all still answers', async () => {
    const report = await listModels({ SANGAM_MODELS_DIR: join(work, 'never-created') });
    expect(report.empty).toBe(true);
    expect(report.models.length).toBe(MODEL_REGISTRY.length);
  });

  it('counts real bytes on disk and never double-counts a shared cache', async () => {
    const root = join(work, 'models');
    await mkdir(join(root, 'rembg'), { recursive: true });
    await writeFile(join(root, 'rembg', 'birefnet.onnx'), Buffer.alloc(2048));
    const report = await listModels({ SANGAM_MODELS_DIR: root });
    const birefnet = report.models.find((m) => m.id === 'matte-birefnet');
    const u2netp = report.models.find((m) => m.id === 'matte-u2netp');
    expect(birefnet?.bytesOnDisk).toBe(2048);
    expect(u2netp?.bytesOnDisk).toBe(2048);
    // Both entries live in one directory; the total counts it once.
    expect(report.totalBytesOnDisk).toBe(2048);
    expect(birefnet?.sharesStorageWith).toContain('matte-u2netp');
  });

  it('every registry entry states a size honestly — a number with a source, or words', () => {
    for (const model of MODEL_REGISTRY) {
      expect(model.sizeLabel.length).toBeGreaterThan(10);
      if (model.approxBytes === null) {
        // No number means the label must say so rather than imply small.
        expect(model.sizeSource).toBe('');
      } else {
        expect(model.sizeSource.length).toBeGreaterThan(0);
      }
    }
  });

  it('deletes a model and reports the bytes it actually freed', async () => {
    const root = join(work, 'models2');
    await mkdir(join(root, 'rembg'), { recursive: true });
    await writeFile(join(root, 'rembg', 'w.onnx'), Buffer.alloc(4096));
    const result = await deleteModel('matte-birefnet', { SANGAM_MODELS_DIR: root });
    expect(result.freedBytes).toBe(4096);
    expect(result.removed).toEqual([join(root, 'rembg')]);
    const after = await listModels({ SANGAM_MODELS_DIR: root });
    expect(after.totalBytesOnDisk).toBe(0);
  });

  it('deleting something that is not there is quiet, not an error', async () => {
    const root = join(work, 'models3');
    await mkdir(root, { recursive: true });
    const result = await deleteModel('matte-birefnet', { SANGAM_MODELS_DIR: root });
    expect(result.removed).toEqual([]);
    expect(result.freedBytes).toBe(0);
  });

  it('an unknown id names the ones that exist', async () => {
    await expect(deleteModel('nope', { SANGAM_MODELS_DIR: work })).rejects.toThrow(/unknown model "nope"/);
  });

  it('leaves a cache variable the user already set alone', async () => {
    const root = join(work, 'models4');
    const env: NodeJS.ProcessEnv = { SANGAM_MODELS_DIR: root, HF_HOME: '/big/drive/hf' };
    const applied = await applyModelEnv(env);
    expect(applied.kept).toContain('HF_HOME');
    expect(env['HF_HOME']).toBe('/big/drive/hf');
    expect(env['U2NET_HOME']).toBe(join(root, 'rembg'));
  });

  it('formats sizes without pretending to know an unknown one', () => {
    expect(formatBytes(null)).toBe('unknown');
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(900 * 1024 * 1024)).toBe('900 MB');
    expect(formatBytes(3 * 1024 * 1024 * 1024)).toBe('3.0 GB');
  });
});

/**
 * Where `python -m sangam_ai.<module>` is imported from.
 *
 * The bug these pin, from a real Windows install: the worker path was computed
 * by walking up from the module's own URL, which lands inside
 * `resources/app.asar/node_modules/@sangam/ai-worker/src` once packed — a
 * directory that cannot exist and that Python could not read if it did.
 */
describe('ai-worker resolution', () => {
  it('leaves a variable the user set alone', async () => {
    const env: NodeJS.ProcessEnv = { SANGAM_AI_WORKER: '/home/p/venv/lib/site-packages' };
    const applied = await applyAiWorkerRuntime(env);
    expect(applied.source).toBe('env');
    expect(applied.dir).toBe('/home/p/venv/lib/site-packages');
  });

  it('picks a directory that really holds the package', async () => {
    const dir = join(work, 'resources', 'ai-worker', 'src');
    await mkdir(join(dir, 'sangam_ai'), { recursive: true });
    await writeFile(join(dir, 'sangam_ai', '__init__.py'), '');
    const env: NodeJS.ProcessEnv = {};
    // Stand in for what Electron sets; the resolver must look under it.
    const proc = process as NodeJS.Process & { resourcesPath?: string };
    const before = proc.resourcesPath;
    proc.resourcesPath = join(work, 'resources');
    try {
      expect(aiWorkerCandidates()[0]).toBe(dir);
      const applied = await applyAiWorkerRuntime(env);
      expect(applied.source).toBe('resources');
      expect(applied.dir).toBe(dir);
      // Published, because the Python child process is another process and an
      // environment variable is the only channel it shares with this one.
      expect(env['SANGAM_AI_WORKER']).toBe(dir);
    } finally {
      if (before === undefined) delete proc.resourcesPath;
      else proc.resourcesPath = before;
    }
  });

  it('rejects an EMPTY worker directory rather than reporting success', async () => {
    // A partial copy leaves the directory and none of the package. Accepting
    // it would move the failure from boot, where it is one printed line, to
    // the first transcription, where it is a job error.
    const dir = join(work, 'empty', 'ai-worker', 'src');
    await mkdir(dir, { recursive: true });
    const proc = process as NodeJS.Process & { resourcesPath?: string };
    const before = proc.resourcesPath;
    proc.resourcesPath = join(work, 'empty');
    try {
      const env: NodeJS.ProcessEnv = {};
      const applied = await applyAiWorkerRuntime(env);
      expect(applied.dir).not.toBe(dir);
      expect(env['SANGAM_AI_WORKER']).not.toBe(dir);
    } finally {
      if (before === undefined) delete proc.resourcesPath;
      else proc.resourcesPath = before;
    }
  });

  it('finds the repo checkout when there is no bundle, and says where it looked', async () => {
    const proc = process as NodeJS.Process & { resourcesPath?: string };
    const before = proc.resourcesPath;
    delete proc.resourcesPath;
    try {
      const env: NodeJS.ProcessEnv = {};
      const applied = await applyAiWorkerRuntime(env);
      // This IS a checkout, so the repo candidate must answer.
      expect(applied.source).toBe('repo');
      expect(applied.dir?.endsWith(join('ai-worker', 'src'))).toBe(true);
      expect(applied.summary).toContain('ai-worker');
    } finally {
      if (before !== undefined) proc.resourcesPath = before;
    }
  });
});

/**
 * The instruction for turning a mock backend into a real model.
 *
 * It used to read `pip install "sangam-ai-worker[asr]"` — a package that is
 * not on PyPI, so the app's only advice for enabling real Hinglish ASR was a
 * command that fails for everyone who tries it.
 */
describe('installCommand', () => {
  it('names the directory that was actually resolved, where pyproject.toml is', () => {
    // SANGAM_AI_WORKER points at the SOURCE root; pip wants its parent.
    //
    // The expectation is composed with the same path arithmetic the product
    // uses rather than written out, because the separator and drive letter are
    // the platform's business — the claim under test is "the PARENT directory,
    // with the extra appended", and that is what this now asserts.
    const src = '/opt/Sangam/resources/ai-worker/src';
    const line = installCommand('asr', { SANGAM_AI_WORKER: src });
    expect(line).toBe(`pip install "${resolve(src, '..')}[asr]"`);
  });

  it('says so rather than inventing a path when nothing resolved', () => {
    const line = installCommand('tts', {});
    expect(line).toContain('<the ai-worker directory>');
    expect(line).toContain('[tts]');
  });

  it('every registry entry carries a real extra, and listing composes the line', async () => {
    // The static field is the EXTRA now; a leftover full command would compose
    // into `pip install "<dir>[pip install ...]"`.
    for (const entry of MODEL_REGISTRY) {
      expect(entry.requires).toMatch(/^[a-z]+$/);
    }
    const src = '/opt/Sangam/resources/ai-worker/src';
    const report = await listModels({
      SANGAM_MODELS_DIR: work,
      SANGAM_AI_WORKER: src,
    });
    for (const model of report.models) {
      expect(model.requires).toContain(`pip install "${resolve(src, '..')}[`);
    }
  });
});
