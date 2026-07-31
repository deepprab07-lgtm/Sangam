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
  },
  build: {
    outDir: 'dist/ui',
  },
  test: {
    environment: 'jsdom',
  },
});
