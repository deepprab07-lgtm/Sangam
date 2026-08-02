# CLAUDE.md — Sangam project memory

> **Durable memory.** This file is loaded automatically at the start of every Claude
> session and survives `/compact` — compaction clears conversation history, never files
> on disk. The full planning documents live in `docs/product/` (converted verbatim from
> the source .docx set on 2026-07-31). Read the relevant document before making
> decisions in its area; this file is the map, not the territory.
>
> **Keep this file current, and keep it a MAP.** When a product decision is made
> or a phase completes, update "Where the build stands" and "Open decisions" in
> the same commit — and put the wave's detail in the right
> `docs/engineering/` file, with a one-line entry at the end of
> `docs/product/build-log.md`. This file grew to 1,176 lines of append-only
> changelog once; every session paid for that, and the detail was already in
> the engineering docs it pointed at.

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
  count as agent vision) and **standalone** (41 tools, own session,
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
local default). **The actual dev box since 2 Aug 2026 is an RTX 5070 / 12 GB**,
so "it ran here" is no longer proof that a model fits the baseline; 8 GB remains
the floor to design against. (SeedVR2 still exceeds 12 GB, so its cloud path is
unchanged.)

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

## Open decisions (from Doc 05 §7 — still unresolved)

Full brief, with what each is blocking and when it stops being cheap, in
`docs/product/open-decisions.md`.

- Name/brand: keep "Sangam" or rename. Trademark and domain unchecked.
  **Free to change only until the first installer ships** (appId, MCP server
  name).
- ~~Open-source posture~~ **DECIDED 2 Aug 2026: Doc 05's lean** — closed app +
  free MCP + open formats, which is what was already built. Written down in
  three files: proprietary `LICENSE` at the root, **Apache-2.0** on `mcp/` and
  `formats/`, with `license` fields to match. Not reviewed by a lawyer, and the
  copyright holder line needs confirming as the correct legal entity before
  anything is sold.
- ~~Platform order~~ **DECIDED 2 Aug 2026: Windows only for now.** Not
  "Windows first" — macOS is off the roadmap, so the certificate to buy is
  Authenticode and no Apple account is needed. Linux is a development
  convenience (this repo was built in a container), not a target. **Write
  every command, path, script and test for Windows first**; a Unix-shaped
  fixture is a failure on the only platform that ships.
- Ambition: sustainable indie vs. venture-scale. Blocks licence enforcement
  and cloud metering, and nothing built so far commits either way.
- First wedge audience: direct access to Hinglish creators for the alpha.
  Blocks the sample project, the WER benchmark and Phase 0's own kill check —
  all three need real creator audio, which does not exist in this repo.
- Flagged for Phase-0 verification, still unverified: CTranslate2 conversion of
  the Oriserve Hinglish model; TalkNet/fast-asd exact license text.

## Document index

| File | Contents |
|---|---|
| `docs/product/01_Sangam_Features.md` | Vision, personas, 12 features fully specced, Claude copilot behaviour, feature tiers, AE/Premiere parity map |
| `docs/product/02_Sangam_Architecture_MCP.md` | Stack decision, `.sangam` format, engine subsystems, MCP tool surface + vision pipeline, model map with licenses/VRAM, guardrails |
| `docs/product/03_Sangam_Development_Plan.md` | Five phases with definitions of done, timelines, budget, KPIs, build-side risks, first 14 days |
| `docs/product/04_Sangam_UIUX_Plan.md` | Design tokens, workspaces/wireframes, Claude panel UX, keyboard map, onboarding, zero-cost asset manifest |
| `docs/product/05_Sangam_Market_Risks.md` | Market size, competitive landscape, four gaps, pricing benchmarks, strategic risks, kill criteria, open questions |

Document 00 (Executive Summary) exists in the source series and has **not** been
added to this repo.
## Where the build stands

**Phases 0–3 are complete. Phase 4 has an installer and is blocked on
decisions and purchases, not on code.** The five-minute read is
`docs/product/roadmap-status.md` — including what is built but *unproven*.
The wave-by-wave history moved to `docs/product/build-log.md`; this section is
the map.

Every planning-document feature is built: Doc 01's twelve priority features
and its §6 recommended additions, Doc 02's `.sangam` format and MCP surface,
Doc 03's phase goals through Phase 3, Doc 04's design system, workspaces,
keyboard map and the Hindi/Hinglish UI.

**"Built" means the plan, not the market.** Measured against After Effects and
Premiere, `docs/product/feature-spec.md` finds ~110 unbuilt AE capabilities and
a Premiere half that is barely started. Chipped at since: **34 effect types**
(16 hand-written + 18 `.sgfx` manifests) against Doc 01 §4.10's ~60, so blur,
sharpen, mosaic, distort, grain and — since the graph-shaped `.sgfx` step —
**glow, drop shadow and soft focus** exist; compound blur and displacement map
still do not, because a branch copies its own stream and cannot pull in a
second layer. Anchor point, non-uniform scale, solid layers and **track
mattes** are in. **The rig** is in too: four `control.*` effects that draw
nothing plus `set_param_link` (`driven = control * scale + offset`,
declarative rather than an expression language, cycles impossible by
construction), which makes `.sgt` templates parametric — every control becomes
a slot. **Devanagari kinetic captions animate per AKSHARA**, and a mixed
Hinglish line renders whole because a split layout picks a font per unit — the
gap `feature-spec.md` §4.5 called the wedge. **Colour management is real now, in part**: a declared working
space, delivery space and bit depth are actual zscale filters, and a source
tagged HLG/PQ — or S-Log3/V-Log/C-Log3, decoded from the published curves into
generated 1-D LUTs — is transformed on the way in. **Linear blending is NOT
wired**: the filters are right and measured (192 vs 126) but the ffmpeg
compositor forces every layer to `yuva444p` before overlaying, so it waits for
the wgpu path and every export says so. A document that declares nothing gets
no transform at all, which is why the 17 golden cases did not move. Export now
reaches a professional pipeline: **ProRes, DNxHR, lossless Animation and ALPHA**
(ProRes 4444, qtrle, VP9-in-WebM) beside the delivery encoders. **Source timecode** is read at import, offset per clip, written into every
export and drawable as a burn-in, drop frame included. A moved drive is recoverable rather than fatal: media reports `online`, a missing file renders a
MEDIA OFFLINE card naming it, and `relink_media` is an undoable op. **Audio has
a mixer**: track faders in dB, constant-power pan, effects on a whole track,
and submix buses with cycles refused where a route is set — plus EQ,
compressor, limiter and pan as LGPL ffmpeg built-ins. **Multicam is in**: waveform sync by envelope
correlation, an angle group that is just a nested sequence, and a razor-plus-a-
number for live switching. Still open
and structural: **colour management is a FORMAT decision and the only
unretrofittable one**; no MXF. **Shake reduction exists but stabilisation does
not**, and the gap between those is a licence: `deshake` ships and removes about
a third of a handheld wobble (measured), while `vidstab` — two-pass and far
better — is GPL and can never be in the binary. So the effect is named
`Shake Reduction`, not Stabilize. **Appendix A of that file
is the verified inventory of what ships** — read it before calling anything a
gap, because the first external review listed fifteen shipping features as
missing simply because no document named them.

What remains, and what each waits on:

| | waits on |
|---|---|
| Signing and the Windows installer | an **Authenticode** certificate — the long-lead item, and not solvable by writing code. macOS is off the roadmap (decided 2 Aug 2026), so no Apple account and no notarization; the row used to say otherwise and sent readers shopping for one |
| A Python runtime on the user's machine | shipping source, not a frozen binary — `check_health.aiWorkerPath` says where it looked |
| A real LGPL ffmpeg bundle | producing and verifying the build per platform |
| Licence enforcement, cloud metering | the indie-vs-venture decision (Doc 05 §7) |
| The bundled sample project, the Hinglish WER benchmark, Phase 0's kill check | **real creator AUDIO** — `assets/sample/mountain-road.mp4` is the first real footage in the repo but has no audio track, so it unblocks rendering, not any of these |
| GPU model backends: RIFE, Real-ESRGAN | nothing but someone running them. The dev box is an RTX 5070/12 GB now, so "an NVIDIA machine" is no longer the blocker — **rembg/BiRefNet came off this row on 2 Aug 2026**, verified by a real matte rather than a status line. These two have still never run on a GPU |
| Rust milestone 3 beyond colour: blend modes, adjustment layers, transitions, the wgpu path | engineering |

A `.sgfx` effect is now a FILE a user can write: `SANGAM_SGFX_DIR` or
`<userData>/effects`, with `examples/effects/` as the working pack and guide.
Refusals are named at boot and in `describe_capabilities`; a manifest may not
redefine a built-in; an export made where that folder is not warns by name.

`docs/product/open-decisions.md` is the brief for the five product questions.
**Two are now answered** — platform (Windows only) and OSS posture (closed app,
Apache-2.0 `mcp/` and `formats/`). Of the three left, the one with a clock on it
is the **name**: the appId and MCP server name are free to change only until an
installer reaches users. A local installer now exists, but nothing has shipped,
so the clock has not started.

## Rules a new session gets wrong

Hard-won, and not obvious from the code:

- **The one-command-API rule is not a style preference.** Anything a tool can
  do, the UI must be able to do through the same command, and vice versa. Two
  paths is how a feature passes its tests and is broken in the app.
- **Recording a golden frame is not verifying it.** Look at the image and
  check it shows what the case claims. Two cases pinned a bug that way before
  someone looked (`goldens/README.md` names them).
- **Green tests are not a working feature.** Every real bug this project has
  found came from running the thing and looking: a packaged app that rendered
  a blank window, Devanagari drawn as tofu, Cmd-click that never multi-selected,
  a "vertical Short" that came back 16:9, live mode rejecting the URL its own
  manifest told you to paste, an installed app hunting the Python worker
  inside its own asar, `transform.scale` doing nothing whatsoever.
- **A brightness threshold is not an extent measurement.** Finding "where the
  layer starts" by scanning for the first pixel above a threshold works on
  colour bars and lies on real footage: the sample clip opens on a shadowed
  cabin, and 33 columns of genuine picture read as black. That nearly became a
  filed anchor-point bug. Measure extent against a BRIGHT source of the same
  shape, or by differencing against a render with the layer absent.
- **`SANGAM_DUMP_FILTERS=1` prints the filter graph.** Reading the graph that
  actually ran settles in a minute what deriving it a third time does not.
- **A filter string that needs `\,` needs `\\,` in the TypeScript source.**
  `\,` is not an escape TS knows, so it collapses to a bare comma, ffmpeg
  splits the filter options there, and the graph dies with `No option name`.
  Better still: go through the shared helper (`padToSequence()`) rather than
  hand-writing the pad a fourth time — that is why the frame server never had
  this bug and the export did.
  On Windows the same trap has two more mouths, both with a PATH in them, and
  both in test code where it read as a broken renderer rather than a broken
  fixture: `format!`-ing `C:\Users\…` into a JSON request line makes `\U`,
  which is not a valid escape, so **every** request came back `bad request`;
  and a path inside an ffmpeg filter description meets `\` as the escape *and*
  `:` as the option separator, so `lut3d=file='C:\…'` parses as an option named
  `C`. Use the helpers — `common::json_path()` and `common::filter_path()` in
  `engine-rs/tests/common/mod.rs`, which spell `\` as `/` rather than doubling
  it, because the result must satisfy JSON, the Windows file APIs and the
  ffmpeg CLI at once. Where code owns a whole request line, a serializer
  settles it outright. Both substitutions are no-ops on Unix, which is exactly
  why nothing caught them for a year.
- **A test that samples two points cannot measure a size.** The transform test
  asserted "red here, black there" and passed for months while scale was dead,
  because both assertions held either way. Measure the thing that changed —
  count the run, compare the area — or the test only pins that the render did
  not crash.
- **A path computed at MODULE LOAD from `import.meta.url` is a packaging bug
  waiting to happen.** It is right in a checkout and inside the asar once
  packed. ffmpeg, the fonts and the ai-worker each shipped this bug; the
  pattern that fixes it is a resolver read at CALL time plus a boot-time
  `apply*Runtime()` that existence-checks `$resourcesPath` and publishes an
  env var (`engine/src/render/bin.ts`, `src/host/{fonts,ai-worker}-runtime.ts`).
- **`process.resourcesPath` is set in a DEV Electron run too**, pointing into
  `node_modules/electron/dist/resources`. Trusting it without checking that the
  thing is really there fixes the installed app by breaking every developer's.
- **jsdom lies about pointers and files.** `fireEvent.click` sends no
  pointerdown, and jsdom 25's `File` has no `.text()`. Drag, modifier-click and
  file-picker tests must dispatch real events or polyfill.
- **A mock backend must say it is a mock**, in the result, every time. Same for
  an estimate, a substituted font, a dropped effect, an approximated word time.
- **A backend that SAYS it is on the GPU is not one that RAN on the GPU.**
  `onnxruntime.get_available_providers()` describes how the WHEEL WAS BUILT, so
  it lists `CUDAExecutionProvider` on a machine where every CUDA library fails
  to load. `preload_dlls()` is the only thing that knows, and it reports by
  PRINTING — a caller that does not capture stdout throws the evidence away.
  That is how `doctor` printed "GPU inference ready" above four
  `Failed to load cudart64_13.dll` lines and the first-run panel repeated it.
  Prove a GPU path by RUNNING one and timing it: the background matte takes
  ~60 s on CUDA and ~5 s when it silently did not. Capture that noise too — a
  `--json` mode's stdout is a payload, not a log.
- **A path built without the platform's executable suffix is a feature that
  silently does not exist.** `defaultBinaryPath()` looked for
  `engine-rs/target/release/sangam-frames`; cargo writes `sangam-frames.exe`.
  So on the only platform this ships to, `SANGAM_RUST_FRAMES=1` was a no-op —
  `available()` was an `existsSync` on a name nothing creates — and the whole
  Rust fast path could not engage. The test file hard-coded the same
  extensionless spelling, so **eleven routing tests skipped themselves and the
  suite still reported green**: the engine went from 649 passed/14 skipped to
  659/4 on the one-character fix. Two rules fall out. Derive such a name from
  ONE exported constant both sides import, never a second spelling. And when a
  fast path declines, TRACE it — "binary not found" returning bare `null` is
  indistinguishable from a path that is working.
- **Report what you cannot do; never approximate silently.** Coded errors and
  warning lists are part of the deliverable, not decoration — `export_otio`'s
  drop list and `import_captions`' estimate warning are the pattern.
- **`assets/sample/mountain-road.mp4` is THE test video. Use it.** Prabhdeep
  supplied it and asked for it by default, and it is chosen adversarially:
  **1916 wide, not 1920** (catches even-dimension assumptions — `yuv420p` needs
  both axes even and the fit/pad/crop arithmetic rounds), **24 fps, not 30**
  (every other test runs 30 into 30, so the conform path only ever agreed with
  itself), and a dark night scene with fine detail where banding and a wrong
  matrix show up and a lavfi ramp shows nothing. Resolve it through
  `sampleMediaPath()` — never hard-code the path. `goldens/cases/13-real-footage.mjs`
  and `engine/test/sample-media.test.ts` are the pattern.
  Two things it cannot test: **it has no audio track**, so captions,
  transcription, ducking, beats and the audio half of an export still need real
  creator audio; and where a case has to be *diagnostic* rather than realistic
  — blend operand order is obvious over colour bars and invisible over a night
  sky — the synthetic `testsrc2`/`gradients` sources stay. Add the real clip
  alongside them, do not replace them.
- **`set_effect_params` REPLACES the params it is given** — it always has, and
  nothing said so until a rig's knob started deleting its own label. Pass
  `merge: true` to write only the ones you name. The general lesson is the
  one that already cost a day: **a tool's result shape — and an op's write
  semantics — is an API**, so state it in the schema where a caller reads it.
- **A capability no document names does not exist.** Not to a reader, and not
  to Claude. An external review listed fifteen shipping features as gaps —
  ripple trim, marker CRUD, LUTs, proxies, `.sgt` templates — because nothing
  said they were there. Land a feature and name it in `feature-spec.md`
  Appendix A in the same commit.
- **`pnpm -r test` does not typecheck. Run `pnpm -r build` before every
  commit.** vitest transpiles and throws the types away, so a break in a
  shared contract — the desktop `commands.ts` copy of a format union, say —
  is green in 1371 tests and fails only at `tsc`. Two such breaks shipped
  stacked on this branch, the second hidden behind the first, because CI runs
  only on `main` and pull requests and a feature branch never built. Golden
  frames do not cover it either: they exercise the engine, not the app.
- **A test fixture with a Unix path is a Windows failure with a delay
  fuse.** `/usr/share/fonts/...` skips silently under `it.runIf`, or fails
  outright without it; `toContain('assets/fonts')` reads the separator rather
  than the directory; `/media/a.mp4` is absolute on Windows too, but on the
  current DRIVE, so `pathToFileURL` legitimately adds `C:`. Resolve fixtures
  through the same helper the product uses (`bundledFontDir()`,
  `sampleMediaPath()`), and assert the part the code is responsible for. Nine
  of these fired the first time the repo was cloned to Windows — the primary
  target platform — and **sixteen more fired the second time**, once the Python
  and Rust suites were run there too. The shape repeats in every language: a
  stand-in ffmpeg written as `#!/bin/sh` when the resolver looks for
  `ffmpeg.exe`; a child process handed an environment with no `SystemRoot`, so
  Winsock cannot start and `import asyncio` dies with `WinError 10106` before
  the program runs; `/opt/x` compared against a product that `resolve()`s, where
  `C:\opt\x` is the CORRECT answer. Assume any suite you have not personally run
  on Windows has these, in proportion to how long it has only run on Linux.
- **Never spawn a Unix coreutil. `ffmpeg`, `ffprobe` and `node` are the only
  binaries this repo may name.** `cp`, `cat`, `stat -c`, `grep`, `sleep` are
  `spawn … ENOENT` on a normal Windows 11 box — the platform this ships on.
  Use `node:fs/promises` (`copyFile`, `readFile`, `stat`); spawning `cat` to
  read a file you just wrote was never buying anything anyway.
  **The GitHub `windows-latest` runner is MORE FORGIVING than a real Windows
  machine** — Git for Windows puts `cp`/`cat`/`stat` on its PATH, so CI went
  green on the exact tests that failed on Prabhdeep's laptop. A passing
  Windows CI job is necessary, not sufficient. The inventory command that
  finds regressions:
  `grep -rnoE "(run|exec|execFile|spawn|spawnSync)\('[a-z0-9_.-]+'" --include=*.ts --include=*.mjs .`
- **The UI may take only TYPES from `@sangam/formats`, and a runtime import
  anywhere in that package's graph breaks the vite build for everyone.** The
  error names rollup and `__vite-browser-external`, never the file that
  imported it. Prefer web-standard APIs (`globalThis.crypto`) over `node:*` in
  `formats/`, since that package is the one both sides read.

## Known-wrong things, filed rather than hidden

Kept short on purpose; each has its full account in `docs/engineering/`.

- Blending happens in YUV, not RGB, so it differs from the Rust compositor's
  straight RGBA — the parity gate is a mean-error tolerance for that reason,
  and a blended clip still declines the fast path.
- A crop inside a transition window reveals black: `xfade` needs `yuv420p` and
  flattens the alpha the crop cut.
- One `drawtext` call means one font, and no bundled face carries Devanagari
  *and* Latin, so a PLAIN title mixing them draws one and boxes the other.
  Warned. A layer with an animator is one draw per unit and picks a font per
  unit, so kinetic captions render mixed Hinglish whole.
- Per-character *rotation* is stored and keyframable but not rendered.
- Arabic, Thai, Khmer, Tibetan and Sinhala still fall back to whole-line text
  animation — joining and cross-syllable stacking are not cluster properties.
  Indic scripts from Devanagari to Malayalam animate per AKSHARA instead.
- A conjunct cluster's WIDTH is the sum of its parts, so spacing after one is a
  little wide: the shaper substitutes a narrower ligature or half-form that
  `hmtx` cannot see. Reported by count in the export warnings; the real fix is
  glyph metrics from a shaper, i.e. the Rust text path.
- `renderPreview` renders the whole sequence per chunk (O(seq)); the Rust
  frame service is the fix.
- The app ran only headless under xvfb until 2 Aug 2026, when all three Electron
  smokes passed on real Windows with a display and a GPU: `smoke:electron`,
  `smoke:packaged` (out of the installed asar) and `smoke:single-instance` —
  so the second-instance dialog has now been shown, and both screenshots were
  looked at. Each had refused to start there, for three separate Unix
  assumptions: a `release/linux-unpacked/sangam` path, a `DISPLAY`/`xvfb-run`
  gate, and `.bin/electron`, which is a shell script whose Windows sibling is a
  `.CMD` that `spawn` will not run. **Still unexercised: native MENUS, native
  file dialogs, window chrome and HiDPI** — the smokes drive the renderer and
  the IPC bridge, not the OS chrome around them.
- **No effect names a GPL-only filter any more** (2 Aug 2026): `color.basic`
  and `color.hsl_secondary` off `eq`, `blur.box` off `boxblur`, `noise.remove`
  off `hqdn3d`, `distort.corner_pin` off `perspective`, and the spotlight
  example. The whole effect library renders on the LGPL build the product
  ships, and `render.test.ts`'s sweep proves it when pointed there with
  `SANGAM_FFMPEG`. **Corner pin is NEAREST-NEIGHBOUR now** — `remap` fetches at
  integer coordinates where `perspective` interpolated — so a steep warp
  aliases along hard edges. Said in the catalogue, since it is the one thing a
  tracking receiver notices.
- The `requiresFilter` gate stays as the net for the next one: an effect
  declares the filter it cannot live without, `applyFilterCaps()` probes once
  at boot, and a build without it emits nothing and is named in `check_health`
  as `effectsUnavailable` rather than killing the graph. Nothing declares it
  today, so it is covered by a manifest registered in the test. **It FAILS OPEN
  until probed** — a script that never called `applyFilterCaps()` behaves
  exactly as before, because treating unknown as missing would disable effects
  everywhere that forgot to ask.
- The ai-worker ships as Python SOURCE in `resources/ai-worker/src`, so an
  installed copy carries readable `.py` files. Freezing it would cost a second
  interpreter per platform and break the `pip install` upgrade path.

## Where the detail lives

| File | What it records |
|---|---|
| `docs/product/roadmap-status.md` | Where every phase stands, honestly |
| `docs/product/build-log.md` | The wave-by-wave history, verbatim |
| `docs/product/open-decisions.md` | The five open product questions, with briefs |
| `docs/product/feature-spec.md` | The gap: ~110 unbuilt AE features (Parts 1–11) + the Premiere half — colour science, editorial craft, media management, delivery (Part 12). **Appendix A is the verified inventory of what IS built** — read it before calling anything a gap. |
| `docs/product/pricing.md` | The pricing spec |
| `docs/engineering/mcp.md` | Tool surface, the two modes, the `.mcpb` |
| `docs/engineering/rendering.md` | The frame-server contract and the bugs that shipped |
| `docs/engineering/effects.md` | `.sgfx`: the format, its safety rules, the graph step, the three stages |
| `docs/engineering/media.md` | Offline media, the MEDIA OFFLINE card, candidate search and `relink_media` |
| `docs/engineering/timeline.md` | Timeline grammar, markers, three-point, nesting, **multicam** (waveform sync, angle groups, switching) |
| `docs/engineering/animation.md` · `motion.md` | Keyframes, shape layers, text animators, and **the rig** (control effects + parameter links) |
| `docs/engineering/color.md` | Lumetri sections, Ultra Key, and **colour management** — what the pipeline does and what it still cannot |
| `docs/engineering/interchange.md` · `templates.md` · `audio.md` | OTIO, subtitles, `.sgt`, ducking, and **the mixer** (faders, pan, track fx, buses) |
| `docs/engineering/ai-jobs.md` | The AI CLI contract and the backends |
| `docs/engineering/rust-path.md` · `engine-rs/README.md` | The fast path: routing rules and the compositor |
| `docs/engineering/packaging.md` · `release.md` | What shipping needs, and the procedure |
| `goldens/README.md` | What the golden net covers, and what it does not |
