#!/usr/bin/env node
// Thin launcher for the built Sangam MCP server (stdio transport).
// Resolves relative to this file so the bin works from any cwd or symlink.
//
// The server module does NOT start itself when imported — importing a module
// must not open a stdio transport — so the launcher says so explicitly.

import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

// A packed .mcpb carries the Python ai-worker beside this launcher
// (mcp/scripts/build-mcpb.mjs step 5). Nothing else in the bundle can find it:
// `mcp/src/transcribe.ts` resolves the worker by walking up from its own
// module URL, which is right in a checkout and lands outside the archive once
// packed — the same class of bug that made the packaged DESKTOP app look for
// the worker inside its asar.
//
// So the entry point that knows where it is publishes the answer, exactly as
// the Electron shell does through src/host/ai-worker-runtime.ts. Checked for
// real content rather than assumed: a bundle built before this step existed
// has no such directory, and pointing PYTHONPATH at a missing path would
// replace an honest "not installed" message with an import error.
//
// A variable the user set already is left alone.
if (!process.env.SANGAM_AI_WORKER) {
  const bundled = join(fileURLToPath(new URL('..', import.meta.url)), 'ai-worker', 'src');
  if (existsSync(join(bundled, 'sangam_ai', '__init__.py'))) {
    process.env.SANGAM_AI_WORKER = bundled;
  }
}

import('../dist/server.js')
  .then((mod) => mod.start())
  .catch((err) => {
    console.error('sangam-mcp: failed to start (did you run `pnpm -C mcp build`?):', err);
    process.exit(1);
  });
