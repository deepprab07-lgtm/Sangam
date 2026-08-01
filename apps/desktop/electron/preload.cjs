/**
 * Electron preload: exposes the command API to the renderer as
 * window.sangam.invoke(cmd, args) — the exact contract src/ui/api.ts expects.
 * Results (or { error: {...} } envelopes) come back from ipcMain
 * 'sangam:invoke' in electron/main.cjs; nothing else crosses the bridge.
 *
 * Plus setZoomFactor, which is how UI scale (Doc 04 §8) is implemented. It
 * has to be the frame's zoom rather than CSS: the timeline converts pointer
 * positions to times with `(clientX - rect.left - HEADER_W) / pxPerSec`, and
 * a CSS `zoom` scales the measured half of that expression but not the
 * constants — every trim would land in the wrong place. Frame zoom reports
 * both sides in the same units, so the arithmetic is untouched.
 *
 * Plus pickDirectory: the native folder chooser behind "New project…" and
 * "Open project…".
 *
 * WHY THAT IS A PRELOAD CHANNEL AND NOT A COMMAND. Everything else the app
 * does goes through the one command API, and it should. A modal file dialog
 * is the exception, because that same handler map is also served over
 * loopback HTTP to MCP clients (electron/main.cjs) — so a `pick_directory`
 * COMMAND would let anything holding that port throw a modal window over the
 * user's editor and block it until somebody clicked. It grants no data an
 * agent does not already have (project paths are in every summary); what it
 * grants is the user's ATTENTION, and nothing on that port should be able to
 * take it. On its own IPC channel the capability exists only where the window
 * does.
 *
 * The renderer supplies only cosmetics — the title and the button label, which
 * it alone can translate. `properties`, the argument that decides what the
 * dialog can actually do, is chosen in the main process from a two-value
 * `mode`, so no renderer bug can turn a folder chooser into a file chooser.
 */

'use strict';

const { contextBridge, ipcRenderer, webFrame } = require('electron');

contextBridge.exposeInMainWorld('sangam', {
  invoke: (cmd, args) => ipcRenderer.invoke('sangam:invoke', { cmd, args }),
  setZoomFactor: (factor) => {
    webFrame.setZoomFactor(factor);
  },
  /**
   * @param {{ mode?: 'new' | 'open', defaultPath?: string, title?: string, buttonLabel?: string }} options
   * @returns {Promise<{ canceled: boolean, directory: string | null, error?: string }>}
   */
  pickDirectory: (options) => ipcRenderer.invoke('sangam:pick-directory', options),
});
