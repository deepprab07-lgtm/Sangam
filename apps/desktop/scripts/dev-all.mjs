/**
 * One-command dev startup: runs the engine host AND the vite UI server in a
 * single terminal, so nobody has to remember two commands or the --project
 * flag.
 *
 *   pnpm -C apps/desktop dev:all                          # auto project dir
 *   pnpm -C apps/desktop dev:all --project C:\Videos\proj # explicit dir
 *
 * Project directory resolution: --project arg > SANGAM_PROJECT_DIR env >
 * <repo root>/dev-project (created on first run, gitignored). The default
 * deliberately sits OUTSIDE apps/desktop: vite watches this package for code
 * changes, and footage copied into a watched folder crashes the watcher on
 * Windows (EBUSY mid-copy). Both children inherit this terminal's stdio;
 * killing this process (Ctrl+C) or either child exiting brings the whole
 * pair down.
 */

import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(appDir, '..', '..');

/**
 * The host imports @sangam/formats|engine|mcp via their compiled dist/ (the
 * app's own sources run through --experimental-strip-types, but workspace
 * deps resolve through package exports). A pull that touches those packages
 * without a rebuild crashes the host with a missing-export SyntaxError —
 * so build any package whose src/ is newer than its dist/ before starting.
 */
function newestMtime(dir) {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const p = join(dir, entry.name);
    if (entry.isDirectory()) {
      newest = Math.max(newest, newestMtime(p));
    } else {
      newest = Math.max(newest, statSync(p).mtimeMs);
    }
  }
  return newest;
}

function buildStaleWorkspaceDeps() {
  const stale = ['formats', 'engine', 'mcp'].filter((name) => {
    const src = join(repoRoot, name, 'src');
    const dist = join(repoRoot, name, 'dist');
    if (!existsSync(dist)) return true;
    return newestMtime(src) > newestMtime(dist);
  });
  if (stale.length === 0) return;
  console.error(`[dev:all] building stale workspace packages: ${stale.join(', ')}`);
  for (const name of stale) {
    const result = spawnSync(process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm', ['-C', join(repoRoot, name), 'build'], {
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });
    if (result.status !== 0) {
      console.error(`[dev:all] build of ${name} failed — fix the error above and retry`);
      process.exit(result.status ?? 1);
    }
  }
}

buildStaleWorkspaceDeps();

const args = process.argv.slice(2).filter((a) => a !== '--');
let projectDir;
const flagIdx = args.indexOf('--project');
if (flagIdx !== -1 && args[flagIdx + 1] !== undefined) {
  projectDir = resolve(args[flagIdx + 1]);
} else if (process.env.SANGAM_PROJECT_DIR !== undefined && process.env.SANGAM_PROJECT_DIR !== '') {
  projectDir = resolve(process.env.SANGAM_PROJECT_DIR);
} else {
  const repoRoot = resolve(appDir, '..', '..');
  projectDir = join(repoRoot, 'dev-project');
  // One-time migration: the first dev:all default lived inside apps/desktop,
  // which crashed vite's watcher when footage was imported. Keep using an
  // existing old-location project only if the new location has none yet.
  const oldDir = join(appDir, 'dev-project');
  if (!existsSync(join(projectDir, 'project.sangam')) && existsSync(join(oldDir, 'project.sangam'))) {
    projectDir = oldDir;
    console.error(
      '[dev:all] using the old project location inside apps/desktop (now unwatched); ' +
        `delete ${oldDir} to start fresh at ${join(repoRoot, 'dev-project')}`,
    );
  }
}

// Resolve vite's CLI entry through its package.json (its exports map allows
// "./package.json"; "./bin/vite.js" is not exported, so require.resolve on it
// would throw). Running the .js with process.execPath avoids the .cmd shim
// headaches on Windows.
const require = createRequire(import.meta.url);
const vitePkgPath = require.resolve('vite/package.json', { paths: [appDir] });
const vitePkg = JSON.parse(readFileSync(vitePkgPath, 'utf8'));
const viteBinRel = typeof vitePkg.bin === 'string' ? vitePkg.bin : vitePkg.bin.vite;
const viteBin = join(dirname(vitePkgPath), viteBinRel);

console.error(`[dev:all] project: ${projectDir}`);

const host = spawn(
  process.execPath,
  ['--experimental-strip-types', join(appDir, 'src', 'host', 'dev-server.ts'), '--project', projectDir],
  { cwd: appDir, stdio: 'inherit' },
);
const vite = spawn(process.execPath, [viteBin], { cwd: appDir, stdio: 'inherit' });

let shuttingDown = false;

/**
 * Stop one child and everything it started.
 *
 * `child.kill()` on Windows terminates only the process we spawned — vite's
 * esbuild service and any ffmpeg the host has in flight are grandchildren and
 * survive it, which is how port 5175 ends up still held after Ctrl+C and the
 * next `dev:all` reports "engine host is not running". `taskkill /T` takes the
 * tree. On POSIX the plain kill is right and the process group unwinds itself.
 */
function killTree(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32' && child.pid !== undefined) {
    const killed = spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    // taskkill is absent from a stripped PATH often enough to be worth the
    // fallback; a direct kill is still better than leaving it running.
    if (killed.error === undefined && killed.status === 0) return;
  }
  child.kill();
}

function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of [host, vite]) killTree(child);
  process.exitCode = code;
}

host.on('exit', (code) => {
  if (!shuttingDown) console.error(`[dev:all] engine host exited (code ${code ?? 'signal'})`);
  shutdown(code ?? 0);
});
vite.on('exit', (code) => {
  if (!shuttingDown) console.error(`[dev:all] vite exited (code ${code ?? 'signal'})`);
  shutdown(code ?? 0);
});
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
