/**
 * Electron preload: exposes the command API to the renderer as
 * window.sangam.invoke(cmd, args) — the exact contract src/ui/api.ts expects.
 * Results (or { error: {...} } envelopes) come back from ipcMain
 * 'sangam:invoke' in electron/main.cjs; nothing else crosses the bridge.
 */

'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('sangam', {
  invoke: (cmd, args) => ipcRenderer.invoke('sangam:invoke', { cmd, args }),
});
