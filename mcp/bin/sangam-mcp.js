#!/usr/bin/env node
// Thin launcher for the built Sangam MCP server (stdio transport).
// Resolves relative to this file so the bin works from any cwd or symlink.
//
// The server module does NOT start itself when imported — importing a module
// must not open a stdio transport — so the launcher says so explicitly.
import('../dist/server.js')
  .then((mod) => mod.start())
  .catch((err) => {
    console.error('sangam-mcp: failed to start (did you run `pnpm -C mcp build`?):', err);
    process.exit(1);
  });
