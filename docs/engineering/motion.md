# Shape layers & text animators — as built (Doc 01 §4.10 / §4.11)

Implementation record for the two remaining Phase 3 features: **shape layers**
and **After Effects' per-character text animators**, plus the kinetic caption
styles they make possible. The planning spec is
`docs/product/01_Sangam_Features.md` §4.10 (the AE parity map) and §4.11 (the
caption/lyric styles); the keyframe core they both sit on is
`docs/engineering/animation.md`.

Like `color.md`, this file exists to record what actually shipped **and every
place it is narrower than the parameter name promises**. Nothing here is
approximated silently: anything the renderer cannot reproduce faithfully comes
back in `ExportResult.warnings`.

| Piece | Effect / op | Where it renders |
|---|---|---|
| Shape layer | `shape.basic` · `add_shape_clip` | generated RGBA PNG + `movie` + `rotate` + `overlay` |
| Text animator | `text.animator` · `add_text_animator` | one `drawtext` per character |
| Kinetic captions | `add_kinetic_captions` | expands into real text layers + animators |

Both render in **both** the frame server and export, from the same builders.

---

## 1. Shape layers

### The model

`MediaKind` gained a third source-less kind, `shape`, alongside `adjustment`
and `text`. `add_shape_clip` mints the document's singleton shape media on
first use and puts a clip over it carrying one `shape.basic` effect. As with
text layers, the clip's own input is a transparent full-frame canvas; the
effect paints on it.

| Param | Range / default | Notes |
|---|---|---|
| `shape` | `rectangle` \| `ellipse` \| `polygon` \| `star` | unknown values degrade to `rectangle` |
| `width`, `height` | px (320 × 200) | the shape box; the stroke straddles its edge |
| `x`, `y` | px from the frame **centre** (0, 0) | +y is down |
| `rotation` | degrees (0) | about the shape's own centre |
| `opacity` | 0..100 (100) | the whole layer |
| `fillColor`, `fillOpacity` | `0xRRGGBB` / `#RRGGBB`, 0..100 | |
| `strokeColor`, `strokeWidth` | colour, px (0 = no stroke) | centred on the box edge |
| `radiusTopLeft/TopRight/BottomRight/BottomLeft` | px (0) | rectangle only; `radius` is a uniform shorthand a per-corner value overrides |
| `points` | 3..64 (5) | polygon / star |
| `innerRadius` | 5..100 % of the outer (45) | star |

Every numeric param is written into the effect **up front, at its default**,
because `set_animation` refuses a param the effect does not already carry
(`animation.unknown_param`). So every one of them is keyframable the moment
the layer exists.

### Why a generated raster, and what it cost

The shape is rasterized in TypeScript (`engine/src/render/shapes.ts`) into an
RGBA buffer, written into the render's scratch directory as a PNG by the same
sink that writes generated `.cube` LUTs, and pulled into the filter graph with
a looping `movie` source.

The alternative — drawing the shape with ffmpeg expressions — was **measured,
not assumed**, on this container's ffmpeg 6.1 at 1080p:

| Approach | Cost |
|---|---|
| `geq` rounded-rectangle alpha, 1080p | **250 ms per frame** (7.9 s for 31 frames vs 0.38 s for one) |
| raster + PNG, typical shape (400 × 200 star, stroke) | **19 ms** raster + 2 ms PNG, once |
| raster, full-frame 1920 × 1080 rectangle | 166 ms + 27 ms PNG, once |
| raster, repeat of an identical shape | **0.24 ms** (memoized) |

`geq` is also the *only* stock filter that could express an ellipse or a star
at all, and a star needs an unrolled even-odd crossing test per edge — a
expression nobody could read or maintain. `drawbox` does hard-edged rectangles
and nothing else: no radius, no ellipse, no stroke on a polygon.

The rasterizer is a pure function of its params (3×3 supersampled coverage
against a signed-distance field, with a fast path for pixels more than a pixel
clear of any boundary), so the same shape always produces byte-identical
pixels and golden frames stay stable. A small LRU memo keeps scrubbing a
static shape at a quarter of a millisecond.

### The filter graph

```
[in]  null                                                        [base]
      movie=<raster>.png:loop=0, setpts=N/FPS/TB, format=rgba,
        (pad to the raster diagonal, rotate=a=…:c=none)?,
        colorchannelmixer@<fx>_op=aa=…                            [layer]
[base][layer] overlay=x='(W-w)/2+(X)':y='(H-h)/2+(Y)':format=auto  [out]
```

Four details, each of which was learned the hard way:

1. **`loop=0` and `setpts=N/FPS/TB` are load-bearing.** A `movie` source
   reading a PNG emits ONE frame and stops; `overlay` then repeats it. That
   looks fine — and silently breaks every animation in the branch, because
   nothing downstream ever sees a second timestamp. Measured directly: with a
   single-frame source, `sendcmd` fired its first command and no others.
   Looping the source and giving it a time axis fixes it, and `shortest=1` on
   the overlay keeps the infinite loop from outliving the clip.
2. **`format=auto` on the overlay.** `overlay`'s default output format is
   `yuv420`, which drops alpha — a shape layer would composite as a black
   rectangle over the footage below.
3. **Pad before rotating.** `rotate`'s `ow`/`oh` are evaluated once at
   configuration time, so an angle that changes over time would clip its own
   corners. The layer is padded to the raster's diagonal first and rotated
   with `ow=oh=diagonal`, which fits every angle.
4. **The opacity mixer is always emitted**, even at 100%. `sendcmd` can only
   address a filter that is already in the graph, and an animated opacity may
   perfectly well start at 100.

### Export lanes

| Param | Lane | Why |
|---|---|---|
| `x`, `y` | **expression** — `overlay` x/y | evaluated per frame; exact |
| `rotation` | **expression** — `rotate`'s `a` (degrees → radians) | exact |
| `opacity` | **sendcmd** — `colorchannelmixer@…_op` `aa` | exact to the sample rate |
| everything else | **baked + warned** | it lives in the raster, which is written once per export |

The frame server re-rasterizes for every frame it serves, so **in preview
every param animates exactly**, including size, colours, corner radii and
point count. Export writes the raster once and reports what it had to freeze:

```
animation baked: shape.basic.width (baked at 110.00; it lives in the
generated raster, which is written once per export)
```

The general fix is per-frame rasterization by the GPU compositor (engine-rs
milestones 2–3), which removes the constraint entirely.

### Deviations, stated plainly

1. **Parametric shapes only.** §4.10 asks for "parametric + bezier shapes,
   gradient fills/strokes, dashes, and the MoGraph workhorses: repeater, trim
   paths, round corners, wiggle." Round corners ship (per corner). Bezier
   paths, gradients, dashes, repeater, trim paths and wiggle do **not** —
   they are not faked.
2. **One shape per layer.** After Effects puts a whole shape *group tree* on
   one layer. Here a shape layer is one shape; stack layers for more.
3. **Sizes are in the layer's own pixels.** On a shape clip that is sequence
   pixels, because the layer's canvas is the sequence size. Putting a
   `shape.basic` on an ordinary video clip works (it draws over the picture),
   but there the sizes are in that source's pixels, before the fit-to-sequence
   scale.
4. **Ellipse distance is approximate away from the axes.** The signed distance
   uses the standard normalised-gradient estimate, exact on the axes and within
   a fraction of a pixel elsewhere — comfortably inside the 3×3 coverage
   estimate's own resolution.
5. **A shape inside a transition window renders from its static build.** The
   transition path builds its segments without the animation plan (as it does
   for every effect); the shape still draws, it just does not animate across
   the crossfade.

---

## 2. Text animators (range selectors)

### The model

An animator is an ordinary **effect** on the same clip as the `text.basic` it
modifies:

```
text layer clip
  fx: [ text.basic , text.animator , text.animator … ]
```

That choice is the whole design. Because an animator is an effect, its range
selector's numbers are ordinary effect params — so `set_animation` keyframes
them with the existing animation core, with no new document structure, no new
op, and no new evaluator. **Keyframing `selectorOffset` (or `selectorStart`)
is how "the text flies in word by word" is authored**, and it travels with the
clip through moves, ripples and trims like any other animation.

`text.animator` params:

| Group | Param | Range / default |
|---|---|---|
| Range selector | `selectorStart`, `selectorEnd` | 0, 100 |
| | `selectorOffset` | 0 |
| | `selectorUnits` | `percent` (default) \| `characters` |
| | `selectorShape` | `square` (default) \| `ramp_up` \| `ramp_down` \| `triangle` \| `smooth` |
| | `selectorEaseHigh`, `selectorEaseLow` | 0..100, both 0 |
| Properties | `x`, `y` | px, added |
| | `scale` | %, 100 = no change |
| | `rotation` | degrees — **not rendered, see below** |
| | `opacity` | %, the character blends toward it |
| | `tracking` | px of extra letter spacing |
| | `fillColor` | optional `0xRRGGBB`, blended toward |

### The selector maths

`formats/src/textanim.ts`, pure and table-driven-tested. Character *i* of *n*
occupies the span `[i, i+1)` on the character axis; the selector's range is
`[start+offset, end+offset]` converted onto that axis (percent units multiply
by `n/100`).

- **`square`** returns how much of the character the range **covers**. That is
  why sweeping the offset across a square selector still reads as a smooth
  per-character animation rather than a hard on/off.
- Every other shape is sampled at the character's **centre** and returns 0
  when that centre falls outside the range:
  `ramp_up` = *u* · `ramp_down` = 1−*u* · `triangle` = 1−|2*u*−1| ·
  `smooth` = (1−cos 2π*u*)/2.
- **Ease High / Ease Low** then bend the amount through a cubic bezier with
  handles `[easeLow/100, 0, 1−easeHigh/100, 1]` — the identity at 0/0, reusing
  the same solver as the keyframe eases.

Property composition, once, so the code and the docs agree:

```
position   ADDED:              dx = Σ aₖ · xₖ
scale      MULTIPLIED:         s  = Π (1 + aₖ · (scaleₖ/100 − 1))
opacity    BLENDED in order:   o ← o + aₖ · (opacityₖ − o)
tracking   ADDED, accumulated: character i shifts by Σ_{j<i} track_j
fillColor  BLENDED in order, per channel
```

Scale grows a glyph from its left edge and its baseline, so the glyph is
re-centred on its own slot horizontally — a "pop" reads as a pop, not a nudge.

### Per-character layout, and what it cannot do

`text.basic` on its own is ONE `drawtext`; ffmpeg shapes it with HarfBuzz and
it is correct for every script we ship. Animating per character means one
`drawtext` per glyph, which needs two things the CLI will not tell us: where
each character sits, and whether the string may be split at all.

**Measurement.** `engine/src/render/textlayout.ts` reads the font file: `head`
(units per em), `hhea` (ascender, descender, metric count), `hmtx` (advance
widths) and `cmap` (formats 4 and 12). That is the same table FreeType would
consult, and the per-character `drawtext` calls set `text_shaping=0` so both
sides use the same unkerned advances.

**Baselines.** `drawtext` aligns a run's **ink top** to `y` — verified with a
pixel test: 'A', 'o' and 'g' drawn at one `y` sit at three different heights.
Per-character rows therefore use

```
y = '(h - lineHeight)/2 + ascentPx + dy - ascent'
```

where `lineHeight` and `ascentPx` come from our own font metrics and `ascent`
is drawtext's own per-run ascent. Subtracting it pins every character to a
shared baseline. A regression test measures the lowest ink per glyph band and
asserts they agree within 3 px.

### Devanagari: the AKSHARA path

`feature-spec.md` §4.5 called this the worst gap in the text engine, and it
was: *"Complex scripts fall back to whole-line animation — which means
Hinglish in Devanagari cannot use per-character caption styles, and that is
the wedge."* A Hindi creator got one sliding block of text where an English
creator got Word Pop.

The fix is the one the spec named: **animate per CLUSTER, not per codepoint.**
Splitting Devanagari into code points is mojibake — the matra ि is typed after
its consonant and drawn before it, क् + ष becomes the single conjunct क्ष, and
a lone matra draws a dotted circle. But splitting at ORTHOGRAPHIC SYLLABLE
boundaries is not: an akshara is exactly the unit inside which all of that
reordering happens, so each one handed to its own `drawtext` **with shaping
still ON** comes back correct. It is also the unit a reader perceives as "a
character", which is what a per-character animation is trying to move.

`clusterize()` implements the rule: a code point starts a new cluster unless it
attaches to the one before it (a matra, nukta, anusvara, visarga or accent) or
the one before it binds forward (the virama, ZWJ, ZWNJ). Latin, digits and
spaces are one cluster each, so **a mixed Hinglish line animates at one
granularity throughout** — `kya हाल hai` is `k · y · a · ␠ · हा · ल · ␠ · h ·
a · i`.

`isClusterable()` bounds it to the nine Indic blocks from Devanagari (U+0900)
to Malayalam (U+0D7F), which share one code point layout inside their block —
signs at +0x00, letters from +0x05, matras from +0x3E, the virama at +0x4D.
Sinhala, Thai, Khmer, Myanmar, Tibetan, Hebrew and Arabic keep the whole-line
fallback. Arabic in particular is not a cluster problem at all: a letter's
shape depends on its NEIGHBOURS, so no split is safe.

**What is approximate, and where it is said.** A cluster's advance is the sum
of its members' `hmtx` advances. For an ordinary akshara that is right — an
above- or below-base mark carries a zero advance and a spacing matra carries
its real one. A cluster containing a **virama** is a conjunct, and the shaper
replaces its glyphs with a ligature or a narrower half-form that `hmtx` knows
nothing about, so the sum is too WIDE and everything after it shifts right.
That lands in `ExportResult.warnings` by count rather than being hidden:

```
2 conjunct cluster(s) in this line: each one DRAWS correctly (the whole akshara
is shaped in one pass) but its width is measured as the sum of its parts …
```

Exact positions need glyph metrics from a real shaper, which is the Rust text
path, not this font-table reader.

Word-level granularity was considered and rejected before the cluster rule
existed: shaping never crosses a space, so splitting on spaces would be
*safe*, but the per-word **widths** would still need shaped metrics `hmtx`
cannot give, so the words could not be positioned. The cluster path has the
same measurement problem confined to conjuncts, which is a far smaller error
and a nameable one.

The whole-line fallback (with its own warning) still covers Arabic and
friends, a font whose metrics cannot be read, and any line longer than
`MAX_UNITS` (96 units — one real filter each).

### Export

A character's position/size/alpha is the **result** of a selector sweeping
across the layer, not a keyframe curve of its own, so there is nothing to
compile directly. Export samples the whole animator state through the clip at
30 Hz (capped at 300 samples), compresses each per-character series by
dropping points a straight line already explains, and emits a piecewise-linear
`if()` expression per character per property — the same nested-`if` shape as
`keyframeExpr`. In practice a character is flat, then ramps, then flat, so the
compression takes 60 samples down to a handful of points.

An animated base `fontSize` changes the line box, which is baked into the x/y
expressions as constants; the difference between the reference layout and each
sample's layout is folded back into that sample's per-character offsets, so
the result stays exact rather than drifting.

| What | Lane |
|---|---|
| per-character `x`, `y`, `fontSize` (scale), `alpha` (opacity), tracking | **expression** (drawtext) — exact |
| the selector's own `selectorStart/End/Offset` keyframes | **expression**, via the sampled series |
| `fillColor` | **baked at the clip midpoint + warned** — drawtext's `fontcolor` is not an expression |
| `rotation` | **not rendered + warned** (below) |

### Deviations, stated plainly

1. **Per-character rotation is NOT rendered.** `drawtext` cannot rotate a
   single glyph, and rotating each one would need its own canvas and filter
   branch per character. The property is accepted, stored, keyframable and
   visible in the panel, and it is reported —
   `text animator rotation is not rendered: drawtext cannot rotate a single
   glyph (it lands with the GPU compositor)`. Position, scale, opacity,
   tracking and fill colour all render.
2. **No kerning on the per-character path.** `hmtx` advances ignore
   GPOS/`kern`. Turning shaping off makes our measurement and ffmpeg's drawing
   agree with each other; it does not make an animated line pixel-identical to
   the same line drawn as one shaped `drawtext`. Short caption words in the
   OFL caption pack: negligible.
3. **Vertical anchoring differs between the two paths.** The single-drawtext
   path centres the string's **ink box** (`(h-text_h)/2`); the per-character
   path centres the **line box** and pins a baseline. The per-character
   behaviour is the more stable of the two (the ink box moves as characters
   appear and disappear), but a layer will shift slightly the moment the first
   animator is added.
4. **Ease High / Low are 0..100, not −100..100.** After Effects allows
   negative ease; the bezier solver here needs handles inside 0..1, so
   negative ease is clamped away rather than faked.
5. **Whitespace counts as a character** for the selector (AE makes this an
   option). Blank units hold their place and draw nothing.
6. **One selector per animator.** AE allows several selectors per animator,
   combined by mode (Add/Subtract/Intersect…). Add a second animator instead.
7. **No wiggly or expression selectors** — the range selector only.

---

## 3. Kinetic caption styles

`add_kinetic_captions { track, style, words[], fontSize?, color?, x?, y? }`
expands a word-timestamped transcript into **real per-word text layers**: one
clip per word, each with a `text.basic` and the style's `text.animator`
effects, with the selector curves keyframed. That is Doc 01 §4.11's "JSON
presets driving native per-word text layers — always editable after": once the
op has run, every word is an ordinary clip you can move, retime, recolour or
re-animate.

**The eight ASS caption styles are untouched** and remain the fast path
(`add_caption_track` → one libass burn). The two families are independent and
a test asserts it.

| Style | What it does |
|---|---|
| `kinetic_word_pop` | a narrow `triangle` selector sweeps through the word (offset −34 → 100 over 70% of the clip), scaling each character to 168% and lifting it 16 px in turn |
| `kinetic_typewriter` | an animator hides everything inside its range; `selectorStart` slides 0 → 100 over 55% of the clip, so characters fall out of the range and appear left to right |
| `kinetic_rise` | the same sliding range with y +58, opacity 0 and scale 88, eased low, so each character rises and fades into place |

Style curves are stored as **fractions of each word's own duration**, so a
0.25 s word and a 1.2 s word both read correctly. A word layer that would run
into the next word is shortened, with a warning on the op result — one clip
per word on one track means overlap is not just invalid, it is meaningless.

The styles are pure data in `engine/src/kinetic.ts`; adding one is a table
entry, and a user or Claude can build the same thing by hand out of
`add_text_clip` + `add_text_animator` + `set_animation`.

---

## 4. The one command API

Every new op works identically from the UI, the standalone MCP server, the MCP
live proxy and the in-app Claude panel, because they all funnel into
`applyEdits`:

| Layer | Where |
|---|---|
| Types + validation | `formats/src/types.ts` (`MediaKind` `'shape'`, `SHAPE_KINDS`), `formats/src/schema.ts`, `formats/src/textanim.ts` |
| Ops | `engine/src/ops.ts` — `add_shape_clip`, `add_text_animator`, `add_kinetic_captions` |
| Wire schema | `mcp/src/ops-schema.ts` (zod + `toEditOp`) |
| Tool descriptions | `mcp/src/server.ts`, `mcp/src/live-proxy.ts`, `apps/desktop/src/ui/agent/tools.ts` |
| UI | `apps/desktop/src/ui/panels/MotionWorkspace.tsx`, `hooks/useClipEffects.ts` |

Unknown effect types, unknown shape kinds and unknown selector shapes are all
**ignored or degraded, never fatal** — the same forward-compatibility rule the
colour effects follow, so a document written by a newer Sangam still renders.

The UI may only take **types** from `@sangam/formats` (its runtime module
chain imports `node:crypto`), so `MotionWorkspace.tsx` spells the shape-kind
and selector enums out and a test asserts the option lists match.

---

## 5. Where the tests are

- `formats/test/textanim.test.ts` — the range selector: every shape, every
  edge, both unit modes, ease high/low, degenerate ranges.
- `engine/test/shapes.test.ts` — the rasterizer (corners, per-corner radii,
  stroke, star geometry, anti-aliasing, determinism, the size cap) and the
  RGBA PNG encoder.
- `engine/test/textlayout.test.ts` — font metrics, complex-script detection,
  every layout fallback, the animator evaluator, series compression and the
  expression compiler.
- `engine/test/effects.test.ts` — the shape filter graph, `buildTextLayerSteps`
  (including the baseline expression and `text_shaping=0`), and the
  `exportLane` table.
- `engine/test/ops.test.ts` — the three ops, their error codes, and that the
  ASS caption styles still work alongside them.
- `engine/test/render.test.ts` — pixel tests through the real renderer: a
  stroked rounded rectangle, a positioned/rotated/faded star, animated shape
  position, per-character selection, the shared baseline, Devanagari as one
  shaped run, and export of both an animated shape and per-character text.
- `mcp/test/ops-schema.test.ts` — the wire round trip for all three ops.
- `apps/desktop/test/motion-layers.test.tsx` — the Layers bar, the shape
  controls, and the animator / range-selector editor.
- `goldens/cases/04-kinetic-text.mjs` — kinetic type over a shape layer, four
  frames straddling the selector sweep.

## Missing glyphs are reported, not drawn

drawtext renders `.notdef` — a row of empty boxes — for any character the
font does not cover, and says nothing. For a product whose audience types
Devanagari, that is the worst kind of failure: the export succeeds and the
frame is wrong.

Every text layer's string is now checked against the font's `cmap` on export.
Uncovered characters produce an `ExportResult.warnings` entry naming them and
pointing at a font that would work (Noto Sans Devanagari, OFL, free). The
check runs per clip rather than inside the filter builders, because a title
with no animators never reaches `layoutText`.

This is separate from the complex-script fallback and both can fire at once:
one says "I cannot animate these characters individually", the other says "I
cannot draw them at all". Fixing the first does not fix the second.

**The fonts now ship.** `assets/fonts/` carries Noto Sans and Noto Sans
Devanagari (Regular and Bold, all OFL, ₹0 per the Doc 04 asset manifest) with
the licence text beside them, and `render/fonts.ts` picks the face that can
actually draw the string. `SANGAM_FONT_DIR` relocates the bundle for a
packaged app.

That fixed a second, larger bug on the way: the default font was the hard
path `/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf`, which does not
exist on Windows or macOS — so **no title rendered at all on the primary
target platform**. Resolution now happens at call time against the bundle,
with system faces as a dev-checkout fallback only.

**Mixed scripts in one text layer — fixed for a SPLIT layout, still a limit
for a plain one.** One `drawtext` call means one font, and no single Noto face
carries both Devanagari and Latin, so `नमस्ते doston` in a single draw renders
one script and boxes the other.

A per-character or per-cluster layout is one `drawtext` PER UNIT, so the
constraint stops applying there: `layoutText` takes a resolver and each unit
picks the face that can actually draw its own text (`LayoutUnit.font`). The
baseline still lines up because the `y` expression subtracts each draw's OWN
`ascent`. **Any text layer with an animator — which is every kinetic caption —
therefore renders mixed Hinglish whole**, and the `devanagari` golden case is
the frame that proves it.

That fix arrived with a real bug attached, found by rendering a Hindi title
and looking at it: `buildTextLayerSteps` read the font off the effect's params
while the layout had been measured against the SUBSTITUTED face, so every
animated Devanagari title drew a row of empty boxes. The resolved path is now
threaded through (`TextInstant.fontFile`) instead of re-derived.

What is still limited is a **plain title with no animator**: it is one shaped
`drawtext` by design, so a mixed string there resolves to the single face that
covers the most of it and the rest is warned about.
