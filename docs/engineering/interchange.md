# Interchange — OpenTimelineIO and subtitles

Doc 01 §6: *"OTIO / SRT / ASS interchange — export timelines to OpenTimelineIO
for DaVinci Resolve / Premiere handoff. Pros will not adopt a walled garden;
this de-risks trying us."*

Two halves, and they are not symmetric — the reasons are below.

| | out | in |
|---|---|---|
| Timelines | `.otio` (`export_otio`) | **no**, and never will be — see below |
| Subtitles | `.srt` / `.ass` (`export_captions`) | `.srt` / `.vtt` / `.ass` (`import_captions`) |

Implementations: `engine/src/interchange/otio.ts`,
`engine/src/interchange/subtitles.ts`. Tests: `engine/test/otio.test.ts`,
`engine/test/subtitles.test.ts`, `apps/desktop/test/import-captions.test.ts`.
Reference-implementation check for OTIO:
`node engine/scripts/verify-otio.mjs --python <a python with opentimelineio>`.

## Export only. There is no importer, and this is not a round trip.

A `.sangam` that goes out as `.otio` and comes back is not the same project:
everything in the drop table below is gone. The file exists so an editor can
take a cut we made and finish it in Resolve or Premiere. `toOtio` returns
`roundTrip: false` and the written file says the same thing in
`metadata.sangam.roundTrip`, so nobody has to discover this by losing a grade.

## The dependency decision: hand-written schema, no dependency

OpenTimelineIO is an ASWF project under Apache-2.0, so the licence screen
(Doc 02 §7) has no objection — it is on the *safe* list alongside OCIO and
OpenEXR. **This was an architecture call, not a licence one**, and it went
against taking the dependency:

- **The reference implementation is Python/C++; the engine is TypeScript.**
  Using it means routing a pure data transform through the Python ai-worker
  sidecar. That adds a process boundary and a `pip install` to a feature whose
  entire value is "this button always works" — including offline, and on a
  machine that never installed the AI extras. Interchange is exactly the
  feature a sceptical professional tries first; it cannot be the one that says
  "install Python".
- **Writing is a small fraction of the format.** We emit nine schema types:
  `Timeline.1`, `Stack.1`, `Track.1`, `Clip.2`, `Gap.1`, `Transition.1`,
  `ExternalReference.1`, `MissingReference.1`, `LinearTimeWarp.1`, plus
  `RationalTime.1` / `TimeRange.1`. *Reading* arbitrary OTIO — the hard half,
  and the reason the library exists — is not something export has to do.
- **The serialization is documented and stable.** Every object carries a
  versioned `OTIO_SCHEMA` string and the reference implementation runs upgrade
  functions on read, so a file written to today's shape stays readable by
  later versions.
- **Rational time lines up exactly.** OTIO's `RationalTime {value, rate}` is
  `{num, den}` with the fields renamed. That is why this export can be exact
  rather than "seconds, rounded" — the thing that makes most NLE exporters
  drift by a frame.

The cost is that our JSON has to *stay* OTIO's JSON, which is why the shape was
derived from the reference implementation's own output rather than from prose,
and why `verify-otio.mjs` exists.

### The verification, and what it printed

`engine/scripts/verify-otio.mjs` builds a document exercising every emitted
type (two video lanes plus audio, a leading gap, a mid-track gap, a speed ramp,
a dissolve, a wipe, a muted track, a text layer with no source file, point and
span markers), runs `toOtio`, and hands the JSON to `opentimelineio` to parse
and re-describe. Against **opentimelineio 0.18.1** it reports:

```
V1  Video  enabled=true   [Clip, Transition, Clip, Transition, Clip, Gap, Clip]
           transitions: SMPTE_Dissolve in=0.5 out=0.5, Custom in=0.5 out=0.5
           clips: a.mp4 0.0+4.0, a.mp4 4.0+4.0, a.mp4 8.0+3.0,
                  a.mp4 13.0+3.0 effects=[LinearTimeWarp]
V2  Video  enabled=false  [Gap, Clip]   clips: "Text: Namaste" 0.5+3.0
A1  Audio  enabled=true   [Clip]        clips: bed.wav 0.0+16.0
markers: chorus CYAN @5.0, span ORANGE @8.0 dur 2.0
timeline duration 16.0
```

i.e. OTIO independently agrees about every position, duration, transition
offset and marker. The script **skips with exit 0** when no Python with the
module is on PATH, so it is safe as a best-effort CI gate; the module is never
imported by the shipped engine.

## What maps

| Sangam | OTIO |
|---|---|
| track order (video bottom-up, then audio) | `Stack.children` in the same order — OTIO stacks bottom-first too |
| track kind | `Track.kind` = `"Video"` / `"Audio"` |
| `track.muted` | `Track.enabled = false` (Premiere's track-output eye) |
| clip | `Clip.2` with `source_range = {start_time: clip.in, duration: clip.dur}` |
| hole between clips | an explicit `Gap.1` — an OTIO track is contiguous, so gaps are items |
| media | `ExternalReference.1`, `target_url` a `file://` URL, `available_range` the media's full length |
| `clip.speed` | `LinearTimeWarp.1` with `time_scalar` |
| transition on a cut | `Transition.1` *between* the two items with `in_offset = out_offset = dur/2` — which is exactly our centred-on-the-cut model, so neither clip's duration changes |
| sequence marker | `Marker.2` on the top-level stack, with colour and comment |
| text / shape / adjustment layer | `Clip.2` over a `MissingReference.1`, named (`"Text: Namaste"`, `"Shape: star"`, `"Adjustment Layer"`) so the timing and the lane survive |
| `doc.markers` colours | `MarkerColor` — all seven of ours exist in OTIO (we have no red; Doc 04 reserves it) |

### Timebase

Every `RationalTime` is written at one `rate`, the sequence frame rate by
default. A frame-aligned edit therefore serialises as an integer frame count.
Edits that are *not* on the frame grid (a millisecond-authored cut, a silence
removal) are written as fractional frames and **counted in a warning** — the
importing application will snap them and we say so rather than snapping them
ourselves. `toOtio(doc, { rate: 1000 })` keeps millisecond times exact at the
cost of a rate no NLE will recognise as a frame rate.

## What is dropped, and why the list is the deliverable

`toOtio` returns `dropped: Array<{ kind, count, detail }>` and a flat
`warnings: string[]`. Nothing is lost silently.

| `kind` | What OTIO cannot hold | Where it still is |
|---|---|---|
| `effects` | Every effect: colour (`color.*`), keying (`key.ultra`), `transform`, `text.basic`, `shape.basic`, `text.animator`, `audio.gain`. OTIO models *structure*, not looks. | Each clip's `metadata.sangam.effects` lists the types. Re-grade in the target application. |
| `animations` | Keyframes drive effect params, and the effects do not travel. | — |
| `captions` | OTIO has no caption model at all. | Export SRT alongside (`start_export` `writeSrt`) — every NLE imports that. |
| `virtual_layers` | Text, shape and adjustment layers have no source file. | They travel as named `MissingReference` placeholders: position and duration survive, the picture does not. Kinetic captions are made of these, so send SRT if the words matter. |
| `crop` | No geometry model. | `metadata.sangam.crop` (the full params). |
| `mask` | No mask model. | `metadata.sangam.mask`. |
| `blend` | OTIO composites by stacking only. | `metadata.sangam.blend`. |
| `trackMatte` | OTIO stacks tracks but cannot say one CUTS another, so the matte source arrives as an ordinary opaque layer sitting on top of the thing it used to cut — a re-import looks *wrong*, not merely plain. | `metadata.sangam.trackMatte` (source clip id and mode). |
| `volume` | The core schema has no audio gain. | `metadata.sangam.volume`. |
| `custom_transitions` | OTIO names exactly one transition — `SMPTE_Dissolve`. Wipes, slides and the CapCut-trendy set have no standard name. | `transition_type: "Custom"` with `metadata.sangam.kind`: position and duration survive, the look does not. |
| `relative_paths` | Nothing, but a relative `target_url` will need relinking. | Pass `baseDir` and they become `file://` URLs. |

Two more notes are warnings rather than drops: off-grid edit points (above),
and `doc.marks` — the sequence in/out marks live in `metadata.sangam.marks`
because an OTIO timeline has no marks.

A clean cut — clips, gaps, media, markers, dissolves — exports with **no drops
and no warnings at all**, which is what makes the list meaningful when it is
not empty.

## API

```ts
import { toOtio, writeOtio } from '@sangam/engine';

const { json, warnings, dropped } = toOtio(doc, { baseDir: projectDir });
// or, writing the file too:
const result = await writeOtio(doc, '/out/cut.otio', { baseDir: projectDir });
```

`OtioExportOptions`: `rate`, `name`, `baseDir`. Both functions are pure apart
from `writeOtio`'s single `writeFile`; neither touches the document.

## Wired

- **Command:** `export_otio { fileName?, rate? }` → `{ path, fileName,
  durationSeconds, warnings, dropped, roundTrip: false }`. One implementation,
  `ProjectSession.exportOtio`, shared by the desktop host and the standalone
  MCP server (the one-command-API rule). **Synchronous** — `toOtio` is a pure
  walk over the document and takes milliseconds, so putting it behind the job
  queue would make every caller poll for something already finished.
- **Never clobbers:** the output is uniquified (`timeline.otio`,
  `timeline_2.otio`, …) rather than overwritten, the same discipline as media
  imports and `import_lut`. A one-click handoff must not fail on the second
  click and must not destroy the `.otio` somebody already sent to an editor.
- **MCP tool `export_otio` in BOTH modes** (38 standalone / 33 live). Its text
  result carries the drop list **verbatim** — rendered as one line per drop and
  then as the raw payload — because what could not cross into OTIO is as much
  the deliverable as the file: the person opening this in Resolve has to be
  told. The formatter is `mcp/src/otio-report.ts`, shared so both modes say the
  same thing. Reasoning in `docs/engineering/mcp.md`.

- **UI:** an Export-workspace button, *"Send to Resolve / Premiere (.otio)"*,
  next to the primary Export. It renders the drop list as a list rather than a
  success tick — handing an `.otio` to an editor without saying that the grade,
  the captions and the keyframes are not in it would be a lie of omission.

Verified over the real running host: an 8 s dev project exported with
`dropped = [effects(1), animations(2), captions(1)]`, each with its own
sentence, and a second call landed on `e2e-handoff_2.otio`.

---

# Subtitles — in and out

Where OTIO is export-only, subtitles go **both ways**, because a subtitle file
is a small, complete, lossless-enough description of what it carries. The
asymmetry is not a shortcut: a timeline has effects, keyframes and grades that
OTIO has no schema for, while a `.srt` has words and times and that is all
there is to lose.

## Reading: content over extension

`detectSubtitleFormat` reads the bytes, not the file name. A file's name is a
claim; mislabelled `.txt` subtitle files are common, and failing an import
because someone renamed a file would be a refusal with no cause. The name only
breaks a tie when the content says nothing at all.

Times parse to **exact rationals over their own precision** — 1000 for
SRT/WebVTT, 100 for ASS — and never round-trip through float seconds, the same
rule the rest of the format follows.

Per-format notes worth keeping:

- **ASS reads its own `[Events] Format:` line** rather than assuming a column
  order, because the order is per-file by design and the two libraries that
  write these do not agree. Text is last by definition, so its own commas
  survive: the line is split only as many times as there are columns before it.
  A file with no `Format:` line gets the standard V4+ order, and is told so.
- **WebVTT `NOTE`/`STYLE`/`REGION` blocks are not cues**, and the line above a
  timing line is a cue id, never text.
- **Inline styling is dropped** — `<i>`, `<font>`, `{\an8}`, `{\pos(…)}`. In
  Sangam the caption STYLE owns the look (Doc 01 §4.11: a style is a preset,
  not a per-cue decision), so half-honouring a per-cue colour would produce
  something neither the file nor the style asked for. Reported, not silent.
- **Overlapping cues shorten the earlier one.** Overlap is legal in ASS (two
  speakers at once) and meaningless for a track that shows one line at a time.
  Truncating keeps every word and loses only the overlap.

## The one approximation, and why it is not hidden

A `CaptionTrack` stores one item **per word** — that is what Karaoke Fill, Word
Pop and Typewriter animate. A subtitle file stores one time **per line**.
Nothing in the file says when each word inside a line is spoken.

So `cuesToWords` estimates: each cue's span is divided among its words in
proportion to their length, over the cue's own denominator so nothing is
rounded through float seconds, with boundaries shared exactly (word N ends
where word N+1 begins) so no gap can open inside a line. Every word gets at
least one unit of duration, because a zero-length word renders nothing.

**Every import says so**, in a warning that names which styles will be
approximate and tells the user to transcribe the audio if per-word timing
matters. A one-word cue makes no such claim, because its timing is exact.

Refusing the import instead was considered and rejected: line-level captions
render exactly in Minimal and Bold Chunk, and that is precisely what a
migrating user is asking for. Inventing per-word times *silently* is the thing
this project refuses; inventing them and saying so is an editor being useful.

## Writing

`export_captions { captionTrackId?, format?, fileName?, sequence? }` writes one
track as `.srt` or `.ass` into `exports/`, uniquified rather than overwritten.

- **SRT** is words and line timings, which is what every platform's upload form
  wants.
- **ASS** carries the style — font, colour, outline, position, per-word karaoke
  timing — and is generated from the SEQUENCE, because that is what holds the
  frame size the style positions against, narrowed to the one requested track.

It is **synchronous**, for the reason `export_otio` is: a document walk takes
milliseconds. `start_export { writeSrt: true }` already writes a sidecar, but
it re-encodes the whole programme to do it — minutes of work for a few
kilobytes of text.

## Wired

- **`import_captions`** — a host command and an **MCP tool in both modes**. It
  accepts either `path` (a file on the machine running the host) or `text` (the
  content, for a browser-picked file, the way `import_lut` takes base64).
  Deliberately **no `remapFromMedia`**: a subtitle file is already in TIMELINE
  time, because it was authored against a finished cut. A transcript is in
  source-media time; remapping a subtitle file would move every word.
- **`export_captions`** — host command only. An agent already has the sidecar
  through `start_export`; a human who wants the text alone needs a button.
  Reasoning in `docs/engineering/mcp.md`.

Verified by rendering, not only by tests: an imported `.srt` on a 1080x1920
timeline renders Karaoke Fill sweeping mid-word at 2.2 s — exactly what
estimated word times produce — and the frame was inspected. Both writers
round-trip through our own parser.
