# Where the build actually stands

Doc 03 lays out five phases. This is the honest read against them — what is
built and verified, what is built but unproven on real hardware, and what has
not been started. It is written to be read in five minutes by someone
deciding what to do next, not to make the project look finished.

Last updated: 31 July 2026.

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

## Phase 3 — motion graphics · **most of it**

Built: the keyframe animation core (six easings including author-controlled
bezier, clip-relative times so animation survives edits), a transform effect,
text/title layers, 39 blend modes, shape masks, the Motion workspace with
keyframe lanes, all eight caption styles, and the full Lumetri section set
with a chroma keyer.

Not built: **shape layers** and **per-character text animators** — the
kinetic-type half of Doc 01 §4.10. Expressions, 3D and planar tracking are
explicitly 2.0, not this phase.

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

- Cropping a clip rescales it to fill the frame, so crop acts as an always-on
  zoom. Premiere's Crop reveals what is behind it.
- The ffmpeg frame server wires blend with the composite as the top input and
  the new layer as the bottom — inverted for asymmetric modes like overlay
  and burn.
- A non-rational time in a frame request becomes `NaN` in the filter graph: a
  silently black frame, and an ffmpeg process that never exits because the
  renderer has no timeout.
- Track lock and mute are visual only; there is no engine op behind them.
- Nesting (multiple sequences) needs a format v2 and is not started.
