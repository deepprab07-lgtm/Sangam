# Golden frames

A rendering regression net. Each case builds a small project through the real
edit ops, renders a few frames through the real frame server, and compares
them to committed PNGs.

The point is to catch the class of bug that unit tests structurally cannot:
the filter graph is *valid*, the ops are *correct*, and the picture is still
wrong. Two real bugs this project has already shipped fixes for — captions
that stopped tracking after a cut, and a mask that survived encoding but not
compositing — were invisible to every assertion except looking at the frame.

## Running

```bash
node goldens/run.mjs              # compare against the committed frames
node goldens/run.mjs --update     # re-record (review the diff before committing)
node goldens/run.mjs --case crop  # one case
```

Source media is **committed** to `goldens/media/` (~1.2 MB). Expected frames
live in `goldens/expected/` at 320px wide, which is enough to catch geometry,
colour and compositing regressions while keeping the repo small.

### Why the sources are files and not a `lavfi` command

This paragraph used to read "generated with ffmpeg's `lavfi` sources,
deterministically, on every run — no binaries in git." **The word
"deterministically" was false**, and it cost the suite its whole value.

`gradients=…` leaves `x0`, `y0`, `x1` and `y1` at their default of `-1`,
which means RANDOM: ffmpeg picks fresh gradient endpoints on every
invocation. Three runs of the identical command on the identical ffmpeg
produce three different files. The generated clips were cached in a
gitignored `.work/media/`, so on the machine that recorded the expected
frames everything passed forever — and on any other machine, 25 of the
frames came back with means of 5 to 35 and up to 45% of channels off. Not
codec noise. A different picture.

The suite had therefore **never passed anywhere but the container it was
written in**, and nobody knew, because CI ran only on `main` and pull
requests while the work happened on a branch.

The tell was in the failure list all along: the four `real@*` cases matched
to a mean of **0.00** on a completely different ffmpeg, because they read a
committed file that nothing re-encodes.

`SOURCE_ARGS` in `run.mjs` still records how each clip was made — now with
the endpoints and seed pinned, so it *is* reproducible — and
`--rebuild-sources` re-encodes them. That is a deliberate act: it invalidates
every expected frame, so re-record with `--update` and **look at the images**
before committing.

## The tolerance, and why it is two numbers

Encoders are not bit-exact across ffmpeg builds, so a strict byte compare
would fail on every machine that is not the one that recorded it. A pure mean
is also wrong: a geometry regression moves whole regions and can hide behind
a small average if the frame is mostly flat.

So a case passes only if **both** hold:

- mean absolute channel error < 3.0, and
- fewer than 2% of channels differ by more than 12 levels.

The second gate is the one that catches a clip drawn in the wrong place.

## What is covered

| case | what a wrong frame here would mean |
|---|---|
| `01-cut` | the cut grammar itself: which source frame each clip reads |
| `02-crop` | a crop takes a bite out of the layer in place; it does not zoom |
| `03-captions` | ASS burn-in, styling and word timing through a cut |
| `04-kinetic-text` | per-character animators mid-selector-sweep |
| `05-track-mute` | mute reaches the compositor, not just the button |
| `06-template` | a `.sgt` instantiates with its slots filled |
| `07-track-solo` | solo is its own flag, not a mute of everything else |
| `08-nested-sequence` | a nest renders as its own timeline, conformed not reshaped |
| `09-blend-modes` | blend operand ORDER — the bug that shipped once |
| `10-transition` | a transition is centred on the cut and really mixes two shots |
| `11-color-grade` | a slider moves the picture in the direction it claims |
| `12-transform` | scale and rotation actually reach the layer — the second bug that shipped |
| `13-real-footage` | the same renderer against REAL material: 1916 wide, 24 fps, a dark scene |
| `14-track-matte` | one layer cutting another: the EDGE of the cut, which two sample points cannot see |
| `15-graph-effects` | glow, soft focus and drop shadow on real footage — the class of effect that needs the layer split |
| `16-rig` | one control driving two layers and animating them together — the case for a feature that leaves NO trace in the document |
| `17-devanagari` | the WEDGE: Hindi kinetic captions per akshara, a conjunct kept whole, and Latin + Devanagari in one animated line — failures here (a matra on the wrong side, a dotted circle, tofu) render happily and can only be caught by reading the frame |

Uncovered, and worth adding when someone touches them: speed ramps,
adjustment layers, shape layers, and the Ultra Key.

## The real clip, and why the synthetic sources stay

`assets/sample/mountain-road.mp4` is available to any case as `sample.mp4`, and
new cases should reach for it: it is 1916 wide (not 1920), 24 fps (not 30), and
a dark night scene with fine detail — three things a `testsrc2` pattern cannot
be.

The synthetic sources are NOT going away, because they do a different job.
`09-blend-modes` exists to catch an operand swap, and a swap is unmistakable
over colour bars and invisible over a night sky. A case that cannot be READ
when it fails is not worth recording. So: real footage where the point is
realism, a diagnostic pattern where the point is diagnosis, and both in the net.

## Adding a case

Add a file to `goldens/cases/`. It exports `name`, `settings`, a `build(ctx)`
that returns the edit ops, and `frames` — the times to capture. `ctx` carries
the media ids the harness imported for you. Keep cases small and single-
purpose: a case that renders six features tells you something broke, not
what.

**Look at the frames you record, and check they show what the case claims.**
Recording is not verification — a case whose expected frames were never
inspected pins whatever the renderer did that day, including a bug. Two of
these caught their own mistake that way: `02-crop` was re-recorded when the
crop turned out to zoom, and `10-transition`'s first draft sampled the
"middle" of a crossfade at the instant the window ENDS, and came back showing
one shot alone.

## When a case fails

Look at the frame before touching the tolerance. `run.mjs` writes the actual
render next to the expected one in `goldens/actual/` so the two can be opened
side by side. Raising a tolerance to make a test pass is how a rendering net
quietly stops catching anything.
