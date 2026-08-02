# Sangam feature spec — the motion-graphics gap, and how Claude drives it

**Nothing in this document is built.** Everything here is a specification for
work not yet done. Where a feature partly exists, the entry says exactly what
exists and what does not. A spec that blurs that line is how a roadmap turns
into a lie, and this project has a rule about it.

The gap analysis this expands on: Sangam ships **14 effect types** (eight
Lumetri colour sections, Ultra Key, `transform`, `text.basic`, `text.animator`,
`shape.basic`, `audio.gain`), **43 edit ops**, **51 host commands** and **40 MCP
tools**. Doc 01 §4.10 promised "~60 GPU effects at 1.0 covering the top of every
AE category." None of those categories exist. That single gap is larger than
everything else on this list combined.

**Read Appendix A before adding anything to this document.** Parts 1–11 are an
After Effects parity spec; Part 12 covers the Premiere half — colour science,
editorial craft, media management and delivery — which is most of what a working
editor touches in a day. Appendix A is the inventory of what already ships, and
it exists because the first draft of Part 12 listed roughly fifteen shipping
capabilities as gaps: they were invisible to a careful reader because no
document named them. That is the same failure `describe_capabilities` (§10.2)
is designed to prevent, restated as a maintenance problem.

---

## How to read this

Every feature entry has the same four parts:

| Part | Answers |
|---|---|
| **What it is** | The concept, in one or two sentences |
| **What it does** | The problem it solves for a real editor |
| **How to use it** | The UI gesture — where it lives, what you click |
| **How Claude drives it** | The exact op or tool, and a sample call |

Status markers: **`[none]`** nothing exists · **`[partial]`** something exists,
named in the entry · **`[format]`** the data model supports it, the renderer
does not.

Three rules constrain every design choice below, and they are not negotiable:

1. **One command API.** Anything a tool can do, the UI must do through the
   same command, and the reverse. Two paths is how a feature passes its tests
   and is broken in the app.
2. **The tool budget.** Doc 02 warns that MCP hosts degrade past ~40–60 tools.
   We are at 40. See Part 0 — this is the single most important design
   constraint in the document.
3. **Report what you cannot do.** Anything the renderer approximates, drops or
   mocks says so in the result. Never silently.

---

# Part 0 — The MCP design constraint (read this first)

This document specifies roughly **110 new capabilities**. If each became an MCP
tool, Claude Desktop would list 150 tools and get measurably worse at all of
them. Tool lists are prompt context: past ~60 entries, selection accuracy
falls, and the failure looks like "the model is dumb" rather than "we shipped
too many tools."

So the extension model is deliberate. There are **three** places a new
capability can land, and only one of them adds a tool:

### Extension point 1 — a new **op** inside `apply_edits` (free)

`apply_edits` already takes an array of typed, validated, transactional ops
with client op-IDs. Adding `op: 'set_anchor'` costs **zero tools**. It is
schema-validated, it preflights, it batches with everything else, it undoes as
one unit, and the UI calls the identical op.

**Roughly 80% of this document lands here.** Of the ~110 capabilities below,
~35 are new ops.

### Extension point 2 — a new **effect type** (free)

An effect is `{ type: string, params: Record<string, number|string|boolean> }`.
Adding `blur.gaussian` requires **no new op and no new tool** — `add_effect`
and `set_effect_params` already exist, and because the animation model says
"anything animatable is an effect param," a new effect is keyframable the day
it lands. That is the best architectural decision in this codebase and it is
what makes a 45-effect library cheap.

The catch: Claude cannot *discover* effect types it has never seen. That is
what the one genuinely necessary new tool solves.

### Extension point 3 — a new **tool** (expensive, five of them)

A new tool is justified only when it is **a new kind of interaction**, not a
new noun:

| New tool | Why it cannot be an op |
|---|---|
| `describe_capabilities` | Discovery. Claude must know the 45 effect types, their params, ranges and defaults *before* it can write an op that uses them. |
| `track_motion` | Long-running GPU job with progress, like `transcribe`. Ops are transactional and fast; a 4-minute track is not. |
| `roto_object` | Same — a SAM 2 pass over 300 frames. |
| `edit_transcript` | A read-modify-write conversation over a *document*, not a timeline mutation. The diff is the input. |
| `generate_variants` | Fans one sequence into N sequences with per-ratio reframing; a job, not an edit. |

**Final surface: 45 tools.** Everything else is ops and effect types.

Four existing tools gain parameters instead of gaining siblings:

- `get_clip` gains `detail: 'animation'` → full keyframe read-back with
  evaluated values. (No `get_animation` tool.)
- `set_animation` gains `dryRun: true` → returns the resulting curve without
  committing. (No `evaluate_expression` tool.)
- `diff_frames` gains `batchId` → before/after for a whole agent batch.
  (No `get_render_diff` tool.)
- `apply_edits` gains `preflightOnly: true` → validate without writing.

---

# Part 1 — The layer model

The compositing foundation. Everything in Parts 2–6 assumes these exist.

## 1.1 Anchor point ~~`[none]`~~ **BUILT** — see Appendix A.6

**What it is.** The point on a layer that position, scale and rotation are
measured from — the pin the layer hangs on.

**What it does.** Today `transform` has `x, y, scale, rotation, opacity`, and
every scale and rotation happens about the layer's **centre**. That means you
cannot pivot a lower-third open from its left edge, swing a logo about a
corner, or scale a bar chart up from its base. In After Effects the anchor
point is the second property you touch after position; without it, a whole
class of motion is unbuildable and every workaround is a hand-computed
position animation that fights the scale animation.

**How to use it.** In the Motion workspace, `transform` gains **Anchor X** and
**Anchor Y**, in fractions of the layer (0,0 = top-left, 0.5,0.5 = centre —
the default, so every existing project is unchanged). In the viewer, the anchor
draws as a crosshair you can drag; holding a modifier drags the anchor *without*
moving the layer, which is the AE behaviour people rely on.

**How Claude drives it.** No new op — two new params on an existing effect:

```json
{ "op": "set_effect_params", "effect": "fx_1",
  "params": { "anchorX": 0, "anchorY": 0.5 } }
```

**Engineering note — and what was actually built.** The translation
arithmetic sketched here (`x' = x + (a - 0.5)·w·(1 - s)`) was NOT the
implementation. It needs the layer's post-fit pixel size, which depends on the
source aspect, the crop and the mask — three things that move independently, so
it would have been wrong on some footage and right on the rest.

The shipped version is geometric instead: pad the layer asymmetrically so the
anchor sits at the centre of the padded canvas, and ffmpeg's centre-based
`scale` and `rotate` become anchor-based for free. With the anchor at fraction
`a`, pad to `2·max(a, 1-a)` of the axis and place the input at
`max(a, 1-a) - a`; the anchor then lands at exactly half the new size, and the
overlay that centres the canvas is placing the anchor. Everything is a fraction
of `iw`/`ih`, so nothing needs to know the layer's size, and a centred anchor
gives a factor of 1 — the filter is skipped entirely, so **the default costs
nothing**. See `anchorPad()` in `engine/src/render/effects.ts`.

Building it also exposed that `transform.scale` had never worked at all
(`docs/engineering/rendering.md`), which had to be fixed first — anchoring a
no-op scale is meaningless.

## 1.2 Non-uniform scale ~~`[none]`~~ **BUILT** (skew is not) — see Appendix A.6

**What it is.** Separate horizontal and vertical scale, plus a shear.

**What it does.** `scale` is one number today, so there is no squash and
stretch, no "stretch this bar to 140% wide," no fake perspective. Squash and
stretch is the oldest principle in animation; a tool that cannot do it cannot
make motion feel alive.

**How to use it.** `transform` gains `scaleX`, `scaleY` (percent, default
inherit from `scale`) and `skewX`, `skewY` (degrees). A chain-link toggle in
the Motion workspace keeps them locked, which is the default so nobody trips
over it.

**How Claude drives it.** `set_effect_params` with the new params. A bounce:

```json
{ "op": "set_animation", "effect": "fx_1", "param": "scaleY",
  "keyframes": [
    { "t": {"num":0,"den":1},  "value": 100, "ease": "ease_out" },
    { "t": {"num":1,"den":10}, "value": 80,  "ease": "ease_in_out" },
    { "t": {"num":3,"den":10}, "value": 105, "ease": "ease_in" },
    { "t": {"num":1,"den":2},  "value": 100, "ease": "linear" } ] }
```

## 1.3 Parenting and null objects `[none]`

**What it is.** A layer can be the child of another layer, inheriting its
transform. A **null** is an invisible layer that exists only to be a parent.

**What it does.** Right now there is no hierarchy at all — `Clip` has no
`parent` field and `MediaKind` has no `null`. Moving ten layers together means
animating ten layers. Every rig in motion design — a character, an exploded
diagram, a camera move over a static scene — is a null with children.

**How to use it.** A **Parent** dropdown on each clip in the Motion workspace
listing every other clip in the sequence. Timeline shows a hierarchy indent.
**Layer → New → Null** creates a null at the playhead. Changing a parent keeps
the child visually still (AE's "jump-preserving" reparent), because the
alternative makes people afraid of the feature.

**How Claude drives it.** One new op plus one new clip kind:

```json
[ { "op": "add_null_clip", "track": "V3", "start": {"num":0,"den":1},
    "dur": {"num":5,"den":1}, "name": "Rig" },
  { "op": "set_clip_props", "clip": "clip_a", "parent": "clip_null" },
  { "op": "set_clip_props", "clip": "clip_b", "parent": "clip_null" } ]
```

**Engineering note.** Cycles must be refused at preflight, exactly as
`add_nested_clip` refuses nesting cycles today. Transform composition is a
matrix multiply up the chain; the renderer resolves it to one overlay
expression per layer, so the filter graph does not deepen.

## 1.4 Solid layers ~~`[none]`~~ **BUILT** (gradient follows the effect library) — see Appendix A.6

**What it is.** A layer that is a flat colour or a gradient, with no source
file.

**What it does.** `MediaKind` is `video | audio | image | adjustment | text |
shape | sequence`. There is no solid. In AE a solid is the base for every
background, colour wash, vignette, gradient ramp and effect-carrier — you
apply an effect to a solid the way you apply paint to a canvas. The current
workaround is `shape.basic` with a filled rectangle, which works but carries
shape-layer semantics you do not want and cannot be full-frame by definition.

**How to use it.** **Layer → New → Solid** (colour picker, defaults to comp
size) and **→ Gradient** (linear/radial, two or more stops, angle).

**How Claude drives it.**

```json
{ "op": "add_solid_clip", "track": "V1", "start": {"num":0,"den":1},
  "dur": {"num":10,"den":1}, "color": "#0E0F12" }
```

## 1.5 Track mattes ~~`[none]`~~ **BUILT** (chains are not) — see Appendix A.6

**What it is.** Using one layer's alpha or luminance to cut out the layer below
it.

**What it does.** This is the single most-used compositing technique in motion
graphics and there is **zero** code for it — not even a field. Text filled with
video, a reveal wipe driven by a shape, a logo cut from a gradient, a caption
that wipes on behind a moving mask: all track mattes. Masks (1.6) cut a layer
with a *shape*; a track matte cuts it with *another layer*, which means the cut
can itself be animated, textured, tracked or video.

**How to use it.** A **Track Matte** dropdown on each clip: `None`, `Alpha`,
`Alpha Inverted`, `Luma`, `Luma Inverted`, and a picker for which layer
supplies it (defaulting to the layer directly above, as in AE). The matte
layer's own visibility switches off automatically and the timeline marks it.

**How Claude drives it.**

```json
{ "op": "set_clip_props", "clip": "clip_video",
  "trackMatte": { "source": "clip_title", "mode": "alpha" } }
```

**Engineering note.** In ffmpeg this is `alphamerge` (alpha mattes) or
`maskedmerge` / a luma-to-alpha `lut` (luma mattes) before the overlay. The
matte layer must render to full frame first, like a blended layer does today.
The Rust compositor gets it nearly free — it is a per-pixel multiply on the
straight-RGBA path.

**As built.** `Clip.trackMatte { source, mode }` in the format; the four modes
in `TRACK_MATTE_MODES`; `set_clip_props { trackMatte }` (`null` removes it);
both the frame server and the export composing it the same way — the matte
clip rendered through its OWN effects, transform, mask and crop to full frame,
then `alphaextract` (alpha modes) or `format=gray` (luma modes), `negate` for
the inverted variants, then `alphamerge` before the layer composites. The
matte source stops compositing on its own, which is what makes the technique
work at all. A **Track Matte** control sits in the timeline toolbar beside
Crop, offering only layers that overlap the selection in time.

Refused with coded errors rather than half-rendered: a clip as its own matte
(`matte.self`), an unknown source (`matte.unknown_source`), a source in another
sequence (`matte.other_sequence`), and a **chain** — A matted by B where B is
itself matted (`matte.chained`), because the graph composes one matte pass.
A matte that does not span the layer it cuts is legal, renders, and the export
**warns by name** with both time ranges; it does not silently look right.

The golden case is `goldens/cases/14-track-matte.mjs`: a blurred luma matte and
its inverse, type filled with footage, and a star punched out of a layer.

## 1.6 Bezier masks — the pen tool `[partial]`

**What exists.** `MaskParams { shape: 'rect'|'ellipse', x, y, width, height,
feather?, inverted? }`, **one per clip**.

**What is missing.** Arbitrary paths, multiple masks per layer, mask modes,
per-vertex feather, mask expansion, animated mask shape.

**What it does.** One rectangle per layer covers "vignette this" and nothing
else. Isolating a person, a sky, a screen, a logo — anything with a real
outline — needs a path. Mask modes (Add, Subtract, Intersect, Difference) are
how you cut a donut or protect a face inside a blur.

**How to use it.** Pen tool (`G`) draws vertices in the viewer; click-drag
pulls a bezier handle. `Alt`-click toggles a vertex between corner and smooth.
Each mask gets a row in the Motion workspace with **Mode**, **Opacity**,
**Feather**, **Expansion**, and a stopwatch on **Path** so the shape itself is
keyframable.

**How Claude drives it.** The masks list replaces the single field:

```json
{ "op": "set_mask", "clip": "clip_1", "mask": "mask_1",
  "mode": "add", "feather": 12, "expansion": -2,
  "path": { "closed": true, "vertices": [
    { "x": 0.31, "y": 0.20, "inX": -0.04, "inY": 0, "outX": 0.04, "outY": 0 },
    { "x": 0.62, "y": 0.28, "inX": -0.03, "inY": -0.02, "outX": 0.03, "outY": 0.02 } ] } }
```

Vertices in **fractions of the frame**, like the current mask, so a mask
survives a resolution change — that rule already exists and is worth keeping.

**Honesty note.** ffmpeg has no path rasteriser. This must render through the
Skia path already in the stack for vector/text, or through the Rust compositor.
Until one of those lands, a bezier mask must **refuse** rather than approximate
to its bounding box.

## 1.7 Motion blur `[none]`

**What it is.** Sampling a layer at several sub-frame times within the shutter
interval and averaging them.

**What it does.** It is the difference between motion that looks expensive and
motion that looks like a PowerPoint transition. Fast moves strobe without it.
Nothing in the repo mentions it.

**How to use it.** A per-layer **Motion Blur** toggle plus a sequence-level
master switch (AE's model, and the right one — you want it off while working
and on for the render). Sequence settings gain **Shutter Angle** (default 180°)
and **Samples** (default 16).

**How Claude drives it.**

```json
[ { "op": "set_clip_props", "clip": "clip_1", "motionBlur": true },
  { "op": "set_sequence_props", "sequence": "Main",
    "motionBlur": { "enabled": true, "shutterAngle": 180, "samples": 16 } } ]
```

**Engineering note.** Cost is linear in samples — 16× the transform work for
that layer. This belongs on the Rust path; the ffmpeg lane should render it
with `tmix` over a temporally supersampled chain and **report the
approximation** rather than pretend parity.

## 1.8 Layer styles `[partial]` — Drop Shadow and Glow SHIP

**What it is.** Photoshop-style per-layer decorations: Drop Shadow, Inner
Shadow, Outer/Inner Glow, Stroke, Colour Overlay, Gradient Overlay, Bevel &
Emboss.

**What it does.** These do 80% of what people reach for when they say "make the
text pop."

**What SHIPS.** `stylize.drop_shadow` and `stylize.glow`, plus
`blur.soft_focus` — the three graph-shaped `.sgfx` effects (§3.1). They are
ordinary effects, so they are keyframable, they appear in
`describe_capabilities`, and no new op or tool was needed:

```json
{ "op": "add_effect", "clip": "clip_title", "type": "stylize.drop_shadow",
  "params": { "offsetX": 12, "offsetY": 12, "softness": 8, "opacity": 60 } }
```

The drop shadow declares `stage: 'post_geometry'`, which is a real addition to
the renderer rather than a manifest detail: it runs AFTER the fit, crop and
mask and before the transform, the way After Effects orders layer styles. At
ordinary clip stage it sees a full-frame opaque picture with no silhouette to
cast, and the rounded crop that WOULD give it one has not happened yet — so it
rendered nothing and the crop then threw the nothing away.

**What is still missing.** Inner Shadow and Inner Glow (they need the layer's
alpha inverted and then re-clipped to it — two merges, where a `.sgfx` branch
does one), Stroke, Colour/Gradient Overlay and Bevel & Emboss. The drop shadow
is BLACK: a coloured one needs a constant-colour source, and a branch copies
the stream it is applied to rather than introducing a second one.

**How to use it.** A **Layer Styles** section in the Motion workspace with
checkboxes, exactly like Photoshop, is still the UI to build; today they are
added like any other effect.

---

# Part 2 — Animation

## 2.1 The graph editor `[format]`

**What exists.** Six easings — `hold`, `linear`, `ease_in`, `ease_out`,
`ease_in_out`, and `bezier` *with author-supplied handles stored in the
document and solved correctly by `formats/src/animate.ts`*. The maths is done.

**What is missing.** Any way to author those handles. The Motion workspace
comment says it outright: *"'bezier' needs the graph editor (2.0)."*

**What it does.** The graph editor is where motion designers actually live.
Preset easings give you four flavours of the same feeling; a curve gives you
overshoot, anticipation, snap, settle, and the difference between a move that
reads as cheap and one that reads as designed.

**How to use it.** A toggle in the Motion workspace flips the keyframe lanes to
a **Value graph** (property value over time) or a **Speed graph** (rate of
change). Drag a keyframe's handles; `F9` applies Easy Ease; handles can be
broken with a modifier. Multiple properties overlay in one graph, normalised.

**How Claude drives it.** The op already exists — `set_animation` carries
`bezier` handles per keyframe. What Claude needs is to *read* the curve back
and to *test* one before committing:

```json
{ "op": "set_animation", "effect": "fx_1", "param": "scale",
  "dryRun": true,
  "keyframes": [
    { "t": {"num":0,"den":1}, "value": 0, "ease": "bezier",
      "bezier": { "outX": 0.16, "outY": 1.0, "inX": 0.3, "inY": 1.0 } },
    { "t": {"num":1,"den":2}, "value": 100, "ease": "linear" } ] }
```

`dryRun` returns the sampled curve (say 60 points) so Claude can check the
shape overshoots to 112% at 0.34s before writing it. That is the vision loop
applied to motion instead of pixels, and it costs one boolean.

## 2.2 Motion paths and spatial interpolation `[none]`

**What it is.** Treating position as a **path through space**, not two
independent scalar curves.

**What it does.** `x` and `y` are separate animations today. That means a layer
moving from corner to corner travels in a straight line and can never arc.
Every natural movement arcs. In AE the position keyframes draw a path in the
viewer with tangent handles you shape directly.

**How to use it.** Position keyframes draw a dotted path in the viewer with
dots for the temporal sampling — closely spaced dots mean slow, spread out
means fast, which is how you *see* the easing. Drag a tangent to bend the arc.
`Auto Bezier` / `Continuous Bezier` / `Hold` per vertex.

**How Claude drives it.** A paired animation gains a spatial mode:

```json
{ "op": "set_spatial_animation", "effect": "fx_1", "params": ["x","y"],
  "interpolation": "bezier",
  "keyframes": [
    { "t": {"num":0,"den":1}, "x": -400, "y": 0,
      "outTangentX": 120, "outTangentY": -200 },
    { "t": {"num":1,"den":1}, "x": 0, "y": 0,
      "inTangentX": -120, "inTangentY": -200 } ] }
```

**Engineering note.** This is one op that writes two animations plus a shared
spatial record. Keeping the two scalar animations as the storage means the
whole existing evaluator, export lane and read-back keep working; the spatial
record only changes how values *between* keyframes are computed.

## 2.3 Time remapping `[partial]`

**What exists.** `ramp_speed` — a per-clip speed multiplier with ramps.

**What is missing.** Time as a **keyframable property**: freeze frames,
ping-pong, hold-and-run, reverse a section in place, retime to a music beat.

**What it does.** A speed ramp answers "play this 2× slower." Time remapping
answers "hold on frame 40 for a beat, then run at 3× to frame 200, then reverse
back to 120" — which is most rhythmic editing.

**How to use it.** Right-click a clip → **Enable Time Remapping**. A `timeRemap`
row appears in the keyframe lanes whose *value* is a source time. Freeze frame
is two keyframes with the same value.

**How Claude drives it.** Because time remap is a property, it uses the
existing animation op against a reserved param:

```json
[ { "op": "set_clip_props", "clip": "clip_1", "timeRemap": true },
  { "op": "set_animation", "clip": "clip_1", "param": "timeRemap",
    "keyframes": [
      { "t": {"num":0,"den":1}, "value": 0,   "ease": "linear" },
      { "t": {"num":2,"den":1}, "value": 1.5, "ease": "hold" },
      { "t": {"num":3,"den":1}, "value": 1.5, "ease": "ease_in_out" },
      { "t": {"num":4,"den":1}, "value": 8.0, "ease": "linear" } ] } ]
```

## 2.4 Expressions `[none]`

**What it is.** A small JavaScript expression bound to a property, evaluated
per frame.

**What it does.** `wiggle(3, 20)` is handheld camera in one line.
`loopOut('pingpong')` is an infinite cycle. `thisComp.layer("Null").transform.rotation
* 2` is a gear train. Doc 01 puts this at 2.0 and that is defensible — but it
is also the feature that makes templates *parametric*, so it deserves to be
earlier than it looks.

**How to use it.** `Alt`-click a stopwatch to open an expression field. A
pick-whip drags to another property to link them. Errors show inline and the
property falls back to its keyframed value rather than going to zero — a
broken expression must never silently blank a layer.

**How Claude drives it.** This is where Sangam beats After Effects, because
writing expressions is *exactly* what an LLM is good at:

```json
{ "op": "set_expression", "effect": "fx_1", "param": "rotation",
  "expression": "wiggle(2, 15) + time * 30", "dryRun": true }
```

`dryRun` returns the sampled result and any error, so Claude checks its own
expression before committing — the same discipline as looking at a frame.

**Security note.** Expressions are user-authored code in the render loop. They
run in a sandboxed interpreter with no `require`, no network, no filesystem, a
step budget and a wall-clock cap — the same posture as `run_script`, which is
already permission-gated per project.

## 2.5 Keyframe utilities `[none]`

Small, unglamorous, used constantly:

| Utility | What it does | Op |
|---|---|---|
| **Roving keyframes** | Keeps velocity constant across a path, letting middle keys float in time | `set_keyframe_props { roving: true }` |
| **Copy/paste keyframes** | Between properties and clips | `copy_animation { from, to, offset }` |
| **Time-offset a whole animation** | Slide every key by N frames | `offset_animation { by }` |
| **Sequence layers** | Stagger N layers by a fixed delay — the basis of every list build-on | `sequence_clips { clips, stagger, overlap }` |
| **Snap keyframes to beats** | We already have `detect_beats`; nothing consumes it for animation | `snap_animation_to_markers { kind: 'beat' }` |

---

# Part 3 — The effect library

## 3.1 The `.sgfx` format ~~`[none]`~~ **BUILT** — see Appendix A.6

> Manifests load from a FOLDER (`SANGAM_SGFX_DIR`, or `<userData>/effects`) as
> well as from this bundle — `examples/effects/` is a working pack and the
> author's guide. The
> implementation is an **ffmpeg filter chain** with the `shader` field reserved
> for the wgpu program. That ordering is deliberate: effects became data on the
> lane that actually renders, and the shader half arrives without the format
> changing.
>
> A user manifest may not redefine a built-in id, anything loaded from disk
> carries a `source` in `describe_capabilities`, and an export made where that
> folder is not **warns by name** rather than silently dropping the effect.
>
> A step is either LINEAR (`filter`) or a GRAPH (`branch` + `merge`): the graph
> form splits the layer, runs the branch on a copy, and recombines with
> `blend` (one of an enumerated mode list, with an opacity template) or
> `overlay` (with the branch optionally UNDERNEATH, which is what a drop shadow
> is). Branch labels are scoped by clip, because two clips carrying the same
> effect id land in one `filter_complex`. A manifest may also declare
> `stage: 'post_geometry'` to run after the fit, crop and mask — where After
> Effects puts layer styles.
>
> The design constraint worth knowing: a manifest becomes a filtergraph string,
> so interpolation is **not** templating. Values are rendered by their declared
> TYPE (numbers clamped and fixed-precision, colours matched against
> `^0x[0-9a-f]{6}$`, choices checked against the literal list), free-text params
> are refused at load time, and a conservative allow-list backstops the
> formatters. Guards are structured (`{param, gt}`) rather than expressions,
> because an expression language is another parser to get wrong.

**What exists.** The *name*. `engine/src/render/transitions.ts` says: *"the
`.sgfx` WGSL programs replace this table when the GPU path lands."* The ~19
transitions are ffmpeg `xfade` preset names.

**What it is.** A data-driven effect: one JSON manifest (id, name, category,
params with type/range/default/animatable) plus one WGSL shader. Drop a
`.sgfx` in a folder and it appears in the app, in `describe_capabilities`, and
in Claude's vocabulary — with no code change.

**Why it matters more than the effects themselves.** Doc 01 §7 puts the plugin
ecosystem here: `.sgfx` instead of the AE SDK. Every effect below should ship
*as a `.sgfx`*, which means the 45th effect costs the same as the 5th, and a
user or an agent can write one.

```jsonc
// blur.gaussian.sgfx  (manifest half)
{ "id": "blur.gaussian", "name": "Gaussian Blur", "category": "blur",
  "params": [
    { "id": "radius", "type": "number", "min": 0, "max": 200, "default": 8,
      "unit": "px", "animatable": true },
    { "id": "repeatEdge", "type": "boolean", "default": true } ],
  "shader": "blur.gaussian.wgsl" }
```

## 3.2 The catalogue — 45 effects

Sized to cover the top of every AE category, not to hit a number. Each is a
`.sgfx`; each is keyframable for free; none needs a new tool or op.

**Fourteen of these are now built** — `blur.gaussian`, `blur.box`,
`blur.motion_smear`, `sharpen.unsharp`, `stylize.mosaic`, `stylize.find_edges`,
`stylize.chroma_shift`, `stylize.threshold`, `distort.lens`,
`distort.corner_pin`, `distort.flip`, `noise.add`, `noise.remove`,
`channel.invert`, `channel.mixer`. None needed a new op, a new tool, or a line
of renderer code.

**What a linear chain cannot do**, and is therefore NOT built: glow, drop
shadow, outer stroke, compound blur, displacement map. Every one needs the layer
split, one copy processed and the two recombined — a graph, not a chain. They
need a graph-shaped `.sgfx` step type or the wgpu compositor, and glow in
particular is the most-requested effect in kinetic type, so it is worth doing
properly rather than faking with a blur.

### Blur & Sharpen (6)
`blur.gaussian` · `blur.box` · `blur.directional` (angle + length — the fake
motion blur you use on stills) · `blur.radial` (zoom or spin, about a point) ·
`blur.camera_lens` (real bokeh with iris shape) · `sharpen.unsharp`

### Stylize (8)
`stylize.glow` (the single most-requested effect in kinetic type) ·
`stylize.drop_shadow` · `stylize.stroke` · `stylize.find_edges` ·
`stylize.mosaic` · `stylize.posterize` · `stylize.roughen_edges` ·
`stylize.cc_light_sweep` (the shine that crosses a logo)

### Distort (8)
`distort.transform` (a second transform *after* effects — AE's crucial
ordering escape hatch) · `distort.corner_pin` (the receiver for tracking data)
· `distort.mesh_warp` · `distort.bulge` · `distort.ripple` · `distort.turbulent`
· `distort.optics_compensation` (lens distortion add/remove) ·
`distort.displacement_map`

### Generate (7)
`generate.fill` · `generate.gradient_ramp` (linear/radial) · `generate.4color`
· `generate.stroke_path` (draws along a mask path — the "handwriting" effect) ·
`generate.beam` · `generate.checkerboard` · `generate.audio_spectrum`
(waveform bars driven by a real audio track — a podcast-clip staple Premiere
makes painful)

### Noise & Grain (4)
`noise.add` · `noise.fractal` (AE's Fractal Noise — the workhorse behind smoke,
fire, energy and every organic texture) · `grain.add` · `grain.remove`

### Time (4)
`time.echo` · `time.posterize_time` (the "animate on 2s" look) ·
`time.difference` · `time.pixel_motion_blur` (optical-flow blur from real
motion — reuses the RIFE flow field we already compute)

### Transition-as-effect (4)
`trans.linear_wipe` · `trans.radial_wipe` · `trans.card_wipe` ·
`trans.block_dissolve` — keyframable wipes *inside* a layer, which is different
from a clip-boundary transition and is how reveals are built.

### Channel & Utility (4)
`channel.set_matte` · `channel.shift_channels` · `channel.invert` ·
`util.levels` (per-channel, distinct from the Lumetri sections)

**How Claude drives all 45.** Discover, then apply:

```json
// 1. discover  →  describe_capabilities { section: "effects", category: "blur" }
// 2. apply
{ "op": "add_effect", "clip": "clip_1", "type": "blur.gaussian",
  "params": { "radius": 0 } }
// 3. animate — free, because every effect param is animatable
{ "op": "set_animation", "effect": "fx_new", "param": "radius",
  "keyframes": [ { "t": {"num":0,"den":1},  "value": 40, "ease": "ease_out" },
                 { "t": {"num":1,"den":2}, "value": 0,  "ease": "linear" } ] }
```

---

# Part 4 — Shapes and text

## 4.1 Bezier shape paths `[partial]`

**What exists.** `shape.basic` — rectangle, ellipse, polygon, star, with
per-corner radii.

**What is missing.** Arbitrary paths. Same pen tool as 1.6, same path model —
build it once, use it for masks and shapes.

## 4.2 Trim paths `[none]`

**What it is.** Animating `start`, `end` and `offset` along a path so a stroke
draws on and off.

**What it does.** This alone is half of motion-design line work: drawing-on
underlines, animated icons, circular progress, route maps, signature reveals.
It is the highest value-per-line-of-code item in this entire document.

**How to use it.** Add **Trim Paths** to a shape; animate `end` 0→100%.

**How Claude drives it.**

```json
[ { "op": "add_effect", "clip": "clip_shape", "type": "shape.trim_path",
    "params": { "start": 0, "end": 0, "offset": 0, "trimMultiple": false } },
  { "op": "set_animation", "effect": "fx_trim", "param": "end",
    "keyframes": [ { "t": {"num":0,"den":1}, "value": 0,   "ease": "ease_in_out" },
                   { "t": {"num":4,"den":5}, "value": 100, "ease": "linear" } ] } ]
```

## 4.3 Repeater `[none]`

**What it is.** Duplicates a shape N times with a compounding transform.

**What it does.** Grids, radial bursts, loading spinners, equaliser bars,
dotted arcs, tunnel effects — all one shape plus a repeater. With an
expression on the offset it becomes a wave.

**How Claude drives it.**

```json
{ "op": "add_effect", "clip": "clip_shape", "type": "shape.repeater",
  "params": { "copies": 12, "offset": 0, "anchorX": 0.5, "anchorY": 0.5,
              "positionX": 0, "positionY": -180, "rotation": 30,
              "scale": 100, "startOpacity": 100, "endOpacity": 20 } }
```

## 4.4 Gradients, dashes, merge paths `[none]`

`shape.gradient_fill` / `shape.gradient_stroke` (linear + radial, N stops,
animatable), `shape.dash` (dash, gap, offset — animate the offset for marching
ants), `shape.merge_paths` (union / subtract / intersect / exclude),
`shape.wiggle_path` (organic edges), `shape.round_corners` (already partly
there), `shape.pucker_bloat`, `shape.zig_zag`, `shape.offset_path`.

## 4.5 Text depth `[partial]`

**What exists.** `text.animator` with range selectors — genuinely good, and
documented honestly in `docs/engineering/motion.md`.

**What is missing, in priority order:**

| Gap | Effect on the user |
|---|---|
| **Per-character rotation is stored but never drawn** | `drawtext` cannot rotate one glyph. Fix requires the Skia or Rust text path. This is already filed as known-wrong. |
| ~~**Complex scripts fall back to whole-line animation**~~ **DONE for Indic** | Devanagari now animates per AKSHARA — `clusterize()` splits at orthographic-syllable boundaries and each cluster is shaped in its own draw, so matras reorder and conjuncts form inside the unit. A mixed Hinglish line animates at one granularity throughout, and each unit picks the font that can draw it, so Latin + Devanagari in one animated line renders whole. Bounded to the nine Indic blocks; Arabic still cannot be split (joining is not a cluster property), and a conjunct's WIDTH is the sum of its parts until a real shaper replaces the font-table reader — reported, not hidden. |
| **Wiggly selector** | AE's second selector type — randomised per character. Half of "energetic" type. |
| **Expression selector** | Needs 2.4 |
| **Multiple selectors per animator** | Compound selections (e.g. wiggle *within* a range) |
| **Text on a path** | Titles that follow a curve |
| **Paragraph text box** | Auto-wrap in a box, with justification |
| **Per-character gradient / stroke / shadow** | Currently one fill colour |

---

# Part 5 — Tracking, roto and keying

Doc 01 §4.6 and §4.10 promise point tracking, corner pin and SAM 2 object
tracking **at 1.0**. The `ai-worker/src/sangam_ai/backends/` directory holds
`faster_whisper`, `kokoro_tts`, `librosa_beats`, `mediapipe_reframe`,
`pyscenedetect_clips`, `realesrgan`, `rembg_bg`, `rife`, and `mock`. **There is
no tracker and no SAM 2.** This is the largest promise-to-code gap in the
project after the effect library.

## 5.1 Point tracking and corner pin `[none]`

**What it is.** Following a feature across frames and producing a keyframe
track; corner pin uses four of them to paste a layer onto a moving surface.

**What it does.** Sticking a label to a moving object, replacing a phone
screen, censoring a moving face, attaching a callout to a walking person.

**How to use it.** Select a clip, open **Track**, drag the tracker box onto a
feature, hit Analyse. When it finishes you pick a target layer and press
**Apply** — which writes real keyframes onto that layer's `transform`, editable
afterwards like anything else. That last part is the product principle: AI
output is normal timeline objects, never baked.

**How Claude drives it** — one of the five new tools, job-shaped:

```json
{ "tool": "track_motion",
  "args": { "clip": "clip_1", "mode": "point",
            "region": { "x": 0.42, "y": 0.31, "w": 0.08, "h": 0.08 },
            "range": { "start": {"num":0,"den":1}, "end": {"num":4,"den":1} } } }
// → { jobId, status } … then
{ "tool": "get_job_status", "args": { "jobId": "job_7" } }
// → { track: "trk_1", frames: 120, confidence: 0.94, lostAt: null }
```

then applied with an op:

```json
{ "op": "apply_track", "track": "trk_1", "clip": "clip_label",
  "target": "position", "offset": { "x": 0, "y": -60 } }
```

**Honesty requirement.** The result must carry per-frame confidence and the
first frame where the track was lost. A tracker that silently drifts is worse
than one that admits it stopped.

## 5.2 Planar tracking `[none]`

Mocha-class: track a *surface*, not a point. Survives rotation, perspective and
partial occlusion. Feeds `distort.corner_pin`. `mode: "planar"` on the same
tool.

## 5.3 Object tracking and roto (SAM 2) `[partial]`

**What exists.** `remove_background` via rembg/BiRefNet — a whole-frame matte,
no user guidance, no object selection.

**What it does.** SAM 2 (Apache-2.0, already chosen in Doc 02's model map) lets
you click an object in one frame and get a tracked matte for the whole shot.
That is Roto Brush, and it is the difference between "remove the background"
and "isolate *that* person."

**How Claude drives it:**

```json
{ "tool": "roto_object",
  "args": { "clip": "clip_1",
            "prompts": [ { "t": {"num":0,"den":1}, "x": 0.5, "y": 0.4, "label": "include" },
                         { "t": {"num":0,"den":1}, "x": 0.1, "y": 0.9, "label": "exclude" } ],
            "range": { "start": {"num":0,"den":1}, "end": {"num":6,"den":1} },
            "output": "mask" } }
```

Output as `mask` (an animated mask on the clip, editable) or `matte` (a new
media item usable as a track matte). Both are real objects afterwards.

## 5.4 Mask tracking `[none]`

Take an existing hand-drawn mask and follow it through the shot. The bridge
between 1.6 and 5.1, and the thing that makes hand roto survivable.

---

# Part 6 — 3D and particles

Doc 01 puts both at 2.0. Specified here so the data model does not have to
change later — the `.sangam` format rules say the document format is final from
day one, so the *fields* should be reserved even if nothing reads them.

## 6.1 3D layers, cameras, lights `[none]`

Per-layer `z`, `rotationX/Y/Z`, `orientation`; a camera layer with focal length,
depth of field, focus distance; parallel/spot/point/ambient lights with
shadows; material options per layer. AE's "classic 3D," not the 2024 advanced
renderer — Doc 01 §7 explicitly declines PBR and model import, and that remains
the right call.

Ops would be `add_camera_clip`, `add_light_clip`, and additional `transform`
params. **No new tools.**

## 6.2 Particles `[none]`

A `generate.particles` emitter: rate, lifetime, velocity, gravity, turbulence,
size/colour/opacity over life, and a layer-as-particle option. One effect, no
new op, no new tool — which is the payoff of the `.sgfx` design.

---

# Part 7 — Audio

Currently: **one** `audio.gain` effect, plus ducking and crossfades. Voice
enhancement exists only as an AI job that renders out new media.

| Missing | What it does | How it lands |
|---|---|---|
| ~~`audio.eq`~~ **DONE** | High-pass + low shelf + mid bell (frequency and Q) + high shelf. Three bands rather than five, which is what a dialogue EQ actually is | effect |
| ~~`audio.compressor`~~ **DONE** | Threshold (in dB — `acompressor` wants a linear amplitude and the renderer converts), ratio, attack, release, makeup, knee | effect |
| ~~`audio.limiter`~~ **DONE** | Ceiling in dB, attack, release. Put it on a bus or the master, not on every clip | effect |
| `audio.denoise` | Real-time hiss/hum removal on the timeline, not a render-out | effect |
| `audio.reverb` | Convolution, with a small free IR set | effect |
| ~~`audio.pan`~~ **DONE**, but NOT keyframable | Constant-power stereo placement. `pan` reads its matrix once at graph build, so an animated value is baked at the clip midpoint and reported — only `audio.gain` rides the export per frame | effect |
| ~~**Track-level effects**~~ **DONE** | `set_track_props { fx }`, applied after a track's clips are summed and before its fader. A non-audio effect there is named in the export warnings rather than dropped |
| **Loudness meters** | Live LUFS/true-peak while playing; `libebur128` is already in the stack | UI + `get_loudness` |
| **Audio waveform in the viewer** | Scrub-accurate, for frame-precise sync | UI |

---

# Part 8 — Preview and performance

**The known problem.** `renderPreview` renders the whole sequence per chunk —
O(sequence length). Documented as known-wrong; the Rust frame service is the
fix.

**Why it belongs in a feature document.** Motion graphics is not an edit-then-
review workflow, it is a scrub-and-tweak workflow. A designer touches a curve
and needs to *see* it within a beat. Everything in Parts 1–6 is unusable
without this, and no amount of feature work substitutes for it.

What is needed:

1. **A frame cache keyed by content hash**, so an unchanged layer is not
   re-rendered. The `.sangam` rules already put derived data in `cache/` keyed
   by content hash — the mechanism exists, the frame server does not use it.
2. **RAM preview** — render a range once at reduced resolution, play it back at
   full rate, invalidate per-layer on edit.
3. **Effect LOD on proxies** — a blur at proxy resolution is a cheaper blur, not
   a skipped one.
4. **Background pre-render of the region around the playhead.**
5. **A visible cache bar** under the timeline, green where cached — so the user
   knows *why* playback stuttered.

---

# Part 9 — Next-generation features

Parity gets us to 2015. These are the reasons to choose Sangam over After
Effects, and every one of them is only possible *because* an agent drives the
same command API the UI does.

## 9.1 Transcript-driven editing

**What it is.** The transcript is an editable document; deleting a sentence
deletes the video.

**Why it belongs here first.** We already produce word-level timestamps for the
Hinglish wedge. The data is sitting there. Descript built a company on this and
we have the hard part done.

**How Claude drives it** — new tool, because it is a read-modify-write over a
document rather than a timeline mutation:

```json
{ "tool": "edit_transcript", "args": { "sequence": "Main" } }
// → { revision: 7, blocks: [ { id, clip, start, dur, speaker, text, filler } ] }
{ "tool": "edit_transcript",
  "args": { "revision": 7,
            "delete": ["blk_12", "blk_13"],
            "reorder": [["blk_20","blk_18"]] } }
// → { ops: [...], preview: "12 cuts, 00:04:31 → 00:03:58" }
```

It returns the **ops it would apply**, so the ask-first approval mode shows a
real diff before anything changes.

## 9.2 Reference-driven style match

Drop in a reference clip; Sangam extracts grade, caption style, cut rhythm and
typical shot length, and offers each as a separate, editable change. `match_color`
already does one sixth of this.

```json
{ "op": "match_style", "reference": "med_ref", "apply": ["grade","captions","pacing"] }
```

## 9.3 Beat-locked animation

`detect_beats` exists and **nothing consumes it for animation**. Snapping
keyframes, cuts and caption pops to beat markers is one op (2.5) and it makes
every music edit feel professional for free.

## 9.4 Variant sets

One timeline, N deliverables. Auto-reframe exists per clip; the *set* concept
does not.

```json
{ "tool": "generate_variants",
  "args": { "sequence": "Main",
            "variants": [ { "name": "Reel", "width": 1080, "height": 1920 },
                          { "name": "Feed", "width": 1080, "height": 1080 } ],
            "reframe": "speaker", "captions": "reflow" } }
```

Each variant is a real sequence, editable, and **linked** — a change to the
master offers to propagate.

## 9.5 Self-verifying agent batches

Every `apply_edits` with `verify: true` already returns a frame. Extend it: an
agent batch records a before/after contact sheet automatically, and
`diff_frames { batchId }` shows what actually changed on screen versus what was
claimed. This is the vision loop turned into a **regression test for the
agent's own work**, and no other editor can do it.

## 9.6 Semantic media search

CLIP-embed every imported clip. `list_media { query: "wide shot, two people,
outdoors, golden hour" }` returns ranked results. For a creator with 200 clips
this replaces ten minutes of scrubbing per edit.

## 9.7 Live template instances

`.sgt` templates exist. Make instances *live*: editing the master updates every
instance, with per-instance overrides preserved. This is AE's Essential
Graphics, except two-way and scriptable — a studio's whole lower-third system
in one file.

## 9.8 Talking-head dub sync

For the Hinglish wedge specifically: given a translated script and TTS
(`tts_voiceover` exists), retime the *cut* so the dub lands naturally — and
report where it could not, rather than stretching audio until it sounds wrong.

## 9.9 Explainable render

A `why_frame` mode: for a given pixel and time, report which layers, effects and
keyframes contributed. Debugging a composite is the single most frustrating
thing in AE, and an engine that can answer this makes an agent genuinely useful
at fixing looks it did not create.

## 9.10 Content-aware fill

**Flagged, not recommended yet.** The good open models — ProPainter, E2FGVI —
are research/non-commercial licences and would fail the Doc 02 §7 screen. Doc
01 already puts this out of scope for v1. Revisit only when a permissive model
exists; do not ship a GPL/NC model to get a demo.

---

# Part 10 — The complete MCP toolset

## 10.1 What exists today — 40 tools

| Group | Tools |
|---|---|
| **State** (6) | `get_project_summary` `get_timeline` `get_clip` `list_media` `get_selection` `get_history` |
| **Vision** (5) | `get_frame` `get_contact_sheet` `diff_frames` `get_clip_thumbnails` `get_waveform_image` · plus `get_scope` |
| **Project** (3) | `create_project` `open_project` `check_health` |
| **Media** (3) | `import_media` `import_media_from_url` `match_color` |
| **Edit** (5) | `apply_edits` `add_captions` `set_caption_style` `import_captions` `export_otio` |
| **AI jobs** (9) | `transcribe` `enhance_media` `enhance_voice` `find_viral_clips` `auto_reframe` `remove_background` `detect_beats` `find_filler_words` `tts_voiceover` |
| **Jobs/Render** (3) | `get_job_status` `render_preview` `start_export` |
| **Safety** (4) | `snapshot_project` `restore_snapshot` `list_snapshots` `undo` |
| **Escape** (1) | `run_script` |

## 10.2 The five new tools — 45 total

### `describe_capabilities` — **BUILT**
**The most important tool in this document.** Without it, Claude cannot use 45
effects it has never seen.

```jsonc
{ "section": "effects" | "transitions" | "blend_modes" | "caption_styles"
           | "fonts" | "models" | "shapes" | "all",
  "category": "blur",        // optional filter
  "detail": "summary" | "full" }
```

Returns, per effect: id, name, category, one-line purpose, every param with
type / range / default / unit / animatable / **export-lane** (`sendcmd` |
`expression` | `baked` — the honest answer about whether animating it survives
export), GPU or CPU, and a rough cost. `detail: 'summary'` keeps a 45-effect
list around 800 tokens; `full` is per-category.

It also answers *what this machine can actually do*: which models are
installed, whether CUDA is present, which fonts carry Devanagari. That is the
mock-announces-itself rule turned into a tool.

### `track_motion`
Point, planar or object tracking → a track id. Job-shaped with progress.
Returns per-frame confidence and the frame where tracking was lost.

### `roto_object`
SAM 2 click-prompt roto → an editable mask or a matte media item.

### `edit_transcript`
Read the transcript, send back a diff, get the ops that would apply it. §9.1.

### `generate_variants`
One sequence → N linked, reframed, caption-reflowed sequences. §9.4.

## 10.3 The new ops — ~35, all inside `apply_edits`

| Area | Ops |
|---|---|
| **Layer model** | `add_null_clip` `add_solid_clip` `add_gradient_clip` `add_camera_clip` `add_light_clip` |
| **Layer props** (via `set_clip_props`) | `parent` `trackMatte` `motionBlur` `timeRemap` `zIndex3d` |
| **Masks** | `add_mask` `set_mask` `remove_mask` `set_mask_mode` `track_mask` |
| **Animation** | `set_spatial_animation` `set_expression` `set_keyframe_props` `copy_animation` `offset_animation` `sequence_clips` `snap_animation_to_markers` |
| **Tracking** | `apply_track` `remove_track` |
| **Style** | `match_style` |
| **Sequence** | `set_sequence_props { motionBlur, workArea }` |
| **Everything else** | **No new op.** 45 effects, 8 layer styles, particles, audio processors and shape operators are all `add_effect` + `set_effect_params`. |

## 10.4 Extended existing tools

| Tool | New parameter | Why |
|---|---|---|
| `get_clip` | `detail: 'animation'` | Full keyframe read-back with evaluated values — needed for the graph editor |
| `apply_edits` | `preflightOnly: true` | Validate a batch without writing it |
| `diff_frames` | `batchId` | Before/after for a whole agent batch (§9.5) |
| `list_media` | `query` | Semantic search (§9.6) |
| `render_preview` | `cacheOnly` | Warm the cache without returning frames |

Plus `dryRun` on `set_animation` and `set_expression` — those are op fields, not
tool params.

## 10.5 Worked examples

**"Logo ko left corner se spin karke laao, motion blur ke saath"**

```json
{ "tool": "apply_edits", "args": { "ops": [
  { "op": "set_effect_params", "effect": "fx_logo",
    "params": { "anchorX": 0, "anchorY": 1 } },
  { "op": "set_clip_props", "clip": "clip_logo", "motionBlur": true },
  { "op": "set_animation", "effect": "fx_logo", "param": "rotation",
    "keyframes": [
      { "t": {"num":0,"den":1}, "value": -180, "ease": "bezier",
        "bezier": { "outX": 0.16, "outY": 1, "inX": 0.3, "inY": 1 } },
      { "t": {"num":3,"den":5}, "value": 0, "ease": "linear" } ] } ],
  "verify": true } }
```

One batch, one undo, one returned frame to check the result.

**"Is line ko draw-on karo, beat pe"**

```json
{ "tool": "apply_edits", "args": { "ops": [
  { "op": "add_effect", "clip": "clip_line", "type": "shape.trim_path",
    "params": { "start": 0, "end": 0 }, "opId": "trim" },
  { "op": "set_animation", "effect": "$trim", "param": "end",
    "keyframes": [ { "t": {"num":0,"den":1}, "value": 0, "ease": "ease_in_out" },
                   { "t": {"num":1,"den":1}, "value": 100, "ease": "linear" } ] },
  { "op": "snap_animation_to_markers", "effect": "$trim", "param": "end",
    "kind": "beat", "tolerance": {"num":1,"den":10} } ] } }
```

Note `opId` + `$trim`: an op referring to an object an earlier op in the same
batch created. That already exists for client op-IDs and needs extending to
back-references — worth calling out, because without it every creation needs a
round trip.

**"Us aadmi ko background se alag karo aur uske peeche text daalo"**

```json
// 1
{ "tool": "roto_object", "args": { "clip": "clip_1",
    "prompts": [ { "t": {"num":2,"den":1}, "x": 0.48, "y": 0.45, "label": "include" } ],
    "output": "matte" } }
// 2 — after the job: text UNDER the person, using the matte
{ "tool": "apply_edits", "args": { "ops": [
  { "op": "add_text_clip", "track": "V2", "text": "SANGAM",
    "start": {"num":0,"den":1}, "dur": {"num":6,"den":1} },
  { "op": "add_clip", "track": "V3", "media": "med_matte",
    "start": {"num":0,"den":1}, "dur": {"num":6,"den":1} },
  { "op": "set_clip_props", "clip": "clip_v3",
    "trackMatte": { "source": "med_matte", "mode": "alpha" } } ] } }
```

---

# Part 11 — Suggested order

Ordered by **unblocking power per unit of work**, not by glamour.

| Wave | Contents | Why here |
|---|---|---|
| **A · Foundation** | **Colour management (§12.1)** · anchor point · non-uniform scale · solids · `describe_capabilities` · frame cache | Everything else stands on these. Anchor point is arithmetic in an expression that already exists. Colour management joined this wave after §12 — it is a FORMAT decision, and the only item in either document that cannot be retrofitted. |
| **B · The library** | `.sgfx` format · first 15 effects (blur ×3, glow, drop shadow, stroke, gradient ramp, fill, levels, corner pin, directional blur, mosaic, noise, echo, linear wipe) | Closes the largest gap. After `.sgfx` lands, effects 16–45 are content, not engineering. |
| **C · Compositing** | Track mattes · bezier masks (pen tool) · layer styles · mask modes | Track mattes unlock more real work than any other single item. Needs the Skia/Rust path for paths. |
| **D · Motion craft** | Graph editor · motion paths · trim paths · repeater · gradients · keyframe utilities | The bezier maths is already written and correct; this is mostly UI. |
| **E · Performance** | RAM preview · per-layer invalidation · cache bar · effect LOD | Must land before D is enjoyable. Consider moving it earlier if scrubbing hurts. |
| **F · Intelligence** | Tracking · SAM 2 roto · mask tracking · transcript editing · beat-locked animation | Closes the 1.0 promises in Doc 01 §4.6/§4.10 and delivers §9.1/§9.3. |
| **G · Depth** | Expressions · time remapping · audio processors · variant sets | Expressions are the multiplier — an LLM writing expressions is a genuinely new capability. |
| **H · 2.0** | 3D · particles · live templates · semantic search · explainable render | |

Two waves gained members after §12 was written. **A** gained colour management.
**B** gained warp stabilisation, which does not belong to the effect library at
all but has nowhere better to sit and should not wait for wave F: the target
user shoots handheld on a phone, and nothing in this project stabilises
anything.

**Reserve the format fields now.** The `.sangam` rules say the document format
is final from day one and only the machinery underneath changes. These should
be added to the schema as optional fields in the next format revision — even
where nothing reads them — so a project made today opens in the version that
implements them:

- **Layer model:** `parent`, `trackMatte`, `motionBlur`, `masks[]`,
  `anchorX/Y`, `z`, `rotationX/Y/Z`
- **Colour (§12.1):** sequence `bitDepth`, `workingSpace`, `outputSpace`,
  `linearBlending`; media `inputSpace`, `alphaMode`
- **Media:** `pixelAspectRatio`, `sourceTimecode`, `vfrConformed`
- **Audio:** clip `gain` separate from track `volume`, `busId`

Colour is the largest field-reservation debt in the document and the one that
invalidates existing projects if it lands late.

---

# Part 12 — The Premiere half, and what survived a second pass

Parts 1–11 are an **After Effects parity document with almost no Premiere in
it**. They specify compositing and motion carefully and are nearly silent on
editorial craft, colour science, media management, delivery and interchange —
which is most of what a working editor touches in a day.

This part was produced by enumerating both reference applications' published
feature surfaces as of mid-2026, subtracting Parts 1–11, and then **checking
every remaining item against the code**. That last step matters: the first pass
was a subtraction against the *spec*, and roughly fifteen shipping capabilities
came back as false gaps because no document named them. Appendix A exists so
that does not happen again — and that misclassification is itself the strongest
argument for `describe_capabilities`.

Everything below survived the check. Markers as before, plus **`[declined]`**
for things deliberately ruled out.

## 12.1 Colour management — the largest structural omission

> **The FIELDS are now reserved** — `bitDepth`, `workingSpace`, `outputSpace`,
> `linearBlending` on a sequence and `inputSpace`, `alphaMode` on a media item,
> settable through `set_sequence_props` / `set_media_props`, schema-validated,
> and stored faithfully rather than clamped to what the renderer can do. The
> **pipeline is not built**, and every export now names which declarations it
> ignored (`engine/src/render/color-policy.ts`). That closes the
> unretrofittable half — a project graded today declares what it meant — and
> leaves the machinery below as the real work.

Eight Lumetri sections ship and `match_color` works. What does not exist is any
definition of **what a pixel value means**. Every one of the 45 planned effects
would operate on numbers with no declared meaning.

| Gap | What it does | Lands as |
|---|---|---|
| ~~Project bit depth (8 / 16 / 32-bpc)~~ **DONE** | The working chain runs at `gbrp` / `gbrp16le` / `gbrpf32le` as declared | format + pipeline |
| ~~Working colour space~~ **DONE for 709 / sRGB / 2020** | Transfer and primaries via zscale. ACEScct's own curve and AP1 primaries are not in zscale; the closest honest thing (wide-gamut linear) runs and the deviation says it is not an ACES pipeline | format + pipeline |
| **Linear blending** — filters BUILT, compositor NOT | The transforms are right and measured (black+white averages to 192 instead of 126). What blocks it is the ffmpeg compositor forcing every layer to `yuva444p` before overlaying, which undoes them; making it real is an RGB-planar chain end to end and lands with the wgpu path. Declaring it is stored and reported as unmet — found by rendering a 50%-opacity layer and reading the graph, not by reasoning | pipeline |
| ~~Input space per clip~~ **DONE**; auto-detect still missing | HLG and PQ are zscale-native; **S-Log3, V-Log and C-Log3 are decoded from the manufacturers' published transfer functions** into generated 1-D LUTs. What is missing is DETECTING the curve at import rather than being told | op — `set_media_props` |
| ~~Output space, separate from working space~~ **DONE for transfer + primaries** | One grade, two deliverables. The YUV MATRIX is still the encoder default: `zscale=…:m=…` on the RGB the graph composites in dies with "no path between colorspaces", so matrix control needs the delivery format decided in the same filter — the wgpu path | op — `set_sequence_props` |
| HDR delivery (PQ / HLG, peak luminance, tone map) | Every phone shoots HDR. The common failure is HDR-in, SDR-out, washed — and HDR-IN is now handled (PQ and HLG are decoded on import). What is missing is delivery: a PQ/HLG OUTPUT space, peak luminance, and a tone map | pipeline |
| RGB parade scope | `get_scope` has waveform, vectorscope, histogram. **Parade is the one colourists actually use for white balance**, and Doc 01 §4.5 promises it | tool param |
| Comparison view (before/after, reference wipe, shot match) | `diff_frames` is agent-facing; this is its human counterpart | UI |
| Eyedropper with numeric IRE/RGB read-out | Reading a value instead of estimating it | UI |
| Grade copy/paste and linked grade groups | One grade across a group of clips, kept in sync | op |
| Look / film-emulation preset library | Adobe's 2026 Color Mode ships ~90 emulations as tweakable presets, not baked LUTs | effect + format |
| Per-object grading via object mask | Grade the car, not the frame. §5.3 produces the mask and never connects it to colour | op |
| Colour labels for clips and bins | Trivial, universally used | op |

**Why this ranks above everything else in the document.** Bit depth and working
space are format decisions. Part 11 already argues for reserving fields before
machinery lands, and this is the case that proves the rule: a project graded in
an undefined space cannot be reinterpreted later without changing how it looks.

## 12.2 Stabilisation — the absence nobody noticed

| Gap | What it does | Lands as |
|---|---|---|
| **Warp stabiliser** | The most-used single effect in Premiere. `distort.stabilize` now takes **about a third** of the shake out — see below — but the warp stabiliser proper is still absent | tool (job) + effect |
| Rolling shutter repair | Skewed verticals on any CMOS pan. Pairs with the above | effect |
| 3D camera tracker | Solve a moving camera to place elements in live action. Distinct from point and planar | tool (job) |

**Partly closed, 2 August 2026, and the licence decided the shape of it.**
`distort.stabilize` ships as a `.sgfx` manifest — no new op, no new tool, no
renderer code. It is ffmpeg's `deshake`: block matching against the previous
frame, then one translation applied to the whole picture.

Three things were measured rather than assumed, and they are why this is a
partial answer rather than the row above being struck through:

- **`vidstab` is unavailable to us, permanently.** The good two-pass stabiliser
  needs libvidstab, which needs `--enable-gpl`. Verified by listing filters in
  both builds: present in the GPL build a developer has on PATH, **absent from
  the LGPL build that ships**. Building against the one on your PATH would have
  produced a feature that works for its author and is missing for every user.
- **`deshake` removes ~35% of a shake, not 95%.** On a real frame from the
  sample clip carrying a known synthetic wobble: 35.5% at the shipped defaults,
  and only 20.2% at ffmpeg's own `contrast=125`, which assumes brighter footage
  than a phone shoots at night. Hence a default of 20.
- **It is temporal**, the first effect here that is. A single scrubbed frame
  comes back byte-identical, because there is no previous frame to match
  against. It works on export and in chunked playback.

So it is called **Shake Reduction**, not Stabilize — the `blur.motion_smear`
rule, that an effect which is not the thing does not take the thing's name.

The warp stabiliser proper is still job-shaped like `track_motion` and should
share its tool rather than adding a sixth — `track_motion { mode: 'stabilise' }`
returning a transform track that `apply_track` writes onto the clip as real,
editable keyframes. That needs our own motion estimation (ffmpeg's `mestimate`
exposes vectors, and is worth a look) since vidstab is closed to us.

## 12.3 Delivery — the second structural gap

`start_export` covers mp4/mov/mkv/webm with x264, NVENC and VP9, optional SRT
sidecar and burn-in. Everything a professional hand-off needs is missing.

| Gap | What it does | Lands as |
|---|---|---|
| ~~**Mastering codecs — ProRes 422/4444, DNxHR/DNxHD**~~ **BUILT** | ProRes (all six profiles, `prores_ks`), DNxHR (five profiles) and lossless QuickTime Animation, in mov or mkv, with PCM audio. DNxHD (the fixed-raster ancestor of DNxHR) and MXF are still absent | — |
| ~~**Export with alpha**~~ **BUILT** | `alpha: true` on ProRes 4444/4444XQ, QuickTime Animation, or VP9 in WebM — verified by decoding the written file, not by trusting the encoder. Anything else is refused rather than written opaque | — |
| Image sequence export (PNG / EXR / DPX / TIFF) | Hand-off to any VFX or 3D pipeline | pipeline |
| Still frame export | Thumbnail, poster frame, review still. `get_frame` returns a PNG already — this is a file path away | tool param |
| Animated GIF / WebP | Social and documentation | pipeline |
| Render queue — several outputs from one sequence | Master, proxy, review and social crop in one pass. §9.4 covers the reframe, not the encode | tool |
| Export presets, named and shared | Every studio has house presets | format |
| Smart rendering / pass-through of untouched segments | Do not re-encode what did not change | pipeline |
| FCPXML / Premiere XML import and export | `export_otio` is the modern answer and the right one, but almost nothing in the creator ecosystem consumes OTIO. **XML is what the migration path is made of** | pipeline |
| EDL export · AAF · OMF | Conform, Avid, and audio-post hand-off | pipeline |
| Broadcast caption formats (SCC, MCC, STL, iTT, CEA-608/708) | Compliance. SRT/VTT/ASS already ship | pipeline |
| Caption translation | Adjacent to the Hinglish wedge and to §9.8 | tool |
| Content Credentials / C2PA provenance | Increasingly expected once a generative model touched the timeline — and this project **already records what the agent did**, so provenance is nearly free | pipeline |
| Chapter markers in the exported file | Markers exist (Appendix A); carrying them into the container does not | pipeline |
| Lottie-class vector export | Vector animation to an app or site with no video file. The shape and Skia paths make this reachable, and **neither Adobe app does it natively** | pipeline |

## 12.4 Multicam — ~~the largest editorial absence~~ mostly built

| Gap | What it does | Lands as |
|---|---|---|
| ~~Multicam source sequence~~ **DONE** | `create_multicam` builds a group SEQUENCE — one camera's picture per video track — and drops a nested clip carrying `multicam: { angle }`. Not a new entity: trim, speed, crop, fx, transitions and three-point editing all work on it already | op |
| ~~**Sync by audio waveform**~~ **DONE** | `analyze_sync` correlates energy ENVELOPES (not samples — two mics in one room share no phase), 10 ms resolution, with a confidence figure and low-confidence angles named rather than hidden | tool |
| Sync by timecode / markers / in-points | The professional path when TC exists. Offsets can be computed by hand and passed to `create_multicam`; nothing derives them from `startTimecode` yet | op |
| ~~Live switching~~ **DONE as an op**; hotkeys and a multi-view are UI | `set_multicam_angle { at }` razors and switches the second half, so switching is that op once per cut. What is missing is the multi-view monitor and the 1-9 keys | UI |
| Merged clips (dual-system audio) | Camera video + recorder audio as one clip | op |
| Angle replacement after the fact | Change the camera at a cut without re-editing | op |

**Worth doing because an agent is unusually good at it.** That held: waveform
sync is a solvable correlation problem and it is solved. *"Cut this interview
to whoever is speaking"* is transcript-plus-diarisation — which §9.1 is already
most of the way to — and is now one `set_multicam_angle { at }` per cut, which
is exactly the shape an agent can drive.

## 12.5 The editorial verbs still missing

Appendix A.1 lists what already ships. These are the remainder.

| Gap | What it does | Lands as |
|---|---|---|
| **Roll edit** | Move the cut between two clips without changing sequence duration. The one trim verb not built | op |
| Replace clip / replace from bin | Swap a shot, keep effects and duration | op |
| Match frame and reverse match frame | Timeline → source at the same frame | op |
| Extend edit to playhead | One-key trim to the current time | op |
| Trim mode / dynamic trimming with JKL | Trim while playing, by ear. How dialogue actually gets cut | UI |
| Add edit across all targeted tracks | `split_clip` exists; the across-tracks form does not | op |
| Group / ungroup | Move six things as one without nesting. `link_clips` is A/V-specific | op |
| Sequence from selection | A sequence that matches the clips dropped into it | op |
| Nested sequence edit-in-place | Opening a nest works; editing it in context does not | op |
| Sequence index panel | Long-form navigation; Premiere added one in June 2026 | UI |

## 12.6 Media management

| Gap | What it does | Lands as |
|---|---|---|
| ~~**Relink / offline media**~~ **BUILT** | Offline is checked, not stored; a missing file renders a MEDIA OFFLINE card naming it; `list_media { searchDir }` finds same-name candidates and marks whether the SIZE agrees; `relink_media` is an undoable op. See `docs/engineering/media.md` | — |
| Transcode-on-ingest with presets | The standard fix for VFR, H.265 and long-GOP media | tool |
| **Variable frame rate detection and conform** | Phone and mirrorless footage. The most common cause of drift in real projects | pipeline |
| **Alpha interpretation on import** (straight vs premultiplied) | Get it wrong and every PNG logo has a black fringe. Not optional once track mattes land | op |
| Pixel aspect ratio | Anamorphic and legacy SD. Masks store frame fractions (good); PAR is undefined | format |
| ~~Source timecode, drop-frame, display and burn-in~~ **BUILT** | Read at import, `sourceTimecodeIn` per clip, a sequence start (settable from the readout), `-timecode` on every export, a `text.timecode` burn-in, and a timeline/viewer readout that goes through the SAME arithmetic the renderer does. Drop frame throughout, with an exhaustive round-trip test | — |
| Subclips | A named in/out region of a source, as its own bin item | op |
| Ingest with checksum verification | Card offload that can prove nothing was lost | tool |
| Project manager / consolidate / collect | Trim a project to used media and hand it over | tool |
| Media browser (preview before importing) | Scan footage without polluting the bin | UI |
| Hover-scrub thumbnails | Scan 200 clips in ten seconds. `get_media_thumbnail` at a time already exists | UI |
| Clip metadata and XMP | Camera, lens, date, GPS, copyright | format |
| Layered PSD / AI import as a composition | The designer-to-motion handoff | pipeline |
| **SVG import as native shape layers** | AE added exactly this in 2026, and it is **unusually cheap here** — the vector path is already in the stack | pipeline |
| Image sequence import (EXR / DPX / numbered PNG) | Render output from any 3D or VFX tool | pipeline |
| RAW and log formats (BRAW, R3D, ARRIRAW, ProRes RAW) | Decode plus debayer/ISO/WB controls | pipeline |
| Placeholder and offline clip objects | Edit before the footage arrives | op |

## 12.7 Compositing pieces §1 omitted

| Gap | What it does | Lands as |
|---|---|---|
| **Effect-level masks** | Blur only the face, glow only the edge. §1.6 masks clips, never effects | op |
| **Effect compositing options** (blend mode + opacity per effect) | Dial an effect back to 40% without duplicating the layer | op |
| Collapse transformations / continuous rasterisation | Vector and nested content re-rendered at final scale. Without it a logo scaled to 400% is a blurry logo | op + pipeline |
| Preserve underlying transparency | A layer draws only where the layers beneath have alpha | op |
| Layer switches: shy, guide, draft quality | A guide layer that never renders is used constantly | op |
| Frame blending (whole-frame and pixel-motion) | §2.3 specifies retiming without specifying how frames are generated | op |
| Master / essential properties on nests | Expose a few of a nest's controls to its parent. **The foundation of §9.7** | op + format |
| Region of interest | Render only a rectangle while working — a direct multiplier on Part 8 | UI |
| Channel isolation views (R/G/B/A, straight vs premultiplied) | Debugging a matte without this is guesswork | UI |
| Rulers, guides, proportional grid, title/action safe | Every lower-third ever made used a safe margin | UI |
| Align and distribute | Six items evenly spaced, one click | op |
| Viewer snapping (edges, centres, guides) | Timeline snapping already ships; the viewer has none | UI |
| Shutter phase | §1.7 has angle and samples; phase decides whether blur trails or leads | op |
| Reusing ONE matte for several layers at once | Built: the source is any clip in the sequence, not only the layer above, and several clips may name the same source. What is missing is the AE affordance for it as a single gesture | ui |

## 12.8 Rigging and the preset ecosystem

| Gap | What it does | Lands as |
|---|---|---|
| ~~**Expression controls**~~ **DONE** (number, colour, checkbox, point) | The rigging primitive. Four effects that draw nothing, plus `set_param_link` — `driven = control * scale + offset`, declarative rather than an expression language, cycles impossible by construction. Keyframe the control and everything wired to it animates. What is left of the AE list is the LAYER and DROPDOWN control kinds, which need a layer reference and an enum the format does not carry | effect |
| Convert audio to keyframes | Drive any property from amplitude. With `detect_beats` this is a whole genre of music video | op |
| The Smoother / The Wobbler | Smooth noisy keyframes; add controlled randomness | op |
| Auto-orient along path | A layer that turns to face where it is going | op |
| Time-reverse keyframes · exponential scale | Two one-line utilities used constantly | op |
| loopIn / loopOut without expressions | Cycling should not require §2.4 | op |
| Numeric keyframe velocity / influence | §2.1 specifies the graph visually; typing exact influence is different | op |
| Data-driven animation (CSV / JSON bound to properties) | Charts, sports graphics, election night. **An agent-native product should be unusually good at this** | op + format |
| Puppet tool (mesh deform, pins) | Character animation from a still. Large feature, large payoff | effect + op |
| Motion sketch | Performance-captured position keyframes | UI |

`.sgt` templates already cover much of "save a look and reuse it" (Appendix
A.5). Expression controls are what turn them into *parametric* templates — and
that is now what happens: every control in a design becomes a template SLOT
(number, colour, boolean, or two for a point), the links travel with the design
remapped to the new instance, and one knob still asks for one value however
many layers read it.

## 12.9 Typography

§4.5 is honest about the animator. These are the typographic capabilities it
does not raise.

| Gap | What it does | Lands as |
|---|---|---|
| **Variable font axis animation** | Animate weight, width, slant from one file. AE shipped this in 2026 and it is the biggest recent motion-typography feature | effect + pipeline |
| **OpenType feature control** (ligatures, alternates, stylistic sets) | Load-bearing for **Devanagari conjuncts**. The conjuncts themselves now DRAW correctly — each akshara is shaped in one pass by HarfBuzz inside ffmpeg — so what is left is control over which features apply, and reading GSUB/GPOS for exact conjunct WIDTHS | pipeline |
| Font fallback chain, per-script selection | `describe_capabilities` is specified to report which fonts carry Devanagari; nothing specifies what happens when a glyph is missing | pipeline |
| Character panel fundamentals (kerning, leading, baseline shift, caps) | `text.animator` has tracking; the static controls are unlisted | effect |
| Paragraph controls (justification, indents, hyphenation) | §4.5 names the text box; the controls inside it are separate work | effect |
| Character and paragraph styles, named and linked | Change one style, update every title | format + op |
| **Source text as a keyframable property** | Text that changes over time — counters, typewriters, data-driven titles | op |
| Rolling and crawling titles | Credits and tickers | effect |
| Vertical text, RTL / bidi composer | CJK and Arabic. Arabic is a shaping problem, not a layout one | pipeline |
| Find/replace across all text layers | Rename a client across 40 titles | op |

## 12.10 Audio architecture

Part 7 lists six missing processors. This is the architecture that makes
processors worth having.

| Gap | What it does | Lands as |
|---|---|---|
| ~~**Submix / bus routing and sends**~~ **DONE** | `add_track { bus: true }` plus `set_track_props { output }`. A bus holds no clips, a bus may feed a bus, and cycles are refused where the route is SET so the renderer sorts with no cycle check of its own. Sends (a parallel tap at its own level) are NOT built — routing is exclusive | op + format |
| ~~Track mixer with faders and pan~~ **DONE**; meters still missing | `set_track_props { gainDb, pan, fx }`, and a mixer strip in the timeline track header at large height. METERS need a playback engine that does not exist — `libebur128` is in the stack and export normalisation uses it, but a live meter needs audio flowing | UI + op |
| ~~**Track volume**~~ **DONE** | `Track.gainDb`, in decibels — deliberately a different name and unit from `Clip.volume`'s linear multiplier, and they sum. 0 dB deletes the field rather than storing a default |
| Automation modes (read / write / latch / touch) | Ride a fader and keep the keyframes | op |
| Audio channel mapping, mono/stereo interpretation | A dual-mono interview arriving as one stereo pair | op |
| Essential-Sound-style clip tagging | Tag once; ducking, loudness target and EQ defaults all become correct | op |
| Music remix to a target duration | Retime a bed to exactly 47s with musical edits, not a fade. Pairs with `detect_beats` | tool (job) |
| De-esser, de-hum, de-reverb, pitch shift | The rest of the standard repair kit. EQ, compressor, limiter and pan now ship (Part 7) | effect |
| Record voiceover to the timeline | `tts_voiceover` exists; a human microphone path does not | tool |
| Audio scrubbing while dragging | Find a word by ear | UI |
| Normalise a selection to a peak or LUFS target | Export-time loudness ships; per-clip does not | op |
| VST3 / AU hosting | The entire third-party audio ecosystem — an ecosystem play exactly like `.sgfx` | pipeline |

## 12.11 Effect catalogue delta

The 45 in Part 3 cover category *tops*, which is the right instinct. These are
the tops it misses. **All of it is content, not engineering, once `.sgfx`
lands** — so this section should not change the roadmap order at all.

| Missing | Why it is a top-of-category item |
|---|---|
| **The Matte category entirely** — simple choker, matte choker, refine soft/hard matte, minimax | Every key and every roto needs edge control afterwards. Part 3 has `channel.set_matte` and nothing else |
| **The Simulation category** — shatter, card dance, wave world, caustics, foam | §6.2 is one emitter. Shatter and card dance alone are a large share of broadcast opens |
| Perspective — bevel alpha, bevel edges, radial shadow | Cheap depth without 3D layers |
| Polar coordinates · wave warp · twirl · spherize · liquify | The two most-used distortion omissions are polar coordinates and wave warp |
| CC Sphere / Cylinder / Page Turn family | Wrap a texture on a ball, turn a page. Instantly recognisable |
| **Compound blur · channel blur · bilateral · smart blur** | Blur driven by another layer's luminance. Compound blur is how depth-of-field fakes are made |
| Write-on · cell pattern · lens flare · advanced lightning · scribble | Generate category tops beyond the seven planned |
| **Numbers and timecode generators** | Counters, countdowns, burnt-in TC. Trivial, used constantly |
| Solid composite · calculations · blend · arithmetic | Channel maths beyond `shift_channels` and `invert` |
| Colour-space utilities — Cineon converter, HDR compander, profile converter | The Utility category exists *because* colour management exists. See §12.1 |
| Film grain with shadow/mid/highlight weighting | `grain.add` exists; tonal weighting is what makes grain read as film |
| Detail-preserving upscale as an in-timeline effect | `enhance_media` renders out new media; this is the effect form |
| Cartoon · threshold · scatter · posterise-edge | Stylise tops |

## 12.12 Collaboration and review

| Gap | What it does | Lands as |
|---|---|---|
| Frame-accurate review with timestamped comments | Export a cut, collect notes, land them on the timeline | tool + pipeline |
| Named, shareable versions | Snapshots exist for undo safety; review versions are different | op |
| Shared projects / multi-editor locking | Two people, one project, no overwrites | pipeline |
| **Customisable keyboard shortcuts** | The keymap is a fixed 60-line table. **Editors migrate with their muscle memory or they do not migrate** | UI + format |
| Workspace save/restore and panel layouts | Seven workspaces ship; saving a custom one does not | UI |
| In-app learn / guided tutorials | The agent could *be* this, which is a real advantage | — |

## 12.13 Declined — loudly

A declined feature that is documented as declined is a decision; one that is
simply absent is a gap. These are decisions:

**Interlacing, field order and pulldown removal** · **5.1 / surround /
ambisonic audio** · **MXF and broadcast wrappers** · **VR / 360 / immersive** ·
**tape ingest** · **PBR materials and 3D model import** (Doc 01 §7) ·
**Content-aware fill** until a permissive model exists (§9.10).

## 12.14 The 2026 parity moves worth pulling forward

Both reference applications shipped substantial releases in January and June
2026. Three are unusually cheap *here* because the underlying path already
exists or is already specified:

1. **SVG import as native shape layers** — the vector/Skia path is in the stack.
2. **Variable font axis animation** — the text shaping path exists, and this is
   the biggest recent motion-typography feature anywhere.
3. **Unmult / threshold keying** — composite fire, smoke and light leaks off
   black. It is channel arithmetic.

Also worth knowing, because it resets the bar for §12.1: Adobe shipped a
ground-up grading environment (Color Mode, beta April 2026) with ~90 film
emulations as tweakable presets, and an on-device AI object mask with
bi-directional tracking, 3D perspective mask tracking, and a frame-track
editing mode that reconciles manual fixes with tracked keyframes. The last of
those is worth copying outright — §5.1 reports tracking confidence honestly and
offers **no repair path**, which is half a feature.

## 12.15 Revised priorities

Merging §12 with Part 11, the items that change what the product can do for its
stated user, in order:

| # | Item | Why it makes the cut |
|---|---|---|
| 1 | **Colour** — working space, bit depth and input/output transforms **DONE**; linear blending waits on the compositor | The unretrofittable half is closed twice over: the fields are reserved AND a declared working space, delivery space, bit depth and per-source input transform (including the camera log curves) are now real filters. Linear blending needs an RGB-planar compositing chain, which is the wgpu path |
| 2 | **Warp stabilisation** — **PARTLY DONE** | `distort.stabilize` ships and removes ~35% of a handheld shake (measured), as a manifest costing no op and no tool. It is not a warp stabiliser and does not claim to be: `vidstab` is GPL and can never ship, so the remaining 65% needs our own motion estimation rather than a better filter. §12.2 has the numbers |
| 3 | **The effect library + `.sgfx`** | The format ships, 18 manifests with it (including the graph-shaped glow, drop shadow and soft focus), and it **loads from a user folder** — so it is a plugin story now, not a build-time list. Still the largest single gap by COUNT: 33 of ~60 |
| ~~4~~ | ~~**Track mattes** (§1.5)~~ **DONE** | Unlocked more real compositing than any other single item, as expected. What is left is CHAINS and the AE gesture for reusing one matte across layers |
| ~~5~~ | ~~**Mastering codec + alpha export**~~ **DONE** | Output can enter a professional pipeline now. What is left of the delivery story is MXF and DNxHD's fixed rasters |
| ~~6~~ | ~~**Anchor point** (§1.1)~~ **DONE** | `transform.anchorX/anchorY` in fractions of the layer, After Effects' semantics (position moves the ANCHOR), and it did unblock scale and rotation — which turned out not to be applied at all until the fix in `docs/engineering/rendering.md`. Appendix A.6 has carried it for a while; this row was stale |
| ~~7~~ | ~~**Expression controls**~~ **DONE** | Exactly as cheap as predicted, and it did unblock parametric templates. Zero new tools: one op inside `apply_edits` |
| 8 | **Variable fonts** + ~~OpenType Devanagari shaping~~ **(shaping half DONE)** | Devanagari animates per akshara and mixed Hinglish renders whole — the wedge half is shipped. Variable-font AXIS animation is still open and is blocked on the render lane, not on effort: `drawtext` exposes no way to set an axis coordinate, and no bundled face is variable, so it belongs with the Skia/Rust text path rather than being faked through named instances |
| ~~9~~ | ~~**Multicam with waveform sync**~~ **DONE** | It was as tractable as predicted. What is left is the switching UI (multi-view + hotkeys), timecode sync, and merged clips |
| ~~10~~ | ~~**Relink / offline media**~~ **DONE** | A missing file renders a MEDIA OFFLINE card instead of nothing, `list_media` reports `online` and finds candidates in a folder you name, and `relink_media` is an ordinary undoable op |
| ~~11~~ | ~~**Source timecode**~~ **DONE** | Read at import, offset per clip (`sourceTimecodeIn`), settable on media and sequences, and written into every export. Drop frame included, with an exhaustive round-trip test |
| ~~12~~ | ~~**Audio submix routing + track volume**~~ **DONE** | Faders, pan, track effects, submix buses, and four of the six processors. What is left of the audio story is meters (needs a playback engine), automation modes, and the repair kit |

---

# Appendix A — What is already built

**Why this appendix exists.** The first pass of §12 was a subtraction against
this document rather than against the code, and roughly fifteen shipping
capabilities came back as false gaps because nothing named them. An
undocumented capability is one that Claude cannot discover and a reader will
re-specify — which is the argument for `describe_capabilities`, restated as a
maintenance problem.

Verified against `engine/src/ops.ts`, `apps/desktop/src/shared/commands.ts`,
`engine/src/render/effects.ts` and `formats/src/types.ts`. **46 ops · 54 host
commands · 41 MCP tools (36 in live mode) · 43 effect types** — 24 hand-written
and 19 `.sgfx` manifests, all of them in `describe_capabilities`.

That 43 is counted from `allEffectSpecs()`, not from memory: this line said 33
and A.6 said 34, and both were stale in different directions. The total includes
5 audio processors and the 4 `control.*` effects that draw nothing, which is
probably where the older, smaller figures came from.

## A.1 Editorial verbs — nearly complete

`insert_edit` · `overwrite_edit` · `set_marks` (three-point editing) ·
`trim_clip { edge, ripple }` (**ripple trim**) · `slip_clip` · `slide_clip` ·
`split_clip` · `delete_clip { ripple }` (**ripple delete**; `ripple:false` is
lift, `true` is extract) · `move_clip { unlinked }` (Alt-drag) · `add_clip` ·
`add_track`.

Ripple is a real interlock, not a flag: `rippleTracks` moves every **targeted**
track together and **refuses** when a targeted track is locked, rather than
silently desyncing it.

**Missing from this group: roll edit only** (§12.5).

## A.2 Tracks, structure and navigation

`set_track_props { muted, locked, solo, targeted }` — all four · `link_clips` /
`unlink_clips` with a `streams` field so a split A/V pair cannot mix its audio
twice · `create_sequence` / `delete_sequence` / `set_active_sequence` /
`set_sequence_props` / `add_nested_clip` (nesting, with cycle and depth
refusal) · timeline snapping (`hooks/snapping.ts`, 8px, `S` toggles) ·
multi-select · `set_selection` / `get_selection` shared with agents.

**Full marker CRUD:** `add_marker` · `add_markers` · `set_marker` ·
`remove_marker`, with name, colour, span markers, and the distinction between
sequence markers and clip-pinned markers — so a ripple upstream never slides a
note off the moment it describes.

## A.3 Colour — all six Lumetri sections

`color.basic` · `color.creative` · `color.curves` · `color.hue_curves`
(Hue-vs-Sat) · `color.wheels` · `color.hsl_secondary` · `color.vignette` ·
`color.lut` (**tetrahedral .cube**, with `import_lut` / `list_luts` and UI
upload) · `key.ultra` (Ultra Key parameter model) · `match_color` (AI colour
match) · `get_scope` (waveform, vectorscope, histogram).

**Missing from this group: RGB parade, and colour management itself** (§12.1).

## A.4 Audio

`audio.gain` — per-clip, **keyframable**, sums in dB when stacked · `Clip.volume`
· `duck_audio` (music ducking onto a real `audio.gain`, so the result is
editable) · audio crossfades · `enhance_voice` · `get_waveform` /
`get_waveform_image` · export loudness normalisation
(`loudnessTargetLufs`, `loudnessTruePeakDb`) · `detect_beats` · `tts_voiceover`
· `find_filler_words`.

**The mixer**: `Track.gainDb` (a fader, in dB — `Clip.volume` stays a linear
multiplier and the two sum), `Track.pan` (constant power, so centre is not a
3 dB dip), `Track.fx` (effects on the whole track, after its clips are summed
and before its fader), and **submix buses** — `add_track { bus: true }` plus
`set_track_props { output }`, with cycles refused where the route is set so
the renderer sorts with no cycle check of its own. Processors: `audio.eq`,
`audio.compressor`, `audio.limiter`, `audio.pan`, all LGPL ffmpeg built-ins.
Only `audio.gain` is keyframable; the rest are baked at the clip midpoint and
say so. A mixer strip lives in the timeline track header at large height.

**Missing: meters, automation modes, channel mapping, the repair kit** (§12.10).

## A.5 Templates, interchange and media

`create_template` / `list_templates` / `instantiate_template` — `.sgt`
templates built from selected clips, auto-exposing every `text.basic` layer as
a text slot, the palette as colour slots, and **every control effect as a
number, colour, boolean or point slot**. That last one is what makes a template
PARAMETRIC rather than a locked look: the rig travels with the design, remapped
to the new instance's ids, so one knob still asks for one value however many
layers read it. A link whose control was left out of the selection is dropped
and named in the warnings rather than shipped broken.

**Timecode**: SMPTE source timecode read at import, `sourceTimecodeIn` on
every clip, a sequence start (`01:00:00:00` broadcast-style), and `-timecode`
written into every export. **Drop frame** is real arithmetic in
`formats/src/timecode.ts` — the separator carries the flag, skipped labels are
refused, and the test round-trips every frame of an hour at 29.97.

**Media management**: `online` per item (checked, never stored), a MEDIA
OFFLINE card that names the missing file instead of a failed render,
candidate search by name-and-size in a folder you point at, and `relink_media`
as an ordinary undoable op — plus proxies, thumbnails and the Media workspace.

**Export**: x264 / NVENC H.264+HEVC / VP9 for delivery, and **ProRes**
(six profiles), **DNxHR** (five) and lossless **QuickTime Animation** for a
master — mov or mkv, PCM audio, rate control by profile. **Alpha export** on
ProRes 4444/4444XQ, Animation and VP9-in-WebM, so a lower third or a keyed
subject leaves the app as something somebody else can composite. Plus fps
override with optical-flow interpolation, one-pass LUFS normalization, SRT
sidecars and burn-in.

`export_otio` (with an explicit drop list) · `import_captions` (SRT/VTT/ASS,
with estimate warnings) · `export_captions` (SRT/ASS) · `import_media` ·
`import_media_from_url` (generated and CC0 stock into the bin) ·
**`make_proxy`** plus background 720p all-intra proxies · `get_media_thumbnail`
at a time · Media workspace with thumbnails.

**Multicam**: `analyze_sync` (waveform sync by envelope correlation, with a
confidence figure and low-confidence angles named), `create_multicam` (an angle
group as a nested sequence, negative offsets rebased rather than clamped, one
camera's audio unmuted), and `set_multicam_angle` — with `at`, a razor plus a
number, which is what live switching is. The export renders one file per
(group, angle) so two clips of the same group showing different cameras do not
dedupe into one picture.

## A.6 Motion and compositing

Keyframes on **every effect param** with clip-relative times, so animation
survives moves, ripples, slips and trims · six easings including
author-supplied bezier handles, solved correctly · **`solid.basic`** (flat
colour layers via `add_solid_clip`; the colour is on the EFFECT so two solids
can differ while sharing one virtual media) · `transform` — x, y, scale,
**scaleX/scaleY** (per-axis multipliers ON scale, so all three stay live —
squash and stretch), rotation, opacity, **anchorX/anchorY**, and as of the fix in
`docs/engineering/rendering.md` the scale and rotation are **actually applied**
(they ran before the fit, which undid them). The anchor follows After Effects:
position moves the ANCHOR, so a layer anchored on its left edge with x at 0
puts that edge at the frame centre ·
`text.basic` · `text.animator` (AE-style range selectors, and **Devanagari
animates per AKSHARA** — orthographic-syllable clusters, each shaped in its own
draw, so matras reorder and conjuncts form inside the unit; a mixed Hinglish
line animates at one granularity and each unit picks the font that can draw it,
so Latin + Devanagari in one animated title renders whole) · `shape.basic`
(rect, ellipse, polygon, star, per-corner radii) · **39 blend modes** ·
rect/ellipse masks with feather and invert · **track mattes** (`trackMatte` on
a clip: alpha/luma, each invertible, the source being a placed LAYER with its
own effects and animation — preview and export compose it identically, chains
are refused with `matte.chained`, and partial coverage warns by name) ·
adjustment layers · speed ramps
(`ramp_speed`) · ~19 transitions with beat-snap · 8 kinetic caption styles
driven by real per-word text layers.

**The rig**: four `control.*` effects that draw nothing (number, colour,
checkbox, point) and `set_param_link` — `driven = control * scale + offset`,
declarative rather than an expression language, with cycles impossible by
construction because a link's source must be a control and a control is never
driven. A link is a LENS: the driven param's own value stays stored and comes
back on unlink. Keyframe the control and every layer wired to it animates
together; the export bakes that at the clip midpoint and says so by name.
Reachable from the Motion workspace's Controls section and from Claude through
the same op — zero new tools.

**Effects: 43 types** — 24 hand-written plus 19 `.sgfx` manifests, of which
three are GRAPH effects (`stylize.glow`, `stylize.drop_shadow`,
`blur.soft_focus`): the layer split, a copy processed, the two recombined with
`blend` or `overlay`. The drop shadow runs at `stage: 'post_geometry'` — after
the fit, crop and mask, before the transform — which is where After Effects
puts layer styles and the only place a shadow has a silhouette to cast.

`distort.stabilize` (**Shake Reduction**) is the odd one out and the only
TEMPORAL effect here: it matches blocks against the previous frame, so a single
scrubbed frame comes back byte-identical and it does its work on export and in
chunked playback. It removes about a third of a handheld shake — measured, and
named accordingly rather than called a stabiliser. §12.2 has the numbers and the
reason `vidstab` can never replace it.

**`describe_capabilities`** — the effect catalogue as data: every type, its
category and purpose, and every param with type, range, default, unit and
**export lane** (whether animating it survives an export, read from the
renderer at call time so it cannot drift). Plus what is real on THIS machine:
installed models, whether ffmpeg is the bundled build, which encoders exist,
whether the Python worker imports, whether a Devanagari face resolved. The
catalogue is composed once and served by both MCP modes and the app, and
`engine/test/catalog.test.ts` fails the build if an effect is added without
being described.

## A.7 The agent surface — no equivalent in either Adobe application

One command API for the UI and the agent · `apply_edits` as a schema-validated,
transactional batch with client op-IDs and a single undo · vision tools
(`get_frame`, `get_contact_sheet`, `diff_frames`, `get_scope`,
`get_clip_thumbnails`, `get_waveform_image`) · `verify: true` on mutating tools
· approval modes with auto-snapshotting · `snapshot_project` /
`restore_snapshot` / `list_snapshots` / `undo` / `get_history` ·
`run_script` permission-gated per project · MCP live mode sharing one timeline
between Claude Desktop and the app · the in-app Claude panel as a third client
of the same API.

## A.8 Already matching 2026 Adobe features

| Adobe 2026 | Here |
|---|---|
| Enhance Speech | `enhance_voice` |
| Auto-duck | `duck_audio` |
| Auto-reframe | `auto_reframe` |
| Scene edit detection | PySceneDetect inside `find_viral_clips` |
| Generative B-roll / stock import | `import_media_from_url` |
| **Single-word captions** (a January 2026 headline) | The caption model has been **per-word from day one** — it is what Karaoke Fill and Word Pop animate. Ahead, not behind |

---

## What this document does not claim

- **None of Parts 1–12 is built.** Every entry there is a specification.
  **Appendix A is the opposite** — every line in it was verified against the
  code, and it is the only part of this file that describes reality.
- **The effort estimates are absent on purpose.** This project has a rule about
  the difference between an estimate and a measurement, and nothing here has
  been measured.
- **Part 12 was checked against the code; Parts 1–11 were not, to the same
  standard.** The Premiere-side pass caught roughly fifteen false gaps by
  reading `ops.ts` and `commands.ts` directly. If an entry in Parts 1–11 turns
  out to exist, that is the same failure and the fix is the same: move it to
  Appendix A rather than arguing about it.
- **The ffmpeg lane cannot do all of it.** Bezier masks, motion blur, particles
  and 3D need the Rust/wgpu compositor or Skia. Where the ffmpeg lane would have
  to approximate, the spec says **refuse and report** — consistent with how
  `export_otio` reports what it dropped and `import_captions` reports what it
  estimated.
- **Doc 01 §7 remains the scope contract.** Where this document and the parity
  map disagree on tier, the parity map wins until someone changes it
  deliberately.
