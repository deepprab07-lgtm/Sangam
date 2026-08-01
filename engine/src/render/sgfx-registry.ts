/**
 * Which `.sgfx` effects this build knows.
 *
 * A map rather than a switch, and a REGISTRY rather than a constant, because
 * the next step is loading manifests from a folder — a user's, or a project's.
 * That step changes what fills this map and nothing else: `buildEffect` asks it
 * by type, `describe_capabilities` lists it, and the animation model makes
 * every param keyframable without being told.
 *
 * The built-ins are registered eagerly at module load, which is safe because
 * they are data in this bundle rather than files on disk. Disk loading will be
 * an explicit `loadSgfxDir()` at boot, beside the font and ai-worker resolvers,
 * for the reason those exist: a path computed at module load is a packaging bug
 * waiting to happen.
 */

import { validateManifest, type SgfxManifest } from './sgfx.js';
import { BUILTIN_SGFX } from './sgfx-builtin.js';

const registry = new Map<string, SgfxManifest>();

/**
 * Add a manifest, validating it first. Throws SgfxError on a bad manifest
 * rather than registering something that would fail mid-render.
 */
export function registerSgfx(manifest: SgfxManifest): void {
  validateManifest(manifest);
  registry.set(manifest.id, manifest);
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
