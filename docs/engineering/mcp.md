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

Standalone server: create_project, open_project, get_project_summary,
get_timeline, get_clip, list_media, import_media, apply_edits, transcribe,
add_captions, set_caption_style, get_frame, get_contact_sheet, diff_frames,
render_preview, start_export, get_job_status, snapshot_project,
restore_snapshot, list_snapshots, undo, get_history, check_health,
remove_background (plus enhance_media/enhance_voice/auto_reframe/detect_beats/
find_viral_clips from the AI wave, and tts_voiceover/find_filler_words below).

Live proxy: the same minus get_timeline, get_clip, diff_frames,
list_snapshots and with create/open forwarding to the app.

AI-job tools land in BOTH modes together (the one-command-API rule: the UI,
the standalone server and the live proxy all reach the same `run_ai_job` /
`estimate_ai_job` commands). The two most recent:

- **`tts_voiceover`** (the Doc 02 §6.1 name) — local voiceover from a script,
  Kokoro (Apache-2.0), voices hi_female/hi_male/en_female/en_male, `speed`,
  `text` or `textFile`. It is the one AI tool with **no mediaId**: nothing is
  processed, a script is spoken. `estimateOnly: true` (standalone) or
  `estimate_ai_job {kind: "tts"}` (live) reports `{etaSeconds, backend,
  speech, audioSeconds, words}` without loading a model — and when the answer
  is the mock, `speech: false` plus an explicit `warning` that running would
  produce word-shaped TONE BURSTS, not a voice. Success auto-imports the WAV
  as new media; putting it on the timeline is a separate, ordinary
  `apply_edits add_clip` on an audio track.
- **`find_filler_words`** — Hinglish-aware filler and stutter detection over a
  media item's TRANSCRIPT (pass `words`, or it transcribes first). Returns
  `fillers [{index, text, reason: "filler"|"stutter", start, dur}]` in
  SOURCE-media seconds plus merged `ranges`. It never edits: the caller shows
  the list and applies the cuts with `apply_edits` once the user agrees.
  Ambiguous markers (to, so, na, right, chalo…) need a pause around them
  unless `aggressive: true`.

`estimate_ai_job` (live proxy) now accepts `enhance | background | tts`, and
its `mediaId` is optional because `tts` has no input media.

`apply_edits` op surface now also carries slip_clip, slide_clip, ramp_speed
(piecewise speed ramps — segments read the source continuously) and
add_adjustment_clip (adjustment layers: the clip's fx apply to everything
composited below it for its range).

It also carries the Doc 01 §4.12 timeline grammar (see
`docs/engineering/timeline.md`): `add_marker` / `add_markers` / `set_marker` /
`remove_marker` for sequence markers, `set_marks` for the sequence in/out
marks, `insert_edit` / `overwrite_edit` for three-point editing off those
marks, and `set_track_props` for track lock and mute. No new *tools* were
needed for any of it — they ride the one batched, transactional, validated
edit tool, and `get_timeline` surfaces the results (`markers`, `marks`, and
per-track `muted`/`locked`) because every mode reads `summarizeTimeline`.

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
