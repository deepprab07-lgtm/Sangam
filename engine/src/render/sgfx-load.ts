/**
 * Loading `.sgfx` manifests from a FOLDER — the step that makes the format a
 * plugin story instead of a build-time list.
 *
 * Doc 01 §7 puts the plugin ecosystem here: `.sgfx` instead of the After
 * Effects SDK. Until now a manifest had to be compiled into the bundle, which
 * gets the "45th effect costs what the 5th did" property for US and none of it
 * for a user. Drop a file in a folder and it is in the app, in
 * `describe_capabilities`, in Claude's vocabulary, and keyframable — with no
 * code change and no restart of anything but the app.
 *
 * ── THE RULES, and why each one is here ──────────────────────────────────
 *
 * **Nothing throws.** A folder with one broken manifest must still load the
 * other nine, and must SAY which one broke and why. A loader that threw would
 * turn a typo in somebody's effect into an app that will not start.
 *
 * **A user manifest may not shadow a built-in.** Refused, by id, with a
 * reason. The alternative is a project that renders one way on the machine it
 * was made on and another way everywhere else, with nothing on screen to say
 * so — and `blur.gaussian` meaning two different things is exactly the kind of
 * bug nobody thinks to look for.
 *
 * **Where a manifest came from is recorded and reported.** `describe_capabilities`
 * says `source` for anything that is not built in, because an agent promising a
 * user an effect that exists only on that user's disk is a promise the next
 * machine cannot keep.
 *
 * **The validation is the security boundary, and it already existed.** A
 * manifest becomes an ffmpeg filtergraph string and ffmpeg can read and write
 * files, so `validateManifest` refuses unknown param references and free-text
 * params, and every value is rendered by its declared TYPE with an allow-list
 * backstop (see `sgfx.ts`). That was written for this moment — the comment on
 * `validateManifest` has said "it is what a disk loader would call on a user's
 * file" since the format landed. Nothing here relaxes it.
 *
 * **Project-local effect folders are NOT loaded.** A `.sangam` arriving from
 * someone else must not bring executable-ish data with it that the person
 * opening it never chose to install. Effects come from the USER's folder or an
 * explicit `SANGAM_SGFX_DIR`, both of which are a deliberate act.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { SgfxError, validateManifest, type SgfxManifest } from './sgfx.js';
import { BUILTIN_SGFX } from './sgfx-builtin.js';

/** One manifest that did not load, and why — this list is the deliverable. */
export interface SgfxRejection {
  /** Path as given, so the message names something the user can open. */
  file: string;
  code: string;
  message: string;
}

export interface SgfxLoadResult {
  /** The directory that was read, or null when none was configured. */
  dir: string | null;
  loaded: SgfxManifest[];
  rejected: SgfxRejection[];
}

/**
 * A manifest file is small. The cap is not about memory — it is so a stray
 * multi-gigabyte file in the folder cannot stall the boot path that reads it.
 */
const MAX_BYTES = 256 * 1024;

/** One level of subdirectory, so `effects/some-pack/thing.sgfx` works. */
const MAX_DEPTH = 1;

const BUILTIN_IDS = new Set(BUILTIN_SGFX.map((m) => m.id));

const isManifestFile = (name: string): boolean =>
  name.endsWith('.sgfx') || name.endsWith('.sgfx.json');

function listManifestFiles(dir: string, depth: number): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const name of entries.sort()) {
    if (name.startsWith('.')) continue;
    const full = join(dir, name);
    let stat;
    try {
      stat = statSync(full);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      if (depth < MAX_DEPTH) out.push(...listManifestFiles(full, depth + 1));
      continue;
    }
    if (isManifestFile(name)) out.push(full);
  }
  return out;
}

/**
 * Read and validate every manifest in a folder. Never throws.
 *
 * Registration is the CALLER's job (`registerSgfx`), so this stays a pure read
 * that a health check can run without changing what the renderer knows.
 */
export function readSgfxDir(dir: string | null | undefined): SgfxLoadResult {
  if (dir === null || dir === undefined || dir === '') {
    return { dir: null, loaded: [], rejected: [] };
  }
  const loaded: SgfxManifest[] = [];
  const rejected: SgfxRejection[] = [];
  const seen = new Set<string>();

  for (const file of listManifestFiles(dir, 0)) {
    const reject = (code: string, message: string): void => {
      rejected.push({ file, code, message });
    };
    let raw: string;
    try {
      const stat = statSync(file);
      if (stat.size > MAX_BYTES) {
        reject('sgfx.too_large', `manifest is ${stat.size} bytes; the cap is ${MAX_BYTES}`);
        continue;
      }
      raw = readFileSync(file, 'utf8');
    } catch (err) {
      reject('sgfx.unreadable', err instanceof Error ? err.message : String(err));
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      reject('sgfx.bad_json', err instanceof Error ? err.message : String(err));
      continue;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      reject('sgfx.not_an_object', 'a manifest must be a JSON object');
      continue;
    }

    const manifest = parsed as SgfxManifest;
    if (BUILTIN_IDS.has(manifest.id)) {
      reject(
        'sgfx.shadows_builtin',
        `"${manifest.id}" is a built-in effect. Redefining it would make the same project ` +
          'render differently on another machine; rename yours.',
      );
      continue;
    }
    if (seen.has(manifest.id)) {
      reject('sgfx.duplicate_id', `"${manifest.id}" was already loaded from this folder`);
      continue;
    }
    try {
      validateManifest(manifest);
    } catch (err) {
      reject(
        err instanceof SgfxError ? err.code : 'sgfx.invalid',
        err instanceof Error ? err.message : String(err),
      );
      continue;
    }
    seen.add(manifest.id);
    loaded.push(manifest);
  }
  return { dir, loaded, rejected };
}
