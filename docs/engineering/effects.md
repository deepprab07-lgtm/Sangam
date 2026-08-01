# Effects — the `.sgfx` format, and where an effect runs

Two kinds of effect exist, and the split is deliberate:

- **Hand-written**, in `engine/src/render/effects.ts`. Fifteen of them. These
  are the ones that need real TypeScript: generated `.cube` LUTs
  (`color.hue_curves`, `color.hsl_secondary`), rasterized PNGs
  (`shape.basic`), escaped free text (`text.basic`), a multi-stage key
  (`key.ultra`).
- **`.sgfx` manifests**, in `engine/src/render/sgfx-builtin.ts`. Eighteen.
  Data, not code. The 45th costs what the 5th did — no new op, no new tool, no
  renderer change, and `describe_capabilities` picks it up for free.

`allEffectSpecs()` folds both into one catalogue. **Read that, never
`EFFECT_CATALOG` directly** — fourteen `.sgfx` effects once shipped rendering
correctly and invisible to Claude because `capabilities.ts` read the
hand-written array.

## Why a manifest is not a template

A manifest becomes an ffmpeg filtergraph string, and ffmpeg's graph syntax uses
`,` `;` `[` `]` `=` `:` as structure. A value interpolated carelessly can close
one filter and open another — and ffmpeg has filters that read and write files
(`movie`, `lut3d`, `ass`). A `.sgfx` from someone else, or a colour typed by a
user, is therefore an injection surface.

Three rules, enforced in `sgfx.ts`:

1. A template may only reference `${paramId}` for a param the manifest
   declares. Unknown reference → **load-time** error naming the manifest.
2. Every value is rendered by its declared TYPE, never `String(v)`. Numbers are
   clamped to the range and printed fixed-precision; colours must match
   `^0x[0-9a-f]{6}$` after normalising; choices must be one of the literals.
   **There is no free-text param type that reaches a filter string** —
   `string` and `path` are refused at load.
3. The rendered value is checked against a conservative allow-list
   (`SAFE_VALUE`) as a backstop, so a bug in a formatter cannot become an
   injection.

Guards are structured (`{param, gt: 5}`), not expressions, for the same reason:
an expression language is another parser to get wrong. Every template on a step
is checked, not just the body — a merge's `opacity` is interpolated exactly like
a filter and is exactly as much of a surface.

## Two step shapes

**Linear** — `{ filter }`. Joins the clip's chain with `,`. Most effects.

**Graph** — `{ branch, merge }`. The layer is split, `branch` runs on the copy,
and `merge` recombines:

```
split=2[La][Lc];[Lc]<branch>[Lp];[La][Lp]blend=all_mode=screen:all_opacity=0.7
```

`merge` is either `{ kind: 'blend', mode, opacity? }` — `mode` from an
enumerated list, because it reaches the filter string as text — or
`{ kind: 'overlay', under? }`. `under: true` makes the BRANCH the base and the
untouched layer composite over it, which is the entire difference between a
drop shadow and a smear on top.

The emitted string is still one entry in `steps[]`, and the last chain in it
carries no output label, so whatever the caller appends (`,nextFilter…[out]`)
continues from it. Nothing upstream had to learn a new shape — this is the same
trick `hslSecondaryBuild` and the Ultra Key already used by hand.

Labels are `sx_<effectId>_<scope>_<n>`, and **`scope` is not optional**: two
clips carrying the same effect id land in one `filter_complex`, and duplicate
labels make ffmpeg reject the whole graph.

What a branch **cannot** do is pull in a second clip — it copies the stream it
is applied to. That is why outer stroke, displacement map and compound blur are
still absent rather than approximated.

## Three stages

`SgfxManifest.stage` decides where in the layer pipeline an effect runs.

| stage | when | what belongs there |
|---|---|---|
| `'clip'` (default) | on the source, before the fit/crop/mask | grades, blurs, keys — properties of the footage |
| `'post_geometry'` | after fit, crop and mask; before the transform | layer styles |
| (`transform`) | after everything | its own thing, handled by name because it existed first |

**A drop shadow has to be `post_geometry` or it is useless.** At clip stage it
sees a full-frame opaque picture — no silhouette to cast — and the rounded crop
that WOULD give it one has not happened yet, so it rendered nothing and the crop
then discarded the nothing. Being before the transform is also deliberate: the
shadow scales and rotates with the layer instead of sliding around underneath.

Both the frame server (`styleSteps()`) and the export (`bucketFor()`) route by
stage. They are separate functions building separate graphs, so
`engine/test/sgfx.test.ts` measures a shadow **out of an encoded file** as well
as out of a preview frame.

## Animation and export

`.sgfx` params are not in `ANIMATABLE`, so `exportLane` reports **`baked`**:
an export takes the clip-midpoint value and names the param in its warnings.
That is correct rather than a gap — sendcmd addresses filters by position in a
chain, and a branch's filters live in sub-chains it cannot reach.

## Two bugs worth keeping

**The magenta glow.** The bright pass was `lutyuv=y=if(gt(val,T),val,0)`, which
zeroes a dark pixel's LUMA and leaves its CHROMA untouched. Screened back, a
night scene came out violently magenta — mean per-pixel chroma up **122** on the
sample clip. Over `testsrc2` bars the same filter looked like a perfectly
reasonable bloom. It is now `lutrgb` gating each channel against itself.
This is the argument for `assets/sample/mountain-road.mp4` in one bug: the
failure was invisible on a diagnostic pattern and unmistakable on real footage.

**The pad that outlived its size.** The drop shadow's offset is a pad-then-crop
pair whose geometry is `iw`-relative, and `pad` evaluates `w`/`h` at CONFIG
time. With a buffering `gblur` between the branch's head and the pad, a graph
reinitialisation (the fitted size of the 1916-wide sample lands a pixel
differently once a real frame arrives) left the pad configured for the old size:

```
Input area 18:18:657:377 not within the padded area 0:0:656:376
```

Moving the shift BEFORE the blur fixes it and costs nothing — a blur is
translation-invariant. The general lesson: **do not put a size-changing,
`iw`-relative filter downstream of a buffering one in a branch.**
