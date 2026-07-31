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

## Claude Desktop configuration

Add to `claude_desktop_config.json` (`mcpServers` section). The optional
`SANGAM_PROJECT_DIR` auto-opens a project on launch:

```json
{
  "mcpServers": {
    "sangam": {
      "command": "node",
      "args": ["/home/user/Sangam/mcp/bin/sangam-mcp.js"],
      "env": {
        "SANGAM_PROJECT_DIR": "/home/user/Videos/my-short"
      }
    }
  }
}
```

Alternatively package `mcpb/manifest.json` with the `mcpb` CLI for one-click
install (the manifest exposes the project directory as user config).

## Notes for tool callers

- Every time parameter accepts plain seconds (`1.5`) **or** an exact rational
  `{num, den}` in seconds. Outputs always report seconds.
- Token budget: prefer `get_contact_sheet` for surveys, single `get_frame`
  for precision, `quality: "draft"` + small widths while iterating.
- `transcribe` needs the Python ai-worker (`ai-worker/src/sangam_ai`); until
  it is installed the tool returns a structured error with install steps.
- Safety: source media files are never deleted or overwritten; `start_export`
  refuses to overwrite unless `overwrite: true`.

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
