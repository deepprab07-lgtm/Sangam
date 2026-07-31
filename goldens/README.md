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

Source media is generated with ffmpeg's `lavfi` sources, deterministically,
on every run — no binaries in git. Expected frames live in
`goldens/expected/` at 320px wide, which is enough to catch geometry,
colour and compositing regressions while keeping the repo small.

## The tolerance, and why it is two numbers

Encoders are not bit-exact across ffmpeg builds, so a strict byte compare
would fail on every machine that is not the one that recorded it. A pure mean
is also wrong: a geometry regression moves whole regions and can hide behind
a small average if the frame is mostly flat.

So a case passes only if **both** hold:

- mean absolute channel error < 3.0, and
- fewer than 2% of channels differ by more than 12 levels.

The second gate is the one that catches a clip drawn in the wrong place.

## Adding a case

Add a file to `goldens/cases/`. It exports `name`, `settings`, a `build(ctx)`
that returns the edit ops, and `frames` — the times to capture. `ctx` carries
the media ids the harness imported for you. Keep cases small and single-
purpose: a case that renders six features tells you something broke, not
what.

## When a case fails

Look at the frame before touching the tolerance. `run.mjs` writes the actual
render next to the expected one in `goldens/actual/` so the two can be opened
side by side. Raising a tolerance to make a test pass is how a rendering net
quietly stops catching anything.
