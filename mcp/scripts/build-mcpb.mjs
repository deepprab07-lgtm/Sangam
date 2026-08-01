#!/usr/bin/env node
/**
 * Build a real `.mcpb` — the double-clickable bundle Claude Desktop installs.
 *
 *   pnpm -C mcp build && pnpm -C mcp bundle
 *   → mcp/dist-mcpb/sangam-<version>.mcpb
 *
 * WHY THIS SCRIPT EXISTS RATHER THAN `npx @anthropic-ai/mcpb pack`. An `.mcpb`
 * is a zip with `manifest.json` at the root and a self-contained server
 * beside it, and "self-contained" is the whole problem here: this is a pnpm
 * WORKSPACE. `node_modules` is a forest of symlinks into a content-addressed
 * store, `@sangam/engine` and `@sangam/formats` are `workspace:*` links to
 * sibling directories, and a naive `zip -r` either follows nothing (a bundle
 * that cannot resolve its own imports) or follows everything (the entire
 * store). So the copy is done deliberately, package by package, and the
 * result is CHECKED by starting it.
 *
 * WHAT GOES IN: the built `dist/` of the server, the launcher in `bin/`, a
 * rewritten `package.json`, and the transitive runtime dependency closure —
 * resolved by reading each package's own `dependencies`, not by globbing
 * `node_modules`, so a devDependency cannot sneak in.
 *
 * WHAT IS CHECKED: the packed server is started as a real child process over
 * stdio and asked for its tool list. A bundle that unzips but cannot start is
 * the exact failure this is for; see docs/engineering/mcp.md.
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { access, chmod, cp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ZipFile } from 'yazl';
import { open as openZip } from 'yauzl';

const MCP_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)));
/** Repo root — the Python ai-worker is a sibling of mcp/, not a Node dependency. */
const ROOT = resolve(MCP_DIR, '..');
const OUT_DIR = join(MCP_DIR, 'dist-mcpb');
const STAGE = join(OUT_DIR, 'stage');

const require = createRequire(join(MCP_DIR, 'package.json'));

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

/**
 * Where every runtime package goes inside the bundle.
 *
 * npm-style hoisting, deliberately, rather than a flat copy: the first
 * version of a package seen is placed at the top level, and a DIFFERENT
 * version needed by some dependency is nested under that dependency, exactly
 * where Node's resolver will look for it. A flat copy was the first attempt
 * and it failed honestly — express and the MCP SDK need `content-type` 2.0.0
 * and 1.0.5 respectively, and no single directory can hold both.
 *
 * The walk follows each package's own `dependencies` through Node's resolver
 * from that package's real directory, so pnpm's nesting is read rather than
 * guessed at, and a devDependency can never sneak in.
 *
 * @returns Map of stage-relative destination → real source directory
 */
async function planPlacements(rootDir) {
  const placed = new Map();
  const topLevel = new Map(); // name → the version that won the top slot

  async function walk(fromDir, fromPlace) {
    let pkg;
    try {
      pkg = await readJson(join(fromDir, 'package.json'));
    } catch {
      return;
    }
    for (const name of Object.keys(pkg.dependencies ?? {})) {
      const real = await packageRoot(name, fromDir, pkg.name);
      const atTop = topLevel.get(name);
      let target;
      if (atTop === undefined) {
        topLevel.set(name, real);
        target = join('node_modules', name);
      } else if (atTop === real) {
        continue; // already at the top level and reachable from here
      } else {
        target = join(fromPlace, 'node_modules', name);
      }
      if (placed.has(target)) continue;
      placed.set(target, real);
      await walk(real, target);
    }
  }

  await walk(rootDir, '');
  return placed;
}

/**
 * The directory holding a package's OWN package.json — the one whose `name`
 * field is the package name.
 *
 * Not as simple as resolving `<name>/package.json`: many packages publish an
 * inner `dist/cjs/package.json` carrying nothing but `{"type":"commonjs"}`,
 * and Node's exports resolution happily returns THAT. The MCP SDK does
 * exactly this, and reading it yielded a package with zero dependencies — so
 * the first bundle this script built was missing `zod-to-json-schema` and
 * every other SDK dependency, and died on its first `require`. Walking up to
 * a package.json whose `name` matches is what makes the answer the real root.
 */
async function packageRoot(name, fromDir, dependentName) {
  let entry;
  try {
    entry = require.resolve(`${name}/package.json`, { paths: [fromDir] });
  } catch {
    try {
      entry = require.resolve(name, { paths: [fromDir] });
    } catch {
      throw new Error(`${dependentName} depends on ${name}, which does not resolve from ${fromDir}`);
    }
  }
  let dir = dirname(entry);
  while (dir !== '/' && dir !== '.') {
    const manifest = join(dir, 'package.json');
    if (await exists(manifest)) {
      try {
        if ((await readJson(manifest)).name === name) return dir;
      } catch {
        /* a marker file that is not valid JSON is not the root either */
      }
    }
    dir = dirname(dir);
  }
  throw new Error(`could not find the package root of ${name} starting at ${entry}`);
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function dirSize(path) {
  let total = 0;
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) total += await dirSize(child);
    else total += (await stat(child)).size;
  }
  return total;
}

/* ------------------------------------------------------------------ */

const pkg = await readJson(join(MCP_DIR, 'package.json'));
const manifest = await readJson(join(MCP_DIR, 'mcpb', 'manifest.json'));

if (!(await exists(join(MCP_DIR, 'dist', 'server.js')))) {
  console.error('mcp/dist/server.js is missing — build first:\n  pnpm -C mcp build');
  process.exit(1);
}
if (manifest.version !== pkg.version) {
  console.error(
    `mcpb/manifest.json says version ${manifest.version} but mcp/package.json says ${pkg.version}. ` +
      'They are what a host shows the user — keep them equal.',
  );
  process.exit(1);
}

await rm(OUT_DIR, { recursive: true, force: true });
await mkdir(STAGE, { recursive: true });

// 1. The manifest, at the ROOT of the archive. That placement is the format.
await writeFile(join(STAGE, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

// 2. The server itself.
await cp(join(MCP_DIR, 'dist'), join(STAGE, 'dist'), { recursive: true });
await cp(join(MCP_DIR, 'bin'), join(STAGE, 'bin'), { recursive: true });

// 3. A package.json the bundle can actually run from. `type: module` is what
//    makes the launcher's `import()` work; scripts, devDependencies and the
//    workspace protocol are all meaningless once packed, so they are dropped
//    rather than shipped as noise a reader has to discount.
await writeFile(
  join(STAGE, 'package.json'),
  `${JSON.stringify(
    {
      name: pkg.name,
      version: pkg.version,
      description: pkg.description,
      type: pkg.type,
      main: pkg.main,
      bin: pkg.bin,
      exports: pkg.exports,
    },
    null,
    2,
  )}\n`,
);

// 4. The runtime dependency closure, hoisted npm-style (see planPlacements).
const placements = await planPlacements(MCP_DIR);
for (const [target, dir] of placements) {
  await cp(dir, join(STAGE, target), {
    recursive: true,
    // Follow pnpm's symlinks: the bundle must stand alone once unzipped.
    dereference: true,
    // The filter tests the path RELATIVE to the package being copied, never
    // the absolute one. pnpm stores every package UNDER a node_modules
    // directory, so an absolute test for "node_modules" rejects the copy root
    // itself and silently produces an empty package — which is exactly what
    // the first version of this did, and the bundle then failed to resolve
    // `ajv`.
    filter: (src) => {
      const rel = relative(dir, src);
      if (rel === '') return true;
      const parts = rel.split(/[/\\]/);
      // planPlacements decides where every package goes; copying pnpm's own
      // nesting on top would duplicate the whole graph once per package.
      if (parts.includes('node_modules')) return false;
      // The workspace packages ship their compiled dist, like the app does.
      if (parts[0] === 'src' || parts[0] === 'test' || parts[0] === 'tests') return false;
      return true;
    },
  });
}
const nested = [...placements.keys()].filter((t) => t.split('node_modules').length > 2);
console.error(`bundle: ${placements.size} runtime packages` + (nested.length ? `, ${nested.length} nested for version conflicts: ${nested.join(', ')}` : ''));

// 5. The Python ai-worker.
//
//    Not a Node dependency, so `planPlacements` cannot see it — and without it
//    a standalone .mcpb has no transcription at all, which is the wedge. The
//    launcher (mcp/bin/sangam-mcp.js) points PYTHONPATH here at startup.
//
//    Source rather than a frozen binary, for the same reasons as the desktop
//    app: these modules are stdlib-only until a model backend is installed,
//    and `pip install "<bundle>/ai-worker[asr]"` is the documented upgrade
//    from mock to real. Absent is a supported state — the launcher checks before
//    publishing the variable, and every AI command already reports "not
//    installed" rather than crashing.
const workerSrc = join(ROOT, 'ai-worker', 'src');
let workerPacked = false;
try {
  await access(join(workerSrc, 'sangam_ai', '__init__.py'));
  await cp(workerSrc, join(STAGE, 'ai-worker', 'src'), {
    recursive: true,
    filter: (src) => !src.split(/[/\\]/).includes('__pycache__'),
  });
  // pyproject.toml too, so `pip install "<bundle>/ai-worker[asr]"` works —
  // the extras are declared nowhere else an unzipped bundle can see, and
  // `sangam-ai-worker` is not a published package.
  await cp(join(ROOT, 'ai-worker', 'pyproject.toml'), join(STAGE, 'ai-worker', 'pyproject.toml'));
  workerPacked = true;
} catch {
  workerPacked = false;
}
console.error(
  workerPacked
    ? `bundle: Python ai-worker included from ${workerSrc}`
    : `bundle: NO Python ai-worker (${workerSrc} has no sangam_ai package) — transcription will report it is not installed`,
);

// 6. Zip it, in process.
//
//    This used to spawn the system `zip`, justified as "the least surprising
//    thing to hand a host we do not control". That reasoning was sound and the
//    conclusion was wrong: Windows has no `zip`, so the whole bundle step died
//    with `spawn zip ENOENT` on the first machine that was not Linux. A build
//    script for a cross-platform app cannot depend on a POSIX tool.
//
//    `yazl` writes a spec-correct archive with no system dependency, which
//    keeps the original goal — an unsurprising archive — while actually being
//    portable. Paths are written with FORWARD slashes explicitly, because a
//    zip entry name is always `/` separated regardless of the host, and
//    joining with `path.sep` on Windows would produce entries no reader can
//    find.
const version = pkg.version;
const bundlePath = join(OUT_DIR, `sangam-${version}.mcpb`);

/** Every file under `dir`, as [absolutePath, zipEntryName] with `/` names. */
async function filesUnder(dir, prefix = '') {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    const name = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) out.push(...(await filesUnder(abs, name)));
    else out.push([abs, name]);
  }
  return out;
}

await new Promise((done, failed) => {
  const zip = new ZipFile();
  void (async () => {
    try {
      // Sorted so two builds of the same tree produce the same archive
      // ordering — a reproducibility nicety the system `zip` did not give.
      const entries = (await filesUnder(STAGE)).sort((a, b) => (a[1] < b[1] ? -1 : 1));
      for (const [abs, name] of entries) zip.addFile(abs, name);
      zip.end();
      const out = createWriteStream(bundlePath);
      zip.outputStream.pipe(out);
      out.on('close', done);
      out.on('error', failed);
    } catch (err) {
      failed(err);
    }
  })();
});

const bytes = (await stat(bundlePath)).size;
const unpacked = await dirSize(STAGE);
const sha = createHash('sha256')
  .update(await readFile(bundlePath))
  .digest('hex');

/* ------------------------------------------------------------------ */
/* 6. UNZIP IT, THEN START IT.                                          */
/*                                                                      */
/* Running the STAGE directory would check everything except the thing  */
/* we actually ship. The archive is what a host unpacks, so a malformed  */
/* one — wrong entry separators, a missing file, a truncated stream —    */
/* would sail past a check that never opened it. This extracts the real  */
/* .mcpb to a scratch directory and runs THAT.                          */
/* ------------------------------------------------------------------ */

const unpackDir = join(OUT_DIR, 'verify');
await new Promise((done, failed) => {
  openZip(bundlePath, { lazyEntries: true }, (err, zip) => {
    if (err) return failed(err);
    zip.on('error', failed);
    zip.on('end', done);
    zip.readEntry();
    zip.on('entry', (entry) => {
      // A zip entry name is always '/' separated; join() maps it onto the
      // host separator. An entry containing '..' would escape the directory,
      // which is the classic zip-slip — ours cannot, but a check that only
      // works on trusted input is not a check.
      if (entry.fileName.split('/').includes('..')) {
        return failed(new Error(`refusing an entry that escapes the archive: ${entry.fileName}`));
      }
      const target = join(unpackDir, ...entry.fileName.split('/'));
      if (entry.fileName.endsWith('/')) {
        void mkdir(target, { recursive: true }).then(() => zip.readEntry(), failed);
        return;
      }
      zip.openReadStream(entry, (streamErr, stream) => {
        if (streamErr) return failed(streamErr);
        void mkdir(dirname(target), { recursive: true }).then(() => {
          const out = createWriteStream(target);
          stream.pipe(out);
          out.on('close', () => zip.readEntry());
          out.on('error', failed);
        }, failed);
      });
    });
  });
});
// The launcher must be executable on POSIX; zip does not carry the bit here.
await chmod(join(unpackDir, 'bin', 'sangam-mcp.js'), 0o755).catch(() => {});

const child = spawn('node', [join(unpackDir, 'bin', 'sangam-mcp.js')], {
  // No SANGAM_PROJECT_DIR: starting with no project is a supported state and
  // is what a first install looks like.
  env: { ...process.env, SANGAM_PROJECT_DIR: '' },
  stdio: ['pipe', 'pipe', 'pipe'],
});

let stdout = '';
let stderr = '';
child.stdout.on('data', (c) => (stdout += String(c)));
child.stderr.on('data', (c) => (stderr += String(c)));

function send(message) {
  child.stdin.write(`${JSON.stringify(message)}\n`);
}

send({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'build-mcpb', version: '1' },
  },
});
send({ jsonrpc: '2.0', method: 'notifications/initialized' });
send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
send({ jsonrpc: '2.0', id: 3, method: 'prompts/list', params: {} });

const verdict = await new Promise((done) => {
  const timer = setTimeout(() => {
    child.kill('SIGKILL');
    done({ ok: false, why: 'the packed server did not answer within 30s' });
  }, 30_000);
  child.stdout.on('data', () => {
    const lines = stdout.split('\n').filter((l) => l.trim().startsWith('{'));
    const byId = new Map();
    for (const line of lines) {
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined) byId.set(msg.id, msg);
      } catch {
        /* a partial line; the next chunk completes it */
      }
    }
    if (byId.has(2) && byId.has(3)) {
      clearTimeout(timer);
      child.kill('SIGTERM');
      const tools = byId.get(2)?.result?.tools ?? [];
      const prompts = byId.get(3)?.result?.prompts ?? [];
      done({ ok: tools.length > 0, tools, prompts });
    }
  });
  child.on('close', () => {
    clearTimeout(timer);
    done({ ok: false, why: `the packed server exited early\n${stderr.trim()}` });
  });
});

if (!verdict.ok) {
  console.error(`bundle: FAIL — ${verdict.why ?? 'the packed server listed no tools'}`);
  if (stderr.trim()) console.error(stderr.trim());
  process.exitCode = 1;
} else {
  console.error(
    [
      `bundle: ${bundlePath}`,
      `bundle: ${(bytes / 1e6).toFixed(1)} MB zipped, ${(unpacked / 1e6).toFixed(1)} MB unpacked`,
      `bundle: sha256 ${sha}`,
      `bundle: UNZIPPED and started — ${verdict.tools.length} tools, ` +
        `${verdict.prompts.length} prompts`,
      'bundle: PASS',
    ].join('\n'),
  );
}
