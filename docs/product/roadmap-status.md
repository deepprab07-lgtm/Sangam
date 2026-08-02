# Where the build actually stands

Doc 03 lays out five phases. This is the honest read against them — what is
built and verified, what is built but unproven on real hardware, and what has
not been started. It is written to be read in five minutes by someone
deciding what to do next, not to make the project look finished.

Last updated: 2 August 2026.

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
blockers. Three now have working machinery (the host compiles to plain JS and
is CI-smoke-tested with no TypeScript loader; ffmpeg resolves from a bundle
with its licence checked against the binary; model weights have a root that
survives updates, an inventory and a delete). Producing an actual installer,
and signing it, has not started.

## Phase 2 — AI suite · **done in software, one backend proven on a GPU**

Enhancement, viral clips, voice cleanup, background removal, reframing, beat
detection, silence and filler detection, Hinglish transcription, and local
TTS all exist with honest time estimates and a `doctor` command that explains
exactly why a GPU path is or is not active.

The gap that mattered was that **no model backend had ever run on a real NVIDIA
machine from this repo.** That is now half closed. On 2 August 2026 the dev
machine became an RTX 5070/12 GB, and **rembg/BiRefNet ran a real background
matte on CUDA** — checked by running it, not by reading a status line. **RIFE
and Real-ESRGAN still have not run on a GPU at all**, so for them "works" still
means "the plumbing works", and the CPU and mock paths remain what CI exercises.

Getting there also caught a bug worth remembering, because it is the failure
mode that makes this whole section necessary: `doctor` reported `device: cuda`
and "GPU inference ready" on a machine where every CUDA library failed to load,
because it trusted `get_available_providers()` — which describes how the wheel
was BUILT, not what can load — and the UI's first-run panel repeated the claim.
A GPU backend that is merely *listed* is not a GPU backend that *ran*. The
verdict now requires both, and the difference is visible: the background test
takes ~60 s when the model really runs and ~5 s when it quietly does not.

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

Also done, 1 August 2026 (`docs/engineering/packaging.md`): the host builds to
plain JS and runs with type stripping switched off, ffmpeg resolves from a
bundle with an LGPL gate that reads the binary's own configuration line, and
model storage has a per-user root, a real inventory and a delete — with sizes
stated honestly, including "unknown" where nobody has measured.

**The installer now exists on Linux**, and the Electron shell has actually
been launched (`docs/engineering/packaging.md` §3b, §3c; the procedure is
`docs/engineering/release.md`). `pnpm -C apps/desktop package` produced
`Sangam-0.0.1-linux-x64.tar.gz`, and the packed app passes the same boot check
as the dev tree: preload bridge, IPC, UI mounted, window painted. That check
caught a packaged app that started perfectly and rendered a **blank window** —
vite emits absolute asset URLs and Electron loads the built UI over `file://`.
The `.mcpb` Claude Desktop installs is built and verified the same way, by
starting the packed server and asking it for its tools.

Not done, and each blocks on a purchase, a runner, or a product decision
rather than on code:

- **Signing** — a Windows code-signing certificate and an Apple Developer
  account. Nothing is signed, so anything past an alpha handed to people you
  know is a support burden.
- **Windows and macOS artifacts** — each needs its own runner. Those blocks in
  `electron-builder.yml` are written from the documented option set and have
  never been executed.
- **A real LGPL ffmpeg bundle** — the resolution path, licence gate and PATH
  prepend were all proven with a stand-in; producing and verifying the build
  per platform is a release task.
- **Licence enforcement and cloud metering** — the pricing spec exists
  (`docs/product/pricing.md`); what to enforce and where the entitlement comes
  from is a product decision, and Doc 05 §7's "indie vs venture" is still open.
- **The bundled sample project** — needs real footage. Synthetic bars will not
  deliver the intended "aha".
- **The models section of the setup screen** — `list_models` / `delete_model`
  are finished and typed; this is a panel.
- **The marketing surface.**

## The Rust engine, which does not map to a phase

Milestone 0 (persistent decoder, 15.9× faster than spawning ffmpeg per frame)
and milestone 1 (decoder pool + stdio frame service) are done. Milestone 2
(CPU compositor with parity gates) is done and **live**: with
`SANGAM_RUST_FRAMES=1`, plain compositions render at ~6 ms/frame against
~110 ms through ffmpeg.

**Every millisecond in this section was measured in the Linux container**, this
figure and milestone 3's below. On 2 August 2026 the Rust path compiled and its
45 tests passed **on Windows** for the first time — and the switch turned out to
have never worked there at all, because the client looked for a binary without
the `.exe` cargo writes, so `available()` was false and the fast path declined
in silence. Fixed, and the engine suite went from 649 passed / 14 skipped to
659 / 4 once eleven routing tests stopped skipping themselves. **Nothing has
been timed on Windows yet**, and the compositor is scalar CPU code, so the new
GPU does not enter into it. Trust the ratios, not the absolute numbers.

Milestone 3 is the large one and has **started**. Its first slice is done and
wired end to end: the compositor renders `color.basic` and `color.lut` (ported
from the FFmpeg C, two of them byte-for-byte) and composites PNG still layers,
and the TypeScript client routes graded frames and shape layers to it instead
of bailing on every effect. A colour-graded 640x360 scrub is **166-173 ms per
frame spawning ffmpeg against 43-45 ms through the service — 3.9x**, protocol
framing and PNG encode included.

Eligibility is decided by a `capabilities` request the service answers, asked
once and cached, so the two sides cannot drift into rendering something the
client only assumed was supported.

Still on ffmpeg, and each declines by name rather than guessing: blend modes
(ten are implemented and the operand order now agrees, but nothing has measured
the pair mode by mode), the generated-LUT effects, adjustment layers,
transitions, shape masks, captions, text layers, nests. The wgpu path and
moving export behind the service have not started.

Records: `engine-rs/README.md` (the Rust side) and
`docs/engineering/rust-path.md` (the routing rules, the golden comparison and
the numbers).

## Known-wrong things, filed rather than hidden

- Blending happens in YUV, not RGB. The operand order is now right on both
  sides, but the colour space still differs from `engine-rs/src/compose.rs`,
  which blends straight RGBA — the parity gate is a mean-error tolerance for
  that reason, and it is why a blended clip still declines the fast path.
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

Also fixed on 1 August 2026 (same file, wave 2): **six more of §4.12**.
Track targeting is a document flag (`Track.targeted`) that `insert_edit`,
ripple deletes, ripple trims and speed ramps all honour — and a negative
ripple takes the same *range* out of a targeted track rather than sliding its
clips onto each other. Solo is its own flag that never overwrites the mute
flags it temporarily overrides (golden case `07-track-solo`). Multi-select is
a real set in the store, with shift/Cmd-click, set deletes ordered right to
left and set drags in one batch. Clip markers are stored **clip-relative**,
like animations, and follow head trims, slips and razors. Linked A/V is a
link-group id on the clip, propagating through move/trim/split/delete with an
`unlinked` per-gesture override (Alt-drag). Track heights are view state in
localStorage, argued explicitly against the marks/targeting test.

Also on 1 August 2026 (same file, wave 3): **nesting — the last item in the
planning documents that needed a format change**. `.sangam` is now **v2**: a
document holds a flat `sequences` map (each with its own settings, tracks,
captions and marks) plus `activeSequence`, while `media`/`clips`/`effects`/
`transitions`/`animations`/`markers` stay project-wide flat maps scoped by the
ids they already carry. **v1 files are converted on load** by a pure,
deterministic, lossless migration — the real `dev-project` opens, and all seven
pre-existing golden frames still match byte-for-byte. A clip can nest another
sequence (`MediaKind 'sequence'`), which renders as that timeline composited
down. **Cycles and depth (max 4) are refused at the op**, with the loop written
out, not discovered as a stack overflow at render time. Sequences cost **no new
MCP tools**: they are created and opened through `apply_edits`, and read from a
one-line-per-sequence index in the summary.

The honest render cost, stated up front: on the ffmpeg path a nest is one extra
render per level per frame in the frame server, and one extra full encode per
distinct nested sequence (plus a generation of re-encode per level) on export.
It is correct and it is slow; the Rust compositor turns a nest into an
offscreen sub-graph and both costs disappear.

Also on 1 August 2026 (same file, wave 4): **§4.12 is CLOSED**. Marquee
selection is the SELECT tool's empty-space drag — the one surface no gesture
owned — additive with shift, clearing on a click, and it leaves a locked
track's clips out of the set because every batch op a selection feeds would be
rejected wholesale by `track.locked`. Multi-clip trimming moves every selected
clip's matching edge by the same **delta** in one transactional batch, clamped
to what every member can take with the shortfall REPORTED in the readout
(`Trim +8.50s · 2 clips · limited`) rather than trimmed as far as it happens to
go; one op per link group lets the engine's same-instant partner rule stand.
And a file with both streams can now arrive as a linked **pair** —
`add_clip { linkAudio: true }`, which a bin drop sends and Claude can send
too — with the new optional `Clip.streams` marking which half reads which
stream, because the renderer mixes a video-track clip's sound and without it
the take would play **twice** (measured: exactly +6 dB).

Driving those gestures in a real browser also found a shipped wave-2 bug:
**Cmd/Ctrl-click did not multi-select at all** (the chip's pointerdown replaced
the selection, so the click toggled off what it had just selected) and
Shift-click extended from the wrong anchor. jsdom's `fireEvent.click` sends no
pointerdown, which is why no test had seen it.
