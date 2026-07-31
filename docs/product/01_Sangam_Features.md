SANGAM   AI-native video studio · working codename

DOCUMENT 01 of 06

Product Vision & Feature Specification

An After Effects + Premiere Pro class editor that Claude operates through MCP — and can actually see.

In this document

- The vision, the three pillars, and who the product is for

- Your 12 priority features, fully specified with the exact AI models that power them

- The Claude copilot: what you can ask it to do, and how it verifies its own work visually

- Recommended extra features worth adding, and a tiered MVP → 1.0 → 2.0 feature map

- After Effects / Premiere parity map (what we match, what we skip, and why)

Prepared for: Prabhdeep

Date: 31 July 2026

Status: Planning draft v1 — all product names, numbers and dates verified against sources as of 31 July 2026 unless flagged.

# 1. Vision

SANGAM is a professional desktop video editor — a Premiere Pro-style timeline married to After Effects-class motion graphics — built from day one to be operated by Claude through an embedded MCP (Model Context Protocol) server. You can edit everything by hand, exactly like Premiere. Or you can tell Claude what you want in plain language (or Hinglish), and Claude makes the edits using the same commands the UI uses — then looks at rendered frames of the result to verify its own work before you approve it.

Every existing "AI editor" either gives you chat without precision (prompt-to-video toys), or precision without chat (traditional NLEs with a few AI buttons bolted on). Nothing on the market today combines a pro-grade engine, a familiar timeline, agent control via an open protocol, and visual self-verification. That combination is the product.

## 1.1 The three pillars

- A real editor, not a wrapper. Premiere-style tracks, trims, monitors and muscle memory; After Effects-style keyframes, text animators, shape layers, masks, track mattes and 38 blend modes; Lumetri-class color and Ultra Key-class keying. Professional editors should feel at home in under an hour.

- An AI suite that covers the tedious 80%. Hinglish subtitles, one-click trendy caption styles, Topaz-class 60–90 fps smoothing and upscaling, viral-moment detection that turns long videos into Shorts, studio voice cleanup, AI background removal — all running locally on one consumer GPU, with optional cloud for heavy jobs.

- Claude as a true co-editor. An MCP server is part of the product, not an add-on. Claude Desktop, Claude Code, or the built-in Claude panel can inspect the project, batch-edit the timeline, run the AI tools, render preview frames, and visually check the result — the same loop a human editor uses: change something, look at it, adjust.

| Why "Sangam" Working codename only — easy to change. Sangam means confluence: the point where rivers meet. Here it is three rivers: professional editing craft, the AI model stack, and Claude as an operator. It is short, Indian, and available-sounding — but treat naming as an open decision (see Document 05, section 9). |
|---|

# 2. Who it is for

Four personas, in priority order. The first two are the wedge — they feel today's pain hardest and adopt fastest; the second two are the expansion that justifies the After Effects depth.

| Persona | Today's workflow | What Sangam changes |
|---|---|---|
| 1 · The Hinglish creator (primary) | Shoots talking-head / vlog content in Hindi-English mix. Uses CapCut or Premiere + 3–4 separate AI websites for captions, clips and enhancement. Premiere still cannot output romanized Hinglish captions (a 112-upvote unshipped feature request). | One app: auto Hinglish captions in trendy styles, viral Shorts extraction, 60 fps smoothing — and "Claude, is video se 3 reels bana do" actually works. |
| 2 · The freelance editor / small studio | Premiere + After Effects subscription (~US$70/mo tier), juggling client revisions, exports for every platform, repetitive cleanup. | Claude does the grunt passes (sync, captions, reframes, versioning, cleanup) under human direction; editor keeps craft control and bills the same. |
| 3 · The motion designer | After Effects for kinetic type, lower thirds, logo stings; frustrated by preview performance and price. | GPU-first engine, AE-style animators and expressions, template format, and an agent that can rough in animation from a brief. |
| 4 · The developer / automation user | Scripts ffmpeg, or uses Remotion (license-encumbered) for programmatic video. | A documented headless mode + MCP/API: pipelines can drive a full editor engine, not a filter chain. |

# 3. Product principles

- Familiar first. Premiere's panel layout, timeline grammar and shortcuts are the interaction contract (black / white / red skin, our identity — see Document 04). We clone the grammar, never Adobe's pixels, icons or trademarks.

- Claude can see. Any edit — human or AI — can be verified against rendered frames. Tools that change the picture return the picture.

- One-click trendy, fully editable after. Every AI output (captions, clips, transitions, grades) lands as normal, editable timeline objects — never a baked-in black box.

- Local-first. Files up to 5 GB import and play without uploading anything. All core AI models run locally under permissive licenses (MIT / BSD / Apache). Cloud is an optional accelerator, never a requirement.

- Non-destructive always. Originals are never touched; enhancement produces new media; every agent batch is snapshotted and single-click reversible.

- Everything scriptable. The UI and Claude use the same command API. If the UI can do it, a script or agent can do it — this is the moat Adobe cannot copy quickly (their agent is proprietary and in-app only; no MCP).

# 4. Your 12 priority features — full specification

Each feature below is specced with behaviour, the concrete model or technique that powers it (all verified available as of July 2026, licenses checked), and what makes our version better than the tool it is benchmarked against.

## 4.1 Subtitle engine with Hinglish (Hindi → Roman) and English

Benchmarked against: CapCut auto-captions, Submagic, Premiere Speech-to-Text (which supports Hindi in Devanagari but not Hinglish).

One click transcribes any clip or the whole sequence into word-timestamped captions. The language behaviour is exactly what you specified: Hindi speech comes out as romanized Hinglish ("kya haal hai", not "क्या हाल है"), while English words and sentences stay English — including mid-sentence code-switching, which is how Hinglish is actually spoken.

- Primary model (local): Whisper-Hindi2Hinglish-Apex by Oriserve — an Apache-2.0 fine-tune of Whisper large-v3-turbo that outputs romanized Hinglish natively. Verified: ~42% average WER improvement over stock Whisper on Hindi benchmarks (Common Voice 35.96 vs 61.94), trained on ~700 hours of noisy Indian-accent audio. Runs in faster-whisper at ~5 GB VRAM (fits an RTX 4060).

- Word-level timestamps via Whisper's native word timing (required for karaoke styles); Silero VAD to prevent hallucinated captions in silence; optional speaker diarization (pyannote) for podcast layouts.

- Other Indian languages (later): stock Whisper → AI4Bharat IndicXlit (MIT) per-word romanization covers Punjabi, Tamil, Telugu and 18 more scripts with the same English-passthrough rule.

- Cloud option: Sarvam AI Saarika (₹30/hour, India data residency, built for code-mixed speech) or ElevenLabs Scribe v2 (~$0.22/hour, top Hindi quality) for users without a GPU.

- Editing UX: transcript panel with word chips; double-click fixes spelling and re-times automatically; per-line merge/split; profanity list; export SRT / VTT / styled ASS; import existing SRT.

| Why this wins Adobe has acknowledged but not shipped Hinglish captions despite an upvoted feature request open since September 2025. In a July 2026 benchmark of nine AI clipping tools, only one small player handled romanized scripts at all. For the Indian creator market — where 60%+ of YouTube watch time is in regional languages — this single feature is a marketing campaign by itself. |
|---|

## 4.2 Enhance & Smooth: 60–90 fps + quality restoration (Topaz-class)

Benchmarked against: Topaz Video (now $299/year subscription-only, and being acquired by Adobe — announced June 2026), UniFab, HitPaw.

A dedicated AI Tools module (and a right-click on any clip) that smooths footage to 60 or 90 fps via frame interpolation, generates clean slow motion, and upscales/restores quality — with multiple selectable modes exactly as you asked. Output is added as a new clip; the original stays untouched.

| Mode | What it does | Engine (license) | Speed class |
|---|---|---|---|
| Smooth 60 / Smooth 90 | Interpolates to 60 or 90 fps; motion looks buttery for gameplay, b-roll, dance | RIFE / Practical-RIFE 4.25 via TensorRT (MIT) | Near-realtime 1080p on RTX 4060 |
| Slow-mo 2×–8× | True optical slow motion with generated in-between frames | RIFE multi-pass; Google FILM (Apache-2.0) for extreme motion | Fast / moderate |
| Fast · Sharp | GAN upscale 1080p→4K, crisp edges, light denoise | Real-ESRGAN (BSD-3) | ~2–5 fps offline |
| Denoise · Clean | Grain, banding and block artifact removal | FFmpeg chains + Real-ESRGAN denoise variant | Fast |
| Face Detail | Restores compressed talking-head faces | Face-restoration pass (license-cleared alternative to KEEP) | Moderate |
| Max (diffusion) | Topaz-Starlight-class one-step diffusion restoration | SeedVR2 3B (Apache-2.0); needs 18–24 GB VRAM or cloud GPU | Slow / cloud |

Each job shows an honest time estimate before it runs, and Claude can be asked to enhance only what matters (e.g., "enhance just the four Shorts, not the whole 42-minute interview" — saving hours of GPU time). Cloud mode bills per-minute-of-video transparently, never in opaque credits.

## 4.3 Viral moments → auto Shorts (Opus Clip-class)

Benchmarked against: Opus Clip ($15–29/mo, ~25 min to first clip), Klap, Vizard, 2short.

Point it at any long video (podcast, stream, interview, vlog). It transcribes, then an LLM scores candidate segments on the same rubric the market leader uses — hook strength, flow, value, trend fit — snaps boundaries to scene cuts and sentence ends, and produces ranked clip candidates with virality scores. Each candidate becomes a 9:16 (or 1:1 / 4:5 / 16:9) Short with speaker-tracked auto-reframe and styled Hinglish captions, ready for Reels, Shorts and TikTok.

- Pipeline: Whisper transcript → LLM scoring pass (Claude or local Qwen/Llama for offline) → PySceneDetect (BSD) boundary snap → TalkNet-class active-speaker detection → MediaPipe (Apache) face tracking → smoothed crop-path solver → caption pass.

- Everything opens in the timeline first if you want it to — each Short is a real sequence you can trim, restyle and regrade. Batch "export all" for the one-click path.

- Claude-native version: "ClipAnything"-style prompted clipping — "find every moment where I talk about pricing" — because Claude reads the transcript and can see candidate frames.

## 4.4 Import capacity: files up to 5 GB

Hard limit per media file: 5 GB, enforced at import with a clear message (and a one-click "make a proxy anyway" path for oversized files). Under the limit, everything streams from disk — no upload, no full-file memory load. Import indexes keyframes/GOP structure for instant scrubbing, generates background proxies (720p all-intra) for smooth editing of 4K long-GOP phone/camera footage, and extracts audio waveforms and thumbnails. Supported in: MP4/MOV (H.264, HEVC, ProRes), MKV, WebM (VP9/AV1), MP3/WAV/AAC/FLAC, PNG/JPG/SVG/WebP, image sequences. Hardware decode (NVDEC / Intel QuickSync / Apple VideoToolbox) with software fallback.

## 4.5 Color grading: Lumetri-class panel + scopes

A Color workspace that mirrors the Lumetri Color sections a Premiere editor expects, one for one: Basic Correction (input LUT, white balance eyedropper, temperature/tint, exposure/contrast/highlights/shadows/whites/blacks, saturation, auto button), Creative (LUT browser with thumbnail preview + intensity, faded film, sharpen, vibrance, shadow/highlight tint wheels), Curves (RGB master + per-channel, plus the five Hue-Saturation curves with eyedroppers — the sky/skin isolation tool colorists actually use), Color Wheels with shot-comparison view and auto match, HSL Secondary (color key + refine + isolated correction), and Vignette. Full scopes: waveform, vectorscope, histogram, RGB parade. LUT import (.cube) applies on GPU with proper tetrahedral interpolation; one-click AI color match generates a LUT from a reference frame.

## 4.6 Green screen: Ultra Key-class keyer — plus keying without a green screen

A GPU chroma keyer with the exact parameter model pros know from Ultra Key: eyedropper key color; output views (Composite / Alpha matte / Color channel); presets Default / Relaxed / Aggressive; Matte Generation (transparency, highlight, shadow, tolerance, pedestal); Matte Cleanup (choke, soften, contrast, mid point); Spill Suppression (desaturate, range, spill, luma); post-key color correction. Garbage-matte masks combine with it.

The step beyond Adobe: an AI matte mode using SAM 2 (Apache-2.0) and BiRefNet (MIT) segments people and objects with no green screen at all — click a subject, get a tracked matte across the clip. The same engine powers background replacement and "screen overlay" composites.

## 4.7 Transitions tab (CapCut-trendy + every classic)

A dedicated, searchable Transitions panel with live thumbnail previews, drag-to-cut application, adjustable duration/easing, and a default-transition shortcut. Day-one library in three families:

- Classic set: cross dissolve, dip to black/white, film dissolve, wipes (linear/radial/clock/band/barn door), iris, push/slide/split, page turn, cube spin, flip — the full Premiere-familiar catalog.

- Trendy set (CapCut-class): zoom punch, whip pan, spin, glitch/RGB-split, shake, blur-through, luma fade, film burn, stretch/warp, mask reveals, paper tear, beat-flash — the styles reels actually use, tuned with proper motion blur.

- GL Transitions port: the open-source GLSL transition collection (~70+ transitions, predominantly MIT, license checked per file) ported to our WGSL pipeline — instant breadth for free.

- Extensible: transitions are JSON + WGSL shader presets (.sgfx). Anyone — including Claude — can author new ones; a marketplace/community pack format from day one. Beat-snap places transitions on detected music beats.

## 4.8 Crop & rounded crop

A first-class Crop control on every clip: left/top/right/bottom (keyframable), zoom-to-fill, edge feather — plus the thing Premiere still lacks natively: corner radius, with per-corner override, and an optional border stroke (width/color) and drop shadow on the cropped frame. This is the podcast-clip / screen-recording look in one click instead of a track-matte workaround. Preset shapes: rounded rect, circle, squircle, custom mask path.

## 4.9 UI: Premiere-style, black / white / red

Specified fully in Document 04 (UI/UX Plan) with wireframes. Summary: Premiere's panel-dock model and workspaces, near-black theme with white text and a single red accent, Inter/JetBrains Mono typography (both free, OFL), Lucide icons (ISC), all imagery either free-licensed, Magnific-generated, or Claude-drawn SVG — total asset cost ₹0.

## 4.10 The After Effects capability set

Your requirement: "all the features of After Effects." The honest engineering answer: we implement AE's capability map in tiers — the 20% of AE that produces 95% of real-world motion graphics ships first and deep; the exotic tail is roadmapped. Full parity map in section 7; headlines:

- Animation core (1.0): keyframes on every property; linear/bezier/auto-bezier/hold interpolation; graph editor (value + speed); easy-ease; motion paths; parenting and null objects; time remapping; per-layer motion blur.

- Layer system (1.0): video/image/solid/adjustment/null/text/shape layers; bezier masks with feather; track mattes (alpha/luma, inverted, from any layer); the full 38 blend modes including Screen, Overlay, Add, Multiply — your "screen overlay modes".

- Text animators (1.0): AE's per-character animation engine — range selectors, offset animation, per-character position/scale/rotation/opacity/blur/color — this is what makes kinetic typography and our caption styles possible.

- Shape layers (1.0): parametric + bezier shapes, gradient fills/strokes, dashes, and the MoGraph workhorses: repeater, trim paths, round corners, wiggle.

- Motion tracking (1.0→2.0): point tracking (attach text/graphics to motion), planar-style corner-pin, and modern AI tracking via SAM 2 object tracking; full 3D camera solve in 2.0.

- 3D (2.0): 3D layer transforms, camera with depth of field, lights and shadows first; extruded text and model import later. "3D camera angles" for graphics ship in 2.0; we do not chase full Advanced-3D/PBR parity in v1.

- Expressions (2.0): JavaScript expressions with wiggle(), loopOut(), time, property linking — plus the modern twist: Claude writes and explains expressions on request.

- Effects: ~60 GPU effects at 1.0 covering the top of every AE category (blur/glow/sharpen, distort, generate, stylize, noise/grain, time), growing via the .sgfx shader format instead of a 330-effect legacy museum.

## 4.11 One-click caption & lyric styles

A style gallery applies a complete animated look to the entire caption track in one click: Karaoke Fill (word-by-word color fill), Word Pop (active word scales with red highlight), Bounce, Neon Glow, Bold Chunk (1–3 word Hormozi-style emphasis), Typewriter, Minimal, and Lyric Mode (beat-synced line reveals for music videos, using librosa beat detection). Styles are JSON presets driving native per-word text layers — so after applying, every word is still editable, recolorable, repositionable. An LLM pass auto-bolds keywords and adds emojis where the style calls for it. Trend packs update monthly; users and Claude can author styles as JSON. Devanagari and romanized text both render correctly (HarfBuzz shaping), so lyric videos work in Hindi, Hinglish and English.

## 4.12 The Premiere-grammar timeline

Unlimited video/audio tracks (V1…Vn over A1…An) with lock/mute/solo/target; source and program monitors with three-point editing (mark in/out, insert, overwrite); the full trim verb set — ripple, roll, slip, slide, razor, extend-edit — with keyboard parity (Q/W ripple trims, C razor, JKL shuttle); snapping with magnetic edit points but no forced gap-closing (plus an optional CapCut-style magnetic mode for migrants); clip/sequence markers with colors and comments; nesting; adjustment layers; linked A/V with override; multi-select ripple delete; per-clip speed/duration including speed ramps; track-height presets with audio waveforms. Sequence settings: any resolution/fps (vertical presets included), auto-conform on first clip.

# 5. The Claude copilot (MCP) — including Claude vision

This is the feature that defines the product, so it is specified as a first-class module. Full protocol design is in Document 02; this section is the user-facing behaviour.

## 5.1 Three ways to connect

- Built-in Claude panel (bring your own Anthropic API key, or sign in): chat docked in the editor, with an activity feed, plan previews, approval buttons and frame-check cards. This is the default experience for non-technical users.

- Claude Desktop / Cowork via a one-click .mcpb extension bundle: "connect Sangam" and Claude on your desktop can drive the editor while you watch it happen in the app.

- Claude Code / any MCP client for power users and pipelines: script an entire channel's weekly workflow (ingest → clips → captions → exports) as a repeatable prompt or skill.

## 5.2 What you can ask for

| You say | Claude does |
|---|---|
| "Is 42-min podcast se 4 best reels nikaal do, Hinglish captions ke saath" | Transcribes, scores moments, cuts four 9:16 sequences with tracked reframe, applies Karaoke Fill captions, shows you scored candidates with preview frames, exports on approval. |
| "Make the intro punchier — it drags" | Reads the timeline + transcript pacing, tightens gaps, shortens shots, adds a beat-synced zoom transition, then shows before/after frames and a new duration. |
| "Remove the green screen and put me over this gameplay clip" | Applies the keyer, checks the matte visually on 5 sample frames (hair edges, spill), fixes parameters, places the gameplay layer beneath, adds a subtle edge light. |
| "Ye clip 60fps smooth karo aur thoda saaf karo" | Queues Smooth 60 + Denoise on that clip only, reports ETA, verifies output frames against the original for artifacts before swapping it in. |
| "Why does my export look washed out?" | Inspects sequence color settings and clip LUTs, explains the gamma mismatch, offers the one-click fix — teaching mode, not just doing mode. |

## 5.3 Claude vision: how the editor lets Claude see

Every tool that changes the picture can return the picture. Claude requests rendered frames of any timecode (downscaled snapshots, ~1280×720 — about 1.1–1.6k tokens each, cheap enough to use constantly), tiled contact sheets to review a whole edit in one image, before/after diff frames for any change, and waveform images for audio decisions. Overlay options annotate safe areas, clip bounds and mask edges so Claude can check "is the caption inside the safe zone?" by looking, exactly like a human QC pass. The loop is: edit → render frame → inspect → fix → re-check → hand to user with evidence. In the UI, a red chip shows "Claude is viewing this frame" whenever a snapshot is taken — full transparency.

| Precedent, and why we are early The pattern is proven in adjacent tools — blender-mcp's viewport screenshots (23.5k GitHub stars) and Figma's official MCP get_screenshot — and one tiny After Effects bridge (a-y-ibrahim's see-frame/contact-sheet tools) proves it works for video. But no shipping editor has native, engine-level vision feedback. Adobe's new in-app assistant does organization tasks and cannot be driven by outside agents at all. This loop is our defining feature. |
|---|

## 5.4 Safety and control

- Approval modes: Ask-first (default — Claude proposes, you approve), Auto-with-checkpoints (Claude edits freely; every batch is snapshotted and one-click reversible), and Read-only (analysis and advice, no edits).

- Automatic snapshots before every agent batch; a visual history timeline lets you jump back to any point.

- Hard limits: Claude cannot delete source media, cannot overwrite exports without confirmation, and script execution (the escape hatch) is permission-gated per project.

# 6. Features I recommend adding (beyond your 12)

You asked me to add what I think is necessary. These are chosen because they compound the wedge (creator shorts workflow) or are cheap once the core exists:

- Silence & filler removal — auto-cut dead air and fillers ("um", "uh", and Hindi fillers "matlab", "woh", "haan to") from the transcript view, Descript-style. Cheap on top of word timestamps; enormous time-saver.

- Auto-reframe for every ratio — one sequence → 9:16, 1:1, 4:5, 16:9 versions with tracked framing (already built for Shorts; expose it for everything).

- Beat markers & beat-sync — detect music beats (librosa, ISC); snap cuts/transitions to beats; "cut this montage to the beat" as a Claude command.

- AI background removal & blur — person matting without green screen (SAM 2 / BiRefNet), background blur/replace for talking heads.

- Voice-over TTS — generate narration locally with Chatterbox Multilingual (MIT, 23 languages including Hindi) or Kokoro (Apache-2.0); ElevenLabs API optional. Auto-ducks music under it.

- Music ducking & loudness — dialogue-aware auto-duck with editable keyframes; one-click −14 LUFS (YouTube) / −23 LUFS (broadcast) normalization on export. Table stakes done right.

- Project snapshots & versions — named checkpoints, visual diff between versions (frame grid), "restore to before Claude's pass".

- Template format (.sgt) — our .mogrt-equivalent: lock a design, expose text/colors/media slots; the seed of a community marketplace.

- OTIO / SRT / ASS interchange — export timelines to OpenTimelineIO for DaVinci Resolve / Premiere handoff. Pros will not adopt a walled garden; this de-risks trying us.

- Magnific & stock integration — generate images, SVGs, b-roll stills, music and TTS through the Magnific MCP tools you already use, directly into the media bin; plus CC0 stock search. Claude orchestrates: "make a thumbnail from frame 00:12 and upscale it".

- Safe-zone & platform overlays — Reels/Shorts/TikTok UI overlays in the viewer so captions never sit under the like button.

- Screen recorder (2.0) — simple screen+cam capture feeding straight into the timeline; big for tutorial creators, defer until core is stable.

# 7. Feature tiers: MVP → 1.0 → 2.0

MVP is deliberately a complete creator product (the wedge), not a tech demo. 1.0 makes it a credible Premiere alternative for social work. 2.0 makes it a credible After Effects alternative for motion design.

| Tier | Timeline & editing | AI suite | Motion & effects | Claude/MCP |
|---|---|---|---|---|
| MVP (v0.5, alpha) | Import ≤5 GB, proxies, Premiere-grammar timeline (cut/trim/ripple/roll), markers, export H.264/HEVC + SRT | Hinglish subtitles + 4 caption styles; silence removal; auto-reframe 9:16 | Crop + rounded crop; 20 transitions; basic titles; volume/fades | MCP server (~20 tools) incl. get_frame vision; built-in panel; ask-first mode |
| 1.0 (public) | Nesting, adjustment layers, speed ramps, three-point editing, full trim verbs, multi-format sequences | Enhance & Smooth (60/90 fps, upscale); Viral Shorts; voice enhance; background removal; beat sync; TTS | Full Lumetri-class color + scopes; Ultra Key; 8+ caption style families; 60+ transitions incl. GL port; keyframes + graph editor; text animators; shape layers; masks/mattes/blend modes; point tracking | Contact sheets, diff frames, prompts (/shorts, /captions, /rough_cut); .mcpb; auto-with-checkpoints; headless mode |
| 2.0 | Multicam (eval), collaborative review links | Prompted clipping ("ClipAnything"); AI color match; dubbing/localization pipeline | Expressions (JS); 3D layers/camera/lights; planar tracking; particles v1; template marketplace; OpenFX bridge (eval) | Streamable HTTP for claude.ai; MCP Apps interactive previews; skills pack; API for third-party agents |

## 7.1 After Effects / Premiere parity summary

| Capability (source app) | Sangam status |
|---|---|
| Premiere timeline grammar, trims, monitors, markers, nesting | Full parity at 1.0 (core identity) |
| Lumetri Color all six sections + scopes (Premiere) | Full parity at 1.0, AI color match added |
| Ultra Key parameter model (Premiere) | Full parity at 1.0, plus AI no-green-screen matte |
| Captions incl. Hindi (Premiere) | Exceeds: Hinglish + animated per-word styles (Premiere has neither) |
| Keyframes, graph editor, easing (AE) | Full parity at 1.0 |
| Text animators / kinetic type (AE) | Core animator engine at 1.0; full selector modes by 2.0 |
| Shape layers + repeater/trim paths (AE) | 1.0 |
| Masks, track mattes, 38 blend modes (AE) | 1.0 |
| Expressions engine (AE) | 2.0, JavaScript, Claude-assisted |
| Point/planar/3D camera tracking (AE) | Point + AI object tracking 1.0; planar & 3D camera solve 2.0 |
| Roto Brush-class AI roto (AE) | 1.0 via SAM 2 (often better than Roto Brush on people/objects) |
| 3D layers, cameras, lights (AE classic 3D) | 2.0 |
| Advanced 3D renderer, model import, PBR (AE 2024+) | Not planned for 2.0 — niche vs. cost; revisit later |
| Content-Aware Fill (AE) | Not in 2.0; object removal via inpainting is a later cloud feature |
| Particles (CC Particle World class) | 2.0 v1 (GPU), modern defaults |
| Plugin ecosystem (AE SDK / .prfpset / .mogrt) | .sgfx effect/transition format + .sgt templates from 1.0; OpenFX host evaluated 2.0+ |

Explicitly out of scope for v1: full Advanced-3D/PBR parity, Content-Aware Fill, multicam, broadcast caption standards (CEA-708/Teletext), VR effects, and OpenFX hosting. Each is listed with rationale so "all the features of After Effects" stays an honest, dated roadmap instead of a promise that sinks the ship. This mirrors how DaVinci Resolve grew: nail the core, expand every release.

| Read next Document 02 specifies how all of this is built (engine, MCP tool surface, model integration, licenses). Document 03 sequences it into phases with dates. Document 04 is the UI/UX plan with wireframes. Document 05 covers market, competition, pricing and risks. |
|---|
