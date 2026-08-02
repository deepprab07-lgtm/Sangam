/**
 * Sangam Electron shell entry (CommonJS).
 *
 * HOW TO RUN:
 *
 *   pnpm -C apps/desktop build                     # writes dist/ui/index.html
 *   pnpm -C apps/desktop electron                  # electron electron/main.cjs
 *
 * Dev flow against the vite dev server instead of the built UI:
 *
 *   pnpm -C apps/desktop dev                       # vite on :5173
 *   SANGAM_DEV_URL=http://localhost:5173 pnpm -C apps/desktop electron
 *
 * Headless check of everything in this file (needs xvfb where there is no
 * display; --no-sandbox is added automatically when running as root):
 *
 *   pnpm -C apps/desktop smoke:electron
 *
 * The renderer talks to the engine through window.sangam.invoke (preload.cjs)
 * → ipcMain 'sangam:invoke' → the SAME handler map the HTTP dev host serves.
 * SANGAM_PROJECT_DIR auto-opens a project at boot, mirroring the dev host.
 *
 * WHERE THE HOST COMES FROM (docs/engineering/packaging.md, blocker 1): the
 * BUILT host at dist/host/*.js is preferred whenever it exists, and a
 * packaged app ships only that — no TypeScript loader, no
 * --experimental-strip-types. TS source via the tsx loader is the fallback,
 * so `pnpm -C apps/desktop electron` still works mid-edit without a rebuild.
 * Which one was used is printed at boot; SANGAM_HOST_FROM=source|built forces
 * a choice (and forcing `built` with nothing built is a hard, honest failure
 * rather than a silent fall back to a loader that will not exist in the
 * installer).
 */

'use strict';

const path = require('node:path');

let electron = null;
try {
  electron = require('electron');
} catch {
  electron = null;
}

// Defensive: under plain node (or with electron merely installed as an npm
// package but not running us) require('electron') is missing or a path string.
if (!electron || typeof electron !== 'object' || !electron.app) {
  console.error(
    [
      'sangam: this entry must be run BY electron, which is not installed here.',
      'Install and run it on a machine with a display:',
      '  pnpm -C apps/desktop add -D electron',
      '  pnpm -C apps/desktop build',
      '  pnpm -C apps/desktop electron',
      'For browser development use the HTTP host instead:',
      '  pnpm -C apps/desktop dev:host   (engine on :5175)',
      '  pnpm -C apps/desktop dev        (vite UI on :5173)',
    ].join('\n'),
  );
  process.exit(1);
}

const { app, BrowserWindow, dialog, ipcMain } = electron;

const { pickHostFlavour, hostModuleUrl } = require('./host-flavour.cjs');
const { secondInstanceNotice } = require('./single-instance.cjs');
const { existsSync } = require('node:fs');

/**
 * The window icon, or undefined to let Electron use its own.
 *
 * Resolved at CALL time from two places, which is the pattern every other
 * resource in this app had to learn: `build/` in a checkout, and beside the
 * packed app in an installed copy. Computing it once at module load lands
 * inside the asar the moment it is packed, which is the bug ffmpeg, the fonts
 * and the ai-worker each shipped.
 *
 * Returns undefined rather than a missing path — Electron draws its default
 * for undefined and logs nothing, but a path that does not exist is an error
 * on some platforms.
 */
function iconPath() {
  const candidates = [
    path.join(__dirname, '..', 'build', 'icon.ico'),
    path.join(process.resourcesPath ?? '', 'build', 'icon.ico'),
  ];
  return candidates.find((p) => p.length > 0 && existsSync(p));
}

const HOST_DIRS = {
  builtDir: path.join(__dirname, '..', 'dist', 'host'),
  sourceDir: path.join(__dirname, '..', 'src', 'host'),
};

/**
 * Register the tsx ESM loader — ONLY on the source path. A packaged app has
 * no tsx, and asking for it there must fail loudly rather than half-work.
 */
async function registerTsLoader() {
  try {
    const tsx = await import('tsx/esm/api');
    tsx.register();
  } catch (err) {
    throw new Error(
      'the host is being loaded from TypeScript source but the tsx loader is not installed. ' +
        'Build the host instead: pnpm -C apps/desktop build:host\n' +
        `(underlying error: ${(err && err.message) || String(err)})`,
    );
  }
}

/**
 * The window, hoisted so the `second-instance` handler can reach it. It is
 * registered before the window exists — a second launch during a slow startup
 * is exactly when this is most likely — so every use of it is guarded.
 */
let mainWindow = null;

async function main() {
  // The smoke check drives FIRST-RUN behaviour, and first run is a
  // localStorage fact (has the setup dialog been seen, which projects are in
  // the recents list). Give it its own profile — before whenReady, which is
  // the only time setPath('userData') has any effect — so the check starts
  // from a true first run every time and never reads or writes a developer's
  // real preferences. Fixed path rather than a unique one: the smoke clears
  // its own storage on entry, and a timestamped profile per run would leave a
  // pile of directories behind.
  //
  // SANGAM_USER_DATA overrides it outright, which is how a check can run
  // against its own profile without pretending to be the smoke. The
  // single-instance lock below is keyed on this directory, so it is also the
  // switch that lets two isolated shells coexist.
  const userData =
    process.env.SANGAM_USER_DATA ||
    (process.env.SANGAM_SMOKE
      ? path.join(require('node:os').tmpdir(), 'sangam-smoke-profile')
      : null);
  if (userData) app.setPath('userData', userData);

  // ONE Sangam per profile (electron/single-instance.cjs explains why this is
  // a correctness matter and not a nicety: a second launch starts a second
  // ENGINE over the same project files and races it for 127.0.0.1:5175).
  //
  // Before whenReady deliberately — the loser must quit before it loads a
  // host, opens a project or binds a port.
  //
  // SANGAM_ALLOW_MULTIPLE=1 opts out, for the one case that is legitimate:
  // running a dev build beside an installed one. It is an environment
  // variable rather than a setting because no command in the API can write
  // the environment, so nothing running inside the app can grant itself a
  // second engine.
  const requestedDir = process.env.SANGAM_PROJECT_DIR || null;
  const gotLock =
    process.env.SANGAM_ALLOW_MULTIPLE === '1' ||
    app.requestSingleInstanceLock({ projectDir: requestedDir });

  // A probe launch reports the verdict and exits without opening anything.
  // scripts/smoke-single-instance.mjs uses it to prove the lock against a
  // REAL running shell, which is the only place the mechanism exists.
  if (process.env.SANGAM_SECOND_INSTANCE_PROBE === '1') {
    if (gotLock) {
      console.error('sangam-second-instance: FAIL — got the lock; no other Sangam was holding it');
      app.exit(1);
    } else {
      console.error('sangam-second-instance: PASS — refused, another Sangam holds the lock');
      app.exit(0);
    }
    return;
  }

  if (!gotLock) {
    console.error('sangam: another Sangam is already running — bringing it forward and exiting');
    app.quit();
    return;
  }

  // `state` is created here rather than further down so the handler below can
  // close over it: a second launch can arrive while this function is still
  // loading the host, and a temporal-dead-zone throw inside an event handler
  // is a silent failure.
  const state = { session: null };

  app.on('second-instance', (_event, _argv, _cwd, additionalData) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
    const notice = secondInstanceNotice({
      requested:
        additionalData && typeof additionalData === 'object' ? additionalData.projectDir : null,
      open: state.session ? state.session.directory : null,
    });
    if (notice === null) return;
    console.error(`sangam: ${notice.message} ${notice.detail.replace(/\n+/g, ' ')}`);
    // Not awaited: the running window must not stall behind a dialog, and
    // there is nothing to do with the answer.
    const box = { type: 'info', buttons: ['OK'], noLink: true, ...notice };
    void (mainWindow && !mainWindow.isDestroyed()
      ? dialog.showMessageBox(mainWindow, box)
      : dialog.showMessageBox(box)
    ).catch(() => {});
  });

  await app.whenReady();

  const flavour = pickHostFlavour(HOST_DIRS);
  if (flavour === 'source') await registerTsLoader();
  console.error(
    `sangam: host loaded from ${flavour === 'built' ? HOST_DIRS.builtDir : `${HOST_DIRS.sourceDir} (TypeScript source, dev only)`}`,
  );

  const load = (name) => import(hostModuleUrl(HOST_DIRS, flavour, name));
  const { createHandlers, dispatchCommand } = await load('handlers');

  // ffmpeg/ffprobe: point the whole process at a bundled build when one is
  // present (docs/engineering/packaging.md, blocker 2). Must happen before
  // any handler spawns anything.
  const { applyFfmpegRuntime } = await load('ffmpeg-runtime');
  const ffmpeg = await applyFfmpegRuntime();
  console.error(`sangam: ${ffmpeg.summary}`);

  // Model weights go in one place outside the app directory so an update
  // leaves them alone (packaging.md, blocker 3).
  const { applyModelEnv } = await load('models');
  const models = await applyModelEnv();
  console.error(`sangam: model weights in ${models.root}`);

  // The bundled OFL fonts ride in extraResources, outside the asar, because
  // ffmpeg opens them by path and cannot see inside an archive.
  const { applyFontRuntime } = await load('fonts-runtime');
  const fonts = await applyFontRuntime();
  console.error(`sangam: ${fonts.summary}`);

  // The Python worker is a child process reading .py files off disk, so it
  // ships in extraResources like the fonts. Resolved here because
  // `process.resourcesPath` only means anything inside Electron.
  const { applyAiWorkerRuntime } = await load('ai-worker-runtime');
  const aiWorker = await applyAiWorkerRuntime();
  console.error(`sangam: ${aiWorker.summary}`);

  // A user's own .sgfx effects, from <userData>/effects (or SANGAM_SGFX_DIR).
  // Printed whatever happens: "my effect does not appear" has to be
  // answerable without a debugger, and a refused manifest is named here with
  // its reason.
  const { applySgfxRuntime } = await import('@sangam/engine');
  const sgfx = applySgfxRuntime(app.getPath('userData'));
  console.error(`sangam: ${sgfx.summary}`);

  const handlers = createHandlers(state);

  // SANGAM_PROJECT_DIR: open it, or CREATE it when the folder holds no project
  // yet. The HTTP dev host has always done both — its comment says it best, "a
  // fresh directory is what 'start me a project here' looks like" — and this
  // shell only opened, so pointing an installed app at a new folder started it
  // empty with the reason buried in a terminal the user does not have.
  //
  // The two shells must not differ here: it is the same environment variable
  // and the same promise. Defaults match the dev host's (1080x1920 @ 30, the
  // vertical Short the wedge starts from) and the folder name becomes the
  // project name.
  const projectDir = requestedDir;
  let projectError = null;
  if (projectDir) {
    const opened = await dispatchCommand(handlers, 'open_project', { directory: projectDir });
    if (opened && typeof opened === 'object' && 'error' in opened) {
      const name = path.basename(path.resolve(projectDir)) || 'Untitled';
      const created = await dispatchCommand(handlers, 'create_project', {
        directory: projectDir,
        name,
        width: 1080,
        height: 1920,
        fps: 30,
      });
      if (created && typeof created === 'object' && 'error' in created) {
        // Both failed: report BOTH reasons. "could not create" alone sends
        // people hunting a permissions problem when the real cause was a
        // corrupt project.sangam that open_project already diagnosed.
        //
        // And report them to the WINDOW, not only to stderr: whoever set
        // SANGAM_PROJECT_DIR in a shortcut never sees stderr, so the app
        // would open on a first-run panel with no hint that it had been told
        // to open something and failed. get_shell_info carries this through.
        projectError =
          `could not open SANGAM_PROJECT_DIR (${projectDir}): ${opened.error.message}; ` +
          `and could not create a project there either: ${created.error.message}`;
        console.error(`sangam: ${projectError}`);
      } else {
        console.error(`sangam: created a new project "${name}" at ${projectDir}`);
      }
    }
  }

  // What this shell is, declared ONCE (src/host/shell.ts): the window reads it
  // through get_shell_info to decide whether to offer a native folder picker,
  // and the MCP bridge below derives its uiTransport from the same field so
  // the two answers to "am I the desktop app?" cannot drift apart.
  //
  // The projects folder comes from the OS rather than a guess. getPath can
  // throw on a stripped-down system, so it falls back to the home directory
  // the host would have used anyway.
  const { defaultProjectsDir, uiTransportFor } = await load('shell');
  let projectsDir;
  try {
    projectsDir = path.join(app.getPath('documents'), 'Sangam');
  } catch {
    projectsDir = defaultProjectsDir();
  }
  state.shell = {
    kind: 'electron',
    canPickDirectory: true,
    projectsDir,
    envProjectDir: projectDir || null,
    envProjectError: projectError,
  };

  /**
   * The native folder chooser, on its OWN channel rather than as a command.
   *
   * The handler map below is also served over loopback HTTP to MCP clients, so
   * a `pick_directory` command would let anything on that port throw a modal
   * dialog over the user's editor and block it until someone clicked. This
   * channel exists only where the window does. See electron/preload.cjs for
   * the full reasoning.
   *
   * The renderer chooses only the words (it is the side that can translate
   * them); `properties` — the argument that decides what the dialog can do —
   * is picked here from a two-value mode, so no renderer bug turns a folder
   * chooser into a file chooser. `createDirectory` is on for a NEW project
   * because making the folder is part of the act; it is off for Open, where
   * there is nothing to create.
   */
  ipcMain.handle('sangam:pick-directory', async (event, payload) => {
    try {
      const options = payload && typeof payload === 'object' ? payload : {};
      const mode = options.mode === 'new' ? 'new' : 'open';
      const parent = BrowserWindow.fromWebContents(event.sender);
      const request = {
        properties: mode === 'new' ? ['openDirectory', 'createDirectory'] : ['openDirectory'],
      };
      if (typeof options.title === 'string' && options.title !== '') request.title = options.title;
      if (typeof options.buttonLabel === 'string' && options.buttonLabel !== '') {
        request.buttonLabel = options.buttonLabel;
      }
      if (typeof options.defaultPath === 'string' && options.defaultPath !== '') {
        request.defaultPath = options.defaultPath;
      }
      const result = parent
        ? await dialog.showOpenDialog(parent, request)
        : await dialog.showOpenDialog(request);
      const chosen = result.canceled ? null : result.filePaths[0] || null;
      return { canceled: result.canceled, directory: chosen };
    } catch (err) {
      // A dialog that cannot open (no display, a locked-down session) must say
      // so; a silent null would look like the user pressing Cancel.
      return { canceled: false, directory: null, error: (err && err.message) || String(err) };
    }
  });

  ipcMain.handle('sangam:invoke', async (_event, payload) => {
    try {
      const cmd = payload ? payload.cmd : undefined;
      const args = payload ? payload.args : undefined;
      // dispatchCommand never throws; results and error envelopes are plain JSON.
      return await dispatchCommand(handlers, cmd, args);
    } catch (err) {
      return { error: { code: 'host_error', message: (err && err.message) || String(err) } };
    }
  });

  // Also serve the SAME handler map over local HTTP so Claude Desktop (MCP
  // live mode via SANGAM_CONNECT_URL) can drive this running app while the
  // user watches. Loopback only.
  //
  // The server goes through the MCP BRIDGE rather than being started here
  // directly, so that Settings can switch it on and off later through the
  // command API (get_mcp_status / set_mcp_enabled) — one start path, one stop
  // path, one place that knows whether stopping is safe.
  //
  // uiTransport is 'ipc' because this window talks to the engine over the
  // preload bridge above: the HTTP server is PURELY for MCP clients here, so
  // closing it disconnects nobody in this app. The browser dev host declares
  // 'http' instead and the bridge refuses to close it (mcp-bridge.ts §5).
  //
  // SANGAM_NO_HTTP=1 stays a HARD lock, not a default: the bridge reports it
  // as the reason the switch is unavailable and refuses in both directions.
  // No command in the API writes the environment, so nothing running inside
  // the app — the user's agent included — can clear it.
  {
    const { createMcpBridge } = await load('mcp-bridge');
    const { startDevServer } = await load('dev-server');
    const port = Number(process.env.PORT || 5175);
    const lockedOff =
      process.env.SANGAM_NO_HTTP === '1'
        ? 'the loopback command API is switched off by SANGAM_NO_HTTP=1 in this app’s environment. ' +
          'Unset it and restart Sangam to use the switch.'
        : undefined;
    const bridge = createMcpBridge({
      // Derived from the shell declaration above, not written a second time.
      uiTransport: uiTransportFor(state.shell.kind),
      port,
      ...(lockedOff !== undefined ? { lockedOffReason: lockedOff } : {}),
      listen: async (p) => startDevServer({ port: p, state, handlers }),
    });
    state.mcp = bridge;
    if (lockedOff !== undefined) {
      console.error('sangam: command API for MCP clients disabled (SANGAM_NO_HTTP=1)');
    } else {
      try {
        const started = await bridge.setEnabled(true);
        console.error(`sangam: command API for MCP clients on ${started.url}/api/command`);
      } catch (err) {
        console.error(
          `sangam: could not start the local command API (MCP live mode unavailable): ${(err && err.message) || String(err)}`,
        );
      }
    }
    app.on('will-quit', () => bridge.shutdown());
  }

  const win = new BrowserWindow({
    width: 1600,
    height: 950,
    backgroundColor: '#0E0F12',
    show: false,
    // Set here as well as in electron-builder.yml, because the two reach
    // DIFFERENT things and only this one works today. electron-builder stamps
    // the icon into Sangam.exe with rcedit, which rides on
    // `signAndEditExecutable` — and that is off, because turning it on makes
    // the build fail on an ordinary Windows account (verified: the winCodeSign
    // archive contains macOS symlinks and unpacking them needs a privilege a
    // normal user does not hold). So the packed exe keeps Electron's atom until
    // someone enables Developer Mode. This line is what the WINDOW and the
    // running app's taskbar button use, and it needs none of that.
    icon: iconPath(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.once('ready-to-show', () => win.show());
  // The 'second-instance' handler above raises THIS window.
  mainWindow = win;

  const devUrl = process.env.SANGAM_DEV_URL;
  if (devUrl) {
    await win.loadURL(devUrl);
  } else {
    await win.loadFile(path.join(__dirname, '..', 'dist', 'ui', 'index.html'));
  }

  app.on('window-all-closed', () => {
    app.quit();
  });

  // Headless self-check (docs/engineering/packaging.md). Everything above this
  // line needs Electron's app/BrowserWindow to exist, so a vitest run cannot
  // reach it; SANGAM_SMOKE=<png path> drives the real shell instead and exits
  // with a verdict. Loaded lazily so a normal launch never touches it.
  if (process.env.SANGAM_SMOKE) {
    const { runSmoke } = require('./smoke.cjs');
    try {
      const checks = await runSmoke(win, process.env.SANGAM_SMOKE);
      for (const line of checks) console.error(`sangam-smoke: ok — ${line}`);
      console.error('sangam-smoke: PASS');
      app.exit(0);
    } catch (err) {
      console.error(`sangam-smoke: FAIL — ${(err && err.message) || String(err)}`);
      app.exit(1);
    }
  }
}

main().catch((err) => {
  console.error('sangam: fatal:', err);
  process.exit(1);
});
