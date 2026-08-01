# Sangam feature spec — the motion-graphics gap, and how Claude drives it

**Nothing in this document is built.** Everything here is a specification for
work not yet done. Where a feature partly exists, the entry says exactly what
exists and what does not. A spec that blurs that line is how a roadmap turns
into a lie, and this project has a rule about it.

The gap analysis this expands on: Sangam ships **14 effect types** (eight
Lumetri colour sections, Ultra Key, `transform`, `text.basic`, `text.animator`,
`shape.basic`, `audio.gain`), **43 edit ops**, and **40 MCP tools**. Doc 01
§4.10 promised "~60 GPU effects at 1.0 covering the top of every AE category."
None of those categories exist. That single gap is larger than everything else
on this list combined.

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

## 1.1 Anchor point `[none]`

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

**Engineering note.** Scale and rotation currently emit `scale=` and
`rotate=...:c=none` in the clip's own filter chain, then the result is
`overlay`-ed. An anchor is a translation applied before and after the
transform: `x' = x + (a - 0.5)·w·(1 - s)` for scale, and the rotation form for
rotate. The overlay x/y expression already rides compositing, so this is
arithmetic in the overlay expression, not a new filter. Cheap, and it unblocks
a great deal.

## 1.2 Non-uniform scale and skew `[none]`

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

## 1.4 Solid and gradient layers `[none]`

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

## 1.5 Track mattes `[none]`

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

## 1.8 Layer styles `[none]`

**What it is.** Photoshop-style per-layer decorations: Drop Shadow, Inner
Shadow, Outer/Inner Glow, Stroke, Colour Overlay, Gradient Overlay, Bevel &
Emboss.

**What it does.** These do 80% of what people reach for when they say "make the
text pop." Today a drop shadow on a title requires duplicating the layer,
offsetting it, blurring it (impossible — no blur effect) and darkening it.

**How to use it.** A **Layer Styles** section in the Motion workspace with
checkboxes, exactly like Photoshop. Every parameter keyframable.

**How Claude drives it.** These are effects, so no new op:

```json
{ "op": "add_effect", "clip": "clip_title", "type": "style.drop_shadow",
  "params": { "distance": 8, "angle": 135, "softness": 12,
              "color": "#000000", "opacity": 60 } }
```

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

## 3.1 The `.sgfx` format `[none]`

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
| **Complex scripts fall back to whole-line animation** | Devanagari, Arabic and Thai must be shaped as one run — which means **Hinglish in Devanagari cannot use per-character caption styles**, and that is the wedge. HarfBuzz cluster-level animation is the fix: animate per *cluster*, not per codepoint. |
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
| `audio.eq` | Parametric EQ, 5 bands | effect |
| `audio.compressor` | Threshold/ratio/attack/release — what makes a voice sit forward | effect |
| `audio.limiter` | Ceiling, for delivery loudness | effect |
| `audio.denoise` | Real-time hiss/hum removal on the timeline, not a render-out | effect |
| `audio.reverb` | Convolution, with a small free IR set | effect |
| `audio.pan` | Stereo placement, keyframable | effect |
| **Track-level effects** | Effects on a whole audio track, not per clip | `set_track_props { fx }` |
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

### `describe_capabilities`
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
| **A · Foundation** | Anchor point · non-uniform scale · solids · `describe_capabilities` · frame cache | Everything else stands on these. Anchor point is arithmetic in an expression that already exists. |
| **B · The library** | `.sgfx` format · first 15 effects (blur ×3, glow, drop shadow, stroke, gradient ramp, fill, levels, corner pin, directional blur, mosaic, noise, echo, linear wipe) | Closes the largest gap. After `.sgfx` lands, effects 16–45 are content, not engineering. |
| **C · Compositing** | Track mattes · bezier masks (pen tool) · layer styles · mask modes | Track mattes unlock more real work than any other single item. Needs the Skia/Rust path for paths. |
| **D · Motion craft** | Graph editor · motion paths · trim paths · repeater · gradients · keyframe utilities | The bezier maths is already written and correct; this is mostly UI. |
| **E · Performance** | RAM preview · per-layer invalidation · cache bar · effect LOD | Must land before D is enjoyable. Consider moving it earlier if scrubbing hurts. |
| **F · Intelligence** | Tracking · SAM 2 roto · mask tracking · transcript editing · beat-locked animation | Closes the 1.0 promises in Doc 01 §4.6/§4.10 and delivers §9.1/§9.3. |
| **G · Depth** | Expressions · time remapping · audio processors · variant sets | Expressions are the multiplier — an LLM writing expressions is a genuinely new capability. |
| **H · 2.0** | 3D · particles · live templates · semantic search · explainable render | |

**Reserve the format fields now.** The `.sangam` rules say the document format
is final from day one and only the machinery underneath changes. `parent`,
`trackMatte`, `motionBlur`, `masks[]`, `anchorX/Y`, `z`, `rotationX/Y/Z` should
be added to the schema as optional fields in the next format revision — even
where nothing reads them — so a project made today opens in the version that
implements them.

---

## What this document does not claim

- **None of it is built.** Every entry is a specification.
- **The effort estimates are absent on purpose.** This project has a rule about
  the difference between an estimate and a measurement, and nothing here has
  been measured.
- **The ffmpeg lane cannot do all of it.** Bezier masks, motion blur, particles
  and 3D need the Rust/wgpu compositor or Skia. Where the ffmpeg lane would have
  to approximate, the spec says **refuse and report** — consistent with how
  `export_otio` reports what it dropped and `import_captions` reports what it
  estimated.
- **Doc 01 §7 remains the scope contract.** Where this document and the parity
  map disagree on tier, the parity map wins until someone changes it
  deliberately.
