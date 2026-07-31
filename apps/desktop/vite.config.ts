import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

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
  },
  test: {
    environment: 'jsdom',
  },
});
