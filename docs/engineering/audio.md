# Audio — clip gain, music ducking, loudness on export

Doc 01 §6: *"Music ducking & loudness — dialogue-aware auto-duck with editable
keyframes; one-click −14 LUFS (YouTube) / −23 LUFS (broadcast) normalization on
export. Table stakes done right."*

Curve maths: `engine/src/ducking.ts`. The op: `duck_audio` in
`engine/src/ops.ts`. Rendering: `audioGainSteps` and `loudnormSteps` in
`engine/src/render/ffmpeg.ts`. Tests: `engine/test/ducking.test.ts`.

## `audio.gain` — a keyframable gain, in dB

Before this, a clip had one number for sound: `clip.volume`, a linear 0..2
multiplier, and nothing could animate it — `doc.animations` drives **effect
params**, and volume is not an effect param. So ducking needed a gain that is
an effect:

```jsonc
{ "id": "fx_…", "type": "audio.gain", "params": { "gain": 0 } }   // dB, 0 = unity
```

- It draws nothing, so `buildEffect` ignores it (the unknown-type path) and no
  video chain changes. Its entire rendering is in the export's **audio** pass.
- It stacks with `clip.volume` rather than replacing it: volume is the user's
  own level, gain is what a process (ducking, a fader move) writes.
- Several `audio.gain` effects on one clip **sum in dB**, which is what
  stacking gains means.
- **dB, not linear**, because that is the unit the depth of a duck is argued
  about in, and because `evaluateKeyframes` interpolates linearly — so a
  `linear` ease on a dB curve *is* a constant-dB-per-second fade, which is what
  a fade should sound like.

### How it renders

Static: one `volume=<factor>`. Animated: the **same filter with an expression**,
because ffmpeg's `volume` re-evaluates its option per frame under `eval=frame`:

```
volume='pow(10\,(<keyframeExpr>)/20)':eval=frame
```

`keyframeExpr` (the one `transform` position already uses) compiles the dB
curve into a piecewise expression over `t`; `pow(10, dB/20)` turns it into the
linear factor. So a ducked export is **exact**, not sendcmd-stepped, and
`audio.gain.gain` is registered in `EXPRESSION_DRIVEN` so it is never reported
as baked in `ExportResult.warnings`.

The steps go in after `asetpts=PTS-STARTPTS` and the atempo chain, so `t` is
clip-relative timeline seconds — the timebase keyframes are stored in. Inside a
transition window the chain reads `dur/2` of handle *before* the clip's own
start, so the curve is shifted by exactly that much (`leadInSeconds`).

## `duck_audio` — the dialogue-aware duck

```ts
{ op: 'duck_audio', clip, speech, duckDb?, baseDb?,
  attackSeconds?, releaseSeconds?, leadSeconds?, holdSeconds?, mergeGapSeconds? }
```

It writes an `audio.gain` effect and a `gain` animation onto the **music** clip
and stops. That is the whole feature: the result is an ordinary effect and an
ordinary keyframe curve, so the user drags the keys in the Motion workspace
afterwards, Claude reads them with `get_timeline`, and **nothing is baked into
a rendered stem**. A ducker whose output is a new audio file is a ducker you
cannot argue with, which is exactly the complaint people have about automatic
ducking.

Re-running is idempotent: one `audio.gain` per clip (the same one-effect-per-
type slot discipline the Color workspace uses), and the animation is replaced,
not stacked — so a second pass at a different depth re-dials rather than
multiplying two gains together.

### Where "where is the speech" comes from

Nowhere new, deliberately. `speech` is a list of sequence-time ranges, and
`engine/src/ducking.ts` ships the two adapters:

- `speechFromWords(words)` — the word list `transcribe` already emits. (Words
  are in *source* time; map them with `remapWordsToTimeline` first, as the
  caption path does.)
- `speechFromSilences(silences, durationSeconds)` — the complement of what
  `sangam_ai.silence` already emits, for a dialogue track with no transcript.

Building a third speech detector would give the product two answers to the same
question, and the transcript is the better one anyway: it knows about words,
not just energy.

### The numbers, and why

Every one of them is a parameter of the op — a user who disagrees changes a
number instead of turning the feature off.

| knob | default | why |
|---|---|---|
| `duckDb` | **−12 dB** | Broadcast practice is 10–15 dB under dialogue. −12 leaves the bed clearly audible (−20 reads as "the music stopped") and still wins the intelligibility fight on a phone speaker, which is where the wedge's audience listens. |
| `baseDb` | **0 dB** | Between phrases the music is whatever the user already set with clip volume. Ducking must never quietly re-mix the un-ducked level. |
| `attackSeconds` | **0.25 s** | Fast enough that the first syllable is not buried, slow enough not to click. Under ~0.1 s a gain step on music is audible as a pump. |
| `releaseSeconds` | **0.6 s** | Coming back up is where a bad ducker announces itself. **Always longer than the attack** — the asymmetry is what makes it read as "the music breathed" rather than "something switched". |
| `leadSeconds` | **0.15 s** | Start dropping *before* the phrase, so the duck is complete when the voice arrives instead of chasing it. |
| `holdSeconds` | **0.25 s** | Stay down briefly past the last word: trailing consonants and room tail live there. |
| `mergeGapSeconds` | **1.2 s** | A pause shorter than this is a breath, not a break. Riding the music up and down inside a sentence is the single most annoying failure mode of automatic ducking. |

### The curve

1. Merge speech ranges closer together than `mergeGapSeconds`.
2. Expand each by `leadSeconds` before and `holdSeconds` after.
3. **Merge again** wherever two expanded windows are closer than
   `releaseSeconds + attackSeconds`. Without this second pass the curve rises
   and immediately falls between two nearby phrases — the pump the first merge
   was supposed to prevent, reintroduced by the expansion.
4. Emit `linear` keyframes: base → duck over the attack, hold at duck, duck →
   base over the release. Times are clamped into the clip and quantised onto the
   document's millisecond grid, then collapsed — two keyframes on one instant is
   a validation error, and clamping at a clip edge really can produce them.

Edge behaviour that is deliberate:

- A phrase that starts **before the clip does** puts the first keyframe at 0 with
  the ducked value: `evaluateKeyframes` holds the first value backwards, so the
  music comes in already under the voice, which is correct.
- A release running past the clip end is written as the partial value at the
  clip end, not truncated to the floor.
- A phrase shorter than the attack reaches the floor at its own end.
- **No overlap at all** → no keyframes; the op creates the effect at `baseDb`,
  removes any stale curve, and warns *"no dialogue overlaps clip …"* instead of
  writing a flat animation nobody asked for.

Errors: `duck.no_audio` (the clip's media has no audio stream),
`duck.no_speech` (empty ranges), `duck.bad_params` (non-finite, or a gain
outside −60..+12 dB), `track.locked`.

### Proven in the file, not just the document

`engine/test/ducking.test.ts` exports a steady 440 Hz tone twice — once flat,
once ducked — and measures both with `volumedetect`: 9–15 dB down inside the
duck, within 1.5 dB of the flat level either side, and
`ExportResult.warnings` empty (nothing baked). A ducker whose keyframes look
right in the document and do nothing to the audio is the failure this catches.

## Loudness normalization on export

`ExportRequest.loudnessTargetLufs` (with `loudnessTruePeakDb`, default −1.0)
appends `loudnorm=I=<target>:TP=<tp>:LRA=11` to the **mixed programme**, after
everything else — integrated loudness is a property of the finished piece.
Targets worth naming: **−14** (YouTube / Spotify), **−16** (Apple Podcasts),
**−23** (EBU R128 broadcast).

Two honest details:

- **It is single-pass (dynamic) `loudnorm`.** It hits the target without a
  measurement round trip, at the cost of some level movement within the piece.
  The two-pass measured version — exact integrated loudness, no dynamics —
  already exists per-file in `sangam_ai.voice`, which is the right tool for a
  dialogue stem before it reaches the timeline.
- **`aresample` is not optional.** `loudnorm` runs at 192 kHz internally and
  emits at that rate; without resampling back the encoder gets a stream at a
  rate the container was never told about.

An impossible target is a `render.bad_params` `RenderError` thrown before
ffmpeg is spawned (valid range −40..−5 LUFS, true peak −9..0 dBTP).

## Wired

- **`duck_audio` rides `apply_edits`** — it is an op, not a tool, in the
  desktop host, the standalone MCP server and the live proxy. `speech[]` takes
  seconds or `{num,den}` like every other time on the wire; the seven tuning
  knobs are plain numbers and are OMITTED when not supplied, so the defaults
  above are the engine's, in one place. An empty `speech` list is deliberately
  allowed through the wire schema so the caller gets the engine's coded
  `duck.no_speech` instead of a generic "invalid edit op at index 0".
- **`loudnessTargetLufs` + `loudnessTruePeakDb` on `start_export`** — through
  `commands.ts`, the host handler, `ProjectSession.startExport` and both MCP
  `start_export` schemas (range-checked −40..−5 LUFS / −9..0 dBTP on the wire,
  and again in the renderer before ffmpeg is spawned).
- **UI:** a Loudness row in the Export workspace's Audio section, offering
  **Off** (default), **YouTube / Spotify (−14 LUFS)**, **Apple Podcasts
  (−16 LUFS)** and **Broadcast / EBU R128 (−23 LUFS)**. Named by WHERE they are
  the standard, not by their number — nobody picks "−14" on purpose, they pick
  "YouTube" — and the hint under it says it is single-pass and points at Voice
  Enhance for an exact measured result. Off is the default because an export
  must never quietly re-level someone's mix.

Both are covered end to end rather than in the document only: the host test
exports with `loudnessTargetLufs: -14` and measures the encoded file with
`ebur128`, and drives `duck_audio` through `apply_edits` to assert the curve's
floor really is the depth that was asked for.

---

# The mixer — faders, pan, track effects and submixes

`feature-spec.md` §12.10, whose first two rows were the fader and the bus, and
whose framing is the reason all of it landed in one wave: *"Part 7 lists six
missing processors. This is the architecture that makes processors worth
having."* An EQ you can only put on a clip is a toy, and a bus with nothing to
put on it is plumbing.

Format: `Track.gainDb / pan / fx / output / bus`. Op: `set_track_props` (plus
`add_track { bus: true }`). Rendering: `engine/src/render/audio-fx.ts` and the
audio pass of `exportSequence`. Tests: `engine/test/mixer.test.ts`.

## The graph

```
clips of a track ──amix──▶ track fx ─▶ fader ─▶ pan ──▶ bus ──▶ master
```

Before this, every clip's audio went straight into ONE flat `amix` and a track
had mute/solo/lock/target and no level at all. The shape changed for every
project, including one with no mixer settings — and that is fine, because a
`normalize=0` amix is addition and addition is associative. It is also why
`mixer.test.ts` measures **levels out of the encoded file** with `volumedetect`
rather than comparing filter strings: pinning the graph text would pin the
implementation and prove nothing about the sound.

Each stage is skipped when it would be a no-op, so an untouched track adds one
`anull` and nothing else.

## `gainDb` is dB; `Clip.volume` is linear

Deliberately different names for deliberately different units. A fader is read
in dB by every mixer anyone has used, and `audio.gain` is already dB, so they
sum naturally. `Clip.volume` stays a linear 0..2 multiplier because it is clip
GAIN rather than a fader, and changing its meaning would silently re-level
every project ever saved. The MCP schema says so where a caller reads it.

Setting a fader to exactly 0 dB **deletes** the field rather than storing a
zero — the mixer fields are additive, so absent has to keep meaning unity.

## Pan is constant power

`pan=stereo|c0=…|c1=…` with the sin/cos law, so L² + R² is constant across the
sweep. A linear pan loses 3 dB in the middle, which means a bed panned to
centre quietly drops under the dialogue — a real complaint about several NLEs
and a one-line thing to get right. `pan` rather than `stereotools` because it
is a channel matrix present in every LGPL build and the coefficients are
readable in a `SANGAM_DUMP_FILTERS=1` dump.

## Buses

A submix is an audio track with `bus: true`. It **holds no clips** — the check
lives in `assertUnlocked`, which every clip-placing op already calls, so it is
one gate rather than ten. A track routes into one with
`set_track_props { output }`; `null` means the master mix.

Cycles are refused **where the route is set**, by walking the chain the
assignment would create (`track.output_cycle`). That is what lets `routeOrder()`
topologically sort at render time with no cycle detection of its own — the same
reasoning as the rig's "cycles are impossible by construction". A bus feeding a
bus is fine and is built innermost first.

Coded refusals: `track.bus_no_clips` · `track.bus_has_clips` (converting a lane
that already carries clips) · `track.bus_not_audio` · `track.bus_in_use`
(un-bussing something that still receives) · `track.output_not_bus` ·
`track.output_cycle` · `track.bad_gain` · `track.bad_pan`.

## The processors

`audio.eq` (high-pass + low shelf + mid bell with frequency and Q + high shelf,
as `highpass`/`bass`/`equalizer`/`treble`) · `audio.compressor` (`acompressor`)
· `audio.limiter` (`alimiter`) · `audio.pan`. All LGPL ffmpeg built-ins, no
extra library, no licence question.

**Threshold is in dB here even though `acompressor` wants a linear amplitude.**
The conversion happens in the renderer; a knob whose numbers mean nothing to
anyone who has used a compressor is not a knob.

**Only `audio.gain` is keyframable.** The processors read their options once at
graph build, so an animated param on one is resolved at the clip midpoint and
lands in the export warnings by name. `exportLane` reports them as `baked`
automatically — and the code now makes that TRUE rather than ignoring the curve
altogether, which is what it would have done by default.

A non-audio effect in a track's `fx` is **named in the export warnings**, not
silently skipped: the op accepts any effect id, and dropping a colour grade
into an audio chain is a mistake somebody will make.

## In the app

The timeline track header grows a **second row** — a fader field, a pan field
and a route picker — on an audio track at LARGE height. Not three more icons:
the header is 132px and already carries four controls, and the height control
was already the way to ask for more room. It goes out as the same
`set_track_props` ops Claude sends.

## Still missing (§12.10)

Automation modes, channel mapping, Essential-Sound-style clip tagging, music
remix to a duration, de-esser/de-hum/de-reverb, microphone recording, audio
scrubbing, per-clip loudness normalisation, VST3 hosting. Live loudness METERS
need a playback engine that does not exist yet — `libebur128` is in the stack
and export-time normalisation already uses it, but a meter needs the audio to
be flowing.
