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
