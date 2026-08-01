# Timeline grammar — markers, marks, three-point editing, track state

Doc 01 §4.12's checklist, minus the parts that were already built (trim verbs,
razor, speed ramps, adjustment layers, snapping). This file covers the four
that landed together, because they interlock: markers are the third snapping
candidate and the place beat detection puts its answer; sequence marks are the
target range three-point editing consumes; track lock is the gate every
mutating op now routes through.

The document rules (Doc 02 §4) apply to all of it: stable ids, rational time
only, flat maps, additive to `.sangam` v1 — a project written before this
session loads unchanged, and one written after still validates against every
earlier consumer that ignores unknown optional fields.

## Markers

```jsonc
"markers": {
  "mk_7Kd2pQxa": {
    "id": "mk_7Kd2pQxa",
    "time": { "num": 5, "den": 2 },     // sequence time, rational
    "name": "Hook",
    "color": "orange",
    "dur":  { "num": 1, "den": 1 },     // optional — a span marker
    "comment": "punch in here"          // optional
  }
}
```

**Sequence-level only, deliberately.** Premiere has sequence markers and clip
markers. Every job markers do here is a sequence job: a beat grid from
`detect_beats`, chapter points, "fix this" notes, and the fourth snapping
candidate. Clip markers carry a real design constraint that sequence markers
do not — like keyframe animations they must be stored **clip-relative**, or the
first ripple slides every note off its footage — so they arrive later as an
additive optional `clip` field rather than being half-built now with sequence
time. Track-level markers were never on the table: Premiere has none, and a
marker belonging to one lane of a stack is a clip marker wearing a hat.

**One marker per instant.** `validateDocument` rejects two markers at the same
time (`marker.duplicate_time`), comparing rationals by value, so `3/1` and
`6/2` collide. That single rule is what makes a re-run of a beat pass
idempotent instead of destructive.

**No red.** `MARKER_COLORS` is white / cyan / green / yellow / orange / purple
/ blue. Doc 04 gives red to the playhead, primary actions, recording and
Claude presence; a timeline where a marker and the playhead are both red is a
timeline where neither reads. Premiere's palette does include red — we trade
that one swatch for a legible design system, and the schema enum enforces it
(an agent asking for `"red"` gets a machine-readable rejection, not a surprise).

### Ops

| op | notes |
|---|---|
| `add_marker` | one marker; **fails** with `marker.duplicate_time` if the instant is taken |
| `add_markers` | bulk; a taken instant is **skipped and counted in warnings** |
| `set_marker` | rename / recolour / move / set or clear the span (`dur: null`) / comment |
| `remove_marker` | `ref.missing_marker` when the id is unknown |

The split between "fails" and "skips" is intentional. A hand-placed marker
should tell you the slot is taken. A machine-generated grid of 400 beats
should land the 397 that fit and say so.

### Beat markers

`planBeatMarkers` (`engine/src/markers.ts`) is a **pure** function from a
`detect_beats` result to exactly one `add_markers` op:

```ts
const op = planBeatMarkers(jobResult, { everyNth: 4, untilSeconds: duration });
if (op) await applyEdits([op]);   // one transaction, ~500 markers
```

It accepts the worker's rational times or plain seconds, filters by window and
by `everyNth` (4 = downbeats of a 4/4 bar), collapses beats that round onto the
same instant, names them `Beat 1…n`, and returns `null` when nothing survives
so the caller can say "no beats found" instead of sending an op the engine
would reject.

One op rather than N: 540 separate `add_marker`s would be 540 ways for the
batch to fail halfway and 540 entries in the op log for one user action.

**Still to wire** (files owned elsewhere this session): the AI Tools "Beats"
module should call `planBeatMarkers` on its job result and apply it, and the
MCP `detect_beats` tool could offer an `addMarkers: true` convenience. Neither
is required for the feature to work — `add_markers` is reachable through
`apply_edits` from every client today.

## Snapping

`SnapContext` grew `markers?: number[]`; candidate priority on an exact tie is
**clip edge → marker → playhead → whole second**. Markers are the reason the
magnet earns its keep: hitting a 128 bpm grid by eye at 80 px/sec is not
possible, and "cut this montage to the beat" is a Doc 01 §6 feature that needs
somewhere for the beats to live and something for the cut to stick to.

## Sequence marks and three-point editing

```jsonc
"marks": { "in": { "num": 2, "den": 1 }, "out": { "num": 6, "den": 1 } }
```

Marks live in the **document**, not in UI preferences. They are part of the
edit in progress: an `insert_edit` issued by Claude has to read exactly the
marks the user set, and a reload must not silently move where the next insert
lands. `set_marks` writes them (`null` clears a side); `marks.inverted` is a
validation error, and an empty marks object is deleted rather than persisted.

`insert_edit` and `overwrite_edit` take a media id and a source in-point. The
three points are source-in, sequence-in and sequence-out; the fourth is
derived:

- duration = `out − in` when both marks are set,
- else the explicit `dur`,
- else the whole remaining source.

**Insert** splits whatever straddles the insert point and ripples the target
track right. **Overwrite** leaves the track's timing alone and consumes what
sits under the range: a clip fully inside is removed, one overlapping an edge
is trimmed (the tail side keeps source sync — its `in` advances by exactly what
it lost), and a clip spanning the whole range is split in two with the middle
gone.

Only the target track ripples. Premiere ripples every *targeted* track, but
there is no track-targeting UI yet; when one lands, the op grows a track list
rather than changing meaning.

| code | when |
|---|---|
| `edit.no_marks` | no sequence in-mark |
| `edit.bad_range` | the derived duration is zero or negative |
| `edit.past_media_end` | source in + duration runs past the media |
| `edit.kind_mismatch` | audio media onto a video track, or the reverse |
| `track.locked` | the target track is locked |

In the UI the source is the Media-bin selection (Premiere's source-monitor
clip), held as `sourceMediaId` in the app store — view state, unlike the marks.
The target track is the selected clip's track when its kind matches, otherwise
the first unlocked track of the matching kind.

## Track lock and mute

`set_track_props { track, muted?, locked? }` — the op that was missing while
the toggles in the track header were lying about being on.

**Locked** now gates a single helper, `assertUnlocked`, and every mutating op
routes through it: `add_clip`, `move_clip` (both the source and the destination
track), `trim_clip`, `split_clip`, `delete_clip`, `set_clip_props`,
`slip_clip`, `slide_clip`, `ramp_speed`, `add_effect`, `set_effect_params`,
`remove_effect`, `set_animation`, `remove_animation`, `add_transition`,
`set_transition`, `remove_transition`, the layer ops (`add_adjustment_clip`,
`add_text_clip`, `add_shape_clip`, `add_kinetic_captions`) and both three-point
edits. Ops addressed by *effect* or *animation* id look up the clip that
carries them, so lock cannot be dodged by going in through the Color workspace.

`set_track_props` itself is deliberately **not** gated — unlocking a locked
track has to be possible. Markers and marks are sequence state and are never
gated by a track lock.

**Muted** was already honoured by the renderer in all five places it iterates
tracks (frame server, Rust compose path, contact sheet/export video, export
audio) — it had simply never been reachable, because nothing could set it. On
an audio track it means no audio; on a video track it means no picture, which
is Premiere's "toggle track output" eye rather than a second concept. Golden
case `goldens/cases/05-track-mute.mjs` pins that: full-frame colour bars over a
gradient with the top track muted must record the **gradient**. The
counterfactual was checked by rendering both — unmuted is bars, muted is the
gradient.

## What the summary carries

`TimelineSummary` gained `markers[]` (sorted by time, with `durSeconds` only on
spans), `marks: { inSeconds, outSeconds }` (null when unset) and `muted` /
`locked` per track. All four are **optional in the TypeScript type** and always
emitted by `summarizeTimeline`: the same additive discipline as the document,
so a client or a test fixture written before this session still type-checks.
MCP's `get_timeline`, the desktop host's `get_summary` and the built-in Claude
panel all read the same function, so markers reached every client for free.
