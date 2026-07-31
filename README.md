# Sangam

**AI-native video studio** (working codename) — a professional desktop video editor
with a Premiere-style timeline and After Effects-class motion graphics, built from
day one to be operated by Claude through an embedded MCP server, with visual
self-verification of every edit.

- Product planning documents: [`docs/product/`](docs/product/)
- Project memory for Claude sessions: [`CLAUDE.md`](CLAUDE.md)

## Status: Phase 0 — proof of the loop (working)

The headless engine + MCP server are built and tested. Claude (or any MCP client)
can create a project, import media, cut a timeline, transcribe to Hinglish words,
apply styled karaoke captions remapped through the cuts, **look at rendered frames
to verify its work**, and export H.264 with SRT sidecars.

```
pnpm install && pnpm -r build && pnpm -r test        # 48 TS tests
cd ai-worker && PYTHONPATH=src python3 -m pytest -q  # 32 Python tests
node mcp/scripts/demo-loop.mjs /tmp/sangam-demo      # full pipeline, end to end
```

| Package | What it is |
|---|---|
| `formats/` | The `.sangam` document: JSON Schema, rational time, validation |
| `engine/` | Edit ops, store with undo/snapshots, FFmpeg frame server + export |
| `mcp/` | The MCP server (23 tools incl. `get_frame` vision) — see `mcp/README.md` for Claude Desktop setup |
| `ai-worker/` | Python transcription (mock + faster-whisper/Oriserve Hinglish) + silence detection |

The Rust engine replaces the TypeScript executor when performance demands it
(Phase 2); the document format and MCP tool surface stay fixed.
