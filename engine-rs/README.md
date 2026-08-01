# sangam-engine (Rust) — the performance release, milestones 0–3 (slice 1)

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
  frame service the TS renderer spawns once and streams frames from
  (`SANGAM_RUST_FRAMES=1`).
- **Milestone 2 — `CpuCompositor`** (src/compose.rs): the compositor. Takes an
  ordered layer stack (decoded frame + crop + rounded mask/feather + transform
  + blend mode) and produces one RGB24 output frame, reproducing the geometry
  and arithmetic of the TS renderer's ffmpeg filter graph. Exposed on the
  stdio protocol as the `compose` request, and behind a `Compositor` trait so
  milestone 3 can substitute a wgpu implementation without touching callers.
- **Milestone 3 slice 1 — the effect graph** (src/effects.rs): a layer can
  carry an ordered `effects` array. `color.basic` (Lumetri Basic Correction:
  temperature/tint/exposure/contrast/saturation) and `color.lut` (a `.cube`
  through tetrahedral interpolation) are ports of the C in the ffmpeg filters
  the TS renderer emits — three of the five underlying ffmpeg filters
  (`colortemperature`, `colorbalance`, `lut3d`) come out **byte-for-byte
  identical**. Anything else is a **refusal**, never a silent skip.
- **Milestone 3 slice 1 — non-video layers** (src/resources.rs): a layer can
  name a still RGBA **PNG** instead of a video, with `fit:"none"` to keep its
  authored pixel size. That makes the TS side's shape-layer rasters (written
  by `engine/src/render/shapes.ts` into the render scratch dir) compositable
  here rather than only through ffmpeg.
- **Milestone 3 slice 1 — the `capabilities` request**: the handshake that
  makes "unknown fields are ignored" safe for fields that change the picture.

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
| `CpuCompositor`, 640×360, 1 full-frame layer (decode + RGBA + composite) | 5.5 | ~20× |
| `CpuCompositor`, 640×360, 2 layers (2 decodes + crop + 3.3× fit upscale + rounded mask + overlay) | 13.8 | ~8× |
| **+ `color.basic`, all five sliders** (milestone 3) | **17.6** (+12.6 over the same layer ungraded) | ~6× |
| **+ `color.lut`, 33³ `.cube` tetrahedral** (milestone 3) | **11.2** (+6.2) | ~10× |
| **video + a cached 320×200 still overlay** (milestone 3) | **2.5** | ~44× |

Doc 02 §9 (get_frame < 300 ms full, < 16 ms timeline interaction) is met with
compositing headroom to spare, protocol overhead included. The compositor is
still scalar single-threaded f64 — the per-layer resample dominates, and it is
what the wgpu path in the rest of milestone 3 removes.

Effect cost notes, measured rather than assumed. `color.basic`'s +12.6 ms is
almost entirely `eq`: `colortemperature` and `exposure` are 256-entry lookup
tables built once per frame, and `colorbalance` is a handful of multiplies, but
`eq` is a full RGB→YCbCr→RGB round trip per pixel (it has to be — see the
parity section). `color.lut` is one tetrahedral interpolation per pixel and
does not care how big the table is (33³ measured; 17³ is the same speed). A
still layer costs ~nothing after the first frame: the decode is cached by
path+mtime+size, so a scrub over a shape layer re-reads nothing. **The
two-layer still case is FASTER than the two-layer video case** (2.5 vs 13.8 ms)
because the second layer needs no decode and no resample.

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

### Effect + still parity (milestone 3)

`tests/effects.rs`, same three levels, plus a fourth that milestone 2 did not
need: **each effect measured in isolation**, with no compositing at all
(`ffmpeg -ss T -i F -vf <the filter> -pix_fmt rgb24` against the same decoded
frame graded here). That separates "the arithmetic is wrong" from "the
reference's compositing stage converts colour spaces differently", which the
whole-graph number cannot.

**Effect arithmetic, in isolation** (640×360, media A at t = 1.0, 691 200
channels):

| effect | vs the ffmpeg filter | why |
|---|---|---|
| `colortemperature` | **0 channels differ. Byte for byte.** | `vf_colortemperature` accepts RGB24, so ffmpeg negotiates the same pixel format this compositor already has, and the arithmetic (a per-channel gain plus a float→int truncation) is exactly reproducible |
| `colorbalance` (tint) | **0 channels differ. Byte for byte.** | same — RGB24, and `lrintf` half-to-even reproduced |
| `lut3d` tetrahedral | **1 channel of 691 200 differs, by 1 level** | RGB24 again; the one channel sits on an exact f32 tie between two tetrahedron weights |
| `exposure` | MAE 0.857, 2.07 % off by > 8 | `vf_exposure` accepts **only GBRPF32**, so ffmpeg upsamples the decoded 4:2:0 chroma into float while this path already holds swscale's `yuv420p→rgb24` result. **Measured floor: an identity `format=gbrpf32` alone is MAE 1.918 / 4.59 %** — the exposure arithmetic adds nothing measurable on top of it (it is *below* the floor here because −1.25 stops darkens the frame and compresses the difference) |
| `eq` (contrast + saturation) | MAE 2.299, 0.30 % off by > 8 | `vf_eq` is a **YUV** filter: ffmpeg LUTs the decoded 4:2:0 planes in place, while this path is already RGB and must convert back and forth |
| all five sliders chained | MAE 1.804, 0.00 % off by > 8 | carries the two above |

**Whole-graph parity**, the same layer through
`setpts → <fx> → scale(fit) → overlay` on a black canvas, gated at **MAE < 4.0
and < 5 % of channels off by more than 8** (the milestone-2 gate, unchanged):

| composition | MAE | off by > 8 |
|---|---|---|
| `color.basic`, all five sliders | 3.235 | 4.76 % |
| `colortemperature` alone | 1.196 | 2.53 % |
| `colorbalance` alone | 1.278 | 3.15 % |
| `exposure` alone | 1.169 | 3.88 % |
| `eq=contrast` alone | 0.813 | 0.25 % |
| `eq=saturation` alone | 1.928 | 0.27 % |
| `color.lut`, 17³ `.cube` | 1.458 | 2.78 % (also gated at MAE < 1.5, since an RGB→RGB filter has no excuse) |
| still PNG layer, `fit:"none"` + offset, over video | 0.696 | 1.87 % |

Two things keep those numbers honest rather than decorative. A **control**:
the same frame *ungraded*, compared against the graded reference, is MAE 33.7 —
so "parity" is not a grade that did nothing. And a **floor**: the whole-graph
numbers are dominated by the reference's own `yuv420p` overlay stage (the
milestone-2 explanation), which is why the five-slider case at 4.76 % sits
close to the 5 % cap while its isolated arithmetic is at 0.00 %.

**Why `eq` cannot be exact, and why it is not approximated anyway.**
`libavfilter/vf_eq.c` declares only YUV pixel formats. Contrast is a 256-entry
LUT on the **luma** plane and saturation the same LUT on the two **chroma**
planes — which is a different picture from applying either per channel in RGB
(RGB contrast desaturates highlights; luma contrast does not). So this
implementation reproduces the *structure*: RGB → BT.601 limited-range YCbCr →
the two LUTs → back. What remains is (a) the round trip itself, which the
ffmpeg path does not always pay, and (b) ffmpeg's chroma planes being 4:2:0
where these are full resolution. Both are stated, both are measured, neither is
hidden behind a loosened number.

**One inherited quirk, deliberately not "fixed".** `colorbalance`'s midtone
window is a function of `l = max(r,g,b) + min(r,g,b)` (range 0..2, a *sum*, not
a mean), so its peak lands near 25 % grey and a 50 %-grey pixel gets **no**
tint at all. That is ffmpeg's own definition; the ffmpeg path behaves
identically, and a test pins it so nobody turns the quirk into a divergence.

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
  Unknown *values* of a known field are not — see "Ignoring a field is safe;
  ignoring a value is not" below.

Success returns the usual header + `width*height*3` bytes of RGB24. Any layer
that fails to decode fails the whole compose with `ok:false`; the loop keeps
serving.

### Layer additions (milestone 3)

Three optional fields, all additive — a milestone-2 request is byte-identical
in and byte-identical out:

```json
{"id":3,"compose":{
  "width":640,"height":360,
  "layers":[
    {"path":"/abs/bg.mp4","at":1.0,
     "effects":[{"type":"color.basic",
                 "params":{"temperature":40,"tint":-25,"exposure":0.5,
                           "contrast":20,"saturation":-30}},
                {"type":"color.lut","params":{"path":"/abs/look.cube"}}]},
    {"path":"/abs/scratch/fx_ab12_shape.png","kind":"still","fit":"none",
     "transform":{"x":120,"y":-40,"opacity":90}}
  ]}}
```

- **`effects`** — an ordered array of `{"type": …, "params": {…}}`, shaped like
  the `.sangam` `Effect` minus its `id`. Applied at SOURCE resolution between
  the crop and the fit (step 3 of the contract), which is exactly where
  `clipSteps()` puts them in the TS graph. Order within the array is the
  order they are applied in; they do not commute.
  - `color.basic` — `temperature` −100..100 (**positive is warm**, the CLAUDE.md
    sign fix: +100 → 3000 K), `tint` −100..100 (positive = magenta), `exposure`
    in stops, `contrast` −100..100, `saturation` −100..100. Each is skipped
    entirely at its neutral value, exactly as `colorBasicFilters()` skips it.
  - `color.lut` — `path` to a `.cube`. `LUT_3D_SIZE` 2..256, `DOMAIN_MIN` /
    `DOMAIN_MAX` honoured the way `vf_lut3d` honours them (scale only, no
    offset — reproducing ffmpeg matters more than fixing it here). A 1D LUT is
    refused. Parsed LUTs are cached by path + mtime + size.
  - **An unknown effect `type` is an error. So is an unknown `params` key of a
    known type.** Both are refusals, not skips; see below.
- **`kind`** — `"video"` (default) or `"still"`. A still is a **PNG**, read as
  straight-alpha RGBA by the `png` crate rather than through the decoder pool,
  because the pool hands back RGB24 through swscale and would flatten every
  rounded corner and antialiased curve onto black. `at` is ignored for a still
  (it has no time axis) and is therefore optional on the wire. A non-PNG still
  is refused — an opaque JPEG belongs on the `"video"` path, where libav
  decodes a single-frame image file like any other stream. The `kind` is
  **explicit, never sniffed from the extension**: `.png` is a legitimate video
  source (an image sequence), and a caller that meant a still and silently got
  a decode would find out as a wrong picture instead of an error.
- **`fit`** — `"contain"` (default: the milestone-2 behaviour, fit inside the
  frame preserving aspect, canvas letterboxes) or `"none"` (no resample; the
  layer keeps its authored pixel size and is placed by `transform`). A
  shape-layer raster is authored at its final size, so fitting one would blow
  a 320×200 badge up to the whole frame. **This cannot be inferred** from the
  source dimensions, which is why it is on the wire.

### `capabilities` request (milestone 3)

```json
{"id":4,"capabilities":true}
{"id":4,"ok":true,"bytes":0,"capabilities":{
  "protocol":2,
  "requests":["frame","compose","capabilities"],
  "layerKinds":["video","still"],
  "stillFormats":["png"],
  "fit":["contain","none"],
  "blendModes":["normal","multiply","screen","overlay","darken","lighten",
                "difference","add","exclusion","subtract"],
  "effects":["color.basic","color.lut"],
  "cropReveal":false
}}
```

Ordinary success framing with `bytes: 0`, so a client that already handles the
header/payload alternation needs no new state.

**Ignoring a field is safe; ignoring a value is not.** "Unknown object fields
are ignored" is the right rule for a protocol envelope and a trap for anything
that changes the picture: a newer client sending `effects` to a milestone-2
service would get a composited but **ungraded** frame back with `ok:true` on
it, and neither side could tell. The service cannot fix this — the field it
must not ignore is the one it has never heard of. The only fix is for the
client to ask once per process and route anything unlisted to ffmpeg. That is
what this request is for, and it is why every enumerated value (blend mode,
layer kind, fit, effect type, effect param) is a hard error instead.

### Compositor evaluation order (the contract)

Per layer, bottom-up, matching the TS filter chain
(`setpts → crop → fx → scale(fit) → mask → overlay|blend`). Milestone 3 adds
step 3 and shifts the rest by one; **the order itself is unchanged**, so
nothing that already rendered renders differently:

1. **Decode** the source frame at the layer's time through the pool — or read
   the still RGBA PNG the layer names.
2. **Rect crop** — `crop=iw*W:ih*H:iw*L:ih*T`; fractional pixels truncate as
   vf_crop's expression evaluation does.
3. **Effects**, in array order, at SOURCE resolution. Applying them after the
   fit would be cheaper on a downscale and is *not* equivalent (grading a
   resampled pixel ≠ resampling a graded one), so it is not done. A colour
   effect never touches alpha — the invariant `vf_colorbalance` and `vf_lut3d`
   hold by copying the alpha plane through.
4. **Fit** — `scale=W:H:force_original_aspect_ratio=decrease`, reimplemented
   with libavfilter's integer arithmetic so the layer lands on the same pixel
   grid. Aspect is preserved; the canvas letterboxes. Skipped entirely for
   `fit:"none"`.
5. **Rounded corners + feather** — the exact `geq` rounded-rect test from
   `roundedMaskSteps()` (radius clamped to the half-extent), then a
   transparent margin + gaussian blur on the alpha plane only.
6. **Transform** — scale, rotation and x/y offset about the layer centre,
   resolved in ONE inverse-mapped bilinear resample (never two).
7. **Opacity** — multiplies the layer alpha.
8. **Blend + composite** — `out = base·(1−a) + blend(layer, base)·a`, straight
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

### One divergence left from the current TS graph (deliberate, flagged)

**Transform order.** ffmpeg.ts applies the `transform` effect's
scale/rotation *before* the fit scale, which makes `scale` a near no-op (the
fit undoes it). The compositor applies the transform *after* the fit, about
the layer centre — the After Effects semantic, where 50 % means half the
frame. Reconcile before wiring `transform` through this path.

It cannot regress anything today, but **not for the reason this section used
to give**: `tryRustFrame` no longer bails on every clip with fx. It bails on
this one because `transform` is not in `capabilities.effects`, so the service
declines it and the caller falls back. That is the mechanism keeping the
divergence unreachable, and it is worth knowing, because widening
`capabilities.effects` to include `transform` without doing the reconciliation
first would silently start rendering it the other way round.

Note that `transform` is a `.sangam` **effect type** but would *not* go in the
`effects` array on the wire — it is the layer's own `transform` object, since
it is geometry rather than colour and is resolved in the placement resample
(step 6).

**Blend operand order — RECONCILED.** ffmpeg.ts used to wire
`[composite][layer]blend=…`, making the composite ffmpeg's *top* input and the
new layer its *bottom*, inverted for every asymmetric mode. The
renderer-correctness wave fixed ffmpeg.ts to put the layer first, which is what
`compose.rs` already did and what Photoshop/AE define. `goldens/cases/09-blend-modes.mjs`
now pins it on the ffmpeg side. The two paths agree in *order*; nobody has
measured them mode by mode, which is why `tryRustFrame` still declines a
blended clip.

### Honest limits of this slice

Everything here is a reason `tryRustFrame` must still refuse a composition —
each one an explicit error from this service, never a quiet wrong picture:

- **Effects rendered: two.** `color.basic` and `color.lut`. Not rendered, and
  refused by name: `color.creative`, `color.curves`, `color.hue_curves`,
  `color.wheels`, `color.hsl_secondary`, `color.vignette`, `key.ultra`,
  `text.basic`, `text.animator`, `shape.basic`, `audio.gain`. The
  generated-LUT effects (`color.hue_curves`, `color.hsl_secondary`,
  `key.ultra`'s Desaturate) are the cheapest next ones — the TS side already
  bakes them into `.cube` files and the `Lut3d` loader here already reads
  those, so they are plumbing plus the branch/`alphamerge` structure, not new
  interpolation.
- **`exposure` outside ±3 stops is refused**, because `vf_exposure` declares
  that range and the ffmpeg path fails on it. Succeeding here where the other
  path errors would be a worse divergence than not rendering it.
- **`eq` is applied at full-resolution chroma**, where ffmpeg's is 4:2:0.
  Measured above; unfixable without composing in YUV, which the rest of the
  compositor does not.
- **Stills are PNG only**, for the straight-alpha reason above. No JPEG, no
  WebP, no SVG (an LGPL ffmpeg has no SVG decoder either).
- **A still layer is not a shape layer.** This service composites a raster
  somebody else produced; `shape.basic`'s geometry, `text.basic`'s glyph
  layout and the per-character text animators all still live in TS. That is
  the right split — HarfBuzz shaping and font resolution are not compositor
  work. The TS side rasterizes and sends: `tryRustFrame` calls the existing
  `rasterizeShape()` into the render scratch dir and passes the PNG as
  `{kind:"still", fit:"none"}`.
- **Still adjustment layers are not expressible.** An adjustment layer applies
  its effects to the *composite below it*, and every effect here is per layer.
  That needs a compose-level `effects` array (or a layer flagged
  `adjustment:true`), and it is the obvious next protocol addition.
- **`fit:"none"` does not scale with the output.** A raster authored in
  sequence pixels needs the caller to pass `transform.scale = out ÷ seq × 100`
  when rendering at a smaller size — the same scaling `tryRustFrame` already
  does for crop radius and feather.
- **No transitions, no crop-reveal, no shape masks, 29 blend modes missing** —
  unchanged from milestone 2, and reported as `cropReveal:false` plus the
  blend list in `capabilities`.
- **Caches are process-wide** (`resources::shared()`), keyed by path + mtime +
  size, 32 entries each. Deliberate: a LUT is immutable content addressed by
  path, and threading a cache handle through `compose_from_pool` would change
  a signature milestone-1 and milestone-2 clients already use.
  `compose_from_pool_with` takes an explicit [`Resources`] for callers that
  want isolation.

## Build & test

```sh
apt-get install -y pkg-config clang libavcodec-dev libavformat-dev libavutil-dev libswscale-dev libavfilter-dev libavdevice-dev
cd engine-rs && cargo test --release   # release: debug decode is too slow for the parity tests
```

Tests (45, up from 25 at milestone 2): `tests/parity.rs` (milestone 0 golden
parity + bench, 2), `tests/pool.rs` (interleaved two-media parity,
deterministic LRU eviction, 4-thread concurrency parity, 100-frame scrub
bench, 4), `tests/service.rs` (spawned-binary framing + parity + error
recovery, omitted-width default, round-trip bench, compose framing/errors/
in-process byte equality, **capabilities**, **effects + stills over the wire
with every refusal**, 7), `tests/compose.rs` (blend + fit + crop arithmetic,
synthetic geometry for crop/mask/feather/transform/blend/alpha, ffmpeg-graph
parity, determinism, compose bench, 14), `tests/effects.rs` (**milestone 3**:
ffmpeg-source arithmetic for kelvin2rgb / get_component / create_lut / lrintf
/ cube parsing / tetrahedral, slider behaviour, every refusal, still PNG
alpha + natural size, resource-cache reuse and invalidation, effect-only
parity incl. three byte-exact cases, whole-graph parity for color.basic /
color.lut / stills, effect bench, 18). Shared harness in
`tests/common/mod.rs`.

The TS-side parity test (`engine/test/rust-frames.test.ts`, run with
`SANGAM_RUST_FRAMES=1`) still passes against this binary unchanged — the
milestone-1 and milestone-2 request shapes are untouched.

`cargo build --features gpu` compiles the milestone-3 seam (`compose::gpu`),
which deliberately still returns "not implemented" and pulls in no wgpu
dependency.

`sangam-frame --input F --at 1.5 --out frame.png` decodes a single frame;
`--bench N` measures sequential decode throughput.

## Roadmap (dedicated sessions)

Milestones 0–2 are done (decode → pool + service → compositing), and milestone
3 **slice 1** (effect graph + non-video layers + the capabilities handshake) is
done. What "the swap" still needs:

**Picture, before the fast path can serve more than it does today.** Each of
these is a reason `tryRustFrame` still falls back to ffmpeg:

- ~~**An effect graph at all.**~~ Done: `color.basic` and `color.lut` render
  here, three of the five underlying filters byte-exactly. **Still ffmpeg-only:**
  `color.creative`, `color.curves`, `color.hue_curves`, `color.wheels`,
  `color.hsl_secondary`, `color.vignette`, `key.ultra`, `text.basic`,
  `text.animator`, `shape.basic`. The generated-LUT trio
  (`color.hue_curves`, `color.hsl_secondary`, `key.ultra` Desaturate) is the
  cheapest next step: the TS side already writes `.cube` files and `Lut3d`
  already reads them, so what is missing is the branch/`alphamerge` structure,
  not new interpolation.
- **Adjustment layers.** Effects here are per layer; an adjustment layer
  applies its effects to the *composite below it*. That wants a compose-level
  `effects` array, or a layer flagged `adjustment:true`. Small, and the next
  obvious protocol addition.
- **Transitions.** No `xfade` equivalent; a transition window still means a
  full ffmpeg render.
- ~~**Stills.**~~ Done (PNG, straight alpha, `fit:"none"`), which makes
  shape-layer rasters compositable here. Text layers and caption burn-in
  (libass) are still ffmpeg-only, and rightly so — glyph layout and HarfBuzz
  shaping are not compositor work; the TS side rasterizes and sends.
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
- **Slice 1 IS wired.** All five steps below are done — see
  `docs/engineering/rust-path.md` for the eligibility rules, the capabilities
  negotiation, the golden comparison and the measured numbers. In summary:
  `capabilities` is asked once per process and every eligibility test reads it;
  `color.basic` and `color.lut` route through, keyframed params included
  (`effectAt` resolves the curve to the instant, so the wire carries plain
  numbers); shape clips rasterize to a PNG and ride as `kind:"still"`.

  **Measured end to end**, 640x360, one graded layer, 30-frame scrub — this is
  the whole round trip including protocol framing and the PNG encode, so it is
  not comparable to the in-process 17.6 ms above and should not be read as
  contradicting it:

  | | graded | ungraded |
  |---|---|---|
  | ffmpeg, spawn per frame | 166-173 ms | 99-105 ms |
  | this service | **43-45 ms** | 31-33 ms |

  The PNG encode is 3.1 ms of the 44, so **decode-time downscale is the next
  win, not raw-pixel return**.

  What still declines, in the order worth doing: **blend modes** (ten are
  implemented and the operand order now agrees, but nothing measures the pair
  mode by mode — `goldens/cases/09-blend-modes.mjs` is the harness), the
  **generated-LUT effects** (`color.hue_curves`, `color.hsl_secondary`,
  `key.ultra` Desaturate — the TS side already writes the `.cube` and `Lut3d`
  already reads it, so what is missing is the branch/`alphamerge` structure),
  **adjustment layers** (a compose-level `effects` array), **transitions**, and
  **shape masks**.
