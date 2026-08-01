/**
 * Where ffmpeg comes from in a shipped app (docs/engineering/packaging.md,
 * blocker 2).
 *
 * Every render path in the engine spawns `ffmpeg`/`ffprobe`. In development
 * those come off PATH; an installed app cannot assume either exists, so the
 * host resolves them at boot and tells the rest of the process what it found.
 *
 * HOW THE REST OF THE PROCESS FINDS OUT — deliberately two mechanisms, and
 * the second is the load-bearing one:
 *
 *   1. `SANGAM_FFMPEG` / `SANGAM_FFPROBE` are set to absolute paths.
 *      engine/src/render/ffmpeg.ts already reads SANGAM_FFMPEG at call time.
 *   2. The directory holding the resolved binaries is PREPENDED to PATH.
 *      Several call sites still spawn the bare names — engine/src/probe.ts
 *      ('ffprobe'), mcp/src/ffmpeg.ts ('ffmpeg'), the ai-worker's Python
 *      modules — and those files belong to other packages. Prepending the
 *      directory makes all of them resolve to the bundled build without a
 *      single edit outside this file, and it is also what makes the Python
 *      sidecar (which we launch as a child process) agree with us.
 *
 * Mechanism 2 alone would be enough; mechanism 1 exists because an explicit
 * path is unambiguous when two ffmpeg builds are installed. They are always
 * set together, from one resolution, so they cannot disagree.
 *
 * LICENCE (Doc 02 §7, non-negotiable): the bundled build is LGPL and
 * dynamically linked. `--enable-gpl` pulls in x264/x265 and relicenses the
 * whole binary; `--enable-nonfree` makes it undistributable outright. Neither
 * may ship. `inspectFfmpeg` reads the `configuration:` line ffmpeg prints and
 * classifies the build, so this is checked against the actual binary rather
 * than trusted from a build recipe. A GPL ffmpeg on the developer's PATH is
 * fine and normal — it is only being BUNDLED that is forbidden, so the
 * classification is a hard failure in the bundle checker
 * (scripts/check-ffmpeg-bundle.mjs) and a plain reported fact at runtime.
 *
 * MISSING IS A NORMAL STATE. No function here throws because ffmpeg is
 * absent. `resolveFfmpegRuntime()` returns source:'missing' with a reason,
 * get_export_capabilities reports every encoder false plus that reason, and
 * the UI can say "the good encoder is not installed" instead of showing a
 * crash. Doc 01's HandBrake pattern (x264/x265 as an optional user-fetched
 * download) only works if absence is ordinary.
 */

import { execFile } from 'node:child_process';
import { access, constants, readdir } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const EXE = process.platform === 'win32' ? '.exe' : '';

/** How a binary was found. Order here is the order they are tried. */
export type BinarySource = 'env' | 'bundle' | 'path' | 'missing';

export interface BinaryResolution {
  /** Absolute path when found; the bare command name when it came off PATH. */
  path: string | null;
  source: BinarySource;
  /** Why, when source is 'missing' — always a sentence a user can act on. */
  reason?: string;
}

/** What `ffmpeg -version` says about itself. */
export interface FfmpegBuildInfo {
  /** e.g. "6.1.1-3ubuntu5", or null when the binary could not be run. */
  version: string | null;
  /**
   * 'lgpl'     — shippable (Doc 02 §7).
   * 'gpl'      — usable in development, MUST NOT be bundled.
   * 'nonfree'  — undistributable, must not be bundled.
   * 'unknown'  — no configuration line; treat as not shippable.
   */
  license: 'lgpl' | 'gpl' | 'nonfree' | 'unknown';
  /** True only for 'lgpl'. The one bit the bundle checker gates on. */
  bundleable: boolean;
  /** The raw `configuration:` line, so a human can check our reading of it. */
  configuration: string | null;
}

export interface FfmpegRuntime {
  ffmpeg: BinaryResolution;
  ffprobe: BinaryResolution;
  /** Directory prepended to PATH, when the binaries came from a bundle. */
  bundleDir: string | null;
  build: FfmpegBuildInfo;
  /** Path to the bundled licence text, or null. */
  licenseTextPath: string | null;
  /** Present means renders can run at all. */
  present: boolean;
  /** One line for a log or a status row. */
  summary: string;
}

/**
 * Directories searched for a bundled build, in order. All are DOCUMENTED
 * places an installer may write to; the resolver never guesses.
 *
 *   $SANGAM_FFMPEG_DIR              explicit override, wins over everything
 *   $resourcesPath/ffmpeg           Electron packaged app (extraResources)
 *   <app>/vendor/ffmpeg             repo checkout / portable unpacked build
 *
 * `process.resourcesPath` only exists under Electron; reading it off the
 * process object keeps this file free of any electron import, which is what
 * lets the HTTP dev host use exactly the same resolution.
 */
export function bundleSearchDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const dirs: string[] = [];
  const explicit = env['SANGAM_FFMPEG_DIR'];
  if (explicit) dirs.push(resolve(explicit));
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) dirs.push(join(resourcesPath, 'ffmpeg'));
  // src/host/ffmpeg-runtime.ts → apps/desktop, and dist/host/… → apps/desktop
  // too, so one relative walk covers both the source and the built host.
  dirs.push(resolve(fileURLToPath(new URL('../..', import.meta.url)), 'vendor', 'ffmpeg'));
  return dirs;
}

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** First directory in `dirs` holding BOTH binaries — never a split bundle. */
async function findBundleDir(dirs: string[]): Promise<string | null> {
  for (const dir of dirs) {
    const ffmpeg = join(dir, `ffmpeg${EXE}`);
    const ffprobe = join(dir, `ffprobe${EXE}`);
    if ((await isExecutable(ffmpeg)) && (await isExecutable(ffprobe))) return dir;
  }
  return null;
}

/**
 * Whether a bare command name runs at all (PATH lookup, cheap).
 *
 * `env` is passed to the child deliberately: the lookup has to use the PATH
 * we were asked about, not the one this process happens to have. Without it a
 * caller probing a sandbox env would silently get an answer about the real
 * machine — which is exactly the bug the "missing ffmpeg" test caught.
 */
async function runsOnPath(command: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    await execFileAsync(command, ['-version'], { maxBuffer: 1024 * 1024, env });
    return true;
  } catch {
    return false;
  }
}

/**
 * Classify a build from its own `-version` output. Parsing ffmpeg's stdout is
 * the only way to know what a binary someone else built actually is; a build
 * recipe in a README proves nothing about the file on disk.
 */
export function classifyConfiguration(configuration: string | null): FfmpegBuildInfo['license'] {
  if (configuration === null) return 'unknown';
  // Word-boundary matches: --enable-gpl must not be found inside
  // --enable-gpl-something-else, and --disable-gpl must not read as enabled.
  const has = (flag: string): boolean => new RegExp(`(^|\\s)--${flag}(\\s|$)`).test(configuration);
  if (has('enable-nonfree')) return 'nonfree';
  // `--enable-gpl` is the one that relicenses the binary. `--enable-version3`
  // on its own means LGPLv3, NOT GPL — it is only GPLv3 in combination with
  // --enable-gpl, which the line above already catches. Getting that wrong
  // would reject a perfectly shippable build.
  if (has('enable-gpl')) return 'gpl';
  return 'lgpl';
}

export async function inspectFfmpeg(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<FfmpegBuildInfo> {
  let stdout = '';
  try {
    const out = await execFileAsync(command, ['-version'], { maxBuffer: 4 * 1024 * 1024, env });
    stdout = out.stdout || out.stderr || '';
  } catch {
    return { version: null, license: 'unknown', bundleable: false, configuration: null };
  }
  const versionLine = stdout.split('\n').find((line) => line.startsWith('ffmpeg version'));
  const version = versionLine ? (versionLine.split(/\s+/)[2] ?? null) : null;
  const configLine = stdout.split('\n').find((line) => line.trimStart().startsWith('configuration:'));
  const configuration = configLine ? configLine.trim().slice('configuration:'.length).trim() : null;
  const license = classifyConfiguration(configuration);
  return { version, license, bundleable: license === 'lgpl', configuration };
}

/** Licence text shipped beside the binaries, if any (COPYING*, LICENSE*). */
async function findLicenseText(dir: string | null): Promise<string | null> {
  if (dir === null) return null;
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return null;
  }
  const match = entries
    .filter((name) => /^(COPYING|LICEN[CS]E)/i.test(name))
    .sort()[0];
  return match ? join(dir, match) : null;
}

export interface ResolveOptions {
  env?: NodeJS.ProcessEnv;
  /** Skip running the binary (tests that only care about resolution order). */
  inspect?: boolean;
  /** Ignore the applied-at-boot result and resolve again from scratch. */
  force?: boolean;
}

/**
 * What applyFfmpegRuntime() decided at boot. Later callers get this verbatim
 * rather than re-resolving: re-resolving would read back the SANGAM_FFMPEG we
 * ourselves set and report source:'env', losing the fact that the binary is
 * BUNDLED — a status row that says "from PATH" about a bundled build is a
 * small lie, and it would also re-run `ffmpeg -version` on every call.
 */
let appliedRuntime: FfmpegRuntime | null = null;

/** Tests only: forget the boot resolution. */
export function resetFfmpegRuntime(): void {
  appliedRuntime = null;
}

/**
 * Resolve ffmpeg + ffprobe without changing anything. Pure enough to test:
 * everything it reads comes from `env`, the filesystem, and the binaries.
 */
export async function resolveFfmpegRuntime(options: ResolveOptions = {}): Promise<FfmpegRuntime> {
  if (appliedRuntime !== null && options.force !== true && options.env === undefined) {
    return appliedRuntime;
  }
  const env = options.env ?? process.env;
  const envFfmpeg = env['SANGAM_FFMPEG'];
  const envFfprobe = env['SANGAM_FFPROBE'];

  let ffmpeg: BinaryResolution;
  let ffprobe: BinaryResolution;
  let bundleDir: string | null = null;

  // 1. An explicit path wins. It is set by a human (or by us, on a second
  //    call after applyFfmpegRuntime) and must never be second-guessed.
  if (envFfmpeg !== undefined && envFfmpeg !== '') {
    ffmpeg = { path: envFfmpeg, source: 'env' };
    ffprobe =
      envFfprobe !== undefined && envFfprobe !== ''
        ? { path: envFfprobe, source: 'env' }
        : // ffprobe almost always sits beside ffmpeg; falling back to PATH
          // when it does not keeps a half-configured machine working.
          await (async (): Promise<BinaryResolution> => {
            if (isAbsolute(envFfmpeg)) {
              const sibling = join(dirname(envFfmpeg), `ffprobe${EXE}`);
              if (await isExecutable(sibling)) return { path: sibling, source: 'env' };
            }
            return (await runsOnPath('ffprobe', env))
              ? { path: 'ffprobe', source: 'path' }
              : { path: null, source: 'missing', reason: 'SANGAM_FFMPEG is set but no ffprobe was found beside it or on PATH' };
          })();
  } else {
    // 2. A bundle, then 3. PATH.
    bundleDir = await findBundleDir(bundleSearchDirs(env));
    if (bundleDir !== null) {
      ffmpeg = { path: join(bundleDir, `ffmpeg${EXE}`), source: 'bundle' };
      ffprobe = { path: join(bundleDir, `ffprobe${EXE}`), source: 'bundle' };
    } else {
      const [hasFfmpeg, hasFfprobe] = await Promise.all([runsOnPath('ffmpeg', env), runsOnPath('ffprobe', env)]);
      const searched = bundleSearchDirs(env).join(', ');
      ffmpeg = hasFfmpeg
        ? { path: 'ffmpeg', source: 'path' }
        : { path: null, source: 'missing', reason: `no ffmpeg on PATH and no bundled build in: ${searched}` };
      ffprobe = hasFfprobe
        ? { path: 'ffprobe', source: 'path' }
        : { path: null, source: 'missing', reason: `no ffprobe on PATH and no bundled build in: ${searched}` };
    }
  }

  const build =
    options.inspect === false || ffmpeg.path === null
      ? { version: null, license: 'unknown' as const, bundleable: false, configuration: null }
      : await inspectFfmpeg(ffmpeg.path, env);

  const licenseTextPath = await findLicenseText(bundleDir);
  const present = ffmpeg.path !== null && ffprobe.path !== null;

  return {
    ffmpeg,
    ffprobe,
    bundleDir,
    build,
    licenseTextPath,
    present,
    summary: summarize({ ffmpeg, ffprobe, bundleDir, build, licenseTextPath, present }),
  };
}

function summarize(r: Omit<FfmpegRuntime, 'summary'>): string {
  if (!r.present) {
    const reason = r.ffmpeg.reason ?? r.ffprobe.reason ?? 'not found';
    return `ffmpeg is not available — ${reason}. Rendering, import and export will fail until it is installed or bundled.`;
  }
  const where =
    r.ffmpeg.source === 'bundle'
      ? `bundled (${r.bundleDir})`
      : r.ffmpeg.source === 'env'
        ? `SANGAM_FFMPEG (${r.ffmpeg.path})`
        : 'PATH';
  const version = r.build.version ?? 'unknown version';
  const licence =
    r.build.license === 'lgpl'
      ? 'LGPL'
      : r.build.license === 'gpl'
        ? 'GPL — fine for development, must not be bundled'
        : r.build.license === 'nonfree'
          ? 'NONFREE — must not be bundled or distributed'
          : 'licence unknown';
  return `ffmpeg ${version} from ${where}, ${licence}`;
}

/**
 * Resolve, then make the whole process (and the Python sidecar it spawns)
 * use what was resolved. Called once at boot by both shells.
 *
 * Idempotent: a second call re-resolves through the env vars the first one
 * set and re-prepends a directory already at the head of PATH, which is a
 * no-op. Returns the same report `resolveFfmpegRuntime` returns.
 */
export async function applyFfmpegRuntime(options: ResolveOptions = {}): Promise<FfmpegRuntime> {
  const env = options.env ?? process.env;
  const runtime = await resolveFfmpegRuntime({ ...options, force: true });
  if (runtime.ffmpeg.path !== null && isAbsolute(runtime.ffmpeg.path)) {
    env['SANGAM_FFMPEG'] = runtime.ffmpeg.path;
  }
  if (runtime.ffprobe.path !== null && isAbsolute(runtime.ffprobe.path)) {
    env['SANGAM_FFPROBE'] = runtime.ffprobe.path;
  }
  if (runtime.bundleDir !== null) {
    const current = env['PATH'] ?? '';
    const head = current.split(delimiter)[0];
    if (head !== runtime.bundleDir) {
      env['PATH'] = current ? `${runtime.bundleDir}${delimiter}${current}` : runtime.bundleDir;
    }
  }
  if (options.env === undefined) appliedRuntime = runtime;
  return runtime;
}
