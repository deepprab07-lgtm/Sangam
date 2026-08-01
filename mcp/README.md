# @sangam/mcp

The Sangam MCP server: Claude drives the video editor through ~23 validated
tools and **sees its own work** via rendered frames (`get_frame`,
`get_contact_sheet`, `diff_frames`). One project directory is active at a time
(`project.sangam` + `media/` + `cache/` + `exports/`); every mutating tool
auto-saves, and every `apply_edits` batch auto-snapshots first.

## Build & test

```sh
pnpm install
pnpm -C mcp build   # tsc -> dist/
pnpm -C mcp test    # spawns the server over stdio and runs a full edit+export loop
```

## Two modes

**Live mode (recommended) — Claude Desktop drives the running app.** Set
`SANGAM_CONNECT_URL` and every tool call is forwarded to the Sangam app's
command API, so Claude Desktop and the app share **one live timeline**:
Claude's edits appear in the UI within ~2 seconds, and the app shows the red
"Claude is viewing this frame" chip whenever Claude renders a frame. Start the
app first (`pnpm -C apps/desktop dev:host -- --project <dir>` plus
`pnpm -C apps/desktop dev`, or the Electron shell — both serve the command API
on `http://127.0.0.1:5175`).

**Standalone mode.** Without `SANGAM_CONNECT_URL`, the MCP server owns its own
engine session — headless editing with no app running. `SANGAM_PROJECT_DIR`
auto-opens a project on launch.

## Claude Desktop configuration

Add to `claude_desktop_config.json` (`mcpServers` section) — on Windows the
file lives at `%APPDATA%\Claude\claude_desktop_config.json`.

Live mode (app running, shared timeline):

```json
{
  "mcpServers": {
    "sangam": {
      "command": "node",
      "args": ["C:\\Users\\YOU\\Sangam\\mcp\\bin\\sangam-mcp.js"],
      "env": { "SANGAM_CONNECT_URL": "http://127.0.0.1:5175" }
    }
  }
}
```

Standalone mode (no app running; headless engine):

```json
{
  "mcpServers": {
    "sangam": {
      "command": "node",
      "args": ["C:\\Users\\YOU\\Sangam\\mcp\\bin\\sangam-mcp.js"],
      "env": { "SANGAM_PROJECT_DIR": "C:\\Users\\YOU\\Videos\\my-short" }
    }
  }
}
```

(On macOS/Linux use forward-slash paths.) Restart Claude Desktop after editing
the config. Alternatively package `mcpb/manifest.json` with the `mcpb` CLI for
one-click install (the manifest exposes the project directory as user config).

## Notes for tool callers

- Every time parameter accepts plain seconds (`1.5`) **or** an exact rational
  `{num, den}` in seconds. Outputs always report seconds.
- Token budget: prefer `get_contact_sheet` for surveys, single `get_frame`
  for precision, `quality: "draft"` + small widths while iterating.
- `transcribe` needs the Python ai-worker (`ai-worker/src/sangam_ai`); until
  it is installed the tool returns a structured error with install steps.
- Safety: source media files are never deleted or overwritten; `start_export`
  refuses to overwrite unless `overwrite: true`.
- `run_script` (the escape hatch) is **off by default per project**. It runs
  allow-listed command-API steps — never shell — and only after a human has
  written `<project>/sangam.permissions.json`:
  `{"runScript": {"enabled": true}}`. Nothing in the tool surface can create
  that file; the refusal tells the agent exactly what to ask for. Full
  reasoning in `src/run-script.ts` and `docs/engineering/mcp.md`.
- Four workflow prompts ship with the server (`/shorts_pass`, `/caption_pass`,
  `/rough_cut`, `/verify_edit`) — they appear as slash commands in hosts that
  support MCP prompts.

## Example session (abridged)

```
User: Make a 9:16 short from clip.mp4 with Hinglish captions.

Claude → create_project {"directory": "/home/user/Videos/short1", "name": "Short 1"}
       ← {"ok":true,"projectPath":"/home/user/Videos/short1/project.sangam", ...}

Claude → import_media {"path": "/home/user/Videos/clip.mp4", "copy": true}
       ← {"ok":true,"mediaId":"m_x7Kd92aQ","media":{"kind":"video","durationSeconds":42.5,...}}

Claude → apply_edits {"ops": [{"op": "add_track", "kind": "video"}], "description": "add V1"}
       ← {"ok":true,"autoSnapshotId":"snap_1","results":[{"op":"add_track","created":["t_pQ2m..."]}], ...}

Claude → apply_edits {"ops": [{"op": "add_clip", "track": "t_pQ2m...", "media": "m_x7Kd92aQ",
                               "start": 0, "in": 3.2, "dur": 18}],
                      "description": "lay the good take", "verify": 2}
       ← {"ok":true,...} + [image: 640x1138 frame at 2.000s]

Claude → transcribe {"mediaId": "m_x7Kd92aQ"}
       ← {"ok":true,"words":[{"text":"kya","start":3.4,"dur":0.22,"line":0}, ...],
          "stats":{"wordCount":57,...}}

Claude → add_captions {"words": [...], "style": "karaoke_fill"}
       ← {"ok":true,"captionTrackId":"cap_9dTk...","wordCount":57,...}

Claude → get_contact_sheet {"count": 9}
       ← [image: 3x3 sheet] "contact sheet: 9 tiles, 1278x2274px, ..."

Claude → start_export {"fileName": "short1.mp4", "writeSrt": true}
       ← {"ok":true,"jobId":"job_1","outputPath":".../exports/short1.mp4","note":"poll get_job_status"}

Claude → get_job_status {"jobId": "job_1"}
       ← {"id":"job_1","kind":"export","state":"done","progress":1,
          "result":{"outputPath":".../exports/short1.mp4","durationSeconds":18,...}}
```
