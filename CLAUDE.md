# CLAUDE.md — Sangam project memory

> **Durable memory.** This file is loaded automatically at the start of every Claude
> session and survives `/compact` — compaction clears conversation history, never files
> on disk. The full planning documents live in `docs/product/` (converted verbatim from
> the source .docx set on 2026-07-31). Read the relevant document before making
> decisions in its area; this file is the map, not the territory.
>
> **Keep this file current:** when a product decision is made or a phase completes,
> update the "Current status" and "Open decisions" sections in the same commit.

## What Sangam is

Sangam (working codename; means "confluence") is a **professional desktop video
editor** — a Premiere Pro-style timeline married to After Effects-class motion
graphics — built from day one to be **operated by Claude through an embedded MCP
server**. Everything can be edited by hand exactly like Premiere, or by asking Claude
in plain language or Hinglish. Claude uses the same command API as the UI and
**visually verifies its own edits** by requesting rendered frames of the result.

Prepared for Prabhdeep, planning draft v1, dated 31 July 2026. The docx set is
"Document 01–05 of 06"; Document 00 (Executive Summary) exists in the series but has
not been added to this repo yet.

**Three pillars:** (1) a real editor, not a wrapper — pro timeline grammar, keyframes,
text animators, masks/mattes, 38 blend modes, Lumetri-class color, Ultra Key-class
keying; (2) an AI suite covering the tedious 80% — Hinglish subtitles, caption styles,
60–90 fps smoothing/upscaling, viral-Shorts extraction, voice cleanup, background
removal, all local on one consumer GPU; (3) Claude as a true co-editor via MCP, with
engine-level vision feedback.

**Personas (priority order):** 1. Hinglish creator (primary wedge), 2. freelance
editor / small studio, 3. motion designer, 4. developer / automation user.

**Product principles:** familiar first (Premiere grammar, never Adobe's skin) ·
Claude can see (tools that change the picture return the picture) · one-click trendy,
fully editable after (AI output = normal timeline objects, never baked) · local-first
(≤5 GB files play without upload; permissive-license local models; cloud opt-in) ·
non-destructive always (originals untouched; agent batches snapshotted + reversible) ·
everything scriptable (UI and Claude share one command API — the moat).

## The 12 priority features (Doc 01 §4)

1. **Hinglish subtitle engine** — Hindi speech → romanized Hinglish, English stays
   English, mid-sentence code-switching handled. Local model: Whisper-Hindi2Hinglish-Apex
   by Oriserve (Apache-2.0, ~5 GB VRAM on faster-whisper); Silero VAD; word timestamps;
   cloud options Sarvam Saarika (₹30/hr) / ElevenLabs Scribe. Premiere cannot do this
   (unshipped 112-upvote request since Sept 2025) — this is the wedge.
2. **Enhance & Smooth (Topaz-class)** — Smooth 60/90 fps + slow-mo (RIFE/Practical-RIFE,
   MIT; Google FILM), upscale (Real-ESRGAN BSD-3), denoise, face detail, Max diffusion
   mode (SeedVR2-3B Apache-2.0, 18–24 GB VRAM or cloud). Honest time estimates; output
   is new media, originals untouched.
3. **Viral moments → auto Shorts (Opus Clip-class)** — transcript → LLM virality
   scoring → PySceneDetect boundary snap → speaker-tracked 9:16 reframe (TalkNet-class
   ASD + MediaPipe) → styled captions. Every Short is a real editable sequence.
4. **Import ≤5 GB per file** — streams from disk, background 720p all-intra proxies,
   GOP indexing, hardware decode (NVDEC/QuickSync/VideoToolbox). The cap is enforced at
   import with a clear message **plus a one-click "make a proxy anyway" path for
   oversized files** — not a hard reject.
5. **Lumetri-class color** — all six sections one-for-one (Basic, Creative, Curves incl.
   Hue-Sat curves, Wheels + match, HSL Secondary, Vignette) + waveform/vectorscope/
   parade/histogram scopes; .cube LUTs (tetrahedral); AI color match.
6. **Ultra Key-class keyer** — exact Premiere parameter model (Matte Generation/Cleanup,
   Spill Suppression) **plus** AI matte with no green screen (SAM 2 Apache-2.0 +
   BiRefNet MIT, tracked).
7. **Transitions tab** — classic set + CapCut-trendy set + GL Transitions port (~70,
   per-file license check) as data-driven `.sgfx` (JSON + WGSL) presets; beat-snap.
8. **Crop & rounded crop** — keyframable L/T/R/B, zoom-to-fill, feather, per-corner
   radius, border stroke, shadow (the podcast-clip look Premiere lacks natively).
9. **UI: Premiere-style, black/white/red** — see Design system below and Doc 04.
10. **After Effects capability set, tiered** — animation core + text animators + shape
    layers + masks/mattes/blends at 1.0; expressions (JS, Claude-assisted) + 3D +
    planar tracking at 2.0. Parity map in Doc 01 §7 is the scope contract.
11. **One-click caption/lyric styles** — Karaoke Fill, Word Pop, Bounce, Neon Glow,
    Bold Chunk, Typewriter, Minimal, Lyric Mode (librosa beat-synced). JSON presets
    driving native per-word text layers — always editable after. HarfBuzz shaping for
    Devanagari + romanized text.
12. **Premiere-grammar timeline** — unlimited V/A tracks, source/program monitors,
    three-point editing, ripple/roll/slip/slide/razor/extend, JKL + Q/W keyboard
    parity, markers, nesting, adjustment layers, speed ramps.

**Recommended additions (Doc 01 §6):** silence & filler removal (incl. Hindi fillers),
auto-reframe all ratios, beat markers, AI background removal/blur, local TTS
(Chatterbox MIT / Kokoro Apache), music ducking + LUFS normalization, project
snapshots/versions, `.sgt` template format, OTIO/SRT/ASS interchange, Magnific MCP +
CC0 stock integration, platform safe-zone overlays, screen recorder (2.0).

**Feature tiers:** MVP (v0.5 alpha) = complete creator wedge — import, Premiere-grammar
timeline v1, Hinglish subtitles + 4 caption styles, silence removal, auto-reframe 9:16,
crop + rounded crop, 20 transitions, export, ~20-tool MCP with get_frame. **Viral
Shorts, Enhance & Smooth, voice enhance, keying and color land at 1.0 (Phase 2), not
in the MVP.** 1.0 = credible Premiere alternative for social work. 2.0 = credible AE
alternative. Explicitly out of scope for v1: full
Advanced-3D/PBR, Content-Aware Fill, multicam, broadcast caption standards, VR, OpenFX
hosting.

## Architecture (Doc 02)

**The one rule:** UI and Claude drive the engine through the **same validated command
API**. Never build the agent path as a bolted-on side door.

- **Stack:** Electron + React + TypeScript UI shell · **Rust engine** process (owns
  document, compositor, media I/O, render jobs) · wgpu + WGSL effect graph (+ Skia for
  vector/text raster) · FFmpeg 8.x **LGPL build, dynamically linked** · HarfBuzz text
  shaping · cpal audio + libebur128 · **Python AI-worker sidecar** (PyTorch/ONNX/
  TensorRT, models downloaded on demand) · MCP server on the official TypeScript SDK
  (stdio, `.mcpb` packaging, optional Streamable HTTP) · JSON project file + SQLite
  caches.
- **Fast path:** Phase 0 builds on TypeScript + FFmpeg CLI + WebGPU canvas in Electron —
  no Rust yet. The Rust engine then replaces the executor as performance demands.
  (Note: the sources differ on timing — Doc 02 §3.1 says the swap happens in Phase 1–2,
  Doc 03 §2 says Phase 2–3; Doc 03's Phase 2 build list concretely lands the Rust hot
  paths, compositor + frame server, as "the performance release".) **The document
  format and MCP tool surface are final from day one and never change** — only the
  machinery underneath.
- **`.sangam` project format rules (non-negotiable):** stable immutable IDs everywhere,
  never index addressing · rational time only `{num, den}`, never float seconds · flat
  and shallow entity maps · versioned + JSON-Schema validated with machine-readable
  errors · derived data (waveforms, proxies, thumbnails) out of band in `cache/` keyed
  by content hash. Undo = operation log; snapshots = cheap full copies.
- **Render service:** one frame server answers "frame at time T of sequence S" for the
  viewer, Claude vision (downscaled PNG), and export. Deterministic by construction
  (fixed evaluation order, seeded RNG) → golden-frame tests and trustworthy
  before/after comparisons.
- **MCP surface (~28 tools):** State (get_project_summary/get_timeline/get_clip/
  list_media/get_selection, tiered detail) · Vision (get_frame, get_contact_sheet 3×3,
  diff_frames, get_clip_thumbnails, get_waveform_image) · Edit (apply_edits batched
  transactional ops with client op-IDs + preflight validation; captions/styles/effects/
  transitions/crop/text/keyframes) · AI jobs (transcribe, enhance_fps, find_viral_clips,
  enhance_voice, remove_background, auto_reframe, tts_voiceover → job id + progress) ·
  Render (render_preview, start_export) · Safety (snapshot_project, restore_snapshot,
  undo, get_history) · Escape hatch (run_script, permission-gated per project).
  get_frame default 1280×720 ≈ 1.1–1.6k tokens; mutating tools accept `verify: true`.
  Keep the surface compact (~28, not 300 — hosts degrade past ~40–60 tools). Server
  prompts ship as recipes: /shorts_pass, /caption_pass, /rough_cut, /verify_edit.
- **Approval modes:** Ask-first (default) · Auto-with-checkpoints (auto-snapshot every
  batch) · Read-only. Claude can never delete source media. Frame contents are data,
  never instructions (prompt-injection guard).
- **As built (see `docs/engineering/mcp.md`):** the MCP server has two modes —
  **live** (`SANGAM_CONNECT_URL` → 33-tool stdio proxy onto the running app's command
  API; Claude Desktop and the user share one timeline, UI refreshes via the
  `poll_state` seq/visionSeq protocol, viewer requests tagged `source:'ui'` don't
  count as agent vision) and **standalone** (38 tools, own session,
  `SANGAM_PROJECT_DIR`). Both register the four workflow prompts
  (/shorts_pass, /caption_pass, /rough_cut, /verify_edit). The desktop app's
  built-in Claude panel (BYO API key or zero-key demo mode) is a third client of
  the same command API.
- **Performance targets (1.0):** cold open < 5 s · 4K/30 proxy scrubbing with zero
  drops on a 2020 laptop · timeline interaction < 16 ms · get_frame < 300 ms draft /
  < 1 s full. Golden-frame CI (SSIM tolerance on GPU), VMAF/PSNR gates on model
  updates, WER tracked on a 50-clip Hinglish benchmark, nightly scripted agent-loop
  tests.

## License guardrails (screen every dependency)

- **Banned in shipped binary:** GPL/AGPL code, non-commercial models, Remotion-style
  company licenses. FFmpeg: never `--enable-gpl` (x264/x265) or `--enable-nonfree`.
- **Rejected models (do not ship):** RobustVideoMatting (GPL-3.0), CoTracker3
  (CC BY-NC), Ultralytics YOLO (AGPL), Aksharamukha (AGPL), madmom models (NC),
  Upscale-A-Video / KEEP (NC), Remotion, Shadertoy default shaders (CC BY-NC-SA).
  Each has a permissive replacement in Doc 02 §7.
- **Patents:** route H.264/HEVC through OS/hardware codecs; prefer AV1 defaults;
  software x264/x265 only as user-fetched optional download (HandBrake pattern);
  counsel before any software HEVC encoder.
- **Trademarks:** "Premiere-style"/"After Effects-class" only as marketing comparisons;
  clone interaction grammar, never Adobe's skin/icons/names.
- May study GPL editors (Kdenlive/Shotcut/Natron), never copy code. Safe pool: OpenCut
  (MIT), LGPL libs, ASWF Apache-2.0 (OTIO, OCIO, OpenEXR).

## Design system (Doc 04)

Black / white / red, disciplined: red means playhead, primary action, active/recording,
Claude presence — nothing else. Tokens: bg `#0E0F12`, panel `#111318`, raised
`#16181D–#1C1F26`, border `#2A2D34`, text `#E8EAED` (bright `#FFFFFF`, muted
`#8A8F98`), red `#E5484D` (deep `#C8102E`, tint `#5A1E22`), success `#7BC67E`.
Inter (UI 13px) · JetBrains Mono (timecode) · Noto Sans Devanagari · caption starter
pack (Anton, Archivo Black, Bebas Neue, Montserrat, Poppins, Teko, Baloo 2) — all OFL.
Lucide icons (ISC); custom icons Claude-drawn SVG in Lucide style. 4px grid, radius
6px, 120–180 ms ease-out, zero animation on the timeline except the playhead.
Seven workspaces: Media, Edit (default), Motion, Color, Captions, AI Tools, Export.
Keyboard: JKL shuttle, I/O marks, Q/W ripple trims, C/V razor/select, Cmd/Ctrl+K razor,
S snap, M marker, ` maximize panel, Cmd/Ctrl+J focus Claude. Total asset budget ₹0
(Google Fonts, Lucide, Claude-drawn SVG, Magnific-generated art, CC0 stock).
Accessibility: red never used for small body text; every red state has a shape/label
cue; reduced-motion mode; externalized strings; Hindi + Hinglish UI at 1.0.

## Roadmap (Doc 03) — the build order

Strategy: **engine and MCP before most of the UI** ("headless editor, Claude as first
user"). Wedge first (creator shorts workflow). Dogfood weekly. 10 alpha users end of
Phase 1, 100 beta end of Phase 2.

**Working assumptions (Doc 03 §1):** solo developer + Claude Code, full-time,
desktop-first (Windows primary, macOS close behind), dev/test machine with an
**NVIDIA RTX 4060-class GPU, 8 GB VRAM** — local-model choices must fit this baseline
(anything needing more, e.g. SeedVR2 Max mode at 18–24 GB, is a cloud path, not a
local default).

| Phase | Duration (solo full-time) | Goal / headline |
|---|---|---|
| 0 · Proof of the loop | ~6 weeks | Claude edits a real video via MCP (~12 tools) and verifies visually; demo video; kill-check on Hinglish ASR quality |
| 1 · MVP app | ~3 months | Usable creator editor + built-in Claude panel; 10 alpha users |
| 2 · AI suite | ~3 months | Enhance, Viral Clips, voice, keying, color v1; Rust engine hot paths; 100 beta users |
| 3 · Motion graphics | ~4 months | AE-class animation, kinetic type, full color/keying parity |
| 4 · 1.0 launch | ~2 months | Onboarding, docs, pricing on, public launch |

Total ≈ 14–16 months solo full-time (8–10 months for a team of 3). **Part-time
contingency:** at ~15 h/week multiply durations by ~2.5 — and in that case treat the
wedge (Phases 0–2) as the whole product for year one; Phase 3 (motion graphics) starts
only if the wedge shows traction. Budget: software ₹0 by design; total cash to 1.0 ≈
₹60k–1L lean.

**First 14 days (Phase 0 start):** Days 1–2 repo + monorepo scaffold, `.sangam` JSON
Schema v1, pick 5 real test videos · Days 3–5 FFmpeg command executor (cut/trim/concat/
crop/export) + frame server v0 · Days 6–8 Hinglish pipeline (faster-whisper + Oriserve
Apex + word timestamps; verify CTranslate2 conversion) + Karaoke caption burn via
libass · Days 9–11 MCP server v0 (get_project_summary, get_timeline, apply_edits,
transcribe, get_frame, snapshot/undo) tested from Claude Desktop via `.mcpb` ·
Days 12–14 first full prompt-only edit, record the demo.

**Planned monorepo layout:** `apps/desktop` (Electron+React) · `engine/` (Rust) ·
`ai-worker/` (Python) · `mcp/` (TS server) · `formats/` (JSON schemas) · `goldens/`
(test projects + frames). CI: lint + unit + golden-frame tests per PR; nightly
agent-loop test; VMAF/WER gates.

**Kill/pivot criteria (agreed in advance):** Phase 0 — if Hinglish captions can't
visibly beat CapCut on real creator audio (local or cloud), pivot to English-first or
stop. Phase 2 — if < 40% of beta users would be "very disappointed" to lose it, narrow
to captions+clips. Any phase — if Adobe ships open MCP + vision-verified agents at
parity, re-evaluate honestly.

## Market & pricing (Doc 05)

**Four verified open gaps (as of July 2026):** (1) no shipping pro editor has an
engine-level MCP surface; (2) every agent editor edits blind — the verify-by-looking
loop exists nowhere at product scale; (3) Hinglish captions are documented unmet
demand with a verified Apache-2.0 model available; (4) post-Topaz anti-subscription
pricing is an open flag to plant. Window ≈ 12–18 months. Key threats: Adobe's closed
in-app agents (public beta June 2026, acquiring Topaz), OpenCut (79.4k★ MIT, Rust
rewrite, MCP on roadmap — closest cousin), the "Cursor for video" startup wave
(largest raise $3.8M).

**Pricing model:** Free tier (full editor, 1080p watermark-free, local Hinglish
captions + 2 styles, 3 AI jobs/day; MCP server free forever) · Creator ₹499–799/mo
India, $12–15/mo global · Studio ₹14,999 / $199–249 **one-time** (Resolve-style
anti-subscription flag) · cloud compute per-minute-of-video, never opaque credits ·
BYO API keys always allowed at zero markup.

## Open decisions (from Doc 05 §7 — unresolved)

- Name/brand: keep "Sangam" or rename (trademark/domain check needed).
- Open-source posture — lean: closed app + free MCP + open `.sgfx`/`.sgt` formats.
- Platform order: Windows-first then macOS (assumed, unconfirmed).
- Ambition: sustainable indie vs. venture-scale (forks at Phase 2).
- First wedge audience: direct access to Hinglish creators for alpha.
- Flagged for Phase-0 verification: CTranslate2 conversion of the Oriserve Hinglish
  model; TalkNet/fast-asd exact license text.

## Document index

| File | Contents |
|---|---|
| `docs/product/01_Sangam_Features.md` | Vision, personas, 12 features fully specced, Claude copilot behaviour, feature tiers, AE/Premiere parity map |
| `docs/product/02_Sangam_Architecture_MCP.md` | Stack decision, `.sangam` format, engine subsystems, MCP tool surface + vision pipeline, model map with licenses/VRAM, guardrails |
| `docs/product/03_Sangam_Development_Plan.md` | Five phases with definitions of done, timelines, budget, KPIs, build-side risks, first 14 days |
| `docs/product/04_Sangam_UIUX_Plan.md` | Design tokens, workspaces/wireframes, Claude panel UX, keyboard map, onboarding, zero-cost asset manifest |
| `docs/product/05_Sangam_Market_Risks.md` | Market size, competitive landscape, four gaps, pricing benchmarks, strategic risks, kill criteria, open questions |

## Current status (update me)

- **2026-07-31:** Product documents 01–05 ingested into `docs/product/`; this memory
  file created.
- **2026-07-31 (later):** **Phase 0 core loop is BUILT and passing.** pnpm monorepo:
  - `formats/` — `.sangam` v1 schema + validation + rational time (16 tests)
  - `engine/` — TS fast path: transactional stable-ID edit ops, ProjectStore
    (undo/snapshots/idempotent batches), ffprobe import, FFmpeg renderer (frame
    server, contact sheets, ASS caption burn in 4 styles, deterministic H.264+AAC
    export with SRT sidecars), source→timeline word remapping (24 tests)
  - `mcp/` — stdio MCP server "sangam", 23 tools incl. vision (get_frame,
    get_contact_sheet, diff_frames, verify-on-edit), job-queued exports, ai-worker
    bridge, MCPB manifest (8 tests)
  - `ai-worker/` — Python: mock + faster-whisper (Oriserve) transcription backends,
    caption line grouping, silence detection (32 tests)
  - CI on GitHub Actions; demo: `node mcp/scripts/demo-loop.mjs <dir>` runs the full
    prompt-only pipeline (import → cut → transcribe → captions → frames → export).
  - Vision-loop validation: frame inspection caught two real bugs (off-frame-grid
    seeks composing black frames; captions unmapped through cuts) — both fixed with
    regression tests. The Phase 0 KPI ("frame-verify catches ≥1 real mistake") is met.
- Known Phase 0 gaps: media paths stored absolute (project-relative pending a
  renderer baseDir); faster-whisper needs CTranslate2-converted Oriserve weights
  (SANGAM_ASR_MODEL). (Rounded-crop rendering: CLOSED in the crop wave below.)
- **2026-07-31 (later still): Phase 1 v0 desktop app is BUILT and visually verified.**
  `apps/desktop/`: Vite+React shell with the Doc 04 black/white/red tokens; engine
  host serving the typed command API over HTTP dev server AND Electron IPC (same
  handler map; `pnpm -C apps/desktop dev:host` + `pnpm -C apps/desktop dev`); Edit
  workspace (media bin, frame-server program monitor with safe zones + preview
  playback, Premiere-grammar timeline v1: scrub/select/move with dashed-red ghost +
  snapping, edge trims, razor, ripple delete, zoom, full Doc 04 §5 keymap); Captions
  workspace (word-chip transcript, style gallery, live styled frame); built-in Claude
  panel (BYO Anthropic key or zero-key demo mode via MockProvider, ask-first/auto
  approval modes, activity feed, frame-check cards, "Claude is viewing this frame"
  chip, auto-snapshot before mutations). 116 tests total (84 TS + 32 Python).
  Playwright/Chromium screenshot verification confirmed the full trust loop
  (plan → approve → execute → frame-verify → attribution) on screen.
- Phase 1 v0 gaps (track lock/mute: CLOSED in the §4.12 wave below); no per-word
  caption chips on the timeline (summary lacks caption extents); no export UI (jobs
  run via Claude panel / MCP); Electron untested in-container (main.cjs is defensive;
  run `pnpm -C apps/desktop add -D electron` on a real machine); Read-only approval
  mode not yet implemented; get_job_status error-shape wart documented in
  apps/desktop/src/host contract notes.
- **2026-07-31 (Phase 2 begun): AI suite v0 + MCP live mode SHIPPED.**
  - MCP live mode: SANGAM_CONNECT_URL turns the MCP server into a proxy onto the
    running app — Claude Desktop (subscription, no API key) and the user share one
    timeline; poll_state seq/visionSeq keeps the UI live (docs/engineering/mcp.md).
  - AI worker modules (docs/engineering/ai-jobs.md): enhance (minterpolate
    smooth60/90, denoise, upscale2x + guarded RIFE/Real-ESRGAN slots), voice
    (two-pass loudnorm profiles), beats (energy-flux + librosa slot), reframe
    (centered 9x16/1x1/4x5 + MediaPipe slot), clips (deterministic Hinglish-aware
    virality heuristics + PySceneDetect slot). 60 Python tests.
  - Host/MCP wiring: estimate_ai_job + run_ai_job commands, job queue, outputs
    auto-imported as new media; MCP tools enhance_media/enhance_voice/auto_reframe/
    detect_beats/find_viral_clips in standalone AND live modes. Found+fixed a
    nested-job deadlock (auto-transcribe inside find_viral_clips bypasses queue).
  - AI Tools workspace UI: six-module rail, honest estimates, job progress,
    silence-removal timeline apply (pure planSilenceRemoval helper).
  - Lumetri color v1: color.basic (temperature/tint/exposure/contrast/saturation)
    renders in frame server + export; unknown effect types ignored forward-compat.
  - 172 tests (112 TS + 60 Python). E2E verified over HTTP: estimate → run beats →
    run enhance → output auto-imported, seq bumped, bin refreshed.
- **2026-07-31 (Phase 2 wave 2): color/key/scopes/export SHIPPED.** Ultra Key v1
  (key.ultra chroma-key via chromakey+despill, alpha through the overlay chain);
  Lumetri scopes (waveform/vectorscope/histogram) engine-side + get_scope in the
  command API and both MCP modes; Color workspace (Basic Correction + Ultra Key
  controls, live scopes); Export workspace (honest presets, CRF tiers, SRT/burn
  toggles, browser save); timeline waveform strips (get_waveform, disk-cached);
  effect lifecycle ops set_effect_params + remove_effect in apply_edits everywhere.
  195 tests (135 TS + 60 Python).
- **2026-07-31 (Phase 2 wave 3): transitions + proxies SHIPPED.** Optional
  transitions map in .sangam v1 (additive; adjacency + handle validation, orphan
  sweep on destructive edits); 20-kind catalog (crossfade/dips/wipes/slides/
  smooths/circles/radial/pixelize/zoom/dissolve/distance) rendered via xfade in
  BOTH the frame server and export (per-track chained runs; audio hard-cut v0);
  add/set/remove_transition ops in apply_edits everywhere; timeline transition
  chips + TransitionControls UI; 720p all-intra scrubbing proxies (make_proxy job,
  draft renders auto-switch, PROXY badge in bin). 209 tests (149 TS + 60 Python).
  Known: formats' id.ts uses node:crypto — browser UI must type-only import from
  @sangam/formats (TransitionControls documents the pattern).
- **2026-07-31 (Phase 2 wave 4): transition audio + slip SHIPPED.** Audio under
  a transition now crossfades (both sides extend dur/2 into handles, equal-power
  qsin fades summed by the shared amix; level continuity within 6dB verified);
  slip_clip op end to end (engine + wire schema, speed-aware, bounds-checked);
  mixed-run transition export covered (transition on one cut, hard cut on the
  next, in one chained run). 213 tests (153 TS + 60 Python).
- **2026-07-31 (Rust milestone 0): persistent decoder PROVEN.** engine-rs/ crate
  (ffmpeg-next on system libav 6.1): MediaDecoder with keyframe seek + roll and a
  sequential fast path (continue forward within 3s instead of re-seeking the GOP).
  tests/parity.rs: byte-for-byte RGB24 parity vs the ffmpeg CLI path incl.
  off-grid timestamps, and 15.9x speedup (7.0 vs 111.5 ms/frame) over
  spawn-per-frame. CI job added. Roadmap in engine-rs/README.md: decoder pool +
  frame service → wgpu compositing parity → swap behind the command API.
- **2026-07-31 (Phase 2 wave 5): LUTs, full Lumetri sections, Premiere-style
  export options SHIPPED** (built to Prabhdeep's Windows-testing feedback).
  - Effects: color.lut (.cube via lut3d, tetrahedral per Doc 01 §4.5),
    color.creative (fadedFilm/sharpen/vibrance), color.curves (5-point master
    luma), color.wheels (3x3 colorbalance sliders), color.vignette — all in
    engine/src/render/effects.ts, rendered in frame server AND export;
    filterPath (Windows path escaping) now lives in effects.ts, exported.
  - Export: ExportRequest grew encoder (x264/h264_nvenc/hevc_nvenc/vp9 — no
    software HEVC by license), crf OR videoBitrateKbps (VBR 1.5x maxrate),
    format (mp4/mov/mkv/webm; webm⇔vp9, Opus 48k), fps 24-120 with fpsMode
    duplicate|interpolate (minterpolate), audio bitrate/rate/channels;
    buildEncodeArgs is pure + unit-tested; impossible combos throw early.
  - Host/MCP: start_export passes the full option set in commands.ts,
    handlers, ProjectSession, standalone MCP AND live proxy;
    get_export_capabilities probes `ffmpeg -encoders` once; import_lut /
    list_luts store uploads under <project>/luts/ (uniquified, header-sniffed).
  - UI: Color workspace rebuilt as collapsible Lumetri-ordered sections —
    Input LUT (upload/browse/remove) + Basic/Creative/Curves/Wheels/Vignette +
    Ultra Key with Remove (useClipEffects generalized to a one-effect-per-type
    slot table incl. remove_effect); Export workspace gained the full options
    grid (format⇔encoder gating via get_export_capabilities, CRF-vs-bitrate,
    fps + interpolation warning, audio) + live estimated file size (pure
    crf-bpp heuristic, exportEstimate.ts); HDR shown but honestly disabled
    (SDR pipeline until the GPU compositor). 262 tests (202 TS + 60 Python).
- **2026-07-31 (editor-feel wave, from Prabhdeep's testing): SHIPPED.**
  - Continuous playback: the Viewer chains 6s render_preview chunks (double-
    buffered prefetch, epoch-guarded, blob URLs revoked) until the sequence
    end; timeline playhead follows via throttled timeupdate; autoplay veto →
    muted retry; decode failure → honest stop+message. Note renderPreview
    still renders the whole sequence per chunk (O(seq) — fix lands with the
    Rust frame service).
  - Drag-drop import: POST /api/upload-media streams dropped files (5 GB cap,
    name-sanitized, staged in cache/uploads then routed through the real
    import_media command; error envelopes → 400); MediaBin is a drop zone
    (Electron path fast-path when File.path exists); bin items draggable.
  - Bin→timeline drag: lanes accept application/x-sangam-media with kind
    matching (audio→A, video/image→V), snapped drop time, duration-sized
    ghost (payload broadcast on 'sangam:media-drag' since dataTransfer is
    unreadable during dragover); empty timeline drop creates the track first.
  - dev:all + host-connection banner + EBUSY fix (project dir moved out of
    vite's watch root) also landed this session. Keyboard shortcuts currently
    DISABLED via src/ui/keyboardShortcuts.ts kill switch (user request).
  - 271 tests (211 TS + 60 Python). Verified in-container with Playwright:
    real DragEvent file drop imports into the bin; chunk chaining unit-tested
    (jsdom); H.264 preview plays in real Chrome/Electron (container Chromium
    lacks the codec — expected).
- **2026-07-31 (crop wave): rounded crop + feather SHIPPED (Doc 01 §4.8).**
  - Engine: roundedMaskSteps() — geq rounded-rect alpha mask + transparent-pad
    gblur feather (yuva444p, plane bitmask 8), applied AFTER the fit scale so
    radius/feather are in output pixels, in the frame server AND export
    (verified by pixel tests: corner transparent, mid-edge intact, feather
    roll-off, mask survives encode). Not applied inside transition windows
    (xfade flattens to yuv420p) — rect crop only there.
  - Format: CropParams grew optional `feather` (additive; schema + zod).
    TimelineSummary clips now carry full `crop` params (additive) so UIs edit
    in place.
  - UI: CropControls in the timeline toolbar when a clip is selected — L/T/R/B
    % sliders, radius/feather px, remove; commits set_clip_props through
    applyOps; red dot marks a cropped clip. Verified live via Playwright
    driving the popover.
  - 275 tests (215 TS + 60 Python). Zoom-to-fill, border stroke and shadow
    (rest of Doc 01 §4.8) wait for the GPU compositor; keyframable crop waits
    for the keyframe system (Phase 3).
- **2026-07-31 (slip/slide wave): SHIPPED.** slide_clip op in engine + wire
  schema (touching prev's out edge and next's in edge follow — track duration
  invariant; slide.prev_collapsed/next_collapsed/no_prev_handle/no_next_handle
  /before_zero errors; non-touching sides slide free, overlap caught by doc
  validation); Slip + Slide tools in the timeline toolbar — body-drag gestures
  with source-handle/neighbor-room clamping computed UI-side, live ±delta
  readout, commit slip_clip/slide_clip through applyOps. Verified live over
  HTTP (slide +1.5 kept track duration; slip moved only the source window).
  282 tests (222 TS + 60 Python). Note: jsdom drag tests must dispatch real
  MouseEvents — synthesized pointerdown has button undefined.
- **2026-07-31 (Phase 2 completion wave): speed ramps, adjustment layers,
  background removal, Rust milestone 1 — ALL SHIPPED.**
  - ramp_speed op: piecewise-constant speed ramps with continuous source
    reading (first segment keeps the clip id; ripple default true; errors
    ramp.past_media_end/bad_speed/bad_dur/no_segments); SpeedControls popover
    in the timeline toolbar (percent + "adjust duration" via single-segment
    ramp); multi-segment ramps via Claude/MCP. Keyframed interpolated ramps
    wait for the keyframe system (Phase 3).
  - Adjustment layers: MediaKind 'adjustment' (virtual singleton media, huge
    nominal dur); add_adjustment_clip op (video tracks only, own track like
    Premiere); frame server applies the layer's fx to the composite below;
    export uses split + fx + enable-gated overlay (works for ANY filter, one
    full-frame branch per layer); pixel-verified in both paths. Layers button
    in the timeline toolbar (new track + 4s clip at playhead, fx via Color
    workspace); 'Adjustment Layer' chip label; bin hides the virtual media.
    Nesting (multi-sequence) deferred — needs a format v2 sequences map.
  - Background removal: sangam_ai.background (remove→transparent VP9 WebM /
    blur / color; rembg+BiRefNet guarded model backend, honest mock matte for
    plumbing; 11 tests) wired as job kind 'background' end to end: host +
    standalone MCP + live proxy (remove_background tool) + AI Tools workspace
    module with backend honesty in the result line. Estimatable like enhance.
  - Rust milestone 1: DecoderPool (per-entry locking, LRU, introspection) +
    sangam-frames stdio frame service (NDJSON header + raw RGB24 framing).
    Bench: 1.9 ms/frame pool scrub, 2.8 ms/frame over stdio vs 108-112
    spawn-per-frame. The concurrency parity test caught+fixed a real
    milestone-0 bug (exact-repeat timestamp served the NEXT frame).
    engine-rs/README.md has the protocol spec.
  - E2E verified over HTTP: ramp splits + adjustment media/clip + background
    estimate/job (mock) + auto-import. 309 tests (229 TS + 71 Python + 9 Rust).
- **2026-08-01 (PHASE 3 STARTED — motion graphics): 4 waves shipped.**
  See `docs/engineering/animation.md` for the full subsystem record.
  - **Wave 1 — keyframe core.** formats/src/animate.ts: Keyframe/Animation,
    6 eases (hold/linear/ease_in/out/in_out/bezier with a bisection cubic
    solver), pure evaluators shared by engine+renderer+UI. doc.animations
    additive to v1; times are CLIP-RELATIVE so animation survives moves and
    trims. Ops set_animation (create/replace/clear, sorts keys, rejects dup
    times + unknown params) and remove_animation; remove_effect sweeps
    orphans. Frame server animates ANY param exactly; export drives
    runtime-commandable options via a de-duplicated per-clip sendcmd script
    and REPORTS anything it had to bake in ExportResult.warnings.
  - **Wave 2 — transform effect.** x/y/scale/rotation/opacity. Position
    rides the compositing overlay so animated motion exports exactly;
    keyframeExpr() compiles curves into ffmpeg expressions (eased segments
    subdivided into 8 linear pieces).
  - **Wave 3 — text layers.** Virtual MediaKind 'text' + add_text_clip +
    text.basic (drawtext on a transparent canvas, filtergraph-escaped,
    position/size/alpha as expressions). Animated opacity fade verified.
  - **Wave 4 — blend modes.** 39 Photoshop/AE-named modes mapped onto
    ffmpeg blend; Clip.blend additive; pads to full frame then blends in
    frame server AND export (enable-gated).
  - Motion workspace UI (keyframe lanes + stopwatch properties) built in
    apps/desktop/src/ui/panels/MotionWorkspace.tsx.
  - 260 tests (26 formats + 96 engine + 18 mcp + 120 desktop), 1 skipped
    (Rust compose parity, pending the milestone-2 binary).
- **2026-08-01 (colour/keying parity wave): Doc 01 §4.5 + §4.6 CLOSED.**
  Full record + every honest deviation in `docs/engineering/color.md`.
  - **`color.hsl_secondary`** — Lumetri HSL Secondary. Key (hue centre/range,
    sat + luma windows, one softness), Refine (median denoise + gaussian blur
    on the matte), Correction (temperature/tint/contrast/saturation/sharpen)
    applied to the keyed region only, plus `showMask` (Premiere's Show Mask —
    so Claude can LOOK at a key through get_frame). Graph is a real branch:
    `split=3` → matte via generated LUT → `alphamerge` → `overlay`, emitted as
    one step string with `;` chain separators, labels scoped per clip id.
  - **`color.hue_curves`** — Hue vs Sat / Hue vs Hue / Hue vs Luma, six
    control points each (R/Y/G/C/B/M) interpolated with a periodic
    Catmull-Rom, baked into a generated 33³ `.cube`. Deviations documented:
    six fixed handles not free point placement, no eyedroppers, neutral
    colours protected below ~15% sat, Luma-vs-Sat and Sat-vs-Sat NOT shipped.
  - **`key.ultra` v2** — Premiere's exact groups: Matte Generation
    (transparency/highlight/shadow/tolerance/pedestal), Matte Cleanup
    (choke/soften/contrast/midPoint), Spill Suppression
    (desaturate/range/spill/luma), plus `output: composite|alpha`. Pedestal +
    matte contrast + transparency collapse into ONE `lut=a=` pass; choke is
    real `erosion`/`dilation` on the alpha plane; highlight/shadow use a `geq`
    (the only pair needing alpha AND luma together) emitted only when asked
    for; desaturate is a generated hue-band LUT. **v1 documents render
    identically** (pixel-test enforced) — v2 engages only when a v2-only param
    is present.
  - **`match_color` command** — analysis only, in the host handler map, the
    standalone MCP server, the live proxy AND the built-in Claude panel's tool
    set. Deterministic mean/std statistics of a 64px sample → `color.basic`
    params + an `explain[]` sentence per slider. Never baked: the caller
    applies the params as a normal editable effect. Round-trip test drives the
    real filter chain and asserts the distance to the reference shrinks ≥40%.
  - **Generated LUTs**: `engine/src/render/luts.ts` (pure) +
    `buildEffect(effect, {lutDir, scope})` returning steps AND `.cube`
    contents, written by a `LutSink` into each render's scratch dir. Chosen
    over `geq` on measurement: `geq` cost ~0.6 s/1080p frame (~18 min for a
    1-minute export); `lut3d` is a C table walk. Cost is 33³ quantisation.
  - **Animation**: `ANIMATABLE` gained `inline` (drive a filter the builder
    already emits in place — Ultra Key's chromakey must stay first) and
    `fixed` (extra static options — `gblur` needs `planes=8`). key.ultra
    tolerance/softness/soften now animate through export via sendcmd; the
    LUT- and branch-backed params bake + warn. Lane table in animation.md.
  - **BUG FIXED: the Temperature slider was inverted.** `color.basic` mapped
    +100 → 10000 K, which ffmpeg renders COOL. Now +100 → 3000 K (warm,
    Lumetri sense). Existing projects graded against the old slider will read
    mirrored on Temperature — called out in docs/engineering/color.md.
  - Color workspace gained Color Match, Hue Curves, HSL Secondary and the full
    Ultra Key groups (+ Default/Relaxed/Aggressive presets, alpha-matte view),
    all through the existing collapsible-Section / useClipEffects slot table.
  - 389 TS tests (26 formats + 162 engine + 21 mcp + 180 desktop) + 3 golden
    cases + 117 Python. New: engine/test/luts.test.ts,
    engine/test/color-match.test.ts, apps/desktop/test/match-color.test.ts.
- §4.5/§4.6 remaining (all needs the GPU compositor or is explicitly deferred):
  Luma-vs-Sat + Sat-vs-Sat curves, free hue-curve point placement,
  eyedroppers (key colour + hue curves), Ultra Key "Color channel" output
  view, sub-pixel choke, shot-comparison split view, per-tone colour match.
- **2026-08-01 (motion-graphics wave): shape layers + text animators SHIPPED
  — Doc 01 §4.10's "shape layers (1.0)" and "text animators (1.0)" CLOSED.**
  Full record + every honest deviation in `docs/engineering/motion.md`.
  - **`shape.basic` + `add_shape_clip`** — a third source-less MediaKind
    `shape` (singleton virtual media, like `text`/`adjustment`). Rectangle
    with PER-CORNER radius, ellipse, polygon and star (point count, inner
    radius), fill colour + opacity, stroke colour + width, position,
    rotation, layer opacity. Geometry is RASTERIZED in TS
    (`engine/src/render/shapes.ts`, pure + memoized, 3x3 coverage over a
    signed-distance field) and written into the render scratch dir as an RGBA
    PNG the way LutSink writes .cube files, then pulled in with a looping
    `movie` source. Chosen on MEASUREMENT: `geq` costs ~250 ms per 1080p
    frame for a rounded rect (and cannot express a star without an unrolled
    even-odd test); the raster is ~19 ms once, 0.24 ms cached.
  - Three ffmpeg gotchas found and documented: a `movie` PNG source emits ONE
    frame, so `loop=0` + `setpts=N/FPS/TB` are what give the branch a time
    axis (without them sendcmd fires once and stops); `overlay` needs
    `format=auto` or it drops alpha and the layer composites as a black box;
    `rotate`'s ow/oh are fixed at config time, so the layer pads to its
    diagonal first. Also proven: **sendcmd reaches filters anywhere in the
    filtergraph**, not only its own chain.
  - **`text.animator` + `add_text_animator`** — After Effects' per-character
    engine. An animator is an EFFECT on the same clip as its `text.basic`, so
    its range-selector numbers are ordinary effect params and `set_animation`
    keyframes them with the existing core — keyframing `selectorOffset` IS
    how text flies in character by character. Selector: start/end/offset,
    units characters|percent, shape square|ramp_up|ramp_down|triangle|smooth,
    easeHigh/easeLow; properties x/y/scale/rotation/opacity/tracking/
    fillColor. Pure maths in `formats/src/textanim.ts` (table-driven tests).
  - **Per-character layout**: `engine/src/render/textlayout.ts` reads the font
    itself (head/hhea/hmtx/cmap) for advances; per-character `drawtext` uses
    `text_shaping=0` so ffmpeg and our measurement agree, and
    `y='(h-lineHeight)/2+ascentPx+dy-ascent'` pins a shared baseline —
    drawtext aligns a run's INK TOP to y, so 'A'/'o'/'g' at one y sit at three
    heights (pixel-tested).
  - **Devanagari is not broken and not faked.** Complex scripts (Indic,
    Arabic, Thai, Hebrew, combining marks) are DETECTED and fall back to a
    single whole-line unit with shaping ON — correct HarfBuzz rendering, the
    animator applies to the line instead of per character, and the reason
    lands in `ExportResult.warnings`. Romanized Hinglish (the wedge) animates
    per character exactly. Word-level granularity was rejected because
    per-word widths would need shaped metrics `hmtx` cannot give.
  - **Export**: per-character state is the RESULT of a selector sweep, not a
    curve, so it is sampled at 30 Hz, compressed (drop points a straight line
    already explains) and compiled into piecewise-linear drawtext
    expressions — exact in the encoded file. Lanes in animation.md.
    Honest limits reported, never approximated: shape size/colours/radii bake
    into the raster; animator fillColor bakes (fontcolor is not an
    expression); **per-character rotation is NOT rendered** (drawtext cannot
    rotate one glyph) — stored, keyframable, and warned.
  - **`add_kinetic_captions`** — Doc 01 §4.11's "JSON presets driving native
    per-word text layers, always editable after": one clip per word with real
    animators, curves timed as fractions of each word's duration. Styles
    kinetic_word_pop / kinetic_typewriter / kinetic_rise. **The eight ASS
    caption styles are untouched** (test-enforced).
  - **Motion workspace** rebuilt around sections: a Layers bar (add text /
    shape layer at the playhead on its own track), Transform + Shape + Text +
    one section per animator, generalized stopwatches and keyframe lanes keyed
    by (effect, param) so two effects sharing a param name never collide.
    Bin hides the virtual text/shape media; timeline chips label them.
  - E2E verified over the real HTTP command API (shape layer + kinetic
    typewriter captions + get_frame) and with a new golden case
    (`goldens/cases/04-kinetic-text.mjs`, 4 frames straddling the selector
    sweep — recorded frames inspected, not just diffed).
  - 538 TS tests (48 formats + 264 engine + 31 mcp + 195 desktop) + 4 golden
    cases + 117 Python. New: formats/test/textanim.test.ts,
    engine/test/shapes.test.ts, engine/test/textlayout.test.ts,
    mcp/test/ops-schema.test.ts, apps/desktop/test/motion-layers.test.tsx,
    plus an end-to-end motion-graphics case in mcp/test/server.test.ts.
- Phase 3 remaining: masks/mattes beyond the rect/ellipse clip mask (bezier
  masks, track mattes), bezier shape paths + gradients/dashes/repeater/trim
  paths, per-character rotation and kerning (need the GPU compositor),
  expressions (2.0), 3D + planar tracking (2.0), graph-editor curve handles
  in the UI.
- **2026-08-01 (renderer correctness wave): three real bugs FIXED.**
  Full contract now in `docs/engineering/rendering.md`.
  - **Crop no longer zooms.** The fit scale runs on the UNCROPPED source, so
    a crop takes a bite out of the layer in place and reveals what is behind
    it (Premiere's Crop). Chain is cut → round → pad back into a transparent
    canvas the size of the fitted layer; radius/feather stay in output pixels.
    `CropParams.zoom` (additive: types, JSON Schema, zod, CropControls) is the
    opt-in that restores scale-to-fill. Golden `crop@1_5` re-recorded — the
    bars clip is now an inset rounded rectangle over the gradient, not a
    full-frame fill. Inside a transition window the reveal is black (xfade
    flattens alpha); the Rust compositor crops before the fit, so it now
    serves only zoom crops and revealing crops fall back to ffmpeg.
  - **Blend operands were inverted.** ffmpeg's `blend` takes the TOP layer as
    its FIRST input; the graph wired `[composite][layer]`, so every asymmetric
    mode (overlay, burn, dodge, subtract, hard/soft light) read upside down.
    Fixed in the frame server AND export. Two follow-on findings: `blend`
    blends the ALPHA plane too, and format negotiation was handing it yuva
    inputs — a grain extract of two opaque layers composited at exactly 50%
    (`format=yuv420p` after the blend pins it); and the export can no longer
    gate with blend's own `enable` (a disabled filter passes its FIRST input,
    now the layer), so it splits the composite and gates an overlay instead.
  - **A non-rational time is now a coded error, and ffmpeg cannot hang.**
    `RenderError` with `render.bad_time` / `bad_params` / `bad_filter` /
    `timeout` / `failed`; all four entry points validate their times, the
    built graph is scanned for NaN/Infinity before spawning, and every spawn
    is bounded (120 s frames, 6 h exports; `SANGAM_FFMPEG_TIMEOUT_MS` /
    `SANGAM_FFMPEG_EXPORT_TIMEOUT_MS`, plus `SANGAM_FFMPEG` to override the
    binary so the timeout is tested against a process that really hangs).
  - 550 TS tests (48 formats + 276 engine + 31 mcp + 195 desktop) + 4 golden
    cases + 117 Python.
- **2026-08-01 (fonts): the app ships its own, and Windows text is FIXED.**
  `assets/fonts/` = Noto Sans + Noto Sans Devanagari (Regular/Bold) + OFL.txt,
  1.7 MB, ₹0 (Doc 04 asset manifest). `engine/src/render/fonts.ts` resolves
  at CALL time — the old default was the literal path
  `/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf`, which does not
  exist on Windows or macOS, so **no title rendered at all on the primary
  target platform**. `resolveFont(text, requested)` keeps the requested face
  when it covers the string, else picks the bundled face leaving the fewest
  characters undrawable, and reports the swap; it runs BEFORE layout because
  per-character advances must come from the font ffmpeg actually uses.
  `SANGAM_FONT_DIR` relocates the bundle for a packaged app.
  - Honest limit: ONE drawtext call means ONE font, and no Noto face carries
    both Devanagari and Latin, so a layer mixing them draws one script and
    boxes the other (warned, never silent). Per-run fallback = split by
    script and draw positioned runs; a renderer change, not a resolver one.
    Devanagari-only titles and romanized Hinglish both resolve cleanly —
    verified by rendering नमस्ते दोस्तों and looking at it.
  - The three kinetic goldens were re-recorded: same words, same pop wave,
    new default typeface. Compared side by side first.
  - 556 TS tests (48 formats + 282 engine + 31 mcp + 195 desktop) + 4 golden
    cases + 117 Python.
- Phase 2 remaining (needs hardware/dedicated sessions — the ONLY items left):
  Rust milestone 3 (effect graph, transitions, non-video layers, the wgpu
  path, then the swap behind the command API); real GPU model backends
  validated on the user's RTX machine (rembg/BiRefNet, RIFE, Real-ESRGAN —
  code paths exist, guarded).
- **2026-08-01 (timeline-grammar wave): Doc 01 §4.12's four remaining gaps
  CLOSED.** Full record in `docs/engineering/timeline.md`.
  - **Markers** — `doc.markers` additive to v1 (id/time/name/color/optional
    dur/optional comment). SEQUENCE-level only, justified in types.ts: clip
    markers must be CLIP-RELATIVE (like animations) or a ripple slides every
    note off its footage, so they arrive additively later. One marker per
    instant is a validation rule (`marker.duplicate_time`, compared by
    rational value) — that is what makes a beat pass idempotent.
    `MARKER_COLORS` has NO red (Doc 04 reserves it for the playhead). Ops
    add_marker (fails on a taken instant) / add_markers (bulk: skips + warns)
    / set_marker / remove_marker. Marker strip above the ruler: click seeks,
    double-click renames inline, right-click deletes, toolbar button + M key
    add at the playhead. **Snapping gained markers** as the 4th candidate
    (clip edge → marker → playhead → whole second).
  - **Beat markers** — `planBeatMarkers` (engine/src/markers.ts, pure) maps a
    `detect_beats` result to ONE `add_markers` op (everyNth for downbeats,
    time window, duplicate collapse, null when empty). Re-running leaves one
    grid. NOT YET WIRED: the AI Tools Beats module and an `addMarkers` option
    on the MCP detect_beats tool (files owned by another agent this session).
  - **Three-point editing** — `doc.marks {in?, out?}` additive (document
    state, not UI prefs: a reload must not move where the next insert lands);
    `set_marks` op; `insert_edit` (splits what straddles the point, ripples
    the target track) and `overwrite_edit` (trims/splits/removes what is under
    the range, tail side keeps source sync). Errors edit.no_marks /
    bad_range / past_media_end / kind_mismatch. I/O keys now commit set_marks;
    toolbar gained Mark In / Mark Out / Clear / Insert (,) / Overwrite (.).
    Source clip = the Media-bin selection (`sourceMediaId` in the store).
  - **Track lock and mute are real** — `set_track_props { track, muted?,
    locked? }`. Lock now gates ONE helper (`assertUnlocked`) that every
    mutating op routes through, including ops addressed by effect/animation id
    (they look up the carrying clip), so the Color workspace cannot dodge it;
    set_track_props itself is deliberately ungated. Mute was already honoured
    in all five renderer track walks but was unreachable — golden case
    `05-track-mute` pins it (bars over a gradient, top track muted → gradient;
    the counterfactual was rendered and looked at).
  - TimelineSummary gained `markers[]`, `marks`, and per-track `muted`/
    `locked`, all OPTIONAL in the type and always emitted — additive, so every
    existing client and test fixture still type-checks. MCP `get_timeline`,
    the host's `get_summary` and the Claude panel all got it for free.
  - +55 tests (formats +6, engine +25 in test/markers.test.ts, mcp +5,
    desktop +19 in test/markers-ui.test.tsx) and a 5th golden case.
- **2026-08-01 (AI reachability wave): `tts_voiceover` + filler removal wired
  END TO END.** Two ai-worker modules built earlier were unreachable from the
  app; both now exist in the UI, the standalone MCP server AND the live proxy
  (the one-command-API rule). Record in `docs/engineering/ai-jobs.md`.
  - **`tts` job kind** — the first SOURCELESS kind (`SOURCELESS_KINDS` in
    mcp/src/ai-jobs.ts): `mediaId` is optional on the wire because a
    voiceover is synthesized from `params.text`/`textFile`, not from media.
    Output is a mono 24 kHz WAV auto-imported as new `audio` media; placing
    it is a separate, ordinary `apply_edits add_clip` (AI Tools workspace has
    a "Place at the playhead" button that adds the audio track first when
    there is none). MCP tool named **`tts_voiceover`** per Doc 02 §6.1.
  - **tts.py gained `--estimate-only` and streamed progress.** The estimate
    reports `{etaSeconds, backend, speech, audioSeconds, words}` without
    loading a model, so the UI says *before* the run that the mock would
    produce word-shaped TONE BURSTS, not speech — and the MCP tool adds an
    explicit `warning` for a text-only client. Long scripts synthesize chunk
    by chunk (sentence ends, 40-word cap) emitting `{"progress"}` on stderr;
    chunks are stitched with the mock's own inter-word gap so the mock's
    output stays bit-identical (test-enforced).
  - **`fillers` job kind** — joins `clips` in `TRANSCRIPT_KINDS`: pass words
    or the job transcribes first via `runTranscribe()` DIRECTLY (never
    `session.transcribe()`, which would deadlock on its own serial queue —
    the find_viral_clips lesson, now shared by both kinds). Result carries
    `autoTranscribed`. MCP tool `find_filler_words`; it detects and never
    edits.
  - **`planCutRemoval`** (apps/desktop/src/ui/hooks/fillerOps.ts) — pure, and
    reuses `planSilenceRemoval` for the source→timeline mapping, but compiles
    the plan into **ONE transactional apply_edits batch**: trim_clip (the
    original clip becomes its first kept segment, keeping id + effects +
    speed), add_clip per later segment at its final rippled position,
    move_clip for what follows, delete_clip for an all-filler clip. No op
    forward-references a minted id and every position is final, so nothing
    overlaps mid-batch. Honest limits, reported: a speed-ramped clip needing
    >1 surviving segment is SKIPPED (add_clip cannot set speed), and effects
    stay on the first kept segment. Silence removal keeps its split path.
  - Fillers UI lists every hit with its reason and lets the user drop
    individual ones before applying — no blind pass over someone's speech.
  - Verified live over the real HTTP command API (not just unit tests): tts
    estimate (mock, speech:false) → job → WAV auto-imported (8.694s audio) →
    placed at the playhead; fillers on a real Hinglish word list found
    matlab/umm/karte(stutter) → one apply_edits batch → 4 contiguous segments
    totalling 8 − 1.2s, and `get_frame` at 3.0s renders source 4.2s exactly
    as the new in-points require.
  - 651 TS tests (54 formats + 307 engine + 45 mcp + 245 desktop) + 125
    Python. New: apps/desktop/test/fillerOps.test.ts (replays every plan
    through the REAL wire schema + engine applyEdits).
- **2026-08-01 (MCP surface wave): the five unbuilt Doc 02 §6.1 items CLOSED.**
  Full record in `docs/engineering/mcp.md` (tool table + design sections).
  - **`get_selection`** — selection now lives in the **engine host process**
    (`HostState.selection`), not the document (clicking a clip must not dirty
    `.sangam` or create an undo entry) and not the React store alone (no other
    client can read React). The UI REPORTS with the new `set_selection`
    command; agents READ with `get_selection`. `set_selection` is deliberately
    not an MCP tool (agents read the cursor, they don't move it) and does not
    bump `seq`. Standalone mode has no UI, so it answers `hasSelection:false`
    with a note saying why instead of inventing one; stale clip ids come back
    in `staleClipIds`. **Still to wire:** one debounced `invoke('set_selection',
    …)` in `apps/desktop/src/ui/store.tsx` (owned by the UI side that session).
  - **`get_clip_thumbnails` + `get_waveform_image`** — the UI-only host
    commands became real vision tools in BOTH modes, sharing one implementation
    with the UI (`ProjectSession.filmstrip` / `.waveformImage`). They read the
    clip's own SOURCE footage through its in-point/speed (what `get_frame`
    cannot show), tile into ONE png (default 5×240 px — cheaper than a frame),
    report both clocks per tile, and BUMP `visionSeq` so the "Claude is
    viewing" chip fires. The UI's `get_media_thumbnail`/`get_waveform` stay out
    of that set on purpose (they fire on every render).
  - **`run_script`** — the escape hatch: an ordered list of ALLOW-LISTED
    command-API steps with `${0.results.0.created.0}` references between them.
    Not shell, not eval (that would be RCE in an app steered by transcripts and
    frame contents). It grants composition, never new reach — every allowed
    command is already a tool — and source media is safe by construction
    because no command in the API deletes or overwrites a file. OFF unless a
    human writes `<project>/sangam.permissions.json`; no tool can write it; the
    refusal is machine-readable and names the file. One snapshot for the whole
    script, stops at the first failure, no recursion, capped step count.
  - **Four prompts** (`mcp/src/prompts.ts`) in both modes: /shorts_pass,
    /caption_pass, /rough_cut, /verify_edit — encoding THIS codebase's proven
    loops (inspect first, snapshot before a destructive pass, batch small,
    remapFromMedia, stop when the backend is a mock, look afterwards).
  - **Tool count: 28→32 live, 33→37 standalone.** Under Doc 02's ~40–60
    degradation line but no longer comfortable: the next addition should
    compound the eight AI-job tools into `run_ai_job` (−6). Written up in
    docs/engineering/mcp.md.
  - 681 TS tests (54 formats + 307 engine + 68 mcp + 252 desktop) + 5 golden
    cases + 125 Python. New: mcp/test/run-script.test.ts; e2e verified through
    the REAL live proxy against a REAL running host (selection round-trip,
    filmstrip inspected by eye, run_script refused then composing a text layer
    onto a track minted in step 0).
- **2026-08-01 (Doc 01 §6 wave): OTIO export, the `.sgt` template format and
  music ducking — all ENGINE-side, none wired to a command yet.** Records in
  `docs/engineering/interchange.md`, `templates.md` and `audio.md`.
  - **OTIO export** (`engine/src/interchange/otio.ts`, `toOtio`/`writeOtio`).
    Hand-written schema, **no dependency** — OTIO is ASWF Apache-2.0 so the
    licence screen allows it, but the reference implementation is Python/C++
    and routing a pure data transform through the ai-worker sidecar would add
    a `pip install` to the one feature that must always work offline. We emit
    nine schema types; rational time maps EXACTLY (`RationalTime {value,rate}`
    is `{num,den}` renamed). Maps: tracks/clips/gaps (OTIO tracks are
    contiguous, so holes are explicit `Gap.1`), `file://` ExternalReferences,
    `LinearTimeWarp` for speed, transitions BETWEEN items with dur/2 offsets,
    markers with colour+comment, muted → `Track.enabled=false`, text/shape/
    adjustment layers → named `MissingReference` placeholders.
    **Drops, all counted and named** in `result.dropped[]`: every effect,
    animations, captions (→ export SRT), crop/mask/blend/volume, non-dissolve
    transitions (OTIO names only `SMPTE_Dissolve` → `Custom` + metadata),
    relative paths, off-frame-grid edits. **Export only — not a round trip**,
    stated in `roundTrip:false` and in the file's own metadata. Verified by
    the real `opentimelineio` 0.18.1 re-parsing our output
    (`engine/scripts/verify-otio.mjs`, dev-only, skips when absent).
  - **`.sgt` templates** — format in `formats/src/template.ts` (types,
    `SGT_SCHEMA_V1`, `validateTemplate`, parse/serialize), operations in
    `engine/src/template.ts`. Same non-negotiables as `.sangam`; one extra
    rule: **a template carries no media files** — every clip is either a
    virtual layer (text/shape/adjustment) or a MEDIA SLOT. Slots are
    text/color/number/media with a stable `key`, a `label`, a `default` (never
    for media) and either effect-param `targets` or `clips`.
    `createTemplate(doc, {clips})` rebases to 0, copies effects+animations+
    whole-cut transitions, derives media slots per MEDIA ITEM, text slots per
    `text.basic`, and **colour slots grouped BY VALUE** so one slot re-brands
    every layer using that colour. `instantiate_template` is ONE op because a
    batch cannot reference an id a previous op minted: it mints a full id map
    (`tt_/tc_/tfx_/tan_/ttr_` → fresh doc ids) BEFORE writing and rewrites
    every reference through it, so two instantiations share nothing — proven
    by asserting each animation and its carrying clip belong to the same
    instance, not merely that ids differ. Golden case `06-template` renders a
    hand-authored template with all three slot kinds filled.
  - **Music ducking** — new `audio.gain` effect (dB, keyframable) because
    `doc.animations` drives EFFECT params and `clip.volume` is not one. Renders
    as `volume='pow(10\,expr/20)':eval=frame`, i.e. EXACT through export
    (registered in `EXPRESSION_DRIVEN`, never baked). `duck_audio` op writes
    the effect + an ordinary keyframe curve onto the MUSIC clip and stops —
    **editable keyframes, never a rendered stem**; idempotent (one gain per
    clip, curve replaced not stacked). Speech comes from the transcript or the
    silence pass (`speechFromWords` / `speechFromSilences`), never a third
    detector. Defaults, all parameters: −12 dB duck, 0 dB base, 0.25 s attack,
    **0.6 s release (always slower than the attack)**, 0.15 s lead-in, 0.25 s
    hold, 1.2 s phrase merge — plus a SECOND merge pass when two expanded
    windows are closer than release+attack, which is what stops the pump.
    Proven in the encoded file with `volumedetect`, not just in the document.
  - **`ExportRequest.loudnessTargetLufs`** (+`loudnessTruePeakDb`, default
    −1.0): single-pass `loudnorm` + the mandatory `aresample` on the mixed
    programme (−14 YouTube / −16 Apple / −23 EBU). The two-pass measured
    version stays in `sangam_ai.voice`.
  - 769 TS tests (71 formats + 374 engine + 68 mcp + 256 desktop) + 6 golden
    cases + 125 Python. New: `formats/test/template.test.ts`,
    `engine/test/{template,ducking,otio}.test.ts`.
- **2026-08-01 (Doc 01 §6 wiring wave): all four now REACHABLE.** Records in
  `docs/engineering/{interchange,templates,audio,mcp}.md`.
  - **`export_otio`** — host command + `ProjectSession.exportOtio` (ONE
    implementation shared with the standalone server) + an MCP tool in BOTH
    modes + a *"Send to Resolve / Premiere (.otio)"* button in the Export
    workspace. **Synchronous, not a job** (a pure document walk, milliseconds)
    and **uniquified, never overwritten** (`timeline.otio`, `timeline_2.otio`).
    The tool's text result carries `dropped[]` **verbatim** — one line per drop,
    then the raw payload — because what could not cross into OTIO is as much
    the deliverable as the file; the UI shows the same list instead of a
    success tick. Shared formatter: `mcp/src/otio-report.ts`.
  - **Templates** — store in `mcp/src/templates.ts`
    (`<project>/templates/*.sgt`). `instantiate_template` rides `apply_edits`
    everywhere, and **`template` is a reference string** (file name / id /
    name, case-insensitive) that the HOST resolves via `resolveOps`, the
    pre-pass every apply_edits entry point now runs — so an agent never pastes
    a 10 kB design into an op. An inline `.sgt` object is still accepted (same
    field, a union). **An unknown reference LISTS what is there**, which is the
    discovery path and is why `create_template` / `list_templates` stayed
    UI-only host commands (the `get_waveform` precedent) instead of two more
    tools. Saving uniquifies rather than overwrites.
  - **`duck_audio`** in the wire schema (seconds→rationals for `speech[]`, the
    seven knobs omitted when unset so the engine owns the defaults; an empty
    `speech` list passes through so the caller gets the coded `duck.no_speech`).
    No new tool.
  - **Loudness on export** — `loudnessTargetLufs` / `loudnessTruePeakDb`
    through `commands.ts`, the host, `ProjectSession.startExport` and both MCP
    `start_export` paths; Export workspace offers Off (default) / YouTube ·
    Spotify −14 / Apple Podcasts −16 / Broadcast EBU R128 −23, named by
    PLATFORM rather than by number.
  - **UI placement: Templates live in the MOTION workspace**, directly under
    the Layers bar (`TemplatesPanel.tsx`). A `.sgt` carries no media by format
    rule — it is text/shape layers, effects and keyframe curves with slots — so
    it is the multi-layer version of the "Text layer / Shape layer" buttons it
    sits beneath. The Media workspace's whole vocabulary (poster frames,
    duration, resolution, proxy, usage) describes properties a template does
    not have.
  - **Tool count: 38 standalone / 33 live** (+1, `export_otio`). Three of the
    four features landed with no tool slot at all.
  - 803 TS tests (71 formats + 374 engine + 90 mcp + 268 desktop) + 6
    golden cases + 125 Python. New: `mcp/test/templates-store.test.ts`,
    `apps/desktop/test/templates-ui.test.tsx`, plus host and MCP-server cases.
    Verified over the REAL running host (`dev:host` on 5175, not just unit
    tests): `export_otio` reported `effects(1) / animations(2) / captions(1)`
    with a sentence each and uniquified on the second click; `create_template`
    → `list_templates` → `instantiate_template` **by name** placed the design
    and `get_frame` at 5.2 s shows the filled text slot in the filled accent
    colour.
- **2026-08-01 (Magnific/stock wave): `import_media_from_url` SHIPPED — Doc 01
  §6's "directly into the media bin" now has its enabling piece.** Full record
  (threat model, decision table, worked loop, stock-search scoping) in
  `docs/engineering/mcp.md`.
  - **The gap it closes:** there were exactly TWO ways to get bytes into a
    project — a local filesystem path or a browser upload — so an agent
    holding a generated image URL could do neither. Image/audio generators
    hand back a URL; without this that URL was a dead end.
  - **One command, ending where every import ends.** The download is the only
    new behaviour; the bytes then go through the SAME `import_media` path a
    dragged file takes (ffprobe, 5 GB cap, uniquifying copy into `media/`, id
    mint), so a downloaded asset is indistinguishable from a dropped one.
  - **Treated as the security surface it is** (`mcp/src/url-import.ts` header
    is the full reasoning; the premise is that an agent may act on a URL it
    read out of a transcript or a frame, per Doc 02 §10): **https only** ·
    **no loopback/private/link-local/CGNAT/reserved addresses**, v4+v6 incl.
    IPv4-mapped, DNS-resolved with EVERY address checked (one bad address
    blocks the name — that is a rebinding attempt, not a coincidence) ·
    **redirects followed by hand, capped at 5, re-checked per hop** (a public
    URL that 302s to 127.0.0.1:5175 is the obvious bypass) · **the size cap
    enforced DURING the stream** (Content-Length only refuses early and is
    never trusted; default 512 MB, ceiling 5 GB) · **Content-Disposition
    IGNORED COMPLETELY** and the name derived by us through a whitelist
    sanitizer · extension from an allow-list, never off the wire · a wall
    clock · **any partial download deleted** · no URL credentials · **the
    response body never echoed** (a non-2xx reports the status only — echoing
    it would turn a blocked-by-luck SSRF into an exfiltration channel) · GET
    only, no caller headers, no cookies. Residual DNS-rebinding TOCTOU is
    documented rather than hidden (undici cannot pin a socket to a checked IP).
  - **`SANGAM_ALLOW_LOCAL_URL_IMPORT=1`** (host env) relaxes the scheme+host
    checks for local dev and tests. An env var on purpose, like `run_script`'s
    permission file: **no command in the API can set it**, so an agent cannot
    enable it for itself. `import_media_from_url` is deliberately NOT in
    `run_script`'s allow-list.
  - **TWO REAL BUGS found by the tests.** (1) **`ffprobe` exiting 0 is not
    proof of media** — ffmpeg's `image2` demuxer is chosen by FILE EXTENSION,
    so a shell script served as `image/png` probes "successfully" as an image
    with width 0/height 0 and would have landed arbitrary bytes in `media/`.
    `importMediaFromUrl` now probes BEFORE importing and rejects a picture
    with no pixels (URL path only — a file the user picked themselves is
    theirs). (2) **A failed probe left an orphan in `media/`**:
    `ProjectSession.importMedia` copies before it probes and never rolled the
    copy back, so every failed import — including the existing drag-drop and
    upload paths — left an unreferenced file on disk. Fixed in `importMedia`,
    so all three paths benefit.
  - **UI:** Media workspace gained a URL row (paste → Import from URL). The
    BROWSER never fetches — the host does, through the command API, which is
    what keeps every guard in one place; host refusals are shown verbatim
    ("only https:// URLs can be imported", not "import failed").
  - **CC0 stock search: deliberately NOT BUILT**, scoped and written up
    instead. Pexels/Pixabay both need a per-developer API key we must not ship
    (extractable, per-key rate limits, ToS), and **the agent already has stock
    search** — Doc 01 §6's own framing is "through the Magnific MCP tools you
    already use", and that server ships `stock_search`/`stock_download`. With
    `import_media_from_url` in place, "find a CC0 sunset b-roll and put it in
    the bin" already works. What a first-party version would take is listed in
    mcp.md; the thing we must not ship is a search box that silently returns
    nothing.
  - **Tool count: 39 standalone / 34 live** (+1). It could not be compounded
    away: not an edit op (it produces media, it does not change the document),
    and not UI-only (an agent holding a URL is the whole use case).
  - The Doc 01 §6 loop is documented as a worked example in mcp.md:
    `get_frame` → the model's own image tools → `import_media_from_url` →
    `apply_edits add_clip` → `get_frame` to LOOK. Sangam generates nothing
    itself, by design (Doc 04 §7's ₹0 asset budget reuses the account the user
    already has). Honest limit: `.svg` is accepted but an LGPL ffmpeg has no
    SVG decoder, so SVG imports fail the probe — ask the generator for a PNG.
  - Verified over the REAL running host (not just unit tests): the full loop
    (import by URL → place → `get_frame`, frame inspected by eye), and every
    refusal code with the dev switch OFF (`url.blocked_host` for 127.0.0.1 /
    localhost / 169.254.169.254 / 192.168.1.1, `url.scheme` for http and
    file://, `url.credentials`).
  - 834 TS tests (71 formats + 374 engine + 112 mcp + 277 desktop) + 6 golden
    cases + 125 Python. New: `mcp/test/url-import.test.ts` (20 cases against a
    REAL local HTTP server — redirect chains, a chunked flood with no
    Content-Length, a body that never ends, a 500 whose secret body must not
    leak) and `apps/desktop/test/url-import-host.test.ts` (7 cases through the
    handler map and the HTTP dev server).
- **2026-08-01 (nesting wave): `.sangam` v2 — MANY SEQUENCES, and a clip can
  play one. Doc 01 §4.12's last item, and the last thing in the planning
  documents that needed a format change.** Full record in
  `docs/engineering/timeline.md § Wave 3`.
  - **Format v2.** `doc.sequences: Record<SequenceId, Sequence>` (flat map) +
    `doc.activeSequence`. A `Sequence` holds the four fields that used to sit
    at the document root, unchanged in shape: `settings`, `tracks`,
    `captionTracks`, `marks`. Everything else STAYED a project-wide flat map —
    `media`, `clips`, `effects`, `transitions`, `animations`, `markers` — since
    each already carries the id that scopes it (a clip names its track, a track
    lives in exactly one sequence, so **a clip's sequence is derived, never
    stored twice**). `Marker` gained `sequence`: exactly one of `clip` or
    `sequence` is set (`marker.bad_scope`); markers stayed flat because
    `set_marker`/`remove_marker` address by id.
  - **Migration: bump the version and convert on load.** The two alternatives
    (additive-optional `sequences?`, or an accessor hiding both shapes) were
    rejected in writing — both leave two code paths through the most-tested
    part of the system forever. `migrateDocument` runs inside
    `ProjectStore.load` before validation: pure, total, deterministic (fixed id
    `s_main`, so two machines migrate a file identically) and lossless. We read
    v1 and always WRITE v2; the one-time upgrade is stated rather than hidden.
    **Proof, not assertion:** the real `dev-project/project.sangam` (v1) loads
    and summarizes, and **all seven pre-existing goldens still match
    byte-for-byte (mean 0.00)**.
  - **A nest is MEDIA, not a Clip variant** — `MediaKind 'sequence'` +
    `MediaItem.sequence`, the way Premiere and Resolve model it. So `in`,
    `dur`, `speed`, crop, fx, blend, masks, transitions and three-point editing
    all work on a nest with no special case. `media.dur` stays the nominal 24h:
    storing the inner length would be a second copy of a fact that goes stale
    and could invalidate outer documents on an inner trim. `add_nested_clip`
    sizes the CLIP instead; past the inner end a nest reads black (Premiere
    does the same).
  - **Cycles and depth refused AT THE OP**, before anything is written, with
    the loop written out (`sequence.cycle`: `s_main → s_a → s_main`) — never a
    stack overflow at render time. One gate, `assertNestPlaceable`, on every
    path that can put a nest on a track. `MAX_NEST_DEPTH = 4`, measured from
    BOTH directions (height above + depth below), with the cost model as the
    reason: on the ffmpeg path each level is one extra full render per frame
    (get_frame's 300ms/1s budget is spent by level 3) and one generation of
    lossy re-encode on export. The Rust compositor deletes that cost model —
    that, not a complaint, is the trigger to raise the number.
  - **`move_clip` refuses to cross sequences** (`move.cross_sequence`): the
    only way a plain move could create a cycle, and times mean different things
    on the two sides.
  - **Render cost, written down rather than discovered.** Frame server:
    recursive `renderFrame` of the inner sequence into the scratch dir, pulled
    in as a still — one extra ffmpeg process per nest per frame. Export: each
    DISTINCT nested sequence is exported to an intermediate mp4 (CRF 14, deduped)
    and its media entry rewritten to that file, so the ordinary graph handles
    it — one extra encode+decode per nest and one generation per level; inner
    warnings surface prefixed in the outer `ExportResult.warnings`. Correct and
    slow, by design, until engine-rs milestone 3.
  - **What an agent sees:** ONE sequence in full (the open one unless asked) +
    `sequences[]`, ~15 tokens each (`id, name, w, h, fps, duration, counts,
    active, nests, nestedIn`). Nest clips carry `nestOf`. Reading/rendering
    another sequence is an optional `sequence` ARG (id or name) on
    get_project_summary/get_timeline/get_frame/get_contact_sheet/get_scope/
    render_preview/start_export/export_otio. **Tool count UNCHANGED at 39
    standalone / 34 live** — sequences ride `apply_edits` and the summary index.
  - **`activeSequence` lives in the DOCUMENT**, not host state (where selection
    lives): the selection argument is about frequency (hundreds of clicks a
    minute), switching sequences is a few times an hour like `marks`; a reload
    must reopen the timeline you were in; and one source means the UI, the
    Claude panel, the live proxy and standalone all agree with no new command.
    Cost accepted: it dirties the project and lands in undo. There is
    deliberately NO "main" sequence — peers, not a hierarchy.
  - **UI:** sequence tab strip above the timeline toolbar (+ new sequence),
    nest chips labelled `"<name> (nest)"`, double-click a nest to open it.
  - 954 TS tests (87 formats + 422 engine + 117 mcp + 328 desktop) + 8 golden
    cases + 125 Python. New: `formats/test/sequences.test.ts`,
    `engine/test/nesting.test.ts` (4 of them real renders),
    `apps/desktop/test/sequences-ui.test.tsx`,
    `goldens/cases/08-nested-sequence.mjs`.
- **2026-08-01 (loose-ends wave): explicit ffmpeg resolution + the sequence
  passthrough — the two follow-ups the nesting and packaging waves flagged.**
  - `engine/src/render/bin.ts` exports `ffmpegBin()`/`ffprobeBin()`, read at
    CALL time (tests point them at a stub; the host resolves after import).
    EVERY TypeScript spawn now routes through them — renderer, colour match,
    prober, `mcp/src/ffmpeg.ts`, the MCP health check, the host thumbnailer.
    Before this only the renderer read `SANGAM_FFMPEG` and the rest spawned
    bare names, so ffmpeg-runtime's PATH prepend was load-bearing and a PATH
    entry ahead of ours could hand a caller a DIFFERENT build from the one
    the app reported. The prepend stays for the ai-worker (a child process
    with its own idea of ffmpeg). Verified by pinning `SANGAM_FFPROBE` at a
    stub: the failure names the absolute path it really spawned.
  - **`sequence` (id or exact name) now rides `get_summary`, `get_frame`,
    `get_contact_sheet`, `get_scope`, `render_preview`, `start_export`,
    `export_otio`** — wire types, host handlers, and the live proxy's tool
    schemas. Purely a wire-level omission: `SequenceScoped`,
    `summarizeTimeline` and `ProjectSession` already took it. Why it matters:
    app and agent share ONE document, so `set_active_sequence` moves the
    user's workspace under them — reading another timeline must never do
    that. Host test asserts the open sequence is unchanged afterwards.
  - 955 TS tests (87 formats + 422 engine + 117 mcp + 329 desktop) + 8 golden
    cases + 125 Python.
- **2026-08-01 (timeline wave 4): Doc 01 §4.12 is CLOSED** — the last three
  items. Full record in `docs/engineering/timeline.md § Wave 4`.
  - **Marquee selection** — the SELECT tool's EMPTY-LANE-SPACE drag, the one
    surface no gesture owned (chips stop propagation, the ruler owns scrubbing,
    drops are HTML5 drag events), so it steals nothing and razor/slip/slide
    keep their meaning. Shift adds, a click with no drag clears, touching is
    enough. **A locked track's clips stay OUT** (every batch op a selection
    feeds is rejected wholesale by `track.locked`) and the panel says how many.
    NO new op: a selection is host state and already rides
    `set_selection`/`get_selection`. Pure geometry in `ui/hooks/marquee.ts`.
  - **Multi-clip trimming** — every selected clip's matching edge moves by the
    same **DELTA** (a set spread over time cannot share an instant; linked A/V
    keeps the opposite same-INSTANT rule, and the plan emits ONE op per link
    group so the two never collide). The delta is **clamped to what every
    member can take and the readout says `limited`** — the alternatives
    (trim-what-fits, or refuse after a 200px drag) were rejected in writing.
    The clamp is not a substitute for the engine: every op carries an absolute
    `to`, so a stale summary still fails the WHOLE batch. `ripple` orders the
    batch right-to-left. Honest limit: a contiguous run cannot be extended into
    itself (the neighbour really is in the way). `ui/hooks/trimOps.ts`.
  - **A/V at placement** — `add_clip`/`insert_edit`/`overwrite_edit` gained
    `linkAudio?: boolean` (+`audioTrack?`): picture where you asked, sound on an
    audio track (reused, or created and warned — never overwriting), the two
    LINKED. A bin drop sends it and so can Claude: one option, one code path.
    OPT-IN on purpose (it touches a track the op never named and can fail for
    reasons the caller never mentioned; flipping the default would change what
    add_clip has always meant). Every decline is reported — no audio stream,
    already audio, or a NEST (it carries its own mix).
  - **`Clip.streams` ('video'|'audio', absent = both)** — additive, and
    load-bearing: the renderer's audio walk covers video tracks too, so without
    it a split pair mixes the take TWICE. **Counterfactual measured: exactly
    +6.0 dB.** Read through `clipHasPicture`/`clipHasSound` in
    engine/src/timeline.ts (all five walks), validated
    (`clip.no_such_stream`), reported in the summary.
  - **BUG FIXED (shipped in wave 2): Cmd/Ctrl-click did not multi-select.** The
    chip's pointerdown replaced the selection, so the click toggled off what it
    had just selected; Shift-click extended from the wrong anchor. Invisible to
    jsdom, whose `fireEvent.click` sends no pointerdown — found by driving
    Chromium. The regression test dispatches all three events.
  - 1003 TS tests (88 formats + 434 engine + 119 mcp + 362 desktop) + 8 golden
    cases + 125 Python. New: `engine/test/av-link.test.ts` (incl. two real
    renders), `apps/desktop/test/marquee-trim.test.ts`. Verified in the REAL
    app with Playwright: a marquee mid-drag catching a linked V/A pair across
    two rows, a two-clip trim with two ghosts, and a clamped drag reading
    `Trim +8.50s · 2 clips · limited`.
- **2026-08-01 (i18n wave 2): Doc 04 §8's "externalized strings, Hindi +
  Hinglish UI" is CLOSED for the editor chrome.** `apps/desktop/src/ui/i18n.ts`
  went 523 → **773 keys** (+250), complete in all three catalogues (`missingKeys` is
  empty for `hi` and `hi-Latn`, test-enforced).
  - Converted: ClaudePanel (incl. the starter chips, which are SENT in the UI
    language — asking in Hindi IS the product, so `MockProvider`'s demo matcher
    learned `कैप्शन` too), Timeline (title, every tool tooltip, layer chips,
    marker strip, trim/slip/slide readouts, all twelve refusals), MediaBin,
    MediaWorkspace, ExportWorkspace, Onboarding's capability lines, TrackHeader,
    CropControls, SpeedControls, TransitionControls, and the two helpers
    everything else routes through — `hooks/errors.ts` and `hooks/useAiJob.ts`
    — plus `hooks/fillerOps.ts`'s plan warnings.
  - **`tNow(key, vars)`** (new, in i18n.ts) is the non-render translator:
    `useT()` needs a component, and an error formatter called from a catch
    block or a pure planner has none. It reads the preference at call time,
    which is also the honest behaviour — the sentence is fixed at the moment
    the failure happened.
  - **What deliberately stays English, and why.** (1) `apply_edits`
    DESCRIPTIONS ('razor at playhead', 'trim 2 clips (in)') — they land in the
    document history `get_history` serves to agents, so they are a log, not
    chrome. (2) Machine-readable payloads: an `ApiError.code`, the engine's own
    message, op and command names. `error.withCode` ('{code}: {message}') is
    therefore identical in all three catalogues and says so. (3) Parity
    vocabulary — the 20 transition names, Ultra Key, LUT, CRF, MP4, LUFS.
    (4) DEFAULT SEQUENCE NAMES ('Sequence 2'), because the MCP `sequence` arg
    addresses a sequence by NAME; marker names ARE translated, because nothing
    addresses a marker by name.
  - **The Hindi UI now ships its own font.** `theme.css` declares
    `@font-face` for the bundled `assets/fonts/NotoSansDevanagari-{Regular,Bold}`
    (the same OFL files the renderer uses) with a `unicode-range` limited to
    Devanagari, and `--font-ui` lists it AFTER Inter — so Latin never leaves
    Inter and an English or Hinglish session never even fetches the face
    (`document.fonts` reports it `unloaded` in en/hi-Latn, `loaded` in hi).
    Cost **494,748 bytes** in the bundle. Bold is included on evidence: with
    only the Regular face, 600-weight panel headers render at Regular weight
    while their Latin neighbours render bold — screenshotted side by side.
    The url is a real relative path so vite emits it as
    `assets/NotoSansDevanagari-<hash>.ttf` and rewrites the CSS to `./…`;
    `vite.config.ts` gained `server.fs.allow: [repoRoot]`, and
    `electron/smoke.cjs` now asserts the face loads over `file://` — the one
    failure mode that cannot show up under the dev server.
  - Desktop 374 → **381 tests**; new file `apps/desktop/test/i18n-panels.test.tsx`
    (7). Whole tree green at the end of this wave: 1055 TS tests (88 formats +
    461 engine + 125 mcp + 381 desktop, 1 skipped) — the engine and mcp numbers
    moved under a parallel Rust-compositor session, not this one.
    Verified by driving the real
    app in Chromium in all three languages: toolbar tooltips, a live trim
    readout (`ट्रिम -1.46s`), a refusal (`यहाँ पहले से एक मार्कर है।`), and the
    history staying English (`trim clip tail`) while the UI was Hindi.
- Next: Phase 4 (installers, signing, licence enforcement, cloud metering,
  the bundled sample project) and Rust milestone 3. See
  `docs/product/roadmap-status.md` for the five-minute read on every phase.
