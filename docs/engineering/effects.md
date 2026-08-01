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

**A `blend` merge is forced into planar RGB (`gbrap`), by the compiler, not by
the manifest.** ffmpeg's `blend` applies the mode to every plane it is handed;
on YUV that includes U and V, which are centred at 128, so screening a blurred
copy pushes both toward 255 and the whole frame swings violet. A "spotlight"
effect came back purple through the frame server and looked perfect run against
an RGB PNG — which is exactly how it survived a first look. `gbrap` rather than
`gbrp` because a text or shape layer carries alpha, and losing it would make a
glow on a title composite as an opaque rectangle. `overlay` needs none of this:
it composites by alpha and handles YUV correctly.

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

## Loading from a folder

`.sgfx` files are read from `SANGAM_SGFX_DIR`, or `<userData>/effects` when
that is unset — one level of subdirectory, so `effects/my-pack/thing.sgfx`
works. `applySgfxRuntime(userData)` does it at boot in the Electron shell, the
dev host and the standalone MCP server, and every one of them prints the
summary. `examples/effects/` is a working pack plus the author's guide.

The rules, and the reason for each:

- **Nothing throws.** A folder with one broken manifest still loads the other
  nine, and the broken one is named with its file and a code. A loader that
  threw would turn a typo in somebody's effect into an app that will not start.
- **A user manifest may not shadow a built-in** (`sgfx.shadows_builtin`).
  Otherwise `blur.gaussian` means two different things and the same project
  renders differently on another machine with nothing on screen to say so.
- **Where a manifest came from is recorded.** `describe_capabilities` puts a
  `source` on anything not built in, and an `effectsFolder` block carrying the
  directory, the count and every rejection — "my effect does not appear" has to
  be answerable without a log file.
- **Project-local effect folders are deliberately absent.** A `.sangam`
  arriving from someone else must not bring effects the person opening it never
  chose to install.
- **An unknown effect type still renders the picture, minus the effect** — the
  forward-compatibility rule — **and the export warns by name**
  (`isKnownEffectType`). An export that quietly drops a grade is a file
  somebody ships.

`validateManifest` is the boundary, and it checks SHAPE before anything else: a
JSON object with `params: "hi"` would otherwise read `.length` off a string and
sail through.

## Animation and export

`.sgfx` params are not in `ANIMATABLE`, so `exportLane` reports **`baked`**:
an export takes the clip-midpoint value and names the param in its warnings.
That is correct rather than a gap — sendcmd addresses filters by position in a
chain, and a branch's filters live in sub-chains it cannot reach.

## Three bugs worth keeping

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

**The purple spotlight.** A `blend` merge left in YUV screens the chroma
planes. See the note under "Two step shapes" — it is filed there because it is
now a property of the compiler rather than a bug that was fixed once. What
makes it worth repeating: the identical manifest, run against an RGB PNG on the
command line, produced a perfect picture. Prototyping a filter outside the
renderer proves less than it looks like it does.
