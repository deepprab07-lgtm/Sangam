# The Rust fast path — what routes there, and how it decides

`engine-rs/` is a long-lived process that decodes, composites and (since
milestone 3, slice 1) grades frames, where the Phase 0 renderer spawns one
ffmpeg per frame — measured at 3–4× end to end below, and more than that on
the compositing itself. This file is the TypeScript half: how
`engine/src/render/ffmpeg.ts` decides whether a given frame can be served
there, what it sends, and what it refuses to send. The Rust half — the
protocol, the compositor's evaluation order, the parity measurements — is
`engine-rs/README.md`, and this file does not repeat it.

**The switch is `SANGAM_RUST_FRAMES=1`, and it is off by default.** With it
off, nothing here runs and not a single decision about the document is taken:
all 29 golden frames render byte-for-byte as they did before this wiring
existed (verified, mean 0.00 on every one). This is a fast path, never a
correctness dependency.

**It was also off on Windows no matter what you set, until 2 August 2026.**
`defaultBinaryPath()` returned `engine-rs/target/release/sangam-frames` and
cargo writes `sangam-frames.exe`, so `available()` — an `existsSync` on that
name — was false with a freshly built binary sitting beside it. The fast path
declined before the handshake, and `tryRustFrame` returned a bare `null`, so the
trace below never got a row and there was nothing to read. On the ONLY platform
this ships to, the entire Phase-2 performance story could not engage and said
nothing about it.

Two things made it survive. The filename was spelled twice — once in the product
and once as a hard-coded constant in `engine/test/rust-frames.test.ts` — so the
tests gated on the same wrong name and **eleven of them skipped themselves while
the suite reported green**; the engine went 649 passed / 14 skipped → 659 / 4 on
the fix. And the decline was untraced, which this file's own rule forbids for
exactly this reason. Both are fixed: `RUST_FRAMES_BIN` is exported from
`rust-frames.ts` and imported by the test, and a missing binary is now
`declineRust('no service binary at …')`, naming the path it looked for.

A related Windows-only teardown bug came with it: the service keeps decoders
open, and Windows refuses to unlink an open file, so removing a temp media
directory threw `EBUSY` after every test in the file had passed. `close()` kills
without waiting; `closeAndWait()` waits for the process to actually be gone, and
that is what a test must call before deleting what it rendered.

## The one rule: route on the service's own answer

The protocol ignores unknown object fields. That is the right rule for an
envelope and a trap for anything that changes the picture: a client that sends
`effects` to a service built before effects existed gets a composited but
**ungraded** frame back with `ok: true` on it, and neither side can tell. The
service cannot fix this — the field it must not ignore is the one it has never
heard of.

So the client asks, once per process:

```
{"id":1,"capabilities":true}
{"id":1,"ok":true,"bytes":0,"capabilities":{"protocol":2,"requests":[…],
  "layerKinds":[…],"stillFormats":[…],"fit":[…],"blendModes":[…],
  "effects":["color.basic","color.lut"],"cropReveal":false}}
```

and every eligibility test below reads that object rather than a list compiled
into this file. A list here would be correct exactly until somebody builds the
two halves from different commits.

`RustFrameService.capabilities()` has three outcomes, and the difference
between the last two is the whole point:

| what happened | what it means | what is cached |
|---|---|---|
| a `capabilities` object comes back | that build | the object |
| the service **refuses** (`ok:false`) | it has never heard of the request, i.e. milestone 2 or older | `MILESTONE_2_CAPABILITIES` |
| the child died, or the write failed | unknown | **nothing** |

A milestone-2 binary really does answer with a refusal: it tries to parse
`{"capabilities":true}` as a frame request, finds no `path`, and says so. That
refusal is an *answer*, not a failure, and reading it as a crash would disable
the fast path against a perfectly good service. `MILESTONE_2_CAPABILITIES`
declares `effects: []` and `layerKinds: ['video']`, which is what makes the
assumption safe rather than optimistic — every milestone-3 feature routes off a
list that object leaves empty, so an old binary can only ever be sent the
requests it was built to serve.

The third row is deliberate too: a transient crash must not pin a permanent
downgrade onto the session, so an unanswerable service caches nothing and is
asked again on the next frame.

`RustServiceRefusal` is a distinct error type rather than a message prefix.
The caller has to tell "this build refuses that composition" (a designed
answer) from "the child is gone" (nothing was answered), and sniffing the
message would make that distinction depend on Rust's wording.

## What routes there today

| element | routes | why |
|---|---|---|
| plain video layers, any number | yes | milestone 2 |
| rounded corners + feather | yes | radius/feather scaled by out ÷ seq |
| zoom-to-fill crop (`crop.zoom: true`) | yes | the service crops before the fit, which *is* zoom |
| `color.basic`, `color.lut` | **new** | listed in `capabilities.effects` |
| keyframed params of those two | **new** | `effectAt()` resolves the curve to the instant before it goes on the wire, so the service needs no notion of time |
| shape layers (`shape.basic`) | **new** | rasterized here, sent as a `kind:"still"`, `fit:"none"` PNG |
| draft-quality proxies | yes | the proxy path is just another file |

Effects are mapped `Effect → {type, params}` with **params passed through
untouched**. Filtering them down to "what it probably supports" is precisely
how a wrong picture gets rendered quickly: an unknown param is the case that
*must* fall back, and the only thing that can detect one reliably is the
service, which rejects it by name.

## What still falls back, and the reason it gives

Every one of these is a trace reason you can read with
`SANGAM_RUST_FRAMES_LOG=1`:

| reason | why it cannot route |
|---|---|
| `caption burn-in (libass)` | no libass in the compositor; `includeCaptions: false` routes normally |
| `transition window` | no `xfade` equivalent |
| `shape mask on a clip` | `maskSteps`' alpha machinery is not ported — and there is **no capability flag for it**, so sending one would be silently ignored |
| `blend mode <name>` | the service implements ten modes and the operand order now agrees, but nothing measures the pair yet (see "Next") |
| `revealing crop (crop.zoom !== true)` | `capabilities.cropReveal` is `false` |
| `effect <type> not rendered by the service` | not in `capabilities.effects` |
| `service refused: …` | the service looked at what we sent and said no — an unknown param of a known effect is the common case |
| `text media` | glyph layout and HarfBuzz shaping are not compositor work |
| `adjustment media` | an adjustment layer grades the composite *below* it; every effect there is per layer |
| `sequence media` | a nest needs a sub-graph; the ffmpeg path renders the inner sequence as a still |
| `image media` | not attempted yet: stills are PNG-only there, and a JPEG belongs on the `kind:"video"` path (libav decodes a single-frame image file like any other stream) — two routes for one media kind, and neither is measured |
| `shape clip carries more than a single shape.basic` | a second effect would have to be ordered against the raster, and the two paths order them differently |
| `crop on a shape clip` | the crop would cut the raster here and the whole canvas there |
| `service did not answer capabilities` | the binary is present but unusable |

Two of those are worth being explicit about, because they are checks that
exist *here* rather than in the handshake: shape masks and blend modes have no
capability flag at all. That means "no" by construction, and it is why they are
refused locally instead of being sent and hoping.

## Shape layers: why they do not need the transform reconciliation

`engine-rs/README.md` flags a divergence: `ffmpeg.ts` applies the `transform`
effect's scale/rotation *before* the fit scale (which makes `scale` a near
no-op), while the compositor applies the transform *after* the fit, the After
Effects semantic. It asks for that to be reconciled before transforms route
through the service.

**It has not been reconciled, and shape layers do not depend on it.** On the
ffmpeg path a shape clip is a transparent canvas the size of the *sequence*;
`shape.basic` overlays the raster onto it at `(W-w)/2 + x`, rotated about its
own centre; the fit scale is then an identity (the canvas is already at
sequence size) and the composite is scaled to the output at the very end. So in
sequence pixels the shape sits at centre + (x, y) at its authored size — which
is exactly a `fit:"none"` layer placed by `transform`, with everything
multiplied by out ÷ seq. There is no fit for the transform to interact with,
so there is no divergence to reconcile.

A clip carrying a real `transform` effect falls back on the ordinary
capabilities check, because `transform` is not in `capabilities.effects`. The
divergence stays unreconciled and stays unreachable.

Reconciling it properly means changing what the **ffmpeg** path renders for
`transform.scale` and `transform.rotation` — every existing project with an
animated scale would read differently, and the goldens would need re-recording.
That is a picture change with its own review, not a side effect of wiring up a
fast path.

### The raster store

The ffmpeg path writes a shape's raster into the per-render scratch directory
it is about to delete, which is right for a process that is spawned once and
dies. The service is the opposite: it lives across frames and caches stills by
path + mtime + size, so a scrub over a static shape should re-read nothing.
That only works if the same shape lands on the same path every frame, so the
Rust path keeps one process-lifetime directory keyed by a hash of the
rasterizer's own input. Files are written to a unique name and renamed into
place (two concurrent renders of one shape would otherwise race, and the loser
could hand the service a half-written PNG), skipped entirely when they already
exist (so the mtime, and therefore the service-side cache entry, stays stable),
and bounded at 64 entries because a keyframed size mints a new raster per frame.

## Two bugs this wiring found

**Silent wrong pictures.** `tryRustFrame` never looked at `clip.blend` or
`clip.mask`, and never sent either. A clip with a `multiply` blend or an
ellipse mask therefore composited as a plain opaque layer through the fast
path — the exact failure the capabilities handshake exists to prevent, one
level up. Both now decline.

**The renderer could not exit.** A long-lived child with piped stdio keeps
Node alive forever, so any CLI that rendered one frame through the service —
the goldens runner, a script, an MCP one-shot — became a process that never
exited. Unconditionally `unref`-ing is the other wrong answer: a pending
promise does not itself hold the loop open, so a program whose only remaining
work is `await compose(…)` would exit mid-render. The service is now
referenced while a request is in flight and unreferenced when idle, and a
`spawn` that fails outright (wrong architecture, missing `+x`) rejects the
pending promises instead of hanging the renderer forever.

## Measured

```
SANGAM_BENCH=1 pnpm -C engine test rust-frames
```

640×360, one layer, `color.basic` with all five sliders, 30-frame sequential
scrub, whole `renderFrame` including the PNG encode. Four runs on this
container agreed to within 5 %:

| path | graded | ungraded |
|---|---|---|
| ffmpeg spawn per frame | 166–173 ms | 99–105 ms |
| Rust service | **43–45 ms** | **31–33 ms** |
| speed-up | **≈ 3.9×** | ≈ 3.3× |

The grade itself costs about +13 ms there and about +68 ms here — which is the
shape of the win: the fast path's cost is dominated by decode and compositing,
and grading is nearly free on top, where on the ffmpeg path every slider is
another full-frame filter in a process that has to be started anyway.

**The PNG encode is not the bottleneck**, which is worth writing down because
it is the obvious guess: of the 44 ms, 40.9 is the `compose` round trip and 3.1
is this side's PNG encode. The round trip is higher than
`engine-rs/README.md`'s own in-process bench for the same grade (17.6 ms)
because it includes the protocol, the pipe transfer of a 691 kB frame, and a
container under load. The ratio is what matters, and both halves of it were
measured on the same machine in the same minute.

## Golden frames with the fast path ON

`SANGAM_RUST_FRAMES=1 node goldens/run.mjs`. The gates are the picture gates
(mean < 3.0, and < 2 % of channels off by more than 12) and they are **not
loosened for this path** — they are not the parity tolerance, so some frames
legitimately do not pass, and the interesting information is *which*:

| case | frames served by Rust | result |
|---|---|---|
| `cut` | 4 of 4 | `@1` mean 2.46 / 4.77 % ✗, `@1_9` 2.66 / 5.13 % ✗, `@2_1` 0.85 ✓, `@3` 0.85 ✓ |
| `grade` | 2 of 3 (`color.curves` declined) | `@0_5` 0.85 ✓, `@2_5` **3.31 / 0.00 %** ✗ |
| `track-mute`, `track-solo` | 1 of 1 each | 0.85 ✓ |
| `transition` | 1 of 5 (the frame outside both windows) | `@2_4` 2.86 / 5.11 % ✗ |
| `nested` | the INNER sequence frame, both times | 0.00 ✓ — byte-identical |
| `crop`, `template` | 0 (revealing crop) | 0.00 ✓ |
| `captions`, `kinetic`, `blend` | 0 | 0.00 ✓ |

Four frames of 29 differ. Every one of them is explained, and none is
geometry:

- **`cut@1`, `cut@1_9`, `transition@2_4` are all the same source**, `bars.mp4`
  (`testsrc2`) — saturated primaries with hard colour edges. The failures are
  on the OUTLIER gate (~5 % of channels off by more than 12) with the mean
  still inside. That is exactly the difference `engine-rs/README.md` measures
  and explains: ffmpeg crops, scales and composites in `yuv420p` and converts
  to RGB once at the end, while the compositor converts each source to RGB at
  full resolution and composites there, so chroma is upsampled at a different
  point in the pipeline. The gradient frames of the same cases — `cut@2_1`,
  `cut@3` — sit at 0.85.
- **`grade@2_5` fails the MEAN gate at 3.31 with zero outliers**, which is a
  different signature entirely: a small uniform difference over the whole
  frame, not a few wrong edges. It is `vf_eq` and `vf_exposure` being YUV and
  GBRPF32 filters respectively while this path is already RGB
  (`engine-rs/README.md` measures the same composition at 3.235 from its own
  side). Nothing is wrong; the two paths simply do the colour-space round trip
  in different places.
- **`nested` came out byte-identical** even though the inner sequence's frame
  was composed in Rust. That is the degenerate case engine-rs claims byte
  parity for (one full-frame layer, output = source size, no crop), confirmed
  here end to end through a real project rather than a synthetic test.

So: the fast path is not yet a drop-in for golden recording, and it should not
be until the compositor either composes in YUV or the goldens grow a
per-path tolerance. Neither belongs in this wiring.

## Reading the trace

```
SANGAM_RUST_FRAMES=1 SANGAM_RUST_FRAMES_LOG=1 …
  sangam: rust frame served (2 layers)
  sangam: rust frame declined — effect color.wheels not rendered by the service
```

and in tests, `rustPathTrace()` / `resetRustPathTrace()` from
`engine/src/render/ffmpeg.ts` give the same information structurally
(`served`, `declined`, `reasons`, `last`). Both exist because a
fallback-by-default fast path looks identical to a working one from the
outside — both return a picture — so a parity test alone passes just as
happily when nothing is routed at all. Every routing test in
`engine/test/rust-frames.test.ts` asserts which path served the frame.

`rustPathTrace` is not exported from `@sangam/engine`'s index yet; a UI or host
that wants to show "frames served by the fast path" needs that one line added.

## Next

In rough order of value:

1. **Blend modes.** The operand-order divergence
   `engine-rs/README.md` flags is **already reconciled** — the renderer
   correctness wave fixed `ffmpeg.ts` to put the layer first, matching
   `compose.rs`. What is missing is a measurement of the pair, mode by mode,
   before ten more compositions start routing. Golden case `09-blend-modes`
   is the obvious harness.
2. **Decode-time downscale.** The `compose` round trip is 93 % of the fast
   path's cost and the sources are decoded at full resolution before being
   reduced here; `engine-rs/README.md` already lists passing a width hint into
   `DecoderPool::frame_at` as the win, and it is a large one on 4K media.
   (Returning raw pixels instead of a PNG is *not* the win it looks like: the
   encode measures at 3.1 ms of 44.)
3. **The generated-LUT effects** (`color.hue_curves`, `color.hsl_secondary`,
   `key.ultra`'s Desaturate). The TS side already writes `.cube` files and the
   service already reads them; what is missing is the branch/`alphamerge`
   structure, not new interpolation.
4. **Adjustment layers**, once the protocol grows a compose-level `effects`
   array or an `adjustment: true` layer flag.
5. **The transform effect**, which needs the ffmpeg-side reconciliation above
   and its own golden re-record.
