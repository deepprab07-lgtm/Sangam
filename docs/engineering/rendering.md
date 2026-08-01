# Rendering — the compositing contract

What the frame server and the export pipeline agree on, and where they
deliberately differ. The animation half of the story lives in
`docs/engineering/animation.md`, the colour half in `docs/engineering/color.md`;
this file is the layer geometry, the blend semantics and the failure
behaviour. The implementation is `engine/src/render/ffmpeg.ts`.

## Per-layer evaluation order

Video tracks composite bottom-up onto a black canvas at the sequence size.
Each layer runs:

```
retime (setpts / speed) → crop-before-fit (zoom only) → effects →
  FIT scale → crop → rounded corners → feather → shape mask →
  overlay (or blend) at the transform offset
```

**The fit happens before the crop.** A crop takes a bite out of the layer
where it sits and reveals whatever is behind it — the layer below, or black.
That is what Premiere's Crop does and what Doc 01 §4.8 asks for.

Mechanically the crop is *cut → round → put back*: `crop` to the kept
rectangle (which, after the fit, is already in output pixels — the same
pixels the radius and feather are authored in), the rounded-corner alpha
mask, then `pad` back into a transparent canvas the size of the fitted layer
at the offset the rectangle was cut from, so the centred overlay puts it back
exactly where it was. The original width is recovered as
`iw / (1 - left - right)`; the crop truncates to whole pixels, so this can
land one pixel short on odd sizes.

The feather is a blur of the alpha plane only, and it needs transparent
pixels to roll off into. A cut edge supplies them for free (that is the pad
above); a radius-only crop has none, because the layer edge *is* the frame
edge, so a symmetric margin is added first. Symmetric, so the centred overlay
is unaffected.

### `crop.zoom` — the opt-in that used to be mandatory

`crop.zoom: true` restores the old behaviour: crop first, let the fit scale
the remainder back up to fill the frame. This is Doc 01 §4.8's
"zoom-to-fill". It is additive to `.sangam` v1 and defaults to false.

Until this was split out, *every* crop zoomed — golden case
`goldens/cases/02-crop.mjs` shows a clip cropped to 70%×80% filling the whole
frame. The golden was re-recorded when the default changed.

Two consequences worth knowing:

- **Inside a transition window** the reveal cannot show the layer below:
  `xfade` requires `yuv420p` and flattens alpha, so the cropped-away area
  lands as black there.
- **The Rust compositor** (`engine-rs/src/compose.rs`, `SANGAM_RUST_FRAMES=1`)
  crops before the fit, i.e. it implements the zoom path. The TypeScript
  renderer therefore hands it only zoom crops and falls back to ffmpeg for a
  revealing one, until engine-rs milestone 3 teaches it the reveal order.

## Track mattes — cutting a layer with another layer

`Clip.trackMatte { source, mode }` cuts the layer with the rendered result of
another clip in the same sequence. Four modes: `alpha`, `luma` and the
`_inverted` variant of each.

The matte source is put through **the same pipeline as any layer** — its own
retime, crop, effects, fit, mask and transform — and only then reduced to a
matte:

```
matte source → …full layer pipeline… → pad to sequence →
  alphaextract (alpha modes) | format=gray (luma modes) →
  negate (…_inverted) → [mt]
target layer  → …full layer pipeline… → pad to sequence → yuva444p → [mb]
[mb][mt] alphamerge → the layer that composites
```

That the matte runs the whole pipeline is the feature, not an implementation
detail: a matte you can blur, grade, transform and keyframe is what makes
"text filled with footage" and the shape-driven reveal one mechanism instead
of five. `alphamerge` requires both inputs at exactly the same size, which is
why both sides pad to the sequence box first.

**The matte source stops compositing on its own.** It is above its target by
construction, so drawing it would cover the thing it cuts. Both the frame
server and the export skip it, and the timeline summary says so on the clip
(`mattes: ['c_target']`) — without that, a layer that is on top, unmuted and
full of picture yet draws nothing reads as a rendering bug.

Refused rather than half-rendered, with coded errors: `matte.self`,
`matte.unknown_source`, `matte.other_sequence`, and `matte.chained` (A matted
by B where B is itself matted — the graph composes one matte pass).

**Partial coverage is legal and warns.** A matte shorter than the layer it
cuts leaves the rest uncut; the export names both ranges in `warnings` rather
than letting someone find it in a delivered file.

Two things a reader should not assume:

- The export's matte carries its **own** `setpts` start, not the target's.
  Both are layers on one timeline and `alphamerge` combines them at the same
  timeline instant; making the matte inherit the target's start would silently
  slide an offset matte into alignment and hide the very case the warning is
  about.
- The `pad=w=max(iw\,W)` escaping is load-bearing. In a TypeScript template
  literal `\,` is not an escape it knows, so it collapses to a bare comma,
  ffmpeg's parser splits the filter options there, and the graph dies with
  `No option name near 'max(ih'`. It must be written `\\,` in source. The
  frame server sidesteps this entirely by going through the shared
  `padToSequence()` helper; the export path hand-writes it, and got it wrong
  first.

## Mastering codecs, and keeping alpha

Delivery encoders (x264, NVENC, VP9) sit beside three INTRA codecs — `prores`
(`prores_ks`, all six profiles), `dnxhr` (`dnxhd`, five profiles) and `qtrle`
(lossless QuickTime Animation). All three are ffmpeg's own native encoders, so
nothing here needs `--enable-gpl` or `--enable-nonfree`.

Three rules the export enforces rather than letting ffmpeg discover:

- **mov or mkv only.** ProRes inside an mp4 is a file half the world cannot
  open even where the muxer accepts it.
- **PCM audio** (`pcm_s24le`) alongside a mastering codec. A master whose audio
  is a lossy 192k mix is a contradiction: the point of the file is that nothing
  in it was thrown away.
- **No crf, no bitrate.** An intra codec's rate control IS its profile.
  Passing either would be accepted and ignored, which is worse than absent, so
  the UI hides rate control and the size estimate comes from the profile's
  published data rate.

### Alpha

`alpha: true` keeps transparency instead of compositing onto black, for a lower
third, a logo sting or a keyed subject somebody else will composite. It needs
ProRes at 4444/4444XQ, `qtrle`, or VP9 in WebM; **anything else is refused with
a coded error** rather than written opaque, because "the file arrived flat" is
discovered by the person you sent it to.

Three things had to be true at once, and the first two were not:

1. **The base canvas.** `-f lavfi -i` takes a filtergraph, so the source is
   `color=c=black@0:…,format=yuva444p`. A bare `color=black@0` negotiates to
   `yuv420p` and the transparency is gone before the first overlay sees it.
2. **Every `overlay`.** The filter defaults to `format=yuv420`, which has no
   alpha plane, so each composite flattened what the canvas was carrying — and
   ProRes 4444, qtrle AND VP9 all looked broken for one filter's default.
   Alpha exports pass `:format=yuv444:alpha=straight`; ordinary ones pass
   nothing, so the delivery graph is byte-identical to what it was.
3. **The final `format=`.** One place, `outputPixFmt()`, applied as the last
   filter rather than as `-pix_fmt`: a chain ending in `yuv420p` followed by an
   encoder asked for `yuva444p10le` converts twice and drops the alpha in
   between, leaving a file with an alpha plane and nothing in it.

**Verifying WebM alpha needs `-c:v libvpx-vp9` explicitly.** ffmpeg's native
vp9 decoder ignores the alpha side-stream, `ffprobe` reports the video stream
as plain `yuv420p`, and the only evidence in the container is
`TAG:alpha_mode=1`. A check that trusted the default decoder would have filed a
working feature as broken — this one nearly did.

## Muted tracks contribute nothing

`track.muted` is checked in all five places the renderer walks tracks: the
frame server's `activeVideoClipsAt`, the Rust compose fast path, the
contact-sheet/export video passes and the export's audio pass. On an audio
track that means silence; on a video track it means the layer is not
composited at all, which is Premiere's "toggle track output" eye rather than a
second flag.

That behaviour predates the op that can set it (`set_track_props`, see
`docs/engineering/timeline.md`), so it was unreachable and untested until now.
Golden case `track-mute` is the net: colour bars over a gradient with the top
track muted records the gradient, and the counterfactual was rendered and
looked at rather than assumed.

## Blend modes: which operand is "top"

A clip's `blend` composites it with everything below using ffmpeg's `blend`
filter. **ffmpeg's first input is the top layer and its second is the
bottom** — `vf_blend` writes every formula as `f(A, B)` with `A` = top. So
the graph is `[layer][composite]blend=…`, not the reverse.

The reverse reads upside down for every asymmetric mode (overlay, colour
burn, colour dodge, subtract, hard light, soft light; difference and multiply
are symmetric and hide it), because the layer you just put on top is being
treated as the background. Photoshop/AE — whose vocabulary `BLEND_MODES`
borrows — and `engine-rs/src/compose.rs` both define the layer as the top.

Two things the graph has to do on top of the operand order:

- **`format=yuv420p` immediately after `blend`.** `blend` blends the *alpha*
  plane too. If anything downstream wants an alpha format, format negotiation
  hands `blend` yuva inputs, the mode maps 255 against 255 to something that
  is not 255, and the layer composites at partial strength. Measured: a grain
  extract of two opaque layers came out at exactly 50%.
- **The export cannot gate the blend with `enable`.** A disabled filter
  passes its *first* input through unchanged — which is now the layer, so it
  would cover the whole timeline. The export splits the composite, blends one
  copy, and gates an `overlay` of the result instead (the same pattern
  adjustment layers use).

Blending happens in YUV, not RGB, because that is the format the composite is
already in. It is a known divergence from `compose.rs`, which blends straight
RGBA; the parity test measures mean absolute channel error for that reason.

## Bad input fails loudly

Times are rational by contract (Doc 02 §4). A plain number where a
`{num, den}` belongs made `toSeconds` return NaN, which formatted as the
literal string `"NaN"` inside `setpts=PTS+NaN/TB` — a silently **black**
frame from an ffmpeg process that then **never exited**, i.e. a frozen viewer
with no error at all.

`renderFrame`, `renderScope`, `renderContactSheet` and `exportSequence` now
validate their time inputs up front and throw a `RenderError` carrying a
code:

| code | meaning |
|---|---|
| `render.bad_time` | a time field was not a `{num, den}` rational (the message names the field and what it received) |
| `render.bad_params` | a geometry parameter was not finite — every comparison against NaN is false, so a NaN crop value would otherwise do nothing at all |
| `render.bad_filter` | a built filter expression contained `NaN`/`Infinity`; the graph is checked before ffmpeg is spawned |
| `render.timeout` | ffmpeg exceeded its budget and was killed |
| `render.failed` | ffmpeg exited non-zero |

## Timeouts

Every ffmpeg spawn is bounded, because "hangs forever" is the worst possible
failure for a viewer. The limits differ by job, since an export is
legitimately long:

| job | default | override |
|---|---|---|
| frames, scopes, contact-sheet tiles | 120 s | `SANGAM_FFMPEG_TIMEOUT_MS` |
| exports | 6 h | `SANGAM_FFMPEG_EXPORT_TIMEOUT_MS` |

Both take milliseconds and are read per spawn, so a slow machine can raise
them without a rebuild. A timed-out process is killed with `SIGKILL` (the
failure mode being guarded against is a *stuck* ffmpeg, not a slow one) and
the error carries the tail of the command line.

`SANGAM_FFMPEG` overrides the binary that is executed. It exists so the
timeout can be tested against a process that really does hang, rather than
against a mock.

## `transform` ran before the fit, so scale did nothing

Found by rendering a layer at several scales and **counting pixels**, not by a
test. On a 320×180 sequence with a full-frame layer, the run of layer pixels
across the middle row:

| | before | after |
|---|---|---|
| no transform | 320 | 320 |
| scale 100 | 320 | 320 |
| scale 50 | **320** | 160 |
| scale 25 | **320** | 80 |
| scale 200 | 320 | 320 (fills the frame) |
| rotation 15° | **232** | 320 |
| rotation 45° | **130** | 256 |

`clipSteps` emitted the `transform` effect's `scale=` and `rotate=` into the
CLIP's own filter chain, and `fitFilter` — `force_original_aspect_ratio=
decrease` — ran immediately afterwards and rescaled whatever it was handed to
touch the sequence box. So **scale was entirely dead**, and rotation turned the
layer and then had its grown bounding box shrunk to fit, meaning a rotated
layer came out SMALLER instead of just turned.

Only `x`/`y` survived, because they ride the compositing overlay rather than
this chain, and `opacity`, because `colorchannelmixer` does not change
dimensions. Those two working is most of why nobody noticed: `transform`
demonstrably *did something*.

**The fix** is ordering: `fit → crop → mask → transform → overlay`, in the
frame server, the transition path and the export lane. Crop and mask stay
before the transform deliberately — their geometry is stored in fractions of
the clip's rendered frame, so cutting first is what makes them travel with the
layer when it scales or rotates, which is the After Effects behaviour. Running
the transform last also matches AE, where the layer transform applies after the
effect stack; that is precisely why AE ships a separate Transform *effect* as
the ordering escape hatch.

The transition path's `pad` back to the sequence became grow-then-crop at the
same time, because a scale above 100% makes the layer bigger than the sequence
and `pad` to a smaller size is an ffmpeg error.

**What let it live so long.** Every structural signal was green. The document
was right, the frame was not black, the effect appeared in the filter graph,
and the unit test named "transform scales, offsets and fades a layer" passed —
*vacuously*. It asserted red at x=240 and black at x=20 with scale 50 and
x+80, and both hold whether or not the scale does anything, because a
full-width layer shifted +80px also leaves x=20 black. Two sample points cannot
measure a size. The replacement counts the run, and `goldens/cases/12-transform.mjs`
records four frames — including **scale 200**, the direction nobody tests,
where a fit running afterwards produces a *plausible* picture rather than an
obviously broken one.

## Colour: the fields are reserved, the pipeline is not

The `.sangam` format carries `bitDepth`, `workingSpace`, `outputSpace` and
`linearBlending` on a sequence, and `inputSpace` and `alphaMode` on a media
item. **The ffmpeg lane honours none of them.**

They exist anyway, and the reason is the format rule: the document is final from
day one and only what is underneath changes. Colour is where that really bites.
A project graded in an *undeclared* space cannot be reinterpreted later without
changing how it looks, so the fields have to be in before anybody grades
anything. Reserving them costs a schema revision; adding them afterwards costs
every project made in between.

What this build actually does, stated once and read from `RENDERER_COLOR`:

| | |
|---|---|
| Depth | 8 bits per channel throughout |
| Management | none — values mean whatever the source encoded them as |
| Compositing | **YUV**, which is not merely un-linear. It is further from correct than gamma-space compositing, and it is why the Rust compositor's straight-RGBA path needs a mean-error tolerance to be compared against this one at all |
| Alpha | treated as straight everywhere |

`render/color-policy.ts` turns a document's declarations into the list of ones
being ignored, each naming what happened **instead** and what the user will
see — a log source rendering "flat and washed", a premultiplied logo showing a
"dark fringe". Every export carries that list beside its baked-animation and
dropped-layer warnings, and `describe_capabilities { section: 'color' }` says
plainly: *do not tell a user they have an ACES or HDR pipeline.*

Media the sequence does not read raises nothing — an imported-but-unused log
clip is not a warning about a render that never touched it — and tagging a
source as `rec709`/`unknown`/`straight` is not a deviation, because that is what
the renderer already assumes.

**The order this has to be built in.** Linear blending is the highest-value
single item and it is not the first: it needs the compositor to work in RGB
before "linear" means anything, which is the wgpu path. Input transforms need a
working space to transform *into*. Bit depth above 8 needs the same compositor.
So the sequence is: RGB compositing → a declared working space → linear
blending → input transforms → depth → output transform. Nothing in the ffmpeg
lane can be honestly promised before the first of those.
