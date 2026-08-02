#!/usr/bin/env node
/**
 * Boot the real Electron shell and check it works — the counterpart to
 * scripts/smoke-built-host.mjs, which proves the same command API over HTTP
 * with no window.
 *
 *   pnpm -C apps/desktop smoke:electron              # the dev tree
 *   pnpm -C apps/desktop smoke:electron --packaged   # release/linux-unpacked
 *
 * What it proves that nothing else does: the preload bridge, contextIsolation,
 * the 'sangam:invoke' ipcMain channel, the built-vs-source host pick actually
 * loading, and that the window paints. The checks live in electron/smoke.cjs
 * and run INSIDE the shell, because that is the only place window.sangam
 * exists; this file's job is to launch it correctly and report.
 *
 * `--packaged` runs the SAME checks against the electron-builder output
 * instead, which is the only way to catch the class of bug that appears only
 * after packing: the host failing to import out of an asar, `resourcesPath`
 * assets not being where the resolvers look, an allow-list in
 * electron-builder.yml that dropped a file the app needs. It is why the
 * checks are a hook inside main.cjs rather than a separate harness — the
 * packaged binary has no scripts, only the app.
 *
 * HEADLESS. Electron needs an X display; on a machine without one (CI, this
 * container) `xvfb-run` supplies a virtual one. Running as root additionally
 * needs --no-sandbox, which Chromium refuses to assume for you. Both are
 * detected rather than demanded, so on a developer's laptop this is just
 * "launch it".
 *
 * The dbus, GPU-process and viz errors Chromium prints in a container are
 * expected noise and are NOT failures — the verdict is the smoke line.
 */

import { spawn } from 'node:child_process';
import { access, mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)));
const MAIN = join(APP_DIR, 'electron', 'main.cjs');
/**
 * The electron-builder output for THIS platform.
 *
 * Hard-coded to `release/linux-unpacked/sangam`, so `--packaged` could only
 * ever run in the container this was written in: on Windows — the only platform
 * Sangam ships to — electron-builder writes `release/win-unpacked/Sangam.exe`,
 * and the smoke test refused to start, telling you to package an app you had
 * already packaged. The directory name and the executable name BOTH differ, and
 * so does the capitalisation, which is why guessing one of the three is not
 * enough.
 */
const PACKAGED =
  process.platform === 'win32'
    ? join(APP_DIR, 'release', 'win-unpacked', 'Sangam.exe')
    : process.platform === 'darwin'
      ? join(APP_DIR, 'release', 'mac', 'Sangam.app', 'Contents', 'MacOS', 'Sangam')
      : join(APP_DIR, 'release', 'linux-unpacked', 'sangam');
const packaged = process.argv.includes('--packaged');
const SHOT = join(APP_DIR, 'dist', packaged ? 'smoke-electron-packaged.png' : 'smoke-electron.png');
const TIMEOUT_MS = 120_000;

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function onPath(command) {
  return new Promise((resolvePromise) => {
    const probe = spawn(command, ['--help'], { stdio: 'ignore' });
    probe.on('error', () => resolvePromise(false));
    probe.on('close', () => resolvePromise(true));
  });
}

// Not `.bin/electron`: that shim is a Unix shell script, and its Windows
// sibling is a `.CMD` that `spawn` will not run without a shell. The electron
// package's main export is the absolute path to the real binary everywhere.
const electronShim = (() => {
  try {
    const resolved = createRequire(import.meta.url)('electron');
    if (typeof resolved === 'string' && resolved.length > 0) return resolved;
  } catch {
    /* fall through */
  }
  return join(APP_DIR, 'node_modules', '.bin', 'electron');
})();
const electronBin = packaged ? PACKAGED : electronShim;
if (!(await exists(electronBin))) {
  console.error(
    packaged
      ? `${PACKAGED} is missing — package it first:\n  pnpm -C apps/desktop package:dir`
      : 'electron is not installed here. This check needs it:\n  pnpm -C apps/desktop add -D electron',
  );
  process.exit(1);
}

// Only the dev tree loads the UI off disk by path; the packaged app carries
// its own copy inside the asar, where this check cannot see it.
const uiEntry = join(APP_DIR, 'dist', 'ui', 'index.html');
if (!packaged && !(await exists(uiEntry))) {
  console.error(`${uiEntry} is missing — build the app first:\n  pnpm -C apps/desktop build`);
  process.exit(1);
}

await mkdir(dirname(SHOT), { recursive: true });

// A display, one way or another.
//
// `DISPLAY` and `xvfb-run` are X11. Windows has neither and needs neither —
// a logged-in session always has a desktop — so testing for them there was a
// Linux assumption that failed the run before it started, on the only platform
// this product ships to. macOS is the same: a windowing server or nothing.
const needsX11 = process.platform !== 'win32' && process.platform !== 'darwin';
const headless = needsX11 && !process.env.DISPLAY;
const useXvfb = headless && (await onPath('xvfb-run'));
if (headless && !useXvfb) {
  console.error(
    'no DISPLAY and no xvfb-run — Electron cannot open a window.\n' +
      'Install xvfb (apt-get install xvfb) or run this on a desktop session.',
  );
  process.exit(1);
}

/**
 * Chromium refuses its sandbox as root and says so fatally. It ALSO refuses
 * when `chrome-sandbox` is not owned by root with mode 4755 — npm's electron
 * postinstall arranges that, a pnpm store extraction does not always, and the
 * GitHub runner aborts as an ordinary non-root user before the app starts:
 *
 *   FATAL:setuid_sandbox_host.cc — The SUID sandbox helper binary was found,
 *   but is not configured correctly. Rather than run without sandboxing I'm
 *   aborting now.
 *
 * That took the whole Installer job down for a reason with nothing to do with
 * the app. The condition was `asRoot` alone, which is why it only covered
 * half the cases. It is now "no display" as well: a headless launch of OUR
 * OWN build in a throwaway environment has no untrusted content and no
 * boundary to defend. A developer with a real desktop keeps the sandbox,
 * which is the reason the flag was conditional in the first place.
 */
const asRoot = typeof process.getuid === 'function' && process.getuid() === 0;
const noSandbox = asRoot || headless;
// The packaged binary IS the app — it takes no entry-point argument.
const electronArgs = [...(packaged ? [] : [MAIN]), ...(noSandbox ? ['--no-sandbox'] : [])];
const command = useXvfb ? 'xvfb-run' : electronBin;
const args = useXvfb ? ['-a', electronBin, ...electronArgs] : electronArgs;

console.error(`smoke-electron: ${command} ${args.join(' ')}`);

const child = spawn(command, args, {
  cwd: APP_DIR,
  env: {
    ...process.env,
    SANGAM_SMOKE: SHOT,
    // The window's own HTTP command API would collide with a dev host already
    // on 5175. The smoke drives IPC, not HTTP, so it does not need it.
    SANGAM_NO_HTTP: '1',
  },
  // BOTH streams piped, and the verdict is looked for in BOTH: xvfb-run
  // folds the command's stderr into stdout, so a run that reads only
  // child.stderr sees nothing at all and calls a passing smoke a failure.
  stdio: ['ignore', 'pipe', 'pipe'],
});

let output = '';
function collect(stream) {
  stream.on('data', (chunk) => {
    const text = String(chunk);
    output += text;
    // Pass our own lines through live; Chromium's dbus/GPU noise stays buried
    // unless the run fails, when all of it is printed.
    for (const line of text.split('\n')) {
      if (line.startsWith('sangam')) console.error(line);
    }
  });
}
collect(child.stdout);
collect(child.stderr);

const timer = setTimeout(() => {
  console.error(`smoke-electron: no verdict after ${TIMEOUT_MS / 1000}s — killing it`);
  child.kill('SIGKILL');
}, TIMEOUT_MS);

const code = await new Promise((resolvePromise) => {
  child.on('error', (err) => {
    console.error(`smoke-electron: could not launch: ${err.message}`);
    resolvePromise(1);
  });
  child.on('close', (exitCode) => resolvePromise(exitCode ?? 1));
});
clearTimeout(timer);

if (code === 0 && output.includes('sangam-smoke: PASS')) {
  console.error(`smoke-electron: PASS — screenshot at ${SHOT}`);
  process.exitCode = 0;
} else {
  // process.exitCode, not process.exit: writing to a pipe is asynchronous and
  // process.exit() truncates it, so the diagnostic dump this line promises
  // would be thrown away exactly when it is needed.
  console.error(`smoke-electron: FAIL (exit ${code}). Full output follows.\n`);
  console.error(output);
  process.exitCode = 1;
}
