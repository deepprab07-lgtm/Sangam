# MCP server — as built (Phase 1)

This is the implementation-facing record of the MCP surface. The planning spec
is `docs/product/02_Sangam_Architecture_MCP.md` §6; this file documents what
actually shipped and where it deliberately extends the plan. Update it when
the tool surface changes.

## Two modes, one engine

The product rule (Doc 02 §2) is that the UI and Claude drive the engine
through the same validated command API. As built, there are three clients and
two MCP modes:

```
                       ┌───────────────────────────────┐
  Sangam UI (React) ──▶│  Engine host (command API)    │
  Claude panel (BYO ──▶│  HTTP 127.0.0.1:5175 + IPC    │──▶ ProjectSession
  key, in-app)         │  apps/desktop/src/host        │    (store+renderer+jobs)
                       └───────────────▲───────────────┘
                                       │ SANGAM_CONNECT_URL (live mode)
                     ┌─────────────────┴─────────────┐
  Claude Desktop ───▶│  MCP server (stdio)           │
  (subscription,     │  mcp/bin/sangam-mcp.js        │
  no API key)        │  live proxy OR standalone     │──▶ own ProjectSession
                     └───────────────────────────────┘    (standalone mode only)
```

- **Live mode** (`SANGAM_CONNECT_URL=http://127.0.0.1:5175`): the MCP server
  is a 26-tool stdio proxy onto the running app's command API. Claude Desktop
  and the user share one live timeline. Frame-shaped results are converted to
  MCP image content. If the app is unreachable, tools return setup guidance.
- **Standalone mode** (no `SANGAM_CONNECT_URL`): the 31-tool server owns its
  own `ProjectSession` — headless editing, no app required.
  `SANGAM_PROJECT_DIR` auto-opens a project.

Both the HTTP dev host and the Electron shell serve the command API on
loopback 5175 (Electron: same handler map as its IPC bridge; `SANGAM_NO_HTTP=1`
disables).

## Liveness protocol (extension beyond the plan)

The command API carries a `poll_state` command returning `{seq, visionSeq,
project}`:

- `seq` increments on every successful document mutation from ANY client.
- `visionSeq` increments on every frame/contact-sheet render EXCEPT those the
  app's own viewer makes (the viewer tags its requests `source: 'ui'`).

The UI polls every 2 s: a `seq` change refreshes the timeline (that is how
Claude Desktop's edits appear while you watch); a `visionSeq` change raises
the red "Claude is viewing this frame" chip (Doc 04's transparency rule,
extended to out-of-process agents).

## Tool inventory

Standalone server (24): create_project, open_project, get_project_summary,
get_timeline, get_clip, list_media, import_media, apply_edits, transcribe,
add_captions, set_caption_style, get_frame, get_contact_sheet, diff_frames,
render_preview, start_export, get_job_status, snapshot_project,
restore_snapshot, list_snapshots, undo, get_history, check_health,
remove_background (plus enhance_media/enhance_voice/auto_reframe/detect_beats/
find_viral_clips from the AI wave).

Live proxy (18): the same minus get_timeline, get_clip, diff_frames,
list_snapshots and with create/open forwarding to the app.

`apply_edits` op surface now also carries slip_clip, slide_clip, ramp_speed
(piecewise speed ramps — segments read the source continuously) and
add_adjustment_clip (adjustment layers: the clip's fx apply to everything
composited below it for its range).

`start_export` (both modes) carries the full Premiere-style option set:
`crf` (quality mode) or `videoBitrateKbps` (VBR), `encoder`
(x264 | h264_nvenc | hevc_nvenc | vp9 — NVENC needs an NVIDIA GPU; there is
deliberately no software HEVC per the license guardrails), `format`
(mp4 | mov | mkv | webm; webm ⇔ vp9), `fps` + `fpsMode`
('duplicate' fast / 'interpolate' = minterpolate optical flow, slow), and
`audioBitrateKbps` / `audioSampleRate` / `audioChannels` (webm forces Opus at
48 kHz). The desktop command API additionally exposes
`get_export_capabilities` (which encoders the local ffmpeg lists) and
`import_lut` / `list_luts` (store uploaded .cube files under
`<project>/luts/` for `color.lut` effects — Claude over MCP can instead
`add_effect` with any absolute .cube path directly).

## Known warts (carried intentionally)

- `get_job_status` on a failed job returns a top-level `error: string`, which
  the shared `isCommandError()` helper would misclassify — job pollers check
  `state` first (documented in apps/desktop host notes; fix scheduled with the
  next contract version bump).
- Caption items are not readable through the command surface (only
  wordCount/firstWords in summaries); the Captions workspace reads
  `project.sangam` via `read_preview_file`. A `get_captions` command is the
  right fix when the contract next changes.
- `apply_edits` cannot forward-reference IDs created earlier in the same
  batch (the engine mints IDs at apply time), so track-then-clip flows are two
  batches.
