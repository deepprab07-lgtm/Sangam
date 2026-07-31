SANGAM   AI-native video studio · working codename

DOCUMENT 03 of 06

Development Plan & Roadmap

From empty repo to a shipped 1.0 — phased so every phase produces something you can demo, use, and learn from.

In this document

- Working assumptions (solo + Claude Code, with a small-team variant)

- Build strategy: engine-and-MCP first, Claude as the first user

- Five phases with goals, deliverables, demo scripts and definitions of done

- Timelines for solo vs. small team, engineering practices, and budget

- KPIs, per-phase risk register, and your first 14 days

Prepared for: Prabhdeep

Date: 31 July 2026

Status: Planning draft v1 — all product names, numbers and dates verified against sources as of 31 July 2026 unless flagged.

# 1. Working assumptions

You didn't specify team or platform, so this plan is written for the most likely case and flags where a team changes it: a solo developer (you) working with Claude Code / Cowork as a force multiplier, building desktop-first (Windows primary for your market, macOS close behind), on a machine with an NVIDIA GPU (RTX 4060-class, 8 GB VRAM) for local AI testing. Documents assume full-time effort; a part-time multiplier is given in section 4. If any assumption is wrong, tell me and I will re-cut the plan.

| The one strategic decision this plan encodes Build the engine and the MCP server before building most of the UI — "headless editor with Claude as the first user." Reasons: (1) the agent workflow is the differentiator, so it must be proven first; (2) a working Claude demo is your marketing, your motivation and your test harness from week 6; (3) UI built on a proven command API is straightforward — the reverse (bolting an API onto a UI-first app) is how existing tools got their weak bridges; (4) every feature you add automatically works for both humans and Claude. |
|---|

# 2. Build strategy

- Wedge first: the creator shorts workflow (import → Hinglish captions → styles → clips → export) is the complete product for persona #1 and touches every subsystem shallowly. Motion-graphics depth comes after the wedge works.

- Fast path then hard path: Phase 0–1 uses TypeScript + FFmpeg CLI + WebGPU canvas inside Electron (weeks to a demo). The Rust engine replaces the executor in Phase 2–3 where performance demands it. The document format and MCP tools never change — only the machinery underneath.

- Dogfood weekly: from Phase 0 onward, edit one real video per week with the tool (your own content is ideal — you know what Hinglish creators need). Every friction point becomes a ticket.

- Ship to strangers early: 10 alpha users at end of Phase 1, 100 beta users at end of Phase 2. India creator Discords/WhatsApp groups are the recruiting pool; Hinglish captions are the hook.

# 3. The five phases

## Phase 0 — Proof of the loop (~6 weeks)

Goal: prove the defining loop — Claude edits a real video through MCP and verifies it visually — before any serious UI exists.

- Build: project JSON format v1 + validation; command executor over FFmpeg (cuts, trims, concat, crop, text burn-in); frame server (compose any timecode to PNG); Hinglish transcription pipeline (faster-whisper + Oriserve model + word timestamps); caption burn with 2 styles; MCP server with ~12 tools including get_frame, get_contact_sheet, apply_edits, transcribe, snapshot/undo; .mcpb packaging.

- Demo script (record it — it is your first marketing asset): open Claude Desktop → "yeh 10-minute vlog lo, best 45 seconds nikaalo, Hinglish captions lagao Karaoke style mein, 9:16 export karo" → Claude plans, edits, shows contact-sheet verification, exports. No hands on the editor.

- Definition of done: 3 different real videos edited end-to-end by prompting only; caption word-timing visually correct; total processing < 3× realtime on your GPU; a friend replicates the demo from the README.

- Kill/pivot check: if Hinglish ASR quality disappoints on real creator audio (music beds, noise), evaluate cloud ASR default (Sarvam/ElevenLabs) before proceeding — the wedge depends on caption quality.

## Phase 1 — MVP app (~3 months)

Goal: a usable creator editor — the wedge product — with the Claude panel built in.

- Build: Electron shell with panel/workspace system; viewer with transport + safe zones; Premiere-grammar timeline v1 (tracks, snap, razor, ripple/roll, markers, undo); media bin with 5 GB imports, background proxies, waveforms; captions workspace (transcript editing, 4 style families, position/size controls); crop + rounded crop; 20 transitions; audio basics (volume, fades, music ducking v1, loudness on export); export presets (9:16/1:1/16:9, H.264/HEVC hardware, SRT/ASS); built-in Claude panel (BYO key) with ask-first approvals, activity feed and frame-check cards; silence/filler removal; auto-reframe 9:16.

- Definition of done: you edit a full weekly video start-to-finish in Sangam without touching Premiere/CapCut; 10 alpha users complete a first edit unassisted; crash-free session rate > 95%; Claude completes a 10-step edit request with < 1 intervention on average.

## Phase 2 — The AI suite (~3 months)

Goal: ship the four headline AI features that justify switching, at quality that survives comparison screenshots.

- Build: Enhance & Smooth module (RIFE 60/90 fps + slow-mo, Real-ESRGAN, denoise; job queue, time estimates, before/after slider; SeedVR2 cloud path); Viral Clips module (scoring, ranked candidates UI, speaker-tracked 9:16, batch export); voice enhance (Resemble Enhance / DeepFilterNet + loudness); background removal (SAM 2 + BiRefNet) and background blur; beat detection + beat-snap; TTS voice-over; Lumetri-class color v1 (Basic + Creative + Curves + scopes) and Ultra Key v1; Rust engine replaces the hot paths (compositor + frame server) — the performance release.

- Definition of done: 60 fps smoothing output indistinguishable-or-better vs. Topaz defaults on a 10-clip test set (blind check with 5 editors); viral-clip picks match-or-beat Opus Clip on the same podcast for 3 test creators; 100 beta users; NPS-style "would you be disappointed if this died?" > 40% "very".

## Phase 3 — Motion graphics depth (~4 months)

Goal: the After Effects layer: animation everywhere, kinetic type, full color/keying parity.

- Build: keyframes on every property + graph editor + easing presets; text animators (range selectors, per-character transforms); shape layers with repeater/trim paths; bezier masks + track mattes + full blend-mode set; point tracking + SAM 2 object tracking attached to layers; Lumetri parity completion (Wheels+Match, HSL Secondary, Vignette); full transitions library (GL port + trendy set, 60+); template format (.sgt); caption style authoring UI; OTIO export; remaining Premiere trim verbs (slip/slide, three-point editing, nesting, adjustment layers, speed ramps).

- Definition of done: recreate 5 well-known AE tutorial results (kinetic type, lower thirds, logo sting, tracked callout, keyed composite) start-to-finish in Sangam; a motion designer completes a paid client deliverable in it; Claude reproduces a lower-third from a screenshot reference using vision.

## Phase 4 — 1.0 launch (~2 months)

- Build/polish: onboarding (GPU detect, model downloads, sample project, "first edit with Claude" tour); performance hardening against the targets in Document 02 §9; docs site + 20 tutorial shorts (made in Sangam, naturally); .mcpb listing, MCP registry entry, website; licensing/pricing switches (see Document 05); crash reporting + opt-in telemetry; localization of UI strings (English + Hindi).

- Launch motion: the Phase-0 demo video remade at 1.0 quality; Product Hunt + r/VideoEditing + Indian creator YouTube collabs; "Claude edits my video" is inherently viral content — lean into it.

# 4. Timeline summary

| Phase | Solo + Claude (full-time) | Team of 3 (2 eng + 1 design/eng) | Headline deliverable |
|---|---|---|---|
| 0 · Proof | 6 weeks | 3–4 weeks | Claude edits a video via MCP, verified visually (demo video) |
| 1 · MVP | 3 months | 6–8 weeks | Usable creator editor + Claude panel; 10 alpha users |
| 2 · AI suite | 3 months | 2 months | Enhance, Viral Clips, voice, keying, color v1; 100 beta users |
| 3 · Motion | 4 months | 2.5 months | AE-class animation + full color/keying; pro-usable |
| 4 · 1.0 | 2 months | 6 weeks | Public launch, pricing on |
| Total to 1.0 | ≈ 14–16 months | ≈ 8–10 months | — |

Part-time reality check: at ~15 focused hours/week, multiply solo durations by roughly 2.5 — Phase 0 becomes ~3.5 months and 1.0 lands ~3 years out. If this is nights-and-weekends, the plan still works but the wedge (Phases 0–2) should be treated as the whole product for year one, and Phase 3 only starts if the wedge shows traction. Claude Code genuinely compresses these numbers — the research, boilerplate, shader ports, and test authoring in this stack are exactly what it accelerates — but budget human review on every media-pipeline and licensing decision.

# 5. Engineering practices

- Repo: monorepo (pnpm workspaces + cargo): apps/desktop (Electron+React), engine/ (Rust), ai-worker/ (Python), mcp/ (TS server), formats/ (JSON schemas), goldens/ (test projects + frames).

- CI (GitHub Actions, free tier): lint + unit + golden-frame render tests on every PR; nightly agent-loop test (scripted Claude session builds an edit and asserts against goldens); VMAF/WER quality gates on model updates.

- Claude Code workflow: CLAUDE.md with architecture rules (IDs not indexes, rational time, license screen); skills for repetitive jobs (new .sgfx effect, new caption style, new MCP tool with tests); Cowork scheduled task for a nightly "triage issues + run benchmark set" report.

- Versioned document format from day one with migration tests — breaking creator projects is unforgivable.

# 6. Budget (software ₹0 by design)

| Item | Lean | Comfortable | Notes |
|---|---|---|---|
| Dev software & tools | ₹0 | ₹0 | Everything in the stack is free/open (VS Code, Rust, Node, FFmpeg, models) |
| Claude usage (Code + API testing) | ₹2–4k/mo | ₹8–15k/mo | Claude Pro/Max sub + API for agent-loop tests |
| Cloud GPU (Phase 2 tests) | ₹0–3k/mo | ₹8–15k/mo | Spot A100/H100 hours for SeedVR2/benchmarks; local 4060 covers most |
| Cloud ASR/TTS testing | ₹500–1k/mo | ₹2–4k/mo | Sarvam ₹30/hr, ElevenLabs credits |
| Test hardware | existing PC | +1 used mac mini (~₹40–60k) | macOS build/testing |
| Website, domain, signing certs | ~₹8k/yr | ~₹25k/yr | Code-signing certs are the non-obvious cost (Windows EV + Apple Developer) |
| Alpha/beta incentives | ₹0 | ₹10–20k total | Free lifetime licenses work better than cash |
| Total cash to 1.0 (ex-salary) | ≈ ₹60k–1L | ≈ ₹3–5L | The real cost is time, not money — by design |

# 7. KPIs per phase

| Phase | North-star metric | Supporting metrics |
|---|---|---|
| 0 | Prompt-only edit success rate (3/3 videos) | Frame-verify catches ≥1 real mistake per session (proves the loop matters); processing ≤3× realtime |
| 1 | Time-to-first-export for a new user < 15 min | Crash-free sessions > 95%; caption edit rate (how many words users fix — proxy for WER); weekly active alphas |
| 2 | % of beta users who run ≥1 AI job per session | Blind-test win rate vs Topaz/Opus; job failure rate < 2%; retention week-4 > 40% |
| 3 | A paid client deliverable shipped from Sangam | AE-tutorial recreation success 5/5; Claude vision-guided task success > 80% |
| 4 | Paying conversions in month 1 | Activation funnel; MCP connections per user; refund rate < 5% |

# 8. Risk register (build-side)

| Risk | Likelihood | Mitigation |
|---|---|---|
| Scope monster — "all of After Effects" swallows years | High | The tier map in Document 01 §7 is the contract; anything not in a tier needs a removed counterpart; wedge ships value even if Phase 3 slips |
| Solo burnout / stall | High | Phase gates produce usable+demoable artifacts every few weeks; public build-in-progress audience creates pull; Claude handles the boring 60% |
| Hinglish ASR quality on messy real audio | Medium | Phase-0 kill check; cloud ASR fallback; maintain the 50-clip benchmark; the Oriserve model is swappable by design |
| GPU/driver variance breaks renders | Medium | wgpu abstracts APIs; golden tests on pinned drivers; software rasterizer fallback for CI; per-vendor beta pool |
| Electron performance ceiling for the viewer | Medium | Frames composite in Rust/GPU and blit via shared texture — Electron only draws UI; proven by Cap/OpenCut pattern |
| Model licenses shift under us | Low-Med | License manifest + pinned model versions + hash-verified downloads; permissive-only policy means worst case is "can't update", never "must remove" |
| MCP spec churn | Low | We depend only on tools/images/progress — the stable core since 2024; spec 2026-07-28 tracked via tier-1 SDK |

# 9. Your first 14 days

- Days 1–2: repo + monorepo scaffold; define .sangam JSON Schema v1; pick 5 real test videos (your own Hinglish footage included).

- Days 3–5: FFmpeg command executor: cut/trim/concat/crop/export from a JSON edit list; frame server v0 (compose+PNG at timecode).

- Days 6–8: Hinglish pipeline: faster-whisper + Oriserve Apex + word timestamps; verify CTranslate2 conversion (flagged unknown); WER spot-check on your 5 videos; burn a Karaoke-style caption pass via libass.

- Days 9–11: MCP server v0 (TS SDK): get_project_summary, get_timeline, apply_edits, transcribe, get_frame, snapshot/undo; test from Claude Desktop via .mcpb.

- Days 12–14: first full prompt-only edit; record the demo; write down every failure — that list is your real Phase-0 backlog.

| Read next Document 04 is the UI/UX plan (wireframes included) so the Phase-1 app has a design to build toward. Document 05 covers the market you are launching into, pricing, and the strategic risks. |
|---|
