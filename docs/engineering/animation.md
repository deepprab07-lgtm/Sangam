# Animation & motion graphics — as built (Phase 3)

Implementation record for the keyframe system, the transform effect, text
layers and blend modes. Shape layers and the per-character TEXT ANIMATORS have
their own record in `docs/engineering/motion.md`; their export lanes are in
the table below with everything else. The planning spec is `docs/product/01_Sangam_Features.md`
§4.10 (the AE parity map); this file documents what actually shipped, and —
importantly — where the export path is more limited than the preview path.

## The model

```
doc.animations: Record<AnimationId, Animation>       (additive to .sangam v1)

Animation { id, effect: EffectId, param: string, keyframes: Keyframe[] }
Keyframe  { t: RationalTime, value: number, ease: EaseKind, bezier? }
```

Three rules the rest of the system depends on:

1. **An animation drives one effect parameter.** There is no separate
   "property" concept — anything animatable is an effect param, so adding an
   effect type automatically makes its params animatable.
2. **Keyframe times are CLIP-RELATIVE seconds** (0 = the clip's start), so
   moving, rippling, sliding or trimming a clip carries its animation with it
   and never re-times the motion.
3. **Evaluation is pure and shared.** `formats/src/animate.ts` holds the
   easing and interpolation math with no DOM and no Node APIs, so the engine,
   the renderer and the UI graph editor all agree on every value.

Easing: `hold` (step), `linear`, `ease_in`, `ease_out`, `ease_in_out` (the
standard cubic-bezier pairs) and `bezier` with author-supplied handles. The
bezier solver bisects x(u) for u, then reads y(u) — 32 iterations, well under
a display pixel. Outside the keyframe range the nearest key's value holds,
matching After Effects.

## Effects that produce motion

| Effect | Params | Notes |
|---|---|---|
| `transform` | anchorX, anchorY (fractions of the layer, default 0.5 = centre), x, y (output px from the anchor), scale (%), rotation (deg), opacity (%) | scale/rotation/opacity render in the clip's filter chain; **x/y ride the compositing overlay** so animated position can be an expression of time |
| `text.basic` | text, fontSize, color, x, y, opacity, borderWidth, borderColor, fontFile | drawn with `drawtext` onto a transparent canvas; position/size/alpha are emitted as expressions |
| `text.animator` | selectorStart/End/Offset/Units/Shape/EaseHigh/EaseLow · x, y, scale, rotation, opacity, tracking, fillColor | After Effects' per-character engine — the selector's amount per character scales the property deltas. See `docs/engineering/motion.md` |
| `shape.basic` | shape, width, height, x, y, rotation, opacity, fill/stroke colour + width, per-corner radii, points, innerRadius | a generated RGBA raster composited by an overlay; **x/y/rotation are expressions, opacity is sendcmd**, the rest lives in the raster |
| `color.*`, `key.ultra` | see `docs/engineering/color.md` | animatable in preview; export support varies (below) |

Clips also carry an optional `blend` (39 modes, Photoshop/AE names mapped onto
ffmpeg `blend`). A blended layer pads to full frame first — `blend` requires
matching input sizes — then composites in place of the overlay, as the TOP
operand: ffmpeg's first `blend` input is the top layer, the composite below it
the second. See `docs/engineering/rendering.md` for that contract, for the
`format=yuv420p` the blended result needs, and for why the export gates the
blend with an overlay instead of `enable`.

Crop geometry lives in the same file: a crop reveals what is behind it (the
fit runs on the uncropped source), and `crop.zoom` is the opt-in
scale-to-fill.

Virtual media kinds: `adjustment` (fx apply to everything below), `text` (a
title layer with no source file) and `shape` (a parametric shape layer). All
three are singletons per document, minted on first use by
`add_adjustment_clip` / `add_text_clip` / `add_shape_clip`.

## Preview vs export — the honest difference

**The frame server animates everything, exactly.** It renders one static frame
per request, so it simply evaluates every animated param at that time and
builds a normal filter graph. There is no filter limitation.

**Export is constrained by what ffmpeg can vary over time**, and takes three
different routes depending on the parameter:

1. **Expressions** — options that accept an expression of `t` and are
   evaluated per frame: overlay `x`/`y` (transform position) and drawtext's
   `x`/`y`/`fontsize`/`alpha`. `keyframeExpr()` compiles a curve into nested
   `if()` branches; hold and linear segments map directly, eased segments are
   subdivided into 8 linear pieces (smooth curve, bounded expression instead
   of one branch per frame).
2. **sendcmd** — options ffmpeg marks runtime-commandable (the `T` flag in
   `ffmpeg -h filter=…`): `eq` (contrast, saturation), `colorbalance` (tint
   and all nine colour-wheel params), `chromakey` (similarity, blend), `gblur`,
   `hue`. `buildSendcmdScript()` samples the curve at the sequence frame rate
   and de-duplicates consecutive identical values, so held segments cost
   nothing. Because an animated param must have its filter present from frame
   one, `animatedEffectPlan()` force-emits those filters (seeded at t=0) with
   `filter@instance` names for sendcmd to address.

   `sendcmd` reaches filters ANYWHERE in the same filtergraph, not just the
   chain it sits in — measured, and the shape layer's opacity depends on it
   (the mixer lives inside the shape's own branch while the script rides the
   clip chain).

   Two flags shape how a param joins this lane:
   - `inline` — the effect's own builder ALREADY emits the filter under the
     instance name, so the plan only registers the command target. Used where
     the filter must stay at a specific place in the chain: Ultra Key's
     `chromakey` has to be the first step, not appended after the spill
     suppression.
   - `fixed` — extra static options emitted with a force-emitted slot, for
     options sendcmd cannot set. `gblur` needs `planes=8` to blur the alpha
     plane only; sendcmd can vary `sigma`, but not which planes.
3. **Baked, and said out loud** — everything else (e.g. `vignette`, `curves`,
   `lut3d`, transform scale/rotation/opacity, and the whole of
   `color.hue_curves` / `color.hsl_secondary` / the Ultra Key matte group).
   The value at the clip midpoint is used and the parameter is listed in
   `ExportResult.warnings` as `animation baked: <effect>.<param> (…)`. It is
   never silently wrong.

There is a fourth outcome, used exactly once: **not rendered, and said out
loud** — per-character rotation, which no arrangement of `drawtext` can
express. It is stored, keyframable and reported, never silently dropped.

The general fix for categories 3 and 4 is per-frame rendering through the
compositor (engine-rs milestones 2–3), which removes the ffmpeg-filter
constraint entirely. Until then, the split above is the contract.

### Which lane each param takes

| Effect | Param(s) | Export lane |
|---|---|---|
| `transform` | x, y | expression (overlay) |
| `transform` | scale, rotation, opacity | baked + warned |
| `text.basic` | opacity, x, y, fontSize | expression (drawtext) |
| `text.basic` | everything else | baked + warned |
| `text.animator` | the selector (start/end/offset) and x, y, scale, opacity, tracking | expression (drawtext, via a sampled + compressed series — see motion.md) |
| `text.animator` | fillColor | baked at the clip midpoint + warned (`fontcolor` is not an expression) |
| `text.animator` | rotation | **not rendered** + warned (drawtext cannot rotate one glyph) |
| `shape.basic` | x, y | expression (the shape's own overlay) |
| `shape.basic` | rotation | expression (`rotate`'s `a`, degrees → radians) |
| `shape.basic` | opacity | sendcmd (`colorchannelmixer`, **inline**) |
| `shape.basic` | size, colours, stroke, radii, points, innerRadius | baked + warned (they live in the generated raster) |
| `color.basic` | contrast, saturation | sendcmd (`eq`) |
| `color.basic` | tint | sendcmd (`colorbalance`) |
| `color.basic` | temperature, exposure | baked + warned |
| `color.wheels` | all nine | sendcmd (`colorbalance`) |
| `key.ultra` | tolerance, softness | sendcmd (`chromakey`, **inline**) |
| `key.ultra` | soften | sendcmd (`gblur`, **fixed** `planes=8`) |
| `key.ultra` | the rest of the matte + spill groups | baked + warned |
| `color.hue_curves` | all 18 nodes | baked + warned (the curve is a generated LUT) |
| `color.hsl_secondary` | all | baked + warned (the correction lives in a masked sub-branch, so a whole-frame filter instance appended by sendcmd would be wrong) |
| `color.lut`, `color.creative`, `color.curves`, `color.vignette` | all | baked + warned |

Generated LUTs travel out of `animatedEffectPlan` in `plan.luts` exactly as
they do from `buildEffect`, so a baked-and-warned LUT effect still renders its
static value correctly in the export graph.

## Edit ops

- `set_animation { effect, param, keyframes[] }` — creates or REPLACES the
  curve for that (effect, param); an empty array removes it. Keys are sorted;
  duplicate times and unknown params are rejected.
- `remove_animation { animation }`
- `add_text_clip { track, start, text, dur?, fontSize?, color?, x?, y? }`
- `add_shape_clip { track, start, shape, dur?, width?, height?, x?, y?,
  rotation?, opacity?, fill/stroke, radius?, points?, innerRadius? }`
- `add_text_animator { clip, selector…, x?, y?, scale?, rotation?, opacity?,
  tracking?, fillColor? }` — keyframe `selectorOffset` for kinetic type
- `add_kinetic_captions { track, style, words[], … }` — expands into real
  per-word text layers (the eight ASS caption styles are untouched)
- `add_adjustment_clip { track, start, dur? }`
- `set_clip_props { …, blend }` — `null` or `'normal'` clears it.

`remove_effect` sweeps animations that targeted it, so orphans cannot
accumulate.

## Reading animations back

`get_summary`'s `TimelineSummary.animations` lists each animation with its
effect, param, the clip carrying it (for timeline placement) and keyframes as
`{ atSeconds, value, ease }` — enough for a keyframe editor to draw lanes
without fetching the whole document.
