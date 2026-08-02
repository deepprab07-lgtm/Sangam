# Timeline grammar — markers, marks, three-point editing, track state

Doc 01 §4.12's checklist, minus the parts that were already built (trim verbs,
razor, speed ramps, adjustment layers, snapping). This file covers the four
that landed together, because they interlock: markers are the third snapping
candidate and the place beat detection puts its answer; sequence marks are the
target range three-point editing consumes; track lock is the gate every
mutating op now routes through.

**Wave 2** (track targeting, solo, multi-select, clip markers, linked A/V,
track heights) is the second half of the same list and is written up from
["Track targeting"](#track-targeting) onward; **wave 3** is nesting and
**wave 4** closes §4.12 with the marquee, multi-clip trimming and A/V at
placement. It interlocks the same way: a
ripple is only correct once it knows which tracks travel with it, and a
clip marker is only safe once it is stored the way animations are.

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

**Sequence markers shipped first, deliberately.** Premiere has sequence
markers and clip markers. Every job markers did on day one was a sequence job:
a beat grid from `detect_beats`, chapter points, "fix this" notes, and the
fourth snapping candidate. Clip markers carry a design constraint sequence
markers do not — like keyframe animations they must be stored
**clip-relative** — so they landed additively in wave 2, with that rule
enforced rather than assumed; see [Clip markers](#clip-markers).
Track-level markers were never on the table: Premiere has none, and a marker
belonging to one lane of a stack is a clip marker wearing a hat.

**One marker per instant, per scope.** `validateDocument` rejects two markers
at the same time in the same scope (`marker.duplicate_time`), comparing
rationals by value, so `3/1` and `6/2` collide. A clip marker's scope is its
clip — `3.0` on two different clips is two different instants — and a sequence
marker's scope is the sequence. That single rule is what makes a re-run of a
beat pass idempotent instead of destructive.

**No red.** `MARKER_COLORS` is white / cyan / green / yellow / orange / purple
/ blue. Doc 04 gives red to the playhead, primary actions, recording and
Claude presence; a timeline where a marker and the playhead are both red is a
timeline where neither reads. Premiere's palette does include red — we trade
that one swatch for a legible design system, and the schema enum enforces it
(an agent asking for `"red"` gets a machine-readable rejection, not a surprise).

### Ops

| op | notes |
|---|---|
| `add_marker` | one marker; **fails** with `marker.duplicate_time` if the instant is taken. `clip` makes it a clip marker |
| `add_markers` | bulk; a taken instant is **skipped and counted in warnings**; `clip` sets a default scope for the batch |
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

**Insert now ripples every targeted track**, not only the destination — see
[Track targeting](#track-targeting). Overwrite still touches nothing else,
because it changes no timing and therefore breaks no sync.

| code | when |
|---|---|
| `edit.no_marks` | no sequence in-mark |
| `edit.bad_range` | the derived duration is zero or negative |
| `edit.past_media_end` | source in + duration runs past the media |
| `edit.kind_mismatch` | audio media onto a video track, or the reverse |
| `track.locked` | the target track is locked |

In the UI the source is the Media-bin selection (Premiere's source-monitor
clip), held as `sourceMediaId` in the app store — view state, unlike the marks.
The destination track is the selected clip's track when its kind matches,
otherwise the first unlocked track of the matching kind; every other targeted
track rides along.

## Track lock and mute

`set_track_props { track, muted?, locked?, solo?, targeted? }` — the op that
was missing while the toggles in the track header were lying about being on.
(`solo` and `targeted` arrived in wave 2 on the same op rather than as two more
ops: they are all "what is this track's state", and one op means one place the
UI, the MCP schema and the engine agree.)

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
audio) — it had simply never been reachable, because nothing could set it.
(Those five walks now call `trackVisible` / `trackAudible` instead of reading
`track.muted`, so solo reaches them too; see [Solo](#solo).) On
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

Wave 2 added, on the same terms: `solo` and `targeted` per track, `link` per
clip (present only when the clip is in a group), and `clip` +
`sequenceSeconds` on a marker. Markers are now sorted by their **sequence**
position, so a clip marker sits between the sequence markers it appears
between on the ruler.

One gap worth naming: `mcp/src/server.ts`'s `timelineDetail` emits its own
per-track object next to the summary, and that copy still lists only
`muted`/`locked`. The summary inside the same payload carries solo and
targeting, so nothing is unreachable — but the duplicate is the reason a field
can look missing, and it belonged to another owner this session.

---

# Wave 2 — targeting, solo, multi-select, clip markers, linked A/V, heights

Same rules as above: additive to `.sangam` v1 (a project written before this
session loads unchanged and one written after still validates against every
earlier consumer), stable ids, rational time. Three new optional document
fields (`Track.targeted`, `Track.solo`, `Clip.link`), one new optional field on
an existing entity (`Marker.clip`), two new ops (`link_clips`,
`unlink_clips`), four new optional op params (`unlinked` on move/trim/split/
delete) and one thing that is deliberately **not** in the document at all
(track height).

## Track targeting

```jsonc
{ "id": "t_A1", "kind": "audio", "name": "A1", "clips": [...],
  "muted": false, "locked": false, "targeted": true }
```

**Where it lives: the document — argued the way the marks decision was.**
Targeting is not a view preference like zoom or the selected tool. It is part
of the edit in progress, and three things fall out of that:

1. An `insert_edit` issued by **Claude** has to ripple exactly the tracks the
   user targeted. If targeting lived in React state, no other client of the
   command API could see it, and the same op would mean two different things
   depending on who sent it — a direct violation of the one-command-API rule.
2. A reload must not silently change what an insert will do to the sequence.
   Losing your targeting on restart is losing an edit decision, not a window
   layout.
3. It is per-sequence, not per-person: "A1 is targeted" is meaningless in the
   next project, so `prefs.ts` is the wrong home too.

Track HEIGHT fails all three tests, which is why it went the other way; see
[Track height presets](#track-height-presets).

**We merge Premiere's two concepts into one flag, on purpose.** Premiere has
*track targeting* (which track a source-monitor edit lands on) and *sync lock*
(which tracks ripple when something ripples elsewhere) as separate toggles.
Ours means the second: **this track participates in ripples happening
elsewhere in the sequence.** The destination of a three-point edit is already
the op's own `track` argument, so keeping them apart would buy a second
toggle in every 132px track header for a distinction most editors never name,
while the interlock they actually need — the one that keeps a stacked sequence
in sync through an insert — is the sync-lock half. `set_track_props
{ targeted }` sets it; `false` deletes the field rather than persisting a
default, so "absent" keeps meaning "off".

### What honours it

| op | with targeting |
|---|---|
| `insert_edit` | every targeted track is **cut at the insert point** and everything after slides right by the same duration |
| `delete_clip { ripple: true }` | every targeted track **gives up the same time range** and closes it |
| `trim_clip { ripple: true }` | same: a lengthening trim opens a gap on the targeted tracks, a shortening trim removes the range |
| `ramp_speed { ripple: true }` | as above, driven by the ramp's total duration change |

`overwrite_edit` and `slide_clip` are absent from that table because they
change no timing anywhere — nothing gets out of sync, so nothing needs to
follow.

**A negative ripple REMOVES the range; it does not merely shift.** This is the
one design point worth reading twice. When V1 gives up ten seconds, sliding
A1's later clips ten seconds left would stack them on top of whatever is still
sitting in those ten seconds — a document that fails its own overlap check, or
worse, silently doesn't. So a targeted track loses the same range the primary
lost (`consumeRange`, the function `overwrite_edit` already used) and then
closes it. A clip spanning the range is split, a clip overlapping an edge is
trimmed with its source in-point advanced by exactly what it lost, a clip
inside it goes. The consequence, stated honestly: **a shortening ripple trim
can leave an extra cut in the music**, because the engine removes a range and
does not rejoin the halves afterwards. The cut is real and lossless; a merge
pass is a separate feature.

**A targeted but LOCKED track does not ripple, and says so.** It warns —
`track A1 is targeted but locked — it did not ripple and is now out of sync` —
rather than failing the batch. Failing would make a ripple impossible whenever
any targeted track is locked; moving it anyway would make the lock a lie. The
warning names the consequence so the user can decide.

**In the UI, targeting IS the kind badge** — the "V"/"A" box at the left of
the track header, exactly where Premiere puts its V1/A1 target. A fifth icon
in a 132px header is where a track header stops being readable, and the badge
was already a per-track label doing nothing else. Targeted reads as white on
raised, never red (Doc 04 keeps red for the playhead, primary actions,
recording and Claude).

## Solo

```jsonc
{ "id": "t_A2", "kind": "audio", "name": "A2", "muted": false, "solo": true }
```

**Solo is its own flag and never writes `muted`.** That is the whole feature.
The obvious implementation — mute every other track when you solo one — is the
classic bug: un-soloing then has nothing to restore from, so it either unmutes
tracks the user muted on purpose or has to keep a shadow copy of the mute
state, which is a second source of truth for one fact. Here the renderer
combines the two flags at read time (`trackVisible` / `trackAudible` in
`engine/src/timeline.ts`) and nothing is ever overwritten: solo on, solo off,
and the mute flags are exactly as the user left them. A test asserts precisely
that sequence.

**Mute wins.** A track that is both muted and soloed contributes nothing.
"Muted" has to keep meaning muted.

**Scope, per dimension:**

- **Picture** — only a soloed *video* track hides other video. Soloing the
  music must not black out the programme.
- **Sound** — a solo *anywhere* silences every track that is not soloed,
  including the audio riding on video tracks. "Solo the music" that leaves the
  camera audio playing is not a solo; and a soloed video track owns the mix
  too, which is After Effects' isolate-the-layer behaviour.

Both rules live in the two helpers, and all five renderer track walks (frame
server, Rust compose path, contact sheet, export video, export audio) now ask
the helper instead of reading `track.muted` directly — that was the point of
extracting them, since a solo is a property of a *different* track and a walk
that only ever looks at its own track's flag can never see it.

Golden case `goldens/cases/07-track-solo.mjs` pins it: full-frame bars on V2
over a gradient on V1, **nothing muted**, V1 soloed → the recorded frame must
be the gradient. The counterfactual was rendered and looked at: with neither
flag set the frame is colour bars. Note that case 05 (mute) passes either way,
which is exactly why solo needed its own frame.

## Multi-select

The store holds `selectedClipIds: string[]` (click order) plus a derived
`selectedClipId` — **the last clip clicked** — kept because the single-clip
panels (Color, Motion, Templates) are asking a genuinely singular question:
"which clip am I grading?". Writing `selectedClipIds[0]` in five panels would
be the same answer five times with five chances to disagree about which member
of the set it is.

- **Click** replaces the selection · **Cmd/Ctrl-click** toggles one member ·
  **Shift-click** extends from the anchor across *every* track by time
  overlap, and puts the anchor last so it stays primary.
- **Delete** emits one `delete_clip` per member in one batch, **latest clip
  first** — with `ripple: true` each delete moves what follows, so going right
  to left means every later op still names a clip at a position nothing has
  shifted yet.
- **Dragging** any member moves the whole set: one batch of `move_clip`s at
  the same delta, ordered by direction (moving right, the rightmost goes
  first) so no intermediate step of the batch overlaps and trips
  `track.overlap`.
- Trimming applies to every selected clip's matching edge, by the same
  **delta** — that pass happened; see
  [Multi-clip trimming](#multi-clip-trimming) for why a set shares a delta
  while a linked pair shares an instant.
- **Marquee** landed in wave 4 as the SELECT tool's empty-space drag — see
  [Marquee selection](#marquee-selection).

`get_selection` needed no change — it has always reported an array, and
`store.tsx` now sends the whole set through `set_selection`.

## Clip markers

```jsonc
"markers": {
  "mk_9Fh2": { "id": "mk_9Fh2", "clip": "c_7Kd2", "time": { "num": 3, "den": 1 },
               "name": "Punch in", "color": "orange" }
}
```

**`time` is CLIP-RELATIVE when `clip` is present** — measured from the clip's
own start, exactly like a keyframe animation — and sequence time when it is
absent. Nothing converts one into the other implicitly; `time` means what
`clip` says it means. This is the rule the whole feature exists to enforce: a
note that says "the punch-in is here" stored in sequence time points at the
wrong frame the moment anything upstream ripples.

The summary carries both so no client has to know the rule: `atSeconds` is the
stored number (clip-relative for a clip marker, matching how `animations` is
already reported) and `sequenceSeconds` is where it currently lands. The
timeline strip draws clip markers as hollow flags with a foot, at their
sequence position, so they are visibly a different kind of thing from the
solid sequence ticks.

**What moves a clip marker, and what deliberately does not:**

| edit | clip markers |
|---|---|
| move / ripple / insert upstream | untouched — that is the point |
| head trim (`trim_clip` edge `in`) | shift by the trim delta; markers pushed before the new start are dropped, counted in warnings |
| slip | shift by −delta: the footage moved under a stationary clip |
| split | markers past the cut move to the tail, re-based to it |
| delete / overwrite consuming the clip | swept, with a warning (a marker whose clip is gone fails referential integrity) |
| out trim | nothing: the footage under the marker did not move |

Keyframe animations deliberately do **not** follow a head trim or a slip. Same
storage rule, different anchor: an animation is a motion the layer performs,
anchored to the layer's own start, while a marker is a note about the
*footage*. Worth knowing before "fixing" one to match the other.

## Linked A/V

```jsonc
"clips": {
  "c_pic": { ..., "link": "lk_3Ka9" },
  "c_snd": { ..., "link": "lk_3Ka9" }
}
```

**A group id, not a pointer to a partner.** A pointer pair stores one fact
twice and gives it a way to disagree (A says it is linked to B, B says
nothing), and it cannot express the three-clip case — a camera angle plus two
mic tracks. A group id is symmetric, and breaking the link is deleting a
field.

- `link_clips { clips: [...] }` — two or more. Joining a clip to an existing
  group keeps that group's id (so a third clip does not silently re-key the
  pair); two different groups merge into the first, with a warning.
- `unlink_clips { clips: [...] }` — Premiere's Unlink. Naming one clip
  releases just that one.
- `move_clip`, `trim_clip`, `split_clip` and `delete_clip` propagate to the
  partners by re-entering the same op with `unlinked: true`, so the arithmetic
  lives in exactly one place. A move applies the same **delta**; a trim lands
  the partner's edge on the same **instant** (a pair trimmed to 4.0s is a pair
  that both end at 4.0s); a delete takes the group.
- `unlinked: true` on the op is the per-gesture escape hatch — **Alt-drag** in
  the timeline. It does not break the link, it skips it once.
- **Partners do not follow across tracks.** Dragging the picture from V1 to V2
  moves the sound along the timeline but leaves it on its audio track, where
  it belongs.
- **A locked partner fails the whole gesture** (`track.locked`) rather than
  moving the picture and leaving the sound behind. A silent desync is the one
  outcome linking exists to prevent.
- **A split makes two pairs, not a group of four**: the heads keep the
  original group and the tails share a new one. Otherwise moving the head
  would drag the tail.
- **A group of one is swept** at the end of the batch (like the orphaned
  transitions sweep) — a partner deleted alone leaves a link that is not a
  link, and rejecting the batch instead would make ordinary edits impossible
  on linked clips.

**Automatic linking at placement landed in wave 4**, not here: `add_clip`,
`insert_edit` and `overwrite_edit` take `linkAudio`, which puts the sound on an
audio track and links the pair. See
[Automatic A/V at placement](#automatic-av-at-placement) — including why it is
opt-in, and the `Clip.streams` field that stops the pair mixing its take twice.

## Track height presets

Small / medium / large per track, so the audio track you are working on can
show its waveform without every other lane eating the window.

**View state — `apps/desktop/src/ui/hooks/trackHeights.ts`, localStorage keyed
by project id + track id.** Run the same three tests targeting passed, and it
fails all of them: nothing outside the panel drawing the row ever reads a
height; it changes nothing about the picture, the sound or the timing; and
putting it in the document would mean every drag of a lane edge dirties the
project, lands in the undo log, and arrives as a change for anyone else who
opens the file. It is not a `prefs.ts` user preference either, because "A2 is
tall" is meaningless in the next project. Storage is best-effort like
`prefs.ts`: a locked-down environment loses the memory of a height, not the
ability to set one.

The row height is applied inline on `.tl-row` (clips are absolutely positioned
with top/bottom insets, so the chips and their waveform strips scale with it).
Audio rows start shorter than video rows at every preset.

## Test coverage

- `engine/test/timeline-grammar.test.ts` — 28 cases: targeting (default off,
  insert, ripple delete, ripple trim both directions, locked-but-targeted,
  round trip), solo (mute never overwritten, mute wins, both scopes, no-op on
  older documents), clip markers (relative storage through a ripple, per-clip
  scope, head trim, slip, split, delete, overwrite sweep), linked A/V (group
  id, move/trim/delete as one, `unlinked`, unlink, split into two pairs,
  singleton sweep, locked partner).
- `mcp/test/ops-schema.test.ts` — the new wire fields round-trip into engine
  ops and the two new ops validate their arity.
- `apps/desktop/test/timeline-grammar-ui.test.tsx` — 15 cases on the ops the
  panel sends, plus the heights, which assert the *absence* of an op.
- `goldens/cases/07-track-solo.mjs` — solo in a rendered frame.

---

# Wave 3 — nesting: many sequences in one project

Doc 01 §4.12's last item, and the last thing in the planning documents that
needed a format change. A `.sangam` file used to hold exactly one implicit
timeline; it now holds many, and a clip can play one of them.

The actual use case for this audience is not "compound clips" — it is **a 16:9
master and a 9:16 Short in one project**, cut from the same footage, exported
separately. That is why sequences are peers here and why each carries its own
`settings`.

## The format (v2)

```jsonc
{
  "version": 2,
  "id": "proj_…",
  "name": "Diwali vlog",

  // Sequence-scoped: the four fields that used to sit at the document root,
  // moved unchanged into a flat map keyed by id.
  "sequences": {
    "s_main":  { "id": "s_main",  "name": "Master",     "settings": {…}, "tracks": […], "captionTracks": [], "marks": {…} },
    "s_9x16a": { "id": "s_9x16a", "name": "Short 9x16", "settings": {…}, "tracks": […], "captionTracks": [] }
  },
  "activeSequence": "s_main",

  // Project-wide, unchanged: already flat, already scoped by the ids they carry.
  "media": {…}, "clips": {…}, "effects": {…},
  "transitions": {…}, "animations": {…}, "markers": {…}
}
```

**What moved and what did not.** `settings`, `tracks`, `captionTracks` and
`marks` are the four things that mean "this timeline", so they moved into
`Sequence`, in exactly the shapes they already had. Everything else stayed a
flat document map, because it already carried the id that scopes it: a clip
names its track, a track lives in exactly one sequence, so **a clip's sequence
is derived and never stored twice**. Doc 02 §4's "flat and shallow entity maps"
is satisfied by construction — the nesting only added one level, and only for
the thing that is genuinely per-timeline.

`markers` is the one judgement call. A sequence marker gains
`sequence: SequenceId`; a clip marker keeps `clip: ClipId`; **exactly one of
the two is set**, validated (`marker.bad_scope`). They stayed in one flat map
rather than moving inside `Sequence` because `set_marker` / `remove_marker`
address markers by id, and a per-sequence map would turn each of those into a
scan of every sequence for nothing the scope field does not already give.

### Ops

| Op | What it does |
|---|---|
| `create_sequence` | New empty timeline. Settings default to the open sequence's, so "give me a 9:16 version" is one op plus `width`/`height`. `activate` (default true) opens it. Names must be unique — a name is how an agent addresses one. |
| `delete_sequence` | Removes the timeline and everything that belonged to it (tracks, their clips, those clips' effects/animations/markers, its caption tracks, its transitions, and the now-unreferenced nest media). Refuses the last sequence (`sequence.last`) and one that is nested elsewhere (`sequence.in_use`, naming the clips). |
| `set_sequence_props` | Rename, resize, re-rate. |
| `set_active_sequence` | Open a different timeline. |
| `add_nested_clip` | Place a nest: mints (or reuses) the nest media and places a clip the length of the inner sequence. |

`add_track`, `add_caption_track`, `add_marker`, `add_markers`, `set_marks` and
`instantiate_template` gained an optional `sequence` (id **or** name, resolved
case-insensitively, the same reference style templates use). **Every other op
was left alone**: they address a track or a clip by a document-unique id, so
the sequence is derived from what they already carry. That is the reason this
change did not ripple through the whole op surface.

One op did change behaviour: **`move_clip` refuses to cross sequences**
(`move.cross_sequence`). Two reasons, both load-bearing — it is the only way a
plain move could create a nesting cycle (drag the nest into the timeline it
nests), and the times mean different things on the two sides (a clip at 12s in
a 20s Short is not at 12s in the master). Premiere does not allow it either;
copy-and-paste is what people actually want, and that is an `add_clip`.

## Migration: v1 → v2, converted on load

Three options were on the table and the reasoning is in
`formats/src/migrate.ts`, in full, next to the code:

1. **Additive-optional** — keep `tracks`/`settings`/… at the root, add an
   optional `sequences` map beside them. No migration, no version bump.
   *Rejected*: every op, both renderer entry points, the summary and the UI
   would carry `if (doc.sequences)` forever — two code paths through the
   most-tested part of the system, and the un-migrated one is the branch
   nobody exercises after week two.
2. **Support both shapes behind an accessor.** Same two shapes, hidden. The
   branch moves into the accessor and the type stops describing the file.
3. **Bump the version and convert at the parse boundary.** One in-memory
   shape, one schema, one set of ops. **Chosen.**

`migrateDocument(raw)` runs inside `ProjectStore.load`, before validation. It
is pure, total, deterministic and lossless: every v1 field moves into one
sequence with the **fixed id `s_main`** (not a random one — migrating the same
file twice on two machines must produce byte-identical output, or snapshots,
templates, OTIO exports and goldens stop being comparable), and v1 sequence
markers gain `sequence: "s_main"`.

**The honest cost, stated rather than hidden:** we read v1 and always *write*
v2, so the first save of an old project makes it unreadable to a build older
than this one. A "write v1 back while there is only one sequence" mode was
considered and rejected — it is a second writer to keep correct, and it would
silently change the file's version the first time somebody adds a sequence,
which is a worse surprise than a one-time upgrade.

Proof it works, not just an assertion: the real `dev-project/project.sangam`
(a v1 file) loads and summarizes correctly, and **all seven pre-existing golden
frames still match byte-for-byte (mean 0.00)** — the rendering path through a
migrated document is identical to the rendering path through the v1 document it
came from.

## What a nest is

`MediaKind` gained `'sequence'`, and `MediaItem.sequence` names the timeline.
A nest is therefore **a media item, not a Clip variant** — which is how
Premiere and Resolve both model it (a sequence shows up in the project panel
and gets dragged in like any other source), and which means `clip.in`,
`clip.dur`, `clip.speed`, crop, fx, blend, masks, transitions and three-point
editing all work on a nest with no special case anywhere.

`media.dur` for a nest is the nominal 24 h the other virtual kinds use, **not**
the inner sequence's length. That is deliberate: the inner length changes every
time somebody edits it, and storing it here would be a second copy of a fact
that goes stale — every outer document would need re-validating (and could
become *invalid*) whenever an inner clip was trimmed. Instead `add_nested_clip`
sizes the CLIP to the inner length at that moment, and a nest trimmed past the
inner end reads black and silence. Premiere behaves the same way: lengthening a
nested sequence does not lengthen a nest already placed in the master.

## Cycles and depth

Both are refused **at the op**, before anything is written, with a coded error
naming the chain — because detecting them at render time means the symptom is a
stack overflow, or an export that runs until the disk fills, and neither tells
anybody what they did.

`assertNestPlaceable(doc, track, media)` is the single gate, called from
`add_clip`, `add_nested_clip` and three-point editing (the only paths that can
put a nest on a track — `move_clip` cannot, see above; `split_clip` copies
within one track; templates carry no media by format rule):

- **Cycle**: `nestingPath(doc, child, host)` — if the host sequence is
  reachable *from* the nested one, the new edge would close a loop.
  `sequence.cycle`, with the loop written out: `s_main → s_a → s_main`.
- **Depth**: `nestHeightAbove(host) + nestDepthBelow(child) > MAX_NEST_DEPTH`
  → `sequence.too_deep`. Measuring both directions matters: nesting a deep
  subtree under a already-deep parent is illegal even though neither side
  alone is.

The document validator re-checks both, because a document can also arrive from
a file, a snapshot or a template (`sequence.cycle`, `sequence.too_deep`). The
graph walks are all cycle-safe — `nestingClosure` and `nestDepthBelow`
terminate on a document that somehow contains a loop rather than recursing,
since the validator, not the crash, is supposed to report it.

### Why the bound is 4

A bound without a reason is superstition, so here is the cost model
(`formats/src/sequences.ts` carries the same text next to the constant):

- **Frame server**: rendering one frame of a nest means rendering a complete
  frame of the inner sequence first — its own filtergraph, its own ffmpeg
  process. Depth *d* costs *d+1* sequential ffmpeg spawns per frame. Against
  Doc 02 §9's budget (get_frame < 300 ms draft, < 1 s full) that is spent by
  level 3.
- **Export**: *d* levels means *d* generations of lossy re-encode, visible by
  about the fourth.

Four is where the cost is still explainable to the person paying it. **When the
Rust compositor lands (engine-rs milestone 3) the cost model disappears** — a
nest becomes a sub-graph rendered into an offscreen texture, no process and no
encode — and that, not a user complaint, is the trigger to revisit the number.

## What nesting costs to render

Written down here rather than discovered later. The short version: **it renders
correctly and it is slow, and the slowness is the ffmpeg CLI, not the design.**

**Frame server** (`renderFrame`). A nest clip is rendered by recursing:
`renderFrame(inner, at: sourceTimeAt(clip, t))` at the inner sequence's full
width, written into the render's scratch directory beside the generated LUTs
and shape rasters, then pulled into the outer graph as a still image input.
Cost: one extra ffmpeg process per nest per frame, sequential. A still is
exactly right even inside a transition window — the frame server composes one
instant, and the still is the inner picture *at that instant*, whatever xfade
does with the blend factor.

**Export** (`exportSequence`). An encoder cannot be handed "another timeline",
so every nested sequence used by the sequence being exported is exported FIRST
to an intermediate `.mp4` in a scratch directory (CRF 14), and its media entry
is rewritten to point at that file. From there the ordinary graph treats it as
a video source, so transitions, crops, fx, blends, speed and the audio mix all
work with no special case. Costs, plainly:

- one extra full **encode + decode per distinct nested sequence per export**
  (deduplicated — three clips of the same nest render it once);
- one generation of **lossy re-encode per level of nesting** (CRF 14 keeps it
  visually clean; it is not free);
- warnings from the inner export are prefixed with the nest's name and
  surfaced in the outer `ExportResult.warnings`, so a baked animation inside a
  nest is still reported to whoever ran the export.

**After the Rust compositor**: both costs go away. A nest is a sub-graph
evaluated into an offscreen texture at the same frame time, cacheable per
(sequence, time). No process, no intermediate file, no generation loss.

The `tryRustFrame` fast path already declines any non-`video` media, so nests
correctly fall through to ffmpeg today.

## What an agent sees

`summarizeTimeline` describes **exactly one sequence in full** — the open one
unless asked otherwise — plus a **one-line index of every sequence**:

```jsonc
{
  "sequenceId": "s_main",
  "sequenceName": "Master",
  "sequences": [
    { "id": "s_main",  "name": "Master",     "width": 1920, "height": 1080, "fps": "30/1",
      "durationSeconds": 62.4, "trackCount": 3, "clipCount": 11,
      "active": true,  "nests": ["s_9x16a"], "nestedIn": [] },
    { "id": "s_9x16a", "name": "Short 9x16", "width": 1080, "height": 1920, "fps": "30/1",
      "durationSeconds": 28.0, "trackCount": 2, "clipCount": 4,
      "active": false, "nests": [], "nestedIn": ["s_main"] }
  ],
  …the open sequence's tracks, captions, markers, marks and transitions, as before
}
```

Dumping every sequence in full would multiply the one payload the entire design
budgets for (Doc 02 §6.1). A brief is ~15 tokens, so twenty Shorts cost ~300
tokens — against the ~1.5k a single rendered frame costs. To read another
timeline, pass `sequence` (id or name) to `get_project_summary`, `get_timeline`,
`get_frame`, `get_contact_sheet`, `get_scope`, `render_preview`, `start_export`
or `export_otio`. The document-wide maps are filtered to the sequence being
summarized, so animations, markers and transitions belonging to another
timeline never appear in this one's summary.

A clip that is a nest carries `nestOf: "s_9x16a"`, so an agent knows the
picture there is another timeline and can ask for it **by id** instead of
guessing from a frame.

**Tool count is unchanged (39 standalone / 34 live).** Sequences are created,
opened, nested and deleted through `apply_edits` ops, and read through the
summary index — deliberately, because Doc 02 §6.1's degradation line is the
constraint that matters more than the convenience of a `create_sequence` tool.

## Which sequence is "active", and where that lives

`doc.activeSequence`, in the **document**. The competing precedent is
`HostSelection` (host state, argued in `apps/desktop/src/host/handlers.ts`), so
here is why this went the other way:

- **Frequency.** That argument is "clicking a clip must not dirty the file",
  and clicking happens hundreds of times a minute. Switching sequences happens
  a few times an hour — exactly like setting an in-mark, and `doc.marks` is
  already in the document on precisely that reasoning.
- **A reload must reopen the timeline you were in.** Every NLE does this.
- **One source.** The UI, the built-in Claude panel, the live MCP proxy and the
  standalone server all read the document already; nothing has to be kept in
  sync, no new command exists to get out of step, and standalone mode (no UI)
  gets a real answer instead of "nobody has reported one".

The honest cost, accepted: switching sequences is a document change, so it
marks the project dirty and lands in the undo history.

There is deliberately **no "main" sequence** — no `mainSequence` field, no
sequence that cannot be deleted except by being the last one. A project is a
set of peers, and making one structurally special is wrong the moment somebody
has three Shorts cut from one master.

## In the panel

A **sequence tab strip** above the timeline toolbar: one tab per sequence
(`toggled` marks the open one — red stays reserved for the playhead, Doc 04),
a `+` for a new one, and the format in each tooltip because two sequences
existing at all is usually a format decision. Clicking a tab sends
`set_active_sequence` through `apply_edits` like any other edit and clears the
playhead and selection, which are positions in the timeline you are leaving.

A nest chip is labelled `"<sequence name> (nest)"` rather than the virtual
media path, and **double-clicking it opens that sequence** — Premiere's gesture
for "let me edit inside this". `ClipChip` needed no `onDoubleClick`: a click
event carries its own count.

## Test coverage

- `formats/test/sequences.test.ts` — 13 cases: the v1 migration (field-by-field,
  marker scoping, determinism, idempotence, a minimal file with no optional
  maps), the nesting graph (parents/children/depth/height/path), cycle
  detection and refusal, the depth bound at and over the line, nest-media
  integrity, a track in two sequences, reference resolution by id and name.
- `engine/test/nesting.test.ts` — 21 cases: the five sequence ops and their
  refusals, per-sequence duration/marks/tracks, cross-sequence move,
  cascade delete, nest-media reuse, cycle refusal from both directions, the
  depth bound built up level by level, auto-conform (it must NOT reshape a
  sequence somebody chose the format for — a real bug, found by driving the
  HTTP command API, not by a unit test), what the summary carries — and four
  RENDER cases: the frame server composites the inner sequence, the nest reads
  the inner timeline through its own in-point (the classic nesting bug, and
  invisible in the document), the export intermediate produces the same
  picture in the encoded file, and `sequence:` renders a timeline that is not
  the open one.
- `mcp/test/server.test.ts` — the whole surface through the real stdio server:
  no new tools, ops by sequence NAME, the summary index, a nest placed and
  looked at with `get_frame`, and a cycle refused with its code.
- `apps/desktop/test/sequences-ui.test.tsx` — 7 cases on the ops the strip
  sends and the nest chip's label and double-click.
- `goldens/cases/08-nested-sequence.mjs` — a nest of a sequence that itself
  contains a CUT, inset with a rounded crop, sampled either side of the inner
  cut. Between them the two frames pin the three things nesting has to get
  right and no structural test can see: the inner timeline is composited (not
  just its first source decoded), outer time maps to inner time through the
  clip, and the nest is an ordinary layer afterwards.

---

# Wave 4 — marquee, multi-clip trimming, A/V at placement

The three items Doc 01 §4.12 still had open after wave 2, and they close it.
Two are gestures (no document change at all); the third needed one optional
field, additive as ever.

## Marquee selection

The last multi-select verb, and the only one that could not be a modifier on an
existing gesture: it starts on **empty lane space**, the one surface in the
timeline nothing owned. That is the whole placement argument — a marquee can
only begin where no other gesture can, so it steals none of them:

| already on the lanes | still theirs |
|---|---|
| scrub | the ruler strip, not the lanes |
| body drag / edge trim / slip / slide | a clip chip's own pointerdown, which stops propagation |
| razor | a click on a chip |
| bin → timeline drop | HTML5 drag events, a different channel from pointer events |

**It is the SELECT tool's empty-space drag, and only that.** With the razor,
slip or slide tool active an empty-space drag still does nothing, exactly as
before — those tools mean "this gesture is now a razor / a slip", and a marquee
that fired anyway would make the tool a lie. (Slip and slide do nothing on empty
space; there is no clip there to slip.)

- **Plain drag replaces** the selection · **Shift-drag adds** to it (After
  Effects and Premiere both read shift as "and also these") · **click with no
  drag clears** it, which is what clicking the background means everywhere.
- **Touching is enough**, not containing: a box clipping the ends of three
  clips selects three clips.
- Shift keeps the previous **primary** primary — `marqueeSelection` appends the
  base after the catch, and the primary is the last id — so the Color and
  Motion panels do not jump to a clip the box merely brushed.

**A locked track's clips do NOT join the selection**, and the panel says how
many it left out. The reason is the transactional rule: every op a selection
exists to feed (delete, move, trim) is rejected *wholesale* with `track.locked`
if one member sits on a locked lane, so a marquee that swept them in would turn
"box these six clips and delete" into a hard failure instead of the obvious
edit. Clicking a locked clip still selects it — a click is one clip you asked
for by name; a marquee is a region, and a locked lane is precisely the region
you said not to touch.

**No new op, and no violation of the one-command-API rule.** A marquee produces
a *selection*, which is host state, not document state (`HostSelection`, argued
in `apps/desktop/src/host/handlers.ts`): the store already reports the whole set
through `set_selection`, and any client reads it back with `get_selection`.
There is nothing here an agent cannot already do — `get_selection` has always
returned an array.

Geometry lives in `apps/desktop/src/ui/hooks/marquee.ts`, pure: the panel
measures the rows once at drag start and hands them over. The rectangle is
drawn as the same dashed red as the drag ghost (it is the same kind of thing —
a preview of an edit that has not happened) over a 8% tint.

## Multi-clip trimming

Dragging an edge with several clips selected trims **every selected clip's
matching edge**, in one `apply_edits` batch.

**A set shares a DELTA, not an instant.** Clips at 0s and at 12s cannot both put
their out-edge on one timeline position. Linked A/V is the deliberate exception
in the other direction — the engine lands a partner's edge on the same *instant*,
because a pair trimmed to 4.0s is a pair that both end at 4.0s — and the two
rules never collide, because the plan **emits one op per link group** and lets
the engine carry the partner. (Emitting an op for each half would trim the pair
twice and let the second op's instant overwrite the first's. `unlinked` — Alt —
turns propagation off, so it turns the dedupe off too.)

**When one member cannot take the delta, the delta is CLAMPED to what every
member can take, and the readout says so.** The alternatives were considered and
rejected in writing:

- *trim what fits, skip the rest* — silently different from what the user
  dragged, which is the one thing the honesty rule forbids;
- *refuse with a coded error* — correct, and useless: you drag 200 px and get a
  red message instead of an edit.

Clamping is what the slip and slide gestures already do, for the same reason,
with the same live ±delta readout — now reading e.g. `Trim +8.50s · 2 clips ·
limited`. The clamp accounts for the source handle each clip still has, the room
its neighbour leaves, the sequence start and a one-frame minimum.

**The clamp is not a substitute for the engine's checks.** Every op carries an
absolute `to` computed from the pre-drag summary, so no op in the batch refers to
a position an earlier op created, and the batch stays all-or-nothing: if the
clamp was computed from a stale summary (another client edited between the drag
and the drop) the engine refuses the whole thing with `trim.past_media_end`,
`trim.inverted`, `track.overlap` or `track.locked`. **Nothing can produce a
half-trimmed timeline.**

**Honest limit, and it is the correct behaviour rather than a shortfall:** a
contiguous run of selected clips cannot be extended into itself. A trim moves
the edge you grabbed and nothing else, so the clip next door — selected or not —
really is in the way, and the whole set clamps to 0. Making room is what a
ripple trim is for: `planMultiTrim` takes `ripple` and orders the batch **right
to left** for it (a ripple starting to the right of a clip cannot move that
clip, so every remaining op's `to` stays true — the same ordering rule the set
delete uses). The panel's edge drags are non-ripple, as they have always been.

A single-clip trim goes through the same path, which is a small win: it used to
send an out-of-range `to` and let the engine reject it, and now it clamps and
says "limited" like everything else.

Pure half in `apps/desktop/src/ui/hooks/trimOps.ts`; a ghost is drawn per
participating clip on its own track, because otherwise five clips would move on
drop with nothing having shown where they were going.

### A real bug this found

Driving the gestures in a real browser (not jsdom) turned up a **pre-existing
wave-2 bug**: `Cmd/Ctrl-click did not multi-select at all`, and Shift-click
extended from the wrong anchor. The clip chip's *pointerdown* handler replaced
the selection with the clip under the cursor, so the click that followed toggled
off the clip it had just selected (net effect: an empty selection), and a
shift-click extended from the clip you had just pressed instead of from the
anchor. It was invisible to the existing tests because **jsdom's `fireEvent.click`
dispatches a click and no pointerdown**, while a browser sends pointerdown,
pointerup and click. Fixed by leaving the selection alone on pointerdown when a
selection modifier is held; the regression test dispatches all three events.

## Automatic A/V at placement

> A file with both streams used to arrive as ONE clip on ONE track. It still
> played its sound — the renderer mixes a video-track clip's audio — but the
> sound could not be edited, ducked, muted or silence-trimmed on its own.

`add_clip`, `insert_edit` and `overwrite_edit` gained **`linkAudio?: boolean`**
(plus an optional `audioTrack`): the picture goes where the op said, the sound
becomes a second clip on an audio track, and the two are **linked**, so every
later move, trim, split and delete keeps them together. This is the thing that
finally calls the link ops for you.

**Where it lives: an option on the placement ops, not a new op and not a UI
behaviour.** Dragging a file out of the bin sends `linkAudio: true`, and so can
Claude, a script or the MCP server — one command API, one code path, identical
results. A separate `add_av_clip` op was rejected: it would be `add_clip` with
one extra behaviour, and every later caller would have to guess which of the two
to use.

**Why it is OPT-IN rather than what every `add_clip` does** — three reasons, in
order of weight:

1. **It touches a track the op never named.** It can create one, and with an
   explicit `audioTrack` it can fail (locked, occupied) for a reason that has
   nothing to do with the placement the caller asked for. In an all-or-nothing
   batch, "add this clip" failing because some *other* lane was busy is a worse
   default than an opt-in that says "and put the sound on A1 too".
2. **It is not a bug fix, it is a different edit.** Flipping the default would
   silently change what `add_clip` has always meant for every existing project,
   template, script and test — including for people who deliberately want one
   clip carrying both streams. Nothing is lost by not splitting; only
   editability is.
3. **It composes the other way for free.** Two clips can always be joined with
   `link_clips` afterwards. There is no undo for a default that fires.

The honest cost of that choice, stated rather than hidden: **an agent that does
not pass `linkAudio` gets one clip where a drag would have given a pair.** The
mitigation is the wire schema's own description, which says what the flag is for
in the words an agent reads.

**Choosing the lane, without ever overwriting anything:** an explicit
`audioTrack` is honoured or it *fails* (the caller named it, so its problems are
errors, not a silent relocation); otherwise the first unlocked audio track with
room takes it, and if there is none a new one is created and the warning says
so. Premiere would drop onto the patched track and overwrite; we never destroy
what we were not asked to touch.

**Every reason it declines is reported** in the op's warnings, never silently
skipped: a source with no audio stream, a source that is already audio, and a
**nest** — a nested sequence carries its own mix, so placing it twice would play
the inner timeline's sound twice.

### `Clip.streams` — the field that makes the pair sound right

```jsonc
"c_pic": { …, "streams": "video", "link": "lk_3Ka9" },
"c_snd": { …, "streams": "audio", "link": "lk_3Ka9" }
```

Absent means BOTH, which is what every clip written before this means and what a
plain placement still means. It exists because the renderer's audio walk covers
**video tracks too** (a camera clip's sound plays from the video track it sits
on), so without it a split pair would mix one take **twice**. Measured, not
assumed: with the guard removed the export comes back **exactly +6.0 dB**, and
`engine/test/av-link.test.ts` pins the difference at under 0.5 dB.

Setting `volume: 0` on the picture half was the obvious alternative and is a
lie — the user sees a volume slider at zero, raises it, and hears the take
doubled. `unlink_clips` deliberately leaves `streams` alone: breaking the link
says "edit these separately", not "and now play the audio twice".

The rule is read through two helpers in `engine/src/timeline.ts`
(`clipHasPicture` / `clipHasSound`) that all five renderer walks call, the same
extraction `trackVisible`/`trackAudible` got for solo — a walk that reads the
raw field in four places out of five is a walk that will be wrong in the fifth.
`validateDocument` rejects a clip claiming a stream its media does not have
(`clip.no_such_stream`), and the summary reports `streams` per clip so an agent
knows the picture half has no volume to turn down.

## Test coverage

- `engine/test/av-link.test.ts` — 12 cases: the pair and its ids, lane choice
  (reuse, skip an occupied one, create), an explicit `audioTrack` and its three
  refusals, every decline warning, off-by-default, the pair editing as one, what
  the summary carries, both three-point edits, the two stream helpers — and two
  RENDER cases: the encoded file is the same level split as unsplit (the +6 dB
  counterfactual was rendered), and the picture still composites.
- `formats/test/validate.test.ts` — a split pair validates; a silent source with
  an `audio` half does not.
- `mcp/test/ops-schema.test.ts` — `linkAudio` / `audioTrack` round-trip on all
  three ops, and are omitted when not asked for so the engine owns the default.
- `apps/desktop/test/marquee-trim.test.ts` — 16 pure cases: touch-not-contain,
  both axes, locked exclusion and its count, additive selection and the primary;
  trim bounds per clip (source, neighbour, speed, unbounded stills), the set
  intersection, same-delta ops, the clamp, link dedupe, ripple ordering.
- `apps/desktop/test/timeline-grammar-ui.test.tsx` — 12 more panel cases: the
  marquee gesture end to end (including "not an op"), the locked message, the
  clearing click, the multi-trim batch, the `limited` readout, a ghost per clip,
  the single-clip path, `linkAudio` on a bin drop (and its absence on an audio
  lane), and the modifier-click regression driven with real pointer events.
- Verified in the REAL app (Playwright/Chromium against `dev:host`): a marquee
  mid-drag catching a linked V/A pair across two rows, a two-clip trim showing
  two ghosts and `Trim -1.50s · 2 clips`, a clamped drag reading `+8.50s ·
  2 clips · limited` with the ghost stopping exactly at the next clip, and
  `add_clip { linkAudio: true }` over HTTP producing the pair (frame inspected).

---

# Multicam

`feature-spec.md` §12.4 — "the largest editorial absence", and worth doing here
because *"an agent is unusually good at it. Waveform sync is a solvable
correlation problem."*

Sync: `engine/src/sync.ts`. Rendering: `engine/src/render/multicam.ts`. Ops:
`create_multicam`, `set_multicam_angle`. Tests: `engine/test/sync.test.ts`,
`engine/test/multicam.test.ts`.

## A multicam clip is a NEST

No new entity type. The group is a SEQUENCE with one camera's picture per video
track, synced; the clip is an ordinary nested clip carrying `multicam: { angle }`,
which names the video track that renders. Everything that already understands a
nest — trim, speed, crop, fx, blend, transitions, three-point editing, opening
it to work inside — understands a multicam clip for nothing.

Switching cameras is one number. **Cutting** to a camera is `set_multicam_angle
{ at }`, which razors with the existing `split_clip` and sets the angle on the
second half. Live switching is therefore that op once per cut, with no
switching mode, no separate model and no new undo semantics.

`multicamView(doc, clip)` builds a copy of the document with every video track
of the group but one muted. Built, never mutated: looking at a frame must not
edit the project.

## Which camera is HEARD

Not a field. It is the ordinary muted state of the group's audio tracks —
`create_multicam` unmutes exactly one (`audioAngle`, default the reference) and
leaves the rest muted. One source of truth, visible in the timeline, editable by
hand, and impossible to disagree with itself.

It also means **switching video does not switch audio**, which is the right
default: cutting to the wide shot should not put you on its worse microphone.
Each angle is placed twice inside the group — its picture with `streams:'video'`
on a video track, its sound with `streams:'audio'` on an audio track — so three
cameras in one room do not mix three copies of that room.

## The export dedupe bug this design invites

The export pre-renders each nested sequence once and substitutes the file for
the nest media. Two clips of the SAME group showing DIFFERENT cameras are the
same sequence — so a dedupe keyed on sequence id renders one of them and shows
it in both places, which looks exactly like "switching angles does nothing".

The key is therefore `(sequence, angle)`, each angle gets its own rendered file
and its own media entry, and the clips showing it are repointed. `multicam.test.ts`
exports a file with a cut in the middle and reads a pixel on both sides of it.

## Sync by ear

`analyzeSync(paths)` correlates ENERGY ENVELOPES, not samples. Two mics metres
apart hear different reflections, noise floors and phase; their sample-level
correlation is a mess of near-equal peaks. What survives is where the loud bits
are. Decode mono at 8 kHz, rectify, average into 100 Hz envelope frames (10 ms —
a quarter frame at 24 fps), **mean-subtract** (without it two quiet rooms
correlate strongly at every offset), then FFT cross-correlate.

The FFT is written out — forty lines, no licence question, no dependency to
audit forever.

**Confidence** is the peak against the correlation's RMS. Peak-against-second-
peak was the other candidate and is worse: periodic material (a metronome, a
music bed) has a legitimate second peak one period away and would score as
unconfident when it is not. Above ~4 is a clear match. A low-confidence angle is
REPORTED, never refused — a camera that only caught the tail of the room noise
can still be right — and `analyze_sync` names it in `warnings`.

**Sign**, derived rather than guessed, because the first implementation had it
backwards and a symmetry test cannot catch that (−x is symmetric with x):
`bestOffset` returns `lag = (position in the reference) − (position in this
angle)`, and the offset IS the lag. A NEGATIVE offset means that camera was
already rolling when the reference started. `create_multicam` rebases the whole
set so the earliest lands at 0 — clamping instead would silently destroy the
sync it was just handed.

Refusals: `sync.too_few` · `sync.no_audio` · `sync.silent_reference` ·
`sync.decode_failed`.

## Why sync is a TOOL and grouping is an OP

An op is pure and synchronous; listening to ten minutes of audio is neither. So
`analyze_sync` reads files and returns numbers, `create_multicam` takes those
numbers. The split is also what lets a user sync by hand, by a slate they
clapped, or by timecode — the op does not care where the offsets came from.

That is the 42nd tool, and `mcp.md` says anything past 42 should compound
first. The slot was taken deliberately: there is no existing tool this is a
variant of, and folding it into `list_media` (the only near neighbour) would
make one tool mean two unrelated things.

## What is still missing (§12.4)

Sync by timecode or by markers as an automatic path (the offsets can be
computed by hand and passed in, but nothing derives them from `startTimecode`
yet) · merged clips for dual-system audio · replacing an angle's source after
the fact · a switching UI with angle hotkeys and a multi-view monitor.
