/**
 * Which `.sgfx` effects this build knows.
 *
 * A map rather than a switch, and a REGISTRY rather than a constant, because
 * manifests can come from a folder as well as from this bundle. That is the
 * only thing disk loading changes: `buildEffect` asks it by type,
 * `describe_capabilities` lists it, and the animation model makes every param
 * keyframable without being told.
 *
 * The built-ins are registered eagerly at module load, which is safe because
 * they are data in this bundle rather than files on disk. Disk loading is an
 * explicit `installSgfxDir()` at boot, beside the font and ai-worker
 * resolvers, for the reason those exist: a path computed at module load is a
 * packaging bug waiting to happen.
 */

import { validateManifest, type SgfxManifest } from './sgfx.js';
import { BUILTIN_SGFX } from './sgfx-builtin.js';
import { readSgfxDir, type SgfxLoadResult } from './sgfx-load.js';

const registry = new Map<string, SgfxManifest>();
/**
 * Where each manifest came from: `'builtin'`, or the file it was read from.
 *
 * Reported by `describe_capabilities`, because an agent promising a user an
 * effect that exists only on that user's disk is a promise the next machine
 * cannot keep — and a reader looking at a project that renders differently
 * somewhere else needs one place to find out why.
 */
const sources = new Map<string, string>();

/**
 * Add a manifest, validating it first. Throws SgfxError on a bad manifest
 * rather than registering something that would fail mid-render.
 */
export function registerSgfx(manifest: SgfxManifest, source = 'builtin'): void {
  validateManifest(manifest);
  registry.set(manifest.id, manifest);
  sources.set(manifest.id, source);
}

for (const manifest of BUILTIN_SGFX) registerSgfx(manifest);

/** The manifest for an effect type, or undefined if this build has none. */
export function sgfxById(type: string): SgfxManifest | undefined {
  return registry.get(type);
}

/** Every registered manifest, in registration order. */
export function allSgfx(): SgfxManifest[] {
  return [...registry.values()];
}

/** `'builtin'`, the file it was loaded from, or undefined for an unknown id. */
export function sgfxSource(type: string): string | undefined {
  return sources.get(type);
}

/** The last `installSgfxDir()` result, for health checks and capabilities. */
let lastLoad: SgfxLoadResult = { dir: null, loaded: [], rejected: [] };

/**
 * Read a folder of `.sgfx` files and register what is valid.
 *
 * Returns the whole result INCLUDING what was refused, and never throws: a
 * folder with one broken manifest still loads the other nine, and the broken
 * one is named. A loader that threw would turn a typo in somebody's effect
 * into an app that will not start.
 *
 * Call it once at boot. Calling it again replaces the recorded result and
 * re-registers, which is what a "reload effects" action would want.
 */
export function installSgfxDir(dir: string | null | undefined): SgfxLoadResult {
  const result = readSgfxDir(dir);
  for (const manifest of result.loaded) {
    // Already validated by readSgfxDir; registerSgfx re-validates, which is
    // cheap and means there is exactly one gate rather than two that could
    // drift apart.
    registerSgfx(manifest, result.dir ?? 'disk');
  }
  lastLoad = result;
  return result;
}

export function sgfxLoadReport(): SgfxLoadResult {
  return lastLoad;
}
