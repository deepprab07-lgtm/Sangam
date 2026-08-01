# Interchange — OpenTimelineIO export

Doc 01 §6: *"OTIO / SRT / ASS interchange — export timelines to OpenTimelineIO
for DaVinci Resolve / Premiere handoff. Pros will not adopt a walled garden;
this de-risks trying us."*

Implementation: `engine/src/interchange/otio.ts`. Tests:
`engine/test/otio.test.ts`. Reference-implementation check:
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

**Not yet wired to a command or an MCP tool** — see the hand-off note in the
session report. A host command (`export_otio { fileName }` → `writeOtio`, echoing
`warnings` and `dropped`) plus an Export-workspace button is all that is left.
