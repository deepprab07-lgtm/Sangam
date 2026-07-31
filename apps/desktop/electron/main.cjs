/**
 * Sangam Electron shell entry (CommonJS).
 *
 * HOW TO RUN — electron is deliberately NOT a dependency of this package (the
 * dev container cannot install or launch it; a display is required):
 *
 *   1. pnpm -C apps/desktop add -D electron        # once, on a real machine
 *   2. pnpm -C apps/desktop build                  # writes dist/ui/index.html
 *   3. pnpm -C apps/desktop electron               # electron electron/main.cjs
 *
 * Dev flow against the vite dev server instead of the built UI:
 *
 *   pnpm -C apps/desktop dev                       # vite on :5173
 *   SANGAM_DEV_URL=http://localhost:5173 pnpm -C apps/desktop electron
 *
 * The renderer talks to the engine through window.sangam.invoke (preload.cjs)
 * → ipcMain 'sangam:invoke' → the SAME handler map the HTTP dev host serves
 * (src/host/handlers.ts, loaded from TS source via the tsx loader).
 * SANGAM_PROJECT_DIR auto-opens a project at boot, mirroring the dev host.
 */

'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');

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

const { app, BrowserWindow, ipcMain } = electron;

/**
 * Load the TS handler map from source. tsx (a devDependency) registers an ESM
 * loader hook, so this works at dev time without a separate host build step —
 * the simplest thing that keeps Electron IPC and the HTTP host serving the
 * exact same code.
 */
async function loadHost() {
  const tsx = await import('tsx/esm/api');
  tsx.register();
  const handlersUrl = pathToFileURL(path.join(__dirname, '..', 'src', 'host', 'handlers.ts')).href;
  return import(handlersUrl);
}

async function main() {
  await app.whenReady();

  const { createHandlers, dispatchCommand } = await loadHost();
  const state = { session: null };
  const handlers = createHandlers(state);

  const projectDir = process.env.SANGAM_PROJECT_DIR;
  if (projectDir) {
    const opened = await dispatchCommand(handlers, 'open_project', { directory: projectDir });
    if (opened && typeof opened === 'object' && 'error' in opened) {
      console.error(`sangam: could not open SANGAM_PROJECT_DIR (${projectDir}): ${opened.error.message}`);
    }
  }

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
  // user watches. Loopback only; disable with SANGAM_NO_HTTP=1.
  if (process.env.SANGAM_NO_HTTP !== '1') {
    try {
      const devServerUrl = pathToFileURL(path.join(__dirname, '..', 'src', 'host', 'dev-server.ts')).href;
      const { startDevServer } = await import(devServerUrl);
      const port = Number(process.env.PORT || 5175);
      const handle = await startDevServer({ port, state, handlers });
      console.error(`sangam: command API for MCP clients on http://127.0.0.1:${handle.port}/api/command`);
    } catch (err) {
      console.error(`sangam: could not start the local command API (MCP live mode unavailable): ${(err && err.message) || String(err)}`);
    }
  }

  const win = new BrowserWindow({
    width: 1600,
    height: 950,
    backgroundColor: '#0E0F12',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.once('ready-to-show', () => win.show());

  const devUrl = process.env.SANGAM_DEV_URL;
  if (devUrl) {
    await win.loadURL(devUrl);
  } else {
    await win.loadFile(path.join(__dirname, '..', 'dist', 'ui', 'index.html'));
  }

  app.on('window-all-closed', () => {
    app.quit();
  });
}

main().catch((err) => {
  console.error('sangam: fatal:', err);
  process.exit(1);
});
