# Colour & keying — as built (Doc 01 §4.5 / §4.6)

Implementation record for the Lumetri-class colour sections and the Ultra Key
keyer. The planning spec is `docs/product/01_Sangam_Features.md` §4.5 and §4.6;
this file documents what actually shipped, and — importantly — every place the
implementation deviates from Premiere or from what the parameter name promises.
Nothing here is approximated silently.

Everything is one effect type per Lumetri section, so a clip can carry any
subset and the UI, MCP standalone, and the MCP live proxy all address them
through the same `add_effect` / `set_effect_params` / `remove_effect` ops.
Unknown effect types are ignored by the renderer (forward compatibility).

| Effect type | Lumetri section | Where |
|---|---|---|
| `color.lut` | Input LUT (.cube, tetrahedral) | `lut3d` |
| `color.basic` | Basic Correction | `colortemperature` · `colorbalance` · `exposure` · `eq` |
| `color.creative` | Creative | `curves` · `unsharp` · `vibrance` |
| `color.curves` | Curves — master luma | `curves` (5 points) |
| **`color.hue_curves`** | **Curves — Hue vs Sat / Hue / Luma** | **generated `lut3d`** |
| `color.wheels` | Color Wheels | `colorbalance` (9 sliders) |
| **`color.hsl_secondary`** | **HSL Secondary** | **generated `lut3d` matte + `alphamerge` + `overlay`** |
| `color.vignette` | Vignette | `vignette` |
| **`key.ultra`** | Ultra Key (v1 and the full v2 model) | `chromakey` · `lut` · `geq` · `erosion` · `gblur` · `despill` · generated `lut3d` |
| `match_color` (command, not an effect) | Auto colour match | analysis → `color.basic` params |

All of it renders in **both** the frame server and export, from the same
builders in `engine/src/render/effects.ts`.

## Generated LUTs — why, and what it costs

Two of the new sections need per-pixel maths ffmpeg's stock filters cannot
express. Both are pure functions of the input colour, so both are baked into a
generated 33³ `.cube` and applied with `lut3d` (tetrahedral).

The alternative was `geq`. It was measured, not guessed: one HSL-key
expression over a 1080p frame took **~0.6 s per frame** on four cores (≈18
minutes for a one-minute export). `lut3d` walks a table in C — the LUT is
generated once per render, in single-digit milliseconds.

- `engine/src/render/luts.ts` holds the maths (RGB↔HSL, the periodic hue
  wheel, the `.cube` writer). It is pure and unit-tested; the same params
  always produce byte-identical bytes, so renders stay deterministic.
- `buildEffect(effect, { lutDir, scope })` returns the filter steps **and**
  the `.cube` contents; the renderer writes them into the render's scratch dir
  before ffmpeg starts (`LutSink` in `ffmpeg.ts`). `effectFilters()` is the
  steps-only convenience for callers that do not execute the graph.
- `scope` is the clip id. Effects that branch the filter graph mint labels;
  two clips carrying the same effect in one `filter_complex` would otherwise
  collide.

**Deviation — LUT quantisation.** A 33³ grid samples every ~8/255 per axis.
Smooth curves and soft keys are visually exact; a hair-thin hue key with zero
softness can stair-step at the boundary. Raise `LUT_SIZE` (odd numbers only)
if that ever matters more than the ~1 MB scratch file per render. The real fix
is per-pixel shading in the GPU compositor (engine-rs milestones 2–3).

## `color.hue_curves` — Hue vs Sat / Hue vs Hue / Hue vs Luma

Params: `sat{R,Y,G,C,B,M}`, `hue{...}`, `luma{...}` — 18 numbers, all
−100..100, all defaulting to 0 (neutral emits no filter at all).

Each curve is six control points at the primaries and secondaries (Red 0°,
Yellow 60°, Green 120°, Cyan 180°, Blue 240°, Magenta 300°), interpolated with
a **periodic Catmull-Rom** so the curve passes exactly through every handle and
has no seam at 0/360.

- Hue vs Sat: ±100 → saturation ×0 … ×2.
- Hue vs Hue: ±100 → ±60° of hue rotation.
- Hue vs Luma: ±100 → lightness ×0.5 … ×1.5.

**Deviations, stated plainly:**

1. **Six fixed handles, not free point placement.** Lumetri lets a colorist
   drop points anywhere on the hue axis. This build uses six evenly-spaced
   handles — the same "slider form" already used for Curves and Color Wheels
   — because the document format and the panel both stay simple. Free point
   placement is a format-compatible extension (more nodes, same interpolator).
2. **No eyedroppers yet.** §4.5 asks for eyedroppers on the hue curves. Not
   shipped; pick the hue by number for now.
3. **Neutral colours are protected.** Hue is meaningless below ~15%
   saturation, so the curves ramp in over that range instead of jittering
   greys. This is deliberate (a Hue vs Luma curve must not brighten a grey
   wall) and it means a curve will not act on a nearly-desaturated shot.
4. **Luma vs Sat and Sat vs Sat are NOT implemented.** Lumetri has five hue
   curves; the three hue-driven ones ship here. The two remaining ones are not
   faked.

## `color.hsl_secondary`

Params — Key: `hue` (0..360 centre), `hueRange` (0..180 half-width),
`satMin`/`satMax`, `lumaMin`/`lumaMax` (0..100), `softness` (0..100),
optional `invert`. Refine: `denoise`, `blur`. Correction: `temperature`,
`tint`, `contrast`, `saturation`, `sharpen`. Plus `showMask`.

The graph is a branch, not a straight chain:

```
split=3 ─┬─ base ──────────────────────────────────────┐
         ├─ copy ── correction filters ──┐             │
         └─ key ── lut3d ── gray ── refine┴─ alphamerge ┴─ overlay
```

The correction is applied to a **full copy** and composited back through the
matte. That keeps the correction filters real — `unsharp` needs neighbouring
pixels, so a pure LUT could never sharpen — while the key itself stays a fast
table lookup. The whole branch is emitted as one "step" string containing `;`
chain separators, which is legal filtergraph syntax because every caller
splices effect steps into a chain that supplies the input label and takes the
output label.

`showMask: true` renders the matte itself (Premiere's Show Mask). That works
through `get_frame` too, so **Claude can look at a key and tune it** the same
way a colorist does.

**Deviations:**

1. **One softness control, not per-edge soft handles.** Premiere gives each of
   H/S/L a top and bottom soft handle. Here a single `softness` drives all six
   edges (scaled: 0..60° on hue, 0..30 points on sat/luma).
2. **Denoise is a median filter, Blur is a gaussian**, both on the matte only.
   They are honest spatial operations, not Premiere's exact refine algorithm.
3. **Alpha interaction.** The recombine uses `alphamerge` + `overlay`. If an
   `key.ultra` effect earlier in the same clip's fx list has already put alpha
   on the stream, the overlay's handling of that pre-existing alpha is
   ffmpeg's, not ours — put secondaries before the keyer in the fx list, or
   put the key on its own clip.
4. **Neutral correction = no branch.** If every correction param is 0 the
   effect emits nothing at all, rather than compositing an identical copy.

## `key.ultra` — Ultra Key v1 and v2

**v1 compatibility is a hard requirement and is enforced by a pixel test.** A
document carrying only `keyColor` / `tolerance` / `softness` / `spill` takes
the original v1 path and renders identically. The moment any v2-only param is
present (`transparency`, `highlight`, `shadow`, `pedestal`, `choke`, `soften`,
`contrast`, `midPoint`, `desaturate`, `range`, `luma`, `output`) the effect
switches to the full model. Adding the v2 defaults to a v1 effect is
pixel-identical — the neutral values emit no extra filters.

The only change to v1's output is that the `chromakey` now carries an instance
name (`chromakey@<effectId>_ck`), which changes no pixels and lets `sendcmd`
address it during export.

| Group | Param | Range | Mapped to |
|---|---|---|---|
| Matte Generation | `tolerance` | 0..100 (50) | `chromakey` `similarity` 0.01..0.45 |
| | `softness` | 0..100 (10) | `chromakey` `blend` 0..0.35 |
| | `transparency` | 0..100 (**50 = neutral**) | alpha gain in the `lut` pass |
| | `highlight` | 0..100 (0) | `geq`: recover alpha in bright areas |
| | `shadow` | 0..100 (0) | `geq`: recover alpha in dark areas |
| | `pedestal` | 0..100 (0) | alpha black-clip in the `lut` pass |
| Matte Cleanup | `choke` | −100..100 (0) | `erosion` (+) / `dilation` (−), 1–3 passes, alpha plane only |
| | `soften` | 0..100 (0) | `gblur=…:planes=8` (alpha only) |
| | `contrast` | 0..100 (0) | alpha S-curve in the `lut` pass |
| | `midPoint` | 0..100 (**50**) | pivot of that S-curve |
| Spill Suppression | `spill` | 0..100 (0) | `despill` `mix` |
| | `range` | 0..100 (0) | `despill` `expand` (and the Desaturate band width) |
| | `luma` | 0..100 (0) | `despill` `brightness` (luminance restore) |
| | `desaturate` | 0..100 (0) | generated hue-band saturation LUT on the key hue |
| Output | `output` | `composite` \| `alpha` | `alphaextract` for the alpha-matte view |

`pedestal`, `contrast`/`midPoint` and `transparency` are all 1-D functions of
alpha, so they collapse into a **single `lut=a=…` pass** — evaluated 256 times
at filter init, not per pixel.

**Deviations:**

1. **Highlight and Shadow are our interpretation.** They are the only Ultra
   Key controls that need alpha *and* luma of the same pixel, which no 1-D LUT
   can express, so they use a `geq` on the alpha plane — and that `geq` is
   only emitted when one of them is non-zero, because it is the expensive step
   in the chain. Semantics as implemented: Highlight recovers opacity in
   bright areas, Shadow recovers opacity in dark areas, both neutral at 0.
   Premiere's exact response curve is not published; ours is the formula in
   `ultraKeyV2Build`.
2. **Transparency is neutral at 50, not 45.** Premiere's default is 45; a
   round neutral point makes "no change" obvious on the slider.
3. **Choke is quantised to 1–3 morphology passes.** A continuous sub-pixel
   choke needs the GPU compositor.
4. **Output view has two modes, not three.** Composite and Alpha ship; the
   "Color channel" view does not.
5. **No eyedropper for the key colour** (type the hex), and **no AI matte
   mode** (SAM 2 / BiRefNet) inside `key.ultra` — that path exists separately
   as the `background` AI job, see `docs/engineering/ai-jobs.md`.
6. **Presets** (Default / Relaxed / Aggressive) are UI-side parameter sets in
   `useClipEffects.ts`, not an engine concept.

## `match_color` — the auto colour match

A **command**, not an effect: `match_color { clipId, referenceClipId |
referencePath, atSeconds?, referenceAtSeconds? }` → `{ params, explain[],
reference, target }`. Wired into the host handler map, the standalone MCP
server, and the MCP live proxy.

It is **analysis only** — it never touches the document. The caller applies the
returned params as a normal `color.basic` effect, which is the whole point:
the match is a starting position a colorist keeps editing, never a baked
result (the "one click, fully editable after" principle).

The estimate is deterministic statistics of a 64px sample of each shot:

1. **White balance** from the channel ratios (exposure-independent):
   `temperature` from log₂(R/B), `tint` from green against the geometric mean
   of red and blue.
2. **Exposure** = log₂ of the mean-luma ratio (a plain gain, so this is stops).
3. **Contrast** from the luma standard deviation *after* that gain.
4. **Saturation** from the mean chroma magnitude.

`explain` returns one sentence per slider, so the UI and Claude can both say
*why* the temperature moved 18 points.

**Deviations:**

1. **Conservative gains.** `TEMP_GAIN` and `TINT_GAIN` sit below the measured
   slope of the filters they drive, so a single pass under-corrects rather
   than overshooting. Run Match twice on a hard pair.
2. **A global estimate, not a per-tone match.** Premiere's Auto Match is
   closer to a per-range operation; this matches overall balance, level,
   spread and richness. The round-trip test asserts the distance to the
   reference shrinks by at least 40%, through the real filter chain.
3. **`tint` is weak by construction** because `colorbalance` — what
   `color.basic`'s tint drives — barely moves midtones in ffmpeg. The
   estimator compensates with a large gain and clamps; a strong green cast may
   still not fully correct.

## Fixed while completing §4.5: the Temperature slider was inverted

`color.basic` mapped `temperature: +100` to 10000 K. ffmpeg's
`colortemperature` renders the frame *as if lit at that colour temperature*,
so a **low** kelvin looks warm — the old mapping made the slider run cool to
the right, the opposite of Lumetri. It now maps `+100 → 3000 K` (warm) and
`−100 → 10000 K` (cool).

This changes how existing projects render: a project that was dialled in
against the inverted slider will now read mirrored on Temperature. It is a
one-off correction, called out here rather than left as a silent trap, and
`match_color` depends on the slider meaning what it says.

## Animation

See `docs/engineering/animation.md` for the export lanes. In short: the frame
server animates every one of these params exactly; in export, `key.ultra`'s
`tolerance`/`softness`/`soften` are driven live by `sendcmd`, and the
LUT-backed and branch-backed params are baked at the clip midpoint and named
in `ExportResult.warnings`.

## Where the tests are

- `engine/test/luts.test.ts` — colour space, the hue wheel, the `.cube`
  writer, HSL key membership.
- `engine/test/color-match.test.ts` — the estimator, plus a real ffmpeg round
  trip proving the params actually close the gap.
- `engine/test/effects.test.ts` — every filter-graph builder, v1/v2 Ultra Key
  switching, and the animation lanes.
- `engine/test/render.test.ts` — pixel tests through the real renderer, in the
  frame server AND through the encode.
- `apps/desktop/test/match-color.test.ts` — the host command.
- `apps/desktop/test/color-workspace.test.tsx` — the panel's write paths.
- `mcp/test/server.test.ts`, `mcp/test/live-proxy.test.ts` — both agent paths.

---

# Colour management — the pipeline

`feature-spec.md` §12.1, the top of the build order, and the one item ranked
there for a reason about TIME rather than difficulty: *"a project graded in an
undefined space cannot be reinterpreted later without changing how it looks."*

The FIELDS were reserved long before this (`bitDepth`, `workingSpace`,
`outputSpace`, `linearBlending` on a sequence; `inputSpace`, `alphaMode` on a
media item) and `color-policy.ts` honestly reported that the renderer ignored
every one. `engine/src/render/color-pipeline.ts` is the machinery that stops
most of that being true. Tests: `engine/test/color-pipeline.test.ts`.

## The three transforms

```
source ──[input]──▶ WORKING SPACE ──(effects, composite)──▶ [output] ──▶ file
```

Both render paths run the SAME plan — the frame server and the export — because
a colour pipeline that applied only on export would make the viewer lie. That
is the one-command-API rule stated in pixels.

## The identity rule

A document that declares nothing gets **no filters at all**. Not a round-trip
through linear, not a format conversion, nothing. Colour management is not free
(zscale costs time, a float working format is four times the memory) and a
creator cutting a Short did not ask for it. It is also what kept all seventeen
golden cases from moving when this landed — which is the check that the rule is
really being honoured.

## What is REAL

- **Working and delivery space** — transfer and primaries, via `zscale`, for
  rec709 / sRGB / rec2020. One grade, two deliverables.
- **Working bit depth** — 8 / 16 / 32 as `gbrp` / `gbrp16le` / `gbrpf32le`.
- **Input transforms per source.** HLG and PQ are zscale-native. The camera log
  curves are not, so **S-Log3, V-Log and C-Log3 are decoded from the
  manufacturers' published transfer functions** into generated 1-D `.cube`
  LUTs. A curve is per-channel, so a 1-D LUT is exact at its sample points; a
  3D cube would be a worse answer to a separable problem.

## What is NOT, and why each is stated rather than hidden

- **Linear blending.** The filters are right — the test measures black+white
  averaging to **192** instead of **126**, which is the whole argument for
  linear light. What is wrong is the compositor they would run inside: the
  ffmpeg lane forces every layer to `yuva444p` before overlaying, so a frame
  converted to linear is shoved back into YUV 8-bit before anything composites.
  Making it real is an RGB-planar chain end to end — every format, overlay,
  blend and pad in the most load-bearing code in the renderer — and it belongs
  with the wgpu path. **Found by rendering a 50%-opacity layer and reading the
  graph, not by reasoning: the filters were correct and the picture did not
  change.** The declaration is accepted and stored (that is the unretrofittable
  half) and every export names it as unmet.
- **The YUV matrix on delivery.** `zscale=…:m=bt709` on a frame that is still
  RGB dies with `code 3074: no path between colorspaces` — a matrix is a YUV
  concept. So the output step converts transfer and primaries only, and the
  matrix stays whatever the trailing `format=` picks (swscale: BT.709 at HD,
  BT.601 at SD), exactly as before. Reported for any delivery space where that
  is not obviously right.
- **Premultiplied alpha.** Un-multiplying needs the compositor.
- **ACEScct.** Its own transfer curve and AP1 primaries are not in zscale. The
  closest honest thing — wide-gamut linear — runs, and the deviation says in
  words that this is not an ACES pipeline.

## zscale and the licence

The work is done by `zscale` (zimg), an OPTIONAL ffmpeg dependency
(`--enable-libzimg`) that is **permissively licensed** — zimg is not GPL, so it
does not touch the guardrail keeping `--enable-gpl` out of the shipped binary.
`probeColorCaps()` asks ffmpeg once and caches; a build without it degrades to
the identity plan and reports the whole pipeline as unavailable, naming the
build flag. Silently rendering a project in the wrong space is the single
outcome this module exists to prevent.

## Where honesty lives now

`color-policy.ts` used to enumerate what was ignored from first principles. It
now asks the **plan** what it could not do and adds the handful of deviations
that survive whatever the plan achieved. One list, not two — an enumeration
written independently would drift from the graph inside a month, which is the
same reasoning as the effect catalogue's anti-drift gate.
