#!/usr/bin/env node
// Thin launcher for the built Sangam MCP server (stdio transport).
// Resolves relative to this file so the bin works from any cwd or symlink.
import('../dist/server.js').catch((err) => {
  console.error('sangam-mcp: failed to start (did you run `pnpm -C mcp build`?):', err);
  process.exit(1);
});
