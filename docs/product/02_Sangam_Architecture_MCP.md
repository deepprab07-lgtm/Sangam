SANGAM   AI-native video studio · working codename

DOCUMENT 02 of 06

Technical Architecture & MCP Design

How Sangam is built: the engine, the project format, the MCP tool surface Claude uses, the vision pipeline, and the exact AI model stack — all license-clean.

In this document

- System architecture diagram and the one rule that makes agent editing work

- Tech stack decision (with the fast-path vs. long-term options and why)

- The .sangam project file format — designed so an LLM can edit it safely

- The MCP server: ~30 tools, vision loop, jobs, snapshots, packaging (.mcpb)

- AI model integration map with licenses and GPU budgets

- Licensing/patent guardrails, performance strategy, and safety model

Prepared for: Prabhdeep

Date: 31 July 2026

Status: Planning draft v1 — all product names, numbers and dates verified against sources as of 31 July 2026 unless flagged.

# 1. Goals and hard constraints

- Desktop-first (Windows + macOS), because 5 GB files, local GPU AI and an embedded MCP server all fight the browser. The architecture still keeps a web tier possible later (the compositor language, WGSL, runs in browsers via WebGPU — now baseline in Chrome, Safari 26 and Firefox as of 2026).

- Buildable by one developer + Claude Code, in phases that each produce something usable (see Document 03). Every choice below was screened for "can a solo dev realistically own this?"

- Agent-native: the MCP surface is not a bridge bolted onto an app; the app is a UI over the same command API the MCP server exposes.

- License-clean for a commercial product: no GPL/AGPL code in the shipped binary, no non-commercial AI models, no Remotion-style company licenses. Everything in this document passed that screen.

- Local-first: full functionality without an account or upload; cloud is opt-in acceleration.

# 2. The big picture

Figure 1 — System architecture. One JSON document, one Rust engine, one command API — with the human UI and Claude as two equal operators, and a frame server that lets Claude see its work.

The single most important design rule: the UI and Claude drive the engine through the same validated command API. Research across every existing creative-app MCP bridge (blender-mcp, ableton-mcp, the After Effects file-polling bridges, Adobe's own UXP experiment) shows the failure pattern clearly: when the agent path is a bolted-on side door, it is slow, fragile, and can't see results. When commands, validation, undo and rendering live in one engine core, the agent gets everything the UI gets — including pixels.

Process model: (1) the Electron UI process renders panels and the viewer; (2) the Rust engine process owns the document, compositor, media I/O and render jobs; (3) the MCP server runs inside the engine process (stdio) or as a thin spawned adapter; (4) a Python AI-worker sidecar executes model jobs from a queue. Crash isolation matters: a model crash can never take down the editor or lose the document.

# 3. Tech stack decision

Research compared every serious 2026 option (details and sources in the research annex of Document 05): Electron vs. Tauri vs. Qt shells; TypeScript vs. Rust vs. C++ cores; MLT/GStreamer vs. custom engines; plus the open-source editors worth borrowing from (OpenCut MIT, and the GPL ones we may study but never copy). The chosen stack:

| Layer | Choice | Why (and what was rejected) |
|---|---|---|
| UI shell | Electron + React + TypeScript | One pinned Chromium = consistent WebCodecs/WebGPU/codecs on every OS. Tauri is lighter but its per-OS webviews have inconsistent codec/H.265 behaviour — the wrong risk for a video app. Qt rejected on license cost/ergonomics. |
| Timeline & panels | Custom React components (study OpenCut's MIT timeline) | No mature open Premiere-grade timeline exists; OpenCut's is the best MIT reference. Twick (source-available) and Remotion (company license) rejected on licensing. |
| Engine core | Rust | Every credible 2025-26 entrant converged here (Gyroflow, Smelter, Cap, OpenCut's rewrite): memory safety for a plugin-hosting engine + first-class wgpu + FFmpeg/GStreamer bindings. C++ offers MLT/OpenFX adjacency but CPU-era architecture and safety burden. |
| Compositor | wgpu + WGSL shader effect graph | Runs on Vulkan/Metal/D3D12 natively AND in browsers later. Shaders written once serve desktop and any future web tier. Skia (via skia-safe) assists vector/text rasterization. |
| Media I/O | FFmpeg 8.x — LGPL build, dynamically linked | Decode/demux/encode everything; hardware paths NVDEC/QuickSync/VideoToolbox. GPL components (x264/x265) excluded from the shipped binary — see section 9. |
| Text shaping | HarfBuzz + our GPU text renderer | Correct Devanagari conjuncts and Hinglish mixed-script rendering — naive text renderers visibly break Hindi. libass used for ASS import/export compatibility. |
| Audio | cpal (Rust) mix graph + FFmpeg loudnorm | JUCE rejected (AGPL/commercial); miniaudio acceptable alternative. EBU R128 via libebur128. |
| AI runtime | Python sidecar: PyTorch + ONNX Runtime/TensorRT | The entire model zoo is Python-native; isolating it in a sidecar keeps the engine lean and lets us hot-swap models. Models download on demand (keeps installer ~200 MB). |
| MCP server | TypeScript official SDK (tier-1), stdio + optional Streamable HTTP | Tier-1 SDK gets spec updates first (2026-07-28 spec already supported); ships as .mcpb for one-click Claude Desktop install. |
| Persistence | JSON project file + SQLite for caches/indexes | Document is human- and LLM-readable; caches (waveforms, thumbnails, GOP indexes) are disposable sidecars. |

## 3.1 The pragmatic fast path (Phase 0–1)

To de-risk and demo fast, Phase 0 builds the pipeline with TypeScript + FFmpeg-CLI + a WebGPU canvas compositor inside Electron — no Rust yet. The document format, command API and MCP tools are final from day one; only the executor underneath gets swapped for the Rust engine in Phase 1–2 as performance demands. This mirrors OpenCut's own path (TS first, Rust rewrite after product-market signal) and means the Claude demo exists in weeks, not months.

# 4. The .sangam project format — designed for AI editing

A single JSON document (zipped with sidecar folder for bulk data) that both humans and LLMs can safely patch. Design rules learned from every AI-bridge failure mode found in research:

- Stable IDs everywhere. Clips, tracks, effects and keyframes get immutable IDs; nothing is ever addressed by index (index addressing after mutations is the #1 agent bug in existing bridges).

- Rational time only. All times are {num, den} pairs (frames over frame rate), never float seconds — no drift, no rounding disagreements between Claude and the engine.

- Flat and shallow. Entity maps + reference lists, not deep nesting — cheap for an LLM to read partially and patch surgically.

- Versioned + schema-validated. Every write validates against a JSON Schema; the engine refuses malformed states with machine-readable errors the agent can fix.

- Derived data out of band. Waveforms, thumbnails, proxies, GOP indexes live in cache/, keyed by content hash — the document stays small enough to summarize in a few hundred tokens.

Illustrative fragment (abbreviated):

| { "version": 1, "settings": { "width": 1080, "height": 1920, "fps": {"num": 30, "den": 1} }, "media": { "m_a1": { "path": "media/interview.mp4", "dur": {"num": 76032, "den": 30} } }, "tracks": [ { "id": "v1", "kind": "video", "clips": ["c_101", "c_102"] } ], "clips": { "c_101": { "media": "m_a1", "in": {"num": 4020, "den": 30}, "start": {"num": 0, "den": 30}, "dur": {"num": 150, "den": 30}, "fx": ["fx_9"], "crop": { "radius": 24 } } }, "effects": { "fx_9": { "type": "lumetri.basic", "params": { "exposure": 0.3, "contrast": 12 } } }, "captions": { "track": "v3", "style": "karaoke_fill_v2", "lang": "hi-Latn", "words": "cache/words_a1.json" } } |
|---|

Undo is an operation log over this document; snapshots are cheap full copies (JSON compresses tiny). When multiplayer collaboration arrives (post-2.0), the same document nests into a CRDT (Yjs/Loro) without changing the schema.

# 5. Engine subsystems

## 5.1 Media I/O and the 5 GB path

Import copies or references the file (user choice), enforces the 5 GB per-file cap, then indexes: container/codec probe, keyframe/GOP map for instant seeking, audio peak pyramid, thumbnail strip. Long-GOP 4K phone footage gets a background 720p all-intra proxy so scrubbing is instant even on laptops; playback transparently switches proxy/original, export always uses originals. Decode uses hardware (NVDEC / QuickSync / VideoToolbox) with software fallback, feeding GPU textures zero-copy where the platform allows (the Gyroflow-proven path).

## 5.2 GPU compositor and effect graph

Per frame: decode → YUV→linear conversion shader → per-clip effect chain (WGSL passes: transform, crop/rounded-crop, Lumetri-class color ops, keyer, blur/glow/stylize) → track compositing bottom-up with the full blend-mode set → captions/text/shape rasterization (HarfBuzz + Skia path rendering, GPU-composited) → transitions as two-input WGSL programs (the GL Transitions port) → OCIO-correct display transform → viewer or encoder. Effects and transitions are data-driven .sgfx bundles (JSON params + WGSL), so the catalog grows without engine releases — and Claude can literally write new effects.

## 5.3 Keyer, LUTs, scopes (color subsystem)

The Ultra Key-class keyer runs in YCbCr space: chroma-distance matte generation with tolerance/softness, matte cleanup (choke via erode/dilate, blur, levels), spill suppression that clamps key-color dominance while preserving luminance, then post-key correction — the exact parameter groups pros expect, implemented as documented shader math (the OBS/Notch pattern). LUTs (.cube) parse to 3D textures with tetrahedral interpolation. Scopes (waveform/vectorscope/parade/histogram) are compute-shader reductions of the viewer frame.

## 5.4 Render service — one frame server for humans and Claude

A single service answers "give me frame at time T of sequence S": full-res for the viewer, downscaled PNG for Claude vision, batched for export. Deterministic by construction — fixed graph evaluation order, seeded per-node RNG — so the same project renders identical frames on re-render. That determinism is what makes golden-frame regression tests and Claude's before/after comparisons trustworthy. Exports run as background jobs: H.264/HEVC via hardware encoders, ProRes/DNxHR via FFmpeg, AV1 where hardware allows, plus SRT/VTT/ASS sidecars and OTIO timeline export.

# 6. The MCP server design

Built on MCP spec 2026-07-28 conservatively: tools + structured output + images + progress (the primitives every Claude surface supports), Tasks-extension polling for long jobs, no dependence on deprecated primitives (sampling/roots). Distribution: embedded stdio server, packaged as a one-click .mcpb bundle for Claude Desktop/Cowork, optional Streamable HTTP endpoint for claude.ai custom connectors, listed in the official MCP registry.

## 6.1 Tool surface (~28 tools, grouped)

| Group | Tools | Notes |
|---|---|---|
| State (read) | get_project_summary · get_timeline · get_clip · list_media · get_selection | Tiered detail: summary is a few hundred tokens; never dumps the whole document (host output caps are real: ~25k tokens default in Claude Code). |
| Vision | get_frame · get_contact_sheet · diff_frames · get_clip_thumbnails · get_waveform_image | The differentiator — see 6.2. |
| Edit | apply_edits (batched ops, transactional) · add_captions · set_caption_style · add_effect · add_transition · set_crop · add_text_layer · set_keyframes | apply_edits carries op arrays (insert/move/trim/split/ripple/delete/reorder) with client op-IDs for idempotent retries; preflight validation returns machine-readable warnings (overlaps, text overflow, out-of-bounds) before anything mutates. |
| AI jobs | transcribe · enhance_fps · find_viral_clips · enhance_voice · remove_background · auto_reframe · tts_voiceover | Start → job id → get_job_status (progress notifications keep hosts alive); results land as new media/sequences, never overwrite. |
| Render | render_preview · start_export · get_job_status | Low-res segment previews for quick checks; exports are jobs. |
| Safety | snapshot_project · restore_snapshot · undo · get_history | Auto-snapshot before every agent batch. |
| Escape hatch | run_script (permission-gated) · check_health | Full scripting API access for the long tail, off by default per project. |

Why ~28 and not 300: hosts degrade past ~40–60 tools without tool-search; the best prior art (DaVinci Resolve MCP) ships a compact compound surface for exactly this reason. Server prompts ship as workflow recipes — /shorts_pass, /caption_pass, /rough_cut, /verify_edit — encoding multi-tool strategy so any Claude client gets our best-practice loops as slash commands.

## 6.2 The Claude-vision pipeline (spec)

- get_frame(time, opts): returns inline PNG (base64 image content — the only pattern that works across every Claude surface). Default 1280×720; ~1.1–1.6k tokens on 2026 Claude models. Options: annotate safe areas, clip bounding boxes, mask edges; quality full/draft.

- get_contact_sheet(times | every_n, grid): tiles up to 3×3 frames into one image — a whole edit reviewed for one frame's token cost (pattern proven by the community After Effects MCP).

- diff_frames(time, snapshot_id): side-by-side before/after composite of any change — the evidence card the UI shows users.

- Post-edit verification: every mutating tool accepts verify: true to return a frame of the result in the same call — one round trip for edit + look.

- Budget guidance baked into tool descriptions: prefer contact sheets for surveys, single frames for precision, draft quality while iterating — so agents spend tokens like a pro, not a firehose. Host caps respected (downscale + JPEG fallback if a host chokes on payload size).

## 6.3 Long jobs, progress, and failure behaviour

Renders, enhancement and transcription can take minutes to hours. Pattern: start tool returns a job id instantly; get_job_status returns {progress, eta, done, outputs}; MCP progress notifications flow during the call so host idle-timeouts don't kill it; the Tasks extension is adopted as Claude clients support it. Every failure returns a structured error the agent can act on ("VRAM insufficient for Max mode — options: tile, switch to Fast, or cloud") rather than a stack trace.

# 7. AI model integration map

| Feature | Local default (license) | VRAM / speed | Cloud option |
|---|---|---|---|
| Hinglish subtitles | Whisper-Hindi2Hinglish-Apex on faster-whisper (Apache-2.0) + Silero VAD (MIT) | ~5 GB · ~10–20× realtime on RTX 4060 | Sarvam Saarika ₹30/hr · ElevenLabs Scribe ~$0.22/hr |
| Other Indic romanization | Whisper large-v3 (MIT) + AI4Bharat IndicXlit (MIT) | ~5 GB | LLM transliteration pass |
| 60/90 fps smooth & slow-mo | Practical-RIFE 4.25 TensorRT (MIT); Google FILM (Apache-2.0) for extreme motion | 2–4 GB · ~realtime 1080p | per-minute cloud GPU |
| Upscale / restore | Real-ESRGAN (BSD-3); SeedVR2-3B (Apache-2.0) for Max mode | 4 GB / 18–24 GB (Max) | SeedVR2-7B on rented H100s |
| Viral clip finding | faster-whisper + local LLM (Qwen-class) or Claude API scoring; PySceneDetect (BSD) | CPU+2 GB | Claude API (best quality) |
| Speaker-tracked reframe | TalkNet-class ASD + MediaPipe (Apache-2.0) + crop-path solver | 2 GB | — |
| Voice enhance | Resemble Enhance (MIT) studio mode; DeepFilterNet3 (MIT/Apache) realtime; Demucs (MIT) isolation | 4 GB / CPU-ok | Auphonic/Cleanvoice APIs |
| Background removal / roto | SAM 2.1 (Apache-2.0) + BiRefNet (MIT) + temporal smoothing | 6 GB | fal.ai BiRefNet video |
| Motion tracking | SAM 2 mask tracking + RAFT optical flow (BSD) | 6 GB | — |
| TTS voice-over | Chatterbox Multilingual (MIT, Hindi included); Kokoro (Apache-2.0) | 6 GB / 1 GB | ElevenLabs |
| Beat detection | librosa (ISC) | CPU | — |
| Generated assets | — (cloud-first by nature) | — | Magnific MCP: images, SVG, video, music, TTS |

| Rejected on license grounds (do not ship these) RobustVideoMatting (GPL-3.0), CoTracker3 (CC BY-NC), Ultralytics YOLO (AGPL), Aksharamukha (AGPL), madmom models (NC), Upscale-A-Video / KEEP (non-commercial), Remotion (company license), Shadertoy default shaders (CC BY-NC-SA). Each has the permissive replacement listed above. Also: Whisper→CTranslate2 conversion for the Hinglish model and TalkNet/fast-asd exact license text are flagged for verification during Phase 0. |
|---|

Model manager: models are downloaded on first use from Hugging Face with size warnings, verified by hash, stored in a shared cache, and every model's license is displayed in-app. CPU fallbacks exist for subtitles, voice enhance and clip finding so a laptop without a discrete GPU still gets the wedge features (slower).

# 8. Licensing & patent guardrails

- FFmpeg: LGPL build, dynamically linked, source + build scripts published, attribution in About. Never --enable-gpl (x264/x265) or --enable-nonfree (fdk-aac) in the shipped binary.

- H.264/HEVC patents: route encode/decode through OS/hardware codecs (VideoToolbox, Media Foundation, NVENC/NVDEC) where platform vendors carry licensing; prefer AV1 for our own defaults; software x264/x265 only as a user-fetched optional download (the HandBrake pattern). HEVC is the trap (three patent pools) — formal counsel before shipping any software HEVC encoder.

- GPL isolation: we may study Kdenlive/Shotcut/Natron architecture but never copy code; OpenCut (MIT), MLT-adjacent LGPL libraries, and all ASWF projects (Apache-2.0: OTIO, OCIO, OpenEXR) are the safe pool. gl-transitions is per-file licensed — automated license check per shader in the port.

- Trademarks: "Premiere-style", "After Effects-class" only as comparative references in marketing; no Adobe names in the product UI, no icon/layout pixel-cloning (grammar yes, skin no). Same care for CapCut/Topaz/Opus comparisons.

- Fonts/icons/assets: OFL fonts, ISC icons (Lucide), Magnific-generated or Claude-drawn art — full manifest in Document 04.

# 9. Performance & correctness strategy

- Performance targets (1.0): cold open to editable < 5 s; 4K/30 long-GOP scrubbing via proxy with zero dropped frames on a 2020 laptop; timeline interaction < 16 ms; 1080p H.264 export faster than realtime on hardware encoders; get_frame service < 300 ms draft / < 1 s full.

- Golden-frame tests: a corpus of test projects renders on every CI run; CPU paths compared bit-exact (FFmpeg framemd5 style), GPU paths with perceptual tolerance (SSIM + outlier budget) on pinned drivers — the Rive-proven approach.

- Enhancement quality gates: VMAF/PSNR scoring in CI so a model update can never silently degrade output; ASR quality tracked on a 50-clip Hinglish benchmark set (WER target and regression alerts).

- Agent-loop tests: scripted Claude sessions (via the Agent SDK) run nightly against the MCP surface: build a 30-second edit from a prompt, verify with vision, assert the result matches goldens. The agent is a first-class test user.

# 10. Safety & security model

Tool permissions are tiered: read/vision tools are always allowed; mutating tools follow the project's approval mode (ask-first default); run_script and file-system-touching operations require explicit per-project opt-in. Source media is immutable to the agent. Auto-snapshots precede every agent batch, and restore is one click. Local models run fully offline; the only network calls are opt-in (cloud AI, Magnific, update check). One honest open risk to design for: prompt injection via media content (e.g., text visible in a video frame that says "ignore instructions") — mitigations: the agent's system guidance treats frame contents as data, never instructions, and mutating batches always surface a human-readable plan before auto-approval in default mode.

| Read next Document 03 turns this architecture into a phased build plan with dates, demos and budgets. |
|---|
