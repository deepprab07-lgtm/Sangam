# Media — offline files and relinking

A `.sangam` stores a path. Rename a folder, swap a drive letter, hand the
project to somebody else, and every path in it is a lie. The failure is total
and quiet: the project opens, the timeline is intact, every grade and caption
is where it was, and nothing renders. `feature-spec.md` ranked this tenth to
build — above source timecode — for that reason.

## Three parts, deliberately separate

**Knowing.** `mediaOnline(item)` is a filesystem check, not a document field.
Storing "offline" would be a fact that goes stale the moment somebody plugs the
drive back in, and the document would then need rewriting to record that
nothing changed. Virtual kinds (`text`, `shape`, `solid`, `adjustment`,
`sequence`) are always online — they have no file to lose, and reporting one
missing would put a red badge on every project that uses a title.

**Finding.** `findRelinkCandidates(doc, searchDir)` walks a folder (one level
of subdirectory, 20k file cap) and matches on BASENAME, then reports whether
the SIZE agrees:

| `match` | meaning |
|---|---|
| `exact` | same name **and** same byte size — as close to certainty as a filesystem gets |
| `name` | same name, different size — very probably the right clip re-encoded |

The second case is **offered but labelled**, in the UI and in the tool result.
Silently swapping in a re-encode gives a cut that plays different frames, and
nobody finds out until they watch it. `MediaItem.sizeBytes` is recorded at
import to make this possible; it is not a content hash, because hashing a 5 GB
file at import costs minutes and this is a disambiguator, not a proof.

Never throws. An unreadable directory is no candidates, because "I pointed it
at the wrong folder" is the normal case.

**Doing.** The relink is an EDIT OP — `relink_media { media, path, sizeBytes? }`
— so it is transactional, undoable, and reaches an agent through `apply_edits`
without costing a tool slot. Pointing a project at different footage is a
document change and belongs in the same history as a trim.

**Only the path moves.** Duration, dimensions and frame rate stay as the
document has them, so every clip keeps its in-point and nothing ripples. If the
new file is shorter, `validateDocument` says so with
`clip.source_out_of_bounds` rather than this op guessing. Refused:
`media.unknown`, `media.bad_path`, and `media.virtual` (a title has no file to
point at, and writing one would break the invariant that `kind === 'text'`
implies `path === 'text'`).

## Rendering without the file

Both the frame server and the export draw a **MEDIA OFFLINE card** — the
design system's red on near-black, with the FILE NAME on it — exactly the way
Premiere does. Failing the whole render on one bad path is technically
defensible and useless: an editor needs to see *which* shot is missing and
*where*, and a project handed over without its footage would otherwise show
nothing at all.

The name is on the card, and the paths are in the export's warnings, because
"something is missing" is not actionable and "beach-b-roll.mp4 is missing" is.

## Surfaces

- `list_media` reports `online` per item, and takes an optional `searchDir`
  that adds `relinkCandidates`. The search runs only when asked: walking a
  folder is not free and the answer is useless unless something is missing.
- The Media workspace badges an offline item red on its card and offers
  search-and-relink in the inspector.
- `start_export` warns by name for every offline item it stood in for.

## A shape change worth remembering

`list_media` used to answer with a bare ARRAY in the standalone MCP server and
an object (`{ media }`) from the host command. Adding `relinkCandidates` moved
the standalone tool to the object shape, which broke two callers that indexed
the result directly — **a tool's result shape is an API**, and the only thing
that caught it was a test that consumed the tool the way a caller does. Both
modes now agree with the host command, which is the shape they should have
shared in the first place.


# Source timecode

`MediaItem.startTimecode` is the SMPTE label of the file's first frame, read at
import from wherever the container put it — a `tmcd` stream (QuickTime, MXF), a
format-level tag (MP4, MKV) or a video-stream tag, because which one is a
property of the camera rather than of the format.

**Absent when the file has none.** Most consumer footage carries no timecode,
and an invented `00:00:00:00` is indistinguishable from a real one — a conform
against it would look right and be wrong.

`ProjectSettings.startTimecode` is the sequence's first frame, conventionally
`01:00:00:00`: an hour of room ahead of the programme for bars, tone and a
countdown, none of it carrying a negative timecode.

`sourceTimecodeAt(media, clip.in)` answers "which frame of the ORIGINAL is
this", which is what a client's note, a chapter list and a colourist's conform
are all asking. It is on every clip in `get_clip` as `sourceTimecodeIn`.

**The export writes it** (`-timecode`), defaulting to the sequence's own, so a
master carries it without anybody having to remember. That is most of what
separates a hand-off from a video: a file starting at 00:00:00:00 when the
timeline starts at 01:00:00:00 puts every note an hour out.

## Drop frame, and why it is its own module

`formats/src/timecode.ts` is integer arithmetic on FRAME NUMBERS, never
seconds — going through a float is how a long timeline lands one frame out.

NTSC runs at 30000/1001, so a counter ticking 30 per second drifts ~3.6 s per
hour ahead of the clock. Drop frame fixes the LABEL: it skips `;00` and `;01`
at the top of every minute except every tenth. No frames are dropped; two
labels are never used.

- **The separator carries the flag**, as it does industry-wide: `01:00:00:00`
  is non-drop, `01:00:00;00` is drop. Parsing reads the SEPARATOR, not the
  caller's format — the same digits are 108 frames apart otherwise.
- **A skipped label is refused** (`timecode.dropped_label`). `00:01:00;00` is
  not a moment; answering with the frame before or after is a one-frame
  conform error nobody traces back.
- **Drop frame on 25 fps is refused** (`timecode.no_drop_frame`) rather than
  read as non-drop.
- 23.976 has base 24 and NO drop-frame form. Film rates never did.

The test walks **every frame of an hour at 29.97 drop** and round-trips it,
plus ten minutes at 59.94. A hand-written table only covers the cases somebody
thought of; the walk covers the 54 minute boundaries, the six ten-minute
exemptions and the hour rollover without anybody having to.

## The burn-in

`text.timecode` draws the running timecode onto the picture — the window burn
every review copy carries. `source: 'sequence'` (default) counts this
timeline, offset by the sequence start; `source: 'source'` counts the ORIGINAL
file, which is what a colourist conforms against.

**Two implementations of one effect, and the difference is not cosmetic.**
`drawtext`'s `timecode=` option counts up from the first frame the FILTER
sees. That is exactly right for an export and exactly wrong for the frame
server: a single-frame render would show the clip's opening label whatever
instant was asked for. So the preview draws a fixed string the renderer
computed for that frame, and the export draws the counting form.

**It draws NOTHING when there is no timecode to draw** — `source: 'source'` on
a file that carries none, for instance. A burn-in showing a confidently wrong
00:00:00:00 is worse than no burn-in.

One escaping note, because it cost a debugging round: the label goes through
its own escape (`:` and `;` prefixed with a single backslash), NOT
`escapeDrawtext`. That function escapes arbitrary user text and turns a colon
into `\\:`, which inside the quotes leaves a literal backslash and an
unquoted colon — ffmpeg then splits the option list there and reports a
nonsense colour instead of a timecode problem.

## The readout

The timeline and viewer read timecode through `formats/src/timecode.ts`, the
same module the renderer uses. They used to carry their own arithmetic —
rounding 29.97 to 30 and counting plainly — which put the number on screen 108
frames an hour away from the exported file, the burn-in and any note a client
writes against them. That is the one-command-API rule applied to a number.

Two functions, and the split is load-bearing:

- `formatTimecode(seconds, fps)` — **how long**. Never offset; a 12-second clip
  is 00:00:12:00 whatever the sequence starts at.
- `formatPosition(seconds, fps, start?)` — **where on the timeline**, offset by
  the sequence start. This is the one a client's note is written in.

`;` is the only thing on screen that says a sequence is drop frame, so 29.97
defaults to it. When a start timecode is set, the START decides drop frame
rather than the rate — a house that counts non-drop writes `01:00:00:00` at
29.97 and the readout must not switch clocks underneath them. An unreadable
start falls back to the un-offset position rather than blanking: an editor
needs the number more than they need the offset.

**The readout is also the control.** Clicking it sets the sequence start, and
`00:00:00:00` clears the field rather than storing a zero — "unset" and
"starts at zero" are the same picture, and only one of them should survive a
round trip. It lives there because there is no sequence-settings surface in the
app yet and an editor already looks at that number all day.
