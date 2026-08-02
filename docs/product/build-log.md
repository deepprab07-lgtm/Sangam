# Build log

The wave-by-wave record, moved out of `CLAUDE.md` on 1 August 2026 so the
memory file could go back to being a map. Nothing was edited on the way — the
entries below are verbatim, oldest first.

**This is history, not the current state.** For where the build stands now
read `docs/product/roadmap-status.md`; for how a subsystem actually works read
the file named in its entry under `docs/engineering/`. An entry describes what
was true when it was written, which for the older ones is no longer true —
several were superseded by later waves, and a few record bugs that were later
fixed.

Why keep it. Almost every entry carries a *reason*: an alternative that was
tried and rejected, a number that was measured, a bug that a particular kind
of check caught. Those are the expensive parts, and they are the ones a
changelog written from commit subjects would lose.

---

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
- **2026-08-01 (installed-app wave): three bugs found by Prabhdeep RUNNING
  the Windows build, not by any test here.** Records in
  `docs/engineering/packaging.md` §2c and §3d.
  - **The packaged app looked for the Python ai-worker inside its own asar.**
    Its words: `the Python ai-worker is not installed (no
    E:\001\Sangam\resources\app.asar\node_modules\@sangam\ai-worker\src)`.
    Two bugs in one line — the path was computed at MODULE LOAD by walking up
    from `import.meta.url` (right in a checkout, inside the archive once
    packed), and the worker **was not shipped at all**. Transcription is the
    wedge; it was unreachable on every installed copy. Now: `aiWorkerSrc()` /
    `pythonBin()` read at CALL time (the `bin.ts` lesson), one resolver shared
    by the host and the MCP server through a new `@sangam/mcp/transcribe`
    subpath instead of two copies; `src/host/ai-worker-runtime.ts` resolves
    once at boot (env → `$resourcesPath/ai-worker/src` → repo, probing for
    `sangam_ai/__init__.py` because `resourcesPath` is set in a DEV run too
    and points somewhere with no worker); `extraResources` ships the tree
    outside the asar; the `.mcpb` packs it and `bin/sangam-mcp.js` publishes
    the variable, so a STANDALONE Claude Desktop install has it too.
    `check_health` gained `aiWorkerPath` and the setup screen names it —
    **a boolean cannot be diagnosed**, and the old line told an installed copy
    to run `pip install -e ai-worker` in a repo it does not have.
  - **A second launch started a second ENGINE.** Visible as `mcp.port_in_use`
    in Settings and an MCP server on 5176 — not the port the `.mcpb` manifest
    names — but the port clash was the lesser half: two `ProjectSession`s over
    one `project.sangam`. `app.requestSingleInstanceLock()` before
    `whenReady`, so the loser quits before it loads a host or binds anything;
    the winner raises its window and speaks up ONLY when the second launch
    named a different project (both paths, plus "nothing was changed"). It
    does not switch projects — that would be a mutation nobody asked for.
    `SANGAM_ALLOW_MULTIPLE=1` opts out for a dev build beside an installed
    one; an env var because no command in the API can write the environment.
  - **`SANGAM_PROJECT_DIR` pointing at an empty folder started the app with no
    project**, because this shell only opened and never created — while the
    HTTP dev host had always done both. Now it creates on missing (1080x1920
    @30, folder name as the project name) and reports BOTH reasons when both
    fail, to the WINDOW as well as stderr: whoever set the variable in a
    shortcut never sees stderr.
  - New check `pnpm -C apps/desktop smoke:single-instance` — the only one that
    spans two processes, because the lock does not exist inside one. It starts
    a shell, launches a second with `SANGAM_SECOND_INSTANCE_PROBE=1`, and
    asserts the probe was refused, the first shell logged the notice naming
    both projects, and the first shell is STILL RUNNING. Run with
    `SANGAM_ALLOW_MULTIPLE=1` it fails, so it is not vacuous. Writing it also
    caught the check hanging after printing PASS: `xvfb-run` runs Electron as
    a child, so killing it orphaned a process still holding our pipes — fixed
    by spawning detached and killing the process GROUP.
  - 1128 TS tests (88 formats + 461 engine + 125 mcp + 454 desktop, 1 skipped)
    + 11 golden cases. New: `apps/desktop/test/single-instance.test.ts`, four
    ai-worker cases in `test/packaging.test.ts`. Verified on the packed Linux
    binary: `smoke:packaged` reports `ai-worker from resources
    (…/release/linux-unpacked/resources/ai-worker/src)`, and
    `import sangam_ai.transcribe` succeeds from the extracted `.mcpb`.
- Next: Phase 4 (installers, signing, licence enforcement, cloud metering,
  the bundled sample project) and Rust milestone 3. See
  `docs/product/roadmap-status.md` for the five-minute read on every phase.

- **2026-08-01 (the gap wave): `docs/product/feature-spec.md`, and the first
  items off it.** Prabhdeep asked what an After Effects-class editor has that
  Sangam does not. The answer became a 1,500-line spec — ~110 unbuilt AE
  capabilities in Parts 1–11, the barely-started Premiere half in Part 12, each
  with what it is, what it does, how to use it and the MCP ops that would drive
  it. Two things came out of writing it that were not in the brief. First,
  **Appendix A**: an external review had listed fifteen SHIPPING features as
  gaps — ripple trim, marker CRUD, LUTs, proxies, `.sgt` templates — purely
  because no document named them, so the appendix is now the verified inventory
  of what exists and the rule is that landing a feature and naming it there is
  one commit. Second, the only unretrofittable item on the whole list is
  **colour management**, because it is a FORMAT decision.
  - `assets/sample/mountain-road.mp4` became THE test video, at Prabhdeep's
    request and then permanently in memory. It is adversarial by luck and kept
    for it: **1916 wide** (not 1920 — `yuv420p` needs even axes and the
    fit/pad/crop arithmetic rounds), **24 fps** (every other test ran 30 into
    30, so the conform path only agreed with itself), and a dark night scene
    where banding and a wrong matrix show. Resolved through `sampleMediaPath()`,
    never hard-coded. It has NO AUDIO, so captions, transcription, ducking and
    the WER benchmark still wait on real creator audio.
  - **`transform.scale` did nothing, and rotation SHRANK the layer.** The
    effect's filters ran inside the clip chain and `fitFilter`'s
    `force_original_aspect_ratio=decrease` ran straight after, undoing them.
    The unit test that claimed to cover it passed **vacuously** — "red here,
    black there" held either way. Fixed by emitting the transform after the
    fit; golden case `12-transform` records six placements so the next
    regression is a picture, not a pass.
  - **Anchor point** (AE's rule: position moves the ANCHOR), **non-uniform
    scale** as multipliers on scale so all three stay live, and **solid
    layers** (`add_solid_clip`; the colour on the EFFECT, so two solids share
    one virtual media). The solid shipped invisible for an hour because
    `drawbox` leaves alpha at 0 — measured, not guessed: the canvas reads
    (34,68,255,**0**).
  - **`describe_capabilities`**, composed once in `mcp/src/capabilities.ts` and
    served by both MCP modes and the app, with `exportLane` per param read from
    the renderer at call time so it cannot drift from what export does.
  - **The `.sgfx` effect library**: a JSON manifest format plus fourteen
    built-ins (blurs, sharpen, mosaic, edges, chroma shift, threshold, lens,
    corner pin, flip, noise add/remove, invert, channel mixer), taking effect
    types from 15 to 30. Interpolation is a SECURITY surface — ffmpeg has
    `movie`, `lut3d` and `ass` — so values render by TYPE, `string`/`path`
    params are banned from filter strings at load time, and unknown param refs
    are rejected. All fourteen shipped **invisible to Claude** at first because
    `capabilities.ts` read the hand-written array instead of `allEffectSpecs()`;
    caught by asking the packed `.mcpb` for category `blur` and getting `[]`.
  - **Colour fields reserved**: `WORKING_SPACES`/`INPUT_SPACES`/`ALPHA_MODES`/
    `BIT_DEPTHS` in the format, `RENDERER_COLOR` saying what the ffmpeg lane
    ACTUALLY does (8-bit, no transform, straight alpha, YUV blending), and
    every export naming the declarations it ignored. The document format is
    final from day one; the pipeline is not, and neither pretends otherwise.
  - The anchor nearly shipped a filed bug that did not exist: an edge check
    said the layer began 212px in. The CHECK was wrong — it scanned for the
    first pixel above a brightness threshold, and the sample clip opens on a
    shadowed cabin whose left columns are darker than that. **A brightness
    threshold is not an extent measurement.**

- **2026-08-01 (track mattes): one layer cutting another — feature-spec §1.5
  CLOSED.** The most-used technique in motion graphics, and the item the spec
  ranked fourth to build. `Clip.trackMatte { source, mode }` with four modes
  (alpha/luma, each invertible), `set_clip_props { trackMatte }` to set and
  `null` to remove.
  - The matte source runs **the whole layer pipeline** — its own retime, crop,
    effects, fit, mask and transform — before being reduced to a matte with
    `alphaextract` or `format=gray`, `negate` for the inverted variants, then
    `alphamerge`. That is the feature, not a detail: a matte you can blur,
    grade, transform and keyframe is what makes "text filled with footage" and
    the shape-driven reveal one mechanism instead of five. The source stops
    compositing on its own.
  - **Preview and export compose it identically**, and the test that pins that
    pulls a frame back OUT of the encoded file rather than trusting the export
    ran. Getting there cost a real bug: the export's hand-written
    `pad=w=max(iw\,W)` used `\,` in a TypeScript template literal, which is
    not an escape TS knows, so it collapsed to a bare comma and ffmpeg died
    with `No option name near 'max(ih'`. The frame server never had it because
    it goes through the shared `padToSequence()`.
  - Refused with coded errors rather than half-rendered: `matte.self`,
    `matte.unknown_source`, `matte.other_sequence`, `matte.chained`. Partial
    coverage is legal, renders, and the export **warns by name** with both time
    ranges.
  - Both halves of the pairing are in `get_timeline` — `trackMatte` on the clip
    that is cut, `mattes` on the one doing the cutting. Without that second key
    a layer on top, unmuted and full of picture draws nothing, and neither a
    person nor an agent can tell a matte from a bug. `describe_capabilities`
    grew a `trackMatteModes` section; **no new tool** (the surface stays 41/36).
  - A **Track Matte** control in the timeline toolbar beside Crop, offering
    only layers that overlap the selection and are not themselves matted — a
    menu that lists a choice the engine rejects is a menu that lies.
  - Writing the wire-schema test found the second real bug: `toEditOp` silently
    DROPPED `trackMatte`, so an agent's op would have been accepted and done
    nothing. The op input takes a plain `string` source, not the branded
    `ClipId` — an op is untrusted input, which is exactly where an unknown id
    has to be caught.
  - Golden case `14-track-matte`: a blurred luma matte and its exact inverse
    (one frame cannot catch a build that ignores `_inverted`), type filled with
    footage, and a star punched out of a layer. The blur is deliberate — two
    sample points can say WHETHER the cut happened and never how its edge
    looks.
  - Reachable from everywhere it should be, and honest where it cannot cross:
    `validateDocument` catches a dangling, self- or chained matte in a FILE
    (`applyEdits` only sees edits), and `export_otio` adds a `trackMatte` drop
    — OTIO stacks tracks but cannot say one CUTS another, so a re-import looks
    *wrong* rather than merely plain, and the params ride along in
    `metadata.sangam.trackMatte`.
  - 1201 TS tests (89 formats + 522 engine + 129 mcp + 461 desktop, 1 skipped)
    + 14 golden cases. New: `engine/test/track-matte.test.ts`,
    `apps/desktop/test/matte-ui.test.tsx`, `mcp/test/capabilities.test.ts`.

- **2026-08-01 (graph effects): `.sgfx` learns to BRANCH, and glow, drop shadow
  and soft focus ship.** The effect library's own header said the missing
  effects were all the same shape — the layer split, a copy processed, the two
  recombined — and named glow as the most-requested of them. A step is now
  either linear (`filter`) or a graph (`branch` + `merge`), where merge is
  `blend` (mode from an enumerated list, plus an opacity template) or `overlay`
  (with the branch optionally UNDERNEATH, which is exactly what a drop shadow
  is). Effect types 30 → 33. Full account in `docs/engineering/effects.md`.
  - The emitted graph is the shape `hslSecondaryBuild` and the Ultra Key
    already used by hand — `;` opens a chain inside the clip's chain and the
    last one carries no output label — so it is still one string in `steps[]`
    and **nothing upstream had to learn a new shape**. Labels are scoped by
    clip; two clips with the same effect id in one `filter_complex` would
    otherwise collide.
  - **A third pipeline STAGE**, `post_geometry`, because a drop shadow at
    ordinary clip stage is useless: it sees a full-frame opaque picture with no
    silhouette to cast, and the rounded crop that would give it one has not
    happened yet — so it rendered nothing and the crop discarded the nothing.
    It now runs after fit/crop/mask and before the transform, where After
    Effects puts layer styles, in both the frame server and the export.
  - **The magenta glow.** The bright pass was `lutyuv` on the luma plane, which
    zeroes a dark pixel's brightness and leaves its CHROMA at full strength;
    screened back, the night scene came out violently magenta — mean per-pixel
    chroma up **122**. Over `testsrc2` bars the identical filter looked like a
    perfectly reasonable bloom. Caught by rendering the sample clip and looking
    at it, fixed with a per-channel `lutrgb` gate, and pinned by a test that
    fails at 122.6 against the reverted code. This is the case for the real
    test video in one bug.
  - **The pad that outlived its size.** The shadow's offset is an `iw`-relative
    pad/crop pair, and `pad` evaluates its geometry at CONFIG time. With a
    buffering `gblur` between the branch head and the pad, a graph reinit — the
    1916-wide sample's fitted size lands a pixel differently once a real frame
    arrives — left the pad configured for the old size and ffmpeg refused the
    frame. Moving the shift BEFORE the blur fixes it and costs nothing, because
    a blur is translation-invariant.
  - Golden case `15-graph-effects` records all three on real footage beside the
    untouched frame: a graph effect that silently did nothing would make one
    panel identical to the reference, which no per-effect threshold catches.
  - 1211 TS tests (89 formats + 532 engine + 129 mcp + 461 desktop, 1 skipped)
    + 15 golden cases.

- **2026-08-01 (`.sgfx` from disk): the format becomes a PLUGIN story.** Until
  now a manifest had to be compiled into the bundle, which gets "the 45th
  effect costs what the 5th did" for us and none of it for a user. `.sgfx`
  files now load from `SANGAM_SGFX_DIR` or `<userData>/effects` (one level of
  subfolder), at boot in the Electron shell, the dev host and the standalone
  MCP server, each printing what happened. `examples/effects/` ships a working
  pack — a duotone and a graph-shaped spotlight — plus the author's guide.
  - **Nothing throws.** A folder with one broken manifest loads the other nine
    and names the broken one with its file and a code. A loader that threw
    would turn a typo in somebody's effect into an app that will not start.
    `validateManifest` grew SHAPE checks first, because it is now the boundary
    for a file somebody else wrote: `params: "hi"` would otherwise read
    `.length` off a string and sail through.
  - **A user manifest may not redefine a built-in** (`sgfx.shadows_builtin`),
    because `blur.gaussian` meaning two things is a project that renders
    differently elsewhere with nothing on screen to say so. Anything from disk
    carries a `source` in `describe_capabilities`, which also gained an
    `effectsFolder` block with the directory, the count and every rejection —
    "my effect does not appear" has to be answerable without a log file.
    Project-local effect folders are deliberately NOT read: a `.sangam` from
    someone else must not bring effects the person opening it never installed.
  - **An unknown effect type now WARNS at export** rather than vanishing.
    Rendering the picture minus the effect is the forward-compatibility rule
    and stays; doing it silently is how a delivered file loses a grade.
  - **The purple spotlight.** ffmpeg's `blend` applies its mode to every plane
    it is handed, and on YUV that includes U and V — centred at 128 — so
    screening a blurred copy swung the whole frame violet. The example
    spotlight came back purple through the frame server and looked perfect run
    against an RGB PNG on the command line, which is exactly how it survived a
    first look. `blend` merges are now pinned to `gbrap` by the COMPILER: a
    manifest author cannot be expected to know this, and `gbrp` would drop the
    alpha a title needs. Glow was already correct by accident — its branch
    forced `format=gbrp`, so negotiation had already moved the blend to RGB.
    Prototyping a filter outside the renderer proves less than it looks like.
  - 1220 TS tests (89 formats + 541 engine + 129 mcp + 461 desktop, 1 skipped)
    + 15 golden cases (`graphfx@2_5` re-recorded and looked at:
    soft focus deepens and blooms, with no colour cast). `docs/engineering/effects.md` is new.

- **2026-08-01 (mastering + alpha): output can enter a professional pipeline.**
  `feature-spec.md` ranked this fifth with the reason in one line — "without
  ProRes and alpha, output cannot enter a professional pipeline" — and a
  long-GOP H.264 is a delivery file, not a hand-off. Three INTRA codecs now sit
  beside the delivery encoders: **ProRes** (all six profiles via `prores_ks`),
  **DNxHR** (five) and lossless **QuickTime Animation**. All ffmpeg-native, so
  nothing needed `--enable-gpl` or `--enable-nonfree`. Full account in
  `docs/engineering/rendering.md`.
  - Refused rather than discovered: mastering codecs are mov/mkv only (ProRes
    in an mp4 is a file half the world cannot open), they take **PCM audio**
    (a master with a lossy 192k mix inside it is a contradiction), and they
    take **no crf and no bitrate** — an intra codec's rate control IS its
    profile, so passing either would be accepted and ignored. The UI hides rate
    control for them and estimates size from the published data rate.
  - **`alpha: true`** keeps transparency for a lower third, a logo sting or a
    keyed subject. ProRes 4444/4444XQ, qtrle, or VP9 in WebM; everything else
    refused with a coded error rather than written opaque.
  - Three things had to be true at once and two were not. The lavfi base needed
    `,format=yuva444p` appended (a bare `color=black@0` negotiates to yuv420p);
    every `overlay` needed `:format=yuv444:alpha=straight`, because the filter
    **defaults to `format=yuv420`** and flattened what the canvas was carrying
    — three encoders looking broken for one filter's default; and the final
    `format=` had to be the single source of truth rather than a `-pix_fmt`
    beside it, or the chain converts twice and drops the alpha in between.
  - **Verifying WebM alpha needs `-c:v libvpx-vp9` explicitly.** ffmpeg's
    native vp9 decoder ignores the alpha side-stream, ffprobe reports plain
    `yuv420p`, and the only evidence is `TAG:alpha_mode=1`. The first check
    trusted the default decoder and nearly filed a working feature as broken.
  - Surfaced everywhere: `get_export_capabilities` probes `prores_ks`
    specifically (ffmpeg ships three ProRes encoders and only that one does
    4444) and returns an `alphaEncoders` list; `start_export` takes
    `proresProfile` / `dnxhrProfile` / `alpha` in both MCP modes; the Export
    workspace offers the profiles, disables the alpha box where it cannot be
    honoured, and switches ProRes to 4444 when you tick it.
  - 1231 TS tests (89 formats + 550 engine + 129 mcp + 463 desktop, 1 skipped)
    + 15 golden cases. `engine/test/mastering-export.test.ts` measures alpha
    out of the ENCODED FILE at two points, and pins that an ordinary export is
    still opaque everywhere.

- **2026-08-01 (relink): a moved drive stops being fatal.** `feature-spec.md`
  ranked this tenth with the reason in six words — "move a drive and every
  project breaks" — and the failure is total and quiet: the project opens, the
  timeline is intact, every grade and caption is where it was, and nothing
  renders. Full account in `docs/engineering/media.md`.
  - **Knowing** is a filesystem check (`mediaOnline`), never a document field:
    storing "offline" would go stale the moment somebody plugs the drive back
    in. Virtual kinds are always online — a title has no file to lose.
  - **Finding** walks a folder the user names, matching BASENAME and then
    reporting whether the SIZE agrees. `exact` (name and size) versus `name`
    (probably a re-encode) is the whole point: swapping in a re-encode silently
    gives a cut that plays different frames, and nobody finds out until they
    watch it. `MediaItem.sizeBytes` is recorded at import to make that
    distinction possible — not a hash, because hashing 5 GB at import costs
    minutes and this is a disambiguator, not a proof.
  - **Doing** is an EDIT OP, `relink_media`, so it is transactional, undoable,
    and costs NO tool slot. Only the path moves: duration and dimensions stay
    as the document has them, so no clip ripples, and a shorter replacement is
    reported by `validateDocument` rather than guessed at here.
  - **A missing file now renders a MEDIA OFFLINE card** naming it — the
    design-system red on near-black, in the frame server and the export alike,
    the way Premiere does it. Failing the whole render on one bad path is
    defensible and useless: an editor needs to see WHICH shot is missing and
    WHERE. The export warns with the path, because "3 clips were offline" tells
    somebody there is a problem and the path tells them which drive to plug in.
  - The Media workspace badges an offline item red on its card and offers
    search-and-relink in the inspector, with the size mismatch spelled out.
  - **A shape change worth remembering.** `list_media` answered with a bare
    ARRAY in the standalone MCP server and an object from the host command;
    adding `relinkCandidates` moved the tool to the object shape and broke two
    callers that indexed it directly. A tool's RESULT SHAPE is an API, and the
    only thing that caught it was a test that consumes the tool the way a
    caller does. Both modes now agree with the host command.
  - 1243 TS tests (89 formats + 561 engine + 129 mcp + 464 desktop, 1 skipped)
    + 15 golden cases. `docs/engineering/media.md` is new.

- **2026-08-01 (source timecode): the last cheap item on the build order, and
  what makes the new masters an actual hand-off.** A client's notes, a chapter
  list and a colourist's conform are all conversations in timecode; a ProRes
  master that starts at 00:00:00:00 when the timeline starts at 01:00:00:00
  puts every one of those notes an hour out.
  - `MediaItem.startTimecode` read at import from a `tmcd` stream, a
    format-level tag or a video-stream tag — which one is a property of the
    CAMERA, not the format. **Absent when the file has none**, because an
    invented 00:00:00:00 is indistinguishable from a real one and a conform
    against it would look right and be wrong.
  - `ProjectSettings.startTimecode` for the sequence, `sourceTimecodeIn` on
    every clip in `get_clip`, `set_media_props` / `set_sequence_props` to set
    them, and `-timecode` on every export defaulting to the sequence's own —
    an export that needed it passed by hand is one somebody forgets on the
    take that matters.
  - **`formats/src/timecode.ts` is integer arithmetic on FRAME NUMBERS**, never
    seconds: going through a float is how a long timeline lands one frame out.
    Drop frame is done properly — the SEPARATOR carries the flag (`;` vs `:`,
    108 frames an hour apart), a label drop frame skips is REFUSED rather than
    rounded to a neighbour, and a `;` on 25 fps is refused rather than read as
    non-drop. 23.976 has base 24 and no drop-frame form.
  - The test **round-trips every frame of an hour at 29.97 drop** and ten
    minutes at 59.94. A hand-written table only covers the cases somebody
    thought of; the walk covers the 54 minute boundaries, the six ten-minute
    exemptions and the hour rollover without anybody having to think of them.
    The first hand-derived implementation was right for the first minute and
    wrong at 01:00:00;00, which is exactly what that test is for.
  - **`text.timecode`, the burn-in**, closing the gap this entry first named
    as missing. Two implementations of one effect: `drawtext`'s `timecode=`
    counts up from the first frame the FILTER sees, which is right for an
    export and wrong for the frame server (a single-frame render would show
    the clip's opening label whatever instant was asked for), so the preview
    draws a fixed string the renderer computed. It draws NOTHING when there is
    no timecode to draw — a confidently wrong 00:00:00:00 is worse than none.
    The label needs its own escaping, not `escapeDrawtext`: that turns a colon
    into `\\:`, ffmpeg splits the option list there, and the error you get is
    about a nonsense COLOUR.
  - **The readout, and the two-paths bug it was.** The timeline and viewer
    carried their OWN timecode arithmetic — rounding 29.97 to 30 and counting
    plainly — so the number on screen sat 108 frames an hour away from the
    exported file and the burn-in. Both now go through
    `formats/src/timecode.ts`. `formatTimecode` is a DURATION (never offset)
    and `formatPosition` is a POSITION (offset by the sequence start); mixing
    them would make every clip in the bin an hour long. The ruler follows the
    same start, because a ruler reading `0:05` beside a playhead reading
    `01:00:05:00` is two clocks on one screen.
  - **The readout is also the control**: clicking it sets the sequence start,
    and `00:00:00:00` CLEARS the field rather than storing a zero — "unset" and
    "starts at zero" are the same picture and only one should survive a round
    trip. It lives there because the app has no sequence-settings surface yet.
  - 1275 TS tests (102 formats + 573 engine + 129 mcp + 471 desktop, 1 skipped)
    + 15 golden cases.

- **2026-08-02 (the rig): expression controls, parameter links, and templates
  that are finally PARAMETRIC.** `feature-spec.md` build-order #7, and the item
  §12.8 called "the rigging primitive. Without them expressions can compute but
  nothing can be *exposed*." Four effects that draw nothing —
  `control.number` · `control.color` · `control.checkbox` · `control.point` —
  and one op, `set_param_link`, that makes any effect param read one:
  `driven = control * scale + offset`.
  - **Declarative, not an expression language**, on the same reasoning that
    kept expressions out of `.sgfx` guards: a language is another parser to
    specify, sandbox, version and get wrong, inside a document format that is
    final from day one. An affine map covers what a rig actually does — scale a
    value, invert it, offset it, share it. Expressions stay the 2.0 item they
    always were and will read the same controls when they arrive.
  - **Cycles are impossible by construction, not detected.** A link's source
    must be a `control.*` effect and a control is never itself driven, so there
    is no graph to walk, no depth limit to pick and no cycle check at render
    time — the one class of bug a rigging feature usually ships with.
  - **A link is a LENS, not a rewrite.** The driven param's own value stays
    stored, so unlinking restores exactly what the user last typed. Anything
    unresolvable is left alone rather than zeroed — a missing control, a colour
    wired to a size — because a layer that quietly went black because a rig was
    half-built is worse than one that kept its own value.
  - **Order, and what the export can't do.** Keyframes evaluate first, then
    links, so a link wins over the driven param's own animation exactly as an
    expression overrides keyframes in AE. The control itself is evaluated at
    the instant, which is how a rig ANIMATES. The export cannot drive another
    effect's filter per frame through sendcmd, so it bakes at the clip midpoint
    and NAMES the control in its warnings.
  - **`set_effect_params` gained `merge`.** The op has always REPLACED the
    params it was given, which is fine when a panel round-trips a whole effect
    and a trap the moment anything writes one knob: `{ value: 200 }` on a
    control would have deleted its label and slider bounds. The default is
    unchanged; the flag is documented in the MCP schema, where nothing had ever
    said which it was.
  - **Templates became parametric**, which was the point of the whole item.
    Every control in a design becomes a SLOT (number / colour / boolean / two
    for a point), the rig travels with the `.sgt` remapped to template ids and
    remapped again to fresh ids on instantiation, and a slot writes the
    CONTROL — so a design with one knob and eight links asks for one number. A
    link whose control was left out of the selection is dropped and named.
    `boolean` is a new slot kind carrying `"on"`/`"off"`; `"yes"` is refused
    rather than written and silently read as off.
  - **In the app**: a Controls section in the Motion workspace listing every
    control in the PROJECT (a rig lives on its own layer, so listing only the
    selected clip's would miss the commonest rig there is), and a link picker
    on every numeric property row. Same ops as Claude uses — one command API.
  - **Zero new tools.** 41 standalone / 36 live, unchanged. An entire AE
    subsystem arrived as one op plus four catalogue entries.
  - The tests MEASURE: the bar's width across the frame, not two sample points,
    because this project already shipped a scale bug that survived months
    behind "red here, black there". A frame is pulled back out of the encoded
    export and measured too. Golden case `16-rig` pins a feature that leaves no
    trace in the document at all.
  - 1299 TS tests (102 formats + 591 engine + 129 mcp + 477 desktop, 1 skipped)
    + 16 golden cases.

- **2026-08-02 (the wedge): Devanagari kinetic captions, per akshara.**
  `feature-spec.md` §4.5 named this the worst gap in the text engine:
  *"Complex scripts fall back to whole-line animation — which means Hinglish in
  Devanagari cannot use per-character caption styles, and that is the wedge."*
  A Hindi creator got one sliding block of text where an English creator got
  Word Pop.
  - **The fix is the one the spec named: animate per CLUSTER.** Splitting
    Devanagari into code points is mojibake — the matra ि is typed after its
    consonant and drawn before it, क् + ष becomes the conjunct क्ष, a lone
    matra draws a dotted circle. Splitting at ORTHOGRAPHIC SYLLABLE boundaries
    is not: an akshara is exactly the unit inside which that reordering
    happens, so each one handed to its own `drawtext` **with shaping still on**
    comes back correct. It is also the unit a reader calls "a character".
  - `clusterize()` is the rule and it is orthography, not rendering, so it is
    tested with no font in sight. Bounded by `isClusterable()` to the nine
    Indic blocks from Devanagari to Malayalam, which share one code point
    layout. Arabic is NOT a cluster problem — a letter's shape depends on its
    neighbours — so it keeps the whole-line fallback and says so.
  - **The mixed line, and a real bug found by looking at one.** Rendering
    `kya हाल hai` with an animator came back as `kya ▯▯▯ hai`. Two causes, both
    fixed: `buildTextLayerSteps` read the font off the effect's params while
    the layout had been measured against the SUBSTITUTED face, so every
    animated Devanagari title drew tofu; and one `drawtext` means one font
    while no bundled face carries both scripts. A split layout is one draw per
    unit, so `LayoutUnit.font` is now resolved PER UNIT and the constraint
    stops applying — the filed known-wrong shrinks to "a plain title with no
    animator", which is still one shaped draw by design.
  - **What is still approximate is named**: a conjunct's width is the sum of
    its parts, because the shaper substitutes a narrower ligature or half-form
    that `hmtx` cannot see, so spacing after one is a little wide. Reported by
    count in the export warnings. Exact positions need a real shaper — the
    Rust text path.
  - Golden case `17-devanagari`: a conjunct, a mixed Hinglish line and a
    matra-heavy word, animated. Every way this fails — a matra on the wrong
    side, a dotted circle, a split conjunct, tofu — renders happily and exits
    zero, so the frames exist to be READ.
  - **Variable-font axis animation, the other half of build-order #8, is NOT
    done and is not being faked.** `drawtext` exposes no way to set an axis
    coordinate and no bundled face is variable, so it belongs with the
    Skia/Rust text path; feature-spec now says that rather than leaving it
    looking like effort.
  - 1300 TS tests (102 formats + 605 engine + 129 mcp + 477 desktop, 1 skipped)
    + 17 golden cases.

- **2026-08-02 (the mixer): faders, pan, track effects and submix buses.**
  `feature-spec.md` build-order #12, and §12.10's framing is why it landed as
  one wave rather than six: *"Part 7 lists six missing processors. This is the
  architecture that makes processors worth having."* An EQ you can only put on
  a clip is a toy, and a bus with nothing to put on it is plumbing.
  - **The graph is now a mixer's**: clips of a track → amix → track fx → fader
    → pan → bus → master. Before this every clip went straight into ONE flat
    `amix` and a track had mute/solo/lock/target and **no level at all**.
  - **`gainDb` is decibels; `Clip.volume` stays linear.** Different names for
    different units, on purpose: a fader is read in dB by every mixer anyone
    has used and `audio.gain` is already dB, so they sum — while changing
    `Clip.volume`'s meaning would silently re-level every project ever saved.
    Setting a fader to 0 dB DELETES the field rather than storing a default.
  - **Pan is constant power.** A linear law loses 3 dB in the middle, so a bed
    panned to centre quietly drops under the dialogue. One line to get right
    and a real complaint about several NLEs.
  - **Cycles are refused where the route is SET**, by walking the chain the
    assignment would create — the same reasoning as the rig's. That is what
    lets `routeOrder()` topologically sort at render time with no cycle check
    of its own. A bus holds no clips, and the check lives in `assertUnlocked`
    because every clip-placing op already calls it: one gate, not ten.
  - **Four processors**: `audio.eq`, `audio.compressor`, `audio.limiter`,
    `audio.pan`, all LGPL ffmpeg built-ins with no extra library and no licence
    question. Threshold is in dB even though `acompressor` wants a linear
    amplitude — a knob whose numbers mean nothing to anyone who has used a
    compressor is not a knob.
  - **Only `audio.gain` is keyframable**, and the code now MAKES that true.
    `exportLane` already reported the processors as baked; the audio pass would
    have ignored their curves entirely, so an animated threshold is resolved at
    the clip midpoint and named in the export warnings. A non-audio effect in a
    track's `fx` is named too, rather than silently skipped.
  - **A catalogue drift bug fell out on the way**: `audio.gain`'s entry
    advertised its param as `gainDb` while the renderer, the animatable-param
    map and `duck_audio` all wrote `gain`. An agent following
    `describe_capabilities` set a param nothing read and heard no difference.
  - **The tests measure DECIBELS out of the encoded file**, not filter strings.
    The graph shape changed for every project (one flat sum became a sum per
    track and then a sum of tracks), which is arithmetically identical because
    a `normalize=0` amix is addition — so pinning the text would pin the
    implementation and prove nothing about the sound.
  - **In the app**: a second row in the timeline track header — fader, pan,
    route — on an audio track at LARGE height. Not three more icons; the
    header is 132px and already carries four, and the height control was
    already the way to ask for room.
  - Zero new tools: fields on `set_track_props`, a flag on `add_track`.
  - 1332 TS tests (102 formats + 620 engine + 129 mcp + 481 desktop, 1 skipped)
    + 17 golden cases.

- **2026-08-02 (multicam): waveform sync, angle groups, and the cut.**
  `feature-spec.md` build-order #9 and §12.4's "the largest editorial absence",
  taken on for the reason the spec gives: *"Worth doing because an agent is
  unusually good at it. Waveform sync is a solvable correlation problem."*
  - **A multicam clip is a NEST**, not a new entity. The group is a sequence
    with one camera's picture per video track; `multicam: { angle }` on the
    nested clip names the track that renders. Trim, speed, crop, fx, blend,
    transitions, three-point editing and opening it to work inside all came
    for free, and that is most of the argument for the design.
  - **Live switching needed no switching mode.** `set_multicam_angle { at }`
    razors with the existing `split_clip` and sets the angle on the second
    half, so cutting a three-camera interview is that op once per cut — the
    exact shape an agent can drive.
  - **Which camera is HEARD is not a field**, it is the group's ordinary audio
    track mutes. One source of truth, visible in the timeline, and it means
    switching video does NOT switch audio — cutting to the wide shot must not
    put you on its worse microphone. Each angle is placed twice inside the
    group (picture `streams:'video'`, sound `streams:'audio'`), so three
    cameras in one room do not mix three copies of that room.
  - **The export dedupe bug the design invites, and the fix.** Nests are
    pre-rendered once per sequence and substituted; two clips of the SAME group
    showing different cameras are the same sequence, so the dedupe would render
    one and show it twice — indistinguishable from "the angle switch does
    nothing". The key is now `(sequence, angle)`. The test exports a file with
    a cut in it and reads a pixel on both sides.
  - **Sync correlates ENERGY ENVELOPES, not samples.** Two mics metres apart
    share no phase, no noise floor and no reflections; their sample-level
    correlation is a mess of near-equal peaks. Where the loud bits are survives
    all of it. Mono at 8 kHz → rectify → 100 Hz envelope (10 ms, a quarter
    frame at 24 fps) → mean-subtract (without it two quiet rooms correlate at
    every offset) → FFT cross-correlation. The FFT is written out: forty lines,
    no licence question, no dependency to audit forever.
  - **Confidence is the peak against the correlation's RMS**, deliberately not
    against the second peak — periodic material has a legitimate second peak
    one period away and would score as unconfident when it is not. A weak angle
    is REPORTED, never refused.
  - **The sign was wrong first**, and a symmetry test cannot catch that (−x is
    symmetric with x). Fixed by deriving it by hand and pinning it with an
    absolute case: `lag = (position in the reference) − (position in this
    angle)`, and a NEGATIVE offset means that camera was already rolling.
    `create_multicam` rebases rather than clamping, because clamping would
    silently destroy the sync it was handed.
  - **`analyze_sync` is the 42nd tool**, taken deliberately and written down in
    `mcp.md`: analysis reads files and returns numbers, grouping is a pure op,
    and there is no existing tool this is a variant of. The next addition must
    compound.
  - 1352 TS tests (102 formats + 640 engine + 129 mcp + 481 desktop, 1 skipped)
    + 17 golden cases.

- **2026-08-02 (colour): the pipeline, and an honest line through the middle
  of it.** `feature-spec.md` build-order #1 — the top of the list, ranked there
  for a reason about TIME rather than difficulty: *"a project graded in an
  undefined space cannot be reinterpreted later without changing how it looks."*
  The fields were reserved a while ago and honoured by nothing.
  - **REAL now**: a declared working space and delivery space (transfer and
    primaries, via `zscale`), the working BIT DEPTH as `gbrp`/`gbrp16le`/
    `gbrpf32le`, and per-source INPUT transforms — HLG and PQ natively, and
    **S-Log3, V-Log and C-Log3 decoded from the manufacturers' published
    transfer functions** into generated 1-D `.cube` LUTs. A curve is
    per-channel, so a 1-D LUT is exact where a 3D cube would be a worse answer
    to a separable problem. Both render paths run the SAME plan: a pipeline
    that applied only on export would make the viewer lie.
  - **NOT REAL, and said so rather than shipped as if**: linear blending. The
    filters are right and measured — black+white averages to **192** instead of
    **126**, which is the whole argument for linear light — but the ffmpeg
    compositor forces every layer to `yuva444p` before overlaying, which undoes
    the conversion before anything composites. Making it real is an RGB-planar
    chain end to end, which is the wgpu path. **Found by rendering a
    50%-opacity layer and reading the graph (`SANGAM_DUMP_FILTERS=1`), not by
    reasoning: the filters were correct and the picture did not change.** The
    declaration is stored (the unretrofittable half) and every export names it.
  - **A second thing rendering found**: `zscale=…:m=bt709` on a frame that is
    still RGB dies with `code 3074: no path between colorspaces`. A matrix is a
    YUV concept. The output step now converts transfer and primaries only, the
    matrix stays the trailing `format=`'s default as it always was, and that is
    listed as a remaining limit rather than papered over.
  - **THE IDENTITY RULE**, which is why this could land at all: a document that
    declares nothing gets NO filters. Not a round-trip, not a format
    conversion. All seventeen golden cases were unmoved, which is the check
    that the rule is real.
  - **`--enable-libzimg` is now a packaging requirement.** zimg is permissively
    licensed so it does not touch the no-GPL guardrail; a build without it
    degrades to identity and names the flag.
  - **`color-policy.ts` flipped jobs.** It used to enumerate what was ignored
    from first principles; it now asks the PLAN what it could not do. One list,
    not two — an independent enumeration would drift from the graph inside a
    month, which is the effect catalogue's anti-drift reasoning applied again.
  - A transcription bug caught by a monotonicity check: C-Log3's constants were
    wrong and the curve dipped between the toe and the linear segment. A wrong
    log curve does not fail or throw — it just grades every shot wrong forever.
  - 1369 TS tests (102 formats + 659 engine + 129 mcp + 481 desktop, 1 skipped)
    + 17 golden cases.

- **2026-08-02 (Windows): the first run on the primary target platform, and
  what it found.** Prabhdeep cloned the repo to Windows and ran `pnpm -r test`:
  9 failures across 4 files. None was a renderer bug; all four were the project
  being written on Linux by someone who never ran it anywhere else.
  - `fonts.test.ts` asserted `path).toContain('assets/fonts')` — on the very
    resolver that exists BECAUSE `/usr/share/fonts` is not a Windows path. It
    was reading the separator, not the directory.
  - `otio.test.ts` pinned `file:///media/a.mp4`. `/media/a.mp4` is absolute on
    Windows too, but on the current DRIVE, so `pathToFileURL` correctly returns
    `file:///C:/media/a.mp4`. The exporter was right and the test was wrong.
  - `textlayout.test.ts` hard-coded a DejaVu path. Eight cases guarded it with
    `it.runIf(hasFont)` and skipped; four in `font coverage` did not and failed.
    Both halves were bad: a silent skip is not coverage. It resolves through
    `bundledFontDir()` now and all 52 run everywhere.
  - `render.test.ts` named a Debian FreeSerif for its two Devanagari cases and
    died with `Fontconfig error: Cannot load default config file: File not
    found` — which is the interesting one, because it is a REAL failure mode:
    when ffmpeg cannot open the `fontfile=` it was given, drawtext falls back
    to fontconfig, and on Windows fontconfig has no config to fall back to. So
    a missing font is a dead render there, reported in the vocabulary of a
    library the user does not have. `fontconfigExplanation()` now translates
    it, and says where the bundle was looked for.
- **2026-08-02: the desktop build had been broken for two waves and nothing
  said so.** Found while verifying the Windows fixes. Two independent breaks,
  stacked so the second was invisible behind the first:
  - `commands.ts` hand-copied the template slot-kind union, so the rig wave's
    `'boolean'` slot failed `tsc`. It imports `SlotKind` from the format now —
    the same anti-drift rule the effect catalogue has.
  - `formats/src/id.ts` opened with `import { randomBytes } from 'node:crypto'`
    and the UI imports timecode helpers from that package, so vite stubbed the
    module and rollup refused the bundle. Web Crypto (`globalThis.crypto
    .getRandomValues`) is standard in Node 18+ and in browsers and needs no
    stub. `keyframeValue.ts` had already documented this hazard in a comment
    and mirrored 50 lines of math to avoid it.
  - Why nobody noticed: **`vitest` does not typecheck**, and CI runs only on
    `main` and pull requests, so a long-lived feature branch never built. 1372
    tests were green against code that could not be built.
- **2026-08-02 (Windows, part two): CI on the platform the product is for.**
  Prabhdeep develops on Windows 11 Pro — Linux is not the port target, it is
  the accident. So the Linux-only CI matrix was the actual defect behind the
  nine failures, not the fixtures.
  - A `windows-latest` job now runs `pnpm -r build`, `pnpm -r test` and the
    golden frames, with chocolatey's `ffmpeg-full` (the gyan.dev build, which
    carries libzimg so the colour pipeline is exercised rather than degrading
    to identity). **Never executed from here** — it is written from the
    documented action set and the first run is its first run.
  - `dev:all` now kills the process TREE on Windows (`taskkill /T`). A plain
    `child.kill()` reaps only the process we spawned, leaving vite's esbuild
    service and any in-flight ffmpeg holding port 5175 — which presents as
    "engine host is not running" on the *next* run, several minutes later.
  - Two Windows 11 traps documented in getting-started: `python` resolving to
    the Microsoft Store alias (exit code 9009), and the 260-character path
    limit during install or packaging.
  - Coverage holes named rather than left silent: three cases still skip on
    win32 — the ffmpeg-timeout kill (its stub ffmpeg is a `#!/bin/sh` script)
    and two `rust-frames` cases that make a binary non-executable with
    `chmod`. All three test Unix mechanisms, but the first covers real product
    behaviour that is therefore unexercised on the primary platform.
- **2026-08-02 (the golden net had never worked): `gradients` is random.**
  Prabhdeep confirmed Windows 11 Pro is the development platform *and the only
  shipping target*, which settled open decision 3. Turning CI on for the branch
  immediately failed the golden job with **25 of 46 frames changed** — means of
  5 to 35, up to 45% of channels off. Not codec noise: a different picture.
  - Root cause, found by running the identical ffmpeg command three times and
    hashing the output — three different files. `gradients=…` leaves `x0`,
    `y0`, `x1`, `y1` at their default `-1`, **which means RANDOM**. Every run
    draws new gradient endpoints.
  - The generated clips were cached in a gitignored `.work/media/`, so the one
    random draw that happened to exist when the frames were recorded made the
    suite pass forever on that machine and nowhere else. **It had never passed
    anywhere but the container it was written in**, and CI ran only on `main`
    and pull requests, so nothing said so for a month.
  - The tell was in the failure list from the first run: the four `real@*`
    cases matched to a mean of **0.00** on a different ffmpeg entirely,
    because they read a COMMITTED file. `run.mjs` even said so in a comment
    about that clip — "more so, since nothing re-encodes it" — and the
    conclusion had simply not been applied to the synthetic sources.
  - Fixed twice over: the clips are committed to `goldens/media/` (~1.2 MB),
    and `SOURCE_ARGS` now pins `x0/y0/x1/y1` and `seed` so a rebuild is
    genuinely reproducible. `--rebuild-sources` is explicit and says it
    invalidates every frame; a missing clip is an error, never a silent
    re-encode. All 26 affected frames re-recorded AND LOOKED AT — `nested@1_7`
    shows the gradient inside the inset its docstring demands, `grade@0_5` is
    the ungraded reference and `grade@2_5` is visibly warmer, which is the one
    direction that case exists to pin.
  - Also fixed, same run: the Installer job died on
    `setuid_sandbox_host.cc — SUID sandbox helper not configured correctly`.
    `--no-sandbox` was passed only when running as ROOT; the runner is an
    ordinary user whose pnpm-extracted `chrome-sandbox` is not setuid. The
    condition is "no display" now.
- **2026-08-02 (Windows CI, first run): it worked, and it found two more.**
  `pnpm -r build` PASSED on `windows-latest` and 647 engine tests passed —
  the nine fixture fixes held. Two failures remained, both the same shape:

      expected '01:00:00:00\r' to be '01:00:00:00'

  `fileTimecode()` ran `stdout.trim().split('\n')`, and ffprobe prints BOTH
  the format tag and the stream tag. Trimming the whole output strips only the
  LAST line's CRLF; the first line keeps its `\r`. A correct export read as
  wrong — a test bug wearing a renderer bug's clothes.
  - A sweep for the same pattern found it in product code too:
    `export_captions` counted SRT blocks with `/\n\n+/`, which does not match
    `\r\n\r\n`. A hundred-cue file written on Windows reported `lineCount: 1`.
    The PARSER was already right (`/\r?\n/` throughout
    `engine/src/interchange/subtitles.ts`) — only the reported statistic was
    wrong, which is exactly the "confident wrong number" this project refuses.
  - Remaining `split('\n')` sites are version strings and JSON lines where a
    trailing `\r` is cosmetic or ignored by `JSON.parse`. Named here rather
    than churned.
- **2026-08-02 (Windows, part three): CI is more forgiving than Windows.**
  Five failures on Prabhdeep's Windows 11 machine — `spawn cp ENOENT` and
  `spawn cat ENOENT` — on tests the `windows-latest` runner had just passed.
  - Cause: `media-link.test.ts` shelled out to `cp` and `stat -c %s`, and both
    it and `timecode-wiring.test.ts` ran `cat` to read a file they had written
    a line earlier. All three are Unix coreutils. **Git for Windows puts them
    on the GitHub runner's PATH**, so CI never saw it; a normal Windows 11 box
    has none of them.
  - The lesson is bigger than the fix: **a green Windows CI job is necessary,
    not sufficient.** The runner is a developer machine with a Unix toolchain
    installed, not the machine the product ships to.
  - Fixed with `node:fs/promises` — `copyFile`, `stat().size`, `readFile`.
    Spawning `cat` to read a file was never buying anything.
  - Swept the whole repo for spawned binary names. Only `ffmpeg` (49),
    `ffprobe` (8), `taskkill` (1, win32-guarded) and `node` (1) remain, and
    that inventory command is now a rule in CLAUDE.md so the next one is
    caught by grep rather than by a screenshot.
- **2026-08-02 (Windows, part four): all four toolchains green on one machine,
  and the GPU finally ran something.** Development moved off the online repo to
  Prabhdeep's Windows 11 box. `pnpm -r build` clean, 1361 TypeScript tests,
  17/17 golden frames, 124 Python tests, and — for the first time ever —
  **45 Rust tests, because `engine-rs` had never been built on Windows at all.**
  - Sixteen more Unix-shaped fixtures, in the two languages the first sweep
    never reached. `test_doctor.py` handed its child a from-scratch environment
    with a POSIX PATH and no `SystemRoot`; without it Winsock cannot initialise,
    so `import asyncio` died with `WinError 10106` before the doctor printed a
    byte. `tests/service.rs` built its JSON request line by interpolation, so
    `C:\Users\...` produced `\U` — not a valid escape — and EVERY request came
    back `bad request`, which reads as a broken renderer rather than a broken
    fixture. The lut3d cases put a Windows path inside an ffmpeg FILTER
    DESCRIPTION, where `\` escapes and `:` separates options: the same family as
    the `\,` / `\\,` trap already recorded for the TypeScript renderer.
  - **A product bug, and the worst kind: a confident wrong claim.** `doctor`
    printed `device: cuda` and "GPU inference ready" while all four CUDA
    libraries failed to load, and the UI's first-run panel repeated it to the
    user. `get_available_providers()` describes how the WHEEL WAS BUILT, not
    what the machine can load. The code even called `preload_dlls()` — the only
    thing that knows — and threw away what it printed, because that function
    returns `None`, raises nothing, and reports purely by PRINTING. Capturing it
    fixed a second bug for free: those lines were landing on stdout ahead of the
    `--json` payload, which is why consumers had to hunt for the last valid JSON
    line.
  - Then the same mistake, made by the fixer. The first CUDA package list was
    verified with `doctor` — which never creates a session and so cannot see
    cuDNN — and committed. The first real model run died on `cudnn64_9.dll`; the
    fix for that hard-crashed with `0xC0000409` because a CUDA 12 cuDNN drags in
    `cublasLt64_12`; and uninstalling one cuDNN wheel silently deleted the
    other's DLLs, since both unpack to `nvidia/cudnn/bin`. onnxruntime declares
    its own extras, so the advice is now `pip install
    "onnxruntime-gpu[cuda,cudnn]"`, proven by a background job taking 60 s
    instead of the 5 s that means the backend reported itself unavailable.
    **rembg/BiRefNet has now run on a real GPU; RIFE and Real-ESRGAN have not.**
  - The Windows Rust toolchain is written down in `getting-started.md` §8
    because three of its four requirements fail without naming themselves. The
    sharpest: **LLVM 17, not the latest.** `ffmpeg-sys-next` uses bindgen 0.64,
    and with libclang 22 it silently emits every FFmpeg struct as opaque —
    `AVFormatContext` becomes `{ _address: u8 }` — so the build dies inside
    `ffmpeg-next` with dozens of `E0609 no field on type` that look like a broken
    crate. clang parses the same headers cleanly on its own, so nothing anywhere
    points at the version skew. An experimental `Cargo.toml` edit chasing those
    errors was reverted once the real cause was found; the manifest is identical
    to what CI builds on Linux.
  - Two ffmpeg builds now coexist on purpose and **PATH order is load-bearing**:
    gyan 8.1.2 first, because the Rust harness SPAWNS ffmpeg to build fixtures
    with `-c:v libx264` which the LGPL build deliberately lacks; BtbN LGPL
    shared 6.1 second, because the engine LINKS against its `avcodec-60`.
  - **And then building it revealed that the Rust fast path had never worked on
    Windows at all.** `defaultBinaryPath()` looked for
    `engine-rs/target/release/sangam-frames`; cargo writes `sangam-frames.exe`.
    `available()` is an `existsSync` on that name, so it was false with a
    freshly built binary beside it, `SANGAM_RUST_FRAMES=1` was a no-op, and
    `tryRustFrame` returned a bare `null` — untraced, so the fallback table had
    no row and there was nothing to read. The whole Phase-2 performance story
    could not engage on the only platform that ships, silently.
    - It survived because the filename was spelled TWICE. `rust-frames.test.ts`
      hard-coded the same extensionless name, so its gates were false too and
      **eleven routing tests skipped themselves while the suite reported
      green** — the engine went 649 passed / 14 skipped → **659 / 4** on a
      one-character fix. A second spelling of a name is a second place for it
      to be wrong; `RUST_FRAMES_BIN` is exported and imported now, and the
      decline is traced with the path it looked for.
    - With the tests finally running, one more Windows-only bug fell out
      immediately: `EBUSY` unlinking the temp media, because the service keeps
      decoders open and Windows will not delete an open file. `close()` kills
      without waiting, so `closeAndWait()` now exists for teardown. POSIX had
      hidden this too — unlinking an open file is legal there.
    - Found by an audit that was only looking for stale documentation. The
      lesson is the one already in CLAUDE.md, one layer down: **green tests are
      not a working feature, and a SKIPPED test is not a green one.** The
      earlier "1361 passed" in this session was inflated by silent skips; the
      honest figure on Windows is 1371.
- **2026-08-02 (shake reduction): the licence chose the feature, and the
  measurement chose its name.** §12.15 priority 2 was warp stabilisation —
  "the target user shoots handheld, nothing here stabilises anything". It is now
  partly closed by `distort.stabilize`, a `.sgfx` manifest costing no op, no
  tool and no renderer code. Everything interesting about it came from measuring
  rather than reading.
  - **`vidstab` is closed to us permanently, and would not have looked it.** The
    good two-pass stabiliser needs libvidstab, which needs `--enable-gpl`.
    Listing filters in both builds settles it: present in the GPL build a
    developer has on PATH, ABSENT from the LGPL build that ships. Developing
    against the PATH one would have produced a feature that worked perfectly for
    its author and did not exist for a single user — the same shape as the
    ffmpeg-8-vs-6.1 trap two entries up.
  - **So it is `deshake`, and `deshake` is worth about a third.** The first
    measurement said 4.2% and was wrong, because the sample clip is a DRIVING
    shot: most of its inter-frame motion is real camera movement a stabiliser
    must not remove. Freezing one real frame into a still and adding a known
    synthetic wobble isolates it — **35.5% of the shake removed**, on real
    footage detail with no confounding motion.
  - **ffmpeg's own default is wrong for this product's user.** At `contrast=125`
    the same test removes only 20.2%. That threshold assumes bright, contrasty
    footage; a phone shooting at night gives blocks flat enough to be rejected,
    leaving the filter almost nothing to match on. Shipped default is 20, and
    the number is in a comment beside it so it does not read as a magic
    constant.
  - **Named `Shake Reduction`, not Stabilize.** The `blur.motion_smear` rule,
    which that file states outright: an effect that is not the thing does not
    take the thing's name. A user who applies "Stabilize" to a walking shot and
    gets a third of it out concludes the product is broken, and is right to.
  - **The first TEMPORAL effect in the library**, which the frame server cannot
    show: a single scrubbed frame comes back byte-identical, verified, because
    there is no previous frame to match against. It works on export and in
    chunked playback. A golden case would therefore be worthless here — it would
    pin a frame identical to no-effect — so there is none, and this says why
    rather than leaving a suspicious hole in the net.
  - Counting the catalogue for the entry turned up two stale numbers in
    `feature-spec.md`: A-preamble said 33 effect types, A.6 said 34. Counted
    from `allEffectSpecs()` it is **43** — 24 hand-written, 19 manifests.
- **2026-08-02 (the sweep): one new test found four bugs in effects that had
  shipped for months, and one in the effect written an hour earlier.** The new
  effect's `range` was a 0-64 slider for `deshake`'s `rx`, which **rejects
  anything not a multiple of 16** — a hard graph failure at 60 of its 65 stops.
  Every assertion about it passed, because the filter string was checked against
  a unit test rather than against ffmpeg. It is a choice now: off/16/32/48/64.
  - So `render.test.ts` gained a sweep that hands **every declared value of
    every manifest param** to a real ffmpeg. It immediately found three more, all
    long-shipped: `blur.motion_smear` guarded on `horizontal gt -1`, true at its
    OWN DEFAULTS, so adding the effect and touching nothing emitted
    `avgblur=sizeX=0` and killed the render; `sharpen.unsharp` declared
    -200..200 '%' and interpolated it straight into `luma_amount`, whose real
    range is -2..5, so 98% of its own slider was a render failure; `blur.box`
    offered a radius of 100 that boxblur refuses at 640x360, because it caps the
    radius against the plane and 4:2:0 chroma is half size.
  - **Then the sweep was pointed at the LGPL build and found the real one.**
    `boxblur`, `hqdn3d`, `perspective` and `eq` are compiled into libavfilter
    ONLY under `--enable-gpl`. So `blur.box`, `noise.remove`,
    `distort.corner_pin` and the shipped `stylize.spotlight` example are
    `No such filter` on the build a user has — and a missing filter does not
    degrade, it fails to parse the graph and takes the whole render with it.
    Three catalogued effects, broken for every user, working perfectly on every
    developer machine, for months.
  - The shape is the one this log keeps recording: **a developer's PATH ffmpeg
    is a GPL build.** Same family as vidstab two entries up, same family as Git
    for Windows putting `cp` on the CI runner's PATH. The sweep only catches it
    when `SANGAM_FFMPEG` points at an LGPL build, and that is now written into
    the test beside the reason.
  - Not fixed in that commit, deliberately: the replacements each change a
    parameter surface, and three rushed swaps is how a fix becomes the next
    entry here. Done properly in the one below.
- **2026-08-02 (the GPL purge): the most-used effect in the product could not
  render for a single user, and the fix had to be bit-exact.** `eq` is emitted
  by HAND-WRITTEN code — `colorBasicFilters()` and `hslCorrectionSteps()` — so
  `color.basic`, Lumetri Basic Correction, died on every shipped build. Four
  effects plus the example pack are now off GPL filters; only
  `distort.corner_pin` remains.
  - **The obvious replacement was wrong, twice, and each wrong version looked
    right.** `lutyuv=y='(val-128)*C+128'` matches `eq` to within 2 of 255 ALONE
    — and drifts to a mean of 18 behind `exposure`, because eq is 8-bit only
    while lutyuv also takes 16, so the two negotiated different formats and
    `val` became 0..65535. Pinning `format=yuv444p` fixed that and introduced
    the second error: a component left OUT of lutyuv defaults to `clipval`,
    which clamps to 16..235, so a contrast-only grade crushed chroma by up to
    **149**. All three of y, u, v must always be written, `val` for the
    untouched ones.
  - **And the float formula in `vf_eq.c` is not what ffmpeg ships.** On x86 it
    takes the SSE2 integer path, which lands 1-2 code values lower. Modelling
    that — `ci = trunc(k*4096)`, `bi = 127 - trunc(ci/32)`,
    `floor(val*ci/4096)+bi` — is **byte-identical**: mean 0.0000, max 0, alone
    and in a chain. The proof that it is exact rather than merely close is that
    all 17 golden frames stayed green through a rewrite of the colour maths.
  - The expression is comma-free on purpose: sendcmd splits its argument on
    commas, so a `clip(a,b,c)` fails the graph at init.
  - **The Rust parity gate caught the first wrong version.** It scored 42
    against a tolerance of 4 while every unit test passed — a colour change
    that is right on a test pattern and wrong in the product is exactly what
    that gate is for.
  - Animation had to move with it. `ANIMATABLE` drove sendcmd at `eq@id_eq` by
    NAME; with eq gone those commands addressed a filter that was not in the
    graph, and an animated grade would have silently stopped animating.
    Saturation also needs TWO options now (`u` and `v`) where eq took one, so
    `AnimatableParam` gained `options` and `pre`.
  - The others: `blur.box` → `avgblur` (interior agrees to ~1%, the BORDER
    differs because the two extend edges differently; `passes` is now stored
    and not applied); `noise.remove` → `bm3d`, chosen on measurement — `nlmeans`
    costs ~88 ms/frame against ~10, `atadenoise` is temporal-only,
    `removegrain` has no strength, `smartblur` and `owdenoise` are GPL too.
  - `distort.corner_pin` is left, with the route written down: `remap` fed by
    two `geq`-generated displacement maps, verified byte-exact on identity and
    max 1 on a gradient, but NEAREST-NEIGHBOUR where perspective is bilinear,
    and needing the homography solved in TypeScript. Real work, not a swap.
- **2026-08-02 (the net): an effect can now decline instead of killing the
  render.** The replacements above fixed four instances; this is the net for
  the next one, and it is the piece that was blocked all along — the probe is
  async and `effectFilters()` is synchronous.
  - Resolved the way the ffmpeg and font resolvers already do it: probe ONCE at
    boot and publish. `applyFilterCaps()` runs after `applyFfmpegRuntime()` (so
    it asks the binary that was actually chosen), caches the filter set, and
    `filterMissing()` reads it synchronously from anywhere.
  - A manifest declares `requiresFilter`. When the build lacks it the effect
    emits NOTHING and is recorded; `check_health` reports
    `effectsUnavailable: { 'distort.corner_pin': 'perspective' }`, so "that
    slider does nothing" is answerable without a debugger. The distinction
    matters because a missing filter does not degrade an effect — ffmpeg fails
    to parse the whole graph and the frame dies with it.
  - **It FAILS OPEN until probed.** A process that never called
    `applyFilterCaps()` — a unit test, a one-shot script — behaves exactly as
    before. Treating unknown as missing would silently disable the effect
    library everywhere that forgot to ask, which is a worse failure than the
    one being fixed, and the test suite says so in as many words.
  - The manifest sweep now probes the binary it is about to use, so it reads as
    "every effect either renders or declines cleanly" — and still catches a NEW
    filter nobody declared. Verified against the real shipping binary: 514
    filters, `perspective` absent, corner_pin emits `[]`, everything else
    renders.
  - One self-inflicted scare worth recording: the sweep timed out at 300 s on
    the dev build straight after this change, which looked like the gate had
    introduced a hang. It was a stray `ffmpeg` left behind by a diagnostic
    `Start-Job` that `Stop-Job` does not kill. Re-run clean: 9.9 s. **Kill the
    children before blaming the code.**
- **2026-08-02 (corner pin): the last GPL-only filter is gone, and the bug that
  mattered was invisible to every number.** `distort.corner_pin` is built on
  `remap` fed by two `geq`-generated maps instead of `perspective`, so the whole
  effect library now renders on the build users get.
  - It moved from a `.sgfx` manifest to hand-written TypeScript, because the
    eight corners have to be solved into a unit-square→quad homography
    (Heckbert §3.4, with the affine branch for a parallelogram) and the manifest
    format deliberately has no arithmetic. No inversion is needed: `sense=source`
    meant the corners describe a quad IN THE SOURCE stretched to fill the
    output, so destination (u,v) reads from quad(u,v) directly.
  - **The picture came out MONOCHROME, and nothing numeric said so.** The two
    map branches start `format=gray16le`, ffmpeg resolves formats backwards
    through `split`, and the grey constraint reached the source. Every
    comparison still "passed" because both sides were warped identically and the
    error read as interpolation cost — mean 19 on real footage, which is exactly
    what a plausible nearest-vs-bilinear penalty looks like. It took putting the
    two frames side by side and looking. Pinning the source branch to
    `yuva444p` fixed it and the error fell to ~3.2.
  - Separating misregistration from interpolation needed the right SOURCE, not
    a tighter tolerance: on a gradient both look identical, and on a night scene
    both look terrible. `smptebars` — big flat blocks, hard edges — settles it,
    because a geometry error moves whole blocks: 3.5% of pixels grossly
    different is edge aliasing, not displacement.
  - The honest deficit, now in the catalogue rather than a commit message:
    `remap` fetches at integer coordinates, so a steep warp aliases where
    `perspective` interpolated.
  - Also recorded: a PowerShell index-surgery attempt truncated
    `sgfx-builtin.ts` to zero bytes mid-edit. `git checkout --` restored it.
    **Edit source files with an editor, not with string offsets.**
