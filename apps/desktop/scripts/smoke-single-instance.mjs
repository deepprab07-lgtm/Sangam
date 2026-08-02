#!/usr/bin/env node
/**
 * Prove that a SECOND launch does not start a second engine.
 *
 *   pnpm -C apps/desktop smoke:single-instance
 *
 * WHY IT IS ITS OWN SCRIPT rather than a check inside electron/smoke.cjs: the
 * thing under test only exists BETWEEN two processes. `smoke.cjs` runs inside
 * one shell and can see everything about it except whether a second copy of it
 * would have been refused — which is precisely the bug this closes (a
 * double-clicked shortcut giving a second engine over the same project files
 * and `mcp.port_in_use` in Settings).
 *
 * WHAT IT DOES. Starts a real shell on an isolated userData profile and waits
 * until it is up. Then launches a second one with the SAME profile and
 * SANGAM_SECOND_INSTANCE_PROBE=1, which makes it report the lock verdict and
 * exit instead of opening a window. Three things must all hold:
 *
 *   1. the probe exits 0 and says it was refused;
 *   2. the FIRST shell logs that it received the second-instance event, with
 *      the notice text — proving the running app was actually raised, not just
 *      that the second one died;
 *   3. the first shell is still alive afterwards.
 *
 * Point 3 is not padding. `app.quit()` in the loser and `app.exit()` in the
 * probe run in the same file as the winner's startup, and getting that wrong
 * once meant the first launch quitting itself.
 *
 * The two launches name DIFFERENT project directories on purpose: that is the
 * path that has something to say, so the notice is visible in the log. Neither
 * directory is created — nothing here needs a project to exist, and the shell
 * reporting that it could not open one is expected output.
 *
 * HEADLESS: same xvfb / --no-sandbox handling as scripts/smoke-electron.mjs.
 */

import { spawn } from 'node:child_process';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)));
const MAIN = join(APP_DIR, 'electron', 'main.cjs');
/**
 * The Electron executable itself, not the launcher shim.
 *
 * `node_modules/.bin/electron` is a Unix shell script; Windows gets
 * `electron.CMD` beside it, and `spawn` refuses to run a `.cmd` at all without
 * a shell since the 2024 argument-injection fix. So this resolved to a file
 * CreateProcess cannot execute and the smoke died as "timed out waiting for the
 * first shell", which names the symptom and hides the cause.
 *
 * The `electron` package's main export IS the absolute path to the real binary
 * on every platform, so ask it rather than guessing at a filename.
 */
const ELECTRON = (() => {
  try {
    const resolved = createRequire(import.meta.url)('electron');
    if (typeof resolved === 'string' && resolved.length > 0) return resolved;
  } catch {
    // Fall through to the shim; on POSIX it works, and the existence check
    // below reports it properly if it does not.
  }
  return join(APP_DIR, 'node_modules', '.bin', 'electron');
})();
const READY_MS = 90_000;
const PROBE_MS = 60_000;

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function onPath(command) {
  return new Promise((done) => {
    const probe = spawn(command, ['--help'], { stdio: 'ignore' });
    probe.on('error', () => done(false));
    probe.on('close', () => done(true));
  });
}

if (!(await exists(ELECTRON))) {
  console.error('electron is not installed here:\n  pnpm -C apps/desktop add -D electron');
  process.exit(1);
}
if (!(await exists(join(APP_DIR, 'dist', 'ui', 'index.html')))) {
  console.error('dist/ui is missing — build first:\n  pnpm -C apps/desktop build');
  process.exit(1);
}

// `DISPLAY`/`xvfb-run` are X11: Windows and macOS have neither and need
// neither, so requiring them refused to run on the platform that ships.
const needsX11 = process.platform !== 'win32' && process.platform !== 'darwin';
const headless = needsX11 && !process.env.DISPLAY;
const useXvfb = headless && (await onPath('xvfb-run'));
if (headless && !useXvfb) {
  console.error('no DISPLAY and no xvfb-run — Electron cannot open a window.');
  process.exit(1);
}
const asRoot = typeof process.getuid === 'function' && process.getuid() === 0;

/**
 * Launch the shell. Returns the child, a live transcript, and a `stop` that
 * really stops it.
 *
 * DETACHED, and killed by process GROUP. `xvfb-run` is a shell script that
 * runs the command as a CHILD, so SIGKILL to it leaves Electron orphaned —
 * still alive, still holding the write end of the pipes this process is
 * reading. Node then keeps those handles open and the script hangs after
 * printing PASS, which is the worst kind of green: a check that reports
 * success and never returns is a check nobody will run twice. Killing the
 * whole group takes Electron with it.
 */
function launch(env) {
  const electronArgs = [MAIN, ...(asRoot ? ['--no-sandbox'] : [])];
  const child = spawn(
    useXvfb ? 'xvfb-run' : ELECTRON,
    useXvfb ? ['-a', ELECTRON, ...electronArgs] : electronArgs,
    {
      cwd: APP_DIR,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    },
  );
  const log = { text: '' };
  // BOTH streams: xvfb-run folds the command's stderr into its stdout.
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => {
      log.text += String(chunk);
    });
    // A pipe held open by an orphan must not outlive the verdict.
    stream.unref();
  }
  const stop = () => {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // Already gone, or no group (Windows) — fall back to the child itself.
      try {
        child.kill('SIGKILL');
      } catch {
        /* nothing left to kill */
      }
    }
  };
  return { child, log, stop };
}

function waitForLine(log, needle, ms, what) {
  return new Promise((done, fail) => {
    const deadline = Date.now() + ms;
    const tick = setInterval(() => {
      if (log.text.includes(needle)) {
        clearInterval(tick);
        done();
      } else if (Date.now() > deadline) {
        clearInterval(tick);
        fail(new Error(`timed out waiting for ${what}`));
      }
    }, 250);
  });
}

// One throwaway profile per run: the lock is keyed on userData, so sharing a
// developer's real profile would make this check fight their open editor.
const profile = await mkdtemp(join(tmpdir(), 'sangam-lock-'));
const dirA = join(profile, 'project-a');
const dirB = join(profile, 'project-b');

const first = launch({
  SANGAM_USER_DATA: profile,
  SANGAM_PROJECT_DIR: dirA,
  // No port binding: this check is about the lock, and a dev host on 5175
  // would make it fail for an unrelated reason.
  SANGAM_NO_HTTP: '1',
});

let failure = null;
try {
  await waitForLine(first.log, 'sangam: model weights in', READY_MS, 'the first shell to come up');

  const probe = launch({
    SANGAM_USER_DATA: profile,
    SANGAM_PROJECT_DIR: dirB,
    SANGAM_SECOND_INSTANCE_PROBE: '1',
    SANGAM_NO_HTTP: '1',
  });
  const code = await new Promise((done) => {
    const timer = setTimeout(() => {
      probe.stop();
      done(null);
    }, PROBE_MS);
    probe.child.on('close', (exitCode) => {
      clearTimeout(timer);
      done(exitCode);
    });
    probe.child.on('error', () => {
      clearTimeout(timer);
      done(null);
    });
  });

  if (code !== 0 || !probe.log.text.includes('sangam-second-instance: PASS')) {
    throw new Error(
      `the second launch was NOT refused (exit ${code}). Its output:\n${probe.log.text}`,
    );
  }
  console.error('smoke-single-instance: ok — the second launch was refused and exited 0');

  // The winner has to have NOTICED, and to have said the right thing about a
  // launch naming a different project.
  await waitForLine(
    first.log,
    'already open on a different project',
    15_000,
    'the running shell to report the second launch',
  );
  console.error(
    'smoke-single-instance: ok — the running shell was raised and named both projects',
  );

  if (first.child.exitCode !== null) {
    throw new Error(`the FIRST shell exited (${first.child.exitCode}) — the wrong one quit`);
  }
  console.error('smoke-single-instance: ok — the first shell is still running');
} catch (err) {
  failure = err;
} finally {
  first.stop();
  await rm(profile, { recursive: true, force: true }).catch(() => {});
}

if (failure) {
  console.error(`smoke-single-instance: FAIL — ${failure.message}`);
  console.error('\nFirst shell output follows.\n');
  console.error(first.log.text);
  process.exitCode = 1;
} else {
  console.error('smoke-single-instance: PASS');
}
