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
 */

'use strict';

const { contextBridge, ipcRenderer, webFrame } = require('electron');

contextBridge.exposeInMainWorld('sangam', {
  invoke: (cmd, args) => ipcRenderer.invoke('sangam:invoke', { cmd, args }),
  setZoomFactor: (factor) => {
    webFrame.setZoomFactor(factor);
  },
});
