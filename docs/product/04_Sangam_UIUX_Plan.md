SANGAM   AI-native video studio · working codename

DOCUMENT 04 of 06

UI / UX Plan

Premiere-familiar, beginner-simple, black-white-red — with every asset free, Magnific-generated, or drawn by Claude. Total asset budget: ₹0.

In this document

- Design goals and the black/white/red design system (exact tokens)

- Layout: workspaces and panels, with three annotated wireframes

- The Claude panel UX: approval modes, activity feed, frame-check cards

- Timeline interaction details and the keyboard map

- Onboarding flow, accessibility, and the zero-cost asset manifest with licenses

Prepared for: Prabhdeep

Date: 31 July 2026

Status: Planning draft v1 — all product names, numbers and dates verified against sources as of 31 July 2026 unless flagged.

# 1. Design goals

- Familiar to Premiere users in under an hour. Same panel-dock grammar, same monitor/timeline relationship, same trim muscle memory. We clone the interaction grammar — never Adobe's visual skin, icons or trademarks.

- Simple for CapCut graduates. Progressive disclosure: the default Edit workspace shows only what a creator needs; pro panels (scopes, graph editor, HSL secondary) appear in deeper workspaces, not as day-one wallpaper.

- Black, white and red — and disciplined about it. Red is meaningful, not decorative: it marks the playhead, the primary action, recording/active states, and Claude's presence. If everything is red, nothing is.

- AI visible, never noisy. Claude lives in one dockable panel plus small status chips. The timeline never animates by surprise; every agent change is previewed, attributed and reversible.

- Keyboard-first, because editors live on JKL and Q/W. Every mouse action has a shortcut; the keymap ships printed on one card.

# 2. Design system (tokens)

## 2.1 Color palette

| Token | Hex | Used for |
|---|---|---|
| bg/base | #0E0F12 | App background (near-black, slightly warm) |
| bg/panel | #111318 | Panel backgrounds |
| bg/raised | #16181D – #1C1F26 | Cards, inputs, clips at rest |
| border | #2A2D34 | Hairlines, panel splits |
| text/primary | #E8EAED | Body text (never pure #FFF for long text) |
| text/bright | #FFFFFF | Headings, active tab, emphasized values |
| text/muted | #8A8F98 | Labels, metadata |
| accent/red | #E5484D | Playhead, primary buttons, active/recording, Claude presence |
| accent/red-deep | #C8102E | Pressed states, destructive confirm, brand mark |
| accent/red-tint | #5A1E22 | Caption clips, selected-card fills on dark |
| success | #7BC67E | Completed checks (used sparingly, AI verification ticks) |
| audio/waveform | #7BC67E / #6E9BD8 | Dialogue / music waveforms (color-blind-checked pair) |

## 2.2 Typography & iconography

| Role | Choice | License |
|---|---|---|
| UI typeface | Inter (13px base, tabular numerals for timecodes off) | SIL OFL — free |
| Timecode / mono | JetBrains Mono | SIL OFL — free |
| Devanagari (original-script view) | Noto Sans Devanagari | SIL OFL — free |
| Caption fonts (shipped starter pack) | Anton, Archivo Black, Bebas Neue, Montserrat, Poppins, Teko (Hindi-friendly), Baloo 2 | All Google Fonts, SIL OFL — free |
| Icons | Lucide icon set (1,500+ icons) | ISC — free |
| Custom icons (tool-specific: razor, ripple, matte…) | Drawn by Claude as SVG in the Lucide 24px/2px-stroke style | Ours |

Spacing on a 4px grid (8/12/16 rhythm), radius 6px (cards 8px, pills full), elevation via 1px borders + subtle shadows rather than heavy blur. Motion: 120–180 ms ease-out for panels and cards; zero animation on the timeline itself except the playhead.

# 3. Layout: workspaces and panels

Seven workspaces on the top bar map to jobs-to-be-done, mirroring Premiere's workspace switcher: Media (import/organize), Edit (default), Motion (keyframes/graph editor/animators), Color (Lumetri-class + scopes), Captions, AI Tools, Export. Every panel docks, tabs, floats and resizes with drop-zone highlights; layouts save as custom workspaces; the grave key (`) maximizes the hovered panel exactly as pros expect.

## 3.1 The Edit workspace (default)

Figure 1 — Edit workspace: project/effects left, program viewer center with safe zones and the "Claude is viewing this frame" chip, Claude panel right (dockable/collapsible), Premiere-grammar timeline below with red playhead, caption chips on V3, and proxy status in the bin.

- Viewer: program monitor with JKL transport, quality selector (Full/½/¼), safe-zone and platform overlays (Reels/Shorts UI), export-frame button. A source monitor tab appears when a bin clip is opened (three-point editing).

- Timeline: track headers with lock/mute/solo/target; caption chips render in red-tint so the caption track reads at a glance; tool strip (selection, razor, ripple, roll) with single-key switching; snap and ripple toggles surfaced, not buried.

- Claude panel: right-docked by default, collapsible to a 48px rail with a red presence dot. Detailed spec in section 4.

## 3.2 The Captions workspace

Figure 2 — Captions workspace: word-chip transcript with the Hindi→Hinglish (Roman) language pill, live styled preview, one-click style gallery (Karaoke Fill, Word Pop, Bounce, Neon, Chunk, Typewriter, Minimal, Lyric Mode), and Claude confirming its own frame checks on the right.

Key interactions: double-click a word chip to fix spelling (timing preserved); drag across chips to merge/split caption lines; the style gallery applies to the whole track in one click and remains fully editable after; "Preview 5 seconds" renders a styled burst before committing; the language pill switches transcription mode per sequence or per clip.

## 3.3 The AI Tools workspace

Figure 3 — AI Tools workspace: module rail left (Enhance, Viral Clips, Subtitles, Voice, Background, Reframe) with local-GPU/cloud status; Enhance module with before/after slider, 60/90 fps and quality-model choices, honest time estimates; ranked viral-clip cards below; Claude planning and QC-ing jobs on the right.

Every AI module follows one contract: pick scope (clip / in-out range / sequence) → choose mode → see honest time estimate → job runs in queue → result lands as new media with a before/after review card. Nothing overwrites; everything is comparable.

# 4. The Claude panel — detailed UX

## 4.1 States and anatomy

- Idle: input box ("Ask Claude to edit, fix, or explain…"), recent actions, suggested prompts based on context (clip selected → "enhance this clip", captions present → "restyle captions").

- Planning: Claude posts a numbered plan with scope and cost hints ("~9 min GPU") before touching anything in ask-first mode.

- Working: live activity feed with per-step ticks and one progress bar; the timeline shows ghost previews of pending changes (dashed red outlines) rather than mutating silently.

- Verifying: frame-check cards — thumbnail + what was checked + pass/fail ("subtitle inside safe area · contrast 11.2:1 ✓"). This is the trust-builder; it shows the vision loop working.

- Needs approval: Approve edits (red, primary) / Review each / Undo. Approve-all applies the batch; Review-each steps through diffs with before/after frames.

## 4.2 Approval modes and trust

| Mode | Behaviour | Default for |
|---|---|---|
| Ask first | Plan → approve → execute → verify → report | Everyone (default) |
| Auto with checkpoints | Executes freely; auto-snapshot before every batch; end-of-run report with per-batch undo | Power users, long jobs |
| Read-only | Analysis, explanations, QC reports — no mutations | Client review sessions |

Attribution and reversibility rules: every agent-made change is tagged in History as "Claude: <description>"; the History panel gets a "restore to before last Claude batch" pin; the red "Claude is viewing this frame" chip appears whenever a snapshot is taken (transparency), and a per-project privacy switch disables vision tools entirely for sensitive footage.

# 5. Timeline interactions & keyboard map

Grammar follows Premiere: snapping magnetizes to edit points, markers and the playhead but never force-closes gaps; ripple-delete closes them deliberately. Optional "magnetic mode" (CapCut-style auto-ripple) is a toggle for migrants, off by default. Clip chips show name, fx badge, speed badge and a red caption-link glyph when captions are attached. Right-click menus stay short (8 items max); everything else lives in panels.

| Action | Key | Action | Key |
|---|---|---|---|
| Play / pause | Space | Shuttle | J · K · L |
| Mark in / out | I / O | Insert / overwrite from source | , / . |
| Razor at playhead | Cmd/Ctrl+K | Razor tool / Selection tool | C / V |
| Ripple trim prev / next edit | Q / W | Ripple / Roll tool | B / N |
| Snap toggle | S | Add marker | M |
| Zoom to fit / in / out | \ / = / - | Maximize hovered panel | ` |
| Undo / redo | Cmd/Ctrl+Z / Shift+Z | Ask Claude (focus panel) | Cmd/Ctrl+J |
| Export | Cmd/Ctrl+M | New sequence from clip | Cmd/Ctrl+N |

# 6. Onboarding & first-run

- Setup (3 screens max): GPU detect with honest capability read-out ("RTX 4060: everything local · no GPU: captions and clips run on CPU, enhancement via cloud") → language pair default (Hindi→Hinglish preselected for Indian locale) → optional model pre-download with sizes shown.

- First edit tour: a bundled 90-second sample project opens with three glowing prompts: drop a cut, apply a caption style, and "ask Claude to make a 15-second teaser" — the aha moment is scripted to arrive inside five minutes.

- Empty states teach: every empty panel shows one sentence + one action (empty timeline: "Drag a clip here — or ask Claude to build a rough cut").

- Claude connection: the panel works with a bundled starter allowance or BYO API key; connecting Claude Desktop instead is a one-click .mcpb install with a 20-second explainer video.

# 7. Zero-cost asset manifest

Everything visual in the product and its marketing comes from three free sources, per your requirement. License compliance is a build step (a manifest file lists every asset, source and license; CI fails on unknowns).

| Asset | Source | License / cost |
|---|---|---|
| UI + caption fonts | Google Fonts (Inter, JetBrains Mono, Noto Devanagari, Anton, Bebas Neue, Poppins, Montserrat, Teko, Baloo 2) | SIL OFL · ₹0 |
| Icon set | Lucide | ISC · ₹0 |
| Custom tool icons, logo mark, empty-state illustrations, diagrams | Claude-drawn SVG (this document's wireframes are the proof) | Ours · ₹0 |
| Onboarding art, website heroes, style-gallery thumbnails, marketing images | Magnific MCP generation (images, SVG, upscale), art-directed to the black/white/red system | Per Magnific plan you already hold · no per-asset cost |
| Sample project media | Your own footage + CC0 sources (Pexels/Pixabay, license text bundled) | ₹0 |
| Transition/effect shaders | GL Transitions port (per-file license check, predominantly MIT) + our own WGSL | ₹0 |
| Sounds (UI) | None — silent UI by design; export chime synthesized in-app | ₹0 |
| Demo/tutorial videos | Made in Sangam itself, voiced via local TTS (Chatterbox MIT) or your own voice | ₹0 |

# 8. Accessibility & localization

- Contrast: body text #E8EAED on #111318 ≈ 15:1; muted text ≥ 4.6:1; red #E5484D reserved for large text, icons and fills — never small body text on dark (fails AA). Every red state pairs with a shape/label cue, so color is never the only signal.

- Keyboard & focus: full keyboard traversal with visible 2px focus rings (white, not red — red means playhead/primary); screen-reader labels on all controls; timeline exposes an accessible list model.

- Motion & vision: reduced-motion mode kills all UI animation; UI scale 100–200%; color-blind-safe waveform/label palette (checked for deuteranopia/protanopia).

- Localization: English UI at launch; Hindi and Hinglish UI strings at 1.0 (the audience deserves it); all strings externalized from day one.

| Read next Document 05 places this product in the July-2026 market: competitors, the open lane, pricing models and the honest risk list. |
|---|
