/**
 * Model storage: where gigabytes of weights live, what is installed, and how
 * to get rid of them (docs/engineering/packaging.md, blocker 3).
 *
 * WHY THIS IS NOT A DOWNLOADER. Every model this app uses is fetched by the
 * library that consumes it — faster-whisper and Kokoro through
 * huggingface_hub, rembg through its own pooch-style fetcher, torch through
 * TORCH_HOME. Writing a second downloader would mean either fighting those
 * caches or duplicating them, and a duplicate cache is how a user ends up
 * with two copies of a 3 GB model and no idea which one is live.
 *
 * So this module owns the two things the libraries do NOT do:
 *
 *   1. WHERE. It picks one root, outside the application directory, and
 *      points every library's cache env var inside it. That is what makes
 *      weights survive an app update (an installer replaces the app folder;
 *      it must not take 5 GB of downloads with it) and what makes deletion
 *      possible at all — you cannot offer "remove this model" when the bytes
 *      are scattered across four library-specific home directories.
 *   2. ACCOUNTING. What is present, how many real bytes it occupies (walked,
 *      not guessed), what it is for, its licence, and — before anything is
 *      downloaded — how big it is going to be.
 *
 * THE HONESTY RULE, applied to sizes. `approxBytes` is null wherever this
 * repo does not actually know the number, and `sizeLabel` then says so in
 * words instead of rendering a confident "0 B" or a spinner. A download that
 * says "several GB, exact size unknown until the model repo is queried" is
 * honest; a progress bar that implies something small is not. Where a size IS
 * known it carries `sizeSource` naming where the number came from, so the
 * next person can check it rather than trust it.
 *
 * FIRST RUN WORKS WITH NONE OF THIS. Every ai-worker module has a mock
 * backend and reports which one it used; the app is fully usable — import,
 * timeline, colour, export — with an empty models root. Nothing here is
 * allowed to become a precondition for opening the app.
 */

import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';

/** A weights payload the app can use, and everything a user needs to judge it. */
export interface ModelEntry {
  id: string;
  name: string;
  /** What it is for, in the app's own vocabulary. */
  purpose: string;
  /** SPDX-ish licence string. Screened per Doc 02 §7 — nothing GPL/NC here. */
  license: string;
  provider: string;
  /**
   * The `pip install` line that has to be run before the weights matter.
   *
   * Composed at LISTING time from the extra name and the ai-worker directory
   * that was actually resolved (`installCommand` below), not written out here.
   * The static strings used to read `pip install "sangam-ai-worker[asr]"` —
   * a package name that is not on PyPI, so the one instruction the app gives
   * for turning a mock into a real model could not be followed by anybody.
   */
  requires: string;
  /**
   * Download size in bytes, or null when this repo genuinely does not know.
   * Never a guess dressed as a measurement.
   */
  approxBytes: number | null;
  /** Where the number came from. Empty when approxBytes is null. */
  sizeSource: string;
  /** Human sentence shown before a download starts, in every case. */
  sizeLabel: string;
  /**
   * Directories under the models root this entry occupies, relative paths.
   * Deleting the entry removes exactly these.
   */
  paths: string[];
  /** Extra note worth reading before downloading. */
  note?: string;
}

const GB = 1024 * 1024 * 1024;
const MB = 1024 * 1024;

/**
 * The registry. Sizes and licences come from this repo's own notes — the
 * backend module or README that already states them — and `sizeSource` names
 * which, so a wrong number is traceable to a wrong note rather than to an
 * invention here.
 */
export const MODEL_REGISTRY: readonly ModelEntry[] = [
  {
    id: 'asr-hinglish',
    name: 'Whisper-Hindi2Hinglish-Apex',
    purpose: 'Hinglish subtitles — Hindi speech to romanized Hinglish with word timestamps (Doc 01 §4.1, the wedge)',
    license: 'Apache-2.0',
    provider: 'Oriserve',
    requires: 'asr',
    approxBytes: null,
    sizeSource: '',
    sizeLabel:
      'several GB — the exact size is not known until the model repo is queried, and the CTranslate2 ' +
      'conversion faster-whisper needs changes it again. Expect a multi-GB download on a fast connection.',
    paths: [join('hf', 'hub')],
    note:
      'faster-whisper loads CTranslate2-format weights; the Oriserve repo ships transformers format. ' +
      'Point SANGAM_ASR_MODEL at a converted directory if the load fails (CLAUDE.md Phase-0 caveat).',
  },
  {
    id: 'matte-birefnet',
    name: 'BiRefNet general (via rembg)',
    purpose: 'Background removal / no-green-screen matte (Doc 01 §4.6)',
    license: 'MIT',
    provider: 'rembg + BiRefNet',
    requires: 'background',
    approxBytes: 900 * MB,
    sizeSource: 'ai-worker/src/sangam_ai/backends/rembg_bg.py ("~900 MB")',
    sizeLabel: '~900 MB — highest edge quality, slow.',
    paths: [join('rembg')],
  },
  {
    id: 'matte-u2netp',
    name: 'u2netp (via rembg)',
    purpose: 'Faster, softer background matte — the "fast" quality setting',
    license: 'Apache-2.0',
    provider: 'rembg',
    requires: 'background',
    approxBytes: 4 * MB,
    sizeSource: 'ai-worker/src/sangam_ai/backends/rembg_bg.py ("~4 MB")',
    sizeLabel: '~4 MB — several times faster than BiRefNet, softer edges.',
    paths: [join('rembg')],
  },
  {
    id: 'tts-kokoro',
    name: 'Kokoro',
    purpose: 'Local text-to-speech for tts_voiceover (Doc 01 §6)',
    license: 'Apache-2.0',
    provider: 'hexgrad',
    requires: 'tts',
    approxBytes: null,
    sizeSource: '',
    sizeLabel:
      'a few hundred MB — 82M parameters plus voice packs; the exact download is not recorded here. ' +
      'Small enough to run on CPU at roughly real time.',
    paths: [join('hf', 'hub')],
  },
  {
    id: 'interp-rife',
    name: 'Practical-RIFE',
    purpose: 'Smooth 60/90 fps and slow motion (Doc 01 §4.2)',
    license: 'MIT',
    provider: 'Practical-RIFE',
    requires: 'rife',
    approxBytes: null,
    sizeSource: '',
    sizeLabel: 'not downloadable yet — the GPU inference path is not wired (Phase 2).',
    paths: [join('torch')],
    note: 'backends/rife.py raises BackendUnavailable even when the package is installed. The ffmpeg minterpolate path is what runs today.',
  },
  {
    id: 'upscale-realesrgan',
    name: 'Real-ESRGAN',
    purpose: 'Upscale and detail recovery (Doc 01 §4.2)',
    license: 'BSD-3-Clause',
    provider: 'Real-ESRGAN',
    requires: 'realesrgan',
    approxBytes: null,
    sizeSource: '',
    sizeLabel: 'not downloadable yet — the GPU inference path is not wired (Phase 2).',
    paths: [join('torch')],
    note: 'backends/realesrgan.py raises BackendUnavailable even when the package is installed. The ffmpeg lanczos+unsharp path is what runs today.',
  },
];

/**
 * The models root. Deliberately OUTSIDE the application directory: an update
 * replaces the app, and must not take a user's 5 GB of downloads with it.
 *
 *   $SANGAM_MODELS_DIR             explicit override (CI, a second drive)
 *   Windows  %LOCALAPPDATA%\Sangam\models
 *   macOS    ~/Library/Application Support/Sangam/models
 *   Linux    $XDG_DATA_HOME/sangam/models, else ~/.local/share/sangam/models
 *
 * LOCALAPPDATA rather than APPDATA on Windows: roaming profiles must not try
 * to sync gigabytes of weights across a domain.
 */
export function modelsRoot(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env['SANGAM_MODELS_DIR'];
  if (explicit) return resolve(explicit);
  if (process.platform === 'win32') {
    const local = env['LOCALAPPDATA'] ?? join(homedir(), 'AppData', 'Local');
    return join(local, 'Sangam', 'models');
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'Sangam', 'models');
  }
  const dataHome = env['XDG_DATA_HOME'] ?? join(homedir(), '.local', 'share');
  return join(dataHome, 'sangam', 'models');
}

/**
 * Cache env vars pointing every model library inside our root. Handed to the
 * Python sidecar (it inherits process.env) and applied to this process.
 *
 * Only variables that are actually read by a library we use appear here.
 * Setting a var no library reads would be cargo cult, and would make the
 * "delete removes everything" promise false without anyone noticing.
 */
export function modelEnv(root: string): Record<string, string> {
  const hf = join(root, 'hf');
  return {
    // huggingface_hub — faster-whisper and Kokoro both fetch through it.
    HF_HOME: hf,
    HF_HUB_CACHE: join(hf, 'hub'),
    // rembg reads U2NET_HOME for its ONNX weights (BiRefNet and u2netp).
    U2NET_HOME: join(root, 'rembg'),
    // torch.hub — RIFE / Real-ESRGAN checkpoints, when those paths are wired.
    TORCH_HOME: join(root, 'torch'),
  };
}

export interface InstalledModel extends ModelEntry {
  installed: boolean;
  /** Real bytes on disk, walked. 0 when nothing is there. */
  bytesOnDisk: number;
  /** Absolute paths this entry occupies (whether or not they exist). */
  absolutePaths: string[];
  /**
   * Other registry ids sharing a directory with this one. Several models come
   * out of the same library cache (everything on huggingface_hub lands in
   * hf/hub), so deleting one takes the others with it — computed from the
   * registry rather than written in prose, so it cannot go stale.
   */
  sharesStorageWith: string[];
}

export interface ModelsReport {
  root: string;
  /** True when the root has no model bytes at all — the first-run state. */
  empty: boolean;
  /** Sum of bytesOnDisk over distinct directories, not over entries. */
  totalBytesOnDisk: number;
  models: InstalledModel[];
  /**
   * Said plainly, because a first run has none of these and that is fine:
   * the app works without any model installed, on mock backends.
   */
  note: string;
}

/** Recursive size in bytes; a missing directory is 0, never an error. */
async function dirBytes(path: string): Promise<number> {
  let entries;
  try {
    entries = await readdir(path, { withFileTypes: true });
  } catch {
    // Not a directory (or absent): count it if it is a plain file.
    try {
      const info = await stat(path);
      return info.isFile() ? info.size : 0;
    } catch {
      return 0;
    }
  }
  let total = 0;
  for (const entry of entries) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) {
      total += await dirBytes(child);
    } else if (entry.isFile()) {
      try {
        total += (await stat(child)).size;
      } catch {
        // A file that vanished mid-walk contributes nothing. Not an error:
        // a library may be writing into this cache while we look at it.
      }
    }
  }
  return total;
}

/**
 * The real command for installing an optional backend.
 *
 * The worker ships as SOURCE beside the app (packaging.md §2c), and its
 * `pyproject.toml` rides along precisely so this line works: pip installs a
 * directory, and the extras are declared there. `sangam-ai-worker` is not a
 * published package and never was — an instruction nobody can follow is worse
 * than no instruction, because it reads as a supported path.
 */
export function installCommand(extra: string, env: NodeJS.ProcessEnv = process.env): string {
  const src = env['SANGAM_AI_WORKER'];
  // The directory pip wants is the one holding pyproject.toml — the PARENT of
  // the source root the rest of the app points PYTHONPATH at.
  const root = src !== undefined && src !== '' ? resolve(src, '..') : null;
  return root === null
    ? `pip install "<the ai-worker directory>[${extra}]"`
    : `pip install "${root}[${extra}]"`;
}

export async function listModels(env: NodeJS.ProcessEnv = process.env): Promise<ModelsReport> {
  const root = modelsRoot(env);
  const models: InstalledModel[] = [];
  // Distinct directories, so two entries sharing the rembg cache do not
  // double-count its bytes in the total.
  const seen = new Map<string, number>();
  for (const entry of MODEL_REGISTRY) {
    const absolutePaths = entry.paths.map((p) => join(root, p));
    let bytes = 0;
    for (const path of absolutePaths) {
      let size = seen.get(path);
      if (size === undefined) {
        size = await dirBytes(path);
        seen.set(path, size);
      }
      bytes += size;
    }
    const sharesStorageWith = MODEL_REGISTRY.filter(
      (other) => other.id !== entry.id && other.paths.some((p) => entry.paths.includes(p)),
    ).map((other) => other.id);
    models.push({
      ...entry,
      requires: installCommand(entry.requires, env),
      installed: bytes > 0,
      bytesOnDisk: bytes,
      absolutePaths,
      sharesStorageWith,
    });
  }
  let totalBytesOnDisk = 0;
  for (const size of seen.values()) totalBytesOnDisk += size;
  return {
    root,
    empty: totalBytesOnDisk === 0,
    totalBytesOnDisk,
    models,
    note:
      totalBytesOnDisk === 0
        ? 'No model weights are installed. Every AI tool still runs on its mock backend and says so in its ' +
          'result — nothing in the editor is blocked by this. Weights download on first real use.'
        : 'Weights live outside the application directory, so an app update leaves them alone.',
  };
}

export class ModelError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * Delete one entry's weights. Refuses anything that is not strictly inside
 * the models root — a registry typo (or an env var pointing somewhere silly)
 * must not turn into an rm -rf of a home directory.
 */
export async function deleteModel(
  id: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ id: string; removed: string[]; freedBytes: number }> {
  const entry = MODEL_REGISTRY.find((m) => m.id === id);
  if (entry === undefined) {
    throw new ModelError(
      'model.unknown',
      `unknown model "${id}". Known: ${MODEL_REGISTRY.map((m) => m.id).join(', ')}`,
    );
  }
  const root = modelsRoot(env);
  const removed: string[] = [];
  let freedBytes = 0;
  for (const rel of entry.paths) {
    const target = resolve(join(root, rel));
    if (target === root || !target.startsWith(root + sep)) {
      throw new ModelError('model.unsafe_path', `refusing to delete ${target}: it is not inside ${root}`);
    }
    const bytes = await dirBytes(target);
    if (bytes === 0) continue;
    await rm(target, { recursive: true, force: true });
    removed.push(target);
    freedBytes += bytes;
  }
  return { id, removed, freedBytes };
}

/** Create the root (and the per-library subdirectories) if absent. */
export async function ensureModelsRoot(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const root = modelsRoot(env);
  await mkdir(root, { recursive: true });
  for (const dir of Object.values(modelEnv(root))) {
    await mkdir(dir, { recursive: true });
  }
  return root;
}

/**
 * Point this process — and therefore the Python sidecar it spawns — at the
 * models root. Called once at boot beside applyFfmpegRuntime.
 *
 * A variable the user already set is left alone: someone who has pointed
 * HF_HOME at a 2 TB drive means it, and silently redirecting their existing
 * cache would look like the download had vanished.
 */
export async function applyModelEnv(env: NodeJS.ProcessEnv = process.env): Promise<{ root: string; set: string[]; kept: string[] }> {
  const root = await ensureModelsRoot(env);
  const set: string[] = [];
  const kept: string[] = [];
  for (const [key, value] of Object.entries(modelEnv(root))) {
    if (env[key] !== undefined && env[key] !== '') {
      kept.push(key);
      continue;
    }
    env[key] = value;
    set.push(key);
  }
  return { root, set, kept };
}

/** "1.2 GB" / "900 MB" / "unknown". Used by the CLI and by any UI. */
export function formatBytes(bytes: number | null): string {
  if (bytes === null) return 'unknown';
  if (bytes >= GB) return `${(bytes / GB).toFixed(1)} GB`;
  if (bytes >= MB) return `${(bytes / MB).toFixed(0)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}
