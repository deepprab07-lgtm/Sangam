# sangam-engine (Rust) — the performance release, milestones 0–2

The Phase 0–2 TypeScript renderer spawns one ffmpeg process per rendered
frame. This crate is the Doc 03 Phase 2 "Rust engine hot paths": persistent
decoders that open media once and serve frames at arbitrary times, pooled
across media, exposed as a long-lived frame service.

## What exists now

- **Milestone 0 — `MediaDecoder`** (src/lib.rs): one persistent decoder per
  media file — keyframe seek + roll, a sequential fast path (continue forward
  within 3 s instead of re-seeking the GOP), and an exact-repeat cache (two
  clients asking for the same timestamp get the same frame; without the cache
  the sequential path served the *next* frame — a real off-by-one the
  milestone-1 concurrency parity test caught).
- **Milestone 1 — `DecoderPool`** (src/pool.rs): up to N decoders (default 8)
  keyed by canonical media path, opened on miss, LRU-evicted beyond capacity.
  Two-level locking: a map mutex held only for lookup/insert/evict, plus a
  per-entry mutex that serializes same-media requests while different media
  decode fully in parallel; LRU order is a deterministic request-arrival tick,
  and eviction of an entry mid-decode is safe (the in-flight decode finishes
  on its own `Arc`). Failed opens/decodes drop the entry so the next request
  reopens cleanly.
- **Milestone 1 — `sangam-frames`** (src/bin/sangam_frames.rs): the stdio
  frame service the TS renderer will spawn once and stream frames from
  (wired in at milestone 3).
- **Milestone 2 — `CpuCompositor`** (src/compose.rs): the compositor. Takes an
  ordered layer stack (decoded frame + crop + rounded mask/feather + transform
  + blend mode) and produces one RGB24 output frame, reproducing the geometry
  and arithmetic of the TS renderer's ffmpeg filter graph. Exposed on the
  stdio protocol as the `compose` request, and behind a `Compositor` trait so
  milestone 3 can substitute a wgpu implementation without touching callers.

## Parity + measured numbers (this container, `cargo test --release`)

Frames decoded here match the ffmpeg CLI path (`ffmpeg -ss T -i F …
scale=W:-1:flags=bilinear`) **byte-for-byte** in RGB24 — same libav
underneath, same bilinear scaler — including off-grid timestamps, two media
interleaved through the pool, four threads hammering two media concurrently,
and frames returned over the stdio protocol.

| Path | ms/frame | vs spawn-per-frame |
|---|---|---|
| spawn-per-frame (ffmpeg CLI, the Phase 0 TS path) | 108–112 | 1× |
| `MediaDecoder`, 30-frame scrub (milestone 0 bench) | 5.7 | 19.7× |
| `DecoderPool`, sequential 100-frame scrub | 1.9 | 56× |
| `sangam-frames` stdio round-trip, 100 sequential requests (JSON framing + pipe transfer of a 320×180 RGB24 frame) | 2.8 | ~39× |
| `CpuCompositor`, 640×360, 1 full-frame layer (decode + RGBA + composite) | 5.9 | ~19× |
| `CpuCompositor`, 640×360, 2 layers (2 decodes + crop + 3.3× fit upscale + rounded mask + overlay) | 15.7 | ~7× |

Doc 02 §9 (get_frame < 300 ms full, < 16 ms timeline interaction) is met with
compositing headroom to spare, protocol overhead included. The compositor is
still scalar single-threaded f64 — the per-layer resample dominates, and it is
what the wgpu path in milestone 3 removes.

### Compositing parity (milestone 2)

Three levels, all in `tests/compose.rs` + `tests/service.rs`:

- **Exact.** A degenerate composition (one full-frame layer, output = source
  size, no crop) is byte-for-byte identical to the CLI's decoded frame — the
  compositor adds nothing when it should add nothing.
- **Arithmetic.** Blend modes and the crop/fit integer rules are held against
  hand-computed values taken from `vf_blend`'s `DEFINE_BLEND8` macros and
  `ff_scale_adjust_dimensions`, truncation included.
- **Toleranced.** A real two-layer composition (bottom full frame; top rect-
  cropped 12.5 % per side, 60 px rounded corners) rendered by both this
  compositor and the ffmpeg graph the TS renderer emits:

  | reference scaler | mean abs channel error | channels off by > 8 |
  |---|---|---|
  | `bilinear` (matches this compositor's resampler) | **1.10** | 3.1 % |
  | `bicubic` (what the renderer uses at full quality) | **1.43** | — |

  **Gate: MAE < 4.0**, plus < 5 % of channels off by more than 8 levels.
  Byte parity is not achievable and never will be through this pair of paths:
  ffmpeg crops, scales and composites in **yuv420p** and converts to RGB once
  at the end, while this path converts each source to RGB at full resolution
  and composites there, so chroma is upsampled at a different point in the
  pipeline. Only saturated colour edges disagree materially — hence the second
  gate on *how much* of the frame may be visibly off, so a geometry regression
  (which moves whole regions) cannot hide behind a small mean. The 4.0 figure
  is the same tolerance `engine/test/rust-frames.test.ts` already applies to
  this comparison from the TS side, which now runs green against this binary.

The feather (gaussian alpha roll-off) is deliberately outside the tight gate:
ffmpeg's `gblur` is a recursive IIR approximation and this is a truncated FIR
kernel at radius 3σ, so they differ by a level or two in the roll-off band.
Feather is covered behaviourally instead (monotone alpha ramp inward) and by
the TS-side parity test, which does include it.

## `sangam-frames` stdio protocol, v1

```
sangam-frames [--capacity N]   # N = max open decoders, default 8
```

Newline-delimited JSON requests on stdin, one object per line:

```
{"id":1,"path":"/abs/media.mp4","at":1.5,"width":640}\n
```

- `id` — u64, echoed back verbatim (the client's correlation key).
- `path` — media file path, canonicalized server-side for pool keying.
- `at` — time in float seconds (converted internally to microsecond-precision
  rational, matching `ffmpeg -ss %.6f` exactly).
- `width` — *optional* output width: swscale bilinear downscale (the
  milestone-0 parity scaler), aspect preserved, capped at source width;
  omitted = source width.

Each request gets exactly one response on stdout, in request order. Success
is a JSON header line followed **immediately** by exactly `bytes` bytes of
raw binary payload:

```
{"id":1,"ok":true,"width":640,"height":360,"bytes":691200}\n
<691200 bytes: tightly packed RGB24, row-major, no stride padding;
 bytes == width * height * 3>
```

Failure is a JSON line with **no** payload bytes, and the server keeps
serving:

```
{"id":1,"ok":false,"error":"..."}\n
```

An unparseable line gets `ok:false` with the line's `id` if salvageable, else
`0`. Output is flushed after every response; the process exits 0 on stdin
EOF. Requests are processed one at a time by design (the pool itself is
thread-safe) — one long-lived process serves many sequential requests
cheaply, which is exactly how the TS renderer will drive it.

### `compose` requests (milestone 2)

A request line carrying a `compose` object composites a stack of layers
instead of serving one decoded frame. **Same response framing** — a client
tells the two apart only by what it asked for, and the milestone-1 request
shape is untouched:

```json
{"id":2,"compose":{
  "width":640,"height":360,
  "layers":[
    {"path":"/abs/bg.mp4","at":1.0},
    {"path":"/abs/top.mp4","at":0.5,
     "crop":{"left":0.1,"top":0.1,"right":0.1,"bottom":0.1,
             "radius":60,"feather":6},
     "transform":{"x":0,"y":0,"scale":100,"rotation":0,"opacity":100},
     "blend":"multiply"}
  ]}}
```

- `width`/`height` — the output frame, exactly. No aspect adjustment happens
  here; the caller owns the frame size (the TS renderer already computes it).
- `layers` — **bottom-up**, at least one. Each layer:
  - `path`, `at` — as in a frame request (canonicalized, seconds).
  - `crop` *(optional)* — `left/top/right/bottom` are fractions of the SOURCE
    frame; `radius` and `feather` are in **output pixels** (they are applied
    after the fit scale, so the caller scales them by out ÷ sequence width,
    which is what `tryRustFrame` in ffmpeg.ts does).
  - `transform` *(optional)* — `x`/`y` in output pixels from centre, `scale`
    and `opacity` in percent, `rotation` in degrees clockwise.
  - `blend` *(optional)* — a mode name from the table below; omitted or
    `"normal"` is plain source-over. An **unknown name is an error**, never a
    silent "normal".
- Unknown object fields are ignored (forward compatibility: an older service
  renders what it understands rather than rejecting a newer client outright).

Success returns the usual header + `width*height*3` bytes of RGB24. Any layer
that fails to decode fails the whole compose with `ok:false`; the loop keeps
serving.

### Compositor evaluation order (the contract)

Per layer, bottom-up, matching the TS filter chain
(`setpts → crop → fx → scale(fit) → mask → overlay|blend`):

1. **Decode** the source frame at the layer's time, through the pool.
2. **Rect crop** — `crop=iw*W:ih*H:iw*L:ih*T`; fractional pixels truncate as
   vf_crop's expression evaluation does.
3. **Fit** — `scale=W:H:force_original_aspect_ratio=decrease`, reimplemented
   with libavfilter's integer arithmetic so the layer lands on the same pixel
   grid. Aspect is preserved; the canvas letterboxes.
4. **Rounded corners + feather** — the exact `geq` rounded-rect test from
   `roundedMaskSteps()` (radius clamped to the half-extent), then a
   transparent margin + gaussian blur on the alpha plane only.
5. **Transform** — scale, rotation and x/y offset about the layer centre,
   resolved in ONE inverse-mapped bilinear resample (never two).
6. **Opacity** — multiplies the layer alpha.
7. **Blend + composite** — `out = base·(1−a) + blend(layer, base)·a`, straight
   (non-premultiplied) alpha, onto a canvas that starts as opaque black.

Sampling is bilinear everywhere (nearest is never used), centre-aligned
(`src = (dst+0.5)·ratio − 0.5`, the swscale convention), and interpolation
runs on premultiplied alpha so a masked edge cannot bleed colour.

### Blend table

`A` = the layer (ffmpeg's *top* input), `B` = everything composited below it
(*bottom*). The math mirrors `vf_blend`'s `DEFINE_BLEND8` on 0-255 channels,
integer truncation included.

| `.sangam` name | ffmpeg `all_mode` | formula |
|---|---|---|
| `normal` | — (`overlay` filter) | `A` |
| `multiply` | `multiply` | `A·B/255` |
| `screen` | `screen` | `255 − (255−A)(255−B)/255` |
| `overlay` | `overlay` | `A < 128 ? 2·(A·B/255) : 255 − 2·((255−A)(255−B)/255)` |
| `darken` | `darken` | `min(A, B)` |
| `lighten` | `lighten` | `max(A, B)` |
| `difference` | `difference` | `abs(A − B)` |
| `add` (alias `addition`) | `addition` | `min(255, A + B)` |
| `exclusion` | `exclusion` | `A + B − 2·A·B/255` |
| `subtract` | `subtract` | `max(0, A − B)` |

Adding a mode is four edits: a variant, its arm in `blend_channel`, its wire
name in `BlendMode::parse`, and a hand-computed case in tests/compose.rs. The
remaining 29 modes of `FFMPEG_BLEND_BY_MODE` (engine/src/render/transitions.ts)
are not implemented yet — a compose request naming one errors, and the TS
renderer keeps sending those compositions to ffmpeg.

### Two divergences from the current TS graph (deliberate, flagged)

Neither can regress anything today: `tryRustFrame` bails to ffmpeg for any
clip with fx or a blend mode, so it never sends `transform` or `blend`.

1. **Transform order.** ffmpeg.ts applies the `transform` effect's
   scale/rotation *before* the fit scale, which makes `scale` a near no-op
   (the fit undoes it). The compositor applies the transform *after* the fit,
   about the layer centre — the After Effects semantic, where 50 % means half
   the frame. Reconcile before wiring transforms through this path.
2. **Blend operand order.** ffmpeg.ts wires `[composite][layer]blend=…`, so
   the composite is ffmpeg's *top* input and the new layer its *bottom* —
   inverted for asymmetric modes (`overlay`, `burn`, `dodge`, `subtract`…).
   The compositor treats the layer as the top, as Photoshop/AE define it.

## Build & test

```sh
apt-get install -y pkg-config clang libavcodec-dev libavformat-dev libavutil-dev libswscale-dev libavfilter-dev libavdevice-dev
cd engine-rs && cargo test --release   # release: debug decode is too slow for the parity tests
```

Tests (25): `tests/parity.rs` (milestone 0 golden parity + bench, 2),
`tests/pool.rs` (interleaved two-media parity, deterministic LRU eviction,
4-thread concurrency parity, 100-frame scrub bench, 4), `tests/service.rs`
(spawned-binary framing + parity + error recovery, omitted-width default,
round-trip bench, compose framing/errors/in-process byte equality, 5),
`tests/compose.rs` (blend + fit + crop arithmetic, synthetic geometry for
crop/mask/feather/transform/blend/alpha, ffmpeg-graph parity, determinism,
compose bench, 14). Shared harness in `tests/common/mod.rs`.

`cargo build --features gpu` compiles the milestone-3 seam (`compose::gpu`),
which deliberately still returns "not implemented" and pulls in no wgpu
dependency.

`sangam-frame --input F --at 1.5 --out frame.png` decodes a single frame;
`--bench N` measures sequential decode throughput.

## Roadmap (dedicated sessions)

Milestones 0–2 are done (decode → pool + service → compositing). What
milestone 3 — "the swap" — still needs:

**Picture, before the fast path can serve more than it does today.** Each of
these is a reason `tryRustFrame` currently falls back to ffmpeg:

- **Effects.** No effect graph exists here at all: `color.*`, `key.ultra`,
  `text.basic`, LUTs (`lut3d`, tetrahedral), the generated-LUT effects. This
  is the bulk of the remaining work and the natural first wgpu deliverable —
  a WGSL pass per effect type, evaluated between steps 2 and 3 of the layer
  pipeline.
- **Transitions.** No `xfade` equivalent; a transition window still means a
  full ffmpeg render.
- **Non-video layers.** Stills, adjustment layers (apply fx to the composite
  below), text/title layers, and caption burn-in (libass) — all ffmpeg-only.
- **Shape masks** (`maskSteps`): rect/ellipse, inverted, feathered — the same
  alpha machinery as the rounded mask, not yet ported.
- **The 29 unimplemented blend modes**, and the two operand-order/transform
  divergences above, which must be reconciled (in ffmpeg.ts, not here) before
  transforms and blends route through this path.

**Machine.**

- **wgpu behind `--features gpu`.** `compose::gpu::GpuCompositor` is the seam
  (trait + feature + module, no dependency yet). The CPU path stays as the
  correctness reference and the no-GPU fallback; golden-frame CI should run
  both against the same tolerance.
- **Decode-time downscale.** Sources are decoded at full resolution and
  reduced here; passing a width hint into `DecoderPool::frame_at` lets
  swscale do the first reduction (a large win on 4K media).
- **Throughput.** The compositor is scalar single-threaded f64 — per-row
  parallelism and f32/fixed-point math are free wins if the GPU path slips.

**Wiring.**

- The TS client (`engine/src/render/rust-frames.ts`) already speaks this
  protocol and needed **no change** for compose; `SANGAM_RUST_FRAMES=1` +
  `engine/test/rust-frames.test.ts` now exercise the real Rust compose path
  end to end. What remains is widening `tryRustFrame`'s eligibility as the
  gaps above close, then moving the frame server + export behind the command
  API — with the document format and MCP tool surface unchanged (the day-one
  rule).
