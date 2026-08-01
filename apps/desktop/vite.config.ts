import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/** Repo root — where assets/fonts/ lives (shared with the renderer). */
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// The UI never talks to the engine directly: every call goes through the
// command API. In dev that's the HTTP host (dev-server.ts); in Electron the
// preload bridges the same commands over IPC.
export default defineConfig({
  plugins: [react()],
  root: '.',
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:5175',
    },
    fs: {
      // theme.css pulls the bundled Noto Sans Devanagari out of the repo's
      // shared assets/fonts/ (the same files engine/src/render/fonts.ts hands
      // ffmpeg). pnpm's workspace root is usually allowed by default; saying
      // so explicitly means the Hindi UI cannot break just because someone
      // runs the dev server from a different directory.
      allow: [repoRoot],
    },
    watch: {
      // Never watch Sangam project folders: import_media copies footage into
      // <project>/media/ while the app runs, and on Windows watching a file
      // mid-copy crashes the watcher with EBUSY (killing the dev server).
      // Anything outside this package is already unwatched; this covers a
      // project dir placed inside it (the old dev:all default did that).
      ignored: ['**/dev-project/**'],
    },
  },
  build: {
    outDir: 'dist/ui',
    // RELATIVE asset URLs, or the packaged app is a blank window. Electron
    // loads the built UI with `loadFile`, i.e. over `file://`, where vite's
    // default absolute `/assets/index-xxxx.js` resolves to `file:///assets/…`
    // — off the filesystem root, nowhere near the app. The dev server serves
    // from `/` either way, so this costs nothing there.
    //
    // Found by actually launching Electron (scripts/smoke-electron.mjs): every
    // test passed, the IPC bridge answered, and the window rendered nothing
    // but the background colour.
    assetsDir: 'assets',
  },
  base: './',
  test: {
    environment: 'jsdom',
  },
});
