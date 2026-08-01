# Writing a `.sgfx` effect

Drop a `.sgfx` (or `.sgfx.json`) file in your effects folder and it appears in
the app, in `describe_capabilities`, and in Claude's vocabulary — keyframable,
with no code change.

**Where the folder is**

- `SANGAM_SGFX_DIR` if you set it, otherwise
- `<userData>/effects` — the app prints the resolved path at boot:
  `sangam: 3 .sgfx effect(s) from /home/you/.config/Sangam/effects`

One level of subfolder is read, so `effects/my-pack/thing.sgfx` works.

**If your effect does not appear, the app already told you why.** Every refused
manifest is named in that boot line with its file and a code, and the same list
comes back from `describe_capabilities` under `effects.effectsFolder.rejected`.

## The shape

```jsonc
{
  "id": "category.name",        // must look like this; lowercase, one dot
  "name": "Human Name",
  "category": "stylize",
  "purpose": "One line. Claude reads this to decide when to reach for it.",
  "params": [
    { "id": "amount", "type": "number", "min": 0, "max": 100,
      "default": 50, "unit": "%", "purpose": "What it does" }
  ],
  "ffmpeg": [
    { "when": { "param": "amount", "gt": 0 },
      "filter": "eq=saturation=${amount}/100" }
  ],
  "ffmpegNote": "Anything it cannot do. Shown to users and to Claude."
}
```

`stage` is optional and defaults to `"clip"` — the effect runs on the source,
before the fit, crop and mask. Use `"post_geometry"` for a layer style that
needs the layer's silhouette (a drop shadow); it then runs after the crop and
mask and before the transform.

## Two step shapes

**Linear** — `{ "filter": "..." }`. Joins the clip's filter chain.

**Graph** — `{ "branch": "...", "merge": {...} }`. The layer is split, `branch`
runs on the copy, and `merge` puts them back together:

```jsonc
{ "branch": "gblur=sigma=${radius}:steps=2",
  "merge": { "kind": "blend", "mode": "screen", "opacity": "${amount}/100" } }
```

`merge.kind` is `"blend"` (with `mode` from ffmpeg's blend list and an optional
`opacity` template) or `"overlay"` (with `"under": true` to put the branch
*behind* the layer — that is what a drop shadow is).

A branch copies the stream it is applied to. It cannot pull in a second clip,
so compound blur and displacement map are not expressible this way.

## What you may NOT do, and why

A manifest becomes an ffmpeg filtergraph string, and ffmpeg has filters that
read and write files. So:

- Only `${paramId}` for params you declared. An unknown reference is refused at
  load, naming your file.
- Param types are `number`, `color` and `choice`. **There is no free-text
  param**, because a `string` in a filtergraph is the injection this format
  exists to prevent. `string` and `path` are refused at load.
- Values are rendered by their TYPE: numbers clamped to your declared range and
  printed fixed-precision, colours matched against `0xRRGGBB`, choices checked
  against your list. Nothing is interpolated as text.
- Guards are structured — `{ "param": "x", "gt": 0 }`, exactly one of
  `gt` / `lt` / `eq` / `ne`. There is no expression language.
- You may not redefine a built-in id. Otherwise the same project would render
  one way on your machine and another way everywhere else.

## Sharing one

An effect loaded from your folder is marked with a `source` in
`describe_capabilities`, and an export made on a machine that does not have it
**warns by name** rather than silently dropping it. Send the `.sgfx` alongside
the project.
