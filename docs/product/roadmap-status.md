# Where the build actually stands

Doc 03 lays out five phases. This is the honest read against them — what is
built and verified, what is built but unproven on real hardware, and what has
not been started. It is written to be read in five minutes by someone
deciding what to do next, not to make the project look finished.

Last updated: 1 August 2026.

## Phase 0 — proof of the loop · **done**

Claude edits a real video through MCP and checks its own work by looking at
rendered frames. `node mcp/scripts/demo-loop.mjs <dir>` runs the whole thing
prompt-only: import, cut, transcribe, caption, look, export.

The phase KPI was "frame-verify catches at least one real mistake". It caught
two: off-frame-grid seeks composing black, and captions that stopped tracking
through a cut. Both have regression tests.

## Phase 1 — MVP app · **done, minus packaging**

Seven workspaces, all real — Media, Edit, Motion, Color, Captions, AI Tools,
Export. Premiere-grammar timeline (razor, ripple, roll, slip, slide, speed
ramps, adjustment layers, snapping, drag-and-drop import), a frame-server
program monitor with chunked playback, and the built-in Claude panel.

Not done: an installer. See `docs/engineering/packaging.md` — four concrete
blockers, none of them started.

## Phase 2 — AI suite · **done in software, unproven on a GPU**

Enhancement, viral clips, voice cleanup, background removal, reframing, beat
detection, silence and filler detection, Hinglish transcription, and local
TTS all exist with honest time estimates and a `doctor` command that explains
exactly why a GPU path is or is not active.

The gap that matters: **the model backends have never run on a real NVIDIA
machine from this repo.** The code paths exist and are guarded; the CPU and
mock paths are what CI exercises. Until someone runs rembg/BiRefNet, RIFE and
Real-ESRGAN on the RTX baseline and looks at the output, "works" means "the
plumbing works".

## Phase 3 — motion graphics · **done**

The keyframe animation core (six easings including author-controlled bezier,
clip-relative times so animation survives edits), a transform effect,
text/title layers, shape layers (rectangle, ellipse, polygon, star), After
Effects-style text animators with range selectors, kinetic caption styles
built from real per-word text layers, 39 blend modes, shape masks, the Motion
workspace with keyframe lanes, all eight ASS caption styles, and the full
Lumetri section set with a chroma keyer.

Expressions, 3D and planar tracking are explicitly 2.0, not this phase.

Two limits worth knowing, both reported rather than silent: per-character
*rotation* is stored and keyframable but not rendered (drawtext cannot rotate
one glyph), and complex scripts — Devanagari, Arabic, Thai — fall back to
whole-line animation because they must be shaped as one run.

## Phase 4 — 1.0 launch · **started**

Done: first-run setup with a live capability check, Settings, the keyboard
card, a getting-started guide, the pricing spec, and the golden-frame CI net.

Not done: installers, signing, licence enforcement, cloud metering, the
bundled sample project, and the marketing surface.

## The Rust engine, which does not map to a phase

Milestone 0 (persistent decoder, 15.9× faster than spawning ffmpeg per frame)
and milestone 1 (decoder pool + stdio frame service) are done. Milestone 2
(CPU compositor with parity gates) is done and **live**: with
`SANGAM_RUST_FRAMES=1`, plain compositions render at ~6 ms/frame against
~110 ms through ffmpeg.

Milestone 3 is the large one and has not started: an effect graph, transitions,
non-video layers, the wgpu path, and then moving the frame server and export
behind it. Until that lands, anything with an effect falls back to ffmpeg —
correct, just slow.

## Known-wrong things, filed rather than hidden

- Nesting (multiple sequences) needs a format v2 and is not started.
- Blending happens in YUV, not RGB. The operand order is now right, but the
  colour space still differs from `engine-rs/src/compose.rs`, which blends
  straight RGBA — the parity gate is a mean-error tolerance for that reason.
- A crop inside a transition window reveals black rather than the layer
  below: `xfade` needs `yuv420p` and flattens the alpha the crop cut.
- The Rust compositor still crops before the fit, so it serves only
  `crop.zoom` layers; a revealing crop falls back to ffmpeg.
- A single text layer mixing Devanagari and Latin draws one script and boxes
  the other: one `drawtext` call means one font, and no bundled face carries
  both. Warned, not silent. Real per-run fallback is a renderer change.

Fixed on 1 August 2026 (see `docs/engineering/rendering.md`): crop no longer
zooms, blend operands are no longer inverted, and a non-rational time is a
coded error instead of a black frame from an ffmpeg that never exits.

Also fixed on 1 August 2026 (see `docs/engineering/timeline.md`): Doc 01
§4.12's four remaining gaps. Sequence markers with colours, comments and span
durations are in the document, on a strip above the ruler and in the snapping
candidates; `planBeatMarkers` turns a `detect_beats` result into one
transactional `add_markers` op that is safe to re-run; sequence in/out marks
live in the document and `insert_edit` / `overwrite_edit` do real three-point
editing off them; and **track lock and mute are real ops** —
`set_track_props`, with lock gating every mutating op and mute proven by a
golden frame.

Still open in §4.12: track targeting (V1…Vn targets, so an insert can ripple
more than the one track), solo, clip markers (they must be clip-relative —
sequence markers shipped first for that reason), linked A/V with override,
multi-select, track-height presets, and nesting.
